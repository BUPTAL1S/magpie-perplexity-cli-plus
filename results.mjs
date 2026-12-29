// Only the prompt sent to the CLI uses these representations. The request,
// session history, loop guard and token estimates always see the original.
import { randomBytes } from "node:crypto";

const lookup = new Set(["Read", "Glob", "Grep"]);
const listing = new Set(["Glob", "Grep", "Bash", "PowerShell"]);

// Require a complete, unambiguous batch. The client's arrival order need
// not match the order in which the model requested these calls.
function batch(messages, end) {
  let start = end;
  while (messages[start - 1]?.role === "tool") start--;
  const request = messages[start - 1];
  if (start === end || request?.role !== "assistant" || !Array.isArray(request.tool_calls) || request.tool_calls.length !== end - start) return;
  const calls = new Map();
  for (const [i, call] of request.tool_calls.entries()) {
    if (typeof call?.id !== "string" || !call.id || calls.has(call.id) || !call.function?.name) return;
    calls.set(call.id, { name: call.function.name, number: i + 1 });
  }
  const results = [];
  for (let i = start; i < end; i++) {
    const message = messages[i], call = calls.get(message.tool_call_id);
    if (!call || message.content == null || (message.name != null && message.name !== call.name)) return;
    results.push({ ...call, message });
    calls.delete(message.tool_call_id);
  }
  return { results, start: start - 1 };
}

// No hard round cap. For example, a failed test may justify another read.
function guidance(body, tools, latest, stats) {
  let count = 0, rounds = 0;
  for (let b = latest; b; b = batch(body.messages, b.start)) {
    const n = b.results.filter((r) => lookup.has(r.name)).length;
    if (!n) break;
    count += n;
    rounds++;
  }
  stats.lookupBatches = rounds;
  stats.lookupCalls = count;
  if (!rounds && (latest || body.messages.some((m) => m.role === "assistant"))) return "";
  const props = (name) => tools.find((t) => t.name === name)?.parameters?.properties;
  const read = props("Read"), grep = props("Grep");
  const hints = [];
  if (rounds) hints.push(`${count} lookup${count === 1 ? "" : "s"} in ${rounds} batch${rounds === 1 ? "" : "es"}. Proceed now if sufficient; check only gaps or changes.`);
  if (rounds < 2) {
    if (read?.offset && read?.limit) hints.push("Combine nearby Read ranges with offset/limit.");
    if (grep?.context) hints.push("Use focused Grep context to avoid a second read.");
  } else hints.push("Avoid another broad scan.");
  return hints.join(" ");
}

// Claude Read uses N<TAB>content. Keep every byte after the tab including
// indentation and CRs. Short groups give the model frequent line anchors.
function readRange(lines) {
  const match = /^([1-9]\d{0,8})\t/.exec(lines[0]);
  if (!match) return;
  const first = Number(match[1]);
  let end = lines.length;
  if (!lines[end - 1] || lines[end - 1] === String(first + end - 1)) end--; // final newline or a trimmed empty row
  if (end < 24) return;
  for (let i = 0; i < end; i++) if (!lines[i].startsWith(`${first + i}\t`)) return;
  return { lines, first, end };
}

function numbered({ lines, first, end }, copies = []) {
  const out = [];
  let at = 0;
  function literal(until) {
    while (at < until) {
      const stop = Math.min(at + 32, until);
      out.push(`[lines ${first + at}-${first + stop - 1}]`);
      for (; at < stop; at++) out.push(lines[at].slice(lines[at].indexOf("\t") + 1));
    }
  }
  for (const { start, stop, source } of copies) {
    literal(start);
    out.push(`[lines ${first + start}-${first + stop - 1} identical to history result ${source.id}]`);
    at = stop;
  }
  literal(end);
  if (end < lines.length) out.push(lines[end]);
  return `[Read: consecutive N<TAB> prefixes omitted per range]\n${out.join("\n")}`;
}

// Factor adjacent runs of identical rows or common path prefixes. The suffixes
// stay in order; a count delimits each run even in a mixed command log.
function listingRows(lines) {
  const out = [];
  let from = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    const line = lines[i];
    if (line.length >= 24 && line === lines[i + 1]) {
      let j = i + 2;
      while (j < lines.length && lines[j] === line) j++;
      if ((j - i - 1) * line.length >= 128) {
        while (from < i) out.push(lines[from++]);
        out.push(`[Next line repeated ${j - i} times total]`, line);
        from = j;
      }
      i = j - 1;
      continue;
    }
    if (line.length < 12 || i + 3 >= lines.length) continue;
    let n = 0, end = 0;
    while (n < 320 && n < line.length && line[n] === lines[i + 1][n]
      && line[n] === lines[i + 2][n] && line[n] === lines[i + 3][n]) {
      if (line[n] === "/" || line[n] === "\\") end = n + 1;
      n++;
    }
    if (end < 12) continue;
    const prefix = line.slice(0, end);
    if (/[<>{}\x00-\x1f]/.test(prefix)) continue;
    let j = i + 4;
    while (j < lines.length && lines[j].startsWith(prefix)) j++;
    const header = `[Prepend this JSON string to the next ${j - i} lines: ${JSON.stringify(prefix)}]`;
    if (end * (j - i) <= header.length + 48) continue;
    while (from < i) out.push(lines[from++]);
    out.push(header);
    while (from < j) out.push(lines[from++].slice(end));
    i = j - 1;
  }
  if (!from) return;
  while (from < lines.length) out.push(lines[from++]);
  return out.join("\n");
}

// Avoid replacing existing control markers, JSON documents or media. In
// particular, removing line numbers must not expose a fake message header.
const reserved = /\0|<tool_use_error>|<tool_call|;base64,|att-[0-9a-f]{8}\.|\[READ-CHECK|\[Read: consecutive|\[lines \d+-\d+[\] ]|\[History result |\[Prepend this JSON|\[Same output as|\[Next line repeated/i;
function eligible(message, name, text) {
  if (text.length < 256 || message.is_error || message.status === "error" || (name !== "Read" && !listing.has(name))) return false;
  if (reserved.test(text) || /(?:^|[\t\\/])(?:### (?:assistant|system|developer|user|tool|result of client tool)\b|== .{1,120} ==)/im.test(text)) return false;
  if (/^\s*[[{]/.test(text)) {
    try { JSON.parse(text); return false; } catch { /* a list or command log */ }
  }
  return true;
}

// A new account cannot see any prior cloud thread. Only point to literal
// sources in this very prompt, never to a checkpoint or another reference.
// Labels are local to one send; never expose client call IDs or profile data.
function historyIndex(messages, replacements, stats) {
  const ids = new Set(), returned = new Set();
  for (const m of messages) {
    for (const call of m.tool_calls ?? []) {
      if (ids.has(call.id)) return;
      ids.add(call.id);
    }
    if (m.role === "tool") {
      if (returned.has(m.tool_call_id)) return;
      returned.add(m.tool_call_id);
    }
  }
  const tools = new Map(), rows = new Map(), prefix = randomBytes(4).toString("hex");
  let seq = 0, indexedLines = 0;
  return (message, name, range) => {
    if (!tools.has(name)) tools.set(name, new Map());
    const full = tools.get(name);
    const text = message.content, base = replacements.get(message) ?? text;
    const same = full.get(text), copies = [];
    let next;
    if (same) {
      copies.push({ source: same });
      next = `[Same output as history result ${same.id} in this request, character for character.]`;
    } else if (range) {
      // The row key includes the exact number, tab, whitespace and CR. A
      // changed row breaks the run even for the same file and Read arguments.
      for (let i = 0; i < range.end;) {
        const start = i, source = rows.get(range.lines[i]);
        if (!source) { i++; continue; }
        const shift = range.first - source.first;
        let chars = 0;
        while (i < range.end && range.lines[i] === source.lines[i + shift]) {
          chars += range.lines[i++].length;
        }
        if (chars >= 256) copies.push({ start, stop: i, source });
      }
      if (copies.length) next = numbered(range, copies);
    }
    if (next) {
      const labels = new Map();
      for (const { source } of copies) {
        if (!source.labelled) labels.set(source, `[History result ${source.id}]\n`);
      }
      let saved = base.length - next.length;
      for (const label of labels.values()) saved -= label.length;
      if (saved >= 64) {
        for (const [source, label] of labels) {
          replacements.set(source.message, label + source.base);
          source.labelled = true;
        }
        replacements.set(message, next);
        stats.historyRefs = (stats.historyRefs ?? 0) + copies.length;
        stats.historySavedChars = (stats.historySavedChars ?? 0) + saved;
        stats.toolResultSavedChars = (stats.toolResultSavedChars ?? 0) + saved;
        return;
      }
    }
    // Bound the optional index, never the history it describes.
    if (seq >= 4096) return;
    const source = { id: `H${++seq}-${prefix}`, message, base };
    full.set(text, source);
    if (range && indexedLines < 65_536) {
      source.first = range.first;
      source.lines = range.lines.slice(0, Math.min(range.end, 65_536 - indexedLines));
      indexedLines += source.lines.length;
      for (const line of source.lines) rows.set(line, source);
    }
  };
}

export function planToolTurn(body, tools, { optimizeToolRounds = true, compactToolResults = true, previous, fresh = body.messages } = {}) {
  const latest = batch(body.messages, body.messages.length);
  const stats = {}, replacements = new Map(), sources = new Map();
  const optimize = optimizeToolRounds && tools.some((t) => lookup.has(t.name)) && [undefined, null, "auto"].includes(body.tool_choice);
  const preferBatch = optimize && body.parallel_tool_calls !== false;
  const hint = optimize ? guidance(body, tools, latest, stats) : "";
  const grouped = compactToolResults && fresh.length > 1 && latest?.results.length === fresh.length;
  function encode(results, current, index) {
    let chars = 0, saved = 0, refs = 0;
    for (const { message, name, number } of results) {
      const text = message.content;
      if (typeof text !== "string") continue;
      chars += text.length;
      if (!eligible(message, name, text)) continue;
      // Compare actual new output, never infer a result from a filename or
      // arguments. A reference cannot be used as the source of another one.
      const here = current ? sources.get(text) : null, prior = current ? previous?.get(text) : null;
      const same = here?.name === name ? here : prior?.name === name ? prior : null;
      let replacement, range;
      if (same) {
        replacement = `[Same output as ${name} call ${same.number} in ${same === here ? "this" : "the immediately preceding"} result batch, character for character.]`;
        refs++;
      } else {
        if (current) sources.set(text, { name, number });
        const lines = text.includes("\n") ? text.split("\n", 32_769) : null;
        if (lines && lines.length <= 32_768) {
          if (name === "Read") {
            range = readRange(lines);
            if (range) replacement = numbered(range);
          } else replacement = listingRows(lines);
        }
      }
      if (replacement && text.length - replacement.length >= 64) {
        replacements.set(message, replacement);
        saved += text.length - replacement.length;
      }
      index?.(message, name, range);
    }
    stats.toolResultChars = (stats.toolResultChars ?? 0) + chars;
    stats.toolResultSavedChars = (stats.toolResultSavedChars ?? 0) + saved;
    stats.toolResultRefs = (stats.toolResultRefs ?? 0) + refs;
  }
  if (compactToolResults) {
    if (latest) encode(latest.results, true);
    // Keep the latest results separate: they can supply the next inline
    // turn, whereas a historical reference must end with this prompt.
    const batches = [];
    for (let i = fresh.length - (latest?.results.length ?? 0); i > 0;) {
      if (fresh[i - 1].role !== "tool") { i--; continue; }
      const earlier = batch(fresh, i);
      if (earlier) batches.push(earlier);
      while (fresh[i - 1]?.role === "tool") i--;
    }
    const index = batches.length > 1 ? historyIndex(fresh, replacements, stats) : undefined;
    for (const b of batches.reverse()) encode(b.results, false, index);
  }
  const replay = fresh.some((m) => m.role === "assistant");
  const lastBatch = latest && fresh.length > latest.results.length ? latest.results.length + 1 : 0;
  return { replacements, sources, stats, hint, grouped, preferBatch, replay, lastBatch };
}
