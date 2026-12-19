import { Request, Response, NextFunction } from 'express';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { supabaseService } from '../config/supabase';
import { pgQuery, withPgFallback } from '../config/db';
import { env } from '../config/env';
import { errorResponse } from '../utils/response';
import { BoundedTtlCache } from '../utils/memoryCache';
import { UserPayload, Role } from '../types';

const CACHE_TTL = 5 * 60 * 1000;
const profileCache = new BoundedTtlCache<any>({ maxEntries: 500, defaultTtlMs: CACHE_TTL });
const userRoleKeysCache = new BoundedTtlCache<string[]>({ maxEntries: 500, defaultTtlMs: CACHE_TTL });
const lockScheduleCache = new BoundedTtlCache<LockScheduleItem[]>({ maxEntries: 4, defaultTtlMs: CACHE_TTL });

const vnTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
});

const DAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export const invalidateLockScheduleCache = () => {
  lockScheduleCache.clear();
};

export const invalidateAuthUserCache = (userId?: string) => {
  if (userId) {
    profileCache.delete(userId);
    userRoleKeysCache.delete(userId);
  } else {
    profileCache.clear();
    userRoleKeysCache.clear();
  }
};

type LockScheduleItem = {
  role_key: string;
  start_time: string;
  end_time: string;
  days: number[];
};

const toMinutes = (value: string): number | null => {
  const match = /^(\d{2}):(\d{2})$/.exec(value || '');
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
};

const getVietnamTime = () => {
  const parts = vnTimeFormatter.formatToParts(new Date());

  const weekday = parts.find((p) => p.type === 'weekday')?.value;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || '0');

  return {
    day: DAY_MAP[weekday || 'Sun'] ?? 0,
    minuteOfDay: hour * 60 + minute,
  };
};

const isMinuteInRange = (minute: number, start: number, end: number): boolean => {
  if (start <= end) return minute >= start && minute <= end;
  return minute >= start || minute <= end;
};

const normalizeRoleKey = (roleKey: string): string =>
  (roleKey || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

const getScheduleRoleAliases = (roleKey: string): string[] => {
  const normalized = normalizeRoleKey(roleKey);
  const aliases = new Set([normalized]);

  if (normalized.includes('tai_xe') && normalized.includes('lon')) {
    aliases.add('tai_xe_xe_lon');
    aliases.add('tai_xe_xe_tai_lon');
    aliases.add('tai_xe_tai_lon');
    aliases.add('tai_xe_xe_lon_chinh');
    aliases.add('tai_xe_xe_lon_phu');
  }

  if (normalized.includes('tai_xe') && normalized.includes('nho')) {
    aliases.add('tai_xe_xe_nho');
    aliases.add('tai_xe_xe_tai_nho');
    aliases.add('tai_xe_tai_nho');
    aliases.add('tai_xe_xe_nho_cu');
    aliases.add('tai_xe_xe_nho_moi');
  }

  return Array.from(aliases);
};

const fetchUserRoleKeysFromDb = async (userId: string): Promise<string[]> =>
  withPgFallback(
    async () => {
      const { rows } = await pgQuery<{ role_key: string }>(
        `SELECT DISTINCT ar.role_key
         FROM public.app_user_roles aur
         INNER JOIN public.app_roles ar ON ar.id = aur.role_id
         WHERE aur.user_id = $1 AND ar.is_active = true`,
        [userId]
      );
      return rows.map((r) => r.role_key).filter(Boolean);
    },
    async () => {
      const { data, error } = await supabaseService
        .from('app_user_roles')
        .select('app_roles!inner(role_key, is_active)')
        .eq('user_id', userId)
        .eq('app_roles.is_active', true);

      if (error) return [];
      return Array.from(
        new Set(
          (data || [])
            .map((row: any) => row.app_roles?.role_key)
            .filter(Boolean) as string[]
        )
      );
    },
    'auth.getUserRoleKeys'
  );

const getUserRoleKeys = async (userId: string, fallbackRole: Role): Promise<string[]> => {
  const keys = await userRoleKeysCache.getOrSet(userId, () => fetchUserRoleKeysFromDb(userId));
  return keys.length > 0 ? keys : [fallbackRole];
};

const parseLockScheduleValue = (rawValue: unknown): LockScheduleItem[] => {
  if (!rawValue) return [];
  try {
    const parsedValue = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
    return Array.isArray((parsedValue as any)?.schedules) ? (parsedValue as any).schedules : [];
  } catch {
    return [];
  }
};

const fetchLockSchedulesFromDb = async (): Promise<LockScheduleItem[]> =>
  withPgFallback(
    async () => {
      const { rows } = await pgQuery<{ setting_value: unknown }>(
        `SELECT setting_value FROM public.general_settings WHERE setting_key = 'system_lock_schedule' LIMIT 1`
      );
      return parseLockScheduleValue(rows[0]?.setting_value);
    },
    async () => {
      const { data, error } = await supabaseService
        .from('general_settings')
        .select('setting_value')
        .eq('setting_key', 'system_lock_schedule')
        .limit(1)
        .maybeSingle();

      if (error) return [];
      return parseLockScheduleValue(data?.setting_value);
    },
    'auth.getLockSchedules'
  );

const getLockSchedules = async (): Promise<LockScheduleItem[]> =>
  lockScheduleCache.getOrSet('system_lock_schedule', fetchLockSchedulesFromDb);

const fetchProfileFromDb = async (userId: string): Promise<any | null> =>
  withPgFallback(
    async () => {
      const { rows } = await pgQuery(
        `SELECT role, full_name, email, personal_email, avatar_url
         FROM public.profiles
         WHERE id = $1
         LIMIT 1`,
        [userId]
      );
      return rows[0] || null;
    },
    async () => {
      const { data, error } = await supabaseService
        .from('profiles')
        .select('role, full_name, email, personal_email, avatar_url')
        .eq('id', userId)
        .single();
      if (error || !data) return null;
      return data;
    },
    'auth.getProfile'
  );

const shouldDenyByLockSchedule = async (userId: string, profileRole: Role): Promise<boolean> => {
  if (profileRole === 'admin') return false;

  const schedules = await getLockSchedules();
  if (!schedules.length) return false;

  const roleKeys = await getUserRoleKeys(userId, profileRole);
  const scheduleRoleKeys = new Set(roleKeys.flatMap(getScheduleRoleAliases));
  const applicableSchedules: LockScheduleItem[] = schedules.filter((item: LockScheduleItem) =>
    scheduleRoleKeys.has(normalizeRoleKey(item.role_key))
  );

  if (!applicableSchedules.length) return false;

  const { day, minuteOfDay } = getVietnamTime();

  const isAllowed = applicableSchedules.some((item) => {
    if (!Array.isArray(item.days) || !item.days.includes(day)) return false;
    const start = toMinutes(item.start_time);
    const end = toMinutes(item.end_time);
    if (start === null || end === null) return false;
    return isMinuteInRange(minuteOfDay, start, end);
  });

  return !isAllowed;
};

export const authMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json(errorResponse('No token provided', 'UNAUTHORIZED'));
  }

  const token = authHeader.split(' ')[1];
  const start = Date.now();

  try {
    let userId: string;
    try {
      const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
      userId = decoded.sub as string;
      if (!userId) {
        return res.status(401).json(errorResponse('Invalid or expired token', 'UNAUTHORIZED'));
      }
    } catch {
      return res.status(401).json(errorResponse('Invalid or expired token', 'UNAUTHORIZED'));
    }

    const cachedProfile = profileCache.get(userId);
    let profile: any;
    let isTimeLocked = false;

    if (cachedProfile) {
      profile = cachedProfile;
      isTimeLocked = await shouldDenyByLockSchedule(userId, profile.role as Role);
    } else {
      // Warm lock schedules in parallel with profile fetch on cold auth cache miss
      const [fetchedProfile] = await Promise.all([
        profileCache.getOrSet(userId, async () => {
          const row = await fetchProfileFromDb(userId);
          if (!row) throw new Error('USER_PROFILE_NOT_FOUND');
          return row;
        }),
        getLockSchedules().catch(() => [] as LockScheduleItem[]),
      ]).catch((err) => {
        if (err?.message === 'USER_PROFILE_NOT_FOUND') return [null];
        throw err;
      });

      if (!fetchedProfile) {
        profileCache.delete(userId);
        return res.status(401).json(errorResponse('User profile not found', 'UNAUTHORIZED'));
      }

      profile = fetchedProfile;
      isTimeLocked = await shouldDenyByLockSchedule(userId, profile.role as Role);
    }

    if (isTimeLocked) {
      return res.status(403).json(errorResponse('Ngoài khung giờ truy cập hệ thống', 'TIME_LOCKED'));
    }

    const displayEmail = (profile.email || profile.personal_email || '') as string;

    req.user = {
      id: userId,
      email: displayEmail,
      role: profile.role as Role,
      full_name: profile.full_name,
      avatar_url: profile.avatar_url ?? undefined,
    } as UserPayload;
    req.token = token;

    const totalTime = Date.now() - start;
    if (totalTime > 200) {
      console.warn(`[PERF WARNING] authMiddleware took ${totalTime}ms`);
    }

    next();
  } catch (err: any) {
    console.error('Auth error:', err);
    return res.status(500).json(errorResponse('Internal server error during authentication', 'ERROR'));
  }
};
