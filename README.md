# Magpie Perplexity CLI Plus

在 **Claude Code** 或 **Claude Desktop 的 Code 标签页**里，通过 [Magpie](https://usemagpie.ai/docs/zh/start) 使用你的 [Perplexity CLI](https://github.com/perplexityai/perplexity) 账号可用的模型。支持 Windows 11 原生运行、客户端工具调用、多账号轮换，以及按模型选择 Fast / Ultrafast。

[安装](#安装) · [接入 Claude](#接入-claude) · [中止后继续](#中止后继续) · [Fast 与 Ultrafast](#fast-与-ultrafast) · [多账号与轮换](#多账号与轮换) · [积分与隐私](#积分与隐私) · [设置](#设置) · [常见问题](#常见问题) · [开发与测试](#开发与测试) · [English](#english) · [更新记录](CHANGELOG.md)

> [!IMPORTANT]
> 这是基于 [ly6656/magpie-perplexity-cli](https://github.com/ly6656/magpie-perplexity-cli) 的非官方 MIT 分支，与 Perplexity 无隶属关系，未获其认可或支持。两个版本都注册 `perplexity-cli`，**请只启用一个**。
>
> 对话、代码、工具结果和附件会发往 Perplexity 云端，可能消耗套餐额度或付费积分。使用前请核对[服务条款](https://www.perplexity.ai/hub/legal/terms-of-service)和[可接受使用政策](https://www.perplexity.ai/hub/legal/aup)。本项目无法确认服务方是否允许这种用法，账号可能被限制或停用。

## 安装

准备好 Magpie、官方 `perplexity` 命令行工具，以及有权使用 Perplexity Computer 的账号。Magpie 管理插件运行所需的 Bun。Windows 11 可直接运行，无需安装 WSL、Docker 或 Node.js。远程附件下载使用系统的 `curl.exe`；macOS / Linux 使用 `/usr/bin/curl`。

1. **准备插件目录。** 使用源码目录，或把 ZIP 解压到固定位置。找到同时包含 `package.json` 和 `index.mjs` 的那一层，例如 `D:\Apps\magpie-perplexity-cli-plus`。Magpie 会直接加载这里的文件，请保留整个目录。
2. **安装 Perplexity CLI。** 已安装可跳过。按[官方安装说明](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/install-and-update.md)安装 `perplexity`；搜索 API 工具 `pplx` 无法提供本插件所需的 `computer` 命令。
3. **添加插件。** 打开 **Magpie → 插件 → 添加插件**，填入第 1 步的目录绝对路径。如果已启用上游版本，先停用它。
4. **登录。** 在 **供应商 → Perplexity CLI Plus (unofficial)** 选择登录方式。终端里已经登录过就选「使用本机 CLI 的登录」；首次使用可选「浏览器登录新账号」，在官方页面确认邮箱。无需把电脑连接为设备，也无需把令牌填进插件。
5. **确认模型。** 在供应商页刷新模型，勾选要提供给客户端的模型。看到模型名称后即可[接入 Claude](#接入-claude)。此时还没有向模型发送对话。

<details>
<summary>可选：用 PowerShell 登录、查看账号可用模型或安装插件</summary>

如果 `perplexity` 在 PATH 里，在 PowerShell 运行以下命令。第一行仅在尚未登录时需要。后两行只查询状态和模型目录。

```powershell
perplexity login --account-only
perplexity account status
perplexity computer models --efforts --json
```

如果 `magpie` 在 PATH 里，也可以在插件根目录运行以下命令完成添加和登录。已经在界面添加过的插件无需重复添加。

```powershell
magpie plugin add "$PWD"
magpie plugin login perplexity-cli
magpie provider models perplexity-cli
```

命令找不到时，可用 `&` 加可执行文件的完整路径。以下是示例，请按实际安装位置调整：

```powershell
& 'D:\Apps\perplexity\cli\current\perplexity.exe' account status
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" provider models perplexity-cli
```

浏览器登录创建独立配置目录。要在终端查看同一账号，请先把该终端的 `PPLX_HOME` 指向对应目录，避免误查默认账号。

</details>

## 接入 Claude

### Claude Code

1. 打开 **Magpie → Agent → Claude Code**，在模型列表搜索 `perplexity-cli/`，选择刚才勾选的模型。首次使用建议先选普通速度。
2. 重新启动 Claude Code，保持 Magpie 网关运行。需要验证对话时，可以在空目录发送「只回复 OK，不调用工具」。**这一步会发送真实请求，可能计费。**
3. 要恢复原配置，在 Magpie 中断开 Claude Code，或执行 `magpie claude disconnect`，然后重新启动 Claude Code。

也可在终端按模型 ID 选择。例如，只有当账号目录里包含 `pplx_asi_gpt_6_2_sol` 时，才使用下面第二行：

```powershell
magpie claude
magpie claude perplexity-cli/pplx_asi_gpt_6_2_sol
```

### Claude Desktop

在 **Magpie → Agent → Claude Desktop** 选择 **magpie**，完全退出并重新打开 Desktop，在 **Code** 标签页选择模型。以后在 Magpie 中新增或更改可用模型，也要重启 Desktop 才会重新读取列表。

网关模式使用独立配置，原有对话可能暂时不可见。切回原登录方式并重启即可恢复。详见 [Magpie 的 Claude Desktop 指南](https://usemagpie.ai/docs/zh/claude-desktop)。

## 在原会话使用 `/compact`

在 Claude Code 或 Desktop 的 Code 标签页输入 `/compact`。Claude 自己写入压缩边界，下一轮仍使用客户端提供的工具和权限审批。插件只处理这次模型请求，不改写 Claude 的会话文件。

- 本机主会话发送完整的原生纯文本压缩模板时，插件将用户要求、助手进展和工具记录放在压缩指令旁。超过正文容量的历史和工具定义作为参考附件；续接时，已发送的部分仍留在原云端线程。模型无须先逐页抄写 `READ:` 校验码。普通长对话仍校验附件。
- 模型返回完整的 `<summary>` 时，插件只交付摘要，里面的历史工具示例不会执行。若已完成的回答缺少完整摘要，插件可从本次请求生成标有“本地对话摘录”的接续记录。默认模式下遇到设备切换，插件先停止，再核对账号、隐身线程、模型、推理强度和取消状态；确认取消后才可使用本地摘录。不会将被拒绝的回答或云端操作结果写进摘录。
- **摘录会省略细节。** 长消息只保留部分内容，工具记录主要保留名称、目标和回传状态，不能据此断定操作成功。继续修改前应核实文件和待办事项。压缩请求仍可能上传附件和消耗额度。摘录不会补发新的模型请求；断网、用户取消、要求授权或无法核实停止状态时仍返回错误。

## 中止后继续

点中止后可以留在当前 Claude 对话里，保持账号、模型、速度和推理强度不变，发送下一条指令。例如：「继续上次的任务，先检查已经完成的修改，避免重复执行。」中止不会撤销客户端已经执行的工具操作。

- **恢复上一次完成的进度。** 如果有明确的 Magpie 会话标识和匹配的历史快照，插件会等待上一轮停止请求完成，核实账号，再用 `computer session show` 检查对应的云端会话。确认原隐身线程已取消且模型和推理强度匹配后，续接原线程，并说明未完成的请求已作废，以客户端当前提供的消息和工具结果为准。续接时拦下云端命令导致的中止，以及 v0.8 遗留的已用快照，也会经过这项检查。单凭停止请求已发出不能恢复。
- **隔一段时间继续。** 有会话标识的正常快照默认最多保留 24 小时的续接资格；确认中止的恢复期限仍为上次完成回答后两小时。间隔超过一小时、Desktop 更换 ID 或工作目录发生变化时，插件会核对账号，再用 `computer session show` 确认原线程已完成、处于隐身模式且模型和推理强度匹配。已过期的线程需重建；网络故障或状态未确认时暂停发送。
- **在原 Claude 对话里继续。** Windows 的 Claude Desktop Code 标签页有时会为同一个对话分配新 ID。仅在本机有直接关联且完整历史与上一轮匹配时续接。如果工具将工作目录切到项目内的子目录，插件也会核实 Desktop 的目录记录和工具结果。首轮就中止、切换账号、退回更早的消息或没有可用快照时，可能需要在同一 Claude 对话里重新上传历史。
- **等待时查看进度。** 流式请求默认等 15 秒后在思考区提示当前阶段，阶段和计数不变时约每分钟提醒一次。长文本会显示计划页数、完成的读取次数和重新读取原因。一次读取可能只覆盖部分页面，重复读取也会计数。`[Perplexity]` 表示插件状态，客户端可能将提示计入实时 token 计数，也可能折叠这个区域。此计数无法代表云端生成速度或账单。提示不会拼进回答正文、工具参数或结构化 JSON。非流式请求没有实时提示。
- **`xhigh` 和 `max` 等待首段回答不限时。** 从启动对话 CLI 到收到第一段非空回答，插件不设截止时间，也不向 CLI 传入 `--timeout`。会话启动、读取附件、处理步骤、空输出和等待提示都不会提前启动计时。一直没有回答时，CLI 进程会继续运行，可以随时手动中止。客户端、网关或云端服务仍可能断开连接。
- **长时间无进展。** `xhigh` 和 `max` 收到首段非空回答后，其他推理强度从 CLI 启动时起，默认连续 180 秒没有进展时中断，最长运行 600 秒。新步骤、变化的处理记录和回答会重置无进展计时。发生超时时，有会话 ID 就请求云端停止，插件不会自行重发。

## Fast 与 Ultrafast

**普通速度是默认值。** 速度和推理强度可以分别设置。加速可能消耗更多额度或积分，实际档位由所选账号的 `perplexity computer models --efforts --json` 返回。`efforts` 是推理强度，`speeds` 是速度。

### 在 Agent 页切换速度

打开 **Agent → Claude Code** 或 **Claude Desktop** 的模型列表，选中支持加速的基础模型，或将鼠标移到该行，查看星标旁的闪电按钮。各 Agent 的速度设置相互独立。Claude Code 的 `/fast` 有[单独的可用性检查](https://code.claude.com/docs/en/fast-mode)，即使没有这个命令，也可以使用 Magpie 的速度设置。

若要从终端切换，以下以支持两档加速的 GPT-6.2 Sol 为例，**按需执行一行**。Claude Desktop 把 `claude` 换成 `claude-desktop`。

```powershell
magpie claude fast perplexity-cli/pplx_asi_gpt_6_2_sol on     # Fast
magpie claude fast perplexity-cli/pplx_asi_gpt_6_2_sol ultra  # Ultrafast
magpie claude fast perplexity-cli/pplx_asi_gpt_6_2_sol off    # 普通速度
```

### 在供应商页显示独立的 Fast 模型

供应商的勾选列表默认只列基础模型。想在这里直接看到 `GPT-6.2 Sol · Fast`、`GPT-6.2 Sol · Ultrafast` 这样的名称，请在[插件选项](#设置)中加入：

```json
{
  "showSpeedModels": true
}
```

保存后刷新供应商模型列表，勾选需要的条目，再到客户端或 Agent 页选择。**显示条目本身不会开启加速；选用带速度后缀的模型发送请求时才会使用该档位。** 要恢复普通速度，选择基础模型并关闭它的闪电开关。

如果仍看不到加速条目，请核对当前账号的 `speeds`。空数组表示该模型没有可选档位。多个账号共享同一基础模型时，Magpie 的闪电按钮可能只反映列表中第一个账号的权限。可限定参与路由的账号，或使用独立的加速模型条目。

## 多账号与轮换

在 **供应商 → Perplexity CLI Plus** 逐个添加有权使用的账号。每个账号使用独立登录目录；重复登录同一邮箱会更新原来的绑定。在现有账号行重新登录时，需使用原邮箱。

- **使用本机 CLI 的登录**：依次使用插件的 `pplxHome`、Magpie 进程可见的 `PPLX_HOME`、CLI 默认目录。已有的默认登录可以继续使用。
- **浏览器登录新账号**：创建独立目录，通过官方 CLI 运行 `login --account-only --browser`。浏览器未打开时可以取消，改用终端登录后导入。
- **导入已登录的 PPLX_HOME**：填写该账号的[本地配置目录](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/authentication.md#separate-profiles-with-pplx_home)绝对路径。插件会就地核对邮箱，无需复制登录文件。`bin` 指向程序，`PPLX_HOME` 指向登录资料。

<a id="powershell-profile"></a>

<details>
<summary>PowerShell 示例：为第二个账号准备独立目录</summary>

在新开的终端中执行，确认邮箱正确后，把最后一行输出的路径填入 Magpie 的导入窗口。关闭此终端即可结束本次环境变量设置。

```powershell
$env:PPLX_HOME = Join-Path $env:LOCALAPPDATA 'PerplexityProfiles\work'
New-Item -ItemType Directory -Force -Path $env:PPLX_HOME | Out-Null
perplexity login --account-only
perplexity account status
$env:PPLX_HOME
```

</details>

在 [Magpie 路由设置](https://usemagpie.ai/docs/zh/start#routing)里勾选参与的账号，再选择策略：

- **连续编程**：选「轮流」和「整个会话」，让同一段对话尽量留在原账号，新会话再轮换。
- **每条用户消息重新选择**：选「轮流」和「一轮之内」，工具结果通常仍留在这一轮的账号。
- **只用指定账号**：只勾选目标账号。需要限制数据流向时，再选「严格」并关闭其他备用路由。
- **按用量选择**：可选「用量少的优先」等策略。插件默认上报套餐已用百分比，读不到时不会补零。达到 100% 时，即使还有付费积分，Magpie 也可能将套餐视为用尽。设置 `routeByUsage: false` 可改为仅展示。积分余额始终只用于展示。

> [!WARNING]
> 「整个会话」允许原账号不可用时切换账号。新账号可能收到客户端提供的历史、代码、工具结果和附件。云端会话 ID 按账号隔离，插件不会自行换号重发失败的请求。工作和私人数据请分开处理。

## 积分与隐私

**积分保护默认关闭。** 将 `stopOnCredits` 设为 `true` 后，每个账号一次只运行一轮。已完成的回答会正常返回；插件默认等待 5 秒再核实该会话的积分消耗。在此期间，同一账号的新请求、排队请求和自动纠错都会等待。

- `credits_spent`：检测到会话已消耗积分。`credits_unverified`：用量无法核实。两种情况都会暂停该账号后续发送。先核对用量，确认可继续后再重载插件。
- 账单可能延迟，**无法拦住第一笔扣费，也无法保证零消耗**。切换速度、模型或账号可能需要另开云端会话并重发客户端提供的历史。自动纠错也可能产生额外用量。
- 插件在排队结束后、发送前用 `account status` 核对邮箱，自动纠错和积分核实也会检查。检查与发送是独立命令，任务运行期间请勿在终端切换该目录的账号。

**哪些数据会离开电脑？** 提示词、历史、工具定义、工具结果和附件会发往 Perplexity。长文本可能作为附件上传。客户端仍负责审批和执行本地工具。请保留必要的权限确认，避免发送密钥、登录资料或未经授权的项目内容。

**云端工具默认不拦截。** 从 0.12.0 起，主代理、子代理和 `/compact` 遇到云端命令或内置工具时会继续。云端可能联网、调用已连接的服务、执行命令或修改远程文件，这些操作不经过 Claude 的本机工具审批，结果也可能影响回答。需要旧版过滤策略时设置 `guardCloudTools: true`。

**哪些数据会留在电脑？**

- Magpie 保存邮箱、可获取的套餐名称和额外账号的配置路径。CLI 自行管理凭据。浏览器登录目录默认位于 `%LOCALAPPDATA%\magpie-perplexity-cli-plus-profiles`，请限制访问权限。
- 缓存默认位于 `%LOCALAPPDATA%\magpie-perplexity-cli-plus`。设置 `XDG_CACHE_HOME` 时优先使用其同名子目录。`models.json.<摘要>` 保存基础模型目录；`sessions.store` 和额外账号的 `sessions.store.<摘要>` 包含对话正文和工具结果，**压缩存储，未加密**。
- `sessionStore: false` 关闭后续会话快照的磁盘读写。清除旧快照时先停用插件，再删除对应的 `sessions.store` 和 `sessions.store.<摘要>` 文件。此操作不影响云端记录。请勿误删登录目录。
- Windows 上启用 `resumeDesktop` 时，仅在新的会话 ID 或工作目录有完整匹配的候选历史时，插件才会只读检查 `%LOCALAPPDATA%\Claude-3p\claude-code-sessions` 下的本机会话索引。它不扫描 `.claude/projects` 对话记录，不将索引或会话 ID 写入诊断日志或发给模型。可单独关闭这项查询。
- 从 Magpie 移除账号不会注销 CLI。若还要注销，请在独立终端中将 `PPLX_HOME` 指向该账号目录，用 `perplexity account status` 核对邮箱，再执行 `perplexity logout --account-only`。重新登录后旧目录也可能保留。

## 设置

以下是一个可选配置示例：显示独立加速模型、启用积分检查、仅在内存中保存会话。**这三项均与默认设置不同**，请按需合并到已有选项。

```json
{
  "showSpeedModels": true,
  "stopOnCredits": true,
  "sessionStore": false
}
```

### 在 Windows 中修改插件选项

在**已导入 Magpie 的插件根目录**打开 PowerShell。先读出现有选项；如果 Magpie 装在其他位置，请调整第一行路径。

```powershell
$Magpie = "$env:LOCALAPPDATA\Programs\magpie\magpie.com"
$env:MPC_PLUGIN = $PWD.Path
& $Magpie plugin options "$env:MPC_PLUGIN"
```

如果输出 `No options set.`，且只想显示独立加速模型，在**同一窗口**执行下面这行。`--%` 让 Windows PowerShell 原样传递后面的命令参数，`%MPC_PLUGIN%` 会展开为上一步的目录。

```powershell
& $Magpie --% plugin options "%MPC_PLUGIN%" "{\"showSpeedModels\":true}"
```

**设置命令会写入整组选项。** 如果已有 `bin` 等设置，先把需要保留的字段合并到 JSON，再写入。修改前等当前任务结束，保存后刷新供应商的模型列表。若列表未更新，在插件页关闭再开启插件。

### 选项速查

- `bin`：Windows 自动查找 `perplexity.exe`。自定义安装可填根目录，如 `"D:/Apps/perplexity"`，也可填完整文件路径。其他平台默认 `~/.local/bin/perplexity`。
- `pplxHome`：默认账号的 CLI 配置目录。未设置时使用 `PPLX_HOME` 或 CLI 默认目录。`profilesDir` 指定新建浏览器登录目录的本地绝对路径，已有绑定保持原路径。
- `showSpeedModels`：默认 `false`。开启后，账号支持的 Fast 和 Ultrafast 会额外列为可选模型。
- `routeByUsage`：默认 `true`，允许 Magpie 按套餐已用百分比路由。`stopOnCredits` 默认 `false`，开启后的行为见[积分与隐私](#积分与隐私)。
- `maxConcurrent`：**默认不限制并发**。省略或设为 `0` 时，插件不限制同时运行的对话数，也不向 Magpie 声明每账号上限。设为正整数可自行限制所有账号合计的并发数。Magpie 中自行设置的限制及 Perplexity 服务端限流仍然有效。并行请求会启动多个 CLI 进程，可能更快消耗额度。
- `maxQueued` 和 `queueMs`：仅在自设并发上限或启用 `stopOnCredits` 导致排队时生效。默认最多排队 `64` 个请求、等待 `120000` 毫秒。`maxQueued: 0` 表示需要等待时立即拒绝。
- `timeoutMs`：默认 `600000` 毫秒，`xhigh` / `max` 从 CLI 首次返回非空回答起计时，其余推理强度从 CLI 启动起计时。
- `recoverInterrupted`：默认 `true`。设为 `false` 可关闭已中止线程的恢复检查，不影响正常续接。
- `sessionHours`：有标识的正常会话允许的空闲小时数，整数 `1`–`24`，默认 `24`。设为 `1` 可恢复原普通续接窗口。云端线程到期或本地快照被淘汰时会更早失效。
- `resumeDesktop`：默认 `true`。允许 Windows 本机 Claude Desktop 主代理按关联记录续接；设为 `false` 可关闭索引读取，以及更换 ID 或进入子目录时的匹配。原 ID 和原目录的常规续接不受影响。
- `idleTimeoutMs`：默认 `180000` 毫秒，`0` 关闭此检测。与 `timeoutMs` 一样，显式设置也不会限制 `xhigh` / `max` 等待首段回答的时间。
- `progressMs`：默认 `15000` 毫秒，检查是否需要提示等待状态的间隔；同一阶段的重复提示至少间隔约一分钟。`0` 关闭提示，保留连接心跳。
- `streamToolText`：默认 `true`。有可选工具时，允许提前显示连续两次 CLI 输出中一致的正文开头。设为 `false` 可等整轮校验后再显示。
- `optimizeToolRounds`：默认 `true`。有 `Read`、`Glob` 或 `Grep` 且允许自动选工具时，提示模型合并独立查询、只补查缺失信息。仍遵守客户端的串行限制。设为 `false` 恢复原有提示。
- `compactToolResults`：默认 `true`。在发给 CLI 的提示中简写重复结果、连续行号、重复行和路径前缀。需要逐行核对原始输出时可设为 `false`。不改变客户端历史、工具权限、`contextChars` 检查或 `usage` 估算。
- `guardCloudTools`：默认 `false`。设为 `true` 后，插件收到云端命令或未列入允许范围的工具事件时尝试停止并丢弃结果。不会修改 Claude 的本机权限设置。
- `loopTools`：默认 `["Read","Glob","Grep"]`，工具名区分大小写。`loopLimit` 默认 `4`，可设为 `3`–`100`；`0` 同时关闭提醒和暂停。
- `contextChars`：默认不设插件字符上限，设为 `0` 也不限制。Magpie 仍按 100 万 token 估算上下文，供客户端规划；模型窗口、附件读取和网关限制仍然生效。如需主动限制，设为正整数字符数，此时按每 2 个字符约 1 token 向 Magpie 报告。
- `mediaCacheMB`：默认 `32` MiB，范围 `0`–`256`。`0` 关闭内存附件缓存。
- `sessionStore`、`modelCache`：可指定对应缓存文件的基础路径，分别设为 `false` 可关闭对应磁盘缓存。额外账号的会话文件和所有账号的模型文件会追加摘要后缀。
- `runLog`：默认关闭。填写本地日志文件的绝对路径可记录模型、速度、耗时、缓存命中和错误类型等诊断信息。分享前请检查并脱敏。

## 常见问题

### 终端能用，Magpie 却提示 `cli_missing`？

Windows 默认依次查找 `%LOCALAPPDATA%\perplexity\cli\current`、`%USERPROFILE%\.local\bin`、进程 PATH 和当前用户保存的 PATH。自定义安装可以直接指定 `bin`，例如 `{"bin":"D:/Apps/perplexity"}` 对应 `D:\Apps\perplexity\cli\current\perplexity.exe`。插件不会修改系统 PATH。

### 提示未登录、`profile_mismatch` 或没有模型？

在运行 Magpie 的同一系统用户、同一 `PPLX_HOME` 下检查 `perplexity account status` 和 `perplexity computer models --efforts --json`。确认邮箱、账号权限和代理设置，再到 Magpie 重新登录或刷新模型。环境变量必须对 Magpie 进程可见。

### 基础模型能用，但 Fast 消失或报错？

磁盘缓存只保留基础模型。恢复联网后刷新目录，再按[显示独立模型](#在供应商页显示独立的-fast-模型)操作。`unsupported_service_tier` 表示当前账号没有该档位或档位已变化；`invalid_service_tier` 表示参数无效或互相冲突。选择基础模型并关闭闪电开关可恢复普通速度。

### 工具调用或长文本处理为什么暂停了？

- `tool_loop`：被监测的工具连续多轮调用参数和结果都相同。补充一条新指令说明下一步即可。
- `context_length_exceeded`：检查手动设置的 `contextChars`，以及是否有过长的工具名或分页说明无法放入 CLI 正文。
- `context_not_read`：无法确认上下文已读取，回答及工具调用已丢弃。错误会区分缺少 `READ:` 行、格式错误、校验码不匹配或搜索后读取次数不足。仅在校验行可解析时报告缺失码数。读取次数可能包含重复或部分读取。
- `compact_summary_missing`：没有收到完整的原生压缩结果，且现有对话或输出限制不足以产生本地摘录。请保留原会话。
- `request_retry_blocked` / `compact_retry_blocked`：同一请求刚刚失败，15 秒内的重复提交已在本地拦下。请先查看第一次失败的原因。仍可在原会话输入新指令；如果原快照已失效，下一次发送可能需要重新上传历史。
- `resume_unconfirmed`：原云端线程尚未确认已完成，本次未发送模型对话。请稍后在原对话继续。

### 出现 `busy` 或 `rate_limited`？

`busy` 表示插件等待队列已满或等待超时，本次对话尚未发送。请检查 `maxConcurrent` 和 `stopOnCredits`。`rate_limited` 表示账号限流，插件按 `retry_after` 暂停该账号的新请求和排队请求，缺省 60 秒。响应尚未开始时返回 HTTP 429 和 `Retry-After`。插件不会自动重发被限流的对话。

### 取消、超时或收到 `stop_unconfirmed` 后能立即重试吗？

可以[在当前会话继续](#中止后继续)。`recovery_in_progress` 表示已有请求在核对状态，等它完成即可。`stop_unconfirmed` 表示停止尚未确认，请先核实云端会话状态。Windows 上插件只终止自己启动的 CLI 进程，有会话 ID 时会请求云端停止。断网、尚未收到 ID 或宿主被强制关闭时，云端可能继续运行，立即重试可能重复计费。

### 如何升级或回退？

等任务结束，保留已导入的文件夹路径，更新文件后在插件页关闭再开启，刷新模型。v0.11 可读取 v0.3–v0.10 的会话缓存，已经淘汰的快照无法恢复。v0.6 之前的版本无法读取较长会话的共享前缀格式；来回切换版本时可分别指定 `sessionStore`。**回退到 v0.7 之前，请先在 Magpie 移除额外账号**，旧版只使用默认 CLI 登录。

从 v0.11.1 起，升级程序可以协调一次新旧宿主交接。升级程序须在切换前为每个会话文件创建同名的 `.draining` 标记，等旧宿主退出后再移除。在此期间，新宿主读取旧宿主的最新快照，并将自己的变更写入 `.incoming` 文件。标记移除后，新宿主在下次访问时合并缓存。`.incoming` 也含未加密的对话内容，请勿在交接中删除。手动解压 ZIP 不会执行这些步骤。Magpie 会限制旧宿主的收尾时间，仍在运行的超长请求可能中断。

## 工作原理与限制

```text
Claude Code / Claude Desktop
    → Magpie 网关（协议转换、模型选择、账号路由）
    → perplexity-cli 插件（校验请求、匹配会话、处理工具调用）
    → 本机 Perplexity CLI → Perplexity 云端
```

插件向 Magpie 提供 `GET /v1/models` 和 `POST /v1/chat/completions`。新会话在空临时目录中运行 `perplexity computer exec --device cloud --no-project --incognito --on-interaction fail`。每轮使用独立 CLI 进程，匹配到会话时通过 `--resume` 续接。插件使用自己的 [CLI 配置](cli-config.toml)，不改写用户的 `config.toml`。

按[官方无人值守运行说明](https://github.com/perplexityai/perplexity/blob/main/docs/automation/headless-exec.md)，`exec` 处理一条提示后退出，`--json` 用于输出事件。当前 CLI 没有公开可在同一进程内连续提交多轮提示的脚本接口。`--resume` 复用云端线程，每次发送前仍核对账号。`--plain` 用于交互终端，`perplexity connect` 用于连接设备，插件不会开启设备连接。

<details>
<summary>模型、速度和会话续接</summary>

- `service_tier: "priority"` 或 `speed: "fast"` 对应 Fast；`service_tier: "ultrafast"` 对应 Ultrafast。目标 ID 取自账号目录。`reasoning_effort` 或 `reasoning.effort` 独立选择推理强度，不支持的强度回到模型默认值。
- 加速请求最多复用 5 分钟内在线查询的目录。账号没有该档位、请求参数冲突或排队期间目标发生变化时，插件在发送提示词前拒绝请求。自动纠错沿用原档位。
- 会话匹配考虑账号、模型、速度、目标 ID、推理强度、历史和可用的 Magpie 标识，包括会话、调用方、工作目录和子代理。匹配后只发送新增内容和改动；无法确认时新开会话。标识组合以摘要保存，对话正文仍保留在快照中。
- 从 A 切到 B 时，B 只用客户端本次提供的历史和附件。切回 A 时，即使缺失部分超过上下文一半，也可核验后接续 A 自己的线程。要求同一路由、最新且唯一的未使用快照、完整匹配的历史前缀、未变的系统指令、足够的回答或调用标识，以及逐批完整的工具结果。发送前核对账号和云端隐身线程、完成状态、模型与推理强度。状态不明时保留快照并暂停本次发送。已过期或已淘汰的快照仍需重新上传历史。
- 每个会话存储最多保留 64 份快照。无标识会话默认一小时，有标识且未使用的快照默认最长 24 小时，明确记录中止的会话可核验恢复两小时。[官方隐身线程](https://github.com/perplexityai/perplexity/blob/main/docs/security/privacy-and-enterprise.md#incognito-sessions)一天后删除。插件从已知的首次完成时间起算上限，后续对话不会不断延长它。过期内容可能留在磁盘上直到下次写入。Windows 继承目录访问权限，Unix 使用文件权限 `600`。
- Desktop 更换 ID 时，要求 Magpie 的原生标识与会话钩子一致、本地索引明确记录新旧 ID 直接关联、账号与项目匹配。只匹配上一 ID 的最新可用回答，逐条比对规范化历史。工具调用和结果必须逐批一一对应，且至少有一个插件生成的调用 ID。子代理、转发请求、回退到更早历史、并发占用及无法确认关联的请求不共享该线程。索引格式由 Desktop 管理，版本变化可能导致这项优化失效。
- 工具改变工作目录时，支持同一会话在 Desktop 项目根目录与已登记子目录之间切换，也可从一个已登记子目录进入另一个。核实项目、前后目录、环境变更、完整历史和本批全部工具结果。返回曾用目录时，该目录的旧记录必须已使用、未被占用且是当前历史的严格前缀。通过云端核验后发送新增结果和目录变更。仅有路径前缀或提示词中的路径不足以续接。
- 撤回后同时更换 ID 和目录时，必须已有直接关联记录，且原线程没有比撤回时间更新的回答。待登记的撤回不能证明新 ID 归属。最后一批 `Edit` 调用回传时可补齐默认的 `replace_all: false`，前后两份工具定义都必须明确声明这一可选默认值。工具参数、替换内容和文件路径的其他变化仍会阻止跨目录续接。
- 本机 Claude 主会话的原生压缩指令可以独立出现，也可以和之前的用户消息、首尾环境提醒合并。只有完整模板启用专用纯文本处理。自定义指令过长或有效历史不足以提供正文摘录时，长输入仍需分页校验。识别后不自动纠错重发；同一账号、会话和路由下完全相同的请求在校验等失败后 15 秒内返回 `compact_retry_blocked`。无法识别的请求按普通对话处理。
- 有会话标识的主代理和子代理在续接、携带附件或历史超过 36,000 字符时，云端工具被拦截或附件校验失败后，插件不会另开线程重传历史。工具或 JSON 格式纠错最多在原线程进行一次。上述拦截和校验失败、格式纠错失败、空回答或回答中途被改写时，同一请求在 15 秒内返回 `request_retry_blocked`。长输入、附件或压缩请求已启动对话 CLI 后发生网络中断、超时或未完整结束时，也会拦下相同的快速重试，保留首次错误状态。账号、路由或请求体不同不受影响。每个登录配置在内存中最多保留 64 条失败记录，不保存请求正文，不合并运行中的请求，不缓存成功回答。

</details>

<details>
<summary>工具调用、流式输出和协议兼容性</summary>

- 客户端工具定义写入提示词。模型通过 `<tool_call>` 文本块提出请求，插件将其转换成标准 `tool_calls`。工具是否执行由客户端决定。模型对协议的遵循程度会影响可靠性。
- 有可选查询工具且允许并行时，优先提示模型在单个块的 JSON 数组中一次提出独立请求，保留单对象和多个块的解析。按可用参数建议合并附近的 `Read` 范围或用 `Grep` 返回必要上下文。拿到完整结果后提示模型利用已有信息，避免反复扫描。依赖前一步结果的操作仍应分轮；实际轮数由模型与任务决定。
- `compactToolResults` 只处理调用和结果可一一对应的完整批次。长文本中，`Read` 的连续行号按最多 32 行一组标明范围；`Glob`、`Grep`、`Bash`、`PowerShell` 的相邻相同行或共同路径前缀可用次数或前缀说明表示。保留行序、缩进和不同的内容。媒体、结构化 JSON 文档、带错误标记的结果和无法确认的格式原样发送。
- 首次上传或补发较长历史时，较早批次的同名工具输出完全一致，或 `Read` 连续行的编号、内容和空白逐行相同时，可以引用同一次发送中已给出的来源。引用不串联，编号每次重新生成。索引最多包含 4096 份结果和 65536 行；超出部分保留内容。空间允许时优先保留最新请求和末批调用与结果在正文中。
- 最新结果只引用同批次或同一线程上轮成功内联发送的原始来源。历史变化、中止恢复或插件重载后不引用此前发送的内容。不会凭参数重复就跳过本地执行。模型可能误读简写或忘记旧内容，必要时关闭该选项。
- 同一回复中，工具名和规范化参数相同的调用只交付一次。对象键顺序不影响去重，数组顺序和字符串内容保留。并行工具结果按 ID 匹配并保留原调用顺序。插件校验常见类型、必填项、长度、数值范围、`enum`、`const` 和简单对象的 `additionalProperties`，复杂规则和工具权限仍由客户端校验。
- 默认监测的工具连续两轮参数及结果均相同时，下一轮会提示模型换方法。达到 `loopLimit` 后，插件在调用 CLI 前返回 HTTP 400 `tool_loop`。新用户指令、参数或结果变化、结果不齐都会打断计数。请谨慎监测需要正常重复的轮询和写入工具。
- 普通文本随 CLI 输出转发。工具定义未变的续接只重复简短的调用规则。工具可选时，稳定的正文开头可先显示，遇到标签或反引号就等待校验。工具参数始终整批校验后交付。强制工具、附件读取校验和结构化 JSON 仍会缓冲。特定格式错误最多自动纠正一次；已发送可见正文后停止自动纠错。云端改写已显示的文字时返回 `answer_changed`，不会保存不一致的快照。
- 心跳或进度提示发出后，已返回的 HTTP 200 无法更改。后续失败通过流内错误事件返回数值 `error.status`、类型、错误码和原因，方便 Magpie 记录最终状态。例如受保护请求的附件校验失败记录为 400，运行超时为 504。失败不会产生成功结束标记。
- 支持 `stop`、`response_format`（`json_object` 和 `json_schema`）、`parallel_tool_calls` 和 `stream_options.include_usage`。`max_tokens` / `max_completion_tokens` 作为生成指导。CLI 无法控制 `temperature`、`top_p`、`logprobs`、`seed`、各类 penalty 和 `n > 1`，这些参数会被忽略。`usage` 中的 token 数是估算值。
- 启用工具时，正文中的完整工具调用示例可能触发调用或报错。反引号中的单个标签按文字处理；指定 JSON 输出时，完整 JSON 中的标签按数据处理。
- 插件仍提示模型通过客户端操作本地项目，云端工作区无法反映本机状态。默认允许 `device_list` 和 `list_devices` 查询设备列表。启用 `guardCloudTools` 后只允许只读附件处理、引用、上下文压缩和媒体生成等指定操作。两种设置下都会核对云端目标，在收到设备切换、本机执行或交互授权事件时停止，并限制本地生成文件的保存位置。收到事件时相关动作可能已经发生。

</details>

<details>
<summary>长文本、附件与上游实测数据</summary>

- 普通输入超过约 36,000 字符时，插件会将部分内容转成一个文本附件，拆分长行并标明读取范围。文件包含至少 12 个随机校验码，每页末尾都有校验码。空间允许时，分页说明会标明各页的校验序号，提醒模型补读遗漏范围并在首行 `READ:` 返回全部校验码。无会话标识时，校验失败仍可自动重读一次，使用新校验码并从原始历史重新生成压缩后的工具结果。通过检查也无法保证模型记住每个细节。
- 用户消息支持图片、PDF、音频和视频，来源可为 `data:`、`http(s):` 或 `file:` URL。每次最多 24 个媒体文件，每个最大 20 MiB，数量超限时优先保留最新内容。读取失败或超限会在正文中标明。续接时已上传的相同内容可复用。
- 远程内容由本机下载，每次检查地址和重定向，拒绝直接指向本机或局域网的地址。代理自行解析域名时，插件无法识别代理把公网域名解析到内网的情况。`file:` 仅接受经过内容检查的普通媒体文件。
- 内存附件缓存按可用的会话范围复用本地和内嵌附件，最多 64 项，下次访问时淘汰闲置 5 分钟的内容。每次检查本地文件信息和读取权限；若文件可能在元数据不变时被改写，可设 `mediaCacheMB: 0`。远程 URL 不跨轮缓存。
- 云端生成的文件在轮次结束时取回。单文件上限 8 MiB，整轮合计 12 MiB。图片用 data URL 嵌入 Markdown，其他文件以下载链接返回，超限时列出文件名和大小。普通正文中的 `pplx://` 内部链接会被移除，工具参数和结构化 JSON 中的链接会保留。
- [上游项目的测试记录](https://github.com/ly6656/magpie-perplexity-cli/tree/98e46fee9de6b59afebb46378835469a1c27508c)使用 Apple 芯片 Mac 和 CLI 2026.12.23。Opus 5.6 在 medium 强度下处理 110 万英文字符耗时 34、36 秒，110 万密集中文字符耗时 97 秒，约 451 万中英混合字符耗时 281 秒。每项仅一两次。上游还记录了早期 Gemini Helium 的 300 万字符测试；Sonnet 5.6 未按相同分页方式验证。可自行调整 `contextChars`，请勿把这些样本当作当前账号的速度或可用窗口保证。

</details>

<details>
<summary>排队、网络重试与诊断日志</summary>

- 插件在等待中的会话和子代理之间轮流分配空位，同一队列按进入顺序处理。积分保护和限流冷却按邮箱隔离，仅对当前插件实例生效。
- 临时连接故障时，登录状态、模型目录、用量查询和媒体下载可在原超时范围内重试一次。限流或认证失败不会触发重试。网络异常时插件不会自动重发模型对话。
- `runLog` 每行记录一个 JSON 对象。`model`、`serviceTier`、`effort` 和 `resumed` 分别表示目标模型、速度、推理强度和是否续接。`recovered: true` 表示已通过中止恢复核验。`prepareMs` 包含准备和恢复核验（`recoveryMs`），`queueMs` 表示等待空位的时间。
- 从取得空位开始计时：`accountCheckMs` 为账号核对耗时，`execMs`、`sessionMs`、`firstStepMs`、`firstMs` 和 `turnEndMs` 依次记录启动 CLI、收到会话 ID、首次处理进展、首次非空回答和轮次结束事件的时间点。缺少对应事件时省略。`drainMs` 是结束事件到 CLI 退出的耗时；`maxGapMs` 是最长无进展时间，`idleMs` 是最后生效的无进展时限。单位均为毫秒。
- `firstVisibleMs`、`toolReadyMs`、`totalMs` 从插件收到对话请求算起，分别记录首次可见正文、工具参数校验完成并交付、请求结束的时间，包含纠错。空进度事件不计入可见正文，耗时不含客户端渲染和工具执行。
- `historyHits`、`mediaHits`、`mediaRetries`、`repeats`、`toolCount` 记录历史复用、附件命中、下载重试、连续相同轮数和工具数。`delivery` 记录最终结果或 `retry`，本地拒绝记为 `attempt: 0`。
- `lookupBatches` 和 `lookupCalls` 统计最近连续含查询的完整批次数和查询次数。`toolResultChars`、`toolResultSavedChars` 和 `toolResultRefs` 记录本次处理的字符串结果原长、正文减少的字符数和整份结果引用次数。字符计数按 JavaScript 字符串长度计算，不含标题、调用规则或附件分页开销，不能据此推算积分。
- `historyRefs` 和 `historySavedChars` 记录本次发送内部的历史引用数和节省字符数，已计入 `toolResultSavedChars` 的节省量无需再相加。`compact` 为 `direct` 或 `joined` 时表示识别到原生压缩。`resumeCheck: "catchup"` 表示补发大段历史前成功核验了原线程。
- `compactSource` 为 `model`、`local_format` 或 `local_cancelled` 时，分别表示交付了模型摘要、回答格式不完整时的本地摘录、确认取消设备切换所在会话后的本地摘录。`outcome` 记录 CLI 状态，`delivery` 记录最终交付状态。
- `resumeCheck` 为 `age`、`desktop` 或 `desktop_dir` 时，分别表示通过了长间隔、Desktop 换 ID 或项目内进入子目录的核验；`resumeCheckMs` 记录耗时。`contextPages`、`reads`、`readFailures`、`searched`、`readChecks` 记录计划页数、读取成功与失败次数、是否搜索及校验码总数。`readCheck` 为 `ok`、`missing_line`、`invalid_line`、`missing_codes` 或 `search_without_reads`。`missingReadChecks` 记录可核实的缺失数量，`retryRead` 标明上次失败原因。

</details>

## 开发与测试

使用完整源码目录。安装 ZIP 只包含运行文件和文档。以下命令使用模拟 CLI 和本机回环服务，无需真实登录或模型积分。Node.js 需 22 或更新版本，也可使用 Bun。

```powershell
node --test
bun test ./plugin.test.mjs --timeout 20000
node scripts/bench-tools.mjs
node scripts/bench.mjs
npm.cmd pack --dry-run
```

`bench-tools.mjs [插件目录] [轮数]` 默认模拟 500 轮 `Read` 调用，中途重载 4 次，检查会话续接、参数、调用 ID 和增量提示。`bench.mjs [插件目录]` 测量本地工具解析、附件准备和带磁盘缓存的模拟对话。要检查已安装的 Magpie 宿主，运行 `node scripts/host-check.mjs <magpie-bun路径> <host.js路径> [插件目录]`。

在 Windows 上使用真实 Claude Code、隔离的 Magpie 网关和模拟 CLI 验证了速度选择和等待状态事件。网关测试覆盖中止、无进展超时以及两种情况下的增量续接。模拟测试无法验证云端服务实际接受续接的成功率、积分倍率或 Claude Desktop 的界面表现。

## English

**Magpie Perplexity CLI Plus** connects Claude Code and the Code tab in Claude Desktop to the models available through your official Perplexity CLI account. This unofficial MIT fork of [ly6656/magpie-perplexity-cli](https://github.com/ly6656/magpie-perplexity-cli) runs natively on Windows 11. Both plugins register `perplexity-cli`. Enable only one at a time.

> [!IMPORTANT]
> This project is independent of Perplexity and has no endorsement or support from it. Review the [Terms of Service](https://www.perplexity.ai/hub/legal/terms-of-service) and [Acceptable Use Policy](https://www.perplexity.ai/hub/legal/aup) before use. The project cannot confirm whether this use is permitted. Your account could be limited or suspended. Prompts, history, tool definitions, results and attachments go to Perplexity. Requests may consume included usage or paid credits.

### Install

1. Install [Magpie](https://usemagpie.ai/docs/start) and the [official Perplexity CLI](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/install-and-update.md). You need access to Perplexity Computer. The `pplx` Search API tool lacks the required commands. Magpie manages Bun. Remote attachments use Windows `curl.exe` or `/usr/bin/curl` on macOS/Linux.
2. Extract the ZIP or use the source checkout. Open **Magpie → Plugins → Add plugin** and enter the absolute path of the folder containing both `package.json` and `index.mjs`. Keep that folder in place.
3. In **Providers → Perplexity CLI Plus**, use your existing CLI sign-in or sign in with a browser. To sign in from the terminal without connecting a device, run `perplexity login --account-only`. Check the active profile with `perplexity account status`.
4. Refresh the provider's models and select the ones you want to expose. In **Agents → Claude Code**, select a `perplexity-cli/<model-id>` model and restart Claude Code. To restore the previous settings, run `magpie claude disconnect`.
5. For **Claude Desktop**, select **Agents → Claude Desktop → magpie**, fully quit Desktop, then reopen it and choose a model under **Code**. Restart Desktop after changing the model list. Gateway mode has a separate profile; switching back restores the previous view. See [Magpie’s Desktop guide](https://usemagpie.ai/docs/claude-desktop).

If both commands are on PATH, you can add the plugin and inspect the catalog from the plugin root:

```sh
magpie plugin add "$PWD"
magpie plugin login perplexity-cli
magpie provider models perplexity-cli
perplexity computer models --efforts --json
```

### Use `/compact` in the existing conversation

Claude Code and the Code tab in Desktop write the native compaction boundary and handle subsequent tool calls and permissions. The plugin never edits Claude's transcripts. For a complete native text-only template, it keeps the task alongside an inline record of requests, progress and tool activity. Longer source material and tool definitions travel as an optional reference, with earlier turns already in the thread on resume. This path needs no `READ:` line. Ordinary long chats retain their read checks.

`compactSource` in diagnostics identifies the delivered result. `model` means a complete `<summary>`; quoted historical tool calls stay text. If a finished answer lacks that format, `local_format` identifies a labeled extract of the current client input. In default mode a device switch stops the run. Only verified cancellation on the matching account, private thread, model and effort permits `local_cancelled`. The extract excludes the rejected answer and remote step output. If no usable summary or extract is available, the plugin returns `compact_summary_missing`.

**Extracts omit details.** They can shorten messages and list a tool, target and result status without its full output. Check files and pending work before acting. The original request can upload files and consume credits. Producing the extract sends no extra inference request. Connection failures, user cancellation, approval requests and unconfirmed stops still fail.

### Continue after stopping

Stay in the same Claude conversation and send the next instruction with the same account, model, speed and effort. A previous tool operation may already have changed files. Check current state before repeating it.

With `recoverInterrupted: true` (default), the plugin matches the latest checkpoint against the identified conversation, verifies the account and queries the exact cloud thread. A confirmed cancellation on a matching private thread permits incremental continuation from the last completed exchange. This check also covers resumed turns interrupted by a blocked cloud command and v0.8 checkpoints. An accepted stop request alone cannot authorize a resume. A missing or expired checkpoint may require uploading client history to a new cloud thread in the same Claude conversation. If a stop is unconfirmed, check the session before sending again.

`progressMs` defaults to `15000`. Streaming requests can show status in a separate thinking block, including planned pages, completed read operations and why a second read is needed. Reads can overlap or cover part of a page. Unchanged stages and counts repeat about once a minute. Clients may hide these notices or count them in the live token display. JSON responses and assistant text stay clean.

With `xhigh` or `max`, the plugin waits indefinitely for the first nonempty CLI answer. It omits `--timeout` and starts both `idleTimeoutMs` (default 180 seconds) and `timeoutMs` (default 600 seconds) only after the first nonempty answer arrives. Steps, notifications and empty output do not start these timers. Other efforts retain both limits from CLI startup. Set `idleTimeoutMs` to `0` to disable idle detection. A silent turn keeps its CLI process running until it ends or you cancel; clients, gateways and the cloud service can still disconnect. The plugin never automatically replays a timeout.

### Fast and Ultrafast

Normal speed is the default. Higher speeds may cost more. In the **Agent** model picker, hover over or select a supported base model and use the lightning button beside the star. Each agent has its own setting. Claude Code's `/fast` has [separate availability checks](https://code.claude.com/docs/en/fast-mode). The Magpie control works independently.

To list separate `· Fast` and `· Ultrafast` entries in **Providers**, add `"showSpeedModels": true` to the plugin options, refresh the catalog, enable the entries you need, then select one in the client. Displaying them alone does not activate acceleration. To return to normal, choose the base model and turn off its lightning button.

For the command line, use `magpie claude fast perplexity-cli/<model-id> on`, `ultra` or `off`. Replace `claude` with `claude-desktop` for Desktop. The plugin maps `service_tier: "priority"` or `speed: "fast"` to Fast and `service_tier: "ultrafast"` to Ultrafast. Reasoning effort is independent. The target ID comes from that account's `speeds` array. Accelerated turns reuse a live catalog for up to five minutes. A disk snapshot alone cannot enable acceleration. Conflicting or unsupported tiers are rejected before sending the prompt.

### Multiple accounts

Add each authorized account under **Providers → Perplexity CLI Plus**. The default account uses `pplxHome`, then `PPLX_HOME`, then the CLI default. Browser sign-in creates a separate profile with `login --account-only --browser`. To import an existing login, give the absolute path of its local [PPLX_HOME directory](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/authentication.md#separate-profiles-with-pplx_home). See the [PowerShell example](#powershell-profile).

Repeat sign-ins update the binding for that email. Magpie keeps the email, plan when available and additional profile paths. The plugin verifies the email after queueing and before each send, including corrections. Keep the profile unchanged while it is in use.

For continuous coding, select rotation with **session** affinity in [Magpie routing](https://usemagpie.ai/docs/zh/start#routing). **Turn** affinity can select another account for each user message. For private work, select one account, use **strict** affinity and disable fallback routes. A new account can receive client-supplied history, code, tool results and attachments. Cloud thread IDs stay with their original profile.

### Settings

Read the current options with `magpie plugin options <plugin-path>`. Supply the complete merged JSON object to set them. For Windows PowerShell, see the [quoting example](#在-windows-中修改插件选项). Refresh the catalog after changes.

- `bin`: Windows checks the configured executable or installation root, `%LOCALAPPDATA%\perplexity\cli\current`, `%USERPROFILE%\.local\bin`, the process PATH and the saved user PATH. For example, `"D:/Apps/perplexity"` selects `D:\Apps\perplexity\cli\current\perplexity.exe`. Other platforms default to `~/.local/bin/perplexity`.
- `pplxHome` selects the default login; `profilesDir` sets the root for new browser profiles. `showSpeedModels` defaults to `false`.
- `routeByUsage` defaults to `true`. Magpie can use the included usage percentage for routing. At 100%, it may consider that plan exhausted even with paid credits left. Set this option to `false` for display only. The credit balance is informational.
- **Cloud tool filtering defaults to off** (`guardCloudTools: false`) as of 0.12.0. Leads, subagents and native compaction continue through cloud command and tool events. The service can run commands, access the network or connected services and change remote files outside Claude's local approval flow. Results can affect the answer. Set `guardCloudTools: true` to restore the previous filtering policy.
- `stopOnCredits` defaults to `false`. When enabled, sends are serialized per account. Completed answers return immediately. By default, the plugin waits five seconds before checking session usage. Queued turns and corrections wait. A charge (`credits_spent`) or unknown result (`credits_unverified`) pauses that account until you check usage and reload. **This cannot prevent the first charge or guarantee free usage.**
- `maxConcurrent` defaults to unlimited (omitted or `0`). Set a positive integer to cap simultaneous turns across accounts. The plugin declares no per-account limit to Magpie. Magpie settings and Perplexity rate limits still apply. Parallel turns start separate CLI processes and may consume quota faster.
- `maxQueued` (default `64`, `0` rejects when busy) and `queueMs` (default `120000` milliseconds) only apply when an explicit cap or `stopOnCredits` causes a wait. Waiting sessions and subagents take turns. Cooldowns and credit protection are per email within the plugin instance.
- `sessionHours` (integer `1`–`24`, default `24`) controls the idle window for an unused, identified checkpoint. After one hour or a Desktop ID or directory change, the plugin verifies the account and exact completed private thread, model and effort before resuming. Expired threads need a fresh upload. An inconclusive status check (`resume_unconfirmed`) or network failure stops the turn before sending the prompt.
- When switching A → B, B receives only history and attachments supplied by the client. Returning to A can resume A's own verified private thread even when the missing turns exceed half the context. This requires the unique latest unused checkpoint on the same route, matching history and system instructions, sufficient reply or call evidence and complete tool batches. `resumeCheck: "catchup"` records a successful verification.
- `resumeDesktop` defaults to `true` on Windows. When a new local Claude lead ID has a matching history, the plugin may read the Desktop session index under `%LOCALAPPDATA%\Claude-3p\claude-code-sessions`. It requires a direct ID link in one project, matching route and account, the latest unused reply and identical normalized message history. Every tool call must have exactly one result in its batch, with at least one plugin-generated ID in the history. It does not scan transcripts or send the index to the model. Set to `false` to disable this separate lookup. Subagents, remote requests, earlier branches and unsupported index formats cannot use this handoff.
- This lookup also covers moves between the original Desktop project root and registered subfolders or between two registered subfolders. A matching environment update, complete history and all pending tool results are required. A simultaneous ID change needs a committed direct link in that project with no later answer in the previous thread. A pending rewind cannot establish ownership. Claude may add `replace_all: false` to a final `Edit` call if both schemas declare that optional default. All other arguments must match. A return to a previously used directory under the same ID requires consumed, unclaimed, strictly earlier prefixes of this history. `resumeDesktop: false` disables these lookups.
- A local Claude lead can send native compaction separately or appended to prior text (`compact: "direct"` or `"joined"`), including surrounding environment reminders. Abbreviated prompts, oversized custom instructions and long histories with insufficient material for an inline record can still require verified paging. Identified compaction skips automatic correction. After a validation failure identical submissions on the same route are rejected for 15 seconds (`compact_retry_blocked`). Independent and in-flight requests are unaffected. Unrecognized prompts follow normal chat handling.
- For identified leads and subagents, a resumed turn, a turn with attachments or a history over 36,000 characters gets no automatic full replay after blocked actions or failed read checks. Tool and JSON formatting may be corrected once on the same thread. After these failures, rejected formats, empty replies or changed output, identical submissions are refused locally for 15 seconds (`request_retry_blocked`). Long, attached and compaction requests with a possible upload also get this protection after timeouts, transport failures or incomplete turns, retaining the original status. Each profile keeps up to 64 recent failure fingerprints in memory. Different routes or inputs, concurrent submissions and successful replies remain independent.
- `optimizeToolRounds` defaults to `true`. With optional lookup tools, the model is encouraged to group independent requests, use focused ranges and check only missing information. Serial and forced tool choices still apply. The model decides how many rounds to use.
- `compactToolResults` defaults to `true`. The CLI prompt can group consecutive `Read` line numbers and repeated rows or path prefixes in `Glob`, `Grep`, `Bash` and `PowerShell` results. A replay can reference identical historical results from the same tool and exact overlapping numbered `Read` ranges within this upload (`historyRefs`, `historySavedChars`). The optional index covers up to 4096 results and 65536 rows. Larger histories still go through. The latest batch can reference itself or the previous successful inline batch on the same thread. References never chain or survive a reload. Set this option to `false` for verbatim output. History matching, input limits and usage estimates use the original messages.
- `loopTools` defaults to `["Read","Glob","Grep"]`. After two identical completed rounds the model is prompted to change approach. `loopLimit` defaults to `4` and accepts `3`–`100` or `0` to disable detection. A `tool_loop` response means the request stopped locally. Send a new instruction to continue.
- Omit `contextChars` or set it to `0` for no plugin character cap. The default planning estimate remains 1,000,000 tokens. A positive integer sets a local character ceiling and an estimate of one token per two characters. Model, attachment and gateway limits still apply. `mediaCacheMB` defaults to `32` MiB (`0`–`256`). Use `0` to disable attachment reuse.
- `sessionStore` and `modelCache` accept file paths or `false` to disable their respective disk caches. `runLog` is off by default. An absolute path enables JSON Lines diagnostics including `model`, `serviceTier`, `accountCheckMs`, `queueMs`, `firstVisibleMs`, `toolReadyMs`, `totalMs` and cache counters.
- `lookupBatches` and `lookupCalls` count recent consecutive lookup batches and calls. `toolResultChars`, `toolResultSavedChars` and `toolResultRefs` measure result text length, characters saved and exact references. These counters exclude prompt formatting and do not measure billing.
- `resumeCheck` (`age`, `desktop` or `desktop_dir`) and `resumeCheckMs` describe verified resumes. `contextPages`, `reads`, `readFailures`, `searched` and `readChecks` describe attachment processing. `readCheck` distinguishes `ok`, `missing_line`, `invalid_line`, `missing_codes` and `search_without_reads`. `missingReadChecks` gives a known count; `retryRead` gives the previous failure reason.

### Local data and upgrades

Browser profiles contain CLI credentials. They live in `%LOCALAPPDATA%\magpie-perplexity-cli-plus-profiles` on Windows or under `$XDG_DATA_HOME` (default `~/.local/share`) on Unix. Removing a Magpie account leaves its CLI sign-in intact. To sign out, set `PPLX_HOME` to the correct profile, verify the email with `perplexity account status`, then run `perplexity logout --account-only`.

The cache is `magpie-perplexity-cli-plus` under `XDG_CACHE_HOME` when set, otherwise `%LOCALAPPDATA%` on Windows or `~/.cache` on Unix. `sessions.store` and additional `sessions.store.<hash>` files contain compressed, **unencrypted** conversation text and tool results. Each store holds up to 64 snapshots. Anonymous sessions have a one-hour window. Identified checkpoints marked as interrupted may be verified for two hours from the last completed reply. The [incognito thread lifetime](https://github.com/perplexityai/perplexity/blob/main/docs/security/privacy-and-enterprise.md#incognito-sessions) is one day; normal resumes keep the first known completion time as a bound. Older data can remain until the next write. Disable the plugin before deleting those files. Model catalogs use `models.json.<hash>`.

Update the existing folder between tasks, toggle the plugin off and on, then refresh models. Version 0.11 reads session stores from 0.3–0.10. Evicted checkpoints cannot be restored. Versions before 0.6 cannot read the shared-prefix format used by longer sessions. Remove additional accounts before downgrading to a version earlier than 0.7.

From 0.11.1, an installer can coordinate a single host handoff. It must create a `.draining` marker beside each session store before switching versions and remove it only after the old host exits. The new host reads late snapshots from the old host and saves its own changes in a separate `.incoming` file. It merges the files on the next access after the marker is removed. The temporary file also contains unencrypted conversation data. Keep it in place during the handoff. Extracting a ZIP alone does not coordinate a handoff. Magpie limits the time a retiring host can spend finishing active requests, so a long request can still be interrupted.

### How it works and known limits

- Magpie translates client protocols to Chat Completions. Each turn starts `perplexity computer exec` in a temporary folder. New sessions use `--device cloud --no-project --incognito --on-interaction fail`. Matching conversations use `--resume` with incremental changes. Switching account, model, speed or effort can open a new thread and resend history.
- The [official headless interface](https://github.com/perplexityai/perplexity/blob/main/docs/automation/headless-exec.md) runs one prompt and exits. `--json` streams output events. There is no documented persistent multi-prompt input channel. The plugin uses cloud thread continuity and checks the account before each send. It does not automate the interactive terminal or enable a device connection.
- The model requests client tools through `<tool_call>` text blocks. The plugin validates, deduplicates and converts them to `tool_calls`. The client controls execution and permissions. Complex schemas still need client validation. Full call examples in prose may trigger a call or an error. Tags in a complete structured JSON reply remain data.
- Plain text streams as it arrives. With optional tools, `streamToolText` defaults to `true` and can release prose confirmed by a second update before the first markup. Tool arguments, mandatory calls, verified attachments, native compaction and JSON wait for validation. An unchanged tool catalog needs only a short reminder on resume. A malformed result may trigger one correction before visible output. The default policy allows `device_list` and `list_devices` queries. Both modes check the cloud target and local asset destination and stop on device switching, local execution or interaction requests. An action may already have happened when its event arrives.
- Heartbeats and progress can commit HTTP 200 before the answer. A later error event carries a numeric `error.status`, type, code and reason so Magpie can record the failure, for example 400 for a protected read rejection or 504 for a runtime timeout. Failed streams omit the success terminator.
- `stop`, `response_format`, `parallel_tool_calls` and `stream_options.include_usage` are supported. Token caps are guidance and `usage` is estimated. Sampling parameters, penalties, `logprobs`, `seed` and `n > 1` are ignored.
- Long input above roughly 36,000 characters may be uploaded as a paged text attachment with random read checks. Where space permits, page ranges include the expected check indices. The model is asked to reread gaps and return all codes on the first line. Unidentified requests may still get one full correction with fresh codes. A failed check returns `context_not_read` with the reason. A successful check cannot guarantee full recall. Exceeding a configured character limit or the available space for inline instructions returns `context_length_exceeded`. See the [upstream macOS measurements](https://github.com/ly6656/magpie-perplexity-cli/tree/98e46fee9de6b59afebb46378835469a1c27508c) for historical examples.
- Images, PDFs, audio and video support `data:`, `http(s):` and `file:` URLs, up to 24 media files per request and 20 MiB per file. Local and inline attachments may be reused within a session for up to five idle minutes, with 64 cache entries. Remote URLs are rechecked on every request, including redirects. A proxy resolving a public name to a private address can defeat local address checks. Generated media arrive in Markdown, limited to 8 MiB per file and 12 MiB per turn.
- Transient failures can trigger one retry on read-only queries or downloads. Chats are never replayed automatically on network failure. Rate limits pause the account for `retry_after` or 60 seconds by default. A disconnect before the session ID arrives or a network failure can leave the cloud turn running. Check the session before retrying, especially after `stop_unconfirmed`.

### Tests

Use the full source checkout. Run `node --test` with Node.js 22+ or `bun test ./plugin.test.mjs --timeout 20000`. `node scripts/bench-tools.mjs` simulates 500 tool rounds across four reloads. `node scripts/bench.mjs` measures local parsing, attachments and simulated conversations. `node scripts/host-check.mjs <magpie-bun> <host.js> [plugin-directory]` checks the installed Magpie host with temporary accounts and a mock CLI. These checks do not measure live inference speed or billing.

## 致谢与许可 · Credits and license

- 上游项目 / Upstream: [ly6656/magpie-perplexity-cli](https://github.com/ly6656/magpie-perplexity-cli)
- Alma（AI 助手）参与了需求拆解、任务协调和验收。Alma, an AI assistant, helped with requirements, coordination and acceptance checks.
- [MIT License](LICENSE)
