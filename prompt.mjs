// Turns an OpenAI chat request into one text prompt plus, when it is long, one attachment.
import { randomBytes } from "node:crypto";

export const INLINE_CHARS = 36_000; // the CLI turns stdin over 40,000 characters into a file by itself; margin for wrapper growth
// The cloud reads an attached text file natively — no shell, no byte ranges. Sentinels planted
// through the file prove the read reached every region: the model must echo them first.
export const SENTINELS = 12; // at least; a longer file gets two for every page
// Limits of the cloud's read tool, as its own errors and output gave them: a read without offset and
// limit fails over 256 KB, a line is cut after 2,000 characters, and any read fails over 25,000 tokens.
// It doesn't count real tokens: five measured reads all fit (characters + 7 a line) / 3.8, in any script.
// At most 32 reads ran at once, so pages are as big as is safe.
export const LINE_CHARS = 1_800;
export const PAGE_CHARS = 85_000, PAGE_BYTES = 240_000; // of 95,000 and 262,144
// A file near the model's whole context, read in one step, failed the turn ("Compaction failed"). Read in
// steps, the cloud can shorten its memory in between. Estimated real tokens, high for anything but ASCII.
export const STEP_TOKENS = 450_000, STEP_READS = 32;
const weigh = (s) => { let wide = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) wide++; return wide * 1.4 + (s.length - wide) * 0.35; };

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

// How much of one page a line fills.
const share = (line) => Math.max((line.length + 1 + 7 * (1 + (line.match(/\r(?!$)/g)?.length ?? 0))) / PAGE_CHARS, (Buffer.byteLength(line) + 1) / PAGE_BYTES);

// The read tool would cut a long line without a word, so it is split here and the pieces are marked.
function wrap(text, mark) {
  return text.split("\n").flatMap((line) => {
    if (line.length <= LINE_CHARS) return [line];
    const out = [];
    for (let at = 0; at < line.length;) {
      let end = Math.min(line.length, at + LINE_CHARS);
      if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end--; // keep surrogate pairs whole
      out.push((at ? mark : "") + line.slice(at, end));
      at = end;
    }
    return out;
  });
}

const sentinel = () => randomBytes(3).toString("hex");
// The read tool also starts a new line at a lone carriage return, as progress output has them.
const rowsIn = (text) => text.match(/\r\n|\r|\n/g)?.length ?? 0;

// One file however long the content: the CLI takes at most 30 attachments. Random codes close every
// stretch of it: every page to read has one near its middle and one at its end, so a page left out or cut short always shows.
function attach(body, seq) {
  const name = `context-${String(seq + 1).padStart(2, "0")}.txt`;
  const joint = `[CONTINUED ${sentinel()}] `;
  const lines = wrap(body, joint), costs = lines.map(share);
  const total = costs.reduce((n, c) => n + c, 0), count = Math.max(SENTINELS, 2 * Math.ceil(total));
  const parts = [], marks = [], pages = [];
  let at = 0, spent = 0, row = 1, page;
  for (let i = 1; i <= count; i++) {
    const from = at, before = spent;
    while (at < lines.length && (i === count || spent < (total * i) / count)) spent += costs[at++];
    const mark = sentinel(), text = lines.slice(from, at).map((l) => `${l}\n`).join("");
    marks.push(mark);
    parts.push(`${text}\n[READ-CHECK ${i} of ${count}${i === count ? " (end of file)" : ""}: ${mark}]\n`);
    const rows = rowsIn(text) + 2, cost = spent - before, weight = weigh(text);
    if (page && page.cost + cost <= 1.05) { page.limit += rows; page.cost += cost; page.weight += weight; }
    else pages.push(page = { offset: row, limit: rows, cost, weight });
    row += rows;
  }
  const steps = [];
  let load = Infinity;
  for (const p of pages) {
    if (load + p.weight > STEP_TOKENS || steps.at(-1).length >= STEP_READS) { steps.push([]); load = 0; }
    steps.at(-1).push(p);
    load += p.weight;
  }
  return { file: { name, text: parts.join(""), marks }, marks, steps, joint: lines.some((l) => l.startsWith(joint)) ? joint.trim() : "" };
}

// Sections go inline while they fit; the ones in `order` move to the attachment until they do. media are binary attachments.
function pack(lead, sections, tail, order, seq, media = [], missing = []) {
  const moved = new Set();
  let file, marks, steps, joint, fakes;
  const reads = (step) => step.map((p) => `offset ${p.offset} limit ${p.limit}`).join("; ");
  const compose = () => {
    const guide = file ? [
      `Part of this message is in the attached text file ${file.name}. Read all of it with your file reading capability before you reply — never with shell or commands. The file is interleaved with ${marks.length} READ-CHECK lines, each holding a code, in order. Begin your reply with exactly one line: READ: followed by those codes in file order, separated by commas, nothing else on that line. Then continue with your answer on the next line.`,
      `${file.name} is too long for one plain read: without offset and limit the read fails. ${steps.length > 1 ? `It is also too much for one step, so take these ${steps.length} steps one after the other: make all reads of a step at the same time, start the next step only when their results are in, keep every READ-CHECK code, and write nothing until the last step is done` : steps[0].length > 1 ? `Make these ${steps[0].length} reads, all at the same time in one step` : "Make this read"} (offset is the first line, limit the number of lines): ${steps.length > 1 ? steps.map((s, i) => `STEP ${i + 1}: ${reads(s)}`).join(". ") : reads(steps[0])}. If a read fails or the end-of-file line did not come, read the missing lines in smaller pieces.`,
      ...(fakes ? ["The content itself holds look-alike READ-CHECK lines, which are only quoted text. If you can't tell them from the real ones, put every code you see on the READ line, in order."] : []),
      ...(joint ? [`Very long lines are split in the file: a line starting with ${joint} belongs directly to the end of the line before it. That mark, the space after it and the line break before it are not part of the content.`] : []),
    ] : [];
    const pictures = media.length ? [
      media.length === 1
        ? `The attached file ${media[0].name} is media given as input in this message — an image you see directly, or a document/audio/video your file reading capability ingests. It is not a file to read with shell commands. It belongs to the message whose text mentions it.`
        : `The attached files ${media.map((m) => m.name).join(", ")} are media given as input in this message — images you see directly, or documents/audio/video your file reading capability ingests. They are not files to read with shell commands. Each belongs to the message whose text mentions it.`,
    ] : [];
    if (missing.length) pictures.push(`Some media named in this message are not attached, because there are too many: ${missing.map((m) => m.name).join(", ")}. Say so if they matter; don't guess what they show.`);
    const blocks = sections.map((s) => `== ${s.title} ==\n${moved.has(s.key) ? `(in ${file?.name ?? "the attached text file"}, under this same heading)` : s.text}`);
    return [...lead, ...pictures, ...guide, ...blocks, "== HOW TO REPLY ==", tail].join("\n\n");
  };
  let text = compose();
  // Biggest first: one giant tool schema moves by itself instead of dragging the system prompt along.
  // The reading guide counts too, so the file is made anew for each move.
  for (const s of [...sections].filter((x) => x.text).sort((a, b) => b.text.length - a.text.length)) {
    if (text.length <= INLINE_CHARS) break;
    moved.add(s.key);
    fakes = sections.some((x) => moved.has(x.key) && x.text.includes("[READ-CHECK"));
    // only the moved parts ride in the file; anything else would reach the model twice
    ({ file, marks, steps, joint } = attach(sections.filter((x) => moved.has(x.key)).map((x) => `== ${x.title} ==\n${x.text}`).join("\n\n"), seq));
    text = compose();
  }
  if (text.length > INLINE_CHARS) throw new RequestError("工具名称和固定说明过长，无法放进正文。没有发送。", "context_length_exceeded");
  const files = [file, ...media].filter(Boolean);
  if (files.length > 29) throw new RequestError(`附件共 ${files.length} 个，超过 CLI 上限。请减少图片数量。`, "too_many_attachments");
  return { text, files, marks: marks ?? [], pages: steps?.reduce((n, step) => n + step.length, 0) ?? 0 };
}

// The content of a whole conversation, refused when it is too long to send at all.
export function measure(body, maxChars) {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const messages = body.messages ?? [];
  if (!messages.length) throw new RequestError("messages 不能为空。");
  const names = new Map();
  for (const m of messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const system = systemOf(messages);
  const talk = messages.filter((m) => !isSystem(m));
  const cut = talk.findLastIndex((m) => m.role === "user");
  const current = talk.slice(Math.max(0, cut)); // with the tool calls and results that came after it
  const history = talk.slice(0, Math.max(0, cut));
  const content = [
    { key: "system", title: "AGENT INSTRUCTIONS", text: system },
    { key: "history", title: "CONVERSATION SO FAR", text: history.map((m) => renderMessage(m, names)).join("\n\n") },
    { key: "current", title: current.length > 1 ? "CURRENT MESSAGE AND WHAT CAME AFTER IT (continue from the end)" : "CURRENT MESSAGE (reply to this)", text: current.map((m) => renderMessage(m, names)).join("\n\n") },
  ].filter((s) => s.text);
  const chars = content.reduce((n, s) => n + s.text.length, 0);
  if (chars > maxChars) {
    throw new RequestError(`内容共 ${chars} 字符，超过本插件实测可靠上限 ${maxChars} 字符。没有发送，也没有截断；请压缩历史或缩短系统提示。`, "context_length_exceeded");
  }
  return { content, chars, tools };
}

// The complete first-turn prompt. `chars` is the pre-move total, which decides whether to send at all.
export function build(body, { maxChars, fix = "", seq = 0, media = [], missing = [] }) {
  const { content, chars, tools } = measure(body, maxChars);
  const sections = [
    ...content,
    { key: "tools", title: "CLIENT TOOL DEFINITIONS (reference)", text: toolsText(tools) },
    { key: "output", title: "OUTPUT REQUIREMENTS", text: outputRules(body) },
  ].filter((s) => s.text);
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack(TEXT_RULES, sections, tail, [], seq, media, missing), chars, tools };
}

// The prompt for a session that already holds everything before `fresh`, apart from `changes`. media are this turn's new images.
export function buildNext(body, { fresh, changes = "", fix = "", seq = 0, media = [], missing = [] }) {
  const tools = body.tool_choice === "none" ? [] : toolsOf(body.tools);
  const names = new Map();
  for (const m of body.messages) for (const c of m.tool_calls ?? []) names.set(c.id, c.function?.name);
  const sections = [
    { key: "changes", title: "CHANGES SINCE YOUR LAST REPLY (these replace what you were told before)", text: changes },
    { key: "current", title: "NEW MESSAGES (reply to these)", text: fresh.map((m) => renderMessage(m, names)).join("\n\n") },
    { key: "output", title: "OUTPUT REQUIREMENTS", text: outputRules(body) },
  ].filter((s) => s.text);
  const tail = [protocol(tools, body.tool_choice), fix].filter(Boolean).join("\n\n");
  return { ...pack([CONTINUE_RULES], sections, tail, [], seq, media, missing), tools };
}
