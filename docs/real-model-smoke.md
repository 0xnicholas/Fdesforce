# 真实模型 smoke：手动/预发 gate

> 状态：Slice 1 验收项，对应「真实模型 smoke（手动 gate）」(#43)。gate 的流程、证据
> 格式与 CI 彩排已落地；[ADR-0003](adr/0003-runtime-and-integration-contract.md) 的
> 「真实 LLM tool 选择未验证」以一次真实 endpoint 的 gate 运行为关闭证据。
>
> 首次执行：2026-11-21，DeepSeek endpoint（`deepseek-v4-pro`），五步全过；证据与两
> 个真实发现（strict `json_schema` 被拒 → `jsonPromptInjection: 'auto'`；reasoning
> 预算耗尽被记为成功 → #44）在
> [#43](https://github.com/0xnicholas/Fdesforce/issues/43#issuecomment-7057212394)。

## 为什么需要一个手动 gate

ADR-0003 留了一句「真实 LLM 的 tool 选择未验证」：contract tests 与 CI 的确定性
endpoint 覆盖了通路、SSE envelope、错误归一与 fail-closed 行为，但没有一条断言
来自真实 vendor 的响应。真实模型会以自己的方式给出结构化输出、决定是否调用
Tool、在退化输入下作答——这些是一个 stub 替它回答不了的。

CI 必须离线、确定、可重复，所以这一项不能进 CI。它是一次**手动/预发 gate**：

- 用 Environment 配置的真实 Model Profile endpoint 跑一次 `document-triage`
  smoke Run；
- 把 endpoint、model version、`run_id`、`decision_id` 落成证据；
- 证据随 Release 记录留存。

本片不固定 vendor：gate 不假设哪家 provider，只固定「真实 endpoint 跑一次 + 证据
落库」这个动作。Model Profile 钉住「哪个模型、哪个不可变版本」
（[`GLOSSARY.md`](../GLOSSARY.md) 的 Model Profile）；Environment 提供「在哪里」
（§9.3），密钥在部署期注入，见下面第 2 步。

## CI 做什么

`pnpm test:compose` 用确定性 OpenAI-compatible endpoint
（`packages/deploy/test/support/mock-model.ts`）把 bundle 启动链与只读 Run 全跑
一遍，并通过 `deploy/smoke.mjs --model-endpoint … --evidence …` **彩排**证据机制：
endpoint 是 mock 的地址，证据写在临时目录，不进 Release。CI 不调用 vendor，管道保持
确定。

## 什么时候跑

- Release candidate 打包之后、Release 审批之前（Slice 2 的 `fde release approve`
  会消费这份证据）；
- Model Profile 版本变更之后；
- Runtime Profile / generator 升级之后——真实 tool-calling 的形态可能随运行时变化。

## 怎么跑

1. **构建 bundle 并按客户路径部署**（`fde build --target compose`、`docker
   compose up`，见 [`../packages/cli/README.md`](../packages/cli/README.md)）。

2. **把 deployment 指向真实 endpoint**：`mastra-app` 读 `FDE_MODEL_BASE_URL`
   （OpenAI-compatible base URL）与 `FDE_MODEL_API_KEY`；两者都不进镜像，来源不同：

   - `FDE_MODEL_BASE_URL` 是地址：把它声明在 Environment 的 `values`
     （`spec.environments.<env>.values`；改 Spec 后 `fde spec lock` 并重建），
     或按客户环境的方式在部署期注入（Compose override / 编排器的 env）。
     地址不是 secret，两种都可以。
   - `FDE_MODEL_API_KEY` 是密钥：`INJECTED_AT_DEPLOY` 明令它不得进 `Environment.values`
     （那会写进签名产物），本片的拓扑也不为它声明 secret 绑定，所以由部署侧
     注入——`compose.override.yaml` 的 `environment:`，或客户 secret 机制；
     `@fde/deploy` 用 `envOverrides` 做同一件事。

   endpoint 必须服务 Model Profile 钉住的模型；不服务的话 Run 会在模型调用处失败
   ——这正是 gate 要暴露的。

3. **确认 `/readyz` 可服务**。`degraded` 也能跑，但证据会带 warning：ingest 未完
   成时检索是 partial 的，这种记录不该当作 Release 证据，除非退化本身已被理解。

4. **跑 bundle 自带的 smoke，带证据**：

   ```bash
   node deploy/smoke.mjs \
     --base-url "https://mastra.<customer>.internal" \
     --context-service-url "http://context-service:8011" \
     --token "$FDE_SMOKE_TOKEN" \
     --audit-token "$FDE_SMOKE_AUDIT_TOKEN" \
     --model-endpoint "$FDE_MODEL_BASE_URL" \
     --evidence "release-evidence/real-model-smoke-$(date -u +%Y%m%dT%H%M%SZ).json"
   ```

   `--audit-token` 是带 `provenance:read` 的 `ExecutionContext`（`docs/runtime-contract.md`
   §5.1），由 deployment 的 `execution-context-signing-key.pem`（`fde install keys`
   写出的私钥）签发；`model version` 只有经审计面读回 Decision 才拿得到。

   `--evidence` 要求完整的五步（healthz / readyz / runtime-info / run /
   provenance）与 `--model-endpoint`，并且只写一个尚不存在的文件（证据是
   Release 工件，不会静默覆盖上一次的记录）；缺一项是 usage error（exit 2），
   不会写出半份证据。任一步失败则 exit 1，且不写文件——失败不得留下读起来像
   通过的证据。

5. **留存证据**。Slice 1 还没有 Release 证据存储：把文件随 Release 记录保存（例如
   交付仓库的 `release-evidence/`），并附到交付/Release 记录上。Slice 2 的
   `fde release approve` 会把它纳入 gate。

**Run 以 `finish_reason=length` 失败时怎么读**：模型的输出预算（Model Profile 的
`params.maxOutputTokens`）在作答前耗尽——reasoning 模型把 reasoning tokens 计入同
一个上限，提示词越长、检索到的上下文越多越容易发生（#43 的 gate Run 过了，同一
部署的一次带真实检索的演示 Run 没过）。这是 Profile 的预算问题，不是 endpoint
问题：提高 `maxOutputTokens`（新 Profile 版本、重 lock、重建）后重跑。runtime 把
它记为失败 Run（`status=failed`，`details.reason=model_output_truncated`），不会
记成成功（#44）。

## 证据文档

```json
{
  "evidence_version": 1,
  "kind": "real-model-smoke",
  "recorded_at": "2026-11-15T09:00:05.000Z",
  "endpoint": "https://acme.openai.azure.com/openai/v1",
  "capability_id": "document-triage",
  "model": { "provider": "azure-openai", "model": "gpt-5.1", "version": "2026-10-01" },
  "fallback_used": false,
  "run_id": "run_…",
  "decision_id": "dec_…",
  "trace_id": "…",
  "contract_version": "1.4.0",
  "prompt_version": "triage-agent@sha256:…",
  "output_digest": "sha256:…",
  "tool_calls": ["claims-lookup"],
  "steps": [ … ],
  "warnings": []
}
```

| 字段 | 来自 | 为什么 |
| --- | --- | --- |
| `endpoint` | `--model-endpoint` | 模型在哪回答；URL 里的凭据部分会被剔除 |
| `model` | Decision 的 `model` | provider / model / **不可变版本**，即审计库绑定的那个版本 |
| `run_id` / `decision_id` / `trace_id` | Run 与 provenance | 证据指向哪一次执行，可复核 |
| `capability_id` | `--capability`（默认是 Spec 的 capability） | Acme 参考路径是 `document-triage` |
| `fallback_used` | Decision | gate 只接受 `false`：一次 fallback 会让记录指向没有回答的模型 |
| `contract_version` | `/v1/runtime-info` | 证据属于哪个契约 minor |
| `prompt_version` / `output_digest` | Decision | 哪份 prompt 回答、答案的 digest |
| `tool_calls` | Run 的 SSE 流（`tool.call`） | 模型实际选了哪些 Tool、按调用顺序；空数组是「没选」，不是失败 |
| `steps` / `warnings` / `recorded_at` | 本次调用 | 哪些检查成立、是否 degraded、何时跑 |

证据来自本次调用观察到的事实：endpoint 是操作者给 deployment 配的那个，`model` /
`run_id` / `decision_id` 从 Decision 与 Run 读回，`tool_calls` 来自 Run 的流，
不是构建期写死的。脚本不写任何 credential——Run 的 bearer token、审计 token、
模型 API key 都不进文件。

## 它证明什么、不证明什么

证明：

- 该 Environment 的真实 model endpoint 能服务 Profile 钉住的模型，`document-triage`
  的只读 Run 从头到尾成功：检索把上下文送进模型、模型返回可解析的结构化答案、Run
  写出 `phase=run` Decision 并经审计面读回（§11.1）。
- Agent 带着 Spec 声明的 Tools 运行；模型若调用 Tool，Tool 的真实执行也在这条 Run
  里（Tool 失败会让 Run 失败），而模型的 Tool 选择记在 `tool_calls` 里——ADR-0003
  缺口要的正是「它选了什么」，不是「它必须选」。
- 记录里的 model version、prompt version、output digest 与审计记录一致。

不证明：

- **回答质量**。那是 L1/L2 评测（Slice 2 的 `fde eval`）；一次 smoke 不是评测样本，
  也不是 benchmark。
- **模型一定会调用 Tool**。参考 prompt 要求「只用检索到的上下文」，模型可能直接从
  `context` step 的结果作答；`tool_calls: []` 是一条有效记录。gate 不强制 Tool 调用
  ——那会把某家 vendor 的行为写死成验收条件。
- **endpoint 与记录一致**。`--model-endpoint` 是操作者的声明：Run API 与
  runtime-info 都不报告模型地址（它是部署值，不是运行时事实），所以记录里的
  endpoint 只与调用一致，不能自证与 deployment 的配置一致。跑 gate 时对照
  Environment / override 里的值。
- **vendor 的 alias 漂移**。记录里的 version 是 Model Profile 的不可变 pin，不是
  vendor 在响应里自报的构建号；契约不要求也不传递这个信息。
- **容器运行时与镜像构建**。那由 `docker compose config`、Release gate 与
  [`../packages/deploy/README.md`](../packages/deploy/README.md) 的边界说明覆盖。
