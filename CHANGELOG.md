# 更新日志

这里记录 `dsh-qwenwork-connect` 自 v2.0.0 起的稳定版本。使用方法见[项目首页](README.md)，当前实现见[技术架构](docs/architecture.md)。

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
