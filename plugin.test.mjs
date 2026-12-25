import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import plugin from "./index.mjs";
import { locate } from "./cli.mjs";
import { judge, onlyReads } from "./guard.mjs";
import { build, INLINE_CHARS } from "./prompt.mjs";
import { readCalls } from "./toolcalls.mjs";

const SHELL = { type: "function", function: { name: "shell", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } };
const CALL = '<tool_call>{"name":"shell","arguments":{"command":"uname -sm; hostname"}}</tool_call>';
const A = "cat ~/.perplexity/attachments/ab12/context-01.txt";

// A stand-in CLI. Each exec takes the next step of `script` and logs its arguments and stdin.
const FAKE = `#!${process.execPath}
import fs from "node:fs"; import path from "node:path";
const dir = path.dirname(process.argv[1]), args = process.argv.slice(2), say = (o) => console.log(JSON.stringify(o));
if (args[1] === "models") { say({ models: [{ model: "m1", label: "M1", efforts: ["low", "medium"], default_effort: "medium" }] }); process.exit(); }
if (args[0] === "account") { say({ signed_in: !fs.existsSync(dir + "/out"), email: "user@example.invalid", capabilities: { plan: { tier: "pro" } } }); process.exit(); }
if (args[1] === "usage") { say({ balance: { credits: 12.345 }, included: { percent_used: 100 } }); process.exit(); }
if (args[1] === "session") { fs.appendFileSync(dir + "/session.log", args.join(" ") + "\\n"); say({ credits: fs.existsSync(dir + "/paid") ? 2 : 0 }); process.exit(); }
const input = fs.readFileSync(0, "utf8"), script = JSON.parse(fs.readFileSync(dir + "/script.json")), log = dir + "/log.jsonl";
const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").length : 0;
const files = args.flatMap((a, i) => a === "--attach" ? [args[i + 1]] : []).map((f) => [path.basename(f), fs.readFileSync(f, "utf8")]);
fs.appendFileSync(log, JSON.stringify({ args, input, files, cwd: process.cwd(), listing: fs.readdirSync("."), env: Object.keys(process.env) }) + "\\n");
const s = script[Math.min(n, script.length - 1)], resumed = args.includes("--resume");
process.on("SIGINT", () => { fs.writeFileSync(dir + "/stopped", ""); say({ type: "turn.cancelled" }); process.exit(130); });
say({ type: "session.started", thread_id: "t" + n, resumed, target: s.target ?? (resumed ? null : "cloud") });
if (s.read !== false) for (const [name, text] of files) say({ type: "item.completed", item: { kind: "step", tool_name: "bash", status: "completed", title: name, detail: [{ kind: "command", text: "cat ~/.perplexity/attachments/x/" + name }, { kind: "output", text: (text.match(/\\[end of part [^\\]]*\\]/g) || []).join(" ") }] } });
for (const e of s.events ?? []) say(e);
if (s.hang) setInterval(() => {}, 1000);
else if (s.error) { say({ type: "error", code: s.error, error: s.detail }); process.exitCode = 1; }
else { for (const m of s.grow ?? []) say({ type: "item.updated", item: { id: "a", kind: "answer_markdown", markdown: m } }); say({ type: "item.completed", item: { id: "a", kind: "answer_markdown", markdown: s.answer } }); say({ type: "turn.completed" }); }
`;

async function setup(t, script, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-test-"));
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "script.json"), JSON.stringify(script));
  const p = await plugin({}, { bin, modelCache: path.join(dir, "models.json"), pplxHome: dir, chargeCheckMs: 10, ...options });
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
  assert.ok(a.args.includes("--incognito") && a.input.includes("S-PROMPT"));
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

test("anything aimed at a device stops at once and isn't retried", async (t) => {
  for (const s of [{ target: "here", hang: true }, { events: [{ type: "interaction.requested", kind: "approval" }], hang: true }, { events: [step("ls", "switch_device")], hang: true }]) {
    const { ask, log } = await setup(t, [s]);
    assert.equal((await (await ask({})).json()).error.code, "device_execution_blocked");
    assert.equal(log().length, 1);
  }
});

test("long input goes to attachments whole; an unread one is refused; over the limit nothing is sent", async (t) => {
  const system = Array.from({ length: 9000 }, (_, i) => `第${i}条：规则文字`).join("\n");
  const messages = [{ role: "system", content: system }, { role: "user", content: "现在的问题" }];
  const ok = await setup(t, [{ answer: "done" }]);
  assert.equal((await ok.ask({ messages })).status, 200);
  const [l] = ok.log();
  assert.ok(l.input.length <= INLINE_CHARS && l.input.includes("现在的问题"));
  assert.equal(l.files[0][1].replace(/\n\[end of part [^\]]*\]\n/g, ""), "== AGENT INSTRUCTIONS ==\n" + system);
  const no = await setup(t, [{ answer: "done", read: false }]);
  assert.equal((await (await no.ask({ messages })).json()).error.code, "context_not_read");
  const r = await ok.ask({ messages: [{ role: "user", content: "x".repeat(400_001) }] });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, "context_length_exceeded");
  assert.equal(ok.log().length, 1);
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
  assert.equal((await off.ask({})).status, 200);
  const { ask, dir, log } = await setup(t, [{ answer: "ok" }], { stopOnCredits: true });
  fs.writeFileSync(path.join(dir, "paid"), "");
  await ask({});
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await ask({})).status, 402);
  assert.equal(log().length, 1);
});

test("sign-in, models and usage", async (t) => {
  const { p, dir, auth } = await setup(t, []);
  assert.deepEqual(Object.keys(await p.provider.models()), ["m1"]);
  const sign = async () => (await p.auth.methods[0].authorize()).callback();
  assert.equal((await sign()).accountId, "user@example.invalid");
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

test("which commands count as reading attachments", () => {
  const n = ["context-01.txt"];
  for (const c of [A, `${A} | head -c 9000`, `wc -c ~/.perplexity/attachments/ab/*; ${A}`, "f=~/.perplexity/attachments/a/context-01.txt; sed -n '1,90p' \"$f\"", `sed 's/filler words\\. //g' ${A.slice(4)} | head -c 5000`, `sed -n 5,9p ${A.slice(4)}`, "for i in 01 02; do cat ~/.perplexity/attachments/a/context-$i.txt; done"]) assert.ok(onlyReads(c, n), c);
  for (const c of ["uname -sm", `${A}; uname -a`, `${A} > out.txt`, `${A} | bash`, `cat /etc/passwd context-01.txt`, `${A}; echo $(hostname)`, `${A} "$(id)"`, `python3 x.py context-01.txt`, "cat ~/.perplexity/attachments/../../.ssh/id", `sort -o ${A} ${A}`, `sed -n '1w out' ${A.slice(4)}`, `sed '1e id' ${A.slice(4)}`, `sed 1e ${A.slice(4)}`, `sed 's/a/b/e' ${A.slice(4)}`, `sed 's/a/b/w out' ${A.slice(4)}`, `rg --pre sh x ${A.slice(4)}`]) assert.ok(!onlyReads(c, n), c);
  assert.equal(judge(step("curl x"), { names: n }).kind, "cloud");
  assert.equal(judge({ type: "item.completed", item: { kind: "subagent" } }).kind, "cloud");
  assert.equal(judge({ type: "session.started", target: null, resumed: true }).kind, "device");
  assert.equal(judge({ type: "session.started", target: null, resumed: true }, { resumed: true }), null);
});

test("tool call parsing", () => {
  const tools = [{ name: "shell", parameters: { required: ["command"] } }];
  const args = (s) => JSON.parse(readCalls(s, tools).calls[0].function.arguments).command;
  assert.equal(args('<tool_call>{"name":"shell","arguments":{"command":"a\nb"}}</tool_call>'), "a\nb");
  assert.equal(args('<tool_call>{"name":"shell","arguments":{"command":"echo </tool_call>"}}</tool_call>'), "echo </tool_call>");
  assert.equal(args('<tool_call>```json\n{"name":"shell","arguments":"{\\"command\\":\\"x\\"}"}\n```</tool_call>'), "x");
  assert.equal(readCalls(`先看一下。${CALL}${CALL}`, tools).calls.length, 2);
  assert.ok(readCalls('<tool_call>{"name":"rm","arguments":{}}</tool_call>', tools).broken);
  assert.ok(readCalls('<tool_call>{"name":"shell","arguments":{}}</tool_call>', tools).broken);
  assert.equal(readCalls("a < b", tools).text, "a < b");
});

test("images are mentioned, not dropped silently", () => {
  assert.match(build({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }, { maxChars: 1e5 }).text, /image_url part omitted/);
});

test("finding the CLI: option, variable, PATH, installer folder; none is a clear error", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "perplexity");
  fs.writeFileSync(bin, "", { mode: 0o755 });
  assert.equal(locate("/given/cli", { PATH: dir }), "/given/cli");
  assert.equal(locate(undefined, { MAGPIE_PERPLEXITY_CLI_BIN: "/env/cli", PATH: dir }), "/env/cli");
  assert.equal(locate(undefined, { PATH: `relative:${dir}` }), bin);
  assert.equal(locate(undefined, { PATH: "", PERPLEXITY_BIN_DIR: dir }), bin);
  const p = await plugin({}, { bin: path.join(dir, "nothing"), modelCache: path.join(dir, "m.json") });
  t.after(() => p.dispose());
  const r = await (await p.auth.methods[0].authorize()).callback();
  assert.equal(r.type, "failed");
  assert.match(r.error, /not found[\s\S]*perplexity login --account-only/);
});

import { PART_TOKENS, tokensOf } from "./prompt.mjs";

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

test("long input, first and resumed: one attachment each, every range allowed and whole", async (t) => {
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
    const bytes = Buffer.from(run.files[0][1]);
    const parts = [...run.input.matchAll(/^tail -c \+(\d+) FILE \| head -c (\d+)$/gm)].map(([c, from, size]) => {
      assert.ok(onlyReads(c.replace("FILE", "~/.perplexity/attachments/ab/context-01.txt"), ["context-01.txt"]), c);
      return bytes.subarray(from - 1, from - 1 + Number(size)).toString();
    });
    assert.ok(parts.length > 1 && parts.every((p) => tokensOf(p) <= PART_TOKENS + 50));
    assert.equal(parts.join(""), run.files[0][1]);
    assert.ok(run.files[0][1].replace(/\n\[end of part [^\]]*\]\n/g, "").includes(want));
  }
});

const CALL2 = '<tool_call>{"name":"shell","arguments":{"description":"d","command":"ls"}}</tool_call>';
async function toolTurn(t) {
  const s = await setup(t, [{ answer: CALL2 }, { answer: "ok" }]);
  const messages = [user("go")];
  const m = (await (await s.ask({ messages, tools: [SHELL] })).json()).choices[0].message;
  const next = (reply, result = "R") => s.ask({ messages: [...messages, reply, { role: "tool", tool_call_id: reply.tool_calls[0].id, content: result }], tools: [SHELL] });
  const recorded = (args, id) => ({ ...m, tool_calls: m.tool_calls.map((c) => ({ ...c, id: id ?? c.id, function: { ...c.function, arguments: args } })) });
  return { ...s, m, next, recorded };
}

test("reordered argument keys are the same call", async (t) => {
  const { log, next, recorded } = await toolTurn(t);
  await next(recorded('{ "command": "ls", "description": "d" }'));
  assert.ok(log()[1].args.includes("--resume") && !log()[1].input.includes("CHANGES SINCE"));
});

test("arguments the client rewrote are resumed and told to the model", async (t) => {
  const { log, next, recorded } = await toolTurn(t);
  await next(recorded('{"command":"ls -a","timeout":5}'));
  assert.ok(log()[1].args.includes("--resume") && log()[1].input.includes("other arguments") && log()[1].input.includes("ls -a"));
});

test("another call ID is another conversation", async (t) => {
  const { log, next, recorded } = await toolTurn(t);
  await next(recorded('{"command":"ls","description":"d"}', "call_000000000000000000000000"));
  assert.ok(!log()[1].args.includes("--resume"));
});

test("a session is handed out only once", async (t) => {
  const { log, next, m } = await toolTurn(t);
  await next(m);
  await next(m);
  assert.ok(!log()[2].args.includes("--resume"));
});

test("an unknown CLI failure says why, without local paths", async (t) => {
  const { ask } = await setup(t, [{ error: "runtime_failed", detail: "too many files: /private/some/place.txt" }]);
  const { error } = await (await ask({})).json();
  assert.equal(error.code, "runtime_failed");
  assert.ok(error.message.includes("too many files") && !error.message.includes("/private"));
});
