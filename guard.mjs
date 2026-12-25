// Judges each NDJSON event: nothing may run on a device, and in the cloud only our own attachments may be read.
const READERS = new Set(["cat", "head", "tail", "sed", "wc", "ls", "grep", "rg", "nl", "cut", "tr", "echo", "printf", "true", "cd", "do", "done", "for"]);
const HARMLESS_ITEMS = new Set(["user_message", "user_response", "note", "update", "answer_markdown", "notice"]);

// sed can also write files (w) and run commands (e): only printing lines and plain substitution pass.
function plainSed(command) {
  for (const [, rest] of command.matchAll(/\bsed\b((?:'[^']*'|"[^"]*"|[^|;&\n'"])*)/g)) {
    for (const [word, a, b] of rest.matchAll(/'([^']*)'|"([^"]*)"|[^\s'"]+/g)) {
      const arg = a ?? b ?? word;
      if (/^(-[nEr]+|-e)$/.test(arg) || /attachments\/|^context-|^\$\{?\w+\}?$/.test(arg)) continue;
      if (!/^(\d+|\$)?(,(\d+|\$))?p$/.test(arg) && !/^s([\/|#,])(?:(?!\1)[^\n])*\1(?:(?!\1)[^\n])*\1[gpI\d]*$/.test(arg)) return false;
    }
  }
  return true;
}

export function onlyReads(command, names) {
  const named = /\.perplexity\/attachments\//.test(command) || names.some((n) => command.includes(n)) || /context-(\d\d|\*|\?|\{|\$)/.test(command);
  if (!named || !plainSed(command) || /\s--pre\b/.test(command)) return false;
  const bare = command.replace(/'[^']*'/g, "Q").replace(/"((?:\\.|[^"\\])*)"/g, (_, s) => (/[`]|\$\(/.test(s) ? s : /attachments|context-/.test(s) ? s.replace(/\s/g, "_") : "Q"))
    .replace(/\d?>&\d|\d?>\s*\/dev\/null/g, " ");
  if (/[<>`]|\$\(/.test(bare) || /\bsed\b[^;|&\n]*\s(-i|--in-place)/.test(bare)) return false;
  // every path must be an attachment's
  for (const word of bare.split(/[\s;|&=]+/)) {
    if (/^(~|\/|\$HOME|\.\.)/.test(word) && !/\.perplexity\/attachments(\/|$)/.test(word)) return false;
    if (word.includes("..")) return false;
  }
  return bare.split(/[;|&\n]+/).map((s) => s.trim()).filter(Boolean).every((s) => {
    const words = s.split(/\s+/).filter((w) => !/^[A-Za-z_]\w*=/.test(w));
    while (["do", "then"].includes(words[0])) words.shift();
    return !words.length || READERS.has(words[0]);
  });
}

// → null | { kind: "device" | "cloud", why }
export function judge(event, { names = [], resumed = false } = {}) {
  if (event.type === "session.started") {
    if (event.target_name || event.working_directory || !(event.target === "cloud" || (resumed && event.resumed && event.target == null))) {
      return { kind: "device", why: `the session runs on ${event.target ?? "an unknown target"}, not in the cloud` };
    }
    return null;
  }
  if (event.type === "interaction.requested") return { kind: "device", why: `the session asked for approval or input (${event.kind ?? "unknown"})` };
  if (event.type === "assets.saved") return { kind: "device", why: "the CLI tried to save files on this computer" };
  const item = event.item;
  if (!item || !/^item\./.test(event.type) || HARMLESS_ITEMS.has(item.kind)) return null;
  if (item.kind !== "step") return { kind: "cloud", why: `the cloud session produced ${item.kind}` };
  const tool = String(item.tool_name ?? "");
  const details = [event.detail, item.detail, item.details].flat().filter(Boolean);
  const commands = details.filter((d) => d.kind === "command").map((d) => String(d.text ?? ""));
  if (/device|machine|switch|remote_?box|computer_use|local_/i.test(tool)) return { kind: "device", why: `the session called the device tool ${tool}` };
  if (names.length) {
    if (commands.length) {
      if (commands.every((c) => onlyReads(c, names))) return null;
    } else if (!["completed", "failed"].includes(item.status)) {
      if (/^(bash|read|grep|glob)$/i.test(tool)) return null; // the command comes with a later event
    } else if (/^(read|grep|glob)$/i.test(tool) && names.some((n) => JSON.stringify([item.title, details]).includes(n))) return null;
  }
  return { kind: "cloud", why: `the cloud session ran ${tool || "an unknown tool"} itself` };
}
