// Do not import 'reflect-metadata' here: it is not a dependency of this package, so some installs
// cannot resolve it (pnpm with enableGlobalVirtualStore, for one). @nestjs/common already loads it.
export * from './cache-dependency.module';
export * from './cache-dependency.service';
