// Judges each NDJSON event. Whitelist: nothing runs on a device, no shell anywhere, and in the
// cloud only the read-only ingesters, citations and the media pipeline pass — everything else stops the turn.
const HARMLESS_ITEMS = new Set(["user_message", "user_response", "note", "update", "answer_markdown", "notice", "artifact"]);
const MEDIA_EXT = /\.(png|jpe?g|webp|gif|bmp|heic|heif|tiff?|avif|pdf|mp3|wav|m4a|aac|ogg|flac|mp4|mov|webm|mkv|avi)(?![\w.])/i;

// → null | { kind: "device" | "cloud", why }
export function judge(event, { names = [], resumed = false, assetsDir } = {}) {
  if (event.type === "session.started") {
    if (event.target_name || event.working_directory || !(event.target === "cloud" || (resumed && event.resumed && event.target == null))) {
      return { kind: "device", why: `会话目标是 ${event.target ?? "未知"}，不是云端` };
    }
    return null;
  }
  if (event.type === "interaction.requested") return { kind: "device", why: `云端会话请求授权或交互（${event.kind ?? "unknown"}）` };
  if (event.type === "assets.saved") {
    // Saving into this one folder is the plugin's own doing — the only way generated files leave
    // the cloud. Any other folder, or a suspicious file name, is a stop.
    if (!assetsDir || event.folder !== assetsDir) return { kind: "device", why: "CLI 把文件保存到了插件指定目录之外" };
    for (const f of event.files ?? []) if (typeof f?.name !== "string" || /[\/\\]/.test(f.name)) return { kind: "device", why: `云端保存了可疑的文件名 ${JSON.stringify(f?.name ?? null)}` };
    return null;
  }
  const item = event.item;
  if (!item || !/^item\./.test(event.type) || HARMLESS_ITEMS.has(item.kind)) return null;
  if (item.kind !== "step") return { kind: "cloud", why: `云端产生了 ${item.kind}` };
  const tool = String(item.tool_name ?? "").toLowerCase();
  const details = [event.detail, item.detail, item.details].flat().filter(Boolean);
  const commands = details.filter((d) => d.kind === "command").map((d) => String(d.text ?? ""));
  if (/device|machine|switch|remote_?box|computer_use|local_/i.test(tool)) return { kind: "device", why: `云端会话调用了设备相关工具 ${tool}` };
  // Shell and code execution are out entirely: attachments are read natively now.
  if (/^(bash|shell|exec|terminal|python|run|code|cmd|powershell|zsh|sh)$/.test(tool) || commands.length) {
    return { kind: "cloud", why: `云端试图执行命令${commands.length ? `（${commands[0].slice(0, 60)}）` : ""}` };
  }
  // A step without a tool name is the model thinking out loud; there is nothing executing to stop.
  if (!tool && details.every((d) => d.kind === "note")) return null;
  // Read-only ingest tools: the runtime's own file reading and searching inside the cloud workspace.
  if (/^(read|grep|glob|cite)$/.test(tool)) return null;
  // The media pipeline — loading the media skill, generating an image or clip, sharing the file —
  // only ever creates files inside the cloud workspace; the plugin pulls them down itself.
  if (tool === "load_skill") {
    if (/media|image|video|audio|generat|file-citations/i.test(JSON.stringify([item.title, details]))) return null;
  } else if (/^generate_(image|video|audio)$/.test(tool)) return null;
  else if (tool === "share_file" && MEDIA_EXT.test(JSON.stringify([item.title, details]))) return null;
  return { kind: "cloud", why: `云端自行运行了 ${tool || "未知工具"}` };
}
