// Starts the official Perplexity CLI, always in Perplexity's cloud, and follows its NDJSON events.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { judge, stepName } from "./guard.mjs";
import { childEnv, windows } from "./platform.mjs";

export const ASSET_BYTES = 8 * 1024 * 1024, ASSET_TOTAL = 12 * 1024 * 1024;

export class CliError extends Error {
  constructor(message, code, status = 502) { super(message); this.code = code; this.status = status; }
}

const KNOWN = {
  sign_in_required: [401, "Perplexity CLI 未登录，请在终端运行 perplexity login --account-only。"],
  credentials_rejected: [401, "Perplexity CLI 登录已失效，请重新登录。"],
  not_enabled: [403, "这个账号没有开通 Perplexity CLI。"],
  rate_limited: [429, "Perplexity 限流，请稍后再试。"],
  auth_unavailable: [503, "Perplexity 登录服务暂时不可用。"],
  service_unavailable: [503, "Perplexity 服务暂时不可用。"],
  network_error: [503, "Perplexity 网络连接异常。请检查网络及会话状态，插件不会自动重发对话。"],
  connection_error: [503, "连接 Perplexity 失败。请检查网络及会话状态，插件不会自动重发对话。"],
  update_required: [502, "Perplexity CLI 版本过旧，请运行 perplexity update。"],
  credits_exhausted: [402, "Perplexity 额度已用完或达到消费上限。插件不会购买或充值。"],
  interaction_required: [502, "云端会话要求授权或输入，已停止。"],
};
// `detail` is the CLI's own error text (never the prompt or the answer), cut short and with paths removed.
export const cliError = (code, detail = "") => {
  if (typeof code !== "string" || !/^[a-z_]{1,60}$/.test(code)) code = "cli_failed";
  const known = Object.hasOwn(KNOWN, code) ? KNOWN[code] : undefined;
  const said = String(detail).replace(/(?:[a-z]:[\\/]|\\\\).*/gi, "<path>").replace(/(~|\/)[^\s，。：）]*\/[^\s，。：）]*/g, "<path>").slice(0, 200);
  return new CliError(known?.[1] ?? `Perplexity CLI 运行失败（${code}）。${said}`, code, known?.[0] ?? 502);
};

// Keep a refusal local to this CLI profile. A client retry or a queued request
// must not immediately send the same work back to a rate-limited account.
export function requestLimits() {
  let until = 0, refused;
  const observe = (code, event = {}) => {
    if (code === "rate_limited") {
      const hint = event.retry_after ?? event.error?.retry_after;
      const seconds = Number(hint);
      const retryAt = Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000
        : typeof hint === "string" ? Date.parse(hint) : NaN;
      until = Math.max(until, Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt : Date.now() + 60_000);
    } else if (["sign_in_required", "credentials_rejected", "not_enabled", "credits_exhausted"].includes(code)) {
      refused = code;
    }
  };
  const blocked = (accountCheck = false) => {
    const seconds = Math.ceil((until - Date.now()) / 1000);
    if (seconds > 0) {
      const error = new CliError(`Perplexity 限流，请至少 ${seconds} 秒后再试。`, "rate_limited", 429);
      error.retryAfter = seconds;
      return error;
    }
    if (refused && !accountCheck) {
      const error = cliError(refused);
      error.message += "解决后请在 Magpie 中重新登录该插件。";
      return error;
    }
    return null;
  };
  return { observe, blocked, signedIn() { refused = undefined; } };
}

// The cloud sometimes ends a citation or a claim in its own internal scheme, which no client can open.
// The lengths are bounded, or an answer stuck repeating "[" would keep the whole host busy for seconds.
export const clean = (s) => s
  .replace(/\[([^\]\n]{0,500})\]\(pplx:\/\/[^)\s]{0,1000}\)/g, "$1")
  .replace(/pplx:\/\/\S+/g, "");

// While the answer still grows, its end may be half a link that `clean` will rewrite: hold that part back.
const settled = (s) => s.slice(0, -2000) + s.slice(-2000).replace(/(\[[^\]\n]{0,500}(\](\([^)\s]*)?)?|\bp(p(l(x(:\/?)?)?)?)?)$/, "");

const closing = () => new CliError("插件正在关闭。", "shutting_down", 503);
const disconnected = () => new CliError("客户端已断开。", "client_closed", 499);
const validThread = (id) => typeof id === "string" && /^[a-z0-9][\w.-]*$/i.test(id) && id !== "last";
// The CLI uses exit 2 for expired incognito sessions *and* bad arguments.
// A generic rejection alone must not trigger a full-history upload. Inspect
// the read-only lookup locally, without passing its text to the log or caller.
function missingSession(reason, message) {
  if (!["invalid_request", "invalid_arguments"].includes(reason) || typeof message !== "string") return false;
  return /\bunknown session(?=[:.!]|$)|\b(?:session|thread)(?: ['"`]?[0-9a-f-]{32,36}['"`]?)? (?:not found|does not exist|(?:has |is )?expired|was deleted)\b|(?:会话|會話)\s*(?:已过期|已過期|不存在|已删除|已刪除)/i.test(message);
}

// These efforts can be silent indefinitely. Neither a session ID nor a
// processing step is an answer, including on a resumed thread.
const waitForFirstAnswer = (effort) => effort === "xhigh" || effort === "max";
export function idleLimit(configured, effort, waitingForAnswer) {
  if (waitingForAnswer && waitForFirstAnswer(effort)) return 0;
  return configured ?? 180_000;
}

// FIFO within a project/session/subagent, round-robin between backlogged
// scopes. A lone scope can use every available slot.
export function createQueue({ limit, maxQueued = 64, queueMs = 120_000, serialAccounts = false } = {}) {
  // Only an explicit positive limit queues independent turns. Credit checks
  // can still hold their own account without blocking other accounts.
  const capacity = Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity;
  const groups = new Map();
  const occupied = new Set();
  let active = 0, waiting = 0, last, closed = false;

  function enter(scope, account) {
    active++;
    last = scope;
    if (serialAccounts) occupied.add(account);
  }
  function acquire(scope, signal, account, onStatus) {
    if (closed) throw closing();
    if (signal?.aborted) throw disconnected();
    if (active < capacity && !occupied.has(account)) { enter(scope, account); return Promise.resolve(); }
    if (waiting >= maxQueued) throw new CliError("插件排队请求已满，请稍后再试。", "busy", 429);
    return new Promise((resolve, reject) => {
      const queue = groups.get(scope) ?? [];
      const leave = (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        queue.splice(queue.indexOf(leave), 1);
        waiting--;
        if (!queue.length) groups.delete(scope);
        if (error) reject(error);
        else resolve();
      };
      const abort = () => leave(disconnected());
      const timer = setTimeout(() => leave(new CliError("等待 Perplexity CLI 空闲超时。", "busy", 429)), queueMs);
      signal?.addEventListener("abort", abort, { once: true });
      leave.account = account;
      queue.push(leave);
      groups.set(scope, queue);
      waiting++;
      try { onStatus?.("queue"); } catch { /* progress is optional */ }
    });
  }

  function release(account) {
    active--;
    occupied.delete(account);
    if (!waiting) return;
    // A pending bill holds only its own account. Let other accounts use free slots.
    let next;
    for (const pair of groups) {
      if (occupied.has(pair[1][0].account)) continue;
      next = pair;
      if (pair[0] !== last) break;
    }
    if (!next) return;
    const [scope, queue] = next;
    enter(scope, queue[0].account);
    groups.delete(scope);
    queue[0]();
    if (queue.length) groups.set(scope, queue);
  }
  function close() {
    closed = true;
    for (const queue of groups.values()) while (queue.length) queue[0](closing());
  }
  return { acquire, release, close };
}

// One process listener regardless of the number of signed-in profiles.
const exits = new Set();
function onProcessExit() { for (const cleanup of exits) cleanup(); }

export function createCli({ bin, binArgs = [], home, maxConcurrent, queueMs, maxQueued,
  sharedQueue, limits = requestLimits(), checkIdentity, guardCloudTools = false,
  stopOnCredits = false, chargeCheckMs = 5000, timeoutMs = 600_000, idleTimeoutMs,
  lingerMs = 60_000, configFile, onRun = () => {} }) {
  const children = new Set(), dirs = new Set();
  const shutdown = new AbortController();
  const queue = sharedQueue ?? createQueue({ limit: maxConcurrent, serialAccounts: stopOnCredits, maxQueued, queueMs });
  let closed = false, cancelDelay;
  const blocked = () => closed ? closing() : limits.blocked() ?? limits.chargeError?.();

  const env = (login) => ({
    ...childEnv(),
    ...(home ? { PPLX_HOME: home } : {}),
    ...(configFile ? { PERPLEXITY_CLI_CONFIG: configFile } : {}),
    PERPLEXITY_CLI_DISABLE: login ? "update-check,projects,automations" : "update-check,browser,projects,automations",
    NO_COLOR: "1",
  });
  const missing = () => new CliError(`找不到或无法启动 Perplexity CLI。请检查安装及插件的 bin 选项${windows ? "（perplexity.exe 或安装目录）" : ""}。`, "cli_missing", 503);
  const start = (args, cwd, stopping = false) => {
    if (closed && !stopping) throw closing();
    let child;
    try {
      child = spawn(bin, [...binArgs, ...args], { cwd, env: env(args[0] === "login"), stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
    } catch { throw missing(); }
    // A missing binary may fail synchronously, or deliver a deferred error without a process.
    if (!child.pid) {
      child.once("error", () => {});
      throw missing();
    }
    child.stopping = stopping;
    children.add(child);
    child.gone = new Promise((done) => {
      child.once("error", () => { children.delete(child); done({ failed: true }); });
      child.once("close", (code) => { children.delete(child); done({ code }); });
    });
    child.stdin.on("error", () => {});
    // "close" waits for everyone holding the pipe, so a helper process left behind would hold the run open
    child.once("exit", () => {
      let seen = -1, quiet = 0;
      const tick = setInterval(() => {
        quiet = child.stdout.bytesRead === seen ? quiet + 1 : 0;
        seen = child.stdout.bytesRead;
        if (quiet >= 3) { child.lines?.close(); child.stdout.destroy(); }
      }, 300);
      child.once("close", () => clearInterval(tick));
    });
    return child;
  };
  // On Windows SIGINT cannot deliver Ctrl-C to a hidden CLI. Stop only our child;
  // run() explicitly requests a server stop by the ID reported for this turn.
  const stop = async (child) => {
    if (!children.has(child)) return;
    if (windows) {
      child.kill("SIGKILL");
      return child.gone;
    }
    child.kill("SIGINT");
    const term = setTimeout(() => child.kill("SIGTERM"), 4000), kill = setTimeout(() => child.kill("SIGKILL"), 7000);
    await child.gone;
    clearTimeout(term); clearTimeout(kill);
  };

  // The official CLI owns the browser callback and credentials. Never parse,
  // return or log the sign-in URL, code, stdout or stderr.
  async function login(signal) {
    if (!home || !path.isAbsolute(home)) throw new CliError("缺少独立的登录目录。", "profile_required");
    if (signal?.aborted) throw disconnected();
    const child = start(["login", "--account-only", "--browser"], os.tmpdir());
    child.stdin.end();
    child.stdout.resume();
    const abort = () => { void stop(child); };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 300_000);
    try {
      const { code } = await child.gone;
      if (closed || signal?.aborted) throw disconnected();
      if (code !== 0) throw new CliError("浏览器登录未完成。也可在终端登录后导入 PPLX_HOME。", "login_failed", 401);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  // Retry a transient failure once, only for the explicit read-only commands.
  // A broken connection after `exec` cannot tell us whether a turn was billed.
  const lookups = new Set(["account status", "computer models", "computer usage", "computer session usage"]);
  const transient = new Set(["service_unavailable", "auth_unavailable", "network_error", "connection_error", "connection_reset", "timeout"]);
  async function json(args, ms = 20_000, stopping = false, signal) {
    const end = performance.now() + ms;
    try { return await jsonOnce(args, ms, stopping, signal); }
    catch (error) {
      const command = args.slice(0, args[1] === "session" ? 3 : 2).join(" ");
      if (stopping || closed || !lookups.has(command) || !transient.has(error.code) || end - performance.now() < 1000) throw error;
      try { await delay(300, undefined, { signal: signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal }); }
      catch { throw closed ? closing() : disconnected(); }
      const left = Math.floor(end - performance.now());
      if (left <= 0) throw error;
      return jsonOnce(args, left, false, signal);
    }
  }

  async function jsonOnce(args, ms, stopping, signal) {
    if (signal?.aborted) throw disconnected();
    const paused = limits.blocked(args[0] === "account" || args[1] === "usage");
    if (paused && !stopping) throw paused;
    const child = start([...args, "--json"], os.tmpdir(), stopping);
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    let expired = false;
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, ms);
    const { failed, code } = await child.gone;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (closed && !stopping) throw closing();
    if (signal?.aborted) throw disconnected();
    if (failed) throw missing();
    if (expired) throw new CliError("Perplexity CLI 响应超时，请检查网络或代理设置。", "timeout", 504);
    let value;
    try { value = JSON.parse(out); } catch { throw new CliError("Perplexity CLI 没有返回可读结果。", "cli_unreadable"); }
    if (value?.error || code !== 0) {
      const reason = value?.code ?? value?.error?.code;
      if (!stopping) {
        limits.observe(reason, value);
        if (code === 2 && args[0] === "computer" && args[1] === "session" && args[2] === "show"
          && missingSession(reason, value?.error?.message ?? value?.error)) throw cliError("session_not_found");
        throw limits.blocked() ?? cliError(reason);
      }
      throw cliError(reason);
    }
    if (args[0] === "account" && value?.signed_in === false) limits.observe("sign_in_required");
    return value;
  }

  // In opt-in credit protection mode, return the answer immediately but hold
  // the sole slot until the charge check finishes. This includes corrections.
  async function checkCredits(thread) {
    let credits;
    if (validThread(thread)) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, chargeCheckMs);
        cancelDelay = () => { clearTimeout(timer); resolve(); };
      });
      cancelDelay = undefined;
      if (closed) return;
      try {
        if (checkIdentity) await checkIdentity();
        credits = (await json(["computer", "session", "usage", thread])).credits;
        if (typeof credits === "string" && /^\d+(\.\d+)?$/.test(credits)) credits = Number(credits);
      }
      catch { /* an unknown charge is not proof of a free turn */ }
    }
    if (!Number.isFinite(credits) || credits < 0) {
      limits.chargeError = () => new CliError("无法核实本次积分消耗，stopOnCredits 已暂停发送。请检查用量后重载插件。", "credits_unverified", 503);
    } else if (credits > 0) {
      limits.chargeError = () => new CliError("上一个会话扣了积分，stopOnCredits 已暂停发送，重载插件前不再发送。", "credits_spent", 402);
    }
  }

  // A successful `stop` RPC only means the request was accepted. Check the
  // *exact* thread again when the client next sends, including after a reload.
  async function cancelled(thread, model, effort, signal) {
    if (!validThread(thread)) return false;
    if (checkIdentity) await checkIdentity(signal);
    const deadline = performance.now() + 12_000;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining < 1000) break;
      const state = await json(["computer", "session", "show", thread], remaining, false, signal);
      if (state?.id !== thread) break;
      if (["completed", "failed"].includes(state.status)) return false;
      if (["cancelled", "canceled"].includes(state.status)) {
        if (typeof state.incognito !== "boolean" || typeof state.model !== "string" || !state.model
          || (effort && (typeof state.effort !== "string" || !state.effort))) break;
        return state.incognito === true && !state.archived && state.model === model
          && (!effort || state.effort === effort);
      }
      // A fast follow-up can arrive before the accepted stop has propagated.
      if (attempt || !["pending", "running", "stopping"].includes(state.status)) break;
      try { await delay(1200, undefined, { signal: signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal }); }
      catch { throw closed ? closing() : disconnected(); }
    }
    throw new CliError("上一轮尚未确认停止。请稍后在当前对话继续，本次未发送。", "stop_unconfirmed", 400);
  }

  // Older or explicitly reopened checkpoints need a read-only check before
  // sending any prompt. Never turn an inconclusive lookup into a second send.
  async function resumable(thread, model, effort, signal) {
    if (!validThread(thread)) return false;
    if (checkIdentity) await checkIdentity(signal);
    let state;
    try { state = await json(["computer", "session", "show", thread], 12_000, false, signal); }
    catch (e) {
      if (["session_expired", "session_not_found", "thread_not_found"].includes(e.code)) return false;
      throw e;
    }
    if (state?.id === thread) {
      if (state.archived || ["expired", "failed", "cancelled", "canceled"].includes(state.status)) return false;
      if (state.status === "completed" && typeof state.incognito === "boolean" && typeof state.model === "string"
        && state.model && (!effort || typeof state.effort === "string" && state.effort)) {
        return state.incognito === true && state.model === model && (!effort || state.effort === effort);
      }
    }
    throw new CliError("无法确认原云端会话已完成，本次未发送。请稍后在原对话继续。", "resume_unconfirmed", 400);
  }

  // → { answer, threadId, reads, searched }. onText gets the answer as it grows.
  async function run({ text, files = [], model, effort, resume, signal, scope, beforeSend, onText, onPreview, onProgress, onStatus, onRead, log = {}, report = onRun }) {
    const refused = blocked();
    if (refused) throw refused;
    const queued = Date.now();
    await queue.acquire(scope, signal, limits, onStatus);
    const began = Date.now();
    let outcome = "error", detail, firstMs, accountCheckMs, stoppedBy;
    let dir, child, threadId, timer, idle, onAbort, linger, cut = false, finish;
    let ended, failure;
    let execMs, sessionMs, firstStepMs, turnEndMs, drainMs, idleMs, lastProgress, maxGapMs = 0;
    let reads = 0, readFailures = 0, searched = false;
    const markGap = () => {
      const now = performance.now();
      if (lastProgress != null) maxGapMs = Math.max(maxGapMs, Math.round(now - lastProgress));
      lastProgress = now;
    };
    try {
      if (closed) throw closing();
      if (signal?.aborted) throw disconnected();
      const paused = blocked();
      if (paused) throw paused;
      // A terminal can sign a profile into a different account while queued.
      // Check at admission, including on corrections, before writing any files.
      if (checkIdentity) {
        onStatus?.("account");
        try { await checkIdentity(signal); }
        finally { accountCheckMs = Date.now() - began; }
      }
      if (closed) throw closing();
      if (signal?.aborted) throw disconnected();
      const denied = blocked();
      if (denied) throw denied;
      beforeSend?.();
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pplx-cli-"));
      dirs.add(dir);
      const cwd = path.join(dir, "empty");
      fs.mkdirSync(cwd);
      const assetsDir = path.join(dir, "assets");
      fs.mkdirSync(assetsDir);
      // Generated files land in this folder at turn end and leave with the answer; nothing else may write here.
      // No --usage: with it the CLI holds the finished turn open for some 40 seconds, waiting for the bill.
      const deferTimeout = waitForFirstAnswer(effort);
      const args = ["computer", "exec", "--json", "--verbose=4", "--on-interaction", "fail", `--save-assets=${assetsDir}`];
      // The CLI counts --timeout from process startup. It cannot defer that
      // deadline, so enforce the post-answer budget locally for these turns.
      if (!deferTimeout) args.push("--timeout", `${Math.ceil(timeoutMs / 1000)}s`);
      if (resume) args.push("--resume", resume);
      else args.push("--device", "cloud", "--no-project", "--incognito", "--model", model, ...(effort ? ["--effort", effort] : []));
      for (const f of files) {
        const p = path.join(dir, f.name);
        fs.writeFileSync(p, f.buf ?? f.text, { mode: 0o600 });
        args.push("--attach", p);
      }
      child = start([...args, "-"], cwd);
      execMs = Date.now() - began;
      const halt = (e) => {
        if (failure) return;
        failure = e;
        if (!ended) markGap();
        clearTimeout(idle);
        onStatus?.("halting");
        void stop(child);
      };
      const armDeadline = () => {
        timer = setTimeout(() => halt(new CliError(
          `Perplexity ${deferTimeout ? "开始回答后" : ""}超过 ${Math.round(timeoutMs / 1000)} 秒没有完成，已停止。`,
          "timeout", 504)), deferTimeout ? timeoutMs : timeoutMs + 5000);
      };
      const progress = (stage) => {
        if (failure || ended) return;
        markGap();
        const limit = idleLimit(idleTimeoutMs, effort, firstMs == null);
        onStatus?.(stage, limit);
        if (idle && limit === idleMs) { idle.refresh(); return; }
        clearTimeout(idle);
        idleMs = limit;
        if (!limit) return;
        idle = setTimeout(() => halt(new CliError(
          `Perplexity 连续 ${Math.ceil(limit / 1000)} 秒没有返回新进展${firstMs == null ? "，尚未收到回答" : ""}。本轮已中断，未自动重发。`,
          "idle_timeout", 400)), limit);
      };
      child.finished = new Promise((resolve) => { finish = resolve; });
      child.cancel = () => halt(closing());
      onAbort = () => halt(disconnected());
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      progress(resume ? "resuming" : "starting");
      if (!deferTimeout) armDeadline();
      child.stdin.end(text);
      const answers = new Map(), assets = [];
      let failCode, started = false, assetBytes = 0;
      const seenSteps = new Set(), notes = new Map(), finishedReads = new Set();
      // The turn is over but the CLI stays: give saved files time to arrive, then go on without it.
      const wait = () => { clearTimeout(linger); linger = setTimeout(() => { cut = true; child.kill("SIGKILL"); }, lingerMs); };
      child.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of child.lines) {
        if (!line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (!e || typeof e !== "object") continue;
        if (e.type === "session.started" && !started) {
          started = true;
          threadId = e.thread_id;
          sessionMs = Date.now() - began;
          progress("cloud");
        }
        if (failure) {
          if (["turn.cancelled", "turn.completed", "turn.failed"].includes(e.type)) ended = e.type;
          continue;
        }
        if ((e.item || e.tool_name) && !started) {
          halt(new CliError("安全停止：会话没有说明在哪里运行。插件只允许云端运行。", "device_execution_blocked"));
          continue;
        }
        const bad = judge(e, { guardCloudTools, resumed: Boolean(resume), assetsDir });
        if (bad) {
          stoppedBy ??= stepName(e);
          const error = new CliError(bad.kind === "device" ? `安全停止：${bad.why}。插件只允许云端运行。` : `${bad.why}，已停止；没有采用它的结果。`, bad.kind === "device" ? "device_execution_blocked" : "cloud_tool_used");
          // Only for a read-only stop check. A device switch never makes
          // the thread resumable, even after cancellation.
          if (bad.switchRequested && started && !guardCloudTools && validThread(threadId)
            && (!resume || threadId === resume)) error.switchThread = threadId;
          halt(error);
          continue;
        }
        const item = e.item;
        // Transport heartbeats, repeated snapshots and empty output are not
        // progress. A long read or a growing buffered response really is.
        if (item && ["step", "note", "update"].includes(item.kind) && ["item.started", "item.updated", "item.completed"].includes(e.type)) {
          const step = item.kind === "step";
          const token = step && JSON.stringify([e.type, item.id, item.tool_name, item.status, item.title]);
          // Only compare note content locally; it never goes to the stream or log.
          const note = step ? [e.detail, item.detail, item.details].flat().filter((d) => d?.kind === "note").map((d) => d.text).join("")
            : item.text ?? item.markdown;
          const noteKey = `${item.kind}:${item.id ?? ""}`;
          const changed = typeof note === "string" && note.trim() && note !== notes.get(noteKey);
          if (changed) notes.set(noteKey, note);
          if (changed || (step && !seenSteps.has(token))) {
            if (step) seenSteps.add(token);
            firstStepMs ??= Date.now() - began;
            progress(item.tool_name === "read" ? "reading" : "working");
          }
        }
        if (onProgress && item?.kind === "step" && item.tool_name === "read" && e.type === "item.started") {
          onProgress();
          onProgress = undefined;
        }
        if (e.type === "item.completed" && item?.kind === "step") {
          if (item.tool_name === "read" && !finishedReads.has(item.id)) {
            if (item.id != null) finishedReads.add(item.id);
            if (item.status === "completed") { reads++; onRead?.(reads); }
            else if (item.status === "failed" || item.status === "error") readFailures++;
          }
          if (item.tool_name === "grep") searched = true;
        }
        if (item?.kind === "answer_markdown") {
          const markdown = String(item.markdown ?? "");
          const previous = answers.get(item.id);
          if (markdown.trim() && markdown !== previous) {
            if (firstMs == null) {
              firstMs = Date.now() - began;
              if (deferTimeout && !ended) armDeadline();
            }
            progress("answer");
          }
          answers.set(item.id, markdown);
          // A buffered stream can acknowledge real progress without exposing a
          // partial tool call or unverified answer. Clean only text we will emit.
          if (onProgress && markdown && e.type === "item.updated") {
            onProgress();
            onProgress = undefined;
          }
          // Optional client tools: release only a confirmed prose prefix of
          // the first item. Once markup starts, stop scanning growing JSON.
          if (onPreview && answers.size === 1 && previous && markdown !== previous && markdown.startsWith(previous)) {
            const end = previous.search(/[<`\0]/);
            const prose = end < 0 ? previous : previous.slice(0, end);
            if (prose) onPreview(clean(settled(prose)));
            if (end >= 0) onPreview = undefined;
          }
          onText?.([...answers].map(([id, text]) => clean(id === item.id && e.type !== "item.completed" ? settled(markdown) : text)).join("\n\n"));
        }
        if (e.type === "turn.completed") ended = "completed";
        if (e.type === "turn.cancelled") ended = "cancelled";
        if (e.type === "turn.failed") {
          ended = "failed";
          failCode ??= e.error?.code ?? e.code ?? (e.status === "exhausted" ? "credits_exhausted" : "turn_failed");
          limits.observe(failCode, e);
        }
        if (ended && !linger) {
          markGap();
          turnEndMs = Date.now() - began;
          clearTimeout(idle);
          onStatus?.("finishing");
          wait();
        }
        if (e.type === "error") {
          const reason = e.code ?? e.error?.code;
          limits.observe(reason, e);
          if (!failCode || failCode === "turn_failed") failCode = reason ?? failCode ?? "cli_failed";
          detail ??= typeof e.error === "string" ? e.error : e.error?.message;
        }
        if (e.type === "assets.saved") {
          for (const f of e.files ?? []) {
            if (!f?.saved || typeof f.name !== "string" || /[\/\\]/.test(f.name)) continue;
            try {
              const file = path.join(assetsDir, f.name);
              const info = fs.lstatSync(file);
              if (!info.isFile() || !info.size) continue;
              // The CLI has already saved the file. Check the actual disk size
              // before reading it, including earlier assets from other events.
              if (info.size > ASSET_BYTES || assetBytes + info.size > ASSET_TOTAL) {
                assets.push({ name: f.name, skippedBytes: info.size });
                continue;
              }
              const buf = fs.readFileSync(file);
              if (buf.length) { assetBytes += buf.length; assets.push({ name: f.name, buf }); }
            } catch { /* never passed on */ }
          }
        }
      }
      const { failed, code } = await child.gone;
      if (turnEndMs != null) drainMs = Date.now() - began - turnEndMs;
      if (failure) throw failure;
      if (failed) throw missing();
      if (code === 124) throw new CliError("Perplexity 运行超时。", "timeout", 504);
      if (ended === "cancelled") throw new CliError("云端已取消本轮，可在原会话继续。", "turn_cancelled", 400);
      if (failCode || (code !== 0 && !cut) || ended !== "completed") throw limits.blocked() ?? cliError(failCode ?? "turn_incomplete", detail);
      outcome = "ok";
      // The caller separates executable arguments and structured JSON before
      // cleaning citations. Never rewrite a URL embedded in source code.
      return { answer: [...answers.values()].join("\n\n").trim(), threadId, assets, reads, searched };
    } catch (e) {
      outcome = e.code ?? "error";
      e.sent = Boolean(child?.pid); // the cloud may have seen this turn, unless the CLI never started
      // A locally blocked cloud command can cancel a resumed turn too. This
      // flag only permits a later read-only cancellation check, never a send.
      const interrupted = failure?.code === "cloud_tool_used"
        || ["client_closed", "idle_timeout", "timeout", "turn_cancelled"].includes(outcome);
      if (interrupted && validThread(resume) && threadId === resume
        && (!ended || ended === "turn.cancelled" || ended === "cancelled")) e.interrupted = true;
      throw e;
    } finally {
      clearTimeout(timer); clearTimeout(linger); clearTimeout(idle);
      signal?.removeEventListener("abort", onAbort);
      // Never infer "last" from a shared folder. Wait for the stop request before any retry.
      let remoteStop;
      if (!ended && (failure || outcome === "timeout") && validThread(threadId)) {
        try {
          const reply = await json(["computer", "session", "stop", threadId, "-y"], 10_000, true);
          remoteStop = !reply || reply.ok === false || reply.stopped === false ? "unconfirmed" : "requested";
        }
        catch { remoteStop = "unconfirmed"; }
      }
      if (!ended && failure?.code === "cloud_tool_used" && remoteStop !== "requested") {
        failure.code = "stop_unconfirmed";
        failure.message = "云端使用了未允许的工具，无法确认停止请求是否成功。请先核实会话状态，已取消自动纠错。";
      }
      if (failure?.code === "idle_timeout") {
        failure.message += ended === "turn.cancelled" ? "可在原会话继续。"
          : remoteStop === "requested" ? "已请求云端停止。可在原会话继续，续接前会核对状态。"
          : "未确认云端已停止，请先核实会话状态。";
      }
      if (stopOnCredits && !closed && child?.pid && (outcome === "ok" || !limits.blocked())) void checkCredits(threadId).finally(() => queue.release(limits));
      else queue.release(limits);
      report({ at: new Date().toISOString(), model, resumed: Boolean(resume), files: files.length, queueMs: began - queued, accountCheckMs,
        execMs, sessionMs, firstStepMs, firstMs, turnEndMs, drainMs, maxGapMs, idleMs,
        ms: Date.now() - began, outcome, remoteStop, ...(stoppedBy ? { stoppedBy } : {}),
        ...(log.contextPages ? { reads, readFailures, searched } : {}), ...log });
      // a folder that can't be deleted is no reason to lose the answer; it is tried again at exit
      if (dir) try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: windows ? 3 : 0, retryDelay: 50 }); dirs.delete(dir); } catch { /* later */ }
      finish?.();
    }
  }

  const sweep = () => {
    for (const d of dirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); dirs.delete(d); }
      catch { /* a Windows process may still be releasing its working directory */ }
    }
  };
  const onExit = () => {
    for (const c of children) c.kill("SIGTERM");
    sweep();
    // TerminateProcess is asynchronous. On exit timers won't run, and rmSync's
    // built-in retries can return EPERM immediately for a locked child folder.
    if (windows && dirs.size) {
      const latch = new Int32Array(new SharedArrayBuffer(4));
      for (const ms of [25, 75, 150]) {
        Atomics.wait(latch, 0, 0, ms);
        sweep();
        if (!dirs.size) break;
      }
    }
  };
  if (!exits.size) process.once("exit", onProcessExit);
  exits.add(onExit);
  return {
    json, login, run, cancelled, resumable, blocked, signedIn: limits.signedIn,
    get running() { return children.size; },
    async dispose() {
      closed = true;
      shutdown.abort();
      if (!sharedQueue) queue.close();
      cancelDelay?.();
      await Promise.all([...children].map((c) => {
        if (c.stopping) return c.gone;
        if (!c.cancel) return stop(c);
        c.cancel();
        return c.finished;
      }));
      sweep();
      exits.delete(onExit);
      if (!exits.size) process.off("exit", onProcessExit);
    },
  };
}
