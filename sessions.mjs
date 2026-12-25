// Which cloud session already holds a conversation, and what it has to be told to be up to date.
import { createHash } from "node:crypto";
import { isSystem, systemOf, textOf, toolsOf } from "./prompt.mjs";

const SESSION_MS = 60 * 60_000, SESSIONS = 64;

export const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 10);

// key order carries no meaning, and clients rebuild argument objects
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;

function canon(m) {
  const calls = (m.tool_calls ?? []).map((c) => {
    let a = c.function?.arguments ?? "";
    try { a = JSON.stringify(sorted(typeof a === "string" ? JSON.parse(a) : a)); } catch { /* as sent */ }
    return [c.id, c.function?.name, a];
  });
  return { role: m.role, text: textOf(m.content).trim(), calls: JSON.stringify(calls), id: m.tool_call_id ?? null };
}

export const snapshot = (body, reply) => ({
  system: systemOf(body.messages),
  tools: toolsOf(body.tools),
  msgs: [...body.messages, ...(reply ? [reply] : [])].filter((m) => !isSystem(m)).map(canon),
});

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

function describe(held, now, changed) {
  const out = [];
  if (held.system !== now.system) {
    const d = diffLines(held.system, now.system);
    if (d === null) return null;
    out.push(`The agent instructions were edited. Lines marked - no longer apply, lines marked + now do:\n${d}`);
  }
  const old = new Map(held.tools.map((t) => [t.name, JSON.stringify(t)]));
  const edited = now.tools.filter((t) => old.get(t.name) !== JSON.stringify(t));
  const gone = held.tools.filter((t) => !now.tools.some((u) => u.name === t.name)).map((t) => t.name);
  if (edited.length) out.push(`These client tool definitions are new or changed:\n${edited.map((t) => JSON.stringify(t)).join("\n")}`);
  if (gone.length) out.push(`These client tools no longer exist: ${gone.join(", ")}`);
  for (const { i, field } of changed) {
    const m = now.msgs[i];
    out.push(field === "calls"
      ? `Earlier message ${i + 1}: the client holds your tool calls with other arguments than you wrote, and the results go with these [id, name, arguments]:\n${m.calls}`
      : `Earlier message ${i + 1} (${m.role}) now reads in full:\n${m.text || "(empty)"}`);
  }
  return out.join("\n\n");
}

export function createSessions() {
  let held = [];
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
      const long = same.filter((s) => s.msgs.length === cut);
      if (!long.length) return { miss: "no_session_this_length", diff: { cut, held: same.slice(-8).map((s) => s.msgs.length) } };
      const found = [];
      let near, used = false;
      for (const s of long) {
        const { stop, changed } = compare(s.msgs, now.msgs);
        if (stop) { if (!near || stop.i > near.i) near = stop; }
        else if (s.used) used = true;
        else found.push({ s, changed, cost: new Set(changed.map((c) => c.i)).size + (s.system === now.system ? 0 : 1) });
      }
      if (!found.length) return used ? { miss: "already_taken" } : { miss: "history_differs", diff: near };
      found.sort((a, b) => a.cost - b.cost || b.s.at - a.s.at);
      const [best, next] = found;
      if (best.cost) {
        // Without a tool call ID or a real reply to go by, two chats can look alike: don't guess.
        const distinct = best.s.msgs.some((m) => m.calls !== "[]") || best.s.msgs.reduce((n, m) => n + (m.role === "assistant" ? m.text.length : 0), 0) >= 20;
        if (!distinct || next?.cost === best.cost) return { miss: "ambiguous" };
      }
      const changes = describe(best.s, now, best.changed);
      const whole = now.system.length + now.msgs.reduce((n, m) => n + m.text.length, 0);
      if (changes === null || (changes.length > 8_000 && changes.length > whole / 2)) return { miss: "too_much_changed" };
      best.s.used = true;
      return { session: best.s, fresh: talk.slice(cut), changes, changed: best.changed.length ? best.changed.slice(0, 8) : undefined };
    },
    put(key, body, reply, threadId, names) {
      held.push({ key, threadId, names, at: Date.now(), ...snapshot(body, reply) });
      if (held.length > SESSIONS) held.splice(Math.max(0, held.findIndex((s) => s.used)), 1);
    },
  };
}
