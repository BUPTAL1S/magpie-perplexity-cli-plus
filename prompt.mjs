// Turns an OpenAI chat request into one text prompt plus, when it is long, attachment parts.
import { randomBytes } from "node:crypto";

export const INLINE_CHARS = 38_000; // the CLI turns stdin over 40,000 characters into a file by itself
export const PART_CHARS = 24_000;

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

function schemas(tools) {
  return `Client tool definitions:\n${tools.map((t) => JSON.stringify(t)).join("\n")}`;
}

function splitParts(text) {
  const parts = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + PART_CHARS);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      if (nl > i + PART_CHARS / 2) end = nl + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--; // keep surrogate pairs whole
    }
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

// build → { text, files: [{name, text, mark}], chars }. fix is an extra correction for a retry.
export function build(body, { maxChars, fix = "" }) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw new RequestError("messages is empty. / messages 不能为空。");
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  const system = messages.filter((m) => ["system", "developer"].includes(m.role)).map((m) => textOf(m.content)).join("\n\n");
  const talk = messages.filter((m) => !["system", "developer"].includes(m.role));
  let last = talk.findLastIndex((m) => m.role === "user");
  if (last < 0) last = 0;
  const rendered = talk.map((m) => renderMessage(m, names));
  const sections = [
    { key: "system", title: "AGENT INSTRUCTIONS", text: system },
    { key: "tools", title: "CLIENT TOOL DEFINITIONS", text: tools.length ? schemas(tools) : "" },
    { key: "history", title: "EARLIER CONVERSATION", text: rendered.slice(0, last).join("\n\n") },
    { key: "current", title: "CURRENT TURN (reply to this)", text: rendered.slice(last).join("\n\n") },
  ].filter((s) => s.text);
  const chars = sections.reduce((n, s) => n + s.text.length, 0);
  if (chars > maxChars) {
    throw new RequestError(`The input is ${chars} characters; the limit is ${maxChars}. Nothing was sent or cut. / 内容共 ${chars} 字符，超过上限 ${maxChars}。没有发送，也没有截断；请压缩历史或系统提示。`, "context_length_exceeded");
  }
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  const moved = new Set();
  const compose = (files) => {
    const guide = files.length ? [
      `This conversation is long, so ${files.length} attached text files (${files[0].name} to ${files.at(-1).name}) hold part of it. Read every file completely, in order, before you reply. The one thing you may run is \`cat\` on those attached files, one file per command because long output gets cut. No other command, no other file.`,
    ] : [];
    const blocks = sections.map((s) => {
      if (!moved.has(s.key)) return `== ${s.title} ==\n${s.text}`;
      const own = files.filter((f) => f.key === s.key).map((f) => f.name);
      return `== ${s.title} ==\n(in ${own.join(", ")})`;
    });
    return [...TEXT_RULES, ...guide, ...blocks, "== HOW TO REPLY ==", tail].join("\n\n");
  };
  const makeFiles = () => {
    const files = [];
    for (const s of sections) {
      if (!moved.has(s.key)) continue;
      for (const text of splitParts(s.text)) {
        const name = `context-${String(files.length + 1).padStart(2, "0")}.txt`;
        const mark = `[end of ${name} ${randomBytes(4).toString("hex")}]`;
        files.push({ key: s.key, name, mark, text: `[${name}: ${s.title}]\n${text}\n${mark}\n` });
      }
    }
    return files;
  };
  let files = [];
  let text = compose(files);
  for (const key of ["system", "history", "current", "tools"]) {
    if (text.length <= INLINE_CHARS) break;
    if (!sections.some((s) => s.key === key && s.text.length > 1500)) continue;
    moved.add(key);
    files = makeFiles();
    text = compose(files);
  }
  if (text.length > INLINE_CHARS) throw new RequestError("The tool names and fixed instructions are too long; nothing was sent. / 工具名称和固定说明过长，没有发送。", "context_length_exceeded");
  return { text, files, chars, tools };
}

// The prompt for a session that already holds everything before `fresh`.
export function buildNext(body, fresh, fix = "") {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  for (const m of body.messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const text = ["The conversation continues. The same agent instructions, client tool definitions and rules apply; run nothing yourself.",
    fresh.map((m) => renderMessage(m, names)).join("\n\n"), "== HOW TO REPLY ==", protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return text.length <= INLINE_CHARS ? { text, files: [], tools } : null;
}
