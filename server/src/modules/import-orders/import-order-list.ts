import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { measureOrderRead } from '../../utils/orderReadMetrics';
import { importListCache, isOrderReadCacheEnabled } from '../../utils/orderReadCache';
import type { UserPayload } from '../../types';
import {
  fetchDriverScopeForUser,
  goodsScopeFullAccess,
  goodsScopeIsDriverRole,
  goodsScopeIsStaffRole,
  importOrderRowMatchesGoodsScope,
  type DriverScope,
} from '../../utils/goodsScope';
import { assignVegetableTaiRanksByDate } from '../../utils/vegetableTaiRank';
import { filterGroceryHistory, groceryDirection, parseGroceryDirection } from '../../utils/groceryDirection';

function buildImportWhereSql(
  tName: 'import_orders' | 'vegetable_orders',
  filters: any,
  direction: ReturnType<typeof parseGroceryDirection>,
  actor?: UserPayload
): { sql: string; params: any[] } {
  const params: any[] = [];
  const clauses: string[] = ['o.deleted_at IS NULL'];

  if (actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsStaffRole(actor.role) && !goodsScopeIsDriverRole(actor.role)) {
    params.push(actor.id);
    clauses.push(`o.received_by = $${params.length}`);
  }

  if (tName === 'import_orders') {
    if (direction) {
      params.push(direction === 'duc_trong_to_sg');
      clauses.push(`o.is_return_to_sg = $${params.length}`);
    } else if (filters.allowedDirections?.length === 1) {
      params.push(filters.allowedDirections[0] === 'duc_trong_to_sg');
      clauses.push(`o.is_return_to_sg = $${params.length}`);
    } else if (filters.allowedDirections?.length === 0) {
      clauses.push('FALSE');
    }
  }

  if (filters.dateFrom) {
    params.push(filters.dateFrom);
    clauses.push(`o.order_date >= $${params.length}::date`);
  }
  if (filters.dateTo) {
    params.push(filters.dateTo);
    clauses.push(`o.order_date <= $${params.length}::date`);
  }
  if (filters.status) {
    const statuses = String(filters.status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length === 1) {
      params.push(statuses[0]);
      clauses.push(`o.status = $${params.length}`);
    } else if (statuses.length > 1) {
      params.push(statuses);
      clauses.push(`o.status = ANY($${params.length}::text[])`);
    }
  }
  if (filters.supplier_name) {
    params.push(`%${filters.supplier_name}%`);
    clauses.push(`o.supplier_name ILIKE $${params.length}`);
  }
  if (filters.license_plate) {
    const plates = String(filters.license_plate).split(',').map((p) => p.trim()).filter(Boolean);
    if (plates.length > 0) {
      const sub = plates.map((plate) => {
        params.push(`%${plate}%`);
        return `o.license_plate ILIKE $${params.length}`;
      });
      clauses.push(`(${sub.join(' OR ')})`);
    }
  }
  if (filters.sender) {
    const senders = String(filters.sender).split(',').map((s) => s.trim()).filter(Boolean);
    if (senders.length > 0) {
      const sub = senders.map((sender) => {
        params.push(`%${sender}%`);
        return `o.sender_name ILIKE $${params.length}`;
      });
      clauses.push(`(${sub.join(' OR ')})`);
    }
  }
  if (filters.receiver) {
    const receivers = String(filters.receiver).split(',').map((r) => r.trim()).filter(Boolean);
    if (receivers.length > 0) {
      const sub = receivers.map((receiver) => {
        params.push(`%${receiver}%`);
        return `o.receiver_name ILIKE $${params.length}`;
      });
      clauses.push(`(${sub.join(' OR ')})`);
    }
  }
  if (filters.customer_id) {
    const customerIds = String(filters.customer_id).split(',').map((id) => id.trim()).filter(Boolean);
    if (customerIds.length === 1) {
      params.push(customerIds[0]);
      clauses.push(`o.customer_id = $${params.length}::uuid`);
    } else if (customerIds.length > 1) {
      params.push(customerIds);
      clauses.push(`o.customer_id = ANY($${params.length}::uuid[])`);
    }
  }
  if (filters.admin_confirmation_status === 'pending_customer') {
    clauses.push('o.admin_confirmed_at IS NULL');
  }

  const search = filters.search ? String(filters.search).trim() : null;
  if (search) {
    params.push(`%${search}%`);
    const p = `$${params.length}`;
    clauses.push(`(o.order_code ILIKE ${p} OR o.sender_name ILIKE ${p} OR o.receiver_name ILIKE ${p} OR o.selected_alias ILIKE ${p})`);
  }

  return { sql: clauses.join(' AND '), params };
}

async function fetchCompactImportRowsViaPg(
  tName: 'import_orders' | 'vegetable_orders',
  filters: any,
  direction: ReturnType<typeof parseGroceryDirection>,
  actor?: UserPayload
): Promise<any[]> {
  const iName = tName === 'import_orders' ? 'import_order_items' : 'vegetable_order_items';
  const fkCol = tName === 'import_orders' ? 'import_order_id' : 'vegetable_order_id';
  const where = buildImportWhereSql(tName, filters, direction, actor);
  const needHistoryItems = Boolean(filters.history_search);

  const sql = `
    SELECT
      jsonb_build_object(
        'id', o.id,
        'created_at', o.created_at,
        'order_date', o.order_date,
        'order_code', o.order_code,
        'sender_name', o.sender_name,
        'sender_id', o.sender_id,
        'receiver_name', o.receiver_name,
        'customer_id', o.customer_id,
        'selected_alias', o.selected_alias,
        'license_plate', o.license_plate,
        'driver_name', o.driver_name,
        'received_by', o.received_by,
        'admin_confirmed_at', o.admin_confirmed_at,
        'notes', o.notes,
        'total_amount', o.total_amount,
        ${tName === 'import_orders' ? `'is_return_to_sg', o.is_return_to_sg,` : ''}
        'profiles', CASE WHEN rp.id IS NOT NULL THEN jsonb_build_object('full_name', rp.full_name, 'role', rp.role) ELSE NULL END,
        'customers', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('name', c.name) ELSE NULL END,
        'delivery_orders', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'delivery_vehicles', COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'driver_id', dv.driver_id,
                'vehicle_id', dv.vehicle_id,
                'vehicles', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('license_plate', v.license_plate) ELSE NULL END,
                'profiles', CASE WHEN dp.id IS NOT NULL THEN jsonb_build_object('full_name', dp.full_name) ELSE NULL END
              ))
              FROM public.delivery_vehicles dv
              LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
              LEFT JOIN public.profiles dp ON dp.id = dv.driver_id
              WHERE dv.delivery_order_id = d.id
            ), '[]'::jsonb)
          ))
          FROM public.delivery_orders d
          WHERE d.${fkCol} = o.id
        ), '[]'::jsonb)
        ${needHistoryItems ? `, '${iName}', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'package_type', it.package_type,
            'products', CASE WHEN pr.id IS NOT NULL THEN jsonb_build_object('name', pr.name) ELSE NULL END
          ))
          FROM public.${iName} it
          LEFT JOIN public.products pr ON pr.id = it.product_id
          WHERE it.${fkCol} = o.id
        ), '[]'::jsonb)` : ''}
      ) AS row_json
    FROM public.${tName} o
    LEFT JOIN public.profiles rp ON rp.id = o.received_by
    LEFT JOIN public.customers c ON c.id = o.customer_id
    WHERE ${where.sql}
    ORDER BY o.created_at DESC, o.id DESC
  `;

  const { data: rows } = await measureOrderRead(
    pgQuery<{ row_json: any }>(sql, where.params).then((r) => ({ data: r.rows }))
  );
  return (rows || []).map((r) => r.row_json);
}

async function fetchHydratedImportRowsViaPg(
  tName: 'import_orders' | 'vegetable_orders',
  ids: string[]
): Promise<any[]> {
  if (!ids.length) return [];
  const iName = tName === 'import_orders' ? 'import_order_items' : 'vegetable_order_items';
  const fkCol = tName === 'import_orders' ? 'import_order_id' : 'vegetable_order_id';

  const sql = `
    SELECT
      to_jsonb(o) || jsonb_build_object(
        'profiles', CASE WHEN rp.id IS NOT NULL THEN jsonb_build_object('full_name', rp.full_name, 'role', rp.role) ELSE NULL END,
        'warehouses', CASE WHEN w.id IS NOT NULL THEN jsonb_build_object('name', w.name) ELSE NULL END,
        'customers', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'address', c.address, 'aliases', c.aliases) ELSE NULL END,
        'sender_customers', CASE WHEN sc.id IS NOT NULL THEN jsonb_build_object('id', sc.id, 'name', sc.name, 'phone', sc.phone) ELSE NULL END,
        '${iName}', COALESCE((
          SELECT jsonb_agg(
            to_jsonb(it) || jsonb_build_object(
              'products', CASE WHEN pr.id IS NOT NULL THEN to_jsonb(pr) ELSE NULL END
            )
          )
          FROM public.${iName} it
          LEFT JOIN public.products pr ON pr.id = it.product_id
          WHERE it.${fkCol} = o.id
        ), '[]'::jsonb),
        'delivery_orders', COALESCE((
          SELECT jsonb_agg(
            to_jsonb(d) || jsonb_build_object(
              'delivery_vehicles', COALESCE((
                SELECT jsonb_agg(
                  to_jsonb(dv) || jsonb_build_object(
                    'vehicles', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object(
                      'license_plate', v.license_plate,
                      'profiles', CASE WHEN vdp.id IS NOT NULL THEN jsonb_build_object('full_name', vdp.full_name, 'phone', vdp.phone) ELSE NULL END,
                      'responsible_profile', CASE WHEN vrp.id IS NOT NULL THEN jsonb_build_object('full_name', vrp.full_name, 'phone', vrp.phone) ELSE NULL END
                    ) ELSE NULL END,
                    'profiles', CASE WHEN dp.id IS NOT NULL THEN jsonb_build_object('full_name', dp.full_name, 'phone', dp.phone) ELSE NULL END
                  )
                )
                FROM public.delivery_vehicles dv
                LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
                LEFT JOIN public.profiles vdp ON vdp.id = v.driver_id
                LEFT JOIN public.profiles vrp ON vrp.id = v.in_charge_id
                LEFT JOIN public.profiles dp ON dp.id = dv.driver_id
                WHERE dv.delivery_order_id = d.id
              ), '[]'::jsonb)
            )
          )
          FROM public.delivery_orders d
          WHERE d.${fkCol} = o.id
        ), '[]'::jsonb)
      ) AS row_json
    FROM public.${tName} o
    LEFT JOIN public.profiles rp ON rp.id = o.received_by
    LEFT JOIN public.warehouses w ON w.id = o.warehouse_id
    LEFT JOIN public.customers c ON c.id = o.customer_id
    LEFT JOIN public.customers sc ON sc.id = o.sender_id
    WHERE o.id = ANY($1::uuid[]) AND o.deleted_at IS NULL
  `;

  const { data: rows } = await measureOrderRead(
    pgQuery<{ row_json: any }>(sql, [ids]).then((r) => ({ data: r.rows }))
  );
  return (rows || []).map((r) => r.row_json);
}

async function fetchVegetableRankPopulationViaPg(dates: string[]): Promise<any[]> {
  if (!dates.length) return [];
  const sql = `
    SELECT
      jsonb_build_object(
        'id', vo.id,
        'order_date', vo.order_date,
        'created_at', vo.created_at,
        'driver_name', vo.driver_name,
        'received_by', vo.received_by,
        'admin_confirmed_at', vo.admin_confirmed_at,
        'profiles', CASE WHEN rp.id IS NOT NULL THEN jsonb_build_object('role', rp.role) ELSE NULL END,
        'delivery_orders', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'delivery_vehicles', COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'driver_id', dv.driver_id,
                'profiles', CASE WHEN dp.id IS NOT NULL THEN jsonb_build_object('full_name', dp.full_name) ELSE NULL END
              ))
              FROM public.delivery_vehicles dv
              LEFT JOIN public.profiles dp ON dp.id = dv.driver_id
              WHERE dv.delivery_order_id = d.id
            ), '[]'::jsonb)
          ))
          FROM public.delivery_orders d
          WHERE d.vegetable_order_id = vo.id
        ), '[]'::jsonb)
      ) AS row_json
    FROM public.vegetable_orders vo
    LEFT JOIN public.profiles rp ON rp.id = vo.received_by
    WHERE vo.deleted_at IS NULL AND vo.order_date = ANY($1::date[])
    ORDER BY vo.created_at ASC, vo.id ASC
  `;

  const { data: rows } = await measureOrderRead(
    pgQuery<{ row_json: any }>(sql, [dates]).then((r) => ({ data: r.rows }))
  );
  return (rows || []).map((r) => r.row_json);
}

export async function listImportOrders(filters: any, actor?: UserPayload) {
  const direction = parseGroceryDirection(filters.direction);
  if (direction && filters.order_category === 'vegetable') throw new Error('Grocery direction is not valid for vegetables');

  const execute = async () => {
    const isVegOnly = filters.order_category === 'vegetable';
    const isStandardOnly = filters.order_category === 'standard';
    const fetchBoth = !isVegOnly && !isStandardOnly;

    const page = Math.max(1, Math.floor(Number(filters.page) || 1));
    const pageSize = Math.max(1, Math.min(9999, Math.floor(Number(filters.pageSize) || 20)));
    const offset = (page - 1) * pageSize;
    const limit = pageSize;
    const search = filters.search ? String(filters.search).trim() : null;

    const buildQuery = (tName: string, iName: string, scanOffset: number, hydrate = false) => {
      const receivedByProfile = 'profiles:profiles!received_by(full_name, role)';
      const senderCustomerJoin =
        tName === 'import_orders'
          ? 'sender_customers:customers!import_orders_sender_id_fkey(id, name, phone)'
          : 'sender_customers:customers!vegetable_orders_sender_id_fkey(id, name, phone)';
      const customerJoin =
        tName === 'import_orders'
          ? 'customers:customers!import_orders_customer_id_fkey(id, name, phone, address, aliases)'
          : 'customers:customers!vegetable_orders_customer_id_fkey(id, name, phone, address, aliases)';

      const projection = [
        'id, created_at, order_date, order_code, sender_name, sender_id, receiver_name, customer_id, selected_alias, license_plate, driver_name, received_by, admin_confirmed_at, notes, total_amount',
        ...(tName === 'import_orders' ? ['is_return_to_sg'] : []),
        receivedByProfile,
        tName === 'import_orders' ? 'customers:customers!import_orders_customer_id_fkey(name)' : 'customers:customers!vegetable_orders_customer_id_fkey(name)',
        'delivery_orders(delivery_vehicles(driver_id, vehicle_id, vehicles(license_plate), profiles!driver_id(full_name)))',
        ...(filters.history_search ? [`${iName}(package_type, products(name))`] : []),
      ].join(', ');
      let q = supabaseService
        .from(tName)
        .select(hydrate ? `*, ${receivedByProfile}, warehouses(name), ${customerJoin}, ${senderCustomerJoin}, ${iName}(*, products(*)), delivery_orders(*, delivery_vehicles(*, vehicles(license_plate, profiles:profiles!vehicles_driver_id_fkey(full_name, phone), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name, phone)), profiles!driver_id(full_name, phone)))` : projection);

      q = q.is('deleted_at', null);
      if (actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsStaffRole(actor.role) && !goodsScopeIsDriverRole(actor.role)) {
        q = q.eq('received_by', actor.id);
      }
      if (tName === 'import_orders') {
        if (direction) q = q.eq('is_return_to_sg', direction === 'duc_trong_to_sg');
        else if (filters.allowedDirections?.length === 1) q = q.eq('is_return_to_sg', filters.allowedDirections[0] === 'duc_trong_to_sg');
        else if (filters.allowedDirections?.length === 0) q = q.eq('id', '00000000-0000-0000-0000-000000000000');
      }

      if (filters.dateFrom) q = q.gte('order_date', filters.dateFrom);
      if (filters.dateTo) q = q.lte('order_date', filters.dateTo);
      if (filters.status) {
        if (filters.status.includes(',')) {
          q = q.in('status', filters.status.split(','));
        } else {
          q = q.eq('status', filters.status);
        }
      }
      if (filters.supplier_name) q = q.ilike('supplier_name', `%${filters.supplier_name}%`);
      if (filters.license_plate) {
        const plates = filters.license_plate.split(',').map((p: string) => p.trim()).filter(Boolean);
        if (plates.length === 1) {
          q = q.ilike('license_plate', `%${plates[0]}%`);
        } else if (plates.length > 1) {
          const orClause = plates.map((p: string) => `license_plate.ilike.%${p}%`).join(',');
          q = q.or(orClause);
        }
      }
      if (filters.sender) {
        const senders = filters.sender.split(',').map((s: string) => s.trim()).filter(Boolean);
        if (senders.length === 1) {
          q = q.ilike('sender_name', `%${senders[0]}%`);
        } else if (senders.length > 1) {
          const orClause = senders.map((s: string) => `sender_name.ilike.%${s}%`).join(',');
          q = q.or(orClause);
        }
      }
      if (filters.receiver) {
        const receivers = filters.receiver.split(',').map((r: string) => r.trim()).filter(Boolean);
        if (receivers.length === 1) {
          q = q.ilike('receiver_name', `%${receivers[0]}%`);
        } else if (receivers.length > 1) {
          const orClause = receivers.map((r: string) => `receiver_name.ilike.%${r}%`).join(',');
          q = q.or(orClause);
        }
      }
      if (filters.customer_id) {
        const customerIds = String(filters.customer_id).split(',').map((id: string) => id.trim()).filter(Boolean);
        if (customerIds.length === 1) q = q.eq('customer_id', customerIds[0]);
        else if (customerIds.length > 1) q = q.in('customer_id', customerIds);
      }
      if (filters.admin_confirmation_status === 'pending_customer') {
        q = q.is('admin_confirmed_at', null);
      }

      if (search) {
        const searchPattern = `%${search}%`;
        q = q.or(`order_code.ilike.${searchPattern},sender_name.ilike.${searchPattern},receiver_name.ilike.${searchPattern},selected_alias.ilike.${searchPattern}`);
      }

      q = q.order('created_at', { ascending: false }).order('id', { ascending: false });
      q = q.range(scanOffset, scanOffset + 499);
      return q;
    };

    const fetchRowsSupabase = async (table: string, items: string) => {
      const rows: any[] = [];
      for (let from = 0; ; from += 500) {
        const { data, error } = await measureOrderRead(buildQuery(table, items, from));
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < 500) break;
      }
      return rows;
    };

    const isDriver = Boolean(actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsDriverRole(actor.role));

    const [stdRows, vegRows, driverScope] = await Promise.all([
      fetchBoth || isStandardOnly
        ? withPgFallback(
            () => fetchCompactImportRowsViaPg('import_orders', filters, direction, actor),
            () => fetchRowsSupabase('import_orders', 'import_order_items'),
            'importOrders.scanStandard'
          )
        : Promise.resolve<any[] | null>(null),
      fetchBoth || isVegOnly
        ? withPgFallback(
            () => fetchCompactImportRowsViaPg('vegetable_orders', filters, direction, actor),
            () => fetchRowsSupabase('vegetable_orders', 'vegetable_order_items'),
            'importOrders.scanVegetable'
          )
        : Promise.resolve<any[] | null>(null),
      isDriver && actor ? fetchDriverScopeForUser(actor.id) : Promise.resolve<DriverScope | null>(null),
    ]);

    const allData: any[] = [];
    if (stdRows) {
      for (const d of stdRows) allData.push({ ...d, order_category: 'standard' });
    }
    if (vegRows) {
      for (const d of vegRows) {
        const mappedVeg: any = { ...d, order_category: 'vegetable' };
        if (mappedVeg.vegetable_order_items) {
          mappedVeg.import_order_items = mappedVeg.vegetable_order_items;
          delete mappedVeg.vegetable_order_items;
        }
        allData.push(mappedVeg);
      }
    }

    allData.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || String(b.id).localeCompare(String(a.id)));

    let mapped = allData.map((order: any) => ({
      ...order,
      ...(order.order_category === 'standard' ? { direction: groceryDirection(order) } : {}),
      total_order_amount: Number(order.total_amount) || 0,
    }));

    const isCustomerSubmittedOrder = (order: any) => {
      const profile = Array.isArray(order.profiles) ? order.profiles[0] : order.profiles;
      return profile?.role === 'customer';
    };

    const isReturnToSgOrder = (order: any) => {
      if (typeof order.is_return_to_sg === 'boolean') return order.is_return_to_sg;
      const notes = String(order.notes || '').toLocaleLowerCase('vi-VN');
      return order.order_category === 'standard'
        && Boolean(order.customer_id)
        && (isCustomerSubmittedOrder(order) || notes.includes('trả hàng lỗi về lại sg'));
    };

    if (filters.admin_confirmation_status === 'pending_customer') {
      mapped = mapped.filter((order: any) =>
        order.order_category === 'standard' && !isReturnToSgOrder(order) && isCustomerSubmittedOrder(order) && Boolean(order.sender_id) && !order.admin_confirmed_at,
      );
    }

    if (filters.admin_confirmation_status === 'return_to_sg') {
      mapped = mapped.filter((order: any) =>
        order.order_category === 'standard' && isReturnToSgOrder(order),
      );
    }

    if (filters.admin_confirmation_status === 'official') {
      mapped = mapped.filter((order: any) =>
        !isReturnToSgOrder(order) && (!isCustomerSubmittedOrder(order) || Boolean(order.admin_confirmed_at)),
      );
    }

    if (actor && !goodsScopeFullAccess(actor.role)) {
      const isStaff = goodsScopeIsStaffRole(actor.role);
      if (isStaff || isDriver) {
        mapped = mapped.filter((row: any) => importOrderRowMatchesGoodsScope(row, actor, driverScope));
      }
    }

    const history = filterGroceryHistory(mapped, filters.history_search, filters.history_filters);
    if (filters.history_search !== undefined || filters.history_filters !== undefined) mapped = history.data;
    const vegetableFilterOptions = { suppliers: new Set<string>(), vehicles: new Set<string>(), receivers: new Set<string>() };
    if (isVegOnly) {
      for (const row of mapped) {
        const supplier = row.customers?.name || row.sender_name;
        if (supplier) vegetableFilterOptions.suppliers.add(supplier);
        if (row.license_plate) row.license_plate.split(', ').forEach((plate: string) => vegetableFilterOptions.vehicles.add(plate));
        for (const delivery of row.delivery_orders || []) {
          for (const assignment of delivery.delivery_vehicles || []) {
            if (assignment.vehicles?.license_plate) assignment.vehicles.license_plate.split(', ').forEach((plate: string) => vegetableFilterOptions.vehicles.add(plate));
          }
        }
        vegetableFilterOptions.receivers.add(row.selected_alias || row.receiver_name || row.profiles?.full_name || '-');
      }
      const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();
      const supplierSearch = normalize(String(filters.supplier_search || ''));
      if (supplierSearch) mapped = mapped.filter(row => normalize(row.customers?.name || row.sender_name || 'Chưa rõ chủ vựa').includes(supplierSearch));
    }

    const selected = mapped.slice(offset, offset + limit);
    const vegetableDates = [...new Set(selected.filter(row => row.order_category === 'vegetable').map(row => row.order_date).filter(Boolean))];
    const ranks = new Map<string, number | undefined>();
    const hydrated = new Map<string, any>();

    await Promise.all([
      (async () => {
        if (!vegetableDates.length) return;
        const population = await withPgFallback(
          () => fetchVegetableRankPopulationViaPg(vegetableDates),
          async () => {
            const acc: any[] = [];
            for (let dateOffset = 0; dateOffset < vegetableDates.length; dateOffset += 100) {
              for (let from = 0; ; from += 500) {
                const { data, error } = await measureOrderRead(supabaseService.from('vegetable_orders')
                  .select('id, order_date, created_at, driver_name, received_by, admin_confirmed_at, profiles:profiles!received_by(role), delivery_orders(delivery_vehicles(driver_id, profiles!driver_id(full_name)))')
                  .is('deleted_at', null)
                  .in('order_date', vegetableDates.slice(dateOffset, dateOffset + 100))
                  .order('created_at', { ascending: true }).order('id', { ascending: true })
                  .range(from, from + 499));
                if (error) throw error;
                acc.push(...(data || []));
                if (!data || data.length < 500) break;
              }
            }
            return acc;
          },
          'importOrders.vegetableRanks'
        );
        assignVegetableTaiRanksByDate(population);
        population.forEach(row => ranks.set(row.id, row.tai_rank));
      })(),
      ...(['standard', 'vegetable'] as const).map(async category => {
        const ids = selected.filter(row => row.order_category === category).map(row => row.id);
        if (!ids.length) return;
        const table = category === 'standard' ? 'import_orders' : 'vegetable_orders';
        const items = category === 'standard' ? 'import_order_items' : 'vegetable_order_items';

        const rows = await withPgFallback(
          () => fetchHydratedImportRowsViaPg(table, ids),
          async () => {
            const acc: any[] = [];
            for (let from = 0; from < ids.length; from += 100) {
              const { data, error } = await measureOrderRead(buildQuery(table, items, 0, true).in('id', ids.slice(from, from + 100)));
              if (error) throw error;
              acc.push(...((data || []) as any[]));
            }
            return acc;
          },
          `importOrders.hydrate.${category}`
        );
        for (const row of rows) hydrated.set(`${category}:${row.id}`, row);
      }),
    ]);

    const data = selected.flatMap(row => {
      const detail = hydrated.get(`${row.order_category}:${row.id}`);
      if (!detail || (actor && !importOrderRowMatchesGoodsScope(detail, actor, driverScope))) return [];
      const result = { ...detail, order_category: row.order_category, total_order_amount: Number(detail.total_amount) || 0 };
      if (row.order_category === 'standard') result.direction = groceryDirection(detail);
      else {
        result.import_order_items = detail.vegetable_order_items;
        delete result.vegetable_order_items;
        result.tai_rank = ranks.get(row.id) ?? null;
      }
      return [result];
    });

    return {
      filterOptions: history.filterOptions,
      ...(isVegOnly ? { vegetableFilterOptions: {
        suppliers: [...vegetableFilterOptions.suppliers], vehicles: [...vegetableFilterOptions.vehicles], receivers: [...vegetableFilterOptions.receivers],
      } } : {}),
      data,
      total: mapped.length,
      page,
      pageSize,
    };
  };

  if (!isOrderReadCacheEnabled()) {
    return execute();
  }

  const actorScope = !actor || goodsScopeFullAccess(actor.role) || (!goodsScopeIsStaffRole(actor.role) && !goodsScopeIsDriverRole(actor.role))
    ? 'full'
    : `u:${actor.id}:${actor.role}`;
  const cacheKey = `${actorScope}|${JSON.stringify(filters || {})}`;
  return importListCache.getOrSet(cacheKey, execute);
}
