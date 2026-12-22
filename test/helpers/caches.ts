import { Cache, createCache as createCacheV7 } from 'cache-manager';
import { createCache as createCacheV6 } from 'cache-manager-v6';
import { Keyv, KeyvStoreAdapter } from 'keyv';
import { Keyv as KeyvV6 } from 'keyv-v6';

export interface CacheOptions {
  stores?: Keyv[];
  ttl?: number;
}

export interface CacheManagerVersion {
  major: 6 | 7;
  createCache(options?: CacheOptions): Cache;
}

/** Every supported cache-manager major, so each behaviour is checked on all of them. */
export const cacheManagerVersions: CacheManagerVersion[] = [
  {
    major: 6,
    createCache: options =>
      createCacheV6(
        options as Parameters<typeof createCacheV6>[0],
      ) as unknown as Cache,
  },
  {
    major: 7,
    createCache: options => createCacheV7(options),
  },
];

/** Internal cache keys written by CacheDependencyService, kept in one place. */
export const dataKey = (key: string): string => `D_${key}`;
export const dependencyKey = (key: string): string => `T_${key}`;

class FlakyMap extends Map<string, unknown> {
  failReads = false;
  failWrites = false;

  get(key: string): unknown {
    if (this.failReads) {
      throw new Error('Simulated store read failure');
    }
    return super.get(key);
  }

  set(key: string, value: unknown): this {
    if (this.failWrites) {
      throw new Error('Simulated store write failure');
    }
    return super.set(key, value);
  }

  delete(key: string): boolean {
    if (this.failWrites) {
      throw new Error('Simulated store write failure');
    }
    return super.delete(key);
  }
}

/**
 * A Keyv store whose reads and writes can be made to fail, like a Redis store
 * that loses its connection or rejects writes (OOM, READONLY replica).
 *
 * Keyv 5, which these tests use, catches these errors by default and resolves
 * `false` without logging anything, and cache-manager ignores that `false`: the
 * caller sees a success. With `throwOnErrors: true`, Keyv rethrows them instead,
 * as Keyv 6 does when no 'error' listener is attached.
 */
export function createFlakyStore(options: { throwOnErrors?: boolean } = {}): {
  keyv: Keyv;
  failReads(value: boolean): void;
  failWrites(value: boolean): void;
} {
  const map = new FlakyMap();
  const keyv = new Keyv({ store: map, throwOnErrors: options.throwOnErrors });
  return {
    keyv,
    failReads: value => {
      map.failReads = value;
    },
    failWrites: value => {
      map.failWrites = value;
    },
  };
}

/**
 * The same store on Keyv 6, which `npm install keyv` installs today. Keyv 6 has
 * no `throwOnErrors`: it rethrows store errors unless an 'error' listener is attached.
 */
export function createFlakyStoreV6(): {
  keyv: KeyvV6;
  failWrites(value: boolean): void;
} {
  const map = new FlakyMap();
  const keyv = new KeyvV6({ store: map });
  return {
    keyv,
    failWrites: value => {
      map.failWrites = value;
    },
  };
}

/** Counts how many calls of one kind are in flight at the same time. */
class InFlight {
  private current = 0;
  max = 0;

  async track<T>(operation: () => T): Promise<T> {
    this.current++;
    this.max = Math.max(this.max, this.current);
    try {
      // Answer on a later turn of the event loop, like a store across a network.
      await new Promise(resolve => setImmediate(resolve));
      return operation();
    } finally {
      this.current--;
    }
  }
}

class SlowStore implements KeyvStoreAdapter {
  opts = {};
  reads = new InFlight();
  writes = new InFlight();
  private readonly map = new Map<string, any>();

  get(key: string): Promise<any> {
    return this.reads.track(() => this.map.get(key));
  }

  set(key: string, value: unknown): Promise<boolean> {
    return this.writes.track(() => {
      this.map.set(key, value);
      return true;
    });
  }

  delete(key: string): Promise<boolean> {
    return this.writes.track(() => this.map.delete(key));
  }

  async clear(): Promise<void> {
    this.map.clear();
  }

  on(): this {
    return this;
  }
}

/**
 * A Keyv store that answers asynchronously, like a network store, and records
 * the most reads and writes it had in flight at once. Calls sent one after the
 * other never overlap, so a maximum of 1 means one round-trip per key.
 */
export function createRoundTripTrackingStore(): {
  keyv: Keyv;
  maxReadsAtOnce(): number;
  maxWritesAtOnce(): number;
  reset(): void;
} {
  const store = new SlowStore();
  const keyv = new Keyv({ store });
  return {
    keyv,
    maxReadsAtOnce: () => store.reads.max,
    maxWritesAtOnce: () => store.writes.max,
    reset: () => {
      store.reads = new InFlight();
      store.writes = new InFlight();
    },
  };
}
