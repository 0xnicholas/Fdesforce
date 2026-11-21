# `@fde/deploy` — the single-node deployment, executed

`@fde/bundle` renders `deploy/compose.yaml`. This package reads that file back and
runs the deployment it describes, as processes on one host, so the startup order,
the readiness semantics, the `runtime-info` handshake and a whole read-only Run can
be asserted against a real bundle without a container runtime (#41, #42).

```text
deploy/compose.yaml ──readComposeManifest──→ ComposeDeployment ──planDeployment──→ DeploymentPlan
                                                    │
                                                    └──startDeployment──→ RunningDeployment
                                                                              start / wait / url / stop
```

```text
src/
  compose.ts      the rendered manifest → services, commands, env, mounts, secrets, ports, edges
  plan.ts         depends_on → the startup order (Kahn, manifest order among equals)
  deployment.ts   the executor: stage image sources, spawn, probe readiness, stop
```

`src/` depends on `@fde/spec` (to read the bundled topology's readiness probes) and
`yaml`; it never imports generator code, and it never imports `@fde/bundle` — the
manifest it reads is the renderer's output, not its API. The tests render a manifest
with `@fde/bundle` and drive the CLI with `@fde/cli`, both as devDependencies.

## What it is, and what it is not

It is the **deployment seam's executor**: the thing that makes "a fresh machine
comes up green" checkable in CI. It reads the same manifest `docker compose up`
reads, and every command, environment value, mount, secret and startup edge comes
from that file — the runner invents none of them. A bundle that composes wrong fails
here too. The only values it adds are process hygiene for a process on this host
(`PATH`, `HOME`, `TMPDIR`) and an optional documented override for the one thing a
manifest cannot state (see `envOverrides`).

It is **not** a container runtime, and it does not pretend to be one:

| A container runtime does | This runner does |
| --- | --- |
| builds an image from a `build:` context | stages the source tree the image would copy (from the bundle, or from the platform's delivery for `context-service`), borrowing a pinned `node_modules` instead of `npm install` |
| starts the image's `ENTRYPOINT`/`CMD` | runs the manifest's `command`, which both fragments now declare |
| creates named volumes | creates one directory per volume under the data root |
| bind-mounts bundle files | binds the bundle path directly |
| mounts secrets at `/run/secrets/…` | resolves the Compose secret's host file and hands the process that path |
| gives containers DNS names | rewrites `http://<alias>:<port>` to `http://127.0.0.1:<port>` |
| maps container ports to host ports | records the mapping; the process listens on its container port, and the runner's URL is that port |
| runs the image's `python` | `python`/`python3` in a command runs as the configured interpreter (the service's venv) |
| runs `npm install` from `package.json` | borrows a pinned `node_modules` (`moduleSources`); the deployment smoke asserts the app's declared dependencies resolve there at the pinned versions instead |

Everything in the right column is stated in `readComposeManifest` /
`startDeployment`'s options and printed in `packages/deploy/README.md` rather than
discovered at run time.

## Provisioning a deployment

A real `docker compose up` needs four things from outside the bundle, and the smoke
test is the executable recipe for all four:

1. **The issuer keys** — `fde install keys --bundle <dir> --out <keys>` writes the
   two ES256 pairs; the public halves are exported as
   `EXECUTION_CONTEXT_PUBLIC_KEY` / `FDE_JOBS_PUBLIC_KEY`, the private halves are the
   `*_FILE` paths the Compose secrets point at.
2. **The deployment identity** — `FDE_DEPLOYMENT_ID` and `FDE_SOLUTION_ID`.
3. **The Environment's identity source** — the `IdentityProfile`, converted to JSON
   because the app carries no YAML parser:
   `yq -o=json examples/identity/acme/acme-prod.yaml > identity.json`, exported as
   `IDENTITY_PROFILE_FILE`.
4. **The platform's context-service image source** — the bundle carries its runtime
   app, and the platform ships the service (`sources`), until the release chain pins
   image digests (#33).
5. **The model endpoint** — the Model Profile pins *which* model, the deployment says
   *where* it answers: `FDE_MODEL_BASE_URL` (OpenAI-compatible) and
   `FDE_MODEL_API_KEY`, injected into `mastra-app` like any other deployment value.
   CI substitutes a deterministic endpoint (`test/support/mock-model.ts`) through
   `envOverrides`; a customer deployment supplies its own. Without one the app falls
   back to the Profile's `provider/model`, resolved by the provider.

## What it cannot prove

The runner replaces the container runtime, so it cannot be evidence about it:

- **the image build** — `npm install` from `package.json`, the base-image digests,
  the `chown` that makes the state volume writable. The smoke checks the version the
  app declares against the pinned tree it borrows, which catches an unsatisfiable
  `package.json`, not a broken Dockerfile;
- **Compose's own semantics** — interpolation, network isolation, the port map. The
  rendered file's parse-level correctness is `docker compose config`'s job (and
  `fde install verify` re-renders it); what a real daemon does with it is the
  release gate's.

## What it refuses

The runner fails closed on anything it would have to guess:

- a service with a pinned `image:` (there is no registry to pull from) or with
  neither `image` nor `build`;
- a shell-form command, an unknown `depends_on` condition, a mount option other
  than `ro`, a port that is not `ip:host:container`;
- an unbound `${NAME:?}` — the same refusal `docker compose` makes;
- a `start()` whose `depends_on` edge has not been satisfied — the order is checked
  before a process is spawned, not after;
- a build context the bundle does not carry and no source was supplied for.

## Using it

```ts
import { startDeployment } from '@fde/deploy';

const deployment = startDeployment({
  bundleDir: '/path/to/bundle',
  env: { FDE_DEPLOYMENT_ID: 'dep_…', FDE_SOLUTION_ID: 'claims-triage', /* secrets' host paths */ },
  sources: { 'context-service': '/platform/services/context-service' },
  moduleSources: { 'mastra-app': '/pinned/node_modules' },
  python: '/venv/bin/python',
  envOverrides: { 'mastra-app': { FDE_CONTEXT_SERVICE_URL: 'http://127.0.0.1:8011' } },
});

for (const service of deployment.plan.order) {
  await deployment.start(service);
  await deployment.wait(service); // a job: exit 0; a component: /readyz answered 200
}
console.log(deployment.url('mastra-app'));
await deployment.stop();
```

`envOverrides` exists for the two things the manifest cannot state: a container
resolves its peers through the bundle network and a host does not, and a model
endpoint lives on the host's network rather than in a signed artifact. The values are
deployment-run addresses and secrets, not manifest defaults — the smoke uses them for
`FDE_CONTEXT_SERVICE_URL`, `FDE_MODEL_BASE_URL` and `FDE_MODEL_API_KEY`.

## The suite

`test/compose.test.ts` and `test/plan.test.ts` render a manifest with the real
renderer from the vendored platform fragment, then assert the reader's and planner's
view of it. `test/compose.smoke.test.ts` is the tickets' acceptance: the reference
bundle is built, provisioned with `fde install keys`, booted in the order the
manifest states — `migrate → context-service (degraded) → ingest → runtime-migrate →
mastra-app (handshake)` — and then driven end to end:

- one read-only Run: `POST /v1/runs` → the SSE stream to its terminal event → the
  answer with the citations it retrieved → the `phase=run` Decision read back through
  `/v1/provenance/{decision_id}`, with the tenant, actor and trace the Run asserted
  and no backend-internal id (C11/C12/C14, A5, A8);
- a cancelled Run: `run.cancelled`, the model call aborted in flight, and the
  cancelled Run's Decision in the audit store while the completed Run keeps its own;
- the bundle's own A1/A2/A5/A8 contract scripts and its five-step `deploy/smoke.mjs`,
  run with `--model-endpoint`/`--evidence` so the rehearsal also writes and checks the
  record the manual real-model gate keeps ([`docs/real-model-smoke.md`](../../docs/real-model-smoke.md)).

The smoke is its own suite because it needs a Python interpreter with
context-service's dependencies and occupies the deployment's fixed ports:

```bash
pnpm test:compose        # only the deployment smoke
pnpm test                # everything else (excludes *.smoke.test.ts)
```

`scripts/dev-server.mjs` keeps the same deployment running for local development
(driven by the root `pnpm dev`, state in `.dev/`): it provisions the reference
bundle the way the smoke does, boots the chain through `startDeployment`, and stays
alive to own the child processes. It is also how the manual real-model gate gets its
deployment: export `FDE_MODEL_BASE_URL`/`FDE_MODEL_API_KEY` before `pnpm dev start`
and the app talks to the real endpoint instead of the deterministic stand-in
([`docs/real-model-smoke.md`](../../docs/real-model-smoke.md)).
