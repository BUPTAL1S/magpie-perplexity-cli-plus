# Changelog

## 0.12.1

- 修复原生 `/compact` 与之前的用户消息合并、末尾附有环境提醒时漏识别的问题。默认允许 `device_list` 和 `list_devices` 查询，仍会停止设备切换、本机执行和交互授权。
- 完整的 Claude 压缩模板优先使用正文中的对话记录，长历史和工具定义留作参考，避免逐页校验码与原生格式冲突。普通对话的附件校验不变。压缩结果中的历史工具示例只作为文本返回。
- 云端回答缺少完整摘要或设备切换所在的隐身线程经核实已取消时，可从当前请求生成带标注的本地摘录。摘录会省略细节并折叠连续重复行。Claude 继续管理压缩边界、后续工具和审批。
- Recognize joined native `/compact` prompts with trailing reminders. Allow device listing by default while stopping on device switches, local execution and interactions.
- Give the summarizer an inline record and optional long reference material. Keep ordinary attachment checks and treat historical tool examples as text during native compaction.
- Support labeled client-only extracts after a malformed completed reply or a verified cancellation following a device switch. Extracts shorten long passages and fold repeated lines. Claude retains control of the boundary, subsequent tools and approvals.

## 0.12.0

- 默认关闭插件对云端命令和内置工具的拦截。主代理、子代理和压缩请求遇到 `true`、目录查询或其他云端步骤时会继续。云端可能联网、执行命令或修改远程文件。可用 `guardCloudTools: true` 恢复旧策略。本机设备隔离、客户端审批和附件校验不变。
- 识别合并在上一条用户消息之后的 Claude 原生压缩指令，分开显示历史和当前任务。长附件末尾重申压缩任务，保留客户端格式、工具协议和一次发送策略。流内错误消息补充 HTTP 状态。
- 切换账号时，对本次请求中完全相同的历史工具结果及重叠的 `Read` 行减少重复传输。切回原账号时，核实原线程、完整历史前缀和工具批次后，可以增量补发超过一半的历史。账号间不共用线程或快照。
- Cloud tool filtering is now opt-in (`guardCloudTools: true`). Remote commands, file changes and network access can occur. Local device isolation, client approvals and attachment verification remain in place.
- Recognize Claude compaction appended to earlier user text. Keep its native format and tools, distinguish the task from the history, and include HTTP status in streamed error messages.
- Reuse identical historical results and overlapping numbered `Read` ranges within a single upload. A verified return to a previous account can send only the missing turns even after a large gap. Accounts keep separate threads and checkpoints.

## 0.11.4

- 修复心跳或进度提示后发生错误时 Magpie 仍记录 `200 · 失败` 的问题。流内错误包含数值状态、类型、错误码和原因。
- 有标识的长请求、附件请求和续接请求遇到云端工具拦截或附件校验失败后，停止另开线程重传历史。主代理和子代理分别拦截 15 秒内完全相同的失败重试，保留并发、原生压缩和工具协议。
- 续接时因拦截云端命令而中止，保留匹配快照供后续核验。确认原隐身线程已取消且账号、模型和推理强度一致后才能恢复。分页提示增加各页校验序号及补读说明。
- Include a numeric status in stream errors so Magpie records failures after progress or heartbeats.
- Prevent automatic full uploads after blocked cloud actions or failed reads on identified long, attached and resumed requests. Suppress identical failed retries for 15 seconds per route without limiting concurrency or changing native compaction and client tools.
- Keep interrupted checkpoints after a blocked command on resume. Verify cancellation, account, private thread, model and effort before reuse. Add page check indices and instructions to reread gaps.

## 0.11.3

- 修复 Desktop 已登记的 ID 变更、项目内目录变化和工具回传同时发生时的续接。支持与正文合并的环境提醒，核对 `Edit` 的可选默认值及整批工具结果。
- 对识别出的 Claude 原生压缩请求保留原协议。云端违规工具、附件校验等失败不再触发插件自动纠错重发，15 秒内拒绝重复提交相同的失败请求。
- Resume after a documented Desktop ID change coincides with a shell move and returned tools. Verify joined environment reminders, the optional `Edit` default and the full result batch.
- Keep the native Claude compaction protocol. Skip automatic correction following blocked cloud actions and validation failures; suppress identical retries for 15 seconds.

## 0.11.2

- 取消插件默认的 200 万字符硬上限。`contextChars` 省略或为 `0` 时不限制，正整数仍可主动限制。保留客户端的上下文估算、压缩请求、历史和工具协议。
- 支持同一 Desktop 项目中已登记子目录之间的切换和返回，核验目录变更与整批工具结果后再续接。明确长附件中的历史命令只供参考。
- Remove the default two-million-character cutoff. Omit `contextChars` or set it to zero for no local cap. Positive limits remain available. Keep the client's planning estimate, compaction requests, history and tool protocol.
- Resume across verified moves between registered Desktop subfolders, including returns. Check the environment change and the entire tool batch. Distinguish past commands in long attachments from current requests.

## 0.11.1

- 支持在升级程序协调的热更新期间分开写入会话缓存。旧宿主退出后，合并双方的回答、占用状态和中止记录。保留原有并发设置。
- During a coordinated hot update, the incoming host writes session changes separately. Once the old host exits, merge replies, claims and interruption records from both hosts. Concurrency settings stay unchanged.

## 0.11.0

- 有明确标识的正常会话默认可续接最长 24 小时（`sessionHours`）。间隔超过一小时或 Desktop 更换会话 ID 后，先核对账号和原云端线程。中止恢复仍限两小时。
- Windows Claude Desktop 的 Code 标签页更换 ID 时，支持依据本机 Desktop 的直接关联记录续接原会话。仅限同一项目的主代理、上一轮完整历史与工具调用匹配、原线程尚未被使用的情况。`resumeDesktop: false` 可关闭。
- 同一 Desktop 主代理执行工具后进入项目内已登记的子目录时，核对项目根目录、环境变更和整批工具结果后可续接，保留工作目录变化。
- 完整重读时重新压缩工具结果，不引用上次请求的输出。流式提示显示计划页数、读取完成次数和纠错原因。报错与可选日志区分校验行缺失、格式错误、校验码不符以及搜索后读取不足。
- Keep identified checkpoints eligible for up to 24 hours (`sessionHours`). Verify the exact private thread after an hour or a Desktop ID change. Interrupted recovery keeps its two-hour window.
- On Windows, follow a direct local Claude Desktop Code session link only for a matching lead conversation, project, complete history and tool evidence. Disable this lookup with `resumeDesktop: false`.
- Keep the same Desktop lead session when tools move its shell into a registered project subfolder, after verifying the project root, environment change and complete result batch.
- Preserve self-contained result compaction during a full correction. Report planned pages, completed reads and distinct verification failures in progress notices, errors and optional diagnostics.

## 0.10.1

- 取消插件默认的两个并发名额限制，同时移除向 Magpie 声明的每账号上限。`maxConcurrent` 省略或设为 `0` 时不限并发，仍可手动指定正整数。保留按账号核验积分、限流冷却和取消请求的行为。
- Remove the default two-turn cap and the per-account cap advertised to Magpie. Omit `maxConcurrent` or set it to `0` for unlimited concurrency. Explicit positive limits, opt-in credit checks, rate-limit cooldowns and cancellation still work.

## 0.10.0

- 可选查询工具默认引导模型合并独立请求、按范围读取、利用已有结果；保持串行、强制调用、整批校验和权限限制。可设 `optimizeToolRounds: false` 关闭。
- 默认在 CLI 提示中简写连续行号、相邻重复行和路径前缀。实际返回的相同长文本可引用同批或同线程上批结果。原始消息仍用于历史校验、循环保护和输入上限。可设 `compactToolResults: false` 关闭。
- 诊断日志增加查询次数、批次数、结果长度、节省字符数和引用次数。补充官方 `exec` 和 `--resume` 的进程与会话边界。
- Encourage independent lookup calls in one validated array, focused reads and reuse of available evidence. Keep client permissions and serial or mandatory choices.
- Compact numbered reads, repeated rows, path prefixes and identical result text in CLI prompts. Keep the original history for matching, loop detection and size checks. Both optimizations can be disabled independently.
- Add lookup and compaction counters to diagnostics and document the CLI's single-prompt process model.

## 0.9.2

- `xhigh` 和 `max` 等待首段回答不再限时。新建和续接时均省略 CLI 的 `--timeout`，收到第一段非空回答后才开始计算运行时间和无进展时间。保留等待提示、手动中止和其他推理强度的超时保护。
- For `xhigh` and `max`, omit the CLI deadline and defer both timeouts until the first nonempty answer. Waiting notices, manual cancellation and other effort levels are unchanged.

## 0.9.1

- 按推理阶段处理无进展超时：`xhigh` 和 `max` 在云端启动后等待首段回答时默认允许 360 秒静默，其余阶段仍为 180 秒。显式设置优先。识别变化的 CLI 处理记录，减少重复等待提示。
- 工具未变时缩短续接提示。默认提前显示可选工具轮次中已稳定的正文开头，参数仍需整批校验。可用 `streamToolText: false` 关闭。回答改写后不再保存不一致的快照。
- 有明确标识且记录了中止的快照可在上次成功回答后两小时内核验恢复。诊断日志增加恢复、云端启动、首段回答、无进展间隔与收尾耗时。
- Allow longer first-answer silence for `xhigh` and `max`, recognize changing progress notes and reduce duplicate waiting notices.
- Shorten repeated tool instructions and stream stable prose before optional tool calls. Keep batch validation and discard inconsistent snapshots.
- Allow two hours for verified recovery of identified interruptions and add per-stage timing diagnostics.

## 0.9.0

- 中止后，在原 Claude 会话中发送下一条消息时，核对历史、账号及指定云端线程的取消状态，再尝试增量续接。支持检查 v0.8 已用快照。`recoverInterrupted` 默认开启。
- CLI 连续 180 秒没有进展时中断请求，有会话 ID 时请求云端停止，不自动重发。`idleTimeoutMs: 0` 可关闭检测。
- 流式响应在思考区显示等待阶段和时长，默认每 15 秒一次。`progressMs: 0` 可关闭提示。
- Verify a cancelled cloud thread against the last matching checkpoint before resuming, including v0.8 snapshots.
- Stop a stalled turn after 180 seconds without progress. Leave retries to the user.
- Send streaming wait updates separately from assistant text, tool arguments and JSON every 15 seconds.

## 0.8.0

- 读取每个账号的 `speeds`，向 Magpie 声明 Fast、Ultrafast 档位。支持原生闪电按钮，默认普通速度。加速可能消耗更多额度或积分。
- 按 CLI 目录中的实际模型 ID 选择速度，推理强度独立设置。`showSpeedModels: true` 可额外列出加速模型，方便没有速度开关的客户端选择。
- 按档位和目标模型隔离续接。拒绝无效、冲突、不可用或仅由磁盘缓存提供的加速请求。诊断日志新增 `serviceTier`。
- Advertise each account's Fast and Ultrafast tiers to Magpie, with normal speed by default. Faster tiers may cost more.
- Use the CLI's speed model IDs independently of effort. Enable `showSpeedModels` for separate selectable entries.
- Isolate resumable threads by speed and target model. Reject conflicting, unavailable or unverified upgrades. Log `serviceTier` when diagnostics are enabled.

## 0.7.0

- 接入 Magpie 多账号路由。保留默认 CLI 登录，支持从 Magpie 发起浏览器登录，或导入已登录的本地 `PPLX_HOME`。
- 按账号和配置目录隔离模型、会话及附件，按邮箱隔离冷却和积分保护。`maxConcurrent` 和 `maxQueued` 仍对整个插件生效。
- 对话排队结束后核对 CLI 邮箱，账号不符时停止。额外的状态查询耗时记入 `accountCheckMs`。
- 上报套餐已用百分比，`routeByUsage: false` 可切回仅展示。切换账号可能把历史发给新账号；敏感任务请使用严格会话保持并关闭其他备用路由。
- 旧插件会忽略额外账号的目录。降级前先在 Magpie 移除额外账号。移除账号不会注销本地 CLI。
- Enable native Magpie account routing with default, browser and existing-profile sign-in. Verify identity after queueing, before each send.
- Isolate catalogs, sessions and media by profile and apply cooldowns and credit protection per email. Share the global queue and concurrency limits.
- Report included usage to Magpie unless `routeByUsage` is false. Account changes can share client history; use strict affinity for private work.
- Remove extra accounts before downgrading: older releases ignore their profile paths. Removing a Magpie account leaves its CLI sign-in in place.

## 0.6.0

- 默认监测 Read、Glob、Grep 连续相同的调用和结果。两轮后提示换方法，四轮后本地暂停；可用 `loopLimit`、`loopTools` 调整。
- 为本地和内嵌附件增加有容量限制的内存缓存。重复核对本地文件信息和权限，远程链接每次重新检查。
- 复用未改动的消息、长度和用量估算，按需拼接完整历史。兼容读取 0.3–0.5 缓存；旧版无法读取共享历史前缀的新格式。
- 临时网络故障时只重试只读查询和媒体下载。无法确认云端停止请求时不自动纠错。
- 日志区分首个可见正文、已验证工具和排队耗时。离线压力测试扩展到 500 轮，包含四次重载。
- Detect repeated read-only tool batches, cache local and inline media in memory and reuse unchanged history.
- Read older caches and share long prefixes on disk. Older versions cannot read this new format.
- Retry transient failures on read-only operations only. Suppress correction when a remote stop cannot be confirmed.
- Measure first visible text and verified tool delivery separately. Check 500 simulated tool turns across four reloads.

## 0.5.0

- 并行工具结果按请求编号；检查代码工具路径中的异常转义、长度和数值范围。保留工具参数和 JSON 中的原始链接。
- 结构化 JSON 里的工具示例按数据处理。生成文件在读入内存前检查单文件和整轮大小上限。
- 使用 Magpie 的 `chat.headers` 会话 ID 区分对话，为排队的会话和子代理轮流分配空位。支持 `maxQueued` 和 `queueMs`。
- 读取附件时可确认流已开启，发出可见正文后不再自动重试。取消等待模型列表的单个请求不影响其他调用方。
- `stopOnCredits` 仍默认关闭。开启后串行执行并等待用量核实，已扣费或无法核实时暂停后续发送。
- 新缓存共享历史消息，读取兼容 0.3 / 0.4；旧版无法读取新格式。增加 200 轮离线工具基准测试。
- Label parallel tool results, validate path escapes and schema bounds, and preserve literal links in code and JSON.
- Treat tool examples in structured JSON as data and check generated file sizes before loading them into memory.
- Isolate host sessions, rotate waiting callers and bound the queue. Stop retrying after streaming visible text.
- Optional credit checks hold queued turns and corrections until usage is known. Unknown usage pauses sending.
- Share message records across snapshots, read older caches and add a 200-turn offline benchmark. Older releases cannot read the new cache.

## 0.4.0

- 工具调用按规范化参数去重，识别代码字符串中的结束标签，校验嵌套参数和额外字段。指定工具不可用时在本地报错。
- 模型查询与附件准备可并行进行，流式工具调用在收到生成进度后先确认连接，完整校验后再返回参数。
- 优化长文本分页，复用历史快照和工具定义。会话文件升级后，0.3 无法读取新格式。
- 增加连续 70 轮工具测试、离线性能对比和 Magpie 宿主集成检查。
- Deduplicate normalized tool arguments, parse literal closing tags in code and check nested schemas.
- Overlap cold model discovery with attachment preparation. Acknowledge stream progress while keeping tool calls buffered for validation.
- Reduce duplicate history storage and long-text pagination work. Older releases cannot read the upgraded session cache.
- Add a 70-call scenario, offline benchmarks and a Magpie host integration check.

## 0.3.0

Based on [magpie-perplexity-cli 0.2.1](https://github.com/ly6656/magpie-perplexity-cli/tree/98e46fee9de6b59afebb46378835469a1c27508c). The provider ID remains `perplexity-cli`.

- Windows 11 原生 CLI 自动检测，支持自定义安装目录、中文路径和空格。使用系统 curl，隐藏子进程窗口。
- 取消或卸载时清理排队请求，按会话 ID 请求云端停止，重试删除占用中的临时目录。
- 支持 Magpie 手动刷新模型及推理档位，按宿主提供的会话、项目和子代理标识区分续接记录。
- 限流时按服务提示暂停，账号权限失效或积分耗尽时暂停后续发送。
- Windows CLI discovery, custom install roots, hidden processes and system curl.
- Targeted cancellation, queue cleanup on unload and retrying temporary directory removal.
- Magpie catalog refresh and isolation of session snapshots by available host identifiers.
- Pause on rate limits, access failures and exhausted credits, including queued work.
