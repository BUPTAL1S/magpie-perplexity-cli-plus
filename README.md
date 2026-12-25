# magpie-perplexity-cli

[English](#english) · [中文](#中文)

## English

> **Unofficial.** This project is not affiliated with, endorsed by or supported by Perplexity. "Perplexity" is used only to name the software this plugin runs.
>
> **Check the terms yourself before using it.** Perplexity's [Acceptable Use Policy](https://www.perplexity.ai/hub/legal/aup) and [Terms of Service](https://www.perplexity.ai/hub/legal/terms-of-service) restrict, among other things, products similar to or substituting for its services, and any use the terms don't expressly permit. Whether this plugin is allowed is not settled here. Your account could be limited or suspended, and you carry that risk.

A [Magpie](#requirements) provider plugin that runs the official [Perplexity CLI](https://github.com/perplexityai/perplexity) and serves its models as `perplexity-cli/<model>` on Magpie's OpenAI-compatible Chat Completions endpoint.

### How it works

- Each request starts `perplexity computer exec` with `--device cloud --incognito --on-interaction fail`, in an empty temporary folder that is removed afterwards.
- Tool definitions and history are written into the prompt. The model asks for a tool with a `<tool_call>` text block, and the plugin turns that into standard `tool_calls`. Your client decides whether to run it. The plugin never runs model-written commands.
- Later turns and tool results continue the same cloud session with only the new messages. Small edits to the system prompt, the tool definitions or earlier messages are sent along as changes. If the conversation can't be matched with confidence, or too much changed, a new session gets everything again. Sessions are remembered in memory for up to an hour, 64 at most, and forgotten when the plugin reloads.
- Input over about 38,000 characters goes into one text attachment, because the CLI takes at most 30 per message. The model reads it in parallel byte ranges, each kept under the roughly 10,000 tokens one cloud command shows. An answer is refused unless the end marker of every range was seen.
- The plugin doesn't read the CLI's sign-in files. The CLI handles its own sign-in.

### Requirements

- Magpie
- The official Perplexity CLI, and an account with access to it
- macOS. Linux may work but hasn't been tested. Windows isn't supported.

### Install

1. Install the CLI as its [official guide](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/install-and-update.md) describes:

   ```sh
   curl -fsSL https://releases.perplexity.ai/install.sh | sh
   ```

2. Sign in to your account only. This doesn't connect your computer as a device, and this plugin doesn't need that:

   ```sh
   perplexity login --account-only
   perplexity account status
   ```

3. Add the plugin from a local copy of this folder and sign in to it in Magpie:

   ```sh
   magpie plugin add /path/to/magpie-perplexity-cli
   magpie plugin login perplexity-cli
   ```

### Settings

| Plugin option | Environment variable | Default |
|---|---|---|
| `bin` | `MAGPIE_PERPLEXITY_CLI_BIN` | `perplexity` on `PATH`, then `$PERPLEXITY_BIN_DIR`, then `~/.local/bin` |
| `pplxHome` | `PPLX_HOME` | the CLI's own default (`~/.perplexity`) |
| `maxConcurrent` | | `2` |
| `timeoutMs` | | `600000` |
| `stopOnCredits` | | `false`. When `true`, sending stops after a session is seen to cost credits. The check follows the answer, so the first charge isn't prevented. |

`magpie plugin options <plugin> '<json>'` sets plugin options. Environment variables must be visible to the Magpie app, not only to your shell. Requests use your Perplexity account's usage and credits.

### Models

The list comes from `perplexity computer models`, so it depends on your account. The test account (December 2026) returned GPT-6.3 Astra, GPT-6.2 Sol, Gemini 4 Neon, Gemini Helium, Claude Fable 5.2, Claude Opus 5.5, Claude Opus 5.6, Claude Sonnet 5.6, Computer-1, GLM 5.3, Kimi K3, Grok 4.7, DeepSeek V4.1 Flash 1214 and Amazon Ergo 1.0. Only Opus 5.6 and Sonnet 5.6 have been tested with this plugin.

### Tested limits

CLI 2026.12.23, macOS on Apple silicon, December 2026. Input was random mixed Chinese and English text with six planted codes to find.

| Model | Limit in characters | What was tested |
|---|---|---|
| Claude Opus 5.6 | 700,000 | One run each at 400,000 and 700,000: all parts read, all codes right. Two runs at about 697,000 with the current ranged reading: all three planted codes right |
| Claude Sonnet 5.6 | 400,000 | One run each at 90,000 and 400,000: same result |
| All others | 400,000 | Not tested |

These are the plugin's limits, not the models' context windows. Longer input is refused with `context_length_exceeded`; nothing is cut. Finding codes doesn't prove that every instruction in a long text is followed.

Tool calls: 10 of 10 varied single-turn requests gave the expected call (5 per model). That is a small sample.

### Known limits

- Tool calling is a text protocol, not a native feature. A damaged call is corrected once and then reported as an error.
- The cloud's own tools can't be switched off. The plugin allows only read-only commands on its attachments. It stops anything else once it sees the event, discards the output, retries once, then fails. A cloud action may already have happened by then.
- **Your prompts, tool definitions, tool results and history go to Perplexity. Long content is uploaded as attachments.** Don't send secrets.
- With tools, the reply is held until it has been checked, even when streaming. Without tools, the plugin passes text on as the CLI prints it, but the CLI usually prints the whole answer at once.
- Text only. Images are replaced by a visible note to the model.
- Token counts in `usage` are estimates. The CLI reports none.

### Tests

`node --test` uses a stand-in CLI and no network.

### Acknowledgements

- **Alma**, an AI assistant: helped break down the requirements, coordinate the work and carry out acceptance checks.

## 中文

> **非官方项目。** 与 Perplexity 没有关联，未获其认可或支持。名称中的 “Perplexity” 只用来说明本插件运行的是哪个软件。
>
> **使用前请自行确认条款。** Perplexity 的[可接受使用政策](https://www.perplexity.ai/hub/legal/aup)和[服务条款](https://www.perplexity.ai/hub/legal/terms-of-service)限制了与其服务相似或可替代其服务的产品，也限制条款未明确允许的用法。本项目不能断定这种用法是否被允许。账号可能被限制或停用，风险由你承担。

这是一个 Magpie 供应商插件。它运行官方 [Perplexity CLI](https://github.com/perplexityai/perplexity)，把其中的模型以 `perplexity-cli/<模型>` 的形式接到 Magpie 兼容 OpenAI 的 Chat Completions 接口上。

### 原理

- 每次请求启动一次 `perplexity computer exec`，固定使用 `--device cloud --incognito --on-interaction fail`，在空的临时目录中运行，结束后删除该目录。
- 工具定义和历史写进提示。模型用 `<tool_call>` 文本块请求工具，插件把它转成标准 `tool_calls`。是否执行由你的客户端决定，插件从不执行模型写的命令。
- 后续轮次和工具结果会续接同一个云端会话，只发送新消息。系统提示、工具定义或此前的消息有小改动时，把改动一起发送。无法确定是哪个对话或改动过大时，新开会话重新发送全部内容。会话记录只在内存里，最多保留一小时、64 个，插件重载后清空。
- 超过约 38,000 字符的输入会放进一个文本附件，因为 CLI 每条消息最多收 30 个附件。模型按字节范围并行分段读取，每段都控制在云端单次输出上限（约 1 万 token）以内。只要有一段没有看到末尾标记，就拒绝这次回答。
- 插件不读取 CLI 的登录文件，登录由 CLI 自己处理。

### 环境要求

- Magpie
- 官方 Perplexity CLI，以及有权使用它的账号
- macOS。Linux 或许可用，但没有测试。不支持 Windows。

### 安装

1. 按[官方说明](https://github.com/perplexityai/perplexity/blob/main/docs/getting-started/install-and-update.md)安装 CLI：

   ```sh
   curl -fsSL https://releases.perplexity.ai/install.sh | sh
   ```

2. 只登录账号。这样不会把你的电脑连接成设备，本插件也不需要连接设备：

   ```sh
   perplexity login --account-only
   perplexity account status
   ```

3. 从本目录的本地副本添加插件，再在 Magpie 中登录：

   ```sh
   magpie plugin add /path/to/magpie-perplexity-cli
   magpie plugin login perplexity-cli
   ```

### 设置

| 插件选项 | 环境变量 | 默认值 |
|---|---|---|
| `bin` | `MAGPIE_PERPLEXITY_CLI_BIN` | 依次查找 `PATH` 中的 `perplexity`、`$PERPLEXITY_BIN_DIR`、`~/.local/bin` |
| `pplxHome` | `PPLX_HOME` | CLI 自己的默认位置（`~/.perplexity`） |
| `maxConcurrent` | | `2` |
| `timeoutMs` | | `600000` |
| `stopOnCredits` | | `false`。设为 `true` 后，发现会话扣了积分就停止发送。检查在回答之后，所以拦不住第一笔。 |

插件选项用 `magpie plugin options <插件> '<json>'` 设置。环境变量必须对 Magpie 应用可见，只在终端里设置不够。请求会消耗你 Perplexity 账号的用量和积分。

### 可用模型

列表来自 `perplexity computer models`，因账号而异。测试账号在 2026 年 12 月返回了 GPT-6.3 Astra、GPT-6.2 Sol、Gemini 4 Neon、Gemini Helium、Claude Fable 5.2、Claude Opus 5.5、Claude Opus 5.6、Claude Sonnet 5.6、Computer-1、GLM 5.3、Kimi K3、Grok 4.7、DeepSeek V4.1 Flash 1214 和 Amazon Ergo 1.0。其中只有 Opus 5.6 和 Sonnet 5.6 用本插件测试过。

### 实测上限

测试条件：CLI 2026.12.23，Apple 芯片 macOS，2026 年 12 月。输入为随机中英混合文本，埋入六个随机码让模型找出。

| 模型 | 字符上限 | 测试内容 |
|---|---|---|
| Claude Opus 5.6 | 700,000 | 400,000 和 700,000 各一次，附件全部读完，随机码全对；改为分段读取后，约 697,000 字符测过两次，埋入的三个码全对 |
| Claude Sonnet 5.6 | 400,000 | 90,000 和 400,000 各一次，结果相同 |
| 其他模型 | 400,000 | 未测试 |

这是插件的上限，不是模型的上下文窗口。超出时返回 `context_length_exceeded`，不会截断。能找出随机码，不代表长文本里的每条指令都会被遵守。

工具调用：10 次不同的单轮请求都得到了预期调用（每个模型 5 次）。样本很小。

### 已知限制

- 工具调用靠文本协议转换，不是原生功能。损坏的调用会纠正一次，仍不行就报错。
- 云端自带的工具无法完全关闭。插件只允许对附件做只读操作，看到其他动作就停止，丢弃结果，重试一次，再犯就报错。停止时，云端动作可能已经发生。
- **你的提示、工具定义、工具结果和历史都会发送给 Perplexity，长内容会作为附件上传。** 请勿发送机密。
- 带工具时，即使用流式，也要等回答校验完才给出。不带工具时，CLI 输出多少就转发多少，但 CLI 通常一次给出整段回答。
- 只支持文本。图片会换成一句模型能看到的说明。
- `usage` 中的 token 数是估算，CLI 不提供。

### 测试

`node --test` 使用假 CLI，不联网。

### 致谢

- **Alma**，AI 助手：参与了需求拆解、任务协调和验收。

## License

[MIT](LICENSE)
