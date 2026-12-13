# dsh-qwenwork-connect (v2.2.0)

将千问办公（**QwenWork 2.5.2**）以**原生 DSH `LlmAdapter`** 方式接入 DeepSeek Harness（DSH `0.2.3+` / `0.3.0+`）的模型提供方插件。

完整采用 QwenWork 2.5.2 官方协议栈，**彻底移除 1.x COSY 签名、变体编码与历史兼容回退代码**，原生直连 MaaS 四协议网关（Anthropic Messages / OpenAI Chat Completions / OpenAI Responses / Gemini GenerateContent）。

| 站点 | 网关 | provider id | 模型选择器分组 |
| --- | --- | --- | --- |
| 国内版 `.cn` | `gateway.qwenwork.cn` | `qwenwork` | QwenWork |
| 国际版 `.ai` | `gateway.qwenwork.ai` | `qwenwork-intl` | QwenWork Global |

---

## v2.2.0 变更摘要

v2.2.0 是对齐 **DSH `0.3.0-rc.1` / React 19** 与 **QwenWork `2.5.2-26120904`** 的适配版本，无破坏性配置变更，升级后原有站点登录态、凭据与设置项全部沿用。

- **DSH 0.3.0 / React 19**：`dsh-provider-ui` 升级至 `^0.3.0`（移除 `setPortalRequire` / `__setOptionalRequire` 垫片，改用 `useDocumentPortal()` / `useDocumentViewport()`）；`peerDependencies` 统一放宽为 `>=0.2.x <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`，并新增 `engines.dsh` 声明与可选 peer `dsh-web` / `dsh-commands`。
- **路由准入**：移除 0.2.2 时代 `ctx.connection.admit` 兜底，完全依赖 DSH `0.2.3+` `WebServer` 的 `webserver/authorize`（仅放行 `owner` peer）。
- **思考回放保真**：Anthropic 侧新增 `thinking` / `signature` / `redacted_thinking` 与按模型的 `anthropic-beta` 声明、滑窗双缓存断点；Responses 侧新增 `reasoning.encrypted_content` 与条目 ID 保真回放、`store: false` + `prompt_cache_key`；Chat 侧补齐多轮 `reasoning_content` 回放。
- **错误码细分**：新增 DSH 内置码映射（`SERVER` / `CONTEXT_WINDOW_EXCEEDED`），并把 HTTP `402` 与额度类错误从 `RATE_LIMIT` 拆分为独立的 `QUOTA`，避免无意义重试。
- **原生生态接入**：`ctx.web.registerSearchProvider`（`qwenwork-web-search`）、`/qwenwork` 斜杠命令、`LlmModelInfo.badge` 促销徽标、同步视觉 token 计量（`imageRequestPricing`）与 `session-title` 的 `subtask_routing` 轻量模型路由。
- **客户端指纹**：请求头指纹同步至 QwenWork `2.5.2-26120904`。

---

## v2.0.0 架构特性

- **T1 → T2 两级令牌体系（`MaasSessionBroker`）**：使用宿主 OAuth `device_token`（T1）通过 `POST /api/desktop-sessions` 签发会话级 MaaS Bearer 令牌（T2），在 `ttl_ms / 2` 自动通过 `POST {maasBase}/v1/access-tokens/exchange` 续签，遇到 401 按 `credentialId` 精准失效重签。
- **`chat-modes-v2` 严格动态目录**：通过 `GET /api/desktop/chat-modes` 直接获取全量模型列表及其协议（`format`）、思考策略（`thinking_policy` / `thinking_config`）、上下文窗口配置（`context_config`）、闲时促销徽标与 `subtask_routing`，移除所有硬编码静态模型表。
- **原生四协议驱动（零 COSY、零本地回环代理）**：
  - `anthropic/messages` → `/v1/messages`（+ `/v1/messages/count_tokens`）：支持原生 `cache_control: { type: "ephemeral" }` 滑动窗口双缓存断点、`anthropic-beta` 按模型能力声明（交错思考 / effort / Claude 细粒度工具流）、自适应思考（`display: "summarized"`）+ `ReplayEnvelope` 思考签名与 `redacted_thinking` 无损回放、原生多模态图片块。
  - `openai/chat-completions` → `/v1/chat/completions`：支持 `prompt_cache_key`、工具调用多轮 `reasoning_content` 回放、`reasoning_effort`、`stream_options.include_usage` 与模型 `model_params` 透传。
  - `openai/responses` → `/v1/responses`（+ `/v1/responses/compact`）：支持 `store: false`、`prompt_cache_key`、`reasoning.encrypted_content` + `ReplayEnvelope` 思考项 ID 保真回放与 `statelessReasoningSummary` 开关。
  - `gemini` → `/v1/contents`：支持 Gemini GenerateContent 原生流式输出、OpenAPI 工具 Schema 转换、`thinkingConfig`（2.5 `thinkingBudget` / 3+ `thinkingLevel`）与基于 DSH `ReplayEnvelope` 的 `thoughtSignature` 多轮无损回放。
- **DSH 0.3.0 原生生态集成**：
  - 支持 DSH `0.3.0` 与 React 19 客户端（`dsh-provider-ui@0.3.0`、`useDocumentPortal` / `useDocumentViewport` 与 `settings.section.icon`）；
  - 接入 DSH 原生联网搜索注册表（`ctx.web.registerSearchProvider` → `qwenwork-web-search`，复用已登录站点 T2 令牌调用 `/v1/tools/web-search`）；
  - 接入 `/qwenwork` 斜杠命令（`status` / `refresh` / `ping` / `help`）、模型选择器原生 `LlmModelInfo.badge`、同步视觉 token 计量（`imageRequestPricing`）、`session-title` 的 `subtask_routing` 轻量模型路由，以及细粒度 `QUOTA` / `SERVER` / `CONTEXT_WINDOW_EXCEEDED` 内置错误码映射。
- **鉴权与身份能力**：
  - 支持浏览器 PKCE Device Flow 与无头 Personal Access Token（`POST /api/v1/jobToken/exchange`）两种登录方式；
  - `POST /api/v1/deviceToken/refresh` 对齐 `target` / `team_id` / `client_id` / `redirect_uri`；
  - 支持个人/企业多身份查询与热切换（`GET /api/v1/adapter/auth/identities`、`POST /api/v1/adapter/auth/switch`）；
  - 本机凭据文件读取强制 `lstat` 单链接普通文件校验，防止符号链接/硬链接替换；
  - 插件路由鉴权完全依赖 DSH `0.2.3+` `WebServer` 的 `webserver/authorize` 统一拦截，并仅放行 `owner` peer。
- **完整账务与可观测性**：基于 `/api/v1/adapter/user/account-context`、`/api/v1/adapter/user/wallets` 与 `/api/v1/adapter/biz/settings/enterprise/quota` 展示总余额、三桶钱包（每日/每月/长期）与企业下次重置时间，内置 `/algo/api/v1/ping` 与 MaaS 连通性探活。

---

## 快速开始

### 1. 安装

```bash
dsh plugin --profile web add dsh-qwenwork-connect
```

### 2. 登录与 CLI 管理

```bash
# 浏览器 Device Flow 登录
npx dsh-qwenwork-connect login
npx dsh-qwenwork-connect login --site intl

# 无头 Personal Access Token (PAT) 登录
npx dsh-qwenwork-connect login --pat <your-pat>

# 查看账号、三桶钱包与 chat-modes-v2 模型数
npx dsh-qwenwork-connect status

# 查看 / 切换个人与企业团队身份
npx dsh-qwenwork-connect identities
npx dsh-qwenwork-connect switch --target c
npx dsh-qwenwork-connect switch --target biz --team <team-id>

# 网关与 MaaS 连通性探测
npx dsh-qwenwork-connect ping

# 退出登录
npx dsh-qwenwork-connect logout
```

---

## 插件配置（`cordis.patch.yml` / DSH 参数设置面板）

所有运行参数均为 DSH `volatile` 字段，可在「插件 → 千问办公 → 高级设置」中热更新生效：

```yaml
- id: llm-qwenwork
  name: dsh-qwenwork-connect
  config:
    enabledSites: [cn, intl]
    disabledModels:
      cn: []
      intl: []
    generation:
      maxOutputTokens: 131072 # 0 = 不传上限由上游默认决定
    images:
      maxTotalBytes: 6291456
      maxPerImageBytes: 1048576
      maxImages: 32
      pixelBudget: 4194304
    timeouts:
      headerMs: 180000
      firstContentMs: 90000
      idleMs: 300000
    vpc:
      caCertPath: ""
      insecureTls: false
    stallGuard:
      enabled: true
      maxContinues: 2
    debugTrace:
      enabled: false
      logPath: ""
```

---

## 本地开发与验证

```bash
npm install
npm run check   # tsc --noEmit && node scripts/build.mjs && node scripts/verify-repo.mjs && node --test tests/*.test.mjs
```

## License

MIT
