// Reads <tool_call> text blocks into OpenAI tool_calls.
import { randomUUID } from "node:crypto";

// Raw newlines and tabs inside JSON strings are the usual damage; anything else is left broken.
function lenient(text) {
  let out = "", inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inside && c === "\\") { out += c + (text[++i] ?? ""); continue; }
    if (c === '"') inside = !inside;
    out += inside && c === "\n" ? "\\n" : inside && c === "\r" ? "\\r" : inside && c === "\t" ? "\\t" : c;
  }
  return out;
}

function parse(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  for (const s of [t, lenient(t)]) {
    try { return JSON.parse(s); } catch { /* next */ }
  }
}

function toCall(value, tools) {
  const f = value?.function ?? value;
  const tool = tools.find((t) => t.name === f?.name);
  if (!tool) return { error: `unknown tool ${JSON.stringify(f?.name ?? null)}` };
  let args = f.arguments ?? f.parameters ?? f.input ?? {};
  if (typeof args === "string") args = parse(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "arguments is not an object" };
  const missing = (tool.parameters?.required ?? []).filter((k) => !(k in args));
  if (missing.length) return { error: `missing ${missing.join(", ")}` };
  return { call: { id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(args) } } };
}

// → { calls, text, broken }. One damaged block fails the whole reply: half a batch is worse than a retry.
export function readCalls(answer, tools) {
  if (!tools.length) return { calls: [], text: answer };
  const OPEN = "<tool_call>", CLOSE = "</tool_call>";
  const calls = [];
  let text = "", at = 0;
  for (;;) {
    const start = answer.indexOf(OPEN, at);
    if (start < 0) { text += answer.slice(at); break; }
    text += answer.slice(at, start);
    const from = start + OPEN.length;
    // an argument may itself hold the closing tag, so try each one
    let value, end = answer.indexOf(CLOSE, from);
    const first = end;
    while (end >= 0 && (value = parse(answer.slice(from, end))) === undefined) end = answer.indexOf(CLOSE, end + 1);
    if (value === undefined && first < 0 && (value = parse(answer.slice(from))) !== undefined) end = answer.length;
    if (value === undefined) return { calls: [], text: "", broken: first < 0 ? "the block was cut off" : "the block was not valid JSON" };
    for (const v of Array.isArray(value) ? value : [value]) {
      const r = toCall(v, tools);
      if (r.error) return { calls: [], text: "", broken: r.error };
      calls.push(r.call);
    }
    at = end + CLOSE.length;
  }
  if (!calls.length && /<\/?tool_calls?\b|<function_calls?>|<invoke\b/.test(text)) return { calls: [], text: "", broken: "the block used another format" };
  return { calls, text: text.trim() };
}
