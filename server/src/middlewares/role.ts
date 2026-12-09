import { Request, Response, NextFunction } from 'express';
import { Role } from '../types';
import { errorResponse } from '../utils/response';
import { supabaseService } from '../config/supabase';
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

const PERMISSION_CACHE_TTL = 5 * 60 * 1000;
const userPagePathsCache = new Map<string, { paths: Set<string>; timestamp: number }>();
const roleKeyPagePathsCache = new Map<Role, { paths: Set<string>; timestamp: number }>();

export const invalidateRolePermissionCache = (userId?: string) => {
  if (userId) {
    userPagePathsCache.delete(userId);
  } else {
    userPagePathsCache.clear();
    roleKeyPagePathsCache.clear();
  }
};

const getCachedUserPagePaths = async (userId: string): Promise<Set<string>> => {
  const now = Date.now();
  const cached = userPagePathsCache.get(userId);
  if (cached && now - cached.timestamp < PERMISSION_CACHE_TTL) {
    return cached.paths;
  }

  const { data: userRoles, error: userRolesError } = await supabaseService
    .from('app_user_roles')
    .select('role_id')
    .eq('user_id', userId);

  if (userRolesError) return new Set();

  const roleIds = (userRoles || []).map((item) => item.role_id).filter(Boolean);
  if (!roleIds.length) {
    const empty = new Set<string>();
    userPagePathsCache.set(userId, { paths: empty, timestamp: now });
    return empty;
  }

  const { data: rolePermissions, error: rolePermissionsError } = await supabaseService
    .from('app_role_permissions')
    .select('app_permissions!inner(page_path)')
    .in('role_id', roleIds);

  if (rolePermissionsError) return new Set();

  const paths = new Set<string>();
  for (const row of rolePermissions || []) {
    const perm = Array.isArray((row as any).app_permissions)
      ? (row as any).app_permissions[0]
      : (row as any).app_permissions;
    const normalized = normalizePagePath(perm?.page_path);
    if (normalized) {
      for (const candidate of expandPagePathCandidates(normalized)) {
        paths.add(candidate);
      }
    }
  }

  userPagePathsCache.set(userId, { paths, timestamp: now });
  return paths;
};

const getCachedRoleKeyPagePaths = async (roleKey: Role): Promise<Set<string>> => {
  const now = Date.now();
  const cached = roleKeyPagePathsCache.get(roleKey);
  if (cached && now - cached.timestamp < PERMISSION_CACHE_TTL) {
    return cached.paths;
  }

  const { data: role, error: roleError } = await supabaseService
    .from('app_roles')
    .select('id')
    .eq('role_key', roleKey)
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();

  if (roleError) return new Set();
  if (!role?.id) {
    const empty = new Set<string>();
    roleKeyPagePathsCache.set(roleKey, { paths: empty, timestamp: now });
    return empty;
  }

  const { data: rolePermissions, error: rolePermissionsError } = await supabaseService
    .from('app_role_permissions')
    .select('app_permissions!inner(page_path)')
    .eq('role_id', role.id);

  if (rolePermissionsError) return new Set();

  const paths = new Set<string>();
  for (const row of rolePermissions || []) {
    const perm = Array.isArray((row as any).app_permissions)
      ? (row as any).app_permissions[0]
      : (row as any).app_permissions;
    const normalized = normalizePagePath(perm?.page_path);
    if (normalized) {
      for (const candidate of expandPagePathCandidates(normalized)) {
        paths.add(candidate);
      }
    }
  }

  roleKeyPagePathsCache.set(roleKey, { paths, timestamp: now });
  return paths;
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
