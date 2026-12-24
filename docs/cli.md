# 独立 CLI 参考

[返回首页](../README.md) · [配置指南](./configuration.md)

**如果只想在 DSH 里对话，请在「千问办公 → 账号与额度」登录。** 不需要再运行 `npx`。独立 CLI 面向无头终端、服务器排查或脚本集成，底层与 DSH 插件共用 `SiteRuntime`，但始终读写本机凭据文件，不会自动同步到 DSH 宿主的 `credentials` 服务。

## 用法与示例

用法：`npx dsh-qwenwork-connect <命令> [选项]`。先写命令，再写选项；选项和值用空格分开。无参数时默认执行 `login`，只想查看用法请明确传 `--help`。

例如，使用**国际版**登录并检查状态：

```bash
npx dsh-qwenwork-connect login --site intl
npx dsh-qwenwork-connect status --site intl --json
npx dsh-qwenwork-connect ping --site intl
```

未设置 PAT 时，第一条命令会打印授权链接。使用已登录该站点的浏览器打开链接并完成授权，等待终端确认凭据已写入。每次调用都要指定 `--site intl`；国内版可省略 `--site cn`。

### 同一站点使用多个账号

```bash
npx dsh-qwenwork-connect login --alias 工作号
npx dsh-qwenwork-connect login --alias 个人号
npx dsh-qwenwork-connect accounts list
npx dsh-qwenwork-connect status --account 工作号 --json
npx dsh-qwenwork-connect accounts use 工作号
```

两次授权时请选择不同的登录账号。新增账号会成为当前账号；用 `status --account` 查看另一账号不会切换当前账号。别名重复时请使用 `accounts list` 列出的账号 ID。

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
| `accounts list` | 列出当前站点已保存的账号，`*` 标记当前账号 |
| `accounts use <账号>` | 将指定账号设为当前账号 |
| `accounts rename <账号> <新备注>` | 修改备注，省略新备注可清除备注 |
| `accounts remove <账号>` | 仅移除指定账号 |
| `logout` | 移除当前账号或 `--account` 指定的账号；最后一个账号移除后才删除凭据文件，不撤销上游 PAT |
| `help`、`--help`、`-h` | 显示帮助 |

### 通用选项

| 选项 | 环境变量回退 | 说明 |
| --- | --- | --- |
| `--site <cn\|intl>` | — | 选择站点（默认 `cn`） |
| `--account <ID或别名>` | — | 指定操作账号。用于 `login` 时表示重新登录该账号，身份不匹配时拒绝覆盖 |
| `--alias <备注>` | — | 登录时设置账号备注 |
| `--credential <文件路径>` | `QWENWORK_CREDENTIAL_FILE` / `QWENWORK_INTL_CREDENTIAL_FILE` | 指定本次操作的凭据文件；后续查询、切换与退出须保持一致 |
| `--ca-cert <PEM路径>` | `QWENWORK_VPC_CA_CERT` | 指定企业 VPC 自签根证书 |
| `--insecure-tls` | `QWENWORK_VPC_INSECURE_TLS=1` | 受控内网下跳过 VPC TLS 证书校验（仅排障使用） |
| `--json` | — | 以 JSON 格式输出结构化结果（浏览器登录时授权链接输出到 `stderr` 以免污染 `stdout`） |

未知选项、选项缺值或无效站点会让 CLI 以 `1` 退出，不会自动改用默认站点。脚本中不要仅凭退出码判断是否可用：未登录时 `status` 会打印「未登录」并以 `0` 退出；`ping` 的退出码反映网关状态，不保证 MaaS 已就绪。

## 凭据与站点

DSH 插件优先使用宿主的 `credentials` 服务。**只有该服务不存在时**，插件才回退到文件；服务存在但没有登录记录时，不会继续查找 CLI 文件。独立 CLI 始终使用本机文件，也不加载 DSH 插件的高级配置。

旧版 v3 单账号文件可原地读取，后续写入时升级为 v4 多账号格式。升级后不要再用旧版 CLI 写入同一文件，以免丢失其他账号。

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
