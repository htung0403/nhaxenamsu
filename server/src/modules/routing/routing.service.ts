import { env } from '../../config/env';
import { BoundedTtlCache } from '../../utils/memoryCache';

type Coordinate = {
  latitude: number;
  longitude: number;
};

export type DirectionsInput = {
  origin: Coordinate;
  destination: Coordinate;
};

export type RouteStep = {
  instruction: string;
  distanceMeters: number;
  durationSeconds: number;
  name?: string;
};

export type DirectionsResult = {
  provider: 'osrm';
  cached: boolean;
  distanceMeters: number;
  durationSeconds: number;
  geometry: [number, number][];
  steps: RouteStep[];
};

const ROUTE_CACHE_TTL_MS = 30 * 60 * 1000;
const routeCache = new BoundedTtlCache<Omit<DirectionsResult, 'cached'>>({
  maxEntries: 150,
  defaultTtlMs: ROUTE_CACHE_TTL_MS,
  maxBytes: 2 * 1024 * 1024,
});

const roundOrigin = (value: number) => Math.round(value * 1_000) / 1_000;
const roundDestination = (value: number) => Math.round(value * 10_000) / 10_000;

const cacheKeyFor = (input: DirectionsInput) =>
  [
    roundOrigin(input.origin.latitude),
    roundOrigin(input.origin.longitude),
    roundDestination(input.destination.latitude),
    roundDestination(input.destination.longitude),
  ].join(',');

const assertCoordinate = (point: Coordinate, label: string) => {
  if (!Number.isFinite(point.latitude) || point.latitude < -90 || point.latitude > 90) {
    throw new Error(`${label} latitude không hợp lệ`);
  }
  if (!Number.isFinite(point.longitude) || point.longitude < -180 || point.longitude > 180) {
    throw new Error(`${label} longitude không hợp lệ`);
  }
};

const translateModifier = (modifier?: string) => {
  switch (modifier) {
    case 'left':
      return 'trái';
    case 'right':
      return 'phải';
    case 'slight left':
      return 'hơi chếch trái';
    case 'slight right':
      return 'hơi chếch phải';
    case 'sharp left':
      return 'gắt trái';
    case 'sharp right':
      return 'gắt phải';
    case 'straight':
      return 'thẳng';
    case 'uturn':
      return 'quay đầu';
    default:
      return '';
  }
};

const describeManeuver = (step: any) => {
  const maneuver = step?.maneuver || {};
  const roadName = step?.name ? ` vào ${step.name}` : '';
  const modifier = translateModifier(maneuver.modifier);

  switch (maneuver.type) {
    case 'depart':
      return `Bắt đầu${roadName}`;
    case 'arrive':
      return 'Đến điểm giao';
    case 'turn':
      return `Rẽ${modifier ? ` ${modifier}` : ''}${roadName}`;
    case 'new name':
      return `Tiếp tục${roadName}`;
    case 'roundabout':
    case 'rotary':
      return `Đi vào vòng xoay${roadName}`;
    case 'merge':
      return `Nhập làn${roadName}`;
    case 'fork':
      return `Rẽ nhánh${modifier ? ` ${modifier}` : ''}${roadName}`;
    case 'end of road':
      return `Cuối đường rẽ${modifier ? ` ${modifier}` : ''}${roadName}`;
    case 'continue':
      return `Đi tiếp${roadName}`;
    default:
      return roadName ? `Đi theo${roadName}` : 'Đi tiếp';
  }
};

export class RoutingService {
  static async getDirections(input: DirectionsInput): Promise<DirectionsResult> {
    assertCoordinate(input.origin, 'Điểm đi');
    assertCoordinate(input.destination, 'Điểm đến');

    const cacheKey = cacheKeyFor(input);
    const cached = routeCache.get(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }

    const result = await routeCache.getOrSet(cacheKey, async () => {
      const baseUrl = env.OSRM_BASE_URL.replace(/\/+$/, '');
      const coordinates = `${input.origin.longitude},${input.origin.latitude};${input.destination.longitude},${input.destination.latitude}`;
      const url = new URL(`${baseUrl}/route/v1/driving/${coordinates}`);
      url.searchParams.set('overview', 'simplified');
      url.searchParams.set('geometries', 'geojson');
      url.searchParams.set('steps', 'true');

      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        throw new Error(`OSRM trả về lỗi (${response.status})`);
      }

      const data = (await response.json()) as any;
      const route = data?.routes?.[0];
      if (!route) throw new Error('Không tìm được đường đi phù hợp');

      const geometry = (route.geometry?.coordinates || []).map(([longitude, latitude]: [number, number]) => [
        latitude,
        longitude,
      ]) as [number, number][];

      const steps = (route.legs || [])
        .flatMap((leg: any) => leg.steps || [])
        .map((step: any) => ({
          instruction: describeManeuver(step),
          distanceMeters: Math.round(Number(step.distance || 0)),
          durationSeconds: Math.round(Number(step.duration || 0)),
          name: step.name || undefined,
        }))
        .filter((step: RouteStep) => step.distanceMeters > 0 || step.instruction === 'Đến điểm giao');

      return {
        provider: 'osrm' as const,
        distanceMeters: Math.round(Number(route.distance || 0)),
        durationSeconds: Math.round(Number(route.duration || 0)),
        geometry,
        steps,
      };
    });

    return { ...result, cached: false };
  }
}
