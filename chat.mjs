// OpenAI chat completions on top of the CLI.
import { randomUUID } from "node:crypto";
import { build, buildNext, forcedTool, measure, RequestError } from "./prompt.mjs";
import { createSessions, shape } from "./sessions.mjs";
import { hideTalk, readCalls, validate } from "./toolcalls.mjs";
import { CliError } from "./cli.mjs";
import { normalizeMedia, tagsIn } from "./media.mjs";

const FIX = {
  cloud: "CORRECTION: an earlier attempt was stopped because it used the remote sandbox's own tools. That output was thrown away. Run nothing yourself: no shell, no commands, no search, nothing. Reading attached files with your file reading capability is the only built-in action you may take, besides generating media the user asked for. For anything on the user's computer, write a <tool_call> block.",
  read: "CORRECTION: an earlier attempt did not read the whole attached file: its READ-CHECK codes are missing or wrong. Read the file fully with your file reading capability and begin your reply with the READ: line exactly as instructed.",
  call: (why) => `CORRECTION: your last reply's tool request could not be used (${why}). Write the reply again; each request must be one valid <tool_call>{"name":"...","arguments":{...}}</tool_call> block using a listed tool and its schema. If you only meant to mention such a tag, write the bare tag in backticks, with nothing inside it and no example call.`,
  off: "CORRECTION: no client tools are available this turn. Reply in plain text, without any <tool_call> block.",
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
    if (!a?.buf?.length) continue;
    const safe = String(a.name).replace(/[\[\]\n()\\]/g, "_");
    if (a.buf.length > ASSET_BYTES || total + a.buf.length > ASSET_TOTAL) { parts.push(`（生成的文件 ${safe} 有 ${(a.buf.length / 1048576).toFixed(1)} MB，超过大小上限，没有附上）`); continue; }
    total += a.buf.length;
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

// How much of a growing answer can be shown: nothing past a stop sequence or a tool block, nor a
// tail that may turn into one. Outer white space waits, because the finished answer is trimmed.
function showable(text, stops) {
  if ("READ:".startsWith(text.slice(0, 5)) && !text.includes("\n")) return ""; // may be a repeated READ line
  text = text.replace(REPEATED, "");
  const marks = [...stops, "<tool_call"];
  text = applyStops(text, marks);
  let keep = text.length;
  for (const m of marks) for (let n = Math.min(m.length - 1, text.length); n > 0; n--) if (text.endsWith(m.slice(0, n))) { keep = Math.min(keep, text.length - n); break; }
  return text.slice(0, keep).trim();
}
// A stop sequence in the text before the first tool block ends the reply there, block included.
function stopBeforeCalls(answer, stops, tools) {
  const at = hideTalk(answer, tools).indexOf("<tool_call>"), head = answer.slice(0, Math.max(0, at)).trimEnd(), cut = applyStops(head, stops);
  return cut.length < head.length ? cut : answer;
}
const unfenced = (s) => s.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trimEnd();

// A session that once had to give the codes may give them again on a later turn that didn't ask.
const REPEATED = /^READ:\s*[0-9a-f]{6}(\s*,\s*[0-9a-f]{6}){11,}[ \t]*,?[ \t]*(\r?\n\s*|$)/i;
// The sentinel echo line proves the whole attachment was read; it never reaches the client.
function stripReadLine(answer, marks) {
  if (!marks.length) return { text: answer.replace(REPEATED, ""), ok: true, missing: [] };
  // A list on one line; it may break after a comma, but only if another code follows, so an answer that
  // opens with numbers or words stays whole. Other entries are look-alikes copied from the content.
  // Every text must fit it in one way only: with two ways per entry, a line that doesn't match takes forever.
  const m = /^READ:\s*([0-9a-f]{6}(?:[ \t]*,[ \t]*(?:[^\s,](?:[^,\r\n]{0,39}[^\s,])?|\r?\n\s*[0-9a-f]{6}(?=[ \t]*(?:,|\r?\n|$))))*)[ \t]*,?[ \t]*(?:\r?\n|$)/i.exec(answer);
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
// → { error } or { text }: the JSON to deliver, with values such as "42" for an integer converted like tool arguments are.
function readJson(text, format) {
  const t = unfenced(text);
  let value;
  try { value = JSON.parse(t); } catch { return { error: "not valid JSON" }; }
  if (format.kind === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return { error: "not a JSON object" };
  if (format.kind !== "schema") return { text: t };
  const r = validate(value, format.schema);
  if (r.errors.length) return { error: r.errors.slice(0, 3).join("; ") };
  if (JSON.stringify(r.args) === JSON.stringify(value)) return { text: t };
  // writing it out again would round long numbers
  return /\d{16}/.test(t) ? { error: "a value has the wrong type, such as a number written as a string" } : { text: JSON.stringify(r.args) };
}

export function createChat({ cli, models, limitOf, onSession = () => {}, blocked = () => null, sessionStore } = {}) {
  const sessions = createSessions({ storeFile: sessionStore });

  async function complete(body, signal, onText) {
    const stop = blocked();
    if (stop) throw stop;
    const norm = await normalizeMedia(body.messages, { signal });
    body = { ...body, messages: norm.messages };
    const media = norm.media, absent = norm.missing;
    const stops = stopsOf(body.stop);
    const format = jsonFormat(body);
    const id = String(body.model ?? "").split("/").at(-1);
    const known = (list) => list?.find((m) => m.id === id);
    const model = known(models.quick?.()) ?? known(await models(60_000)); // not on the list: it may be newer than the list
    if (!model) throw new RequestError(`没有这个模型：${id}`, "model_not_found", 404);
    const asked = body.reasoning_effort ?? body.reasoning?.effort;
    const effort = model.efforts.includes(asked) ? asked : model.defaultEffort;
    const maxChars = limitOf(id);
    const { tools, chars } = measure(body, maxChars); // checks the size even when a session is resumed
    const need = tools.length > 0 && (body.tool_choice === "required" || forcedTool(body.tool_choice));
    const msgs = body.messages;
    const key = `${id} ${effort}`;
    const prior = sessions.take(key, body);
    const seen = shape(body);
    // a picture that came in with a change to an earlier message is as new as the ones in new messages
    const had = JSON.stringify(prior.session?.msgs ?? []);
    const edited = [{ content: prior.changes ?? "" }], added = (list) => list.filter((f) => mediaIn([f], prior.fresh).length || (mediaIn([f], edited).length && !had.includes(f.name)));

    let fix = "", resume = prior.session?.threadId, names = prior.session?.names ?? [], fresh = prior.fresh, changes = prior.changes, resumed = Boolean(resume), result;
    for (let attempt = 0; ; attempt++) {
      let ask;
      if (resume) {
        ask = buildNext(body, { fresh, changes, fix, seq: names.length, ...(fresh.length ? { media: added(media), missing: added(absent) } : {}) });
        names = [...names, ...ask.files.map((f) => f.name)];
      } else {
        ask = build(body, { maxChars, fix, media, missing: absent });
        names = ask.files.map((f) => f.name);
        resumed = false;
      }
      const verifying = ask.marks?.length > 0;
      let why, json;
      try {
        // while a read must be verified, streamed text could be a lie; short turns stream as the answer grows
        result = await cli.run({ text: ask.text, files: ask.files, names, model: id, effort, resume, signal, onText: tools.length || verifying || format || !onText ? undefined : (s) => onText(showable(s, stops)), log: { chars: ask.text.length + ask.files.reduce((n, f) => n + (f.text?.length ?? f.buf?.length ?? 0), 0), effort, miss: prior.miss, diff: prior.diff, changed: prior.changed, how: prior.how, shape: seen } });
      } catch (e) {
        if (!attempt && resume && !e.sent) sessions.giveBack(prior.session); // it never left the queue
        // a device or an unknown failure is never tried again: the prompt may already have run
        if (attempt || e.code !== "cloud_tool_used") throw e;
        fix = FIX.cloud; resume = undefined;
        continue;
      }
      onSession(result.threadId);
      const check = stripReadLine(result.answer, ask.marks ?? []);
      // a search can print every code without the text around them, so then the pages must have been read as well
      if (check.ok && verifying && result.searched && result.reads < ask.pages) { check.ok = false; check.missing = ask.marks; }
      if (!check.ok) {
        if (attempt) throw new CliError(`附件的读取校验没有通过（${check.missing.length} 个校验码缺失），重试后仍然如此，已拒绝这次回答。`, "context_not_read");
        fix = FIX.read; resume = undefined;
        continue;
      }
      const verified = { ...result, answer: stopBeforeCalls(check.text, stops, tools) };
      const read = readCalls(verified.answer, tools);
      const forced = forcedTool(body.tool_choice);
      if (read.broken) why = read.broken;
      else if (forced && read.calls.some((c) => c.function.name !== forced)) why = `only ${forced} is allowed`;
      if (!why && !read.calls.length && format) {
        const got = readJson(applyStops(read.text, stops) || verified.answer, format), bad = got.error;
        if (applyStops(read.text, stops)) json = got.text; // cut to nothing by a stop sequence stays nothing
        if (bad) why = bad === "not valid JSON" || bad === "not a JSON object" ? "__json" : `__schema:${bad}`;
      }
      if (why || (need && !read.calls.length)) {
        if (attempt) throw new CliError(why ? `模型的${why.startsWith("__") ? "JSON 输出" : "工具调用"}无法使用（${why.replace(/^__(json|schema):?/, "")}），重试后仍然如此。` : "模型没有按要求调用工具，重试后仍然如此。", why?.startsWith("__") ? "json_invalid" : why ? "tool_call_unreadable" : "tool_call_missing");
        fix = why === "__json" ? FIX.json : why?.startsWith("__schema:") ? FIX.schema(why.slice(9)) : why ? (tools.length ? FIX.call(why) : FIX.off) : FIX.none;
        resume = result.threadId; fresh = []; changes = "";
        continue;
      }
      if (!read.calls.length && !read.text && !(result.assets ?? []).length) throw new CliError("Perplexity 返回了空回答。", "empty_answer");
      const calls = body.parallel_tool_calls === false ? read.calls.slice(0, 1) : read.calls;
      const shown = applyStops(read.text, stops), hidden = check.text.length - verified.answer.length + read.text.length - shown.length;
      // What the model wrote and the client never got; the next turn has to say so.
      const cut = hidden > 0 || calls.length < read.calls.length ? { hidden, kept: shown.length, calls: read.calls.length - calls.length, blocks: verified.answer !== check.text } : undefined;
      const message = { role: "assistant", content: embedAssets(json ?? shown, result.assets) || null, ...(calls.length ? { tool_calls: calls } : {}) };
      // Snapshot what the client was given, so its echo matches next turn — even when parallel calls were cut.
      if (result.threadId) {
        // the definitions the session was really given
        const told = body.tool_choice !== "none" ? undefined : resumed ? prior.session.tools : [];
        sessions.put(key, body, message, result.threadId, names, { tools: told, cut });
      }
      const prompt = estimate(JSON.stringify(msgs)) + estimate(JSON.stringify(tools)), out = estimate(JSON.stringify({ ...message, content: tagsIn(message.content) }));
      const usage = { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out }; // estimates: the CLI reports no token counts
      return { id: `chatcmpl-${randomUUID()}`, model: id, message, chars, finish: calls.length ? "tool_calls" : "stop", usage };
    }
  }

  const failure = (e) => ({ error: { message: e instanceof CliError || e instanceof RequestError ? e.message : "插件内部错误。", type: e.status === 401 ? "authentication_error" : e.status < 500 ? "invalid_request_error" : "upstream_error", code: e.code ?? "internal_error" } });

  return async function handle(body, clientSignal) {
    if (!body || typeof body !== "object" || Array.isArray(body) || (body.messages != null && !(Array.isArray(body.messages) && body.messages.every((m) => m && typeof m === "object")))) {
      return Response.json(failure(new RequestError("请求必须是 JSON 对象，messages 必须是消息列表。")), { status: 400 });
    }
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
