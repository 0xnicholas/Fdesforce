import { configDefaults, defineConfig } from 'vitest/config';

import { aliases } from './vitest.aliases.js';

export default defineConfig({
  resolve: { alias: aliases },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // The compose deployment smoke (#41) needs a Python interpreter with
    // context-service's dependencies and occupies fixed ports (4111/8011). It is its
    // own suite: `pnpm test:compose` / the CI `compose-smoke` job.
    exclude: [...configDefaults.exclude, '**/*.smoke.test.ts'],
    environment: 'node',
  },
});
