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

const KNOWN = {
  sign_in_required: [401, "Perplexity CLI 未登录，请在终端运行 perplexity login --account-only。"],
  credentials_rejected: [401, "Perplexity CLI 登录已失效，请重新登录。"],
  not_enabled: [403, "这个账号没有开通 Perplexity CLI。"],
  rate_limited: [429, "Perplexity 限流，请稍后再试。"],
  auth_unavailable: [503, "Perplexity 登录服务暂时不可用。"],
  service_unavailable: [503, "Perplexity 服务暂时不可用。"],
  update_required: [502, "Perplexity CLI 版本过旧，请运行 perplexity update。"],
  credits_exhausted: [402, "Perplexity 额度已用完或达到消费上限。插件不会购买或充值。"],
  interaction_required: [502, "云端会话要求授权或输入，已停止。"],
};
// `detail` is the CLI's own error text (never the prompt or the answer), cut short and with paths removed.
export const cliError = (code, detail = "") => {
  const said = String(detail).replace(/(~|\/)[^\s，。：）]*\/[^\s，。：）]*/g, "<path>").slice(0, 200);
  const error = new CliError(KNOWN[code]?.[1] ?? `Perplexity CLI 运行失败（${/^[a-z_]{1,40}$/.test(code ?? "") ? code : "unknown"}）。${said}`, code ?? "cli_failed", KNOWN[code]?.[0] ?? 502);
  if (said) error.detail = said;
  return error;
};

// The cloud sometimes ends a citation or a claim in its own internal scheme, which no client can open.
const clean = (s) => s
  .replace(/\[([^\]\n]*)\]\(pplx:\/\/[^)\s]*\)/g, "$1")
  .replace(/pplx:\/\/\S+/g, "");

export function createCli({ bin, home, maxConcurrent = 2, queueMs = 120_000, timeoutMs = 600_000, configFile, onRun = () => {} }) {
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
    if (closed) throw new CliError("插件正在关闭。", "shutting_down", 503);
    const child = spawn(bin, args, { cwd, env: env(), stdio: ["pipe", "pipe", "ignore"], shell: false });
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
    if (failed) throw new CliError(`找不到或无法启动 Perplexity CLI：${bin}`, "cli_missing", 503);
    let value;
    try { value = JSON.parse(out); } catch { throw new CliError("Perplexity CLI 没有返回可读结果。", "cli_unreadable"); }
    if (value?.error) throw cliError(value.code);
    return value;
  }

  function slot(signal) {
    if (active < maxConcurrent) { active++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const leave = (e) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); const i = waiting.indexOf(go); if (i >= 0) waiting.splice(i, 1); e ? reject(e) : resolve(); };
      const go = () => leave();
      const onAbort = () => leave(new CliError("客户端已断开。", "client_closed", 499));
      const timer = setTimeout(() => leave(new CliError(`并发已满（上限 ${maxConcurrent}），排队超时。`, "busy", 429)), queueMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(go);
    });
  }
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

  // → { answer, threadId, unread }. onText gets the answer as it grows.
  async function run({ text, files = [], model, effort, resume, names = files.map((f) => f.name), signal, onText, log = {} }) {
    if (signal?.aborted) throw new CliError("客户端已断开。", "client_closed", 499);
    await slot(signal);
    const began = Date.now();
    let outcome = "error", detail, firstMs;
    let dir, child, threadId, stopped = false, timer, onAbort;
    let ended;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pplx-cli-"));
      const cwd = path.join(dir, "empty");
      fs.mkdirSync(cwd);
      const assetsDir = path.join(dir, "assets");
      fs.mkdirSync(assetsDir);
      // Generated files land in this folder at turn end and leave with the answer; nothing else may write here.
      const args = ["computer", "exec", "--json", "--usage", "--verbose=4", "--on-interaction", "fail", `--save-assets=${assetsDir}`, "--timeout", `${Math.ceil(timeoutMs / 1000)}s`];
      if (resume) args.push("--resume", resume);
      else args.push("--device", "cloud", "--no-project", "--incognito", "--model", model, ...(effort ? ["--effort", effort] : []));
      for (const f of files) {
        const p = path.join(dir, f.name);
        fs.writeFileSync(p, f.buf ?? f.text, { mode: 0o600 });
        args.push("--attach", p);
      }
      child = start([...args, "-"], cwd);
      let failure;
      const halt = (e) => { if (failure) return; failure = e; void stop(child); };
      onAbort = () => halt(new CliError("客户端已断开。", "client_closed", 499));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      timer = setTimeout(() => halt(new CliError(`Perplexity 超过 ${Math.round(timeoutMs / 1000)} 秒没有完成，已停止。`, "timeout", 504)), timeoutMs + 5000);
      child.stdin.end(text);
      const answers = new Map(), assets = [];
      let usage;
      let failCode;
      for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (failure || !line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "session.started") threadId = e.thread_id;
        const bad = judge(e, { names, resumed: Boolean(resume), assetsDir });
        if (bad) {
          halt(new CliError(bad.kind === "device" ? `安全停止：${bad.why}。插件只允许云端运行。` : `${bad.why}，已停止；没有采用它的结果。`, bad.kind === "device" ? "device_execution_blocked" : "cloud_tool_used"));
          continue;
        }
        const item = e.item;
        if (item?.kind === "answer_markdown") {
          answers.set(item.id, clean(item.markdown ?? ""));
          firstMs ??= Date.now() - began;
          onText?.([...answers.values()].join("\n\n"));
        }
        if (e.type === "turn.completed") ended = "completed";
        if (e.type === "turn.cancelled") ended = "cancelled";
        if (e.type === "turn.failed") { ended = "failed"; failCode ??= e.error?.code ?? (e.status === "exhausted" ? "credits_exhausted" : "turn_failed"); }
        if (e.type === "error") { failCode ??= e.code; detail ??= typeof e.error === "string" ? e.error : e.error?.message; }
        if (e.type === "turn.usage") usage = { credits: e.credits, turnCredits: e.turn_credits, estimated: e.estimated !== false, reads: e.reads };
        if (e.type === "assets.saved") {
          for (const f of e.files ?? []) {
            if (!f?.saved || typeof f.name !== "string" || /[\/\\]/.test(f.name)) continue;
            try {
              const buf = fs.readFileSync(path.join(assetsDir, f.name));
              if (buf.length) assets.push({ name: f.name, buf });
            } catch { /* never passed on */ }
          }
        }
      }
      const { failed, code } = await child.gone;
      if (failure) { stopped = true; throw failure; }
      if (failed) throw new CliError(`找不到或无法启动 Perplexity CLI：${bin}`, "cli_missing", 503);
      if (code === 124) throw new CliError("Perplexity 运行超时，已停止。", "timeout", 504);
      if (failCode || code !== 0 || ended !== "completed") throw cliError(failCode ?? "turn_incomplete", detail);
      outcome = "ok";
      return { answer: [...answers.values()].join("\n\n").trim(), threadId, assets, usage };
    } catch (e) {
      outcome = e.code ?? "error";
      detail = e.detail;
      throw e;
    } finally {
      onRun({ at: new Date().toISOString(), model, resumed: Boolean(resume), files: files.length, ms: Date.now() - began, firstMs, outcome, ...(detail && outcome !== "ok" ? { detail } : {}), ...log });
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
