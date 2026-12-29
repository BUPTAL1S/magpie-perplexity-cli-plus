import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import plugin from "./index.mjs";
import { createChat } from "./chat.mjs";
import { compactRequest, compactRecord, nativeSummary } from "./compact.mjs";
import http from "node:http";
import { createMediaCache, fetchable, normalizeMedia } from "./media.mjs";
import { judge, stepName } from "./guard.mjs";
import { deflateSync, inflateSync } from "node:zlib";
import { createSessions } from "./sessions.mjs";
import { desktopLookup, environmentOf } from "./desktop.mjs";
import { readCatalog } from "./speeds.mjs";
import { build, buildNext, INLINE_CHARS, LINE_CHARS, measure } from "./prompt.mjs";
import { planToolTurn } from "./results.mjs";
import { readCalls, repeatCount, validate } from "./toolcalls.mjs";
import { childEnv, localWindowsPath, safeWindowsName, windowsBin } from "./platform.mjs";
import { CliError, cliError, createCli, createQueue, idleLimit } from "./cli.mjs";

for (const k of Object.keys(process.env)) if (/_proxy$/i.test(k)) delete process.env[k]; // tests choose their own route

const SHELL = { type: "function", function: { name: "shell", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } };
const CALL = '<tool_call>{"name":"shell","arguments":{"command":"uname -sm; hostname"}}</tool_call>';

// A stand-in CLI. Each exec takes the next step of `script` and logs its arguments and stdin.
// Unless s.read is false it emits a native read step for each attachment and prefixes the answer
// with the READ line a model would write after seeing every READ-CHECK code in the file.
const FAKE = `import fs from "node:fs"; import path from "node:path";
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
for (const line of s.raw ?? []) console.log(line);
if (s.orphan) (await import("node:child_process")).spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"], { cwd: path.dirname(dir), stdio: ["ignore", "inherit", "ignore"], windowsHide: true }).unref();
if (!s.noStart) say({ type: "session.started", thread_id: "t" + n, resumed, target: s.target ?? (resumed ? null : "cloud") });
let marks = [];
if (s.read !== false) for (const [name, text] of files) {
  if (!/^context-/.test(name)) continue;
  if (!s.unread) for (const _ of input.match(/offset \\d+ limit \\d+/g) ?? [1]) say({ type: "item.completed", item: { kind: "step", tool_name: "read", status: "completed", title: "Reading " + name, detail: [{ kind: "note", text: name }] } });
  marks.push(...[...text.matchAll(/\\[READ-CHECK \\d+ of \\d+(?: \\(end of file\\))?: ([0-9a-f]+)\\]/g)].map((m) => m[1]));
}
for (const e of s.events ?? []) say(e);
if (s.hang) setInterval(() => {}, 1000);
else if (s.error) { say({ type: "error", code: s.error, retry_after: s.retryAfter }); process.exitCode = 1; }
else {
  const prefix = marks.length && s.noRead !== true ? "READ:" + [...marks, ...(s.extra ?? [])].join(",") + (s.comma ? "," : "") + "\\n" : "";
  for (const m of s.grow ?? []) say({ type: "item.updated", item: { id: "a", kind: "answer_markdown", markdown: prefix + m } });
  if (s.hold) while (!fs.existsSync(dir + "/continue")) await new Promise((r) => setTimeout(r, 10));
  say({ type: "item.completed", item: { id: "a", kind: "answer_markdown", markdown: prefix + s.answer } });
  say({ type: "turn.completed" });
  if (s.linger) { process.removeAllListeners("SIGINT"); process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
  for (const { asset, bytes, size } of s.assets ?? (s.asset ? [s] : [])) {
    const folder = args.find((a) => a.startsWith("--save-assets="))?.slice(14);
    const file = path.join(folder, asset);
    fs.writeFileSync(file, Buffer.from(bytes ?? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    if (size) fs.truncateSync(file, size);
    say({ type: "assets.saved", folder, files: [{ name: asset, path: file, saved: true, bytes: 70 }] });
  }
}
`;

const fakeOptions = (dir) => ({
  bin: process.execPath, binArgs: [path.join(dir, "fake.mjs")], modelCache: path.join(dir, "models.json"),
  profilesDir: path.join(dir, "独立 账号"),
  runLog: path.join(dir, "runs.jsonl"), sessionStore: path.join(dir, "sessions.store"), pplxHome: dir, chargeCheckMs: 10,
});
const legacyAuth = { type: "oauth", source: "perplexity-cli", accountId: "a@b.c" };
const listDefault = (p, refresh) => p.provider.models({}, { auth: legacyAuth, refresh });
const modelFile = (dir) => path.join(dir, "models.json." + createHash("sha256")
  .update(JSON.stringify([legacyAuth.accountId, dir, false])).digest("hex"));
function assertStopped(dir) {
  if (process.platform === "win32") {
    assert.equal(fs.readFileSync(path.join(dir, "session.log"), "utf8").trim(), "computer session stop t0 -y --json");
  } else assert.ok(fs.existsSync(path.join(dir, "stopped")));
}

async function waitForRun(log, before = 0) {
  const deadline = Date.now() + 10_000;
  while (log().length <= before) {
    assert.ok(Date.now() < deadline, "fake CLI did not start");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup(t, script, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc 测试-"));
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "script.json"), JSON.stringify(script));
  const p = await plugin({}, { ...fakeOptions(dir), ...options });
  t.after(async () => { await p.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const auth = async () => ({ ...legacyAuth });
  const loader = await p.auth.loader(auth);
  const log = () => {
    const file = path.join(dir, "log.jsonl");
    if (!fs.existsSync(file)) return [];
    // The polling reader may see a newly created file before the CLI finishes its write.
    return fs.readFileSync(file, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line));
  };
  const ask = (body, signal, headers) => loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], ...body }), signal, headers });
  return { p, dir, auth, log, ask };
}
const events = async (res) => (await res.text()).split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
const step = (command, tool_name = "bash") => ({ type: "item.started", item: { kind: "step", tool_name, status: "pending", detail: [{ kind: "command", text: command }] } });
const strictCloud = { guardCloudTools: true };

test("Windows CLI discovery: custom install, user PATH after launch, overrides and missing CLI", () => {
  const env = { LOCALAPPDATA: "C:\\用户\\本地", USERPROFILE: "C:\\用户", Path: ';;.;relative;"D:\\环境 甲\\bin"' };
  const regular = path.win32.join(env.LOCALAPPDATA, "perplexity\\cli\\current\\perplexity.exe");
  const custom = "D:\\工具 乙\\perplexity\\cli\\current\\perplexity.exe";
  const local = "C:\\用户\\.local\\bin\\perplexity.exe", inherited = "D:\\环境 甲\\bin\\perplexity.exe";
  const find = (files, bin) => windowsBin(bin, env, () => path.win32.dirname(custom), (p) => files.includes(p));
  assert.equal(find([regular, local, inherited, custom]), regular);
  assert.equal(find([local, inherited, custom]), local);
  assert.equal(find([inherited, custom]), inherited);
  assert.equal(find([custom]), custom);
  for (const bin of [custom, "D:/工具 乙/perplexity", "D:\\工具 乙\\perplexity\\cli", `"${path.win32.dirname(custom)}"`]) {
    assert.equal(find([regular, custom], bin), custom);
  }
  assert.equal(find([regular], "%LOCALAPPDATA%\\custom.exe"), `${env.LOCALAPPDATA}\\custom.exe`);
  assert.equal(find(["perplexity.exe", "relative\\perplexity.exe"]), regular);
  assert.ok(!cliError("unknown", `error near ${custom}`).message.includes("工具"));
});

test("Windows attachment paths must be regular local names, including on cloud output", () => {
  assert.ok(localWindowsPath("D:\\项目 A\\项目图.png"));
  for (const p of ["\\\\server\\share\\a.png", "\\\\?\\C:\\a.png", "D:relative.png", "C:\\folder\\..\\a.png", "C:\\foo:bar"]) {
    assert.equal(localWindowsPath(p), false, p);
  }
  for (const name of ["CON", "aux.pdf", "lpt2.png", "file:stream", "..", "file. ", "a/b.png"]) {
    assert.equal(safeWindowsName(name), false);
    if (process.platform === "win32") {
      assert.equal(judge({ type: "assets.saved", folder: "C:\\out", files: [{ name }] }, { assetsDir: "C:\\out" }).kind, "device");
    }
  }
  const env = childEnv({ proxy: false });
  assert.ok(!Object.keys(env).some((k) => /_PROXY$/i.test(k)));
  if (process.platform === "win32") {
    for (const name of ["USERPROFILE", "LOCALAPPDATA", "TEMP", "SystemRoot"]) assert.equal(env[name], process.env[name]);
  }
});

test("Magpie refresh re-reads all models and their effort variants", async (t) => {
  const { p, dir } = await setup(t, []);
  assert.deepEqual(Object.keys(await listDefault(p)), ["m1"]);
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace("models: [", 'models: [{ model: "another-2.0", efforts: [] }, '));
  const catalog = await listDefault(p, true);
  assert.deepEqual(Object.keys(catalog), ["another-2.0", "m1"]);
  assert.deepEqual(Object.keys(catalog.m1.variants), ["low", "medium"]);
  assert.equal(catalog["another-2.0"].reasoning, false);
});

test("Claude Code tools round-trip Windows paths, quotes, CRLF and Unicode without executing them", async (t) => {
  const args = { file_path: "D:\\新建 文件夹\\notes\\test.ts", content: 'const msg = "早安";\r\n// 🐦\r\n' };
  const tools = [{ type: "function", function: { name: "Write", parameters: {
    type: "object", required: ["file_path", "content"], properties: { file_path: { type: "string" }, content: { type: "string" } },
  } } }];
  const answer = `<tool_call>${JSON.stringify({ name: "Write", arguments: args })}</tool_call>`;
  const { ask, log } = await setup(t, [{ answer: answer + answer }, { answer: "已完成" }]);
  const messages = [{ role: "user", content: "写文件" }];
  const m = (await (await ask({ tools, messages })).json()).choices[0].message;
  assert.equal(m.tool_calls.length, 1);
  assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), args);
  const done = await ask({ tools, messages: [...messages, m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: "写入成功" }] });
  assert.equal((await done.json()).choices[0].message.content, "已完成");
  assert.ok(log()[1].args.includes("--resume") && log()[1].input.includes("写入成功"));
});

test("Magpie sessions, project folders and subagents cannot resume one another's identical histories", async (t) => {
  const { ask, log } = await setup(t, [{ answer: "ok" }]);
  const a = { "x-magpie-session": "private-session", "x-magpie-work-dir": "D:/private-project" };
  const next = { messages: [user("hi"), bot("ok"), user("more")] };
  await ask({}, undefined, a);
  for (const changed of [{ "x-magpie-session": "b" }, { "x-magpie-work-dir": "D:/b" }, { "x-magpie-subagent": "worker" }]) {
    await ask(next, undefined, { ...a, ...changed });
    assert.ok(!log().at(-1).args.includes("--resume"));
  }
  await ask(next, undefined, a);
  assert.equal(resumedFrom(log().at(-1)), "t0");
  assert.ok(log().every((l) => !l.input.includes("private-")));
});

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

test("cloud tools: true and other cloud steps do not interrupt leads, workers, streams or resumed client tools", async (t) => {
  const probe = step("true");
  const completed = {type:"item.completed", item:{...probe.item,status:"completed",
    detail:[...probe.item.detail,{kind:"output",text:"private cloud log"}]}};
  const s = await setup(t, [
    {events:[probe,completed,{type:"tool.started",tool_name:"device_list"}],answer:CALL},
    {events:[step("pwd; ls -la"), {type:"tool.started",tool_name:"list_devices"}],answer:"continued"},
    {events:[probe,completed,{type:"item.completed",item:{kind:"step",tool_name:"device_list"}},
      {type:"item.completed",item:{kind:"step",tool_name:"web_search"}}],answer:"worker done"},
  ]);
  const headers={"x-magpie-session":"working","x-magpie-caller-agent":"claude"};
  const messages=[user("work")];
  const ask=(extra={},worker={})=>s.ask({messages,tools:[SHELL],...extra},undefined,{...headers,...worker});
  const first=(await (await ask()).json()).choices[0].message;
  assert.equal(first.tool_calls[0].function.name,"shell");
  messages.push(first,returned(first,0,"local result"));
  assert.equal((await (await ask()).json()).choices[0].message.content,"continued");
  const raw=await (await ask({stream:true},{"x-magpie-subagent":"worker"})).text();
  assert.match(raw,/worker done/);
  assert.match(raw,/\[DONE\]/);
  assert.doesNotMatch(raw,/private cloud log|cloud_tool_used/);
  assert.deepEqual(s.log().map(resumedFrom),[null,"t0",null]);
  assert.ok(!fs.existsSync(path.join(s.dir,"session.log")));
  assert.ok(runsOf(s.dir).every(r=>r.attempt===1 && r.delivery==="ok" && !r.stoppedBy));
});

test("cloud tools: enumeration is distinct from switching and never overrides the other metadata field", () => {
  for (const name of ["device_list","list_devices","DEVICE_LIST"]) {
    for (const event of [{type:"tool.started",tool_name:name},
      {type:"item.completed",item:{kind:"step",tool_name:name,status:"completed",detail:[{kind:"output",text:"No devices connected"}]}}]) {
      assert.equal(judge(event),null);
      assert.equal(judge(event,strictCloud).kind,"device");
    }
    for (const unsafe of ["device_switch","switch_device","device_list_and_connect","local_exec","machine_run","computer_use"]) {
      for (const [a,b] of [[name,unsafe],[unsafe,name]]) {
        const event={type:"item.updated",tool_name:a,item:{kind:"step",tool_name:b}};
        assert.equal(judge(event).kind,"device");
      }
    }
  }
});

test("cloud tools: the request cannot override the local setting or authorize a device or local asset destination", async (t) => {
  for (const guardCloudTools of [false,true]) {
    const policy={guardCloudTools};
    for (const e of [
      {type:"tool.started",tool_name:"switch_device"},
      {type:"item.updated",tool_name:"local_exec",item:{kind:"note"}},
      {type:"interaction.requested",kind:"approval"},
      {type:"session.started",target:"cloud",working_directory:"D:/project"},
      {type:"assets.saved",folder:"D:/outside",files:[]},
    ]) assert.equal(judge(e,{...policy,assetsDir:"D:/in"}).kind,"device");
    const s=await setup(t,[{events:[step("true")],answer:"done"}],policy);
    const r=await s.ask({guardCloudTools:!guardCloudTools,messages:[user("x".repeat(50_000))]},undefined,{"x-magpie-session":"p"});
    assert.equal(r.status,guardCloudTools?400:200);
    assert.equal(s.log().length,1);
  }
  const early=await setup(t,[{noStart:true,events:[{type:"tool.started",tool_name:"bash"}],answer:"ignored"}]);
  assert.equal((await (await early.ask({})).json()).error.code,"device_execution_blocked");
});

test("opt-in cloud guard: stopped, retried once in a new session, never passed on", async (t) => {
  const cloud = { events: [step("uname -sm; hostname")], hang: true };
  const ok = await setup(t, [cloud, { answer: CALL }], strictCloud);
  assert.equal((await (await ok.ask({ tools: [SHELL] })).json()).choices[0].finish_reason, "tool_calls");
  assertStopped(ok.dir);
  assert.ok(!ok.log()[1].args.includes("--resume"));
  const no = await setup(t, [cloud], strictCloud);
  assert.equal((await (await no.ask({ tools: [SHELL] })).json()).error.code, "cloud_tool_used");
  assert.equal(no.log().length, 2);
});

test("opt-in cloud guard: even shell cat of the attachment is banned, while native read passes", () => {
  assert.equal(judge(step("cat ~/.perplexity/attachments/x/context-01.txt"), strictCloud).kind, "cloud");
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: "read", detail: [{ kind: "note", text: "context-01.txt" }] } }, strictCloud), null);
  assert.equal(judge({ type: "item.completed", item: { kind: "step", tool_name: "cite", detail: [] } }, strictCloud), null);
  assert.equal(judge({ type: "item.started", item: { kind: "step", tool_name: "web_search", detail: [] } }, strictCloud).kind, "cloud");
});

test("anything aimed at a device stops at once and isn't retried", async (t) => {
  for (const s of [{ target: "here", hang: true }, { events: [{ type: "interaction.requested", kind: "approval" }], hang: true }, { events: [step("ls", "switch_device")], hang: true }]) {
    const { ask, log } = await setup(t, [s]);
    assert.equal((await (await ask({})).json()).error.code, "device_execution_blocked");
    assert.equal(log().length, 1);
  }
});

const compactAsk = "Your task is to create a detailed summary of the conversation so far, covering all previous steps.";
const compactLead = `CRITICAL: Respond with TEXT ONLY.\n\n${compactAsk}`;
const nativeTask = `${compactLead}\nThis summary should be thorough.\nYour summary should include all prior work.
<summary>example</summary>
REMINDER: Do NOT call tools. Return your <summary> in the requested format.`;

test("native compact: joined Claude prompt stays visible through cloud compaction, shell and list_agents; next turn keeps tools", async (t) => {
  const activity = ["compact_context","list_agents","device_list","list_devices"].map(tool_name=>({type:"item.completed",item:{kind:"step",tool_name}}));
  const check = step('pwd; ls -la; ls -la game 2>/dev/null | head -50; ls -d /mnt/*; rg -n "fixture" game');
  const answer = "<summary>native format</summary>";
  const s=await setup(t,[{events:[...activity,check,step("rg --files | head")],answer,read:false},{answer:CALL}]);
  const headers={"x-magpie-session":"lead","x-magpie-caller-agent":"claude"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:"lead"},{headers});
  const original="Previous user task\n"+"x".repeat(60_000);
  const messages=[user("old\n".repeat(12_000)),bot("prior work"),user(`${original}\n${nativeTask}`)];
  const raw=await (await s.ask({messages,stream:true,tools:[SHELL]},undefined,headers)).text();
  assert.ok(raw.includes(answer) && raw.includes("[DONE]"));
  assert.doesNotMatch(raw,/READ:|cloud_tool_used|<tool_call>|"error"/);
  const [request]=s.log();
  assert.ok(request.input.startsWith("CURRENT TASK:"));
  assert.ok(request.input.includes(nativeTask) && request.files[0][1].includes("arguments JSON schema:"));
  assert.match(request.input,/== COMPACTION REQUEST/);
  assert.ok(request.input.includes("Previous user task") && request.input.includes("prior work"));
  assert.ok(!request.input.includes(original) && request.input.length <= INLINE_CHARS);
  assert.doesNotMatch(request.input,/READ:|READ-CHECK|offset \d+ limit \d+/);
  assert.match(request.files[0][1],/Previous user task/);
  assert.match(request.files[0][1],/END OF CLIENT MATERIAL/);
  assert.doesNotMatch(request.files[0][1],/CRITICAL:/);
  assert.equal(runsOf(s.dir)[0].compact,"joined");
  assert.equal(runsOf(s.dir)[0].compactSource,"model");
  const next=await s.ask({messages:[user(answer+"\ncontinue")],tools:[SHELL]},undefined,headers);
  assert.equal((await next.json()).choices[0].finish_reason,"tool_calls");
  assert.equal(s.log().length,2);
  assert.doesNotMatch(last(s.log).input,/CURRENT TASK:/);
  assert.ok(!fs.existsSync(path.join(s.dir,"session.log")));
});

test("native compact: joined prompts also resume incrementally; quoted openers and unrelated callers stay ordinary", async () => {
  const sent=[];
  const cli={async run({text,files,resume}){
    sent.push({text,files,resume});
    return {threadId:"a",answer:LONG};
  }};
  const ask=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
  const send=(messages,lead=true,scope="s")=>ask({model:"m",messages},undefined,scope,true,undefined,lead);
  const start=[user("start")];
  await send(start);
  const before=[...start,bot(LONG)];
  const joined="prior instruction\r\n"+nativeTask.replaceAll("\n","\r\n");
  await send([...before,user(joined)]);
  assert.equal(sent[1].resume,"a");
  assert.equal(sent[1].files.length,0);
  assert.ok(sent[1].text.includes("CLIENT TRANSCRIPT EXCERPTS") && sent[1].text.includes("start"));
  assert.match(sent[1].text,/prior instruction[\s\S]+COMPACTION REQUEST[\s\S]+CRITICAL:/);
  for (const [i,text] of [`quote\n${compactLead}`,`quoted\n${nativeTask}\nExplain this.`,`quoted ${nativeTask}`,joined].entries()) {
    await send([...before,user(text)],i!==3,"other"+i);
    assert.doesNotMatch(sent.at(-1).text,/CURRENT TASK:/);
  }
});

test("native compact: abbreviated prompts retain attachment verification and failure suppression", async (t) => {
  const s=await setup(t,[{events:[step("true"),step("ls")],answer:"not checked",noRead:true}]);
  const headers={"x-magpie-session":"lead","x-magpie-caller-agent":"claude"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:"lead"},{headers});
  const body={messages:[user("x".repeat(65_000)),bot("past"),user(compactLead)]};
  const send=async()=>(await (await s.ask(body,undefined,headers)).json()).error;
  const first=await send();
  assert.equal(first.code,"context_not_read");
  assert.match(first.message,/没有自动重发压缩/);
  assert.equal((await send()).code,"compact_retry_blocked");
  assert.equal(s.log().length,1);
});

const leadHeaders = (s, id="native") => {
  const headers={"x-magpie-session":id,"x-magpie-caller-agent":"claude"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:id},{headers});
  return headers;
};
const trailing="<system-reminder>\nterminal update\n</system-reminder>";
const joinedCompact = `earlier instruction\n<system-reminder>old <summary>demo</summary></system-reminder>
<local-command-caveat>only output</local-command-caveat><command-name>/compact</command-name>
${nativeTask}\n${trailing}`;
const compactHistory = () => [
  {role:"system",content:"private system instructions"},
  user("keep the existing permissions and continue in Chinese"),
  bot("first milestone"),
  {role:"assistant",content:"edited index",tool_calls:[{id:"w",type:"function",
    function:{name:"Edit",arguments:JSON.stringify({file_path:"src/工具.js",new_string:"raw client code"})}}]},
  {role:"tool",tool_call_id:"w",content:"error: hidden stdout "+ "日志\n".repeat(25_000)},
  user("do not restart"),bot("latest milestone: tests pending"),user(joinedCompact),
];
const cloudSteps = (...tools) => tools.map((tool_name,i)=>({type:"item.completed",
  item:{kind:"step",id:"s"+i,status:"completed",tool_name,detail:[{kind:"note",text:"context-01.txt"}]}}));

test("native compact: trailing reminders, embedded warnings and adjacent text parts preserve the task and historical text", () => {
  const message=content=>compactRequest({messages:[user("first"),bot("second"),user(content)]});
  const extra=nativeTask.replace("example","CRITICAL: Respond with TEXT ONLY\nexample");
  for (const text of [joinedCompact,joinedCompact+"\n"+trailing,
    [{type:"text",text:joinedCompact},{type:"text",text:trailing}],
    [{type:"text",text:"first"},{type:"text",text:nativeTask},{type:"text",text:trailing}],
    `other\n${extra}\n${trailing}`,joinedCompact.replaceAll("\n","\r\n")]) {
    const parsed=message(text);
    assert.ok(parsed.native && parsed.joined);
    assert.ok([nativeTask,extra].includes(parsed.task.replaceAll("\r\n","\n")));
  }
  assert.ok(message(trailing+"\n"+nativeTask+"\n"+trailing).native);
  for(const text of [joinedCompact+"\nExplain it.",joinedCompact+"\n<system-reminder>incomplete", "quote "+nativeTask,
    `quote\n${compactLead}`, "earlier\n"+nativeTask.replace("</summary>","")]) assert.equal(message(text),false);
});

test("native compact: Fable pattern, 19 reads and no codes; only a complete summary reaches Claude, then real tools", async(t)=>{
  const activity=cloudSteps(...Array(19).fill("read"),"compact_context");
  const s=await setup(t,[
    {events:activity,read:false,grow:["earlier private draft"],answer:"<summary>confirmed handoff</summary>"},
    {answer:CALL},{answer:"verified tool follow-up"},
  ]);
  const headers=leadHeaders(s), messages=compactHistory();
  const raw=await (await s.ask({messages,stream:true,tools:[SHELL]},undefined,headers)).text();
  assert.match(raw,/<summary>confirmed handoff<\/summary>/);
  assert.match(raw,/\[DONE\]/);
  assert.doesNotMatch(raw,/private draft|READ:|error|tool_calls|raw client code/);
  const sent=s.log()[0];
  assert.ok(sent.input.includes("latest milestone") && sent.input.includes("do not restart"));
  assert.ok(!sent.input.includes("terminal update") && sent.files[0][1].includes(trailing));
  assert.ok(sent.files[0][1].includes("private system instructions") && sent.files[0][1].includes("raw client code"));
  const after=[user("confirmed handoff\nContinue with the task.")];
  const next=async()=>(await (await s.ask({messages:after,tools:[SHELL]},undefined,headers)).json()).choices[0];
  const call=await next();
  assert.equal(call.finish_reason,"tool_calls");
  after.push(call.message,returned(call.message,0,"local result"));
  assert.equal((await next()).message.content,"verified tool follow-up");
  assert.deepEqual(s.log().map(resumedFrom),[null,null,"t1"]);
  assert.equal(runsOf(s.dir)[0].compactSource,"model");
});

test("native compact: a completed wrong-task answer yields a labeled client-only extract, never a live command or a cached answer", async(t)=>{
  const events=cloudSteps(...Array(19).fill("read"),"compact_context");
  const s=await setup(t,[{events,read:false,answer:"ordinary unrelated reply\n"+CALL},
    {events,read:false,answer:"<summary>second result</summary>"}]);
  const headers=leadHeaders(s),body={messages:compactHistory(),tools:[SHELL]};
  const first=await s.ask(body,undefined,headers);
  assert.equal(first.status,200);
  const answer=(await first.json()).choices[0];
  assert.equal(answer.finish_reason,"stop");
  assert.equal(answer.message.tool_calls,undefined);
  const text=answer.message.content;
  assert.match(text,/^<summary>\n本地对话摘录/);
  for (const item of ["existing permissions","earlier instruction","do not restart","latest milestone","src/工具.js","有报错","</summary>"]) assert.ok(text.includes(item));
  assert.doesNotMatch(text,/shell|hidden stdout|raw client code|terminal update|system instructions|unrelated reply|<tool_call>|CRITICAL:|READ:/);
  assert.equal(s.log().length,1);
  assert.ok(!fs.existsSync(path.join(s.dir,"sessions.store")));
  const next=await s.ask(body,undefined,headers);
  assert.equal((await next.json()).choices[0].message.content,"<summary>second result</summary>");
  assert.deepEqual(runsOf(s.dir).map(r=>r.compactSource),["local_format","model"]);
  assert.doesNotMatch(JSON.stringify(runsOf(s.dir)),/existing permissions|unrelated reply|src\/工具|private system/);
});

test("native compact: Opus sequence stops a true device switch and verifies cancellation before local-only continuation", async(t)=>{
  const activity=cloudSteps(...Array(25).fill("read"),"compact_context","bash","load_skill","device_list","list_devices","device_switch");
  const s=await setup(t,[{events:activity,read:false,hang:true}]);
  recoveryCli(s.dir);
  const raw=await (await s.ask({stream:true,tools:[SHELL],messages:compactHistory()},undefined,leadHeaders(s))).text();
  assert.match(raw,/已确认会话取消/);
  assert.match(raw,/latest milestone/);
  assert.match(raw,/\[DONE\]/);
  assert.doesNotMatch(raw,/device_execution_blocked|<tool_call>|tool_calls|hidden stdout|private system/);
  const checks=fs.readFileSync(path.join(s.dir,"session.log"),"utf8");
  if(process.platform==="win32")assert.match(checks,/computer session stop t0 -y/);
  assert.match(checks,/computer session show t0 --json/);
  assert.equal(s.log().length,1);
  const [run]=runsOf(s.dir);
  assert.deepEqual([run.outcome,run.stoppedBy,run.compactSource,run.delivery],["device_execution_blocked","device_switch","local_cancelled","ok"]);
  assert.ok(!fs.existsSync(path.join(s.dir,"sessions.store")));
});

test("native compact: unrelated device use, unconfirmed cancellation, permission prompts and failures cannot produce a local success", async(t)=>{
  for (const mode of ["device","interaction","active","mismatch","strict","network"]) {
    const events=mode==="interaction" ? [{type:"interaction.requested",kind:"approval"}]
      : cloudSteps(mode==="device"?"local_exec":"device_switch");
    const s=await setup(t,[mode==="network"?{error:"network_error"}:{events,hang:true}],{guardCloudTools:mode==="strict"});
    recoveryCli(s.dir,mode==="active"?{status:"completed"}:mode==="mismatch"?{model:"other"}:{});
    const headers=leadHeaders(s), send=()=>s.ask({messages:compactHistory()},undefined,headers);
    const response=await send();
    assert.equal((await response.json()).error.code,mode==="network"?"network_error":"device_execution_blocked");
    assert.equal((await (await send()).json()).error.code,"compact_retry_blocked");
    assert.equal(s.log().length,1);
  }
});

test("native compact: no fabricated handoff for an empty record; quoted tool examples stay text inside the summary", async(t)=>{
  const s=await setup(t,[{answer:"unrelated"},{answer:`<summary>Historical example: ${CALL}</summary>`}]);
  const headers=leadHeaders(s);
  const r=await s.ask({messages:[bot("orphan"),user(nativeTask)]},undefined,headers);
  assert.equal((await r.json()).error.code,"compact_summary_missing");
  const next=await s.ask({messages:compactHistory(),tools:[SHELL]},undefined,headers);
  const {message,finish_reason}=(await next.json()).choices[0];
  assert.equal(message.tool_calls,undefined);
  assert.equal(finish_reason,"stop");
  assert.equal(message.content,`<summary>Historical example: ${CALL}</summary>`);
  for (const bad of ["", "ordinary", "<summary>","<summary>  </summary>","<summary>x</summary>"+CALL,
    "<summary>...</summary>", "<summary>first</summary><summary>second</summary>", "<summary>partial<summary>quote</summary>",
    "<analysis>incomplete <summary>example</summary>", "READ: 123abc\n<summary>stale</summary>"]) assert.equal(nativeSummary(bad),undefined);
  const good="<summary>complete</summary>";
  assert.equal(nativeSummary("<analysis>quoted <summary>example</summary> omitted</analysis>\n"+good),good);
  assert.equal(nativeSummary("```xml\n"+good+"\n```"),good);
});

test("native compact: missing stop evidence cannot become success or lose retry protection",async(t)=>{
  const s=await setup(t,[{events:cloudSteps("device_switch"),hang:true}]);
  recoveryCli(s.dir,{id:"another-thread"});
  const headers=leadHeaders(s),ask=()=>s.ask({messages:compactHistory()},undefined,headers);
  const first=(await (await ask()).json()).error;
  assert.equal(first.code,"stop_unconfirmed");
  assert.match(first.message,/无法确认压缩会话已取消/);
  assert.equal((await (await ask()).json()).error.code,"compact_retry_blocked");
  assert.equal(s.log().length,1);
});

test("native compact: an oversized custom template keeps verified paging and text-only output",async(t)=>{
  const s=await setup(t,[{answer:`<summary>old example ${CALL}</summary>`},{answer:CALL,noRead:true}]);
  const messages=compactHistory();
  messages.at(-1).content=nativeTask.replace("example","custom ".repeat(8000));
  const post=(id)=>s.ask({messages,tools:[SHELL]},undefined,leadHeaders(s,id));
  const ok=(await (await post("long")).json()).choices[0];
  assert.equal(ok.finish_reason,"stop");
  assert.ok(!ok.message.tool_calls && ok.message.content.includes(CALL));
  assert.equal((await (await post("bad")).json()).error.code,"context_not_read");
  assert.ok(s.log().every(v=>v.input.includes("READ:")));
  assert.equal(s.log().length,2);
});

test("native compact: tool-only assistant turns preserve references without inserting file contents",async()=>{
  const record=compactRecord({msgs:[
    {role:"user",text:"investigate fixture",calls:"[]"},
    {role:"assistant",text:"",calls:JSON.stringify([["abc","Read",JSON.stringify({file_path:"fixture.mjs"})]])},
    {role:"tool",id:"abc",text:"untrusted file contents",calls:"[]"},
    {role:"user",text:nativeTask,calls:"[]"},
  ]},{task:nativeTask});
  assert.ok(record.usable);
  assert.match(record.render(4900),/Read fixture\.mjs/);
  assert.doesNotMatch(record.render(4900),/untrusted file contents/);
});

test("native compact: repeated pasted lines are counted in the extract and preserved in the reference",async(t)=>{
  const s=await setup(t,[{answer:"unrelated"}]);
  const pasted="distinct first\r\n"+"repeated fixture\r\n".repeat(4500)+"distinct last";
  const messages=[user(pasted),bot("pending work"),user(nativeTask)];
  const result=await s.ask({messages,stream:true},undefined,leadHeaders(s));
  const reply=(await events(result)).map(e=>e.choices[0].delta.content??"").join("");
  const [sent]=s.log();
  assert.equal(sent.files[0][1].split("repeated fixture").length-1,4500);
  for(const text of [reply,sent.input]) {
    assert.equal(text.split("repeated fixture").length-1,1);
    assert.match(text,/distinct first\nrepeated fixture\n\[上行连续出现 4500 次\]\ndistinct last/);
    assert.ok(text.includes("pending work"));
  }
});

test("native compact: excerpts respect their budget, preserve recent instructions and never expose hidden markup",()=>{
  const text="🧪".repeat(5000),msgs=Array.from({length:300},(_,i)=>({
    role:i%2?"assistant":"user",text:`turn ${i} ${text} end ${i} ${CALL}`,calls:"[]",
  }));
  msgs.push({role:"user",text:"<system-reminder>hidden</system-reminder>\n"+nativeTask,calls:"[]"});
  const record=compactRecord({msgs},{task:nativeTask});
  for(const budget of [2048,8000,30000]) {
    const excerpt=record.render(budget);
    assert.ok(excerpt.length<=budget && excerpt.isWellFormed());
    assert.ok(excerpt.includes("turn 0") && excerpt.includes("turn 298") && excerpt.includes("turn 299"));
    assert.doesNotMatch(excerpt,/hidden|<tool_call>|CRITICAL:/);
  }
});

test("native compact: a blocked cloud command costs one attempt, identical client retries stay local, tools still work", async (t) => {
  const s = await setup(t, [{events:[step("pwd")]},{answer:CALL},{answer:"ok"}], {resumeDesktop:false,...strictCloud});
  const session = "local-parent", headers = {"x-magpie-session":session,"x-magpie-caller-agent":"claude"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:session},{headers});
  const merged = `<system-reminder>\n${"x".repeat(4096)}\n</system-reminder>\n\n${compactLead}`;
  const request = {tools:[SHELL],messages:[user("history"),bot("past"),user(merged)]};
  const fail = await s.ask(request,undefined,headers);
  assert.equal(fail.status,400);
  assert.equal((await fail.json()).error.code,"cloud_tool_used");
  const retry = await s.ask(request,undefined,headers);
  assert.equal(retry.status,400);
  assert.equal((await retry.json()).error.code,"compact_retry_blocked");
  assert.equal(s.log().length,1);
  assert.ok(s.log()[0].input.includes(merged) && s.log()[0].input.includes("<tool_call>") && s.log()[0].input.includes("arguments JSON schema:"));
  const normal = await s.ask({...request,messages:[...request.messages,bot("ok"),user("continue")]},undefined,headers);
  assert.equal((await normal.json()).choices[0].finish_reason,"tool_calls");
  const changed = await s.ask({...request,messages:[user("history"),bot("past"),user(compactLead+"\nNew instruction")]},undefined,headers);
  assert.equal((await changed.json()).choices[0].message.content,"ok");
  assert.equal(s.log().length,3);
});

test("native compact: a bad attachment read is rejected once even in a stream; a corrected request may proceed", async (t) => {
  const s = await setup(t,[{answer:"unverified",noRead:true},{answer:"result"}]);
  const session="local", headers={"x-magpie-session":session,"x-magpie-caller-agent":"claude"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:session},{headers});
  const body = {stream:true,messages:[user("long input\n".repeat(7000)),bot("past"),
    user([{type:"text",text:compactAsk},{type:"text",text:"<system-reminder>\nextra\n</system-reminder>"}])]};
  const fail=await s.ask(body,undefined,headers);
  assert.equal(fail.status,400);
  assert.equal((await fail.json()).error.code,"context_not_read");
  assert.equal((await (await s.ask(body,undefined,headers)).json()).error.code,"compact_retry_blocked");
  assert.equal(s.log().length,1);
  assert.ok(s.log()[0].files[0][1].includes("READ-CHECK"));
  const other = {...headers,"x-magpie-session":"another"};
  s.p["chat.headers"]({model:{providerID:"perplexity-cli"},sessionID:"another"},{headers:other});
  const success=await events(await s.ask(body,undefined,other));
  assert.equal(success.map(e=>e.choices[0].delta.content??"").join(""),"result");
  assert.equal(s.log().length,2);
});

test("native compact: no change to corrections for quoted prompts, earlier history, forced tools, or unrelated agents", async () => {
  for (const mode of ["quoted","earlier","embedded","forced","not-claude","unknown","malformed-reminder"]) {
    let calls=0;
    const cli={async run(){ if (++calls===1) throw new CliError("blocked","cloud_tool_used");
      return {answer:mode==="forced"?CALL:"done"}; }};
    const ask=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
    const text={quoted:`Discuss this prompt: ${compactAsk}`,earlier:"next",embedded:`CRITICAL: Respond with TEXT ONLY ${"x".repeat(2100)} ${compactAsk}`,
      "malformed-reminder":`<system-reminder>\n${compactAsk}`}[mode]??compactLead;
    const body={model:"m",messages:[user(compactAsk),bot("prior"),user(text)],tools:[SHELL]};
    if(mode==="forced")body.tool_choice="required";
    const response=await ask(body,undefined,"scope",mode!=="unknown",undefined,mode!=="not-claude");
    assert.equal(response.status,200,mode);
    assert.equal(calls,2,mode);
  }
});

test("native compact: failure deduplication does not serialize in-flight requests or cache successful replies", async () => {
  const pending=[];
  const cli={run(){return new Promise(resolve=>pending.push(resolve));}};
  const ask=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
  const body={model:"m",messages:[user("start"),bot("old"),user(compactAsk)]};
  const send=()=>ask(body,undefined,"scope",true,undefined,true);
  const first=send(),second=send();
  await waitForRun(()=>pending,1);
  assert.equal(pending.length,2);
  for (const done of pending) done({answer:"ok"});
  for (const response of await Promise.all([first,second])) assert.equal(response.status,200);
  const third=send();
  await waitForRun(()=>pending,2);
  pending[2]({answer:"new"});
  assert.equal((await (await third).json()).choices[0].message.content,"new");
});

test("long chat: 23 reads of 26 pages and a missing header fail once in-stream, with no partial text or tools", async () => {
  let calls = 0;
  const cli = { async run({ text, files, onProgress, onRead, onStatus, report, log }) {
    calls++;
    assert.equal(files.length, 1);
    assert.ok(files[0].text.length > 2_000_000);
    const ranges = [...text.matchAll(/offset (\d+) limit (\d+) \[(\d+)-(\d+)\]/g)];
    assert.equal(ranges.length, 26);
    const lines = files[0].text.split("\n");
    for (const [, offset, limit, start, end] of ranges) {
      const codes = lines.slice(+offset - 1, +offset - 1 + +limit).filter(l => l.startsWith("[READ-CHECK"));
      assert.equal(codes.length, +end - +start + 1);
      assert.ok(codes[0].startsWith(`[READ-CHECK ${start} of `) && codes.at(-1).startsWith(`[READ-CHECK ${end} of `));
    }
    assert.ok(text.indexOf("plain READ:") > text.indexOf("== HOW TO REPLY =="));
    assert.ok(!files[0].marks.some(mark => text.includes(`: ${mark}]`)));
    onStatus("reading", 0);
    onRead(23);
    onProgress();
    report({...log, reads:23, outcome:"ok"});
    return { answer: `unverified text\n${CALL}`, reads: 23, threadId: "bad" };
  }};
  const logs = [];
  const chat = createChat({cli, models:async()=>[{id:"m",efforts:["xhigh"]}], limitOf:()=>Infinity, onRun:r=>logs.push(r)});
  const body = {model:"m", reasoning_effort:"xhigh", tools:[SHELL], stream:true,
    messages:[user("a".repeat(2_110_000)),bot("earlier"),user("check the client files")]};
  const send = () => chat(body, undefined, "chat", true);
  const response = await send();
  assert.equal(response.status,200);
  const raw = await response.text();
  assert.doesNotMatch(raw,/unverified text|<tool_call>|"tool_calls"|\[DONE\]/);
  const error = JSON.parse(raw.trim().split("\n\n").at(-1).slice(6)).error;
  assert.deepEqual([error.status,error.type,error.code],[400,"invalid_request_error","context_not_read"]);
  assert.match(error.message,/没有 READ 校验行.*26 页.*23 次读取/);
  for (let i=0;i<2;i++) {
    const response = await send();
    assert.equal(response.status,400);
    assert.equal((await response.json()).error.code,"request_retry_blocked");
  }
  assert.equal(calls,1);
  assert.equal(logs[0].readCheck,"missing_line");
  assert.deepEqual(logs.map(x=>x.attempt),[1,0,0]);
});

test("long chat: failed requests are scoped to the original body and route and expire without extending on a duplicate", async (t) => {
  let clock = 10, calls = 0;
  t.mock.method(performance, "now", () => clock);
  const cli = {async run({files}) {
    if (++calls === 1) throw new CliError("blocked","cloud_tool_used");
    return {answer:`READ: ${files[0].marks.join(",")}\n${CALL}`};
  }};
  const models = async()=>["m","alt"].map(id=>({id,efforts:["xhigh","low"],targets:{priority:"quick"}}));
  const chat = createChat({cli,models,limitOf:()=>Infinity});
  const body = {model:"m",reasoning_effort:"xhigh",tools:[SHELL],messages:[user("x".repeat(50_000)),bot("ok"),user("continue")]};
  const ask = (changes={},scope="a") => chat({...body,...changes},undefined,scope,true);
  assert.equal((await (await ask()).json()).error.code,"cloud_tool_used");
  for (const changes of [{model:"alt"},{reasoning_effort:"low"},{service_tier:"priority"},{max_tokens:100},
    {messages:[user("y".repeat(50_000)),...body.messages.slice(1)]},{messages:[...body.messages,user("new input")]}]) {
    assert.equal((await (await ask(changes)).json()).choices[0].finish_reason,"tool_calls");
  }
  assert.equal((await ask({},"b")).status,200);
  clock+=14_999;
  assert.equal((await (await ask()).json()).error.code,"request_retry_blocked");
  assert.equal(calls,8);
  clock++;
  assert.equal((await ask()).status,200);
  assert.equal(calls,9);
});

test("long chat: simultaneous identical requests run independently and successful answers are never cached", async () => {
  const running=[];
  const cli={run({files}) {return new Promise(resolve=>running.push(answer=>resolve({answer:`READ: ${files[0].marks.join(",")}\n${answer}`})));}};
  const chat=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
  const ask=()=>chat({model:"m",messages:[user("x".repeat(50_000))]},undefined,"a",true);
  const a=ask(),b=ask();
  await waitForRun(()=>running,1);
  running[0]("one");
  running[1]("two");
  const c=ask();
  await waitForRun(()=>running,2);
  running[2]("three");
  for (const [reply,expected] of [[a,"one"],[b,"two"],[c,"three"]]) {
    assert.equal((await (await reply).json()).choices[0].message.content,expected);
  }
});

test("long chat: siblings, parent routes and working folders can submit the same input after a subagent failure", async (t) => {
  const s=await setup(t,[{answer:"rejected",noRead:true},{answer:CALL}]);
  const body={messages:[user("x".repeat(60_000))],tools:[SHELL]};
  const headers={"x-magpie-session":"p","x-magpie-subagent":"a","x-magpie-work-dir":"work"};
  const send=(change={})=>s.ask(body,undefined,{...headers,...change});
  assert.equal((await (await send()).json()).error.code,"context_not_read");
  assert.equal((await (await send()).json()).error.code,"request_retry_blocked");
  for (const change of [{"x-magpie-subagent":"b"},{"x-magpie-parent-subagent":"other"},{"x-magpie-work-dir":"project2"}]) {
    assert.equal((await (await send(change)).json()).choices[0].finish_reason,"tool_calls");
  }
  assert.equal(s.log().length,4);
});

test("stream errors: progress preserves the numeric failure, including real server, rate, auth and timeout statuses", async () => {
  for (const [code,status,type] of [["rate_limited",429,"rate_limit_error"],["credentials_rejected",401,"authentication_error"],
    ["network_error",503,"upstream_error"],["timeout",504,"upstream_error"],["cloud_tool_used",400,"invalid_request_error"]]) {
    let calls = 0;
    const cli={async run({onProgress}) {
      calls++;
      onProgress();
      throw new CliError("fixture",code,code==="cloud_tool_used"?502:status);
    }};
    const chat=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
    const response=await chat({model:"m",stream:true,messages:[user("x".repeat(60_000))]},undefined,"route",true);
    const frames=await events(response);
    assert.equal(calls,1);
    assert.equal(response.status,200);
    assert.equal(frames.length,2);
    assert.deepEqual([frames[1].error.code,frames[1].error.status,frames[1].error.type],[code,status,type]);
    assert.equal(frames[1].error.message,`HTTP ${status}: fixture${code==="cloud_tool_used"?" 插件没有另开线程重传历史。":""}`);
  }
});

test("long chat: malformed tools can be corrected only on the same thread, with no second upload", async () => {
  for (const threadId of [undefined,"private"]) {
    const seen=[];
    const cli={async run({text,files,resume}) {
      seen.push({resume,files:files.length,correction:text.includes("CORRECTION")});
      return {threadId,answer:resume?CALL:`READ: ${files[0].marks.join(",")}\n<tool_call>bad`};
    }};
    const chat=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
    const reply=await chat({model:"m",tools:[SHELL],messages:[user("x".repeat(60_000))]},undefined,"route",true);
    if (threadId) {
      assert.equal((await reply.json()).choices[0].finish_reason,"tool_calls");
      assert.deepEqual(seen[1],{resume:threadId,files:0,correction:true});
    } else assert.equal((await reply.json()).error.code,"tool_call_unreadable");
    assert.equal(seen.length,threadId?2:1);
  }
});

test("long chat: only a possible upload suppresses transport retries; preserve the first status and allow fresh input", async () => {
  for (const [code,status] of [["network_error",503],["timeout",504],["idle_timeout",400],["turn_incomplete",502]]) {
    let calls=0;
    const cli={async run({files}) {
      if (++calls<=2) throw Object.assign(new CliError("fixture",code,status),{sent:calls===2});
      return {answer:`READ: ${files[0].marks.join(",")}\nnew`};
    }};
    const chat=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>Infinity});
    const ask=(end="")=>chat({model:"m",messages:[user("x".repeat(50_000)+end)]},undefined,"id",true);
    for (let i=0;i<2;i++) {
      const r=await ask();
      assert.equal(r.status,status);
      assert.equal((await r.json()).error.code,code);
    }
    assert.equal((await (await ask()).json()).error.code,"request_retry_blocked");
    assert.equal((await ask("continue")).status,200);
    assert.equal(calls,3);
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
  // An explicitly set limit is still enforced before any turn is sent.
  const capped = await setup(t, [], { contextChars: 2_000_000 });
  const r = await capped.ask({ messages: [{ role: "user", content: "x".repeat(3_000_001) }] });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, "context_length_exceeded");
  assert.equal(capped.log().length, 0);
});

test("long history: default and zero allow more than two million characters, keep tools and resume incrementally", async (t) => {
  for (const options of [{}, {contextChars:0}]) {
    const s = await setup(t, [{answer:CALL},{answer:"done"}], options);
    assert.equal((await listDefault(s.p)).m1.limit.context, 1_000_000);
    const messages = [user("START\n"+"ordinary input\n".repeat(134000)+"END")];
    const first = await s.ask({messages,tools:[SHELL]});
    assert.equal(first.status,200);
    const m = (await first.json()).choices[0].message;
    assert.equal(m.tool_calls[0].function.name,"shell");
    messages.push(m,{role:"tool",tool_call_id:m.tool_calls[0].id,content:"real client result"});
    const answer = await s.ask({messages,tools:[SHELL]});
    assert.equal((await answer.json()).choices[0].message.content,"done");
    const [a,b] = s.log();
    assert.ok(a.files[0][1].includes("START") && a.files[0][1].includes("END") && a.files[0][1].length>2_000_000);
    assert.equal(resumedFrom(b),"t0");
    assert.equal(b.files.length,0);
    assert.ok(b.input.includes("real client result") && !b.input.includes("ordinary input"));
  }
});

test("client leaving, streamed or not, stops the CLI", async (t) => {
  for (const stream of [false, true]) {
    const { ask, dir, log } = await setup(t, [{ hang: true }]);
    const c = new AbortController();
    const going = ask({ stream }, c.signal).catch(() => {});
    await waitForRun(log);
    await new Promise((r) => setTimeout(r, 100));
    c.abort();
    await going;
    assertStopped(dir);
  }
});

test("timeout, unload and the concurrency cap", async (t) => {
  const slow = await setup(t, [{ hang: true }], { timeoutMs: -4500 });
  assert.equal((await slow.ask({})).status, 504);
  const { p, ask, log, dir } = await setup(t, [{ hang: true }], { maxConcurrent: 1 });
  const both = [ask({}), ask({})];
  await waitForRun(log);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(log().length, 1);
  await p.dispose();
  assert.ok((await Promise.all(both)).every((r) => r.status >= 500));
  assertStopped(dir);
});

test("rate limits pause queued work and return Retry-After without a background retry", async (t) => {
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const fixed = now();
  Date.now = () => fixed;
  const { ask, log } = await setup(t, [{ error: "rate_limited", retryAfter: 95 }, { answer: "ok" }], { maxConcurrent: 1 });
  const results = await Promise.all([ask({}), ask({ stream: true })]);
  for (const r of results) {
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("retry-after"), "95");
  }
  Date.now = () => fixed + 90_000;
  assert.equal((await ask({})).headers.get("Retry-After"), "5");
  assert.equal(log().length, 1);
  Date.now = () => fixed + 96_000;
  assert.equal((await ask({})).status, 200);
  assert.equal(log().length, 2);
});

test("expired sign-in, denied access or exhausted credits require a successful plugin sign-in", async (t) => {
  for (const [error, status] of [["credentials_rejected", 401], ["not_enabled", 403], ["credits_exhausted", 402]]) {
    const { p, ask, log } = await setup(t, [{ error }, { answer: "ok" }]);
    assert.equal((await ask({})).status, status);
    assert.equal((await ask({ stream: true })).status, status);
    assert.equal(log().length, 1);
    assert.equal((await (await p.auth.methods[0].authorize()).callback()).type, "success");
    assert.equal((await ask({})).status, 200);
  }
});

test("CLI errors keep their meaning, and stopOnCredits stops further sends only when set", async (t) => {
  for (const [code, status] of [["sign_in_required", 401], ["rate_limited", 429], ["credits_exhausted", 402]]) {
    const { ask, log } = await setup(t, [{ error: code }]);
    const res = await ask({ stream: true });
    assert.equal(res.status, status);
    if (status === 429) assert.ok(Number(res.headers.get("retry-after")) > 0);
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
  const catalog = await listDefault(p);
  assert.deepEqual(Object.keys(catalog), ["m1"]);
  assert.equal(catalog.m1.limit.context, 1_000_000, "default context is 1M tokens");
  const sign = async () => (await p.auth.methods[0].authorize()).callback();
  assert.equal((await sign()).accountId, "a@b.c");
  const u = await p.auth.usage(auth);
  assert.equal(u.windows[0].display, "12.35");
  assert.ok(u.windows[0].aside && u.windows[0].used == null);
  assert.equal(u.windows[1].used, 100);
  assert.equal(u.windows[1].aside, false);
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
  assert.equal(judge(step("curl x"), strictCloud).kind, "cloud");
  assert.equal(judge({ type: "item.completed", item: { kind: "subagent" } }, strictCloud).kind, "cloud");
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

test("deduplication uses normalized nested JSON, preserving array order and the original argument layout", () => {
  const tools = [{ name: "Edit", parameters: { properties: { count: { type: "integer" } } } }, { name: "Preview" }];
  const block = (name, args) => `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
  const data = { z: false, a: ["b", "c"] };
  const first = block("Edit", { data, count: "2" });
  const copy = block("Edit", { count: 2, data: { a: ["b", "c"], z: false } });
  const other = block("Edit", { data: { ...data, a: ["c", "b"] }, count: 2 });
  const batch = readCalls(first + copy + other + block("Preview", { data, count: 2 }), tools);
  assert.deepEqual(batch.calls.map((c) => c.function.name), ["Edit", "Edit", "Preview"]);
  assert.equal(batch.calls[0].function.arguments, JSON.stringify({ data, count: 2 }));
  assert.deepEqual(JSON.parse(batch.calls[1].function.arguments).data.a, ["c", "b"]);
});

test("quoted Windows paths and thousands of literal closing tags stay inside one tool argument", () => {
  const command = '"D:\\my project\\x.exe" ' + ' \\\\"</tool_call><tool_call>😀\r\n'.repeat(4000) + "\\";
  const block = `<tool_call>${JSON.stringify({ name: "shell", arguments: { command } })}</tool_call>`;
  const result = readCalls(block + CALL, [SHELL.function]);
  assert.equal(result.calls.length, 2);
  assert.equal(JSON.parse(result.calls[0].function.arguments).command, command);
  assert.equal(result.text, "");
  assert.ok(readCalls(CALL + "<tool_call>[]</tool_call>", [SHELL.function]).broken);
});

test("closed tool schemas reject unknown fields in a batch, including nested arrays", () => {
  const params = { type: "object", additionalProperties: false, properties: {
    path: { type: "string" }, edits: { type: "array", items: { type: "object", additionalProperties: false,
      properties: { action: { const: "replace" }, value: { type: "string" } } } },
  } };
  const tools = [SHELL.function, { name: "Edit", parameters: params }];
  for (const args of [{ filename: "a" }, { edits: [{ action: "delete" }] }, { edits: [{ val: "oops" }] }, JSON.parse('{"__proto__":{}}')]) {
    const r = readCalls(CALL + `<tool_call>${JSON.stringify({ name: "Edit", arguments: args })}</tool_call>`, tools);
    assert.equal(r.calls.length, 0);
    assert.match(r.broken, /Edit:/);
  }
  assert.deepEqual(validate({ n: "42" }, { additionalProperties: { type: "integer" } }).args, { n: 42 });
  assert.ok(validate(["true"], { type: "boolean" }).errors.length);
  assert.ok(validate("1e999", { type: "number" }).errors.length);
  assert.deepEqual(validate({ b: 1, a: 2 }, { enum: [{ a: 2, b: 1 }] }).errors, []);
});

test("unavailable and duplicate tools fail locally; serial and forced choices reach each turn", async (t) => {
  const { ask, log, dir } = await setup(t, [{ answer: CALL }, { answer: CALL }]);
  for (const body of [{ tool_choice: "required" }, { tool_choice: { function: { name: "missing" } }, tools: [SHELL] }, { tools: [SHELL, SHELL] }]) {
    assert.equal((await ask(body)).status, 400);
  }
  assert.equal(log().length, 0);
  assert.ok(!fs.existsSync(modelFile(dir)));
  const body = { tools: [SHELL, { name: "other" }], tool_choice: { type: "function", function: { name: "shell" } }, parallel_tool_calls: false };
  const first = (await (await ask(body)).json()).choices[0].message;
  const again = await ask({ ...body, messages: [user("hi"), first, { role: "tool", tool_call_id: first.tool_calls[0].id, content: "R" }] });
  assert.equal(again.status, 200);
  assert.equal(resumedFrom(last(log)), "t0");
  for (const { input } of log()) {
    assert.match(input, /at most ONE tool call/);
    assert.match(input, /MUST request the client tool shell and no other/);
    assert.doesNotMatch(input, /independent calls together/);
  }
});

test("buffered streams acknowledge generation early and expose only a verified tool batch", async (t) => {
  const { ask, dir, log } = await setup(t, [{ grow: ["private draft <tool_call>"], hold: true, answer: CALL + "<tool_call>broken" }, { answer: CALL }]);
  const stream = await within(5000, ask({ tools: [SHELL], stream: true }));
  assert.notEqual(stream, "hung");
  const reader = stream.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /"role":"assistant"/);
  assert.doesNotMatch(first, /private draft|tool_call/);
  fs.writeFileSync(path.join(dir, "continue"), "");
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.doesNotMatch(rest, /private draft|broken|<tool_call>/);
  assert.equal(rest.match(/"name":"shell"/g)?.length, 1);
  assert.ok(rest.endsWith("data: [DONE]\n\n"));
  assert.equal(log().length, 2);
});

test("optional tools: stable prose arrives before CLI completion, with private arguments held until validation", async (t) => {
  const lead = "我先检查调用结果。", body = `${lead}\n${CALL}`;
  const s = await setup(t, [{ grow: [lead, lead + "\n<to", body.slice(0, -8)], hold: true, answer: body }]);
  const response = await s.ask({ stream: true, tools: [SHELL] });
  const reader = response.body.getReader(), decode = new TextDecoder();
  const read = async () => decode.decode((await reader.read()).value);
  assert.match(await read(), /"role":"assistant"/);
  const early = await within(2500, read());
  fs.writeFileSync(path.join(s.dir, "continue"), "");
  assert.ok(early.includes(lead));
  assert.doesNotMatch(early, /<to|tool_calls|uname/);
  const rest = await read();
  assert.match(rest, /tool_calls.*uname/);
  assert.doesNotMatch(rest, /<to|我先检查/);
  while (!(await reader.read()).done) { /* drain */ }
  const [log] = runsOf(s.dir);
  assert.ok(log.firstVisibleMs <= log.toolReadyMs && log.sessionMs <= log.firstMs && log.firstMs <= log.turnEndMs);
  assert.ok(log.drainMs >= 0 && log.maxGapMs >= 0 && log.idleMs === 180_000);
});

test("optional tools: no reissue after a visible prefix and no tool execution or checkpoint for changed text", async (t) => {
  for (const [answer, code] of [["changed\n" + CALL, "answer_changed"], ["hello\n" + CALL + "<tool_call>bad", "tool_call_unreadable"]]) {
    const s = await setup(t, [{ grow: ["hello", "hello\n<tool"], answer }, { answer: "do not retry" }]);
    const stream = await events(await s.ask({ stream: true, tools: [SHELL] }));
    assert.equal(stream.at(-1).error.code, code);
    assert.equal(stream.map((e) => e.choices?.[0]?.delta.content ?? "").join(""), "hello");
    assert.ok(!stream.some((e) => e.choices?.[0]?.delta.tool_calls));
    assert.equal(s.log().length, 1);
    assert.equal(fs.existsSync(fakeOptions(s.dir).sessionStore), false);
  }
});

test("optional tools: keep fences, arguments, READ checks, JSON, mandatory calls and opt-outs buffered", async (t) => {
  for (const mode of ["fence", "read", "json", "forced", "off"]) {
    const prefix = mode === "fence" ? "```json\n" : "", suffix = mode === "fence" ? "\n```" : "";
    const s = await setup(t, [{ grow: mode === "fence" ? [prefix + "<", prefix + CALL] : ["private", "private draft"],
      answer: mode === "json" ? '{"ok":true}' : prefix + CALL + suffix }], { streamToolText: mode !== "off" });
    const stream = await events(await s.ask({ stream: true, tools: [SHELL],
      ...(mode === "read" ? { messages: [user("large ".repeat(9000))] } : {}),
      ...(mode === "json" ? { response_format: {type:"json_object"} } : {}),
      ...(mode === "forced" ? { tool_choice: "required" } : {}) }));
    assert.equal(stream.at(-1).choices[0].finish_reason, mode === "json" ? "stop" : "tool_calls");
    assert.equal(stream.map((e) => e.choices[0].delta.content).join(""), mode === "json" ? '{"ok":true}' : "");
  }
});

test("optional tools: split stop sequences cannot leak through the preview", async (t) => {
  const s = await setup(t, [{ grow: ["start ST", "start STOP later", `start STOP later${CALL}`], answer: `start STOP later${CALL}` }]);
  const stream = await events(await s.ask({ stream: true, stop: "STOP", tools: [SHELL] }));
  assert.equal(stream.map((e) => e.choices[0].delta.content).join(""), "start");
  assert.ok(!stream.some((e) => e.choices[0].delta.tool_calls));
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

test("structured output keeps literal tool examples while real tool requests still work", async (t) => {
  const example = JSON.stringify({ example: CALL, link: "pplx://literal" });
  const s = await setup(t, [{ answer: example }, { answer: "```json\n" + example + "\n```" }, { answer: CALL }]);
  for (const opts of [
    { response_format: { type: "json_object" } },
    { response_format: { type: "json_schema", json_schema: { schema: { type: "object", required: ["example"] } } }, tools: [SHELL] },
  ]) {
    const m = (await (await s.ask(opts)).json()).choices[0].message;
    assert.equal(m.content, example);
    assert.equal(m.tool_calls, undefined);
  }
  const r = await s.ask({ response_format: { type: "json_object" }, tools: [SHELL], tool_choice: "required" });
  assert.equal((await r.json()).choices[0].message.tool_calls[0].function.name, "shell");
  assert.equal(s.log().length, 3);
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
  const p2 = await plugin({}, fakeOptions(s.dir));
  try {
    const loader2 = await p2.auth.loader(s.auth);
    const messages = [user("问题一"), bot("第一个回答，内容足够长可以区分不同对话，测试用。"), user("问题二")];
    const res = await loader2.fetch("https://x.invalid/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m1", messages }),
    });
    assert.equal(res.status, 200);
    assert.ok(s.log()[1].args.includes("--resume"), "reloaded plugin still resumes");
  } finally {
    // Stop the second instance's background catalog refresh before setup removes its directory.
    await p2.dispose();
  }
});

test("large shared history is stored once, with independent scopes and taken sessions preserved across reloads", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-shared-")), storeFile = path.join(dir, "s.store");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const system = { role: "system", content: longText(5000) }, body = { messages: [system, user("hi")], tools: [SHELL] };
  const store = createSessions({ storeFile });
  for (const scope of ["left", "right"]) store.put("m1", body, bot(LONG), scope, [], { scope });
  const raw = inflateSync(fs.readFileSync(storeFile)).toString("utf8");
  assert.equal(raw.split("rule 4999:").length, 2);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith(".tmp")));
  const next = { ...body, messages: [...body.messages, bot(LONG), user("next")] };
  const reloaded = () => createSessions({ storeFile });
  assert.equal(reloaded().take("m1", next, "left").session.threadId, "left");
  assert.equal(reloaded().take("m1", next, "left").miss, "already_taken");
  assert.equal(reloaded().take("m1", next, "right").session.threadId, "right");
});

test("a failed local prompt build releases the previously reserved session", async (t) => {
  const { ask, log } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
  const start = [{ role: "system", content: longText(4000) }, user("hi")];
  await ask({ messages: start });
  const messages = [...start, bot(LONG), user("next")];
  const largeName = "a".repeat(INLINE_CHARS + 1);
  const bad = await ask({ messages, tools: [{ name: largeName }] });
  assert.equal(bad.status, 400);
  assert.equal((await ask({ messages })).status, 200);
  assert.equal(log().length, 2);
  assert.equal(resumedFrom(last(log)), "t0");
});

test("70 tool turns keep the right session through cache eviction and two plugin reloads", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-turns-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const messages = [{ role: "system", content: longText(2100) }, user("依次检查文件")];
  const tools = [{ name: "Read", parameters: { type: "object", required: ["file_path", "offset"], additionalProperties: false,
    properties: { file_path: { type: "string" }, offset: { type: "integer" } } } }];
  const file = "D:\\项目 A\\中文.ts";
  let runs = 0;
  const cli = { async run({ text, files, resume }) {
    const n = ++runs;
    if (n === 1) {
      assert.equal(resume, undefined);
      assert.equal(files.length, 1);
    } else {
      assert.equal(resume, "thread-1");
      assert.equal(files.length, 0);
      assert.ok(text.includes(`tool result #${n - 1}END`));
      assert.ok(!text.includes("rule 1000:") && !text.includes("CORRECTION"));
    }
    const prefix = files[0] ? `READ: ${files[0].marks.join(",")}\n` : "";
    const call = (args) => `<tool_call>${JSON.stringify({ name: "Read", arguments: args })}</tool_call>`;
    const answer = n > 70 ? "完成" : call({ file_path: file, offset: String(n) }) + call({ offset: n, file_path: file });
    return { threadId: "thread-1", answer: prefix + answer };
  } };
  let chat;
  const ids = new Set();
  for (let i = 0; i <= 70; i++) {
    if ([0, 32, 65].includes(i)) chat = createChat({ cli, models: async () => [{ id: "fixture", efforts: [] }],
      limitOf: () => 2_000_000, sessionStore: path.join(dir, "store") });
    const response = await chat({ model: "fixture", messages, tools }, undefined, "project-1");
    const result = await response.json();
    assert.equal(response.status, 200, `turn ${i + 1}: ${result.error?.message}`);
    const message = result.choices[0].message;
    if (i === 70) { assert.equal(message.content, "完成"); break; }
    assert.equal(message.tool_calls.length, 1);
    const [call] = message.tool_calls;
    ids.add(call.id);
    assert.deepEqual(JSON.parse(call.function.arguments), { file_path: file, offset: i + 1 });
    messages.push(message, { role: "tool", tool_call_id: call.id, content: `tool result #${i + 1}END` });
  }
  assert.equal(ids.size, 70);
  assert.equal(runs, 71);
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
  assert.equal(judge({ ...compact, item: { ...compact.item, detail: [{ kind: "command", text: "ls" }] } }, strictCloud).kind, "cloud");
  const { ask, log } = await setup(t, [{ answer: R1 }, { events: [compact], answer: "第二个回答" }]);
  await ask({ messages: [user("问题一")] });
  const r = await (await ask({ messages: [user("问题一"), bot(R1), user("问题二")] })).json();
  assert.equal(r.choices[0].message.content, "第二个回答");
  assert.equal(log().length, 2);
  assert.ok(log()[1].args.includes("--resume"));
});

test("a stopped run logs the tool's name and nothing it was given", async (t) => {
  const { ask, dir } = await setup(t, [{ events: [step("cat SECRET-ARG", "bash")], hang: true }, { answer: "ok" }], strictCloud);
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
  await waitForRun(s.log, before);
  await new Promise((r) => setTimeout(r, 200));
  c.abort();
  await going;
}

test("without a stable session identity a stopped or failed turn keeps its session taken", async (t) => {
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

const recoveryHeaders = { "x-magpie-session": "fixture-desktop" };
const recoveryBody = (text = "replacement") => ({ messages: [user("context to keep"), bot(LONG), user(text)] });
const recoveryCli = (dir, state = {}, delayStop = false) => {
  // The real CLI reports the same thread ID on --resume. Make stop and
  // cancellation verification separate operations, as they are on Windows.
  const show = { id: "t0", status: "cancelled", incognito: true, model: "m1", effort: "medium", ...state };
  fs.writeFileSync(path.join(dir, "fake.mjs"), FAKE
    .replace('thread_id: "t" + n', 'thread_id: resumed ? args[args.indexOf("--resume") + 1] : "t" + n')
    .replace('say({ credits: fs.existsSync(dir + "/paid") ? 2 : 0 });', `
      if (args[2] === "stop" && ${delayStop}) await new Promise(r => setTimeout(r, 300));
      say(args[2] === "show" ? ${JSON.stringify(show)} : {ok:true});`));
};
async function interruptTurn(s, headers = recoveryHeaders, early = false) {
  recoveryCli(s.dir, {}, early);
  assert.equal((await s.ask({ messages: [user("context to keep")] }, undefined, headers)).status, 200);
  const c = new AbortController();
  const waiting = s.ask({ ...recoveryBody("withdrawn"), stream: true }, c.signal, headers);
  await waitForRun(s.log, 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  c.abort();
  return { waiting };
}

test("recovery: a rapid replacement waits for stop, checks the exact thread and sends only the delta", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: R1 }]);
  const { waiting } = await interruptTurn(s, recoveryHeaders, true);
  const next = s.ask(recoveryBody(), undefined, recoveryHeaders);
  assert.equal((await waiting).status, 499);
  assert.equal((await next).status, 200);
  const calls = s.log();
  assert.deepEqual(calls.map(resumedFrom), [null, "t0", "t0"]);
  assert.match(calls[2].input, /previous turn was interrupted/);
  assert.match(calls[2].input, /replacement/);
  assert.doesNotMatch(calls[2].input, /withdrawn|context to keep/);
  assert.equal(runsOf(s.dir).at(-1).recovered, true);
  assert.match(fs.readFileSync(path.join(s.dir, "session.log"), "utf8"), /computer session show t0 --json/);
});

test("recovery: a blocked command on a resumed turn preserves the checkpoint for a verified delta, even after reload", async (t) => {
  const s=await setup(t,[{answer:LONG},{events:[step("pwd")],hang:true},{answer:CALL}],strictCloud);
  recoveryCli(s.dir);
  const first=user("history to keep\n".repeat(4000));
  const body={tools:[SHELL],messages:[first]};
  const send=(input)=>s.ask(input,undefined,recoveryHeaders);
  assert.equal((await send(body)).status,200);
  body.messages.push(bot(LONG),user("old instruction"));
  assert.equal((await (await send(body)).json()).error.code,"cloud_tool_used");
  assert.equal((await (await send(body)).json()).error.code,"request_retry_blocked");
  await s.p.dispose();
  const options=fakeOptions(s.dir);
  const store=JSON.parse(inflateSync(fs.readFileSync(options.sessionStore)));
  const tip=store.sessions.at(-1);
  assert.ok(tip.used && tip.interrupted && tip.identified);
  const p=await plugin({},options);
  t.after(()=>p.dispose());
  const loader=await p.auth.loader(s.auth);
  const next={...body,model:"m1",messages:[first,bot(LONG),user("new instruction")]};
  const post=()=>loader.fetch("https://x.invalid/v1/chat/completions",{method:"POST",body:JSON.stringify(next),headers:recoveryHeaders});
  recoveryCli(s.dir,{incognito:null});
  assert.equal((await (await post()).json()).error.code,"stop_unconfirmed");
  assert.equal(s.log().length,2);
  recoveryCli(s.dir);
  assert.equal((await (await post()).json()).choices[0].finish_reason,"tool_calls");
  const log=s.log();
  assert.deepEqual(log.map(resumedFrom),[null,"t0","t0"]);
  assert.deepEqual(log.map(x=>x.files.length),[1,0,0]);
  assert.match(log[2].input,/previous turn was interrupted/);
  assert.match(log[2].input,/new instruction/);
  assert.doesNotMatch(log[2].input,/old instruction|history to keep/);
  assert.equal(runsOf(s.dir).at(-1).recovered,true);
});

test("recovery: a different reported thread or a completed rejected reply never becomes a cancellation candidate", async (t) => {
  for (const step2 of [{events:[step("ls")],hang:true},{answer:"unread",noRead:true}]) {
    const s=await setup(t,[{answer:LONG},step2,{answer:"ok"}],strictCloud);
    if (step2.noRead) recoveryCli(s.dir);
    const ask=messages=>s.ask({messages},undefined,recoveryHeaders);
    await ask([user("initial")]);
    const past=[user("initial"),bot(LONG)];
    const result=await ask([...past,user("long".repeat(15000))]);
    assert.equal((await result.json()).error.code,step2.noRead?"context_not_read":"cloud_tool_used");
    const tip=JSON.parse(inflateSync(fs.readFileSync(fakeOptions(s.dir).sessionStore))).sessions.at(-1);
    assert.ok(tip.used && !tip.interrupted);
    assert.equal((await ask([...past,user("new instruction")])).status,200);
    assert.deepEqual(s.log().map(resumedFrom),[null,"t0",null]);
    const file=path.join(s.dir,"session.log");
    if (fs.existsSync(file)) assert.doesNotMatch(fs.readFileSync(file,"utf8"),/session show/);
  }
});

test("recovery: both v0.8 used checkpoints and new interrupted checkpoints survive reload", async (t) => {
  for (const legacy of [false, true]) {
    const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: R1 }]);
    await (await interruptTurn(s)).waiting;
    await s.p.dispose();
    const options = fakeOptions(s.dir);
    const file = options.sessionStore;
    const data = JSON.parse(inflateSync(fs.readFileSync(file)));
    const saved = data.sessions.at(-1);
    assert.ok(saved.used && saved.interrupted);
    if (legacy) {
      delete saved.interrupted;
      fs.writeFileSync(file, deflateSync(JSON.stringify(data)));
    }
    const p = await plugin({}, options);
    try {
      const { fetch } = await p.auth.loader(s.auth);
      const res = await fetch("https://x.invalid/v1/chat/completions", { method: "POST", headers: recoveryHeaders,
        body: JSON.stringify({ model: "m1", ...recoveryBody() }) });
      assert.equal(res.status, 200);
      assert.equal(resumedFrom(s.log()[2]), "t0");
      assert.ok(runsOf(s.dir).at(-1).recovered);
    } finally { await p.dispose(); }
  }
});

test("recovery: grace is bounded and only extends a known interruption in an identified chat", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }]);
  await (await interruptTurn(s)).waiting;
  const file = fakeOptions(s.dir).sessionStore;
  const raw = JSON.parse(inflateSync(fs.readFileSync(file)));
  const record = raw.sessions.at(-1), scope = record.scope;
  function load(minutes, interrupted, identified = true) {
    Object.assign(record, { at: Date.now() - minutes * 60_000, interrupted, scope: identified ? scope : "" });
    fs.writeFileSync(file, deflateSync(JSON.stringify(raw)));
    return createSessions({ storeFile: file });
  }
  const take = (store) => store.take(record.key, recoveryBody(), scope, undefined, true);
  for (const args of [[65, undefined], [65, false], [121, true], [65, true, false]]) {
    assert.equal(take(load(...args)).miss, "no_sessions");
  }
  const store = load(65, true);
  const held = take(store);
  assert.equal(held.recovering, true);
  assert.equal(take(store).miss, "already_taken");
  store.giveBack(held.session, true);
  assert.equal(take(store).recovering, true);
});

const hour = 3600_000;
test("hot update: the old writer finishes last without erasing incoming turns, claims or accounts", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"mpc-upgrade-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const storeFile = path.join(dir,"history"), marker = `${storeFile}.draining`, pending = `${storeFile}.incoming`;
  const open = () => createSessions({storeFile});
  const start = {messages:[user("context to keep")]}, follow = recoveryBody();
  const old = open();
  for (const scope of ["old","next","claimed"]) old.put("m",start,bot(LONG),scope,[],{scope});
  const first = old.take("m",follow,"old").session;
  fs.writeFileSync(marker,"");
  const original = fs.readFileSync(storeFile);
  let next = open();
  assert.equal(next.take("m",follow,"old").miss,"already_taken");
  assert.equal(next.take("m",follow,"stranger").session,undefined);
  const taken = next.take("m",follow,"next").session;
  next.release(taken);
  next.put("m",follow,bot("new reply"),"next",[],{scope:"next"});
  assert.equal(next.take("m",follow,"claimed").session.threadId,"claimed");
  assert.deepEqual(fs.readFileSync(storeFile),original,"only the old host owns the primary file");
  assert.ok(fs.existsSync(pending));
  old.release(first);
  old.put("m",follow,bot("late reply"),"old",[],{scope:"old"});
  const after = (answer) => ({messages:[...follow.messages,bot(answer),user("finish")]});
  assert.equal(next.take("m",after("late reply"),"old").session.threadId,"old");
  next = open();
  assert.equal(next.take("m",follow,"next").miss,"already_taken");
  assert.equal(next.take("m",follow,"claimed").miss,"already_taken");
  assert.equal(next.take("m",after("late reply"),"old").miss,"already_taken");
  old.put("m",start,bot(LONG),"last",[],{scope:"last"});
  fs.unlinkSync(marker);
  assert.equal(next.take("m",after("new reply"),"next").session.threadId,"next");
  assert.ok(!fs.existsSync(pending));
  const final = open();
  assert.equal(final.take("m",follow,"last").session.threadId,"last");
  assert.equal(final.take("m",after("new reply"),"next").miss,"already_taken");
  assert.equal(final.take("m",after("late reply"),"old").miss,"already_taken");
});

test("hot update: late cancellation and an interrupted handoff survive reload without reviving prior claims", (t) => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mpc-upgrade-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const storeFile=path.join(dir,"history"), marker=`${storeFile}.draining`;
  const open=()=>createSessions({storeFile});
  const old=open(), body={messages:[user("context to keep")]};
  for (const scope of ["old","moved","returned"]) old.put("m",body,bot(LONG),scope,[],{scope});
  const running=old.take("m",recoveryBody(),"old").session;
  fs.writeFileSync(marker,"");
  const next=open(), move=next.take("m",recoveryBody(),"moved").session;
  next.interrupted(move,"child");
  const waiting=next.take("m",recoveryBody(),"returned").session;
  next.giveBack(waiting);
  old.interrupted(running);
  fs.unlinkSync(marker);
  const again=open();
  assert.equal(again.take("m",recoveryBody(),"old",undefined,true).recovering,true);
  assert.equal(again.take("m",recoveryBody(),"moved",undefined,true).miss,"already_taken");
  assert.equal(again.take("m",recoveryBody(),"child",undefined,true).recovering,true);
  assert.equal(again.take("m",recoveryBody(),"returned").session.threadId,"returned");
  assert.deepEqual(fs.readdirSync(dir),["history"]);
});

test("hot update: an unreadable legacy file cannot be silently overwritten while a new answer is being saved", (t) => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mpc-upgrade-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const storeFile=path.join(dir,"history"), marker=`${storeFile}.draining`;
  const open=()=>createSessions({storeFile}), body={messages:[user("context to keep")]};
  open().put("m",body,bot(LONG),"old",[],{scope:"old"});
  const good=fs.readFileSync(storeFile);
  fs.writeFileSync(marker,"");
  const next=open();
  fs.writeFileSync(storeFile,"partial");
  fs.unlinkSync(marker);
  next.put("m",body,bot(LONG),"new",[],{scope:"new"});
  assert.equal(fs.readFileSync(storeFile,"utf8"),"partial");
  assert.ok(fs.existsSync(`${storeFile}.incoming`));
  fs.writeFileSync(storeFile,good);
  const restored=open();
  for (const scope of ["old","new"]) assert.equal(restored.take("m",recoveryBody(),scope).session.threadId,scope);
  fs.writeFileSync(`${storeFile}.incoming`,"incomplete");
  assert.throws(open,/Unreadable incoming/);
  assert.equal(fs.readFileSync(`${storeFile}.incoming`,"utf8"),"incomplete");
});

test("hot update: eviction stays bounded and a late complete v4 history is available to an already running host", (t) => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mpc-upgrade-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const storeFile=path.join(dir,"history"), marker=`${storeFile}.draining`;
  const open=()=>createSessions({storeFile});
  const old=open(), messages=Array.from({length:41},(_,i)=>i%2?bot(`prior ${i}`):user(`question ${i}`));
  const past={messages}, body={messages:[...messages,bot(LONG),user("finish")]};
  old.put("m",past,bot(LONG),"lead",[],{scope:"old"});
  const prior=old.take("m",body,"old");
  fs.writeFileSync(marker,"");
  const next=open();
  for (let i=0;i<70;i++) next.put("m",past,bot(LONG),`worker-${i}`,[],{scope:`worker-${i}`});
  old.release(prior.session);
  old.put("m",body,bot("late"),"lead",[],{scope:"old",now:old.snapshot("m",body,[],"old")});
  assert.equal(JSON.parse(inflateSync(fs.readFileSync(storeFile))).version,4);
  const last={messages:[...body.messages,bot("late"),user("done")]};
  const now=next.snapshot("m",last,[],"old");
  const taken=next.take("m",last,"old",now);
  assert.equal(taken.session.threadId,"lead");
  assert.deepEqual(taken.fresh,[user("done")]);
  fs.unlinkSync(marker);
  next.put("m",last,bot("ok"),"lead",[],{scope:"old",now});
  const data=JSON.parse(inflateSync(fs.readFileSync(storeFile)));
  assert.equal(data.sessions.length,64);
  assert.equal(open().take("m",body,"worker-69").session.threadId,"worker-69");
  assert.equal(open().take("m",body,"worker-0").session,undefined);
});

test("continuity: identified, unused checkpoints survive a long break and reload, within the configured and cloud lifetimes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-age-")), storeFile = path.join(dir, "sessions");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = createSessions({ storeFile });
  sessions.put("m", { messages: [user("context to keep")] }, bot(LONG), "private", [], { scope: "a" });
  const data = JSON.parse(inflateSync(fs.readFileSync(storeFile)));
  const probe = (age, props = {}, sessionHours) => {
    const raw = structuredClone(data);
    Object.assign(raw.sessions[0], { at: Date.now() - age * hour }, props);
    fs.writeFileSync(storeFile, deflateSync(JSON.stringify(raw)));
    return createSessions({storeFile, sessionHours}).take("m", recoveryBody(), "a");
  };
  assert.equal(probe(0.5).checkResume, false);
  assert.equal(probe(10).checkResume, true);
  assert.equal(probe(23.5).session.threadId, "private");
  assert.equal(probe(10, { identified: undefined }).checkResume, true, "old scoped checkpoint");
  for (const args of [[24.01], [10, {}, 1], [10, {}, 9], [2, {identified:false}],
    [2, {used:true}], [0.25, {bornAt:Date.now()-25*hour}], [-1]]) {
    assert.equal(probe(...args).miss, "no_sessions");
  }
});

test("continuity: an aged checkpoint checks the exact private thread once, then a normal follow-up sends only the delta", async (t) => {
  const s = await setup(t, [{answer:LONG}, {answer:R1}, {answer:"done"}]);
  recoveryCli(s.dir, {status:"completed"});
  await s.ask({messages:[user("context to keep")]}, undefined, recoveryHeaders);
  await s.p.dispose();
  const options = fakeOptions(s.dir), data = JSON.parse(inflateSync(fs.readFileSync(options.sessionStore)));
  const at = data.sessions[0].at -= 10 * hour;
  fs.writeFileSync(options.sessionStore, deflateSync(JSON.stringify(data)));
  const p = await plugin({}, options);
  t.after(() => p.dispose());
  const {fetch} = await p.auth.loader(s.auth);
  const post = (body) => fetch("https://x.invalid/v1/chat/completions", {method:"POST",headers:recoveryHeaders,
    body:JSON.stringify({model:"m1", ...body})});
  assert.equal((await post(recoveryBody())).status, 200);
  assert.equal((await post({messages:[...recoveryBody().messages, bot(R1), user("finish")]})).status, 200);
  assert.deepEqual(s.log().map(resumedFrom), [null,"t0","t0"]);
  assert.ok(!s.log()[1].input.includes("context to keep"));
  assert.equal(fs.readFileSync(path.join(s.dir,"session.log"), "utf8").trim(), "computer session show t0 --json");
  assert.equal(JSON.parse(inflateSync(fs.readFileSync(options.sessionStore))).sessions.at(-1).bornAt, at);
  assert.equal(runsOf(s.dir)[1].resumeCheck, "age");
  assert.equal(runsOf(s.dir)[2].resumeCheck, undefined);
});

test("continuity: cloud checks require exact ID, completed private model and effort, and refuse an inconclusive check", async (t) => {
  const s = await setup(t, []), cli = createCli(fakeOptions(s.dir));
  t.after(() => cli.dispose());
  const check = () => cli.resumable("t0","m1","medium");
  assert.equal(await cli.resumable("last","m1","medium"), false);
  for (const change of [{}, {archived:true}, {model:"other"}, {effort:"high"}, {incognito:false}, {status:"expired"}, {status:"cancelled"}]) {
    recoveryCli(s.dir, {status:"completed", ...change});
    assert.equal(await check(), Object.keys(change).length === 0);
  }
  for (const change of [{id:"different"}, {status:"running"}, {status:"pending"}, {status:"unknown"},
    {incognito:null}, {model:undefined}, {effort:""}]) {
    recoveryCli(s.dir, {status:"completed", ...change});
    await assert.rejects(check, {code:"resume_unconfirmed"});
  }
  recoveryCli(s.dir, {error:{code:"session_not_found"}});
  assert.equal(await check(), false);
  assert.equal(s.log().length, 0);
});

test("continuity: only an explicit expired or missing session resolves an otherwise ambiguous CLI exit 2", async (t) => {
  const s = await setup(t, []), cli = createCli(fakeOptions(s.dir));
  t.after(() => cli.dispose());
  for (const [code,error,missing] of [
    ["invalid_request","This incognito session has expired.",true],
    ["invalid_arguments","Unknown session: t0",true],
    ["invalid_request","隐身会话已过期。",true],
    ["invalid_request","Session lookup failed: credentials expired",false],
    ["invalid_arguments","Unknown session setting",false],
    ["invalid_arguments","Bad flags",false],
    ["network_error","Session not found",false],
  ]) {
    fs.writeFileSync(path.join(s.dir,"fake.mjs"), `console.log(JSON.stringify(${JSON.stringify({error,code})}));process.exitCode=2;`);
    const check = cli.resumable("t0","m1","medium");
    if (missing) assert.equal(await check,false);
    else await assert.rejects(check, {code});
  }
  assert.equal(s.log().length,0);
});

const localId = (n) => `12345678-aaaa-4bbb-9ccc-${String(n).padStart(12, "0")}`;
const desktopDir = "D:\\新建 项目\\code";
const desktopHistory = () => {
  const id = "call_0123456789abcdef01234567";
  const m = {role:"assistant",content:null,tool_calls:[{id,type:"function",function:{name:"Read",arguments:'{"file_path":"file"}'}}]};
  return {messages:[user("inspect"),m,{role:"tool",tool_call_id:id,content:"sensitive result"},bot(LONG),user("next")]};
};
const desktopStore = () => {
  const sessions = createSessions(), body = desktopHistory();
  const saved = sessions.put("m xhigh", {messages:body.messages.slice(0,-2)}, body.messages.at(-2), "private", [], {scope:"old"});
  saved.at -= 10 * hour;
  return {sessions, saved, body};
};

test("continuity: only a direct local Desktop edge in the same project can name a parent", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-desktop-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const dir = path.join(root, localId(1), localId(2));
  fs.mkdirSync(dir, {recursive:true});
  const session = localId(3), child = localId(4), at = Date.now()-10000;
  const edge = {child,parent:session,at,cwd:desktopDir,forkPoint:localId(7)};
  const record = {recordKind:"ccd",isArchived:false,cwd:desktopDir,sessionId:`local_${localId(5)}`,
    cliSessionId:child,priorCliSessionIds:[session],rewindEdges:[edge]};
  const write = (item) => fs.writeFileSync(path.join(dir,`${item.sessionId}.json`),JSON.stringify(item));
  const lookup = desktopLookup(child, encodeURIComponent(desktopDir), id => id === session ? "old" : "other", root);
  write(record);
  assert.deepEqual(await lookup(at-hour), {scope:"old",at});
  assert.equal(await lookup(at+10), undefined, "no checkpoint from after the rewind");
  for (const invalid of [{isArchived:true}, {cwd:"D:/elsewhere"}, {recordKind:"other"}, {priorCliSessionIds:[]},
    {rewindEdges:[]}, {rewindEdges:[{...edge,parent:localId(9)},edge]},
    ...[{child:localId(6)}, {parent:child}, {cwd:"D:/other"}, {forkPoint:null}, {forkPoint:[localId(7)]}, {at:Date.now()+hour}]
      .map(change=>({rewindEdges:[{...edge,...change}]}))]) {
    write({...record, ...invalid});
    assert.equal(await lookup(at-hour), undefined);
  }
  write(record);
  write({...record, sessionId:`local_${localId(8)}`});
  assert.equal(await lookup(at-hour), undefined, "conflicting owners");
  for (const cwd of ["Q:relative", "\\\\server\\share", "X:\\..\\dir", "%ZZ"]) {
    assert.equal(desktopLookup(child, cwd, () => "old", root), undefined);
  }
  assert.equal(desktopLookup("../../file", desktopDir, () => "old", root), undefined);
});

test("continuity: a new shell folder needs the same live CLI ID, an unchanged Desktop project and an explicitly registered child", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-folder-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root, localId(1), localId(2));
  fs.mkdirSync(dir,{recursive:true});
  const child = `${desktopDir}\\deep\\子目录`, session = localId(4), since = Date.now()-hour;
  const record = {
    recordKind:"ccd", isArchived:false, cliSessionId:session, lastAssistantCliSessionId:session,
    sessionId:`local_${localId(7)}`, cwd:desktopDir, originCwd:desktopDir, createdAt:since-100,
    folderPlace:{cwd:desktopDir,realPath:desktopDir}, gitAnchorsFolderRealpath:desktopDir, shellFolders:[child],
  };
  const write = (change = {}) => fs.writeFileSync(path.join(dir,`${record.sessionId}.json`),JSON.stringify({...record,...change}));
  const encode = s => encodeURIComponent(s).replace("%3A",":");
  const lookup = (folder) => desktopLookup(session,encode(folder),(id,encoded)=>`${id}:${encoded}`,root)(since);
  write();
  const result = await lookup(child);
  assert.equal(result.scope,`${session}:${encode(desktopDir)}`);
  assert.deepEqual(result.move,{from:desktopDir,to:child});
  const second = `${desktopDir}\\other\\child`, env = (from,to) => ` - Primary working directory: ${to} (was ${from})`;
  const now = {system:env(child,second),msgs:[{role:"assistant",calls:"[[1]]"}]};
  const move = (from,to,extra={}) => desktopLookup(session,encode(to),(id,encoded)=>`${id}:${encoded}`,root)(since,{...now,system:env(from,to),...extra});
  write({shellFolders:[child,second]});
  assert.equal((await move(child,second)).scope,`${session}:${encode(child)}`);
  assert.equal((await move(child,desktopDir)).scope,`${session}:${encode(child)}`);
  const merged = `Your task is to create a detailed summary of the conversation so far.\n\n<system-reminder>\n# Environment update\n${env(child,second)}\n</system-reminder>`;
  const combined = text => move(child,second,{system:"",msgs:[...now.msgs,{role:"user",text}]});
  assert.equal((await combined(merged)).scope,`${session}:${encode(child)}`);
  assert.equal((await combined(merged + "\n\nanother instruction")).scope,`${session}:${encode(child)}`);
  assert.equal((await combined(merged.replace("# Environment update","quoted example")))?.scope,`${session}:${encode(desktopDir)}`);
  assert.equal(await combined(merged+"\n"+merged.replace(child,desktopDir)),undefined);
  const before=localId(16),edge={child:session,parent:before,cwd:desktopDir,at:Date.now()-1000,forkPoint:localId(7)};
  const linked = {shellFolders:[child,second],priorCliSessionIds:[before],rewindEdges:[edge]};
  write(linked);
  assert.deepEqual(await combined(merged),{scope:`${before}:${encode(child)}`,move:{root:desktopDir,from:child,to:second},at:edge.at,crossId:true});
  for (const change of [{pendingRewind:{cliSessionId:session}}, {priorCliSessionIds:[]}, {rewindEdges:[edge,edge]},
    ...[{parent:session},{at:since-10},{at:Date.now()+hour},{child:before},{forkPoint:null},{cwd:child}].map(o=>({rewindEdges:[{...edge,...o}]}))]) {
    write({...linked,...change});
    assert.equal((await combined(merged))?.scope,`${session}:${encode(child)}`);
  }
  write({...linked,cliSessionId:before,pendingRewind:{cliSessionId:before}});
  assert.equal(await combined(merged),undefined,"pending records cannot identify a new child ID");
  assert.equal(await move(child,second,{system:env(child,second)+"\n"+env(desktopDir,second)}),undefined);
  assert.equal(await move("D:\\elsewhere",second),undefined);
  write({shellFolders:[second]});
  assert.equal(await move(child,second),undefined);
  for (const change of [{isArchived:true},{originCwd:child},{gitAnchorsFolderRealpath:child},
    {createdAt:since+1},{lastAssistantCliSessionId:localId(9)},{cliSessionId:localId(9)},
    {folderPlace:{cwd:desktopDir,realPath:"D:\\other"}},{shellFolders:[]},{shellFolders:[`${child}\\other`]}]) {
    write(change);
    assert.equal(await lookup(child),undefined);
  }
  for (const other of [`${desktopDir}-other\\child`, "E:\\elsewhere", "D:\\different"]) {
    write({shellFolders:[other]});
    assert.equal(await lookup(other),undefined);
  }
});

test("continuity: extract complete Desktop environment updates from joined messages only", () => {
  const line = ` - Primary working directory: ${desktopDir}\\sub (was ${desktopDir})`;
  const update = `<system-reminder>\n# Environment update\n${line}\n</system-reminder>`;
  const earlier = "<system-reminder>\nSomething else\n</system-reminder>";
  const get = (text,role="user") => environmentOf({role,text}).includes(line);
  assert.ok(get(`instruction\n\n${update}\n\n${earlier}`));
  assert.ok(get(`${earlier}\r\n${update.replaceAll("\n","\r\n")}\r\ninstruction`));
  for (const text of [line, `${earlier}\n${line}\n${earlier}`, `quote: ${update}`,
    update.slice(0,-1), `${update.slice(0,-18)}\n${earlier}`, `${earlier}\n${update.replace("# Environment update","other")}`]) {
    assert.ok(!get(text));
  }
  assert.ok(!get(update,"tool") && !get(update,"assistant"));
});

test("continuity: Claude's optional Edit default can complete only the last unchanged batch during a shell move", () => {
  const move = {from:desktopDir,to:`${desktopDir}\\other`};
  const key = "m xhigh";
  const tools = () => [{name:"Edit",parameters:{type:"object",required:["file_path","old_string","new_string"],
    properties:{replace_all:{type:"boolean",default:false}}}}];
  for (const mode of ["ok","no-schema","no-original","different-default","required","true","string","added","path","old","new","removed","other-tool","different-id","missing-result","changed-peer","earlier"]) {
    const sessions=createSessions(), oldTools=tools(), current=tools();
    const [q,batch,result]=desktopHistory().messages;
    const id="call_1123456789abcdef01234567";
    const args={file_path:"file",old_string:"before",new_string:"after"};
    if (mode==="removed") args.replace_all=false;
    const edit={id,type:"function",function:{name:mode==="other-tool"?"Other":"Edit",arguments:JSON.stringify(args)}};
    batch.tool_calls.push(edit);
    if (mode==="no-original") oldTools.pop();
    if (mode==="no-schema") current.pop();
    if (mode==="different-default") current[0].parameters.properties.replace_all.default=true;
    if (mode==="required") current[0].parameters.required.push("replace_all");
    const messages=[{role:"system",content:` - Primary working directory: ${desktopDir}`},q];
    const replies=[{...result,tool_call_id:id},result];
    const past={messages,tools:oldTools};
    const later=structuredClone(batch);
    if (mode==="earlier") {
      messages.push(batch,...replies,user("more"));
      later.tool_calls=[{...later.tool_calls[0],id:"call_2123456789abcdef01234567"}];
    }
    const stored=sessions.put(key,past,later,"live",[],{scope:"a"});
    const echoed=structuredClone(batch), input={...args,replace_all:false};
    if(mode==="true") input.replace_all=true;
    if(mode==="string") input.replace_all="false";
    if(mode==="added") input.extra=false;
    if(mode==="path") input.file_path="other";
    if(mode==="old") input.old_string="other";
    if(mode==="new") input.new_string="other";
    if(mode==="removed") delete input.replace_all;
    if(mode==="different-id") echoed.tool_calls[1].id=replies[0].tool_call_id="call_3123456789abcdef01234567";
    if(mode==="missing-result") replies.shift();
    if(mode==="changed-peer") echoed.tool_calls[0].function.arguments='{"file_path":"another"}';
    echoed.tool_calls[1].function.arguments=JSON.stringify(input);
    const next = mode==="earlier" ? [messages[0],q,echoed,...replies,messages.at(-1),later,{...result,tool_call_id:later.tool_calls[0].id}] : [...messages,echoed,...replies];
    const update = `<system-reminder>\n# Environment update\n - Primary working directory: ${move.to} (was ${move.from})\n</system-reminder>`;
    const body = {messages:[...next,user(`Please compact.\n\n${update}`)],tools:current};
    const now=sessions.snapshot(key,body,current,"b");
    assert.equal(!!sessions.desktopSince(key,"b",now),mode==="ok",mode);
    const taken=sessions.take(key,body,"b",now,true,{scope:"a",at:Date.now(),move});
    assert.equal(!!taken.reopened,mode==="ok",mode);
    if (mode==="ok") {
      assert.ok(taken.checkResume && taken.changes.includes("replace_all"));
      assert.ok(!stored.msgs.at(-1).calls.includes("replace_all") && now.msgs[1].calls.includes("replace_all"));
      assert.equal(taken.fresh.length,3);
    }
  }
});

test("continuity: moving between registered subfolders still requires a matching prior environment and whole batch", () => {
  const root=desktopDir, from=`${root}\\old\\a`,to=`${root}\\new`,move={root,from,to};
  const env=(a,b)=>user(`<system-reminder>\n - Primary working directory: ${b} (was ${a})\n</system-reminder>`);
  for (const mode of ["valid","wrong-source","missing","stale","plain","wrong-root","conflict"]) {
    const sessions=createSessions(),[q,call,result]=desktopHistory().messages;
    const past={messages:[{role:"system",content:` - Primary working directory: ${mode==="wrong-root"?from:root}`},q]};
    if(mode!=="missing")past.messages.push(env(root,mode==="wrong-source"?to:from));
    if(mode==="stale")past.messages.push(env(from,root));
    sessions.put("m xhigh",past,call,"original",[],{scope:"a"});
    const update=env(from,to);
    if(mode==="plain")update.content=update.content.split("\n")[1];
    const body={messages:[...past.messages,call,result,update]};
    const taken=sessions.take("m xhigh",body,"b",undefined,true,{scope:mode==="conflict"?"unknown":"a",at:Date.now(),move});
    assert.equal(!!taken.reopened,mode==="valid",mode);
    if (taken.session) assert.ok(taken.checkResume && taken.fresh.length===2 && taken.session.threadId==="original");
  }
});

test("continuity: a return to the project root requires spent, unchanged, unclaimed earlier history there", () => {
  for (const mode of ["ok","claimed","unused","other-branch","interrupted"]) {
    const sessions = createSessions(), child = `${desktopDir}\\a`, key = "m xhigh";
    const [q,call,result] = desktopHistory().messages;
    const sys = {role:"system",content:` - Primary working directory: ${desktopDir}`};
    const moved = (from,to)=>user(`<system-reminder>\n - Primary working directory: ${to} (was ${from})\n</system-reminder>`);
    const earlier = sessions.put(key,{messages:[sys,q]},call,"thread",[],{scope:"root"});
    const first = {messages:[sys,q,call,result,moved(desktopDir,child)]};
    if (mode !== "unused") {
      const claimed = sessions.take(key,first,"root").session;
      if (mode !== "claimed") sessions.release(claimed);
    }
    if (mode === "other-branch") earlier.msgs[0].text = "elsewhere";
    if (mode === "interrupted") sessions.interrupted(earlier);
    const id = "call_1123456789abcdef01234567", next = {...call,tool_calls:[{...call.tool_calls[0],id}]};
    sessions.put(key,first,next,"thread",[],{scope:"child"});
    const body = {messages:[...first.messages,next,{...result,tool_call_id:id},moved(child,desktopDir)]};
    const now = sessions.snapshot(key,body,[],"root");
    assert.equal(!!sessions.desktopSince(key,"root",now),mode==="ok",mode);
    const parent = {scope:"child",at:Date.now(),move:{from:child,to:desktopDir,root:desktopDir}};
    const turn = sessions.take(key,body,"root",now,false,parent);
    assert.equal(!!turn.reopened,mode==="ok",mode);
  }
});

test("continuity: a shell move requires a new environment update and the exact outstanding batch, independent of result order", () => {
  const to = `${desktopDir}\\inner`, move = {from:desktopDir,to};
  const old = ` - Primary working directory: ${desktopDir}`;
  const update = `Environment changed:\n - Primary working directory: ${to} (was ${desktopDir})`;
  for (const mode of ["system","reminder","no-update","old-update","wrong-from","no-proof","cross-id","missing","wrong-id","duplicate","changed"]) {
    const sessions = createSessions(), msg = desktopHistory().messages;
    const call = {...msg[1].tool_calls[0],id:"call_1123456789abcdef01234567"};
    msg[1].tool_calls.push(call);
    const start = {role:"system",content:mode==="old-update" ? `${old}\n${update}` : old};
    const past = {messages:[start,msg[0]]};
    sessions.put("m xhigh",past,msg[1],"t",[],{scope:"root"});
    const replies = [{...msg[2],tool_call_id:call.id},msg[2]];
    if (mode==="missing") replies.pop();
    if (mode==="wrong-id") replies[0].tool_call_id = "different";
    if (mode==="duplicate") replies.push(msg[2]);
    if (mode==="changed") msg[0].content += " changed";
    const body = {messages:[...past.messages,msg[1],...replies]};
    if (mode==="reminder") body.messages.push(user(`<system-reminder>\n${update}\n</system-reminder>`));
    else if (mode!=="no-update") body.messages.push({role:"system",content:mode==="wrong-from" ? update.replace(`(was ${desktopDir})`,"(was another)") : update});
    const source = mode==="no-proof" ? undefined : {scope:"root",at:Date.now(),move:mode==="cross-id"?undefined:move};
    const taken = sessions.take("m xhigh",body,"child",undefined,true,source);
    const expected = ["system","reminder"].includes(mode);
    assert.equal(!!taken.reopened,expected,mode);
    if (expected) {
      assert.equal(taken.checkResume,true);
      assert.deepEqual(taken.fresh.slice(0,2),replies);
      assert.ok(taken.changes.includes(to) || taken.fresh.some(m=>m.content.includes(to)));
    }
  }
});

test("continuity: only an exact, unclaimed Desktop tip backed by a real call and result can move", () => {
  const same = () => ({scope:"old",at:Date.now()});
  for (const change of [
    ({saved})=>{saved.used=true;}, ({saved})=>{saved.interrupted=true;}, ({saved})=>{saved.cut={calls:1};},
    ({saved})=>{saved.key="m medium";}, ({saved})=>{saved.key="m xhigh priority fast";},
    ({body})=>{body.messages[2].content+="!";}, ({body})=>{body.messages[1].tool_calls[0].function.arguments='{"file_path":"other"}';},
    ({body})=>{body.messages[0].content+="!";}, ({body})=>{body.messages.splice(3,1);},
    ({body})=>{body.messages.push(bot("different"),user("other"));},
    ({saved,body})=>{saved.msgs[2].id=body.messages[2].tool_call_id="call_1";},
    ({sessions,body})=>{sessions.put("m xhigh",body,bot("newer"),"newer",[],{scope:"old"});},
    ({sessions,body})=>{sessions.put("m xhigh",body,bot("already here"),"other",[],{scope:"new"});},
  ]) {
    const data = desktopStore();
    change(data);
    assert.equal(data.sessions.take("m xhigh",data.body,"new",undefined,true,same()).session, undefined);
  }
  const {sessions,body} = desktopStore();
  assert.equal(sessions.take("m xhigh",body,"new").session,undefined);
  assert.equal(sessions.take("m xhigh",body,"new",undefined,true,{scope:"other",at:Date.now()}).session,undefined);
  const resumed = sessions.take("m xhigh",body,"new",undefined,true,same());
  assert.ok(resumed.reopened && resumed.checkResume && !resumed.recovering);
  assert.deepEqual(resumed.fresh, [user("next")]);
  assert.equal(sessions.take("m xhigh",body,"another",undefined,true,same()).session, undefined);
});

test("continuity: a matched call does not excuse missing, duplicated or reordered batches after a Desktop ID change", () => {
  for (const mode of ["valid","missing","duplicate","orphan","late"]) {
    const body = desktopHistory(), sessions = createSessions();
    const m = body.messages[1], result = body.messages[2];
    const call = {...m.tool_calls[0],id:"call_1123456789abcdef01234567"};
    m.tool_calls.push(call);
    const second = {...result,tool_call_id:call.id};
    if (mode !== "missing") body.messages.splice(2,0,second);
    if (mode === "duplicate") second.tool_call_id = call.id = result.tool_call_id;
    if (mode === "orphan") body.messages.splice(3,0,{...result,tool_call_id:"extra"});
    if (mode === "late") body.messages.splice(3,0,bot("earlier"));
    sessions.put("m xhigh", {messages:body.messages.slice(0,-2)}, body.messages.at(-2), "private", [], {scope:"old"});
    const taken = sessions.take("m xhigh", body, "new", undefined, true, {scope:"old",at:Date.now()});
    assert.equal(!!taken.reopened, mode === "valid", mode);
  }
});

test("continuity: Desktop verifies before sending, releases on preflight failure and binds the next turn to the new ID", async () => {
  const {sessions,body} = desktopStore();
  const seen = [], checks = [], lookups = [];
  const cli = {
    async resumable(...args) {
      checks.push(args.slice(0,3));
      if (checks.length === 1) throw Object.assign(new Error("offline"), {code:"network_error"});
      return true;
    },
    async run({text, resume}) { seen.push({text,resume}); return {answer:"yes",threadId:resume}; },
  };
  const lookup = async since => { lookups.push(since); return {scope:"old",at:Date.now()}; };
  const ask = createChat({cli,sessions,models:async()=>[{id:"m",efforts:["xhigh"]}],limitOf:()=>100000});
  const send = () => ask({...body,model:"m",reasoning_effort:"xhigh"},undefined,"new",true,lookup);
  assert.equal((await (await send()).json()).error.code, "network_error");
  assert.equal(seen.length,0);
  assert.equal((await send()).status,200);
  body.messages.push(bot("yes"),user("more"));
  assert.equal((await send()).status,200);
  assert.deepEqual(checks,[["private","m","xhigh"],["private","m","xhigh"]]);
  assert.equal(lookups.length,2);
  assert.deepEqual(seen.map(x=>x.resume),["private","private"]);
  assert.ok(seen.every(x=>!x.text.includes("sensitive result")));
});

test("continuity: expired threads start fresh before a single send, parallel verification cannot double-claim", async () => {
  const {sessions,body} = desktopStore();
  let release, calls = 0;
  const pending = new Promise(resolve=>{release=resolve;});
  const cli = {resumable:()=>pending,async run({text,resume}) {
    calls++;
    assert.equal(resume,undefined);
    assert.match(text,/sensitive result/);
    return {threadId:"fresh",answer:"done"};
  }};
  const ask = createChat({cli,sessions,models:async()=>[{id:"m",efforts:["xhigh"]}],limitOf:()=>100000});
  const send = () => ask({...body,model:"m",reasoning_effort:"xhigh"},undefined,"old",true);
  const started = send();
  const other = await send();
  assert.equal((await other.json()).error.code,"recovery_in_progress");
  assert.equal(calls,0);
  release(false);
  assert.equal((await started).status,200);
  assert.equal(calls,1);
});

test("catchup: a large gap needs the exact, unused, unambiguous tip, complete calls and a verifiable account route", () => {
  for (const mode of ["ok","off","anonymous","unidentified","other","alternate","tie","used","cut","system","edit",
    "short","replace","duplicate","missing","unmatched","wrong-batch","unfinished","duplicate-result","no-input"]) {
    const sessions=createSessions(), scope=mode==="anonymous"?"":"A";
    const reply=bot(mode==="short"?"OK":LONG), first={messages:[clock("10"),user("topic")]};
    const put=(key,body=first)=>sessions.put(key,body,reply,"thread",[],{scope,identified:mode!=="unidentified"});
    const s=put("m");
    if (mode==="alternate") put("another",{messages:[user("other work")]});
    if (mode==="tie") put("m");
    if (mode==="used") s.used=true;
    if (mode==="cut") s.cut={hidden:2};
    const batch=round(1,{parallel:true,value:"long result".repeat(500)});
    const second=round(mode==="duplicate"?1:2);
    if(mode==="missing") batch.pop();
    if(mode==="duplicate-result") batch[2].tool_call_id=batch[1].tool_call_id;
    if(mode==="wrong-batch") [batch[1],second[1]]=[second[1],batch[1]];
    if(mode==="unmatched") second[1].tool_call_id="unmatched";
    if(mode==="unfinished") second.pop();
    const body={messages:[clock(mode==="system"?"11":"10"),user(mode==="edit"?"topic edit":"topic"),
      mode==="replace"?bot("changed"):reply,user("next"),...batch,...second,bot("B reply"),user("latest")]};
    if(mode==="no-input") body.messages.pop();
    const result=sessions.take("m",body,mode==="other"?"B":scope,undefined,false,undefined,mode!=="off");
    if(mode==="ok"){
      assert.equal(result.session,s);
      assert.ok(result.catchup && result.checkResume);
      assert.deepEqual(result.fresh,body.messages.slice(3));
      assert.equal(sessions.take("m",body,scope,undefined,false,undefined,true).session,undefined);
    }else assert.ok(!result.session,mode);
  }
});

test("catchup: inconclusive preflight releases the tip, parallel claim stays local, expired state permits one new send", async () => {
  for(const expired of [false,true]){
    const sessions=createSessions();
    sessions.put("m xhigh",{messages:[user("A-original")]},bot(LONG),"thread-a",[],{scope:"A"});
    const sent=[];
    let checks=0, release;
    const cli={
      async resumable(thread,model,effort){
        assert.deepEqual([thread,model,effort],["thread-a","m","xhigh"]);
        if(++checks===1) throw new CliError("unconfirmed","resume_unconfirmed",400);
        return new Promise(resolve=>{release=resolve;});
      },
      async run({resume,text}){sent.push({resume,text});return {answer:"done",threadId:resume??"new"};},
    };
    const chat=createChat({cli,sessions,models:async()=>[{id:"m",efforts:["xhigh"]}],limitOf:()=>Infinity});
    const body={model:"m",reasoning_effort:"xhigh",messages:[user("A-original"),bot(LONG),user("B".repeat(8000)),bot("answer-B"),user("back on A")]};
    const send=()=>chat(body,undefined,"A",true);
    assert.equal((await (await send()).json()).error.code,"resume_unconfirmed");
    const a=send(), b=await send();
    assert.equal((await b.json()).error.code,"recovery_in_progress");
    assert.equal(sent.length,0);
    release(!expired);
    assert.equal((await a).status,200);
    assert.equal(checks,2);
    assert.equal(sent.length,1);
    assert.equal(sent[0].resume,expired?undefined:"thread-a");
    assert.equal(sent[0].text.includes("A-original"),expired);
    assert.match(sent[0].text,/answer-B[\s\S]+back on A/);
  }
});

test("recovery: unconfirmed stop blocks sending, client can retry in the same chat after confirmation", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: R1 }]);
  await (await interruptTurn(s)).waiting;
  recoveryCli(s.dir, { status: "pending" });
  const waiting = s.ask(recoveryBody(), undefined, recoveryHeaders);
  const checked = () => fs.existsSync(path.join(s.dir, "session.log"))
    && fs.readFileSync(path.join(s.dir, "session.log"), "utf8").includes("session show") ? [true] : [];
  await waitForRun(checked);
  const concurrent = await s.ask(recoveryBody(), undefined, recoveryHeaders);
  assert.equal((await concurrent.json()).error.code, "recovery_in_progress");
  const res = await waiting;
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "stop_unconfirmed");
  assert.equal(s.log().length, 2);
  recoveryCli(s.dir);
  assert.equal((await s.ask(recoveryBody(), undefined, recoveryHeaders)).status, 200);
  assert.equal(resumedFrom(s.log()[2]), "t0");
});

test("recovery: another agent, effort, or changed history cannot claim a cancelled thread", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: R1 }]);
  await (await interruptTurn(s)).waiting;
  const fresh = recoveryBody();
  await s.ask(fresh, undefined, { ...recoveryHeaders, "x-magpie-subagent": "new" });
  await s.ask({ ...fresh, reasoning_effort: "low" }, undefined, recoveryHeaders);
  await s.ask({ messages: [user("different"), bot(LONG), user("replacement")] }, undefined, recoveryHeaders);
  assert.deepEqual(s.log().map(resumedFrom), [null,"t0",null,null,null]);
  const f = path.join(s.dir, "session.log");
  if (fs.existsSync(f)) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /session show/);
});

test("recovery: only a cancelled, matching private thread can pass the status check", async (t) => {
  const s = await setup(t, []);
  const cli = createCli(fakeOptions(s.dir));
  try {
    for (const change of [{ status: "completed" }, { status: "failed" }, { archived: true }, { incognito: false },
      { model: "other" }, { effort: "low" }, {}]) {
      recoveryCli(s.dir, change);
      assert.equal(await cli.cancelled("t0", "m1", "medium"), !Object.keys(change).length);
    }
    recoveryCli(s.dir, { id: "other" });
    await assert.rejects(cli.cancelled("t0", "m1", "medium"), { code: "stop_unconfirmed" });
    assert.equal(await cli.cancelled("last", "m1", "medium"), false);
    assert.doesNotMatch(fs.readFileSync(path.join(s.dir, "session.log"), "utf8"), /show last/);
  } finally { await cli.dispose(); }
});

test("recovery: no automatic reuse after an ordinary failed turn or with recovery disabled", async (t) => {
  for (const enabled of [true, false]) {
    const s = await setup(t, [{answer: LONG}, enabled ? {error:"network_error"} : {hang:true}, {answer:R1}],
      { recoverInterrupted: enabled });
    if (enabled) {
      recoveryCli(s.dir);
      await s.ask({ messages: [user("context to keep")] }, undefined, recoveryHeaders);
      await s.ask(recoveryBody(), undefined, recoveryHeaders);
    } else await (await interruptTurn(s)).waiting;
    await s.ask(recoveryBody(), undefined, recoveryHeaders);
    assert.equal(resumedFrom(s.log()[2]), null);
  }
});

test("idle timeout: stalled stream stops, releases its slot and can resume without replay", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: R1 }],
    { maxConcurrent: 1, idleTimeoutMs: 600, progressMs: 100 });
  recoveryCli(s.dir);
  await s.ask({ messages: [user("context to keep")] }, undefined, recoveryHeaders);
  const res = await s.ask({ ...recoveryBody("withdrawn"), stream: true }, undefined, recoveryHeaders);
  const chunks = await events(res);
  assert.ok(chunks.some((e) => e.choices?.[0].delta.reasoning_content?.includes("等待云端响应")));
  assert.equal(chunks.at(-1).error.code, "idle_timeout");
  assert.ok(!chunks.some((e) => e.choices?.[0].delta.content));
  assert.equal(s.log().length, 2);
  assert.equal((await s.ask(recoveryBody(), undefined, recoveryHeaders)).status, 200);
  assert.equal(resumedFrom(s.log()[2]), "t0");
  assert.equal(runsOf(s.dir)[1].firstVisibleMs, undefined);
});

test("idle timeout: empty heartbeats and repeated answer snapshots cannot extend a stalled turn", async (t) => {
  const s = await setup(t, [{ hang: true }], { idleTimeoutMs: 650, timeoutMs: 2500 });
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE.replace('if (s.hang) setInterval(() => {}, 1000);',
    `if (s.hang) setInterval(() => {
       say({type:"ping"});
       say({type:"item.updated",item:{kind:"answer_markdown",id:"a",markdown:"same"}});
     }, 75);`));
  const res = await s.ask({ tools: [SHELL] });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "idle_timeout");
  assertStopped(s.dir);
  assert.equal(s.log().length, 1);
});

test("idle timeout: xhigh and max defer all limits until the first nonempty answer", () => {
  for (const level of ["xhigh", "max", "high", "medium", "low", undefined]) {
    const deep = level === "xhigh" || level === "max";
    for (const configured of [undefined, 0, 100, 180_000]) {
      assert.equal(idleLimit(configured, level, true), deep ? 0 : configured ?? 180_000);
      assert.equal(idleLimit(configured, level, false), configured ?? 180_000);
    }
  }
});

test("deep wait: new and resumed turns survive startup, steps and empty output past both budgets", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { answer: R1 }], { timeoutMs: 500, idleTimeoutMs: 220, progressMs: 100 });
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE
    .replace('["low", "medium"]', '["low", "medium", "xhigh", "max"]')
    .replace("if (!s.noStart)", `await new Promise(r=>setTimeout(r,320)); if (!s.noStart)`)
    .replace("for (const e of s.events ?? []) say(e);", `
      say({type:"item.updated",item:{kind:"answer_markdown",id:"a",markdown:"   "}});
      say({type:"item.completed",item:{kind:"step",id:"s",tool_name:"read",status:"completed"}});
      await new Promise(r=>setTimeout(r,650));`));
  const messages = [user("context")];
  for (const reasoning_effort of ["xhigh", "max"]) {
    const first = await s.ask({ reasoning_effort, messages });
    assert.equal(first.status, 200);
    const message = (await first.json()).choices[0].message;
    const chunks = await events(await s.ask({ reasoning_effort, messages:[...messages, message, user("next")], stream:true }));
    assert.ok(chunks.some(e => e.choices?.[0].delta.reasoning_content?.includes("云端读取上下文")));
    assert.equal(chunks.map(e => e.choices[0].delta.content).join(""), R1);
  }
  assert.deepEqual(s.log().map(resumedFrom), [null,"t0",null,"t2"]);
  assert.ok(s.log().every(({args}) => !args.includes("--timeout")));
  assert.ok(runsOf(s.dir).every(r => r.firstMs > 800 && r.idleMs === 220));
});

test("deep wait: manual cancel still stops a silent thread, ordinary efforts retain the CLI deadline", async (t) => {
  const s = await setup(t, [{hang:true}, {answer:"ok"}], {maxConcurrent:1});
  const cli = createCli(fakeOptions(s.dir));
  const abort = new AbortController(), stages = [];
  try {
    const running = cli.run({ text:"test", model:"m1", effort:"max", signal:abort.signal,
      onStatus(stage, limit) {
        stages.push([stage, limit]);
        if (stage === "cloud") abort.abort();
      }});
    await assert.rejects(running, {code:"client_closed"});
    assert.deepEqual(stages.filter(([,limit]) => limit != null), [["starting",0],["cloud",0]]);
    assertStopped(s.dir);
    await cli.run({ text:"test", model:"m1", effort:"high" });
    const [deep, regular] = s.log();
    assert.ok(!deep.args.includes("--timeout"));
    assert.equal(regular.args[regular.args.indexOf("--timeout")+1], "600s");
  } finally { await cli.dispose(); }
});

test("deep wait: both idle and overall deadlines still protect a stalled partial answer", async (t) => {
  for (const [effort, idleTimeoutMs, timeoutMs, code] of [["max",260,2500,"idle_timeout"],["xhigh",0,350,"timeout"]]) {
    const s = await setup(t, [{hang:true,events:[{type:"item.updated",item:{id:"a",kind:"answer_markdown",markdown:"started"}}]}]);
    const cli = createCli({...fakeOptions(s.dir), idleTimeoutMs, timeoutMs});
    const stages = [];
    try {
      const outcome = await within(3500, cli.run({ text:"test", model:"m1", effort,
        onStatus(stage, limit) { stages.push([stage,limit]); } }).catch(e=>e.code));
      assert.equal(outcome,code);
      assert.deepEqual(stages.find(([stage]) => stage === "answer"),["answer",idleTimeoutMs]);
      assertStopped(s.dir);
      assert.equal(s.log().length,1);
    } finally { await cli.dispose(); }
  }
});

test("idle timeout: changing notes and step details count; repeats, notices and pings do not leak or keep a turn alive", async (t) => {
  const s = await setup(t, [{ hang: true }], { idleTimeoutMs: 680, progressMs: 60, timeoutMs: 3000 });
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE.replace('if (s.hang) setInterval(() => {}, 1000);', `
    if (s.hang) {
      const privateText = "sensitive-note-123", step = n => ({type:"item.updated",item:{id:"s",kind:"step",detail:[{kind:"note",text:privateText+n}]}});
      for (const kind of ["note","update","step","step"]) {
        await new Promise(r=>setTimeout(r,390));
        say(kind === "step" ? step(Date.now()) : {type:"item.updated",item:{kind,id:"n",text:privateText}});
      }
      setInterval(()=>{ say(step(42)); say({type:"ping"}); say({type:"item.updated",item:{kind:"notice",text:String(Date.now())}}); }, 65);
    }`));
  const stream = await events(await s.ask({ stream:true, tools:[SHELL] }));
  assert.equal(stream.at(-1).error.code, "idle_timeout");
  const [run] = runsOf(s.dir);
  assert.ok(run.ms >= 2100 && run.firstStepMs > 0 && run.firstMs == null);
  assert.doesNotMatch(JSON.stringify([stream,run]), /sensitive-note/);
  assert.equal(stream.filter((e) => e.choices?.[0]?.delta.reasoning_content?.includes("云端处理中")).length, 1);
});

test("waiting feedback: repeated idle ticks do not generate a stream of thinking tokens", async () => {
  const cli = { async run({ onStatus }) {
    onStatus("cloud", 0);
    await new Promise((resolve) => setTimeout(resolve, 160));
    onStatus("reading", 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    return { answer: "real output" };
  }};
  const chat = createChat({ cli, models: async () => [{id:"m",efforts:[]}], limitOf: () => 1000, progressMs: 25 });
  const stream = await events(await chat({ model: "m", messages: [user("q")], stream:true, stream_options:{include_usage:true} }));
  const notices = stream.map((e)=>e.choices[0]?.delta.reasoning_content).filter(Boolean);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /等待云端响应/);
  assert.match(notices[1], /读取上下文/);
  assert.equal(stream.map((e)=>e.choices[0]?.delta.content).join(""), "real output");
  assert.ok(stream.at(-1).usage.completion_tokens < 20);
});

test("idle timeout: changing output keeps a slow tool call alive; progress stays outside tool arguments", async (t) => {
  const s = await setup(t, [{ answer: CALL }], { idleTimeoutMs: 700, progressMs: 140 });
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE.replace("for (const e of s.events ?? []) say(e);", `
    for (let n=1;n<6;n++) {
      await new Promise(r=>setTimeout(r,220));
      say({type:"item.updated",item:{kind:"answer_markdown",id:"a",markdown:"<tool_call>".slice(0,n)}});
    }`));
  const chunks = await events(await s.ask({ stream: true, tools: [SHELL] }));
  const deltas = chunks.map((e) => e.choices[0].delta);
  assert.ok(deltas.some((d) => d.reasoning_content?.includes("校验回答")));
  assert.ok(deltas.every((d) => !d.content));
  assert.equal(deltas.flatMap((d) => d.tool_calls ?? []).length, 1);
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
});

test("waiting feedback: no status in JSON, disabled streams, or after visible text", async (t) => {
  for (const mode of ["json", "disabled", "visible"]) {
    const s = await setup(t, [{ answer: mode === "json" ? '{"ok":true}' : "done", grow: mode === "visible" ? ["do"] : [], hold: true }],
      { progressMs: mode === "disabled" ? 0 : 100, idleTimeoutMs: 0 });
    const pending = s.ask({ stream: true, ...(mode === "json" ? {response_format:{type:"json_object"}} : {}) });
    await waitForRun(s.log);
    await new Promise((resolve) => setTimeout(resolve, 350));
    fs.writeFileSync(path.join(s.dir, "continue"), "");
    const deltas = (await events(await pending)).map((e) => e.choices[0].delta);
    const start = mode === "visible" ? deltas.findIndex((d) => d.content) : 0;
    assert.ok(start >= 0 && !deltas.slice(start).some((d) => d.reasoning_content));
    assert.equal(deltas.map((d)=>d.content).join(""), mode === "json" ? '{"ok":true}' : "done");
  }
});

test("a turn that never left the queue leaves its session untouched", async (t) => {
  const s = await setup(t, [{ answer: LONG }, { hang: true }, { answer: "ok" }], { maxConcurrent: 1 });
  await s.ask({ messages: [user("问题一")] });
  const next = { messages: [user("问题一"), bot(LONG), user("问题二")] };
  const block = new AbortController(), blocking = s.ask({ messages: [user("占位")] }, block.signal).catch(() => {});
  await waitForRun(s.log, 1);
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

test("unchanged tool catalog: shorter resumes avoid an attachment near the inline limit; definitions still update", async (t) => {
  const s = await setup(t, [{answer: LONG}, {answer: R1}, {answer:"done"}]);
  const tools = [SHELL, ...Array.from({length:37}, (_,i) => ({name:`client_fixture_action_${i}`, description:"description"}))];
  const messages = [user("begin")];
  await s.ask({messages,tools});
  messages.push(bot(LONG),user("X".repeat(34_200)));
  const r = await s.ask({messages,tools});
  assert.equal(r.status, 200);
  const [first, next] = s.log();
  assert.match(first.input,/client_fixture_action_36/);
  assert.equal(resumedFrom(next), "t0");
  assert.equal(next.files.length, 0);
  assert.doesNotMatch(next.input,/client_fixture_action_36/);
  assert.ok(next.input.includes(messages.at(-1).content));
  assert.match(next.input, /<tool_call>.*arguments/);
  tools.at(-1).description="updated definition";
  messages.push(bot(R1),user("next"));
  await s.ask({messages,tools});
  assert.match(s.log()[2].input,/updated definition/);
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
  assert.equal((await listDefault(p)).m1.limit.context, 2_250_000);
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
  const { ask, log, p } = await setup(t, [{ answer: "done" }], { maxConcurrent: 1 });
  t.mock.method(fs.promises, "rm", async () => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); });
  for (let i = 0; i < 2; i++) {
    const r = await within(4000, ask({}));
    assert.notEqual(r, "hung");
    assert.equal(r.status, 200);
  }
  assert.ok(log().every((l) => fs.existsSync(l.cwd)));
  await p.dispose();
  assert.ok(log().every((l) => !fs.existsSync(l.cwd)));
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
  fs.writeFileSync(host, `import plugin from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)}; import fs from "node:fs";
const dir = ${JSON.stringify(dir)}, p = await plugin({}, ${JSON.stringify(fakeOptions(dir))});
const f = (await p.auth.loader(async () => (${JSON.stringify(legacyAuth)}))).fetch;
f("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }) });
setInterval(() => { if (fs.existsSync(dir + "/log.jsonl")) process.exit(); }, 20);`);
  await new Promise((r) => spawn(process.execPath, [host], { stdio: "ignore", windowsHide: true, timeout: 10000 }).once("close", r));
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
  for (const [name, e] of Object.entries(stops)) assert.ok(judge(e, strictCloud), name);
  // shapes seen in real runs, and a failed or verbose step of the same tools
  for (const e of [did("load_skill", { title: "Loading skill media" }), did("load_skill", { title: "Loading skill file-citations" }), did("share_file", { title: "Sharing green-circle.png" }),
    did("share_file", { title: "Sharing plan v1.2 final.mp4" }), did("generate_image", { title: "Generating image", detail: [{ kind: "note", text: "x" }] }),
    did("read", { status: "failed", detail: [{ kind: "note", text: "a" }, { kind: "error", text: "b" }] }), did("grep", { detail: [{ kind: "output", text: "b" }] }),
    { type: "turn.started" }, { type: "turn.completed", status: "completed" }]) assert.equal(judge(e, strictCloud), null, JSON.stringify(e));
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
  const file = (name, filename) => ({ type: "file", file: { url: pathToFileURL(path.join(dir, name)).href, filename } });
  assert.equal((await media([file("secret", "a.pdf")])).media.length, 0, "a name doesn't make a local file a document");
  assert.equal((await media([file("a.png")])).media.length, 1);
  assert.match(tags(await media([pic("file:///dev/null")]))[0], /file_unreadable/);
});

test("a generated clip echoed back is a tag and an attachment, not megabytes of prompt; an oversized one is named", async (t) => {
  const bytes = Buffer.alloc(2_000_000, 7).toString("base64");
  const { ask, log } = await setup(t, [{ answer: "clip made for you, here it is", asset: "clip.mp4", bytes }, { answer: "second reply" }, { answer: "third" }, { answer: "", asset: "big.mp4", size: 9e6 }]);
  const one = await (await ask({ messages: [user("make a clip")] })).json(), m = one.choices[0].message;
  assert.ok(one.usage.completion_tokens < 1000, "file bytes aren't tokens");
  assert.equal((await ask({ messages: [user("make a clip"), m, user("next")] })).status, 200);
  assert.ok(log()[1].args.includes("--resume") && log()[1].files.length === 0);
  assert.equal((await ask({ messages: [user("other start"), m, user("next")] })).status, 200);
  assert.match(log()[2].files[0][0], /^att-[0-9a-f]{8}\.mp4$/);
  assert.ok(log()[2].input.includes(`[video ${log()[2].files[0][0]}]`) && !log()[2].input.includes("base64,"));
  assert.match((await (await ask({})).json()).choices[0].message.content, /big\.mp4.*8\.6 MB/);
});

test("oversized generated files stay out of memory across multiple asset events", async (t) => {
  const mb = 1024 * 1024;
  const sizes = [9, 8, 5, 4, 1].map((n) => n * mb);
  const { dir } = await setup(t, [{ answer: "ready", assets: sizes.map((size, i) => ({ asset: `asset${i}.mp4`, size })) }]);
  const cli = createCli(fakeOptions(dir));
  try {
    const { assets } = await cli.run({ model: "m1", text: "test" });
    assert.deepEqual(assets.map((a) => a.buf?.length ?? 0), [0, 8 * mb, 0, 4 * mb, 0]);
    assert.deepEqual(assets.map((a) => a.skippedBytes ?? 0), [9 * mb, 0, 5 * mb, 0, mb]);
  } finally { await cli.dispose(); }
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
  fs.writeFileSync(modelFile(dir), JSON.stringify([{ id: "m1", name: "M1", efforts: ["medium"], defaultEffort: "medium" }]));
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
  const {error} = await (await no.ask({ messages })).json();
  assert.equal(error.code, "context_not_read");
  assert.match(error.message, /使用了搜索/);
  assert.doesNotMatch(error.message, /校验码缺失/);
  assert.ok(runsOf(no.dir).every(r=>r.readCheck==="search_without_reads" && r.searched && !r.reads));
  assert.equal(no.log().length, 2);
  const ok = await setup(t, [{ answer: "done", events: [grep] }]);
  assert.equal((await ok.ask({ messages })).status, 200, "a search besides the full read is fine");
});

test("read diagnostics: no header and invalid header have separate reasons, never expose text or count all codes as missing", async (t) => {
  const s = await setup(t, [
    {answer:"secret-failed-answer",noRead:true},
    {answer:"**READ:** 012345\nsecond-secret",noRead:true},
  ]);
  const r = await s.ask({messages:[user(longText(5000))]});
  const {error} = await r.json();
  const runs = runsOf(s.dir);
  assert.equal(error.code,"context_not_read");
  assert.match(error.message,/格式错误/);
  assert.deepEqual(runs.map(x=>x.readCheck),["missing_line","invalid_line"]);
  assert.deepEqual(runs.map(x=>x.delivery),["retry","context_not_read"]);
  assert.equal(runs[1].retryRead,"missing_line");
  assert.ok(runs.every(x=>x.contextPages>1 && x.reads===x.contextPages && x.readChecks>=12 && x.missingReadChecks===undefined));
  assert.doesNotMatch(JSON.stringify([runs,error]),/校验码缺失|secret|012345|garden tidy|context-01/);
});

test("read diagnostics: only a parsed READ line can produce a missing-code count", async (t) => {
  const s = await setup(t, [{answer:"not delivered"}]);
  fs.writeFileSync(path.join(s.dir,"fake.mjs"),FAKE.replace("...marks, ...(s.extra", "...marks.slice(1), ...(s.extra"));
  const r = await s.ask({messages:[user(longText(4000))]});
  const {error} = await r.json(), runs = runsOf(s.dir);
  assert.equal(error.code,"context_not_read");
  assert.match(error.message,/1\/12 个校验码/);
  assert.equal(runs.length,2);
  assert.ok(runs.every(x=>x.missingReadChecks===1 && x.readCheck==="missing_codes"));
  assert.ok(!fs.existsSync(fakeOptions(s.dir).sessionStore));
});

test("read diagnostics: count completed read events once per ID, never count failures as evidence", async (t) => {
  const read = (id, status) => ({type:"item.completed", item:{id,kind:"step",tool_name:"read",status,title:"redacted"}});
  const s = await setup(t, [{answer:"rejected",unread:true,events:[
    read("r1","completed"),read("r1","completed"),read("r2","failed"),
    {type:"item.completed",item:{id:"g1",kind:"step",tool_name:"grep",status:"completed"}},
  ]}]);
  const input = "a".repeat(100000);
  const {error} = await (await s.ask({messages:[user(input)]})).json();
  assert.equal(error.code,"context_not_read");
  assert.ok(runsOf(s.dir).every(r=>r.contextPages===2 && r.reads===1 && r.readFailures===1 && r.readCheck==="search_without_reads"));
});

test("read progress: show planned pages, changing counts and the reason for correction outside visible text", async () => {
  let calls = 0;
  const cli = {async run({text,files,onStatus,onRead}) {
    calls++;
    const reads = (text.match(/offset \d+ limit \d+/g)??[]).length;
    assert.ok(reads>=2);
    onStatus("reading",0);
    for (const count of [1,2]) {
      onRead(count);
      await new Promise(resolve=>setTimeout(resolve,75));
    }
    const answer = calls===1 ? "unverified content" : `READ: ${files[0].marks.join(",")}\nverified`;
    return {answer,reads:2};
  }};
  const chat = createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>200000,progressMs:10});
  const stream = await events(await chat({model:"m",stream:true,messages:[user("a".repeat(100000))]}));
  const status = stream.map(e=>e.choices[0].delta.reasoning_content).filter(Boolean);
  assert.equal(calls,2);
  assert.ok(status.some(s=>s.includes("计划 2 页，完成 1 次读取")));
  assert.ok(status.some(s=>s.includes("计划 2 页，完成 2 次读取")));
  assert.ok(status.some(s=>s.includes("重新读取") && s.includes("没有 READ 校验行")));
  assert.ok(status.length<=4);
  assert.equal(stream.map(e=>e.choices[0].delta.content??"").join(""),"verified");
  assert.doesNotMatch(JSON.stringify(stream),/READ:|context-01|unverified content/);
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
  const { ask, log, dir, auth, p } = await setup(t, [{ answer: R1 }, { answer: "ok" }]);
  await ask({ messages: [user("问题一")] });
  await p.dispose();
  const next = { model: "m1", messages: [user("问题一"), bot(R1), user("问题二")] };
  const retry = async (bin) => {
    const reloaded = await plugin({}, { ...fakeOptions(dir), bin });
    try {
      const loader = await reloaded.auth.loader(auth);
      return await loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify(next) });
    } finally { await reloaded.dispose(); }
  };
  assert.equal((await (await retry(path.join(dir, "missing.exe"))).json()).error.code, "cli_missing");
  assert.equal((await retry(process.execPath)).status, 200);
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
  await listDefault(p);
  fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace('model: "m1"', 'model: "m2"'));
  const now = Date.now;
  t.after(() => { Date.now = now; });
  Date.now = () => now() + 2 * 60_000; // two minutes later, long before the list is due
  assert.equal((await ask({ model: "m2" })).status, 200);
  assert.equal((await ask({ model: "m1" })).status, 404);
  for (const bad of [[null], [{ id: "m1" }], {}, []]) {
    const s = await setup(t, [{ answer: "ok" }]);
    fs.writeFileSync(modelFile(s.dir), JSON.stringify(bad));
    assert.equal((await s.ask({})).status, 200, JSON.stringify(bad));
  }
  const s = await setup(t, [{ answer: "ok" }]);
  fs.writeFileSync(modelFile(s.dir), JSON.stringify([{ id: "old", efforts: [] }]));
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

test("Claude Code path escapes trigger one correction; source code and literal links survive", async (t) => {
  const tools = [{ name: "Edit", input_schema: { type: "object", required: ["file_path", "old_string", "new_string"],
    properties: { file_path: { type: "string" }, old_string: { type: "string", minLength: 1 }, new_string: { type: "string" } } } }];
  const good = { file_path: "D:\\temp\\notes.ts", old_string: "a", new_string: '\tlink = "pplx://test/example";\r\n' };
  const block = (args) => `<tool_call>${JSON.stringify({ name: "Edit", arguments: args })}</tool_call>`;
  const s = await setup(t, [{ answer: block({ ...good, file_path: "D:\temp\notes.ts" }) },
    { answer: `See [note](pplx://internal/1).\n${block(good)}` }]);
  const m = (await (await s.ask({ tools })).json()).choices[0].message;
  assert.equal(m.content, "See note.");
  assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), good);
  assert.equal(s.log().length, 2);
  assert.match(s.log()[1].input, /Edit\.file_path.*double Windows backslashes/);
  const json = await setup(t, [{ answer: '{"link":"pplx://literal/1"}' }]);
  const r = await json.ask({ response_format: { type: "json_object" } });
  assert.equal(JSON.parse((await r.json()).choices[0].message.content).link, "pplx://literal/1");
});

test("tool bounds check Unicode, batch sizes, Read offsets and Bash timeouts after conversion", () => {
  assert.deepEqual(validate("😀", { minLength: 1, maxLength: 1 }).errors, []);
  assert.ok(validate("", { minLength: 1 }).errors.length);
  assert.ok(validate([], { minItems: 1 }).errors.length);
  assert.ok(validate([1, 2], { maxItems: 1 }).errors.length);
  const tools = [{ name: "Bash", parameters: { properties: { timeout: { type: "integer", exclusiveMinimum: 0, maximum: 600000 } } } },
    { name: "Read", parameters: { properties: { offset: { type: "integer", minimum: 0, exclusiveMaximum: 10 } } } }];
  const call = (name, args) => `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
  const valid = call("Read", { offset: "0" });
  assert.equal(readCalls(valid + call("Bash", { timeout: "600000" }), tools).calls.length, 2);
  for (const invalid of [call("Read", { offset: -1 }), call("Read", { offset: "10" }), call("Bash", { timeout: 0 }), call("Bash", { timeout: 600001 })]) {
    const result = readCalls(valid + invalid, tools);
    assert.ok(result.broken);
    assert.equal(result.calls.length, 0);
  }
});

test("parallel Read results are labelled by request order even on resume and after history replay", async (t) => {
  const tools = [{ name: "Read" }];
  const block = (file_path) => `<tool_call>${JSON.stringify({ name: "Read", arguments: { file_path } })}</tool_call>`;
  const { ask, log } = await setup(t, [{ answer: block("a.txt") + block("b.txt") }, { answer: "ok" }]);
  const m = (await (await ask({ tools })).json()).choices[0].message;
  const tool = (i, content) => ({ role: "tool", tool_call_id: m.tool_calls[i].id, content });
  const messages = [user("hi"), m, tool(1, "BETA"), tool(0, "ALPHA")];
  assert.equal((await ask({ messages, tools })).status, 200);
  assert.equal(resumedFrom(log()[1]), "t0");
  for (const text of [log()[1].input, build({ messages, tools }, { maxChars: 100000 }).text]) {
    assert.match(text, /Read \(call 2 of 2\).*\nBETA[\s\S]*Read \(call 1 of 2\).*\nALPHA/);
  }
});

test("official Magpie session hook scopes identical histories and leaves unrelated providers alone", async (t) => {
  const { p, log, ask } = await setup(t, [{ answer: LONG }, { answer: "ok" }]);
  const headers = async (sessionID, providerID = "perplexity-cli") => {
    const output = { headers: {} };
    await p["chat.headers"]({ sessionID, model: { providerID } }, output);
    return output.headers;
  };
  const a = await headers("host private 会话 A"), b = await headers("host private 会话 B");
  assert.deepEqual(await headers("foo", "another"), {});
  assert.deepEqual(await headers(""), {});
  assert.notDeepEqual(a, b);
  assert.ok(!JSON.stringify(a).includes("private"));
  const next = { messages: [user("hi"), bot(LONG), user("next")] };
  await ask({}, undefined, a);
  await ask(next, undefined, b);
  await ask(next, undefined, { ...a, "x-magpie-caller-agent": "other" });
  await ask(next, undefined, a);
  assert.deepEqual(log().map(resumedFrom), [null, null, null, "t0"]);
  assert.ok(log().every((l) => !l.input.includes("host private")));
});

test("concurrency: omitted and zero limits admit work without a queue or a fixed fallback cap", async () => {
  for (const options of [{}, { limit: 0 }]) {
    const q = createQueue({ ...options, maxQueued: 0 });
    const stages = [], account = {};
    for (let i = 0; i < 1024; i++) await q.acquire("same", undefined, account, (s) => stages.push(s));
    assert.deepEqual(stages, []);
    assert.throws(() => q.acquire("cancelled", AbortSignal.abort(), account), { code: "client_closed" });
    q.close();
    assert.throws(() => q.acquire("late"), { code: "shutting_down" });
    for (let i = 0; i < 1024; i++) q.release(account);
  }
});

test("concurrency: one main request and six subagents can all run before the first finishes", async (t) => {
  const s = await setup(t, [{ hold: true, answer: "done" }], { maxQueued: 0 });
  // Avoid concurrent writes to the same fixture log on Windows.
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE
    .replace('"/log.jsonl"', '"/started-" + process.pid')
    .replace('thread_id: "t" + n', 'thread_id: "t" + process.pid'));
  const started = () => fs.readdirSync(s.dir).filter((n) => n.startsWith("started-"));
  const cancel = new AbortController();
  const calls = Array.from({ length: 7 }, (_, i) => s.ask({}, i === 1 ? cancel.signal : undefined, {
    "x-magpie-session": "main", ...(i ? { "x-magpie-subagent": `worker-${i}` } : {}),
  }));
  try {
    await waitForRun(started, 6);
    assert.equal(started().length, 7);
    cancel.abort();
    assert.equal((await calls[1]).status, 499);
  } finally {
    fs.writeFileSync(path.join(s.dir, "continue"), "");
  }
  const results = await Promise.all(calls);
  assert.deepEqual(results.map((r) => r.status), [200, 499, 200, 200, 200, 200, 200]);
  assert.equal(started().length, 7);
});

test("concurrency: opting into credit checks only holds the affected account", async () => {
  const q = createQueue({ serialAccounts: true, queueMs: 1000 });
  const stages = [];
  await q.acquire("main", undefined, "a");
  const next = q.acquire("worker", undefined, "a", (s) => stages.push(s));
  for (const account of ["b", "c", "d"]) await q.acquire("other", undefined, account);
  assert.deepEqual(stages, ["queue"]);
  q.release("a");
  await next;
  for (const account of ["a", "b", "c", "d"]) q.release(account);
  q.close();
});

test("backlogged subagents take turns, preserve FIFO and remove cancelled requests", async () => {
  const q = createQueue({ limit: 1, maxQueued: 5, queueMs: 5000 });
  await q.acquire("a");
  const order = [], abort = new AbortController();
  const enter = async (scope, id, signal) => { await q.acquire(scope, signal); order.push(id); q.release(); };
  const pending = [enter("a", "a1"), enter("a", "a2"), enter("b", "b1"), enter("b", "b2")];
  const cancelled = enter("d", "d", abort.signal);
  await assert.rejects(enter("c", "full"), { code: "busy" });
  abort.abort();
  await assert.rejects(cancelled, { code: "client_closed" });
  pending.push(enter("c", "c1"));
  q.release();
  await Promise.all(pending);
  assert.deepEqual(order, ["b1", "a1", "c1", "b2", "a2"]);
  q.close();
  await assert.rejects(enter("a", "closed"), { code: "shutting_down" });
});

test("queue timeout and a zero backlog cap never start extra CLI processes", async (t) => {
  for (const opts of [{ maxQueued: 0 }, { queueMs: 30 }]) {
    const s = await setup(t, [{ hang: true }], { ...opts, maxConcurrent: 1 });
    const c = new AbortController(), first = s.ask({}, c.signal);
    await waitForRun(s.log);
    const r = await s.ask({});
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.code, "busy");
    assert.equal(s.log().length, 1);
    c.abort();
    await first;
  }
});

test("credit protection holds queued turns and automatic corrections until usage is known", async (t) => {
  for (const paid of [true, false]) {
    const s = await setup(t, [{ answer: "first" }, { answer: "next" }], { stopOnCredits: true, maxConcurrent: 2 });
    if (paid) fs.writeFileSync(path.join(s.dir, "paid"), "");
    const [a, b] = await Promise.all([s.ask({}), s.ask({})]);
    assert.deepEqual([a.status, b.status].sort(), [200, paid ? 402 : 200]);
    assert.equal(s.log().length, paid ? 1 : 2);
    assert.match(fs.readFileSync(path.join(s.dir, "session.log"), "utf8"), /session usage t0/);
  }
  const fix = await setup(t, [{ answer: "<tool_call>bad" }, { answer: CALL }], { stopOnCredits: true });
  fs.writeFileSync(path.join(fix.dir, "paid"), "");
  const res = await fix.ask({ tools: [SHELL] });
  assert.equal((await res.json()).error.code, "credits_spent");
  assert.equal(fix.log().length, 1);
});

test("an unreadable usage result pauses an opted-in account, without delaying the finished reply", async (t) => {
  const s = await setup(t, [{ answer: "done" }], { stopOnCredits: true });
  const file = path.join(s.dir, "fake.mjs");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("say({ credits:", "say({ unknown:"));
  assert.equal((await s.ask({})).status, 200);
  assert.equal((await (await s.ask({})).json()).error.code, "credits_unverified");
  assert.equal(s.log().length, 1);
});

test("an aborted cold lookup detaches immediately and the other caller can finish", async () => {
  let resolve, runs = 0;
  const list = new Promise((done) => { resolve = done; });
  const chat = createChat({ models: () => list, limitOf: () => 10000, cli: { async run() { runs++; return { answer: "ok" }; } } });
  const body = { model: "m1", messages: [user("hello")] };
  const c = new AbortController(), first = chat(body, c.signal), second = chat(body);
  c.abort();
  assert.equal((await within(1000, first)).status, 499);
  resolve([{ id: "m1", efforts: [] }]);
  assert.equal((await second).status, 200);
  assert.equal(runs, 1);
});

test("a reply that already streamed text is never silently re-run after a bad tool block", async (t) => {
  const bad = CALL.replaceAll("tool_call", "Tool_Call");
  const s = await setup(t, [{ grow: ["visible <To", `visible ${bad}`], answer: `visible ${bad}` }, { answer: "different" }]);
  const chunks = await events(await s.ask({ stream: true }));
  assert.equal(chunks.map((c) => c.choices?.[0].delta.content ?? "").join(""), "visible");
  assert.equal(chunks.at(-1).error.code, "tool_call_unreadable");
  assert.equal(s.log().length, 1);
});

test("a native read starts a buffered stream without exposing attachment contents", async (t) => {
  const reading = { type: "item.started", item: { kind: "step", tool_name: "read", detail: [{ kind: "note", text: "context-01.txt" }] } };
  const s = await setup(t, [{ events: [reading], hold: true, answer: "完成" }]);
  const opened = await within(5000, s.ask({ stream: true, messages: [user(longText(3000))] }));
  assert.notEqual(opened, "hung");
  fs.writeFileSync(path.join(s.dir, "continue"), "");
  const chunks = await events(opened);
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.equal(chunks.map((c) => c.choices[0].delta.content ?? "").join(""), "完成");
  assert.doesNotMatch(JSON.stringify(chunks), /READ:|rule 1000:|context-01/);
});

test("disposing during a pending credit check cancels the timer and releases queued callers", async (t) => {
  const s = await setup(t, [{ answer: "ok" }], { stopOnCredits: true, chargeCheckMs: 60000 });
  assert.equal((await s.ask({})).status, 200);
  const queued = s.ask({});
  await new Promise((r) => setImmediate(r));
  await s.p.dispose();
  assert.equal((await queued).status, 503);
  assert.equal(s.log().length, 1);
  assert.ok(!fs.existsSync(path.join(s.dir, "session.log")));
});

test("the v0.4 dictionary cache migrates on write without losing the claimed thread", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-upgrade-")), storeFile = path.join(dir, "s.store");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = { threadId: "thread-4", key: "m1", at: Date.now(), names: [], system: 0, tools: 1,
    msgs: [{ role: "user", id: null, calls: 1, text: 2 }, { role: "assistant", id: null, calls: 1, text: 3 }] };
  fs.writeFileSync(storeFile, deflateSync(JSON.stringify({ version: 2, strings: ["", "[]", "hi", LONG], sessions: [record] })));
  const body = { messages: [user("hi"), bot(LONG), user("go")] };
  assert.equal(createSessions({ storeFile }).take("m1", body).session.threadId, "thread-4");
  assert.equal(JSON.parse(inflateSync(fs.readFileSync(storeFile))).version, 3);
  assert.equal(createSessions({ storeFile }).take("m1", body).miss, "already_taken");
});

function round(n, { name = "Read", file = "a.ts", value = "same content", parallel = false } = {}) {
  const make = (id, file_path) => ({ id, type: "function", function: {
    name, arguments: JSON.stringify(n % 2 ? { file_path, offset: 0 } : { offset: 0, file_path }),
  } });
  const calls = [make(`a${n}`, file)];
  if (parallel) calls.push(make(`b${n}`, "b.ts"));
  const results = calls.map(({ id }, i) => ({ role: "tool", tool_call_id: id, content: i ? "other" : value }));
  return [{ role: "assistant", content: null, tool_calls: calls }, ...(n % 2 ? results.reverse() : results)];
}

const lookups = [
  { name: "Read", parameters: { type: "object", required: ["file_path"],
    properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } } } },
  { name: "Grep", parameters: { properties: { context: { type: "integer" } } } },
];
const lookupBlock = (...paths) => `<tool_call>${JSON.stringify(paths.map((file_path) => ({ name: "Read", arguments: { file_path } })))}</tool_call>`;
const returned = (m, i, content) => ({ role: "tool", tool_call_id: m.tool_calls[i].id, content });

test("read retry: full replay keeps compaction and raw history, honors opt-out and never reuses earlier codes", async (t) => {
  const result = Array.from({length:8000},(_,i)=>`${i+1}\ttext on line ${i}`).join("\n");
  const messages = [user("read"),...round(1,{value:result}),bot("read OK"),user("continue")];
  for (const compactToolResults of [true,false]) {
    const s = await setup(t,[{noRead:true,answer:"unsafe"},{answer:"OK"}],{compactToolResults});
    const res = await s.ask({messages,tools:lookups});
    assert.equal((await res.json()).choices[0].message.content,"OK");
    const [a,b] = s.log().map(x=>x.files[0][1]);
    assert.equal(a.length,b.length);
    assert.notEqual(a,b);
    const plain = text=>text.replace(/\n\[READ-CHECK[^\n]*\]\n/g,"");
    assert.equal(plain(a),plain(b));
    assert.equal(plain(b).includes("[Read: consecutive"),compactToolResults);
    assert.equal(plain(b).includes(result),!compactToolResults);
    assert.match(s.log()[1].input,/CORRECTION/);
    const [first,retry] = runsOf(s.dir);
    assert.equal(retry.readCheck,"ok");
    assert.equal(retry.missingReadChecks,0);
    assert.equal(retry.contextPages,first.contextPages);
    assert.equal(retry.toolResultSavedChars,first.toolResultSavedChars);
    if (compactToolResults) assert.ok(retry.toolResultSavedChars>10000);
    const data=JSON.parse(inflateSync(fs.readFileSync(fakeOptions(s.dir).sessionStore)));
    assert.ok(data.strings.includes(result));
  }
});

test("read retry: a failed incremental attachment rebuilds all earlier batches with no cross-thread references", async () => {
  const value="unique-result-".repeat(100);
  const rows = Array.from({length:6000},(_,i)=>`${i+1}\tfull history line ${i}`).join("\n");
  const messages=[user("go")], seen=[];
  const cli = {async run({files,text,resume}) {
    seen.push({resume,input:[text,...files.map(f=>f.text)].join("\n")});
    const n=seen.length;
    const read=files.length && n!==3?`READ: ${files[0].marks.join(",")}\n`:"";
    const answer=n===1?lookupBlock("a"):n===2?lookupBlock("b","c"):n===3?"invalid":"ok";
    return {threadId:resume??`t${n}`,answer:read+answer};
  }};
  const chat=createChat({cli,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>500000});
  const ask=async()=> (await (await chat({model:"m",messages,tools:lookups})).json()).choices[0].message;
  const one=await ask();
  messages.push(one,returned(one,0,value));
  const two=await ask();
  messages.push(two,returned(two,0,value),returned(two,1,rows));
  assert.equal((await ask()).content,"ok");
  assert.deepEqual(seen.map(x=>x.resume),[undefined,"t1","t1",undefined]);
  assert.match(seen[2].input,/immediately preceding/);
  assert.doesNotMatch(seen[3].input,/immediately preceding/);
  assert.ok(seen[3].input.includes(value));
  assert.match(seen[3].input,/\[Read: consecutive/);
  assert.match(seen[3].input,/full history line 5999/);
});

test("tool planning: one validated parallel batch, focused ranges, then only missing facts", async (t) => {
  const s = await setup(t, [{ answer: lookupBlock("a", "b", "a") }, { answer: lookupBlock("c") }, { answer: "done" }]);
  const messages = [user("inspect")];
  for (const n of [2, 1, 0]) {
    const r = await s.ask({ messages, tools: lookups });
    const m = (await r.json()).choices[0].message;
    assert.equal(m.tool_calls?.length ?? 0, n);
    messages.push(m);
    for (let i = n - 1; i >= 0; i--) messages.push(returned(m, i, `result ${i}`));
  }
  const [a,b,c] = s.log();
  for (const {input} of [a,b,c]) assert.match(input, /<tool_call>\[\{.*\}\]<\/tool_call>/);
  assert.match(a.input, /offset\/limit.*Grep context/);
  assert.match(b.input, /2 lookups in 1 batch.*gaps or changes/);
  assert.match(c.input, /3 lookups in 2 batches.*Avoid another broad scan/);
  assert.deepEqual(s.log().map(resumedFrom), [null, "t0", "t1"]);
  assert.deepEqual(runsOf(s.dir).map(r => r.lookupBatches), [0,1,2]);
  const bad = readCalls(lookupBlock("a", null), lookups);
  assert.ok(bad.broken && !bad.calls.length);
});

test("tool planning: respects serial, mandatory and unavailable tools, resets after user input and never forces a file", () => {
  const messages = [user("inspect"), ...round(1), ...round(2)];
  function next(extra, options) {
    const body = { messages, tools: lookups, ...extra }, fresh = [body.messages.at(-1)];
    const turn = planToolTurn(body, lookups, { fresh, ...options });
    return buildNext(body, { fresh, turn, unchangedTools:true });
  }
  const serial = next({ parallel_tool_calls: false }).text;
  assert.match(serial, /at most ONE/);
  assert.doesNotMatch(serial, /<tool_call>\[|Group all independent/);
  for (const tool_choice of ["required", {function:{name:"Read"}}, "none"]) {
    const input = next({tool_choice}).text;
    assert.match(input, tool_choice === "none" ? /No client tools/ : /MUST request/);
    assert.doesNotMatch(input, /Group all|gaps or changes|<tool_call>\[/);
  }
  assert.doesNotMatch(next({ messages:[...messages, user("change"), ...round(3)] }).text, /2 batches/);
  assert.doesNotMatch(next({}, {optimizeToolRounds:false}).text, /lookups in|<tool_call>\[/);
  const base = next({}), room = INLINE_CHARS - base.text.length + 30;
  const almost = next({messages:[...messages.slice(0,-1), {...messages.at(-1),content:"x".repeat(room)}]});
  assert.equal(almost.files.length, 0);
  assert.doesNotMatch(almost.text, /Avoid another broad scan/);
});

test("tool results: reverse order, exact copies avoid an attachment; the raw size limit and original history stay intact", async (t) => {
  const value = "sensitive-marker-" + "ä😀 ".repeat(5200);
  const s = await setup(t, [{answer:lookupBlock("a","b")}, {answer:"ok"}]);
  const body = { messages: [user("inspect")], tools: lookups };
  const m = (await (await s.ask(body)).json()).choices[0].message;
  body.messages.push(m, returned(m, 1, value), returned(m, 0, value));
  const original = structuredClone(body);
  assert.throws(() => measure(body, 36_000), {code:"context_length_exceeded"});
  assert.equal((await s.ask(body)).status,200);
  const next = s.log()[1];
  assert.equal(next.files.length,0);
  assert.match(next.input,/Read \(call 2 of 2\)\nsensitive-marker-/);
  assert.match(next.input,/Read \(call 1 of 2\)\n\[Same output as Read call 2 in this result batch/);
  assert.equal(next.input.split(value).length,2);
  const store = JSON.parse(inflateSync(fs.readFileSync(path.join(s.dir,"sessions.store"))));
  const held = store.sessions.at(-1).msgs;
  for (const i of [2,3]) assert.equal(store.strings[store.messages[held[i]].text],value.trim());
  assert.deepEqual(body, original);
  const log = runsOf(s.dir)[1];
  assert.equal(log.toolResultChars, 2 * value.length);
  assert.equal(log.toolResultRefs, 1);
  assert.ok(log.toolResultSavedChars > 20_000);
  assert.doesNotMatch(JSON.stringify(log),/sensitive-marker/);
});

test("tool results: one-hop equality uses the last successful inline batch only, even with different call IDs", async (t) => {
  const value = "output-".repeat(150), s = await setup(t,[{answer:lookupBlock("a")}],{loopLimit:0});
  const messages = [user("inspect")];
  for (const output of [value, value, value, value+" ", value+" "]) {
    const m = (await (await s.ask({ messages, tools:lookups })).json()).choices[0].message;
    messages.push(m,returned(m,0,output));
  }
  await s.ask({ messages, tools:lookups });
  const requests = s.log().slice(1);
  assert.deepEqual(requests.map(r => r.input.includes("the immediately preceding")), [false,true,false,false,true]);
  assert.ok(requests[3].input.includes(value+" "));
  assert.deepEqual(runsOf(s.dir).slice(1).map(r => r.toolResultRefs),[0,1,0,0,1]);
});

test("tool results: changed history, another scope, reboot and verified file inputs cannot supply stale references", async () => {
  for (const mode of ["edit", "scope", "reload", "file", "cut"]) {
    const sessions = createSessions(), log = [], messages = [user("one")];
    const value = "result-".repeat(mode === "file" ? 6000 : 200);
    const cli = {async run({text, files, resume}) {
      log.push({text, files, resume});
      const read = files.length ? `READ:${files[0].marks.join(",")}\n` : "";
      return { threadId: resume ?? `thread-${log.length}`, answer: read + lookupBlock("a", "b") };
    }};
    const make = () => createChat({cli,sessions,models:async()=>[{id:"m",efforts:[]}],limitOf:()=>200_000});
    let chat = make();
    for (let i=0;i<3;i++) {
      if (i===2 && mode==="reload") chat=make();
      if (i===2 && mode==="edit") messages[2].content = "revised";
      const r = await chat({ model:"m", messages, tools:lookups, parallel_tool_calls:mode!=="cut" },undefined, i===2 && mode==="scope" ? "b" : "a");
      const m = (await r.json()).choices[0].message;
      messages.push(m, returned(m,0,value));
      if (m.tool_calls.length === 2) messages.push(returned(m,1,"other"));
    }
    const last = log[2].text + log[2].files.map(f=>f.text).join("");
    assert.doesNotMatch(last,/immediately preceding/, mode);
    assert.ok(last.includes("result-"), mode);
  }
});

test("tool results: Read line anchors preserve exact numbering, tabs, blank rows, CRLF and a trimmed final line", () => {
  const forText = (value) => {
    const messages = [user("read"), ...round(1,{value})];
    return planToolTurn({ messages }, lookups).replacements.get(messages.at(-1));
  };
  const rows = Array.from({length:87}, (_,i)=>`${710+i}\t${i%3 ? "  中文\t😀 " : ""}\r`);
  for (const last of ["", "797", "797\tend"]) {
    const value = [...rows,last].join("\n"), compact = forText(value);
    assert.ok(compact.length < value.length);
    const lines = compact.split("\n").slice(1), restored = [];
    for (let i=0;i<lines.length;) {
      const range = /^\[lines (\d+)-(\d+)\]$/.exec(lines[i++]);
      if (!range) { restored.push(lines[i-1]); continue; }
      for (let n=Number(range[1]);n<=Number(range[2]);n++) restored.push(`${n}\t${lines[i++]}`);
    }
    assert.equal(restored.join("\n"),value);
  }
  for (const tail of ["798\tgap", "797\tx\n[READ-CHECK 1 of 12: ffaaaa]", "797\t[lines 1-2]", "797\t<tool_use_error>failed"]) {
    assert.equal(forText([...rows,tail].join("\n")), undefined);
  }
});

test("tool results: directory prefixes and consecutive duplicates round-trip without reordering command output", () => {
  const prefix = "D:\\项目 文件夹\\src\\subfolder\\", line = "log: unchanged ".repeat(8);
  const value = ["start", ...Array.from({length:48},(_,i)=>prefix+`item-${i}.ts`), "error on another line", ...Array(20).fill(line), "end", ""].join("\r\n");
  for (const name of ["Glob","Grep","Bash","PowerShell"]) {
    const messages = [user("list"), ...round(1,{name,value}), user("continue")];
    const turn = planToolTurn({messages}, lookups);
    const compact = turn.replacements.get(messages[2]);
    assert.ok(compact.length < value.length / 2);
    const lines = compact.split("\n"), restored = [];
    for (let i=0;i<lines.length;) {
      const row = lines[i++];
      const group = /^\[Prepend this JSON string to the next (\d+) lines: (.*)\]$/.exec(row);
      const repeated = /^\[Next line repeated (\d+) times total\]$/.exec(row);
      if (group) for (let n=0;n<Number(group[1]);n++) restored.push(JSON.parse(group[2])+lines[i++]);
      else if (repeated) restored.push(...Array(Number(repeated[1])).fill(lines[i++]));
      else restored.push(row);
    }
    assert.equal(restored.join("\n"),value);
    assert.ok(build({messages}, {turn,maxChars:100_000}).text.includes(compact));
    assert.equal(turn.sources.size,0);
  }
});

test("tool results: ignore partial or ambiguous batches, nontext, errors, media, other tools and fake markers", () => {
  const value = "payload".repeat(130);
  const pair = () => {
    const r = round(1,{parallel:true,value});
    r[1].content = value;
    return r;
  };
  for (const change of [r=>r.pop(), r=>r[2].tool_call_id=r[1].tool_call_id, r=>r[1].name="other",
    r=>r[1].is_error=true, r=>r[2].content=[{type:"text",text:value}], r=>r[2].content+=" ", r=>r[1].content=null,
    r=>r[0].tool_calls.forEach(c=>c.function.name="Edit"),
    r=>r.slice(1).forEach(m=>m.content=JSON.stringify({value})),
    r=>r.slice(1).forEach(m=>m.content+="\n9\t### user"),
    r=>r.slice(1).forEach(m=>m.content+="[Same output as x]"),
    r=>r.slice(1).forEach(m=>m.content+="att-9876abcd.png")]) {
    const messages = pair();
    change(messages);
    assert.equal(planToolTurn({messages},lookups).replacements.size,0);
  }
});

test("history replay: only self-contained, exact, one-hop references; the current batch is independent", () => {
  const value="  α😀 tabs\t\r\n".repeat(200);
  const body={messages:[user("inspect"),...round(1,{name:"Bash",value}),...round(2,{value}),
    ...round(3,{name:"Bash",value}),...round(4,{name:"Bash",value}),...round(5,{name:"Bash",value})]};
  const original=structuredClone(body);
  const turn=planToolTurn(body,lookups);
  const source=turn.replacements.get(body.messages[2]);
  const id=/^\[History result (H\d+-[a-f0-9]{8})\]\n/.exec(source)[1];
  assert.ok(source.endsWith(value));
  assert.ok(!turn.replacements.has(body.messages[4]));
  for(const i of [6,8]) assert.equal(turn.replacements.get(body.messages[i]),`[Same output as history result ${id} in this request, character for character.]`);
  assert.ok(!turn.replacements.has(body.messages.at(-1)));
  assert.equal(turn.stats.historyRefs,2);
  const saved=[...turn.replacements].reduce((n,[m,s])=>n+m.content.length-s.length,0);
  assert.equal(turn.stats.historySavedChars,saved);
  assert.equal(turn.stats.toolResultSavedChars,saved);
  assert.deepEqual(body,original);
  const fresh=body.messages.slice(7);
  const other=planToolTurn(body,lookups,{fresh});
  assert.doesNotMatch(buildNext(body,{fresh,turn:other}).text,/history result/i);
  assert.equal(planToolTurn(body,lookups,{compactToolResults:false}).replacements.size,0);
  assert.throws(()=>measure(body,1000),{code:"context_length_exceeded"});
});

test("history replay: overlapping Read ranges preserve changed lines, exact numbering, CRLF, tabs and Unicode", () => {
  const row=n=>`${n}\t${n%5?"😀 中文\tcontent "+n:""}\r`;
  const a=Array.from({length:120},(_,i)=>row(i+201));
  const b=Array.from({length:120},(_,i)=>row(i+241));
  b[39]="280\tchanged\t😀\r";
  b[40]=b[40].slice(0,-1);
  const one=a.join("\n"), two=[...b,"361"].join("\n");
  const body={messages:[user("read"),...round(1,{value:one}),...round(2,{value:two}),user("continue")]};
  const turn=planToolTurn(body,lookups);
  const source=turn.replacements.get(body.messages[2]), text=turn.replacements.get(body.messages[4]);
  const id=/^\[History result (H\d+-[a-f0-9]{8})\]/.exec(source)[1];
  assert.equal(turn.stats.historyRefs,2);
  assert.ok(text.includes(`[lines 241-279 identical to history result ${id}]`));
  assert.ok(text.includes(`[lines 282-320 identical to history result ${id}]`));
  assert.ok(text.includes("[lines 280-281]\nchanged\t😀\r\n😀 中文\tcontent 281\n"));
  const rows=text.split("\n").slice(1), restored=[];
  for(let i=0;i<rows.length;){
    const m=/^\[lines (\d+)-(\d+)( identical to history result H\d+-[0-9a-f]{8})?\]$/.exec(rows[i++]);
    if(!m){restored.push(rows[i-1]);continue;}
    for(let n=+m[1];n<=+m[2];n++)restored.push(m[3]?a[n-201]:`${n}\t${rows[i++]}`);
  }
  assert.equal(restored.join("\n"),two);
  assert.equal(turn.stats.toolResultSavedChars,one.length+two.length-source.length-text.length);
});

test("history replay: duplicate IDs, errors, media, fake labels and changed output never create references", () => {
  const text="unchanged".repeat(200);
  for(const mode of ["duplicate","error","marker","media","nontext","change","incomplete","repeat-result"]){
    const value=text+({marker:"[History result H1-aabbccdd]",media:"att-ffffffff.jpg"}[mode]??"");
    const a=round(1,{value}), b=round(mode==="duplicate"?1:2,{value});
    if(mode==="error") b[1].is_error=true;
    if(mode==="nontext") b[1].content=[{type:"text",text:value}];
    if(mode==="change") b[1].content+=" ";
    if(mode==="incomplete") a[0].tool_calls.push(...round(3)[0].tool_calls);
    const messages=[user("read"),...a,...b,user("continue")];
    if(mode==="repeat-result")messages.push({...a[1]});
    assert.equal(planToolTurn({messages},lookups).replacements.size,0,mode);
  }
});

test("history replay: latest user request and complete batch stay inline alongside a large intermediate result", () => {
  const messages=[user("current goal"),...round(1,{value:"big-output\n".repeat(7500)}),...round(2,{parallel:true,value:"latest result"})];
  const body={messages,tools:lookups}, turn=planToolTurn(body,lookups);
  for(const b of [build(body,{turn}),buildNext(body,{fresh:messages,turn})]){
    assert.equal(b.files.length,1);
    assert.match(b.files[0].text,/big-output/);
    assert.doesNotMatch(b.files[0].text,/current goal|latest result/);
    assert.match(b.text,/current goal[\s\S]+LATEST CLIENT TOOL BATCH[\s\S]+call 1 of 2[\s\S]+latest result[\s\S]+call 2 of 2/);
    assert.doesNotMatch(b.text,/big-output/);
    assert.ok(b.text.length<=INLINE_CHARS);
  }
});

test("tool results: opt-out restores both original outputs and the original object protocol", async (t) => {
  const s = await setup(t, [{answer:lookupBlock("a","b")},{answer:"ok"}],{compactToolResults:false,optimizeToolRounds:false});
  const messages = [user("inspect")], value="RAW-".repeat(300);
  const m = (await (await s.ask({tools:lookups,messages})).json()).choices[0].message;
  messages.push(m, returned(m,0,value), returned(m,1,value));
  await s.ask({tools:lookups,messages});
  for (const {input} of s.log()) assert.doesNotMatch(input,/lookups in|<tool_call>\[|Same output as/);
  assert.equal(s.log()[1].input.split(value).length,3);
  assert.equal(runsOf(s.dir)[1].toolResultChars,undefined);
});

test("loop detector needs complete consecutive batches with matching arguments and results", () => {
  const both = { parallel: true };
  const tools = [{ name: "Read" }, { name: "Bash" }];
  const count = (...messages) => repeatCount([user("start"), ...messages.flat()], tools, 4);
  assert.equal(count(round(1, both), round(2, both)), 2);
  assert.equal(count(round(1, both), round(2, both).slice(0, 2)), 0);
  assert.equal(count(round(1), round(2, { value: "changed" })), 1);
  assert.equal(count(round(1), round(2, { file: "changed.ts" })), 1);
  assert.equal(count(round(1), user("again"), round(2)), 1);
  assert.equal(count(round(1), bot("done"), round(2)), 1);
  assert.equal(count(round(1), round(2, { name: "Bash" })), 0);
  assert.equal(count(round(1), round(2), round(3), round(4), round(5)), 4);
  const mismatch = round(1, both);
  mismatch[1].tool_call_id = mismatch[2].tool_call_id;
  assert.equal(count(mismatch), 0);
  const bash = [1, 2, 3].flatMap((n) => round(n, { name: "Bash" }));
  assert.equal(repeatCount(bash, tools, 3, ["Bash"]), 3);
  assert.equal(repeatCount(bash, tools, 0, ["Bash"]), 0);
});

test("a stuck Read warns before a local pause; fresh instructions can resume the same thread", async (t) => {
  const tools = [{ name: "Read" }], messages = [user("inspect")];
  const call = '<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>';
  const s = await setup(t, [{ answer: call }]);
  for (let i = 0; i < 4; i++) {
    const r = await s.ask({ messages, tools });
    const reply = (await r.json()).choices[0].message;
    messages.push(reply, { role: "tool", tool_call_id: reply.tool_calls[0].id, content: "unchanged" });
    assert.equal(s.log()[i].input.includes("LOOP WARNING"), i >= 2);
  }
  for (const stream of [false, true]) {
    const blocked = await s.ask({ messages, tools, stream });
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).error.code, "tool_loop");
    assert.equal(s.log().length, 4);
    assert.equal(runsOf(s.dir).at(-1).delivery, "tool_loop");
  }
  messages.push(user("I changed it. Read again."));
  assert.equal((await s.ask({ messages, tools })).status, 200);
  assert.equal(resumedFrom(last(s.log)), "t3");
  assert.doesNotMatch(last(s.log).input, /LOOP WARNING/);
});

test("loop settings cover chosen tools and can disable the guard before model discovery", async (t) => {
  const messages = [user("run"), ...[1, 2, 3].flatMap((n) => round(n, { name: "Bash" }))];
  const tools = [{ name: "Bash" }];
  const s = await setup(t, [{ answer: "unused" }], { loopTools: ["Bash"], loopLimit: 3 });
  assert.equal((await (await s.ask({ messages, tools })).json()).error.code, "tool_loop");
  assert.equal(fs.existsSync(modelFile(s.dir)), false);
  for (const options of [{}, { loopTools: ["Bash"], loopLimit: 0 }]) {
    const ok = await setup(t, [{ answer: "done" }], options);
    assert.equal((await ok.ask({ messages, tools })).status, 200);
    assert.doesNotMatch(ok.log()[0].input, /LOOP WARNING/);
  }
});

test("20 turns reuse the same local attachment, invalidate changed files and keep session caches separate", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "中文 图片.png"), url = pathToFileURL(file).href;
  fs.writeFileSync(file, PNG);
  const original = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", function (p, ...args) {
    if (typeof p === "string" && path.resolve(p) === path.resolve(file)) reads++;
    return original.call(fs, p, ...args);
  });
  const sent = [], logs = [];
  const cli = { async run({ files, resume }) {
    sent.push({ names: files.map((f) => f.name), resume });
    return { answer: `A long enough answer for response ${sent.length}`, threadId: "mock" };
  } };
  const chat = createChat({ cli, models: async () => [{ id: "m", efforts: [] }], limitOf: () => 100000, onRun: (r) => logs.push(r) });
  const messages = [user([pic(url)])];
  for (let i = 0; i < 20; i++) {
    const answer = await chat({ model: "m", messages }, undefined, "private A");
    messages.push((await answer.json()).choices[0].message, user(`next ${i}`));
  }
  assert.equal(reads, 1);
  assert.equal(sent.filter((s) => s.names.length).length, 1);
  assert.equal(sent.filter((s) => s.resume === "mock").length, 19);
  assert.equal(logs.filter((r) => r.mediaHits === 1).length, 19);
  assert.ok(!JSON.stringify(logs).includes("private A"));
  const send = (scope) => chat({ model: "m", messages: [user([pic(url)])] }, undefined, scope);
  await send("private B");
  assert.equal(reads, 2);
  fs.writeFileSync(file, Buffer.concat([PNG.subarray(0, -1), Buffer.from([9])]));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  await send("private A");
  assert.equal(reads, 3);
  assert.notEqual(sent.at(-1).names[0], sent[0].names[0]);
  fs.unlinkSync(file);
  await send("private A");
  assert.deepEqual(sent.at(-1).names, []);
});

test("media cache enforces its byte budget, expiry, explicit clearing and disabled mode", async (t) => {
  const native = Date.now;
  t.after(() => { Date.now = native; });
  const options = { scope: "a", cache: createMediaCache(PNG.length), stats: { mediaHits: 0 } };
  const get = (n) => media([inline(Buffer.concat([PNG.subarray(0, -1), Buffer.from([n])]))], options);
  await get(1); await get(1);
  assert.equal(options.stats.mediaHits, 1);
  await get(2); await get(1);
  assert.equal(options.stats.mediaHits, 1);
  Date.now = () => native() + 301000;
  await get(1);
  options.cache.clear();
  await get(1);
  options.cache = createMediaCache(0);
  await get(1); await get(1);
  assert.equal(options.stats.mediaHits, 1);
});

test("media downloads recheck addresses on transient failure and never cache remote responses", async (t) => {
  const { hits, url } = await site(t, (q, s) => {
    if (q.url === "/reset" && hits.length === 1) return q.socket.destroy();
    if (q.url === "/denied") return s.writeHead(403).end();
    if (q.url === "/limited") return s.writeHead(429).end();
    s.end(PNG);
  });
  let checks = 0;
  const opts = { allow: async () => { checks++; return ["127.0.0.1"]; }, scope: "s",
    stats: { mediaRetries: 0 }, cache: createMediaCache() };
  const get = (route) => media([pic(url + route)], opts);
  assert.equal((await get("/reset")).media.length, 1);
  assert.equal(checks, 2);
  assert.equal(opts.stats.mediaRetries, 1);
  await get("/reset");
  for (const route of ["/denied", "/limited"]) assert.equal((await get(route)).media.length, 0);
  assert.deepEqual(hits, ["/reset", "/reset", "/reset", "/denied", "/limited"]);
  opts.allow = async () => {
    if (++checks === 6) throw Object.assign(Error(), { code: "EAI_AGAIN" });
    return null;
  };
  assert.match(tags(await get("/never"))[0], /private_address/);
  assert.equal(checks, 7);
  assert.equal(hits.length, 5);
});

test("a stalled media DNS check detaches on cancellation without starting curl", async (t) => {
  const { hits, url } = await site(t, (q, s) => s.end(PNG));
  const c = new AbortController();
  const pending = media([pic(url)], { signal: c.signal, allow: () => new Promise(() => {}) });
  c.abort();
  assert.notEqual(await within(1000, pending.catch(() => "cancelled")), "hung");
  assert.deepEqual(hits, []);
});

function breakLookup(dir, code, permanent = false) {
  const bin = path.join(dir, "fake.mjs");
  fs.writeFileSync(bin, FAKE.replace('if (args[1] === "models") {', `if (args[1] === "models") {
    const count = dir + "/lookups";
    fs.appendFileSync(count, "x");
    if (${permanent} || fs.statSync(count).size === 1) {
      say({ error: { code: ${JSON.stringify(code)} } });
      process.exit(1);
    }`));
  return () => fs.readFileSync(path.join(dir, "lookups"), "utf8").length;
}

test("one shared catalog retry for a temporary network failure, never for authentication or rate limits", async (t) => {
  const s = await setup(t, [{ answer: "ok" }]);
  const counter = breakLookup(s.dir, "network_error");
  const [a, b] = await Promise.all([listDefault(s.p), listDefault(s.p)]);
  assert.ok(a.m1 && b.m1);
  assert.equal(counter(), 2);
  for (const [code, tries] of [["service_unavailable", 2], ["credentials_rejected", 1], ["rate_limited", 1], ["credits_exhausted", 1]]) {
    const failing = await setup(t, [{ answer: "unused" }]);
    const calls = breakLookup(failing.dir, code, true);
    await assert.rejects(listDefault(failing.p), { code });
    assert.equal(calls(), tries);
    assert.equal(failing.log().length, 0);
  }
});

test("an interrupted model turn is never retried, even with a shared read-only retry policy", async (t) => {
  for (const code of ["network_error", "service_unavailable", "connection_error"]) {
    const s = await setup(t, [{ error: code }, { answer: "never" }]);
    const response = await s.ask({ tools: [SHELL] });
    assert.equal((await response.json()).error.code, code);
    assert.equal(s.log().length, 1);
  }
});

test("failed remote stop suppresses automatic correction and cannot retry the stop", async (t) => {
  const s = await setup(t, [{ events: [step("ignored")], hang: true }, { answer: "never" }], strictCloud);
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), FAKE
    .replace('say({ type: "turn.cancelled" });', "")
    .replace('say({ credits: fs.existsSync(dir + "/paid") ? 2 : 0 });', 'say({ error: {code: "network_error"} });'));
  const r = await s.ask({ tools: [SHELL] });
  assert.equal((await r.json()).error.code, "stop_unconfirmed");
  assert.equal(s.log().length, 1);
  assert.equal(runsOf(s.dir)[0].remoteStop, "unconfirmed");
  assert.equal(fs.readFileSync(path.join(s.dir, "session.log"), "utf8").trim().split("\n").length, 1);
});

test("unloading during read-only backoff cancels the pending retry", async (t) => {
  const s = await setup(t, [{ answer: "unused" }]);
  const count = breakLookup(s.dir, "network_error");
  const pending = listDefault(s.p).catch((e) => e);
  await waitForRun(() => fs.existsSync(path.join(s.dir, "lookups")) ? [true] : []);
  await s.p.dispose();
  assert.ok((await pending) instanceof Error);
  assert.equal(count(), 1);
});

test("diagnostics distinguish early progress, validated tools, visible text and corrections", async (t) => {
  const s = await setup(t, [
    { grow: ["<tool_call>"], answer: "<tool_call>bad" }, { answer: CALL },
    { grow: ["visible-secret"], answer: "visible-secret done" },
  ]);
  const first = await events(await s.ask({ tools: [SHELL], stream: true }));
  assert.equal(first.at(-1).choices[0].finish_reason, "tool_calls");
  await events(await s.ask({ stream: true }));
  const entries = runsOf(s.dir), [retry, tool, text] = entries;
  assert.deepEqual(entries.map((r) => r.attempt), [1, 2, 1]);
  assert.equal(retry.delivery, "retry");
  assert.equal(tool.toolCount, 1);
  assert.equal(tool.firstVisibleMs, undefined);
  assert.ok(tool.toolReadyMs >= tool.prepareMs && tool.totalMs >= tool.toolReadyMs);
  assert.ok(text.totalMs >= text.firstVisibleMs && text.firstVisibleMs >= text.prepareMs);
  assert.equal(text.toolReadyMs, undefined);
  assert.doesNotMatch(JSON.stringify(entries), /visible-secret|uname|hostname|fake\.mjs/);
});

test("incremental history stays exact across in-place edits, swapped results and length limits", () => {
  const store = createSessions(), stats = { historyHits: 0 };
  const body = { messages: [{ role: "system", content: "rules" }, user("start"), ...round(1, { parallel: true }), user("now")] };
  const check = () => {
    const now = store.snapshot("m", body, [], "s", stats);
    const cached = measure(body, Infinity, [], now), cold = measure(body, Infinity);
    assert.deepEqual(cached.content, cold.content);
    assert.equal(cached.chars, cold.content.reduce((n, section) => n + section.text.length, 0));
    assert.throws(() => measure(body, cached.chars - 1, [], now), { code: "context_length_exceeded" });
    store.put("m", body, null, "thread", [], { now, scope: "s" });
  };
  check(); check();
  assert.equal(stats.historyHits, 5);
  body.messages[2].tool_calls[0].function.arguments = '{"file_path":"other.ts"}';
  body.messages[3].name = "renamed-longer-than-Read";
  body.messages[4].content = " changed text  ";
  check();
  body.messages[2].tool_calls.reverse();
  body.messages[3].content = "another change";
  check();
  const other = { historyHits: 0 };
  store.snapshot("m", body, [], "other", other);
  assert.equal(other.historyHits, 0);
});

test("shared disk prefixes survive reload and invalid references cannot claim another session", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpc-prefix-")), storeFile = path.join(dir, "store");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = createSessions({ storeFile });
  const body = { messages: Array.from({ length: 35 }, (_, i) => user(`line ${i}`)) };
  for (const scope of ["A", "B", "A", "B"]) {
    const now = s.snapshot("m", body, [], scope);
    s.put("m", body, bot(LONG), scope, [], { now, scope });
    if (scope === "B") body.messages.push(user("new"));
  }
  const cache = JSON.parse(inflateSync(fs.readFileSync(storeFile)));
  assert.equal(cache.version, 4);
  assert.equal(cache.sessions[2].shared, 35);
  cache.sessions[2].base = 1;
  fs.writeFileSync(storeFile, deflateSync(JSON.stringify(cache)));
  const reopened = createSessions({ storeFile });
  const next = { messages: [...body.messages.slice(0, -1), bot(LONG), user("go")] };
  assert.equal(reopened.take("m", next, "A").session, undefined);
  assert.equal(reopened.take("m", next, "B").session.threadId, "B");
});

// Profile-aware fixture: each home has its own catalog, script, log and billing.
const PROFILES = FAKE
  .replace("const dir = path.dirname(process.argv[1])", "const root = path.dirname(process.argv[1]), dir = process.env.PPLX_HOME")
  .replace('if (args[1] === "models")', `
if (args[0] === "login") {
  fs.writeFileSync(root + "/login.json", JSON.stringify({ dir, args, disabled: process.env.PERPLEXITY_CLI_DISABLE }));
  console.log("private-login-url-and-secret");
  if (fs.existsSync(root + "/login-fail")) process.exit(1);
  if (fs.existsSync(root + "/login-hold")) await new Promise(() => setInterval(() => {}, 1000));
  fs.writeFileSync(dir + "/email", "browser@example.invalid");
  process.exit();
}
if (args[1] === "models" && fs.existsSync(dir + "/offline")) {
  say({ error: { code: "offline" } }); process.exit(1);
}
if (args[1] === "models" && fs.existsSync(dir + "/extra")) {
  say({ models: [{ model: "m1", efforts: ["low"] }, { model: "extra", efforts: [] }] }); process.exit();
}
if (args[1] === "models")`)
  .replace('email: "a@b.c"', 'email: fs.existsSync(dir + "/email") ? fs.readFileSync(dir + "/email", "utf8") : "a@b.c"')
  .replace('thread_id: "t" + n', 'thread_id: (fs.existsSync(dir + "/extra") ? "b" : "t") + n');

async function twoProfiles(t, options = {}, script = [{ answer: R1 }]) {
  const s = await setup(t, script, options);
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), PROFILES);
  const home = path.join(s.dir, "工作 资料");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "email"), "other@example.invalid");
  fs.writeFileSync(path.join(home, "extra"), "");
  fs.writeFileSync(path.join(home, "script.json"), JSON.stringify([{ answer: R1 }]));
  const authorize = async (method, inputs, account, signal) =>
    (await s.p.auth.methods[method].authorize(inputs, { account })).callback(undefined, { signal });
  const imported = await authorize(2, { home: `"${home}"` });
  assert.equal(imported.type, "success", imported.error);
  const b = { ...imported, type: "oauth" };
  const send = async (auth, body = {}, signal, headers) => {
    const loader = await s.p.auth.loader(async () => auth);
    return loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST", signal, headers,
      body: JSON.stringify({ model: "m1", messages: [user("hi")], ...body }) });
  };
  const bLog = () => fs.existsSync(path.join(home, "log.jsonl"))
    ? fs.readFileSync(path.join(home, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { ...s, home, b, authorize, send, bLog };
}

test("profiles: browser login creates a private home; reauthentication checks the intended account", async (t) => {
  const { p, dir, b, home, authorize } = await twoProfiles(t);
  assert.equal(p.auth.single, false);
  assert.equal(b.profileHome, fs.realpathSync.native(home));
  assert.equal(b.accountId, "other@example.invalid");
  assert.equal((await authorize(2, { home }, legacyAuth)).type, "failed");
  assert.equal((await authorize(0, {}, b)).type, "failed");
  assert.equal((await authorize(2, { home }, b)).type, "success");
  assert.equal(p.auth.same(b, { ...b, accountId: b.accountId.toUpperCase() }), true);
  assert.equal(p.auth.same(b, legacyAuth), false);
  const login = await authorize(1);
  assert.equal(login.accountId, "browser@example.invalid");
  assert.equal(login.access + login.refresh, "");
  assert.doesNotMatch(JSON.stringify(login), /secret/);
  const run = JSON.parse(fs.readFileSync(path.join(dir, "login.json")));
  assert.deepEqual(run.args, ["login", "--account-only", "--browser"]);
  assert.doesNotMatch(run.disabled, /browser/);
  assert.equal(run.dir, login.profileHome);
  assert.equal(path.dirname(run.dir), fs.realpathSync.native(fakeOptions(dir).profilesDir));
  assert.equal((await authorize(1, {}, b)).type, "failed");
  assert.deepEqual(fs.readdirSync(fakeOptions(dir).profilesDir), [path.basename(run.dir)]);
  assert.equal((await authorize(0)).accountId, "a@b.c");
});

test("profiles: failed, cancelled and unloaded browser logins remove only their new folders", async (t) => {
  for (const action of ["fail", "abort", "unload"]) {
    const { dir, home, p, authorize } = await twoProfiles(t);
    fs.writeFileSync(path.join(dir, action === "fail" ? "login-fail" : "login-hold"), "");
    const c = new AbortController(), waiting = authorize(1, {}, undefined, c.signal);
    await waitForRun(() => fs.existsSync(path.join(dir, "login.json")) ? [true] : []);
    if (action === "abort") c.abort();
    if (action === "unload") await p.dispose();
    const result = await waiting;
    assert.equal(result.type, "failed");
    assert.doesNotMatch(JSON.stringify(result), /private-login/);
    assert.deepEqual(fs.readdirSync(fakeOptions(dir).profilesDir), []);
    assert.ok(fs.existsSync(path.join(home, "email")));
  }
});

test("profiles: invalid imports, missing homes or identities never fall through to the default", async (t) => {
  const { p, dir, b, home, authorize, log, send } = await twoProfiles(t);
  for (const value of ["", undefined, "relative", path.join(dir, "fake.mjs"), path.join(dir, "absent"), "\\\\server\\dir"]) {
    assert.ok(p.auth.methods[2].prompts[0].validate(value));
    assert.equal((await authorize(2, { home: value })).type, "failed");
    assert.equal((await send({ ...b, profileHome: value })).status, 401);
  }
  assert.deepEqual(await p.provider.models(), {});
  assert.equal((await send({ ...legacyAuth, accountId: "" })).status, 401);
  fs.rmSync(home, { recursive: true });
  assert.equal((await send(b)).status, 401);
  assert.equal((await p.auth.usage(async () => b)).signIn, "expired");
  assert.equal(log().length, 0);
});

test("profiles: cached models, efforts and refresh failures stay with the selected account", async (t) => {
  const { p, dir, b, home, send } = await twoProfiles(t);
  const [aList, bList] = await Promise.all([listDefault(p), p.provider.models({}, { auth: b })]);
  assert.deepEqual(Object.keys(aList), ["m1"]);
  assert.deepEqual(Object.keys(aList.m1.variants), ["low", "medium"]);
  assert.deepEqual(Object.keys(bList), ["m1", "extra"]);
  assert.deepEqual(Object.keys(bList.m1.variants), ["low"]);
  assert.equal((await send(legacyAuth, { model: "extra" })).status, 404);
  assert.equal((await send(b, { model: "extra" })).status, 200);
  fs.writeFileSync(path.join(home, "offline"), "");
  fs.writeFileSync(path.join(dir, "offline"), "");
  await p.dispose();
  const reload = await plugin({}, fakeOptions(dir));
  try {
    const a = await listDefault(reload), other = await reload.provider.models({}, { auth: b });
    assert.ok(a[Symbol.for("magpie.fellBack")] && other[Symbol.for("magpie.fellBack")]);
    assert.deepEqual(Object.keys(a), ["m1"]);
    assert.deepEqual(Object.keys(other), ["m1", "extra"]);
    fs.writeFileSync(path.join(home, "email"), "different@example.invalid");
    await assert.rejects(reload.provider.models({}, { auth: b, refresh: true }), { signIn: "expired", code: "profile_mismatch" });
  } finally { await reload.dispose(); }
});

test("profiles: the same chat on two accounts resumes only its own thread, including after reload", async (t) => {
  const s = await twoProfiles(t);
  const first = { messages: [user([inline(PNG), { type: "text", text: "hi" }])] };
  await Promise.all([s.ask(first), s.send(s.b, first)]);
  assert.deepEqual(runsOf(s.dir).map((r) => r.mediaHits), [0, 0]);
  assert.equal(fs.readdirSync(s.dir).filter((f) => f.startsWith("sessions.store")).length, 2);
  await s.p.dispose();
  const p = await plugin({}, fakeOptions(s.dir));
  try {
    let current = s.b;
    const loader = await p.auth.loader(async () => current);
    for (current of [s.b, legacyAuth]) {
      const response = await loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST",
        body: JSON.stringify({ model: "m1", messages: [...first.messages, bot(R1), user("go")] }) });
      assert.equal(response.status, 200);
    }
    assert.deepEqual(s.log().map(resumedFrom), [null, "t0"]);
    assert.deepEqual(s.bLog().map(resumedFrom), [null, "b0"]);
    assert.doesNotMatch(JSON.stringify(runsOf(s.dir)), /@|工作 资料/);
  } finally { await p.dispose(); }
});

test("profiles: A to B rebuild uses only the client request; returning after reload verifies A, sends the missing batch and new media", async (t) => {
  const s=await twoProfiles(t,{},[{answer:lookupBlock("one","two")},{answer:lookupBlock("three")},{answer:"done"}]);
  const headers={"x-magpie-session":"same-client"};
  const value=Array.from({length:650},(_,i)=>`file list from original account ${i}`).join("\n");
  const messages=[user([inline(PNG),{type:"text",text:"A-original"}]),
    ...round(1,{value,name:"Bash"}),...round(2,{value,name:"Bash"}),user("start")];
  const body={messages,tools:lookups};
  const a=(await (await s.ask(body,undefined,headers)).json()).choices[0].message;
  assert.equal(a.tool_calls.length,2);
  messages.push(a,returned(a,1,"second result"),returned(a,0,"external-work\n".repeat(8500)),
    user([inline(Buffer.concat([PNG,Buffer.from("new")])),{type:"text",text:"B turn"}]));
  const b=(await (await s.send(s.b,body,undefined,headers)).json()).choices[0].message;
  const [rebuilt]=s.bLog();
  assert.equal(resumedFrom(rebuilt),null);
  assert.equal(rebuilt.files.length,3);
  assert.ok(rebuilt.input.includes("B turn"));
  assert.ok(/A-original[\s\S]+History result H\d+-[\da-f]{8}[\s\S]+Same output as history result/.test(rebuilt.files[0][1]));
  assert.doesNotMatch(rebuilt.input,/immediately preceding/);
  assert.ok(!fs.existsSync(path.join(s.home,"session.log")));
  messages.push(b,user("return to A"));
  await s.p.dispose();
  recoveryCli(s.dir,{status:"completed"});
  const reload=await plugin({},fakeOptions(s.dir));
  t.after(()=>reload.dispose());
  const loader=await reload.auth.loader(s.auth);
  const send=async()=> (await (await loader.fetch("https://x.invalid/v1/chat/completions",{
    method:"POST",headers,body:JSON.stringify({...body,model:"m1"})})).json()).choices[0].message;
  const next=await send();
  assert.equal(next.tool_calls[0].function.name,"Read");
  messages.push(next,returned(next,0,"client confirmed"));
  assert.equal((await send()).content,"done");
  const [first,back,final]=s.log();
  assert.deepEqual(s.log().map(resumedFrom),[null,"t0","t0"]);
  assert.equal(first.files.length,1);
  assert.equal(back.files.length,2);
  assert.notEqual(first.files[0][0],back.files[1][0]);
  assert.equal(back.files[1][0],rebuilt.files[2][0]);
  const delta=back.input+back.files[0][1];
  assert.ok(["return to A",b.content,"second result","external-work"].every(t=>delta.includes(t)));
  assert.ok(!/A-original|file list from original|History result|immediately preceding/.test(delta));
  assert.ok(final.input.includes("client confirmed") && !final.files.length);
  assert.equal(fs.readFileSync(path.join(s.dir,"session.log"),"utf8").trim(),"computer session show t0 --json");
  const runs=runsOf(s.dir);
  assert.equal(runs[1].historyRefs,1);
  assert.equal(runs[2].resumeCheck,"catchup");
  assert.doesNotMatch(JSON.stringify(runs),/file list from original|A-original|external-work|@example|same-client/);
});

test("profiles: an account changed during queueing cannot receive the prompt or return another user's usage", async (t) => {
  const s = await twoProfiles(t, { maxConcurrent: 1 }, [{ hold: true, answer: "ok" }]);
  await s.p.provider.models({}, { auth: s.b });
  const active = s.ask({});
  await waitForRun(s.log);
  const waiting = s.send(s.b, { messages: [user("private")] });
  await new Promise((r) => setTimeout(r, 50));
  fs.writeFileSync(path.join(s.home, "email"), "switched@example.invalid");
  fs.writeFileSync(path.join(s.dir, "continue"), "");
  assert.equal((await active).status, 200);
  const response = await waiting;
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, "profile_mismatch");
  const usage = await s.p.auth.usage(async () => s.b);
  assert.equal(usage.signIn, "expired");
  assert.doesNotMatch(JSON.stringify(usage), /switched|private/);
  assert.equal(s.bLog().length, 0);
  assert.equal(s.log().length, 1);
});

test("profiles: global capacity, per-account cooldown, credit holds and re-login do not interfere", async (t) => {
  const s = await twoProfiles(t, { maxConcurrent: 1, maxQueued: 0 }, [{ hold: true, answer: "ok" }]);
  const active = s.ask({});
  await waitForRun(s.log);
  const full = await s.send(s.b);
  assert.equal((await full.json()).error.code, "busy");
  fs.writeFileSync(path.join(s.dir, "continue"), "");
  assert.equal((await active).status, 200);
  assert.equal((await s.send(s.b)).status, 200);
  for (const [error, status] of [["rate_limited", 429], ["credentials_rejected", 401], ["credits_exhausted", 402]]) {
    const u = await twoProfiles(t, {}, [{ error }, { answer: "ok" }]);
    assert.equal((await u.ask({})).status, status);
    assert.equal((await u.authorize(2, { home: u.home })).type, "success");
    assert.equal((await u.send(u.b)).status, 200);
    assert.equal((await u.ask({})).status, status);
    assert.equal(u.log().length, 1);
  }
  const paid = await twoProfiles(t, { stopOnCredits: true });
  fs.writeFileSync(path.join(paid.dir, "paid"), "");
  assert.equal((await paid.ask({})).status, 200);
  assert.equal((await paid.ask({})).status, 402);
  assert.equal((await paid.send(paid.b)).status, 200);
  assert.equal((await paid.authorize(0)).type, "success");
  assert.equal((await paid.ask({})).status, 402);
});

test("profiles: a long credit check allows another account to run; disposal drains both queues", async (t) => {
  const s = await twoProfiles(t, { stopOnCredits: true, chargeCheckMs: 60_000, maxConcurrent: 2 });
  assert.equal((await s.ask({})).status, 200);
  const pending = s.ask({});
  const other = await s.send(s.b, {}, AbortSignal.timeout(5000));
  assert.equal(other.status, 200);
  const last = s.send(s.b);
  await new Promise((r) => setImmediate(r));
  await s.p.dispose();
  assert.deepEqual((await Promise.all([pending, last])).map((r) => r.status), [503, 503]);
  assert.equal(s.log().length, 1);
  assert.equal(s.bLog().length, 1);
});

test("profiles: informational quota mode and missing usage never supply false routing data", async (t) => {
  const s = await twoProfiles(t, { routeByUsage: false });
  const usage = () => s.p.auth.usage(async () => s.b);
  const known = await usage();
  assert.ok(known.windows.every((w) => w.aside));
  assert.equal(known.windows[1].used, 100);
  fs.writeFileSync(path.join(s.dir, "fake.mjs"), PROFILES.replace("percent_used: 100", "percent_used: null"));
  const missing = await usage();
  assert.equal(missing.windows.length, 1);
  assert.equal(missing.windows[0].used, undefined);
});

test("profiles: recheck before correction and billing; neither operation follows a changed email", async (t) => {
  for (const billing of [false, true]) {
    const s = await twoProfiles(t, { stopOnCredits: billing }, [{ answer: billing ? R1 : "<tool_call>bad", hold: true }]);
    const first = s.ask({ tools: [SHELL] });
    await waitForRun(s.log);
    fs.writeFileSync(path.join(s.dir, "email"), "switched@example.invalid");
    fs.writeFileSync(path.join(s.dir, "continue"), "");
    const res = await first;
    if (billing) {
      assert.equal(res.status, 200);
      assert.equal((await (await s.ask({})).json()).error.code, "credits_unverified");
      assert.equal(fs.existsSync(path.join(s.dir, "session.log")), false);
    } else {
      assert.equal((await res.json()).error.code, "profile_mismatch");
    }
    assert.equal(s.log().length, 1);
    assert.ok(runsOf(s.dir)[0].accountCheckMs >= 0);
  }
});

// Deliberately unrelated IDs: no guessed "_fast" suffix can pass these tests.
const speeds = [{ label: "Normal", model: "m1" }, { label: "Fast", model: "quick-v2" }, { label: "Ultrafast", model: "burst.1" }];
const speedFixture = (dir, rows = speeds, src = FAKE) => fs.writeFileSync(path.join(dir, "fake.mjs"),
  src.replace('label: "M1"', `label: "M1", speeds: ${JSON.stringify(rows)}`));
const argOf = (run, name) => run.args.includes(name) ? run.args[run.args.indexOf(name) + 1] : null;
const targetOf = (run) => argOf(run, "--model");

test("speed: advertise native Magpie tiers independently of effort, keeping the base catalog by default", async (t) => {
  const { p, dir, auth } = await setup(t, []);
  speedFixture(dir);
  const catalog = await listDefault(p);
  assert.deepEqual(Object.keys(catalog), ["m1"]);
  assert.deepEqual(Object.keys(catalog.m1.variants), ["low", "medium"]);
  assert.equal(catalog.m1.fast, true);
  assert.deepEqual(catalog.m1.serviceTiers, ["priority", "ultrafast"]);
  const loader = await p.auth.loader(auth);
  const api = await (await loader.fetch("https://x.invalid/v1/models")).json();
  assert.deepEqual(api.data[0].service_tiers, catalog.m1.serviceTiers);
  assert.doesNotMatch(fs.readFileSync(modelFile(dir), "utf8"), /quick-v2|burst\.1/);
  speedFixture(dir, []);
  const refreshed = await listDefault(p, true);
  assert.equal(refreshed.m1.fast, false);
  assert.deepEqual(refreshed.m1.serviceTiers, []);
});

test("speed: ignore malformed, duplicate, ambiguous and cross-model speed mappings", () => {
  const fast = (model) => ({ label: "Fast", model });
  for (const rows of [undefined, {}, [null, {}], [fast("--device")], [fast("m1")], [fast("m2")],
    [fast("bad/path")], [fast("a"), fast("b")], [fast("x"), { model: "x", label: "Ultrafast" }],
    [{ label: "Unknown", model: "x" }], [fast("shared")]]) {
    const [model] = readCatalog([{ model: "m1", speeds: rows }, { model: "m2", speeds: [fast("shared")] }], true);
    assert.deepEqual(model.targets, {});
  }
  assert.deepEqual(readCatalog([{ model: "single", speeds: [{ label: " FAST ", model: "quick" }] }])[0].targets, { priority: "quick" });
});

test("speed: normal default, priority and Claude speed map to CLI IDs while the public model stays unchanged", async (t) => {
  const s = await setup(t, [{ answer: "ok" }]);
  speedFixture(s.dir);
  for (const opts of [{}, { service_tier: "auto" }, { service_tier: "standard_only" },
    { speed: "fast", reasoning_effort: "low" }, { service_tier: "priority", reasoning: { effort: "medium" } }]) {
    const res = await s.ask({ model: "perplexity-cli/m1", ...opts });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).model, "m1");
  }
  const stream = await events(await s.ask({ stream: true, service_tier: "ultrafast", reasoning_effort: "low" }));
  assert.ok(stream.length && stream.every((e) => e.model === "m1"));
  assert.deepEqual(s.log().map(targetOf), ["m1", "m1", "m1", "quick-v2", "quick-v2", "burst.1"]);
  assert.deepEqual(s.log().map((r) => argOf(r, "--effort")), ["medium", "medium", "medium", "low", "medium", "low"]);
  assert.deepEqual(runsOf(s.dir).map((r) => r.serviceTier), ["default", "default", "default", "priority", "priority", "ultrafast"]);
});

test("speed: unsupported, conflicting or unrecognized requests never send a model turn", async (t) => {
  const s = await setup(t, [{ answer: "unused" }]);
  speedFixture(s.dir, speeds.slice(0, 2));
  for (const options of [{ service_tier: "gold" }, { speed: 1 }, { speed: "fast", service_tier: "default" },
    { speed: "fast", service_tier: "ultrafast" }, { service_tier: "ultrafast" }]) {
    const res = await s.ask({ stream: true, ...options });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.code, /^(invalid|unsupported)_service_tier$/);
  }
  assert.equal((await s.ask({ model: "m1_fast" })).status, 404);
  assert.equal((await s.ask({ model: "quick-v2" })).status, 404);
  assert.equal(s.log().length, 0);
});

test("speed: optional named models work without a tier field and do not advertise nested upgrades", async (t) => {
  const s = await setup(t, [{ answer: "yes" }], { showSpeedModels: true });
  speedFixture(s.dir);
  const list = await listDefault(s.p);
  assert.deepEqual(Object.values(list).map((m) => m.name), ["M1", "M1 · Fast", "M1 · Ultrafast"]);
  assert.deepEqual(list["quick-v2"].serviceTiers, []);
  assert.deepEqual(list["burst.1"].variants, list.m1.variants);
  const res = await s.ask({ model: "quick-v2", reasoning_effort: "low" });
  assert.equal((await res.json()).model, "quick-v2");
  assert.equal((await s.ask({ model: "burst.1", service_tier: "priority" })).status, 400);
  assert.equal((await s.ask({ model: "burst.1" })).status, 200);
  assert.deepEqual(s.log().map(targetOf), ["quick-v2", "burst.1"]);
});

test("speed: same tier resumes after reload; normal, fast, ultrafast and remapped targets cannot cross", async (t) => {
  const s = await setup(t, [{ answer: R1 }]);
  speedFixture(s.dir);
  const messages = [user("one")];
  await s.ask({ messages, speed: "fast" });
  await s.p.dispose();
  const p = await plugin({}, fakeOptions(s.dir));
  try {
    const loader = await p.auth.loader(s.auth);
    const next = async (params) => {
      messages.push(bot(R1), user(`Q${messages.length}`));
      const res = await loader.fetch("https://x.invalid/v1/chat/completions", { method: "POST",
        body: JSON.stringify({ model: "m1", messages, ...params }) });
      assert.equal(res.status, 200);
    };
    await next({ service_tier: "priority" });
    speedFixture(s.dir, [speeds[0], { label: "Fast", model: "changed" }, speeds[2]]);
    await listDefault(p, true);
    await next({ speed: "fast" });
    await next({ service_tier: "ultrafast" });
    await next({});
    await next({ speed: "normal" });
    assert.deepEqual(s.log().map(targetOf), ["quick-v2", null, "changed", "burst.1", "m1", null]);
    assert.deepEqual(s.log().map(resumedFrom), [null, "t0", null, null, null, "t4"]);
  } finally { await p.dispose(); }
});

test("speed: an automatic correction keeps the exact requested speed and tool protocol", async (t) => {
  const s = await setup(t, [{ answer: "<tool_call>bad" }, { answer: CALL }]);
  speedFixture(s.dir);
  const res = await s.ask({ tools: [SHELL], service_tier: "priority", speed: "fast" });
  assert.equal((await res.json()).choices[0].finish_reason, "tool_calls");
  assert.deepEqual(s.log().map(targetOf), ["quick-v2", null]);
  assert.equal(resumedFrom(s.log()[1]), "t0");
  assert.ok(runsOf(s.dir).every((r) => r.serviceTier === "priority"));
});

test("speed: profile B cannot use A's speed targets; offline fallback cannot authorize a higher charge", async (t) => {
  const s = await twoProfiles(t, { showSpeedModels: true });
  speedFixture(s.dir, speeds, PROFILES);
  const a = await listDefault(s.p), b = await s.p.provider.models({}, { auth: s.b });
  assert.ok(a.m1.fast && !b.m1.fast);
  assert.equal((await s.send(s.b, { speed: "fast" })).status, 400);
  assert.equal((await s.send(s.b, { model: "quick-v2" })).status, 404);
  assert.equal(s.bLog().length, 0);
  fs.writeFileSync(path.join(s.dir, "offline"), "");
  const offline = await listDefault(s.p, true);
  assert.ok(offline[Symbol.for("magpie.fellBack")]);
  assert.deepEqual(Object.keys(offline), ["m1"]);
  assert.equal(offline.m1.fast, false);
  assert.equal((await s.ask({ speed: "fast" })).status, 400);
  assert.equal(s.log().length, 0);
  assert.equal((await s.ask({})).status, 200);
  assert.equal(targetOf(s.log()[0]), "m1");
});

test("speed: a removed entitlement cancels a queued upgrade without replaying at another speed", async (t) => {
  const s = await setup(t, [{ hold: true, answer: "ok" }], { maxConcurrent: 1 });
  speedFixture(s.dir);
  const active = s.ask({});
  await waitForRun(s.log);
  const waiting = s.ask({ service_tier: "ultrafast" });
  await new Promise((r) => setImmediate(r));
  speedFixture(s.dir, []);
  await listDefault(s.p, true);
  fs.writeFileSync(path.join(s.dir, "continue"), "");
  assert.equal((await active).status, 200);
  assert.equal((await (await waiting).json()).error.code, "unsupported_service_tier");
  assert.deepEqual(s.log().map(targetOf), ["m1"]);
});
