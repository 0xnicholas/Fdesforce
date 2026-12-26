# Fdesforce

[English](README.md) | [简体中文](README.zh-CN.md)

**FDE 工作台**：把一个 Customer 的 Solution Spec 变成可部署的 Bundle，并让构建保持诚实——固定输入、fail-closed 门禁、可复现的 digest。

## 它是什么

Fdesforce 是面向 FDE（forward-deployed engineering）与交付团队的构建与交付工作台。一个 Customer 的 Solution 以 **Solution Spec** 加一份冻结的 **Customer Context Package（CCP）** 声明；`fde` CLI 校验二者、锁定全部构建输入、生成运行时应用，并把这一切打包成内容寻址的 **Bundle**。Bundle 经过签名、作为 **Release** 被批准，在客户侧由 `fde install verify` 验证，最终部署在客户自己的环境里。

贯穿整条链的四个性质：

- **输入固定。** `solution.lock` 把每个构建输入记为精确版本加内容 digest；`fde build` 只读 lock：没有浮动范围，不碰网络。
- **门禁 fail-closed。** 能力、语法、身份、许可与拓扑门禁在失败时终止构建，而不是给出警告。没有 `--force`。
- **digest 可复现。** generator 跑两遍，有一个字节不同即构建失败；相同的 Spec、lock 与 toolchain 产出相同的 bundle digest。
- **运行时可审计。** 一次 Run 以一条 `phase=run` Decision 收尾，写入只追加、哈希链式的审计库；其 provenance 可经 Context API 读回。副作用 Tool 的 record-before-act 在 Slice 2 落地。

## 整体如何拼合

```mermaid
flowchart LR
  subgraph WB["工作台 · 构建期"]
    direction LR
    SPEC["Solution Spec"] --> CLI["fde CLI"]
    CCP["Customer Context Package"] --> CLI
    PLAT[("platform/<br/>内置平台资产")] --> CLI
    CLI -->|"fde build"| B["Bundle<br/>签名，并作为 Release 批准"]
  end
  subgraph CE["客户环境 · 运行期"]
    direction LR
    MIG["migrate"] --> CS["context-service"]
    CS --> ING["ingest"] --> RM["runtime-migrate"] --> APP["mastra-app"]
    APP -->|"/v1 REST + ExecutionContext"| CS
    CS --> V[("graph 卷<br/>audit 卷")]
  end
  B -->|"fde install verify · fde install keys"| MIG
```

工作台负责构建、校验、签名，不托管运行时。`mastra-app` 是客户应用访问的唯一入口（Run API，HTTPS + SSE），也是唯一调用 `context-service` 的组件——经 `/v1` REST 契约并携带签名过的 ES256 `ExecutionContext`。`context-service` 拥有检索、数据权限、Context Graph 与审计库。完整的组件表见 [`docs/runtime-contract.md`](docs/runtime-contract.md) §2。

## 前置条件

- Node.js ≥ 22.13.0，pnpm 10（`packageManager` 固定为 `pnpm@10.33.2`）
- Python 3.12 与 [`uv`](https://docs.astral.sh/uv/)，用于 `services/context-service`——`pnpm test:compose` 与 `pnpm dev start` 都需要
- 本地部署需要端口 `4111`（`mastra-app`）与 `8011`（`context-service`）空闲

## 快速开始

```bash
pnpm install

# 部署中的 Python 部分（context-service）
cd services/context-service
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e '.[dev]'
cd ../..

pnpm dev start      # build → provision → migrate → context-service → ingest → runtime-migrate → mastra-app
pnpm dev status     # 两个服务的就绪状态
```

启动后：

| 服务 | 地址 | 探针 |
| --- | --- | --- |
| `mastra-app` | <http://127.0.0.1:4111> | `GET /readyz`；Run API `POST /v1/runs` |
| `context-service` | <http://127.0.0.1:8011> | `GET /readyz`（ingest 完成前为 `degraded`） |

状态（bundle、签发密钥、数据卷、日志）都放在 `.dev/`，重启会保留部署的数据。

| 命令 | 作用 |
| --- | --- |
| `pnpm dev stop` / `pnpm dev restart` | 停止 / 重启部署 |
| `pnpm dev logs` | 跟随 supervisor 日志（`.dev/logs/supervisor.log`） |
| `pnpm dev start --rebuild` | 用 `fde build` 重新渲染 bundle（Spec 或契约变更后） |
| `pnpm dev start --fresh` | 先清空 `.dev/`：新 bundle、新密钥、空数据卷 |

模型 endpoint 默认是一个确定性的本地替身。要让部署指向真实模型，在 `start` 之前导出 `FDE_MODEL_BASE_URL`（OpenAI 兼容）与 `FDE_MODEL_API_KEY`。

## 命令

### 仓库级

| 命令 | 作用 |
| --- | --- |
| `pnpm install` | 安装 workspace 依赖 |
| `pnpm verify` | typecheck + 生成代码新鲜度 + 测试。CI 跑的就是它。 |
| `pnpm test` | vitest（不含 `*.smoke.test.ts`） |
| `pnpm test:compose` | 部署 smoke（#41）：把一个真实 bundle 以进程方式启动，再跑 bundle 自带的 `deploy/smoke.mjs`。需要 Python 解释器和上面两个端口，所以不在 `pnpm verify` 之内。 |
| `pnpm typecheck` | 先 `tsc -b`，再对测试做 typecheck |
| `pnpm build` | `tsc -b`。`fde` 的入口是 `packages/cli/dist/main.js`。 |
| `pnpm generate` | 从 `contracts/` 重新生成 `packages/contracts-client/src/generated` |
| `pnpm generate:check` | 已提交的生成代码过期则失败 |
| `pnpm dev <start\|stop\|restart\|status\|logs>` | 本地部署（见「快速开始」） |

### `fde` CLI

先构建（`pnpm build`）。以 Acme 参考 Spec 为例：

```bash
# 编写链
node packages/cli/dist/main.js spec validate --spec examples/spec/acme/claims-triage
node packages/cli/dist/main.js spec lock --check --spec examples/spec/acme/claims-triage --template fde-solution@1.2.0

# 上下文链：校验并冻结 Acme 的 Customer Context Package
node packages/cli/dist/main.js context validate --package examples/semantic/acme --workspace examples/spec/acme
node packages/cli/dist/main.js context freeze --package examples/semantic/acme --workspace examples/spec/acme --actor fde://acme/fde-lead
```

| 命令组 | 用途 |
| --- | --- |
| `fde spec init \| validate \| lock [--check]` | 从 Template 物化一个 Solution，一次通过校验 Spec 与 lock，固定全部构建输入 |
| `fde context init \| validate \| freeze \| ingest` | Customer Context Package 链，终点是一份冻结、内容寻址的 revision 和一个 ingest 作业 |
| `fde build` | 锁定的输入 → 生成的应用、合成的拓扑、Compose 文件、SBOM、provenance → Bundle |
| `fde install verify \| install keys` | 客户侧：验证一份签名的交付物，生成部署的两对 ES256 签发密钥 |

每个命令成功退出 `0`，检查失败退出 `1`，flag 格式错误退出 `2`；`--json` 输出一个机器可读对象，诊断信息带有稳定的 `code`、文档 `path` 和 `remediation`。包含全部拒绝码的完整参考见 [`packages/cli/README.md`](packages/cli/README.md)。

### context-service

这个 Python 服务有独立的工具链与 CI job：

```bash
cd services/context-service
python -m pytest                 # 单元测试 + 真实进程 HTTP 测试
python -m conformance            # C1–C15 conformance runner
python scripts/generate.py --check          # contracts/ → app/generated/**
python scripts/semantica_surface.py          # import 对照 pinned 的 0.7.x wheel
python -m app.migrate            # 建立 graph/audit schema（部署的第一步）
ruff check app conformance scripts tests
```

见 [`services/context-service/README.md`](services/context-service/README.md)。

## 仓库结构

| 路径 | 是什么 |
| --- | --- |
| `contracts/` | 线上契约的唯一真相来源：`fde.runtime/v1` 的 OpenAPI 文档、JSON Schema 与 conformance 用例（C1–C40、A1–A11）。 |
| `packages/spec` | `@fde/spec` — 每种文档的 Zod schema（Spec、lock、各类 profile、Customer Context Package 家族）、跨文档校验、拓扑不变量、导出的 JSON Schema。 |
| `packages/contracts-client` | `@fde/contracts-client` — 由 `contracts/` 生成的 TypeScript 线上类型与客户端。 |
| `packages/runtime-generator` | `@fde/runtime-generator` — 构建期的 `RuntimeGenerator` 端口、Runtime Profile 内容寻址、`must/should` 推导，以及 fail-closed 的能力与身份门禁。 |
| `packages/runtime-generator-mastra` | `@fde/runtime-generator-mastra` — v0 generator：`mastra-app` 源码树（Run API、SSE、状态存储、`ExecutionContext` 签发）与运行时拓扑片段。 |
| `packages/bundle` | `@fde/bundle` — 平台侧的 bundle 一半：`composeTopology`（片段 + 片段 → 唯一的 `BundleTopology`）、部署命名与端口、v0 Compose 渲染器。 |
| `packages/cli` | `@fde/cli` — `fde` 命令：编写、上下文、构建与安装四条链。 |
| `packages/deploy` | `@fde/deploy` — 读回 bundle 渲染出的 `deploy/compose.yaml`，以真实进程把它启动；`pnpm dev` 与 `pnpm test:compose` 跑的就是它。 |
| `services/context-service` | 平台拥有的 Python 3.12 Context API 服务：身份边界、审计库、Context Graph、Recipe 流水线、ingest 与审批；C1–C15 runner 在这里。 |
| `platform/` | 内置的平台资产：Template、Overlay、Extension、Model/Runtime Profile、context-service 拓扑、许可目录与固定的 toolchain。模板仓库的离线替身。 |
| `examples/` | 参考资产：Acme 的 Solution Spec 与 lock、冻结的 Acme Customer Context Package、评测与身份资产、workspace 清单。 |
| `docs/` | 设计文档、ADR 与 agent 指南。 |
| `prototype/` | 保留作一致性试验台的一次性原型（不是交付物）。 |
| `research/`、`spikes/` | ADR 背后的选型备忘、spike 证据与基准。 |

## 实现状态

Slice 1「配置 → 部署 → 只读闭环」（[#23](https://github.com/0xnicholas/Fdesforce/issues/23)）已端到端落地：从 Acme Spec 到启动的部署，再到一次带审计的只读 Run。

| 层 | Ticket | 已落地 |
| --- | --- | --- |
| Schema 与校验 | #24 | monorepo 脚手架与 `@fde/spec` schema。 |
| 编写链 | #25 | `fde spec init / validate / lock` 链与契约生成的客户端。 |
| Runtime Generator 端口 | #26 | `RuntimeGenerator` 端口、Runtime Profile 工件及其 fail-closed 能力门禁。 |
| Mastra generator | #27–#30、#42 | 应用骨架与语法门禁；Run API（`Idempotency-Key` 下的 `POST /v1/runs`、SSE、取消）、context 客户端的重试策略、libsql/SQLite 状态存储；ES256 `ExecutionContext` 签发；启动握手（`/readyz`、`/v1/runtime-info`）；端到端只读 Run。 |
| 上下文工具链 | #31 | CCP 文档 schema、`checkContextPackage`、`fde context init / validate / freeze`，以及经内部作业端点的 `context ingest`，连同 Acme Customer Context Package。 |
| Bundle 拓扑 | #32 | 两个拓扑半边、`checkTopology` 的不变量（单写者、secret 绑定、名称与端口冲突、网络）、`composeTopology` 与 v0 Compose 渲染器。 |
| 构建 | #33 | `fde build`：基于 lock 的编排、许可门禁、SPDX SBOM 与构建 provenance。 |
| 交付 | #34 | `fde install verify`（固定的 Bundle 与 Release 签名、重新渲染的 Compose 文件、许可边界、secret 卫生）、`fde install keys` 与 bundle 自带的 `deploy/smoke.mjs`。 |
| context-service | #35–#40 | FastAPI 骨架、契约生成的模型、统一错误 envelope 与 C1–C15 runner（#35）；身份边界：ES256 验签、tenant/scope 强制、写幂等（#36）；只追加、哈希链式的审计库与 provenance 读取（#37）；内嵌 Context Graph、Semantica 0.7.0 pin、`migrate` 作业与词法检索（#38）；Recipe 流水线、带 ledger 的 ingest 作业、参考 Connector 与降级语义（#39）；审批状态机，C7/C8 通过（#40）。 |
| 部署 | #41 | 单节点部署：bundle 携带冻结的 Context Package，应用在部署期收到自己的 deployment id，`@fde/deploy` 从渲染出的 Compose 文件启动整条链。 |
| 真实模型门禁 | #43 | 针对真实 Model Profile endpoint 的手动预发 smoke，以及 Release 留存的证据记录。CI 用确定性 endpoint 彩排同一机制。 |

端到端 Run（#42）：`Idempotency-Key` 下的 `POST /v1/runs`，SSE 流直到终止事件，答案引用它用到的检索 item，`phase=run` Decision 可经 `/v1/provenance/{decision_id}` 读回且不含后端内部 id，取消的 Run 仍会写下 Decision。CI 中的模型是一个确定性的 OpenAI 兼容 endpoint，经由客户部署同样使用的 `FDE_MODEL_BASE_URL` / `FDE_MODEL_API_KEY` 寻址。

**下一步——Slice 2「副作用与治理闭环」**：`approval` step 全链路（C16–C25）、record-before-act（C26–C32）、评测与 Release 证据链、真实 OIDC 身份、Agent 安全基线（C33–C40），以及 Helm、airgap、升级与回滚。范围与验收标准见 [`docs/architecture-synthesis.md`](docs/architecture-synthesis.md) §5。

**未关闭的 issue**：[#44](https://github.com/0xnicholas/Fdesforce/issues/44) — reasoning 模型预算耗尽、答案为空时，只读 Run 目前仍被记为 succeeded（`finish_reason=length` 应记为模型失败）。

## 文档

| 文档 | 主题 |
| --- | --- |
| [`GLOSSARY.md`](GLOSSARY.md) | 领域词汇表。术语在此定义，代码与文档统一使用。 |
| [`docs/architecture-synthesis.md`](docs/architecture-synthesis.md) | 端到端架构综合与实施切片（§5）。 |
| [`docs/domain-model.md`](docs/domain-model.md) | 工作台领域模型：Customer、Solution、Spec、Bundle、Release、Deployment。 |
| [`docs/runtime-contract.md`](docs/runtime-contract.md) · [`contracts/`](contracts/README.md) | 运行时契约（`fde.runtime/v1`）：叙述文档，以及机器可读的 OpenAPI、schema 与 conformance 用例。 |
| [`docs/runtime-adapter.md`](docs/runtime-adapter.md) | `RuntimeGenerator` 端口、能力矩阵与构建门禁。 |
| [`docs/semantic-modeling.md`](docs/semantic-modeling.md) | 语义建模、Customer Context Package 与确定性上下文 Recipe。 |
| [`docs/decision-audit-binding.md`](docs/decision-audit-binding.md) | Record-before-act 证据与审计绑定。 |
| [`docs/security-and-deployment.md`](docs/security-and-deployment.md) | 客户环境内的身份、权限与部署。 |
| [`docs/agent-security.md`](docs/agent-security.md) | Agent 安全：prompt injection、tool abuse 与数据外泄。 |
| [`docs/evaluation-and-observability.md`](docs/evaluation-and-observability.md) | 评测、验收与可观测性。 |
| [`docs/real-model-smoke.md`](docs/real-model-smoke.md) | 手动真实模型门禁：它证明什么、不证明什么。 |
| [`docs/adr/`](docs/adr/) | 十二份架构决策记录（ADR）。 |
| [`packages/cli/README.md`](packages/cli/README.md) | 每个 `fde` 命令、退出码与拒绝码。 |
| [`packages/spec/README.md`](packages/spec/README.md) · [`packages/bundle/README.md`](packages/bundle/README.md) · [`packages/deploy/README.md`](packages/deploy/README.md) · [`packages/runtime-generator/README.md`](packages/runtime-generator/README.md) · [`packages/runtime-generator-mastra/README.md`](packages/runtime-generator-mastra/README.md) | 各包的接缝。 |
| [`services/context-service/README.md`](services/context-service/README.md) | Context API 服务：结构、Recipe 流水线、ingest、审批、conformance 与配置。 |
| [`platform/README.md`](platform/README.md) · [`examples/semantic/README.md`](examples/semantic/README.md) · [`examples/eval/README.md`](examples/eval/README.md) | 离线平台仓库与参考资产。 |
| [`docs/agents/`](docs/agents/) | 贡献的 agent 如何使用 issue tracker、triage 标签与领域文档。 |

## 约定

- `contracts/` 是线上契约的唯一真相来源；`packages/spec` 是 Solution Spec、lock、Runtime Profile、Capabilities、Bundle Topology、Model Profile 与 Identity Profile 的定义来源。二者不一致时 `contract-drift.test.ts` 失败。
- `packages/contracts-client/src/generated/**` 与 `services/context-service/app/generated/**` 是生成代码，不要手改：改契约，然后运行 `pnpm generate` 或 `python scripts/generate.py`。
- `services/context-service/semantica-surface.json` 是经过评审的 Semantica 导出面。用 `python scripts/semantica_surface.py --write` 修改，并仔细读 diff。
- CI（`.github/workflows/ci.yml`）跑三个 job：`pnpm verify`、context-service job（生成代码新鲜度、Semantica 导出面、ruff、pytest、conformance）与 Compose smoke。

## 许可

[Apache-2.0](LICENSE)
