import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const windows = process.platform === "win32";
const system = (name) => path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
export const curlBin = windows ? system("curl.exe") : "/usr/bin/curl";
export const cacheDir = path.join(process.env.XDG_CACHE_HOME
  || (windows && process.env.LOCALAPPDATA) || path.join(os.homedir(), ".cache"), "magpie-perplexity-cli-plus");

// Desktop apps started before the installer may still have the old PATH.
// Query only the current user's Path, without starting a shell or changing the host environment.
function userPath() {
  try {
    const result = execFileSync(system("reg.exe"), ["query", "HKCU\\Environment", "/v", "Path"], {
      encoding: "utf8", windowsHide: true, timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
    });
    return result.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im)?.[1];
  } catch { return undefined; }
}

const isFile = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

export function windowsBin(bin, env = process.env, savedPath = userPath, exists = isFile) {
  const join = path.win32.join, exe = "perplexity.exe";
  const expand = (s) => s.trim().replace(/^"(.*)"$/, "$1")
    .replace(/%(\w+)%/g, (ref, key) => env[key.toUpperCase()] ?? ref);
  if (bin && !/^perplexity(?:\.exe)?$/i.test(bin)) {
    const given = expand(bin);
    if (/\.exe$/i.test(given) || exists(given)) return given;
    // Accept the install root, the cli directory or the directory holding the executable.
    return [join(given, "cli", "current", exe), join(given, "current", exe), join(given, exe)].find(exists) ?? given;
  }
  const defaults = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "perplexity", "cli", "current", exe),
    env.USERPROFILE && join(env.USERPROFILE, ".local", "bin", exe),
  ].filter(Boolean);
  const search = (value) => (value || "").split(";").map(expand)
    .filter((dir) => /^[a-z]:[\\/]/i.test(dir))
    .map((dir) => join(dir, exe)).find(exists);
  // Never let CreateProcess search the request's working directory for a missing CLI.
  return (!bin && defaults.find(exists)) || search(env.PATH || env.Path) || search(savedPath())
    || defaults[0] || join(os.homedir(), ".local", "bin", exe);
}

export function resolveBin(bin) {
  return windows ? windowsBin(bin) : (bin || path.join(os.homedir(), ".local/bin/perplexity"));
}

const pass = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
if (windows) pass.push("SystemRoot", "WINDIR", "USERPROFILE", "USERNAME", "LOCALAPPDATA", "APPDATA",
  "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "PATHEXT", "ProgramData");
else pass.push("http_proxy", "https_proxy", "all_proxy", "no_proxy");

// On Windows env keys are case insensitive. Emit just one copy of each.
export function childEnv({ proxy = true } = {}) {
  return Object.fromEntries(pass.filter((k) => (proxy || !/_proxy$/i.test(k)) && process.env[k])
    .map((k) => [k, process.env[k]]));
}

// Windows treats these as devices, streams or aliases even within a valid directory.
export function safeWindowsName(name) {
  return !!name && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name);
}

export function localWindowsPath(file) {
  return /^[a-z]:[\\/]/i.test(file) && file.slice(3).split(/[\\/]/).every(safeWindowsName);
}

export function sameFolder(actual, expected) {
  if (!expected || typeof actual !== "string") return false;
  if (actual === expected) return true;
  if (!windows || !localWindowsPath(actual)) return false;
  // TEMP may use an 8.3 short name while the CLI reports its expanded name.
  try { return fs.realpathSync.native(actual) === fs.realpathSync.native(expected); }
  catch { return false; }
}
