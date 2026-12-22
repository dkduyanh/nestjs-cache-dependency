import { Logger } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { Test, TestingModule } from '@nestjs/testing';
import { Keyv } from 'keyv';
import { CacheDependencyModule, CacheDependencyService } from '../src';
import { createFlakyStoreV6 } from './helpers/caches';

// The app installed Keyv 6, as `npm install keyv` does today: every package that loads `keyv`,
// @nestjs/cache-manager included, gets Keyv 6.
jest.mock('keyv', () => jest.requireActual('keyv-v6'));

/** Whether the installed @nestjs/cache-manager is at least major.minor.patch. */
function cacheModuleIsAtLeast(
  major: number,
  minor: number,
  patch: number,
): boolean {
  const version: string = require('@nestjs/cache-manager/package.json').version;
  const [a, b, c] = version.split('.').map(Number);
  return a !== major ? a > major : b !== minor ? b > minor : c >= patch;
}

describe('With Keyv 6 and an error listener on the store', () => {
  // Rule: an 'error' listener on the app's Keyv 6 instance must stop store errors, as the README
  // says. @nestjs/cache-manager before 12.0.5 breaks this: it does not recognise a Keyv 6 instance
  // and wraps it in another Keyv 6 that has no listener, so these tests are expected to fail there.
  const itWhenKeyv6IsRecognised = cacheModuleIsAtLeast(12, 0, 5)
    ? it
    : it.failing;
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  async function compile(keyv: unknown): Promise<CacheDependencyService> {
    moduleRef = await Test.createTestingModule({
      imports: [
        CacheModule.registerAsync({
          isGlobal: true,
          // CacheModule is typed against Keyv 5, the version this repository installs as keyv.
          useFactory: () => ({ stores: [keyv as Keyv] }),
        }),
        CacheDependencyModule.register(),
      ],
    }).compile();
    return moduleRef.get(CacheDependencyService);
  }

  itWhenKeyv6IsRecognised(
    'a failed invalidation returns false instead of rejecting',
    async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const store = createFlakyStoreV6();
      store.keyv.on('error', () => undefined);
      const service = await compile(store.keyv);
      await service.set('posts:page:1', [{ id: 1 }], 60_000, ['posts']);

      store.failWrites(true);
      await expect(service.invalidate('posts')).resolves.toBe(false);
    },
  );

  itWhenKeyv6IsRecognised(
    'a store error between calls does not throw',
    async () => {
      const store = createFlakyStoreV6();
      store.keyv.on('error', () => undefined);
      await compile(store.keyv);

      // What an adapter emits when its connection drops while no call is running. Thrown here, it
      // would stop the process.
      expect(() =>
        store.keyv.emit('error', new Error('read ECONNRESET')),
      ).not.toThrow();
    },
  );
});
