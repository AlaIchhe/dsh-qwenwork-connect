# 技术架构

[返回首页](../README.md) · [版本变更](../CHANGELOG.md) · [在 GitHub 浏览本文及源码](https://github.com/AlaIchhe/dsh-qwenwork-connect/blob/master/docs/architecture.md)

`dsh-qwenwork-connect` 在 DSH 宿主进程中注册原生 `LlmAdapter`。宿主负责调用模型，千问办公（QwenWork）提供账号、模型目录和推理服务。插件直接请求千问办公的 MaaS 模型网关，不需要额外启动本地代理。

```mermaid
flowchart LR
    UI[设置面板与输入框] -->|站点状态和操作| Web[DSH WebServer]
    Web --> Runtime[按站点创建的 SiteRuntime]
    LLM[DSH 模型服务] --> Adapter[QwenWorkLlmAdapter]
    Adapter -->|解析模型并准备消息| Runtime
    Runtime -->|账号和模型目录| Site[千问办公站点]
    Runtime -->|按协议编码和解析| Driver[协议驱动]
    Runtime <-->|模型请求与流式响应| MaaS[MaaS 模型网关]
```

## 模块边界

- [站点运行时](../src/runtime/site-runtime.ts)是 Host 与独立调用方共用的入口。它管理登录和退出顺序，把凭据续期、账号与隐私、目录、模型网关和性能统计分别交给同目录下的模块。性能统计按站点和模型各保留最近 20 个样本，不作为账号额度使用。
- [配置解析](../src/runtime/config.ts)与[模型偏好](../src/runtime/model-preferences.ts)采用声明式规格表统一负责默认值、单位换算、校验、局部写入与模型开关。[宿主配置](../src/host/config.ts)只负责 Schemastery 绑定。Core 与 CLI 不能导入 Host，构建时会检查依赖图并输出 `.d.ts` 类型声明。
- [VPC 传输层](../src/runtime/transport.ts)按 TLS 配置（`caCertPath` + `insecureTls`）懒加载并复用单个 `undici.Agent`，同时服务同一 VPC 下的网关与 MaaS 多个端点，避免交替请求时反复重建连接池。
- [客户端界面](../src/client/components/PluginCard.tsx)拆分为账号与额度（`AccountSection`）、多身份切换（`IdentitiesSection`）、模型管理（`ModelsSection`）与高级设置（`SettingsSection`），共用 `useAbortableActions` 卸载/切站取消保护与 [客户端状态库](../src/client/status-store.ts)。

## 站点、身份与登录状态

[宿主入口](../src/host/index.ts)为每个启用的[站点](../src/shared/sites.ts)创建一个 `SiteRuntime`。国内版 `qwenwork` 和国际版 `qwenwork-intl` 共用适配器，但各自维护登录状态、模型目录、账号概览和会话缓存。

在设置面板**切换站点**只会改变当前查看的站点。**切换身份**则是在当前站点切换个人或企业团队，插件会清空账号概览、隐私策略和模型会话的缓存，并请求刷新模型目录。

[设置面板](../src/client/components/PluginCard.tsx) 通过[宿主路由](../src/host/routes.ts)发起浏览器授权或 PAT 登录。两种登录方式都由宿主管理凭据。独立 CLI 与面板的区别在于存储位置，而非登录方式：

| 入口 | 凭据来源 | 如何判断是否已登录 |
| --- | --- | --- |
| [DSH 插件](../src/host/dsh-credential-store.ts) | 优先使用宿主 `credentials` 服务；仅当服务不存在时才使用文件 | 查看对应站点的「账号与额度」或输入框旁的余额胶囊 |
| [独立 CLI](../src/cli/login.ts) | 使用本地文件 | CLI 的 `status` 只反映它所读取的文件 |

[宿主路由](../src/host/routes.ts)采用声明式路由表，严格要求 DSH 0.3 WebServer 鉴权通过的 `owner` 身份（拒绝缺失或非 `owner` 的 peer，返回 `403`），对不匹配的 HTTP 方法返回 `405` 与 `Allow` 响应头，并将客户端断开事件自动传播为请求级 `AbortSignal`。凭据文件损坏时会显式返回错误状态，不再静默伪装为未登录。

因此，宿主启用了凭据服务时，即使其中没有该站点的登录记录，插件也不会自动导入 CLI 的登录状态。要在 DSH 中使用模型，应先在面板确认对应站点已登录。

站点登录凭据和模型会话凭据承担不同职责。[会话管理器](../src/protocol/maas/session-broker.ts)按会话复用模型访问凭据，合并并发获取请求，并在后续请求到达时检查是否需要续期。它不依靠定时器在后台持续续期。

同一运行时中，新的登录或退出会取消原先的登录流程。如果本地写入已经开始，退出操作会在它结束后再清除记录，不等待远端登录完成。切换身份或退出后，旧请求不能重新填充当前账号、目录或模型会话的缓存。

## 模型为什么会出现在选择器里

1. [站点运行时](../src/runtime/site-runtime.ts)启动时尝试拉取 `chat-modes-v2`，之后每 5 分钟检查一次。并发刷新共用同一个请求。未登录时，适配器不列出该站点的模型。
2. [目录解析器](../src/protocol/catalog/chat-modes-v2.ts)校验响应结构并读取协议、图片支持、上下文档位、思考策略、计费倍率和促销信息。它按 v2 语义解析，跳过上游停用的条目，并按模型 ID 去重；协议字段无法识别时跟随 QwenWork 客户端回退到 OpenAI Chat Completions，空目录也是合法结果。
3. [适配器](../src/host/adapter.ts)在 `listModels` 中过滤本地停用的模型，设置面板仍会列出这些模型以便重新启用。停用只影响模型目录与选择器；已选中该模型的旧会话仍可继续请求，适配器不会拒绝或自动切换模型。

[目录缓存](../src/runtime/site-catalog.ts)比较模型条目和子任务路由。仅拉取时间变化不会触发目录变更通知；图片能力、上下文档位或路由变化会触发。认证错误会清空快照，其他刷新失败时可能仍看到上一次成功的目录。插件没有内置的固定模型清单。**支持某种协议不等于账号拥有该协议下所有模型的使用权。**

## 一次对话请求如何执行

适配器先根据提供方和模型 ID 定位目录条目，解析上下文窗口与推理选项，再由[消息与图片处理模块](../src/host/image-pipeline.ts)整理历史消息、工具调用、视觉图片以及 DSH 0.3 `FileBlock` 文件附件句柄。普通对话使用所选模型；仅当 DSH 请求生成会话标题且目录提供有效的 `subtask_routing.title_generation` 时，才改用该子任务指定的模型和协议。

[请求节流器](../src/host/pacing.ts)在发往上游前按「站点 + 目标桶」检查配置的最小间隔与 429 冷却窗口（仅冻结被限流的桶，不拖累同站点其它模型），`providerRetryPolicy()` 默认将重试等待上限放宽至 60 秒以承接超过 DSH 默认 10 秒上限的 `Retry-After`。

[驱动注册表](../src/protocol/drivers/index.ts)根据解析后的协议选择实现。每个驱动负责请求编码和流式事件解析，并保留下一轮工具调用可能需要的协议状态。

| 目录协议 | 驱动职责与多轮处理 |
| --- | --- |
| [`anthropic/messages`](../src/protocol/drivers/anthropic.ts) | 处理原生内容块和工具结果，保留思考签名与 `redacted_thinking`；在系统提示、工具定义和最近两轮符合条件的用户消息上设置缓存断点。 |
| [`openai/chat-completions`](../src/protocol/drivers/openai-chat.ts) | 将工具调用编码到助手消息中；该轮有推理内容时一并回传 `reasoning_content`。 |
| [`openai/responses`](../src/protocol/drivers/openai-responses.ts) | 设置 `store: false`；推理模型可回放推理条目 ID、加密内容及明文 `reasoning_text` 块。识别为 `responsesReasoningText` 时按明文推理模式请求并保留条目回放；识别为 Kimi 等无状态推理模型（`statelessReasoningSummary`，与前者互斥）时跳过这些推理条目的回放。 |
| [`gemini`](../src/protocol/drivers/gemini.ts) | 转换工具参数结构，按模型使用 `thinkingBudget` 或 `thinkingLevel`，并保留多轮调用所需的 `thoughtSignature`。 |

[模型网关](../src/runtime/model-gateway.ts)负责请求与响应头超时。[SSE 解析器](../src/protocol/sse.ts)先将字节流分帧，协议驱动再转换为统一事件。心跳和不完整的字节片段不会重置进度计时器。收到 `[DONE]` 后不再等待连接关闭；提前结束消费也会释放读取器。[流组装器](../src/host/stream-assembly.ts)按工具调用槽位拼接增量，把文本、推理、工具调用、用量和结束状态交回 DSH。这里的 `store: false` 是单个协议的请求选项，不代表账号的数据共享策略。

### 计费身份、轮次和可选标题同步

1. **计费会话**：[适配器](../src/host/adapter.ts)区分当前会话和请求用途。内置审查复用执行者的 `sessionId`，通过 `purpose: 'auto-review'` 识别；兼容旧版独立的 `auto-review: <工具名>` 子会话。审查按顶层会话独立归集，普通 `origin: 'subagent'` 子会话按顶层会话与子标题分组。`side` / `rewind` 视为独立顶层会话。计费身份用于 MaaS 桌面会话、T2 缓存和标题同步，模型的 `prompt_cache_key` 仍使用真实 DSH 会话身份。
2. **请求归集**：千问办公桌面端使用 `x-mm-client-request-id` 表示任务轮次。[适配器](../src/host/adapter.ts)默认根据 DSH `turn/start` 识别轮次；无法识别时逐请求分配标识。用户可显式选择固定时间窗口复用标识，或关闭合并。此处控制的是请求标识，并不决定服务端最终显示几行或实际扣费金额。
3. **标题同步**：[会话标题同步器](../src/host/session-title-sync.ts)与[站点运行时](../src/runtime/site-runtime.ts)只在用户授权后上报标题，按身份隔离。首次注册使用 `POST /api/desktop-sessions/report`；遇到 409 时，`GET /api/chat-sessions/{id}` 核对身份和创建时间后重试；后续改名使用 `PATCH /api/chat-sessions/{id}`。写请求成功不要求返回 JSON。该功能不额外上报任务正文，但标题可能包含首条消息片段；失败不阻塞对话。
4. **每轮消耗显示**：[账单接口](../src/protocol/account/billing-api.ts)读取站点账号 API（`GET {site}/user/billings/sessions/{vendorSessionId}`，游标分页，新到旧），与标题同步走同一身份但**不同主机**（站点域名，不是网关域名）。账单以网关侧会话 UUID 为键，因此读取前先经 `normalizeDesktopSessionUuid`（`session-<uuid>` 之类的 DSH 会话 ID 走 SHA-256 派生，取前 16 字节并写回 v5 版本位）；缓存键与返回结构仍使用 DSH 侧 ID。[站点账单缓存](../src/runtime/site-billing.ts)按计费会话保留最近一次结果（20 秒内复用；一条账单都没有的空账本按 2 分钟复用，`force` 读取绕过这两个窗口，翻页有页数上限与页间间隔，命中目标时间区间即停止翻页）；[归属计算](../src/host/billing-ledger.ts)是纯函数，用 `turn/start`、`turn/end` 观察到的时间区间把 `turn_time` 落到轮次，并把已登记的子任务计费会话并入本轮。宿主内存丢失（重启）时窗口由 [会话事件日志](../src/host/session-title-sync.ts) 重建并写回内存（同一次解码同时供给轮次计数：有窗口的会话 15 秒内复用结论，完全没有轮次事件的会话保留 10 分钟），只采纳首尾齐全的已闭合轮次，未闭合轮次不参与归因以免后续扣费串入；日志里没有轮次事件的会话，其结论保留 10 分钟，避免每次读徽章都重新解码；顶层会话的计费 ID 即其自身 ID，无需先发一轮请求。区间未知时只在「每轮恰好一条账单」时按顺序对齐，否则只报会话累计——服务端 `turn_id` 不可由客户端复现，因此绝不按 ID 猜测归属。宿主路由 `GET /plugins/dsh-qwenwork-connect/billing/turn` 返回该 DTO（未绑定站点时依次探测各已配置站点；默认省略 `rows`/`turns` 明细，`detail=1` 才下发），[客户端状态库](../src/client/billing-store.ts)与[每轮积分行](../src/client/components/TurnBilling.tsx)挂在 `conversation.chat.turnTail`，右对齐平铺「请求 / 积分 / 会话累计」并带强制刷新按钮、不折叠详情；本轮归不到任何账单行时该两项显示 `--`。结算中的自动重读只针对会话最后一轮，最多 4 次（3 分钟窗口内），因为服务端可能在轮次结束后继续到账。

## 如何解读状态和错误

| 现象 | 对应的判断依据 |
| --- | --- |
| 网关正常，但模型请求失败 | `ping` 分别报告网关连通性和 MaaS 会话是否就绪，不会实际生成回复，也不能证明某个模型有可用额度。 |
| 流还在进行，面板却没有首字统计 | [超时检测](../src/runtime/stream-watchdog.ts)区分响应头、首个进度事件和后续空闲。推理或工具调用也算进度；性能面板按首段正文计时，输出速率按字符而非 token 计算。 |
| 提示额度不足或请求过于频繁 | [错误分类](../src/protocol/errors.ts)区分 `QUOTA` 和 `RATE_LIMIT`。前者应核对站点、身份与余额，后者才适合等待后重试。 |
| 上下文超限 | `CONTEXT_WINDOW_EXCEEDED` 表示输入超出上下文限制。应缩短历史或减少输入，而非单纯延长超时。 |

## 可选宿主能力

- [联网搜索](../src/host/web-search-provider.ts)依赖 `web` 服务。`qwenwork-web-search` 优先选择当前模型对应的已登录站点；若无法匹配，则使用启用顺序中首个有凭据的站点，并以标准 DSH `HarnessError`（`WEB_PROVIDER_CREDENTIAL_MISSING` / `WEB_ABORTED` / `WEB_PROVIDER_ERROR`）回报异常。双站点用户应留意搜索请求可能使用另一个账号。
- [自动续跑](../src/host/stall-guard.ts)依赖 `sessionProjections` 服务。在 DSH 0.3 的 `agent/turn-stopping` 阶段，插件检查本轮最后一条已记录的回复是否只描述下一步而未调用工具。满足条件时，它向代理发送继续提示，不直接执行工具。回合已中止、发生错误、存在待处理消息或达到续跑上限时不触发。自动提示引出的后续回合共用同一预算，收到新的用户输入才重置。
