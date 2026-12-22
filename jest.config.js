/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/tsconfig.spec.json',
        // Tests must compile with the same module settings as the published build
        // (esModuleInterop off), so silence ts-jest's hint to turn it on.
        diagnostics: { ignoreCodes: [151001] },
      },
    ],
    // NestJS 12 and @nestjs/cache-manager 12 are ESM only: see test/esm-to-cjs.js.
    '^.+\\.js$': '<rootDir>/test/esm-to-cjs.js',
  },
  transformIgnorePatterns: ['/node_modules/(?!@nestjs/)'],
  restoreMocks: true,
  collectCoverageFrom: ['src/**/*.ts'],
  coverageDirectory: 'coverage',
};
