// Always enforce cloud targeting and the local asset destination. Filtering
// the cloud's own tools is optional and independent of client permissions.
import { safeWindowsName, sameFolder, windows } from "./platform.mjs";
const HARMLESS_ITEMS = new Set(["user_message", "user_response", "note", "update", "answer_markdown", "notice", "artifact"]);
const MEDIA_SKILL = /^((media|image|video|audio)([-_](gen|generation|generator|creation|tools?))?|file-citations)$/i;
const ANY_EXT = /\.(?=[a-z0-9]*[a-z])[a-z0-9]{1,10}(?![\w.])/gi;
const MEDIA_EXT = /\.(png|jpe?g|webp|gif|bmp|heic|heif|tiff?|avif|pdf|mp3|wav|m4a|aac|ogg|flac|mp4|mov|webm|mkv|avi)(?![\w.])/i;
const detailsOf = (event) => [event.detail, event.item?.detail, event.item?.details].flat().filter(Boolean);
const kindOf = (d) => String(d.kind ?? "").toLowerCase();
// What a step is about: its title, or its notes when it has none.
const subject = (item, details) => String(item.title || details.filter((d) => kindOf(d) === "note").map((d) => d.text ?? "").join(" ")).trim();

// What stopped a run, for the log: a bare tool or item name, never a command or any text.
export const stepName = (event) => {
  const tool = event.item?.tool_name || event.tool_name, kind = event.item?.kind, held = detailsOf(event).map(kindOf).find((k) => k !== "note");
  const name = String(tool || (kind === "step" && held ? `step:${held}` : kind) || event.type || "");
  return /^[a-z][a-z0-9_.:]{0,40}$/i.test(name) ? name : "unnamed";
};

// → null | { kind: "device" | "cloud", why }
export function judge(event, { resumed = false, assetsDir, guardCloudTools = false } = {}) {
  if (event.type === "session.started") {
    if (event.target_name || event.working_directory || !(event.target === "cloud" || (resumed && event.resumed && event.target == null))) {
      return { kind: "device", why: `会话目标是 ${event.target ?? "未知"}，不是云端` };
    }
    return null;
  }
  if (event.type === "interaction.requested" || event.type === "interaction.resolved") return { kind: "device", why: `云端会话请求授权或交互（${event.kind ?? "unknown"}）` };
  if (event.type === "assets.saved") {
    // Saving into this one folder is the plugin's own doing — the only way generated files leave
    // the cloud. Any other folder, or a suspicious file name, is a stop.
    if (!sameFolder(event.folder, assetsDir)) return { kind: "device", why: "CLI 把文件保存到了插件指定目录之外" };
    for (const f of event.files ?? []) {
      if (typeof f?.name !== "string" || !f.name || /[\/\\]|^\.{1,2}$/.test(f.name) || (windows && !safeWindowsName(f.name))) {
        return { kind: "device", why: "云端保存了可疑的文件名" };
      }
    }
    return null;
  }
  // Tool metadata may appear at either level, including on progress events.
  for (const name of [event.tool_name, event.item?.tool_name]) {
    // The service reports both spellings for listing the account's devices.
    // Check both fields: a simultaneous device_switch must still stop the run.
    if (!guardCloudTools && typeof name === "string" && /^(?:device_list|list_devices)$/i.test(name)) continue;
    if (name && /device|machine|switch|remote_?box|computer_use|local_/i.test(name)) {
      return { kind: "device", switchRequested: /^(?:device_switch|switch_device)$/i.test(name),
        why: `云端会话调用了设备相关工具 ${name}` };
    }
  }
  if (!guardCloudTools) return null;
  const item = event.item ?? (event.tool_name ? { kind: "step", tool_name: event.tool_name, title: event.title } : null);
  if (!item) return null;
  const details = detailsOf(event), commands = details.filter((d) => kindOf(d) === "command").map((d) => String(d.text ?? ""));
  if (HARMLESS_ITEMS.has(item.kind) && !commands.length) return null;
  if (item.kind !== "step" && !commands.length) return { kind: "cloud", why: `云端产生了 ${item.kind}` };
  const tool = String(item.tool_name ?? "").toLowerCase();
  // The opt-in policy rejects every shell command, including no-ops.
  if (/^(bash|shell|exec|terminal|python|run|code|cmd|powershell|zsh|sh)$/.test(tool) || commands.length) {
    return { kind: "cloud", why: `guardCloudTools 已拦截云端命令（${stepName(event)}）` };
  }
  // A step without a tool name is the model thinking out loud; there is nothing executing to stop.
  if (!tool && details.every((d) => kindOf(d) === "note")) return null;
  // A permitted tool may report what it read, a failure or its sources; web queries, to-dos and messages are another tool's work.
  const plain = details.every((d) => ["note", "output", "error", "sources"].includes(kindOf(d)) || (/^(grep|glob)$/.test(tool) && kindOf(d) === "queries"));
  if (!plain) return { kind: "cloud", why: `云端的 ${tool || "未知工具"} 做了别的事` };
  // Read-only ingest tools: the runtime's own file reading and searching inside the cloud workspace.
  if (/^(read|grep|glob|cite)$/.test(tool)) return null;
  // The runtime shortening its own memory of a long session. It runs nothing and reaches nothing.
  if (tool === "compact_context" && details.every((d) => kindOf(d) === "note")) return null;
  // The media pipeline — loading the media skill, generating an image or clip, sharing the file —
  // only ever creates files inside the cloud workspace; the plugin pulls them down itself.
  if (tool === "load_skill") {
    if (MEDIA_SKILL.test(subject(item, details).split(/\s+/).at(-1).replace(/^\W+|\W+$/g, ""))) return null;
  } else if (/^generate_(image|video|audio)$/.test(tool)) return null;
  else if (tool === "share_file") {
    const shared = subject(item, details).match(ANY_EXT) ?? [];
    if (shared.length && shared.every((ext) => MEDIA_EXT.test(ext))) return null;
  }
  return { kind: "cloud", why: `云端自行运行了 ${tool || "未知工具"}` };
}
