// Turns media parts of OpenAI messages into CLI attachments: images land as vision input,
// documents, audio and video are ingested by the cloud's own file reading.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { childEnv, curlBin, localWindowsPath, windows } from "./platform.mjs";

const EXT = {
  __proto__: null, // a type such as "constructor" is not one
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/x-bmp": "bmp", "image/heic": "heic", "image/heif": "heif", "image/tiff": "tiff", "image/avif": "avif",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac", "audio/webm": "webm",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/mpeg": "mpeg",
};
const BY_EXT = Object.assign(Object.create(null), Object.fromEntries(Object.entries(EXT).map(([mime, ext]) => [ext, mime])));
const KIND = (ext) => ext === "pdf" ? "document" : /^mp3|wav|m4a|aac|ogg|flac$/.test(ext) ? "audio" : /^mp4|mov|webm|mkv|avi|mpeg$/.test(ext) ? "video" : "image";
export const MAX_BYTES = 20 * 1024 * 1024, MAX_PER_TURN = 24, FETCH_MS = 15_000, FETCH_ALL_MS = 45_000; // uploads cap at 25 MiB per file
export const hash10 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10);

// Private to one plugin instance. Bound both bytes and entry count across all
// sessions, and keep only digests of paths and data URLs in the index.
export function createMediaCache(maxBytes = 32 * 1024 * 1024) {
  const entries = new Map();
  let bytes = 0;
  const remove = (key) => {
    bytes -= entries.get(key).buf.length;
    entries.delete(key);
  };
  return {
    clear() { entries.clear(); bytes = 0; },
    load(scope, url, stamp, read, stats) {
      if (!maxBytes || !scope) return read();
      const key = createHash("sha256").update(scope).update("\0").update(url).digest("hex");
      const now = Date.now();
      for (const [id, entry] of entries) {
        if (now - entry.at < 300_000) break;
        remove(id);
      }
      let item = entries.get(key);
      if (item) remove(key);
      if (item && item.stamp === stamp) {
        if (stats) stats.mediaHits++;
      } else {
        const result = read();
        if (!result.buf?.length || result.buf.length > Math.min(maxBytes, MAX_BYTES) || !EXT[result.mime]) return result;
        item = { ...result, stamp, hash: hash10(result.buf) };
      }
      item.at = now;
      entries.set(key, item);
      bytes += item.buf.length;
      while (bytes > maxBytes || entries.size > 64) remove(entries.keys().next().value);
      return item;
    },
  };
}

const sniff = (buf) =>
  buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 ? "image/png"
    : buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 ? "image/jpeg"
      : buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
        : buf.length > 6 && buf.toString("ascii", 0, 3) === "GIF" ? "image/gif"
          : buf.length > 5 && buf.toString("ascii", 0, 5) === "%PDF-" ? "application/pdf"
            : buf.length > 12 && buf.toString("ascii", 4, 8) === "ftyp" ? (/^(hei[cx]|hev[cx]|mif1|msf1)$/.test(buf.toString("ascii", 8, 12)) ? "image/heic" : /^avi[fs]$/.test(buf.toString("ascii", 8, 12)) ? "image/avif" : buf.toString("ascii", 8, 11) === "M4A" ? "audio/mp4" : buf.toString("ascii", 8, 12).startsWith("qt") ? "video/quicktime" : "video/mp4")
              : buf.length > 2 && buf.toString("ascii", 0, 2) === "BM" ? "image/bmp"
                : buf.length > 3 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 ? "audio/mpeg"
                  : buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE" ? "audio/wav"
                    : buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "AVI " ? "video/x-msvideo"
                      : { ID3: "audio/mpeg" }[buf.toString("latin1", 0, 3)] ?? { OggS: "audio/ogg", fLaC: "audio/flac", "II*\0": "image/tiff", "MM\0*": "image/tiff", "\x1aE\xdf\xa3": buf.includes("webm") ? "video/webm" : "video/x-matroska" }[buf.toString("latin1", 0, 4)] ?? null;

function dataUrl(url) {
  const m = /^data:([^;,]*)(?:;(?!base64,)[^;,]*)*(;base64)?,(.*)$/s.exec(url ?? "");
  if (!m) return null;
  try {
    const raw = m[2] ? Buffer.from(m[3].replace(/\s/g, ""), "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
    return { raw, mime: (m[1] || "").toLowerCase() };
  } catch { return null; }
}

// Addresses an image link has no business reaching: this computer, its network, and what isn't a public host.
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["224.0.0.0", 3]]) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) PRIVATE.addSubnet(net, bits, "ipv6");
// Local proxies hand out these for every public name, so only a link that spells one out is refused.
const STAND_IN = new BlockList();
STAND_IN.addSubnet("198.18.0.0", 15, "ipv4");
STAND_IN.addSubnet("2001:2::", 48, "ipv6");

// What a lying DNS server gives for public names; no address of another machine here.
const NOWHERE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["224.0.0.0", 3]]) NOWHERE.addSubnet(net, bits, "ipv4");
NOWHERE.addSubnet("::", 96, "ipv6");
const LOCAL_NAME = /^[^.]*$|\.(localhost|local|lan|internal|intranet|home|home\.arpa)$/i;
const hostOf = (url) => new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

// The proxy the environment names for this URL, if any. Decided here and handed to curl, so both always agree.
export function proxyFor(url, env = process.env) {
  const get = (name) => env[name] || env[name.toUpperCase()], host = hostOf(url).toLowerCase();
  const direct = (get("no_proxy") ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean).some((n) => n === "*" || host === n.replace(/^\*?\./, "") || host.endsWith(`.${n.replace(/^\*?\./, "")}`));
  // the proxy looks names up itself, also the kinds that would leave it to this computer
  return direct ? undefined : (get(new URL(url).protocol === "https:" ? "https_proxy" : "http_proxy") || get("all_proxy"))?.replace(/^socks5:/i, "socks5h:").replace(/^socks4:/i, "socks4a:");
}

// → the addresses this URL may be fetched from, or null when any of them is private. Empty: a proxy looks the
// name up. Local DNS may fail or lie then, so it can only rule a name out, by placing it on this network.
export async function fetchable(url, { env, look = (host) => lookup(host, { all: true }) } = {}) {
  const host = hostOf(url), literal = isIP(host), type = ({ family }) => family === 6 ? "ipv6" : "ipv4";
  if (literal) { const at = { address: host, family: literal }; return PRIVATE.check(host, type(at)) || STAND_IN.check(host, type(at)) ? null : [host]; }
  if (LOCAL_NAME.test(host)) return null;
  if (proxyFor(url, env)) {
    let timer;
    const found = await Promise.race([Promise.resolve(look(host)).catch(() => []), new Promise((r) => { timer = setTimeout(r, 2000, []); })]);
    clearTimeout(timer);
    return found.some((f) => PRIVATE.check(f.address, type(f)) && !NOWHERE.check(f.address, type(f))) ? null : [];
  }
  const found = await look(host);
  return found.length && !found.some((f) => PRIVATE.check(f.address, type(f))) ? found.map((f) => f.address) : null;
}

// curl, not fetch: it honors the proxy variables this process inherited, which Node's fetch ignores.
// One hop at a time, tied to the addresses just checked; the body stays in memory, up to the size cap.
function hop(url, addresses, ms, signal, env = process.env) {
  const { hostname, port, protocol } = new URL(url), at = port || (protocol === "https:" ? 443 : 80);
  const proxy = proxyFor(url, env), pin = !addresses.length || isIP(hostname.replace(/^\[|\]$/g, "")) ? [] : ["--resolve", `${hostname}:${at}:${addresses.map((a) => a.includes(":") ? `[${a}]` : a).join(",")}`];
  // through the environment, because a proxy URL may hold a password
  const vars = { ...childEnv({ proxy: false }), ...(proxy ? { all_proxy: proxy } : {}) };
  return new Promise((done) => {
    const child = spawn(curlBin, ["-q", "-s", "--globoff", "--proto", "=http,https", "--max-time", String(Math.ceil(ms / 1000)), ...pin, "-w", "%{stderr}%{http_code} %{redirect_url}", url], { env: vars, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false, signal, killSignal: "SIGKILL" });
    const got = [];
    let size = 0, said = "";
    child.stdout.on("data", (d) => { size += d.length; if (size > MAX_BYTES) { got.length = 0; child.kill("SIGKILL"); } else got.push(d); });
    child.stderr.setEncoding("utf8").on("data", (d) => { said += d; });
    child.once("error", () => done({ err: "fetch_failed" }));
    child.once("close", (exit) => {
      const [, code, next] = /^(\d{3}) (.*)$/s.exec(said) ?? [];
      if (size > MAX_BYTES) done({ err: "too large" });
      else if (exit !== 0) done({ err: "fetch_failed", transient: [6, 7, 18, 28, 52, 55, 56].includes(exit) && (!code || code === "000" || /^2/.test(code)) });
      else if (/^3/.test(code) && next) done({ next });
      else done(!/^2/.test(code) ? { err: "fetch_failed" } : size ? { buf: Buffer.concat(got) } : { err: "empty_response" });
    });
  });
}

// DNS may outlive its caller. Stop waiting at the same deadline as the download.
async function resolveWithin(allow, url, signal, ms) {
  let timer, abort;
  const left = new Promise((resolve) => {
    abort = () => resolve(undefined);
    timer = setTimeout(abort, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([left, allow(url)]); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

async function download(url, { look, env, allow = (u) => fetchable(u, { env, look }), signal, until, stats }) {
  try {
    until = Math.min(until, Date.now() + FETCH_MS);
    let retried = false;
    for (let redirects = 0; redirects < 6;) {
      const left = until - Date.now();
      if (left <= 0 || signal?.aborted || !/^https?:\/\//i.test(url)) break;
      let got;
      try {
        const addresses = await resolveWithin(allow, url, signal, left);
        if (addresses === null) return { err: "private_address" };
        const remaining = until - Date.now();
        if (!addresses || signal?.aborted || remaining <= 0) break;
        got = await hop(new URL(url).href, addresses, remaining, signal, env);
      } catch (e) {
        if (!["EAI_AGAIN", "ETIMEDOUT", "ECONNRESET"].includes(e.code)) throw e;
        got = { err: "fetch_failed", transient: true };
      }
      if (got.transient && !retried && !signal?.aborted && until - Date.now() > 500) {
        retried = true;
        await delay(200, undefined, { signal });
        if (stats) stats.mediaRetries++;
        continue; // resolve and check this address again, within the original budget
      }
      if (!got.next) return got;
      url = got.next;
      redirects++;
    }
  } catch { /* no such host, or not a URL */ }
  return { err: "fetch_failed" };
}

async function readPart(url, options) {
  if (typeof url !== "string" || !url) return { err: "empty_url" };
  const load = (stamp, read) => options.cache ? options.cache.load(options.scope, url, stamp, read, options.stats) : read();
  if (url.startsWith("data:")) {
    return load("inline", () => {
      const d = dataUrl(url);
      return d ? { buf: d.raw, mime: d.mime } : { err: "bad_data_url" };
    });
  }
  if (url.startsWith("file:")) {
    try {
      const file = fileURLToPath(url);
      if (windows && !localWindowsPath(file)) return { err: "file_unreadable" };
      const stat = fs.statSync(file, { bigint: true }); // a device or a pipe could be read forever
      if (!stat.isFile()) return { err: "file_unreadable" };
      if (stat.size > MAX_BYTES) return { err: "too large" };
      // Permissions can change without a new modification time.
      if (options.cache && options.scope) fs.accessSync(file, fs.constants.R_OK);
      // its own bytes have to say it is media: a name given in the request proves nothing
      const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(":");
      return load(stamp, () => {
        const buf = fs.readFileSync(file);
        return { buf, mime: sniff(buf) ?? "unknown", local: true };
      });
    } catch { return { err: "file_unreadable" }; }
  }
  if (/^https?:\/\//i.test(url)) return download(url, options);
  return { err: "unsupported_url" };
}

// Where media parts sit: image_url / input_image / input_audio / file / document shapes.
function* mediaParts(messages) {
  for (let mi = 0; mi < (messages ?? []).length; mi++) {
    const content = messages[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let pi = 0; pi < content.length; pi++) {
      const p = content[pi];
      if (!p || typeof p !== "object") continue;
      const t = p.type;
      if (t === "image_url" || t === "input_image") {
        const url = p.image_url?.url ?? p.url ?? (typeof p.image_url === "string" ? p.image_url : "");
        if (url) yield { mi, pi, url, kind: "image" };
      } else if (t === "input_audio") {
        const data = p.input_audio?.data;
        if (data) yield { mi, pi, dataUrlInline: `data:audio/${p.input_audio.format ?? "mpeg"};base64,${data}`, kind: "audio" };
      } else if ((t === "file" || t === "document") && (p.file?.file_data || p.file?.url || p.url)) {
        const url = p.file?.file_data ?? p.file?.url ?? p.url;
        if (url) yield { mi, pi, url, kind: "document", filename: p.file?.filename ?? p.filename };
      }
    }
  }
}

const OVER = `, not attached: too many, at most ${MAX_PER_TURN} per request`;
const tagWord = { image: "image", audio: "audio", video: "video", document: "file" };

// Embedded generated images come back as markdown data URLs. They are pixels, not text:
// they rejoin the attachments and the text keeps a stable tag, so a restarted session sends vision again.
const LINKED = /(?<!!)\[([^\]\n]{0,500})\]\((data:application\/octet-stream;base64,([A-Za-z0-9+/=]+))\)/g; // other generated files, as chat.mjs links them
const EMBEDDED = /!\[[^\]\n]{0,500}\]\((data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+))\)/g;

// Same image, same tag, wherever it appears: canon() uses this too, so stored and echoed forms compare equal.
export function tagsIn(text, collect) {
  if (typeof text !== "string" || !text.includes(";base64,")) return text;
  return text.replace(LINKED, (whole, name, url, b64) => {
    const mime = BY_EXT[name.split(".").at(-1).toLowerCase()], buf = Buffer.from(b64, "base64");
    if (!mime || !buf.length || buf.length > MAX_BYTES) return `[generated file ${name}, contents not included]`;
    const key = hash10(buf);
    const out = collect?.(buf, mime, key) === false;
    return `[${tagWord[KIND(EXT[mime])]} att-${key.slice(0, 8)}.${EXT[mime]}${out ? OVER : ""}]`;
  }).replace(EMBEDDED, (whole, url, mime) => {
    if (!EXT[(mime ?? "").toLowerCase()]) return whole;
    let buf;
    try { buf = Buffer.from(url.slice(url.indexOf(",") + 1).replace(/\s/g, ""), "base64"); } catch { return whole; }
    if (!buf.length || buf.length > MAX_BYTES) return whole;
    const key = hash10(buf);
    const out = collect?.(buf, mime.toLowerCase(), key) === false;
    return `[image att-${key.slice(0, 8)}.${EXT[mime.toLowerCase()]}${out ? OVER : ""}]`;
  });
}

// → { messages: copy with tags in place of media parts, media: [{name, buf, hash, mime, kind}], notes }
// Tags look like `[image att-ab12cd34.png]` so session matching stays stable across turns.
export async function normalizeMedia(messages, { allow, look, env, signal, cache, scope, stats } = {}) {
  const parts = [];
  for (const part of mediaParts(messages)) parts.push(part);
  for (const p of parts) if (p.dataUrlInline) p.url = p.dataUrlInline;
  const hasEmbedded = messages?.some((m) => (typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((p) => p?.text ?? "").join("") : "")).includes(";base64,"));
  const media = [], notes = [];
  if (!parts.length && !hasEmbedded) return { messages, media, notes, missing: [] };
  const byHash = new Map(), missing = new Map();
  const collect = (buf, mime, key) => {
    if (!byHash.has(key) && byHash.size < MAX_PER_TURN) {
      const ext = EXT[mime];
      const name = `att-${key.slice(0, 8)}.${ext}`;
      byHash.set(key, { name, buf, hash: key, mime, kind: KIND(ext) });
      media.push(byHash.get(key));
    } else if (!byHash.has(key)) missing.set(key, { name: `att-${key.slice(0, 8)}.${EXT[mime]}` });
    return byHash.has(key);
  };
  const tagOf = new Map(); // "mi:pi" → tag text
  const until = Date.now() + FETCH_ALL_MS, read = new Map();
  // newest first, so that the limit costs the oldest ones
  for (const { mi, pi, url, filename } of parts.toReversed()) {
    let tag;
    const full = byHash.size >= MAX_PER_TURN;
    signal?.throwIfAborted();
    const got = read.get(url) ?? (full && /^https?:/i.test(url) ? { err: "too many" } : await readPart(url, { allow, look, env, signal, until, cache, scope, stats }));
    read.set(url, got);
    if (got.err === "too large" || got.err === "too many") tag = `[media part omitted: ${got.err}]`;
    else if (got.err) tag = `[media part omitted: unreadable (${got.err})]`;
    else {
      let mime = EXT[got.mime?.toLowerCase()] ? got.mime.toLowerCase() : sniff(got.buf);
      // a filename the client gave can settle an unknown or generic type
      if (!mime && !got.local && filename && BY_EXT[filename.split(".").at(-1)?.toLowerCase()]) mime = BY_EXT[filename.split(".").at(-1).toLowerCase()];
      if (got.buf.length > MAX_BYTES) tag = `[media part omitted: too large (${Math.round(got.buf.length / 1048576)} MB)]`;
      else if (!mime || !EXT[mime]) tag = `[media part omitted: unsupported type ${got.mime || "unknown"}]`;
      else {
        const key = got.hash ?? hash10(got.buf);
        collect(got.buf, mime, key);
        tag = `[${tagWord[KIND(EXT[mime])]} att-${key.slice(0, 8)}.${EXT[mime]}${byHash.has(key) ? "" : OVER}]`;
        if (url.startsWith("http")) notes.push(`fetched:${key}`);
      }
    }
    tagOf.set(`${mi}:${pi}`, tag);
  }
  const copy = messages.map((m, mi) => [m, mi]).reverse().map(([m, mi]) => {
    if (typeof m.content === "string") {
      const text = tagsIn(m.content, collect);
      return text === m.content ? m : { ...m, content: text };
    }
    if (!Array.isArray(m.content)) return m;
    const tagged = m.content.some((p, pi) => tagOf.has(`${mi}:${pi}`));
    const embedded = m.content.some((p) => typeof p?.text === "string" && p.text.includes(";base64,"));
    if (!tagged && !embedded) return m;
    return { ...m, content: m.content.map((p, pi) => {
      if (tagOf.has(`${mi}:${pi}`)) return { type: "text", text: tagOf.get(`${mi}:${pi}`) };
      if (typeof p?.text === "string") {
        const text = tagsIn(p.text, collect);
        if (text !== p.text) return { ...p, text };
      }
      return p;
    }) };
  }).reverse();
  media.reverse();
  return { messages: copy, media, notes, missing: [...missing.values()] };
}
