// Offline integration check against an installed Magpie host. All writable paths
// are temporary, and the only CLI the plugin may run is this test's fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const [bun, host, folder = "."] = process.argv.slice(2);
assert.ok(bun && host && fs.existsSync(bun) && fs.existsSync(host),
  "Usage: node scripts/host-check.mjs <magpie-bun> <host.js> [plugin directory]");
const target = path.resolve(folder);
assert.equal(JSON.parse(fs.readFileSync(path.join(target, "package.json"))).name, "magpie-perplexity-cli-plus");
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mpc 宿主-")));
const fake = path.join(dir, "fixture.mjs");
const provider = "perplexity-cli", model = "fixture";
const file = "D:\\中文 项目\\notes.ts";
const imported = path.join(dir, "工作 账号");
fs.mkdirSync(imported);
const options = { bin: process.execPath, binArgs: [fake], pplxHome: dir,
  profilesDir: path.join(dir, "profiles"),
  modelCache: path.join(dir, "models.json"), sessionStore: path.join(dir, "sessions.store"),
  runLog: path.join(dir, "runs.jsonl"), loopLimit: 3 };

fs.writeFileSync(fake, `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2), emit = (o) => console.log(JSON.stringify(o));
const home = process.env.PPLX_HOME;
const id = home === ${JSON.stringify(dir)} ? "a" : home === ${JSON.stringify(imported)} ? "b" :
  path.dirname(home) === ${JSON.stringify(options.profilesDir)} ? "c" : "";
if (!id) process.exit(5);
if (args[0] === "login") {
  if (id !== "c" || args.join(" ") !== "login --account-only --browser") process.exit(6);
  fs.writeFileSync(path.join(home, "approved"), "yes");
  console.log("private-login-output");
} else if (args[1] === "models") emit({ models: [{ model: "fixture", label: "Fixture", efforts: ["low", "high", "xhigh", "max"],
    speeds: id === "a" ? [{ label: "Fast", model: "accelerated" }, { label: "Ultrafast", model: "burst" }] : [] },
  ...(id === "a" ? [] : [{ model: "only-" + id, efforts: [] }])] });
else if (args[0] === "account") emit({ signed_in: id !== "c" || fs.existsSync(path.join(home, "approved")), email: id + "@example.invalid" });
else if (args[1] === "usage") emit({ balance: { credits: 0 }, included: { kind: "weekly", percent_used: { a: 10, b: 65, c: 85 }[id] } });
else if (args[1] === "exec") {
  const input = fs.readFileSync(0, "utf8"), next = args.includes("--resume");
  if (next && (!input.includes("READ_OK") || !input.includes("[Read: consecutive") || !input.includes("1 lookup in 1 batch"))) process.exit(2);
  if (!input.includes("<tool_call>[")) process.exit(9);
  if (input.includes("host-private-session")) process.exit(4);
  if (next && args[args.indexOf("--resume") + 1] !== "thread-" + id) process.exit(7);
  const deep = ["xhigh", "max"].includes(args[args.indexOf("--effort") + 1]);
  if (!next && args.includes("--timeout") === deep) process.exit(8);
  emit({ type: "session.started", thread_id: "thread-" + id, target: next ? null : "cloud", resumed: next });
  const block = (...calls) => "<tool_call>" + JSON.stringify(calls.map(args=>({ name: "Read", arguments: args }))) + "</tool_call>";
  const file_path = ${JSON.stringify(file)};
  const chosen = next ? "" : args[args.indexOf("--model") + 1];
  const markdown = ["accelerated", "burst"].includes(chosen) ? chosen + ":" + args[args.indexOf("--effort") + 1]
    : id !== "a" ? "profile-" + id : next ? "已完成" : input.includes("READ_OK") ? "独立会话" : block({ file_path, offset: "1" }, { offset: 1, file_path });
  emit({ type: "item.updated", item: { id: "a", kind: "answer_markdown", markdown: markdown.slice(0, 7) } });
  emit({ type: "item.completed", item: { id: "a", kind: "answer_markdown", markdown } });
  emit({ type: "turn.completed" });
} else process.exit(3);`);

const env = { ...process.env, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir, PPLX_HOME: dir, DO_NOT_TRACK: "1" };
for (const k of Object.keys(env)) if (/_proxy$/i.test(k)) delete env[k];
const child = spawn(path.resolve(bun), [path.resolve(host)], { cwd: dir, env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
const exit = once(child, "close"), timer = setTimeout(() => child.kill(), 30_000);
const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
let seq = 0;
async function rpc(method, params, expected = 200) {
  const id = ++seq, chunks = [];
  let status;
  child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  for (;;) {
    const line = await output.next();
    assert.ok(!line.done, "Magpie host exited early");
    const msg = JSON.parse(line.value);
    if (msg.id !== id) continue;
    if (msg.error) throw Error(method + ": " + msg.error.message);
    if (msg.event === "head") status = msg.status;
    if (msg.event === "chunk") chunks.push(Buffer.from(msg.data, "base64"));
    if ("result" in msg) {
      if (method !== "fetch") return msg.result;
      assert.equal(status, expected);
      return Buffer.concat(chunks).toString("utf8");
    }
  }
}

try {
  const init = await rpc("init", { directory: dir, authPath: path.join(dir, "auth.json"),
    plugins: [{ spec: target, path: true, target, options }] });
  assert.ok(init.plugins?.[0] && !init.plugins[0].error, init.plugins?.[0]?.error);
  const session = await rpc("authorize", { provider, method: 0 });
  assert.ok(session.ok, session.error);
  assert.ok((await rpc("callback", { session: session.session })).ok);
  const row = (await rpc("providers", {})).find((p) => p.id === provider);
  assert.ok(row.signedIn && !row.fellBack);
  assert.equal(row.maxConcurrency ?? 0, 0, "no plugin-imposed per-account cap");
  assert.equal(row.single, false);
  assert.equal(row.methods.length, 3);
  assert.deepEqual(row.models.map((m) => [m.id, m.variants]), [[model, ["low", "high", "xhigh", "max"]]]);
  assert.equal(row.models[0].fast, true);
  assert.deepEqual(row.models[0].serviceTiers, ["priority", "ultrafast"]);
  async function add(method, inputs) {
    const start = await rpc("authorize", { provider, method, account: "new", inputs });
    assert.ok(start.ok, start.error);
    const result = await rpc("callback", { session: start.session });
    assert.ok(result.ok, result.error);
    return result.account;
  }
  const a = row.accounts[0].key, b = await add(2, { home: imported }), c = await add(1);
  assert.equal(await add(2, { home: imported }), b);
  const accounts = (await rpc("providers", {})).find((p) => p.id === provider).accounts;
  assert.equal(accounts.length, 3);
  for (const [account, id, used] of [[a, "a", 10], [b, "b", 65], [c, "c", 85]]) {
    const signed = accounts.find((r) => r.key === account);
    assert.equal(signed.accountId, id + "@example.invalid");
    assert.deepEqual(signed.models.sort(), id === "a" ? [model] : [model, `only-${id}`]);
    const usage = await rpc("usage", { provider, account });
    assert.equal(usage.user, signed.accountId);
    assert.equal(usage.windows[1].used, used);
    assert.equal(usage.windows[1].aside, false);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "auth.json"), "utf8"), /private-login-output/);
  const messages = [{ role: "user", content: "读取文件" }];
  const tools = [{ type: "function", function: { name: "Read", parameters: { type: "object", additionalProperties: false,
    required: ["file_path", "offset"], properties: { file_path: { type: "string" }, offset: { type: "integer" } } } } }];
  const ask = (stream, session = "host-private-session-1", expected, account = a, extra = {}) => rpc("fetch", { provider, model, account, session, npm: "@ai-sdk/openai-compatible",
    method: "POST", url: "https://perplexity-cli.invalid/v1/chat/completions",
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ model, messages, tools, stream, ...extra })).toString("base64") }, expected);
  const first = await ask(true);
  assert.ok(first.includes("[DONE]") && !first.includes("<tool_"));
  const chunks = first.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  const calls = chunks.flatMap((c) => c.choices[0].delta.tool_calls ?? []);
  assert.equal(calls.length, 1);
  const [{ id, type, function: fn }] = calls;
  assert.equal(fn.name, "Read");
  assert.deepEqual(JSON.parse(fn.arguments), { file_path: file, offset: 1 });
  messages.push({ role: "assistant", content: null, tool_calls: [{ id, type, function: fn }] },
    { role: "tool", tool_call_id: id, content: Array.from({length:120}, (_,i)=>`${i+1}\tREAD_OK ${i}`).join("\n") });
  assert.equal(JSON.parse(await ask(false, "host-private-session-2")).choices[0].message.content, "独立会话");
  for (const [key, id] of [[b, "b"], [c, "c"]]) {
    assert.equal(JSON.parse(await ask(false, undefined, 200, key)).choices[0].message.content, `profile-${id}`);
  }
  assert.equal(JSON.parse(await ask(false)).choices[0].message.content, "已完成");
  const [request, result] = messages.slice(1);
  for (let i = 0; i < 2; i++) {
    const newId = `read_${i}`;
    messages.push({ ...request, tool_calls: [{ id: newId, type, function: fn }] }, { ...result, tool_call_id: newId });
  }
  assert.equal(JSON.parse(await ask(true, undefined, 400)).error.code, "tool_loop");
  for (const [selection, reply, effort] of [[{ service_tier: "priority" }, "accelerated", "low"], [{ speed: "fast" }, "accelerated", "xhigh"], [{ service_tier: "ultrafast" }, "burst", "max"]]) {
    const body = { ...selection, reasoning_effort: effort, messages: [messages[0]] };
    const result = JSON.parse(await ask(false, undefined, 200, a, body));
    assert.equal(result.model, model);
    assert.equal(result.choices[0].message.content, `${reply}:${effort}`);
  }
  const refused = await ask(false, undefined, 400, b, { speed: "fast", messages: [messages[0]] });
  assert.equal(JSON.parse(refused).error.code, "unsupported_service_tier");
  const diagnostics = fs.readFileSync(options.runLog, "utf8");
  assert.doesNotMatch(diagnostics, /host-private|notes\.ts|READ_OK|example\.invalid|private-login-output|工作 账号/);
  const log = diagnostics.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.length, 10);
  assert.ok(log[0].toolReadyMs >= 0 && log[0].firstVisibleMs == null);
  assert.ok(!log[2].resumed && !log[3].resumed);
  assert.ok(log[4].firstVisibleMs >= 0 && log[4].resumed);
  assert.ok(log[4].toolResultSavedChars > 0 && log[4].lookupBatches === 1);
  assert.equal(log[5].attempt, 0);
  assert.equal(log[5].delivery, "tool_loop");
  assert.deepEqual(log.slice(6, 9).map((r) => r.serviceTier), ["priority", "priority", "ultrafast"]);
  assert.equal(log[9].attempt, 0);
  console.log("Magpie host: three fixture accounts, per-account models and quota, Fast, Ultrafast, effort deadlines, A-B-C-A dispatch, batched calls, result compaction, resume, loop guard and timing passed.");
} finally {
  child.stdin.end();
  try { await exit; } finally {
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
