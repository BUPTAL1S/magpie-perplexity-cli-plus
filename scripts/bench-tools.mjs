// Offline Claude Code style loop: mock model, mock Read calls, real session cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]) + path.sep) : new URL("../", import.meta.url);
const { createChat } = await import(new URL("chat.mjs", root));
const turns = Number(process.argv[3] ?? 500);
assert.ok(Number.isSafeInteger(turns) && turns >= 50 && turns <= 1000, "Choose 50–1000 turns");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-tools-"));
const sessionStore = path.join(dir, "sessions.store");
const messages = [{ role: "user", content: "Inspect files, in order." }];
const tools = [{ name: "Read", parameters: { type: "object", required: ["file_path"], properties: { file_path: { type: "string" } } } }];
let runs = 0, reloads = 0;
const ids = new Set();
const cli = { async run({ resume, files, text }) {
  assert.equal(resume, runs === 0 ? undefined : "fixture");
  assert.equal(files.length, 0);
  if (runs) {
    assert.ok(text.includes(`export const item${runs} =`));
    assert.ok(!text.includes(`export const item${runs - 1} =`));
    assert.ok(!text.includes("CORRECTION"));
  }
  const args = { file_path: `D:\\项目\\src\\part${++runs}.ts` };
  return { threadId: "fixture", answer: `<tool_call>${JSON.stringify({ name: "Read", arguments: args })}</tool_call>` };
} };

try {
  const start = performance.now(), times = [];
  let chat;
  for (let i = 1; i <= turns; i++) {
    const t = performance.now();
    if ((i - 1) % 100 === 0) {
      if (i > 1) reloads++;
      chat = createChat({ cli, models: async () => [{ id: "fixture", efforts: [] }], limitOf: () => 2_000_000, sessionStore });
    }
    const response = await chat({ model: "fixture", messages, tools }, undefined, "test");
    const body = await response.json();
    assert.equal(response.status, 200, body.error?.message);
    const message = body.choices[0].message;
    assert.equal(message.tool_calls.length, 1);
    const [call] = message.tool_calls;
    assert.equal(call.function.name, "Read");
    assert.equal(JSON.parse(call.function.arguments).file_path, `D:\\项目\\src\\part${i}.ts`);
    assert.ok(!ids.has(call.id));
    ids.add(call.id);
    messages.push(message, { role: "tool", tool_call_id: message.tool_calls[0].id, content: `export const item${i} = "${"example ".repeat(120)}";` });
    times.push(performance.now() - t);
  }
  assert.equal(runs, turns);
  console.log({ runtime: process.versions.bun ?? process.version, runs, reloads, totalMs: Math.round(performance.now() - start),
    medianLast50Ms: +times.slice(-50).sort((a, b) => a - b)[25].toFixed(2), cacheBytes: fs.statSync(sessionStore).size });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
