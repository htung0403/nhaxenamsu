import { supabaseService } from '../../config/supabase';

const WAREHOUSES_CACHE_TTL = 5 * 60 * 1000;
let warehousesCache: { data: any[]; timestamp: number } | null = null;

export const invalidateWarehousesCache = () => {
  warehousesCache = null;
};

export class WarehouseService {
  static async getAll() {
    const now = Date.now();
    if (warehousesCache && now - warehousesCache.timestamp < WAREHOUSES_CACHE_TTL) {
      return warehousesCache.data;
    }
    const { data, error } = await supabaseService.from('warehouses').select('*');
    if (error) throw error;
    warehousesCache = { data: data || [], timestamp: now };
    return warehousesCache.data;
  }

  static async getById(id: string) {
    const all = await this.getAll();
    const found = all.find((w: any) => w.id === id);
    if (found) return found;
    const { data, error } = await supabaseService.from('warehouses').select('*').eq('id', id).single();
    if (error) throw error;
    return data;
  }

  static async create(warehouseData: any) {
    const { data, error } = await supabaseService.from('warehouses').insert(warehouseData).select().single();
    if (error) throw error;
    invalidateWarehousesCache();
    return data;
  }

  static async update(id: string, warehouseData: any) {
    const { data, error } = await supabaseService.from('warehouses').update(warehouseData).eq('id', id).select().single();
    if (error) throw error;
    invalidateWarehousesCache();
    return data;
  }
}
