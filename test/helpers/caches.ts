import { Cache, createCache as createCacheV7 } from 'cache-manager';
import { createCache as createCacheV6 } from 'cache-manager-v6';
import { Keyv } from 'keyv';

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

class MapWithFailingWrites extends Map<string, unknown> {
  failWrites = false;

  set(key: string, value: unknown): this {
    if (this.failWrites) {
      throw new Error('Simulated store write failure');
    }
    return super.set(key, value);
  }
}

/**
 * A Keyv store whose writes can be made to fail, like a Redis store that loses
 * its connection.
 */
export function createStoreWithFailingWrites(): {
  keyv: Keyv;
  failWrites(value: boolean): void;
} {
  const map = new MapWithFailingWrites();
  const keyv = new Keyv({ store: map });
  // Keyv reports store errors as 'error' events; without a listener Node treats them as unhandled.
  keyv.on('error', () => undefined);
  return {
    keyv,
    failWrites: value => {
      map.failWrites = value;
    },
  };
}
