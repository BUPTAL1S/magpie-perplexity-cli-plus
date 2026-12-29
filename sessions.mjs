// Which cloud session already holds a conversation, and what it has to be told to be up to date.
import { createHash, randomUUID } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { isSystem, systemOf, textOf, toolsOf } from "./prompt.mjs";
import { tagsIn } from "./media.mjs";
import { canonicalJson } from "./toolcalls.mjs";

const SESSION_MS = 60 * 60_000, SESSIONS = 64;
// Leave time to recover even if a long request consumed most of the hour.
// Only a known interruption in an identified conversation gets this grace;
// legacy `used` records, failures and ordinary resumes keep their old limit.
const recent = (s) => Date.now() - s.at <= SESSION_MS * (s.scope && s.used && s.interrupted === true ? 2 : 1);

export const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 10);

// Inline data URLs can be megabytes of noise. Embedded images become their tag — the exact same
// substitution normalizeMedia makes — so stored replies and client echoes compare equal either way.
const shrink = (s) => s.replace(/data:([\w/+.-]+);base64,([A-Za-z0-9+/=]{256,})/g, (m, mime, b64) => `data:${mime};base64,<${b64.length}chars:${hash(b64)}>`);

// a request with many images attaches only the newest; that an old one stays out doesn't change its message
const LEFT_OUT = /(\[\w+ att-[0-9a-f]{8}\.\w+), not attached: [^\]]*\]/g;

// Kept only for the lifetime of a snapshot. Never trust JS object identity:
// clients may rebuild a request, edit history in place or reorder arguments.
const rawCalls = new WeakMap();
function sameInput(old, m) {
  if (!old || old.role !== m.role || old.id !== (m.tool_call_id ?? null) || old.text !== (m.content ?? "")) return false;
  if (!m.tool_calls?.length) return old.calls === "[]";
  const before = rawCalls.get(old);
  return before?.length === m.tool_calls.length && before.every(([id, name, args], i) => {
    const call = m.tool_calls[i];
    return id === call.id && name === call.function?.name && args === call.function?.arguments;
  });
}

function canon(m) {
  const calls = (m.tool_calls ?? []).map((c) => {
    let a = c.function?.arguments ?? "";
    try { a = canonicalJson(typeof a === "string" ? JSON.parse(a) : a); } catch { /* as sent */ }
    return [c.id, c.function?.name, a];
  });
  const record = { role: m.role, text: shrink(tagsIn(textOf(m.content).trim())).replace(LEFT_OUT, "$1]"), calls: JSON.stringify(calls), id: m.tool_call_id ?? null };
  if (calls.length && m.tool_calls.every((c) => typeof c.function?.arguments === "string" && c.function.arguments.length <= 8192)) {
    rawCalls.set(record, m.tool_calls.map((c) => [c.id, c.function.name, c.function.arguments]));
  }
  return record;
}

export function snapshot(body, reply, tools = toolsOf(body.tools), previous, stats) {
  const msgs = [];
  for (const m of body.messages) {
    if (isSystem(m)) continue;
    const before = previous?.[msgs.length];
    if (sameInput(before, m)) {
      msgs.push(before);
      if (stats) stats.historyHits++;
    } else msgs.push(canon(m));
  }
  if (reply) msgs.push(canon(reply));
  return { system: systemOf(body.messages), tools, msgs };
}

// Lengths and hashes only, so the log shows which part moved between turns without holding any of it.
export function shape(now) {
  const part = (s) => [s.length, hash(s)];
  return { system: part(now.system), tools: part(JSON.stringify(now.tools)), count: now.msgs.length, last: now.msgs.slice(-8).map((m) => [m.role, ...part(m.text + m.calls)]) };
}

// The same message with something added, taken out or a few lines different, such as a clock or a memory note.
function alike(a, b) {
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const x = a.split("\n"), y = new Set(b.split("\n"));
  return x.filter((l) => y.has(l)).length * 2 >= Math.max(x.length, b.split("\n").length);
}

const OURS = /^call_[0-9a-f]{24}$/;
const callsOf = (m) => JSON.parse(m.calls);
const provenById = (msgs) => msgs.some((m) => m.calls !== "[]" && callsOf(m).some(([id]) => OURS.test(id)));

// \u2192 { changed } when `now` is the held history, else { stop }: the first message that rules it out.
// Both carry only positions, lengths and hashes, so they can go into the log.
function compare(held, now) {
  // the random call IDs this plugin makes, all matching, prove it is the same conversation
  const proof = provenById(held);
  const changed = [];
  const part = (v) => [String(v).length, hash(String(v))];
  const note = (i, field) => ({ i, role: held[i].role, field, held: part(held[i][field]), now: part(now[i][field]) });
  for (let i = 0; i < held.length; i++) {
    const a = held[i], b = now[i];
    if (a === b) continue;
    for (const field of ["role", "id"]) if (a[field] !== b[field]) return { stop: note(i, field) };
    const called = a.calls !== "[]";
    if (a.calls !== b.calls) {
      const x = callsOf(a), y = callsOf(b);
      if (!proof || x.length !== y.length || x.some(([id, name], j) => id !== y[j][0] || name !== y[j][1])) return { stop: note(i, "calls") };
      changed.push(note(i, "calls"));
    }
    if (a.text === b.text) continue;
    const known = proof && (called || a.role === "tool" || a.role === "function");
    // without that proof, a plain reply is what tells conversations apart, so it has to match exactly
    if (!known && ((a.role === "assistant" && !called) || !alike(a.text, b.text))) return { stop: note(i, "text") };
    changed.push(note(i, "text"));
  }
  return { changed };
}

// Some clients end each request with a passing user message (a memory or context block) and leave it
// out of the history afterwards, at once or when the tool calls that followed are done. → the held session
// without that message, or null when there is none: the last user message, with other input before it.
const lastUsers = new WeakMap();
function withoutPassing(s) {
  if (!lastUsers.has(s)) lastUsers.set(s, s.msgs.findLastIndex((m) => m.role === "user"));
  const at = lastUsers.get(s), input = ["user", "tool", "function"];
  if (at < 1 || !input.includes(s.msgs[at - 1].role)) return null;
  return { ...s, msgs: s.msgs.toSpliced(at, 1), withdrawn: s.msgs[at].text };
}

// Line diff as hunks, each led by the unchanged line before it. null when too big to work out.
export function diffLines(before, after) {
  const a = before.split("\n"), b = after.split("\n");
  let top = 0, x = a.length, y = b.length;
  while (top < x && top < y && a[top] === b[top]) top++;
  while (x > top && y > top && a[x - 1] === b[y - 1]) { x--; y--; }
  const n = x - top, m = y - top;
  if ((n + 1) * (m + 1) > 4_000_000) return null;
  // One allocation even for a large deletion with very few lines on the other side.
  const width = m + 1, t = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    const pos = i * width + j;
    t[pos] = a[top + i] === b[top + j] ? t[pos + width + 1] + 1 : Math.max(t[pos + width], t[pos + 1]);
  }
  const out = [];
  let i = 0, j = 0, open = false;
  while (i < n || j < m) {
    if (i < n && j < m && a[top + i] === b[top + j]) { i++; j++; open = false; continue; }
    if (!open) { open = true; out.push(top + j > 0 ? `@@ after the line: ${b[top + j - 1]}` : "@@ at the very start"); }
    if (j >= m || (i < n && t[(i + 1) * width + j] >= t[i * width + j + 1])) out.push(`- ${a[top + i++]}`);
    else out.push(`+ ${b[top + j++]}`);
  }
  return out.join("\n");
}

function describe(held, now, changed, others) {
  const out = [];
  if (held.cut) {
    const { hidden, kept, calls, blocks } = held.cut;
    out.push(`The client did not get your whole last reply. ${[hidden > 0 && `Its text ended after ${kept} characters, at a stop sequence; the ${hidden} characters from there on were dropped${blocks ? ", tool requests in them included" : ""}.`, calls > 0 && `It takes one tool request at a time, so only the first of your ${calls + 1} tool requests was passed on; the others never ran.`].filter(Boolean).join(" ")} Don't refer to the dropped part as something the client has seen or done.`);
  }
  if (others) {
    out.push(`The conversation went on without you after your last reply. The new messages include ${others} assistant message${others > 1 ? "s" : ""} that did not come from a finished reply of yours in this session; the client has them as part of the conversation. Reply to what comes after the last of them.`);
  }
  if (held.withdrawn !== undefined) {
    const start = held.withdrawn.slice(0, 80).replace(/\s+/g, " ");
    out.push(`The client withdrew the user message that came last before your reply, or before the tool calls that led to it (${held.withdrawn.length} characters, starting with ${JSON.stringify(start)}). It no longer applies; if a current version exists, it is in the new messages.`);
  }
  if (held.system !== now.system) {
    const d = diffLines(held.system, now.system);
    if (d === null) return null;
    out.push(`The agent instructions were edited. Lines marked - no longer apply, lines marked + now do:\n${d}`);
  }
  if (now.tools !== held.tools && toolsJson(now.tools) !== toolsJson(held.tools)) {
    const old = new Map(held.tools.map((t) => [t.name, JSON.stringify(t)]));
    const edited = [];
    for (const t of now.tools) {
      const definition = JSON.stringify(t);
      if (old.get(t.name) !== definition) edited.push(definition);
      old.delete(t.name);
    }
    if (edited.length) out.push(`These client tool definitions are new or changed:\n${edited.join("\n")}`);
    if (old.size) out.push(`These client tools no longer exist: ${[...old.keys()].join(", ")}`);
  }
  for (const { i, field } of changed) {
    const m = now.msgs[i];
    if (field === "calls") {
      out.push(`Earlier message ${i + 1}: the client holds your tool calls with other arguments than you wrote, and the results go with these [id, name, arguments]:\n${m.calls}`);
      continue;
    }
    const before = held.msgs[i].text, after = m.text;
    // The cloud session already has the original; a mere trim or extension needs a note, not the whole text again.
    if (before && after && (before.startsWith(after) || after.startsWith(before))) {
      const longer = after.length >= before.length;
      out.push(`Earlier message ${i + 1} (${m.role}): the client ${longer ? "extended" : "shortened"} it (${before.length} → ${after.length} characters). The part you already have still applies${longer ? `; the added tail now reads:\n${after.slice(before.length)}` : `; it now ends with ${JSON.stringify(after.slice(-80))}, and what followed no longer applies`}.`);
    } else {
      out.push(`Earlier message ${i + 1} (${m.role}) now reads in full:\n${after || "(empty)"}`);
    }
  }
  return out.join("\n\n");
}

// Cloud sessions live a day; only the plugin's own memory limited them to one load.
// The store is compressed JSON, mode 600 on POSIX, written atomically: it holds conversation text,
// so it stays on this machine and the README says as much.
const whole = (s) => typeof s?.threadId === "string" && typeof s.system === "string" && [s.tools, s.names, s.msgs].every(Array.isArray)
  && s.tools.every((t) => typeof t?.name === "string") && s.names.every((name) => typeof name === "string")
  && s.msgs.every((m) => typeof m?.text === "string" && typeof m.calls === "string" && (m.calls === "[]" || callsOf(m).every(Array.isArray)));

// Snapshots share almost the entire history. Store each distinct string once,
// including large prompts that fall outside the compressor's history window.
// Keep used snapshots: their presence disambiguates forks after a reload.
const toolText = new WeakMap();
function toolsJson(tools) {
  if (!toolText.has(tools)) toolText.set(tools, JSON.stringify(tools));
  return toolText.get(tools);
}
function packStore(held) {
  const strings = [], indices = new Map();
  const ref = (s) => {
    if (!indices.has(s)) indices.set(s, strings.push(s) - 1);
    return indices.get(s);
  };
  // Matching snapshots already share their immutable message objects. Preserve
  // that sharing across reloads instead of writing the same records up to 64 times.
  const messages = [], positions = new Map();
  const position = (m) => {
    if (!positions.has(m)) {
      positions.set(m, messages.length);
      messages.push({ ...m, text: ref(m.text), calls: ref(m.calls) });
    }
    return positions.get(m);
  };
  // On long tool runs even the index arrays repeat most of the same numbers.
  // Reference a *prior* record in this same atomic file. Eviction, branching or
  // a reload cannot leave a reference to a missing record from a previous file.
  const last = new Map();
  let version = 3;
  const sessions = held.map((s, i) => {
    const base = last.get(s.scope);
    last.set(s.scope, i);
    const prev = held[base]?.msgs;
    let shared = 0;
    if (prev) {
      const length = Math.min(s.msgs.length, prev.length);
      while (shared < length && s.msgs[shared] === prev[shared]) shared++;
    }
    const meta = { ...s, system: ref(s.system), tools: ref(toolsJson(s.tools)) };
    if (shared < 32) return { ...meta, msgs: s.msgs.map(position) };
    version = 4;
    return { ...meta, base, shared, msgs: s.msgs.slice(shared).map(position) };
  });
  return { version, strings, messages, sessions };
}

function readStore(file) {
  try {
    const data = JSON.parse(inflateSync(fs.readFileSync(file)).toString("utf8"));
    const legacy = Array.isArray(data);
    if (!legacy && (![2, 3, 4].includes(data.version) || !Array.isArray(data.strings) || !Array.isArray(data.sessions))) return [];
    const list = [], definitions = new Map(), decoded = new Map();
    const get = (i) => Number.isSafeInteger(i) ? data.strings[i] : undefined;
    const decode = (m) => ({ ...m, text: get(m?.text), calls: get(m?.calls) });
    const messages = data.version >= 3 ? data.messages.map(decode) : null;
    for (const [index, s] of (legacy ? data : data.sessions).entries()) {
      try {
        if (!legacy) {
          if (!definitions.has(s.tools)) definitions.set(s.tools, JSON.parse(get(s.tools)));
          s.tools = definitions.get(s.tools);
          s.system = get(s.system);
          s.msgs = messages ? s.msgs.map((i) => Number.isSafeInteger(i) ? messages[i] : undefined) : s.msgs.map(decode);
          if (data.version === 4 && (s.base != null || s.shared != null)) {
            const earlier = decoded.get(s.base);
            if (!earlier || earlier.scope !== s.scope || !Number.isSafeInteger(s.shared)
              || s.shared < 1 || s.shared > earlier.msgs.length) continue;
            s.msgs = earlier.msgs.slice(0, s.shared).concat(s.msgs);
          }
        }
        delete s.base;
        delete s.shared;
        if (whole(s)) { list.push(s); decoded.set(index, s); }
      } catch { /* skip only this damaged snapshot */ }
    }
    return list;
  } catch { return []; }
}
function writeStore(file, held) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, deflateSync(JSON.stringify(packStore(held)), { level: 1 }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch { try { fs.unlinkSync(tmp); } catch { /* memory only this time */ } }
}

export function createSessions({ storeFile } = {}) {
  let held = storeFile ? readStore(storeFile).filter(recent).slice(-SESSIONS) : [];
  const claimed = new WeakSet();
  const persist = () => { if (storeFile) writeStore(storeFile, held); };
  return {
    // This is only a normalization hint. take() still checks every competing
    // history and makes the exclusive claim before starting the CLI.
    snapshot(key, body, tools, scope = "", stats) {
      const latest = held.findLast((s) => s.key === key && (s.scope ?? "") === scope && recent(s));
      return snapshot(body, undefined, tools, latest?.msgs, stats);
    },
    // \u2192 { session, fresh, changes, changed } | { miss, diff }. A session is handed out once: a regenerated reply starts afresh.
    take(key, body, scope = "", now = snapshot(body), allowRecovery = false) {
      const talk = body.messages.filter((m) => !isSystem(m));
      const cut = talk.findLastIndex((m) => m.role === "assistant") + 1;
      if (!cut) return { miss: "first_turn" };
      if (cut === talk.length || !talk.slice(cut).every((m) => ["user", "tool", "function"].includes(m.role))) return { miss: "no_new_input" };
      held = held.filter((s) => recent(s) || claimed.has(s));
      if (!held.length) return { miss: "no_sessions" }; // nothing kept: just loaded, or all expired
      const scoped = held.filter((s) => (s.scope ?? "") === scope);
      const same = scoped.filter((s) => s.key === key);
      if (!same.length) return { miss: "other_model_or_effort" };
      // v0.8 saved `used` but no outcome. Only the newest checkpoint of an
      // identified conversation can be considered, and only after matching
      // the history below. The caller must verify cancellation with the CLI.
      const latest = scoped.at(-1);
      const candidate = allowRecovery && scope && latest.key === key && latest.used === true
        && latest.interrupted !== false ? latest : null;
      // A session may also end earlier: another model answered in between, or that session is gone, and those messages are new to it.
      // Those of other models can't be used, but may show that a match belongs to another chat.
      const long = scoped.flatMap((s) => [s, withoutPassing(s)].filter((was) => was && was.msgs.length <= cut).map((was) => ({ s, was })));
      const lengths = { cut, held: same.slice(-8).map((s) => s.msgs.length) };
      if (!long.some(({ s }) => s.key === key)) return { miss: "no_session_this_length", diff: lengths };
      const found = [], fits = [];
      let near, used = false;
      // Only candidates ending at the same position compete. Once a usable
      // length is found we still check every tie, including used and foreign
      // snapshots, but can skip comparing all shorter prefixes.
      long.sort((a, b) => b.was.msgs.length - a.was.msgs.length);
      for (const { s, was } of long) {
        if (found.length && was.msgs.length < found[0].end) break;
        const { stop, changed } = compare(was.msgs, now.msgs), end = was.msgs.length;
        if (stop) { if (s.key === key && (!near || stop.i > near.i)) near = stop; continue; }
        const cost = new Set(changed.map((c) => c.i)).size + (s.system === now.system ? 0 : 1) + (was === s ? 0 : 1);
        fits.push({ s, end, cost });
        if (s.key !== key) continue;
        if (s.used && s !== candidate) used ||= end === cut;
        else found.push({ s, was, changed, end, cost });
      }
      if (!found.length) return used ? { miss: "already_taken" } : near ? { miss: "history_differs", diff: { ...near, cut, lengths: lengths.held } } : { miss: "no_session_this_length", diff: lengths };
      found.sort((a, b) => b.end - a.end || a.cost - b.cost || b.s.at - a.s.at);
      // Only the best one counts: when it is doubtful, a worse one is no better.
      const { s, was, changed, end, cost } = found[0];
      // Without a tool call ID or a real reply to go by, two chats can look alike: don't guess. Only our own call
      // IDs prove whose session it is. Two chats can get the same words back, however long, so without that proof
      // every message must be the same, and no other session may fit, not even one already handed out. With it,
      // none may fit as well or better: a chat copied in the client shares the IDs.
      const proven = provenById(s.msgs);
      const said = s.msgs.reduce((n, m) => n + (m.role === "assistant" ? Buffer.byteLength(m.text) : 0), 0);
      const doubtful = was !== s || (s.system !== now.system && !alike(s.system, now.system));
      const distinct = proven || (!changed.length && (s.msgs.some((m) => m.calls !== "[]") || said >= (doubtful ? 200 : 20)));
      const rival = fits.some((f) => f.s !== s && f.end === end && (!proven || (cost && f.cost <= cost)));
      if ((cost && !distinct) || rival) return { miss: "ambiguous" };
      // with most of the conversation new to it, an old session saves nothing
      const size = (msgs) => msgs.reduce((n, m) => n + m.text.length + m.calls.length, 0);
      const half = () => (now.system.length + size(now.msgs)) / 2;
      if (end < cut && size(now.msgs.slice(end)) > half()) return { miss: "too_far_behind" };
      const changes = describe(was, body.tool_choice === "none" ? { ...now, tools: was.tools } : now, changed, now.msgs.slice(end, cut).filter((m) => m.role === "assistant").length);
      if (changes === null || (changes.length > 8_000 && changes.length > half())) return { miss: "too_much_changed" };
      // Reuse immutable parts of a matching snapshot in memory, too.
      if (now.system === was.system) now.system = was.system;
      if (toolsJson(now.tools) === toolsJson(was.tools)) now.tools = was.tools;
      const edited = new Set(changed.map((c) => c.i));
      for (let i = 0; i < end; i++) {
        const before = was.msgs[i], current = now.msgs[i];
        if (edited.has(i) || before === current) continue;
        // Rebuild the in-memory comparison hint once after reading a disk
        // snapshot. It is safe only after the canonical calls compared equal.
        if (!rawCalls.has(before) && rawCalls.has(current)) rawCalls.set(before, rawCalls.get(current));
        now.msgs[i] = before;
      }
      const recovering = s === candidate;
      claimed.add(s);
      s.used = true;
      s.interrupted = false; // a second request cannot claim this while verification is pending
      persist(); // a handed-out session stays taken even across a reload
      // counts only, for the log
      const how = { ...(end < cut ? { behind: cut - end } : {}), ...(was === s ? {} : { withdrawn: was.withdrawn.length }) };
      return { session: s, recovering, fresh: talk.slice(end), changes, changed: changed.length ? changed.slice(0, 8) : undefined, how: Object.keys(how).length ? how : undefined };
    },
    // The turn it was handed out for was never sent, so the session is as it was.
    release(s) { claimed.delete(s); },
    giveBack(s, recovering = false) { claimed.delete(s); s.used = recovering; s.interrupted = recovering; persist(); },
    interrupted(s) {
      // Keep `used` set, even across a downgrade. This is a candidate for
      // verification, never a promise that the cloud has already stopped.
      claimed.delete(s);
      s.interrupted = true;
      persist();
    },
    // `tools`: the definitions the session was really given. `cut`: what of the reply the client never got, as counts.
    put(key, body, reply, threadId, names, { now = snapshot(body), tools = now.tools, cut, scope } = {}) {
      const msgs = reply ? [...now.msgs, canon(reply)] : now.msgs;
      const saved = { key, threadId, names, at: Date.now(), system: now.system, msgs, tools, ...(cut ? { cut } : {}), ...(scope ? { scope } : {}) };
      held.push(saved);
      if (held.length > SESSIONS) held.splice(Math.max(0, held.findIndex((s) => s.used)), 1);
      persist();
      return saved;
    },
  };
}
