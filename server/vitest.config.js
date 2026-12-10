import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/defense/**/*.test.js'],
    environment: 'node',
    testTimeout: 20000,
  },
});
