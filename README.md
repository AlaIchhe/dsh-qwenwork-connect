<p align="center">
  <img src="./icon.svg" width="104" height="104" alt="">
</p>
<h1 align="center">QwenWork Connect</h1>
<p align="center"><strong>在 DeepSeek Harness 中使用你的千问办公账号</strong></p>
<p align="center">
  <a href="https://www.npmjs.com/package/dsh-qwenwork-connect"><img alt="npm 版本" src="https://img.shields.io/npm/v/dsh-qwenwork-connect?color=665BD6"></a>
  <a href="./package.json"><img alt="Node.js 版本要求" src="https://img.shields.io/node/v/dsh-qwenwork-connect"></a>
  <a href="https://github.com/AlaIchhe/dsh-qwenwork-connect/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AlaIchhe/dsh-qwenwork-connect/actions/workflows/ci.yml/badge.svg?branch=master"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-278A82"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#界面预览">界面预览</a> · <a href="#日常使用">日常使用</a> · <a href="#常见问题">常见问题</a> · <a href="./docs/configuration.md">配置参考</a> · <a href="./CHANGELOG.md">更新日志</a>
</p>

QwenWork Connect 是 DeepSeek Harness（DSH）的第三方模型插件。登录千问办公国内版或国际版后，直接在 DSH 的模型选择器里选模型，在输入框旁查看剩余积分。无需手填模型 ID，也不用另起本地代理。

## 快速开始

### 1. 准备环境

准备一个有可用模型和额度的千问办公账号。以下步骤以 DSH Web 为例。

| 环境 | 插件支持范围 |
| --- | --- |
| DSH | `^0.4.0-rc.1`，不再支持 0.3.x 和 0.4.0 alpha，详见 [版本声明](./package.json) |
| Node.js | `24.22.3` 及以上 |

> **从其他插件迁移？** 如果已经启用了注册 `qwenwork` 或 `qwenwork-intl` 的插件（如 `dsh-qwenwork-connector`），请先停用，避免重复注册。

### 2. 安装插件

在运行 DSH 的机器上，安装到 `web` 配置中：

```sh
dsh plugin --profile web add dsh-qwenwork-connect
```

按命令输出的提示完成加载，再打开 DSH Web。如果你使用其他 profile，请把 `web` 换成实际名称。

### 3. 在 DSH 中登录

打开 **设置 → 千问办公 → 账号与额度**，选择账号所在的站点，点击 **浏览器登录**。在新页面完成授权后，回到 DSH 确认面板显示「已登录」和账号名称。

如果浏览器拦截了弹窗，点击面板中显示的授权链接。已有个人访问令牌（PAT）？也可以将它粘贴到面板的专用输入框，再点击 **PAT 登录**。两种方式任选一种，无需运行 CLI。

### 4. 选择模型，发送第一条消息

打开 **千问办公 → 模型**，确认至少有一个模型已启用。回到对话，在模型选择器中找到对应分组：

| 登录站点 | 模型选择器分组 | 命令中的站点参数 |
| --- | --- | --- |
| 国内版 `.cn` | **QwenWork** | `cn` |
| 国际版 `.ai` | **QwenWork Global** | `intl` |

选中一个模型，发送「请用一句话介绍你能做什么」。收到回复即表示这次对话已接通。模型和额度由千问办公提供，实际可用范围取决于站点、账号和当前身份。

## 界面预览

在 **账号与额度** 右上角选择站点。下图以国际版为例，国内版的登录步骤相同。

![千问办公国际版：浏览器登录和 PAT 登录入口](./docs/assets/login.webp)

<details>
<summary>模型管理：搜索模型、查看能力标签和调整开关</summary>

![国内版模型列表，显示上下文窗口、图片支持、计费倍率和启用状态](./docs/assets/models.webp)

截图中的模型、倍率和促销标记仅为示例，以当前账号刷新后的列表为准。

</details>

<details>
<summary>高级设置：选择上下文窗口档位和管理自动续跑</summary>

![对话偏好中的上下文窗口档位和自动续跑开关](./docs/assets/preferences.webp)

对话偏好由两个站点共用，修改后即时生效；保存失败时会自动回滚并在对应行内提示重试。

</details>

## 日常使用

国内版和国际版分别保存账号列表。面板顶部的站点决定你正在管理哪一组账号，对话使用的站点由所选模型决定。

**每个站点只有一个活动账号，不按会话固定。** 添加账号会将它设为当前账号；切换不会改变已经开始的模型请求，但同站所有会话的后续请求都会使用新的活动账号。继续旧对话前，请核对输入框旁的账号和余额。

| 想做什么 | 在哪里操作 |
| --- | --- |
| 添加或切换独立账号 | 在 **账号与额度** 点击 **添加账号** 或 **PAT 添加**。可为每个账号设置备注；点击 **设为当前** 即可切回已保存的账号。 |
| 查看积分与消耗 | 选中千问办公模型后，在输入框旁查看余额。**账号与额度** 按身份读取额度：个人身份显示每日、每月、长期积分，企业身份读取 `/api/v2/quota/usage` 且不读取个人钱包；下次重置时间以服务端返回为准，可能不显示。 |
| 查看某一轮花了多少 | 每轮回答末尾右对齐显示 `请求`、`积分`、`会话累计` 与刷新按钮（**高级设置 → 账单记录 → 每轮显示积分消耗**，默认开启）。数据来自千问办公原生按轮积分详情接口，只展示**本轮已确认扣费**，可能不含搜索等工具费用；交易次数未知时显示 `--`，悬停查看结算状态与已并入的子任务；会话累计暂不可得时也显示 `--`。等待结算或读取失败不代表免费。详见[每轮积分显示](docs/configuration.md#每轮积分显示)。 |
| 切换个人或企业身份 | 在 **账号与额度 → 切换身份** 点击 **加载身份列表**，选择可用身份。切换后再确认当前额度和模型。 |
| 只保留常用模型 | 在 **模型** 中按名称或 ID 搜索，停用后该模型会从选择器中隐藏；需要时可随时回到本页重新启用。 |
| 发送图片 | 选择标有 `VL` 的模型。图片大小、数量及像素限制见 [配置参考](./docs/configuration.md)。 |
| 比较响应速度 | 有对话样本后，在 **账号与额度 → 上游速度** 查看首 token 延迟和输出速率。 |
| 调整长对话开销 | 在 **高级设置** 调低上下文窗口档位，仅对支持多档窗口的模型生效。 |
| 管理自动续跑 | 在 **高级设置** 中开启或关闭「只说不做」自动续跑。模型表示要执行下一步、却未调用工具时，插件可自动提醒它继续。 |
| 让账单更易读 | 在 **高级设置 → 账单记录** 选择按 DSH 轮次（默认）、固定时间窗口或不合并。子智能体和 auto-review 与主会话分开归集。会话名称同步默认关闭；开启后会向千问办公发送标题，可能包含首条消息片段。详见[账单记录](docs/configuration.md#账单记录)。 |

**联网搜索**：当 DSH 提供联网搜索服务时，插件会注册 `QwenWork Web Search`。搜索优先使用当前模型对应的已登录站点；如果没有匹配的登录记录，可能使用另一个已登录站点。对数据归属有要求时，请先确认登录的账号。DSH 的搜索请求不携带可靠的会话与轮次上下文，插件按独立请求发送，按轮积分可能不含搜索费用。

## 独立 CLI

在服务器终端或 CI 环境中管理本机凭据？请看 [独立 CLI 参考](./docs/cli.md)（支持浏览器授权、PAT 登录、多身份切换、连通性探测、企业 VPC 证书以及 `--json` 结构化输出）。**CLI 用本地文件保存凭据；DSH 提供原生凭据服务时，两者不共享登录状态。**

## 常见问题

### 登录成功，为什么找不到模型？

先确认登录站点和选择器分组对应，再到 **模型** 点击 **刷新**。如果列表有模型但选择器里没有，检查模型开关；如果列表为空，确认当前个人或企业身份有使用权限。列表由服务端动态下发，不存在所有账号通用的固定清单。

### 终端显示已登录，DSH 仍提示登录？

请在 DSH 的 **账号与额度** 中直接登录对应站点。独立 CLI 默认使用国内版；只有宿主没有提供凭据服务，并且双方使用同一份凭据文件时，文件登录状态才会共用。

### 网关正常，为什么还不能对话？

在 **账号与额度** 点击 **连通性探测**。如果显示「网关正常」但同时标有 `MaaS N/A`，说明这次探测没有取得可用的模型服务地址；请核对当前身份、额度与网络策略，或在终端运行 `npx dsh-qwenwork-connect ping --json` 排查。探测本身不会让模型生成回复。

### 为什么没有联网搜索？

`QwenWork Web Search` 依赖 DSH 的 `web` 服务且需要至少一个已登录站点。未加载 `web` 服务时，不影响对话与设置面板功能。

### 如何退出登录或调整数据共享？

在 **账号与额度** 选中站点，在目标账号上点击 **移除** 并确认。仅移除该账号；如果移除的是当前账号且还有其他账号，插件会切换到剩余账号。移除后无法再用该账号查询历史账单。

模型请求会发送到千问办公服务。若账号提供数据共享选项，可在 **高级设置 → 账号隐私** 查看或修改。修改会立即同步到千问办公账号；由企业统一管理时只能查看。关闭共享不等于本地推理。

仍有问题？请[提交 Issue](https://github.com/AlaIchhe/dsh-qwenwork-connect/issues)，附上 DSH、Node.js 和插件版本、站点、复现步骤及脱敏后的报错。**请勿粘贴 PAT、授权链接、凭据文件或完整请求日志。**

## 技术文档

插件通过 DSH 原生 `LlmAdapter` 对接千问办公 MaaS。模型目录决定使用 Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 或 Gemini GenerateContent，无需手动选择协议。

- [架构与请求流程](./docs/architecture.md) — 站点隔离、鉴权、模型目录、流式响应和多轮工具调用。
- [配置参考](./docs/configuration.md) — 界面设置、底层配置、图片预算、超时与诊断。
- [独立 CLI 参考](./docs/cli.md) — 浏览器与 PAT 登录、身份切换、凭据位置、VPC TLS 与 `--json` 输出。
- [插件详情页](./docs/DETAIL.md) — DSH 插件详情页展示文本。
- [更新日志](./CHANGELOG.md) — 各版本变更与升级注意事项。

## 开发与贡献

克隆仓库后，在项目根目录运行：

```sh
npm ci
npm run check
```

检查依次执行 Biome 代码检查、TypeScript 类型检查、构建（含 `.d.ts` 类型声明）、发布包校验和离线测试（TypeScript 单元测试 + `happy-dom` React 组件测试）。欢迎提交 PR；涉及界面时请附脱敏截图，涉及协议或错误处理时请补充离线测试。

## 致谢与许可

感谢 `dsh-qwen-connect`、`dsh-qwenwork-connector`、`dsh-magpie-connect`、`magpie` 和 `@magpie-community/opencode-qoder-auth` 的作者与贡献者。本项目基于 [MIT 许可证](./LICENSE) 发布。

本项目由社区独立维护，并非千问办公或 DeepSeek 官方产品。请遵守所用服务的条款和组织的数据使用要求。
