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

// Small JSON-schema checks: types, required, enums. Not a full implementation — enough to catch
// the mistakes a text protocol actually makes, without rejecting valid-but-unusual schemas.
function typeOf(v) {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;
}
const TYPE_OK = { integer: (v) => typeof v === "number" && Number.isInteger(v), number: (v) => typeof v === "number", string: (v) => typeof v === "string", boolean: (v) => typeof v === "boolean", object: (v) => v !== null && typeof v === "object" && !Array.isArray(v), array: Array.isArray, null: (v) => v === null };

function coerce(value, type) {
  // Models often quote primitives inside JSON strings; nudge them back when the conversion is lossless.
  if (type === "integer" && typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  if (type === "number" && typeof value === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim())) return Number(value.trim());
  if (type === "boolean" && /^(true|false)$/.test(String(value).trim())) return value === "true" || value.trim?.() === "true";
  if ((type === "object" || type === "array") && typeof value === "string") {
    try { const v = JSON.parse(value); if (TYPE_OK[type](v)) return v; } catch { /* keep */ }
  }
  return value;
}

export function validate(args, schema, path = "") {
  if (!schema || typeof schema !== "object") return { args, errors: [] };
  const errors = [];
  let out = args;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length && !types.some((t) => TYPE_OK[t]?.(out))) {
    let fixed;
    for (const t of types) { const v = coerce(out, t); if (TYPE_OK[t]?.(v)) { fixed = v; break; } }
    if (fixed !== undefined) out = fixed;
    else errors.push(`${path || "arguments"} should be ${types.join("|")}, got ${typeOf(out)}`);
  }
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(out))) errors.push(`${path || "arguments"} must be one of ${JSON.stringify(schema.enum).slice(0, 120)}`);
  if (TYPE_OK.object(out)) {
    const props = schema.properties ?? {};
    const copy = { ...out };
    for (const key of schema.required ?? []) if (!(key in copy)) errors.push(`missing ${path ? `${path}.` : ""}${key}`);
    for (const [key, sub] of Object.entries(props)) {
      if (!(key in copy) || !sub || typeof sub !== "object") continue;
      const r = validate(copy[key], sub, path ? `${path}.${key}` : key);
      copy[key] = r.args;
      errors.push(...r.errors);
    }
    out = copy;
  }
  if (Array.isArray(out) && schema.items && typeof schema.items === "object") {
    out = out.map((v, i) => {
      const r = validate(v, schema.items, `${path}[${i}]`);
      errors.push(...r.errors);
      return r.args;
    });
  }
  return { args: out, errors };
}

function toCall(value, tools) {
  const f = value?.function ?? value;
  const tool = tools.find((t) => t.name === f?.name);
  if (!tool) return { error: `unknown tool ${JSON.stringify(f?.name ?? null)}` };
  let args = f.arguments ?? f.parameters ?? f.input ?? {};
  if (typeof args === "string") args = parse(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "arguments is not an object" };
  const check = validate(args, tool.parameters);
  if (check.errors.length) return { error: check.errors.slice(0, 4).join("; ") };
  return { call: { id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(check.args) } } };
}

// → { calls, text, broken }. One damaged block fails the whole reply: half a batch is worse than a retry.
// Two blocks with the same name and same arguments are one call — parallel-execution clients would run it twice.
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
      if (!calls.some((c) => c.function.name === r.call.function.name && c.function.arguments === r.call.function.arguments)) calls.push(r.call);
    }
    at = end + CLOSE.length;
  }
  if (!calls.length && /<\/?tool_calls?\b|<function_calls?>|<invoke\b/.test(text)) return { calls: [], text: "", broken: "the block used another format" };
  return { calls, text: text.trim() };
}
