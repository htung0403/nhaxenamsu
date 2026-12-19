import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { BoundedTtlCache } from '../../utils/memoryCache';
import { invalidateDriverScopeCache } from '../../utils/goodsScope';

const VEHICLES_CACHE_TTL = 2 * 60 * 1000;
const vehiclesCache = new BoundedTtlCache<any[]>({ maxEntries: 2, defaultTtlMs: VEHICLES_CACHE_TTL });

export const invalidateVehiclesCache = () => {
  vehiclesCache.clear();
  invalidateDriverScopeCache();
};

export class VehicleService {
  static async getAll() {
    return vehiclesCache.getOrSet('all', async () => {
      const { data, error } = await supabaseService
        .from('vehicles')
        .select('*, profiles:profiles!vehicles_driver_id_fkey(full_name, phone), responsible_profile:profiles!vehicles_in_charge_id_fkey(full_name, phone)')
        .is('deleted_at', null);
      if (error) throw error;
      return data || [];
    });
  }

  static async create(vehicleData: any) {
    const { data, error } = await supabaseService.from('vehicles').insert(vehicleData).select().single();
    if (error) throw error;
    invalidateVehiclesCache();
    return data;
  }

  static async update(id: string, vehicleData: any) {
    const { data, error } = await supabaseService.from('vehicles').update(vehicleData).eq('id', id).select().single();
    if (error) throw error;
    invalidateVehiclesCache();
    return data;
  }

  static async checkin(vehicleId: string, driverId: string, checkinData: any) {
    const [{ data, error }, { error: vehicleError }] = await Promise.all([
      supabaseService
        .from('vehicle_checkins')
        .insert({
          vehicle_id: vehicleId,
          driver_id: driverId,
          ...checkinData,
        })
        .select()
        .single(),
      supabaseService
        .from('vehicles')
        .update({ status: checkinData.checkin_type === 'in' ? 'in_transit' : 'available' })
        .eq('id', vehicleId),
    ]);

    if (error) throw error;
    if (vehicleError) throw vehicleError;

    invalidateVehiclesCache();
    return data;
  }

  static async getCheckins(vehicleId: string, limit = 100) {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const { data, error } = await supabaseService
      .from('vehicle_checkins')
      .select('*, profiles(full_name)')
      .eq('vehicle_id', vehicleId)
      .order('checkin_time', { ascending: false })
      .limit(safeLimit);
    if (error) throw error;
    return data;
  }

  static async getAssignments(vehicleId: string, limit = 200) {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    // Filter on delivery_vehicles.status AND inner-join delivery_orders with non-delivered status + limit
    const { data, error } = await supabaseService
      .from('delivery_vehicles')
      .select('id, delivery_order_id, vehicle_id, driver_id, loader_name, assigned_quantity, expected_amount, status, assigned_at, delivery_date, delivery_time, delivery_orders!inner(id, product_name, total_quantity, delivered_quantity, status, delivery_date, delivery_time, order_category, import_orders(order_code, receiver_name, customers(name)))')
      .eq('vehicle_id', vehicleId)
      .neq('status', 'completed')
      .neq('delivery_orders.status', 'da_giao')
      .order('assigned_at', { ascending: false })
      .limit(safeLimit);

    if (error) throw error;
    return data;
  }

  static async softDelete(id: string) {
    const { error } = await supabaseService
      .from('vehicles')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .is('deleted_at', null);

    if (error) throw error;
    invalidateVehiclesCache();
  }
}

export async function getVehicleByIdQuick(vehicleId: string) {
  return withPgFallback(
    async () => {
      const { rows } = await pgQuery(`SELECT * FROM public.vehicles WHERE id = $1 LIMIT 1`, [vehicleId]);
      return rows[0] || null;
    },
    async () => {
      const { data, error } = await supabaseService.from('vehicles').select('*').eq('id', vehicleId).maybeSingle();
      if (error) throw error;
      return data;
    },
    'vehicles.getByIdQuick'
  );
}
