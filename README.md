# Fdesforce

[English](README.md) | [简体中文](README.zh-CN.md)

**The FDE workbench**: turn a Customer's Solution Spec into a deployable bundle — and keep
the build honest (pinned inputs, fail-closed gates, reproducible digests).

## What it is

Fdesforce is the build-and-delivery workbench for forward-deployed engineering (FDE) and
delivery teams. A Customer's Solution is declared as a **Solution Spec** plus a frozen
**Customer Context Package (CCP)**. The `fde` CLI validates them, locks every build input,
generates the runtime application, and packages everything as a content-addressed
**Bundle**. The Bundle is signed, approved as a **Release**, verified on the customer's
side with `fde install verify`, and deployed inside the customer's own environment.

Four properties run through the whole chain:

- **Pinned inputs.** `solution.lock` records every build input as an exact version plus a
  content digest. `fde build` reads the lock and nothing else: no floating ranges, no network.
- **Fail-closed gates.** The capability, grammar, identity, license and topology gates stop
  a build instead of warning. There is no `--force`.
- **Reproducible digests.** The generator runs twice and a differing byte fails the build;
  the same Spec, lock and toolchain produce the same bundle digest.
- **An auditable runtime.** A Run ends in a `phase=run` Decision written to an append-only,
  hash-chained audit store, and its provenance reads back through the Context API.
  Record-before-act for side-effecting Tools lands in Slice 2.

## How it fits together

```mermaid
flowchart LR
  subgraph WB["Workbench · build time"]
    direction LR
    SPEC["Solution Spec"] --> CLI["fde CLI"]
    CCP["Customer Context Package"] --> CLI
    PLAT[("platform/<br/>vendored artifacts")] --> CLI
    CLI -->|"fde build"| B["Bundle<br/>signed, approved as a Release"]
  end
  subgraph CE["Customer environment · run time"]
    direction LR
    MIG["migrate"] --> CS["context-service"]
    CS --> ING["ingest"] --> RM["runtime-migrate"] --> APP["mastra-app"]
    APP -->|"/v1 REST + ExecutionContext"| CS
    CS --> V[("graph volume<br/>audit volume")]
  end
  B -->|"fde install verify · fde install keys"| MIG
```

The workbench builds, validates, signs and never hosts the runtime. `mastra-app` is the
single entry point a customer application talks to (Run API over HTTPS + SSE); it is the
only component that calls `context-service`, over the `/v1` REST contract with a signed
ES256 `ExecutionContext`. `context-service` owns retrieval, data permissions, the Context
Graph and the audit store. The full component table is in
[`docs/runtime-contract.md`](docs/runtime-contract.md) §2.

## Prerequisites

- Node.js ≥ 22.13.0 and pnpm 10 (`packageManager` pins `pnpm@10.33.2`)
- Python 3.12 with [`uv`](https://docs.astral.sh/uv/), for `services/context-service` —
  needed by `pnpm test:compose` and `pnpm dev start`
- Free ports `4111` (`mastra-app`) and `8011` (`context-service`) for the local deployment

## Quick start

```bash
pnpm install

# the Python side of the deployment (context-service)
cd services/context-service
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e '.[dev]'
cd ../..

pnpm dev start      # build → provision → migrate → context-service → ingest → runtime-migrate → mastra-app
pnpm dev status     # readiness of both services
```

Once it is up:

| Service | Address | Probe |
| --- | --- | --- |
| `mastra-app` | <http://127.0.0.1:4111> | `GET /readyz`; Run API `POST /v1/runs` |
| `context-service` | <http://127.0.0.1:8011> | `GET /readyz` (`degraded` until ingest finishes) |

State (bundle, issuer keys, data volumes, logs) lives in `.dev/`, so a restart keeps the
deployment's data.

| Command | Effect |
| --- | --- |
| `pnpm dev stop` / `pnpm dev restart` | stop / restart the deployment |
| `pnpm dev logs` | follow the supervisor log (`.dev/logs/supervisor.log`) |
| `pnpm dev start --rebuild` | re-render the bundle with `fde build` (after a Spec or contract change) |
| `pnpm dev start --fresh` | wipe `.dev/` first: new bundle, new keys, empty data volumes |

The model endpoint defaults to a deterministic local stand-in. To point the deployment at
a real one, export `FDE_MODEL_BASE_URL` (OpenAI-compatible) and `FDE_MODEL_API_KEY` before
`start`.

## Commands

### Repository

| Command | What it does |
| --- | --- |
| `pnpm install` | install the workspace |
| `pnpm verify` | typecheck + generated-code freshness + tests. This is what CI runs. |
| `pnpm test` | vitest (the `*.smoke.test.ts` files are excluded) |
| `pnpm test:compose` | the deployment smoke (#41): a real bundle booted as processes, then the bundle's own `deploy/smoke.mjs`. Needs the Python interpreter and the two ports above, so it is not part of `pnpm verify`. |
| `pnpm typecheck` | `tsc -b`, then typecheck the tests |
| `pnpm build` | `tsc -b`. The `fde` bin is `packages/cli/dist/main.js`. |
| `pnpm generate` | regenerate `packages/contracts-client/src/generated` from `contracts/` |
| `pnpm generate:check` | fail if the committed generated code is stale |
| `pnpm dev <start\|stop\|restart\|status\|logs>` | the local deployment (see Quick start) |

### The `fde` CLI

Build first (`pnpm build`). Against the Acme reference Spec:

```bash
# the authoring chain
node packages/cli/dist/main.js spec validate --spec examples/spec/acme/claims-triage
node packages/cli/dist/main.js spec lock --check --spec examples/spec/acme/claims-triage --template fde-solution@1.2.0

# the context chain: validate and freeze the Acme Customer Context Package
node packages/cli/dist/main.js context validate --package examples/semantic/acme --workspace examples/spec/acme
node packages/cli/dist/main.js context freeze --package examples/semantic/acme --workspace examples/spec/acme --actor fde://acme/fde-lead
```

| Command group | Purpose |
| --- | --- |
| `fde spec init \| validate \| lock [--check]` | materialize a Solution from a Template, validate Spec + lock in one pass, pin every build input |
| `fde context init \| validate \| freeze \| ingest` | the Customer Context Package chain, ending in a frozen, content-addressed revision and an ingest job |
| `fde build` | the locked inputs → generated app, composed topology, Compose file, SBOM, provenance → a Bundle |
| `fde install verify \| install keys` | the customer side: verify a signed delivery, generate the deployment's two ES256 issuer key pairs |

Every command exits `0` on success, `1` on a failed check and `2` on malformed flags;
`--json` prints one machine-readable object and diagnostics carry a stable `code`, a
document `path` and a `remediation`. The full reference, including every refusal code, is
[`packages/cli/README.md`](packages/cli/README.md).

### context-service

The Python service has its own toolchain and CI job:

```bash
cd services/context-service
python -m pytest                 # unit + real-process HTTP tests
python -m conformance            # C1–C15 conformance runner
python scripts/generate.py --check          # contracts/ → app/generated/**
python scripts/semantica_surface.py          # imports vs the pinned 0.7.x wheel
python -m app.migrate            # establish the graph/audit schema (the deploy's first step)
ruff check app conformance scripts tests
```

See [`services/context-service/README.md`](services/context-service/README.md).

## Repository layout

| Path | What it is |
| --- | --- |
| `contracts/` | Wire source of truth: the `fde.runtime/v1` OpenAPI documents, JSON Schema and the conformance cases (C1–C40, A1–A11). |
| `packages/spec` | `@fde/spec` — Zod schemas for every document (Spec, lock, profiles, the Customer Context Package family), cross-document validation, topology invariants, the exported JSON Schema. |
| `packages/contracts-client` | `@fde/contracts-client` — TypeScript wire types and clients generated from `contracts/`. |
| `packages/runtime-generator` | `@fde/runtime-generator` — the build-time `RuntimeGenerator` port, Runtime Profile content addressing, `must/should` derivation and the fail-closed capability and identity gate. |
| `packages/runtime-generator-mastra` | `@fde/runtime-generator-mastra` — the v0 generator: the `mastra-app` source tree (Run API, SSE, state store, `ExecutionContext` issuer) and the runtime topology fragment. |
| `packages/bundle` | `@fde/bundle` — the platform's half of a bundle: `composeTopology` (fragment + fragment → one `BundleTopology`), deployment naming and ports, the v0 Compose renderer. |
| `packages/cli` | `@fde/cli` — the `fde` command: the authoring, context, build and install chains. |
| `packages/deploy` | `@fde/deploy` — reads a bundle's rendered `deploy/compose.yaml` back and boots it as real processes; what `pnpm dev` and `pnpm test:compose` run. |
| `services/context-service` | The platform-owned Python 3.12 Context API service: the identity boundary, the audit store, the Context Graph, the Recipe pipeline, ingest and approvals; the C1–C15 runner lives here. |
| `platform/` | Vendored platform artifacts: Templates, Overlays, Extensions, Model/Runtime Profiles, the context-service topology, the license catalog and the pinned toolchain. The offline stand-in for the template registry. |
| `examples/` | Reference artifacts: the Acme Solution Spec + lock, the frozen Acme Customer Context Package, eval and identity assets, the workspace manifest. |
| `docs/` | Design documents (written in Chinese), ADRs and agent guidance. |
| `prototype/` | Throwaway prototype kept as a consistency checkbed (not a deliverable). |
| `research/`, `spikes/` | The selection memos, spike evidence and benchmarks behind the ADRs. |

## Implementation status

Slice 1「配置 → 部署 → 只读闭环」(configure → deploy → read-only loop,
[#23](https://github.com/0xnicholas/Fdesforce/issues/23)) has landed end to end: from the
Acme Spec to a booted deployment and an audited read-only Run.

| Layer | Tickets | What landed |
| --- | --- | --- |
| Schema and validation | #24 | The monorepo scaffold and the `@fde/spec` schemas. |
| Authoring chain | #25 | The `fde spec init / validate / lock` chain and the contract-derived client. |
| Runtime Generator port | #26 | The `RuntimeGenerator` port, the Runtime Profile artifact and its fail-closed capability gate. |
| Mastra generator | #27–#30, #42 | The app skeleton and grammar gate; the Run API (`POST /v1/runs` under an `Idempotency-Key`, SSE, cancel), the context client's retry policy, the libsql/SQLite state store; the ES256 `ExecutionContext` issuer; the startup handshake (`/readyz`, `/v1/runtime-info`); the end-to-end read-only Run. |
| Context toolchain | #31 | The CCP document schemas, `checkContextPackage`, `fde context init / validate / freeze`, and `context ingest` over the internal job endpoint, with the Acme Customer Context Package. |
| Bundle topology | #32 | The two topology halves, `checkTopology`'s invariants (single writer, secret bindings, name and port conflicts, networks), `composeTopology` and the v0 Compose renderer. |
| Build | #33 | `fde build`: locked orchestration, the license gate, the SPDX SBOM and build provenance. |
| Delivery | #34 | `fde install verify` (pinned Bundle and Release signatures, the re-rendered Compose file, the license boundary, secret hygiene), `fde install keys` and the bundle's `deploy/smoke.mjs`. |
| context-service | #35–#40 | The FastAPI skeleton, contract-derived models, the unified error envelope and the C1–C15 runner (#35); the identity boundary: ES256 verification, tenant/scope enforcement, write idempotency (#36); the append-only, hash-chained audit store and the provenance read (#37); the embedded Context Graph, the Semantica 0.7.0 pin, the `migrate` job and lexical retrieval (#38); the Recipe pipeline, the ingest job with its ledger, the reference Connectors and degraded semantics (#39); the approval state machine, with C7/C8 green (#40). |
| Deployment | #41 | The single-node deployment: the bundle carries its frozen Context Package, the app receives its deployment id at deploy time, and `@fde/deploy` boots the whole chain from the rendered Compose file. |
| Real-model gate | #43 | The manual pre-release smoke against a real Model Profile endpoint, and the evidence record a Release keeps. CI rehearses the same mechanism against a deterministic endpoint. |

The end-to-end Run (#42): `POST /v1/runs` under an `Idempotency-Key`, the SSE stream to its
terminal event, an answer that cites the retrieval items it used, a `phase=run` Decision
readable through `/v1/provenance/{decision_id}` without a backend-internal id, and a
cancellation whose Decision still lands. In CI the model is a deterministic
OpenAI-compatible endpoint, addressed through the same `FDE_MODEL_BASE_URL` /
`FDE_MODEL_API_KEY` a customer deployment uses for its own.

**Next — Slice 2「副作用与治理闭环」** (side effects and governance): the `approval` step
end to end (C16–C25), record-before-act (C26–C32), the eval and Release evidence chain,
real OIDC identity, the agent security baseline (C33–C40), and Helm, airgap, upgrade and
rollback. Scope and acceptance criteria: [`docs/architecture-synthesis.md`](docs/architecture-synthesis.md) §5.

**Open issue**: [#44](https://github.com/0xnicholas/Fdesforce/issues/44) — a reasoning model
that exhausts its budget mid-answer is currently recorded as a successful Run
(`finish_reason=length` should be a model failure).

## Documentation

| Document | Subject |
| --- | --- |
| [`GLOSSARY.md`](GLOSSARY.md) | The domain vocabulary. Terms are defined here; the code and docs use them. |
| [`docs/architecture-synthesis.md`](docs/architecture-synthesis.md) | End-to-end architecture and the implementation slices (§5). |
| [`docs/domain-model.md`](docs/domain-model.md) | The workbench domain model: Customer, Solution, Spec, Bundle, Release, Deployment. |
| [`docs/runtime-contract.md`](docs/runtime-contract.md) · [`contracts/`](contracts/README.md) | The runtime contract (`fde.runtime/v1`): narrative, then the machine-readable OpenAPI, schemas and conformance cases. |
| [`docs/runtime-adapter.md`](docs/runtime-adapter.md) | The `RuntimeGenerator` port, the capability matrix and the build gates. |
| [`docs/semantic-modeling.md`](docs/semantic-modeling.md) | Semantic modeling, the Customer Context Package and deterministic context Recipes. |
| [`docs/decision-audit-binding.md`](docs/decision-audit-binding.md) | Record-before-act evidence and audit binding. |
| [`docs/security-and-deployment.md`](docs/security-and-deployment.md) | Identity, permissions and deployment inside the customer environment. |
| [`docs/agent-security.md`](docs/agent-security.md) | Agent security controls: prompt injection, tool abuse, data exfiltration. |
| [`docs/evaluation-and-observability.md`](docs/evaluation-and-observability.md) | Evaluation, acceptance and observability. |
| [`docs/real-model-smoke.md`](docs/real-model-smoke.md) | The manual real-model gate: what it proves and what it does not. |
| [`docs/adr/`](docs/adr/) | Twelve architecture decision records. |
| [`packages/cli/README.md`](packages/cli/README.md) | Every `fde` command, exit code and refusal code. |
| [`packages/spec/README.md`](packages/spec/README.md) · [`packages/bundle/README.md`](packages/bundle/README.md) · [`packages/deploy/README.md`](packages/deploy/README.md) · [`packages/runtime-generator/README.md`](packages/runtime-generator/README.md) · [`packages/runtime-generator-mastra/README.md`](packages/runtime-generator-mastra/README.md) | The package seams. |
| [`services/context-service/README.md`](services/context-service/README.md) | The Context API service: layout, Recipe pipeline, ingest, approvals, conformance, configuration. |
| [`platform/README.md`](platform/README.md) · [`examples/semantic/README.md`](examples/semantic/README.md) · [`examples/eval/README.md`](examples/eval/README.md) | The offline platform store and the reference assets. |
| [`docs/agents/`](docs/agents/) | How contributing agents use the issue tracker, triage labels and domain docs. |

## Conventions

- `contracts/` is the wire source of truth. `packages/spec` is the definition source for
  the Solution Spec, lock, Runtime Profile, Capabilities, Bundle Topology, Model Profile
  and Identity Profile; `contract-drift.test.ts` fails when the two disagree.
- `packages/contracts-client/src/generated/**` and
  `services/context-service/app/generated/**` are generated. Never hand-edit them: change
  the contract, then run `pnpm generate` or `python scripts/generate.py`.
- `services/context-service/semantica-surface.json` is the reviewed Semantica export
  surface. Change it with `python scripts/semantica_surface.py --write` and read the diff.
- CI (`.github/workflows/ci.yml`) runs three jobs: `pnpm verify`, the context-service job
  (generated freshness, Semantica surface, ruff, pytest, conformance) and the Compose smoke.

## License

[Apache-2.0](LICENSE)
