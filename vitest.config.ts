import { defineConfig } from 'vitest/config';

const COVERAGE_THRESHOLD = 80;

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The entry points only wire tested parts together and start the process;
      // the README's run instructions are their check.
      exclude: [
        'src/api.ts',
        'src/worker.ts',
        'src/migrate.ts',
        'src/create-account.ts',
        'src/maintenance.ts',
        'src/smoke-aws.ts',
      ],
      reporter: [
        'text',
        'lcov',
      ],
      thresholds: {
        lines: COVERAGE_THRESHOLD,
        branches: COVERAGE_THRESHOLD,
        functions: COVERAGE_THRESHOLD,
        statements: COVERAGE_THRESHOLD,
      },
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'tooling',
          include: [
            'eslint-rules/**/*.test.mjs',
            'scripts/**/*.test.mjs',
          ],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup: ['test/integration/global-setup.ts'],
          // The files share one database, so they run one after the other.
          // Tests inside a file still run concurrently where that is the point.
          fileParallelism: false,
          testTimeout: 20_000,
        },
      },
    ],
  },
});
