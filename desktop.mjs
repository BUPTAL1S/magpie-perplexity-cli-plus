// Claude Desktop can assign a new CLI session ID inside one Code conversation.
// Only a direct edge in Desktop's own local index can identify its predecessor.
// A tool can also change the shell folder without changing the Code project.
// Never search transcripts or infer a link from paths, titles or similar text.
import fs from "node:fs/promises";
import path from "node:path";
import { localWindowsPath, windows } from "./platform.mjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (id) => typeof id === "string" && uuid.test(id);
const local = () => windows && localWindowsPath(process.env.LOCALAPPDATA ?? "")
  ? path.join(process.env.LOCALAPPDATA, "Claude-3p", "claude-code-sessions") : null;

// Only inspect the index; never open paths supplied in headers or messages.
// Validate both ends of a shell move, including between two subdirectories.
function shellMove(record, cwd, directory, since, from = record.cwd) {
  const root = record.cwd;
  const registered = (dir) => dir === root || (localWindowsPath(dir)
    && dir.startsWith(`${root}\\`) && record.shellFolders.includes(dir));
  if (typeof root !== "string" || !localWindowsPath(root) || root !== record.originCwd
    || root !== record.folderPlace?.cwd || root !== record.folderPlace?.realPath
    || root !== record.gitAnchorsFolderRealpath || record.lastAssistantCliSessionId !== record.cliSessionId
    || !Number.isSafeInteger(record.createdAt) || record.createdAt > since
    || !Array.isArray(record.shellFolders) || from === cwd || !registered(cwd) || !registered(from)) return;
  // Match the actual header encoding before rebuilding the earlier scope.
  // Magpie uses Go url.PathEscape, which preserves the drive colon.
  const escape = (s) => encodeURIComponent(s).replace(/%(24|26|2B|3A|3D|40)/g, decodeURIComponent)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const encode = [escape, encodeURIComponent, (s) => s].find((fn) => fn(cwd) === directory);
  if (encode) return { directory: encode(from), move: { from, to: cwd, ...(from === root ? {} : { root }) } };
}

function directEdge(record, session, since) {
  if (!Array.isArray(record.priorCliSessionIds) || !Array.isArray(record.rewindEdges)) return;
  const edge = record.rewindEdges.at(-1);
  if (edge?.child !== session || edge.cwd !== record.cwd || !validId(edge.forkPoint)
    || !validId(edge.parent) || edge.parent === session || record.priorCliSessionIds.at(-1) !== edge.parent
    || record.rewindEdges.some((e) => e !== edge && e?.child === session)
    || !Number.isSafeInteger(edge.at) || edge.at < since || edge.at > Date.now()) return;
  return edge;
}

// The two directory levels belong to Desktop, not the request. Bound the
// metadata work even on a profile with many archived chats. Fail closed on
// incomplete, ambiguous or unrecognized records, including live file changes.
async function previous(root, session, cwd, directory, since, from) {
  let parent, budget = 4 * 1024 * 1024, entries = 2048;
  const list = (dir) => fs.readdir(dir, { withFileTypes: true });
  if (!(await fs.lstat(root)).isDirectory()) return;
  for (const a of await list(root)) {
    if (--entries < 0) return;
    if (!a.isDirectory() || !uuid.test(a.name)) continue;
    const folder = path.join(root, a.name);
    for (const b of await list(folder)) {
      if (--entries < 0) return;
      if (!b.isDirectory() || !uuid.test(b.name)) continue;
      const dir = path.join(folder, b.name);
      for (const file of await list(dir)) {
        if (--entries < 0) return;
        if (!file.isFile() || !file.name.startsWith("local_") || !file.name.endsWith(".json")
          || !uuid.test(file.name.slice(6, -5))) continue;
        const name = path.join(dir, file.name), info = await fs.lstat(name);
        if (info.mtimeMs < since) continue;
        budget -= info.size;
        if (!info.isFile() || info.size > 512 * 1024 || budget < 0) return;
        const bytes = await fs.readFile(name), after = await fs.lstat(name);
        if (!after.isFile() || bytes.length !== info.size || after.size !== info.size
          || after.ino !== info.ino || after.mtimeMs !== info.mtimeMs) return;
        const record = JSON.parse(bytes.toString("utf8"));
        if (record.cliSessionId !== session) continue;
        if (parent || record.recordKind !== "ccd" || record.isArchived !== false
          || `${record.sessionId}.json` !== file.name) return;
        const edge = directEdge(record, session, since);
        if (record.cwd !== cwd || from) {
          const move = shellMove(record, cwd, directory, since, from);
          if (!move) return;
          // A rewind after a failed turn may change the ID while the tool
          // results still carry a shell change. Only a committed direct edge
          // can link those IDs. Never infer the child from a pending rewind.
          parent = edge && from && !record.pendingRewind
            ? { id: edge.parent, ...move, at: edge.at, crossId: true }
            : { id: session, ...move, at: info.mtimeMs };
          continue;
        }
        if (!edge) return;
        parent = { id: edge.parent, at: edge.at };
      }
    }
  }
  return parent;
}

// A gateway can join an environment reminder and the client's next instruction
// into one user message. Read only complete reminder blocks, never the text
// between them. Mixed messages need the explicit Claude environment heading.
export function environmentOf(m) {
  if (m.role !== "user" || !m.text.includes("Primary working directory: ")) return "";
  const blocks = m.text.split(/^<system-reminder>\r?\n/m), updates = [];
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i], end = block.search(/^<\/system-reminder>\r?$/m);
    if (end < 0) continue;
    const alone = blocks.length === 2 && !blocks[0] && block.slice(end) === "</system-reminder>";
    if (alone || /^# Environment update\r?\n/.test(block)) updates.push(block.slice(0, end));
  }
  return updates.join("\n");
}

// Delay all I/O until there is an exact, unused checkpoint worth checking.
export function desktopLookup(session, directory, scopeFor, root = local()) {
  if (!root || !validId(session) || !directory) return;
  let cwd;
  try { cwd = decodeURIComponent(directory); } catch { return; }
  if (!localWindowsPath(cwd)) return;
  return async (since, now) => {
    try {
      const prefix = `Primary working directory: ${cwd} (was `;
      const sources = new Set();
      const read = (text) => {
        for (const line of text.split(/\r?\n/)) {
          const value = line.startsWith(" - ") ? line.slice(3) : line;
          if (value.startsWith(prefix) && value.endsWith(")")) sources.add(value.slice(prefix.length, -1));
        }
      };
      if (now) {
        const cut = now.msgs.findLastIndex((m) => m.role === "assistant");
        if (cut >= 0 && now.msgs[cut].calls !== "[]") {
          read(now.system);
          for (const m of now.msgs.slice(cut + 1)) read(environmentOf(m));
        }
      }
      if (sources.size > 1) return;
      const [from] = sources;
      const parent = await previous(root, session, cwd, directory, since, from);
      if (parent) return { scope: scopeFor(parent.id, parent.directory ?? directory), at: parent.at,
        ...(parent.move ? { move: parent.move } : {}), ...(parent.crossId ? { crossId: true } : {}) };
    } catch { /* Desktop may be absent, writing the index or using a new format. */ }
  };
}
