import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import plugin from "./index.mjs";
import http from "node:http";
import { fetchable, normalizeMedia } from "./media.mjs";
import { judge, stepName } from "./guard.mjs";
import { deflateSync } from "node:zlib";
import { createSessions } from "./sessions.mjs";
import { build, INLINE_CHARS, LINE_CHARS } from "./prompt.mjs";
import { readCalls, validate } from "./toolcalls.mjs";

for (const k of Object.keys(process.env)) if (/_proxy$/i.test(k)) delete process.env[k]; // tests choose their own route

const SHELL = { type: "function", function: { name: "shell", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } };
const CALL = '<tool_call>{"name":"shell","arguments":{"command":"uname -sm; hostname"}}</tool_call>';

// A stand-in CLI. Each exec takes the next step of `script` and logs its arguments and stdin.
// Unless s.read is false it emits a native read step for each attachment and prefixes the answer
// with the READ line a model would write after seeing every READ-CHECK code in the file.
const FAKE = `#!${process.execPath}
import fs from "node:fs"; import path from "node:path";
const dir = path.dirname(process.argv[1]), args = process.argv.slice(2), say = (o) => console.log(JSON.stringify(o));
if (args[1] === "models") { say({ models: [{ model: "m1", label: "M1", efforts: ["low", "medium"], default_effort: "medium" }] }); process.exit(); }
if (args[0] === "account") { say({ signed_in: !fs.existsSync(dir + "/out"), email: "a@b.c", capabilities: { plan: { tier: "pro" } } }); process.exit(); }
if (args[1] === "usage") { say({ balance: { credits: 12.345 }, included: { percent_used: 100 } }); process.exit(); }
if (args[1] === "session") { fs.appendFileSync(dir + "/session.log", args.join(" ") + "\\n"); say({ credits: fs.existsSync(dir + "/paid") ? 2 : 0 }); process.exit(); }
const input = fs.readFileSync(0, "utf8"), script = JSON.parse(fs.readFileSync(dir + "/script.json")), log = dir + "/log.jsonl";
const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").length : 0;
const files = args.flatMap((a, i) => a === "--attach" ? [args[i + 1]] : []).map((f) => [path.basename(f), fs.readFileSync(f, "utf8")]);
fs.appendFileSync(log, JSON.stringify({ args, input, files, cwd: process.cwd(), listing: fs.readdirSync("."), env: Object.keys(process.env) }) + "\\n");
const s = script[Math.min(n, script.length - 1)], resumed = args.includes("--resume");
process.on("SIGINT", () => { fs.writeFileSync(dir + "/stopped", ""); say({ type: "turn.cancelled" }); process.exit(130); });
if (s.lock) { fs.mkdirSync("l/x", { recursive: true }); fs.chmodSync("l", 0o000); }
for (const line of s.raw ?? []) console.log(line);
if (s.orphan) (await import("node:child_process")).spawn("/bin/sleep", ["8"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
if (!s.noStart) say({ type: "session.started", thread_id: "t" + n, resumed, target: s.target ?? (resumed ? null : "cloud") });
let marks = [];
if (s.read !== false) for (const [name, text] of files) {
  if (!/^context-/.test(name)) continue;
  if (!s.unread) for (const _ of input.match(/offset \\d+ limit \\d+/g) ?? [1]) say({ type: "item.completed", item: { kind: "step", tool_name: "read", status: "completed", title: "Reading " + name, detail: [{ kind: "note", text: name }] } });
  marks.push(...[...text.matchAll(/\\[READ-CHECK \\d+ of \\d+(?: \\(end of file\\))?: ([0-9a-f]+)\\]/g)].map((m) => m[1]));
}
for (const e of s.events ?? []) say(e);
if (s.hang) setInterval(() => {}, 1000);
else if (s.error) { say({ type: "error", code: s.error }); process.exitCode = 1; }
else {
  const prefix = marks.length && s.noRead !== true ? "READ:" + [...marks, ...(s.extra ?? [])].join(",") + (s.comma ? "," : "") + "\\n" : "";
  for (const m of s.grow ?? []) say({ type: "item.updated", item: { id: "a", kind: "answer_markdown", markdown: prefix + m } });
  say({ type: "item.completed", item: { id: "a", kind: "answer_markdown", markdown: prefix + s.answer } });
  say({ type: "turn.completed" });
  if (s.linger) { process.removeAllListeners("SIGINT"); process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
  if (s.asset) {
    const folder = args.find((a) => a.startsWith("--save-assets="))?.slice(14);
    fs.writeFileSync(path.join(folder, s.asset), Buffer.from(s.bytes ?? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    say({ type: "assets.saved", folder, files: [{ name: s.asset, path: path.join(folder, s.asset), saved: true, bytes: 70 }] });
  }
}
`;

async function setup(t, script, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-test-"));
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "script.json"), JSON.stringify(script));
  const p = await plugin({}, { bin, modelCache: path.join(dir, "models.json"), runLog: path.join(dir, "runs.jsonl"), sessionStore: path.join(dir, "sessions.store"), pplxHome: dir, chargeCheckMs: 10, ...options });
  t.after(async () => { await p.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const auth = async () => ({ type: "oauth", source: "perplexity-cli" });
  const loader = await p.auth.loader(auth);
  const log = () => fs.existsSync(path.join(dir, "log.jsonl")) ? fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const ask = (body, signal) => loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], ...body }), signal });
  return { p, dir, auth, log, ask };
}
const events = async (res) => (await res.text()).split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
const step = (command, tool_name = "bash") => ({ type: "item.started", item: { kind: "step", tool_name, status: "pending", detail: [{ kind: "command", text: command }] } });

test("tool call and return, whole reply, continuing the same session", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: "Darwin arm64" }]);
  const messages = [{ role: "system", content: "S-PROMPT" }, { role: "user", content: "which system" }];
  const one = await (await ask({ messages, tools: [SHELL] })).json();
  assert.equal(one.choices[0].finish_reason, "tool_calls");
  const m = one.choices[0].message;
  assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), { command: "uname -sm; hostname" });
  const two = await (await ask({ messages: [...messages, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "RESULT-1" }], tools: [SHELL] })).json();
  assert.equal(two.choices[0].message.content, "Darwin arm64");
  const [a, b] = log();
  assert.equal(a.args[a.args.indexOf("--device") + 1], "cloud");
  assert.ok(a.args.includes("--incognito") && !a.args.includes("--usage") && a.input.includes("S-PROMPT"));
  assert.deepEqual(a.listing, []);
  assert.equal(b.args[b.args.indexOf("--resume") + 1], "t0");
  assert.ok(b.input.includes("RESULT-1") && !b.input.includes("S-PROMPT"));
  assert.ok(!fs.existsSync(a.cwd), "temp folder is gone");
});

test("a changed history starts a new session with everything in it", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "one" }, { answer: "two" }]);
  await ask({});
  await ask({ messages: [{ role: "user", content: "edited" }, { role: "assistant", content: "one" }, { role: "user", content: "next" }] });
  assert.ok(!log()[1].args.includes("--resume"));
  assert.ok(log()[1].input.includes("edited"));
});

test("streamed tool call and streamed text", async (t) => {
  const { ask } = await setup(t, [{ answer: CALL }, { grow: ["He", "Hello"], answer: "Hello you" }]);
  const a = await events(await ask({ stream: true, tools: [SHELL], stream_options: { include_usage: true } }));
  assert.equal(a.find((e) => e.choices[0]?.delta.tool_calls).choices[0].delta.tool_calls[0].function.name, "shell");
  assert.ok(a.some((e) => e.choices[0]?.finish_reason === "tool_calls") && a.at(-1).usage.total_tokens > 0);
  const b = await events(await ask({ stream: true }));
  const deltas = b.map((e) => e.choices[0].delta.content).filter(Boolean);
  assert.equal(deltas.join(""), "Hello you");
  assert.ok(deltas.length > 1);
});

test("damaged call is corrected once in the same session, then refused", async (t) => {
  const bad = '<tool_call>{"name":"shell","arguments":{"command":"a}</tool_call>';
  const ok = await setup(t, [{ answer: bad }, { answer: CALL }]);
  assert.equal((await (await ok.ask({ tools: [SHELL] })).json()).choices[0].finish_reason, "tool_calls");
  assert.ok(ok.log()[1].args.includes("--resume") && ok.log()[1].input.includes("CORRECTION"));
  const no = await setup(t, [{ answer: bad }]);
  const r = await no.ask({ tools: [SHELL] });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).error.code, "tool_call_unreadable");
  assert.equal(no.log().length, 2);
});

test("required tool that never comes is an error", async (t) => {
  const { ask } = await setup(t, [{ answer: "no" }]);
  assert.equal((await (await ask({ tools: [SHELL], tool_choice: "required" })).json()).error.code, "tool_call_missing");
});

test("cloud command: stopped, retried once in a new session, never passed on", async (t) => {
  const cloud = { events: [step("uname -sm; hostname")], hang: true };
  const ok = await setup(t, [cloud, { answer: CALL }]);
  assert.equal((await (await ok.ask({ tools: [SHELL] })).json()).choices[0].finish_reason, "tool_calls");
  assert.ok(fs.existsSync(path.join(ok.dir, "stopped")));
  assert.ok(!ok.log()[1].args.includes("--resume"));
  const no = await setup(t, [cloud]);
  assert.equal((await (await no.ask({ tools: [SHELL] })).json()).error.code, "cloud_tool_used");
  assert.equal(no.log().length, 2);
});

test("even shell cat of the attachment is banned, while native read passes", async (t) => {
  assert.equal(judge(step("cat ~/.perplexity/attachments/x/context-01.txt"), { names: ["context-01.txt"] }).kind, "cloud");
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: "read", detail: [{ kind: "note", text: "context-01.txt" }] } }, { names: ["context-01.txt"] }), null);
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: "cite", detail: [] } }), null);
  assert.equal(judge({ type: "item.started", item: { kind: "step", tool_name: "web_search", detail: [] } }).kind, "cloud");
});

test("anything aimed at a device stops at once and isn't retried", async (t) => {
  for (const s of [{ target: "here", hang: true }, { events: [{ type: "interaction.requested", kind: "approval" }], hang: true }, { events: [step("ls", "switch_device")], hang: true }]) {
    const { ask, log } = await setup(t, [s]);
    assert.equal((await (await ask({})).json()).error.code, "device_execution_blocked");
    assert.equal(log().length, 1);
  }
});

test("long input rides one attachment with sentinels, the READ line is checked and stripped", async (t) => {
  const system = Array.from({ length: 9000 }, (_, i) => `第${i}条：规则文字`).join("\n");
  const messages = [{ role: "system", content: system }, { role: "user", content: "现在的问题" }];
  const ok = await setup(t, [{ answer: "done" }]);
  assert.equal((await ok.ask({ messages })).status, 200);
  const [l] = ok.log();
  assert.ok(l.input.length <= INLINE_CHARS + 200 && l.input.includes("现在的问题") && l.input.includes("READ:"), "guide asks for the READ line");
  assert.equal(l.files.length, 1);
  assert.match(l.files[0][0], /^context-01\.txt$/);
  const codes = l.files[0][1].match(/\[READ-CHECK/g);
  assert.equal(codes.length, 12, "eleven sentinels plus the end mark");
  assert.ok(l.files[0][1].replace(/\n\[READ-CHECK[^\n]*\]\n/g, "").includes(system), "the content is whole");
  assert.equal((await ok.ask({ messages })).status, 200);
  // no READ line at all → retried once, then refused
  const no = await setup(t, [{ answer: "done", noRead: true }]);
  assert.equal((await (await no.ask({ messages })).json()).error.code, "context_not_read");
  assert.equal(no.log().length, 2);
  // over the limit nothing is sent
  const r = await ok.ask({ messages: [{ role: "user", content: "x".repeat(3_000_001) }] });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, "context_length_exceeded");
});

test("client leaving, streamed or not, stops the CLI", async (t) => {
  for (const stream of [false, true]) {
    const { ask, dir, log } = await setup(t, [{ hang: true }]);
    const c = new AbortController();
    const going = ask({ stream }, c.signal).catch(() => {});
    while (!log().length) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    c.abort();
    await going;
    assert.ok(fs.existsSync(path.join(dir, "stopped")));
  }
});

test("timeout, unload and the concurrency cap", async (t) => {
  const slow = await setup(t, [{ hang: true }], { timeoutMs: -4500 });
  assert.equal((await slow.ask({})).status, 504);
  const { p, ask, log, dir } = await setup(t, [{ hang: true }], { maxConcurrent: 1 });
  const both = [ask({}), ask({})];
  while (!log().length) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(log().length, 1);
  await p.dispose();
  assert.ok((await Promise.all(both)).every((r) => r.status >= 500));
  assert.ok(fs.existsSync(path.join(dir, "stopped")));
});

test("CLI errors keep their meaning, and stopOnCredits stops further sends only when set", async (t) => {
  for (const [code, status] of [["sign_in_required", 401], ["rate_limited", 429], ["credits_exhausted", 402]]) {
    const { ask, log } = await setup(t, [{ error: code }]);
    assert.equal((await ask({ stream: true })).status, status);
    assert.equal(log().length, 1);
  }
  const off = await setup(t, [{ answer: "ok" }]);
  fs.writeFileSync(path.join(off.dir, "paid"), "");
  await off.ask({});
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await off.ask({})).status, 200, "without stopOnCredits everything still sends");
  const { ask, dir, log } = await setup(t, [{ answer: "ok" }], { stopOnCredits: true });
  fs.writeFileSync(path.join(dir, "paid"), "");
  await ask({});
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await ask({})).status, 402);
  assert.equal(log().length, 1);
});

test("sign-in, models and usage", async (t) => {
  const { p, dir, auth } = await setup(t, []);
  const catalog = await p.provider.models();
  assert.deepEqual(Object.keys(catalog), ["m1"]);
  assert.equal(catalog.m1.limit.context, 1_000_000, "default context is 1M tokens");
  const sign = async () => (await p.auth.methods[0].authorize()).callback();
  assert.equal((await sign()).accountId, "a@b.c");
  const u = await p.auth.usage(auth);
  assert.equal(u.windows[0].display, "12.35");
  assert.ok(u.windows.every((w) => w.aside));
  fs.writeFileSync(path.join(dir, "out"), "");
  assert.equal((await sign()).type, "failed");
  assert.equal((await p.auth.usage(auth)).signIn, "expired");
});

test("secrets in the environment don't reach the CLI", async (t) => {
  process.env.SOME_API_KEY = "x";
  const { ask, log } = await setup(t, [{ answer: "ok" }]);
  await ask({});
  assert.ok(!log()[0].env.includes("SOME_API_KEY"));
});

test("guard judgements", () => {
  const n = ["context-01.txt"];
  assert.equal(judge(step("curl x"), { names: n }).kind, "cloud");
  assert.equal(judge({ type: "item.completed", item: { kind: "subagent" } }).kind, "cloud");
  assert.equal(judge({ type: "session.started", target: null, resumed: true }).kind, "device");
  assert.equal(judge({ type: "session.started", target: null, resumed: true }, { resumed: true }), null);
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: "generate_image", detail: [{ kind: "note", text: "x" }] } }), null);
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: null, detail: [{ kind: "note", text: "thinking" }] } }), null);
  assert.equal(judge({ type: "item.completed", item: { kind: "artifact", title: "out.png" } }), null);
});

test("tool call parsing and schema validation", () => {
  const tools = [{ name: "shell", parameters: { required: ["command"], properties: { command: { type: "string" } } } }];
  const args = (s) => JSON.parse(readCalls(s, tools).calls[0].function.arguments).command;
  assert.equal(args('<tool_call>{"name":"shell","arguments":{"command":"a\nb"}}</tool_call>'), "a\nb");
  assert.equal(args('<tool_call>{"name":"shell","arguments":{"command":"echo </tool_call>"}}</tool_call>'), "echo </tool_call>");
  assert.equal(args('<tool_call>```json\n{"name":"shell","arguments":"{\\"command\\":\\"x\\"}"}\n```</tool_call>'), "x");
  assert.equal(readCalls(`先看一下。${CALL}${CALL}`, tools).calls.length, 1, "identical blocks dedupe to one call");
  assert.equal(readCalls(`先看一下。${CALL}<tool_call>{"name":"shell","arguments":{"command":"ls"}}</tool_call>`, tools).calls.length, 2);
  assert.ok(readCalls('<tool_call>{"name":"rm","arguments":{}}</tool_call>', tools).broken);
  assert.ok(readCalls('<tool_call>{"name":"shell","arguments":{}}</tool_call>', tools).broken, "missing required argument");
  assert.equal(readCalls("a < b", tools).text, "a < b");
});

test("lenient coercion fixes quoted primitives", () => {
  const schema = { type: "object", properties: { n: { type: "integer" }, ok: { type: "boolean" }, items: { type: "array" } } };
  const r = validate({ n: "42", ok: "true", items: "[1,2]" }, schema);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(r.args, { n: 42, ok: true, items: [1, 2] });
  const bad = validate({ n: "not a number" }, schema);
  assert.ok(bad.errors.length > 0);
});

test("stop sequences cut the visible answer", async (t) => {
  const { ask } = await setup(t, [{ answer: "第一句。第二句。第三句。" }]);
  const one = await (await ask({ stop: ["第二"] })).json();
  assert.equal(one.choices[0].message.content, "第一句。");
  const two = await (await ask({ stop: "没有匹配" })).json();
  assert.equal(two.choices[0].message.content, "第一句。第二句。第三句。");
});

test("response_format json_object is validated and retried once", async (t) => {
  const fmt = { type: "json_object" };
  const ok = await setup(t, [{ answer: '{"a": 1}' }]);
  const one = await (await ok.ask({ response_format: fmt })).json();
  assert.equal(one.choices[0].message.content, '{"a": 1}');
  assert.ok(ok.log()[0].input.includes("valid JSON"), "the model was told");
  const fix = await setup(t, [{ answer: "not json at all" }, { answer: '{"fixed": true}' }]);
  const two = await (await fix.ask({ response_format: fmt })).json();
  assert.equal(two.choices[0].message.content, '{"fixed": true}');
  assert.ok(fix.log()[1].input.includes("CORRECTION"));
  const no = await setup(t, [{ answer: "nope" }]);
  assert.equal((await (await no.ask({ response_format: fmt })).json()).error.code, "json_invalid");
});

test("response_format json_schema validates types", async (t) => {
  const fmt = { type: "json_schema", json_schema: { name: "out", schema: { type: "object", properties: { answer: { type: "integer" } }, required: ["answer"] } } };
  const ok = await setup(t, [{ answer: '{"answer": 42}' }]);
  assert.equal((await ok.ask({ response_format: fmt })).status, 200);
  const no = await setup(t, [{ answer: '{"answer": "abc"}' }]);
  assert.equal((await (await no.ask({ response_format: fmt })).json()).error.code, "json_invalid");
});

test("a data-url image becomes an attachment and is announced as vision input", async (t) => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
  const { ask, log } = await setup(t, [{ answer: "看到了" }]);
  const messages = [{ role: "user", content: [{ type: "text", text: "这张图里有什么" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] }];
  assert.equal((await ask({ messages })).status, 200);
  const [l] = log();
  assert.equal(l.files.length, 1);
  assert.match(l.files[0][0], /^att-[0-9a-f]{8}\.png$/);
  assert.ok(l.input.includes(`[image ${l.files[0][0]}]`), "the tag sits in the text");
  assert.ok(l.input.includes("media given as input"), "the rules announce it");
  const continued = await ask({ messages: [...messages, { role: "assistant", content: "看到了" }, { role: "user", content: [{ type: "text", text: "再看这张" }, { type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(20, 9)]).toString("base64")}` } }] }] });
  assert.equal(continued.status, 200);
  const [, b] = log();
  assert.ok(b.args.includes("--resume"), "second turn resumes");
  assert.equal(b.files.length, 1, "only the new image is attached again");
  assert.match(b.files[0][0], /^att-[0-9a-f]{8}\.png$/);
});

test("a pdf input becomes a document attachment", async (t) => {
  const pdf = Buffer.from("%PDF-1.4 fake content here");
  const { ask, log } = await setup(t, [{ answer: "读到了" }]);
  const messages = [{ role: "user", content: [{ type: "text", text: "总结这份文档" }, { type: "file", file: { file_data: `data:application/pdf;base64,${pdf.toString("base64")}`, filename: "report.pdf" } }] }];
  assert.equal((await ask({ messages })).status, 200);
  const [l] = log();
  assert.equal(l.files.length, 1);
  assert.match(l.files[0][0], /^att-[0-9a-f]{8}\.pdf$/);
  assert.ok(l.input.includes(`[file ${l.files[0][0]}]`));
});

test("sessions survive a plugin reload", async (t) => {
  const s = await setup(t, [{ answer: "第一个回答，内容足够长可以区分不同对话，测试用。" }, { answer: "续上了" }]);
  await s.ask({ messages: [{ role: "user", content: "问题一" }] });
  await s.p.dispose();
  const p2 = await plugin({}, { bin: path.join(s.dir, "fake.mjs"), modelCache: path.join(s.dir, "models.json"), runLog: path.join(s.dir, "runs.jsonl"), sessionStore: path.join(s.dir, "sessions.store"), pplxHome: s.dir, chargeCheckMs: 10 });
  t.after(async () => p2.dispose());
  const loader2 = await p2.auth.loader(s.auth);
  const ask2 = (body) => loader2.fetch("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "问题一" }, { role: "assistant", content: "第一个回答，内容足够长可以区分不同对话，测试用。" }, { role: "user", content: "问题二" }], ...body }) });
  assert.equal((await ask2({})).status, 200);
  assert.ok(s.log()[1].args.includes("--resume"), "reloaded plugin still resumes");
});

test("parallel_tool_calls false still keeps the session", async (t) => {
  const { ask, log } = await setup(t, [{ answer: `${CALL}<tool_call>{"name":"shell","arguments":{"command":"ls"}}</tool_call>` }, { answer: "续上了" }]);
  const messages = [{ role: "user", content: "go" }];
  const one = await (await ask({ messages, tools: [SHELL], parallel_tool_calls: false })).json();
  assert.equal(one.choices[0].message.tool_calls.length, 1, "only one call is emitted");
  const m = one.choices[0].message;
  const two = await ask({ messages: [...messages, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "R" }], tools: [SHELL], parallel_tool_calls: false });
  assert.equal(two.status, 200);
  assert.ok(log()[1].args.includes("--resume"), "the sliced conversation still resumes");
});

test("internal pplx links are stripped from answers", async (t) => {
  const { ask } = await setup(t, [{ answer: "结果是 [apple banana cherry](pplx://action/claim?id=1) 和 pplx://action/other" }]);
  const one = await (await ask({})).json();
  assert.equal(one.choices[0].message.content, "结果是 apple banana cherry 和");
});

test("a generated image is embedded inline, and echoes back as vision on a restart", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "画好了", asset: "circle.png" }, { answer: "第二个回答，内容够长可以区分对话。" }, { answer: "第三个回答" }]);
  const one = await (await ask({ messages: [{ role: "user", content: "画个圆" }] })).json();
  const content = one.choices[0].message.content;
  assert.match(content, /^画好了\n\n!\[circle\.png\]\(data:image\/png;base64,/);
  const history = [{ role: "user", content: "画个圆" }, one.choices[0].message];
  const two = await ask({ messages: [...history, { role: "user", content: "改一改" }] });
  assert.equal(two.status, 200);
  const [, b] = log();
  assert.ok(b.args.includes("--resume") && b.files.length === 0, "a continuation sends no attachments again");
  assert.ok(!b.input.includes("base64,"), "no base64 noise in the prompt");
  // different history misses the session: the fresh start re-attaches the echoed image as pixels
  const three = await ask({ messages: [{ role: "user", content: "重新画" }, one.choices[0].message, { role: "user", content: "改一改" }] });
  assert.equal(three.status, 200);
  const [, , c] = log();
  assert.ok(!c.args.includes("--resume"));
  assert.equal(c.files.length, 1, "the echoed image is an attachment again");
  assert.match(c.files[0][0], /^att-[0-9a-f]{8}\.png$/);
  assert.ok(c.input.includes(`[image ${c.files[0][0]}]`) && !c.input.includes("base64,"), "tag in the text, pixels in the file");
});

test("unreadable image urls are mentioned, never dropped silently", () => {
  assert.match(build({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }, { maxChars: 1e5 }).text, /image_url part omitted/);
});

const R1 = "第一个回答：这是一段足够长、能够区分不同对话的回复内容，用来测试接续。编号甲。";
const LONG = `${R1}${"这一段只是为了让回复更长，长到不可能是一句客套话。".repeat(4)}`;
const clock = (at) => ({ role: "system", content: `规则一：保持简短。\n当前时间：${at}\n规则二：用中文。` });
const user = (content) => ({ role: "user", content });
const bot = (content) => ({ role: "assistant", content });

// A finished tool call: its ID is what proves that an edited conversation is still the same one.
const called = async (ask, messages) => {
  const m = (await (await ask({ messages, tools: [SHELL] })).json()).choices[0].message;
  return [m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "R" }];
};

test("three turns resume while the clock and a memory note move, and the model is told", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: LONG }, { answer: "第三个回答" }]);
  const done = await called(ask, [clock("10:00"), user("问题一")]);
  await ask({ messages: [clock("10:01"), user("问题一"), ...done], tools: [SHELL] });
  await ask({ messages: [clock("10:02"), user("问题一\n（记忆：新增一条）"), ...done, bot(LONG), user("问题三")], tools: [SHELL] });
  const [, b, c] = log();
  assert.equal(b.args[b.args.indexOf("--resume") + 1], "t0");
  assert.equal(c.args[c.args.indexOf("--resume") + 1], "t1");
  assert.ok(b.input.includes("+ 当前时间：10:01") && b.input.includes("- 当前时间：10:00"));
  assert.ok(!b.input.includes("规则二") && !b.input.includes("问题一"));
  assert.ok(c.input.includes("（记忆：新增一条）") && c.input.includes("问题三") && !c.input.includes("一句客套话"));
});

test("without a tool call to prove it, an edited user message starts a new session with everything in it", async (t) => {
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
  await ask({ messages: [clock("10:00"), user("问题一")] });
  await ask({ messages: [clock("10:00"), user("问题一，改过"), bot(LONG), user("问题二")] });
  const b = last(log);
  assert.ok(!resumedFrom(b) && b.input.includes("问题一，改过") && b.input.includes(LONG) && b.input.includes("问题二"));
});

test("another conversation, an edited reply or a doubtful match never resumes", async (t) => {
  const { ask, log } = await setup(t, [{ answer: R1 }, { answer: "x" }, { answer: "好" }, { answer: "y" }]);
  await ask({ messages: [clock("10:00"), user("问题一")] });
  await ask({ messages: [clock("10:00"), user("问题一"), bot(R1.replace("甲", "乙")), user("问题二")] });
  await ask({ messages: [clock("11:00"), user("嗨")] });
  await ask({ messages: [clock("12:00"), user("嗨"), bot("好"), user("继续")] });
  for (const i of [1, 3]) assert.ok(!log()[i].args.includes("--resume"), String(i));
});

test("the cloud compacting a long session is let through, and the resume holds", async (t) => {
  const compact = { type: "item.completed", item: { kind: "step", tool_name: "compact_context", title: "x", status: "completed" } };
  assert.equal(judge(compact), null);
  assert.equal(judge({ ...compact, item: { ...compact.item, detail: [{ kind: "command", text: "ls" }] } }).kind, "cloud");
  const { ask, log } = await setup(t, [{ answer: R1 }, { events: [compact], answer: "第二个回答" }]);
  await ask({ messages: [user("问题一")] });
  const r = await (await ask({ messages: [user("问题一"), bot(R1), user("问题二")] })).json();
  assert.equal(r.choices[0].message.content, "第二个回答");
  assert.equal(log().length, 2);
  assert.ok(log()[1].args.includes("--resume"));
});

test("a stopped run logs the tool's name and nothing it was given", async (t) => {
  const { ask, dir } = await setup(t, [{ events: [step("cat SECRET-ARG", "bash")], hang: true }, { answer: "ok" }]);
  await ask({});
  const text = fs.readFileSync(path.join(dir, "runs.jsonl"), "utf8"), [a, b] = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(a.stoppedBy, "bash");
  assert.ok(!("stoppedBy" in b) && !text.includes("SECRET-ARG"));
});

test("a passing user message the client drops afterwards: resumed, and the model is told it is gone", async (t) => {
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "第二个回答，也足够长，用来确认是同一个对话" }, { answer: "第三个回答" }]);
  await ask({ messages: [user("问题一"), user("PASSING-1 记忆块")] });
  const two = [user("问题一"), bot(LONG), user("问题二")];
  await ask({ messages: [...two, user("PASSING-2 记忆块")] });
  await ask({ messages: [...two, bot("第二个回答，也足够长，用来确认是同一个对话"), user("问题三"), user("PASSING-3 记忆块")] });
  const [, b, c] = log();
  assert.equal(b.args[b.args.indexOf("--resume") + 1], "t0");
  assert.equal(c.args[c.args.indexOf("--resume") + 1], "t1");
  assert.ok(b.input.includes("withdrew") && b.input.includes("PASSING-1") && b.input.includes("PASSING-2") && b.input.includes("问题二"));
  assert.ok(c.input.includes("withdrew") && c.input.includes("PASSING-2") && c.input.includes("PASSING-3") && !c.input.includes("PASSING-1"));
});

test("a missing message anywhere else, or a different reply, still starts afresh", async (t) => {
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "x" }, { answer: LONG }, { answer: "y" }]);
  await ask({ messages: [user("问题一"), user("附加")] });
  await ask({ messages: [user("问题一"), bot(LONG.replace("甲", "乙")), user("问题二")] }); // another reply
  await ask({ messages: [user("别的"), bot("早先的回答"), user("问题一")] });
  await ask({ messages: [user("别的"), user("问题一"), bot(LONG), user("问题二")] }); // a reply went missing, not a passing message
  for (const i of [1, 3]) assert.ok(!log()[i].args.includes("--resume"), String(i));
});

const resumedFrom = (l) => (l.args.includes("--resume") ? l.args[l.args.indexOf("--resume") + 1] : null);
const last = (log) => log().at(-1);

test("a passing message dropped only after the tool calls that followed it", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: LONG }, { answer: "ok" }]);
  const first = [user("问题一"), user("PASSING-1 记忆块")];
  const m = (await (await ask({ messages: first, tools: [SHELL] })).json()).choices[0].message;
  const result = { role: "tool", tool_call_id: m.tool_calls[0].id, content: "RESULT-1" };
  await ask({ messages: [...first, m, result], tools: [SHELL] });
  await ask({ messages: [user("问题一"), m, result, bot(LONG), user("问题二"), user("PASSING-2")], tools: [SHELL] });
  assert.equal(resumedFrom(last(log)), "t1");
  assert.ok(last(log).input.includes("withdrew") && last(log).input.includes("PASSING-1") && !last(log).input.includes("RESULT-1"));
});

test("dropping a message needs more proof than a stock greeting, and never picks between two chats", async (t) => {
  const greeting = "Hello! How can I help you today with your work?";
  const a = await setup(t, [{ answer: greeting }, { answer: "ok" }]);
  await a.ask({ messages: [user("hi"), user("MEMORY of chat A")] });
  await a.ask({ messages: [user("hi"), bot(greeting), user("next")] });
  assert.equal(resumedFrom(last(a.log)), null);
  const b = await setup(t, [{ answer: LONG }, { answer: LONG }, { answer: "ok" }]);
  await b.ask({ messages: [user("hi"), user("MEMORY of chat A")] });
  await b.ask({ messages: [user("hi"), user("MEMORY of chat B")] });
  await b.ask({ messages: [user("hi"), bot(LONG), user("next")] });
  assert.equal(resumedFrom(last(b.log)), null);
  assert.equal(runsOf(b.dir).at(-1).miss, "ambiguous");
});

test("a session that missed some turns is resumed with all of them, and told they aren't its own", async (t) => {
  const { ask, log, dir } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
  const head = [user(`问题一${"。".repeat(400)}`), bot(LONG)];
  await ask({ messages: head.slice(0, 1) });
  await ask({ messages: [...head, user("问题二"), bot("OTHER-MODEL 的回答"), user("问题三")] });
  const l = last(log);
  assert.equal(resumedFrom(l), "t0");
  assert.ok(["问题二", "OTHER-MODEL", "问题三", "1 assistant message"].every((s) => l.input.includes(s)) && !l.input.includes("问题一"));
  assert.equal(runsOf(dir).at(-1).how.behind, 2);
});

test("missed turns: another reply, a removed message, a regenerated reply or a mostly new talk start afresh", async (t) => {
  const q = `问题一${"。".repeat(400)}`, tail = [user("问题二"), bot("别处的回答"), user("问题三")];
  for (const [name, messages] of Object.entries({
    "another reply": [user(q), bot(LONG.replace("甲", "乙")), ...tail],
    "a removed message": [bot(LONG), ...tail],
    "an added message": [user(q), user("插入"), bot(LONG), ...tail],
    "another question": [user("完全不同的开头"), bot(LONG), ...tail],
    "mostly new": [user(q), bot(LONG), user("长".repeat(9000)), bot("别处的回答"), user("问题三")],
  })) {
    const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
    await ask({ messages: [user(q)] });
    await ask({ messages });
    assert.equal(resumedFrom(last(log)), null, name);
  }
  // the second reply is regenerated elsewhere: the session that wrote the first version isn't used again
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "第一版回答" }, { answer: "ok" }]);
  await ask({ messages: [user(q)] });
  await ask({ messages: [user(q), bot(LONG), user("问题二")] });
  await ask({ messages: [user(q), bot(LONG), user("问题二"), bot("第二版回答"), user("问题三")] });
  assert.equal(resumedFrom(last(log)), null);
});

async function leaveDuring(s, body) {
  const before = s.log().length, c = new AbortController(), going = s.ask(body, c.signal).catch(() => {});
  while (s.log().length === before) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200));
  c.abort();
  await going;
}

test("a stopped or failed turn keeps its session taken", async (t) => {
  for (const step of [{ hang: true }, { error: "service_unavailable" }]) {
    const s = await setup(t, [{ answer: LONG }, step, { answer: "ok" }]);
    const next = { messages: [user("问题一"), bot(LONG), user("问题二")] };
    await s.ask({ messages: [user("问题一")] });
    if (step.hang) await leaveDuring(s, next); else await s.ask(next);
    await s.ask(next);
    assert.equal(resumedFrom(last(s.log)), null);
    assert.equal(runsOf(s.dir).at(-1).miss, "already_taken");
  }
});

test("a turn that never left the queue leaves its session untouched", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: "ok" }], { maxConcurrent: 1 });
  await s.ask({ messages: [user("问题一")] });
  const next = { messages: [user("问题一"), bot(LONG), user("问题二")] };
  const block = new AbortController(), blocking = s.ask({ messages: [user("占位")] }, block.signal).catch(() => {});
  while (s.log().length < 2) await new Promise((r) => setTimeout(r, 20));
  const c = new AbortController(), queued = s.ask(next, c.signal).catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  c.abort(); await queued;
  block.abort(); await blocking;
  await s.ask(next);
  assert.equal(resumedFrom(last(s.log)), "t0");
});

test("a fresh start after tool results holds the calls and results too", () => {
  const messages = [user("U-ONE"), { role: "assistant", content: "A-TWO", tool_calls: [{ id: "x", type: "function", function: { name: "shell", arguments: '{"command":"C-ARG"}' } }] }, { role: "tool", tool_call_id: "x", content: "T-THREE" }];
  const r = build({ messages, tools: [SHELL] }, { maxChars: 1e5 });
  for (const s of ["U-ONE", "A-TWO", "C-ARG", "T-THREE"]) assert.equal(r.text.split(s).length, 2, s);
  assert.throws(() => build({ messages: [messages[0], messages[1], { ...messages[2], content: "x".repeat(2e5) }] }, { maxChars: 1e5 }), { code: "context_length_exceeded" });
});

test("the same greeting under other instructions is another conversation", async (t) => {
  const greeting = "Hello! How can I help you today?";
  const { ask, log } = await setup(t, [{ answer: greeting }, { answer: "ok" }]);
  await ask({ messages: [{ role: "system", content: "Project A.\nSecret plan A." }, user("hi")] });
  await ask({ messages: [{ role: "system", content: "Project B.\nOther plan B." }, user("hi"), bot(greeting), user("next")] });
  assert.equal(resumedFrom(last(log)), null);
});

test("a tie between two sessions isn't settled by a third, worse one", async (t) => {
  const s = await setup(t, [{ answer: LONG }]);
  for (const system of ["规则\n甲\n乙\n丙", "规则\n甲\n乙\n丁", "完全不同"]) await s.ask({ messages: [{ role: "system", content: system }, user("hi")] });
  await s.ask({ messages: [{ role: "system", content: "规则\n甲\n乙\n戊" }, user("hi"), bot(LONG), user("next")] });
  assert.equal(resumedFrom(last(s.log)), null);
});

test("two inline files that only share their size and first bytes are different content", async (t) => {
  const data = (c) => `data:application/x-thing;base64,${"A".repeat(200)}${c.repeat(200)}`;
  const { ask, log } = await setup(t, [{ answer: "好" }, { answer: "ok" }]);
  await ask({ messages: [user(data("B"))] });
  await ask({ messages: [user(data("C")), bot("好"), user("继续")] });
  assert.equal(resumedFrom(last(log)), null);
});

test("changed tool definitions are sent to the resumed session", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: "ok" }]);
  const messages = [user("查一下")];
  const m = (await (await ask({ messages, tools: [SHELL] })).json()).choices[0].message;
  const other = { type: "function", function: { name: "other_tool", parameters: { type: "object" } } };
  await ask({ messages: [...messages, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "R" }], tools: [SHELL, other] });
  const b = log()[1];
  assert.ok(b.args.includes("--resume") && b.input.includes("new or changed") && b.input.includes("other_tool"));
});

test("long input, first and resumed: one attachment each, contents whole", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: "完成" }]);
  const system = Array.from({ length: 9000 }, (_, i) => `第${i}条：规则文字 rule 😀`).join("\n");
  const result = Array.from({ length: 8000 }, (_, i) => `行${i}：输出内容`).join("\n");
  const messages = [{ role: "system", content: system }, user("开始")];
  const m = (await (await ask({ messages, tools: [SHELL] })).json()).choices[0].message;
  assert.equal((await ask({ messages: [...messages, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: result }], tools: [SHELL] })).status, 200);
  const [a, b] = log();
  assert.ok(b.args.includes("--resume"));
  assert.deepEqual([a.files.map((f) => f[0]), b.files.map((f) => f[0])], [["context-01.txt"], ["context-02.txt"]]);
  for (const [run, want] of [[a, system], [b, result]]) {
    assert.ok(run.files[0][1].replace(/\n\[READ-CHECK[^\n]*\]\n/g, "").includes(want));
  }
});

const CALL2 = '<tool_call>{"name":"shell","arguments":{"description":"d","command":"ls"}}</tool_call>';
const runsOf = (dir) => fs.readFileSync(path.join(dir, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
async function toolTurn(t) {
  const s = await setup(t, [{ answer: CALL2 }, { answer: "ok" }]);
  const messages = [user("go")];
  const shell2 = { type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } } } };
  const m = (await (await s.ask({ messages, tools: [shell2] })).json()).choices[0].message;
  const next = (reply, result = "R") => s.ask({ messages: [...messages, reply, { role: "tool", tool_call_id: reply.tool_calls[0].id, content: result }], tools: [shell2] });
  const recorded = (args, id) => ({ ...m, tool_calls: m.tool_calls.map((c) => ({ ...c, id: id ?? c.id, function: { ...c.function, arguments: args } })) });
  return { ...s, m, next, recorded };
}

test("reordered argument keys are the same call", async (t) => {
  const { log, next, recorded } = await toolTurn(t);
  await next(recorded('{ "command": "ls", "description": "d" }'));
  assert.ok(log()[1].args.includes("--resume") && !log()[1].input.includes("CHANGES SINCE"));
});

test("arguments the client rewrote are resumed and told to the model", async (t) => {
  const { log, next, recorded, dir } = await toolTurn(t);
  await next(recorded('{"command":"ls -a","timeout":5}'));
  assert.ok(log()[1].args.includes("--resume") && log()[1].input.includes("other arguments") && log()[1].input.includes("ls -a"));
  assert.equal(runsOf(dir)[1].changed[0].field, "calls");
});

test("another call ID is another conversation, and the log says where without content", async (t) => {
  const { log, next, recorded, dir } = await toolTurn(t);
  await next(recorded('{"command":"ls","description":"d"}', "call_000000000000000000000000"));
  assert.ok(!log()[1].args.includes("--resume"));
  const r = runsOf(dir)[1];
  assert.deepEqual([r.miss, r.diff.i, r.diff.role, r.diff.field, r.diff.held.length, r.diff.now.length], ["history_differs", 1, "assistant", "calls", 2, 2]);
});

test("a session already handed out is named as such", async (t) => {
  const { log, next, m, dir } = await toolTurn(t);
  await next(m);
  await next(m);
  assert.ok(!log()[2].args.includes("--resume"));
  assert.equal(runsOf(dir)[2].miss, "already_taken");
});

test("huge client tool definitions move to the attachment instead of failing", async (t) => {
  // Many tools whose JSON schemas dwarf the 36k inline limit.
  const big = Array.from({ length: 40 }, (_, i) => ({
    type: "function",
    function: {
      name: `tool_${i}`,
      description: `Tool number ${i}. ${"Detailed description text for the tool. ".repeat(60)}`,
      parameters: { type: "object", properties: Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`param_${j}`, { type: "string", description: "argument description ".repeat(30) }])), required: ["param_0"] },
    },
  }));
  const bigCall = '<tool_call>{"name":"tool_0","arguments":{"param_0":"x"}}</tool_call>';
  const { ask, log } = await setup(t, [{ answer: bigCall }]);
  const res = await ask({ messages: [{ role: "system", content: "你是一个助手。" }, { role: "user", content: "请运行一个命令。" }], tools: big });
  assert.equal(res.status, 200);
  const one = await res.json();
  assert.equal(one.choices[0].finish_reason, "tool_calls");
  const [l] = log();
  assert.ok(l.input.length <= INLINE_CHARS + 800, `inline prompt stays under the limit, got ${l.input.length}`);
  assert.equal(l.files.length, 1, "one attachment");
  assert.match(l.files[0][1], /== CLIENT TOOL DEFINITIONS \(reference\) ==/, "definitions ride the file");
  assert.ok(l.files[0][1].includes("tool_39") && l.files[0][1].includes("param_9"), "every tool and schema field is in the file");
  assert.ok(l.input.includes("tool_39"), "names stay inline so the model knows what exists");
  assert.ok(l.input.includes("READ:"), "read verification guide is present");
  assert.ok(!l.input.includes("param_9"), "the giant schema itself is not inline");
  // a follow-up resumes and the changed tool definitions still fit
  const m = one.choices[0].message;
  const next = await ask({ messages: [{ role: "system", content: "你是一个助手。" }, { role: "user", content: "请运行一个命令。" }, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "ok" }], tools: big });
  assert.equal(next.status, 200);
  assert.ok(log()[1].args.includes("--resume"));
});

test("a huge response_format schema also moves to the attachment, and the READ line is stripped before JSON validation", async (t) => {
  const schema = { type: "object", properties: Object.fromEntries(Array.from({ length: 700 }, (_, j) => [`field_${j}`, { type: "string", description: "schema field description ".repeat(5) }])), required: ["field_0"] };
  const fmt = { type: "json_schema", json_schema: { name: "big", schema } };
  const { ask, log } = await setup(t, [{ answer: '{"field_0":"x"}' }]);
  const res = await ask({ messages: [{ role: "user", content: "给我 JSON。" }], response_format: fmt });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(JSON.parse(j.choices[0].message.content).field_0, "x");
  const [l] = log();
  assert.ok(l.files.length === 1 && l.files[0][1].includes("schema field description"), "schema went to the file");
  assert.ok(l.input.length <= INLINE_CHARS + 800);
});


test("contextChars opts into a higher measured context ceiling", async (t) => {
  const { p } = await setup(t, [], { contextChars: 4_500_000 });
  assert.equal((await p.provider.models()).m1.limit.context, 2_250_000);
});

const within = (ms, promise) => Promise.race([promise, new Promise((r) => setTimeout(r, ms, "hung"))]);

test("a CLI that never exits after the finished turn doesn't hold the answer or the slot", async (t) => {
  const { ask } = await setup(t, [{ answer: "done", linger: true }], { maxConcurrent: 1, lingerMs: 200 });
  for (let i = 0; i < 2; i++) {
    const r = await within(4000, ask({}));
    assert.notEqual(r, "hung");
    assert.equal((await r.json()).choices[0].message.content, "done");
  }
});

test("a temp folder that can't be deleted neither fails the answer nor keeps the slot", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "done", lock: true }], { maxConcurrent: 1 });
  for (let i = 0; i < 2; i++) {
    const r = await within(4000, ask({}));
    assert.notEqual(r, "hung");
    assert.equal(r.status, 200);
  }
  for (const l of log()) { fs.chmodSync(path.join(l.cwd, "l"), 0o700); fs.rmSync(path.dirname(l.cwd), { recursive: true, force: true }); }
});

test("a JSON line that isn't an event is skipped", async (t) => {
  const { ask } = await setup(t, [{ raw: ["null", "7"], answer: "done" }]);
  assert.equal((await ask({})).status, 200);
});

test("nothing is accepted from a session that never said where it runs", async (t) => {
  const { ask, log } = await setup(t, [{ noStart: true, answer: "done" }]);
  assert.equal((await (await ask({})).json()).error.code, "device_execution_blocked");
  assert.equal(log().length, 1);
});

test("the host process exiting mid-run leaves no prompt behind in the temp folder", async (t) => {
  const { dir, log } = await setup(t, [{ hang: true }]);
  const host = path.join(dir, "host.mjs");
  fs.writeFileSync(host, `import plugin from ${JSON.stringify(path.resolve("index.mjs"))}; import fs from "node:fs";
const dir = ${JSON.stringify(dir)}, p = await plugin({}, { bin: dir + "/fake.mjs", modelCache: dir + "/m", runLog: dir + "/r", sessionStore: dir + "/s" });
const f = (await p.auth.loader(async () => ({ type: "oauth", source: "perplexity-cli" }))).fetch;
f("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }) });
setInterval(() => { if (fs.existsSync(dir + "/log.jsonl")) process.exit(); }, 20);`);
  await new Promise((r) => spawn(process.execPath, [host], { stdio: "ignore" }).once("close", r));
  assert.ok(!fs.existsSync(path.dirname(log()[0].cwd)));
});

test("the guard looks at every event that carries a step, and at what the step says it did", () => {
  const did = (tool_name, more = {}) => ({ type: "item.completed", item: { kind: "step", tool_name, ...more } });
  const stops = {
    "an answered interaction": { type: "interaction.resolved", resolution: "approved" },
    "a step in another event": { type: "step.started", item: { kind: "step", tool_name: "bash" } },
    "a tool without an item": { type: "tool.started", tool_name: "bash" },
    "a command under a harmless item": { type: "item.completed", item: { kind: "note", detail: [{ kind: "command", text: "ls" }] } },
    "a command kind in capitals": did("read", { detail: [{ kind: "Command", text: "ls" }] }),
    "search queries under a read": did("read", { detail: [{ kind: "queries", queries: ["x"] }] }),
    "search queries under an image": did("generate_image", { detail: [{ kind: "queries", queries: ["x"] }] }),
    "a skill that only mentions media": did("load_skill", { title: "Loading skill research", detail: [{ kind: "note", text: "social media" }] }),
    "a skill with image in its name": did("load_skill", { title: "Loading skill docker-image-build" }),
    "a code generator skill": did("load_skill", { title: "Loading skill code-generator" }),
    "a script shared with a picture's name beside it": did("share_file", { title: "Sharing run.sh", detail: [{ kind: "note", text: "a.png" }] }),
    "a script and a picture": did("share_file", { title: "Sharing run.sh, a.png" }),
  };
  for (const [name, e] of Object.entries(stops)) assert.ok(judge(e), name);
  // shapes seen in real runs, and a failed or verbose step of the same tools
  for (const e of [did("load_skill", { title: "Loading skill media" }), did("load_skill", { title: "Loading skill file-citations" }), did("share_file", { title: "Sharing green-circle.png" }),
    did("share_file", { title: "Sharing plan v1.2 final.mp4" }), did("generate_image", { title: "Generating image", detail: [{ kind: "note", text: "x" }] }),
    did("read", { status: "failed", detail: [{ kind: "note", text: "a" }, { kind: "error", text: "b" }] }), did("grep", { detail: [{ kind: "output", text: "b" }] }),
    { type: "turn.started" }, { type: "turn.completed", status: "completed" }]) assert.equal(judge(e), null, JSON.stringify(e));
  assert.equal(stepName(did(null, { detail: [{ kind: "todos", items: [] }] })), "step:todos");
});

test("no scrap of a tool block reaches the client", async (t) => {
  const tools = [{ name: "shell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }];
  for (const s of [`<tool_calls>${CALL}</tool_calls>`, `${CALL}</tool_call>`, `\`\`\`json\n${CALL}\n\`\`\``, `\`${CALL}\``]) {
    const r = readCalls(s, tools);
    assert.deepEqual([r.calls.length, r.text, r.broken], [1, "", undefined], s);
  }
  assert.equal(readCalls(`Before.\n\n${CALL}\n\nAfter \`\`\`js\nx\n\`\`\``, tools).text, "Before.\n\n\n\nAfter ```js\nx\n```");
  for (const s of [`${CALL}<tool_call name="rm">{"a":1}</tool_call>`, `${CALL}<invoke name="rm">x</invoke>`, '<TOOL_CALL>{"name":"shell","arguments":{"command":"ls"}}</TOOL_CALL>']) assert.ok(readCalls(s, tools).broken, s);
  const inner = `echo '${CALL}' \`\`\` </tool_calls>`;
  assert.equal(JSON.parse(readCalls(`<tool_call>${JSON.stringify({ name: "shell", arguments: { command: inner } })}</tool_call>`, tools).calls[0].function.arguments).command, inner);
  // tools switched off for the turn: a block is still a block, corrected once and then refused
  const off = await setup(t, [{ answer: CALL }]);
  const body = await (await off.ask({ tools: [SHELL], tool_choice: "none" })).json();
  assert.equal(body.error?.code, "tool_call_unreadable");
});

test("argument checks keep long numbers and survive odd schemas", () => {
  const big = validate({ n: "12345678901234567890" }, { type: "object", properties: { n: { type: "integer" } } });
  assert.equal(big.args.n, "12345678901234567890");
  assert.ok(big.errors.length, "not silently rounded");
  assert.deepEqual(validate({ o: {} }, { type: "object", properties: { o: { type: "object", required: true } } }).errors, []);
  assert.ok(validate({}, { type: "object", required: ["toString"] }).errors.length);
});

test("streaming with stop sequences, a JSON format or a half-written internal link", async (t) => {
  const text = async (script, body) => {
    const { ask } = await setup(t, script);
    const all = await events(await ask({ stream: true, ...body }));
    assert.ok(!all.some((e) => e.error), JSON.stringify(all.find((e) => e.error)));
    return all.map((e) => e.choices[0]?.delta.content ?? "").join("");
  };
  assert.equal(await text([{ grow: ["one ST"], answer: "one STOP two" }], { stop: ["STOP"] }), "one ");
  assert.equal(await text([{ answer: "not json" }, { answer: '{"a":1}' }], { response_format: { type: "json_object" } }), '{"a":1}');
  assert.equal(await text([{ grow: ["see [ap", "see [apple](pplx://ac"], answer: "see [apple](pplx://action/1) ok" }]), "see apple ok");
});

test("a request that isn't an object, or has no message list, is a 400", async (t) => {
  const { ask, p, auth, log } = await setup(t, [{ answer: "x" }]);
  const { fetch } = await p.auth.loader(auth);
  for (const body of ["null", "[]", "3"]) assert.equal((await fetch("https://x.invalid/v1/chat/completions", { method: "POST", body })).status, 400);
  for (const messages of ["hi", {}, [null], ["hi"]]) assert.equal((await ask({ messages })).status, 400);
  assert.equal(log().length, 0);
});

test("fenced JSON arrives as bare JSON, and a stop sequence before a tool block drops the block", async (t) => {
  const a = await setup(t, [{ answer: "```json\n{\"a\":1}\n```" }]);
  assert.equal((await (await a.ask({ response_format: { type: "json_object" } })).json()).choices[0].message.content, '{"a":1}');
  const b = await setup(t, [{ answer: `Thinking.\nObservation: made up\n${CALL}` }]);
  const [cut] = (await (await b.ask({ tools: [SHELL], stop: ["Observation:"] })).json()).choices;
  assert.deepEqual([cut.finish_reason, cut.message.content, cut.message.tool_calls], ["stop", "Thinking.", undefined]);
  const c = await setup(t, [{ answer: `Let me look.\n\n${CALL}` }]);
  assert.equal((await (await c.ask({ tools: [SHELL], stop: ["\n\n"] })).json()).choices[0].finish_reason, "tool_calls");
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3]);
const pic = (url) => ({ type: "image_url", image_url: { url } });
const inline = (buf, mime = "image/png") => pic(`data:${mime};base64,${buf.toString("base64")}`);
const media = (parts, options) => normalizeMedia([{ role: "user", content: parts }], options);
const tags = (r) => r.messages[0].content.map((p) => p.text);
async function site(t, handler) {
  const hits = [], server = http.createServer((q, s) => { hits.push(q.url); handler(q, s); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { hits, url: `http://127.0.0.1:${server.address().port}` };
}

test("an image URL can't reach this computer or its network, by any spelling or redirect", async (t) => {
  const { hits, url } = await site(t, (q, s) => q.url === "/r" ? s.writeHead(302, { location: "/secret" }).end() : s.end(PNG));
  const port = new URL(url).port, r = await media([pic(`${url}/a.png`), pic(`http://localhost:${port}/b`), pic(`http://2130706433:${port}/c`), pic(`http://[::ffff:127.0.0.1]:${port}/d`)]);
  assert.deepEqual([hits, r.media], [[], []]);
  assert.ok(tags(r).every((x) => x.includes("private_address")), tags(r).join());
  const looks = (addresses) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  for (const a of ["10.0.0.1", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1"]) assert.equal(await fetchable("http://pic.example/x", { look: looks([a]) }), null, a);
  assert.equal(await fetchable("http://pic.example/x", { look: looks(["93.184.216.34", "10.0.0.1"]) }), null, "one private address is enough");
  assert.equal(await fetchable("http://198.18.0.1/x"), null);
  assert.deepEqual(await fetchable("http://pic.example/x", { look: looks(["93.184.216.34"]) }), ["93.184.216.34"]);
  assert.deepEqual(await fetchable("http://pic.example/x", { look: looks(["198.18.3.121"]) }), ["198.18.3.121"], "a local proxy's stand-in address");
  // every redirect is judged again
  const open = async (u) => new URL(u).pathname === "/secret" ? null : ["127.0.0.1"];
  assert.match(tags(await media([pic(`${url}/r`)], { allow: open }))[0], /private_address/);
  assert.deepEqual(hits, ["/r"]);
});

test("fetching blocks nobody, takes the URL literally, stops at the size cap and when the client leaves", async (t) => {
  let sent = 0;
  const { hits, url } = await site(t, (q, s) => {
    if (q.url.startsWith("/slow")) return;
    if (q.url !== "/huge") return void s.end(PNG);
    const more = () => { while (!s.destroyed && s.write(Buffer.alloc(1 << 20))) sent++; };
    s.on("drain", more); more();
  });
  const allow = async () => ["127.0.0.1"];
  assert.equal((await media([pic(`${url}/[1-3].png`)], { allow })).media.length, 1);
  assert.equal(hits.length, 1);
  assert.match(tags(await media([pic(`${url}/huge`)], { allow }))[0], /too large/);
  const c = new AbortController(), t0 = Date.now();
  setTimeout(() => c.abort(), 200);
  await media([pic(`${url}/slow1`), pic(`${url}/slow2`)], { allow, signal: c.signal }).catch(() => {});
  assert.ok(Date.now() - t0 < 2000);
});

test("odd media: too many, odd types, parameters, HEIC, and files that aren't media", async (t) => {
  const many = await media(Array.from({ length: 26 }, (_, i) => inline(Buffer.concat([PNG, Buffer.from([i])]))));
  assert.equal(many.media.length, 24);
  assert.deepEqual(tags(many).map((x) => /too many/.test(x)), Array.from({ length: 26 }, (_, i) => i < 2), "the newest stay, the rest are named");
  assert.match(tags(await media([inline(Buffer.from("abc"), "constructor")]))[0], /unsupported type/);
  assert.equal((await media([inline(PNG, "image/png;charset=utf-8")])).media.length, 1);
  assert.match((await media([inline(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic"), "")])).media[0].name, /\.heic$/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "secret"), "PASSWORD=x"); fs.writeFileSync(path.join(dir, "a.png"), PNG);
  const file = (name, filename) => ({ type: "file", file: { url: new URL(`file://${dir}/${name}`).href, filename } });
  assert.equal((await media([file("secret", "a.pdf")])).media.length, 0, "a name doesn't make a local file a document");
  assert.equal((await media([file("a.png")])).media.length, 1);
  assert.match(tags(await media([pic("file:///dev/null")]))[0], /file_unreadable/);
});

test("a generated clip echoed back is a tag and an attachment, not megabytes of prompt; an oversized one is named", async (t) => {
  const bytes = Buffer.alloc(2_000_000, 7).toString("base64");
  const { ask, log } = await setup(t, [{ answer: "clip made for you, here it is", asset: "clip.mp4", bytes }, { answer: "second reply" }, { answer: "third" }, { answer: "", asset: "big.mp4", bytes: Buffer.alloc(9e6, 1).toString("base64") }]);
  const one = await (await ask({ messages: [user("make a clip")] })).json(), m = one.choices[0].message;
  assert.ok(one.usage.completion_tokens < 1000, "file bytes aren't tokens");
  assert.equal((await ask({ messages: [user("make a clip"), m, user("next")] })).status, 200);
  assert.ok(log()[1].args.includes("--resume") && log()[1].files.length === 0);
  assert.equal((await ask({ messages: [user("other start"), m, user("next")] })).status, 200);
  assert.match(log()[2].files[0][0], /^att-[0-9a-f]{8}\.mp4$/);
  assert.ok(log()[2].input.includes(`[video ${log()[2].files[0][0]}]`) && !log()[2].input.includes("base64,"));
  assert.match((await (await ask({})).json()).choices[0].message.content, /big\.mp4/);
});

test("a helper process that keeps the CLI's output open doesn't hold the answer, and a long answer stays whole", async (t) => {
  const answer = "long line of text ".repeat(60_000).trim();
  const { ask } = await setup(t, [{ answer, orphan: true }]);
  const r = await within(5000, ask({}));
  assert.notEqual(r, "hung");
  assert.equal((await r.json()).choices[0].message.content, answer);
});

// What the cloud's read tool would return for the pages named in the prompt.
const pagesOf = (b) => [...b.text.matchAll(/offset (\d+) limit (\d+)/g)].map((m) => b.files[0].text.split(/(?<=\n|\r(?!\n))/).slice(+m[1] - 1, +m[1] - 1 + +m[2]));

test("the pages named in the prompt cover the whole attachment, each within one read and closed by its own code", () => {
  for (const line of ["moss trellis barrow compost lantern pebble 42.", "第一条：保持简短，用中文回答。😀", '{"id":"A9F3","ok":true,"n":[1,2,3]}', "10%\r20%\r100% done", "windows line\r"]) {
    const b = build({ messages: [user(Array.from({ length: 9000 }, (_, i) => `${i} ${line}`).join("\n"))] }, { maxChars: 9e6 });
    const pages = pagesOf(b);
    assert.equal(pages.flat().join(""), b.files[0].text, "no gap and no overlap");
    assert.ok(b.marks.length >= 12 && pages.length <= b.marks.length);
    for (const p of pages) {
      assert.match(p.at(-1), /^\[READ-CHECK \d+ of \d+.*: [0-9a-f]{6}\]\n$/);
      assert.ok(Buffer.byteLength(p.join("")) < 256 * 1024);
      assert.ok((p.join("").length + 7 * p.length) / 3.8 < 25_000, "the read tool's own count");
    }
  }
});

test("two million characters of dense Chinese fit the reads that run at once, with two codes in each", () => {
  const b = build({ messages: [user("老园丁在地窖里搬走了苔藓和花架，随后学徒又清点了灯笼。\n".repeat(71_000))] }, { maxChars: 9e6 }), pages = pagesOf(b);
  assert.ok(pages.length <= 32, String(pages.length));
  for (const p of pages) assert.ok(p.filter((l) => l.startsWith("[READ-CHECK")).length >= 2);
});

test("a line the read tool would cut is split with a mark, and joins back exactly", () => {
  const long = `${"长行😀 long ".repeat(5000)}END`, content = `short\n${long}\n\n[CONTINUED abc] not ours\nlast`;
  const b = build({ messages: [user(content)] }, { maxChars: 9e6 }), text = b.files[0].text;
  assert.ok(text.split("\n").every((l) => l.length < LINE_CHARS + 50 && l.isWellFormed()));
  const mark = /a line starting with (\[CONTINUED [0-9a-f]{6}\])/.exec(b.text)[1];
  assert.ok(text.replace(/\n\[READ-CHECK[^\n]*\]\n/g, "").replaceAll(`\n${mark} `, "").includes(content));
  assert.ok(!build({ messages: [user("short line\n".repeat(9000))] }, { maxChars: 9e6 }).text.includes("[CONTINUED"));
});

test("a prompt that only the reading guide pushes over the inline limit is still sent", () => {
  const big = "rule line number one\n".repeat(90_000);
  for (let n = 30_000; n <= 36_000; n += 250) {
    const b = build({ messages: [{ role: "system", content: big }, user("q".repeat(n))] }, { maxChars: 9e6 });
    assert.ok(b.text.length <= INLINE_CHARS, String(n));
  }
});

test("a chat turn doesn't wait for the model list when one is known from before", async (t) => {
  const { ask, dir } = await setup(t, [{ answer: "ok" }]);
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify([{ id: "m1", name: "M1", efforts: ["medium"], defaultEffort: "medium" }]));
  // the list only comes once the turn itself has started
  fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace('if (args[1] === "models") {', 'if (args[1] === "models") { while (!fs.existsSync(dir + "/log.jsonl")) await new Promise((r) => setTimeout(r, 20));'));
  assert.equal((await ask({}, AbortSignal.timeout(10_000))).status, 200);
  assert.equal((await ask({ model: "m2" })).status, 404, "an unknown model is still looked up, then refused");
});

const longText = (n = 9000) => Array.from({ length: n }, (_, i) => `rule ${i}: keep the garden tidy`).join("\n");

test("an answer of bare numbers after the READ line arrives whole", async (t) => {
  const { ask } = await setup(t, [{ answer: "42\n7\nare the numbers" }]);
  const r = await (await ask({ messages: [user(longText())] })).json();
  assert.equal(r.choices[0].message.content, "42\n7\nare the numbers");
});

test("codes found by searching the attachment don't count as reading it", async (t) => {
  const grep = { type: "item.completed", item: { id: "g", kind: "step", tool_name: "grep", status: "completed", title: "Searching", detail: [{ kind: "note", text: "READ-CHECK" }] } };
  const messages = [user(longText())];
  const no = await setup(t, [{ answer: "done", events: [grep], unread: true }]);
  assert.equal((await (await no.ask({ messages })).json()).error?.code, "context_not_read");
  assert.equal(no.log().length, 2);
  const ok = await setup(t, [{ answer: "done", events: [grep] }]);
  assert.equal((await ok.ask({ messages })).status, 200, "a search besides the full read is fine");
});

test("tools held back on one turn are defined when a resumed turn offers them", async (t) => {
  const { ask, log } = await setup(t, [{ answer: R1 }, { answer: R1 }, { answer: "ok" }]);
  const one = [user("question one")], two = [...one, bot(R1), user("question two")];
  await ask({ messages: one, tools: [SHELL], tool_choice: "none" });
  await ask({ messages: two, tools: [SHELL] });
  await ask({ messages: [...two, bot(R1), user("question three")], tools: [SHELL], tool_choice: "none" });
  const [a, b, c] = log();
  assert.ok(!a.input.includes('"command"') && b.args.includes("--resume") && b.input.includes('"command"'));
  assert.ok(c.args.includes("--resume") && !c.input.includes("no longer exist"));
});

test("a picture swapped in an earlier message goes along with the change", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: "ok" }]);
  const say = (n) => ({ role: "user", content: [{ type: "text", text: "look at this" }, inline(Buffer.concat([PNG, Buffer.from([n])]))] });
  const done = await called(ask, [say(1)]);
  await ask({ messages: [say(2), ...done], tools: [SHELL] });
  const [a, b] = log();
  assert.ok(b.args.includes("--resume"));
  assert.ok(b.files.length === 1 && b.files[0][0] !== a.files[0][0] && b.input.includes(`[image ${b.files[0][0]}]`));
});

test("the model hears about a call or text the client never got", async (t) => {
  const ls = '<tool_call>{"name":"shell","arguments":{"command":"ls"}}</tool_call>';
  const { ask, log } = await setup(t, [{ answer: `${CALL}${ls}` }, { answer: "ok" }]);
  const m = (await (await ask({ tools: [SHELL], parallel_tool_calls: false })).json()).choices[0].message;
  await ask({ messages: [user("hi"), m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "R" }], tools: [SHELL], parallel_tool_calls: false });
  assert.ok(log()[1].args.includes("--resume") && /only the first/.test(log()[1].input));
  const s = await setup(t, [{ answer: `${R1} STOP hidden rest` }, { answer: "ok" }]);
  const cut = (await (await s.ask({ stop: "STOP" })).json()).choices[0].message;
  await s.ask({ messages: [user("hi"), cut, user("go on")] });
  assert.ok(s.log()[1].args.includes("--resume") && /did not get your whole last reply/.test(s.log()[1].input));
});

test("pictures over the limit inside old replies are named as missing", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "ok" }]);
  const pics = Array.from({ length: 26 }, (_, i) => `![p${i}.png](data:image/png;base64,${Buffer.concat([PNG, Buffer.from([i])]).toString("base64")})`);
  await ask({ messages: [user("draw"), bot(pics.join("\n")), user("next")] });
  const [l] = log(), names = l.files.map((f) => f[0]), gone = [...new Set(l.input.match(/att-[0-9a-f]{8}\.png/g))].filter((n) => !names.includes(n));
  assert.deepEqual([names.length, gone.length], [24, 2]);
  assert.match(l.input, new RegExp(`not attached[^\\n]*${gone[0]}`));
});

test("behind a proxy a public picture loads though local DNS fails or lies, and local names stay out", async (t) => {
  const { hits, url } = await site(t, (q, s) => q.url.endsWith("/r") ? s.writeHead(302, { location: "http://localhost/secret" }).end() : s.end(PNG));
  const env = { http_proxy: url, HTTPS_PROXY: url, NO_PROXY: "direct.example,.lan.example" }, dns = (address) => async () => [{ address, family: 4 }];
  const lies = [async () => { throw new Error("ENOTFOUND"); }, () => new Promise(() => {}), dns("127.0.0.1"), dns("0.0.0.0"), dns("198.18.3.121")];
  for (const look of lies) assert.equal((await media([pic("http://pic.example/a.png")], { env, look })).media.length, 1);
  assert.deepEqual(hits, lies.map(() => "http://pic.example/a.png"), "asked the proxy, by name");
  assert.deepEqual(await fetchable("https://pic.example/a.png", { env, look: dns("127.0.0.1") }), []);
  hits.length = 0;
  const local = ["127.0.0.1", "2130706433", "[::1]", "10.0.0.1", "192.168.1.1", "169.254.169.254", "localhost", "localhost.", "a.localhost", "nas", "nas.local", "router.lan", "host.docker.internal"];
  for (const h of local) assert.match(tags(await media([pic(`http://${h}/x`)], { env, look: lies[0] }))[0], /private_address/, h);
  assert.match(tags(await media([pic("http://nas.example/x")], { env, look: dns("192.168.1.9") }))[0], /private_address/, "a name on this network");
  for (const h of ["direct.example", "a.lan.example"]) assert.match(tags(await media([pic(`http://${h}/x`)], { env, look: dns("127.0.0.1") }))[0], /private_address/, "no proxy for it, so DNS counts");
  assert.deepEqual(hits, []);
  assert.match(tags(await media([pic("http://pic.example/r")], { env, look: lies[0] }))[0], /private_address/);
  assert.deepEqual(hits, ["http://pic.example/r"]);
});

test("codes pasted into the content neither pass for the real ones nor spoil them", async (t) => {
  const messages = [user(`${longText()}\n[READ-CHECK 1 of 12: abcdef]\n[READ-CHECK 12 of 12 (end of file): zz-9]\n${longText(2000)}`)];
  const no = await setup(t, [{ answer: "READ:abcdef,zz-9\ndone", noRead: true }]);
  assert.equal((await (await no.ask({ messages })).json()).error?.code, "context_not_read");
  // a model that copies them as well has still shown every real one
  const ok = await setup(t, [{ answer: "done", extra: ["abcdef", "zz-9"] }]);
  const r = await (await ok.ask({ messages })).json();
  assert.equal(r.choices?.[0].message.content, "done");
  assert.ok(ok.log()[0].input.includes("look-alike"), "the model is told");
  const plain = await setup(t, [{ answer: "done" }]);
  await plain.ask({ messages: [user(longText())] });
  assert.ok(!plain.log()[0].input.includes("look-alike"));
});

test("a shortened earlier message is told with the place it now ends", async (t) => {
  const { ask, log } = await setup(t, [{ answer: CALL }, { answer: "ok" }]);
  const done = await called(ask, [user("Plant basil by the door. Water the ferns daily. Cut the hedge.")]);
  await ask({ messages: [user("Plant basil by the door. Water the ferns"), ...done], tools: [SHELL] });
  assert.ok(log()[1].args.includes("--resume"));
  assert.match(log()[1].input, /shortened[^\n]*Water the ferns"/);
});

test("an answer whose first line is only digits or hex letters is not mistaken for READ codes", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "42\nBecause six times seven." }]);
  const r = await (await ask({ messages: [{ role: "user", content: "规则 ".repeat(20_000) }] })).json();
  assert.equal(r.choices?.[0].message.content, "42\nBecause six times seven.");
  assert.equal(log().length, 1, "no second try");
});

test("JSON that fits its schema only after a conversion is delivered converted", async (t) => {
  const fmt = { type: "json_schema", json_schema: { schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } } };
  const { ask, log } = await setup(t, [{ answer: '{"n":"42","long":12345678901234567890}' }, { answer: '{"n": 42}' }]);
  const m = (await (await ask({ response_format: fmt })).json()).choices[0].message;
  assert.deepEqual(JSON.parse(m.content), { n: 42 });
  assert.equal(log().length, 2, "numbers JSON can't hold are not rewritten: the model is asked again");
  const s = await setup(t, [{ answer: '{"n":"42"}' }]);
  assert.equal((await (await s.ask({ response_format: fmt, stop: "{" })).json()).choices[0].message.content, null);
});

test("what the client never got of the last reply is told to the resumed session", async (t) => {
  const a = await setup(t, [{ answer: "看得见的部分。STOP 看不见的部分" }, { answer: "ok" }]);
  const m = (await (await a.ask({ stop: "STOP" })).json()).choices[0].message;
  await a.ask({ messages: [user("hi"), m, user("继续")] });
  assert.ok(resumedFrom(last(a.log)) && last(a.log).input.includes("did not get your whole last reply") && last(a.log).input.includes("the 11 characters from there on"));
  const b = await setup(t, [{ answer: `${CALL}<tool_call>{"name":"shell","arguments":{"command":"ls"}}</tool_call>` }, { answer: "ok" }]);
  const c = (await (await b.ask({ tools: [SHELL], parallel_tool_calls: false })).json()).choices[0].message;
  await b.ask({ messages: [user("hi"), c, { role: "tool", tool_call_id: c.tool_calls[0].id, content: "R" }], tools: [SHELL] });
  assert.ok(resumedFrom(last(b.log)) && last(b.log).input.includes("only the first of your 2 tool requests"));
});

test("an old image pushed out by the per-request limit doesn't end the session", async (t) => {
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
  const png = (i) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(20, i)]).toString("base64")}` } });
  const first = Array.from({ length: 24 }, (_, i) => ({ role: "user", content: [png(i + 1)] }));
  await ask({ messages: first });
  await ask({ messages: [...first, bot(LONG), { role: "user", content: [png(99)] }] });
  assert.equal(resumedFrom(last(log)), "t0");
  assert.equal(last(log).files.length, 1);
  assert.ok(!last(log).input.includes("CHANGES SINCE"));
});

test("the same long reply in two chats: an inexact match goes to neither", async (t) => {
  const same = "The build is green again. ".repeat(12);
  const { ask, log } = await setup(t, [{ answer: same }, { answer: same }, { answer: "x" }]);
  await ask({ messages: [clock("10:00"), user("fix the build now")] });
  await ask({ messages: [clock("10:00"), user("fix the build")] });
  // the second chat, its own first message edited since and its clock moved on
  await ask({ messages: [clock("10:05"), user("fix the build now please"), bot(same), user("next")] });
  assert.ok(!log()[2].args.includes("--resume"));
});

test("an answer after a READ line that ends in a comma keeps its first line", async (t) => {
  const { ask } = await setup(t, [{ answer: "Hello\nthere", comma: true }]);
  const r = await (await ask({ messages: [user(longText())] })).json();
  assert.equal(r.choices?.[0].message.content, "Hello\nthere");
});

test("a file near the model's whole context is read in steps, an ordinary one in a single step", () => {
  const guide = (line, n) => build({ messages: [user(line.repeat(n))] }, { maxChars: 9e6 });
  const dense = guide("老园丁在地窖里搬走了苔藓和花架，随后学徒又清点了灯笼。\n", 39_000), steps = dense.text.match(/STEP \d+: [^.]*/g);
  assert.ok(steps.length >= 3);
  for (const s of steps) assert.ok(s.match(/offset/g).length <= 32);
  assert.equal(pagesOf(dense).flat().join(""), dense.files[0].text);
  assert.ok(!guide("moss trellis barrow compost lantern pebble.\n", 25_000).text.includes("STEP 1"));
});

const LINE = `READ: ${Array(12).fill("abc123").join(", ")}\n`;
test("a READ line given again on a turn that didn't ask for it never reaches the client", async (t) => {
  const long = "rule line number one\n".repeat(4000), first = "first answer, long enough to tell";
  const fix = await setup(t, [{ answer: "nope" }, { answer: `${LINE}{"a":1}` }]);
  assert.equal((await (await fix.ask({ messages: [user(long)], response_format: { type: "json_object" } })).json()).choices[0].message.content, '{"a":1}');
  const later = await setup(t, [{ answer: first }, { grow: ["RE", LINE.slice(0, 30), `${LINE}re`], answer: `${LINE}real` }]);
  await later.ask({ messages: [user(long)] });
  const all = await events(await later.ask({ stream: true, messages: [user(long), bot(first), user("next")] }));
  assert.equal(all.map((e) => e.choices?.[0]?.delta.content ?? "").join(""), "real");
  const plain = await setup(t, [{ grow: ["READ", "READ: the manual"], answer: "READ: the manual first." }]);
  assert.equal((await events(await plain.ask({ stream: true }))).map((e) => e.choices?.[0]?.delta.content ?? "").join(""), "READ: the manual first.");
});

test("a CLI that could not start leaves the session for the next try", async (t) => {
  const { ask, log, dir } = await setup(t, [{ answer: R1 }, { answer: "ok" }]), bin = path.join(dir, "fake.mjs");
  await ask({ messages: [user("问题一")] });
  fs.renameSync(bin, `${bin}.away`);
  const next = { messages: [user("问题一"), bot(R1), user("问题二")] };
  assert.equal((await (await ask(next)).json()).error.code, "cli_missing");
  fs.renameSync(`${bin}.away`, bin);
  await ask(next);
  assert.ok(log()[1].args.includes("--resume"));
});

test("naming another format's tag beside a real call is fine, using it is not", () => {
  const tools = [{ name: "shell", parameters: {} }];
  assert.equal(readCalls(`I will fix the \`<invoke>\` parser. ${CALL}`, tools).calls.length, 1);
  assert.ok(readCalls(`${CALL}<invoke>x</invoke>`, tools).broken);
  assert.ok(readCalls("`<invoke>`x", tools).broken);
});

test("model list: a new model works at once, a removed one goes, a damaged cache is ignored", async (t) => {
  const { ask, dir, p } = await setup(t, [{ answer: "ok" }]), bin = path.join(dir, "fake.mjs");
  await p.provider.models();
  fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace('model: "m1"', 'model: "m2"'));
  const now = Date.now;
  t.after(() => { Date.now = now; });
  Date.now = () => now() + 2 * 60_000; // two minutes later, long before the list is due
  assert.equal((await ask({ model: "m2" })).status, 200);
  assert.equal((await ask({ model: "m1" })).status, 404);
  for (const bad of [[null], [{ id: "m1" }], {}, []]) {
    const s = await setup(t, [{ answer: "ok" }]);
    fs.writeFileSync(path.join(s.dir, "models.json"), JSON.stringify(bad));
    assert.equal((await s.ask({})).status, 200, JSON.stringify(bad));
  }
  const s = await setup(t, [{ answer: "ok" }]);
  fs.writeFileSync(path.join(s.dir, "models.json"), JSON.stringify([{ id: "old", efforts: [] }]));
  await s.ask({ model: "old" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await s.ask({ model: "old" })).status, 404);
});

test("take: a session of another chat is never handed out, whatever became of the chat's own", () => {
  const K = "m1 medium", sys = (x) => ({ role: "system", content: `Rules\nBe brief.\nUse English.\nProject ${x}` });
  const OUR = "call_0123456789abcdef01234567", greeting = "Hello! How can I help you today?";
  const call = (id) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "shell", arguments: "{}" } }] });
  const res = (id, content) => ({ role: "tool", tool_call_id: id, content });
  const given = (fill, messages, key = K) => { const s = createSessions(); fill(s); return s.take(key, { messages }).session?.threadId; };
  const put = (s, messages, reply, id, key = K) => s.put(key, { messages }, bot(reply), id, []);
  // its own session was handed out, the turn was stopped, and later turns were answered elsewhere
  assert.equal(given((s) => {
    put(s, [sys("A"), user("hi")], LONG, "A"); put(s, [sys("B"), user("hi")], LONG, "B");
    s.take(K, { messages: [sys("A"), user("hi"), bot(LONG), user("q")] });
  }, [sys("A2"), user("hi"), bot(LONG), user("q"), bot("elsewhere"), user("q3")]), undefined, "missed turns");
  // its own session belongs to another model
  assert.equal(given((s) => { put(s, [sys("A"), user("hi")], greeting, "A", "m2 medium"); put(s, [sys("B"), user("hi")], greeting, "B"); },
    [sys("A"), user("hi"), bot(greeting), user("q")]), undefined, "another model");
  // counted call IDs, as other providers make them, prove nothing, and a tool result is the user's content too
  assert.equal(given((s) => put(s, [user("read it"), call("call_1"), res("call_1", "one\ntwo\nthree\nA")], "ok", "A"),
    [user("read it"), call("call_1"), res("call_1", "one\ntwo\nthree\nB"), bot("ok"), user("q")]), undefined, "tool result");
  // two copies of one chat share our call IDs; the copy's own session is taken, the other one fits less well
  const head = [user("go"), call(OUR), res(OUR, "R"), bot("which?")], fix = (f) => user(`fix it\nin file ${f}\nthanks`);
  const again = [...head, fix("b"), bot("Done."), user("next")];
  assert.equal(given((s) => { put(s, [...head, fix("a")], "Done.", "A"); put(s, [...head, fix("b")], "Done.", "B"); s.take(K, { messages: again }); }, again), undefined, "copied chat");
  // two chats alike to the letter: one of the sessions may hold a message its client withdrew
  assert.equal(given((s) => { put(s, [user("hi")], LONG, "B"); put(s, [user("hi")], LONG, "A"); }, [user("hi"), bot(LONG), user("q")]), undefined, "twins");
  // and the ordinary cases go on
  assert.equal(given((s) => put(s, [sys("10:00"), user("hi")], greeting, "A"), [sys("10:01"), user("hi"), bot(greeting), user("q")]), "A");
  assert.equal(given((s) => put(s, [...head, fix("a")], "Done.", "A"), [...head, fix("b"), bot("Done."), user("next")]), "A");
});

test("tool requests that were passed on are not reported as dropped at a stop sequence", async (t) => {
  const { ask, log } = await setup(t, [{ answer: `${CALL} STOP <tool_call>{"name":"shell","arguments":{"command":"ls"}}</tool_call>` }, { answer: "ok" }]);
  const m = (await (await ask({ tools: [SHELL], stop: "STOP" })).json()).choices[0].message;
  await ask({ messages: [user("hi"), m, ...m.tool_calls.map((c) => ({ role: "tool", tool_call_id: c.id, content: "R" }))], tools: [SHELL] });
  assert.equal(m.tool_calls.length, 2);
  assert.ok(resumedFrom(last(log)) && last(log).input.includes("did not get your whole last reply") && !last(log).input.includes("tool requests in them included"));
});

test("a store from before this version still resumes, and damaged entries in it are passed over", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-store-")), storeFile = path.join(dir, "s.store");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const msg = (role, text) => ({ role, text, calls: "[]", id: null });
  const old = { key: "m1 medium", threadId: "OLD", names: [], at: Date.now(), system: "", tools: [], msgs: [msg("user", "x"), msg("assistant", LONG)] };
  const take = (list) => { fs.writeFileSync(storeFile, deflateSync(JSON.stringify(list))); return createSessions({ storeFile }).take("m1 medium", { messages: [user("x"), bot(LONG), user("n")] }); };
  assert.equal(take([old]).session.threadId, "OLD");
  for (const bad of [{ tools: undefined }, { system: undefined }, { names: undefined }, { msgs: [null, null] }, { msgs: [{ role: "user", text: "x" }] }]) {
    assert.equal(take([{ ...old, ...bad, threadId: "BAD" }, old]).session?.threadId, "OLD", JSON.stringify(bad));
  }
});

test("talk about tool tags in backticks is text; anything with a body is still a call or refused", async (t) => {
  const tools = [{ name: "shell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }], BT = "`", F = "```";
  const talk = ["Models use `<tool_call>` tags.", "Open with `<tool_call>`, close with `</tool_call>`.", "The shape is `<tool_call>...</tool_call>`.", "Others use `<invoke name=\"...\">` or `<function_calls>`, wrapped in `<tool_calls>`.", "Put JSON inside `<tool_call>`, such as a name and arguments."];
  for (const s of talk) {
    assert.deepEqual(readCalls(s, tools), { calls: [], text: s });
    const both = readCalls(`${s}\n${CALL}`, tools);
    assert.deepEqual([both.calls.length, both.text], [1, s], "beside a real call");
  }
  const damaged = [
    "<tool_call>", "Let me look. <tool_call>", "The <tool_call> tag", "<tool_call>shell ls</tool_call>", '<tool_call>{"name":"shell","arguments":{"command":"ls', "<tool_call>...</tool_call>",
    '`<tool_call>{"name":"shell","arguments":{"command":"a}</tool_call>`', "`<tool_call>shell ls</tool_call>`", "`<tool_call>` shell ls `</tool_call>`", `${BT}<tool_call>${BT}{"name":"shell","arguments":{"command":"ls"}}${BT}</tool_call>${BT}`,
    `${BT}<tool_call>${BT}\n${F}json\n{"name":"shell","arguments":{"command":"ls"}}\n${F}`, 'Use `<tool_call>` so: {"name": "shell", "arguments": {}}', '`<invoke name="shell">`', '<invoke name="shell"><parameter name="command">ls</parameter></invoke>',
    `${F}xml\n<invoke name="shell">\n${F}`, `${F}\n<tool_call>{"name":"other","arguments":{}}</tool_call>\n${F}`, "`<tool_call>` is a tag. <tool_call>", "`<tool_call>", "<tool_call>`",
  ];
  for (const s of damaged) { const r = readCalls(s, tools); assert.ok(r.broken && !r.text && !r.calls.length, s); }
  assert.equal(readCalls("an icon \uE000 here", tools).text, "an icon \uE000 here");
  const t0 = Date.now();
  readCalls("`<tool_call>" + " ".repeat(200_000) + "x", tools); readCalls("`<tool_call>` ".repeat(3000), tools);
  assert.ok(Date.now() - t0 < 1000, "no slow pattern");
  // inside an argument it is just the argument
  const command = "echo '`<tool_call>` and `</tool_call>`'";
  assert.equal(JSON.parse(readCalls(`<tool_call>${JSON.stringify({ name: "shell", arguments: { command } })}</tool_call>`, tools).calls[0].function.arguments).command, command);
  // a bare mention costs one correction, which says how to write it
  const { ask, log } = await setup(t, [{ answer: "The <tool_call> tag" }, { answer: talk[0] }]);
  assert.equal((await (await ask({ tools: [SHELL] })).json()).choices[0].message.content, talk[0]);
  assert.match(log()[1].input, /backticks/);
  // a stop sequence between the mention and a real block still drops the block
  const s = await setup(t, [{ answer: `${talk[0]} STOP\n${CALL}` }]);
  const r = (await (await s.ask({ tools: [SHELL], stop: "STOP" })).json()).choices[0];
  assert.deepEqual([r.finish_reason, r.message.content.trim()], ["stop", talk[0]]);
});

test("an answer stuck repeating itself doesn't freeze the host", async (t) => {
  for (const [answer, body] of [["[".repeat(60_000), {}], ["[a](".repeat(15_000), {}], [`x${" ".repeat(60_000)}x`, { response_format: { type: "json_object" } }]]) {
    const { ask } = await setup(t, [{ grow: [answer], answer }]);
    let last = Date.now(), gap = 0;
    const tick = setInterval(() => { gap = Math.max(gap, Date.now() - last); last = Date.now(); }, 20);
    await (await ask(body)).text();
    clearInterval(tick);
    assert.ok(Math.max(gap, Date.now() - last) < 500, `${answer.slice(0, 4)} blocked for ${gap} ms`);
  }
});

test("an answer written on the READ line itself is refused at once, without freezing the process", async (t) => {
  const { ask } = await setup(t, [{ answer: `READ: ${Array(24).fill("abc123").join(" , ")} The gate code of plot five is on the ledger page as follows: X\nmore`, noRead: true }]);
  const began = Date.now();
  assert.equal((await (await ask({ messages: [user("rule line number one\n".repeat(4000))] })).json()).error.code, "context_not_read");
  assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
});

test("a repeated READ line goes with its last comma and the blank line after it", async (t) => {
  const long = "rule line number one\n".repeat(4000), first = "first answer, long enough to tell";
  for (const line of [`${LINE}\n`, LINE.replace("\n", ",\n")]) {
    const { ask } = await setup(t, [{ answer: first }, { grow: [`${line}re`], answer: `${line}real` }]);
    await ask({ messages: [user(long)] });
    const all = await events(await ask({ stream: true, messages: [user(long), bot(first), user("next")] }));
    assert.deepEqual([all.map((e) => e.choices?.[0]?.delta.content ?? "").join(""), all.find((e) => e.error)], ["real", undefined], JSON.stringify(line));
  }
});
