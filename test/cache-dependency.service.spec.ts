import { Logger } from '@nestjs/common';
import { Cache } from 'cache-manager';
import { CacheDependencyService } from '../src';
import {
  cacheManagerVersions,
  createFlakyStore,
  createRoundTripTrackingStore,
  dataKey,
  dependencyKey,
} from './helpers/caches';
import { FakeClock, useFakeClock } from './helpers/clock';

describe.each(cacheManagerVersions)(
  'CacheDependencyService with cache-manager v$major',
  ({ createCache }) => {
    let clock: FakeClock;
    let cache: Cache;
    let service: CacheDependencyService;

    beforeEach(() => {
      // The clock only moves when a test advances it, so every write in a test
      // happens within the same millisecond unless the test says otherwise.
      clock = useFakeClock();
      cache = createCache();
      service = new CacheDependencyService(cache);
    });

    const createServiceWithFlakyStore = (options?: {
      throwOnErrors?: boolean;
    }) => {
      const store = createFlakyStore(options);
      const flakyCache = createCache({ stores: [store.keyv] });
      return {
        store,
        cache: flakyCache,
        service: new CacheDependencyService(flakyCache),
      };
    };

    describe('set / get', () => {
      it('returns null for a key that was never cached', async () => {
        expect(await service.get('missing')).toBeNull();
      });

      it.each([
        ['an object', { id: 1, tags: ['a', 'b'], nested: { ok: true } }],
        ['an array of rows', [{ id: 1 }, { id: 2 }]],
        ['an empty array', []],
        ['a string', 'hello'],
        ['a number', 42],
        ['zero', 0],
        ['false', false],
      ])('round-trips %s', async (_label, value) => {
        await service.set('key', value, null, ['dep']);

        expect(await service.get('key')).toEqual(value);
      });

      it('accepts a single dependency key given as a string', async () => {
        await service.set('key', 'value', null, 'dep' as unknown as string[]);
        await service.invalidate('dep');

        expect(await service.get('key')).toBeNull();
      });

      it('accepts a new dependency key given twice', async () => {
        await service.set('key', 'value', null, ['dep', 'dep']);

        expect(await service.get('key')).toBe('value');

        await service.invalidate('dep');

        expect(await service.get('key')).toBeNull();
      });
    });

    describe('invalidate', () => {
      it('invalidates every page that depends on the same key', async () => {
        await service.set('posts:page:1', [{ id: 1 }], null, ['posts']);
        await service.set('posts:page:2', [{ id: 2 }], null, ['posts']);

        await service.invalidate('posts');

        expect(await service.get('posts:page:1')).toBeNull();
        expect(await service.get('posts:page:2')).toBeNull();
      });

      it('keeps entries that do not depend on the invalidated key', async () => {
        await service.set('posts:page:1', 'posts', null, ['posts']);
        await service.set('users:page:1', 'users', null, ['users']);

        await service.invalidate('posts');

        expect(await service.get('posts:page:1')).toBeNull();
        expect(await service.get('users:page:1')).toBe('users');
      });

      it('invalidates an entry when any one of its dependencies changes', async () => {
        await service.set('feed', 'data', null, ['posts', 'users']);

        await service.invalidate(['users']);

        expect(await service.get('feed')).toBeNull();
      });

      it('keeps an entry whose dependencies hold different versions', async () => {
        await service.invalidate('posts');
        await service.set('feed', 'data', null, ['users', 'posts']);

        expect(await service.get('feed')).toBe('data');
      });

      it.each([
        ['an empty array', []],
        ['null', null],
        ['undefined', undefined],
      ])(
        'keeps an entry whose dependencies are %s',
        async (_label, dependencies) => {
          await service.set(
            'config',
            'data',
            null,
            dependencies as unknown as string[],
          );

          await service.invalidate('posts');

          expect(await service.get('config')).toBe('data');
        },
      );

      it('serves new data once the entry is cached again', async () => {
        await service.set('posts:page:1', 'old', null, ['posts']);
        await service.invalidate('posts');

        await service.set('posts:page:1', 'new', null, ['posts']);

        expect(await service.get('posts:page:1')).toBe('new');
      });

      it('invalidates an entry cached right after a previous invalidation in the same millisecond', async () => {
        await service.invalidate('posts'); // first write to the database
        await service.set('posts:page:1', 'after first write', null, ['posts']);

        await service.invalidate('posts'); // second write, same millisecond

        expect(await service.get('posts:page:1')).toBeNull();
      });

      it('invalidates an entry in the same millisecond its dependency was first created', async () => {
        await service.set('posts:page:1', 'data', null, ['posts']);

        await service.invalidate('posts');

        expect(await service.get('posts:page:1')).toBeNull();
      });

      it('returns true when given at least one key', async () => {
        expect(await service.invalidate('posts')).toBe(true);
        expect(await service.invalidate(['posts', 'users'])).toBe(true);
      });
    });

    // Keyv can swallow store errors (Keyv 5 by default, Keyv 6 once an 'error' listener is
    // attached), so invalidate() confirms its writes by reading back.
    describe('invalidate result', () => {
      let warn: jest.SpyInstance;

      beforeEach(() => {
        warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
      });

      it('returns false when the store fails to write', async () => {
        const { store, service } = createServiceWithFlakyStore();
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failWrites(true);

        expect(await service.invalidate('posts')).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Could not invalidate ${dependencyKey('posts')}:`,
          ),
        );
      });

      it('returns false when the store can be neither read nor written', async () => {
        const { store, service } = createServiceWithFlakyStore();
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failReads(true);
        store.failWrites(true);

        expect(await service.invalidate('posts')).toBe(false);
      });

      it('returns false when the store goes down during the invalidation', async () => {
        const { store, cache, service } = createServiceWithFlakyStore();
        await service.set('posts:page:1', 'stale', null, ['posts']);
        const set = cache.set;
        jest.spyOn(cache, 'set').mockImplementation((key, value, ttl) => {
          store.failReads(true);
          store.failWrites(true);
          return set(key, value, ttl);
        });

        expect(await service.invalidate('posts')).toBe(false);
      });

      it('returns true and invalidates once the store recovers', async () => {
        const { store, service } = createServiceWithFlakyStore();
        await service.set('posts:page:1', 'stale', null, ['posts']);
        store.failWrites(true);
        await service.invalidate('posts');

        store.failWrites(false);

        expect(await service.invalidate('posts')).toBe(true);
        expect(await service.get('posts:page:1')).toBeNull();
      });

      it('returns true for two invalidations of the same key at the same time', async () => {
        await service.set('posts:page:1', 'stale', null, ['posts']);

        const results = await Promise.all([
          service.invalidate('posts'),
          service.invalidate('posts'),
        ]);

        expect(results).toEqual([true, true]);
        expect(await service.get('posts:page:1')).toBeNull();
        expect(warn).not.toHaveBeenCalled();
      });

      it('rejects when the store is set to throw on errors', async () => {
        const { store, service } = createServiceWithFlakyStore({
          throwOnErrors: true,
        });
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failWrites(true);

        await expect(service.invalidate('posts')).rejects.toThrow(
          'Simulated store write failure',
        );
      });
    });

    // Rule: send the reads and writes of all dependency keys together, never one key after the
    // other: each call is a round-trip to the store, so N keys would cost N round-trips.
    describe('round-trips to the store', () => {
      const dependencies = ['posts', 'users', 'tags'];
      let store: ReturnType<typeof createRoundTripTrackingStore>;
      let trackedService: CacheDependencyService;

      beforeEach(async () => {
        store = createRoundTripTrackingStore();
        trackedService = new CacheDependencyService(
          createCache({ stores: [store.keyv] }),
        );
        await trackedService.set('posts:page:1', 'data', null, dependencies);
        store.reset();
      });

      it('reads and writes all dependency keys at once in invalidate()', async () => {
        expect(await trackedService.invalidate(dependencies)).toBe(true);

        expect(store.maxReadsAtOnce()).toBe(dependencies.length);
        expect(store.maxWritesAtOnce()).toBe(dependencies.length);
      });

      it('reads all dependency keys at once in get()', async () => {
        expect(await trackedService.get('posts:page:1')).toBe('data');

        expect(store.maxReadsAtOnce()).toBe(dependencies.length);
      });

      it('reads and creates all new dependency keys at once in set()', async () => {
        await trackedService.set('users:page:1', 'data', null, ['a', 'b', 'c']);

        expect(store.maxReadsAtOnce()).toBe(3);
        expect(store.maxWritesAtOnce()).toBe(3);
      });
    });

    // A dependency key can disappear: Redis maxmemory eviction, a manual DEL, or a
    // failover to a replica that missed the write. A missing version must never match.
    describe('missing dependency keys', () => {
      it('keeps an invalidated entry invalid after its dependency key is evicted', async () => {
        await service.set('posts:page:1', 'stale', 60_000, ['posts']);
        await service.invalidate('posts');
        expect(await service.get('posts:page:1')).toBeNull();

        await cache.del(dependencyKey('posts'));

        expect(await service.get('posts:page:1')).toBeNull();
      });

      it('drops an entry whose dependency key has been evicted', async () => {
        await service.set('posts:page:1', 'data', 60_000, ['posts']);

        await cache.del(dependencyKey('posts'));

        expect(await service.get('posts:page:1')).toBeNull();
      });

      it('drops an entry cached by an older version with a null dependency version', async () => {
        // Versions up to 3.0.x stored `version: null` on cache-manager v6.
        await cache.set(
          dataKey('posts:page:1'),
          JSON.stringify([
            'cached by 3.0.x',
            [{ key: dependencyKey('posts'), version: null }],
          ]),
        );

        expect(await service.get('posts:page:1')).toBeNull();
      });
    });

    describe('getOrSet', () => {
      it('loads and caches the data on a miss', async () => {
        const factory = jest.fn(async () => 'data');

        expect(await service.getOrSet('key', factory, null, ['dep'])).toBe(
          'data',
        );

        expect(factory).toHaveBeenCalledTimes(1);
        expect(await service.get('key')).toBe('data');
      });

      it('returns the cached data without calling factory', async () => {
        await service.set('key', 'cached', null, ['dep']);
        const factory = jest.fn(async () => 'loaded');

        expect(await service.getOrSet('key', factory, null, ['dep'])).toBe(
          'cached',
        );

        expect(factory).not.toHaveBeenCalled();
      });

      it('loads again after the dependency is invalidated', async () => {
        await service.getOrSet('posts:page:1', () => 'old', null, ['posts']);
        await service.invalidate('posts');

        expect(
          await service.getOrSet('posts:page:1', () => 'new', null, ['posts']),
        ).toBe('new');
      });

      it('does not keep data loaded before a concurrent invalidation', async () => {
        let database = 'v1';
        const loaded = await service.getOrSet(
          'posts:page:1',
          async () => {
            const rows = database; // request A reads the database
            database = 'v2'; // request B writes to the database...
            await service.invalidate('posts'); // ...and invalidates
            return rows;
          },
          null,
          ['posts'],
        );

        expect(loaded).toBe('v1'); // request A still answers with what it read
        expect(await service.get('posts:page:1')).toBeNull();
        expect(
          await service.getOrSet('posts:page:1', () => database, null, [
            'posts',
          ]),
        ).toBe('v2');
      });

      it('keeps data when a concurrent invalidation targets another dependency', async () => {
        await service.getOrSet(
          'posts:page:1',
          async () => {
            await service.invalidate('users');
            return 'posts';
          },
          null,
          ['posts'],
        );

        expect(await service.get('posts:page:1')).toBe('posts');
      });

      it.each([
        ['a single key', 'posts'],
        ['an array of keys', ['posts']],
        ['an empty array', []],
        ['null', null],
      ])(
        'accepts dependency keys given as %s',
        async (_label, dependencyKeys) => {
          // null is not in the type, but a JavaScript caller can pass it.
          await service.getOrSet(
            'key',
            () => 'data',
            null,
            dependencyKeys as string | string[],
          );

          expect(await service.get('key')).toBe('data');
        },
      );

      it('caches the data when a new dependency key is given twice', async () => {
        const factory = jest.fn(() => 'data');

        await service.getOrSet('key', factory, null, ['dep', 'dep']);

        expect(
          await service.getOrSet('key', factory, null, ['dep', 'dep']),
        ).toBe('data');
        expect(factory).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['null', null],
        ['undefined', undefined],
      ])('does not cache a %s result', async (_label, result) => {
        const factory = jest.fn(() => result);

        await service.getOrSet('key', factory, null, ['dep']);
        await service.getOrSet('key', factory, null, ['dep']);

        expect(factory).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['zero', 0],
        ['false', false],
        ['an empty string', ''],
        ['an empty array', []],
      ])('caches %s', async (_label, result) => {
        const factory = jest.fn(() => result);

        await service.getOrSet('key', factory, null, ['dep']);

        expect(await service.getOrSet('key', factory, null, ['dep'])).toEqual(
          result,
        );
        expect(factory).toHaveBeenCalledTimes(1);
      });

      it('passes on an error from factory and caches nothing', async () => {
        const factory = () => Promise.reject(new Error('database is down'));

        await expect(
          service.getOrSet('key', factory, null, ['dep']),
        ).rejects.toThrow('database is down');

        expect(await service.get('key')).toBeNull();
      });

      describe('when the cache fails', () => {
        let warn: jest.SpyInstance;

        beforeEach(() => {
          warn = jest
            .spyOn(Logger.prototype, 'warn')
            .mockImplementation(() => undefined);
        });

        it('returns the loaded data when the cache cannot be written', async () => {
          const { store, service } = createServiceWithFlakyStore({
            throwOnErrors: true,
          });
          await service.invalidate('dep');
          store.failWrites(true);
          const factory = jest.fn(() => 'data');

          expect(await service.getOrSet('key', factory, null, ['dep'])).toBe(
            'data',
          );

          expect(factory).toHaveBeenCalledTimes(1);
          expect(await service.get('key')).toBeNull();
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(`Could not cache ${dataKey('key')}:`),
          );
        });

        it('returns the loaded data when a new dependency key cannot be written', async () => {
          const { store, service } = createServiceWithFlakyStore({
            throwOnErrors: true,
          });
          store.failWrites(true);
          const factory = jest.fn(() => 'data');

          expect(await service.getOrSet('key', factory, null, ['dep'])).toBe(
            'data',
          );

          expect(factory).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(`Could not cache ${dataKey('key')}:`),
          );
        });

        it('returns the loaded data when the cache cannot be read', async () => {
          jest
            .spyOn(cache, 'get')
            .mockRejectedValue(new Error('Simulated store read failure'));

          expect(
            await service.getOrSet('key', () => 'data', null, ['dep']),
          ).toBe('data');

          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(`Could not cache ${dataKey('key')}:`),
          );
        });

        it('passes on an error from factory', async () => {
          const { store, service } = createServiceWithFlakyStore({
            throwOnErrors: true,
          });
          store.failWrites(true);
          const factory = () => Promise.reject(new Error('database is down'));

          await expect(
            service.getOrSet('key', factory, null, ['dep']),
          ).rejects.toThrow('database is down');
        });
      });

      // A hot key misses right after invalidate() or when its TTL ends: every request that
      // arrives while factory is loading must not query the database again.
      describe('concurrent calls', () => {
        const load = <T>(value: T) =>
          jest.fn(async () => {
            await new Promise(resolve => setImmediate(resolve)); // a database round-trip
            return value;
          });
        const concurrently = <T>(count: number, call: () => Promise<T>) =>
          Promise.all(Array.from({ length: count }, call));
        const until = async (condition: () => boolean) => {
          for (let i = 0; i < 100 && !condition(); i++) {
            await new Promise(resolve => setImmediate(resolve));
          }
          expect(condition()).toBe(true);
        };

        it('call factory once for concurrent misses of the same key', async () => {
          await service.invalidate('posts');
          const factory = load([{ id: 1 }]);

          const results = await concurrently(50, () =>
            service.getOrSet('posts:page:1', factory, null, ['posts']),
          );

          expect(factory).toHaveBeenCalledTimes(1);
          expect(results).toEqual(Array(50).fill([{ id: 1 }]));
          expect(await service.get('posts:page:1')).toEqual([{ id: 1 }]);
        });

        it('call factory once and create a new dependency key once', async () => {
          const set = jest.spyOn(cache, 'set');
          const factory = load('data');

          await concurrently(50, () =>
            service.getOrSet('key', factory, null, ['new-dep']),
          );

          expect(factory).toHaveBeenCalledTimes(1);
          expect(set.mock.calls.map(([key]) => key).sort()).toEqual([
            dataKey('key'),
            dependencyKey('new-dep'),
          ]);
          expect(await service.get('key')).toBe('data');
        });

        it('give each call its own copy of the data', async () => {
          const rows = [{ id: 1, likedByMe: false }];

          const [first, second, third] = await concurrently(3, () =>
            service.getOrSet('posts:page:1', load(rows), null, ['posts']),
          );
          second[0].likedByMe = true; // one request adds a per-user field

          expect(first).toBe(rows); // the call that loaded gets what factory returned
          expect(first[0].likedByMe).toBe(false);
          expect(third[0].likedByMe).toBe(false);
          expect(third).not.toBe(first);
        });

        it('give the calls that join the data as a cache hit would', async () => {
          const [first, second] = await concurrently(2, () =>
            service.getOrSet('key', load({ at: new Date(0) }), null, ['dep']),
          );

          expect(first).toEqual({ at: new Date(0) });
          expect(second).toEqual(await service.get('key'));
          expect(second).toEqual({ at: new Date(0).toISOString() });
        });

        it.each([
          ['this app instance', () => service],
          ['another app instance', () => new CacheDependencyService(cache)],
        ])(
          'do not share a load that started before an invalidation from %s',
          async (_label, invalidator) => {
            let database = 'v1';
            let release!: () => void;
            const released = new Promise<void>(resolve => (release = resolve));
            const factory = jest.fn(async () => {
              const rows = database;
              await released;
              return rows;
            });
            const first = service.getOrSet('posts:page:1', factory, null, [
              'posts',
            ]);
            await until(() => factory.mock.calls.length === 1); // request A reads v1

            database = 'v2'; // request B writes to the database...
            await invalidator().invalidate('posts'); // ...and invalidates
            const second = service.getOrSet('posts:page:1', factory, null, [
              'posts',
            ]); // request C starts after the invalidation
            release();

            expect(await first).toBe('v1');
            expect(await second).toBe('v2');
            expect(factory).toHaveBeenCalledTimes(2);
            expect(await service.get('posts:page:1')).toBe('v2');
          },
        );

        it('do not share a load between different keys or dependency keys', async () => {
          const factory = load('data');

          await Promise.all([
            service.getOrSet('posts:page:1', factory, null, ['posts']),
            service.getOrSet('posts:page:2', factory, null, ['posts']),
            service.getOrSet('posts:page:1', factory, null, ['users']),
          ]);

          expect(factory).toHaveBeenCalledTimes(3);
        });

        it('pass the error from factory to every call that shares it, then load again', async () => {
          const factory = jest
            .fn()
            .mockRejectedValueOnce(new Error('database is down'))
            .mockResolvedValue('data');

          const results = await Promise.allSettled(
            Array.from({ length: 3 }, () =>
              service.getOrSet('key', factory, null, ['dep']),
            ),
          );

          expect(results).toEqual(
            Array(3).fill({
              status: 'rejected',
              reason: new Error('database is down'),
            }),
          );
          expect(factory).toHaveBeenCalledTimes(1);
          expect(await service.getOrSet('key', factory, null, ['dep'])).toBe(
            'data',
          );
          expect(factory).toHaveBeenCalledTimes(2);
        });

        it('load again once the shared call has finished', async () => {
          const factory = load('data');
          await concurrently(3, () =>
            service.getOrSet('key', factory, null, ['dep']),
          );

          await service.delete('key'); // the versions stay the same
          await service.getOrSet('key', factory, null, ['dep']);

          expect(factory).toHaveBeenCalledTimes(2);
        });

        it('share a null result without caching it', async () => {
          const factory = load(null);

          const results = await concurrently(3, () =>
            service.getOrSet('key', factory, null, ['dep']),
          );

          expect(results).toEqual([null, null, null]);
          expect(factory).toHaveBeenCalledTimes(1);
          await service.getOrSet('key', factory, null, ['dep']);
          expect(factory).toHaveBeenCalledTimes(2);
        });

        describe('when the cache fails', () => {
          let warn: jest.SpyInstance;

          beforeEach(() => {
            warn = jest
              .spyOn(Logger.prototype, 'warn')
              .mockImplementation(() => undefined);
          });

          it('share the loaded data when the cache cannot be written', async () => {
            const { store, service } = createServiceWithFlakyStore({
              throwOnErrors: true,
            });
            await service.invalidate('dep');
            store.failWrites(true);
            const factory = load({ id: 1 });

            const results = await concurrently(3, () =>
              service.getOrSet('key', factory, null, ['dep']),
            );

            expect(results).toEqual(Array(3).fill({ id: 1 }));
            expect(new Set(results).size).toBe(3);
            expect(factory).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledTimes(1);
          });

          it('call factory for each call when the cache cannot be read', async () => {
            jest
              .spyOn(cache, 'get')
              .mockRejectedValue(new Error('Simulated store read failure'));
            const factory = load('data');

            await concurrently(3, () =>
              service.getOrSet('key', factory, null, ['dep']),
            );

            expect(factory).toHaveBeenCalledTimes(3);
          });

          it('call factory for each call when the data cannot be serialized', async () => {
            const factory = jest.fn(async () => ({ count: BigInt(1) }));

            const results = await concurrently(3, () =>
              service.getOrSet('key', factory, null, ['dep']),
            );

            expect(results).toEqual(Array(3).fill({ count: BigInt(1) }));
            expect(new Set(results).size).toBe(3);
            expect(factory).toHaveBeenCalledTimes(3);
          });
        });
      });

      it('expires an entry after ttl milliseconds', async () => {
        await service.getOrSet('key', () => 'value', 1_000, ['dep']);

        clock.advance(999);
        expect(await service.get('key')).toBe('value');

        clock.advance(2);
        expect(await service.get('key')).toBeNull();
      });
    });

    describe('delete', () => {
      it('removes only the given entry', async () => {
        await service.set('posts:page:1', 'one', null, ['posts']);
        await service.set('posts:page:2', 'two', null, ['posts']);

        await service.delete('posts:page:1');

        expect(await service.get('posts:page:1')).toBeNull();
        expect(await service.get('posts:page:2')).toBe('two');
      });

      it('returns true once the entry is gone', async () => {
        await service.set('posts:page:1', 'one', null, ['posts']);

        expect(await service.delete('posts:page:1')).toBe(true);
        expect(await service.delete('never-cached')).toBe(true);
      });

      it('returns false when the store fails to delete', async () => {
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const { store, service } = createServiceWithFlakyStore();
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failWrites(true);

        expect(await service.delete('posts:page:1')).toBe(false);
        expect(await service.get('posts:page:1')).toBe('stale');
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Could not delete ${dataKey('posts:page:1')}:`,
          ),
        );
      });

      it('rejects when the store is set to throw on errors', async () => {
        const { store, service } = createServiceWithFlakyStore({
          throwOnErrors: true,
        });
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failWrites(true);

        await expect(service.delete('posts:page:1')).rejects.toThrow(
          'Simulated store write failure',
        );
      });
    });

    describe('ttl', () => {
      it('expires an entry after ttl milliseconds', async () => {
        await service.set('key', 'value', 1_000, ['dep']);

        clock.advance(999);
        expect(await service.get('key')).toBe('value');

        clock.advance(2);
        expect(await service.get('key')).toBeNull();
      });

      it('keeps an entry without ttl', async () => {
        await service.set('key', 'value', null, ['dep']);

        clock.advance(365 * 24 * 60 * 60 * 1_000);

        expect(await service.get('key')).toBe('value');
      });

      it("uses the cache's default ttl when ttl is null", async () => {
        const withDefault = new CacheDependencyService(
          createCache({ ttl: 1_000 }),
        );
        await withDefault.set('key', 'value', null, ['dep']);

        clock.advance(999);
        expect(await withDefault.get('key')).toBe('value');

        clock.advance(2);
        expect(await withDefault.get('key')).toBeNull();
      });

      it('keeps an entry with ttl 0 even when the cache has a default ttl', async () => {
        const withDefault = new CacheDependencyService(
          createCache({ ttl: 1_000 }),
        );
        await withDefault.set('key', 'value', 0, ['dep']);

        clock.advance(365 * 24 * 60 * 60 * 1_000);

        expect(await withDefault.get('key')).toBe('value');
      });
    });

    describe('unexpected data in the cache', () => {
      let warn: jest.SpyInstance;
      let consoleError: jest.SpyInstance;

      beforeEach(() => {
        warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        consoleError = jest
          .spyOn(console, 'error')
          .mockImplementation(() => undefined);
      });

      it.each([
        ['text that is not JSON', 'not json'],
        ['JSON with the wrong shape', '[1, {"not": "an array"}]'],
      ])('returns null instead of throwing for %s', async (_label, raw) => {
        await cache.set(dataKey('key'), raw);

        expect(await service.get('key')).toBeNull();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`Could not read ${dataKey('key')}:`),
        );
        expect(consoleError).not.toHaveBeenCalled();
      });

      it('returns null when a dependency key cannot be read', async () => {
        await service.set('key', 'data', null, ['dep']);
        const get = cache.get;
        jest
          .spyOn(cache, 'get')
          .mockImplementation(key =>
            key === dependencyKey('dep')
              ? Promise.reject(new Error('Simulated store read failure'))
              : get(key),
          );

        expect(await service.get('key')).toBeNull();
        expect(warn).toHaveBeenCalledWith(
          `Could not read ${dataKey('key')}: Simulated store read failure (read as a cache miss)`,
        );
      });
    });
  },
);
