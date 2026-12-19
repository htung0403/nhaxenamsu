import { supabaseService } from '../../config/supabase';
import { Role } from '../../types';
import { invalidateAuthUserCache } from '../../middlewares/auth';
import { getCachedEffectivePagePaths, invalidateRolePermissionCache } from '../../middlewares/role';
import { BoundedTtlCache } from '../../utils/memoryCache';

const CATALOG_CACHE_TTL = 5 * 60 * 1000;
const permissionsCatalogCache = new BoundedTtlCache<any[]>({ maxEntries: 4, defaultTtlMs: CATALOG_CACHE_TTL });
const rolesCatalogCache = new BoundedTtlCache<any[]>({ maxEntries: 4, defaultTtlMs: CATALOG_CACHE_TTL });

const invalidateCatalogCache = () => {
  permissionsCatalogCache.clear();
  rolesCatalogCache.clear();
};

const slugify = (value: string) =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '_');

export class RolesService {
  static async getPermissions() {
    return permissionsCatalogCache.getOrSet('all', async () => {
      const { data, error } = await supabaseService
        .from('app_permissions')
        .select('*')
        .order('module_name', { ascending: true })
        .order('page_name', { ascending: true });

      if (error) throw error;
      return data || [];
    });
  }

  static async getRoles() {
    return rolesCatalogCache.getOrSet('all', async () => {
      const { data, error } = await supabaseService
        .from('app_roles')
        .select('*, app_role_permissions(permission_id, app_permissions(permission_key, page_path, page_name, module_key, module_name))')
        .eq('is_active', true)
        .order('is_system', { ascending: false })
        .order('role_name', { ascending: true });

      if (error) throw error;

      return (data || []).map((role: any) => ({
        ...role,
        page_paths: (role.app_role_permissions || [])
          .map((rp: any) => rp.app_permissions?.page_path)
          .filter(Boolean),
      }));
    });
  }

  static async createRole(payload: { role_name: string; role_key?: string; description?: string }) {
    const roleKey = payload.role_key ? slugify(payload.role_key) : slugify(payload.role_name);
    const { data, error } = await supabaseService
      .from('app_roles')
      .insert({
        role_key: roleKey,
        role_name: payload.role_name,
        description: payload.description,
        is_system: false,
        is_active: true,
      })
      .select('*')
      .single();

    if (error) throw error;
    invalidateCatalogCache();
    return data;
  }

  static async deleteRole(roleId: string) {
    const { data: role, error: roleError } = await supabaseService
      .from('app_roles')
      .select('id, role_name, is_system, is_active')
      .eq('id', roleId)
      .limit(1)
      .maybeSingle();

    if (roleError) throw roleError;
    if (!role) throw new Error('Không tìm thấy quyền');
    if (!role.is_active) return { id: roleId, deleted: true };

    const [{ error: userRoleDeleteError }, { error: rolePermissionDeleteError }] = await Promise.all([
      supabaseService.from('app_user_roles').delete().eq('role_id', roleId),
      supabaseService.from('app_role_permissions').delete().eq('role_id', roleId),
    ]);

    if (userRoleDeleteError) throw userRoleDeleteError;
    if (rolePermissionDeleteError) throw rolePermissionDeleteError;

    const { error: deactivateError } = await supabaseService
      .from('app_roles')
      .update({ is_active: false })
      .eq('id', roleId);

    if (deactivateError) throw deactivateError;

    invalidateRolePermissionCache();
    invalidateAuthUserCache();
    invalidateCatalogCache();
    return { id: roleId, role_name: role.role_name, deleted: true };
  }

  static async updateRolePermissions(roleId: string, pagePaths: string[]) {
    const { error: deleteError } = await supabaseService
      .from('app_role_permissions')
      .delete()
      .eq('role_id', roleId);

    if (deleteError) throw deleteError;

    if (!pagePaths.length) {
      invalidateRolePermissionCache();
      invalidateCatalogCache();
      return { role_id: roleId, page_paths: [] };
    }

    const { data: existingPerms, error: existingError } = await supabaseService
      .from('app_permissions')
      .select('id, page_path')
      .in('page_path', pagePaths);

    if (existingError) throw existingError;

    const existingPathSet = new Set((existingPerms || []).map((p) => p.page_path));
    const missingPaths = pagePaths.filter((p) => !existingPathSet.has(p));

    if (missingPaths.length) {
      const newPermissions = missingPaths.map((pagePath) => {
        const permKey = 'page.view.' + pagePath.replace(/^\//g, '').replace(/\//g, '.');
        const pathSegments = pagePath.split('/').filter(Boolean);
        const segment = pathSegments[0] === 'app' ? pathSegments[1] || 'other' : pathSegments[0] || 'other';
        const moduleMap: Record<string, { key: string; name: string }> = {
          'hang-hoa': { key: 'products', name: 'Hàng hóa' },
          'hanh-chinh-nhan-su': { key: 'hr', name: 'Hành chính nhân sự' },
          'ke-toan': { key: 'accounting', name: 'Kế toán' },
          'quan-ly-xe': { key: 'vehicles', name: 'Quản lý xe' },
        };
        const mod = moduleMap[segment] || { key: segment, name: segment };
        return {
          permission_key: permKey,
          page_path: pagePath,
          page_name: pagePath,
          module_key: mod.key,
          module_name: mod.name,
          is_active: true,
        };
      });

      const { data: inserted, error: insertPermError } = await supabaseService
        .from('app_permissions')
        .upsert(newPermissions, { onConflict: 'page_path' })
        .select('id, page_path');

      if (insertPermError) throw insertPermError;
      if (inserted) existingPerms!.push(...inserted);
    }

    const permissionIds = (existingPerms || []).map((p) => p.id);
    const rows = permissionIds.map((permissionId) => ({ role_id: roleId, permission_id: permissionId }));
    const { error: insertError } = await supabaseService.from('app_role_permissions').insert(rows);

    if (insertError) throw insertError;

    invalidateRolePermissionCache();
    invalidateCatalogCache();
    return { role_id: roleId, page_paths: pagePaths };
  }

  static async getUserRoles(userId: string) {
    const { data, error } = await supabaseService
      .from('app_user_roles')
      .select('role_id, app_roles(id, role_key, role_name, description, is_system, is_active)')
      .eq('user_id', userId);

    if (error) throw error;

    return {
      user_id: userId,
      roles: (data || []).map((r: any) => r.app_roles).filter(Boolean),
      role_ids: (data || []).map((r: any) => r.role_id),
    };
  }

  static async assignUserRoles(userId: string, roleIds: string[]) {
    const { error: deleteError } = await supabaseService
      .from('app_user_roles')
      .delete()
      .eq('user_id', userId);

    if (deleteError) throw deleteError;

    if (!roleIds.length) {
      invalidateRolePermissionCache(userId);
      invalidateAuthUserCache(userId);
      return { user_id: userId, role_ids: [] };
    }

    const rows = roleIds.map((roleId) => ({ user_id: userId, role_id: roleId }));
    const { error: insertError } = await supabaseService.from('app_user_roles').insert(rows);

    if (insertError) throw insertError;

    invalidateRolePermissionCache(userId);
    invalidateAuthUserCache(userId);
    return { user_id: userId, role_ids: roleIds };
  }

  static async getMyPermissions(userId: string, profileRole: Role) {
    const page_paths = await getCachedEffectivePagePaths(userId, profileRole);
    return { user_id: userId, page_paths };
  }
}
