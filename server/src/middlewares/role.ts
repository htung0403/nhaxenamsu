import { Request, Response, NextFunction } from 'express';
import { Role } from '../types';
import { errorResponse } from '../utils/response';
import { supabaseService } from '../config/supabase';
import { pgQuery, withPgFallback } from '../config/db';
import { BoundedTtlCache } from '../utils/memoryCache';
import { PAGE_POLICIES, PermissionPolicyName } from '../config/permission-policies';

const normalizePagePath = (rawPath?: string): string => {
  if (!rawPath) return '';

  try {
    const decoded = decodeURIComponent(rawPath).trim();
    if (!decoded) return '';

    // Accept either full URL or pathname.
    const candidate = decoded.startsWith('http') ? new URL(decoded).pathname : decoded;
    if (!candidate.startsWith('/')) return '';

    return candidate.replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
};

const expandPagePathCandidates = (pagePath: string): string[] => {
  const normalizedPath = normalizePagePath(pagePath);
  if (!normalizedPath) return [];

  const candidates = new Set([normalizedPath]);
  if (normalizedPath.startsWith('/app/')) {
    candidates.add(normalizedPath.replace(/^\/app/, ''));
  } else if (normalizedPath !== '/') {
    candidates.add(`/app${normalizedPath}`);
  }

  return Array.from(candidates);
};

interface CachedPermissionPaths {
  rawPaths: string[];
  expandedPaths: Set<string>;
}

const buildCachedPaths = (rawList: string[]): CachedPermissionPaths => {
  const uniqueRaw = Array.from(new Set(rawList.filter(Boolean)));
  const expandedPaths = new Set<string>();
  for (const raw of uniqueRaw) {
    const normalized = normalizePagePath(raw);
    if (normalized) {
      for (const candidate of expandPagePathCandidates(normalized)) {
        expandedPaths.add(candidate);
      }
    }
  }
  return { rawPaths: uniqueRaw, expandedPaths };
};

const PERMISSION_CACHE_TTL = 5 * 60 * 1000;
const userPagePathsCache = new BoundedTtlCache<CachedPermissionPaths>({
  maxEntries: 500,
  defaultTtlMs: PERMISSION_CACHE_TTL,
});
const roleKeyPagePathsCache = new BoundedTtlCache<CachedPermissionPaths>({
  maxEntries: 100,
  defaultTtlMs: PERMISSION_CACHE_TTL,
});

export const invalidateRolePermissionCache = (userId?: string) => {
  if (userId) {
    userPagePathsCache.delete(userId);
  } else {
    userPagePathsCache.clear();
    roleKeyPagePathsCache.clear();
  }
};

const fetchUserPermissionPaths = async (userId: string): Promise<CachedPermissionPaths> =>
  withPgFallback(
    async () => {
      const { rows } = await pgQuery<{ page_path: string }>(
        `SELECT DISTINCT ap.page_path
         FROM public.app_user_roles aur
         INNER JOIN public.app_role_permissions arp ON arp.role_id = aur.role_id
         INNER JOIN public.app_permissions ap ON ap.id = arp.permission_id
         WHERE aur.user_id = $1 AND ap.is_active = true`,
        [userId]
      );
      return buildCachedPaths(rows.map((r) => r.page_path));
    },
    async () => {
      const { data: userRoles, error: userRolesError } = await supabaseService
        .from('app_user_roles')
        .select('role_id')
        .eq('user_id', userId);

      if (userRolesError) return buildCachedPaths([]);

      const roleIds = (userRoles || []).map((item) => item.role_id).filter(Boolean);
      if (!roleIds.length) return buildCachedPaths([]);

      const { data: rolePermissions, error: rolePermissionsError } = await supabaseService
        .from('app_role_permissions')
        .select('app_permissions!inner(page_path, is_active)')
        .in('role_id', roleIds)
        .eq('app_permissions.is_active', true);

      if (rolePermissionsError) return buildCachedPaths([]);

      const rawList: string[] = [];
      for (const row of rolePermissions || []) {
        const perm = Array.isArray((row as any).app_permissions)
          ? (row as any).app_permissions[0]
          : (row as any).app_permissions;
        if (perm?.page_path) rawList.push(perm.page_path);
      }
      return buildCachedPaths(rawList);
    },
    'role.getUserPagePaths'
  );

const fetchRoleKeyPermissionPaths = async (roleKey: Role): Promise<CachedPermissionPaths> =>
  withPgFallback(
    async () => {
      const { rows } = await pgQuery<{ page_path: string }>(
        `SELECT DISTINCT ap.page_path
         FROM public.app_roles ar
         INNER JOIN public.app_role_permissions arp ON arp.role_id = ar.id
         INNER JOIN public.app_permissions ap ON ap.id = arp.permission_id
         WHERE ar.role_key = $1 AND ar.is_active = true AND ap.is_active = true`,
        [roleKey]
      );
      return buildCachedPaths(rows.map((r) => r.page_path));
    },
    async () => {
      const { data: role, error: roleError } = await supabaseService
        .from('app_roles')
        .select('id')
        .eq('role_key', roleKey)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();

      if (roleError || !role?.id) return buildCachedPaths([]);

      const { data: rolePermissions, error: rolePermissionsError } = await supabaseService
        .from('app_role_permissions')
        .select('app_permissions!inner(page_path, is_active)')
        .eq('role_id', role.id)
        .eq('app_permissions.is_active', true);

      if (rolePermissionsError) return buildCachedPaths([]);

      const rawList: string[] = [];
      for (const row of rolePermissions || []) {
        const perm = Array.isArray((row as any).app_permissions)
          ? (row as any).app_permissions[0]
          : (row as any).app_permissions;
        if (perm?.page_path) rawList.push(perm.page_path);
      }
      return buildCachedPaths(rawList);
    },
    'role.getRoleKeyPagePaths'
  );

const getCachedUserEntry = (userId: string) =>
  userPagePathsCache.getOrSet(userId, () => fetchUserPermissionPaths(userId));

const getCachedRoleKeyEntry = (roleKey: Role) =>
  roleKeyPagePathsCache.getOrSet(roleKey, () => fetchRoleKeyPermissionPaths(roleKey));

const getCachedUserPagePaths = async (userId: string): Promise<Set<string>> =>
  (await getCachedUserEntry(userId)).expandedPaths;

const getCachedRoleKeyPagePaths = async (roleKey: Role): Promise<Set<string>> =>
  (await getCachedRoleKeyEntry(roleKey)).expandedPaths;

/** Shared cached page paths lookup for RolesService.getMyPermissions (avoids 3-4 duplicate DB round-trips per page load). */
export const getCachedEffectivePagePaths = async (userId: string, profileRole: Role): Promise<string[]> => {
  const assigned = await getCachedUserEntry(userId);
  if (assigned.rawPaths.length > 0) {
    return assigned.rawPaths;
  }
  const byRoleKey = await getCachedRoleKeyEntry(profileRole);
  return byRoleKey.rawPaths;
};

const hasPagePermission = async (userId: string, pagePath: string): Promise<boolean> => {
  const pagePathCandidates = expandPagePathCandidates(pagePath);
  if (!pagePathCandidates.length) return false;

  const allowedPaths = await getCachedUserPagePaths(userId);
  return pagePathCandidates.some((candidate) => allowedPaths.has(candidate));
};

const hasAnyPagePermission = async (userId: string, pagePaths: string[]): Promise<boolean> => {
  if (!pagePaths.length) return false;

  const pagePathCandidates = Array.from(new Set(pagePaths.flatMap(expandPagePathCandidates)));
  if (!pagePathCandidates.length) return false;

  const allowedPaths = await getCachedUserPagePaths(userId);
  return pagePathCandidates.some((candidate) => allowedPaths.has(candidate));
};

const hasAnyPagePermissionByRoleKey = async (roleKey: Role, pagePaths: string[]): Promise<boolean> => {
  if (!pagePaths.length) return false;

  const pagePathCandidates = Array.from(new Set(pagePaths.flatMap(expandPagePathCandidates)));
  if (!pagePathCandidates.length) return false;

  const allowedPaths = await getCachedRoleKeyPagePaths(roleKey);
  return pagePathCandidates.some((candidate) => allowedPaths.has(candidate));
};

export const userHasAnyPagePermission = async (user: { id: string; role: Role }, paths: string[]) =>
  user.role === 'admin' || await hasAnyPagePermission(user.id, paths) || await hasAnyPagePermissionByRoleKey(user.role, paths);

export const requirePagePermission = (...pagePaths: string[]) => {
  const normalizedPaths = pagePaths
    .map((path) => normalizePagePath(path))
    .filter(Boolean);

  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json(errorResponse('Authentication required', 'UNAUTHORIZED'));
    }

    if (req.user.role === 'admin') {
      return next();
    }

    if (!normalizedPaths.length) {
      return res.status(500).json(errorResponse('Permission middleware misconfigured', 'ERROR'));
    }

    const allowedByAssignments = await hasAnyPagePermission(req.user.id, normalizedPaths);
    if (allowedByAssignments) {
      return next();
    }

    const allowedByLegacyRole = await hasAnyPagePermissionByRoleKey(req.user.role, normalizedPaths);
    if (allowedByLegacyRole) {
      return next();
    }

    return res.status(403).json(errorResponse('Bạn chưa có quyền thao tác trên trang này', 'FORBIDDEN'));
  };
};

export const requirePolicy = (...policyNames: PermissionPolicyName[]) => {
  const pagePaths = Array.from(
    new Set(policyNames.flatMap((policyName) => PAGE_POLICIES[policyName] || []))
  );

  return requirePagePermission(...pagePaths);
};

export const requireRole = (...roles: Role[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json(errorResponse('Authentication required', 'UNAUTHORIZED'));
    }

    if (req.user.role === 'admin' || roles.includes(req.user.role)) {
      return next();
    }

    // RBAC fallback: allow operations if user has permission for current page.
    const pagePath = normalizePagePath(req.header('x-page-path') || req.header('referer') || '');
    if (pagePath) {
      const allowedByPagePermission = await hasPagePermission(req.user.id, pagePath);
      if (allowedByPagePermission) {
        return next();
      }
    }

    return res.status(403).json(errorResponse('Bạn chưa có quyền thao tác trên trang này', 'FORBIDDEN'));
  };
};

/** Like requireRole but no page-permission fallback (strict role gate). */
export const requireRolesOnly = (...roles: Role[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json(errorResponse('Authentication required', 'UNAUTHORIZED'));
    }
    if (req.user.role === 'admin' || roles.includes(req.user.role)) {
      return next();
    }
    return res.status(403).json(errorResponse('Bạn chưa có quyền thao tác trên trang này', 'FORBIDDEN'));
  };
};
