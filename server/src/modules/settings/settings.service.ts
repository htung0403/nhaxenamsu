import { supabaseService } from '../../config/supabase';
import { invalidateLockScheduleCache } from '../../middlewares/auth';

const SETTINGS_CACHE_TTL = 5 * 60 * 1000;

let priceSettingsCache: { data: any[]; timestamp: number } | null = null;
let roleSalariesCache: { data: any[]; timestamp: number } | null = null;
let generalSettingsCache: { data: any[]; timestamp: number } | null = null;

export class PriceSettingsService {
  static async getAll() {
    const now = Date.now();
    if (priceSettingsCache && now - priceSettingsCache.timestamp < SETTINGS_CACHE_TTL) {
      return priceSettingsCache.data;
    }
    const { data, error } = await supabaseService.from('price_settings').select('*');
    if (error) throw error;
    priceSettingsCache = { data: data || [], timestamp: now };
    return priceSettingsCache.data;
  }

  static async update(key: string, value: number, description: string | undefined, updatedBy: string) {
    const { data, error } = await supabaseService
      .from('price_settings')
      .update({ value, description, updated_by: updatedBy, updated_at: new Date() })
      .eq('setting_key', key)
      .select()
      .single();
    if (error) throw error;
    priceSettingsCache = null;
    return data;
  }

  static async getByKey(key: string) {
    const all = await this.getAll();
    return all.find((item: any) => item.setting_key === key) || null;
  }

  // Role Salaries
  static async getRoleSalaries() {
    const now = Date.now();
    if (roleSalariesCache && now - roleSalariesCache.timestamp < SETTINGS_CACHE_TTL) {
      return roleSalariesCache.data;
    }
    const { data, error } = await supabaseService.from('role_salaries').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    roleSalariesCache = { data: data || [], timestamp: now };
    return roleSalariesCache.data;
  }

  static async upsertRoleSalary(key: string, name: string, dailyWage: number, description?: string) {
    const { data, error } = await supabaseService
      .from('role_salaries')
      .upsert({
        role_key: key,
        role_name: name,
        daily_wage: dailyWage,
        description,
        updated_at: new Date()
      }, {
        onConflict: 'role_key'
      })
      .select()
      .single();
    if (error) throw error;
    roleSalariesCache = null;
    return data;
  }

  static async deleteRoleSalary(key: string) {
    const { error } = await supabaseService.from('role_salaries').delete().eq('role_key', key);
    if (error) throw error;
    roleSalariesCache = null;
    return true;
  }
}

export class GeneralSettingsService {
  static async getAll() {
    const now = Date.now();
    if (generalSettingsCache && now - generalSettingsCache.timestamp < SETTINGS_CACHE_TTL) {
      return generalSettingsCache.data;
    }
    const { data, error } = await supabaseService.from('general_settings').select('*');
    if (error) throw error;
    generalSettingsCache = { data: data || [], timestamp: now };
    return generalSettingsCache.data;
  }

  static async getByKey(key: string) {
    const all = await this.getAll();
    return all.find((item: any) => item.setting_key === key) || null;
  }

  static async upsert(key: string, value: any, description: string | undefined, updatedBy: string) {
    const { data, error } = await supabaseService
      .from('general_settings')
      .upsert({
        setting_key: key,
        setting_value: value,
        description,
        updated_at: new Date(),
        updated_by: updatedBy
      }, {
        onConflict: 'setting_key'
      })
      .select()
      .single();
    if (error) throw error;
    generalSettingsCache = null;
    if (key === 'system_lock_schedule') {
      invalidateLockScheduleCache();
    }
    return data;
  }
}
