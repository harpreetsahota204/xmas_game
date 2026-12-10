import { defineConfig } from 'vitest/config';

/**
 * Unit tests for pure game logic (no browser). Kept separate from the
 * Playwright browser tests in tests/, which use the *.spec.ts suffix.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
