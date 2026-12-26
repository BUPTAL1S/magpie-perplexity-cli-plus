import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import plugin from "./index.mjs";
import { judge } from "./guard.mjs";
import { build, INLINE_CHARS } from "./prompt.mjs";
import { readCalls, validate } from "./toolcalls.mjs";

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
say({ type: "session.started", thread_id: "t" + n, resumed, target: s.target ?? (resumed ? null : "cloud") });
let marks = [];
if (s.read !== false) for (const [name, text] of files) {
  if (!/^context-/.test(name)) continue;
  say({ type: "item.completed", item: { kind: "step", tool_name: "read", status: "completed", title: "Reading " + name, detail: [{ kind: "note", text: name }] } });
  marks.push(...[...text.matchAll(/\\[READ-CHECK \\d+ of \\d+(?: \\(end of file\\))?: ([0-9a-f]+)\\]/g)].map((m) => m[1]));
}
for (const e of s.events ?? []) say(e);
if (s.hang) setInterval(() => {}, 1000);
else if (s.error) { say({ type: "error", code: s.error }); process.exitCode = 1; }
else {
  const prefix = marks.length && s.noRead !== true ? "READ:" + marks.join(",") + "\\n" : "";
  for (const m of s.grow ?? []) say({ type: "item.updated", item: { id: "a", kind: "answer_markdown", markdown: prefix + m } });
  say({ type: "item.completed", item: { id: "a", kind: "answer_markdown", markdown: prefix + s.answer } });
  say({ type: "turn.completed" });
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
  assert.ok(a.args.includes("--incognito") && a.args.includes("--usage") && a.input.includes("S-PROMPT"));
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
const clock = (at) => ({ role: "system", content: `规则一：保持简短。\n当前时间：${at}\n规则二：用中文。` });
const user = (content) => ({ role: "user", content });
const bot = (content) => ({ role: "assistant", content });

test("three turns resume while the clock and a memory note move, and the model is told", async (t) => {
  const { ask, log } = await setup(t, [{ answer: R1 }, { answer: "第二个回答" }, { answer: "第三个回答" }]);
  await ask({ messages: [clock("10:00"), user("问题一")] });
  await ask({ messages: [clock("10:01"), user("问题一"), bot(R1), user("问题二")] });
  await ask({ messages: [clock("10:02"), user("问题一\n（记忆：新增一条）"), bot(R1), user("问题二"), bot("第二个回答"), user("问题三")] });
  const [, b, c] = log();
  assert.equal(b.args[b.args.indexOf("--resume") + 1], "t0");
  assert.equal(c.args[c.args.indexOf("--resume") + 1], "t1");
  assert.ok(b.input.includes("+ 当前时间：10:01") && b.input.includes("- 当前时间：10:00"));
  assert.ok(!b.input.includes("规则二") && !b.input.includes("问题一"));
  assert.ok(c.input.includes("（记忆：新增一条）") && c.input.includes("问题三") && !c.input.includes("问题二"));
});

test("another conversation, an edited reply or a doubtful match never resumes", async (t) => {
  const { ask, log } = await setup(t, [{ answer: R1 }, { answer: "x" }, { answer: "好" }, { answer: "y" }]);
  await ask({ messages: [clock("10:00"), user("问题一")] });
  await ask({ messages: [clock("10:00"), user("问题一"), bot(R1.replace("甲", "乙")), user("问题二")] });
  await ask({ messages: [clock("11:00"), user("嗨")] });
  await ask({ messages: [clock("12:00"), user("嗨"), bot("好"), user("继续")] });
  for (const i of [1, 3]) assert.ok(!log()[i].args.includes("--resume"), String(i));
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


test("contextChars opts into a higher measured context ceiling", async (t) => {
  const { p } = await setup(t, [], { contextChars: 4_500_000 });
  assert.equal((await p.provider.models()).m1.limit.context, 2_250_000);
});
