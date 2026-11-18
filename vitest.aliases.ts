import { resolve } from 'node:path';

/**
 * Workspace package names → their sources.
 *
 * Tests run against the sources, so `pnpm test` does not depend on a fresh `tsc -b`
 * and a stale `dist/` can never be what a test proves. Both vitest configs (the
 * default suite and the compose smoke) share this map, so a new package cannot be
 * resolvable in one and not the other.
 */
export const aliases = {
  '@fde/spec': resolve(import.meta.dirname, 'packages/spec/src/index.ts'),
  '@fde/contracts-client': resolve(import.meta.dirname, 'packages/contracts-client/src/index.ts'),
  '@fde/runtime-generator': resolve(import.meta.dirname, 'packages/runtime-generator/src/index.ts'),
  '@fde/bundle': resolve(import.meta.dirname, 'packages/bundle/src/index.ts'),
  '@fde/deploy': resolve(import.meta.dirname, 'packages/deploy/src/index.ts'),
  '@fde/runtime-generator-mastra': resolve(import.meta.dirname, 'packages/runtime-generator-mastra/src/index.ts'),
};
