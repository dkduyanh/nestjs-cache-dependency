# nestjs-cache-dependency

## Description

Cache dependency for Nestjs.

A cache data item will associate with one or multiple dependency keys. By invalidating a dependency key, all cache data items that are associated with it will be invalidated either. 

It is useful in case we have a lot of relevant data such as a list with pagination or user data.

## Installation

```bash
$ npm i --save nestjs-cache-dependency
```

| nestjs-cache-dependency | NestJS     | `@nestjs/cache-manager` | `cache-manager` |
| ----------------------- | ---------- | ----------------------- | --------------- |
| 4.x                     | 10, 11, 12 | 3.x, 12.0.5 or later    | 6, 7            |
| 3.x                     | 10, 11     | 3.x                     | 6, 7            |
| 2.x                     | 9, 10      | 2.x                     | 4, 5            |

- On NestJS 12, use `@nestjs/cache-manager` 12.0.5 or later: 3.x does not support NestJS 12.
- NestJS 12 and `@nestjs/cache-manager` 12 need Node.js `^20.19.5 || ^22.17.0 || >=24.1.0`.
- Keyv 6 needs `@nestjs/cache-manager` 12.0.5 or later, and Node.js 22.19 or later.

> **Note:** If an ES module app must run on Node.js 20.19.0–20.19.4, 22.12–22.16 or 24.0, put `import '@nestjs/cache-manager';` on the first line of `main.ts`. Otherwise it can fail to start with `ERR_REQUIRE_CYCLE_MODULE` or `Cannot access 'CACHE_MANAGER' before initialization`.

## Usage

Register `CacheDependencyModule`:

```typescript
import { CacheDependencyModule } from 'nestjs-cache-dependency';

@Module({
  imports: [
    CacheDependencyModule.register(),
    ...
  ],
  providers: [...],
})
export class AppModule {}
```

Inject `CacheDependencyService`:
```typescript
@Injectable()
export class MyService {
  constructor(private readonly cacheDependencyService: CacheDependencyService) {}
}
```

## Examples 

The third argument of `set()` and `getOrSet()` is the TTL in **milliseconds**:

- `0`: the entry never expires.
- `null` or `undefined`: the default TTL of the cache (`CacheModule.register({ ttl })`). Without one, the entry never expires.

```typescript
// Set multiple cache with a dependency key 'user-123', for 30 seconds
await this.cacheDependencyService.set('user_42_profile', 'myprofile', 30_000, [
  'user-123',
]);
await this.cacheDependencyService.set('user_42_stats', 'mystats', 30_000, [
  'user-123',
]);

// Get data from cache
console.log(await this.cacheDependencyService.get('user_42_profile')); //'myprofile'
console.log(await this.cacheDependencyService.get('user_42_stats')); //'mystats'

// invalidating cache data associate with 'user-123'
await this.cacheDependencyService.invalidate(['user-123']);

// Get data from cache
console.log(await this.cacheDependencyService.get('user_42_profile')); //null
console.log(await this.cacheDependencyService.get('user_42_stats')); //null
```

## Avoid caching stale data with `getOrSet`

`set()` reads the dependency versions when it is called, not when the data was loaded. If another request calls `invalidate()` in between, the old data is cached as fresh:

1. Request A loads posts from the database (old data).
2. Request B updates a post and calls `invalidate('posts')`.
3. Request A calls `set()`: the old data is stored with the new version and served until the next `invalidate('posts')` or until its TTL ends.

`getOrSet()` reads the versions before it loads the data, so in this case the entry is dropped on the next read:

```typescript
const posts = await this.cacheDependencyService.getOrSet(
  `posts?page=${page}`,
  () => this.postRepository.find({ skip: (page - 1) * 20, take: 20 }),
  60_000, // ttl in milliseconds
  ['posts'],
);
```

> **Note:** Pass a function that loads the data, not the data itself. Loading the data first and passing it in would:
>
> - query the database on every call, even when the entry is cached;
> - read the versions after the data was loaded, so the old data can be cached as fresh, as with `set()` above.
>
> If you already have the data, use `set()`.

- On a cache hit, the factory is not called.
- Concurrent calls for the same key and dependency keys in one app instance share one factory call, unless a dependency key was invalidated after it started. The calls that join it get a copy of its data, as from a cache hit. Each app instance still calls the factory once.
- The calls that share a factory call wait for it: if it never settles, neither do they. Give the factory's queries a timeout.
- A `null` or `undefined` result is not cached.
- If the factory throws, nothing is cached and the error is passed on.
- If the cache cannot be read or written, `getOrSet()` logs a warning and returns the result of the factory without caching it.
- Call `invalidate()` after the database write is committed, not inside the transaction.

## When an invalidation fails

`invalidate()` returns `false` when it cannot confirm that every dependency key now holds a new version, for example when Redis rejects the write (`OOM`, `READONLY` after a failover) or cannot be reached. It also logs a warning. Entries that depend on those keys may then still be served. Depending on how Keyv is set up, the same failure can make `invalidate()` reject instead, so handle both:

```typescript
await this.postRepository.save(post);
const invalidated = await this.cacheDependencyService
  .invalidate('posts')
  .catch(() => false);
if (!invalidated) {
  // retry, or report it
}
```

- Set a TTL on cached data, so that stale data expires even if an invalidation is lost.
- `delete()` reads the entry back the same way: it returns `false` and logs a warning when the cache still holds it.
- Whether a store error rejects depends on Keyv. When it does, `set()` and `delete()` also reject if the cache cannot be written.
  - Keyv 5 hides it, unless `throwOnErrors` is enabled on both Keyv and the store adapter. `createKeyv(url, { throwOnErrors: true })` from `@keyv/redis` 5 does both.
  - Keyv 6 rejects when no `error` listener is attached, and hides the error once one is. With Keyv 6, use `@nestjs/cache-manager` 12.0.5 or later: older versions do not recognise a Keyv 6 instance and wrap it in another Keyv that has no listener, so errors reject even when you attached one.
- Attach an error listener to each Keyv store (`keyv.on('error', ...)`), especially with Keyv 6: without one, Keyv 6 stops Node when a store reports an error while no call is running (a dropped connection, for example), or when a background write fails with `nonBlocking: true`.
- To confirm the result, `invalidate()` reads the dependency keys before and after writing them. All keys are sent together, so a call costs 3 round-trips to the store however many keys it has.
- With several stores (`stores: [memory, redis]`) or `nonBlocking: true`, the result only reflects the store that answers the read first.

## Choosing a store

`CacheDependencyService` uses the cache of `@nestjs/cache-manager`, so it works with any Keyv store. Register `CacheModule` with `isGlobal: true`, as in the examples below. Otherwise Nest cannot resolve `CacheDependencyService`.

| Store                                                              | Several app instances | Set up                                                |
| ------------------------------------------------------------------ | --------------------- | ----------------------------------------------------- |
| In-memory (the default)                                            | No                    | A size limit                                          |
| Redis, with `@keyv/redis`                                          | Yes                   | Timeouts, an eviction policy, an error listener       |
| Memcached, with `@keyv/memcache`                                   | Yes                   | An error listener; short keys with `@keyv/memcache` 2 |
| Multi-tier caching: memory, then Redis (`stores: [memory, redis]`) | No                    | See [Known limitations](#known-limitations)           |

> **Note:** With Keyv 5, TypeScript can reject the store in `stores` with `TS2322 … Types have separate declarations of a private property`. Keyv 5 has separate types for CommonJS and ES modules, and your app and `@nestjs/cache-manager` can load different ones: `@nestjs/cache-manager` 12 is an ES module, 3.x is CommonJS. The code still runs correctly. Use Keyv 6 with `@nestjs/cache-manager` 12.0.5 or later, or cast the store (`as any`).

### In-memory

Each app instance has its own cache, and `invalidate()` only reaches the instance that calls it. Use it when the app runs as a single instance.

Dependency keys never expire, so the cache keeps one key for every dependency ever used, for example one per post: `post-123`, `post-456`. The default store also keeps an expired entry until it is read again. Memory keeps growing. Bound it with `CacheableMemory` from the `cacheable` package:

```typescript
import { Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { CacheableMemory } from 'cacheable';
import { Keyv } from 'keyv';
import { CacheDependencyModule } from 'nestjs-cache-dependency';

@Module({
  imports: [
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: () => ({
        stores: [
          new Keyv({
            store: new CacheableMemory({
              lruSize: 10_000, // keep at most 10,000 keys, drop the least recently used
              checkInterval: 60_000, // remove expired keys every minute
            }),
          }),
        ],
      }),
    }),
    CacheDependencyModule.register(),
  ],
})
export class AppModule {}
```

- `lruSize` is the only limit on dependency keys. Dropping one is safe: the entries that depend on it become a cache miss.
- `checkInterval` removes expired entries that are never read again, so pass a TTL when caching data.

### Redis

Use `@keyv/redis`. By default its client waits for a reply forever: if Redis stops answering, `get()` and `invalidate()` wait too. Set timeouts and attach an error listener:

```typescript
import { Logger, Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { createKeyv } from '@keyv/redis';
import { CacheDependencyModule } from 'nestjs-cache-dependency';

const logger = new Logger('Redis');

@Module({
  imports: [
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: () => {
        const redis = createKeyv(
          {
            url: 'redis://localhost:6379',
            pingInterval: 1_000,
            socket: { socketTimeout: 5_000 },
          },
          { connectionTimeout: 5_000 },
        );
        redis.on('error', error => logger.error(error));
        return { stores: [redis] };
      },
    }),
    CacheDependencyModule.register(),
  ],
})
export class AppModule {}
```

- `socket.socketTimeout`: a command that gets no reply within 5 s fails, and the client reconnects. Keep it above your slowest command.
- `connectionTimeout`: a command that waits for that reconnection fails after 5 s. Without it, `invalidate()` still waits until Redis answers again with `@keyv/redis` 5.
- `pingInterval`: keep it below `socketTimeout`. `socketTimeout` also closes an idle connection; regular pings keep it open.
- With these values, while Redis does not answer, `get()` returns a miss after 5 s and `invalidate()` returns `false` after 15 s (3 round-trips).
- Set `maxmemory` with the `allkeys-lru` or `allkeys-lfu` policy. Dependency keys never expire, so with other policies:
  - `volatile-lru` and the other `volatile-*` policies evict only cached data, and dependency keys fill the memory. Amazon ElastiCache uses `volatile-lru` by default.
  - Once memory is full, writes fail with `OOM`. This is also what `noeviction`, the Redis default, does. `invalidate()` then returns `false`, and stale entries can still be served.

### Memcached

Use `@keyv/memcache`, and attach an error listener (`keyv.on('error', ...)`).

- Memcached drops the least recently used items when its memory is full, dependency keys included.
- `@keyv/memcache` 6 (Keyv 6): without an error listener, the process crashes when memcached stops.
- `@keyv/memcache` 2 (Keyv 5): memcached keys are limited to 250 bytes, and Keyv and this library add 12. Keep cache keys and dependency keys to 238 bytes or less (less with a `namespace`), or the call hangs. A connection that stops answering can also make calls hang. `@keyv/memcache` 6 has neither problem.

## Known limitations

- **Multi-tier caching.** With `stores: [memory, redis]`, each app instance has its own memory tier, and `get()` and `invalidate()` read dependency versions from it first.
  - With several app instances, an instance never sees an `invalidate()` made by another one. It serves its entries until their TTL ends, or forever without one. Use only a shared store.
  - With one app instance, if the write to Redis fails, `invalidate()` still returns `true` without a warning, because the memory tier holds the new version. Once the memory tier loses the dependency key, after a restart or an eviction, stale entries come back from Redis.
- **Dependency keys never expire.** See [In-memory](#in-memory) and [Redis](#redis) to bound memory. Invalidated entries are not deleted either: they stay in the store until their TTL ends.
- **Values are stored as JSON.** `Date` becomes a string, `Map` and `Set` become `{}`, class instances become plain objects, and `undefined` properties are dropped. `BigInt` values and circular references make `set()` and `getOrSet()` throw.
- **A cached `null` reads as a miss.** `get()` returns `null` in both cases. `getOrSet()` does not cache `null` or `undefined`, so its factory runs on every call for data that does not exist.
- **Key prefixes.** Entries are stored as `D_<key>` and dependency versions as `T_<key>`, in the same cache as the rest of the app. Writing or deleting such keys through `CACHE_MANAGER` invalidates entries.
- **Keys from user input.** With pagination, keys often come from query parameters, for example `posts?page=${page}`. Every distinct key is a new entry, and every distinct dependency key is a new key that never expires. Allow only known parameters, cap values such as `page` and `limit`, and do not use free text as a dependency key.
