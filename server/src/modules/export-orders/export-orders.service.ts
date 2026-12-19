import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { measureOrderRead } from '../../utils/orderReadMetrics';
import { exportListCache, invalidateOrderReadCaches, isOrderReadCacheEnabled } from '../../utils/orderReadCache';
import { getPagination, getPaginationMeta } from '../../utils/pagination';
import type { UserPayload } from '../../types';
import {
  exportOrderRowMatchesGoodsScope,
  fetchDriverScopeForUser,
  goodsScopeFullAccess,
  goodsScopeIsDriverRole,
  goodsScopeIsStaffRole,
  type DriverScope,
} from '../../utils/goodsScope';
import { groceryDirection, sourceMatchesDirections } from '../../utils/groceryDirection';

function deliverySourceSoftDeleted(d: any): boolean {
  const io = d?.import_orders;
  const vo = d?.vegetable_orders;
  const ioDel = Array.isArray(io) ? io[0]?.deleted_at : io?.deleted_at;
  const voDel = Array.isArray(vo) ? vo[0]?.deleted_at : vo?.deleted_at;
  return Boolean(ioDel || voDel);
}

async function getAllExportOrdersViaPg(filters: any, actor?: UserPayload) {
  const page = Math.max(1, Math.floor(Number(filters.page) || 1));
  const limit = Math.max(1, Math.min(9999, Math.floor(Number(filters.limit) || 50)));
  const { offset } = getPagination(page, limit);

  const needScope = Boolean(
    actor &&
    !goodsScopeFullAccess(actor.role) &&
    (goodsScopeIsStaffRole(actor.role) || goodsScopeIsDriverRole(actor.role))
  );
  const directions: string[] | undefined = filters.direction ? [filters.direction] : filters.allowedDirections;

  const params: any[] = [];
  const clauses: string[] = [];

  if (filters.date) {
    params.push(filters.date);
    clauses.push(`eo.export_date = $${params.length}::date`);
  }
  if (filters.customer_id) {
    params.push(filters.customer_id);
    clauses.push(`eo.customer_id = $${params.length}::uuid`);
  }
  if (filters.dateFrom) {
    params.push(filters.dateFrom);
    clauses.push(`eo.export_date >= $${params.length}::date`);
  }
  if (filters.dateTo) {
    params.push(filters.dateTo);
    clauses.push(`eo.export_date <= $${params.length}::date`);
  }

  // Exclude rows whose linked import_orders / vegetable_orders are soft-deleted
  clauses.push(`(d.id IS NULL OR ((io.id IS NULL OR io.deleted_at IS NULL) AND (vo.id IS NULL OR vo.deleted_at IS NULL)))`);

  // Direction predicate matching sourceMatchesDirections
  if (directions) {
    if (directions.length === 0) {
      clauses.push('FALSE');
    } else if (directions.length === 1) {
      params.push(directions[0] === 'duc_trong_to_sg');
      clauses.push(`(eo.product_id IS NOT NULL AND d.id IS NOT NULL AND io.id IS NOT NULL AND COALESCE(io.is_return_to_sg, false) = $${params.length})`);
    } else if (filters.direction) {
      params.push(filters.direction === 'duc_trong_to_sg');
      clauses.push(`(eo.product_id IS NOT NULL AND d.id IS NOT NULL AND io.id IS NOT NULL AND COALESCE(io.is_return_to_sg, false) = $${params.length})`);
    }
  }

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const canPaginateInSql = !needScope && !filters.search;

  const driverScopePromise: Promise<DriverScope | null> =
    actor && goodsScopeIsDriverRole(actor.role) && !goodsScopeFullAccess(actor.role)
      ? fetchDriverScopeForUser(actor.id)
      : Promise.resolve(null);

  if (canPaginateInSql) {
    params.push(limit, offset);
    const pLimit = params.length - 1;
    const pOffset = params.length;

    const sql = `
      SELECT
        COUNT(*) OVER()::int AS __total_count,
        to_jsonb(eo) || jsonb_build_object(
          'profiles', CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('full_name', p.full_name) ELSE NULL END,
          'customers', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id', c.id, 'name', c.name, 'debt', c.debt) ELSE NULL END,
          'direction', CASE
            WHEN io.id IS NOT NULL THEN CASE WHEN COALESCE(io.is_return_to_sg, false) THEN 'duc_trong_to_sg' ELSE 'sg_to_duc_trong' END
            ELSE NULL
          END
        ) AS row_json
      FROM public.export_orders eo
      LEFT JOIN public.delivery_orders d ON d.id::text = eo.product_id
      LEFT JOIN public.import_orders io ON io.id = d.import_order_id
      LEFT JOIN public.vegetable_orders vo ON vo.id = d.vegetable_order_id
      LEFT JOIN public.profiles p ON p.id = eo.created_by
      LEFT JOIN public.customers c ON c.id = eo.customer_id
      ${whereSql}
      ORDER BY eo.created_at DESC, eo.id DESC
      LIMIT $${pLimit} OFFSET $${pOffset}
    `;

    const { data: rows } = await measureOrderRead(
      pgQuery<{ __total_count: number; row_json: any }>(sql, params).then((r) => ({ data: r.rows }))
    );

    const total = rows && rows.length > 0 ? Number(rows[0].__total_count || 0) : 0;
    const data = (rows || []).map((r) => {
      const row = r.row_json;
      if (row.direction === null) row.direction = undefined;
      return row;
    });
    return { data, meta: getPaginationMeta(total, page, limit) };
  }

  // Scoped or Vietnamese accent-insensitive search path: still 1 single pg.Pool SQL query (0 PostgREST chunks)
  const sql = `
    SELECT
      to_jsonb(eo) || jsonb_build_object(
        'profiles', CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('full_name', p.full_name) ELSE NULL END,
        'customers', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id', c.id, 'name', c.name, 'debt', c.debt) ELSE NULL END,
        'direction', CASE
          WHEN io.id IS NOT NULL THEN CASE WHEN COALESCE(io.is_return_to_sg, false) THEN 'duc_trong_to_sg' ELSE 'sg_to_duc_trong' END
          ELSE NULL
        END
      ) AS row_json,
      CASE WHEN d.id IS NOT NULL THEN jsonb_build_object(
        'id', d.id,
        'status', d.status,
        'import_orders', CASE WHEN io.id IS NOT NULL THEN jsonb_build_object('deleted_at', io.deleted_at, 'received_by', io.received_by, 'license_plate', io.license_plate, 'driver_name', io.driver_name, 'is_return_to_sg', io.is_return_to_sg) ELSE NULL END,
        'vegetable_orders', CASE WHEN vo.id IS NOT NULL THEN jsonb_build_object('deleted_at', vo.deleted_at, 'received_by', vo.received_by, 'license_plate', vo.license_plate, 'driver_name', vo.driver_name) ELSE NULL END,
        'delivery_vehicles', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'driver_id', dv.driver_id,
            'vehicle_id', dv.vehicle_id,
            'vehicles', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('license_plate', v.license_plate) ELSE NULL END
          ))
          FROM public.delivery_vehicles dv
          LEFT JOIN public.vehicles v ON v.id = dv.vehicle_id
          WHERE dv.delivery_order_id = d.id
        ), '[]'::jsonb)
      ) ELSE NULL END AS delivery_meta
    FROM public.export_orders eo
    LEFT JOIN public.delivery_orders d ON d.id::text = eo.product_id
    LEFT JOIN public.import_orders io ON io.id = d.import_order_id
    LEFT JOIN public.vegetable_orders vo ON vo.id = d.vegetable_order_id
    LEFT JOIN public.profiles p ON p.id = eo.created_by
    LEFT JOIN public.customers c ON c.id = eo.customer_id
    ${whereSql}
    ORDER BY eo.created_at DESC, eo.id DESC
  `;

  const [{ data: rows }, driverScope] = await Promise.all([
    measureOrderRead(pgQuery<{ row_json: any; delivery_meta: any }>(sql, params).then((r) => ({ data: r.rows }))),
    driverScopePromise,
  ]);

  let filtered = (rows || []).filter(({ row_json, delivery_meta }) => {
    if (needScope && actor && !exportOrderRowMatchesGoodsScope(row_json, delivery_meta, actor, driverScope)) {
      return false;
    }
    return true;
  }).map(({ row_json }) => {
    if (row_json.direction === null) row_json.direction = undefined;
    return row_json;
  });

  if (filters.search) {
    const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
    const term = normalize(String(filters.search).trim());
    filtered = filtered.filter((row: any) => normalize(row.product_name || '').includes(term));
  }

  const total = filtered.length;
  return {
    data: filtered.slice(offset, offset + limit),
    meta: getPaginationMeta(total, page, limit),
  };
}

async function getAllExportOrdersViaSupabase(filters: any, actor?: UserPayload) {
  const page = Math.max(1, Math.floor(Number(filters.page) || 1));
  const limit = Math.max(1, Math.min(9999, Math.floor(Number(filters.limit) || 50)));
  const { offset } = getPagination(page, limit);

  const buildQuery = (hydrate = false) => {
    let query = supabaseService.from('export_orders').select(hydrate
      ? '*, profiles(full_name), customers(id, name, debt)'
      : 'id, product_id, product_name, created_at');

    if (filters.date) query = query.eq('export_date', filters.date);
    if (filters.customer_id) query = query.eq('customer_id', filters.customer_id);
    if (filters.dateFrom) query = query.gte('export_date', filters.dateFrom);
    if (filters.dateTo) query = query.lte('export_date', filters.dateTo);
    return query;
  };

  const data: any[] = [];
  for (let from = 0; ; from += 500) {
    const { data: rows, error } = await measureOrderRead(buildQuery().order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + 499));
    if (error) throw error;
    data.push(...(rows || []));
    if (!rows || rows.length < 500) break;
  }
  if (!data || data.length === 0) return { data: [], meta: getPaginationMeta(0, page, limit) };

  const deliveryIds = [...new Set(data.map((o: any) => o.product_id).filter(Boolean))] as string[];

  let filtered = data;
  if (deliveryIds.length > 0) {
    const CHUNK_SIZE = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < deliveryIds.length; i += CHUNK_SIZE) {
      chunks.push(deliveryIds.slice(i, i + CHUNK_SIZE));
    }

    const needScope = Boolean(
      actor &&
      !goodsScopeFullAccess(actor.role) &&
      (goodsScopeIsStaffRole(actor.role) || goodsScopeIsDriverRole(actor.role))
    );
    const deliverySelectCols = needScope
      ? 'id, import_orders(deleted_at, received_by, license_plate, driver_name, is_return_to_sg), vegetable_orders(deleted_at, received_by, license_plate, driver_name), delivery_vehicles(driver_id, vehicle_id, vehicles(license_plate))'
      : 'id, import_orders(deleted_at, is_return_to_sg), vegetable_orders(deleted_at)';

    const driverScopePromise: Promise<DriverScope | null> =
      actor && goodsScopeIsDriverRole(actor.role) && !goodsScopeFullAccess(actor.role)
        ? fetchDriverScopeForUser(actor.id)
        : Promise.resolve(null);

    const allDeliveries: any[] = [];
    for (let from = 0; from < chunks.length; from += 4) {
      const batches = await Promise.all(chunks.slice(from, from + 4).map(async chunk => {
        const { data: chunkDeliveries, error: delErr } = await measureOrderRead(supabaseService
          .from('delivery_orders')
          .select(deliverySelectCols)
          .in('id', chunk));

        if (delErr) {
          console.error('[ExportOrderService.getAll] delivery_orders chunk error:', JSON.stringify(delErr, null, 2));
          throw delErr;
        }
        return chunkDeliveries || [];
      }));
      batches.forEach(batch => allDeliveries.push(...batch));
    }

    const deliveryById = new Map(allDeliveries.map((d: any) => [d.id, d]));
    const driverScope = await driverScopePromise;

    filtered = data.filter((o: any) => {
      if (!o.product_id) return !filters.direction && (!filters.allowedDirections || filters.allowedDirections.length === 2);
      const d = deliveryById.get(o.product_id);
      if (!d) return !filters.direction && (!filters.allowedDirections || filters.allowedDirections.length === 2);
      const directions = filters.direction ? [filters.direction] : filters.allowedDirections;
      if (directions && !sourceMatchesDirections(d.import_orders, directions)) return false;
      if (deliverySourceSoftDeleted(d)) return false;
      if (needScope && actor && !exportOrderRowMatchesGoodsScope(o, d, actor, driverScope)) return false;
      return true;
    }).map((row: any) => {
      const source = deliveryById.get(row.product_id)?.import_orders;
      const resolved = Array.isArray(source) ? source[0] : source;
      return { ...row, direction: resolved ? groceryDirection(resolved) : undefined };
    });
  } else if (filters.direction || (filters.allowedDirections && filters.allowedDirections.length < 2)) {
    filtered = [];
  }

  if (filters.search) {
    const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').toLowerCase();
    const term = normalize(String(filters.search).trim());
    filtered = filtered.filter((row: any) => normalize(row.product_name || '').includes(term));
  }
  const total = filtered.length;
  const paginatedData = filtered.slice(offset, offset + limit);
  const hydrated = new Map<string, any>();
  for (let from = 0; from < paginatedData.length; from += 100) {
    const ids = paginatedData.slice(from, from + 100).map(row => row.id);
    const { data: rows, error } = await measureOrderRead(buildQuery(true).in('id', ids).range(0, 99));
    if (error) throw error;
    for (const row of (rows || []) as any[]) hydrated.set(row.id, row);
  }
  return {
    data: paginatedData.flatMap(row => {
      const detail = hydrated.get(row.id);
      return detail && detail.product_id === row.product_id ? [{ ...detail, direction: row.direction }] : [];
    }),
    meta: getPaginationMeta(total, page, limit),
  };
}

export class ExportOrderService {
  static async getAll(filters: any, actor?: UserPayload) {
    const execute = () =>
      withPgFallback(
        () => getAllExportOrdersViaPg(filters, actor),
        () => getAllExportOrdersViaSupabase(filters, actor),
        'exportOrders.getAll'
      );

    if (!isOrderReadCacheEnabled()) {
      return execute();
    }

    const actorScope = !actor || goodsScopeFullAccess(actor.role) || (!goodsScopeIsStaffRole(actor.role) && !goodsScopeIsDriverRole(actor.role))
      ? 'full'
      : `u:${actor.id}:${actor.role}`;
    const cacheKey = `${actorScope}|${JSON.stringify(filters || {})}`;
    return exportListCache.getOrSet(cacheKey, execute);
  }

  static async create(orderData: any, userId: string) {
    const { data, error } = await supabaseService
      .from('export_orders')
      .insert({
        ...orderData,
        created_by: userId,
      })
      .select()
      .single();

    if (error) throw error;
    invalidateOrderReadCaches('all');
    return data;
  }

  static async bulkDelete(ids: string[]) {
    const { error } = await supabaseService
      .from('export_orders')
      .delete()
      .in('id', ids);
    if (error) throw error;
    invalidateOrderReadCaches('all');
    return { deleted: ids.length };
  }

  static async updatePayment(id: string, paymentData: { paid_amount: number, status: string }) {
    const { data: oldOrder, error: fetchError } = await supabaseService
      .from('export_orders')
      .select('id, paid_amount, customer_id')
      .eq('id', id)
      .single();

    if (fetchError) throw fetchError;

    const { data, error } = await supabaseService
      .from('export_orders')
      .update({
        paid_amount: paymentData.paid_amount,
        payment_status: paymentData.status,
      })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    // Business Logic: Adjust customer debt if paid amount changed
    const diff = paymentData.paid_amount - (oldOrder.paid_amount || 0);
    if (diff !== 0 && data.customer_id) {
      await supabaseService.from('receipts').insert({
        customer_id: data.customer_id,
        amount: diff,
        payment_date: new Date().toISOString().split('T')[0],
        notes: `Cập nhật thanh toán đơn xuất: ${data.item_name}`,
      });
    }

    invalidateOrderReadCaches('all');
    return data;
  }
}
