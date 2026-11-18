# 真实模型 smoke：手动/预发 gate

> 状态：Slice 1 验收项，对应「真实模型 smoke（手动 gate）」(#43)；关闭
> [ADR-0003](adr/0003-runtime-and-integration-contract.md) 记录的真实模型遗留口子。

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
落库」这个动作。Model Profile 钉住「哪个模型、哪个不可变版本」，Environment 只提供
「在哪里、用什么密钥」（`docs/runtime-contract.md` §9.3）。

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
   （OpenAI-compatible base URL）与 `FDE_MODEL_API_KEY`。endpoint 必须服务 Model
   Profile 钉住的模型；不服务的话 Run 会在模型调用处失败——这正是 gate 要暴露的。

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
   §5.1），由 deployment 的 `execution-context-signing-key.pem` 签发；`model
   version` 只有经审计面读回 Decision 才拿得到。

   `--evidence` 要求完整的五步（healthz / readyz / runtime-info / run /
   provenance）与 `--model-endpoint`；缺一项是 usage error（exit 2），不会写出半份
   证据。任一步失败则 exit 1，且不写文件——失败不得留下读起来像通过的证据。

5. **留存证据**。Slice 1 还没有 Release 证据存储：把文件随 Release 记录保存（例如
   交付仓库的 `release-evidence/`），并附到交付/Release 记录上。Slice 2 的
   `fde release approve` 会把它纳入 gate。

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
| `steps` / `warnings` / `recorded_at` | 本次调用 | 哪些检查成立、是否 degraded、何时跑 |

证据来自本次调用观察到的事实：endpoint 是操作者给 deployment 配的那个，`model` /
`run_id` / `decision_id` 从 Decision 与 Run 读回，不是构建期写死的。脚本不写任何
credential——Run 的 bearer token、审计 token、模型 API key 都不进文件。

## 它证明什么、不证明什么

证明：

- 该 Environment 的真实 model endpoint 能服务 Profile 钉住的模型，`document-triage`
  的只读 Run 从头到尾成功：检索把上下文送进模型、模型返回可解析的结构化答案、Run
  写出 `phase=run` Decision 并经审计面读回（§11.1）。
- Agent 带着 Spec 声明的 Tools 运行；模型若调用 Tool，Tool 的真实执行也在这条 Run
  里（Tool 失败会让 Run 失败）。
- 记录里的 model version、prompt version、output digest 与审计记录一致。

不证明：

- **回答质量**。那是 L1/L2 评测（Slice 2 的 `fde eval`）；一次 smoke 不是评测样本，
  也不是 benchmark。
- **模型一定会调用 Tool**。参考 prompt 要求「只用检索到的上下文」，模型可能直接从
  `context` step 的结果作答。gate 不强制 Tool 调用——那会把某家 vendor 的行为写死
  成验收条件。
- **vendor 的 alias 漂移**。记录里的 version 是 Model Profile 的不可变 pin，不是
  vendor 在响应里自报的构建号；契约不要求也不传递这个信息。
- **容器运行时与镜像构建**。那由 `docker compose config`、Release gate 与
  [`../packages/deploy/README.md`](../packages/deploy/README.md) 的边界说明覆盖。
