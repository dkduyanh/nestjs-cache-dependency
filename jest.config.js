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
    // Do not load @nestjs/cache-manager 12 as is: it is ESM only, and Jest can require() ESM only
    // from Node 24.9 with --experimental-vm-modules. Compile it to CommonJS instead.
    '^.+\\.js$': [
      'ts-jest',
      { tsconfig: { allowJs: true }, diagnostics: false },
    ],
  },
  transformIgnorePatterns: ['/node_modules/(?!@nestjs/cache-manager/)'],
  restoreMocks: true,
  collectCoverageFrom: ['src/**/*.ts'],
  coverageDirectory: 'coverage',
};
