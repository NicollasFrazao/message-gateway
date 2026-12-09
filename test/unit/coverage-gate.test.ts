import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import config from '../../vitest.config.js';

/** The lowest coverage #10 accepts, on every metric. */
const MINIMUM_COVERAGE = 80;

/**
 * The commands `npm run gate` runs, read from `package.json`, so the test fails when the gate stops
 * running the coverage step.
 */
async function gateSteps(): Promise<string[]> {
  const manifest = JSON.parse(await readFile(
    new URL(
      '../../package.json',
      import.meta.url,
    ),
    'utf8',
  )) as { scripts: Record<string, string> };

  return (manifest.scripts.gate ?? '').split('&&').map((step) => step.trim());
}

describe('the coverage gate', () => {
  it('runs the tests with coverage as a step of npm run gate', async () => {
    expect(await gateSteps()).toContain('npm run test:coverage');
  });

  it('fails below 80% on lines, branches, functions and statements, measured over src/', () => {
    const coverage = config.test?.coverage;

    expect(coverage?.include).toEqual(['src/**/*.ts']);

    const thresholds = coverage !== undefined && 'thresholds' in coverage
      ? coverage.thresholds
      : undefined;

    for (const metric of [
      'lines',
      'branches',
      'functions',
      'statements',
    ] as const) {
      expect(thresholds?.[metric]).toBeGreaterThanOrEqual(MINIMUM_COVERAGE);
    }
  });
});
