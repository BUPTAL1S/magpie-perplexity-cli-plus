// Starts the official Perplexity CLI, always in Perplexity's cloud, and follows its NDJSON events.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { judge } from "./guard.mjs";

const PASS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

export class CliError extends Error {
  constructor(message, code, status = 502) { super(message); this.code = code; this.status = status; }
}

const DOCS = "https://github.com/perplexityai/perplexity";
const LOGIN = "perplexity login --account-only";
const KNOWN = {
  sign_in_required: [401, `Perplexity CLI is not signed in. In a terminal run: ${LOGIN} (use the same PPLX_HOME if you set one), then retry. / Perplexity CLI 未登录。请在终端运行：${LOGIN}（设置过 PPLX_HOME 的话要用同一个），然后重试。`],
  credentials_rejected: [401, `The Perplexity CLI sign-in is no longer valid. Run: ${LOGIN} / Perplexity CLI 登录已失效，请重新运行：${LOGIN}`],
  not_enabled: [403, "This account has no Perplexity CLI access. / 这个账号没有开通 Perplexity CLI。"],
  rate_limited: [429, "Perplexity is rate limiting; retry later. / Perplexity 限流，请稍后再试。"],
  auth_unavailable: [503, "Perplexity sign-in is temporarily unavailable. / Perplexity 登录服务暂时不可用。"],
  service_unavailable: [503, "Perplexity is temporarily unavailable. / Perplexity 服务暂时不可用。"],
  update_required: [502, "The Perplexity CLI is too old. Run: perplexity update / Perplexity CLI 版本过旧，请运行 perplexity update。"],
  credits_exhausted: [402, "Out of credits or over a spending limit. This plugin never buys credits. / 额度已用完或达到消费上限。插件不会购买或充值。"],
  interaction_required: [502, "The cloud session asked for approval or input and was stopped. / 云端会话要求授权或输入，已停止。"],
};
export const missing = (bin) => new CliError(`Perplexity CLI not found${bin ? ` at ${bin}` : ""}. Install it with the official installer (${DOCS}), then run: ${LOGIN}. If it is elsewhere, set MAGPIE_PERPLEXITY_CLI_BIN or the plugin option "bin". / 没有找到 Perplexity CLI。请按官方说明安装（${DOCS}），再运行：${LOGIN}。装在别处时，设置环境变量 MAGPIE_PERPLEXITY_CLI_BIN 或插件选项 bin。`, "cli_missing", 503);

// Where the CLI is: a given path, then PATH, then the official installer's folders.
export function locate(given, env = process.env) {
  const set = given ?? env.MAGPIE_PERPLEXITY_CLI_BIN;
  if (set) return set.replace(/^~(?=\/)/, os.homedir());
  const dirs = [...(env.PATH ?? "").split(path.delimiter), env.PERPLEXITY_BIN_DIR, path.join(os.homedir(), ".local", "bin")];
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, "perplexity");
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return null;
}
// `detail` is the CLI's own error text (never the prompt or the answer), cut short and with paths removed.
export const cliError = (code, detail = "") => {
  const said = String(detail).replace(/(~|\/)[^\s，。：）]*\/[^\s，。：）]*/g, "<path>").slice(0, 200);
  return new CliError(KNOWN[code]?.[1] ?? `Perplexity CLI failed / 运行失败 (${/^[a-z_]{1,40}$/.test(code ?? "") ? code : "unknown"})${said ? `: ${said}` : ""}`, code ?? "cli_failed", KNOWN[code]?.[0] ?? 502);
};

export function createCli({ bin, home, maxConcurrent = 2, queueMs = 120_000, timeoutMs = 600_000, configFile }) {
  const children = new Set();
  const waiting = [];
  let active = 0, closed = false;

  const env = () => ({
    ...Object.fromEntries(PASS.filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
    ...(home ? { PPLX_HOME: home } : {}),
    ...(configFile ? { PERPLEXITY_CLI_CONFIG: configFile } : {}),
    PERPLEXITY_CLI_DISABLE: "update-check,browser,projects,automations",
    NO_COLOR: "1",
  });
  const start = (args, cwd) => {
    if (closed) throw new CliError("The plugin is shutting down. / 插件正在关闭。", "shutting_down", 503);
    const file = locate(bin); // looked up each time, so installing the CLI needs no reload
    if (!file) throw missing();
    const child = spawn(file, args, { cwd, env: env(), stdio: ["pipe", "pipe", "ignore"], shell: false });
    children.add(child);
    child.gone = new Promise((done) => {
      child.once("error", () => { children.delete(child); done({ failed: true }); });
      child.once("close", (code) => { children.delete(child); done({ code }); });
    });
    child.stdin.on("error", () => {});
    return child;
  };
  // SIGINT makes the CLI ask the server to stop the turn; the rest is for one that hangs.
  const stop = async (child) => {
    if (!children.has(child)) return;
    child.kill("SIGINT");
    const term = setTimeout(() => child.kill("SIGTERM"), 4000), kill = setTimeout(() => child.kill("SIGKILL"), 7000);
    await child.gone;
    clearTimeout(term); clearTimeout(kill);
  };

  async function json(args, ms = 20_000) {
    const child = start([...args, "--json"], os.tmpdir());
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    const { failed } = await child.gone;
    clearTimeout(timer);
    if (failed) throw missing(locate(bin));
    let value;
    try { value = JSON.parse(out); } catch { throw new CliError("The Perplexity CLI returned nothing readable. / Perplexity CLI 没有返回可读结果。", "cli_unreadable"); }
    if (value?.error) throw cliError(value.code);
    return value;
  }

  function slot(signal) {
    if (active < maxConcurrent) { active++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const leave = (e) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); const i = waiting.indexOf(go); if (i >= 0) waiting.splice(i, 1); e ? reject(e) : resolve(); };
      const go = () => leave();
      const onAbort = () => leave(new CliError("The client disconnected. / 客户端已断开。", "client_closed", 499));
      const timer = setTimeout(() => leave(new CliError(`Too many requests at once (limit ${maxConcurrent}). / 并发已满，排队超时。`, "busy", 429)), queueMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(go);
    });
  }
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

  // → { answer, threadId, unread }. onText gets the answer as it grows.
  async function run({ text, files = [], model, effort, resume, names = files.map((f) => f.name), signal, onText }) {
    if (signal?.aborted) throw new CliError("The client disconnected. / 客户端已断开。", "client_closed", 499);
    await slot(signal);
    let dir, child, threadId, stopped = false, timer, onAbort;
    let ended;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pplx-cli-"));
      const cwd = path.join(dir, "empty");
      fs.mkdirSync(cwd);
      const args = ["computer", "exec", "--json", "--verbose=4", "--on-interaction", "fail", "--no-save-assets", "--timeout", `${Math.ceil(timeoutMs / 1000)}s`];
      if (resume) args.push("--resume", resume);
      else args.push("--device", "cloud", "--no-project", "--incognito", "--model", model, ...(effort ? ["--effort", effort] : []));
      for (const f of files) {
        const p = path.join(dir, f.name);
        fs.writeFileSync(p, f.text, { mode: 0o600 });
        args.push("--attach", p);
      }
      child = start([...args, "-"], cwd);
      let failure;
      const halt = (e) => { if (failure) return; failure = e; void stop(child); };
      onAbort = () => halt(new CliError("The client disconnected. / 客户端已断开。", "client_closed", 499));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      timer = setTimeout(() => halt(new CliError(`No answer within ${Math.round(timeoutMs / 1000)} s; stopped. / Perplexity 超时，已停止。`, "timeout", 504)), timeoutMs + 5000);
      child.stdin.end(text);
      const answers = new Map(), seen = new Set();
      const marks = files.flatMap((f) => f.marks);
      let failCode, detail;
      for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (failure || !line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "session.started") threadId = e.thread_id;
        const bad = judge(e, { names, resumed: Boolean(resume) });
        if (bad) {
          halt(new CliError(bad.kind === "device" ? `Stopped for safety: ${bad.why}. Only cloud sessions are allowed. / 安全停止，插件只允许云端运行。` : `Stopped: ${bad.why}. Its output was discarded. / 云端自行使用了工具，已停止并丢弃结果。`, bad.kind === "device" ? "device_execution_blocked" : "cloud_tool_used"));
          continue;
        }
        const item = e.item;
        if (item?.kind === "answer_markdown") {
          answers.set(item.id, item.markdown ?? "");
          // nothing is passed on until every part of the attachment has been seen read
          if (marks.every((m) => seen.has(m))) onText?.([...answers.values()].join("\n\n"));
        } else if (item?.kind === "step") {
          for (const d of item.detail ?? []) if (d.kind === "output") for (const m of marks) if (String(d.text).includes(m)) seen.add(m);
        }
        if (e.type === "turn.completed") ended = "completed";
        if (e.type === "turn.cancelled") ended = "cancelled";
        if (e.type === "turn.failed") { ended = "failed"; failCode ??= e.error?.code ?? (e.status === "exhausted" ? "credits_exhausted" : "turn_failed"); }
        if (e.type === "error") { failCode ??= e.code; detail ??= typeof e.error === "string" ? e.error : e.error?.message; }
      }
      const { failed, code } = await child.gone;
      if (failure) { stopped = true; throw failure; }
      if (failed) throw missing(locate(bin));
      if (code === 124) throw new CliError("No answer in time; stopped. / Perplexity 超时，已停止。", "timeout", 504);
      if (failCode || code !== 0 || ended !== "completed") throw cliError(failCode ?? "turn_incomplete", detail);
      return { answer: [...answers.values()].join("\n\n").trim(), threadId, unread: marks.filter((m) => !seen.has(m)) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // no confirmed end: ask the server once more, by session ID
      if (stopped && threadId && !ended && !closed) json(["computer", "session", "stop", threadId, "-y"], 15_000).catch(() => {});
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      release();
    }
  }

  const onExit = () => { for (const c of children) c.kill("SIGTERM"); };
  process.once("exit", onExit);
  return {
    json, run,
    get running() { return children.size; },
    async dispose() {
      closed = true;
      process.off("exit", onExit);
      await Promise.all([...children].map(stop));
    },
  };
}
