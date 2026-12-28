// Compare local work only. This never launches Perplexity or contacts a model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]) + path.sep) : new URL("../", import.meta.url);
const { readCalls } = await import(new URL("toolcalls.mjs", root));
const { createChat } = await import(new URL("chat.mjs", root));
const { build } = await import(new URL("prompt.mjs", root));

const large = Array.from({ length: 10000 }, (_, i) => `const setting${i} = { label: "用户选项 ${i}" };\r\n`).join("");
const tools = [{ name: "Write", parameters: { type: "object", properties: { content: { type: "string" } } } }];
const block = `<tool_call>${JSON.stringify({ name: "Write", arguments: { content: "</tool_call>".repeat(600) } })}</tool_call>`;
const first = [{ role: "system", content: large }, { role: "user", content: "Summarize this." }];
const models = async () => [{ id: "fixture", efforts: [] }];
let cacheBytes;

async function conversation() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-bench-"));
  let turns = 0;
  const cli = { async run({ files, resume }) {
    assert.equal(resume, turns === 0 ? undefined : "thread");
    assert.equal(files.length, turns === 0 ? 1 : 0);
    const prefix = files[0] ? `READ: ${files[0].marks.join(",")}\n` : "";
    return { threadId: "thread", answer: `${prefix}Local synthetic reply number ${++turns}.` };
  } };
  try {
    const chat = createChat({ cli, models, limitOf: () => 2_000_000, sessionStore: path.join(dir, "store") });
    const messages = [...first];
    for (let i = 0; i < 10; i++) {
      const response = await chat({ model: "fixture", messages, tools });
      assert.equal(response.status, 200);
      messages.push((await response.json()).choices[0].message, { role: "user", content: `next ${i}` });
    }
    assert.equal(turns, 10);
    cacheBytes = fs.statSync(path.join(dir, "store")).size;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function median(fn, runs) {
  await fn();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  return +samples.sort((a, b) => a - b)[Math.floor(runs / 2)].toFixed(2);
}

console.log({
  runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`,
  systemChars: large.length,
  parse600LiteralClosingTagsMs: await median(() => assert.equal(readCalls(block, tools).calls.length, 1), 7),
  buildAttachmentMs: await median(() => assert.equal(build({ messages: first }, { maxChars: 2_000_000 }).files.length, 1), 9),
  tenTurnsWithDiskCacheMs: await median(conversation, 5),
  cacheBytes,
});
