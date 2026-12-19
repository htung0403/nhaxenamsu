export interface BoundedCacheOptions {
  maxEntries: number;
  defaultTtlMs: number;
  maxBytes?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  bytes: number;
}

const estimateBytes = (value: unknown): number => {
  if (value === null || value === undefined) return 16;
  if (typeof value === 'string') return value.length * 2;
  if (typeof value === 'number' || typeof value === 'boolean') return 16;
  if (Buffer.isBuffer(value)) return value.byteLength;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 1024;
  }
};

/**
 * Bounded LRU + TTL cache with in-flight promise coalescing.
 * Designed for Render Free (512 MB RAM) to cut Supabase Egress & Log Ingestion safely without memory leaks.
 */
export class BoundedTtlCache<T = any> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly maxBytes?: number;
  private totalBytes = 0;

  constructor(options: BoundedCacheOptions) {
    this.maxEntries = Math.max(1, options.maxEntries);
    this.defaultTtlMs = Math.max(1, options.defaultTtlMs);
    this.maxBytes = options.maxBytes;
  }

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    if (Date.now() >= entry.expiresAt) {
      this.deleteEntry(key, entry);
      return undefined;
    }

    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs = this.defaultTtlMs): void {
    const existing = this.store.get(key);
    if (existing) {
      this.deleteEntry(key, existing);
    }

    const bytes = this.maxBytes ? estimateBytes(value) : 0;
    if (this.maxBytes && bytes > this.maxBytes) {
      // Single payload exceeds the entire budget — skip caching rather than evicting everything.
      return;
    }

    const entry: CacheEntry<T> = {
      value,
      expiresAt: Date.now() + Math.max(1, ttlMs),
      bytes,
    };
    this.store.set(key, entry);
    this.totalBytes += bytes;
    this.evictIfNeeded();
  }

  async getOrSet(key: string, factory: () => Promise<T>, ttlMs = this.defaultTtlMs): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }

    const promise = (async () => {
      try {
        const value = await factory();
        this.set(key, value, ttlMs);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  delete(key: string): void {
    const existing = this.store.get(key);
    if (existing) {
      this.deleteEntry(key, existing);
    }
  }

  deleteByPrefix(prefix: string): void {
    for (const [key, entry] of this.store.entries()) {
      if (key.startsWith(prefix)) {
        this.deleteEntry(key, entry);
      }
    }
  }

  clear(): void {
    this.store.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.store.size;
  }

  get approxBytes(): number {
    return this.totalBytes;
  }

  private deleteEntry(key: string, entry: CacheEntry<T>): void {
    this.store.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  private evictIfNeeded(): void {
    const now = Date.now();
    // First evict expired entries from oldest end
    for (const [key, entry] of this.store.entries()) {
      if (now >= entry.expiresAt) {
        this.deleteEntry(key, entry);
      } else {
        break;
      }
    }

    while (
      this.store.size > this.maxEntries ||
      (this.maxBytes !== undefined && this.totalBytes > this.maxBytes && this.store.size > 0)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestEntry = this.store.get(oldestKey);
      if (oldestEntry) {
        this.deleteEntry(oldestKey, oldestEntry);
      }
    }
  }
}
