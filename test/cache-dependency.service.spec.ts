import { Cache } from 'cache-manager';
import { CacheDependencyService } from '../src';
import { cacheManagerVersions, dataKey, dependencyKey } from './helpers/caches';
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

    describe('delete', () => {
      it('removes only the given entry', async () => {
        await service.set('posts:page:1', 'one', null, ['posts']);
        await service.set('posts:page:2', 'two', null, ['posts']);

        await service.delete('posts:page:1');

        expect(await service.get('posts:page:1')).toBeNull();
        expect(await service.get('posts:page:2')).toBe('two');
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
    });

    describe('unexpected data in the cache', () => {
      beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
      });

      it.each([
        ['text that is not JSON', 'not json'],
        ['JSON with the wrong shape', '[1, {"not": "an array"}]'],
      ])('returns null instead of throwing for %s', async (_label, raw) => {
        await cache.set(dataKey('key'), raw);

        expect(await service.get('key')).toBeNull();
      });
    });
  },
);
