import { defineConfig } from 'vitest/config';

/**
 * Unit tests for pure game logic (no browser) and the Node build tools in
 * scripts/ (e.g. the map pipeline). Kept separate from the Playwright
 * browser tests in tests/, which use the *.spec.ts suffix.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
    environment: 'node',
    // Several suites plan the whole OSM map (every façade, every bay); on a
    // shared CI runner one call can take longer than the 5 s default.
    testTimeout: 30_000,
  },
});
