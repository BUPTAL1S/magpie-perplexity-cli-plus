// OpenAI chat completions on top of the CLI.
import { randomUUID } from "node:crypto";
import { build, buildNext, forcedTool, RequestError } from "./prompt.mjs";
import { createSessions, shape } from "./sessions.mjs";
import { readCalls, validate } from "./toolcalls.mjs";
import { CliError } from "./cli.mjs";
import { normalizeMedia } from "./media.mjs";

const FIX = {
  cloud: "CORRECTION: an earlier attempt was stopped because it used the remote sandbox's own tools. That output was thrown away. Run nothing yourself: no shell, no commands, no search, nothing. Reading attached files with your file reading capability is the only built-in action you may take, besides generating media the user asked for. For anything on the user's computer, write a <tool_call> block.",
  read: "CORRECTION: an earlier attempt did not read the whole attached file: its READ-CHECK codes are missing or wrong. Read the file fully with your file reading capability and begin your reply with the READ: line exactly as instructed.",
  call: (why) => `CORRECTION: your last reply's tool request could not be used (${why}). Write the reply again; each request must be one valid <tool_call>{"name":"...","arguments":{...}}</tool_call> block using a listed tool and its schema.`,
  none: "CORRECTION: this turn requires a client tool request, and your last reply had none. Reply with the <tool_call> block.",
  json: "CORRECTION: your last reply was not the required valid JSON. Reply with only the JSON value, nothing before or after it.",
  schema: (why) => `CORRECTION: your last reply was valid JSON but did not match the required schema (${why}). Reply with only the corrected JSON value.`,
};

const estimate = (s) => { let wide = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x2e7f) wide++; return Math.ceil(wide / 1.5 + (s.length - wide) / 4); };

const IMG_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };
const ASSET_BYTES = 8 * 1024 * 1024, ASSET_TOTAL = 12 * 1024 * 1024;
// Generated files become inline data URLs: images render in place, the rest turn into downloadable links.
function embedAssets(text, assets = []) {
  let total = 0;
  const parts = [];
  for (const a of assets) {
    if (!a?.buf?.length || a.buf.length > ASSET_BYTES || total + a.buf.length > ASSET_TOTAL) continue;
    total += a.buf.length;
    const safe = String(a.name).replace(/[\[\]\n()\\]/g, "_");
    const mime = IMG_MIME[a.name?.split(".").at(-1)?.toLowerCase()];
    const b64 = a.buf.toString("base64");
    parts.push(mime ? `![${safe}](data:${mime};base64,${b64})` : `[${safe}](data:application/octet-stream;base64,${b64})`);
  }
  if (!parts.length) return text;
  return [text, ...parts].filter(Boolean).join("\n\n");
}

// Media belong to the messages that mention them; older ones already live in the cloud session.
const mediaIn = (media, msgs) => media.filter((f) => msgs.some((m) => JSON.stringify(m.content).includes(f.name)));

const stopsOf = (stop) => (Array.isArray(stop) ? stop : typeof stop === "string" ? [stop] : []).filter((s) => typeof s === "string" && s);
function applyStops(text, stops) {
  if (!stops.length || !text) return text;
  let cut = -1;
  for (const s of stops) {
    const at = text.indexOf(s);
    if (at >= 0 && (cut < 0 || at < cut)) cut = at;
  }
  return cut >= 0 ? text.slice(0, cut) : text;
}

// The sentinel echo line proves the whole attachment was read; it never reaches the client.
function stripReadLine(answer, marks) {
  if (!marks.length) return { text: answer, ok: true, missing: [] };
  const m = /^READ:\s*([0-9a-fA-F,\s]+)\r?\n/.exec(answer);
  if (!m) return { text: answer, ok: false, missing: marks };
  const got = m[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const missing = marks.filter((mark) => !got.includes(mark));
  return { text: answer.slice(m[0].length), ok: missing.length === 0, missing };
}

function jsonFormat(body) {
  const fmt = body.response_format;
  if (fmt?.type === "json_object") return { kind: "object" };
  if (fmt?.type === "json_schema" && fmt.json_schema?.schema) return { kind: "schema", schema: fmt.json_schema.schema };
  return null;
}
function jsonError(text, format) {
  if (!format) return null;
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  let value;
  try { value = JSON.parse(t); } catch { return "not valid JSON"; }
  if (format.kind === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return "not a JSON object";
  if (format.kind === "schema") {
    const r = validate(value, format.schema);
    if (r.errors.length) return r.errors.slice(0, 3).join("; ");
  }
  return null;
}

export function createChat({ cli, models, limitOf, onSession = () => {}, blocked = () => null, sessionStore } = {}) {
  const sessions = createSessions({ storeFile: sessionStore });

  async function complete(body, signal, onText) {
    const stop = blocked();
    if (stop) throw stop;
    const norm = await normalizeMedia(body.messages);
    body = { ...body, messages: norm.messages };
    const media = norm.media;
    const stops = stopsOf(body.stop);
    const format = jsonFormat(body);
    const id = String(body.model ?? "").split("/").at(-1);
    const model = (await models()).find((m) => m.id === id);
    if (!model) throw new RequestError(`没有这个模型：${id}`, "model_not_found", 404);
    const asked = body.reasoning_effort ?? body.reasoning?.effort;
    const effort = model.efforts.includes(asked) ? asked : model.defaultEffort;
    const maxChars = limitOf(id);
    const { tools, chars } = build(body, { maxChars }); // checks the size even when a session is resumed
    const need = tools.length > 0 && (body.tool_choice === "required" || forcedTool(body.tool_choice));
    const msgs = body.messages;
    const key = `${id} ${effort}`;
    const prior = sessions.take(key, body);
    const seen = shape(body);

    let fix = "", resume = prior.session?.threadId, names = prior.session?.names ?? [], fresh = prior.fresh, changes = prior.changes, result;
    for (let attempt = 0; ; attempt++) {
      let ask;
      if (resume) {
        ask = buildNext(body, { fresh, changes, fix, seq: names.length, media: mediaIn(media, fresh) });
        names = [...names, ...ask.files.map((f) => f.name)];
      } else {
        ask = build(body, { maxChars, fix, media });
        names = ask.files.map((f) => f.name);
      }
      const verifying = ask.marks?.length > 0;
      let why;
      try {
        // while a read must be verified, streamed text could be a lie; short turns stream as the answer grows
        result = await cli.run({ text: ask.text, files: ask.files, names, model: id, effort, resume, signal, onText: tools.length || verifying ? undefined : onText, log: { chars: ask.text.length + ask.files.reduce((n, f) => n + (f.text?.length ?? f.buf?.length ?? 0), 0), effort, miss: prior.miss, diff: prior.diff, changed: prior.changed, shape: seen } });
      } catch (e) {
        // a device or an unknown failure is never tried again: the prompt may already have run
        if (attempt || e.code !== "cloud_tool_used") throw e;
        fix = FIX.cloud; resume = undefined;
        continue;
      }
      onSession(result.threadId);
      const check = stripReadLine(result.answer, ask.marks ?? []);
      if (!check.ok) {
        if (attempt) throw new CliError(`附件的读取校验没有通过（${check.missing.length} 个校验码缺失），重试后仍然如此，已拒绝这次回答。`, "context_not_read");
        fix = FIX.read; resume = undefined;
        continue;
      }
      const verified = { ...result, answer: check.text };
      const read = readCalls(verified.answer, tools);
      const forced = forcedTool(body.tool_choice);
      if (read.broken) why = read.broken;
      else if (forced && read.calls.some((c) => c.function.name !== forced)) why = `only ${forced} is allowed`;
      if (!why && !read.calls.length && format) {
        const bad = jsonError(applyStops(read.text, stops) || verified.answer, format);
        if (bad) why = bad === "not valid JSON" || bad === "not a JSON object" ? "__json" : `__schema:${bad}`;
      }
      if (why || (need && !read.calls.length)) {
        if (attempt) throw new CliError(why ? `模型的${why.startsWith("__") ? "JSON 输出" : "工具调用"}无法使用（${why.replace(/^__(json|schema):?/, "")}），重试后仍然如此。` : "模型没有按要求调用工具，重试后仍然如此。", why?.startsWith("__") ? "json_invalid" : why ? "tool_call_unreadable" : "tool_call_missing");
        fix = why === "__json" ? FIX.json : why?.startsWith("__schema:") ? FIX.schema(why.slice(9)) : why ? FIX.call(why) : FIX.none;
        resume = result.threadId; fresh = []; changes = "";
        continue;
      }
      if (!read.calls.length && !read.text && !(result.assets ?? []).length) throw new CliError("Perplexity 返回了空回答。", "empty_answer");
      const calls = body.parallel_tool_calls === false ? read.calls.slice(0, 1) : read.calls;
      const message = { role: "assistant", content: embedAssets(applyStops(read.text, stops), result.assets) || null, ...(calls.length ? { tool_calls: calls } : {}) };
      // Snapshot what the client was given, so its echo matches next turn — even when parallel calls were cut.
      if (result.threadId) sessions.put(key, body, message, result.threadId, names);
      const prompt = estimate(JSON.stringify(msgs)) + estimate(JSON.stringify(tools)), out = estimate(JSON.stringify(message));
      const usage = { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out }; // estimates: the CLI reports no token counts
      if (result.usage && typeof result.usage.turnCredits === "number" && !result.usage.estimated) usage.credits = result.usage.turnCredits;
      return { id: `chatcmpl-${randomUUID()}`, model: id, message, chars, finish: calls.length ? "tool_calls" : "stop", usage };
    }
  }

  const failure = (e) => ({ error: { message: e instanceof CliError || e instanceof RequestError ? e.message : "插件内部错误。", type: e.status === 401 ? "authentication_error" : e.status < 500 ? "invalid_request_error" : "upstream_error", code: e.code ?? "internal_error" } });

  return async function handle(body, clientSignal) {
    const gone = new AbortController();
    const signal = clientSignal ? AbortSignal.any([clientSignal, gone.signal]) : gone.signal;
    const created = Math.floor(Date.now() / 1000);
    if (!body.stream) {
      try {
        const r = await complete(body, signal);
        return Response.json({ id: r.id, object: "chat.completion", created, model: r.model, choices: [{ index: 0, message: r.message, finish_reason: r.finish }], usage: r.usage });
      } catch (e) { return Response.json(failure(e), { status: e.status ?? 500 }); }
    }
    // Hold the status until there is something to send, so an early failure keeps its HTTP code.
    const enc = new TextEncoder();
    let ctl, opened = false, sent = "", closed = false, open;
    const ready = new Promise((r) => { open = r; });
    const id = `chatcmpl-${randomUUID()}`, model = String(body.model ?? "").split("/").at(-1);
    const stream = new ReadableStream({ start(c) { ctl = c; }, cancel() { closed = true; gone.abort(); } });
    const put = (s) => { if (!closed) ctl.enqueue(enc.encode(s)); };
    const chunk = (delta, finish = null, extra = {}) => put(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    const begin = () => { if (opened) return; opened = true; chunk({ role: "assistant", content: "" }); open(new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })); };
    const beat = setInterval(() => { begin(); put(": waiting\n\n"); }, 15_000);
    const grow = (text) => { if (text.length > sent.length && text.startsWith(sent)) { begin(); chunk({ content: text.slice(sent.length) }); sent = text; } };
    complete(body, signal, grow).then((r) => {
      begin();
      const text = r.message.content ?? "";
      if (sent.trim() !== text) {
        if (!text.startsWith(sent)) { put(`data: ${JSON.stringify(failure(new CliError("回答在传输途中改变，已停止，请重试。", "answer_changed")))}\n\n`); return; }
        chunk({ content: text.slice(sent.length) });
      }
      r.message.tool_calls?.forEach((c, index) => chunk({ tool_calls: [{ index, ...c }] }));
      chunk({}, r.finish);
      if (body.stream_options?.include_usage) put(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: r.usage })}\n\n`);
      put("data: [DONE]\n\n");
    }, (e) => {
      if (!opened) { opened = true; closed = true; open(Response.json(failure(e), { status: e.status ?? 500 })); return; }
      put(`data: ${JSON.stringify(failure(e))}\n\n`);
    }).finally(() => { clearInterval(beat); if (!closed) { closed = true; ctl.close(); } });
    return ready;
  };
}
