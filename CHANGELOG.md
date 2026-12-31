# 更新日志

这里记录 `dsh-qwenwork-connect` 自 v2.0.0 起的稳定版本。使用方法见[项目首页](README.md)，当前实现见[技术架构](docs/architecture.md)。

## [v4.1.3](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v4.1.2...v4.1.3)

### 修复与契约对齐

- **国内版客户端指纹升级至 `2.10.2-26123102` 并固化双端 Windows 平台标识（#40）**：`SitePreset` 新增 `appPlatform: 'win32'` 与 `appArch: 'x64'`，Gateway 的 `X-QwenWork-Platform` / `X-QwenWork-Arch` 及 MaaS 的 `x-mm-device-type` 统一与站点 Windows 发版指纹闭环，不再透传宿主 `process.platform` / `process.arch`。
- **修正 `User-Agent` 前缀为官方 `qoderwork/`（#40）**：`buildGatewayClientHeaders` 及衍生请求头统一使用 `qoderwork/{appVersion}`，对齐 CN 2.10.2 与 INTL 2.1.0 官方客户端实现；WebSearch 保留官方 `QwenWork WebSearch`。
- **原生按轮积分与标题同步请求头净化**：`fetchTurnCreditUsage` 直接复用 `buildGatewayClientHeaders`，不再覆写拼接宿主平台的 `User-Agent` 或附带官方不发的 `x-client-source` / `x-mule-language`；会话标题同步同样移除 `x-client-source`。
- **补齐 OpenAPI `X-Request-Id` 与语言头**：新增 `buildOpenApiClientHeaders`，为账户上下文、钱包/额度、多身份与令牌刷新/换取等 OpenAPI 请求统一附带 `X-Request-Id`，并在 `account-context` 按站点补齐 `X-QwenWork-Language`。
- **收口包简介与多语言描述**：移除 `package.json` 及 `locale/*.json` 中易滞后的小版本号，由 `src/shared/sites.ts` 单源维护；补充跨平台指纹、原生按轮详情及 OpenAPI 请求头防回归测试。

## [v4.1.2](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v4.1.1...v4.1.2)

### 修复与契约对齐

- **国际版 `deepseek-flash` 图片输入兼容（#39）**：在 `chat-modes-v2` 目录解析中为国际版 `deepseek-flash` 增加 `supportsImages` 兼容覆盖，解决上游目录误报 `is_vl: false` 导致无法发图的问题。
- **目录能力解析对齐双端客户端**：先合并 `server_model` 再统一读取模型字段；`supportsImages` 支持 `vision` 别名，`isReasoning` 支持回退读取 `thinking_config.enabled`。
- **双端客户端指纹与请求头对齐**：国内版升级为 `2.9.4-26122601`，国际版独立为 `2.1.0-26120204`，双端默认 `X-QwenWork-App-Mode` 统一为 `standard`；MaaS 模型与搜索请求补齐 `X-QwenWork-App-Mode` 及同轮稳定的 `x-mm-client-trace-id`。
- **联网搜索保留完整正文**：`runMaasWebSearch` 独立保留 `content` 与 `mainBody`，不再因存在 `content` 而丢弃 `mainBody`。
- **Device Flow 轮询健壮性**：轮询请求补齐 `X-QwenWork-*` 与 `X-Request-Id` 请求头，识别 `x-device-flow-state` 终态错误，并对 502/503/504 最多重试 3 次（遵守 `Retry-After`）。

## [v4.1.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v4.1.0...v4.1.1)

### 优化与修复

- **隐藏不可用的会话累计列**：原生按轮积分接口不返回会话级汇总，每轮回答末尾不再显示无意义的 `会话累计: --`，仅展示 `请求`、`积分` 与刷新按钮。
- **跨端身份切换隔离与客户端缓存失效**：检测到同账号槽位在外部发生身份切换时自动重置账号运行时与身份代际；在客户端切换账号或身份时主动清空按轮账单缓存并触发重新拉取，客户端缓存改为 100 条 LRU 上界。

## [v4.1.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v4.0.1...v4.1.0)

### 账号与额度

- 企业账号改用 `/api/v2/quota/usage`，分别展示用户额度、组织限制、加购包与共享包，不再读取个人钱包。重置日期或个人钱包暂不可读时，仍可查看主额度。

### 按轮计费与搜索

- 仅显示已确认扣费，未结算不视为免费，交易次数未知时显示 `--`。每个账号最多并发读取两条详情，缓存最近 100 条结果。
- 模型按轮携带请求组标识。搜索仅在显式提供匹配的账号、站点及会话上下文时继承轮次；当前 DSH 默认搜索独立发送，按轮金额可能不含搜索等工具费用。

### 修复

- 修复 OpenAI Chat 标题请求同时发送两种输出上限的问题，取目录和调用方有效上限中的较小值。
- **按轮积分改用千问办公原生按轮详情接口**：每轮回答末尾的积分读取切换到 `/user/billings/sessions/{sessionId}/turns/{turnId}/details`，使用与请求相同的确定性 `x-mm-client-request-id` 查询，解决旧会话账单接口对真实会话返回 403 导致的 `LEDGER_DENIED` 与积分不可读问题。
- **多账号与子任务按轮归集**：按账号分别查询根会话与已登记子任务的按轮金额、交易次数并合并展示；原生接口不返回会话级汇总，`sessionTotalAvailable` 标记为 `false`，客户端「会话累计」显示 `--`。
- **不再回退旧会话账本**：根会话或子任务按轮读取失败时只展示已成功读取的部分并标记 `incomplete`；401/403/429 后按账号暂停自动读取（429 遵守 `Retry-After`），可手动刷新。

### 文档与测试

- 更新 [配置文档](docs/configuration.md) 与 [README](README.md) 的按轮积分说明；按轮读取测试改为原生接口语义，覆盖跨站点、多账号、父子轮次不同、延迟结算、分页交易总数、权限拒绝与并发 429 冷却。

## [v4.0.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v4.0.0...v4.0.1)

### 内部实现精简

- **保持千问办公原生契约语义，精简插件实现**：以行为等价为前提收敛协议目录解析、四协议驱动公共逻辑、鉴权/账户/HTTP 公共实现、runtime 配置与状态构造、宿主路由/适配器/标题同步/图片/账单逻辑以及客户端组件重复代码，移除未引用导出与零引用文案。
- 源码由 18,586 行降至 17,366 行（净减少 1,220 行）；不改变公开 API、请求头/协议路径、错误分类与响应文案。

### 工程与测试

- 全量 `npm run check` 通过（lint、typecheck、build、verify 与离线测试 213/213 通过）；`chat-modes-v2` 解析器另通过新旧实现 8,000 组随机载荷差分校验。

## [v4.0.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.7.0...v4.0.0)

### 破坏性变更：要求 DSH `^0.4.0-rc.1` 与 `dsh-provider-ui@2.0.1`

- **最低宿主与生态版本提升**：`engines.dsh` 与全部 `@deepseek-ai/dsh-*` peer 依赖收口至 `^0.4.0-rc.1`，对齐 `@deepseek-ai/cordis@^4.3.0`、`@deepseek-ai/schemastery@^3.21.0` 与 `dsh-provider-ui@2.0.1`，不再兼容 DSH `0.3.x` 与 `0.4.0-alpha.*`。
- **宿主侧全面切换原生 DSH RC1 契约**：
  - 移除已弃用的同步会话事件读取（`snapshotEvents` / `eventAt`）与同步 `sessionProjections.register` 兼容，全面改用异步 `session.readEvents(session.inheritedEventCount)`；
  - [dsh-services.ts](src/host/dsh-services.ts) 收口为纯类型模块扩展聚合，移除手写 `Optional*` / `*Like` 结构包装与宽松 `HostContext` 覆写，宿主路由、凭据存储、附件管道、联网搜索、停滞续跑与会话标题同步全部直接对齐 DSH RC1 原生接口与事件联合（移除 RC1 不存在的 `turn/abort` / `turn/error` 事件分支）；
  - 首次子任务请求等待自身事件读取完成后再绑定账单，且支持取消信号中断、`auto-review` 跳过多余读取、`activeTurn()` 复用单次日志读取、无标题根会话在 `sessionTitle` 在线时跳过多余 `readEvents()`；
  - 按 DSH 0.4 升级指南将停滞续写消息的 `MessageSourceMap` 声明迁移至 `@deepseek-ai/dsh-llm/types`（[#36](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/36)）。
- **客户端侧迁移至 `dsh-provider-ui@2.0.1` 与 DSH 原生槽位契约**：
  - 全部客户端槽位改用 DSH 原生 `locale: 'settings.qwenwork'` 注入响应式 `props.t`，移除模块级可变全局翻译器单例与 `ctx.effect?.` / `ctx.get?.` 兼容；
  - `PluginCard`、`TurnBillingBadge`、`ComposerCredits` 收紧至原生 `DshSettingsPageProps`、`DshTurnTailSlotProps` 与必填 `useProjection`，并精简 `buildUiMessages()` 为仅保留 3 项插件差异文案，其余复用 `dsh-provider-ui@2.0.1` 内置中/英文案。

### 每轮积分账单读取修复（[#35](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues/35)、[#37](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/37)）

- **修复多账号/子任务读账失败被误显示为 0 积分**：当任一账号或子任务账单读取失败时，不再被其他账号的空账本或旧缓存掩盖为已确认的零消费；保留已成功读取的金额并显式标记账单不完整（`incomplete` / `LEDGER_UNAVAILABLE` / `LEDGER_DENIED`），不足 `0.01` 的非零积分不再格式化为 `0.00`。
- **整合 [#37](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/37)**：保持 `readBillingLedgers()` 的 `Map` 公开返回类型，新增详细读取结果（`readBillingLedgersDetailed()`）、脱敏日志、按凭证隔离的 401/403 权限拒绝处理与 429 冷却退避，并提供独立的历史轮次只读核验脚本 [check-turn-credit.ts](scripts/check-turn-credit.ts)。

### 工程与测试

- `devDependencies` 中 47 个 `@deepseek-ai/dsh-*` 统一锁在 `0.4.0-rc.1`、`zod` 统一去重至 `4.6.6`，补齐子任务异步读取竞态/中止与客户端原生槽位 `locale` 契约测试（213/213 通过）。

## [v3.7.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.6.0...v3.7.0)

### 联网搜索并发调度与有界 429 恢复（[#34](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues/34)）

- **统一按账号请求调度与搜索队列**：
  - 新增独立于 DSH 的 FIFO [请求调度器](src/runtime/scheduling/request-scheduler.ts)与按账号隔离的 [联网搜索执行器](src/runtime/web-search-executor.ts)，联网搜索固定归入 `tool:web-search` 桶（默认并发 `1`、排队上限 `32`），与模型 `model:<bucket>` 桶完全隔离；原模型节流同步迁移至同一套每账号调度器，并保留既有模型别名大小写与桶间隔优先级。
  - 暴露独立的实时热更新配置组 `webSearch`（`maxConcurrency`、`minIntervalMs`、`maxRetries`、`totalTimeoutMs`），不依赖 `pacing.enabled` 开关，仅共享 `pacing.cooldownBufferMs` 冷却缓冲；不硬编码未经验证的固定 RPM 限制。
  - 调度分为容量预留与发包前原子复检两阶段，将 T2 凭据签发与 VPC TLS 连接准备移至发包间隔计时之外，确保慢签发或并发冷却不会破坏最小发送间隔或穿透共享冷却。
- **有界 429 冷却、401 立即失效与全链路预算**：
  - 搜索阶段收到真实速率限制 429 时，在释放并发许可前记录共享冷却（遵循 `Retry-After` 小数/整数秒及冷却缓冲，无提示时采用约 2 秒起步的带抖动退避），最多重试 1 次；收到 401 时立即定向作废被拒绝的 T2 凭据，避免排队搜索重复复用旧令牌，403 与余额/配额不足不触发重签或搜索重试。
  - 统一上游失败元数据分类（`classifyUpstreamKind` / `parseHttpFailure`），在截断脱敏前基于完整响应体区分限流与自然语言余额不足（如 `Insufficient Balance`），响应体异常断流时仍保留 HTTP 状态、`Retry-After` 与请求标识。
  - 从宿主 `WebSearchProvider` 与 `SiteRuntime.runWebSearch` 入口起计算绝对截止时间，覆盖账号解析、凭据读取、排队、T2 签发、VPC 准备、HTTP 请求与退避重试全阶段；隔离 `MaasSessionBroker` 单调用方取消，防止误伤共享签发或脏写缓存。

### 适配 `dsh-provider-ui@1.5.0` 与 DSH `v0.4.0-alpha.2`

- **DSH `v0.4.0-alpha.2` 契约对齐（向后兼容 `0.3.x` / `0.4.0-alpha.1`）**：
  - `devDependencies` 升级对齐 DSH `0.4.0-alpha.2`（及 `cordis@4.2.2-alpha.4`、`cordis-plugin-loader@1.2.2-alpha.4`、`schemastery@3.20.2-alpha.4`），核对 `v0.4.0-alpha.1/2` 升级指南确认零破坏项，并补充 `@deepseek-ai/dsh-attachment` 新增 `ImageAttachmentRef.coordinateSpace` 在定价与上游序列化请求中完整透传的契约测试。
- **客户端升级至 `dsh-provider-ui@^1.5.0`**：
  - 移除自建 `Layout.tsx` 中的 `Caption`，全面改用公开的 `Text` 原语；模型开关报错与浏览器登录等待提示改用 `Notice` 原生 `action` 槽位；
  - 移除账号与重命名表单 `<Row>` 中 4 处冗余输入框包装 `<div>`，直接复用新版零优先级弹性控制盒与统一高度令牌，并为「PAT 添加」输入框补齐失焦自动隐藏（`hideOnBlur`）；
  - 为设置与模型开关的 `useOptimisticSettings` 补齐 `rejectedMessage` 本地化文案，并引入新版 `TurnUsageLine` 的 `user-select: text` 样式以兼容 DSH `0.4.0-alpha.2` `TurnTailNodeView`。

### 工程与测试

- 补充请求调度器、搜索并发串行/冷却/401 失效/预检超时、错误分类、VPC 准备、`coordinateSpace` 透传以及 `dsh-provider-ui@1.5.0` 契约等测试（209/209 通过），并更新配置与架构文档。

## [v3.6.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.5.1...v3.6.0)

### 界面交互与 `dsh-provider-ui@1.3.0` 适配

- **设置页全面改为乐观即时更新**：
  - 将「对话偏好」（上下文窗口档位、自动续跑）、「账单记录」（会话名称同步、每轮积分显示、账单归集方式与窗口时长）及「账号隐私」（共享对话数据）迁移至 `dsh-provider-ui@1.3.0` 的 `useOptimisticSettings`，移除底部 `DirtyBar` 显式保存/放弃栏，点击即时生效并按手势顺序串行提交；
  - 全局偏好状态提升至面板顶层，切换站点或标签页不打断已发起的写入；每行接入 `SettingsRow` 的 `busy`、行内 `role="alert"` 错误提示与一键 `onRetry` 重试，单行失败仅回滚该行而不锁定其他设置项；
  - 切换账单归集方式至「固定窗口」且原窗口为 `0` 时自动原子提交 `15 分钟` 默认值，窗口时长子行采用 `SettingsRow sub` 原生缩进层级；
  - 模型列表启停开关同样收敛至 `useOptimisticSettings`，失败自动回滚并在可关闭错误提示中提供一键重试。
- **适配新版 `dsh-provider-ui@^1.3.0`（支持 DSH 0.3 / 0.4）**：
  - 对话输入框积分胶囊启用 `compact="auto"`（移动端窄屏自动收起文字保留圆点与进度条）并通过可选 `pluginNavigation` 注入弹层底部「设置」直达入口；
  - 模型目录支持首次加载骨架（`loading`）与「仅看已启用」快捷筛选（`showEnabledFilter`）；
  - 每轮积分组件改用官方 `readTurnTailData` 读取 `turn-tail` 路由数据；
  - PAT 密钥输入框启用失焦自动隐藏（`hideOnBlur`），账号/身份瞬态错误提示支持关闭（`dismissible`）；补齐 `retry`、`dismiss`、`settings`、`enabledOnly`、`matched` 等多语言文案键。

### 工程与测试

- 清理已废弃的 `settings-draft.ts`，更新配置文档与首页说明，并补充设置页乐观即时更新、行内错误回滚与重试、隐私开关乐观重试、模型骨架与筛选及移动端紧凑积分胶囊等客户端组件测试（165/165 通过）。

## [v3.5.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.5.0...v3.5.1)

### 修复与可靠性

- **修复长会话账单分页与明细计数（[#33](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/33)）**：
  - 修正 `/user/billings/sessions/{id}` 按时间从旧到新分页的游标遍历逻辑，不再因首页出现旧轮次而提前停止翻页，解决长会话（>10 轮）较新轮次积分漏读问题；
  - 明细被截断时优先读取 `details_pagination.total_transactions`（兼容 snake/camel 命名），缺失时回退累加 `details[].transaction_count`，避免请求次数少算；
  - `SiteBilling` 截断缓存按 `maxPages` 上限判定覆盖：同上限或更低上限在 TTL 内直接复用缓存（避免超长会话 >200 轮时反复击穿缓存），仅当请求更深页数时重新拉取。
- **支持冷历史会话解析并加固缓存（[#33](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/33)）**：
  - 重启后打开的历史会话不再活跃在 `ctx.sessions` 时，自动通过可选的 DSH `sessionQuery.readSession()` 读取持久化日志快照解析会话头与轮次窗口（旧版 DSH 无该服务时安全回退）；
  - 将冷会话的 `header` 与 `turnHistory` 合并至单次读盘 LRU 缓存并进行并发请求去重，同一冷会话的多次/并发轮次查询只触发一次日志回放；当会话恢复活跃、产生新事件或释放时自动清理冷缓存。

### 协议适配与测试

- **同步 QwenWork `2.9.2-26122405` 客户端指纹**：更新网关请求头中的版本与构建号（`X-QwenWork-Version` / `X-QwenWork-Release-Version` / `X-QwenWork-Build`），并同步包描述与多语言文案。
- 补充冷会话单次读盘缓存与并发去重、`SiteBilling` 截断缓存按 `maxPages` 覆盖、明细截断计数以及 `2.9.2-26122405` 指纹头断言测试（165/165 通过）。

## [v3.5.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.4.3...v3.5.0)

### 同一站点保存和切换多个独立账号（[#32](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues/32)）

- 在 **设置 → 千问办公 → 账号与额度** 通过浏览器或 PAT 添加账号。国内版和国际版各有独立列表，支持查看额度、备注、重新登录、设为当前和单独移除。个人／企业身份切换仍在一个账号内完成。
- **每站一个活动账号，不按会话固定。** 添加新账号后会自动使用它。切换不改变已经开始的模型请求；之后的请求（包括旧会话的后续请求）使用新的活动账号。发送前请确认输入框旁的账号和余额。
- 各账号独立维护凭据、MaaS 会话、模型目录、额度和限流状态。重新登录时若无法确认是原账号，不会覆盖已有凭据。历史账单按轮次 ID 优先匹配，同一轮涉及多个已保存账号时合计实际消耗，不合并可用额度。
- 独立 CLI 新增 `accounts list/use/rename/remove`、`--account` 和 `--alias`。原有 v3 单账号记录可直接读取，后续写入采用 v4 格式，无需为升级重新授权。请勿用旧版插件或 CLI 写入已升级的凭据库。

## [v3.4.3](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.4.2...v3.4.3)

### DSH `v0.4.0-alpha.1` 契约适配（兼容 `0.3.x`）

- **兼容版本范围升级**：将 `engines.dsh` 与全部 `@deepseek-ai/dsh-*` `peerDependencies` 扩展为 `^0.3.0-rc.1 || ^0.4.0-alpha.1`（同时扩充 `@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` peer 范围），解除 DSH `0.4.0-alpha.1` 插件管理器的 `incompatible-version` 门禁，并保持对 DSH `0.3.0-rc.1+` 的完全向后兼容。
- **对齐 `dsh-llm` 0.4 诊断身份契约**：
  - 新增 `pickResponseIdentity`，将网关响应头中的 `requestId`（`x-request-id` / `x-qoder-request-id` / `request-id` / `x-dashscope-request-id`）与 `traceId`（`x-mm-trace-id` / `x-trace-id` / `eagleeye-traceid`）精确分离，同时保留 `pickRequestId` 向后兼容；
  - 将 `ProviderRequestId` 与 `ProviderTraceId` 同时透传至成功的 `StreamChunk['finish']` 以及全部失败路径的 `LlmError`（含非 2xx、`STREAM_CLOSED`、`EMPTY_RESPONSE`、超时、中断、传输错误），并在 DSH 0.3 运行时上避免对 `LlmError` 做冗余包装。

### 工程与测试

- `devDependencies` 对齐 DSH `0.4.0-alpha.1`（及 `cordis@4.2.2-alpha.3` / `schemastery@3.20.2-alpha.3`）以直接针对 0.4 真实类型做编译校验；补充 `requestId`/`traceId` 透传及真实 `LlmRuntime` `fitOutputCap` 输出上限自适应集成测试（148/148 通过）。

## [v3.4.2](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.4.1...v3.4.2)

### 协议适配与优化

- **同步 QwenWork `2.9.1-26122201` 客户端指纹**：更新网关请求头中的版本与构建号（`X-QwenWork-Version` / `X-QwenWork-Release-Version` / `X-QwenWork-Build`），并同步包描述与多语言文案。
- **基于确定性 `x-mm-client-request-id` 的精确轮次计费归因**：
  - 统一导出 `deterministicRequestId` / `deterministicTurnRequestId` / `deterministicWindowRequestId`，由请求发送端与账单归因端共用同一计算口径；
  - `TurnBillingMatch` 置信度阶梯升级为 `exact > span > index > none`：`turn` 模式下优先按主会话及共享轮次子任务（如 `auto-review`）的确定性 `turn_id` 直接命中，同时无重复折叠时间窗内的委派子智能体行，即使缺少 `spans` 或结算时间漂移超窗仍可精确归因；
  - 回退 `span` 时按邻轮确定性 `turn_id` 剔除延迟落账的相邻轮次行，防止免费或未结算轮次被邻轮污染；客户端将 `match: 'exact'` 按精确值展示。

### 工程与测试

- 补充 `2.9.1-26122201` 指纹头断言、确定性 `turn_id` 精确归因与延迟邻轮防串行、以及 `TurnBillingBadge` 的 `exact` 展示单测（147/147 通过）。

## [v3.4.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.4.0...v3.4.1)

### 修复

- **杜绝非 QwenWork 会话、混用会话与分叉继承轮次误显全 `0` 并外发账单查询**：
  - 客户端读取 `turn.data.get('turn-tail')?.tokenUsage?.routes` 做快速过滤，非 QwenWork 轮次直接返回 `null`（零请求），命中时透传精确站点（`cn` / `intl`）。
  - 宿主在 `readTurnHistory` 中结合 `request/context`、`assistant/attempt`、`assistant/message` 生成逐轮 `turnSites`（不再误在 `step/start` 污染下一轮），当本轮不属于 QwenWork 时一律返回不可重试的 `NOT_BILLED`（即使会话已绑定过 QwenWork、客户端传入 `siteId` 或为分叉会话继承轮次）。
  - 客户端收到 `NOT_BILLED` 直接隐藏该行，并严格保留 QwenWork 免费（`flash`）轮次显示 `0` 的行为。
- **消除「积分」归属歧义**：`TurnUsageLine` 的 `leading` 明确标示 `QwenWork` / `QwenWork (.ai)`。
- **修正统计口径与边界**：
  - `sessionCredits` 与 `sessionRows` 同样合并 `subtasks`（含 `auto-review`），避免出现「本轮积分 > 会话累计」；
  - `match: 'index'` 仅在对应站点的 QwenWork 轮次列表内对齐下标，防止混用会话串行错位；
  - 移除 2 分钟空账本长缓存（统一 20s TTL），解决 `flash` → `pro` 切换后的结算卡顿；
  - `fetchBillingLedger` 仅在后续页明确返回有限数值时更新 `sessionAmount`，防止首页总额被覆盖为 `0`。
- **契约与交互完善**：
  - `turnHistory` 改用 `readEvents(from)` 替代已废弃的 `snapshotEvents()`；
  - 客户端结算轮询尊重 `error.retryable`，避免对 `NOT_BILLED` 等错误反复重试；
  - 缓存或部分子任务读账失败时，在 tooltip 与 `warn` 色阶显示错误，不再静默吞掉；
  - 宿主 `GET /billing/turn` 强制执行 `billing.perTurn` 开关，设置页保存后立即通知已挂载组件刷新显示状态。

## [v3.4.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.3.0...v3.4.0)

### 新增

- **每轮积分显示**：`billing.perTurn` 默认开启（高级设置 → 账单记录）。插件按网关会话 UUID 读取 `/user/billings/sessions/{id}`（游标分页、按 `olderThanMs` 早停），直接基于会话事件日志中的已闭合 `turn/start`–`turn/end` 窗口（按 `session.seq` 缓存）归因扣费，在每轮回答末尾（`conversation.chat.turnTail`）通过 `dsh-provider-ui` 的 `TurnUsageLine` 右对齐显示 `请求`、`积分`、`会话累计` 及手动刷新按钮。标准模型（flash 等）免费轮次显示 `0`；归不到账单行显示 `--` 并标注「未归因」；读不到账单才提示「积分暂不可读」。
- **精简积分胶囊弹层**：升级至 `dsh-provider-ui@^1.2.0`，使用正式 `refreshPlacement="header"` 与 `showClose={false}` API，将刷新按钮移至标题栏右侧并移除冗余关闭按钮与底部按钮行，同时保持弹层标题 `aria-label` 不受按钮文案污染。

### 修复与可靠性

- 多站点默认开启时按结果质量优选候选站点（有行 > 合法空账本 > 失败），避免重启后打开国内版免费（`flash`）历史会话被未登录国际版的错误覆盖。
- `billing.perTurn` 关闭时在首次读取设置完成前保持 `undefined`，消除首屏竞态请求。
- `fetchBillingLedger` 改用 `Set` 去重，仅在 `has_more` 为真且达到页数上限时标记 `truncated`，避免恰好拉满 20 页时误判截断；`x-mule-language` 按站点传 `zh-CN` / `en-US`。
- 显式引用 cosmokit `Dict` / `Volatile` 类型以修复 pnpm 布局下的 `TS2742` 声明生成问题。

### 已知边界

- **国际版（`qwenwork.ai`）未用真实账号实测**：账单接口路径与响应字段仅在国内版 `qwenwork.cn` 实测验证过。
- 子智能体与 `auto-review` 的计费会话绑定仍在内存中，重启后历史轮次暂不能回补此前已完成子任务的扣费行。

感谢 [@dd-luka](https://github.com/dd-luka) 反馈 [#29](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues/29) 并提交参考实现 [#30](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/30)、[#31](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/31) 以及上游 [dsh-provider-ui#1](https://github.com/AlaIchhe/dsh-provider-ui/pull/1)。

## [v3.3.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.2.2...v3.3.0)

### 新增

- **账单归集**：高级设置新增「账单记录」。`billing.mergeMode` 默认 `turn`，按 DSH 真实轮次归集，轮次未知时逐请求记录。也可选 `none` 不合并，或 `window` 使用固定窗口（`billing.mergeWindowMs` 默认 `900000`，即 15 分钟；面板可选 5、10、15、30 分钟，旧配置的非预设档位仍保留）。
- **子智能体独立归集**：按顶层会话区分普通子智能体和审查，兼容内置 `purpose: auto-review` 与旧版审查子会话，保留真实模型缓存身份。
- **会话名称同步**：`billing.syncSessionTitle` 默认关闭，开启后才向千问办公发送标题，包括自动标题、可能含首条消息片段的回退标题及子智能体名称。与账号数据共享设置独立；注册与改名分开处理，失败不阻塞对话。

### 隐私与可靠性

- 账号或组织切换后，旧会话的标题同步任务失效。修复快速改名后标题回退丢失的问题，校验远端会话身份和创建时间。
- 对齐千问办公的数据共享说明：关闭共享后，数据不用于模型训练和产品改进，设置从下一个任务开始生效。

感谢 [@dd-luka](https://github.com/dd-luka) 提交 [#26](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/26)、[#27](https://github.com/AlaIchhe/dsh-qwenwork-connect/pull/27) 并反馈 [#28](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues/28)。

## [v3.2.2](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.2.1...v3.2.2)

### 协议适配与优化

- **同步 QwenWork `2.8.0-26121801` 客户端指纹**：更新网关请求头中的版本与构建号（`X-QwenWork-Version` / `X-QwenWork-Release-Version` / `X-QwenWork-Build`），并同步包描述、多语言文案与架构文档。
- **支持 `responses_reasoning_text` 与明文推理条目回放**：对齐 QwenWork `2.8.0` 的 `normalizeResponsesReasoningText` 规则，解析服务端 `responses_reasoning_text` 及 `harness_config`（`schema_version: 1`）能力标记并与 `statelessReasoningSummary` 保持互斥；`openai/responses` 驱动在保留 `reasoning` 条目 `content`（`reasoning_text` 块）回放与匿名条目去重的同时，按明文推理模式发送 `reasoning: { effort }`。
- **补齐图片单边 `8000px` 尺寸钳制**：对齐 QwenWork `2.8.0` `MANAGED_NATIVE_IMAGE_LIMITS`（4 MiB/张、12 MiB 总计、10 张、单边 ≤ 8000px、总像素 ≤ 32MP），`fitPixelBudget` 同时按总像素与单边上限等比缩放，避免极端长宽比长图超出上游单边限制。

### 工程与测试

- 补充 `responses_reasoning_text` 目录解析/互斥、`openai/responses` 明文推理 `content` 回放与去重、图片单边 `8000px` 钳制及 `2.8.0` 指纹头单测（105/105 通过）。

## [v3.2.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.2.0...v3.2.1)

### 协议适配与修复

- **同步 QwenWork `2.7.1-26121701` 客户端指纹**：更新网关请求头中的版本与构建号（`X-QwenWork-Version` / `X-QwenWork-Release-Version` / `X-QwenWork-Build`），并同步相关描述与注释。
- **修复 Kimi 模型 `statelessReasoningSummary` 判定**：对齐 QwenWork `2.7.1` 客户端逻辑，依据 `model_variant` 与本地化显示名识别 Kimi 系列模型并自动启用无状态推理模式，替代服务端并未下发的 `stateless_reasoning_summary` 字段猜测。
- **完善 `chat-modes-v2` 目录解析**：补充促销对象 `prommotion` 拼写容错，以及顶层 `default_context_window` 与数组形态 `available_context_windows` 的上下文档位解析。

### 工程与清理

- 清理经 `2.7.1` 源码核实确认冗余的响应字段猜测：收紧 `/v1/access-tokens/exchange`（`expires_at`）、`/api/v1/deviceToken/refresh`（`device_token` / `token`）、`PATCH /api/v1/adapter/user/account-settings`（`data_sharing_mode`）以及 Gemini 线协议标识（`gemini`）。
- 更新指纹头测试并补充 Kimi 无状态推理、`prommotion` 与数组上下文档位单测。

## [v3.2.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.1.2...v3.2.0)

### 界面与交互

- **模型开关改为乐观更新**：设置页「模型」中勾选或取消模型立即生效，不再等待保存请求返回，也不会在保存期间禁用整组开关。写入请求按顺序合并最新目标状态，失败时自动回滚并显示错误。
- **移除“至少保留一个启用模型”限制**：客户端与宿主路由不再阻止停用最后一个模型；`enabledSites: []` 现在也真正表示不启用任何站点。停用模型只是从模型选择器中隐藏，可在设置页随时重新启用。
- **停用模型不再拒绝旧会话请求**：移除适配器的 `isDisabled` 检查；已选中被停用模型的旧会话会继续请求原模型，行为与 `dsh-antigravity-acp` 一致。

### 模型目录与兼容

- **对齐 QwenWork 客户端目录解析**：`chat-modes-v2` 解析允许 `schema_version` 变化并以 v2 语义解析，接受空模型目录，未知协议字段回退到 `openai/chat-completions`；仍跳过上游停用、无效与重复条目。
- **凭据与附件错误不再静默吞掉**：`hasCredential()` 传播凭据存储错误，图片/文件路径解析传播附件错误，便于在设置页与模型选择器中看到真实故障。

### 工程与清理

- 删除 `FileCredentialStore` 的符号链接/硬链接拒绝检查及对应错误码，与 DSH 本地凭据存储的信任模型保持一致。
- 精简 SSE 解析、性能统计、附件服务能力探测及 Cordis/Node 必然存在方法上的多余防御式判断；同步更新相关文档与测试。

## [v3.1.2](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.1.1...v3.1.2)

### 界面与适配

- **适配 `dsh-provider-ui@^1.1.2`**：升级客户端 UI 组件库至 `1.1.2`。恢复输入框配额胶囊（`ComposerQuotaPill`）内置迷你进度条展示（在额度有效时按 `percent` 自动渲染，未登录/不可用时自动隐藏），同步获得 `Field` 与浮层组件无障碍标签修复；补充组件测试校验胶囊内进度条渲染与未登录隐藏行为。

## [v3.1.1](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.1.0...v3.1.1)

### 界面与适配

- **适配 `dsh-provider-ui@^1.1.1`**：升级客户端 UI 组件库至 `1.1.1`。模型列表行不再在显示名下方额外渲染原始模型 ID，减少设置页视觉噪声；补充组件测试校验原始 ID 不再展示，其余设置页、配额与槽位行为保持不变。

## [v3.1.0](https://github.com/AlaIchhe/dsh-qwenwork-connect/compare/v3.0.1...v3.1.0)

### 界面与适配

- **适配 `dsh-provider-ui@^1.1.0`**：升级客户端 UI 组件库至 `1.1.0`（`peerDependencies.react` 对齐 `^19.3.1`），适配 `ctx.inject(['slots', 'theme', 'uiResponsive'])` + `slots.inject` 生命周期、`DshSettingsPageProps` 双入口联合契约与插件内嵌配置只读态（`readOnly`），补齐 `confirm`/`disabled`/`stale` 内置文案中英文覆写，以及输入框配额胶囊加载态中性 `idle` 色调。
- **重构三页设置界面并清理噪声**：
  - 共享顶栏移除冗余副标题与双层切站条，保留「标题 + 切站器」单行顶栏，并为「账号与额度」「模型」「高级设置」3 个 Tab 补充线性图标及加载/错误兜底提示。
  - 账号页去除外层 `<Card>` 套娃与手写分隔线，改用原生扁平 `SettingsGroup` / `SettingsRow` 布局；移除 `MaaS` 地址、连通性探测开发按钮与实测性能分组；精简积分进度条与额度明细（隐藏 0 余额项、单桶不重复画分条、格式化重置时间）；修复身份切换区重复标题并去除内部 `target` / 原始状态枚举泄露。
  - 模型页移除顶部 `chat-modes-v2` 提示、每行底层协议标签（`Anthropic` / `OpenAI` / `Responses` / `Gemini`）及冗余营销标签，仅保留规格摘要与默认/促销徽标。
  - 高级设置页将上下文窗口档位 4 选 1 统一为 `SegmentedControl`，精简只读数据共享策略为单状态 Tag + 描述，移除矛盾的“恢复默认”行、误用的警告 `note` 及底部配置文件脚注。

### 修复

- **模型选择器去重促销徽标（#25）**：`formatModelDisplayName()` 不再将 `promotion.badge` 拼入模型显示名，统一交由 `LlmModelInfo.badge` 通道渲染，避免模型选择器出现双份促销标签。
- **加固设备码登录与个人身份切换**：校验设备码登录轮询绑定，拒绝未绑定或错绑凭据落盘；在多身份目录中恢复独立的个人版身份（`c_site_user`）展示与切换；Cordis Loader 热更新配置时同步刷新 DSH 重试策略快照。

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
