import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { BoundedTtlCache } from '../../utils/memoryCache';
import { invalidateLockScheduleCache } from '../../middlewares/auth';

const SETTINGS_CACHE_TTL = 5 * 60 * 1000;

const priceSettingsCache = new BoundedTtlCache<any[]>({ maxEntries: 2, defaultTtlMs: SETTINGS_CACHE_TTL });
const roleSalariesCache = new BoundedTtlCache<any[]>({ maxEntries: 2, defaultTtlMs: SETTINGS_CACHE_TTL });
const generalSettingsCache = new BoundedTtlCache<any[]>({ maxEntries: 2, defaultTtlMs: SETTINGS_CACHE_TTL });

export class PriceSettingsService {
  static async getAll() {
    return priceSettingsCache.getOrSet('all', () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(`SELECT * FROM public.price_settings`);
          return rows;
        },
        async () => {
          const { data, error } = await supabaseService.from('price_settings').select('*');
          if (error) throw error;
          return data || [];
        },
        'settings.priceSettings'
      )
    );
  }

  static async update(key: string, value: number, description: string | undefined, updatedBy: string) {
    const { data, error } = await supabaseService
      .from('price_settings')
      .update({ value, description, updated_by: updatedBy, updated_at: new Date() })
      .eq('setting_key', key)
      .select()
      .single();
    if (error) throw error;
    priceSettingsCache.clear();
    return data;
  }

  static async getByKey(key: string) {
    const all = await this.getAll();
    return all.find((item: any) => item.setting_key === key) || null;
  }

  // Role Salaries
  static async getRoleSalaries() {
    return roleSalariesCache.getOrSet('all', () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(`SELECT * FROM public.role_salaries ORDER BY created_at ASC`);
          return rows;
        },
        async () => {
          const { data, error } = await supabaseService.from('role_salaries').select('*').order('created_at', { ascending: true });
          if (error) throw error;
          return data || [];
        },
        'settings.roleSalaries'
      )
    );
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
    roleSalariesCache.clear();
    return data;
  }

  static async deleteRoleSalary(key: string) {
    const { error } = await supabaseService.from('role_salaries').delete().eq('role_key', key);
    if (error) throw error;
    roleSalariesCache.clear();
    return true;
  }
}

export class GeneralSettingsService {
  static async getAll() {
    return generalSettingsCache.getOrSet('all', () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(`SELECT * FROM public.general_settings`);
          return rows;
        },
        async () => {
          const { data, error } = await supabaseService.from('general_settings').select('*');
          if (error) throw error;
          return data || [];
        },
        'settings.generalSettings'
      )
    );
  }

  static async getByKey(key: string) {
    const all = await this.getAll();
    return all.find((item: any) => item.setting_key === key) || null;
  }

  static async getShopName(): Promise<string> {
    const setting = await this.getByKey('SHOP_NAME');
    return String(setting?.setting_value || '').trim() || 'Chành Xe';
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
    generalSettingsCache.clear();
    if (key === 'system_lock_schedule') {
      invalidateLockScheduleCache();
    }
    return data;
  }
}
