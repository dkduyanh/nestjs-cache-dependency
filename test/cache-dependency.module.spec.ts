import { Injectable, Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { Test, TestingModule } from '@nestjs/testing';
import { CacheDependencyModule, CacheDependencyService } from '../src';
import { useFakeClock } from './helpers/clock';

@Injectable()
class PostsService {
  constructor(readonly cache: CacheDependencyService) {}
}

@Module({ providers: [PostsService] })
class PostsModule {}

describe('CacheDependencyModule', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('provides CacheDependencyService when CacheModule is registered globally', async () => {
    useFakeClock(); // time never moves: set and invalidate happen within the same millisecond
    moduleRef = await Test.createTestingModule({
      imports: [
        CacheModule.register({ isGlobal: true }),
        CacheDependencyModule.register(),
      ],
    }).compile();
    const service = moduleRef.get(CacheDependencyService);

    await service.set('posts:page:1', [{ id: 1 }], 60_000, ['posts']);
    expect(await service.get('posts:page:1')).toEqual([{ id: 1 }]);

    await service.invalidate('posts');
    expect(await service.get('posts:page:1')).toBeNull();
  });

  it('is global: feature modules can inject the service without importing the module', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        CacheModule.register({ isGlobal: true }),
        CacheDependencyModule.register(),
        PostsModule,
      ],
    }).compile();

    expect(moduleRef.get(PostsService).cache).toBe(
      moduleRef.get(CacheDependencyService),
    );
  });

  it('currently requires CacheModule to be global (CACHE_MANAGER cannot be resolved otherwise)', async () => {
    await expect(
      Test.createTestingModule({
        imports: [CacheModule.register(), CacheDependencyModule.register()],
      }).compile(),
    ).rejects.toThrow(/CACHE_MANAGER/);
  });
});
