// Seam: one read-only Run, end to end, through the generated app as a process.
//
// #42's claim is the §11.1 sequence and nothing smaller: `POST /v1/runs` mints a Run
// and an ExecutionContext, the context step retrieves through context-service, the
// agent step calls the pinned model, and the Run terminates with a `phase=run`
// Decision that names the snapshots it used, the answer digest, and the model and
// prompt that produced it. The app is started the way the bundle starts it
// (`runtime-migrate`, then `src/index.ts`) and driven over HTTP; context-service and
// the model are the two stubs, because those are the two things a deployment
// supplies and CI replaces with a deterministic one.
//
// What the stubs assert is the part this suite owns: the token each call carries is a
// real ExecutionContext for the Run (tenant, `run_id`, trace, scopes), the retrieval's
// `trace_id` is the Run's trace, and the Decision the app writes is the contract's —
// with no backend-internal id, and with the actor the token asserts. The wire truth of
// that Decision is the real context-service's job, and the bundle smoke (`pnpm
// test:compose`) is where it is checked.
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MaterializedTree } from './support/generated-app.js';
import { materialize } from './support/generated-app.js';
import { packageRoot } from './support/repo.js';

interface Recorded {
  method: string;
  path: string;
  authorization: string;
  traceparent: string;
  idempotencyKey?: string;
  body?: Record<string, any>;
}

interface Stub {
  url: string;
  requests: Recorded[];
  stop(): Promise<void>;
}

/** The token's claims, decoded: the stub checks the identity the app asserts. */
interface Claims {
  iss: string;
  sub: string;
  actor: { type: string; id: string; display?: string };
  tenant_id: string;
  run_id: string;
  trace_id: string;
  scopes: string[];
  roles: string[];
}

const claimsOf = (authorization: string): Claims => {
  const token = authorization.replace(/^Bearer /, '');
  const [, payload] = token.split('.');
  return JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as Claims;
};

const bodyOf = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

const json = (response: import('node:http').ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

/** context-service of this release, as far as the startup handshake can tell (§9.1). */
const CONTEXT_SERVICE_INFO = {
  contract_version: '1.4.0',
  service: 'context-service',
  service_version: '0.1.0',
  graph_schema_version: '1',
  audit_schema_version: '1',
  backend: { graph: 'embedded', audit: 'sqlite' },
  capabilities: ['shared-graph'],
  limits: { max_nodes: 10_000, max_edges: 50_000, max_request_timeout_ms: 30_000, max_run_deadline_ms: 1_800_000 },
  components: [{ name: 'context-service', version: '0.1.0', contract_version: '1.4.0', status: 'ready' }],
  started_at: '2026-11-15T09:00:00.000Z',
};

const CLAIM = {
  entity_id: 'fde:acme:claim:C-1001',
  type: 'Claim',
  content: 'Claim C-#### for 1,200 EUR',
  score: 0.94,
  source_ref: 'claims-db://public.claims/C-1001',
  version: '3',
  classification: 'public',
};
const POLICY = {
  entity_id: 'fde:acme:policy:P-2001',
  type: 'Policy',
  content: 'Collision cover applies up to 5,000 EUR.',
  score: 0.81,
  source_ref: 'claims-db://public.policies/P-2001',
  version: '1',
  classification: 'internal',
};

const RETRIEVAL_ID = 'ret_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SNAPSHOT_DIGEST = `sha256:${'a'.repeat(64)}`;
/** `context.retrieve` answers with a trace of its own; it must be the Run's (§6.1). */
let retrieveTraceId = '';

let decisionsFail = false;

const startContextService = async (): Promise<Stub> => {
  const requests: Recorded[] = [];
  const server: Server = createServer(async (request, response) => {
    const path = request.url ?? '/';
    const text = await bodyOf(request);
    const recorded: Recorded = {
      method: request.method ?? 'GET',
      path,
      authorization: String(request.headers['authorization'] ?? ''),
      traceparent: String(request.headers['traceparent'] ?? ''),
      ...(request.headers['idempotency-key'] === undefined
        ? {}
        : { idempotencyKey: String(request.headers['idempotency-key']) }),
      ...(text === '' ? {} : { body: JSON.parse(text) as Record<string, any> }),
    };
    requests.push(recorded);

    if (path === '/v1/runtime-info') return json(response, 200, CONTEXT_SERVICE_INFO);

    if (path === '/v1/context/retrieve') {
      const claims = claimsOf(recorded.authorization);
      retrieveTraceId = claims.trace_id;
      // The retrieval's query is the only thing the Run input reaches before the model,
      // so the special cases ride it: an item whose content says "slow" makes the model
      // stub hold the call open long enough for the client to cancel it, and one that
      // says "exhaust" makes it spend its whole output budget on reasoning (#44).
      const query = String(recorded.body?.['query'] ?? '');
      const slow = query.includes('slow');
      const exhaust = query.includes('exhaust');
      // A dependency that stays down past the client's retries: the step fails with
      // the contract's own `unavailable`, which the Run has to carry through intact.
      if (query.includes('outage')) {
        return json(response, 503, {
          error: { code: 'unavailable', message: 'the graph is reloading', retryable: true, trace_id: claims.trace_id },
        });
      }
      return json(response, 200, {
        retrieval_id: RETRIEVAL_ID,
        items: slow
          ? [{ ...CLAIM, content: 'slow-path claim C-#### for 1,200 EUR' }, POLICY]
          : exhaust
            ? [{ ...CLAIM, content: 'budget-exhausting claim C-#### for 1,200 EUR' }, POLICY]
            : [CLAIM, POLICY],
        degraded: false,
        trace_id: claims.trace_id,
        snapshot_digest: SNAPSHOT_DIGEST,
        budget_used: { nodes: 2, tokens: 40, hops: 1 },
      });
    }

    if (path === '/v1/decisions') {
      if (decisionsFail) {
        return json(response, 500, {
          error: { code: 'internal', message: 'the audit store is unavailable', retryable: false, trace_id: retrieveTraceId },
        });
      }
      const decision = recorded.body ?? {};
      return json(response, 201, {
        decision_id: decision['decision_id'],
        provenance_id: 'prov_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        trace_id: retrieveTraceId,
        created_at: '2026-11-15T09:00:01.000Z',
        idempotent_replay: false,
      });
    }

    return json(response, 404, { error: { code: 'not_found', message: `${path} is not a route`, retryable: false } });
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

/**
 * The deterministic model endpoint (#42, ADR-0003): an OpenAI-compatible chat
 * completion whose answer is derived from the evidence the prompt carried, so the
 * citation the Run returns proves the retrieval reached the model.
 *
 * Deliberately not shared with `@fde/deploy`'s smoke stub: two suites, two claims —
 * this one holds a call open by inspecting the prompt it was sent, the bundle smoke
 * holds one by a switch the test flips — and a test helper imported across packages
 * couples their release. The fixtures in this package take the same line already.
 */
const startModel = async (): Promise<Stub & { aborted: number }> => {
  const requests: Recorded[] = [];
  let aborted = 0;

  const server: Server = createServer(async (request, response) => {
    const text = await bodyOf(request);
    const body = JSON.parse(text) as {
      // A string, or content parts once structured output is injected into the
      // prompt (`jsonPromptInjection: 'auto'`, #43) rather than a strict response_format.
      messages?: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
      response_format?: { type?: string; json_schema?: { schema?: unknown } };
    };
    requests.push({
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      authorization: String(request.headers['authorization'] ?? ''),
      traceparent: String(request.headers['traceparent'] ?? ''),
      body: body as unknown as Record<string, any>,
    });

    const userContent = body.messages?.find((message) => message.role === 'user')?.content;
    const prompt =
      typeof userContent === 'string'
        ? userContent
        : (userContent ?? []).map((part) => part.text ?? '').join('\n');
    const cited = /(\S+) \[(\S+)@([^\]]+)\]/.exec(prompt);
    const answer = {
      claimId: 'C-1001',
      amount: 1200,
      outcome: 'approve',
      rationale: cited === null ? 'no context was retrieved' : `approved on the strength of ${cited[1]}`,
      // The mock cites whatever the prompt's first evidence line carried: a citation
      // the Run can only produce if the retrieval made it into the prompt.
      citedSources: cited === null ? [] : [`${cited[2]}@${cited[3]}`],
    };

    // The cancel case needs a call still in flight when the client cancels. Keyed on
    // the Run input, so the choice is the test's, not a timer's.
    if (prompt.includes('slow')) {
      // `response` close is the event that fires when the caller aborts: the request
      // stream is already drained by the time the handler gets here, so its own
      // `close` fired before this listener existed.
      response.on('close', () => {
        if (!response.writableEnded) aborted += 1;
      });
      return;
    }

    // The #44 wire, as a reasoning model serves it when the Profile's output budget
    // is too small for the prompt: every `max_tokens` goes to `reasoning_content`,
    // `content` comes back empty and the completion ends with `finish_reason=length`.
    if (prompt.includes('exhaust')) {
      json(response, 200, {
        id: 'chatcmpl-exhausted',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-5.1',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '', reasoning_content: 'The claim is for 1,200 EUR, and the policy says' },
            finish_reason: 'length',
          },
        ],
        usage: {
          prompt_tokens: 64,
          completion_tokens: 2000,
          total_tokens: 2064,
          completion_tokens_details: { reasoning_tokens: 2000 },
        },
      });
      return;
    }

    json(response, 200, {
      id: 'chatcmpl-fixed',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-5.1',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    get aborted() {
      return aborted;
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const DEPLOYMENT_ID = 'dep_01ARZ3NDEKTSV4RRFFQ69G5FAV';

const identityEnv = (): Record<string, string> => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  return {
    FDE_DEPLOYMENT_ID: DEPLOYMENT_ID,
    FDE_IDENTITY_CONFIG_JSON: JSON.stringify({
      apiVersion: 'fde.dev/v0',
      kind: 'IdentityProfile',
      metadata: { customer: 'acme', environment: 'acme-prod' },
      spec: {
        source: 'static',
        defaultSubject: 'adjuster-1',
        subjects: [{ subject: 'adjuster-1', display: 'Ada Adjuster', platformRoles: ['end_user'], businessRoles: ['claims-adjuster'] }],
      },
    }),
    FDE_SIGNING_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
};

/** Async: the app under test runs in this process, so a blocking spawn would deadlock it. */
const run = promisify(execFile);

let tree: MaterializedTree;
let contextService: Stub;
let model: Stub & { aborted: number };
let appUrl: string;
let stopApp: () => Promise<void>;

const migrate = async (): Promise<string> => {
  const dbPath = join(tree.root, 'state/mastra.db');
  mkdirSync(join(tree.root, 'state'), { recursive: true });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/migrate.ts'], {
    cwd: tree.root,
    env: { ...process.env, FDE_STATE_STORE_PATH: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  expect(code, 'runtime-migrate must exit 0').toBe(0);
  return dbPath;
};

const boot = async (dbPath: string): Promise<{ url: string; stop: () => Promise<void> }> => {
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/index.ts'], {
    cwd: tree.root,
    env: {
      ...process.env,
      FDE_STATE_STORE_PATH: dbPath,
      FDE_PORT: '0',
      FDE_CONTEXT_SERVICE_URL: contextService.url,
      // What a deployment supplies and CI replaces with a deterministic endpoint.
      FDE_MODEL_BASE_URL: model.url,
      FDE_MODEL_API_KEY: 'ci-model-key',
      ...identityEnv(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the app did not start listening:\n${output}`)), 30_000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = /listening on :(\d+)/.exec(output);
      if (match?.[1] === undefined) return;
      clearTimeout(timer);
      resolve(Number(match[1]));
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the app exited with ${code}:\n${output}`));
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.on('exit', () => resolve());
      });
    },
  };
};

beforeAll(async () => {
  tree = materialize(undefined, { location: 'tmp' });
  symlinkSync(join(packageRoot, 'node_modules'), join(tree.root, 'node_modules'), 'dir');
  contextService = await startContextService();
  model = await startModel();
  const dbPath = await migrate();
  const app = await boot(dbPath);
  appUrl = app.url;
  stopApp = app.stop;
}, 180_000);

afterAll(async () => {
  await stopApp?.();
  await contextService?.stop();
  await model?.stop();
  tree?.cleanup();
});

const key = (label: string): string => `e2e-${label}-${crypto.randomUUID()}`;

const createRun = async (input: Record<string, unknown>, label: string) => {
  const response = await fetch(`${appUrl}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': key(label), traceparent: `00-${'b'.repeat(32)}-${'c'.repeat(16)}-01` },
    body: JSON.stringify({ capability_id: 'document-triage', input }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

interface RunStatus {
  run_id: string;
  trace_id: string;
  status: string;
  output?: Record<string, any>;
  error?: { code: string; message: string; retryable?: boolean; details?: Record<string, any> };
  decisions?: string[];
}

const waitFor = async (runId: string, predicate: (status: RunStatus) => boolean, timeoutMs = 30_000): Promise<RunStatus> => {
  const deadline = Date.now() + timeoutMs;
  let status: RunStatus = { run_id: runId, trace_id: '', status: 'unknown' };
  while (Date.now() < deadline) {
    status = (await (await fetch(`${appUrl}/v1/runs/${runId}`)).json()) as RunStatus;
    if (predicate(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`run ${runId} never settled: ${JSON.stringify(status)}`);
};

const decisionsWritten = (): Record<string, any>[] =>
  contextService.requests.flatMap((request) => (request.path === '/v1/decisions' && request.body !== undefined ? [request.body] : []));

interface StreamEvent {
  id: string;
  type: string;
  data: Record<string, any>;
}

const TERMINAL_EVENTS = ['run.finished', 'run.failed', 'run.cancelled'];

/** The Run's stream from seq 1 to its terminal event, as the contract frames it (§7.5). */
const streamEvents = async (runId: string): Promise<{ status: number; events: StreamEvent[] }> => {
  const response = await fetch(`${appUrl}/v1/runs/${runId}/stream`, { headers: { accept: 'text/event-stream' } });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('the stream has no body');

  const decoder = new TextDecoder();
  let buffer = '';
  const events: StreamEvent[] = [];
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
      events.push({
        id: fields.get('id') ?? '',
        type: fields.get('event') ?? '',
        data: JSON.parse(fields.get('data') ?? '{}') as Record<string, any>,
      });
      if (TERMINAL_EVENTS.includes(events.at(-1)?.type ?? '')) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (TERMINAL_EVENTS.includes(events.at(-1)?.type ?? '')) break;
  }
  return { status: response.status, events };
};

describe('a read-only Run', () => {
  it('retrieves, answers with its citations, and terminates with a phase=run Decision', { timeout: 60_000 }, async () => {
    const created = await createRun({ query: 'claim C-1001' }, 'happy');
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      run_id: expect.stringMatching(/^run_[0-9A-HJKMNP-TV-Z]{26}$/),
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      status: 'queued',
      stream_url: `/v1/runs/${created.body['run_id']}/stream`,
    });

    const status = await waitFor(created.body['run_id'] as string, (current) => current.status === 'succeeded' || current.status === 'failed');
    expect(status.status, JSON.stringify(status.error)).toBe('succeeded');

    // The answer is the Agent's structured output plus the citations resolved against
    // what the Run retrieved: entity, version and source, not the model's free text.
    expect(status.output).toMatchObject({
      claimId: 'C-1001',
      outcome: 'approve',
      citations: [
        { entity_id: CLAIM.entity_id, version: CLAIM.version, source_ref: CLAIM.source_ref, retrieval_id: RETRIEVAL_ID },
      ],
    });

    const [decisionId] = status.decisions ?? [];
    expect(decisionId).toMatch(/^dec_[0-9A-HJKMNP-TV-Z]{26}$/);

    // The Decision the app wrote: the §8 payload, with no backend internals and the
    // actor, tenant and trace the Run's own token asserts.
    const decision = decisionsWritten().find((entry) => entry['decision_id'] === decisionId);
    expect(decision, 'the Run must have written its summary Decision').toBeDefined();
    expect(decision).toMatchObject({
      decision_type: 'runtime',
      phase: 'run',
      status: 'succeeded',
      run_id: created.body['run_id'],
      tenant_id: 'acme',
      capability_id: 'document-triage',
      actor: { type: 'user', id: 'adjuster-1', display: 'Ada Adjuster' },
      trace_id: created.body['trace_id'],
      model: { provider: 'azure-openai', model: 'gpt-5.1', version: '2026-10-01' },
      fallback_used: false,
      prompt_version: expect.stringMatching(/^triage-agent@sha256:[0-9a-f]{64}$/),
      classification: 'internal',
    });
    expect(decision?.['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decision?.['input_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    // A run Decision is a summary, not an action (§6.2).
    expect(decision).not.toHaveProperty('invocation_id');
    expect(decision).not.toHaveProperty('action');

    expect(decision?.['evidence']).toEqual(
      expect.arrayContaining([
        { type: 'retrieval', retrieval_id: RETRIEVAL_ID, snapshot_digest: SNAPSHOT_DIGEST },
        {
          type: 'graph_entity',
          entity_id: CLAIM.entity_id,
          version: CLAIM.version,
          source_ref: CLAIM.source_ref,
          retrieval_id: RETRIEVAL_ID,
        },
        {
          type: 'run_artifact',
          run_id: created.body['run_id'],
          step_id: 'triage',
          path: 'final_answer',
          digest: decision?.['output_digest'],
        },
      ]),
    );

    // A8, on the write path: the Decision travelled under the Run's ExecutionContext.
    const write = contextService.requests.find((request) => request.path === '/v1/decisions');
    const claims = claimsOf(write?.authorization ?? '');
    expect(claims).toMatchObject({ sub: 'adjuster-1', tenant_id: 'acme', run_id: created.body['run_id'], trace_id: created.body['trace_id'] });
    expect(claims.scopes).toEqual(expect.arrayContaining(['context:retrieve', 'decision:write']));
    expect(write?.idempotencyKey).toBe(decisionId);
    // One token per call: the Decision's token is not the retrieval's, because `jti`
    // is a replay guard and the service refuses a spent one.
    const retrieveWrite = contextService.requests.find((request) => request.path === '/v1/context/retrieve');
    expect(write?.authorization).not.toBe(retrieveWrite?.authorization);
    expect(write?.traceparent).toBe(`00-${created.body['trace_id']}-${write?.traceparent.split('-')[2]}-01`);

    // The retrieval carried the same trace, and the model call was the Profile's model.
    const retrieve = contextService.requests.find((request) => request.path === '/v1/context/retrieve');
    expect(retrieve?.body).toMatchObject({ recipe_id: 'claims-context', query: 'claim C-1001' });
    expect(retrieveTraceId).toBe(created.body['trace_id']);
    const completion = model.requests.at(-1);
    expect(completion?.body?.['model']).toBe('gpt-5.1');
    // Structured output degrades to the wire a real endpoint can be assumed to accept
    // (#43): `jsonPromptInjection: 'auto'` puts the pinned schema in the prompt rather
    // than a strict `json_schema` response_format an endpoint may reject outright.
    expect(completion?.body?.['response_format']).toBeUndefined();
    const wirePrompt = JSON.stringify(completion?.body?.['messages']);
    expect(wirePrompt).toContain('Return your response as JSON matching this schema');
    expect(wirePrompt).toContain('citedSources');
    expect(completion?.authorization).toBe('Bearer ci-model-key');
  });

  it('streams the answer and the terminal event the contract declares', { timeout: 60_000 }, async () => {
    const created = await createRun({ query: 'claim C-1002' }, 'stream');
    const runId = created.body['run_id'] as string;

    const { status, events } = await streamEvents(runId);
    expect(status).toBe(200);

    // §11.1's stream for a read-only Run: it starts, the Agent's answer arrives as
    // text (§7.5) rather than only in the final status, and the terminal event closes
    // it. The read-only path calls no Tool — the context step is the recipe call.
    expect(events.map((event) => event.type)).toEqual(['run.started', 'text.delta', 'text.done', 'run.finished']);
    expect(events.map((event) => event.data['seq'])).toEqual([1, 2, 3, 4]);
    for (const event of events) {
      expect(event.data['run_id']).toBe(runId);
      expect(event.data['trace_id']).toBe(created.body['trace_id']);
      expect(event.id).toBe(String(event.data['seq']));
    }
    const finished = events.at(-1);
    expect(finished?.data['payload']).toMatchObject({ status: 'succeeded', decisions: [expect.stringMatching(/^dec_/)] });
    expect((finished?.data['payload'] as Record<string, any>)['output']).toMatchObject({ outcome: 'approve' });
  });

  it('writes a cancelled Run’s Decision, and reports the cancellation instead of a failure', { timeout: 60_000 }, async () => {
    const created = await createRun({ query: 'slow: claim C-1003' }, 'cancel');
    const runId = created.body['run_id'] as string;

    // Wait until the model call is actually in flight: cancelling before the workflow
    // starts would test the queue, not the propagation.
    const deadline = Date.now() + 20_000;
    const prompt = (): string => JSON.stringify(model.requests.at(-1)?.body?.['messages'] ?? '');
    while (!prompt().includes('slow')) {
      if (Date.now() > deadline) throw new Error('the Run never reached the model');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const cancelled = await fetch(`${appUrl}/v1/runs/${runId}/cancel`, { method: 'POST' });
    expect(cancelled.status).toBe(202);

    const status = await waitFor(runId, (current) => (current.decisions ?? []).length > 0 || current.status === 'failed');
    expect(status.status).toBe('cancelled');

    // C12: the Run ended as a cancellation, its evidence still landed, and the model
    // call it was waiting on was aborted rather than left to finish.
    const decision = decisionsWritten().find((entry) => entry['run_id'] === runId);
    expect(decision).toMatchObject({ phase: 'run', status: 'cancelled', run_id: runId });
    expect(decision).not.toHaveProperty('output_digest');
    await waitFor(runId, (current) => (current.decisions ?? []).length > 0);
    expect(model.aborted).toBeGreaterThan(0);

    // The completed Run above kept its Decision: cancelling one Run does not disturb
    // another's audit record.
    expect(decisionsWritten().some((entry) => entry['status'] === 'succeeded')).toBe(true);
  });

  it('answers an un-audited read-only Run, marked audit_incomplete rather than silently unrecorded', { timeout: 60_000 }, async () => {
    decisionsFail = true;
    try {
      const created = await createRun({ query: 'claim C-1004' }, 'unaudited');
      const status = await waitFor(created.body['run_id'] as string, (current) => current.status !== 'queued' && current.status !== 'running');

      // §7.3: a read-only Run may return its answer when the audit write fails, but it
      // must not claim it was audited.
      expect(status.status).toBe('succeeded');
      expect(status.output).toMatchObject({ outcome: 'approve', audit_incomplete: true });
      expect(status.decisions ?? []).toEqual([]);
    } finally {
      decisionsFail = false;
    }
  });

  it('fails the Run, and records status=failed, when the model spends its output budget without answering (#44)', { timeout: 60_000 }, async () => {
    const created = await createRun({ query: 'exhaust: claim C-1005' }, 'exhausted');
    const runId = created.body['run_id'] as string;

    const status = await waitFor(runId, (current) => current.status === 'succeeded' || current.status === 'failed');
    // Fail closed: a model that returned no answer is a failed Run. Recording the
    // degenerate `{citations: []}` as `succeeded` would put an `output_digest` in the
    // audit trail that points at no model's judgment — the record a Decision exists
    // to prevent.
    expect(status.status, JSON.stringify(status.output)).toBe('failed');
    expect(status.output).toBeUndefined();
    expect(status.error).toMatchObject({ code: 'internal', retryable: false, trace_id: created.body['trace_id'] });
    // The wire facts an operator needs to tell a budget problem from a broken endpoint,
    // in the message for a human and in `details` for a program.
    expect(status.error?.message).toContain('finish_reason=length');
    expect(status.error?.message).toContain('completion_tokens=2000');
    expect(status.error?.message).toContain('reasoning_tokens=2000');
    expect(status.error?.message).toContain('maxOutputTokens=2000');
    expect(status.error?.details).toMatchObject({
      reason: 'model_output_truncated',
      finish_reason: 'length',
      max_output_tokens: 2000,
      output_tokens: 2000,
      reasoning_tokens: 2000,
    });
    const completion = model.requests.find((request) => JSON.stringify(request.body?.['messages'] ?? '').includes('exhaust'));
    expect(completion?.body?.['max_tokens']).toBe(2000);

    // The Decision names the failure and the context it retrieved; it claims no
    // answer, no model and no artifact, because none produced one.
    const decision = decisionsWritten().find((entry) => entry['run_id'] === runId);
    expect(decision, 'the Run must have written its summary Decision').toBeDefined();
    expect(decision).toMatchObject({ decision_type: 'runtime', phase: 'run', status: 'failed', run_id: runId, capability_id: 'document-triage' });
    expect(decision?.['rationale']).toContain('finish_reason=length');
    expect(decision).not.toHaveProperty('model');
    expect(decision).not.toHaveProperty('fallback_used');
    expect(decision).not.toHaveProperty('prompt_version');
    expect(decision?.['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(decision?.['evidence']).toEqual([{ type: 'retrieval', retrieval_id: RETRIEVAL_ID, snapshot_digest: SNAPSHOT_DIGEST }]);

    // The stream presents the failure, never an empty answer: no `text.done` carrying
    // `text: ""` as if the Agent had replied.
    const { events } = await streamEvents(runId);
    expect(events.map((event) => event.type)).toEqual(['run.started', 'run.failed']);
    expect(events.at(-1)?.data['payload']).toMatchObject({ error: { code: 'internal', retryable: false, details: { reason: 'model_output_truncated' } } });
    expect((events.at(-1)?.data['payload'] as Record<string, any>)['error']['message']).toContain('finish_reason=length');
  });

  it('carries a step’s classified failure through to the Run and its Decision with the contract code it threw', { timeout: 60_000 }, async () => {
    const created = await createRun({ query: 'outage: claim C-1006' }, 'outage');
    const runId = created.body['run_id'] as string;

    const status = await waitFor(runId, (current) => current.status === 'succeeded' || current.status === 'failed');
    // §7.1: the client retried the retryable 503 (three attempts in all) before the
    // step failed; §3.4: what the client then reads is the dependency's own code,
    // not a generic `internal` — a step's error reaches the Run service as Mastra
    // serialized it, and its code and details survive that.
    expect(status.status).toBe('failed');
    expect(status.error).toMatchObject({ code: 'unavailable', retryable: true, message: 'the graph is reloading', trace_id: created.body['trace_id'] });
    expect(contextService.requests.filter((request) => request.path === '/v1/context/retrieve' && String(request.body?.['query'] ?? '').includes('outage'))).toHaveLength(3);

    const decision = decisionsWritten().find((entry) => entry['run_id'] === runId);
    expect(decision).toMatchObject({ phase: 'run', status: 'failed', run_id: runId });
    expect(decision?.['rationale']).toBe(`Run ${runId} failed: unavailable: the graph is reloading`);
    // Nothing was retrieved, so the Decision claims no evidence and no artifact.
    expect(decision).not.toHaveProperty('evidence');
    expect(decision?.['output_digest']).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('passes the bundle’s own A2 and A5 contract tests against this app', { timeout: 120_000 }, async () => {
    // The emitted artifact, not a re-implementation: A2/A5 are the Run API's parity
    // and envelope claims, and they run the way a customer's runner would run them.
    const script = join(tree.bundle, 'contract-tests/run-api-smoke.mjs');
    for (const caseId of ['A2', 'A5']) {
      const { stdout } = await run(process.execPath, [script, '--case', caseId, '--base-url', appUrl]);
      expect(stdout).toContain(`${caseId}: ok`);
    }
  });
});
