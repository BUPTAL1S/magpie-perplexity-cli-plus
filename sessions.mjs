// Which cloud session already holds a conversation, and what it has to be told to be up to date.
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import fs from "node:fs";
import { isSystem, systemOf, textOf, toolsOf } from "./prompt.mjs";
import { tagsIn } from "./media.mjs";

const SESSION_MS = 60 * 60_000, SESSIONS = 64;

export const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 10);

// key order carries no meaning, and clients rebuild argument objects
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;

// Inline data URLs can be megabytes of noise. Embedded images become their tag — the exact same
// substitution normalizeMedia makes — so stored replies and client echoes compare equal either way.
const shrink = (s) => s.replace(/data:([\w/+.-]+);base64,([A-Za-z0-9+/=]{256,})/g, (m, mime, b64) => `data:${mime};base64,<${b64.length}chars:${hash(b64)}>`);

// a request with many images attaches only the newest; that an old one stays out doesn't change its message
const LEFT_OUT = /(\[\w+ att-[0-9a-f]{8}\.\w+), not attached: [^\]]*\]/g;

function canon(m) {
  const calls = (m.tool_calls ?? []).map((c) => {
    let a = c.function?.arguments ?? "";
    try { a = JSON.stringify(sorted(typeof a === "string" ? JSON.parse(a) : a)); } catch { /* as sent */ }
    return [c.id, c.function?.name, a];
  });
  return { role: m.role, text: shrink(tagsIn(textOf(m.content).trim())).replace(LEFT_OUT, "$1]"), calls: JSON.stringify(calls), id: m.tool_call_id ?? null };
}

export const snapshot = (body, reply) => ({
  system: systemOf(body.messages),
  tools: toolsOf(body.tools),
  msgs: [...body.messages, ...(reply ? [reply] : [])].filter((m) => !isSystem(m)).map(canon),
});

// Lengths and hashes only, so the log shows which part moved between turns without holding any of it.
export function shape(body) {
  const now = snapshot(body), part = (s) => [s.length, hash(s)];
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

// \u2192 { changed } when `now` is the held history, else { stop }: the first message that rules it out.
// Both carry only positions, lengths and hashes, so they can go into the log.
function compare(held, now) {
  // the random call IDs this plugin makes, all matching, prove it is the same conversation
  const proof = held.some((m) => callsOf(m).some(([id]) => OURS.test(id)));
  const changed = [];
  const part = (v) => [String(v).length, hash(String(v))];
  const note = (i, field) => ({ i, role: held[i].role, field, held: part(held[i][field]), now: part(now[i][field]) });
  for (let i = 0; i < held.length; i++) {
    const a = held[i], b = now[i];
    for (const field of ["role", "id"]) if (a[field] !== b[field]) return { stop: note(i, field) };
    const x = callsOf(a), y = callsOf(b), called = x.length > 0;
    if (a.calls !== b.calls) {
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
function withoutPassing(s) {
  const at = s.msgs.findLastIndex((m) => m.role === "user"), input = ["user", "tool", "function"];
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
  const t = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = a[top + i] === b[top + j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out = [];
  let i = 0, j = 0, open = false;
  while (i < n || j < m) {
    if (i < n && j < m && a[top + i] === b[top + j]) { i++; j++; open = false; continue; }
    if (!open) { open = true; out.push(top + j > 0 ? `@@ after the line: ${b[top + j - 1]}` : "@@ at the very start"); }
    if (j >= m || (i < n && t[i + 1][j] >= t[i][j + 1])) out.push(`- ${a[top + i++]}`);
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
  const old = new Map(held.tools.map((t) => [t.name, JSON.stringify(t)]));
  const edited = now.tools.filter((t) => old.get(t.name) !== JSON.stringify(t));
  const gone = held.tools.filter((t) => !now.tools.some((u) => u.name === t.name)).map((t) => t.name);
  const off = now.tools === held.tools; // no tools this turn: nothing to say about them
  if (!off && edited.length) out.push(`These client tool definitions are new or changed:\n${edited.map((t) => JSON.stringify(t)).join("\n")}`);
  if (!off && gone.length) out.push(`These client tools no longer exist: ${gone.join(", ")}`);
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
// The store is gzipped JSON, mode 600, written atomically: it holds conversation text,
// so it stays on this machine and the README says as much.
const whole = (s) => typeof s?.threadId === "string" && typeof s.system === "string" && [s.tools, s.names, s.msgs].every(Array.isArray)
  && s.msgs.every((m) => typeof m?.text === "string" && /^\[.*\]$/s.test(m.calls));
function readStore(file) {
  try {
    const list = JSON.parse(inflateSync(fs.readFileSync(file)).toString("utf8"));
    return Array.isArray(list) ? list.filter(whole) : [];
  } catch { return []; }
}
function writeStore(file, held) {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, deflateSync(JSON.stringify(held)), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* memory only this time */ }
}

export function createSessions({ storeFile } = {}) {
  let held = storeFile ? readStore(storeFile).filter((s) => Date.now() - s.at <= SESSION_MS).slice(-SESSIONS) : [];
  const persist = () => { if (storeFile) writeStore(storeFile, held); };
  return {
    // \u2192 { session, fresh, changes, changed } | { miss, diff }. A session is handed out once: a regenerated reply starts afresh.
    take(key, body) {
      const talk = body.messages.filter((m) => !isSystem(m));
      const cut = talk.findLastIndex((m) => m.role === "assistant") + 1;
      if (!cut) return { miss: "first_turn" };
      if (cut === talk.length || !talk.slice(cut).every((m) => ["user", "tool", "function"].includes(m.role))) return { miss: "no_new_input" };
      const now = snapshot(body);
      held = held.filter((s) => Date.now() - s.at <= SESSION_MS);
      if (!held.length) return { miss: "no_sessions" }; // nothing kept: just loaded, or all expired
      const same = held.filter((s) => s.key === key);
      if (!same.length) return { miss: "other_model_or_effort" };
      // A session may also end earlier: another model answered in between, or that session is gone, and those messages are new to it.
      // Those of other models can't be used, but may show that a match belongs to another chat.
      const long = held.flatMap((s) => [s, withoutPassing(s)].filter((was) => was && was.msgs.length <= cut).map((was) => ({ s, was })));
      const lengths = { cut, held: same.slice(-8).map((s) => s.msgs.length) };
      if (!long.some(({ s }) => s.key === key)) return { miss: "no_session_this_length", diff: lengths };
      const found = [], fits = [];
      let near, used = false;
      for (const { s, was } of long) {
        const { stop, changed } = compare(was.msgs, now.msgs), end = was.msgs.length;
        if (stop) { if (s.key === key && (!near || stop.i > near.i)) near = stop; continue; }
        const cost = new Set(changed.map((c) => c.i)).size + (s.system === now.system ? 0 : 1) + (was === s ? 0 : 1);
        fits.push({ s, end, cost });
        if (s.key !== key) continue;
        if (s.used) used ||= end === cut;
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
      const proven = s.msgs.some((m) => callsOf(m).some(([id]) => OURS.test(id)));
      const said = s.msgs.reduce((n, m) => n + (m.role === "assistant" ? Buffer.byteLength(m.text) : 0), 0);
      const doubtful = was !== s || (s.system !== now.system && !alike(s.system, now.system));
      const distinct = proven || (!changed.length && (s.msgs.some((m) => m.calls !== "[]") || said >= (doubtful ? 200 : 20)));
      const rival = fits.some((f) => f.s !== s && f.end === end && (!proven || (cost && f.cost <= cost)));
      if ((cost && !distinct) || rival) return { miss: "ambiguous" };
      // with most of the conversation new to it, an old session saves nothing
      const size = (msgs) => msgs.reduce((n, m) => n + m.text.length + m.calls.length, 0), whole = now.system.length + size(now.msgs);
      if (end < cut && size(now.msgs.slice(end)) > whole / 2) return { miss: "too_far_behind" };
      const changes = describe(was, body.tool_choice === "none" ? { ...now, tools: was.tools } : now, changed, now.msgs.slice(end, cut).filter((m) => m.role === "assistant").length);
      if (changes === null || (changes.length > 8_000 && changes.length > whole / 2)) return { miss: "too_much_changed" };
      s.used = true;
      persist(); // a handed-out session stays taken even across a reload
      // counts only, for the log
      const how = { ...(end < cut ? { behind: cut - end } : {}), ...(was === s ? {} : { withdrawn: was.withdrawn.length }) };
      return { session: s, fresh: talk.slice(end), changes, changed: changed.length ? changed.slice(0, 8) : undefined, how: Object.keys(how).length ? how : undefined };
    },
    // The turn it was handed out for was never sent, so the session is as it was.
    giveBack(s) { s.used = false; persist(); },
    // `tools`: the definitions the session was really given. `cut`: what of the reply the client never got, as counts.
    put(key, body, reply, threadId, names, { tools = toolsOf(body.tools), cut } = {}) {
      held.push({ key, threadId, names, at: Date.now(), ...snapshot(body, reply), tools, ...(cut ? { cut } : {}) });
      if (held.length > SESSIONS) held.splice(Math.max(0, held.findIndex((s) => s.used)), 1);
      persist();
    },
  };
}
