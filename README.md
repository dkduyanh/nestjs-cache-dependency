# nestjs-cache-dependency

## Description

Cache dependency for Nestjs.

A cache data item will associate with one or multiple dependency keys. By invalidating a dependency key, all cache data items that are associated with it will be invalidated either. 

It is useful in case we have a lot of relevant data such as a list with pagination or user data.

## Installation

```bash
$ npm i --save nestjs-cache-dependency
```

NestJS 12 and `@nestjs/cache-manager` 12 need Node.js `^20.19.5 || ^22.17.0 || >=24.1.0`.

> **Note:** If an ES module app must run on Node.js 20.19.0–20.19.4, 22.12–22.16 or 24.0, put `import '@nestjs/cache-manager';` on the first line of `main.ts`. Otherwise it can fail to start with `ERR_REQUIRE_CYCLE_MODULE` or `Cannot access 'CACHE_MANAGER' before initialization`.

For NestJS 9, use `nestjs-cache-dependency@2`.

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

- On a cache hit, the factory is not called.
- A `null` or `undefined` result is not cached.
- If the factory throws, nothing is cached and the error is passed on.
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
- Whether a store error rejects depends on Keyv. When it does, `set()` and `getOrSet()` also reject if the cache cannot be written.
  - Keyv 5 hides it, unless `throwOnErrors` is enabled on both Keyv and the store adapter. `createKeyv(url, { throwOnErrors: true })` from `@keyv/redis` 5 does both.
  - Keyv 6 rejects when no `error` listener is attached, and hides the error once one is. With Keyv 6, use `@nestjs/cache-manager` 12.0.5 or later: older versions do not recognise a Keyv 6 instance and wrap it in another Keyv that has no listener, so errors reject even when you attached one.
- Attach an error listener to each Keyv store (`keyv.on('error', ...)`), especially with Keyv 6: without one, Keyv 6 stops Node when a store reports an error while no call is running (a dropped connection, for example), or when a background write fails with `nonBlocking: true`.
- To confirm the result, `invalidate()` reads the dependency keys before and after writing them. All keys are sent together, so a call costs 3 round-trips to the store however many keys it has.
- With several stores (`stores: [memory, redis]`) or `nonBlocking: true`, the result only reflects the store that answers the read first.
