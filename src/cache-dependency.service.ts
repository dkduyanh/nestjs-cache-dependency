import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';

// Do not import isNil from @nestjs/common/utils: it is not public API and may stop resolving in a
// later NestJS.
const isNil = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

/** A getOrSet() call loading data on a miss, which concurrent misses of the same key can join. */
type Load = {
  // The dependency versions it read before calling factory(). Rejects if the cache cannot be read.
  dependencies: Promise<Dependency[]>;
  // The result of factory(), with the JSON the calls that join copy it from (missing if it cannot
  // be serialized). Rejects with the error of factory().
  result: Promise<{ value: unknown; json?: string }>;
};

@Injectable()
export class CacheDependencyService {
  private readonly logger = new Logger(CacheDependencyService.name);
  // Loads in progress in this process, by key and dependency keys.
  private readonly loads = new Map<string, Load>();

  constructor(
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  /**
   * Set cache with dependency keys.
   * The dependency versions are read when set() is called, not when `value` was loaded:
   * prefer getOrSet() when an invalidate() may run while the data is loading.
   * @param key string cache key
   * @param value cache value
   * @param ttl Time to live in milliseconds: 0 never expires, null uses the cache's default
   * @param dependencyKeys
   */
  async set<T>(
    key: string,
    value: T,
    ttl: number | null,
    dependencyKeys: string[],
  ): Promise<string> {
    const dependencies: Dependency[] = await this._generateDependencyVersions(
      this._buildDependencyCacheKeys(dependencyKeys),
    );
    return await this._setWithDependencies(key, value, ttl, dependencies);
  }

  /**
   * Get cached data, or load it with `factory` and cache it with dependency keys.
   * Safe against an invalidate() that runs while `factory` is loading the data.
   * If the cache cannot be read or written, logs a warning and returns the result of `factory`
   * without caching it: only an error from `factory` rejects.
   * Concurrent misses of the same key and dependency keys in this process share one call to
   * `factory`, unless a dependency was invalidated after it started. The calls that join it get a
   * copy of its data, as from a cache hit.
   * @param key string cache key
   * @param factory loads the data on a cache miss; a null or undefined result is not cached
   * @param ttl Time to live in milliseconds: 0 never expires, null uses the cache's default
   * @param dependencyKeys
   * @return the cached data, or the result of `factory`
   */
  async getOrSet<T>(
    key: string,
    factory: () => T | Promise<T>,
    ttl: number | null,
    dependencyKeys: string | string[],
  ): Promise<T> {
    let dependencyCacheKeys: string[];
    let loadKey: string;
    let load: Load | undefined;
    try {
      const cached = await this.get<T>(key);
      if (!isNil(cached)) {
        return cached;
      }
      dependencyCacheKeys = this._buildDependencyCacheKeys(dependencyKeys);
      loadKey = JSON.stringify([key, dependencyCacheKeys]);
      load = this.loads.get(loadKey);
      if (load && !(await this._canJoin(load, dependencyCacheKeys))) {
        load = undefined;
      }
    } catch (error) {
      // Do not let a cache error fail the call: the cache only saves a call to factory().
      this._warnNotCached(key, error);
      return await factory();
    }
    if (load) {
      // Rejects with the error of factory(), as for the call that started the load.
      const { value, json } = await load.result;
      if (isNil(value)) {
        return value as T;
      }
      // Rule: give each call that joins its own copy, never the object factory() returned: a caller
      // that changes it, for example to add per-user fields, would change it for the others too.
      if (json !== undefined) {
        return (JSON.parse(json) as [T, Dependency[]])[0];
      }
      // The data cannot be serialized, so it cannot be copied: load it again.
    }
    return await this._load(key, loadKey, factory, ttl, dependencyCacheKeys);
  }

  /**
   * Whether a call that missed can wait for a load already running for the same key and
   * dependency keys, instead of calling factory() itself.
   * Yes only if that load could read its dependency versions, and every version in the cache is
   * still the one it read: then no invalidate() ran since it started, so its data is as fresh as
   * a new load would be.
   * Costs at most one round-trip (one read of the versions) and writes nothing.
   * @param load the load already running
   * @param dependencyCacheKeys the dependency cache keys of this call, the same as the load's
   * @return TRUE to wait for the load, FALSE to load on our own.
   * Rejects if the cache cannot be read.
   */
  private async _canJoin(
    load: Load,
    dependencyCacheKeys: string[],
  ): Promise<boolean> {
    const theirs = await load.dependencies.catch(() => undefined);
    if (theirs === undefined) {
      return false; // It could not read the versions, so it does not cache: load on our own.
    }
    // Rule: read the versions only after the load has read its own, never before: it may be
    // creating a dependency key, and an earlier read would find that key missing.
    const ours = await this._getDependencyVersions(dependencyCacheKeys);
    // Rule: join only if every version is still the one the load read. Otherwise an invalidate()
    // ran after the load started, and its data may be older than that invalidation.
    return ours.every(
      (d, i) =>
        !isNil(d.version) &&
        theirs[i]?.key === d.key &&
        theirs[i]?.version === d.version,
    );
  }

  /**
   * Loads and caches the data for a call that missed and did not join a running load:
   * 1. reads the dependency versions, creating the missing ones;
   * 2. calls factory();
   * 3. stores the result with those versions, and keeps its JSON for the calls that join.
   * While it runs, it is in `loads`, so concurrent misses can join it (see _canJoin()). It is
   * removed once it settles, on success or error.
   * - The versions cannot be read: logs a warning and returns the result of factory() without
   *   caching it. The calls that joined load on their own.
   * - The cache cannot be written: logs a warning, then still returns and shares the result.
   * - factory() rejects: this call and every call that joined reject with that error.
   * @param key string cache key
   * @param loadKey key of this load in `loads`: the key and the dependency cache keys
   * @param factory loads the data
   * @param ttl Time to live in milliseconds: 0 never expires, null uses the cache's default
   * @param dependencyCacheKeys the dependency cache keys
   * @return the result of factory() itself, not a copy
   */
  private async _load<T>(
    key: string,
    loadKey: string,
    factory: () => T | Promise<T>,
    ttl: number | null,
    dependencyCacheKeys: string[],
  ): Promise<T> {
    // Rule: read the dependency versions BEFORE calling factory(), never after.
    // If invalidate() runs while factory() is loading, the entry keeps the old versions and the
    // next get() drops it. Reading them at set() time would mark the stale data as fresh.
    const dependencies = this._generateDependencyVersions(dependencyCacheKeys);
    const result = dependencies.then(async versions => {
      const value = await factory();
      if (isNil(value)) {
        return { value };
      }
      // _setWithDependencies() resolves with the JSON it stored: reuse it for the copies.
      let json: string | undefined = await this._setWithDependencies(
        key,
        value,
        ttl,
        versions,
      ).catch((error: unknown) => {
        this._warnNotCached(key, error);
        return undefined;
      });
      if (typeof json !== 'string') {
        try {
          json = JSON.stringify([value, versions]);
        } catch {
          json = undefined; // For example a BigInt: the calls that joined load it again.
        }
      }
      return { value, json };
    });
    // Do not leave result unhandled: when the versions cannot be read, nothing awaits it.
    result.catch(() => undefined);
    const load: Load = { dependencies, result };
    this.loads.set(loadKey, load);
    try {
      try {
        await dependencies;
      } catch (error) {
        // Do not let a cache error fail the call: the cache only saves a call to factory().
        this._warnNotCached(key, error);
        return await factory();
      }
      return (await result).value as T;
    } finally {
      // A later call may have replaced this load: remove only our own.
      if (this.loads.get(loadKey) === load) {
        this.loads.delete(loadKey);
      }
    }
  }

  /**
   * Get cached data
   * @param key string cache key
   * @return the data, or null on a miss. An entry that cannot be read, for example not JSON, is
   * read as a miss and logged as a warning. Rejects if the cache throws when reading the entry.
   */
  public async get<T>(key: string): Promise<T | null> {
    const cacheKey = this._buildDataCacheKey(key);
    const cachedData = await this.cacheManager.get<string>(cacheKey);

    if (cachedData) {
      try {
        const data = JSON.parse(cachedData);
        const isValid = await this._validateDependencyVersions(data);
        if (isValid) {
          return data[0];
        }
      } catch (error) {
        // Do not let an entry that cannot be read fail the call: read it as a miss.
        this.logger.warn(
          `Could not read ${cacheKey}: ${error instanceof Error ? error.message : String(error)} (read as a cache miss)`,
        );
      }
    }
    return null;
  }

  /**
   * Delete cached data without invalidate dependencies
   * @param key string cache key
   * @return TRUE when the entry is no longer in the cache, FALSE when the cache still holds it
   * (for example when the store could not delete it). Rejects if the cache throws.
   */
  public async delete(key: string): Promise<boolean> {
    const cacheKey = this._buildDataCacheKey(key);
    await this.cacheManager.del(cacheKey);
    // Do not trust cache.del() resolving: Keyv swallows a failed delete (Keyv 5 by default, Keyv 6
    // once an 'error' listener is attached), so the entry would still be served. Read back instead.
    // Trade-off: one more round-trip, and a set() of the same key between the two calls reads as a
    // failure.
    if (!isNil(await this.cacheManager.get(cacheKey))) {
      this.logger.warn(
        `Could not delete ${cacheKey}: the cache still holds it`,
      );
      return false;
    }
    return true;
  }

  private _warnNotCached(key: string, error: unknown): void {
    this.logger.warn(
      `Could not cache ${this._buildDataCacheKey(key)}: ${error instanceof Error ? error.message : String(error)} (the data from factory was returned without caching it)`,
    );
  }

  /**
   * Invalidates all the cached data items that are associated with any of the specified dependencies.
   * @param dependencyKeys Array of dependency keys
   * @return TRUE when every dependency now holds a new version, FALSE otherwise
   * (for example when the cache could not be written). Rejects if the cache throws.
   *
   * Trade-off: to catch a write the cache swallowed, each call reads every dependency key before
   * and after writing it, on every call, not only on failure. The keys are sent together, so a
   * call costs 3 round-trips to the store however many keys it has (2 of them for the checks).
   * With several stores, only the store that answers the read first is checked.
   */
  public async invalidate(
    dependencyKeys: string | Array<string>,
  ): Promise<boolean> {
    if (dependencyKeys) {
      if (!Array.isArray(dependencyKeys)) {
        dependencyKeys = [dependencyKeys];
      }
      dependencyKeys = dependencyKeys.map(e => {
        return this._buildDependencyCacheKey(e);
      });
      // Do not trust cache.set() resolving: Keyv swallows a failed write (Keyv 5 by default, Keyv 6
      // once an 'error' listener is attached), so the old version stays and stale entries remain
      // valid. Read back instead.
      const before = await this._getDependencyVersions(dependencyKeys);
      //touch to change dependency versions
      await this._updateDependencyVersions(dependencyKeys);
      const after = await this._getDependencyVersions(dependencyKeys);
      // Rule: invalidated means the dependency now holds a version, and not the one it held before.
      // Do not compare with the version written here: a concurrent invalidate() may have replaced
      // it, which still invalidates the old entries.
      const failed = after.filter(
        (d, i) => isNil(d.version) || d.version === before[i].version,
      );
      if (failed.length > 0) {
        this.logger.warn(
          `Could not invalidate ${failed.map(d => d.key).join(', ')}: the cache did not store a new version, entries that depend on it may still be served`,
        );
      }
      return failed.length === 0;
    }
    return false;
  }

  /**
   * Generate dependency versions (unique version tokens) for the specified dependencies.
   * This function will try to pull the dependency's versions from cache first.
   * Then force to generate versions of unavailable dependencies by calling {this._updateDependencyVersions}
   *
   * @param dependencyKeys Array of dependency keys
   * @return Array of Dependency objects
   * @protected
   */
  protected async _generateDependencyVersions(
    dependencyKeys: Array<string>,
  ): Promise<Dependency[]> {
    //Find all current dependencies
    let currentDependencies: Dependency[] = await this._getDependencyVersions(
      dependencyKeys,
    );

    //Find all unavailable dependencies, which don't have version (version token).
    //Do not check only `=== undefined`: cache-manager v6 returns null for a missing key (v7 returns
    //undefined), so on v6 new dependencies would never get a version and entries would store null.
    const newDependencyKeys: string[] = [];
    for (const d of currentDependencies) {
      if (isNil(d.version)) {
        newDependencyKeys.push(d.key);
      }
    }

    //If there are unavailable dependencies --> Try to generate versions for them
    if (newDependencyKeys.length > 0) {
      const newDependencies: Dependency[] =
        await this._updateDependencyVersions(newDependencyKeys);

      //Merge new dependencies into the current ones
      currentDependencies = this._mergeDependencyVersions(
        currentDependencies,
        newDependencies,
      );
    }
    return currentDependencies;
  }

  /**
   * List of dependency keys
   * @param dependencyKeys Array of dependency keys
   * @return Array of Dependency objects
   * @protected
   */
  protected async _getDependencyVersions(
    dependencyKeys: Array<string>,
  ): Promise<Dependency[]> {
    if (!Array.isArray(dependencyKeys) || dependencyKeys.length === 0) {
      return [];
    }
    // Do not await one get() per key in turn: each one is a round-trip to the store. Send them together.
    const versions = await Promise.all(
      dependencyKeys.map(key => this.cacheManager.get<string>(key)),
    );
    return dependencyKeys.map((key, i) => ({ key, version: versions[i] }));
  }

  /**
   * Touch the dependencies to mark them have been changed.
   * This function will force to update a new version (unique version token) for all specified dependencies.
   * @param dependencyKeys Array of dependency keys
   * @return Array of Dependency objects
   * @protected
   */
  protected async _updateDependencyVersions(
    dependencyKeys: Array<string>,
  ): Promise<Dependency[]> {
    if (!Array.isArray(dependencyKeys) || dependencyKeys.length === 0) {
      return [];
    }
    // Do not use `String(Date.now())`: it repeats within the same millisecond, so an
    // invalidation could write the same version again and stale entries would stay valid.
    const version = randomUUID();
    // Do not await one set() per key in turn: each one is a round-trip to the store. Send them together.
    await Promise.all(
      dependencyKeys.map(key => this.cacheManager.set(key, version, 0)),
    );
    return dependencyKeys.map(key => ({ key, version }));
  }

  /**
   * Merge new list of dependency versions to the current.
   * @param arr1 array of current dependency versions
   * @param arr2 new list of dependency versions need to be merged
   * @return the list of versions (version tokens) of the specified dependencies
   */
  protected _mergeDependencyVersions = function (
    arr1: Dependency[],
    arr2: Dependency[],
  ): Dependency[] {
    if (Array.isArray(arr2) && arr2.length > 0) {
      //arr2.filter(e2 => arr1.findIndex(e1 => e1.key == e2.key))

      arr2.forEach(e2 => {
        let index = arr1.findIndex(e1 => {
          return e1.key == e2.key;
        });

        if (index != -1) {
          arr1[index] = e2;
        } else {
          arr1.push(e2);
        }
      });
    }
    return arr1;
  };

  /**
   * Check whether the dependencies have changed.
   * @param {mixed} cachedData The data pulled from the cache
   * @returns {bool} Returns TRUE if the dependency is valid (not changed), FALSE otherwise
   */
  protected async _validateDependencyVersions(
    cachedData: unknown,
  ): Promise<boolean> {
    let isValid = false;
    if (
      cachedData !== null &&
      Array.isArray(cachedData) &&
      cachedData.length === 2
    ) {
      //cachedData is valid because there is no dependency
      if (
        cachedData[1] === null ||
        (Array.isArray(cachedData[1]) && cachedData[1].length == 0)
      ) {
        return true;
      }
      //verify dependency by checking if dependency versions have been changed?
      else {
        const stored: Dependency[] = cachedData[1];
        const dependencyKeys = stored.map(e => e.key);
        const dependencies: Dependency[] = await this._getDependencyVersions(
          dependencyKeys,
        );
        // Rule: a missing version, stored or current, never counts as a match.
        // Otherwise an entry cached before its dependency key existed (stored null) would become
        // valid again once that key is evicted (current null on cache-manager v6), serving stale data.
        const hasMissingVersion = [...stored, ...dependencies].some(d =>
          isNil(d?.version),
        );
        // Compare the versions key by key. Do not use lodash.isequal: it is deprecated, and
        // `import * as isEqual` is not callable once esModuleInterop is on.
        const unchanged = dependencies.every(
          (d, i) => d.version === stored[i].version,
        );
        if (!hasMissingVersion && unchanged) {
          isValid = true;
        }
      }
    }
    return isValid;
  }

  /**
   * Store the data with the given dependency versions
   * @param key string cache key
   * @param value cache value
   * @param ttl Time to live in milliseconds; null uses the cache's default
   * @param dependencies dependency versions to store with the data
   * @protected
   */
  protected async _setWithDependencies<T>(
    key: string,
    value: T,
    ttl: number | null,
    dependencies: Dependency[],
  ): Promise<string> {
    return await this.cacheManager.set(
      this._buildDataCacheKey(key),
      JSON.stringify([value, dependencies]),
      !isNil(ttl) ? ttl : undefined,
    );
  }

  /**
   * Builds normalized dependency keys; accepts a single key, an array, null or undefined
   * @param dependencyKeys
   * @protected
   */
  protected _buildDependencyCacheKeys(
    dependencyKeys: string | string[] | null | undefined,
  ): string[] {
    if (isNil(dependencyKeys)) {
      return [];
    }
    const keys = Array.isArray(dependencyKeys)
      ? dependencyKeys
      : [dependencyKeys];
    // Do not keep a key twice: when it is new, only its first copy would get a version, and the
    // entry would read as a miss.
    return [
      ...new Set(
        keys.map(dependency => this._buildDependencyCacheKey(dependency)),
      ),
    ];
  }

  /**
   * Builds a normalized cache key from a give key
   *
   * @param {string} key the key to be normalized
   * @param {string} prefix the string that append at begining of key
   * @return {string} the generated cache key
   */
  protected _buildCacheKey(key: string, prefix: string): string {
    //TODO: KEY SHOULD BE HASHED BY MD5
    return prefix + key;
  }

  /**
   * Builds a normalized Key for DATA
   * @param key
   */
  protected _buildDataCacheKey(key: string): string {
    return this._buildCacheKey(key, 'D_');
  }

  /**
   * Builds a normalized Key for Dependency
   * @param key
   */
  protected _buildDependencyCacheKey(key: string): string {
    return this._buildCacheKey(key, 'T_');
  }
}

export type Dependency = {
  key: string;
  // Missing when the dependency key is not in the cache: cache-manager 6 returns null, 7 undefined.
  version?: string | null;
};
