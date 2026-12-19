import type { UserPayload } from '../types';
import { supabaseService } from '../config/supabase';
import { pgQuery, withPgFallback } from '../config/db';
import { BoundedTtlCache } from './memoryCache';

const DRIVER_SCOPE_CACHE_TTL = 2 * 60 * 1000;
const driverScopeCache = new BoundedTtlCache<DriverScope>({
  maxEntries: 300,
  defaultTtlMs: DRIVER_SCOPE_CACHE_TTL,
});

export const invalidateDriverScopeCache = (userId?: string) => {
  if (userId) {
    driverScopeCache.delete(userId);
  } else {
    driverScopeCache.clear();
  }
};

export function goodsScopeFullAccess(role: string | undefined): boolean {
  if (!role) return false;
  const r = role.toLowerCase();
  return r === 'admin' || r === 'manager';
}

export function goodsScopeIsStaffRole(role: string | undefined): boolean {
  if (!role) return false;
  const r = role.toLowerCase();
  return r === 'staff' || r.includes('nhan_vien') || r.includes('nhân viên');
}

export function goodsScopeIsDriverRole(role: string | undefined): boolean {
  if (!role) return false;
  const r = role.toLowerCase();
  return r === 'driver' || r.includes('tai_xe') || r.includes('tài xế') || r.includes('lo_xe') || r.includes('lơ xe');
}

export function normalizePlate(p: string | undefined | null): string {
  return (p || '').trim().toLowerCase().replace(/\s+/g, '');
}

export function normalizePersonName(p: string | undefined | null): string {
  return (p || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Cần giao / Hàng ở SG: chưa phân xe → không lọc theo nhân viên/tài xế. */
export function deliveryOrderBypassesGoodsScope(row: { status?: string | null } | null | undefined): boolean {
  const s = row?.status;
  return s === 'can_giao' || s === 'hang_o_sg';
}

export type DriverScope = { plates: Set<string>; vehicleIds: Set<string> };

export async function fetchDriverScopeForUser(userId: string): Promise<DriverScope> {
  return driverScopeCache.getOrSet(userId, () =>
    withPgFallback(
      async () => {
        const { rows } = await pgQuery<{ id: string; license_plate: string | null }>(
          `SELECT id, license_plate
           FROM public.vehicles
           WHERE deleted_at IS NULL AND (driver_id = $1 OR in_charge_id = $1)`,
          [userId]
        );
        const plates = new Set<string>();
        const vehicleIds = new Set<string>();
        for (const v of rows) {
          if (v.id) vehicleIds.add(v.id);
          const np = normalizePlate(v.license_plate);
          if (np) plates.add(np);
        }
        return { plates, vehicleIds };
      },
      async () => {
        const { data, error } = await supabaseService
          .from('vehicles')
          .select('id, license_plate')
          .or(`driver_id.eq.${userId},in_charge_id.eq.${userId}`);
        if (error) throw error;
        const plates = new Set<string>();
        const vehicleIds = new Set<string>();
        (data || []).forEach((v: any) => {
          if (v.id) vehicleIds.add(v.id);
          const np = normalizePlate(v.license_plate);
          if (np) plates.add(np);
        });
        return { plates, vehicleIds };
      },
      'goodsScope.fetchDriverScope'
    )
  );
}

function plateInScope(plate: string | undefined | null, plates: Set<string>): boolean {
  const n = normalizePlate(plate);
  return Boolean(n && plates.has(n));
}

function deliveryVehiclesMatchDriver(
  deliveryVehicles: any[] | null | undefined,
  actorId: string,
  normalizedActorName: string,
  scope: DriverScope
): boolean {
  if (!deliveryVehicles?.length) return false;
  for (const dv of deliveryVehicles) {
    if (dv.driver_id === actorId) return true;
    if (dv.vehicle_id && scope.vehicleIds.has(dv.vehicle_id)) return true;
    if (plateInScope(dv.vehicles?.license_plate, scope.plates)) return true;
    if (normalizedActorName) {
      const pfn = normalizePersonName(dv.profiles?.full_name);
      if (pfn && normalizedActorName === pfn) return true;
    }
  }
  return false;
}

function importLikeRowMatchesDriver(
  row: {
    license_plate?: string | null;
    driver_name?: string | null;
    delivery_orders?: any[] | null;
  },
  actor: Pick<UserPayload, 'id' | 'full_name'>,
  scope: DriverScope
): boolean {
  if (plateInScope(row.license_plate, scope.plates)) return true;
  const an = normalizePersonName(actor.full_name);
  if (an) {
    const dn = normalizePersonName(row.driver_name);
    if (dn && an === dn) return true;
  }

  for (const d of row.delivery_orders || []) {
    if (deliveryVehiclesMatchDriver(d.delivery_vehicles, actor.id, an, scope)) return true;
  }
  return false;
}

/** Đơn nhập / đơn rau (danh sách API import-orders). */
export function importOrderRowMatchesGoodsScope(
  row: any,
  actor: UserPayload,
  driverScope: DriverScope | null
): boolean {
  if (goodsScopeFullAccess(actor.role)) return true;
  const isStaff = goodsScopeIsStaffRole(actor.role);
  const isDriver = goodsScopeIsDriverRole(actor.role);
  if (!isStaff && !isDriver) return true;

  if (isStaff && row.received_by === actor.id) return true;
  if (isDriver && driverScope && importLikeRowMatchesDriver(row, actor, driverScope)) return true;
  return false;
}

/** Đơn giao (delivery_orders + nested import/veg + delivery_vehicles). */
export function deliveryOrderRowMatchesGoodsScope(
  row: any,
  actor: UserPayload,
  driverScope: DriverScope | null
): boolean {
  if (goodsScopeFullAccess(actor.role)) return true;
  if (deliveryOrderBypassesGoodsScope(row)) return true;
  const isStaff = goodsScopeIsStaffRole(actor.role);
  const isDriver = goodsScopeIsDriverRole(actor.role);
  if (!isStaff && !isDriver) return true;

  const src = row.import_orders || row.vegetable_orders;

  if (isStaff && src?.received_by === actor.id) return true;

  if (isDriver && driverScope) {
    if (plateInScope(src?.license_plate, driverScope.plates)) return true;
    const an = normalizePersonName(actor.full_name);
    if (an && normalizePersonName(src?.driver_name) === an) return true;
    if (deliveryVehiclesMatchDriver(row.delivery_vehicles, actor.id, an, driverScope)) return true;
  }
  return false;
}

/** Phiếu xuất: cần meta delivery tương ứng product_id. */
export function exportOrderRowMatchesGoodsScope(
  exportRow: { product_id?: string | null },
  deliveryRow: any | undefined,
  actor: UserPayload,
  driverScope: DriverScope | null
): boolean {
  if (goodsScopeFullAccess(actor.role)) return true;
  if (!exportRow.product_id) return true;
  if (!deliveryRow) return false;
  if (deliveryOrderBypassesGoodsScope(deliveryRow)) return true;
  return deliveryOrderRowMatchesGoodsScope(deliveryRow, actor, driverScope);
}
