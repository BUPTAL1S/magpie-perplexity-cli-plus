import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createChat } from "./chat.mjs";
import { CliError, cliError, createCli } from "./cli.mjs";

const ID = "perplexity-cli", NAME = "Perplexity CLI (unofficial)", BASE = "https://perplexity-cli.invalid", SDK = "@ai-sdk/openai-compatible";
const HERE = path.dirname(fileURLToPath(import.meta.url));

// Characters whose every part was seen read and whose planted codes came back right (README).
export const TESTED = { pplx_asi_opus_5_6: 4_500_000, pplx_asi_sonnet_5_6: 3_000_000 };
// Default advertised context is 1M tokens (2 chars/token); higher measured ceilings are opt-in via contextChars.
export const DEFAULT_CHARS = 2_000_000;
export const limitOf = (id) => DEFAULT_CHARS;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

function entry(m, maxChars = limitOf(m.id)) {
  return {
    id: m.id, providerID: ID, name: m.name, description: `${m.description} (Perplexity CLI, cloud)`,
    api: { id: m.id, url: `${BASE}/v1`, npm: SDK }, status: "active", headers: {}, options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // two characters a token, for clients' planning; the real check counts characters
    limit: { context: Math.floor(maxChars / 2), output: 32_000 },
    reasoning: m.efforts.length > 0, attachment: true, tool_call: true, modalities: { input: ["text", "image", "audio", "video", "file"], output: ["text"] },
    variants: Object.fromEntries(m.efforts.map((e) => [e, {}])),
    capabilities: { temperature: false, reasoning: m.efforts.length > 0, attachment: true, toolcall: true, interleaved: false,
      input: { text: true, image: true, audio: true, video: true, pdf: true }, output: { text: true, image: false, audio: false, video: false, pdf: false } },
  };
}

export default async function PerplexityCliPlugin(input = {}, options = {}) {
  const own = { ...input?.magpie?.options, ...options };
  const maxCharsOf = (id) => own.contextChars ?? limitOf(id);
  const cacheFile = own.modelCache ?? path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "magpie-perplexity-cli", "models.json");
  // runLog is off by default; setting it writes one JSON line a run, without message contents.
  const onRun = own.runLog ? (r) => {
    try {
      if (fs.existsSync(own.runLog) && fs.statSync(own.runLog).size > 1_000_000) fs.renameSync(own.runLog, `${own.runLog}.old`);
      fs.appendFileSync(own.runLog, `${JSON.stringify(r)}\n`, { mode: 0o600 });
    } catch { /* logging never breaks a run */ }
  } : undefined;
  const cli = createCli({
    bin: own.bin ?? path.join(os.homedir(), ".local/bin/perplexity"), home: own.pplxHome ?? process.env.PPLX_HOME, // unset: the CLI's own default, ~/.perplexity
    configFile: path.join(HERE, "cli-config.toml"),
    maxConcurrent: own.maxConcurrent ?? 2, timeoutMs: own.timeoutMs ?? 600_000, lingerMs: own.lingerMs,
    ...(onRun ? { onRun } : {}),
  });

  let list, listAt = 0, asking;
  const cached = () => { const v = readJson(cacheFile); return Array.isArray(v) && v.length && v.every((m) => typeof m?.id === "string" && Array.isArray(m.efforts)) ? v : null; };
  async function models(maxAge = 30 * 60_000) {
    if (list && Date.now() - listAt < maxAge) return list;
    asking ??= cli.json(["computer", "models", "--efforts"]).then((v) => {
      const got = (v.models ?? []).filter((m) => /^[\w.-]+$/.test(m.model ?? "")).map((m) => ({ id: m.model, name: m.label ?? m.model, description: m.description ?? "", efforts: m.efforts ?? [], defaultEffort: m.default_effort }));
      if (!got.length) throw new CliError("The CLI returned no models. / CLI 没有返回模型。", "no_models");
      list = got; listAt = Date.now();
      try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(got)); } catch { /* only a cache */ }
      return got;
    }).catch((e) => {
      const old = list ?? cached(); // the CLI's own last answer, for when it is offline
      if (!old) throw e;
      list = old; listAt = Date.now() - 29 * 60_000;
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
  const modelMap = async () => Object.fromEntries((await models()).map((m) => [m.id, entry(m, maxCharsOf(m.id))]));

  // stopOnCredits: once a session is seen to cost credits, send nothing more. The check comes after
  // the answer, so the first charge isn't prevented.
  let charged = 0;
  const pending = new Set();
  const onSession = (thread) => {
    if (!thread || !own.stopOnCredits) return;
    const timer = setTimeout(async () => {
      pending.delete(timer);
      try { const u = await cli.json(["computer", "session", "usage", thread]); if (u.credits > 0) charged = u.credits; } catch { /* unknown is not a charge */ }
    }, own.chargeCheckMs ?? 5000);
    timer.unref?.();
    pending.add(timer);
  };
  const blocked = () => charged > 0 ? new CliError("The last session cost credits and stopOnCredits is on, so nothing more is sent until the plugin reloads. / 上一个会话扣了积分，且已开启 stopOnCredits，重载前不再发送。", "credits_spent", 402) : null;

  const sessionStore = own.sessionStore ?? path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "magpie-perplexity-cli", "sessions.store");
  const chat = createChat({ cli, models, limitOf: maxCharsOf, onSession, blocked, sessionStore });
  const signedIn = async () => {
    const s = await cli.json(["account", "status"]);
    if (!s.signed_in) throw cliError("sign_in_required");
    return s;
  };
  const ours = (auth) => auth?.type === "oauth" && auth.source === "perplexity-cli";
  const fail = (status, message, type) => Response.json({ error: { message, type } }, { status });

  return {
    async config(config) {
      let known = {};
      try { known = await modelMap(); } catch { /* no CLI yet: the provider still shows, so it can be signed in */ }
      config.provider ??= {};
      config.provider[ID] = { ...config.provider[ID], name: NAME, npm: SDK, api: `${BASE}/v1`, models: known, searches: false };
    },
    provider: { id: ID, models: modelMap },
    auth: {
      provider: ID,
      methods: [{
        type: "oauth", label: "Perplexity CLI sign-in on this computer / 使用本机 CLI 的登录",
        async authorize() {
          return { url: "", method: "auto", instructions: "Checks the official CLI's sign-in. Tokens are neither read nor stored. / 检查官方 CLI 的登录状态，不读取也不保存令牌。",
            async callback() {
              try {
                const s = await signedIn();
                return { type: "success", source: "perplexity-cli", accountId: s.email ?? "Perplexity CLI", access: "", refresh: "", expires: 0 };
              } catch (e) { return { type: "failed", error: e.message }; }
            } };
        },
      }],
      async loader(getAuth) {
        if (!ours(await getAuth())) return {};
        return {
          baseURL: `${BASE}/v1`, apiKey: "",
          async fetch(url, init) {
            if (!ours(await getAuth())) return fail(401, "Sign in to Perplexity CLI in Magpie first. / 请先在 Magpie 登录 Perplexity CLI。", "authentication_error");
            const req = new Request(url, init), route = new URL(req.url).pathname;
            if (req.method === "GET" && route === "/v1/models") return Response.json({ object: "list", data: (await models()).map((m) => ({ id: m.id, object: "model", owned_by: ID })) });
            if (req.method !== "POST" || route !== "/v1/chat/completions") return fail(404, "Only Chat Completions is supported. / 仅支持 Chat Completions。", "invalid_request_error");
            let body;
            try { body = await req.json(); } catch { return fail(400, "The request is not valid JSON. / 请求不是有效的 JSON。", "invalid_request_error"); }
            return chat(body, init?.signal ?? req.signal);
          },
        };
      },
      async usage(getAuth) {
        if (!ours(await getAuth())) return { error: "Not signed in / 未登录", signIn: "kept" };
        try {
          const [s, u] = await Promise.all([signedIn(), cli.json(["computer", "usage"])]);
          const show = (name, display, more = {}) => ({ name, used: 0, display, text: true, aside: true, ...more });
          const windows = [];
          windows.push(show("Credits / 可用积分", typeof u.balance?.credits === "number" ? u.balance.credits.toFixed(2) : "unavailable / 读不到"));
          if (typeof u.included?.percent_used === "number") windows.push(show("Weekly plan usage / 每周套餐用量", `${u.included.percent_used}%`, u.included.resets_at ? { resetsAt: u.included.resets_at } : {}));
          return { plan: s.capabilities?.plan?.tier, user: s.email, windows, signIn: "kept" };
        } catch (e) { return { error: e.message, signIn: e.status === 401 ? "expired" : "kept" }; }
      },
    },
    async dispose() { for (const t of pending) clearTimeout(t); await cli.dispose(); },
  };
}
