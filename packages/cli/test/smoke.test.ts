// Seam: `deploy/smoke.mjs` — the post-deploy acceptance script a bundle ships (#34).
//
// The script is a deliverable, so it is executed rather than inspected: a stub
// runtime app and a stub context-service are served over loopback, and the script
// from a real bundle walks the five steps an operator runs after `docker compose
// up` — healthz, readyz, runtime-info, `POST /v1/runs`, provenance. Asserting the
// requests the stub saw is what makes "it covers those five" a fact rather than a
// comment: a script that quietly stopped calling an endpoint would still exit 0.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeSandbox, type Sandbox } from './support/sandbox.js';

const DEPLOYMENT_ID = 'dep_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TOKEN = 'header.payload.signature';
/** The `ExecutionContext` that reads the audit trail; it never lands in the evidence. */
const AUDIT_TOKEN = 'auditor.payload.signature';

let sandbox: Sandbox;

beforeAll(async () => {
  sandbox = makeSandbox();
  const built = await sandbox.run([
    'build',
    '--spec',
    sandbox.specDir,
    '--out',
    sandbox.path('bundle'),
    '--target',
    'compose',
    '--environment',
    'acme-prod',
    '--deployment',
    DEPLOYMENT_ID,
    '--workspace',
    sandbox.workspace,
  ]);
  if (built.code !== 0) throw new Error(`build failed: ${built.err}`);
}, 120_000);

afterAll(() => sandbox?.cleanup());

const script = (): string => sandbox.path('bundle/deploy/smoke.mjs');

interface Captured {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

interface Stub {
  url: string;
  requests: Captured[];
  close(): Promise<void>;
}

interface RouteReply {
  status: number;
  body: unknown;
  /** Set for a raw body (an SSE stream); the default is a JSON answer. */
  contentType?: string;
}

type Handler = (request: Captured) => RouteReply;

/** A loopback server keyed by `"<METHOD> <path prefix>"`. */
async function startStub(routes: Record<string, Handler>, fallback?: RouteReply): Promise<Stub> {
  const requests: Captured[] = [];
  const server: Server = createServer((request: IncomingMessage, reply: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const captured: Captured = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);

      const match = Object.entries(routes).find(([key]) => {
        const [method, prefix] = key.split(' ') as [string, string];
        return method === captured.method && captured.path.startsWith(prefix);
      });
      const answer = match === undefined ? (fallback ?? { status: 404, body: { error: { code: 'not_found' } } }) : match[1](captured);
      if (answer.contentType !== undefined) {
        reply.writeHead(answer.status, { 'content-type': answer.contentType });
        reply.end(String(answer.body));
        return;
      }
      reply.writeHead(answer.status, { 'content-type': 'application/json' });
      reply.end(JSON.stringify(answer.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const RUNTIME_INFO = {
  contract_version: '1.4.0',
  service: 'runtime-app',
  service_version: '0.1.0',
  graph_schema_version: '1',
  audit_schema_version: '1',
  backend: { graph: 'embedded', audit: 'sqlite' },
  capabilities: ['shared-graph', 'semantic-ingest'],
  limits: { max_nodes: 10_000, max_edges: 50_000, max_request_timeout_ms: 30_000, max_run_deadline_ms: 1_800_000 },
  runtime: { family: 'mastra', language: 'typescript', profile: 'mastra-1.83-node22@1.0.0' },
  components: [
    { name: 'runtime-app', version: '0.1.0', contract_version: '1.4.0', status: 'ready' },
    { name: 'context-service', version: '0.1.0', contract_version: '1.4.0', status: 'ready' },
  ],
  started_at: '2026-11-15T09:00:00.000Z',
};

const RUN_ID = `run_${'A'.repeat(26)}`;
const TRACE_ID = 'a'.repeat(32);
const DECISION_ID = `dec_${'B'.repeat(26)}`;

const runStatus = (overrides: Record<string, unknown> = {}): RouteReply => ({
  status: 200,
  body: {
    run_id: RUN_ID,
    trace_id: TRACE_ID,
    capability_id: 'document-triage',
    // The contract's terminal-and-successful status (`run.schema.json`); the SSE
    // event is `run.finished`, the status is `succeeded`.
    status: 'succeeded',
    started_at: '2026-11-15T09:00:00.000Z',
    finished_at: '2026-11-15T09:00:04.000Z',
    output: { summary: 'read-only smoke' },
    decisions: [DECISION_ID],
    ...overrides,
  },
});

/** The `phase=run` Decision a succeeded Run writes (§8): what the evidence is made of. */
const DECISION = {
  decision_id: DECISION_ID,
  run_id: RUN_ID,
  phase: 'run',
  status: 'succeeded',
  model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
  fallback_used: false,
  prompt_version: `triage-agent@sha256:${'d'.repeat(64)}`,
  output_digest: `sha256:${'e'.repeat(64)}`,
};

const provenance = (decision: Record<string, unknown> = DECISION): RouteReply => ({
  status: 200,
  body: {
    decision_id: DECISION_ID,
    provenance_id: `prov_${'C'.repeat(26)}`,
    trace_id: TRACE_ID,
    created_at: '2026-11-15T09:00:04.000Z',
    decision: { ...decision },
    prov_o: { '@context': 'https://www.w3.org/ns/prov#' },
    lineage: [],
    verification: { status: 'valid' },
  },
});

/** A Decision field removed, as a deployment with a different shape would omit it. */
const without = (record: Record<string, unknown>, key: string): Record<string, unknown> => {
  const { [key]: _dropped, ...rest } = record;
  return rest;
};

/** One SSE frame, as `encodeEvent` writes it (§7.5). */
const sseFrame = (seq: number, type: string, payload: Record<string, unknown> = {}): string =>
  `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({
    run_id: RUN_ID,
    trace_id: TRACE_ID,
    seq,
    type,
    timestamp: '2026-11-15T09:00:04.000Z',
    payload,
  })}\n\n`;

/** The Run stream a smoke in evidence mode reads: a frame per event, in order. */
const streamReply = (events: Array<{ type: string; payload?: Record<string, unknown> }>): RouteReply => ({
  status: 200,
  contentType: 'text/event-stream; charset=utf-8',
  body: events.map((event, index) => sseFrame(index + 1, event.type, event.payload)).join(''),
});

const STREAM = `GET /v1/runs/${RUN_ID}/stream`;

/** The Run a succeeded smoke made, as its stream reports it. */
const runStream = (): RouteReply =>
  streamReply([{ type: 'run.started' }, { type: 'text.done' }, { type: 'run.finished', payload: { status: 'succeeded' } }]);

/** The deployed bundle, as the smoke sees it. */
function healthyRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'GET /healthz': () => ({ status: 200, body: { status: 'ok' } }),
    'GET /readyz': () => ({ status: 200, body: { status: 'ready', reasons: [] } }),
    'GET /v1/runtime-info': () => ({ status: 200, body: RUNTIME_INFO }),
    'POST /v1/runs': () => ({
      status: 201,
      body: { run_id: RUN_ID, trace_id: TRACE_ID, status: 'queued', stream_url: `/v1/runs/${RUN_ID}/stream` },
    }),
    // The stream key comes before the poll prefix: a stream path starts with the
    // same `/v1/runs/` a status read does.
    [STREAM]: runStream,
    'GET /v1/runs/': () => runStatus(),
    'GET /v1/provenance/': () => provenance(),
    ...overrides,
  };
}

interface ScriptResult {
  code: number;
  out: string;
  err: string;
}

function runScript(args: string[], env: Record<string, string> = {}): Promise<ScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script(), ...args], {
      env: { PATH: process.env['PATH'] ?? '', ...env },
    });
    const out: string[] = [];
    const err: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out: out.join(''), err: err.join('') }));
  });
}

describe('the bundle smoke script', () => {
  it('ships in the payload, executable, and addressed by the manifest', () => {
    expect(existsSync(script())).toBe(true);
    expect(statSync(script()).mode & 0o777).toBe(0o755);

    const manifest = JSON.parse(sandbox.read('bundle/bundle.json')) as {
      artifacts: string[];
      files: Record<string, string>;
    };
    expect(manifest.artifacts).toContain('deploy/smoke.mjs');
    expect(manifest.files['deploy/smoke.mjs']).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('takes its endpoints and its credential from flags and the environment, not from the artifact', () => {
    const text = sandbox.read('bundle/deploy/smoke.mjs');

    // Nothing a deployment would have to be rebuilt to change: no address, no token
    // and no key is baked into the script (#34 acceptance criterion 4).
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('BEGIN PRIVATE KEY');
    expect(text).not.toContain('fde/execution-context');
    expect(text).toContain('FDE_SMOKE_BASE_URL');
    expect(text).toContain('FDE_SMOKE_CONTEXT_SERVICE_URL');
    expect(text).toContain('FDE_SMOKE_TOKEN');
    // The gate's two inputs are deployment facts too: where the model answered, and
    // where the operator keeps the record. Neither is a property of the Spec.
    expect(text).toContain('FDE_SMOKE_MODEL_ENDPOINT');
    expect(text).toContain('FDE_SMOKE_EVIDENCE');
  });

  it('walks healthz, readyz, runtime-info, POST runs and provenance against a deployed bundle', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code, result.err).toBe(0);
      const summary = JSON.parse(result.out) as {
        ok: boolean;
        steps: Array<{ step: string; status: string }>;
        errors: unknown[];
      };
      expect(summary.ok).toBe(true);
      expect(summary.steps.map((step) => step.step)).toEqual([
        'healthz',
        'readyz',
        'runtime-info',
        'run',
        'provenance',
      ]);
      expect(summary.steps.every((step) => step.status === 'passed')).toBe(true);

      // The Run was started for this Spec's capability, under an idempotency key, and
      // replayed with the same key and payload: a network retry must return the first
      // Run rather than start a second one.
      const creates = runtime.requests.filter((request) => request.method === 'POST' && request.path === '/v1/runs');
      expect(creates).toHaveLength(2);
      expect(creates.map((request) => request.headers['idempotency-key'])).toEqual([
        creates[0]?.headers['idempotency-key'],
        creates[0]?.headers['idempotency-key'],
      ]);
      expect(creates[0]?.headers['idempotency-key']).toBeTruthy();
      expect(JSON.parse(creates[0]?.body ?? '{}')).toMatchObject({ capability_id: 'document-triage' });

      // The Run API is authenticated: every Run call carries the caller's credential.
      for (const request of runtime.requests.filter((entry) => entry.path.startsWith('/v1/runs'))) {
        expect(request.headers['authorization'], `${request.method} ${request.path}`).toBe(`Bearer ${TOKEN}`);
      }

      // The provenance read went to context-service, addressed to this deployment's
      // tenant, carrying the audit credential and a traceparent.
      const read = contextService.requests.find((request) => request.path === `/v1/provenance/${DECISION_ID}`);
      expect(read?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
      expect(read?.headers['traceparent']).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('reports a degraded readiness as a warning rather than a failure', async () => {
    const runtime = await startStub(
      healthyRoutes({
        'GET /readyz': () => ({ status: 200, body: { status: 'degraded', reasons: ['ingest_partial'] } }),
      }),
    );
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code, result.err).toBe(0);
      const summary = JSON.parse(result.out) as { ok: boolean; warnings: Array<{ step: string; message: string }> };
      expect(summary.warnings.map((warning) => warning.step)).toContain('readyz');
      expect(summary.warnings.map((warning) => warning.message).join(' ')).toContain('ingest_partial');
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('fails with the reason when readiness is 503', async () => {
    const runtime = await startStub(
      healthyRoutes({
        'GET /readyz': () => ({ status: 503, body: { status: 'not_ready', reasons: ['handshake_failed'] } }),
      }),
    );
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code).toBe(1);
      const summary = JSON.parse(result.out) as { ok: boolean; errors: Array<{ step: string; message: string }> };
      expect(summary.ok).toBe(false);
      expect(summary.errors[0]?.step).toBe('readyz');
      expect(summary.errors[0]?.message).toContain('handshake_failed');
      // Nothing after the failed step runs: a script that kept going would report
      // five steps for a deployment that cannot serve.
      expect(runtime.requests.some((request) => request.method === 'POST' && request.path === '/v1/runs')).toBe(false);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('fails when the Run terminates without a Decision to read back', async () => {
    const runtime = await startStub(
      healthyRoutes({ 'GET /v1/runs/': () => runStatus({ status: 'failed', decisions: [], error: { code: 'model_unavailable' } }) }),
    );
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code).toBe(1);
      const summary = JSON.parse(result.out) as { errors: Array<{ step: string; message: string }> };
      expect(summary.errors[0]?.step).toBe('run');
      expect(summary.errors.map((error) => error.message).join(' ')).toMatch(/no Decision/);
      expect(contextService.requests).toEqual([]);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('repeats the trace its audit credential names, because the service compares them (§6.1)', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    // A real ExecutionContext, unreadable without its key but readable as data: the
    // script is a client, and the claim is what it has to repeat.
    const traceId = 'f'.repeat(31) + 'a';
    const payload = Buffer.from(JSON.stringify({ trace_id: traceId }), 'utf8').toString('base64url');
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--audit-token',
        `header.${payload}.signature`,
        '--json',
      ]);

      expect(result.code, result.err).toBe(0);
      const read = contextService.requests.find((request) => request.path === `/v1/provenance/${DECISION_ID}`);
      expect(String(read?.headers['traceparent']).split('-')[1]).toBe(traceId);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('presents the audit credential separately when a deployment issues one', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--audit-token',
        'auditor.context.token',
        '--json',
      ]);

      expect(result.code, result.err).toBe(0);
      const read = contextService.requests.find((request) => request.path === `/v1/provenance/${DECISION_ID}`);
      expect(read?.headers['authorization']).toBe('Bearer auditor.context.token');
      const create = runtime.requests.find((request) => request.method === 'POST');
      expect(create?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('fails when provenance does not answer for the Run\'s Decision', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(
      healthyRoutes({ 'GET /v1/provenance/': () => ({ status: 404, body: { error: { code: 'not_found' } } }) }),
    );
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code).toBe(1);
      const summary = JSON.parse(result.out) as { errors: Array<{ step: string; message: string }> };
      expect(summary.errors[0]?.step).toBe('provenance');
      expect(summary.errors[0]?.message).toContain('404');
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });

  it('reads the same inputs from the environment, and refuses to guess a missing one', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    try {
      const result = await runScript([], {
        FDE_SMOKE_BASE_URL: runtime.url,
        FDE_SMOKE_CONTEXT_SERVICE_URL: contextService.url,
        FDE_SMOKE_TOKEN: TOKEN,
        FDE_SMOKE_CAPABILITY: 'document-triage',
      });

      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain('smoke: 5 passed');

      const missing = await runScript([], {});
      expect(missing.code).toBe(2);
      expect(missing.err).toContain('--base-url');
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });
});

describe('--steps: the handshake a deployment can run before it serves Runs', () => {
  it('stops after the startup handshake, without a credential or a context-service address', async () => {
    // #41's smoke: the deployment is up, ready and reporting the contract. A Run
    // needs a model endpoint (#42), so the operator asks for the first three steps.
    const runtime = await startStub(healthyRoutes());
    try {
      const result = await runScript(['--base-url', runtime.url, '--steps', 'healthz,readyz,runtime-info', '--json']);

      expect(result.code, result.err).toBe(0);
      const summary = JSON.parse(result.out) as {
        selected_steps: string[];
        steps: Array<{ step: string; status: string }>;
      };
      expect(summary.selected_steps).toEqual(['healthz', 'readyz', 'runtime-info']);
      expect(summary.steps.map((step) => step.step)).toEqual(['healthz', 'readyz', 'runtime-info']);
      expect(summary.steps.every((step) => step.status === 'passed')).toBe(true);
      // No Run was started: a handshake smoke that also started one would need a
      // credential it was never given.
      expect(runtime.requests.some((request) => request.method === 'POST')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('runs a selection in the canonical order, whatever order it was named in', async () => {
    const runtime = await startStub(healthyRoutes());
    try {
      // The provenance step reads the Decision a Run wrote, so `run` has to be
      // selected with it; the order of the flags must not move readiness after it.
      const result = await runScript(['--base-url', runtime.url, '--steps', 'runtime-info,readyz,healthz']);
      const lines = result.out.trim().split('\n').slice(0, -1);

      expect(result.code, result.err).toBe(0);
      expect(lines).toEqual(['healthz ok', 'readyz ok', 'runtime-info ok — 1.4.0']);
    } finally {
      await runtime.close();
    }
  });

  it('refuses a selection it cannot honour instead of running something else', async () => {
    const runtime = await startStub(healthyRoutes());
    try {
      for (const [steps, reason] of [
        ['healthz,deploy', 'unknown step'],
        ['', 'at least one'],
        ['provenance', 'select run too'],
      ] as const) {
        const result = await runScript(['--base-url', runtime.url, '--steps', steps]);

        expect(result.code, steps).toBe(2);
        expect(result.err, steps).toContain(reason);
      }

      // A step's input is required only when that step is selected.
      const withoutToken = await runScript(['--base-url', runtime.url, '--steps', 'healthz,run']);
      expect(withoutToken.code).toBe(2);
      expect(withoutToken.err).toContain('--token');
      expect(runtime.requests.some((request) => request.method === 'POST')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('reads the selection from FDE_SMOKE_STEPS like every other input', async () => {
    const runtime = await startStub(healthyRoutes());
    try {
      const result = await runScript([], { FDE_SMOKE_BASE_URL: runtime.url, FDE_SMOKE_STEPS: 'healthz' });

      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain('smoke: 1 passed');
    } finally {
      await runtime.close();
    }
  });
});

describe('--evidence: the record a real-model gate keeps (#43)', () => {
  const MODEL_ENDPOINT = 'https://acme.openai.azure.com/openai/v1';

  const withEvidence = (runtime: Stub, contextService: Stub, evidencePath: string, extra: string[] = []): string[] => [
    '--base-url',
    runtime.url,
    '--context-service-url',
    contextService.url,
    '--token',
    TOKEN,
    '--audit-token',
    AUDIT_TOKEN,
    '--model-endpoint',
    MODEL_ENDPOINT,
    '--evidence',
    evidencePath,
    '--json',
    ...extra,
  ];

  it('records the endpoint, the model version and the Run it saw succeed', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'release', 'real-model-smoke.json');
      const result = await runScript(withEvidence(runtime, contextService, evidencePath));

      expect(result.code, result.err).toBe(0);
      const summary = JSON.parse(result.out) as { ok: boolean; evidence_path: string };
      expect(summary.ok).toBe(true);
      expect(summary.evidence_path).toBe(evidencePath);

      const text = readFileSync(evidencePath, 'utf8');
      const evidence = JSON.parse(text) as Record<string, unknown>;
      expect(evidence).toMatchObject({
        evidence_version: 1,
        kind: 'real-model-smoke',
        // The four facts the gate exists to record (#43): where the model answered,
        // which version the audit trail names, and the Run that proves both.
        endpoint: MODEL_ENDPOINT,
        model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
        run_id: RUN_ID,
        decision_id: DECISION_ID,
        // What binds the evidence to the deployment and to the answer.
        trace_id: TRACE_ID,
        capability_id: 'document-triage',
        contract_version: '1.4.0',
        fallback_used: false,
        prompt_version: DECISION.prompt_version,
        output_digest: DECISION.output_digest,
        // The deterministic endpoint in these stubs answers without calling a Tool;
        // the record says so rather than pretending a Tool was chosen.
        tool_calls: [],
        warnings: [],
      });
      expect(evidence['steps']).toEqual([
        { step: 'healthz', status: 'passed' },
        { step: 'readyz', status: 'passed' },
        { step: 'runtime-info', status: 'passed', detail: '1.4.0' },
        { step: 'run', status: 'passed', detail: RUN_ID },
        { step: 'provenance', status: 'passed', detail: DECISION_ID },
      ]);
      expect(String(evidence['recorded_at'])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);

      // A credential is a secret, not evidence: neither token may reach the file.
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(AUDIT_TOKEN);
      // The gate watched the Run stream, which is where a model's Tool choices appear.
      expect(runtime.requests.some((request) => request.path === `/v1/runs/${RUN_ID}/stream`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
      await contextService.close();
    }
  });

  it('strips a credential out of the endpoint before recording it', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'evidence.json');
      const args = withEvidence(runtime, contextService, evidencePath);
      // `user:secret@` is how a deployment might present a legacy endpoint; an
      // endpoint is an address in the record, and a password in it would be a leak.
      args[args.indexOf('--model-endpoint') + 1] = 'https://deployer:s3cret@models.example.com/openai/v1';
      const result = await runScript(args);

      expect(result.code, result.err).toBe(0);
      const text = readFileSync(evidencePath, 'utf8');
      expect((JSON.parse(text) as Record<string, unknown>)['endpoint']).toBe('https://models.example.com/openai/v1');
      expect(text).not.toContain('s3cret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
      await contextService.close();
    }
  });

  it('records the Tools the model selected, in the order the Run streamed them', async () => {
    const runtime = await startStub(
      healthyRoutes({
        [STREAM]: () =>
          streamReply([
            { type: 'run.started' },
            { type: 'tool.call', payload: { tool: 'claims-lookup', input_digest: `sha256:${'1'.repeat(64)}` } },
            { type: 'tool.result', payload: { tool: 'claims-lookup', output_digest: `sha256:${'2'.repeat(64)}` } },
            { type: 'tool.call', payload: { tool: 'retrieve-context', input_digest: `sha256:${'3'.repeat(64)}` } },
            { type: 'tool.result', payload: { tool: 'retrieve-context', output_digest: `sha256:${'4'.repeat(64)}` } },
            { type: 'text.done' },
            { type: 'run.finished', payload: { status: 'succeeded' } },
          ]),
      }),
    );
    const contextService = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'evidence.json');
      const result = await runScript(withEvidence(runtime, contextService, evidencePath));

      expect(result.code, result.err).toBe(0);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as Record<string, unknown>;
      // The ADR-0003 gap is Tool *selection*, so the record keeps what the model
      // chose — without requiring that it choose anything.
      expect(evidence['tool_calls']).toEqual(['claims-lookup', 'retrieve-context']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
      await contextService.close();
    }
  });

  it('refuses an invocation that would keep a half record, before it starts anything', async () => {
    const runtime = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'evidence.json');
      // A record is a Release artifact: an existing file is the previous gate's, and
      // overwriting it would silently replace evidence with a different Run's.
      writeFileSync(evidencePath, '{"kind":"real-model-smoke","ok":true}\n');
      const existing = await runScript([
        '--base-url',
        runtime.url,
        '--evidence',
        evidencePath,
        '--model-endpoint',
        MODEL_ENDPOINT,
      ]);
      expect(existing.code).toBe(2);
      expect(existing.err).toContain('does not exist yet');
      expect(readFileSync(evidencePath, 'utf8')).toBe('{"kind":"real-model-smoke","ok":true}\n');
      rmSync(evidencePath);

      for (const [args, reason] of [
        // The ids come from `run` and `provenance`; without both there is nothing to record.
        [['--evidence', evidencePath, '--model-endpoint', MODEL_ENDPOINT, '--steps', 'healthz,readyz,runtime-info'], 'full smoke'],
        // An endpoint is a record field, so it is meaningless without a record.
        [['--model-endpoint', MODEL_ENDPOINT], '--evidence'],
        [['--evidence', evidencePath], '--model-endpoint'],
        [['--evidence', '', '--model-endpoint', MODEL_ENDPOINT], 'needs a path'],
        [['--evidence', evidencePath, '--model-endpoint', 'models.example.com'], 'http(s)'],
        [['--evidence', evidencePath, '--model-endpoint', 'ftp://models.example.com/v1'], 'http(s)'],
      ] as const) {
        const result = await runScript(['--base-url', runtime.url, ...args]);

        expect(result.code, args.join(' ')).toBe(2);
        expect(result.err, args.join(' ')).toContain(reason);
      }

      expect(runtime.requests).toEqual([]);
      expect(existsSync(evidencePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
    }
  });

  it('refuses a Decision that cannot account for the endpoint the record names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const cases = [
        [without(DECISION, 'model'), /names no model/],
        [{ ...DECISION, fallback_used: true }, /fell back/],
        [{ ...DECISION, status: 'failed' }, /does not describe a successful run/],
        [{ ...DECISION, run_id: `run_${'Z'.repeat(26)}` }, /not the Run/],
      ] as const;

      for (const [decision, reason] of cases) {
        const runtime = await startStub(healthyRoutes());
        const contextService = await startStub(healthyRoutes({ 'GET /v1/provenance/': () => provenance(decision) }));
        const evidencePath = join(dir, 'evidence.json');
        try {
          const result = await runScript(withEvidence(runtime, contextService, evidencePath));

          expect(result.code, JSON.stringify(decision)).toBe(1);
          const summary = JSON.parse(result.out) as { errors: Array<{ step: string; message: string }> };
          expect(summary.errors[0]?.step).toBe('provenance');
          expect(summary.errors[0]?.message).toMatch(reason);
          // Evidence is written only for a whole, true record: a failed gate leaves none.
          expect(existsSync(evidencePath), JSON.stringify(decision)).toBe(false);
        } finally {
          await runtime.close();
          await contextService.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('leaves no evidence when a step before the Run fails', async () => {
    const runtime = await startStub(
      healthyRoutes({
        'GET /readyz': () => ({ status: 503, body: { status: 'not_ready', reasons: ['handshake_failed'] } }),
      }),
    );
    const contextService = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'evidence.json');
      const result = await runScript(withEvidence(runtime, contextService, evidencePath));

      expect(result.code).toBe(1);
      expect(existsSync(evidencePath)).toBe(false);
      expect(runtime.requests.some((request) => request.method === 'POST')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
      await contextService.close();
    }
  });

  it('reads the endpoint and the evidence path from the environment like every other input', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(healthyRoutes());
    const dir = mkdtempSync(join(tmpdir(), 'fde-smoke-evidence-'));
    try {
      const evidencePath = join(dir, 'evidence.json');
      const result = await runScript([], {
        FDE_SMOKE_BASE_URL: runtime.url,
        FDE_SMOKE_CONTEXT_SERVICE_URL: contextService.url,
        FDE_SMOKE_TOKEN: TOKEN,
        FDE_SMOKE_AUDIT_TOKEN: AUDIT_TOKEN,
        FDE_SMOKE_MODEL_ENDPOINT: MODEL_ENDPOINT,
        FDE_SMOKE_EVIDENCE: evidencePath,
      });

      expect(result.code, result.err).toBe(0);
      expect(existsSync(evidencePath)).toBe(true);
      expect(result.out).toContain(`evidence: ${evidencePath}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await runtime.close();
      await contextService.close();
    }
  });

  it('refuses a provenance document that describes a different Run, evidence or not', async () => {
    const runtime = await startStub(healthyRoutes());
    const contextService = await startStub(
      healthyRoutes({ 'GET /v1/provenance/': () => provenance({ ...DECISION, run_id: `run_${'Z'.repeat(26)}` }) }),
    );
    try {
      const result = await runScript([
        '--base-url',
        runtime.url,
        '--context-service-url',
        contextService.url,
        '--token',
        TOKEN,
        '--json',
      ]);

      expect(result.code).toBe(1);
      const summary = JSON.parse(result.out) as { errors: Array<{ step: string; message: string }> };
      expect(summary.errors[0]?.step).toBe('provenance');
      expect(summary.errors[0]?.message).toMatch(/not the Run/);
    } finally {
      await runtime.close();
      await contextService.close();
    }
  });
});
