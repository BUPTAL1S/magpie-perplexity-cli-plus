// OpenAI chat completions on top of the CLI.
import { randomUUID } from "node:crypto";
import { build, buildNext, forcedTool, RequestError } from "./prompt.mjs";
import { createSessions } from "./sessions.mjs";
import { readCalls } from "./toolcalls.mjs";
import { CliError } from "./cli.mjs";

const FIX = {
  cloud: "CORRECTION: an earlier attempt was stopped because it used the remote sandbox's own tools. That output was thrown away. Run nothing yourself except `cat` on attached context files, if there are any. For anything on the user's computer, write a <tool_call> block.",
  unread: "CORRECTION: an earlier attempt did not read every part of the attached file. Run every listed command first, one per tool call.",
  call: (why) => `CORRECTION: your last reply's tool request could not be used (${why}). Write the reply again; each request must be one valid <tool_call>{"name":"...","arguments":{...}}</tool_call> block using a listed tool and its schema.`,
  none: "CORRECTION: this turn requires a client tool request, and your last reply had none. Reply with the <tool_call> block.",
};

const estimate = (s) => { let wide = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x2e7f) wide++; return Math.ceil(wide / 1.5 + (s.length - wide) / 4); };

export function createChat({ cli, models, limitOf, onSession = () => {}, blocked = () => null }) {
  const sessions = createSessions();

  async function complete(body, signal, onText) {
    const stop = blocked();
    if (stop) throw stop;
    const id = String(body.model ?? "").split("/").at(-1);
    const model = (await models()).find((m) => m.id === id);
    if (!model) throw new RequestError(`Unknown model / 没有这个模型: ${id}`, "model_not_found", 404);
    const asked = body.reasoning_effort ?? body.reasoning?.effort;
    const effort = model.efforts.includes(asked) ? asked : model.defaultEffort;
    const maxChars = limitOf(id);
    const { tools, chars } = build(body, { maxChars }); // checks the size even when a session is resumed
    const need = tools.length > 0 && (body.tool_choice === "required" || forcedTool(body.tool_choice));
    const msgs = body.messages;
    const key = `${id} ${effort}`;
    const prior = sessions.take(key, body);

    let fix = "", resume = prior.session?.threadId, names = prior.session?.names ?? [], fresh = prior.fresh, changes = prior.changes, result;
    for (let attempt = 0; ; attempt++) {
      let ask;
      if (resume) {
        ask = buildNext(body, { fresh, changes, fix, seq: names.length });
        names = [...names, ...ask.files.map((f) => f.name)];
      } else {
        ask = build(body, { maxChars, fix });
        names = ask.files.map((f) => f.name);
      }
      let why;
      try {
        result = await cli.run({ text: ask.text, files: ask.files, names, model: id, effort, resume, signal, onText: tools.length ? undefined : onText });
      } catch (e) {
        // a device or an unknown failure is never tried again: the prompt may already have run
        if (attempt || e.code !== "cloud_tool_used") throw e;
        fix = FIX.cloud; resume = undefined;
        continue;
      }
      onSession(result.threadId);
      if (result.unread.length) {
        if (attempt) throw new CliError(`The model did not read ${result.unread.length} attached part(s) to the end, so its answer was refused. / 模型没有读完附件，已拒绝这次回答。`, "context_not_read");
        fix = FIX.unread; resume = undefined;
        continue;
      }
      const read = readCalls(result.answer, tools);
      const forced = forcedTool(body.tool_choice);
      if (read.broken) why = read.broken;
      else if (forced && read.calls.some((c) => c.function.name !== forced)) why = `only ${forced} is allowed`;
      if (why || (need && !read.calls.length)) {
        if (attempt) throw new CliError(why ? `The model's tool call was unusable after a retry (${why}). / 工具调用无法解析，重试后仍然如此。` : "The model did not call the required tool, even after a retry. / 模型没有按要求调用工具，重试后仍然如此。", why ? "tool_call_unreadable" : "tool_call_missing");
        fix = why ? FIX.call(why) : FIX.none;
        resume = result.threadId; fresh = []; changes = "";
        continue;
      }
      if (!read.calls.length && !read.text) throw new CliError("Perplexity returned an empty answer. / Perplexity 返回了空回答。", "empty_answer");
      const calls = body.parallel_tool_calls === false ? read.calls.slice(0, 1) : read.calls;
      const message = { role: "assistant", content: read.text || null, ...(calls.length ? { tool_calls: calls } : {}) };
      if (result.threadId && calls.length === read.calls.length) {
        sessions.put(key, body, message, result.threadId, names);
      }
      const prompt = estimate(JSON.stringify(msgs)) + estimate(JSON.stringify(tools)), out = estimate(JSON.stringify(message));
      return { id: `chatcmpl-${randomUUID()}`, model: id, message, chars, finish: calls.length ? "tool_calls" : "stop",
        usage: { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out } }; // estimates: the CLI reports no token counts
    }
  }

  const failure = (e) => ({ error: { message: e instanceof CliError || e instanceof RequestError ? e.message : "Internal plugin error. / 插件内部错误。", type: e.status === 401 ? "authentication_error" : e.status < 500 ? "invalid_request_error" : "upstream_error", code: e.code ?? "internal_error" } });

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
        if (!text.startsWith(sent)) { put(`data: ${JSON.stringify(failure(new CliError("The answer changed while streaming; please retry. / 回答在传输途中改变，请重试。", "answer_changed")))}\n\n`); return; }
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
