import { createHash } from 'crypto';
import { env } from '../../config/env';
import { supabaseService } from '../../config/supabase';
import { pgQuery, withPgFallback } from '../../config/db';
import { BoundedTtlCache } from '../../utils/memoryCache';

type NominatimResult = {
  lat?: string;
  lon?: string;
  display_name?: string;
  importance?: number;
  type?: string;
  class?: string;
};

type VietMapSuggestion = {
  ref_id?: string;
  display?: string;
  name?: string;
  address?: string;
};

type VietMapPlaceResult = {
  ref_id?: string;
  display?: string;
  name?: string;
  address?: string;
  lat?: number;
  lng?: number;
  latitude?: number;
  longitude?: number;
};

type GeocodeResult = {
  latitude: number;
  longitude: number;
  displayName: string;
  provider: 'nominatim' | 'vietmap';
  cached: boolean;
};

export type AddressSuggestion = {
  refId: string;
  displayName: string;
  name?: string;
  address?: string;
  provider: 'vietmap';
};

const FETCH_TIMEOUT_MS = 8_000;
const VIETMAP_DEFAULT_FOCUS = '10.7769,106.7009';

const autocompleteCache = new BoundedTtlCache<AddressSuggestion[]>({
  maxEntries: 500,
  defaultTtlMs: 15 * 60_000,
});
const refIdCache = new BoundedTtlCache<GeocodeResult>({
  maxEntries: 500,
  defaultTtlMs: 30 * 60_000,
});

// Serialized queue enforcing Nominatim's 1 req/sec rate limit across concurrent callers
let nominatimQueue: Promise<void> = Promise.resolve();
let lastNominatimRequestAt = 0;

const normalizeAddress = (address: string) =>
  address
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

const buildAddressKey = (address: string) =>
  createHash('sha256').update(normalizeAddress(address)).digest('hex');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const scheduleNominatimSlot = async () => {
  const prev = nominatimQueue;
  let release!: () => void;
  nominatimQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const elapsed = Date.now() - lastNominatimRequestAt;
    if (elapsed < 1_100) {
      await sleep(1_100 - elapsed);
    }
    lastNominatimRequestAt = Date.now();
  } finally {
    release();
  }
};

const buildQueryAddress = (address: string) => {
  const normalized = address.trim();
  const hasVietnam = /việt nam|viet nam|vietnam/i.test(normalized);
  return hasVietnam ? normalized : `${normalized}, Việt Nam`;
};

const assertVietMapApiKey = () => {
  if (!env.VIETMAP_API_KEY) {
    throw new Error('Chưa cấu hình VIETMAP_API_KEY');
  }
  return env.VIETMAP_API_KEY;
};

const normalizeVietMapSuggestion = (item: VietMapSuggestion): AddressSuggestion | null => {
  if (!item.ref_id || !item.display) return null;
  return {
    refId: item.ref_id,
    displayName: item.display,
    name: item.name,
    address: item.address,
    provider: 'vietmap',
  };
};

export class GeocodingService {
  static async autocompleteAddress(text: string): Promise<AddressSuggestion[]> {
    const normalizedText = text.trim();
    if (normalizedText.length < 2) return [];

    const cacheKey = normalizeAddress(normalizedText);
    return autocompleteCache.getOrSet(cacheKey, async () => {
      const url = new URL('https://maps.vietmap.vn/api/autocomplete/v4');
      url.searchParams.set('apikey', assertVietMapApiKey());
      url.searchParams.set('text', normalizedText);
      url.searchParams.set('focus', VIETMAP_DEFAULT_FOCUS);
      url.searchParams.set('display_type', '6');

      const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) {
        throw new Error(`Không thể lấy gợi ý địa chỉ từ VietMap (${response.status})`);
      }

      const results = (await response.json()) as VietMapSuggestion[];
      return (Array.isArray(results) ? results : [])
        .map(normalizeVietMapSuggestion)
        .filter((item): item is AddressSuggestion => Boolean(item))
        .slice(0, 8);
    });
  }

  static async resolveVietMapPlace(refId: string): Promise<GeocodeResult> {
    const normalizedRefId = refId.trim();
    if (!normalizedRefId) {
      throw new Error('Thiếu mã địa chỉ VietMap');
    }

    const memCached = refIdCache.get(normalizedRefId);
    if (memCached) {
      return { ...memCached, cached: true };
    }

    const url = new URL('https://maps.vietmap.vn/api/place/v4');
    url.searchParams.set('apikey', assertVietMapApiKey());
    url.searchParams.set('refid', normalizedRefId);

    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Không thể lấy tọa độ từ VietMap (${response.status})`);
    }

    const result = (await response.json()) as VietMapPlaceResult;
    const latitude = Number(result.lat ?? result.latitude);
    const longitude = Number(result.lng ?? result.longitude);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error('VietMap không trả về tọa độ hợp lệ');
    }

    const displayName = result.display || [result.name, result.address].filter(Boolean).join(' ') || normalizedRefId;
    const addressKey = buildAddressKey(displayName);
    const nowIso = new Date().toISOString();

    // Omit heavy unused raw_result JSONB to protect Supabase Free Plan 500 MB DB limit
    void withPgFallback(
      async () => {
        await pgQuery(
          `INSERT INTO public.geocode_cache (address_key, query_address, display_name, latitude, longitude, provider, raw_result, last_used_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'vietmap', NULL, $6, $6)
           ON CONFLICT (address_key) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             latitude = EXCLUDED.latitude,
             longitude = EXCLUDED.longitude,
             provider = 'vietmap',
             last_used_at = EXCLUDED.last_used_at,
             updated_at = EXCLUDED.updated_at`,
          [addressKey, displayName, displayName, latitude, longitude, nowIso]
        );
      },
      async () => {
        await supabaseService.from('geocode_cache').upsert(
          {
            address_key: addressKey,
            query_address: displayName,
            display_name: displayName,
            latitude,
            longitude,
            provider: 'vietmap',
            raw_result: null,
            last_used_at: nowIso,
            updated_at: nowIso,
          },
          { onConflict: 'address_key' },
        );
      },
      'geocode.upsertVietMap'
    ).catch(() => {});

    const resolved: GeocodeResult = {
      latitude,
      longitude,
      displayName,
      provider: 'vietmap',
      cached: false,
    };
    refIdCache.set(normalizedRefId, resolved);
    return resolved;
  }

  static async geocodeAddress(address: string): Promise<GeocodeResult> {
    const normalizedAddress = normalizeAddress(address);
    if (normalizedAddress.length < 5) {
      throw new Error('Địa chỉ quá ngắn để tìm tọa độ');
    }

    const addressKey = buildAddressKey(normalizedAddress);
    const cached = await withPgFallback(
      async () => {
        const { rows } = await pgQuery(
          `SELECT latitude, longitude, display_name, provider
           FROM public.geocode_cache
           WHERE address_key = $1
           LIMIT 1`,
          [addressKey]
        );
        return rows[0] || null;
      },
      async () => {
        const { data, error: cacheError } = await supabaseService
          .from('geocode_cache')
          .select('latitude, longitude, display_name, provider')
          .eq('address_key', addressKey)
          .maybeSingle();
        if (cacheError) throw cacheError;
        return data;
      },
      'geocode.lookup'
    );

    if (cached?.latitude !== null && cached?.longitude !== null && cached?.latitude !== undefined && cached?.longitude !== undefined) {
      // Fire-and-forget atomic hit_count touch (does not block read response)
      const nowIso = new Date().toISOString();
      void withPgFallback(
        async () => {
          await pgQuery(
            `UPDATE public.geocode_cache SET hit_count = COALESCE(hit_count, 0) + 1, last_used_at = $2 WHERE address_key = $1`,
            [addressKey, nowIso]
          );
        },
        async () => {
          await supabaseService
            .from('geocode_cache')
            .update({ last_used_at: nowIso })
            .eq('address_key', addressKey);
        },
        'geocode.touch'
      ).catch(() => {});

      return {
        latitude: Number(cached.latitude),
        longitude: Number(cached.longitude),
        displayName: cached.display_name || address,
        provider: cached.provider === 'vietmap' ? 'vietmap' : 'nominatim',
        cached: true,
      };
    }

    await scheduleNominatimSlot();

    const queryAddress = buildQueryAddress(address);
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('countrycodes', 'vn');
    url.searchParams.set('q', queryAddress);

    const response = await fetch(url, {
      headers: {
        'User-Agent': `BanrauDriverMap/1.0 (${env.CLIENT_URL})`,
        'Accept-Language': 'vi,en',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Không thể tìm tọa độ từ OpenStreetMap (${response.status})`);
    }

    const results = (await response.json()) as NominatimResult[];
    const first = results[0];
    const latitude = first?.lat ? Number(first.lat) : NaN;
    const longitude = first?.lon ? Number(first.lon) : NaN;

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error('Không tìm thấy tọa độ phù hợp cho địa chỉ này');
    }

    const displayName = first.display_name || queryAddress;
    const nowIso = new Date().toISOString();

    void withPgFallback(
      async () => {
        await pgQuery(
          `INSERT INTO public.geocode_cache (address_key, query_address, display_name, latitude, longitude, provider, raw_result, last_used_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'nominatim', NULL, $6, $6)
           ON CONFLICT (address_key) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             latitude = EXCLUDED.latitude,
             longitude = EXCLUDED.longitude,
             last_used_at = EXCLUDED.last_used_at,
             updated_at = EXCLUDED.updated_at`,
          [addressKey, queryAddress, displayName, latitude, longitude, nowIso]
        );
      },
      async () => {
        await supabaseService.from('geocode_cache').upsert(
          {
            address_key: addressKey,
            query_address: queryAddress,
            display_name: displayName,
            latitude,
            longitude,
            provider: 'nominatim',
            raw_result: null,
            last_used_at: nowIso,
            updated_at: nowIso,
          },
          { onConflict: 'address_key' },
        );
      },
      'geocode.upsertNominatim'
    ).catch(() => {});

    return {
      latitude,
      longitude,
      displayName,
      provider: 'nominatim',
      cached: false,
    };
  }
}
