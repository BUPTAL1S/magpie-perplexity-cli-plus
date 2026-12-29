import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createChat } from "./chat.mjs";
import { createMediaCache } from "./media.mjs";
import { CliError, createCli, createQueue, requestLimits } from "./cli.mjs";
import { cacheDir, resolveBin } from "./platform.mjs";
import { checkAccount, createSignIns, emailOf, identity, ours, profilePath } from "./profiles.mjs";
import { createSessions } from "./sessions.mjs";
import { desktopLookup } from "./desktop.mjs";
import { readCatalog, standardModels } from "./speeds.mjs";

const ID = "perplexity-cli", NAME = "Perplexity CLI Plus (unofficial)", BASE = "https://perplexity-cli.invalid", SDK = "@ai-sdk/openai-compatible";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SESSION_HEADER = "x-perplexity-cli-session";
const digest = (s) => createHash("sha256").update(s).digest("hex");
const integer = (value, fallback, min, max) => Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;

// Magpie needs a finite planning estimate. This is independent of an
// optional local character limit, including on incremental turns.
const DEFAULT_CONTEXT = 1_000_000;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

function entry(m, maxChars) {
  return {
    id: m.id, providerID: ID, name: m.name, description: `${m.description} (Perplexity CLI, cloud)`,
    api: { id: m.id, url: `${BASE}/v1`, npm: SDK }, status: "active", headers: {}, options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars / 2)) : DEFAULT_CONTEXT, output: 32_000 },
    reasoning: m.efforts.length > 0, attachment: true, tool_call: true, modalities: { input: ["text", "image", "audio", "video", "file"], output: ["text"] },
    variants: Object.fromEntries(m.efforts.map((e) => [e, {}])),
    fast: Boolean(m.targets?.priority), serviceTiers: Object.keys(m.targets ?? {}),
    capabilities: { temperature: false, reasoning: m.efforts.length > 0, attachment: true, toolcall: true, interleaved: false,
      input: { text: true, image: true, audio: true, video: true, pdf: true }, output: { text: true, image: false, audio: false, video: false, pdf: false } },
  };
}

function catalog(cli, checkIdentity, cacheFile, showSpeedModels) {
  let list, listAt = 0, asking, fallback = false;
  const cached = () => {
    const v = cacheFile && readJson(cacheFile);
    return Array.isArray(v) && v.length && v.every((m) => typeof m?.id === "string" && Array.isArray(m.efforts)) ? standardModels(v) : null;
  };
  async function models(maxAge = 30 * 60_000) {
    if (asking) return asking;
    if (list && Date.now() - listAt < maxAge) return list;
    asking = checkIdentity().then(() => cli.json(["computer", "models", "--efforts"])).then((v) => {
      const got = readCatalog(v.models, showSpeedModels);
      if (!got.length) throw new CliError("The CLI returned no models. / CLI 没有返回模型。", "no_models");
      list = got; listAt = Date.now(); fallback = false;
      if (cacheFile) {
        try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(cacheFile, JSON.stringify(standardModels(got)), { mode: 0o600 }); } catch { /* only a cache */ }
      }
      return got;
    }).catch((e) => {
      const old = list ? standardModels(list) : cached();
      if ([401, 402, 403, 429].includes(e.status) || ["no_models", "shutting_down"].includes(e.code)) {
        list = undefined;
        throw e;
      }
      if (!old) throw e;
      list = old; listAt = Date.now() - 29 * 60_000; fallback = true;
      return old;
    }).finally(() => { asking = undefined; });
    return asking;
  }
  // For a chat turn: the last known list at once. Asking the CLI takes 2-3 seconds, so an old list is renewed in the background.
  models.quick = () => {
    const old = list ?? cached();
    if (old) models().catch(() => {});
    return old;
  };
  models.fallback = () => fallback;
  // An explicit refresh or re-login can change entitlements while a turn is
  // queued. Never substitute a different target for a prepared prompt.
  models.checkSpeed = (baseId, tier, target) => {
    if (list?.find((m) => m.id === baseId)?.targets?.[tier] !== target) {
      throw new CliError("等待时速度档位已失效或发生变化。请刷新模型后重新选择。", "unsupported_service_tier", 400);
    }
  };
  models.invalidate = () => { list = undefined; listAt = 0; };
  models.drain = () => asking?.catch(() => {});
  return models;
}

export default async function PerplexityCliPlugin(input = {}, options = {}) {
  const own = { ...input?.magpie?.options, ...options };
  const maxCharsOf = () => integer(own.contextChars, Infinity, 1, Number.MAX_SAFE_INTEGER);
  const cacheFile = own.modelCache ?? path.join(cacheDir, "models.json");
  const sessionStore = own.sessionStore ?? path.join(cacheDir, "sessions.store");
  const sessionHours = integer(own.sessionHours, 24, 1, 24);
  const mediaCache = createMediaCache(integer(own.mediaCacheMB, 32, 0, 256) * 1024 * 1024);
  const loopLimit = own.loopLimit === 0 ? 0 : integer(own.loopLimit, 4, 3, 100);
  const loopTools = Array.isArray(own.loopTools) && own.loopTools.every((n) => typeof n === "string") ? own.loopTools : undefined;
  const onRun = own.runLog ? (r) => {
    try {
      if (fs.existsSync(own.runLog) && fs.statSync(own.runLog).size > 1_000_000) fs.renameSync(own.runLog, `${own.runLog}.old`);
      fs.mkdirSync(path.dirname(own.runLog), { recursive: true, mode: 0o700 });
      fs.appendFileSync(own.runLog, `${JSON.stringify(r)}\n`, { mode: 0o600 });
    } catch { /* logging never breaks a run */ }
  } : undefined;

  const defaultHome = own.pplxHome ?? process.env.PPLX_HOME;
  const cliOptions = { bin: resolveBin(own.bin), binArgs: own.binArgs, configFile: path.join(HERE, "cli-config.toml") };
  const sharedQueue = createQueue({
    limit: own.maxConcurrent, serialAccounts: own.stopOnCredits === true,
    queueMs: integer(own.queueMs, undefined, 1, 2_147_483_647), maxQueued: integer(own.maxQueued, undefined, 0, 1000),
  });
  const profiles = new Map(), accounts = new Map();
  let defaultSessions, closed = false;
  const signIns = createSignIns({
    cliOptions, defaultHome, root: own.profilesDir,
    accepted(email) {
      accounts.get(email)?.signedIn();
      for (const p of profiles.values()) if (p.email === email) p.models.invalidate();
    },
  });

  function runtime(auth) {
    if (closed) throw new CliError("插件正在关闭。", "shutting_down", 503);
    const email = identity(auth);
    const extra = Object.hasOwn(auth, "profileHome");
    const home = extra ? profilePath(auth.profileHome) : defaultHome;
    const key = digest(JSON.stringify([email, home, extra]));
    if (profiles.has(key)) return profiles.get(key);
    // Rebinding the same email to a different profile must not reset credit
    // protection or the rate-limit deadline. Its cloud sessions stay separate.
    const limits = accounts.get(email) ?? requestLimits();
    accounts.set(email, limits);
    const checkIdentity = (signal) => checkAccount(cli, email, signal);
    const cli = createCli({ ...cliOptions, home, sharedQueue, checkIdentity, limits,
      guardCloudTools: own.guardCloudTools === true,
      timeoutMs: own.timeoutMs ?? 600_000, lingerMs: own.lingerMs,
      idleTimeoutMs: integer(own.idleTimeoutMs, undefined, 0, 2_147_483_647),
      stopOnCredits: own.stopOnCredits === true, chargeCheckMs: own.chargeCheckMs });
    const models = catalog(cli, checkIdentity, cacheFile && `${cacheFile}.${key}`, own.showSpeedModels === true);
    const state = { email, home, cli, models, checkIdentity,
      chat(body, signal, scope, identified, lookup, claudeLead) {
        // Preserve the default profile's v0.6 store and scope keys. Extra profiles
        // get their own files, including with user-specified cache paths.
        const sessions = extra ? createSessions({ storeFile: sessionStore && `${sessionStore}.${key}`, sessionHours })
          : (defaultSessions ??= createSessions({ storeFile: sessionStore, sessionHours }));
        state.chat = createChat({ cli, models, limitOf: maxCharsOf, blocked: cli.blocked, sessions,
          onRun, mediaCache, loopLimit, loopTools, recoverInterrupted: own.recoverInterrupted !== false,
          optimizeToolRounds: own.optimizeToolRounds !== false, compactToolResults: own.compactToolResults !== false,
          streamToolText: own.streamToolText !== false, progressMs: integer(own.progressMs, 15_000, 0, 2_147_483_647) });
        return state.chat(body, signal, scope, identified, lookup, claudeLead);
      },
    };
    profiles.set(key, state);
    return state;
  }

  const modelMap = async (_, { auth, refresh } = {}) => {
    if (!ours(auth)) return {};
    try {
      const { models } = runtime(auth);
      const map = Object.fromEntries((await models(refresh ? 0 : undefined)).map((m) => [m.id, entry(m, maxCharsOf())]));
      if (models.fallback()) map[Symbol.for("magpie.fellBack")] = true;
      return map;
    } catch (e) {
      if (e.status === 401) e.signIn = "expired";
      throw e;
    }
  };
  const fail = (status, message, type, code) => Response.json({ error: { message, type, code } }, { status });

  return {
    async config(config) {
      // A provider-wide fallback list could give another account the wrong models.
      config.provider ??= {};
      config.provider[ID] = { ...config.provider[ID], name: NAME, npm: SDK, api: `${BASE}/v1`, models: {}, searches: false };
    },
    provider: { id: ID, models: modelMap },
    // Magpie's session ID is supplied to this hook even when the forwarded
    // request has no x-magpie-session header. Only touch our own provider.
    "chat.headers"(input, output) {
      if (input.model?.providerID === ID && input.sessionID) {
        output.headers[SESSION_HEADER] = digest(input.sessionID);
      }
    },
    auth: {
      provider: ID,
      single: false,
      methods: signIns.methods,
      same(a, b) {
        const email = emailOf(a?.accountId);
        if (email && ours(a) && ours(b)) return email === emailOf(b.accountId);
      },
      async loader(getAuth) {
        if (!ours(await getAuth())) return {};
        return {
          baseURL: `${BASE}/v1`, apiKey: "",
          async fetch(url, init) {
            const auth = await getAuth();
            if (!ours(auth)) return fail(401, "Sign in to Perplexity CLI in Magpie first. / 请先在 Magpie 登录 Perplexity CLI。", "authentication_error");
            const req = new Request(url, init), route = new URL(req.url).pathname;
            let state;
            try {
              state = runtime(auth);
              if (req.method === "GET" && route === "/v1/models") return Response.json({ object: "list", data: (await state.models()).map((m) => ({
                id: m.id, object: "model", owned_by: ID, service_tiers: Object.keys(m.targets ?? {}),
              })) });
            } catch (e) { return fail(e.status ?? 500, e.message, e.status === 401 ? "authentication_error" : "upstream_error", e.code); }
            if (req.method !== "POST" || route !== "/v1/chat/completions") return fail(404, "Only Chat Completions is supported. / 仅支持 Chat Completions。", "invalid_request_error");
            let body;
            try { body = await req.json(); } catch { return fail(400, "The request is not valid JSON. / 请求不是有效的 JSON。", "invalid_request_error"); }
            // Magpie can give otherwise identical histories to independent projects and subagents.
            // Use its routing metadata locally only. Neither paths nor account names go to the CLI.
            const [session, dir, sub, parent] = ["session", "work-dir", "subagent", "parent-subagent"]
              .map((key) => req.headers.get(`x-magpie-${key}`));
            const origin = [req.headers.get(SESSION_HEADER), req.headers.get("x-magpie-caller-agent"), req.headers.get("x-magpie-caller-via")];
            const scopeFor = (id, hook, folder = dir) => {
              const scope = [auth.accountId, state.home, id, folder, sub, parent];
              if (origin.some(Boolean)) scope.push(hook, origin[1], origin[2]);
              return scope.some(Boolean) ? digest(JSON.stringify(scope)) : "";
            };
            // Only the local Claude lead, with matching native and hook IDs.
            // Rebuild the entire previous route even if Desktop committed a
            // new session ID during a move within the original Code project.
            const claudeLead = !!session && !sub && !parent
              && origin[1] === "claude" && !origin[2] && origin[0] === digest(session);
            const lookup = own.resumeDesktop !== false && claudeLead
              ? desktopLookup(session, dir, (id, folder) => scopeFor(id, digest(id), folder)) : undefined;
            return state.chat(body, init?.signal ?? req.signal, scopeFor(session, origin[0]), !!(origin[0] || session), lookup, claudeLead);
          },
        };
      },
      async usage(getAuth, _, { signal } = {}) {
        const auth = await getAuth();
        if (!ours(auth)) return { error: "Not signed in / 未登录", signIn: "kept" };
        try {
          const { cli, checkIdentity } = runtime(auth);
          const s = await checkIdentity(signal);
          const u = await cli.json(["computer", "usage"], 20_000, false, signal);
          const windows = [{ name: "Credits / 可用积分", aside: true,
            display: Number.isFinite(u.balance?.credits) ? u.balance.credits.toFixed(2) : "unavailable / 读不到" }];
          const used = u.included?.percent_used;
          if (Number.isFinite(used) && used >= 0) {
            const weekly = !u.included.kind || u.included.kind === "weekly";
            windows.push({ name: weekly ? "Weekly plan usage / 每周套餐用量" : "Plan usage / 套餐用量",
              used, display: `${used}%`, aside: own.routeByUsage === false,
              ...(weekly ? { span: 604800 } : {}), resetsAt: u.included.resets_at });
          }
          return { plan: s.capabilities?.plan?.tier, user: s.email, windows, signIn: "kept" };
        } catch (e) { return { error: e.message, signIn: e.status === 401 ? "expired" : "kept" }; }
      },
    },
    async dispose() {
      closed = true;
      sharedQueue.close();
      await Promise.all([signIns.dispose(), ...[...profiles.values()].map(async ({ cli, models }) => {
        await cli.dispose();
        await models.drain();
      })]);
      profiles.clear();
      accounts.clear();
      mediaCache.clear();
    },
  };
}
