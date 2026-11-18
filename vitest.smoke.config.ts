import { defineConfig } from 'vitest/config';

import { aliases } from './vitest.aliases.js';

/**
 * The deployment smoke (#41): a real bundle, booted as processes.
 *
 * Separated from the default suite because it needs the context-service interpreter
 * (its dependencies, a Python 3.12 venv) and the fixed container ports the deployment
 * declares. `pnpm test:compose` runs it; CI has a job for it.
 */
export default defineConfig({
  resolve: { alias: aliases },
  test: {
    include: ['packages/*/test/**/*.smoke.test.ts'],
    environment: 'node',
    // One deployment at a time: the second would contend for 4111 and 8011.
    fileParallelism: false,
  },
});
