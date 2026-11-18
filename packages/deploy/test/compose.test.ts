// Seam: a rendered Compose manifest read back as the deployment it describes (#41).
//
// The manifest is the input, so these tests render one with the real renderer from
// the vendored platform fragment and the runtime fragment's shape. A hand-written
// fixture would let the reader and the writer drift while both suites stayed green.
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ManifestError, interpolate, readComposeManifest } from '../src/index.js';
import type { ComposeDeployment } from '../src/index.js';
import { DEPLOYMENT_ID, deploymentEnv, readManifest, renderBundle, serviceNamed, type RenderedBundle } from './support/bundle.js';

let bundle: RenderedBundle;

beforeEach(() => {
  bundle = renderBundle();
});
afterEach(() => bundle.cleanup());

const read = (): ComposeDeployment => readManifest(bundle);
const service = serviceNamed;

describe('the manifest is the deployment', () => {
  it('reads one service per component and per job, keyed by the deployment prefix', () => {
    const deployment = read();

    expect(deployment.project).toBe('fde-dep-01arz3ndektsv4rrffq69g5fav');
    expect(deployment.services.map((entry) => entry.name).sort()).toEqual([
      'fde-dep-01arz3ndektsv4rrffq69g5fav-context-service',
      'fde-dep-01arz3ndektsv4rrffq69g5fav-ingest',
      'fde-dep-01arz3ndektsv4rrffq69g5fav-mastra-app',
      'fde-dep-01arz3ndektsv4rrffq69g5fav-migrate',
      'fde-dep-01arz3ndektsv4rrffq69g5fav-runtime-migrate',
    ]);
    // The network alias carries the topology name, which is how the bundle's
    // configuration addresses a peer (`http://context-service:8011`).
    expect([...deployment.topology.entries()]).toEqual([
      ['context-service', 'fde-dep-01arz3ndektsv4rrffq69g5fav-context-service'],
      ['mastra-app', 'fde-dep-01arz3ndektsv4rrffq69g5fav-mastra-app'],
      ['migrate', 'fde-dep-01arz3ndektsv4rrffq69g5fav-migrate'],
      ['ingest', 'fde-dep-01arz3ndektsv4rrffq69g5fav-ingest'],
      ['runtime-migrate', 'fde-dep-01arz3ndektsv4rrffq69g5fav-runtime-migrate'],
    ]);
  });

  it('resolves every image source against the manifest, so a runner needs one root', () => {
    const deployment = read();

    expect(service(deployment, 'mastra-app').buildContext).toBe(join(bundle.dir, 'mastra-app'));
    expect(service(deployment, 'context-service').buildContext).toBe(join(bundle.dir, 'context-service'));
    // The jobs run in their owner's image, which is the same source.
    expect(service(deployment, 'migrate').buildContext).toBe(service(deployment, 'context-service').buildContext);
    expect(service(deployment, 'runtime-migrate').buildContext).toBe(service(deployment, 'mastra-app').buildContext);
  });

  it('takes the startup command from the manifest, for components and jobs alike', () => {
    const deployment = read();

    expect(service(deployment, 'context-service').command).toEqual([
      'python',
      '-m',
      'uvicorn',
      '--factory',
      'app.main:create_app',
      '--host',
      '0.0.0.0',
      '--port',
      '8011',
    ]);
    expect(service(deployment, 'migrate').command).toEqual(['python', '-m', 'app.migrate']);
    expect(service(deployment, 'mastra-app').command).toEqual(['node', '--experimental-strip-types', 'src/index.ts']);
  });

  it('interpolates the deployment values the bundle deliberately left open', () => {
    const deployment = read();

    expect(service(deployment, 'mastra-app').environment['FDE_DEPLOYMENT_ID']).toBe(DEPLOYMENT_ID);
    expect(service(deployment, 'ingest').environment['FDE_SOLUTION_ID']).toBe('claims-triage');
  });

  it('refuses an unbound required value instead of starting as nobody', () => {
    const env = deploymentEnv(bundle.dir);
    delete env['FDE_DEPLOYMENT_ID'];

    expect(() => readComposeManifest({ file: join(bundle.dir, 'deploy/compose.yaml'), env })).toThrow(ManifestError);
    expect(() => readComposeManifest({ file: join(bundle.dir, 'deploy/compose.yaml'), env })).toThrow(/FDE_DEPLOYMENT_ID is unbound/);
  });

  it('resolves a secret to its host file and hands the process that path', () => {
    // The container sees `/run/secrets/…`; the process runs on this host, so the
    // configuration it reads names the file the deployment resolved.
    const env = deploymentEnv(bundle.dir);
    const deployment = read();
    const app = service(deployment, 'mastra-app');

    const identity = app.secrets.find((secret) => secret.name === 'identity-profile');
    expect(identity?.file).toBe(env['IDENTITY_PROFILE_FILE']);
    expect(app.environment['FDE_IDENTITY_CONFIG']).toBe(env['IDENTITY_PROFILE_FILE']);

    const signing = app.secrets.find((secret) => secret.name === 'execution-context-signing-key');
    expect(app.environment['FDE_SIGNING_KEY_FILE']).toBe(signing?.file);
  });

  it('only mounts a secret on the owner that claimed it', () => {
    const env = deploymentEnv(bundle.dir);
    const deployment = read();

    // Two file secrets reach the app: its own signing key and the identity source.
    expect(service(deployment, 'mastra-app').secrets.map((secret) => secret.name).sort()).toEqual([
      'execution-context-signing-key',
      'identity-profile',
    ]);
    // The public keys are environment bindings, not mounts: context-service verifies
    // with them and holds no file the customer has to place.
    expect(service(deployment, 'context-service').secrets).toEqual([]);
    expect(service(deployment, 'context-service').environment['EXECUTION_CONTEXT_PUBLIC_KEY']).toBe(
      env['EXECUTION_CONTEXT_PUBLIC_KEY'],
    );
    expect(service(deployment, 'context-service').environment['FDE_JOBS_PUBLIC_KEY']).toBe(env['FDE_JOBS_PUBLIC_KEY']);
    expect(service(deployment, 'ingest').secrets.map((secret) => secret.name)).toEqual(['fde-jobs-signing-key']);
    expect(service(deployment, 'migrate').secrets).toEqual([]);
  });

  it('separates the volumes the deployment creates from the payload the bundle carries', () => {
    const deployment = read();
    const context = service(deployment, 'context-service');

    expect(deployment.volumes.sort()).toEqual(['audit', 'graph', 'mastra-state']);
    expect(context.volumes).toEqual([
      { from: 'volume', name: 'graph', target: '/data/graph', readOnly: false },
      { from: 'volume', name: 'audit', target: '/data/audit', readOnly: false },
      // The frozen Context Package is a bind mount of the bundle directory: a named
      // volume would be empty on a fresh machine.
      { from: 'path', path: join(bundle.dir, 'context'), target: '/data/context-package', readOnly: true },
    ]);
  });

  it('records the published port without pretending to be the NAT', () => {
    const deployment = read();

    expect(service(deployment, 'mastra-app').ports).toEqual([{ hostIp: '127.0.0.1', hostPort: 35312, containerPort: 4111 }]);
    expect(service(deployment, 'context-service').ports).toEqual([]);
  });

  it('reads the startup edges as conditions, not as a preference', () => {
    const deployment = read();

    expect(service(deployment, 'context-service').dependsOn).toEqual([
      { service: 'fde-dep-01arz3ndektsv4rrffq69g5fav-migrate', condition: 'service_completed_successfully' },
    ]);
    expect(service(deployment, 'mastra-app').dependsOn).toEqual([
      { service: 'fde-dep-01arz3ndektsv4rrffq69g5fav-context-service', condition: 'service_healthy' },
      { service: 'fde-dep-01arz3ndektsv4rrffq69g5fav-runtime-migrate', condition: 'service_completed_successfully' },
    ]);
    // Ingest is deliberately not an edge of the app: it must not hold readiness.
    expect(service(deployment, 'mastra-app').dependsOn.map((edge) => edge.service)).not.toContain(
      'fde-dep-01arz3ndektsv4rrffq69g5fav-ingest',
    );
  });

  it('marks the one-shot jobs, so a job that never exits is not a service', () => {
    const deployment = read();

    for (const job of ['migrate', 'ingest', 'runtime-migrate']) {
      expect(service(deployment, job).oneShot, job).toBe(true);
    }
    for (const component of ['context-service', 'mastra-app']) {
      expect(service(deployment, component).oneShot, component).toBe(false);
    }
  });
});

describe('interpolation', () => {
  const env = { SET: 'value', EMPTY: '' };

  it('resolves a bound value and a default', () => {
    expect(interpolate('${SET}', env)).toBe('value');
    expect(interpolate('${MISSING:-fallback}', env)).toBe('fallback');
    expect(interpolate('${SET:-fallback}', env)).toBe('value');
    expect(interpolate('${EMPTY:-fallback}', env)).toBe('fallback');
  });

  it('treats an empty required value as unbound, like Compose does', () => {
    expect(() => interpolate('${EMPTY:?}', env)).toThrow(/EMPTY is unbound/);
    expect(() => interpolate('${MISSING?}', env)).toThrow(/MISSING is unbound/);
  });

  it('leaves no placeholder behind when the value is not required', () => {
    expect(interpolate('x${MISSING}y', env)).toBe('xy');
  });
});
