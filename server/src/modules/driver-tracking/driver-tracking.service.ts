import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { env } from '../../config/env';
import { BoundedTtlCache } from '../../utils/memoryCache';

export type DriverMapStatus = 'online' | 'offline' | 'dang_giao';

export type DriverLocationInput = {
  latitude: number;
  longitude: number;
  accuracy_m?: number;
  speed_mps?: number;
  heading?: number;
  battery_level?: number;
  recorded_at?: string;
  status?: DriverMapStatus;
};

type LatestLocationRow = {
  driver_id: string;
  vehicle_id: string | null;
  current_delivery_vehicle_id: string | null;
  latitude: number | string;
  longitude: number | string;
  accuracy_m: number | string | null;
  speed_mps: number | string | null;
  heading: number | string | null;
  battery_level: number | null;
  status: DriverMapStatus;
  recorded_at: string;
  updated_at: string;
  profiles?: { full_name?: string; phone?: string | null } | null;
  vehicles?: { license_plate?: string | null } | null;
  delivery_vehicles?: {
    id: string;
    delivery_order_id?: string;
    delivery_orders?: {
      id: string;
      product_name?: string | null;
      delivery_date?: string | null;
      delivery_time?: string | null;
      import_orders?: {
        receiver_name?: string | null;
        receiver_address?: string | null;
        customers?: { name?: string | null; address?: string | null; latitude?: number | string | null; longitude?: number | string | null } | null;
      } | null;
      vegetable_orders?: {
        receiver_name?: string | null;
        receiver_address?: string | null;
        customers?: { name?: string | null; address?: string | null; latitude?: number | string | null; longitude?: number | string | null } | null;
      } | null;
    } | null;
  } | null;
};

const toNumberOrNull = (value: number | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const toRadians = (value: number) => (value * Math.PI) / 180;

const distanceMeters = (fromLat: number, fromLng: number, toLat: number, toLng: number): number => {
  const earthRadiusMeters = 6_371_000;
  const deltaLat = toRadians(toLat - fromLat);
  const deltaLng = toRadians(toLng - fromLng);
  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(toRadians(fromLat)) *
      Math.cos(toRadians(toLat)) *
      Math.sin(deltaLng / 2) *
      Math.sin(deltaLng / 2);
  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const normalizeLatestLocation = (row: LatestLocationRow) => {
  const latitude = Number(row.latitude);
  const longitude = Number(row.longitude);
  const isDelivering = row.status === 'dang_giao';
  const deliveryOrder = row.delivery_vehicles?.delivery_orders || null;
  const destinationSource = deliveryOrder?.import_orders || deliveryOrder?.vegetable_orders || null;
  const destinationCustomer = destinationSource?.customers || null;

  return {
    driverId: row.driver_id,
    driverName: row.profiles?.full_name || 'Tài xế',
    vehicleId: row.vehicle_id,
    licensePlate: row.vehicles?.license_plate || null,
    currentDeliveryVehicleId: row.current_delivery_vehicle_id,
    currentDeliveryOrderId: row.delivery_vehicles?.delivery_order_id || null,
    currentDeliveryProduct: deliveryOrder?.product_name || null,
    destinationName: destinationCustomer?.name || destinationSource?.receiver_name || null,
    destinationAddress: destinationCustomer?.address || destinationSource?.receiver_address || null,
    destinationLatitude: toNumberOrNull(destinationCustomer?.latitude),
    destinationLongitude: toNumberOrNull(destinationCustomer?.longitude),
    latitude,
    longitude,
    accuracyM: toNumberOrNull(row.accuracy_m),
    speedMps: toNumberOrNull(row.speed_mps),
    heading: toNumberOrNull(row.heading),
    batteryLevel: row.battery_level,
    status: row.status,
    isDelivering,
    recordedAt: row.recorded_at,
    updatedAt: row.updated_at,
  };
};

const normalizePgLatestLocation = (row: any) => {
  const isDelivering = row.status === 'dang_giao';
  return {
    driverId: row.driver_id,
    driverName: row.driver_name || 'Tài xế',
    vehicleId: row.vehicle_id,
    licensePlate: row.license_plate || null,
    currentDeliveryVehicleId: row.current_delivery_vehicle_id,
    currentDeliveryOrderId: row.delivery_order_id || null,
    currentDeliveryProduct: row.product_name || null,
    destinationName: row.destination_customer_name || row.destination_receiver_name || null,
    destinationAddress: row.destination_customer_address || row.destination_receiver_address || null,
    destinationLatitude: toNumberOrNull(row.destination_latitude),
    destinationLongitude: toNumberOrNull(row.destination_longitude),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    accuracyM: toNumberOrNull(row.accuracy_m),
    speedMps: toNumberOrNull(row.speed_mps),
    heading: toNumberOrNull(row.heading),
    batteryLevel: row.battery_level,
    status: row.status as DriverMapStatus,
    isDelivering,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : row.recorded_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
};

const DRIVER_CONTEXT_CACHE_TTL = 2 * 60_000;
const LATEST_LOCATIONS_CACHE_TTL = 10_000;

const driverContextCache = new BoundedTtlCache<{
  vehicleId: string | null;
  currentDeliveryVehicleId: string | null;
  hasActiveAssignment: boolean;
}>({ maxEntries: 200, defaultTtlMs: DRIVER_CONTEXT_CACHE_TTL });

const lastLocationCache = new BoundedTtlCache<{
  latitude: number;
  longitude: number;
  recordedAtMs: number;
  status: DriverMapStatus;
}>({ maxEntries: 200, defaultTtlMs: 30 * 60_000 });

const latestLocationsCache = new BoundedTtlCache<any[]>({
  maxEntries: 2,
  defaultTtlMs: LATEST_LOCATIONS_CACHE_TTL,
  maxBytes: 1 * 1024 * 1024,
});

export const invalidateDriverTrackingContextCache = (driverId?: string) => {
  if (driverId) {
    driverContextCache.delete(driverId);
    lastLocationCache.delete(driverId);
  } else {
    driverContextCache.clear();
    lastLocationCache.clear();
  }
  latestLocationsCache.clear();
};

export class DriverTrackingService {
  static async getActiveAssignment(driverId: string) {
    return withPgFallback(
      async () => {
        const { rows } = await pgQuery(
          `SELECT id, vehicle_id, delivery_order_id, status
           FROM public.delivery_vehicles
           WHERE driver_id = $1 AND status IN ('assigned', 'in_transit')
           ORDER BY assigned_at DESC
           LIMIT 1`,
          [driverId]
        );
        return rows[0] || null;
      },
      async () => {
        const { data, error } = await supabaseService
          .from('delivery_vehicles')
          .select('id, vehicle_id, delivery_order_id, status')
          .eq('driver_id', driverId)
          .in('status', ['assigned', 'in_transit'])
          .order('assigned_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (error) throw new Error(error.message);
        return data;
      },
      'driverTracking.getActiveAssignment'
    );
  }

  static async getDriverVehicle(driverId: string) {
    return withPgFallback(
      async () => {
        const { rows } = await pgQuery(
          `SELECT id FROM public.vehicles WHERE driver_id = $1 AND deleted_at IS NULL LIMIT 1`,
          [driverId]
        );
        return rows[0] || null;
      },
      async () => {
        const { data, error } = await supabaseService
          .from('vehicles')
          .select('id')
          .eq('driver_id', driverId)
          .limit(1)
          .maybeSingle();

        if (error) throw new Error(error.message);
        return data;
      },
      'driverTracking.getDriverVehicle'
    );
  }

  private static async getDriverTrackingContext(driverId: string) {
    return driverContextCache.getOrSet(driverId, async () => {
      const [activeAssignment, driverVehicle] = await Promise.all([
        this.getActiveAssignment(driverId),
        this.getDriverVehicle(driverId),
      ]);
      return {
        vehicleId: activeAssignment?.vehicle_id || driverVehicle?.id || null,
        currentDeliveryVehicleId: activeAssignment?.id || null,
        hasActiveAssignment: Boolean(activeAssignment),
      };
    });
  }

  static async recordLocation(driverId: string, input: DriverLocationInput) {
    const recordedAt = input.recorded_at ? new Date(input.recorded_at) : new Date();
    if (Number.isNaN(recordedAt.getTime())) {
      throw new Error('recorded_at không hợp lệ');
    }

    const context = await this.getDriverTrackingContext(driverId);
    const vehicleId = context.vehicleId;
    const currentDeliveryVehicleId = context.currentDeliveryVehicleId;
    const derivedStatus: DriverMapStatus = input.status || (context.hasActiveAssignment ? 'dang_giao' : 'online');

    let previous = lastLocationCache.get(driverId);
    if (!previous) {
      const dbPrevious = await withPgFallback(
        async () => {
          const { rows } = await pgQuery(
            `SELECT latitude, longitude, recorded_at, status
             FROM public.driver_locations_latest
             WHERE driver_id = $1
             LIMIT 1`,
            [driverId]
          );
          return rows[0] || null;
        },
        async () => {
          const { data, error: previousError } = await supabaseService
            .from('driver_locations_latest')
            .select('latitude, longitude, recorded_at, status')
            .eq('driver_id', driverId)
            .maybeSingle();
          if (previousError) throw new Error(previousError.message);
          return data;
        },
        'driverTracking.getPreviousLocation'
      );

      if (dbPrevious) {
        previous = {
          latitude: Number(dbPrevious.latitude),
          longitude: Number(dbPrevious.longitude),
          recordedAtMs: new Date(dbPrevious.recorded_at as string).getTime(),
          status: dbPrevious.status as DriverMapStatus,
        };
        lastLocationCache.set(driverId, previous);
      }
    }

    if (previous) {
      const secondsSinceLastWrite = (recordedAt.getTime() - previous.recordedAtMs) / 1000;
      const movedMeters = distanceMeters(
        previous.latitude,
        previous.longitude,
        input.latitude,
        input.longitude,
      );
      const statusChanged = previous.status !== derivedStatus;

      // Business rule: interval + distance gate protects Supabase writes, egress, and history size.
      if (
        !statusChanged &&
        secondsSinceLastWrite < env.DRIVER_LOCATION_MIN_INTERVAL_SECONDS &&
        movedMeters < env.DRIVER_LOCATION_MIN_DISTANCE_METERS
      ) {
        return {
          skipped: true,
          reason: 'below_write_threshold',
          secondsSinceLastWrite,
          movedMeters,
        };
      }
    }

    const nowIso = new Date().toISOString();
    const recordedIso = recordedAt.toISOString();
    const payload = {
      driver_id: driverId,
      vehicle_id: vehicleId,
      current_delivery_vehicle_id: currentDeliveryVehicleId,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracy_m: input.accuracy_m ?? null,
      speed_mps: input.speed_mps ?? null,
      heading: input.heading ?? null,
      battery_level: input.battery_level ?? null,
      status: derivedStatus,
      recorded_at: recordedIso,
      updated_at: nowIso,
    };

    // Atomic single-round-trip CTE via pg.Pool (0 Edge/PostgREST logs), with parallel Supabase fallback.
    await withPgFallback(
      async () => {
        await pgQuery(
          `WITH upsert_latest AS (
             INSERT INTO public.driver_locations_latest (
               driver_id, vehicle_id, current_delivery_vehicle_id,
               latitude, longitude, accuracy_m, speed_mps, heading, battery_level,
               status, recorded_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (driver_id) DO UPDATE SET
               vehicle_id = EXCLUDED.vehicle_id,
               current_delivery_vehicle_id = EXCLUDED.current_delivery_vehicle_id,
               latitude = EXCLUDED.latitude,
               longitude = EXCLUDED.longitude,
               accuracy_m = EXCLUDED.accuracy_m,
               speed_mps = EXCLUDED.speed_mps,
               heading = EXCLUDED.heading,
               battery_level = EXCLUDED.battery_level,
               status = EXCLUDED.status,
               recorded_at = EXCLUDED.recorded_at,
               updated_at = EXCLUDED.updated_at
           )
           INSERT INTO public.driver_location_history (
             driver_id, vehicle_id, delivery_vehicle_id,
             latitude, longitude, accuracy_m, speed_mps, heading, recorded_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$11)`,
          [
            payload.driver_id,
            payload.vehicle_id,
            payload.current_delivery_vehicle_id,
            payload.latitude,
            payload.longitude,
            payload.accuracy_m,
            payload.speed_mps,
            payload.heading,
            payload.battery_level,
            payload.status,
            payload.recorded_at,
            payload.updated_at,
          ]
        );
      },
      async () => {
        const [{ error: latestError }, { error: historyError }] = await Promise.all([
          supabaseService.from('driver_locations_latest').upsert(payload, { onConflict: 'driver_id' }),
          supabaseService.from('driver_location_history').insert({
            driver_id: driverId,
            vehicle_id: vehicleId,
            delivery_vehicle_id: currentDeliveryVehicleId,
            latitude: input.latitude,
            longitude: input.longitude,
            accuracy_m: input.accuracy_m ?? null,
            speed_mps: input.speed_mps ?? null,
            heading: input.heading ?? null,
            recorded_at: recordedIso,
          }),
        ]);
        if (latestError) throw new Error(latestError.message);
        if (historyError) throw new Error(historyError.message);
      },
      'driverTracking.recordLocation'
    );

    lastLocationCache.set(driverId, {
      latitude: input.latitude,
      longitude: input.longitude,
      recordedAtMs: recordedAt.getTime(),
      status: derivedStatus,
    });
    latestLocationsCache.clear();

    return { skipped: false, location: payload };
  }

  static async getLatestLocations() {
    const rawList = await latestLocationsCache.getOrSet('latest', () =>
      withPgFallback(
        async () => {
          const { rows } = await pgQuery(
            `SELECT
               dll.driver_id,
               dll.vehicle_id,
               dll.current_delivery_vehicle_id,
               dll.latitude,
               dll.longitude,
               dll.accuracy_m,
               dll.speed_mps,
               dll.heading,
               dll.battery_level,
               dll.status,
               dll.recorded_at,
               dll.updated_at,
               p.full_name AS driver_name,
               v.license_plate,
               dv.delivery_order_id,
               d.product_name,
               COALESCE(ic.name, vc.name) AS destination_customer_name,
               COALESCE(io.receiver_name, vo.receiver_name) AS destination_receiver_name,
               COALESCE(ic.address, vc.address) AS destination_customer_address,
               COALESCE(io.receiver_address, vo.receiver_address) AS destination_receiver_address,
               COALESCE(ic.latitude, vc.latitude) AS destination_latitude,
               COALESCE(ic.longitude, vc.longitude) AS destination_longitude
             FROM public.driver_locations_latest dll
             LEFT JOIN public.profiles p ON p.id = dll.driver_id
             LEFT JOIN public.vehicles v ON v.id = dll.vehicle_id
             LEFT JOIN public.delivery_vehicles dv ON dv.id = dll.current_delivery_vehicle_id
             LEFT JOIN public.delivery_orders d ON d.id = dv.delivery_order_id
             LEFT JOIN public.import_orders io ON io.id = d.import_order_id
             LEFT JOIN public.customers ic ON ic.id = io.customer_id
             LEFT JOIN public.vegetable_orders vo ON vo.id = d.vegetable_order_id
             LEFT JOIN public.customers vc ON vc.id = vo.customer_id
             ORDER BY dll.updated_at DESC`
          );
          return rows.map(normalizePgLatestLocation);
        },
        async () => {
          const { data, error } = await supabaseService
            .from('driver_locations_latest')
            .select(`
              driver_id,
              vehicle_id,
              current_delivery_vehicle_id,
              latitude,
              longitude,
              accuracy_m,
              speed_mps,
              heading,
              battery_level,
              status,
              recorded_at,
              updated_at,
              profiles:profiles!driver_locations_latest_driver_id_fkey(full_name),
              vehicles:vehicles!driver_locations_latest_vehicle_id_fkey(license_plate),
              delivery_vehicles:delivery_vehicles!driver_locations_latest_current_delivery_vehicle_id_fkey(
                id,
                delivery_order_id,
                delivery_orders(
                  id,
                  product_name,
                  import_orders(
                    receiver_name,
                    receiver_address,
                    customers:customers!import_orders_customer_id_fkey(name, address, latitude, longitude)
                  ),
                  vegetable_orders(
                    receiver_name,
                    receiver_address,
                    customers:customers!vegetable_orders_customer_id_fkey(name, address, latitude, longitude)
                  )
                )
              )
            `)
            .order('updated_at', { ascending: false });

          if (error) throw new Error(error.message);
          return (data || []).map((row: any) => normalizeLatestLocation(row as LatestLocationRow));
        },
        'driverTracking.getLatestLocations'
      )
    );

    const offlineCutoff = new Date(Date.now() - env.DRIVER_OFFLINE_AFTER_SECONDS * 1000).toISOString();
    return rawList.map((normalized: any) => ({
      ...normalized,
      status: normalized.updatedAt < offlineCutoff ? 'offline' : normalized.status,
      etaMinutes: null,
    }));
  }

  static async getHistory(filters: {
    driverId: string;
    from?: string;
    to?: string;
    deliveryVehicleId?: string;
    limit?: number;
  }) {
    const limit = Math.min(Math.max(filters.limit || 500, 1), 500);
    return withPgFallback(
      async () => {
        const clauses = ['driver_id = $1'];
        const params: any[] = [filters.driverId];
        if (filters.from) {
          params.push(filters.from);
          clauses.push(`recorded_at >= $${params.length}`);
        }
        if (filters.to) {
          params.push(filters.to);
          clauses.push(`recorded_at <= $${params.length}`);
        }
        if (filters.deliveryVehicleId) {
          params.push(filters.deliveryVehicleId);
          clauses.push(`delivery_vehicle_id = $${params.length}`);
        }
        params.push(limit);

        const { rows } = await pgQuery(
          `SELECT id, driver_id, vehicle_id, delivery_vehicle_id, latitude, longitude, accuracy_m, speed_mps, heading, recorded_at
           FROM public.driver_location_history
           WHERE ${clauses.join(' AND ')}
           ORDER BY recorded_at ASC
           LIMIT $${params.length}`,
          params
        );
        return rows.map((row: any) => ({
          id: row.id,
          driverId: row.driver_id,
          vehicleId: row.vehicle_id,
          deliveryVehicleId: row.delivery_vehicle_id,
          latitude: Number(row.latitude),
          longitude: Number(row.longitude),
          accuracyM: toNumberOrNull(row.accuracy_m),
          speedMps: toNumberOrNull(row.speed_mps),
          heading: toNumberOrNull(row.heading),
          recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : row.recorded_at,
        }));
      },
      async () => {
        let query = supabaseService
          .from('driver_location_history')
          .select('id, driver_id, vehicle_id, delivery_vehicle_id, latitude, longitude, accuracy_m, speed_mps, heading, recorded_at')
          .eq('driver_id', filters.driverId)
          .order('recorded_at', { ascending: true })
          .limit(limit);

        if (filters.from) query = query.gte('recorded_at', filters.from);
        if (filters.to) query = query.lte('recorded_at', filters.to);
        if (filters.deliveryVehicleId) query = query.eq('delivery_vehicle_id', filters.deliveryVehicleId);

        const { data, error } = await query;
        if (error) throw new Error(error.message);

        return (data || []).map((row: any) => ({
          id: row.id,
          driverId: row.driver_id,
          vehicleId: row.vehicle_id,
          deliveryVehicleId: row.delivery_vehicle_id,
          latitude: Number(row.latitude),
          longitude: Number(row.longitude),
          accuracyM: toNumberOrNull(row.accuracy_m),
          speedMps: toNumberOrNull(row.speed_mps),
          heading: toNumberOrNull(row.heading),
          recordedAt: row.recorded_at,
        }));
      },
      'driverTracking.getHistory'
    );
  }

  static async getHealthMetrics() {
    const cutoff = new Date(Date.now() - 60_000).toISOString();
    const offlineCutoff = new Date(Date.now() - env.DRIVER_OFFLINE_AFTER_SECONDS * 1000).toISOString();
    const todayStart = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();

    const { updatesLastMinute, onlineDrivers, historyRowsToday } = await withPgFallback(
      async () => {
        const { rows } = await pgQuery<{
          updates_last_minute: string;
          online_drivers: string;
          history_rows_today: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM public.driver_location_history WHERE created_at >= $1) AS updates_last_minute,
             (SELECT COUNT(*) FROM public.driver_locations_latest WHERE updated_at >= $2) AS online_drivers,
             (SELECT COUNT(*) FROM public.driver_location_history WHERE created_at >= $3) AS history_rows_today`,
          [cutoff, offlineCutoff, todayStart]
        );
        return {
          updatesLastMinute: Number(rows[0]?.updates_last_minute || 0),
          onlineDrivers: Number(rows[0]?.online_drivers || 0),
          historyRowsToday: Number(rows[0]?.history_rows_today || 0),
        };
      },
      async () => {
        const [{ count: u }, { count: o }, { count: h }] = await Promise.all([
          supabaseService
            .from('driver_location_history')
            .select('id', { count: 'exact', head: true })
            .gte('created_at', cutoff),
          supabaseService
            .from('driver_locations_latest')
            .select('driver_id', { count: 'exact', head: true })
            .gte('updated_at', offlineCutoff),
          supabaseService
            .from('driver_location_history')
            .select('id', { count: 'exact', head: true })
            .gte('created_at', todayStart),
        ]);
        return {
          updatesLastMinute: u || 0,
          onlineDrivers: o || 0,
          historyRowsToday: h || 0,
        };
      },
      'driverTracking.getHealthMetrics'
    );

    const fallbackRecommended =
      new Date().getDate() < 20 && env.DRIVER_MAP_EGRESS_PERCENT >= 80;

    return {
      updatesLastMinute,
      onlineDrivers,
      historyRowsToday,
      realtimeEnabled: env.DRIVER_MAP_REALTIME_ENABLED === 'true',
      egressPercent: env.DRIVER_MAP_EGRESS_PERCENT,
      fallbackRecommended,
      fallbackRule: 'Realtime disabled by default to protect Supabase Free Plan egress & logs; server-cached polling is active.',
    };
  }

  static getClientConfig() {
    return {
      realtimeEnabled: env.DRIVER_MAP_REALTIME_ENABLED === 'true',
      pollingIntervalMs: 25_000,
      offlineAfterSeconds: env.DRIVER_OFFLINE_AFTER_SECONDS,
      supabaseUrl: env.DRIVER_MAP_REALTIME_ENABLED === 'true' ? env.SUPABASE_URL : '',
      supabaseAnonKey: env.DRIVER_MAP_REALTIME_ENABLED === 'true' ? env.SUPABASE_ANON_KEY : '',
    };
  }

  static async cleanupHistory() {
    const { data, error } = await supabaseService.rpc('cleanup_old_driver_location_history', {
      retention_days: env.DRIVER_LOCATION_RETENTION_DAYS,
    });
    if (error) throw new Error(error.message);
    return { deletedRows: data || 0 };
  }
}
