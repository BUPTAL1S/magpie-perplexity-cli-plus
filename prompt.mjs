// Turns an OpenAI chat request into one text prompt plus, when it is long, one attachment read in parts.
import { randomBytes } from "node:crypto";

export const INLINE_CHARS = 38_000; // the CLI turns stdin over 40,000 characters into a file by itself
// One cloud tool call shows about 10,000 tokens and silently drops the middle of anything longer.
// A part is sized by a deliberately high estimate: a wide character 1 token, any other 0.4.
export const PART_TOKENS = 8_500;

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
];

export function protocol(tools, choice) {
  if (!tools.length || choice === "none") return "No client tools are available this turn. Answer in text from the context.";
  const forced = forcedTool(choice);
  return [
    "CLIENT TOOLS. The client runs these on the user's own computer, after its own permission checks, and sends you the results. They are the only way to act. They are not your built-in tools: request them by writing text.",
    'To request one, reply with exactly this and nothing after it: <tool_call>{"name":"TOOL","arguments":{...}}</tool_call>',
    "Several calls may follow each other, one block each. The content must be valid JSON on the listed schema; escape quotes, backslashes and newlines inside strings. No code fences.",
    "When the task needs a file, a command or live facts from the computer, request the tool; never guess or invent a result. When the results already answer the user, reply in plain text without a block.",
    `Tool names: ${tools.map((t) => t.name).join(", ")}`,
    ...(forced ? [`This turn you MUST request the tool ${forced}.`] : choice === "required" ? ["This turn you MUST request at least one tool."] : []),
  ].join("\n");
}

export const tokensOf = (s) => { let wide = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x2e7f) wide++; return wide + (s.length - wide) * 0.4; };

// Cuts at a line end when there is one in the second half of a part, never inside a surrogate pair.
export function splitParts(text) {
  const parts = [];
  let start = 0, size = 0, line = 0, lineSize = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i), w = c > 0x2e7f ? 1 : 0.4;
    if (size + w > PART_TOKENS) {
      let end = lineSize > PART_TOKENS / 2 ? line : i;
      if (end === i && c >= 0xdc00 && c <= 0xdfff) end--;
      parts.push(text.slice(start, end));
      size = tokensOf(text.slice(end, i));
      start = end; lineSize = 0;
    }
    size += w;
    if (c === 10) { line = i + 1; lineSize = size; }
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

// One file however long the content: the CLI takes at most 30 attachments, and ranges have no such limit.
function attach(body, seq) {
  const name = `context-${String(seq + 1).padStart(2, "0")}.txt`;
  const parts = splitParts(body), marks = [], commands = [];
  let text = "", bytes = 0;
  parts.forEach((part, i) => {
    const mark = `[end of part ${i + 1}/${parts.length} ${randomBytes(4).toString("hex")}]`;
    const piece = `${part}\n${mark}\n`, size = Buffer.byteLength(piece);
    commands.push(`tail -c +${bytes + 1} FILE | head -c ${size}`);
    marks.push(mark);
    text += piece;
    bytes += size;
  });
  return { file: { name, text, marks }, commands };
}

// Sections go inline while they fit; the ones in `order` move to the attachment until they do.
function pack(lead, sections, tail, order, seq) {
  const moved = new Set();
  let file, commands;
  const compose = () => {
    const guide = file ? [
      `Part of this message is in the attached file ${file.name}. Before you reply, read all of it by running exactly these ${commands.length} commands, where FILE is that attachment's full path:\n${commands.join("\n")}\nIssue them all at once, as separate parallel tool calls in one step, one command per call: a call's output is cut when it is long. Run no other command and read no other file. Join the parts in order; a part may begin in the middle of a line.`,
    ] : [];
    const blocks = sections.map((s) => `== ${s.title} ==\n${moved.has(s.key) ? `(in ${file.name}, under this same heading)` : s.text}`);
    return [...lead, ...guide, ...blocks, "== HOW TO REPLY ==", tail].join("\n\n");
  };
  let text = compose();
  for (const key of order) {
    if (text.length <= INLINE_CHARS) break;
    if (!sections.some((s) => s.key === key && s.text.length > 1500)) continue;
    moved.add(key);
    ({ file, commands } = attach(sections.filter((s) => moved.has(s.key)).map((s) => `== ${s.title} ==\n${s.text}`).join("\n\n"), seq));
    text = compose();
  }
  if (text.length > INLINE_CHARS) throw new RequestError("The tool names and fixed instructions are too long; nothing was sent. / 工具名称和固定说明过长，没有发送。", "context_length_exceeded");
  return { text, files: file ? [file] : [] };
}

const schemas = (tools) => `Client tool definitions:\n${tools.map((t) => JSON.stringify(t)).join("\n")}`;

// build → { text, files: [{name, text, marks}], chars, tools }. fix is an extra correction for a retry.
export function build(body, { maxChars, fix = "", seq = 0 }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw new RequestError("messages is empty. / messages 不能为空。");
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  const talk = messages.filter((m) => !isSystem(m));
  let last = talk.findLastIndex((m) => m.role === "user");
  if (last < 0) last = 0;
  const rendered = talk.map((m) => renderMessage(m, names));
  const sections = [
    { key: "system", title: "AGENT INSTRUCTIONS", text: systemOf(messages) },
    { key: "tools", title: "CLIENT TOOL DEFINITIONS", text: tools.length ? schemas(tools) : "" },
    { key: "history", title: "EARLIER CONVERSATION", text: rendered.slice(0, last).join("\n\n") },
    { key: "current", title: "CURRENT TURN (reply to this)", text: rendered.slice(last).join("\n\n") },
  ].filter((s) => s.text);
  const chars = sections.reduce((n, s) => n + s.text.length, 0);
  if (chars > maxChars) {
    throw new RequestError(`The input is ${chars} characters; the limit is ${maxChars}. Nothing was sent or cut. / 内容共 ${chars} 字符，超过上限 ${maxChars}。没有发送，也没有截断；请压缩历史或系统提示。`, "context_length_exceeded");
  }
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack(TEXT_RULES, sections, tail, ["system", "history", "current", "tools"], seq), chars, tools };
}

// The prompt for a session that already holds everything before `fresh`, apart from `changes`.
export function buildNext(body, { fresh, changes = "", fix = "", seq = 0 }) {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  for (const m of body.messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const sections = [
    { key: "changes", title: "CHANGES SINCE YOUR LAST REPLY (these replace what you were told before)", text: changes },
    { key: "current", title: "NEW MESSAGES (reply to these)", text: fresh.map((m) => renderMessage(m, names)).join("\n\n") },
  ].filter((s) => s.text);
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack(["The conversation continues. The same agent instructions, client tool definitions and rules apply, except as changed below; run nothing yourself."], sections, tail, ["changes", "current"], seq), tools };
}
