import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { composeTopology, deploymentInstance, renderCompose } from '@fde/bundle';
import { readComposeManifest } from '../../src/index.js';
import type { ComposeDeployment, DeploymentService } from '../../src/index.js';
import { parseBundleTopology, parseContextServiceTopology, parseRuntimeTopology } from '@fde/spec';
import type { BundleTopology, ContextServiceTopology, ParseResult, RuntimeTopology } from '@fde/spec';

/**
 * A real bundle's deployable half, for the deployment runner's seams.
 *
 * The platform half is the vendored fragment a build composes, and the manifest is
 * produced by the real renderer — a hand-written Compose fixture would let the
 * parser and the renderer drift while both suites stayed green. The runtime half is
 * written out in the shape `RuntimeGenerator.generateTopology` returns, because this
 * package must not import generator code.
 */

export const repoRoot = resolve(import.meta.dirname, '../../../..');
export const DEPLOYMENT_ID = 'dep_01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const PLATFORM_FRAGMENT = 'platform/context-service/1.2.0/topology.yaml';

const parseOrThrow = <T>(parsed: ParseResult<T>): T => {
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors, null, 2));
  return parsed.value;
};

export const platformFragment = (): ContextServiceTopology =>
  parseOrThrow(parseContextServiceTopology(parseYaml(readFileSync(join(repoRoot, PLATFORM_FRAGMENT), 'utf8'))));

export const runtimeFragment = (): RuntimeTopology =>
  parseOrThrow(
    parseRuntimeTopology({
      apiVersion: 'fde.dev/v0',
      kind: 'RuntimeTopology',
      metadata: {
        profile: 'mastra-1.83-node22@1.0.0',
        profileDigest: `sha256:${'c'.repeat(64)}`,
        generatorVersion: '1.0.0',
      },
      spec: {
        components: [
          {
            name: 'mastra-app',
            role: 'runtime-app',
            image: { build: { context: 'mastra-app', dockerfile: 'Dockerfile' } },
            command: ['node', '--experimental-strip-types', 'src/index.ts'],
            ports: [{ name: 'http', containerPort: 4111, expose: true }],
            volumes: [{ name: 'mastra-state', mountPath: '/app/state' }],
            env: [
              { name: 'FDE_DEPLOYMENT_ID', value: '${FDE_DEPLOYMENT_ID:?}' },
              { name: 'FDE_IDENTITY_CONFIG', value: '/run/secrets/identity-profile' },
              { name: 'FDE_SIGNING_KEY_FILE', value: '/run/secrets/execution-context-signing-key' },
              { name: 'FDE_STATE_STORE_PATH', value: '/app/state/mastra.db' },
              { name: 'NODE_ENV', value: 'production' },
            ],
            healthCheck: {
              path: '/readyz',
              port: 4111,
              command: [
                'node',
                '-e',
                "fetch('http://127.0.0.1:4111/readyz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))",
              ],
            },
            dependsOn: ['context-service'],
            resources: { cpu: '1', memory: '1Gi' },
            secretRefs: [
              { store: 'customer', key: 'fde/execution-context-signing-key' },
              { store: 'customer', key: 'fde/identity-profile' },
            ],
          },
        ],
        volumes: [{ name: 'mastra-state', backup: true }],
        jobs: [
          {
            name: 'runtime-migrate',
            owner: 'runtime',
            steps: [
              {
                id: 'runtime-state',
                command: ['node', '--experimental-strip-types', 'src/migrate.ts'],
                runBefore: ['mastra-app'],
              },
            ],
            volumes: [{ name: 'mastra-state', mountPath: '/app/state' }],
            env: [{ name: 'FDE_STATE_STORE_PATH', value: '/app/state/mastra.db' }],
          },
        ],
        startupOrder: ['runtime-migrate', 'mastra-app'],
        secretBindings: [
          {
            secretRef: { store: 'customer', key: 'fde/execution-context-signing-key' },
            target: 'file',
            name: '/run/secrets/execution-context-signing-key',
            required: true,
          },
          {
            secretRef: { store: 'customer', key: 'fde/identity-profile' },
            target: 'file',
            name: '/run/secrets/identity-profile',
            required: true,
          },
        ],
        deploymentNaming: {
          componentNameTemplate: 'fde-{{deployment_id}}-{{component}}',
          namespaceTemplate: 'fde-{{deployment_id}}',
        },
      },
    }),
  );

export const bundleTopology = (): BundleTopology => {
  const composed = composeTopology({
    solution: 'claims-triage',
    revision: 1,
    runtime: runtimeFragment(),
    platform: platformFragment(),
  });
  if (!composed.ok) throw new Error(JSON.stringify(composed.errors, null, 2));
  return composed.topology;
};

export interface RenderedBundle {
  dir: string;
  topology: BundleTopology;
  cleanup(): void;
}

/** Write the deployable half of a bundle: the rendered manifest and its topology. */
export function renderBundle(): RenderedBundle {
  const topology = bundleTopology();
  const rendered = renderCompose(topology, deploymentInstance(topology, DEPLOYMENT_ID));
  if (!rendered.ok) throw new Error(JSON.stringify(rendered.errors, null, 2));

  const dir = mkdtempSync(join(tmpdir(), 'fde-deploy-manifest-'));
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  writeFileSync(join(dir, rendered.file.path), rendered.file.content);
  writeFileSync(join(dir, 'deploy/bundle-topology.json'), JSON.stringify(topology, null, 2));
  // The bundle also carries the frozen package the service mounts; the parser only
  // needs the directory to exist to resolve the bind mount.
  mkdirSync(join(dir, 'context'), { recursive: true });

  const parsed = parseBundleTopology(topology);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors, null, 2));
  return { dir, topology, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The environment a deployment is provisioned with, as `fde install keys` + the operator provide it. */
export function deploymentEnv(dir: string): Record<string, string> {
  const secrets = join(dir, 'secrets');
  mkdirSync(secrets, { recursive: true });
  const file = (name: string): string => {
    const path = join(secrets, name);
    writeFileSync(path, `--- ${name} ---\n`);
    return path;
  };
  return {
    FDE_DEPLOYMENT_ID: DEPLOYMENT_ID,
    FDE_SOLUTION_ID: 'claims-triage',
    EXECUTION_CONTEXT_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----\nplaceholder\n-----END PUBLIC KEY-----\n',
    FDE_JOBS_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----\nplaceholder\n-----END PUBLIC KEY-----\n',
    EXECUTION_CONTEXT_SIGNING_KEY_FILE: file('execution-context-signing-key'),
    FDE_JOBS_SIGNING_KEY_FILE: file('fde-jobs-signing-key'),
    IDENTITY_PROFILE_FILE: file('identity-profile.json'),
  };
}

/** The deployment the bundle's rendered manifest describes, provisioned with `deploymentEnv`. */
export const readManifest = (bundle: RenderedBundle): ComposeDeployment =>
  readComposeManifest({ file: join(bundle.dir, 'deploy/compose.yaml'), env: deploymentEnv(bundle.dir) });

/** The service a topology name is composed into. */
export const serviceNamed = (deployment: ComposeDeployment, topologyName: string): DeploymentService => {
  const name = deployment.topology.get(topologyName);
  const found = name === undefined ? undefined : deployment.services.find((service) => service.name === name);
  if (found === undefined) throw new Error(`no service for ${topologyName}`);
  return found;
};
