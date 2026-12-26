// Turns media parts of OpenAI messages into CLI attachments: images land as vision input,
// documents, audio and video are ingested by the cloud's own file reading.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/x-bmp": "bmp", "image/heic": "heic", "image/heif": "heif", "image/tiff": "tiff", "image/avif": "avif",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac", "audio/webm": "webm",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/mpeg": "mpeg",
};
const BY_EXT = Object.fromEntries(Object.entries(EXT).map(([mime, ext]) => [ext, mime]));
const KIND = (ext) => ext === "pdf" ? "document" : /^mp3|wav|m4a|aac|ogg|flac$/.test(ext) ? "audio" : /^mp4|mov|webm|mkv|avi|mpeg$/.test(ext) ? "video" : "image";
export const MAX_BYTES = 20 * 1024 * 1024, MAX_PER_TURN = 24, FETCH_MS = 15_000; // uploads cap at 25 MiB per file
export const hash10 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10);

const sniff = (buf) =>
  buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 ? "image/png"
    : buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 ? "image/jpeg"
      : buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
        : buf.length > 6 && buf.toString("ascii", 0, 3) === "GIF" ? "image/gif"
          : buf.length > 5 && buf.toString("ascii", 0, 5) === "%PDF-" ? "application/pdf"
            : buf.length > 12 && buf.toString("ascii", 4, 8) === "ftyp" ? (buf.toString("ascii", 8, 12).startsWith("qt") ? "video/quicktime" : "video/mp4")
              : buf.length > 2 && buf.toString("ascii", 0, 2) === "BM" ? "image/bmp"
                : buf.length > 3 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 ? "audio/mpeg"
                  : buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE" ? "audio/wav" : null;

function dataUrl(url) {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(url ?? "");
  if (!m) return null;
  try {
    const raw = m[2] ? Buffer.from(m[3].replace(/\s/g, ""), "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
    return { raw, mime: (m[1] || "").toLowerCase() };
  } catch { return null; }
}

function curl(url) {
  // curl, not fetch: it honors the proxy variables this process inherited, which Node's fetch ignores.
  const tmp = path.join(os.tmpdir(), `mpc-img-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    execFileSync("/usr/bin/curl", ["-sfL", "--max-time", String(Math.ceil(FETCH_MS / 1000)), "-o", tmp, url], { stdio: ["ignore", "ignore", "ignore"], timeout: FETCH_MS + 5000 });
    const buf = fs.readFileSync(tmp);
    return buf.length ? { buf } : { err: "empty_response" };
  } catch { return { err: "fetch_failed" }; }
  finally { fs.rmSync(tmp, { force: true }); }
}

async function readPart(url) {
  if (typeof url !== "string" || !url) return { err: "empty_url" };
  if (url.startsWith("data:")) {
    const d = dataUrl(url);
    if (!d) return { err: "bad_data_url" };
    return { buf: d.raw, mime: d.mime };
  }
  if (url.startsWith("file:")) {
    try { return { buf: fs.readFileSync(fileURLToPath(url)) }; } catch { return { err: "file_unreadable" }; }
  }
  if (/^https?:\/\//i.test(url)) return curl(url);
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

const tagWord = { image: "image", audio: "audio", video: "video", document: "file" };

// Embedded generated images come back as markdown data URLs. They are pixels, not text:
// they rejoin the attachments and the text keeps a stable tag, so a restarted session sends vision again.
const EMBEDDED = /!\[[^\]\n]*\]\((data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+))\)/g;

// Same image, same tag, wherever it appears: canon() uses this too, so stored and echoed forms compare equal.
export function tagsIn(text, collect) {
  if (typeof text !== "string" || !text.includes("data:image/")) return text;
  return text.replace(EMBEDDED, (whole, url, mime) => {
    if (!EXT[(mime ?? "").toLowerCase()]) return whole;
    let buf;
    try { buf = Buffer.from(url.slice(url.indexOf(",") + 1).replace(/\s/g, ""), "base64"); } catch { return whole; }
    if (!buf.length || buf.length > MAX_BYTES) return whole;
    const key = hash10(buf);
    collect?.(buf, mime.toLowerCase(), key);
    return `[image att-${key.slice(0, 8)}.${EXT[mime.toLowerCase()]}]`;
  });
}

// → { messages: copy with tags in place of media parts, media: [{name, buf, hash, mime, kind}], notes }
// Tags look like `[image att-ab12cd34.png]` so session matching stays stable across turns.
export async function normalizeMedia(messages) {
  const parts = [];
  for (const part of mediaParts(messages)) parts.push(part);
  for (const p of parts) if (p.dataUrlInline) p.url = p.dataUrlInline;
  const hasEmbedded = messages?.some((m) => (typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((p) => p?.text ?? "").join("") : "")).includes("data:image/"));
  const media = [], notes = [];
  if (!parts.length && !hasEmbedded) return { messages, media, notes };
  const byHash = new Map();
  const collect = (buf, mime, key) => {
    if (!byHash.has(key) && byHash.size < MAX_PER_TURN) {
      const ext = EXT[mime];
      const name = `att-${key.slice(0, 8)}.${ext}`;
      byHash.set(key, { name, buf, hash: key, mime, kind: KIND(ext) });
      media.push(byHash.get(key));
    }
  };
  const tagOf = new Map(); // "mi:pi" → tag text
  for (const { mi, pi, url, filename } of parts) {
    let tag;
    const got = await readPart(url);
    if (got.err) tag = `[media part omitted: unreadable (${got.err})]`;
    else {
      let mime = EXT[got.mime?.toLowerCase()] ? got.mime.toLowerCase() : sniff(got.buf);
      // a filename the client gave can settle an unknown or generic type
      if (!mime && filename && BY_EXT[filename.split(".").at(-1)?.toLowerCase()]) mime = BY_EXT[filename.split(".").at(-1).toLowerCase()];
      if (got.buf.length > MAX_BYTES) tag = `[media part omitted: too large (${Math.round(got.buf.length / 1048576)} MB)]`;
      else if (!mime || !EXT[mime]) tag = `[media part omitted: unsupported type ${got.mime || "unknown"}]`;
      else {
        const key = hash10(got.buf);
        collect(got.buf, mime, key);
        const file = byHash.get(key);
        tag = `[${tagWord[file.kind] ?? "media"} ${file.name}]`;
        if (url.startsWith("http")) notes.push(`fetched:${key}`);
      }
    }
    tagOf.set(`${mi}:${pi}`, tag);
  }
  const copy = messages.map((m, mi) => {
    if (typeof m.content === "string") {
      const text = tagsIn(m.content, collect);
      return text === m.content ? m : { ...m, content: text };
    }
    if (!Array.isArray(m.content)) return m;
    const tagged = m.content.some((p, pi) => tagOf.has(`${mi}:${pi}`));
    const embedded = m.content.some((p) => typeof p?.text === "string" && p.text.includes("data:image/"));
    if (!tagged && !embedded) return m;
    return { ...m, content: m.content.map((p, pi) => {
      if (tagOf.has(`${mi}:${pi}`)) return { type: "text", text: tagOf.get(`${mi}:${pi}`) };
      if (typeof p?.text === "string") {
        const text = tagsIn(p.text, collect);
        if (text !== p.text) return { ...p, text };
      }
      return p;
    }) };
  });
  return { messages: copy, media, notes };
}
