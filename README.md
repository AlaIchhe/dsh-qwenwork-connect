# dsh-qwenwork-connect (v2.1.0)

将千问办公（**QwenWork 2.5.1**）以**原生 DSH `LlmAdapter`** 方式接入 DeepSeek Harness（DSH）的模型提供方插件。

完整采用 QwenWork 2.5.1 官方协议栈，**彻底移除 1.x COSY 签名、变体编码与历史兼容回退代码**，原生直连 MaaS 四协议网关（Anthropic Messages / OpenAI Chat Completions / OpenAI Responses / Gemini GenerateContent）。

| 站点 | 网关 | provider id | 模型选择器分组 |
| --- | --- | --- | --- |
| 国内版 `.cn` | `gateway.qwenwork.cn` | `qwenwork` | QwenWork |
| 国际版 `.ai` | `gateway.qwenwork.ai` | `qwenwork-intl` | QwenWork Global |

---

## v2.0.0 架构特性

- **T1 → T2 两级令牌体系（`MaasSessionBroker`）**：使用宿主 OAuth `device_token`（T1）通过 `POST /api/desktop-sessions` 签发会话级 MaaS Bearer 令牌（T2），在 `ttl_ms / 2` 自动通过 `POST {maasBase}/v1/access-tokens/exchange` 续签，遇到 401 按 `credentialId` 精准失效重签。
- **`chat-modes-v2` 严格动态目录**：通过 `GET /api/desktop/chat-modes` 直接获取全量模型列表及其协议（`format`）、思考策略（`thinking_policy` / `thinking_config`）、上下文窗口配置（`context_config`）、闲时促销徽标与 `subtask_routing`，移除所有硬编码静态模型表。
- **原生四协议驱动（零 COSY、零本地回环代理）**：
  - `anthropic/messages` → `/v1/messages`（+ `/v1/messages/count_tokens`）：支持原生 `cache_control: { type: "ephemeral" }` 前缀缓存断点、自适应思考与 `output_config.effort`、原生多模态图片块。
  - `openai/chat-completions` → `/v1/chat/completions`：支持 `reasoning_content`、`reasoning_effort`、`stream_options.include_usage` 与模型 `model_params` 透传。
  - `openai/responses` → `/v1/responses`（+ `/v1/responses/compact`）：支持 Responses API 原生流式输出与服务端压缩。
  - `gemini` → `/v1/contents`：支持 Gemini GenerateContent 原生流式输出、OpenAPI 工具 Schema 转换、`thinkingConfig`（2.5 `thinkingBudget` / 3+ `thinkingLevel`）与基于 DSH `ReplayEnvelope` 的 `thoughtSignature` 多轮无损回放。
- **2.5.1 鉴权与身份能力**：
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
