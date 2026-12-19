import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { measureOrderRead } from '../../utils/orderReadMetrics';
import { deliveryInventoryCache, deliveryListCache, isOrderReadCacheEnabled } from '../../utils/orderReadCache';
import type { UserPayload } from '../../types';
import { groceryDirection, sourceMatchesDirections, type GroceryDirection } from '../../utils/groceryDirection';
import {
  deliveryOrderRowMatchesGoodsScope,
  fetchDriverScopeForUser,
  goodsScopeFullAccess,
  goodsScopeIsDriverRole,
  goodsScopeIsStaffRole,
  importOrderRowMatchesGoodsScope,
  type DriverScope,
} from '../../utils/goodsScope';

function deliverySelect(orderCategory?: string, compact = false): string {
  if (compact) {
    const source = 'deleted_at, received_by, license_plate, driver_name, is_return_to_sg, admin_confirmed_at, receiver_name, selected_alias, total_amount, payment_status, profiles:profiles!received_by(full_name, role)';
    const relations = ['id, status, delivery_date, created_at, order_category, product_name, import_order_id, vegetable_order_id'];
    if (orderCategory !== 'vegetable') relations.push(`import_orders(${source}, customers:customers!import_orders_customer_id_fkey(name))`);
    if (orderCategory !== 'standard') relations.push(`vegetable_orders(${source.replace('is_return_to_sg, ', '')}, customers:customers!vegetable_orders_customer_id_fkey(name))`);
    relations.push('delivery_vehicles(driver_id, vehicle_id, profiles:profiles!delivery_vehicles_driver_id_fkey(full_name), vehicles(license_plate))');
    return relations.join(', ');
  }
  const relations = ['*'];
  if (orderCategory !== 'vegetable') relations.push('import_orders(order_code, order_date, order_time, created_at, sender_name, sender_id, receiver_name, receiver_phone, customer_id, selected_alias, is_return_to_sg, license_plate, driver_name, received_by, admin_confirmed_at, customers:customers!import_orders_customer_id_fkey(name, phone), sender_customers:customers!import_orders_sender_id_fkey(name, phone), total_amount, payment_status, profiles:profiles!received_by(full_name, role), receipt_image_url, receipt_image_urls, import_order_items(id, image_url, image_urls, products(name)), deleted_at)');
  if (orderCategory !== 'standard') relations.push('vegetable_orders(order_code, order_date, order_time, created_at, sender_name, sender_id, receiver_name, receiver_phone, customer_id, selected_alias, license_plate, driver_name, received_by, customers:customers!vegetable_orders_customer_id_fkey(name, phone), sender_customers:customers!vegetable_orders_sender_id_fkey(name, phone), total_amount, payment_status, profiles:profiles!received_by(full_name), receipt_image_url, receipt_image_urls, vegetable_order_items(id, image_url, image_urls, products(name)), deleted_at)');
  relations.push('delivery_vehicles(*, profiles:profiles!delivery_vehicles_driver_id_fkey(full_name, phone), vehicles(license_plate, in_charge_id)), payment_collections(id, status, vehicle_id, delivery_vehicle_id, expected_amount, collected_amount, image_url)');
  return relations.join(', ');
}

function deliverySourceIsSoftDeleted(row: any): boolean {
  const io = row?.import_orders;
  const vo = row?.vegetable_orders;
  const ioDel = Array.isArray(io) ? io[0]?.deleted_at : io?.deleted_at;
  const voDel = Array.isArray(vo) ? vo[0]?.deleted_at : vo?.deleted_at;
  return Boolean(ioDel || voDel);
}

function pickDeliveryRelation(relation: any): any {
  if (Array.isArray(relation)) return relation[0];
  return relation || undefined;
}

function getDeliveryReceiverForGroup(row: any): string {
  const src = pickDeliveryRelation(row?.import_orders) || pickDeliveryRelation(row?.vegetable_orders);
  if (!src) return '-';
  if (src.is_return_to_sg) return src.receiver_name?.trim() || '-';
  if (row?.status === 'hang_o_sg' && src.selected_alias) return src.selected_alias;
  return src.customers?.name || src.receiver_name?.trim() || src.profiles?.full_name || '-';
}

function getDeliveryScopeGroupKey(row: any): string {
  if (row?.status === 'hang_o_sg') return `single:${row?.id}`;
  const src = pickDeliveryRelation(row?.import_orders) || pickDeliveryRelation(row?.vegetable_orders);
  if (Number(src?.total_amount) > 0 && src?.payment_status !== 'paid') return `single:${row?.id}`;
  const deliveryDate = row?.delivery_date || 'N/A';
  const category = row?.order_category || 'standard';
  const receiver = getDeliveryReceiverForGroup(row);
  const product = (row?.product_name || '').trim();
  return `${deliveryDate}|${category}|${src ? groceryDirection(src) : 'unknown'}|${receiver}|${product}`;
}

function eligibleDeliveryRows(rows: any[], actor?: UserPayload, driverScope: DriverScope | null = null, directions?: readonly GroceryDirection[]) {
  let data = rows.filter(row => !deliverySourceIsSoftDeleted(row) && (row.vegetable_order_id || sourceMatchesDirections(row.import_orders, directions)));
  data = data.filter(row => {
    if ((row.order_category || 'standard') !== 'standard') return true;
    const source = pickDeliveryRelation(row.import_orders);
    if (source?.is_return_to_sg || source?.profiles?.role !== 'customer') return true;
    return Boolean(source.admin_confirmed_at);
  });
  if (actor && !goodsScopeFullAccess(actor.role) && (goodsScopeIsStaffRole(actor.role) || goodsScopeIsDriverRole(actor.role))) {
    const keys = new Set(data.filter(row => deliveryOrderRowMatchesGoodsScope(row, actor, driverScope)).map(getDeliveryScopeGroupKey));
    data = data.filter(row => keys.has(getDeliveryScopeGroupKey(row)));
  }
  return data;
}

function buildDeliveryActorCacheScope(actor?: UserPayload): string {
  if (!actor || goodsScopeFullAccess(actor.role)) return 'full';
  if (!goodsScopeIsStaffRole(actor.role) && !goodsScopeIsDriverRole(actor.role)) return 'full';
  return `u:${actor.id}:${actor.role}`;
}

async function listDeliveryOrdersViaPg(
  startDate?: string,
  endDate?: string,
  orderCategory?: string,
  actor?: UserPayload,
  driverScope: DriverScope | null = null,
  directions?: readonly GroceryDirection[],
  includeExportPaymentStatus = true
): Promise<any[]> {
  const includeImport = orderCategory !== 'vegetable';
  const includeVeg = orderCategory !== 'standard';
  const params: any[] = [];
  const whereClauses: string[] = [];

  if (orderCategory) {
    params.push(orderCategory);
    whereClauses.push(`d.order_category = $${params.length}`);
  }

  if (startDate) {
    const startT = `${startDate}T00:00:00.000Z`;
    const endDateStr = endDate || startDate;
    const endT = `${endDateStr}T23:59:59.999Z`;
    params.push(startT, endT);
    const pStart = params.length - 1;
    const pEnd = params.length;
    whereClauses.push(
      `((d.confirmed_at >= $${pStart}::timestamptz AND d.confirmed_at <= $${pEnd}::timestamptz) OR (d.created_at >= $${pStart}::timestamptz AND d.created_at <= $${pEnd}::timestamptz))`
    );
  } else {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    params.push(sevenDaysAgo.toISOString());
    whereClauses.push(`d.created_at >= $${params.length}::timestamptz`);
  }

  // Push soft-deleted source filter into Postgres so deleted rows never burn Egress
  if (includeImport) {
    whereClauses.push(`(d.import_order_id IS NULL OR io.deleted_at IS NULL)`);
  }
  if (includeVeg) {
    whereClauses.push(`(d.vegetable_order_id IS NULL OR vo.deleted_at IS NULL)`);
  }

  // Push single-direction filter into Postgres for standard orders
  if (includeImport && directions) {
    if (directions.length === 0) {
      whereClauses.push(`d.vegetable_order_id IS NOT NULL`);
    } else if (directions.length === 1) {
      params.push(directions[0] === 'duc_trong_to_sg');
      whereClauses.push(`(d.vegetable_order_id IS NOT NULL OR io.is_return_to_sg = $${params.length})`);
    }
  }

  const importObjSql = includeImport
    ? `CASE WHEN io.id IS NOT NULL THEN jsonb_build_object(
         'order_code', io.order_code,
         'order_date', io.order_date,
         'order_time', io.order_time,
         'created_at', io.created_at,
         'sender_name', io.sender_name,
         'sender_id', io.sender_id,
         'receiver_name', io.receiver_name,
         'receiver_phone', io.receiver_phone,
         'customer_id', io.customer_id,
         'selected_alias', io.selected_alias,
         'is_return_to_sg', io.is_return_to_sg,
         'license_plate', io.license_plate,
         'driver_name', io.driver_name,
         'received_by', io.received_by,
         'admin_confirmed_at', io.admin_confirmed_at,
         'total_amount', io.total_amount,
         'payment_status', io.payment_status,
         'receipt_image_url', io.receipt_image_url,
         'receipt_image_urls', io.receipt_image_urls,
         'deleted_at', io.deleted_at,
         'customers', CASE WHEN ic.id IS NOT NULL THEN jsonb_build_object('name', ic.name, 'phone', ic.phone) ELSE NULL END,
         'sender_customers', CASE WHEN isc.id IS NOT NULL THEN jsonb_build_object('name', isc.name, 'phone', isc.phone) ELSE NULL END,
         'profiles', CASE WHEN ip.id IS NOT NULL THEN jsonb_build_object('full_name', ip.full_name, 'role', ip.role) ELSE NULL END,
         'import_order_items', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', ioi.id,
             'image_url', ioi.image_url,
             'image_urls', ioi.image_urls,
             'products', CASE WHEN pr.id IS NOT NULL THEN jsonb_build_object('name', pr.name) ELSE NULL END
           ))
           FROM public.import_order_items ioi
           LEFT JOIN public.products pr ON pr.id = ioi.product_id
           WHERE ioi.import_order_id = io.id
         ), '[]'::jsonb)
       ) ELSE NULL END`
    : 'NULL::jsonb';

  const vegObjSql = includeVeg
    ? `CASE WHEN vo.id IS NOT NULL THEN jsonb_build_object(
         'order_code', vo.order_code,
         'order_date', vo.order_date,
         'order_time', vo.order_time,
         'created_at', vo.created_at,
         'sender_name', vo.sender_name,
         'sender_id', vo.sender_id,
         'receiver_name', vo.receiver_name,
         'receiver_phone', vo.receiver_phone,
         'customer_id', vo.customer_id,
         'selected_alias', vo.selected_alias,
         'license_plate', vo.license_plate,
         'driver_name', vo.driver_name,
         'received_by', vo.received_by,
         'total_amount', vo.total_amount,
         'payment_status', vo.payment_status,
         'receipt_image_url', vo.receipt_image_url,
         'receipt_image_urls', vo.receipt_image_urls,
         'deleted_at', vo.deleted_at,
         'customers', CASE WHEN vc.id IS NOT NULL THEN jsonb_build_object('name', vc.name, 'phone', vc.phone) ELSE NULL END,
         'sender_customers', CASE WHEN vsc.id IS NOT NULL THEN jsonb_build_object('name', vsc.name, 'phone', vsc.phone) ELSE NULL END,
         'profiles', CASE WHEN vp.id IS NOT NULL THEN jsonb_build_object('full_name', vp.full_name) ELSE NULL END,
         'vegetable_order_items', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', voi.id,
             'image_url', voi.image_url,
             'image_urls', voi.image_urls,
             'products', CASE WHEN pr.id IS NOT NULL THEN jsonb_build_object('name', pr.name) ELSE NULL END
           ))
           FROM public.vegetable_order_items voi
           LEFT JOIN public.products pr ON pr.id = voi.product_id
           WHERE voi.vegetable_order_id = vo.id
         ), '[]'::jsonb)
       ) ELSE NULL END`
    : 'NULL::jsonb';

  const sql = `
    SELECT
      to_jsonb(d)
      || jsonb_build_object(
        ${includeImport ? `'import_orders', ${importObjSql},` : ''}
        ${includeVeg ? `'vegetable_orders', ${vegObjSql},` : ''}
        'delivery_vehicles', COALESCE((
          SELECT jsonb_agg(
            to_jsonb(dv) || jsonb_build_object(
              'profiles', CASE WHEN dp.id IS NOT NULL THEN jsonb_build_object('full_name', dp.full_name, 'phone', dp.phone) ELSE NULL END,
              'vehicles', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('license_plate', v.license_plate, 'in_charge_id', v.in_charge_id) ELSE NULL END
            )
          )
          FROM public.delivery_vehicles dv
          LEFT JOIN public.profiles dp ON dp.id = dv.driver_id
          LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
          WHERE dv.delivery_order_id = d.id
        ), '[]'::jsonb),
        'payment_collections', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', pc.id,
            'status', pc.status,
            'vehicle_id', pc.vehicle_id,
            'delivery_vehicle_id', pc.delivery_vehicle_id,
            'expected_amount', pc.expected_amount,
            'collected_amount', pc.collected_amount,
            'image_url', pc.image_url
          ))
          FROM public.payment_collections pc
          WHERE pc.delivery_order_id = d.id
        ), '[]'::jsonb)
        ${includeExportPaymentStatus ? `,'__export_payment_status', eo_latest.payment_status` : ''}
      ) AS row_json
    FROM public.delivery_orders d
    ${includeImport ? `
      LEFT JOIN public.import_orders io ON io.id = d.import_order_id
      LEFT JOIN public.customers ic ON ic.id = io.customer_id
      LEFT JOIN public.customers isc ON isc.id = io.sender_id
      LEFT JOIN public.profiles ip ON ip.id = io.received_by
    ` : ''}
    ${includeVeg ? `
      LEFT JOIN public.vegetable_orders vo ON vo.id = d.vegetable_order_id
      LEFT JOIN public.customers vc ON vc.id = vo.customer_id
      LEFT JOIN public.customers vsc ON vsc.id = vo.sender_id
      LEFT JOIN public.profiles vp ON vp.id = vo.received_by
    ` : ''}
    ${includeExportPaymentStatus ? `
      LEFT JOIN LATERAL (
        SELECT eo.payment_status
        FROM public.export_orders eo
        WHERE eo.product_id = d.id::text
        ORDER BY eo.created_at DESC
        LIMIT 1
      ) eo_latest ON true
    ` : ''}
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY d.delivery_date DESC NULLS LAST, d.created_at DESC, d.id DESC
  `;

  const { data: rows } = await measureOrderRead(
    pgQuery<{ row_json: any }>(sql, params).then((r) => ({ data: r.rows })),
    'delivery'
  );

  const rawData = (rows || []).map((r) => r.row_json);
  const eligible = eligibleDeliveryRows(rawData, actor, driverScope, directions);

  return eligible.map((row: any) => {
    const exportStatus = includeExportPaymentStatus ? (row.__export_payment_status ?? undefined) : undefined;
    if ('__export_payment_status' in row) delete row.__export_payment_status;
    return {
      ...row,
      direction: row.import_orders ? groceryDirection(Array.isArray(row.import_orders) ? row.import_orders[0] : row.import_orders) : undefined,
      export_order_payment_status: exportStatus !== undefined ? (exportStatus || 'unpaid') : undefined,
    };
  });
}

async function listDeliveryOrdersViaSupabase(
  startDate?: string,
  endDate?: string,
  orderCategory?: string,
  actor?: UserPayload,
  driverScope: DriverScope | null = null,
  directions?: readonly GroceryDirection[],
  includeExportPaymentStatus = true
): Promise<any[]> {
  const compact = Boolean((actor && !goodsScopeFullAccess(actor.role) && (goodsScopeIsStaffRole(actor.role) || goodsScopeIsDriverRole(actor.role))) || (orderCategory !== 'vegetable' && directions && directions.length < 2));
  const selectClause = deliverySelect(orderCategory, compact);

  const pageSize = 1000;
  const rawData: any[] = [];

  for (let from = 0; ; from += pageSize) {
    let query = supabaseService
      .from('delivery_orders')
      .select(selectClause)
      .order('delivery_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + pageSize - 1);

    if (orderCategory) query = query.eq('order_category', orderCategory);

    if (startDate) {
      const startT = `${startDate}T00:00:00.000Z`;
      const endDateStr = endDate || startDate;
      const endT = `${endDateStr}T23:59:59.999Z`;
      query = query.or(`and(confirmed_at.gte.${startT},confirmed_at.lte.${endT}),and(created_at.gte.${startT},created_at.lte.${endT})`);
    } else {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      query = query.gte('created_at', sevenDaysAgo.toISOString());
    }

    const { data: pageData, error } = await measureOrderRead(query, 'delivery');
    if (error) throw error;

    rawData.push(...(pageData || []));
    if (!pageData || pageData.length < pageSize) break;
  }

  let data = eligibleDeliveryRows(rawData, actor, driverScope, directions);

  if (compact && data.length) {
    const hydrated = new Map<string, any>();
    for (let from = 0; from < data.length; from += 400) {
      const batches = await Promise.all(Array.from({ length: Math.ceil(Math.min(400, data.length - from) / 100) }, async (_, index) => {
        const ids = data.slice(from + index * 100, from + (index + 1) * 100).map(row => row.id);
        const { data: rows, error } = await measureOrderRead(supabaseService.from('delivery_orders').select(deliverySelect(orderCategory)).in('id', ids).range(0, 99), 'hydrate');
        if (error) throw error;
        return rows || [];
      }));
      batches.flat().forEach((row: any) => hydrated.set(row.id, row));
    }
    data = eligibleDeliveryRows(data.flatMap(row => hydrated.has(row.id) ? [hydrated.get(row.id)] : []), actor, driverScope, directions);
  }

  if (data.length === 0) return data;

  const deliveryIds = data.map((row: any) => row.id).filter(Boolean);
  if (deliveryIds.length === 0) return data;

  const chunkSize = 100;
  let exportOrders: any[] = [];
  if (includeExportPaymentStatus) {
    for (let i = 0; i < deliveryIds.length; i += chunkSize * 4) {
      const batches = await Promise.all(Array.from({ length: Math.ceil(Math.min(chunkSize * 4, deliveryIds.length - i) / chunkSize) }, async (_, index) => {
        const chunk = deliveryIds.slice(i + index * chunkSize, i + (index + 1) * chunkSize);
        const { data: chunkData, error: exportOrdersError } = await measureOrderRead(supabaseService
          .from('export_orders')
          .select('product_id, payment_status, created_at')
          .in('product_id', chunk)
          .order('created_at', { ascending: false }), 'payments');

        if (exportOrdersError) throw exportOrdersError;
        return chunkData || [];
      }));
      for (const batch of batches) exportOrders.push(...batch);
    }
  }

  const paymentStatusByDeliveryId = new Map<string, 'unpaid' | 'partial' | 'paid'>();
  (exportOrders || []).forEach((row: any) => {
    if (!row.product_id || paymentStatusByDeliveryId.has(row.product_id)) return;
    paymentStatusByDeliveryId.set(row.product_id, row.payment_status || 'unpaid');
  });

  return data.map((row: any) => ({
    ...row,
    direction: row.import_orders ? groceryDirection(Array.isArray(row.import_orders) ? row.import_orders[0] : row.import_orders) : undefined,
    export_order_payment_status: paymentStatusByDeliveryId.get(row.id),
  }));
}

export async function listDeliveryOrders(startDate?: string, endDate?: string, orderCategory?: string, actor?: UserPayload, directions?: readonly GroceryDirection[], includeExportPaymentStatus = true) {
  const execute = async () => {
    let driverScope: DriverScope | null = null;
    if (actor && goodsScopeIsDriverRole(actor.role) && !goodsScopeFullAccess(actor.role)) {
      driverScope = await fetchDriverScopeForUser(actor.id);
    }
    return withPgFallback(
      () => listDeliveryOrdersViaPg(startDate, endDate, orderCategory, actor, driverScope, directions, includeExportPaymentStatus),
      () => listDeliveryOrdersViaSupabase(startDate, endDate, orderCategory, actor, driverScope, directions, includeExportPaymentStatus),
      'delivery.listDeliveryOrders'
    );
  };

  if (!isOrderReadCacheEnabled()) {
    return execute();
  }

  const dirKey = directions ? [...directions].sort().join(',') : 'all';
  const cacheKey = `${orderCategory || 'all'}|${startDate || '7d'}|${endDate || ''}|${dirKey}|${includeExportPaymentStatus ? '1' : '0'}|${buildDeliveryActorCacheScope(actor)}`;
  return deliveryListCache.getOrSet(cacheKey, execute);
}

async function listDeliveryInventoryViaPg(orderCategory?: string, actor?: UserPayload, directions?: readonly GroceryDirection[]): Promise<any[]> {
  const fetchVeg = !orderCategory || orderCategory === 'vegetable';
  const fetchStd = !orderCategory || orderCategory === 'standard';
  const isDriver = Boolean(actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsDriverRole(actor.role));
  const isStaffOnly = Boolean(actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsStaffRole(actor.role) && !isDriver);

  const buildInventorySql = (table: 'import_orders' | 'vegetable_orders') => {
    const fkCol = table === 'import_orders' ? 'import_order_id' : 'vegetable_order_id';
    const params: any[] = [];
    const clauses = [`o.status = 'pending'`, `o.deleted_at IS NULL`];
    if (isStaffOnly && actor) {
      params.push(actor.id);
      clauses.push(`o.received_by = $${params.length}`);
    }
    if (table === 'import_orders' && directions) {
      if (directions.length === 0) return { sql: '', params: [] };
      if (directions.length === 1) {
        params.push(directions[0] === 'duc_trong_to_sg');
        clauses.push(`o.is_return_to_sg = $${params.length}`);
      }
    }
    const sql = `
      SELECT
        to_jsonb(o) || jsonb_build_object(
          'warehouses', CASE WHEN w.id IS NOT NULL THEN jsonb_build_object('name', w.name) ELSE NULL END,
          'delivery_orders', COALESCE((
            SELECT jsonb_agg(
              to_jsonb(d) || jsonb_build_object(
                'delivery_vehicles', COALESCE((
                  SELECT jsonb_agg(
                    to_jsonb(dv) || jsonb_build_object(
                      'vehicles', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('license_plate', v.license_plate) ELSE NULL END,
                      'profiles', CASE WHEN dp.id IS NOT NULL THEN jsonb_build_object('full_name', dp.full_name) ELSE NULL END
                    )
                  )
                  FROM public.delivery_vehicles dv
                  LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
                  LEFT JOIN public.profiles dp ON dp.id = dv.driver_id
                  WHERE dv.delivery_order_id = d.id
                ), '[]'::jsonb)
              )
            )
            FROM public.delivery_orders d
            WHERE d.${fkCol} = o.id
          ), '[]'::jsonb)
        ) AS row_json
      FROM public.${table} o
      LEFT JOIN public.warehouses w ON w.id = o.warehouse_id
      WHERE ${clauses.join(' AND ')}
    `;
    return { sql, params };
  };

  const stdSpec = fetchStd ? buildInventorySql('import_orders') : { sql: '', params: [] };
  const vegSpec = fetchVeg ? buildInventorySql('vegetable_orders') : { sql: '', params: [] };

  const [stdRows, vegRows, driverScope] = await Promise.all([
    stdSpec.sql ? pgQuery<{ row_json: any }>(stdSpec.sql, stdSpec.params).then((r) => r.rows.map((x) => x.row_json)) : Promise.resolve([]),
    vegSpec.sql ? pgQuery<{ row_json: any }>(vegSpec.sql, vegSpec.params).then((r) => r.rows.map((x) => x.row_json)) : Promise.resolve([]),
    isDriver && actor ? fetchDriverScopeForUser(actor.id) : Promise.resolve(null),
  ]);

  let allData: any[] = [
    ...stdRows.filter((d) => sourceMatchesDirections(d, directions)).map((d) => ({ ...d, order_category: 'standard', direction: groceryDirection(d) })),
    ...vegRows.map((d) => ({ ...d, order_category: 'vegetable' })),
  ];

  if (actor && !goodsScopeFullAccess(actor.role) && (goodsScopeIsStaffRole(actor.role) || isDriver)) {
    allData = allData.filter((row: any) => importOrderRowMatchesGoodsScope(row, actor, driverScope));
  }

  return allData;
}

async function listDeliveryInventoryViaSupabase(orderCategory?: string, actor?: UserPayload, directions?: readonly GroceryDirection[]): Promise<any[]> {
  const fetchVeg = !orderCategory || orderCategory === 'vegetable';
  const fetchStd = !orderCategory || orderCategory === 'standard';
  const isDriver = Boolean(actor && !goodsScopeFullAccess(actor.role) && goodsScopeIsDriverRole(actor.role));

  const nestedDv =
    'delivery_orders(*, delivery_vehicles(*, vehicles(license_plate), profiles(full_name)))';

  const [stdRes, vegRes, driverScope] = await Promise.all([
    fetchStd
      ? supabaseService.from('import_orders').select(`*, warehouses(name), ${nestedDv}`).eq('status', 'pending').is('deleted_at', null)
      : Promise.resolve({ data: null, error: null }),
    fetchVeg
      ? supabaseService.from('vegetable_orders').select(`*, warehouses(name), ${nestedDv}`).eq('status', 'pending').is('deleted_at', null)
      : Promise.resolve({ data: null, error: null }),
    isDriver && actor ? fetchDriverScopeForUser(actor.id) : Promise.resolve(null),
  ]);

  if (stdRes.error) throw stdRes.error;
  if (vegRes.error) throw vegRes.error;

  let allData: any[] = [];
  if (stdRes.data) {
    allData = allData.concat(stdRes.data.filter((d: any) => sourceMatchesDirections(d, directions)).map((d: any) => ({ ...d, order_category: 'standard', direction: groceryDirection(d) })));
  }
  if (vegRes.data) {
    allData = allData.concat(vegRes.data.map((d: any) => ({ ...d, order_category: 'vegetable' })));
  }

  if (actor && !goodsScopeFullAccess(actor.role)) {
    const isStaff = goodsScopeIsStaffRole(actor.role);
    if (isStaff || isDriver) {
      allData = allData.filter((row: any) => importOrderRowMatchesGoodsScope(row, actor, driverScope));
    }
  }

  return allData;
}

export async function listDeliveryInventory(orderCategory?: string, actor?: UserPayload, directions?: readonly GroceryDirection[]) {
  const execute = () =>
    withPgFallback(
      () => listDeliveryInventoryViaPg(orderCategory, actor, directions),
      () => listDeliveryInventoryViaSupabase(orderCategory, actor, directions),
      'delivery.listDeliveryInventory'
    );

  if (!isOrderReadCacheEnabled()) {
    return execute();
  }

  const dirKey = directions ? [...directions].sort().join(',') : 'all';
  const cacheKey = `inv|${orderCategory || 'all'}|${dirKey}|${buildDeliveryActorCacheScope(actor)}`;
  return deliveryInventoryCache.getOrSet(cacheKey, execute);
}
