# 千问办公（QwenWork Connect）

将你的千问办公账号（国内版 `.cn` / 国际版 `.ai`）原生接入 DeepSeek Harness（DSH 0.3），无需手填模型 ID，无需另起本地代理。

## 核心特性

- **双站点独立托管**：国内版（**QwenWork**）与国际版（**QwenWork Global**）分别维护登录凭据、模型目录、积分余额与多身份会话，互不干扰。
- **MaaS 四协议原生直连**：根据服务端 `chat-modes-v2` 自动分派 **Anthropic Messages**、**OpenAI Chat Completions**、**OpenAI Responses** 与 **Gemini GenerateContent**，完整保留多轮工具调用、思考签名、缓存断点、视觉图片预算与文件附件说明。
- **开箱即用的账号与额度面板**：在 **设置 → 千问办公** 完成浏览器设备码或 PAT 登录、查看每日/每月/长期三桶积分与下次重置时间、切换个人/企业团队身份、探测网关与 MaaS 连通性，并支持在对话输入框旁实时显示剩余积分。
- **精细控制与自动续跑**：支持按站点启用/停用模型、调节全局上下文窗口档位（模型默认 / 200K / 400K / 1M）、管理个人账号数据共享隐私策略，以及基于 DSH `sessionProjections` 的「只说不做」自动续跑守卫。
- **托管联网搜索**：DSH 启用 `web` 服务时自动注册 `QwenWork Web Search`，复用已登录账号的 MaaS 托管联网搜索能力。

## 快速上手

1. 打开 **设置 → 千问办公 → 账号与额度**，在右上角选择国内版（`.cn`）或国际版（`.ai`）。
2. 点击 **浏览器登录** 并在打开的授权页完成确认（或粘贴个人访问令牌后点击 **PAT 登录**）。
3. 切到 **模型** 标签确认已加载模型列表，返回对话即可在模型选择器中选用 **QwenWork** 或 **QwenWork Global** 下的模型。

## 运行要求

- **DeepSeek Harness**：`>= 0.3.0-rc.1`
- **Node.js**：`>= 24.22.3`

## 更多文档

- [架构与请求流程](./architecture.md)
- [配置指南](./configuration.md)
- [独立 CLI 参考](./cli.md)
