/**
 * The dev deployment, as one long-lived process.
 *
 * Provisions the reference bundle the way `packages/deploy/test/compose.smoke.test.ts`
 * does — `fde build` for the Acme claims-triage spec, `fde install keys`, the Identity
 * Profile converted to JSON — then boots the chain the rendered Compose file states
 * (migrate → context-service → ingest → runtime-migrate → mastra-app) through
 * @fde/deploy's runner, and stays alive to own the child processes. `scripts/dev.sh`
 * manages this process; SIGTERM stops the deployment the way the smoke's afterAll does.
 *
 * State lives under `<root>/.dev/` so a restart keeps the bundle, the issuer keys and
 * the data volumes (ingest resumes incrementally). `--rebuild` re-renders the bundle;
 * `scripts/dev.sh start --fresh` wipes the whole directory instead.
 *
 * The model endpoint is the one value a host must supply: FDE_MODEL_BASE_URL /
 * FDE_MODEL_API_KEY in the environment are used as-is; without them a deterministic
 * OpenAI-compatible stand-in (the same shape as the smoke's mock-model) answers on a
 * loopback port, so a Run works without calling a vendor. The stand-in is a third
 * copy of that mock on purpose: a .mjs script cannot import the TS helper, and the
 * smoke's own header already bars sharing it across packages.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { startDeployment } from '../dist/index.js';

const root = resolve(import.meta.dirname, '../../..');
const DEPLOYMENT_ID = 'dep_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SOLUTION_ID = 'claims-triage';

const rebuild = process.argv.includes('--rebuild');
const stateFlag = process.argv.indexOf('--state');
const stateDir = stateFlag >= 0 ? resolve(process.argv[stateFlag + 1]) : join(root, '.dev');
const bundleDir = join(stateDir, 'bundle');
const keysDir = join(stateDir, 'keys');
const deploymentDir = join(stateDir, 'deployment');

const log = (message) => console.log(`[dev] ${message}`);

/** A CLI invocation that reports the command's own output on failure. */
function fde(args) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [join(root, 'packages/cli/dist/main.js'), ...args],
      { cwd: root, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          rejectPromise(new Error(`fde ${args.join(' ')} failed\n${stdout}${stderr}`));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
  });
}

/** The evidence line the app's prompt template renders: `entity_id [source_ref@version]: content`. */
const EVIDENCE = /(\S+) \[(\S+)@([^\]]+)\]: /;

/** A deterministic OpenAI-compatible chat completion: the answer cites the prompt's first evidence line. */
async function startMockModel() {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // An unparseable body still gets a well-formed completion, like the smoke's endpoint.
      }
      const userContent = (body.messages ?? []).find((message) => message.role === 'user')?.content;
      // A string, or content parts once structured output is injected into the prompt.
      const prompt =
        typeof userContent === 'string' ? userContent : (userContent ?? []).map((part) => part.text ?? '').join('\n');
      const cited = EVIDENCE.exec(prompt);
      const answer = {
        claimId: 'C-1001',
        amount: 1200,
        outcome: 'approve',
        rationale: cited === null ? 'no context was retrieved' : `approved on the strength of ${cited[1]}`,
        citedSources: cited === null ? [] : [`${cited[2]}@${cited[3]}`],
      };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-deterministic',
          object: 'chat.completion',
          created: 1,
          model: body.model ?? 'gpt-5.1',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
        }),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolvePromise) => server.once('listening', resolvePromise));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the mock model did not bind a port');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    stop: () =>
      new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections();
      }),
  };
}

async function main() {
  mkdirSync(deploymentDir, { recursive: true });

  if (rebuild || !existsSync(join(bundleDir, 'deploy/compose.yaml'))) {
    if (rebuild) rmSync(bundleDir, { recursive: true, force: true });
    log('building the reference bundle (fde build)…');
    await fde([
      'build',
      '--spec', join(root, 'examples/spec/acme/claims-triage'),
      '--out', bundleDir,
      '--target', 'compose',
      '--environment', 'acme-prod',
      '--deployment', DEPLOYMENT_ID,
      '--workspace', join(root, 'examples/spec/acme'),
    ]);
  }

  // Idempotent: the pairs are generated only because they are absent.
  await fde(['install', 'keys', '--bundle', bundleDir, '--out', keysDir]);

  // The app carries no YAML parser, so the mounted Identity Profile arrives as JSON.
  const identityPath = join(stateDir, 'identity-profile.json');
  writeFileSync(identityPath, JSON.stringify(parseYaml(readFileSync(join(root, 'examples/identity/acme/acme-prod.yaml'), 'utf8'))));

  let modelBaseUrl = process.env.FDE_MODEL_BASE_URL;
  const modelApiKey = process.env.FDE_MODEL_API_KEY ?? 'dev-model-key';
  let model = undefined;
  if (modelBaseUrl === undefined) {
    model = await startMockModel();
    modelBaseUrl = model.url;
    log(`no FDE_MODEL_BASE_URL set — the deterministic model stand-in answers at ${modelBaseUrl}`);
  } else {
    log(`model endpoint: ${modelBaseUrl}`);
  }

  const venvPython = join(root, 'services/context-service/.venv/bin/python');
  const python = existsSync(venvPython) ? venvPython : 'python3';

  const deployment = startDeployment({
    bundleDir,
    env: {
      FDE_DEPLOYMENT_ID: DEPLOYMENT_ID,
      FDE_SOLUTION_ID: SOLUTION_ID,
      EXECUTION_CONTEXT_PUBLIC_KEY: readFileSync(join(keysDir, 'execution-context-public-key.pem'), 'utf8'),
      FDE_JOBS_PUBLIC_KEY: readFileSync(join(keysDir, 'fde-jobs-public-key.pem'), 'utf8'),
      EXECUTION_CONTEXT_SIGNING_KEY_FILE: join(keysDir, 'execution-context-signing-key.pem'),
      FDE_JOBS_SIGNING_KEY_FILE: join(keysDir, 'fde-jobs-signing-key.pem'),
      IDENTITY_PROFILE_FILE: identityPath,
    },
    sources: { 'context-service': join(root, 'services/context-service') },
    moduleSources: { 'mastra-app': join(root, 'packages/runtime-generator-mastra/node_modules') },
    python,
    envOverrides: {
      'mastra-app': {
        FDE_CONTEXT_SERVICE_URL: 'http://127.0.0.1:8011',
        FDE_MODEL_BASE_URL: modelBaseUrl,
        FDE_MODEL_API_KEY: modelApiKey,
      },
    },
    workDir: deploymentDir,
    readinessTimeoutMs: 120_000,
  });

  let stopping = false;
  const shutdown = async (reason, code) => {
    if (stopping) return;
    stopping = true;
    log(`${reason} — stopping the deployment…`);
    await deployment.stop().catch(() => {});
    if (model !== undefined) await model.stop().catch(() => {});
    process.exit(code);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('SIGINT', () => void shutdown('SIGINT', 0));

  for (const service of deployment.plan.order) {
    log(`starting ${service}…`);
    try {
      await deployment.start(service);
      await deployment.wait(service);
    } catch (error) {
      console.error(`[dev] ${service} failed: ${error.message}`);
      console.error(`[dev] ${service} output:\n${deployment.output(service)}`);
      await shutdown('startup failure', 1);
    }
  }

  log('the deployment is up:');
  log(`  mastra-app      http://127.0.0.1:4111  (Run API: POST /v1/runs, SSE /v1/runs/{id}/stream)`);
  log(`  context-service http://127.0.0.1:8011  (Context API, /readyz)`);
}

main().catch((error) => {
  console.error(`[dev] ${error.message}`);
  process.exit(1);
});
