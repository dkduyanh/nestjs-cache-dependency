Changelog
==========================
4.0.0 (2026-12-22)
------------------------
- BREAKING CHANGES:
  - Drop NestJS 9. On NestJS 9, use `nestjs-cache-dependency@2`. 3.x installed without `--legacy-peer-deps` only on NestJS 9.0.0 to 9.1.2.
  - The `cache-manager` peer is `^6.0.0 || ^7.0.0` instead of `>=6`.
  - `invalidate()` returns `false` and logs a warning when the cache did not store a new version for every dependency key, for example when Keyv swallowed a failed Redis write. 3.x returned `true` in that case.
  - `delete()` returns `false` and logs a warning when the cache still holds the entry after deleting it, for example when Keyv swallowed a failed Redis delete. 3.x returned `true` in that case.
  - TypeScript: the exported `Dependency` type declares `version?: string | null`, because a dependency key can be missing from the cache.
  - With cache-manager 6, entries with dependency keys cached by 3.x are read as a cache miss once after upgrading.
- Add NestJS 12 support.
- Add `@nestjs/cache-manager` 12 support, from 12.0.5. With Keyv 6, use 12.0.5 or later: older versions, 3.x included, do not recognise a Keyv 6 store, so its errors bypass your `keyv.on('error')` listener.
- Add `getOrSet(key, factory, ttl, dependencyKeys)`: it reads the dependency versions before calling `factory`, so data loaded while an `invalidate()` runs is not cached as fresh. If the cache cannot be read or written, it logs a warning and returns the result of `factory`: only an error from `factory` rejects. Concurrent calls for the same key in one app instance share one `factory` call.
- Fix invalidations lost when two writes happen within the same millisecond: dependency versions are random UUIDs instead of `Date.now()`.
- Fix stale data coming back on cache-manager 6 after a dependency key is evicted.
- Fix `invalidate()` returning `true` when the cache did not store the new version.
- Fix an entry read as a miss once when a new dependency key was given twice, for example `['posts', 'posts']`.
- `get()` logs an entry it cannot read as a warning with the NestJS logger (`Could not read D_…`) instead of `console.error('Invalid JSON: …')`, and still reads it as a miss.
- `invalidate()` reads the dependency keys before and after writing them, to detect a failed write. All dependency keys of a call are read and written at once: `invalidate()` takes 3 round-trips to the store however many keys it has (3.x: one per key, one after another), `get()` takes 2 and `set()` up to 3. `delete()` takes 2 (3.x: 1): it reads the entry back to detect a failed delete.
- Remove the deprecated `lodash.isequal` dependency: the package has no runtime dependencies.
- Stop importing `reflect-metadata` (NestJS loads it) and `@nestjs/common/utils/shared.utils` (not public API).
- Docs: `ttl` is in milliseconds; the README example passed `30`, which caches for 30 ms. `0` never expires; `null` or `undefined` uses the cache's default TTL.
- Docs: NestJS 12 and `@nestjs/cache-manager` 12 need Node.js `^20.19.5 || ^22.17.0 || >=24.1.0`. See the README for ES module apps on older versions.
- Docs: how Keyv 5 and Keyv 6 report store errors, and why to attach `keyv.on('error', ...)`.
- Docs: how to choose a store (in-memory, Redis, Memcached), and the known limitations.
- Docs: a compatibility table for NestJS, `@nestjs/cache-manager` and `cache-manager`. Keyv 6 needs Node.js 22.19 or later.

3.0.2 (2025-09-04)
------------------------
- Normalize the "null" and "undefined" data types when retrieving empty data from the cache.

3.0.1 (2025-09-04)
------------------------
- Fix error "undefined" is not valid JSON while retrieving data from the cache.

3.0.0 (2025-04-26)
------------------------
- Add NestJS v11 support
- Change License from ISC to MIT
- BREAKING CHANGES:
  - `get: <T>(key: string) => Promise<T | null>` Gets a saved value from the cache. Returns a 'null' if not found or expired instead of 'undefined'
  - Drop cache-manager 4 and 5, and `@nestjs/cache-manager` 2. Use cache-manager 6 or later with `@nestjs/cache-manager` 3.

2.0.0 (2023-07-18)
------------------------
- Add NestJS v10 support.
- Add new @nest/cache-manager as a drop-in replacement for the deprecated built-in CacheModule.
- Support multi caching.
- Change ttl datatype back as an integer instead of an object (see 1.0.8).
- Add cache-manager v5 support. 
  - If using cache-manager v4, provide ttl in seconds. 
  - If using cache-manager v5, provide ttl in milliseconds

1.0.8 (2023-01-19)
------------------------
- Fix unable to set cache via Cache-Manager when using ttl as 3rd param.

1.0.6 (2022-10-28)
------------------------
- Add cache delete api.

1.0.5 (2022-10-24)
------------------------
- Update variable and return type declarations.

1.0.4 (2022-10-05)
------------------------
- Downgrade the cache-manager from v5 to v4 due to incompatible issue.

1.0.0 (2022-10-04)
------------------------
- The first official release.