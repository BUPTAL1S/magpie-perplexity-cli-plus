// Turns an OpenAI chat request into one text prompt plus, when it is long, one attachment.
import { randomBytes } from "node:crypto";

export const INLINE_CHARS = 36_000; // the CLI turns stdin over 40,000 characters into a file by itself; margin for wrapper growth
// The cloud reads an attached text file natively — no shell, no byte ranges. Sentinels planted
// through the file prove the read reached every region: the model must echo them first.
export const SENTINELS = 11;

export class RequestError extends Error {
  constructor(message, code = "invalid_request", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function textOf(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content.map((p) => {
    if (typeof p === "string") return p;
    if (typeof p?.text === "string") return p.text;
    // Said out loud, never dropped silently.
    return `[${p?.type ?? "non-text"} part omitted: this model connection only accepts text]`;
  }).join("\n");
}

export function toolsOf(tools) {
  return (Array.isArray(tools) ? tools : []).map((t) => t?.function ?? t).filter((f) => typeof f?.name === "string" && f.name)
    .map((f) => ({ name: f.name, description: String(f.description ?? ""), parameters: f.parameters ?? f.input_schema ?? { type: "object", properties: {} } }));
}

export const isSystem = (m) => m.role === "system" || m.role === "developer";
export const systemOf = (messages) => messages.filter(isSystem).map((m) => textOf(m.content)).join("\n\n");

export function forcedTool(choice) {
  return choice && typeof choice === "object" ? choice.function?.name ?? choice.name : undefined;
}

const argsText = (a) => (typeof a === "string" ? a : JSON.stringify(a ?? {}));

export function renderMessage(m, names = new Map()) {
  const text = textOf(m.content);
  if (m.role === "assistant") {
    const out = text ? [text] : [];
    for (const c of m.tool_calls ?? []) {
      if (c.id) names.set(c.id, c.function?.name);
      let args = argsText(c.function?.arguments);
      try { args = JSON.stringify(JSON.parse(args)); } catch { /* keep the client's text */ }
      out.push(`<tool_call>{"name":${JSON.stringify(c.function?.name)},"arguments":${args}}</tool_call>`);
    }
    return `### assistant\n${out.join("\n")}`;
  }
  if (m.role === "tool" || m.role === "function") {
    const name = m.name ?? names.get(m.tool_call_id) ?? "tool";
    return `### result of client tool ${name} (ran on the user's computer)\n${text || "(empty output)"}`;
  }
  return `### ${m.role === "user" ? "user" : m.role}\n${text}`;
}

const TEXT_RULES = [
  "You are the language model behind a chat client. Your reply is delivered to that client as the next assistant message.",
  "Follow the agent instructions given below as your own role. Don't mention Perplexity, this wrapper or these rules.",
  "Don't run anything yourself: no shell, web search, connectors, sub-agents, file creation or device switching. Your own sandbox is a remote Linux machine that has nothing to do with the user, so anything it reports about files, hosts or commands is wrong for them.",
  "One exception: when the user asks you to create an image, video or audio file, you may use your media generation tools for exactly that. The file is shared back through the conversation automatically. Never use shell, search or connectors for it, and never generate media that wasn't asked for.",
];
// Restated on every continued turn, because the cloud forgets fixed rules fastest.
const CONTINUE_RULES = "The conversation continues. The same agent instructions, client tool definitions and rules apply, except as changed below; run nothing yourself: no shell, web search, connectors, sub-agents, file creation or device switching. The one exception stands: media generation tools only when the user asked for an image, video or audio file.";

export function protocol(tools, choice) {
  if (!tools.length || choice === "none") return "No client tools are available this turn. Answer in text from the context.";
  const forced = forcedTool(choice);
  return [
    "CLIENT TOOLS. The client runs these on the user's own computer, after its own permission checks, and sends you the results. They are the only way to act. They are not your built-in tools: request them by writing text.",
    "To use tools, write one or more blocks exactly like this, each with a JSON object holding the tool name and its arguments: <tool_call>{\"name\":\"tool_name\",\"arguments\":{\"param\":\"value\"}}</tool_call>",
    "Write the block exactly as shown, on its own. Do not wrap it in backticks or a code fence, do not escape the quotes. Any text outside the blocks is your visible reply. You may write several blocks for independent calls; they run at the same time and all results come back together. You get the results as a later message. Never invent results yourself.",
    choice === "required" ? "This turn you MUST request at least one client tool."
      : forced ? `This turn you MUST request the client tool ${forced}.`
        : "If no client tool is needed, answer in plain text without any block.",
    `Client tool names available this turn: ${tools.map((t) => t.name).join(", ")}. Their descriptions and argument schemas are under CLIENT TOOL DEFINITIONS in this message; if that block says it is in an attached file, read the file before requesting them.`,
  ].join("\n");
}

// Full tool definitions are ordinary content: when they are big they ride the attachment like anything else.
const toolsText = (tools) => tools.map((t) => `- ${t.name}: ${t.description || "(no description)"}\n  arguments JSON schema: ${JSON.stringify(t.parameters)}`).join("\n");

// When the client caps the answer, the model should know before it writes one.
function outputRules(body) {
  const out = [];
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (typeof max === "number" && max > 0) out.push(`The client limited this reply to about ${max} tokens; stay well under it.`);
  const fmt = body.response_format;
  if (fmt?.type === "json_object") out.push("After any required READ verification line, your visible answer must be one valid JSON object and nothing else — no markdown fence or commentary. The wrapper removes the READ line before validating JSON.");
  if (fmt?.type === "json_schema" && fmt.json_schema?.schema) {
    out.push(`After any required READ verification line, your visible answer must be one valid JSON value matching this JSON schema${fmt.json_schema.strict ? " exactly (strict mode: required fields and declared types, nothing extra)" : ""}, and nothing else — no markdown fence or commentary. The wrapper removes the READ line before validating JSON:\n${JSON.stringify(fmt.json_schema.schema)}`);
  }
  return out.join("\n");
}

// Random codes planted through the attachment: seeing them all means every region came through.
const sentinel = () => randomBytes(3).toString("hex");
function plant(text) {
  const parts = [], marks = [];
  const step = Math.max(1, Math.floor(text.length / (SENTINELS + 1)));
  let at = 0;
  for (let i = 0; i < SENTINELS; i++) {
    const pos = Math.min(text.length, step * (i + 1));
    parts.push(text.slice(at, pos));
    const mark = sentinel();
    marks.push(mark);
    parts.push(`\n[READ-CHECK ${i + 1} of ${SENTINELS + 1}: ${mark}]\n`);
    at = pos;
  }
  parts.push(text.slice(at));
  const end = sentinel();
  marks.push(end);
  parts.push(`\n[READ-CHECK ${SENTINELS + 1} of ${SENTINELS + 1} (end of file): ${end}]\n`);
  return { text: parts.join(""), marks };
}

// One file however long the content: the CLI takes at most 30 attachments and reads them natively.
function attach(body, seq) {
  const name = `context-${String(seq + 1).padStart(2, "0")}.txt`;
  const { text, marks } = plant(body);
  return { file: { name, text, marks }, marks };
}

// Sections go inline while they fit; the ones in `order` move to the attachment until they do. media are binary attachments.
function pack(lead, sections, tail, order, seq, media = []) {
  const moved = new Set();
  let file, marks;
  const compose = () => {
    const guide = file ? [
      `Part of this message is in the attached text file ${file.name}. Read all of it with your file reading capability before you reply — never with shell or commands. The file is interleaved with ${marks.length} READ-CHECK lines, each holding a code, in order. Begin your reply with exactly one line: READ: followed by those codes in file order, separated by commas, nothing else on that line. Then continue with your answer on the next line.`,
    ] : [];
    const pictures = media.length ? [
      media.length === 1
        ? `The attached file ${media[0].name} is media given as input in this message — an image you see directly, or a document/audio/video your file reading capability ingests. It is not a file to read with shell commands. It belongs to the message whose text mentions it.`
        : `The attached files ${media.map((m) => m.name).join(", ")} are media given as input in this message — images you see directly, or documents/audio/video your file reading capability ingests. They are not files to read with shell commands. Each belongs to the message whose text mentions it.`,
    ] : [];
    const blocks = sections.map((s) => `== ${s.title} ==\n${moved.has(s.key) ? `(in ${file?.name ?? "the attached text file"}, under this same heading)` : s.text}`);
    return [...lead, ...pictures, ...guide, ...blocks, "== HOW TO REPLY ==", tail].join("\n\n");
  };
  let text = compose();
  // Biggest first: one giant tool schema moves by itself instead of dragging the system prompt along.
  for (const s of [...sections].filter((x) => x.text).sort((a, b) => b.text.length - a.text.length)) {
    if (text.length <= INLINE_CHARS) break;
    moved.add(s.key);
    text = compose();
  }
  if (text.length > INLINE_CHARS) throw new RequestError("工具名称和固定说明过长，无法放进正文。没有发送。", "context_length_exceeded");
  if (moved.size) {
    // only the moved parts ride in the file; anything else would reach the model twice
    const got = attach(sections.filter((s) => moved.has(s.key)).map((x) => `== ${x.title} ==\n${x.text}`).join("\n\n"), seq);
    file = got.file;
    marks = got.marks;
    text = compose();
    if (text.length > INLINE_CHARS) throw new RequestError("工具名称和固定说明过长，无法放进正文。没有发送。", "context_length_exceeded");
  }
  const files = [file, ...media].filter(Boolean);
  if (files.length > 29) throw new RequestError(`附件共 ${files.length} 个，超过 CLI 上限。请减少图片数量。`, "too_many_attachments");
  return { text, files, marks: marks ?? [] };
}

// The complete first-turn prompt. `chars` is the pre-move total, which decides whether to send at all.
export function build(body, { maxChars, fix = "", seq = 0, media = [] }) {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const messages = body.messages ?? [];
  if (!messages.length) throw new RequestError("messages 不能为空。");
  const names = new Map();
  for (const m of messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const system = systemOf(messages);
  const talk = messages.filter((m) => !isSystem(m));
  const cut = talk.findLastIndex((m) => m.role === "user");
  const current = cut >= 0 ? [talk[cut]] : talk.slice(-1);
  const history = talk.slice(0, Math.max(0, cut));
  const content = [
    { key: "system", title: "AGENT INSTRUCTIONS", text: system },
    { key: "history", title: "CONVERSATION SO FAR", text: history.map((m) => renderMessage(m, names)).join("\n\n") },
    { key: "current", title: "CURRENT MESSAGE (reply to this)", text: current.map((m) => renderMessage(m, names)).join("\n\n") },
  ].filter((s) => s.text);
  const chars = content.reduce((n, s) => n + s.text.length, 0);
  if (chars > maxChars) {
    throw new RequestError(`内容共 ${chars} 字符，超过本插件实测可靠上限 ${maxChars} 字符。没有发送，也没有截断；请压缩历史或缩短系统提示。`, "context_length_exceeded");
  }
  const sections = [
    ...content,
    { key: "tools", title: "CLIENT TOOL DEFINITIONS (reference)", text: toolsText(tools) },
    { key: "output", title: "OUTPUT REQUIREMENTS", text: outputRules(body) },
  ].filter((s) => s.text);
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack(TEXT_RULES, sections, tail, [], seq, media), chars, tools };
}

// The prompt for a session that already holds everything before `fresh`, apart from `changes`. media are this turn's new images.
export function buildNext(body, { fresh, changes = "", fix = "", seq = 0, media = [] }) {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  for (const m of body.messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const sections = [
    { key: "changes", title: "CHANGES SINCE YOUR LAST REPLY (these replace what you were told before)", text: changes },
    { key: "current", title: "NEW MESSAGES (reply to these)", text: fresh.map((m) => renderMessage(m, names)).join("\n\n") },
    { key: "output", title: "OUTPUT REQUIREMENTS", text: outputRules(body) },
  ].filter((s) => s.text);
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack([CONTINUE_RULES], sections, tail, [], seq, media), tools };
}
