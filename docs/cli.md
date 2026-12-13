# 命令参考

[返回首页](../README.md) · [配置指南](./configuration.md)

**如果只想在 DSH 里对话，请在「千问办公 → 账号与额度」登录。** 不需要再运行 `npx`。两套命令的执行位置、默认站点和凭据来源不同：

|  | DSH 斜杠命令 | 独立 CLI |
| --- | --- | --- |
| 执行位置 | DSH 对话输入框 | 系统终端 |
| 适用场景 | 查看插件状态、刷新模型、检查连接 | 单独登录、管理身份与本机凭据、检查连接 |
| 默认站点 | 所有已启用站点 | 国内版 `cn` |
| 凭据 | 与 DSH 插件相同 | 本机文件，不会自动同步到 DSH 凭据服务 |

## DSH 斜杠命令

需要宿主提供 `commands` 服务。用法：`/qwenwork [status|refresh|ping|help] [cn|intl]`。站点直接写在子命令后，不加 `--site`。

| 示例 | 作用 |
| --- | --- |
| `/qwenwork` | 等同于 `/qwenwork status`，显示登录状态、余额、各类积分和模型数（已启用 / 总数） |
| `/qwenwork status intl` | 只看国际版，也可简写为 `/qwenwork intl` |
| `/qwenwork refresh cn` | 强制刷新国内版的账号概览和模型目录，通知 DSH 更新模型列表 |
| `/qwenwork ping` | 检查各站网关延迟和模型服务（MaaS）会话是否就绪 |
| `/qwenwork help` | 显示命令帮助 |

如果找不到斜杠命令，可在「账号与额度」使用「刷新」或「连通性探测」。网关显示 `OK` 只表示网关可达；未登录时，MaaS 仍可能显示未就绪。要确认模型可用，请再选择一个模型发起对话。

## 独立 CLI

用法：`npx dsh-qwenwork-connect <命令> [选项]`。先写命令，再写选项；选项和值用空格分开。无参数时默认执行 `login`，只想查看用法请明确传 `--help`。

例如，使用**国际版**登录并检查状态：

```bash
npx dsh-qwenwork-connect login --site intl
npx dsh-qwenwork-connect status --site intl
npx dsh-qwenwork-connect ping --site intl
```

未设置 PAT 时，第一条命令会打印授权链接。使用已登录该站点的浏览器打开链接并完成授权，等待终端确认凭据已写入。每次调用都要指定 `--site intl`；国内版可省略 `--site cn`。

### 命令与选项

下表省略公共前缀 `npx dsh-qwenwork-connect`。尖括号表示占位符，不要原样输入。

| 命令 | 作用 |
| --- | --- |
| `login` | 默认使用浏览器授权；设置了非空 `QWENWORK_PAT` 时改用个人访问令牌（PAT） |
| `login --pat <令牌>` | 显式 PAT 登录，参数优先于环境变量。避免把真实令牌直接写入命令行 |
| `status` | 查看账号、组织、套餐、可用积分与模型目录总数，不反映 DSH 的模型开关 |
| `identities` | 列出个人和企业身份，`*` 标记当前身份；企业条目中的 `team=` 是团队 ID |
| `switch --target biz --team <团队ID>` | 切换到指定企业团队，须提供同一站点的团队 ID |
| `switch --target c` | 切回个人身份 |
| `ping` | 检查网关连通性；有凭据时还会尝试获取 MaaS 会话 |
| `logout` | 删除当前选定的本机凭据文件，不等同于撤销上游 PAT |
| `help`、`--help`、`-h` | 显示帮助 |

通用选项：`--site cn` 或 `--site intl` 选择站点；`--credential <文件路径>` 指定本次操作的凭据文件。若登录时使用了自定义路径，后续查询、切换身份和退出时也要使用相同路径。

脚本中不要仅凭退出码判断是否可用：未登录时 `status` 会打印「未登录」并以 `0` 退出；`ping` 的退出码反映网关状态，不保证 MaaS 已就绪。

## 凭据与站点

DSH 插件优先使用宿主的 `credentials` 服务。**只有该服务不存在时**，插件才回退到文件；服务存在但没有登录记录时，不会继续查找 CLI 文件。独立 CLI 始终使用本机文件，也不加载 DSH 插件的高级配置。

文件路径的优先级是：CLI 的 `--credential` → 对应站点的环境变量 → 当前系统用户主目录下的默认文件。

| 站点 | DSH 模型分组 | 文件路径环境变量 | 默认文件 |
| --- | --- | --- | --- |
| `cn` 国内版 | QwenWork | `QWENWORK_CREDENTIAL_FILE` | `~/.dsh/qwenwork-desktop.json` |
| `intl` 国际版 | QwenWork Global | `QWENWORK_INTL_CREDENTIAL_FILE` | `~/.dsh/qwenwork-global.json` |

如果 CLI 显示已登录、DSH 却显示未登录，请先核对站点，再到 **DSH 面板**登录。不要复制令牌文件到宿主凭据库。如果插件已回退到文件且两端使用同一路径，CLI 切换身份或退出也会改变插件读取的凭据。

### 安全建议

- 优先使用浏览器授权。无浏览器环境可由受信任的密钥管理工具为本次进程注入 `QWENWORK_PAT`，避免令牌出现在命令历史、进程参数或脚本中。该变量不区分站点，使用前请核对目标站点。
- 为每个站点使用独立的私有文件。凭据文件包含敏感令牌，不要放入代码仓库、共享目录或公开备份。
- 不要在对话或 Issue 中粘贴 PAT、授权链接和凭据文件。分享命令输出前，请隐藏账号、组织、团队 ID、内部地址和本机路径。
