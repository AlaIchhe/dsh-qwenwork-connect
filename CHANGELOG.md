# 更新日志

这里记录 `dsh-qwenwork-connect` 自 v2.0.0 起的稳定版本。使用方法见[项目首页](README.md)，当前实现见[技术架构](docs/architecture.md)。

## [v3.0.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.0.0...v3.0.1)

### 修复

- **修复 DSH 0.3 设置页与插件配置页不显示的问题**：升级依赖至 `dsh-provider-ui@^1.0.1`，对齐 DSH 0.3 `slots.register(options, component)` 注册契约与 `useTheme(selector)` 标准 Hook，恢复设置侧栏入口、插件详情配置页与输入框配额胶囊的正常注册与渲染。
- **对齐客户端单测槽位契约**：更新 `tests/client-components.test.ts` 的 `slots.register` mock，严格校验 DSH 0.3 两参数注册签名与 `id`/`key` 选项约束。

## [v3.0.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v2.2.0...v3.0.0)

### 破坏性变更与基线升级

- 运行基线收口至 **DSH `^0.3.0-rc.1`** 与 **Node.js `>=24.22.3`**，放弃 DSH 0.2.x 旧版兼容（含 0.2.x `stall-guard` 兼容逻辑）。
- 移除 `/qwenwork` 斜杠命令（`src/host/commands.ts`），相关状态查询、刷新与连通性探测统一由设置面板与独立 CLI 提供。
- 移除未使用的底层协议辅助导出（`countAnthropicTokens`、`compactResponsesHistory`）。
- 本地管理路由严格要求 DSH 0.3 WebServer 鉴权通过的 `owner` 身份（拒绝缺失或非 `owner` 的 peer 并返回 `403`），对不匹配的 HTTP 方法返回 `405` 与 `Allow` 响应头，并将客户端断开传播为请求级 `AbortSignal`。

### 修复（含社区 Issue #18 / #19 / #20）

- **修复 429 RPM 限流误判为 `QUOTA`（#18）**：在错误分类中将速率/并发限流判定置于余额/额度判定之前，仅在 HTTP 402 或明确余额/账单耗尽语义时归类为 `QUOTA`，同时过滤 `Retry-After: 0` 等非正延迟。
- **修复构造期固化 `globalThis.fetch` 导致宿主级拦截失效（#19）**：`SiteRuntime`、传输层、`MaasSessionBroker`、`device-flow` 与通用请求管线全部改为逐次请求动态读取 `globalThis.fetch`。
- **修复高频 429 限流中断（#20）**：将 `providerRetryPolicy()` 默认 `maxDelayMs` 从 10 秒放宽至 **60 秒**（支持通过 `retry.maxDelayMs` 热更新调整至最高 600 秒），并新增按「站点 + 目标桶」隔离的客户端请求节流与 429 冷却（`pacing.*`，支持 `targetIntervalsMs`、`targetAliases` 与 `cooldownBufferMs`，默认 `minIntervalMs: 0` 不拖慢高配额模型）。
- **修复企业 VPC 多端点连接池抖动**：按 TLS 配置复用单个 `undici.Agent`，不再在网关与 MaaS 端点交替请求时反复销毁重建连接池。
- **修复损坏凭据静默伪装为未登录**：凭据文件 JSON 损坏时显式上报 `status: 'unavailable'` 与 `SCHEMA_INVALID` 错误。

### 界面与工程升级

- 客户端全面升级适配 **`dsh-provider-ui@^1.0.0`**（`SettingsPage` / `SettingsTabs` / `SettingsGroup` / `SettingsRow` / `ModelList` / `SegmentedQuotaBar` / `ComposerQuotaPill`），启用 `settings.section` 与 `plugins.bundle.config` 双入口注册，并补齐组件卸载与切站请求取消保护。
- 支持 DSH 0.3 `FileBlock` 文件附件文本句柄；`QwenWork Web Search` 统一以标准 `HarnessError` 错误码回报异常；模型「新」徽标支持中英文本地化。
- 独立 CLI 统一经 `SiteRuntime` 执行，新增 `--json` 结构化输出与 `--ca-cert` / `--insecure-tls` VPC TLS 选项。
- 发布包补齐 `dist/types/**/*.d.ts` 类型声明与插件详情页 `docs/DETAIL.md`；引入 Biome 代码检查，全量测试迁移至 TypeScript 并新增 `happy-dom` + React 19 组件测试。

## [v2.2.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v2.1.0...v2.2.0)

### 兼容性

- 适配 QwenWork `2.5.2-26120904`、DSH `0.3.0-rc.1` 和 React 19。客户端升级至 `dsh-provider-ui` 0.3 系列，使用宿主提供的弹层与视口接口，并为设置页注册图标。
- 在包清单中声明 `engines.dsh`，支持范围为 `>=0.2.3-alpha.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。移除 DSH 0.2.2 的旧路由鉴权兼容逻辑，改由宿主 WebServer 提供访问身份；移除旧版附件接口的 `maxBytes` 兼容字段。

### 新增与改进

- 宿主提供相应服务时，注册联网搜索提供方 `qwenwork-web-search` 和 `/qwenwork` 命令。后者支持查看状态、刷新目录、检查连通性和查看帮助。
- 在模型选择器中显示上游促销徽标，向 DSH 提供图片请求的视觉 token 计量。生成会话标题时可采用上游指定的子任务模型。
- 改进多轮工具调用：Anthropic Messages 保留思考签名和已遮蔽的思考块，并调整缓存断点；OpenAI Responses 保留推理条目 ID 与加密内容，支持无状态摘要模式；OpenAI Chat Completions 补回工具调用轮次的推理内容。
- 将 HTTP 402 和额度不足类错误从 `RATE_LIMIT` 中分离为 `QUOTA`，并将服务端错误、上下文超限分别映射到 DSH 的 `SERVER`、`CONTEXT_WINDOW_EXCEEDED`。

## [v2.1.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v2.0.1...v2.1.0)

- 精简「高级设置」面板，集中展示账号数据共享策略、上下文窗口档位和自动续跑开关。账号隐私策略与全局对话偏好分开管理。

## [v2.0.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v2.0.0...v2.0.1)

- 修复企业身份缺少团队信息时的登录续期问题。提前续期遇到特定错误时，若原凭据仍有足够有效期，则暂时沿用并延后重试。

## [v2.0.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v1.3.2...v2.0.0)

- 将模型调用从 1.x 的 COSY 方案改为直连千问办公 MaaS。按站点管理账号状态，按会话管理模型访问凭据。
- 以 `chat-modes-v2` 动态目录确定模型、协议、思考策略和上下文窗口，不再依赖固定模型表。
- 提供 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 和 Gemini GenerateContent 四种协议驱动，统一处理流式事件与超时。
- 支持浏览器授权和 PAT 登录、个人与企业身份切换、账号余额与分桶积分查看，以及网关和模型会话的连通性检查。
