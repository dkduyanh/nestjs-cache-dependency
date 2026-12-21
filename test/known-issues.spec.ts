/**
 * Known bugs, reproduced as tests.
 *
 * Each test asserts the CORRECT behaviour. While the bug exists it is declared
 * with `it.failing`, so the suite stays green. When a fix makes the test pass,
 * Jest reports it as failed ("failing test passed"): switch it to a normal `it`
 * (or move it into the main spec) as part of that fix.
 *
 * `it.failing` also passes when a test breaks for an unrelated reason, such as
 * a typo. To see the real assertion errors, run these tests as normal tests:
 *
 *   KNOWN_BUGS=strict npx jest test/known-issues.spec.ts
 */
import { Keyv } from 'keyv';
import { CacheDependencyService } from '../src';
import {
  cacheManagerVersions,
  createStoreWithFailingWrites,
  dependencyKey,
} from './helpers/caches';
import { useFakeClock } from './helpers/clock';

const strict = process.env.KNOWN_BUGS === 'strict';

/** `it.failing` while the bug affects this configuration, `it` otherwise. */
const knownBug = (affected = true): jest.It =>
  affected && !strict ? it.failing : it;

describe.each(cacheManagerVersions)(
  'Known issues with cache-manager v$major',
  ({ major, createCache }) => {
    beforeEach(() => {
      // Time never moves: every step of every test happens within one millisecond.
      useFakeClock();
    });

    knownBug(major === 6)(
      'an invalidated entry must stay invalid after its dependency key is evicted',
      async () => {
        const cache = createCache();
        const service = new CacheDependencyService(cache);
        await service.set('posts:page:1', 'stale', 60_000, ['posts']);
        await service.invalidate('posts');
        expect(await service.get('posts:page:1')).toBeNull();

        // Redis maxmemory eviction, a manual DEL or a failover drops the key.
        await cache.del(dependencyKey('posts'));

        expect(await service.get('posts:page:1')).toBeNull();
      },
    );

    knownBug()(
      'with a per-instance memory store in front of a shared store, an invalidation on one instance must reach the others',
      async () => {
        const shared = new Keyv();
        const instanceA = new CacheDependencyService(
          createCache({ stores: [new Keyv(), shared] }),
        );
        const instanceB = new CacheDependencyService(
          createCache({ stores: [new Keyv(), shared] }),
        );
        await instanceA.invalidate('posts');
        await instanceA.set('posts:page:1', 'stale', null, ['posts']);
        expect(await instanceA.get('posts:page:1')).toBe('stale');

        await instanceB.invalidate('posts');

        expect(await instanceA.get('posts:page:1')).toBeNull();
      },
    );

    knownBug()(
      'invalidate must not report success when the store fails to write',
      async () => {
        const store = createStoreWithFailingWrites();
        const service = new CacheDependencyService(
          createCache({ stores: [store.keyv] }),
        );
        await service.set('posts:page:1', 'stale', null, ['posts']);

        store.failWrites(true);
        const result = await service
          .invalidate('posts')
          .catch(() => 'rejected');

        expect(result).not.toBe(true);
      },
    );

    knownBug()(
      'dependency keys must expire instead of living in the cache forever',
      async () => {
        const cache = createCache();
        const service = new CacheDependencyService(cache);
        await service.set('user:1:profile', 'profile', 60_000, ['user-1']);
        await service.invalidate('user-1');
        expect(await cache.get(dependencyKey('user-1'))).toBeDefined();

        expect(typeof (await cache.ttl(dependencyKey('user-1')))).toBe(
          'number',
        );
      },
    );
  },
);
