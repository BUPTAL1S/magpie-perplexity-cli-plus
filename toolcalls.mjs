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
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try { return JSON.parse(t); } catch {
    if (/[\r\n\t]/.test(t)) try { return JSON.parse(lenient(t)); } catch { /* damaged */ }
  }
}

// Compare JSON objects by value without changing the order we send to the client.
// Array order and the contents of strings (including code) remain significant.
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
export const canonicalJson = (value) => JSON.stringify(sorted(value));

// Only consecutive, completed batches count. Match results by ID, then compare
// the actual arguments and results, since each new request gets a fresh ID.
// A new instruction, a partial batch or a different result breaks the streak.
export function repeatCount(messages, tools, limit, watched = ["Read", "Glob", "Grep"]) {
  if (!limit || !tools.length || messages.at(-1)?.role !== "tool") return 0;
  const allowed = new Set(tools.map((t) => t.name).filter((name) => watched.includes(name)));
  if (!allowed.size) return 0;
  let at = messages.length, count = 0, last;
  while (count < limit && messages[at - 1]?.role === "tool") {
    const results = new Map();
    while (messages[at - 1]?.role === "tool") {
      const m = messages[--at];
      if (!m.tool_call_id || results.has(m.tool_call_id) || m.content == null) return count;
      results.set(m.tool_call_id, m.content);
    }
    const turn = messages[--at];
    if (turn?.role !== "assistant" || turn.tool_calls?.length !== results.size) break;
    const batch = new Map();
    for (const c of turn.tool_calls) {
      const f = c?.function;
      if (!allowed.has(f?.name) || !results.has(c.id)) return count;
      let args = f.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { return count; }
      }
      const key = canonicalJson([f.name, args]);
      if (batch.has(key)) return count;
      const value = results.get(c.id);
      batch.set(key, typeof value === "string" ? value : canonicalJson(value));
      results.delete(c.id);
    }
    if (last && (last.size !== batch.size || [...batch].some(([key, value]) => last.get(key) !== value))) break;
    last = batch;
    count++;
  }
  return count;
}

// Small JSON-schema checks: types, required, enums. Not a full implementation — enough to catch
// the mistakes a text protocol actually makes, without rejecting valid-but-unusual schemas.
function typeOf(v) {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;
}
const TYPE_OK = { __proto__: null, integer: Number.isSafeInteger, number: Number.isFinite, string: (v) => typeof v === "string", boolean: (v) => typeof v === "boolean", object: (v) => v !== null && typeof v === "object" && !Array.isArray(v), array: Array.isArray, null: (v) => v === null };

function coerce(value, type) {
  // Models often quote primitives inside JSON strings; nudge them back when the conversion is lossless.
  if (type === "integer" && typeof value === "string" && /^-?\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value))) return Number(value.trim());
  if (type === "number" && typeof value === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim())) {
    const n = Number(value);
    if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n;
  }
  if (type === "boolean" && typeof value === "string" && /^(true|false)$/.test(value.trim())) return value.trim() === "true";
  if ((type === "object" || type === "array") && typeof value === "string") {
    try { const v = JSON.parse(value); if (TYPE_OK[type](v)) return v; } catch { /* keep */ }
  }
  return value;
}

function checkBounds(value, schema, path, errors) {
  const check = (n, min, max, unit) => {
    if (Number.isFinite(min) && n < min) errors.push(`${path} must have at least ${min} ${unit}`);
    if (Number.isFinite(max) && n > max) errors.push(`${path} must have at most ${max} ${unit}`);
  };
  if (typeof value === "string" && (schema.minLength != null || schema.maxLength != null)) {
    // JSON Schema counts Unicode code points, not UTF-16 code units.
    let length = 0;
    for (const _ of value) length++;
    check(length, schema.minLength, schema.maxLength, "characters");
  } else if (Array.isArray(value)) {
    check(value.length, schema.minItems, schema.maxItems, "items");
  } else if (typeof value === "number") {
    for (const [key, fails, sign] of [
      ["minimum", value < schema.minimum, ">="], ["maximum", value > schema.maximum, "<="],
      ["exclusiveMinimum", value <= schema.exclusiveMinimum, ">"], ["exclusiveMaximum", value >= schema.exclusiveMaximum, "<"],
    ]) if (Number.isFinite(schema[key]) && fails) errors.push(`${path} must be ${sign} ${schema[key]}`);
  }
}

export function validate(args, schema, path = "") {
  if (schema === false) return { args, errors: [`${path || "arguments"} is not allowed`] };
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
  if (TYPE_OK.object(out)) {
    const props = schema.properties ?? {};
    const copy = { ...out };
    for (const key of Array.isArray(schema.required) ? schema.required : []) if (!Object.hasOwn(copy, key)) errors.push(`missing ${path ? `${path}.` : ""}${key}`);
    for (const key of Object.keys(copy)) {
      // Avoid rejecting names covered by patterns we don't evaluate.
      const sub = Object.hasOwn(props, key) ? props[key] : schema.patternProperties ? undefined : schema.additionalProperties;
      if (sub !== false && (!sub || typeof sub !== "object")) continue;
      const r = validate(copy[key], sub, path ? `${path}.${key}` : key);
      copy[key] = r.args;
      errors.push(...r.errors);
    }
    out = copy;
  }
  if (Array.isArray(out) && (schema.items === false || TYPE_OK.object(schema.items)) && !schema.prefixItems) {
    out = out.map((v, i) => {
      const r = validate(v, schema.items, `${path}[${i}]`);
      errors.push(...r.errors);
      return r.args;
    });
  }
  checkBounds(out, schema, path || "arguments", errors);
  if (Array.isArray(schema.enum)) {
    const actual = canonicalJson(out);
    if (!schema.enum.some((v) => canonicalJson(v) === actual)) errors.push(`${path || "arguments"} must be one of ${JSON.stringify(schema.enum).slice(0, 120)}`);
  }
  if (Object.hasOwn(schema, "const") && canonicalJson(schema.const) !== canonicalJson(out)) errors.push(`${path || "arguments"} does not match const`);
  return { args: out, errors };
}

function toCall(value, tools) {
  const f = value?.function ?? value;
  const tool = tools.get(f?.name);
  if (!tool) return { error: `unknown tool ${JSON.stringify(f?.name ?? null)}` };
  let args = Object.hasOwn(f, "arguments") ? f.arguments : f.parameters ?? f.input ?? {};
  if (typeof args === "string") args = parse(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "arguments is not an object" };
  const check = validate(args, tool.parameters);
  if (check.errors.length) return { error: `${tool.name}: ${check.errors.slice(0, 4).join("; ")}` };
  // A model can produce valid JSON where \t or \n in a Windows path became
  // an actual control character. Do not guess which file it intended to edit.
  if (/^(Read|Write|Edit|MultiEdit|NotebookEdit|Glob|Grep)$/i.test(tool.name)) {
    for (const key of ["file_path", "notebook_path", "path"]) {
      const file = check.args[key];
      if (typeof file === "string" && (!file.trim() || /[\x00-\x1f]/.test(file))) {
        return { error: `${tool.name}.${key} is empty or contains control characters. Use a valid path and double Windows backslashes in JSON` };
      }
    }
  }
  return { name: tool.name, args: check.args };
}

// Hides the tags an answer only talks about, keeping every length: a bare tag, or tags around an ellipsis, alone in
// backticks. A tag that names a tool, holds anything else, or has a body after it is a request, whole or damaged.
const TAGS = /(?<!`)`(?:<\/?(?:tool_calls?|function_calls?|invoke)(?: name="(?:\.{3}|…)")?>\s*(?:(?:\.{3}|…)\s*)?)+`(?![`\w])/gi;
export function hideTalk(answer, tools) {
  if (answer.includes("\uE000")) return answer; // the stand-in must not be in it already
  const named = (s) => tools.some((t) => new RegExp(`(?<![\\w-])${t.name.replace(/[^\w]/g, "\\$&")}(?![\\w-])`, "i").test(s));
  return answer.replace(TAGS, (span, at) => {
    const after = answer.slice(at + span.length), close = after.search(/`<\/(tool_call|function_call|invoke)/i);
    if (/^[`\s]*(json|xml)?\s*[{[<]/i.test(after) || (!span.startsWith("`</") && !span.includes("</") && close >= 0 && named(after.slice(0, close)))) return span;
    return span.replaceAll("<", "\uE000");
  });
}

const OPEN = "<tool_call>", CLOSE = "</tool_call>";
// Code being written may itself contain many closing tags. Find the first one
// outside JSON strings in a single pass, including escaped quotes and backslashes.
function blockEnd(answer, from) {
  let quoted = false;
  for (let i = from; i < answer.length; i++) {
    const c = answer[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === "<" && answer.startsWith(CLOSE, i)) return i;
  }
  return answer.length; // allow a complete JSON value at EOF, as before
}

// → { calls, text, broken }. One damaged block fails the whole reply: half a batch is worse than a retry.
// Two blocks with the same name and same arguments are one call — parallel-execution clients would run it twice.
export function readCalls(answer, tools) {
  // no tools this turn: a written-out request still must not show as text
  if (!tools.length) return /<tool_call>\s*(```\w*\s*)?[[{]/i.test(answer) ? { calls: [], text: "", broken: "no client tools are available this turn" } : { calls: [], text: answer };
  const calls = [], hidden = hideTalk(answer, tools);
  const byName = new Map(tools.map((tool) => [tool.name, tool])), seen = new Set();
  let text = "", at = 0;
  for (;;) {
    const start = hidden.indexOf(OPEN, at);
    if (start < 0) { text += hidden.slice(at); break; }
    text += hidden.slice(at, start);
    const from = start + OPEN.length;
    const end = blockEnd(answer, from), value = parse(answer.slice(from, end));
    if (value === undefined) return { calls: [], text: "", broken: end === answer.length ? "the block was cut off" : "the block was not valid JSON" };
    const batch = Array.isArray(value) ? value : [value];
    if (!batch.length) return { calls: [], text: "", broken: "empty tool request" };
    for (const v of batch) {
      const r = toCall(v, byName);
      if (r.error) return { calls: [], text: "", broken: r.error };
      const key = canonicalJson([r.name, r.args]);
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: { name: r.name, arguments: JSON.stringify(r.args) } });
    }
    at = end + CLOSE.length;
    text += "\0"; // where a block stood, so the fence or wrapper around it goes too
  }
  if (calls.length) {
    text = text.replace(/\0(\s*<\/tool_call>)+/g, "\0").replace(/<tool_calls>\s*((?:\0\s*)+)<\/tool_calls>/g, "$1")
      .replace(/```[\w-]*\s*((?:\0\s*)+)```/g, "$1").replace(/`(\0+)`/g, "$1").replaceAll("\0", "");
  }
  const bodied = hidden !== answer && [...text.matchAll(/"name"\s*:\s*"([^"]*)"/g)].some(([, name]) => tools.some((t) => t.name === name));
  if (bodied || /<\/?tool_calls?\b|<\/?function_calls?>|<\/?invoke\b/i.test(text)) return { calls: [], text: "", broken: "the block used another format" };
  return { calls, text: hidden === answer ? text.trim() : text.trim().replaceAll("\uE000", "<") };
}
