// Seam: the Bundle — `docker compose up` without a container runtime (#41, #42).
//
// The claim is "a fresh machine comes up green in one go, and answers a Run". This
// test builds the reference bundle with `fde build`, provisions it the way `fde
// install` does (issuer keys, a deployment identity, the frozen package on its bind
// mount), and then runs the deployment chain in the order the rendered Compose file
// states:
//
//   migrate (exit 0) → context-service ready, but degraded → ingest (exit 0) →
//   runtime-migrate (exit 0) → mastra-app ready (handshake passed)
//
// and finally drives the read-only Run against what came up: `POST /v1/runs` under an
// `Idempotency-Key`, the SSE stream to its terminal event, the answer with the
// citations it retrieved, the `phase=run` Decision readable through
// `/v1/provenance/{decision_id}`, and a cancellation whose Decision still lands. The
// model is a deterministic OpenAI-compatible endpoint (#42, ADR-0003), addressed the
// way a customer addresses a real one: `FDE_MODEL_BASE_URL` + `FDE_MODEL_API_KEY`.
//
// Every command, environment value, mount and startup edge comes from
// `deploy/compose.yaml` — nothing here re-types the deployment, so a bundle that
// composes wrong fails here. The two things a *host* supplies rather than the bundle
// (the local address of a bundle-internal service, and the model endpoint) arrive by
// `envOverrides`, which is the deployment runner's documented seam for exactly that.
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
import { startMockModel, type MockModel } from './support/mock-model.js';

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

/** One SSE frame, as the contract's `RunEvent` plus the frame's own `id`. */
interface SseEvent {
  id: string;
  type: string;
  data: {
    run_id: string;
    trace_id: string;
    seq: number;
    type: string;
    timestamp: string;
    payload: Record<string, any>;
  };
}

const TERMINAL_EVENTS = ['run.finished', 'run.failed', 'run.cancelled'];

/** Read a Run's stream until its terminal event; the artifact is what the client sees. */
async function streamRun(baseUrl: string, runId: string, timeoutMs = 60_000): Promise<SseEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetch(`${baseUrl}/v1/runs/${runId}/stream`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');

  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('the stream has no body');
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        if (frame.trim() === '') continue;
        const fields = new Map<string, string>();
        for (const line of frame.split('\n')) {
          const separator = line.indexOf(': ');
          if (separator > 0) fields.set(line.slice(0, separator), line.slice(separator + 2));
        }
        events.push({ id: fields.get('id') ?? '', type: fields.get('event') ?? '', data: JSON.parse(fields.get('data') ?? '{}') });
        if (TERMINAL_EVENTS.includes(events[events.length - 1]?.type ?? '')) {
          await reader.cancel().catch(() => {});
          return events;
        }
      }
    }
    return events;
  } finally {
    clearTimeout(timer);
  }
}

/** `POST /v1/runs`, with the key and trace a client owns. */
async function createRun(baseUrl: string, input: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/v1/runs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Idempotency-Key': `compose-smoke-${crypto.randomUUID()}`,
      traceparent: `00-${newTraceId()}-${randomBytes(8).toString('hex')}-01`,
    },
    body: JSON.stringify({ capability_id: 'document-triage', input }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

/** §7's classification order, weakest first: the run Decision records the strictest. */
const CLASSIFICATIONS = ['public', 'internal', 'confidential', 'restricted'];

const strictestClassification = (items: Array<Record<string, unknown>>): string =>
  items
    .map((item) => String(item['classification'] ?? 'restricted'))
    .reduce((strictest, current) =>
      CLASSIFICATIONS.indexOf(current) > CLASSIFICATIONS.indexOf(strictest) ? current : strictest,
    );

/** Poll `GET /v1/runs/{id}` until `settled` holds; a Run that never settles fails loudly. */
async function waitForRun(baseUrl: string, runId: string, settled: (status: any) => boolean, timeoutMs = 60_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let status: any;
  while (Date.now() < deadline) {
    status = await (await fetch(`${baseUrl}/v1/runs/${runId}`)).json();
    if (settled(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`run ${runId} never settled: ${JSON.stringify(status)}`);
}

/**
 * The Decision a Run wrote, read back through the audit surface (C14).
 *
 * The trace is one value for the token and the request: context-service refuses a
 * `traceparent` that disagrees with the token's `trace_id` (§6.1), which is exactly
 * the propagation A8 asks for.
 */
async function provenanceOf(
  signingKeyPem: string,
  scopes: string[],
  contextServiceUrl: string,
  decisionId: string,
): Promise<{ status: number; body: any }> {
  const traceId = newTraceId();
  return call(contextServiceUrl, `/v1/provenance/${encodeURIComponent(decisionId)}`, {
    token: executionContext({ signingKeyPem, traceId, scopes }),
    traceId,
  });
}

describe('a bundle comes up green on one machine', () => {
  let work: string;
  let bundleDir: string;
  let deployment: RunningDeployment;
  let signingKeyPem: string;
  let model: MockModel;
  /** Set by the cancellation test: the next model call is held open instead of answered. */
  let holdNextCall: (prompt: string) => boolean = () => false;
  /** The Decision the completed Run wrote, so the cancellation test can show it survives. */
  let completedDecision: string | undefined;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'fde-compose-smoke-'));
    bundleDir = join(work, 'bundle');

    // 0. The deterministic model endpoint CI substitutes for the vendor (#42).
    model = await startMockModel({ hold: (prompt) => holdNextCall(prompt) });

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
      // local-run override). The model endpoint is the other host-supplied value: the
      // deployment says *where* the pinned model is, never *which* model it is.
      envOverrides: {
        'mastra-app': {
          FDE_CONTEXT_SERVICE_URL: 'http://127.0.0.1:8011',
          FDE_MODEL_BASE_URL: model.url,
          FDE_MODEL_API_KEY: 'ci-model-key',
        },
      },
      workDir: join(work, 'deployment'),
      readinessTimeoutMs: 120_000,
    });
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    await deployment?.stop();
    await model?.stop();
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

  it('runs one read-only Run end to end: retrieve → model → phase=run Decision → provenance', async () => {
    const appUrl = deployment.url('mastra-app');
    const contextServiceUrl = deployment.url('context-service');

    const created = await createRun(appUrl, { query: 'claim C-1001' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      run_id: expect.stringMatching(/^run_[0-9A-HJKMNP-TV-Z]{26}$/),
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      status: 'queued',
      stream_url: `/v1/runs/${created.body['run_id']}/stream`,
    });
    const runId = created.body['run_id'] as string;
    const traceId = created.body['trace_id'] as string;

    // A5 over the deployment: the envelope A2/A5 declare, produced by the Run itself.
    const events = await streamRun(appUrl, runId);
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((event) => event.data.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events[0]?.type).toBe('run.started');
    expect(events.at(-1)?.type).toBe('run.finished');
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['text.delta', 'text.done', 'run.finished']));
    for (const event of events) {
      expect(event.id).toBe(String(event.data.seq));
      expect(event.data.run_id).toBe(runId);
      expect(event.data.trace_id).toBe(traceId);
      expect(event.data.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
    }

    const status = await waitForRun(appUrl, runId, (current) => current.status !== 'queued' && current.status !== 'running');
    expect(status.status, JSON.stringify(status.error)).toBe('succeeded');

    // The answer carries the citations it rests on: retrieved items, by entity, version
    // and source — resolved against the snapshot the context step made.
    const citations = (status.output?.citations ?? []) as Array<Record<string, string>>;
    expect(citations.length).toBeGreaterThan(0);
    const [citation] = citations;
    expect(citation).toMatchObject({
      entity_id: expect.stringMatching(/^fde:acme:/),
      version: expect.any(String),
      source_ref: expect.any(String),
      retrieval_id: expect.stringMatching(/^ret_/),
    });
    expect(status.output?.['citedSources']).toContain(`${citation?.['source_ref']}@${citation?.['version']}`);

    // The citation names an item the recipe really returns for this query: the answer
    // is grounded in the frozen package, not in a string the model invented.
    const ownTrace = newTraceId();
    const retrieved = await call(contextServiceUrl, '/v1/context/retrieve', {
      method: 'POST',
      traceId: ownTrace,
      token: executionContext({ signingKeyPem, traceId: ownTrace, scopes: ['context:retrieve'] }),
      body: { recipe_id: 'claims-context', query: 'claim C-1001' },
    });
    expect(retrieved.status, JSON.stringify(retrieved.body)).toBe(200);
    const items = (retrieved.body.items ?? []) as Array<Record<string, unknown>>;
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entity_id: citation?.['entity_id'],
          version: citation?.['version'],
          source_ref: citation?.['source_ref'],
        }),
      ]),
    );

    // The Decision the Run wrote: readable through the audit surface, with no
    // backend-internal name in it (C14), and attributed to the user and trace (A8).
    const decisionId = (status.decisions ?? [])[0] as string;
    completedDecision = decisionId;
    expect(decisionId).toMatch(/^dec_[0-9A-HJKMNP-TV-Z]{26}$/);
    const provenance = await provenanceOf(signingKeyPem, ['provenance:read'], contextServiceUrl, decisionId);
    expect(provenance.status, JSON.stringify(provenance.body)).toBe(200);
    expect(provenance.body.decision_id).toBe(decisionId);
    expect(provenance.body.prov_o).toBeDefined();
    expect(provenance.body.decision).toMatchObject({
      decision_id: decisionId,
      run_id: runId,
      tenant_id: TENANT_ID,
      capability_id: 'document-triage',
      decision_type: 'runtime',
      phase: 'run',
      status: 'succeeded',
      actor: { type: 'user', id: 'adjuster-1' },
      trace_id: traceId,
      model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
      // §8: the model that answered, the prompt it was generated from, and that nothing
      // fell back — one call, to the pinned Profile's model.
      fallback_used: false,
      prompt_version: expect.stringMatching(/^triage-agent@sha256:[0-9a-f]{64}$/),
      // §7: the strictest classification over what was retrieved, and an unclassified
      // item counts as `restricted` — so the number is derived, not assumed.
      classification: strictestClassification(items),
    });
    expect(provenance.body.decision.output_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(provenance.body.decision.input_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(provenance.body.decision).not.toHaveProperty('invocation_id');
    expect(provenance.body.decision).not.toHaveProperty('action');

    // §8's evidence: every snapshot the Run used, the items the answer cited, and the
    // answer itself as an artifact.
    expect(provenance.body.decision.evidence).toEqual(
      expect.arrayContaining([
        { type: 'retrieval', retrieval_id: citation?.['retrieval_id'], snapshot_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
        {
          type: 'graph_entity',
          entity_id: citation?.['entity_id'],
          version: citation?.['version'],
          source_ref: citation?.['source_ref'],
          retrieval_id: citation?.['retrieval_id'],
        },
        {
          type: 'run_artifact',
          run_id: runId,
          step_id: 'triage',
          path: 'final_answer',
          digest: provenance.body.decision.output_digest,
        },
      ]),
    );

    const serialized = JSON.stringify(provenance.body);
    for (const internal of ['sqlite', 'rowid', 'prev_hash', 'payload_digest']) {
      expect(serialized, `the provenance document leaks ${internal}`).not.toContain(internal);
    }
  }, STEP_TIMEOUT_MS);

  it('cancels a Run, and the Decision for it still lands in the audit store', async () => {
    const appUrl = deployment.url('mastra-app');
    const contextServiceUrl = deployment.url('context-service');

    // Hold the model call open so the Run is genuinely in flight when it is cancelled:
    // the abort has to reach a call that is still waiting, not one that already ended.
    holdNextCall = () => true;
    let created: { status: number; body: any };
    try {
      created = await createRun(appUrl, { query: 'claim C-1001' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const before = model.requests.length;
      const deadline = Date.now() + 30_000;
      while (model.requests.length <= before) {
        if (Date.now() > deadline) throw new Error('the Run never reached the model endpoint');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      holdNextCall = () => false;
    }

    const runId = created.body['run_id'] as string;
    const cancelled = await fetch(`${appUrl}/v1/runs/${runId}/cancel`, { method: 'POST' });
    expect(cancelled.status).toBe(202);

    // C12: `run.cancelled`, an abort that reached the model, and a Decision in the
    // audit store — the Run ended, its evidence did not.
    const stream = await streamRun(appUrl, runId);
    expect(stream.map((event) => event.type)).toContain('run.cancelled');
    const status = await waitForRun(appUrl, runId, (current) => (current.decisions ?? []).length > 0);
    expect(status.status).toBe('cancelled');
    expect(model.aborted).toBeGreaterThan(0);

    const decisionId = (status.decisions ?? [])[0] as string;
    const provenance = await provenanceOf(signingKeyPem, ['provenance:read'], contextServiceUrl, decisionId);
    expect(provenance.status, JSON.stringify(provenance.body)).toBe(200);
    expect(provenance.body.decision).toMatchObject({ run_id: runId, phase: 'run', status: 'cancelled' });
    // No answer was produced, so there is nothing to digest and no artifact to claim.
    expect(provenance.body.decision.output_digest).toBeUndefined();
    expect((provenance.body.decision.evidence ?? []).some((entry: any) => entry.type === 'run_artifact')).toBe(false);

    // The completed Run above kept its own Decision: cancelling a Run does not disturb
    // another Run's audit record (C12).
    const kept = await provenanceOf(signingKeyPem, ['provenance:read'], contextServiceUrl, completedDecision as string);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.decision).toMatchObject({ decision_id: completedDecision, phase: 'run', status: 'succeeded' });
  }, STEP_TIMEOUT_MS);

  it('passes the bundle\'s own A2, A5 and A8 contract tests against the deployed app', async () => {
    // The emitted artifacts, not a re-implementation: A2 (Run API parity) and A5 (SSE
    // envelope) drive the HTTP surface as a client, and A8 checks the identity the
    // app's own issuer mints and the client puts on the wire.
    for (const caseId of ['A2', 'A5']) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(bundleDir, 'contract-tests/run-api-smoke.mjs'), '--case', caseId, '--base-url', deployment.url('mastra-app')],
        { cwd: bundleDir },
      );
      expect(stdout).toContain(`${caseId}: ok`);
    }

    const identity = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', join(bundleDir, 'contract-tests/identity-smoke.mjs')],
      { cwd: bundleDir },
    );
    expect(identity.stdout).toContain('A8: ok');
  }, STEP_TIMEOUT_MS);

  it('passes the bundle\'s own smoke — all five steps, and the gate\'s evidence — against the deployment', async () => {
    // `deploy/smoke.mjs` is the artifact an operator runs after `docker compose up`:
    // healthz → readyz → runtime-info → POST /v1/runs (+ idempotent replay) → the
    // decision's provenance. It carries no address and no credential, so both arrive
    // from the deployment: the Run API's caller token, and an auditor ExecutionContext
    // for the audit surface.
    //
    // `--evidence` is the real-model gate (#43) in rehearsal: the same five steps plus
    // the record a Release keeps. CI supplies the deterministic endpoint here, which is
    // exactly the point — the mechanism is exercised on every run, while the gate's one
    // real-endpoint execution is the manual/pre-release action `docs/real-model-smoke.md`
    // documents.
    const script = join(bundleDir, 'deploy/smoke.mjs');
    const evidencePath = join(work, 'release-evidence/real-model-smoke.json');
    const auditor = executionContext({
      signingKeyPem,
      traceId: newTraceId(),
      scopes: ['provenance:read'],
    });
    const run = await promisify(execFile)(process.execPath, [
      script,
      '--base-url',
      deployment.url('mastra-app'),
      '--context-service-url',
      deployment.url('context-service'),
      '--token',
      'compose-smoke-caller',
      '--audit-token',
      auditor,
      '--model-endpoint',
      model.url,
      '--evidence',
      evidencePath,
    ]);

    expect(run.stdout).toContain('healthz ok');
    expect(run.stdout).toContain('readyz ok');
    expect(run.stdout).toContain('runtime-info ok — 1.4.0');
    expect(run.stdout).toContain('run ok — run_');
    expect(run.stdout).toContain('provenance ok — dec_');
    expect(run.stdout).toContain(`evidence: ${evidencePath}`);
    expect(run.stdout).toContain('smoke: 5 passed');

    // The record names the Run it saw, the model the Decision pinned, and the endpoint
    // it was told about — the four facts #43 asks a real-model gate to keep.
    const text = readFileSync(evidencePath, 'utf8');
    const evidence = JSON.parse(text) as Record<string, any>;
    expect(evidence).toMatchObject({
      evidence_version: 1,
      kind: 'real-model-smoke',
      endpoint: model.url,
      capability_id: 'document-triage',
      model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
      fallback_used: false,
      contract_version: '1.4.0',
      // The deterministic endpoint answers without calling a Tool; the record says
      // what happened rather than requiring a Tool call (a real model may or may not).
      tool_calls: [],
    });
    expect(evidence['run_id']).toMatch(/^run_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(evidence['decision_id']).toMatch(/^dec_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(evidence['trace_id']).toMatch(/^[0-9a-f]{32}$/);
    expect(evidence['prompt_version']).toMatch(/^triage-agent@sha256:[0-9a-f]{64}$/);
    expect(evidence['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((evidence['steps'] as Array<{ step: string; status: string }>).map((step) => `${step.step}:${step.status}`)).toEqual([
      'healthz:passed',
      'readyz:passed',
      'runtime-info:passed',
      'run:passed',
      'provenance:passed',
    ]);

    // Neither the caller credential nor the model secret is evidence.
    expect(text).not.toContain('compose-smoke-caller');
    expect(text).not.toContain('ci-model-key');
    expect(text).not.toContain(auditor);
  }, STEP_TIMEOUT_MS);
});
