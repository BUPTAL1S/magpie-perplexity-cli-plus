import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError, cliError, createCli } from "./cli.mjs";
import { localWindowsPath, windows } from "./platform.mjs";

const dataRoot = (windows ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME) || path.join(os.homedir(), ".local", "share");
export const profilesRoot = path.join(dataRoot, "magpie-perplexity-cli-plus-profiles");
const badHome = () => new CliError("请选择已登录的本地 PPLX_HOME 目录，使用绝对路径。", "invalid_profile", 401);
const mismatch = () => new CliError("CLI 登录账号与 Magpie 记录不一致，已停止发送。请检查该配置目录并重新登录。", "profile_mismatch", 401);

function absolute(value) {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) throw badHome();
  const folder = value.trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "");
  if (!path.isAbsolute(folder) || (windows && !localWindowsPath(folder))) throw badHome();
  return folder;
}

export function profilePath(value) {
  const folder = absolute(value);
  try {
    const real = fs.realpathSync.native(folder);
    if (fs.statSync(real).isDirectory() && (!windows || localWindowsPath(real))) return real;
  } catch { /* never return a path or try the default profile on failure */ }
  throw badHome();
}

export const emailOf = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+$/.test(s.trim()) ? s.trim().toLowerCase() : "";
export const ours = (a) => a?.type === "oauth" && a.source === "perplexity-cli";
export function identity(auth) {
  const email = emailOf(auth?.accountId);
  if (!ours(auth) || !email) throw mismatch();
  return email;
}

export async function checkAccount(cli, expected, signal) {
  const status = await cli.json(["account", "status"], 20_000, false, signal);
  if (status?.signed_in !== true) throw cliError("sign_in_required");
  const email = emailOf(status.email);
  if (!email || (expected && email !== expected)) throw mismatch();
  return status;
}

// A sign-in gets a short-lived client. Only the browser method may create a
// directory or start login. Existing profiles are checked in place.
export function createSignIns({ cliOptions, defaultHome, root = profilesRoot, accepted }) {
  const pending = new Set();
  let closed = false;

  const method = (mode, label, instructions, prompts) => ({
    type: "oauth", label, prompts,
    async authorize(inputs, { account } = {}) {
      const browser = mode === "browser";
      return {
        url: "", method: "auto", instructions, opened: browser,
        async callback(_, { signal } = {}) {
          let cli, created, keep = false;
          try {
            if (closed || signal?.aborted) throw cliError("login_cancelled");
            const expected = account ? identity(account) : undefined;
            let home = defaultHome;
            if (mode === "import") home = profilePath(inputs?.home);
            if (browser) {
              const folder = absolute(root);
              fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
              created = fs.mkdtempSync(path.join(profilePath(folder), "profile-"));
              home = created;
            }
            cli = createCli({ ...cliOptions, home });
            pending.add(cli);
            if (browser) await cli.login(signal);
            const s = await checkAccount(cli, expected, signal);
            if (closed || signal?.aborted) throw cliError("login_cancelled");
            const result = { type: "success", source: "perplexity-cli", accountId: s.email.trim(),
              access: "", refresh: "", expires: 0 };
            if (mode !== "default") result.profileHome = home;
            if (typeof s.capabilities?.plan?.tier === "string") result.plan = s.capabilities.plan.tier;
            accepted(emailOf(s.email));
            keep = true;
            return result;
          } catch (e) {
            return { type: "failed", error: e instanceof CliError ? e.message : "无法完成登录，请检查 CLI 和配置目录权限。" };
          } finally {
            if (cli) { await cli.dispose(); pending.delete(cli); }
            // Only a new, unused folder created by this callback belongs to us.
            if (created && !keep) {
              try { await fs.promises.rm(created, { recursive: true, force: true, maxRetries: 3 }); } catch { /* locked */ }
            }
          }
        },
      };
    },
  });
  return {
    methods: [
      method("default", "使用本机 CLI 的登录 / Use default CLI sign-in",
        "检查默认 CLI 的登录状态。 / Check the default CLI account."),
      method("browser", "浏览器登录新账号 / Sign in with browser",
        "请在官方 CLI 打开的浏览器中授权。仅登录账号，不连接设备。 / Approve the account-only sign-in in your browser."),
      method("import", "导入已登录的 PPLX_HOME / Use existing CLI profile",
        "核对该目录中的 CLI 登录状态。 / Check the sign-in in this profile.",
        [{ type: "text", key: "home", message: "PPLX_HOME 绝对路径 / Absolute PPLX_HOME directory",
          validate(value) { try { profilePath(value); } catch (e) { return e.message; } } }]),
    ],
    async dispose() {
      closed = true;
      await Promise.all([...pending].map((cli) => cli.dispose()));
    },
  };
}
