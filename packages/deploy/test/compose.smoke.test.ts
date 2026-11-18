// Seam: the Bundle — `docker compose up` without a container runtime (#41).
//
// The ticket's claim is "a fresh machine comes up green in one go". This test builds
// the reference bundle with `fde build`, provisions it the way `fde install` does
// (issuer keys, a deployment identity, the frozen package on its bind mount), and
// then runs the deployment chain in the order the rendered Compose file states:
//
//   migrate (exit 0) → context-service ready, but degraded → ingest (exit 0) →
//   runtime-migrate (exit 0) → mastra-app ready (handshake passed)
//
// and finally runs the bundle's own `deploy/smoke.mjs` against what came up. Every
// command, environment value, mount and startup edge comes from `deploy/compose.yaml`
// — nothing here re-types the deployment, so a bundle that composes wrong fails here.
//
// It is excluded from `pnpm test` (see `vitest.config.ts`) because it needs a Python
// interpreter with context-service's dependencies; `pnpm test:compose` runs it, and
// CI runs that in its own job.
import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { startDeployment, type RunningDeployment } from '../src/index.js';
import { DEPLOYMENT_ID } from './support/bundle.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const SOLUTION_ID = 'claims-triage';
const TENANT_ID = 'acme';
const STEP_TIMEOUT_MS = 180_000;

/** The service's venv when this checkout has one; CI installs the deps into its own interpreter. */
function pythonInterpreter(): string | undefined {
  const venv = join(repoRoot, 'services/context-service/.venv/bin/python');
  try {
    readFileSync(venv);
    return venv;
  } catch {
    return 'python3';
  }
}

interface RunResult {
  code: number;
  out: string;
  err: string;
}

async function fde(args: string[]): Promise<RunResult> {
  const { runCli } = await import('../../cli/src/index.js');
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    cwd: repoRoot,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

/** RFC 7638 thumbprint of a P-256 key: the `kid` context-service derives from the public half. */
function thumbprint(key: KeyObject): string {
  const publicKey = key.type === 'private' ? createPublicKey(key) : key;
  const jwk = publicKey.export({ format: 'jwk' });
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') throw new Error('the signing key is not ES256');
  return createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
}

/**
 * An `ExecutionContext` for one call: `mastra-app`'s issuer, ES256, single use.
 *
 * The deployment's own app mints these per Run; a retrieval outside a Run has no app
 * to ask, so the test signs one with the key the deployment was provisioned with —
 * the same key context-service verified against, which is what makes the call prove
 * the identity seam rather than bypass it.
 */
function executionContext(input: { signingKeyPem: string; traceId: string; scopes: string[] }): string {
  const key = createPrivateKey(input.signingKeyPem);
  const kid = thumbprint(key);
  const issuedAt = Math.floor(Date.now() / 1000);
  const claims = {
    iss: `fde://${DEPLOYMENT_ID}`,
    aud: 'context-service',
    sub: 'adjuster-1',
    actor: { type: 'user', id: 'adjuster-1', display: 'Ada Adjuster' },
    tenant_id: TENANT_ID,
    deployment_id: DEPLOYMENT_ID,
    solution_id: SOLUTION_ID,
    // Retrieval is Run-scoped (§5.1): a retrieval that names no Run cannot be
    // attributed to one, so the service refuses it. This smoke has no Run — starting
    // one needs a model endpoint — so the token names the Run the evidence would be
    // attributed to. §5.1 is satisfied by presence here; #42 puts a real Run behind it.
    run_id: RUN_ID,
    trace_id: input.traceId,
    roles: ['end_user', 'claims-adjuster'],
    scopes: input.scopes,
    iat: issuedAt,
    exp: issuedAt + 300,
    jti: randomBytes(16).toString('hex'),
    kid,
  };
  const signingInput = `${b64({ alg: 'ES256', typ: 'JWT', kid })}.${b64(claims)}`;
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${signature.toString('base64url')}`;
}

const RUN_ID = 'run_01ARZ3NDEKTSV4RRFFQ69G5FAV';

const newTraceId = (): string => randomBytes(16).toString('hex');

/** One authenticated context-service call, with the trace the token claims. */
async function call(
  baseUrl: string,
  path: string,
  init: { method?: string; body?: unknown; token?: string; traceId: string },
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    traceparent: `00-${init.traceId}-${randomBytes(8).toString('hex')}-01`,
    authorization: `Bearer ${init.token ?? ''}`,
  };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

describe('a bundle comes up green on one machine', () => {
  let work: string;
  let bundleDir: string;
  let deployment: RunningDeployment;
  let signingKeyPem: string;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'fde-compose-smoke-'));
    bundleDir = join(work, 'bundle');

    // 1. The real bundle, from the locked reference inputs.
    const build = await fde([
      'build',
      '--spec',
      join(repoRoot, 'examples/spec/acme/claims-triage'),
      '--out',
      bundleDir,
      '--target',
      'compose',
      '--environment',
      'acme-prod',
      '--deployment',
      DEPLOYMENT_ID,
      '--workspace',
      join(repoRoot, 'examples/spec/acme'),
    ]);
    expect(build.code, build.err).toBe(0);

    // 2. The customer side: the two issuer key pairs, generated only because absent.
    const keysDir = join(work, 'keys');
    const keys = await fde(['install', 'keys', '--bundle', bundleDir, '--out', keysDir]);
    expect(keys.code, keys.err).toBe(0);

    const keyFile = (name: string): string => readFileSync(join(keysDir, name), 'utf8');
    signingKeyPem = keyFile('execution-context-signing-key.pem');

    // 3. The deployment's own identity: the mounted static source, as JSON (the app
    //    carries no YAML parser), converted from the checked-in reference profile.
    const identityProfile = parseYaml(readFileSync(join(repoRoot, 'examples/identity/acme/acme-prod.yaml'), 'utf8')) as unknown;
    const identityPath = join(work, 'identity-profile.json');
    writeFileSync(identityPath, JSON.stringify(identityProfile));

    deployment = startDeployment({
      bundleDir,
      env: {
        FDE_DEPLOYMENT_ID: DEPLOYMENT_ID,
        FDE_SOLUTION_ID: SOLUTION_ID,
        // The public halves reach context-service as environment bindings...
        EXECUTION_CONTEXT_PUBLIC_KEY: keyFile('execution-context-public-key.pem'),
        FDE_JOBS_PUBLIC_KEY: keyFile('fde-jobs-public-key.pem'),
        // ...and the private halves and the identity source as files.
        EXECUTION_CONTEXT_SIGNING_KEY_FILE: join(keysDir, 'execution-context-signing-key.pem'),
        FDE_JOBS_SIGNING_KEY_FILE: join(keysDir, 'fde-jobs-signing-key.pem'),
        IDENTITY_PROFILE_FILE: identityPath,
      },
      // The bundle carries its own runtime app. The platform's service image source is
      // part of the platform's delivery until the release chain pins image digests;
      // the offline stand-in is the service tree this repository builds the image from.
      sources: { 'context-service': join(repoRoot, 'services/context-service') },
      // The image runs `npm install`; offline, the app borrows the pinned tree.
      moduleSources: { 'mastra-app': join(repoRoot, 'packages/runtime-generator-mastra/node_modules') },
      python: pythonInterpreter(),
      // A container resolves its peer through the bundle network; on this host that
      // name is not an address, so the app is told the local one (its own documented
      // local-run override).
      envOverrides: { 'mastra-app': { FDE_CONTEXT_SERVICE_URL: 'http://127.0.0.1:8011' } },
      workDir: join(work, 'deployment'),
      readinessTimeoutMs: 120_000,
    });
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    await deployment?.stop();
    if (work !== undefined) rmSync(work, { recursive: true, force: true });
  });

  it('states the startup order in the manifest, so the chain that follows is the deployment', () => {
    const position = (topologyName: string): number => deployment.plan.order.indexOf(deployment.manifest.topology.get(topologyName) ?? '');
    const dependencies = (topologyName: string) => deployment.manifest.services.find((service) => service.topologyName === topologyName)?.dependsOn;

    expect(position('migrate')).toBeLessThan(position('context-service'));
    expect(position('runtime-migrate')).toBeLessThan(position('mastra-app'));
    expect(dependencies('mastra-app')).toEqual(
      expect.arrayContaining([
        { service: deployment.manifest.topology.get('context-service'), condition: 'service_healthy' },
        { service: deployment.manifest.topology.get('runtime-migrate'), condition: 'service_completed_successfully' },
      ]),
    );
    // Ingest comes after the service it calls and gates nothing: §9.2 says it must
    // never hold readiness, and the manifest is where that is checkable.
    expect(dependencies('ingest')).toEqual([
      { service: deployment.manifest.topology.get('context-service'), condition: 'service_healthy' },
      { service: deployment.manifest.topology.get('migrate'), condition: 'service_completed_successfully' },
    ]);
    expect(deployment.plan.gating).not.toContain(deployment.manifest.topology.get('ingest'));
  });

  it('refuses to start a service whose dependency has not settled', async () => {
    // The runner checks the edge before it spawns: a chain that came up in the wrong
    // order would make every readiness assertion after it meaningless.
    await expect(deployment.start('context-service')).rejects.toThrow(/waits on .*migrate/);
  });

  it('runs migrate to completion, then serves a degraded but ready context-service', async () => {
    const migrate = deployment.manifest.topology.get('migrate') as string;
    await deployment.start(migrate);
    await deployment.wait(migrate);
    expect(deployment.state(migrate).exitCode).toBe(0);

    const contextService = deployment.manifest.topology.get('context-service') as string;
    await deployment.start(contextService);
    await deployment.wait(contextService);

    // §9.2: ingest has not run, so the process can serve but the graph is not the
    // source's current state. `degraded` is 200 — an outage would be `not_ready`.
    const health = await fetch(`${deployment.url('context-service')}/readyz`);
    expect(health.status).toBe(200);
    const readiness = (await health.json()) as { status: string; reasons: string[] };
    expect(readiness.status).toBe('degraded');
    expect(readiness.reasons.join(' ')).toMatch(/ingest: not_started/);

    // Its own handshake: the schema versions it serves are the ones the lock pinned.
    const info = await call(deployment.url('context-service'), '/v1/runtime-info', { traceId: newTraceId() });
    expect(info.status, JSON.stringify(info.body)).toBe(200);
    expect(info.body).toMatchObject({
      contract_version: '1.4.0',
      service: 'context-service',
      backend: { graph: 'embedded', audit: 'sqlite' },
    });
    const lock = parseYaml(readFileSync(join(repoRoot, 'examples/spec/acme/claims-triage/solution.lock'), 'utf8')) as {
      runtime: { graphSchema: number | string; auditSchema: number | string };
    };
    expect(String(info.body.graph_schema_version)).toBe(String(lock.runtime.graphSchema));
    expect(String(info.body.audit_schema_version)).toBe(String(lock.runtime.auditSchema));

    // And a retrieval says so: `degraded=true, reason=partial` (§9.2), not an empty
    // answer that looks complete.
    const traceId = newTraceId();
    const retrieved = await call(deployment.url('context-service'), '/v1/context/retrieve', {
      method: 'POST',
      traceId,
      token: executionContext({ signingKeyPem, traceId, scopes: ['context:retrieve'] }),
      body: { recipe_id: 'claims-context', query: 'claim C-1001' },
    });
    expect(retrieved.status, JSON.stringify(retrieved.body)).toBe(200);
    expect(retrieved.body.degraded).toBe(true);
    expect(retrieved.body.reason).toBe('partial');
  }, STEP_TIMEOUT_MS);

  it('ingests without gating readiness, and turns the deployment ready when it finishes', async () => {
    const contextService = deployment.manifest.topology.get('context-service') as string;
    const ingest = deployment.manifest.topology.get('ingest') as string;

    // The running service is still ready to serve while the job runs: ingest is not
    // part of the readiness definition, which is why the job is a dependent of the
    // service rather than the other way round.
    expect(deployment.state(contextService).status).toBe('ready');
    await deployment.start(ingest);
    await deployment.wait(ingest);
    expect(deployment.state(ingest).exitCode).toBe(0);

    const readiness = (await (await fetch(`${deployment.url('context-service')}/readyz`)).json()) as {
      status: string;
      reasons: string[];
    };
    expect(readiness).toEqual({ status: 'ready', reasons: [] });

    // The same retrieval now cites the package's facts and no longer calls itself
    // partial. It is the same request the degraded case made, one ingest later.
    const traceId = newTraceId();
    const retrieved = await call(deployment.url('context-service'), '/v1/context/retrieve', {
      method: 'POST',
      traceId,
      token: executionContext({ signingKeyPem, traceId, scopes: ['context:retrieve'] }),
      body: { recipe_id: 'claims-context', query: 'claim C-1001' },
    });
    expect(retrieved.status, JSON.stringify(retrieved.body)).toBe(200);
    expect(retrieved.body.degraded).not.toBe(true);
    expect(retrieved.body.items.length).toBeGreaterThan(0);
    expect(retrieved.body.items[0]).toMatchObject({ entity_id: expect.stringMatching(/^fde:acme:/), source_ref: expect.any(String), version: expect.any(String) });
  }, STEP_TIMEOUT_MS);

  it('migrates the state store and starts the app, whose handshake passes against a real context-service', async () => {
    const runtimeMigrate = deployment.manifest.topology.get('runtime-migrate') as string;
    await deployment.start(runtimeMigrate);
    await deployment.wait(runtimeMigrate);
    expect(deployment.state(runtimeMigrate).exitCode).toBe(0);

    const app = deployment.manifest.topology.get('mastra-app') as string;
    await deployment.start(app);
    await deployment.wait(app);

    const baseUrl = deployment.url('mastra-app');
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);
    const readiness = await fetch(`${baseUrl}/readyz`);
    expect(readiness.status).toBe(200);
    expect(await readiness.json()).toEqual({ status: 'ready', reasons: [] });

    // A1's runtime side, over the wire: the aggregate the customer and the smoke read.
    const info = (await (await fetch(`${baseUrl}/v1/runtime-info`)).json()) as Record<string, any>;
    expect(info['contract_version']).toBe('1.4.0');
    expect(info['service']).toBe('runtime-app');
    expect(info['runtime']).toMatchObject({ family: 'mastra', language: 'typescript', state_store: 'sqlite' });
    expect(info['runtime']['profile_digest']).toBe(deployment.manifest.bundle.profileDigest);
    expect(info['capability_details']).toBeTypeOf('object');
    const components = (info['components'] as Array<{ name: string; status: string }>).map((component) => `${component.name}:${component.status}`);
    expect(components).toEqual(expect.arrayContaining(['runtime-app:ready', 'context-service:ready']));
  }, STEP_TIMEOUT_MS);

  it('declares app dependencies the deployed tree can resolve, which is what the image installs', async () => {
    // The image runs `npm install` from this package.json. Offline, the runner borrows
    // the pinned tree instead — so the version the app declares is checked against the
    // version that tree holds, and a package.json this deployment cannot satisfy is a
    // failure here rather than a green smoke that never installed it.
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'mastra-app/package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const modules = join(repoRoot, 'packages/runtime-generator-mastra/node_modules');
    expect(Object.keys(manifest.dependencies).length).toBeGreaterThan(0);
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      const installed = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')) as { version: string };
      expect(installed.version, `${name}@${version} is the version the app runs`).toBe(version);
    }
  }, STEP_TIMEOUT_MS);

  it('passes the bundle\'s own A1 smoke against the deployed app', async () => {
    // `contract-tests/runtime-info-smoke.mjs` is the A1 asset the generator emitted:
    // the handshake's fail-closed cases from its fixtures, plus the deployed half when
    // it is given `--base-url`. Running the artifact (not a re-implementation) is what
    // makes "A1 smoke" the bundle's claim rather than this test's.
    const run = await promisify(execFile)(
      process.execPath,
      [
        '--experimental-strip-types',
        join(bundleDir, 'contract-tests/runtime-info-smoke.mjs'),
        '--base-url',
        deployment.url('mastra-app'),
      ],
      { cwd: bundleDir },
    );

    expect(run.stdout).toContain('A1: ok');
    expect(run.stdout).toContain('deployed: components aggregate the peer');
  }, STEP_TIMEOUT_MS);

  it('passes the bundle\'s own smoke, at the handshake the deployment can honour today', async () => {
    // `deploy/smoke.mjs` is the artifact an operator runs after `docker compose up`.
    // `--steps` stops it after the startup handshake: the Run steps need a model
    // endpoint and land with #42, and a smoke that skipped them silently would report
    // a deployment green for checks nobody ran.
    const script = join(bundleDir, 'deploy/smoke.mjs');
    const run = await promisify(execFile)(process.execPath, [
      script,
      '--base-url',
      deployment.url('mastra-app'),
      '--steps',
      'healthz,readyz,runtime-info',
    ]);

    expect(run.stdout).toContain('healthz ok');
    expect(run.stdout).toContain('readyz ok');
    expect(run.stdout).toContain('runtime-info ok — 1.4.0');
    expect(run.stdout).toContain('smoke: 3 passed');
  }, STEP_TIMEOUT_MS);
});
