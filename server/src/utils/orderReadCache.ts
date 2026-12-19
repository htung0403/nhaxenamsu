import { BoundedTtlCache } from './memoryCache';

// Strictly RAM-bounded server caches for Render Free (512 MB RAM).
// Total combined ceiling across all order read caches <= 18 MB, with immediate write invalidation.
export const deliveryListCache = new BoundedTtlCache<any[]>({
  maxEntries: 12,
  defaultTtlMs: 25_000,
  maxBytes: 10 * 1024 * 1024,
});

export const deliveryInventoryCache = new BoundedTtlCache<any[]>({
  maxEntries: 8,
  defaultTtlMs: 25_000,
  maxBytes: 3 * 1024 * 1024,
});

export const importListCache = new BoundedTtlCache<any>({
  maxEntries: 20,
  defaultTtlMs: 25_000,
  maxBytes: 4 * 1024 * 1024,
});

export const exportListCache = new BoundedTtlCache<any>({
  maxEntries: 15,
  defaultTtlMs: 25_000,
  maxBytes: 2 * 1024 * 1024,
});

export const isOrderReadCacheEnabled = (): boolean =>
  process.env.NODE_ENV !== 'test' && process.env.DISABLE_ORDER_READ_CACHE !== 'true';

export const invalidateOrderReadCaches = (
  scope: 'all' | 'delivery' | 'import' | 'export' = 'all'
): void => {
  if (scope === 'all' || scope === 'delivery') {
    deliveryListCache.clear();
    deliveryInventoryCache.clear();
  }
  if (scope === 'all' || scope === 'import') {
    importListCache.clear();
  }
  if (scope === 'all' || scope === 'export') {
    exportListCache.clear();
  }
};
