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

## 站点、身份与登录状态

[宿主入口](../src/host/index.ts)为每个启用的[站点](../src/shared/sites.ts)创建一个 `SiteRuntime`。国内版 `qwenwork` 和国际版 `qwenwork-intl` 共用适配器，但各自维护登录状态、模型目录、账号概览和会话缓存。

在设置面板**切换站点**只会改变当前查看的站点。**切换身份**则是在当前站点切换个人或企业团队，插件会清空账号概览、隐私策略和模型会话的缓存，并请求刷新模型目录。

[设置面板](../src/client/components/PluginCard.tsx) 通过[宿主路由](../src/host/routes.ts)发起浏览器授权或 PAT 登录。两种登录方式都由宿主管理凭据。独立 CLI 与面板的区别在于存储位置，而非登录方式：

| 入口 | 凭据来源 | 如何判断是否已登录 |
| --- | --- | --- |
| [DSH 插件](../src/host/dsh-credential-store.ts) | 优先使用宿主 `credentials` 服务；仅当服务不存在时才使用文件 | 查看对应站点的「账号与额度」，或使用宿主提供的 `/qwenwork status` |
| [独立 CLI](../src/cli/login.ts) | 使用本地文件 | CLI 的 `status` 只反映它所读取的文件 |

因此，宿主启用了凭据服务时，即使其中没有该站点的登录记录，插件也不会自动导入 CLI 的登录状态。要在 DSH 中使用模型，应先在面板确认对应站点已登录。

站点登录凭据和模型会话凭据承担不同职责。[会话管理器](../src/protocol/maas/session-broker.ts)按会话复用模型访问凭据，合并并发获取请求，并在后续请求到达时检查是否需要续期。它不依靠定时器在后台持续续期。

## 模型为什么会出现在选择器里

1. [站点运行时](../src/runtime/site-runtime.ts)启动时尝试拉取 `chat-modes-v2`，之后每 5 分钟检查一次。并发刷新共用同一个请求。未登录时，适配器不列出该站点的模型。
2. [目录解析器](../src/protocol/catalog/chat-modes-v2.ts)校验版本和条目，读取协议、图片支持、上下文档位、思考策略、计费倍率和促销信息。它会跳过上游停用的条目并按模型 ID 去重。遇到不支持的协议时，本次目录解析失败，不根据名称猜测协议。
3. [适配器](../src/host/adapter.ts)再过滤本地停用的模型。设置面板仍能列出这些模型，便于重新启用。已有会话再次请求已停用的模型时，适配器会报错，不会自动换成其他模型。

目录刷新遇到认证错误时会清空快照；其他刷新失败时可能仍看到上一次成功的目录。插件没有内置的固定模型清单。**支持某种协议不等于账号拥有该协议下所有模型的使用权。**

## 一次对话请求如何执行

适配器先根据提供方和模型 ID 定位目录条目，解析上下文窗口与推理选项，再由[消息与图片处理模块](../src/host/image-pipeline.ts)整理历史消息、工具调用和图片。普通对话使用所选模型；仅当 DSH 请求生成会话标题且目录提供有效的 `subtask_routing.title_generation` 时，才改用该子任务指定的模型和协议。

[驱动注册表](../src/protocol/drivers/index.ts)根据解析后的协议选择实现。每个驱动负责请求编码和流式事件解析，并保留下一轮工具调用可能需要的协议状态。

| 目录协议 | 驱动职责与多轮处理 |
| --- | --- |
| [`anthropic/messages`](../src/protocol/drivers/anthropic.ts) | 处理原生内容块和工具结果，保留思考签名与 `redacted_thinking`；在系统提示、工具定义和最近两轮符合条件的用户消息上设置缓存断点。 |
| [`openai/chat-completions`](../src/protocol/drivers/openai-chat.ts) | 将工具调用编码到助手消息中；该轮有推理内容时一并回传 `reasoning_content`。 |
| [`openai/responses`](../src/protocol/drivers/openai-responses.ts) | 设置 `store: false`；推理模型可回放推理条目 ID 与加密内容。目录启用 `statelessReasoningSummary` 时跳过这些推理条目的回放。 |
| [`gemini`](../src/protocol/drivers/gemini.ts) | 转换工具参数结构，按模型使用 `thinkingBudget` 或 `thinkingLevel`，并保留多轮调用所需的 `thoughtSignature`。 |

运行时负责网络传输。[SSE 解析器](../src/protocol/sse.ts)先将字节流分帧，协议驱动再转换为统一事件。适配器把文本、推理、工具调用、用量和结束状态交回 DSH。这里的 `store: false` 是单个协议的请求选项，不代表账号的数据共享策略。

## 如何解读状态和错误

| 现象 | 对应的判断依据 |
| --- | --- |
| 网关正常，但模型请求失败 | `ping` 分别报告网关连通性和 MaaS 会话是否就绪，不会实际生成回复，也不能证明某个模型有可用额度。 |
| 流还在进行，面板却没有首字统计 | [超时检测](../src/runtime/stream-watchdog.ts)区分响应头、首个进度事件和后续空闲。推理或工具调用也算进度；性能面板按首段正文计时，输出速率按字符而非 token 计算。 |
| 提示额度不足或请求过于频繁 | [错误分类](../src/protocol/errors.ts)区分 `QUOTA` 和 `RATE_LIMIT`。前者应核对站点、身份与余额，后者才适合等待后重试。 |
| 上下文超限 | `CONTEXT_WINDOW_EXCEEDED` 表示输入超出上下文限制。应缩短历史或减少输入，而非单纯延长超时。 |

## 可选宿主能力

- [斜杠命令](../src/host/commands.ts)依赖 `commands` 服务。`/qwenwork` 的 `status`、`refresh` 和 `ping` 子命令使用宿主中的站点运行时，不会调用独立 CLI。
- [联网搜索](../src/host/web-search-provider.ts)依赖 `web` 服务。`qwenwork-web-search` 优先选择当前模型对应的已登录站点；若无法匹配，则使用启用顺序中首个有凭据的站点。双站点用户应留意搜索请求可能使用另一个账号。
- [自动续跑](../src/host/stall-guard.ts)依赖 `sessionProjections` 服务。回合结束后，插件检查最后一条回复是否只描述下一步而未调用工具。满足条件时，它向代理发送继续提示，不直接执行工具。回合已中止、发生错误、存在待处理消息或达到续跑上限时不触发。
