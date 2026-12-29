// OpenAI chat completions on top of the CLI.
import { createHash, randomUUID } from "node:crypto";
import { build, buildNext, forcedTool, INLINE_CHARS, measure, RequestError, textOf, turnTools } from "./prompt.mjs";
import { createSessions, shape } from "./sessions.mjs";
import { planToolTurn } from "./results.mjs";
import { compactRequest, compactRecord, nativeSummary } from "./compact.mjs";
import { hideTalk, readCalls, repeatCount, validate } from "./toolcalls.mjs";
import { ASSET_BYTES, ASSET_TOTAL, clean, CliError } from "./cli.mjs";
import { createMediaCache, normalizeMedia, tagsIn } from "./media.mjs";
import { requestedTier, selectSpeed } from "./speeds.mjs";

const FIX = {
  cloud: "CORRECTION: an earlier attempt was stopped because it used the remote sandbox's own tools. That output was thrown away. Run nothing yourself: no shell, no commands, no search, nothing. Reading attached files with your file reading capability is the only built-in action you may take, besides generating media the user asked for. For anything on the user's computer, write a <tool_call> block.",
  read: (issue) => `CORRECTION: ${issue === "search_without_reads" ? "Searching for codes cannot replace reading every page." : issue === "missing_codes" ? "An earlier reply omitted or miscopied codes." : "The previous reply lacked a valid first READ: line."} Read all the specified ranges of this new file with the read tool, without searching. Copy every code from this file in order. Start with plain READ: and comma-separated codes only, no formatting or preamble. Put the answer on the next line.`,
  call: (why) => `CORRECTION: your last reply's tool request could not be used (${why}). Write the reply again; each request must be one valid <tool_call>{"name":"...","arguments":{...}}</tool_call> block using a listed tool and its schema. If you only meant to mention such a tag, write the bare tag in backticks, with nothing inside it and no example call.`,
  off: "CORRECTION: no client tools are available this turn. Reply in plain text, without any <tool_call> block.",
  none: "CORRECTION: this turn requires a client tool request, and your last reply had none. Reply with the <tool_call> block.",
  json: "CORRECTION: your last reply was not the required valid JSON. Reply with only the JSON value, nothing before or after it.",
  schema: (why) => `CORRECTION: your last reply was valid JSON but did not match the required schema (${why}). Reply with only the corrected JSON value.`,
};

// Twelfths of an estimated token. Round once for the array so the cached
// calculation agrees with counting JSON.stringify(messages) as a single string.
function weight(s) {
  let wide = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x2e7f) wide++;
  return wide * 8 + (s.length - wide) * 3;
}
const estimate = (s) => Math.ceil(weight(s) / 12);
const tokenWeights = new WeakMap();
function promptEstimate(messages, now) {
  let sum = (messages.length + 1) * 3, at = 0; // brackets and commas
  for (const m of messages) {
    const record = m.role === "system" || m.role === "developer" ? null : now.msgs[at++];
    // The common large payload is a plain tool result. Other wire forms can
    // have metadata that is intentionally absent from the canonical snapshot.
    const simple = record && typeof m.content === "string" && record.text === m.content
      && (record.id === null ? !Object.hasOwn(m, "tool_call_id") : typeof record.id === "string")
      && Object.keys(m).length === (record.id === null ? 2 : 3);
    if (!simple) sum += weight(JSON.stringify(m));
    else {
      if (!tokenWeights.has(record)) tokenWeights.set(record, weight(JSON.stringify(m)));
      sum += tokenWeights.get(record);
    }
  }
  return Math.ceil(sum / 12);
}

const IMG_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp" };
// Generated files become inline data URLs: images render in place, the rest turn into downloadable links.
function embedAssets(text, assets = []) {
  let total = 0;
  const parts = [];
  for (const a of assets) {
    const bytes = a?.skippedBytes ?? a?.buf?.length;
    if (!bytes) continue;
    const safe = String(a.name).replace(/[\[\]\n()\\]/g, "_");
    if (a.skippedBytes || bytes > ASSET_BYTES || total + bytes > ASSET_TOTAL) { parts.push(`（生成的文件 ${safe} 有 ${(bytes / 1048576).toFixed(1)} MB，超过大小上限，没有附上）`); continue; }
    total += bytes;
    const mime = IMG_MIME[a.name?.split(".").at(-1)?.toLowerCase()];
    const b64 = a.buf.toString("base64");
    parts.push(mime ? `![${safe}](data:${mime};base64,${b64})` : `[${safe}](data:application/octet-stream;base64,${b64})`);
  }
  if (!parts.length) return text;
  return [text, ...parts].filter(Boolean).join("\n\n");
}

// Scan media references once. Text-only turns need no serialization of the prior history.
function newMedia(prior, media, missing) {
  if (!media.length && !missing.length) return {};
  const refs = new Set();
  for (const m of prior.fresh) for (const name of textOf(m.content).match(/att-[0-9a-f]{8}\.\w+/g) ?? []) refs.add(name);
  for (const name of prior.changes?.match(/att-[0-9a-f]{8}\.\w+/g) ?? []) {
    if (!prior.session.msgs.some((m) => m.text.includes(name))) refs.add(name);
  }
  const added = (f) => refs.has(f.name);
  return { media: media.filter(added), missing: missing.filter(added) };
}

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
  // The final off-turn tool check is case insensitive. Hold mixed-case
  // partial tags too, before the first argument can reach a text stream.
  const tag = text.search(/<tool_call/i);
  if (tag >= 0) text = text.slice(0, tag);
  text = applyStops(text, stops);
  let keep = text.length;
  const tail = text.slice(-9).toLowerCase();
  for (let n = tail.length; n > 0; n--) if ("<tool_call".startsWith(tail.slice(-n))) { keep -= n; break; }
  for (const m of stops) for (let n = Math.min(m.length - 1, text.length); n > 0; n--) if (text.endsWith(m.slice(0, n))) { keep = Math.min(keep, text.length - n); break; }
  return text.slice(0, keep).trim();
}
// A stop sequence in the text before the first tool block ends the reply there, block included.
function stopBeforeCalls(answer, stops, tools) {
  if (!stops.length) return answer;
  const at = hideTalk(answer, tools).indexOf("<tool_call>"), head = answer.slice(0, Math.max(0, at)).trimEnd(), cut = applyStops(head, stops);
  return cut.length < head.length ? cut : answer;
}
const unfenced = (s) => s.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trimEnd();

// A session that once had to give the codes may give them again on a later turn that didn't ask.
const REPEATED = /^READ:\s*[0-9a-f]{6}(\s*,\s*[0-9a-f]{6}){11,}[ \t]*,?[ \t]*(\r?\n\s*|$)/i;
// The sentinel echo line proves the whole attachment was read; it never reaches the client.
function checkRead({ answer, reads = 0, searched }, { marks, pages }) {
  if (!marks.length) return { text: answer.replace(REPEATED, "") };
  // A list on one line; it may break after a comma, but only if another code follows, so an answer that
  // opens with numbers or words stays whole. Other entries are look-alikes copied from the content.
  // Every text must fit it in one way only: with two ways per entry, a line that doesn't match takes forever.
  const m = /^READ:\s*([0-9a-f]{6}(?:[ \t]*,[ \t]*(?:[^\s,](?:[^,\r\n]{0,39}[^\s,])?|\r?\n\s*[0-9a-f]{6}(?=[ \t]*(?:,|\r?\n|$))))*)[ \t]*,?[ \t]*(?:\r?\n|$)/i.exec(answer);
  if (!m) return { issue: /^[\s#*_`>]*READ\b/i.test(answer) ? "invalid_line" : "missing_line" };
  const got = new Set(m[1].split(",").map((s) => s.trim().toLowerCase()));
  const missing = marks.filter((mark) => !got.has(mark)).length;
  if (missing) return { issue: "missing_codes", missing };
  // A search can print every code without the text around them.
  if (searched && reads < pages) return { issue: "search_without_reads" };
  return { text: answer.slice(m[0].length), missing: 0 };
}

const readIssues = {
  missing_line: "回答开头没有 READ 校验行", invalid_line: "READ 校验行格式错误",
  missing_codes: "校验码不全或不匹配", search_without_reads: "使用了搜索，完成的读取次数少于计划页数",
};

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
  try { value = JSON.parse(t); } catch { return { syntaxError: true, error: "not valid JSON" }; }
  if (format.kind === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return { error: "not a JSON object" };
  if (format.kind !== "schema") return { text: t };
  const r = validate(value, format.schema);
  if (r.errors.length) return { error: r.errors.slice(0, 3).join("; ") };
  if (JSON.stringify(r.args) === JSON.stringify(value)) return { text: t };
  // writing it out again would round long numbers
  return /\d{16}/.test(t) ? { error: "a value has the wrong type, such as a number written as a string" } : { text: JSON.stringify(r.args) };
}

const disconnected = () => new CliError("客户端已断开。", "client_closed", 499);
const REPLAY_FAILURES = new Set(["cloud_tool_used", "device_execution_blocked", "context_not_read",
  "stop_unconfirmed", "tool_call_unreadable", "tool_call_missing", "empty_answer", "json_invalid", "answer_changed", "compact_summary_missing"]);
const UNCERTAIN_SEND = new Set(["network_error", "connection_error", "service_unavailable", "timeout", "idle_timeout", "turn_incomplete"]);
const RETRY_WINDOW_MS = 15_000;

const stages = {
  prepare: "准备模型和附件", queue: "等待插件空位", account: "核对账号",
  stopping: "等待上一轮停止", halting: "正在停止本轮请求", checking: "核对中止的云端会话", verifying: "核对原云端会话",
  recovered: "已续接，等待云端响应",
  starting: "启动云端会话", resuming: "续接云端会话", cloud: "等待云端响应",
  reading: "云端读取上下文", working: "云端处理中", answer: "接收并校验回答", finishing: "收取结果",
};
const INTERRUPTED = "The previous turn was interrupted. Discard its unfinished requests, instructions, output and proposed tool calls. Do not assume any of them ran. Return to the last completed exchange; the client changes and messages below replace everything since then. Follow the latest user instruction and use only client-reported tool results.";
// A caller may leave during DNS resolution or a cold model lookup. The lookup
// is shared, so detach this waiter without cancelling everyone else's lookup.
async function prepare(body, id, models, signal, cache, scope, stats, tier) {
  if (signal.aborted) throw disconnected();
  const known = (list) => list?.find((m) => m.id === id);
  let abort;
  const left = new Promise((_, reject) => {
    abort = () => reject(disconnected());
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const accelerated = tier === "priority" || tier === "ultrafast";
    const quick = accelerated ? undefined : known(models.quick?.());
    // An elevated service tier must come from this account's live catalog.
    const lookup = quick && !quick.tier ? quick
      : Promise.resolve(models(accelerated || quick?.tier ? 5 * 60_000 : 60_000)).then(known);
    return await Promise.race([left, Promise.all([
      lookup,
      normalizeMedia(body.messages, { signal, cache, scope, stats }),
    ])]);
  } finally { signal.removeEventListener("abort", abort); }
}

export function createChat({ cli, models, limitOf, blocked = () => null, sessionStore, onRun,
  sessions = createSessions({ storeFile: sessionStore }), mediaCache = createMediaCache(), loopLimit = 4, loopTools,
  recoverInterrupted = true, progressMs = 15_000, streamToolText = true, optimizeToolRounds = true, compactToolResults = true } = {}) {
  const stopsInFlight = new Map();
  const verifyingThreads = new Set();
  // In-memory only, per CLI profile. Don't stringify a large successful
  // request just in case it fails. Never reserve an in-flight fingerprint.
  const failures = new Map();
  // One successful, inline result batch per checkpoint. Never persist extra
  // text or allow a new thread, retry, edited history or recovery to refer back.
  const inlineResults = new WeakMap();

  async function complete(body, signal, scope, onText, onProgress, trace, identified, status, lookup, retry) {
    const stop = blocked();
    if (stop) throw stop;
    if (!body.messages?.length) throw new RequestError("messages 不能为空。");
    const tools = turnTools(body);
    if (signal.aborted) throw disconnected();
    const repeats = repeatCount(body.messages, tools, loopLimit, loopTools);
    if (trace) trace.stats.repeats = repeats;
    if (loopLimit && repeats >= loopLimit) {
      throw new RequestError(`连续 ${repeats} 轮工具调用和结果相同，已在本地暂停。请补充新指令或调整 loopLimit。`, "tool_loop", 400);
    }
    const warning = repeats >= 2
      ? `LOOP WARNING: The same batch of client tools returned the same results ${repeats} times in a row. Use those results, try a different approach, or explain the blocker. Do not repeat that batch unchanged.`
      : "";
    const id = String(body.model ?? "").split("/").at(-1);
    const requested = requestedTier(body);
    const [model, norm] = await prepare(body, id, models, signal, mediaCache, scope, trace?.stats, requested);
    if (signal.aborted) throw disconnected();
    if (!model) throw new RequestError(`没有这个模型：${id}`, "model_not_found", 404);
    const { tier, target } = selectSpeed(model, requested);
    if (trace) trace.stats.serviceTier = tier;
    body = { ...body, messages: norm.messages };
    const media = norm.media, absent = norm.missing;
    const stops = stopsOf(body.stop);
    const format = jsonFormat(body);
    const asked = body.reasoning_effort ?? body.reasoning?.effort;
    const effort = model.efforts.includes(asked) ? asked : model.defaultEffort;
    const maxChars = limitOf(id);
    const need = tools.length > 0 && (body.tool_choice === "required" || forcedTool(body.tool_choice));
    const msgs = body.messages;
    // --resume inherits the thread's original model. Preserve v0.7 keys for
    // ordinary turns and distinguish the exact CLI target for accelerated ones.
    const baseId = model.baseId ?? id;
    const key = tier === "default" ? `${id} ${effort}` : `${baseId} ${effort} ${tier} ${target}`;
    const now = sessions.snapshot(key, body, tools, scope, trace?.stats);
    const measured = measure(body, maxChars, tools, now);
    const compact = retry.compact;
    if (compact?.native) compact.record = compactRecord(now, compact);
    const seen = trace ? shape(now) : undefined;
    const canRecover = !!(recoverInterrupted && identified && scope && cli.cancelled);
    const slot = `${scope}\n${key}`;
    // Desktop can send the replacement input while `session stop` is still
    // running. Wait only for the matching thread's cancellation to settle.
    if (canRecover && stopsInFlight.has(slot)) {
      status?.("stopping");
      await stopsInFlight.get(slot);
      if (signal.aborted) throw disconnected();
    }
    const since = lookup && identified ? sessions.desktopSince(key, scope, now) : undefined;
    const parent = since == null ? undefined : await lookup(since, now);
    if (signal.aborted) throw disconnected();
    if (verifyingThreads.has(slot)) {
      throw new CliError("正在核实原云端会话，本次未重复发送。", "recovery_in_progress", 400);
    }
    let prior = sessions.take(key, body, scope, now, canRecover, parent, identified && !!cli.resumable);
    if (prior.recovering || prior.checkResume) {
      const recovery = prior.recovering, source = `${prior.session.scope}\n${key}`;
      status?.(recovery ? "checking" : "verifying");
      const checking = performance.now();
      verifyingThreads.add(slot);
      verifyingThreads.add(source);
      try {
        const thread = prior.session.threadId;
        const ok = recovery ? await cli.cancelled(thread, target, effort, signal)
          : identified && await cli.resumable?.(thread, target, effort, signal);
        if (signal.aborted) throw disconnected();
        if (!ok) {
          sessions.release(prior.session);
          prior = { miss: recovery ? "not_cancelled" : "not_resumable" };
        } else if (recovery) {
          prior.changes = [INTERRUPTED, prior.changes].filter(Boolean).join("\n\n");
          if (trace) trace.stats.recovered = true;
        } else if (trace) trace.stats.resumeCheck = prior.reopened ? (parent.move ? "desktop_dir" : "desktop") : prior.catchup ? "catchup" : "age";
      } catch (e) {
        sessions.giveBack(prior.session, recovery);
        throw e;
      } finally {
        if (trace) trace.stats[recovery ? "recoveryMs" : "resumeCheckMs"] = Math.round(performance.now() - checking);
        verifyingThreads.delete(slot);
        verifyingThreads.delete(source);
      }
    }

    let fix = "", resume = prior.session?.threadId, names = prior.session?.names ?? [], fresh = prior.fresh, changes = prior.changes, resumed = Boolean(resume), result;
    let visible = "", retryRead;
    // Only the full native TEXT ONLY template can use this path. Claude
    // still creates its boundary and provides its next conversation normally.
    // Never bind an extract to a failed cloud thread or replay its output.
    function compactReply(text, source) {
      if (signal.aborted) throw disconnected();
      if (trace) trace.stats.compactSource = source;
      const message = { role: "assistant", content: text };
      let usage;
      if (!body.stream || body.stream_options?.include_usage) {
        const prompt = promptEstimate(msgs, now) + estimate(JSON.stringify(tools)), out = estimate(JSON.stringify(message));
        usage = { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out };
      }
      return { id: `chatcmpl-${randomUUID()}`, model: id, message, finish: "stop", usage };
    }
    function extract(source) {
      const max = body.max_completion_tokens ?? body.max_tokens;
      const limit = Number.isSafeInteger(max) ? Math.min(32_000, max) : 32_000;
      if (!compact.record.usable || limit < 2048) return;
      const reason = source === "local_cancelled" ? "云端尝试切换设备，已确认会话取消" : "云端未返回完整压缩格式";
      const text = `<summary>\n本地对话摘录（${reason}，未采用云端回答）。\n${compact.record.render(limit - 128)}\n</summary>`;
      if (applyStops(text, stops) === text) return compactReply(text, source);
    }
    for (let attempt = 0; ; attempt++) {
      let ask, verifying, why, json, releaseStop, turn;
      try {
        if (signal.aborted) throw disconnected();
        const guidance = [warning, fix].filter(Boolean).join("\n\n");
        if (!attempt || !resume) {
          const previous = resume && !changes && !prior.how && !prior.recovering && !prior.checkResume && prior.session.tools === now.tools
            ? inlineResults.get(prior.session) : undefined;
          // A correction on a new thread needs the whole history. Recompute
          // self-contained compaction; never reuse a previous-batch reference.
          turn = planToolTurn(body, tools, { optimizeToolRounds, compactToolResults, previous, fresh: resume ? fresh : msgs });
        }
        if (resume) {
          ask = buildNext(body, { fresh, changes, fix: guidance, tools, names: measured.names, seq: names.length, turn, compact: retry.compact,
            unchangedTools: !attempt && prior.session.tools === now.tools, ...(fresh.length ? newMedia(prior, media, absent) : {}) });
          names = [...names, ...ask.files.map((f) => f.name)];
        } else {
          ask = build(body, { measured, fix: guidance, media, missing: absent, turn, compact: retry.compact });
          names = ask.files.map((f) => f.name);
          resumed = false;
        }
        verifying = ask.marks.length > 0;
        // Even an inline delta can refer to megabytes of history and old
        // attachments. Dropping --resume would upload all of them again.
        if (!attempt && identified && scope) {
          retry.large = measured.chars > INLINE_CHARS || ask.files.length > 0 || !!prior.session?.names.length;
          retry.protected = !!retry.compact || retry.large || !!resume;
        }
        const context = verifying ? { pages: ask.pages, reads: 0, retryRead } : undefined;
        const buffered = tools.length || verifying || format || retry.compact;
        const emit = (s) => {
          const text = showable(s, stops);
          if (text.length > visible.length && text.startsWith(visible)) { visible = text; onText(text); }
        };
        if (trace) trace.stats.prepareMs ??= trace.elapsed();
        result = await cli.run({
          text: ask.text, files: ask.files, model: target, effort, resume, signal, scope,
          beforeSend: tier === "default" ? undefined : () => models.checkSpeed?.(baseId, tier, target),
          onText: !buffered && onText ? emit : undefined,
          onPreview: streamToolText && onText && tools.length && !need && !verifying && !format && !retry.compact ? emit : undefined,
          onProgress: buffered ? onProgress : undefined,
          onRead: context ? (count) => { context.reads = count; } : undefined,
          onStatus(stage, limit) {
            status?.(stage === "cloud" && prior.recovering && !attempt ? "recovered" : stage, limit, context);
            if (stage === "halting" && canRecover && resume && !attempt && !releaseStop) {
              stopsInFlight.set(slot, new Promise((resolve) => { releaseStop = resolve; }));
            }
          },
          report: trace?.report,
          log: trace ? { attempt: attempt + 1, chars: ask.text.length + ask.files.reduce((n, f) => n + (f.text?.length ?? f.buf?.length ?? 0), 0),
            effort, miss: prior.miss, diff: prior.diff, changed: prior.changed, how: prior.how, shape: seen, ...turn?.stats,
            ...(verifying ? { contextPages: ask.pages, readChecks: ask.marks.length, retryRead } : {}) } : undefined,
        });
      } catch (e) {
        if (!attempt && resume) {
          if (!e.sent) sessions.giveBack(prior.session, prior.recovering);
          else if (canRecover && e.interrupted) sessions.interrupted(prior.session, scope);
        }
        if (ask?.native && e.code === "device_execution_blocked" && e.switchThread && compact.record.usable
          && cli.cancelled && !signal.aborted) {
          status?.("checking");
          // Listing devices is separate from switching. A switch still
          // stops the CLI. Require authoritative private-thread cancellation
          // before using a local record; a stop request alone proves nothing.
          let stopped;
          try { stopped = await cli.cancelled(e.switchThread, target, effort, signal); }
          catch (checkError) {
            if (signal.aborted) throw disconnected();
            // A failed status query is different from an unsent chat. The
            // original prompt already reached the cloud; protect its retry.
            throw new CliError(`云端尝试切换设备，无法确认压缩会话已取消（${checkError instanceof CliError ? checkError.code : "check_failed"}）。请核实该会话状态。`, "stop_unconfirmed", 400);
          }
          if (stopped) {
            const local = extract("local_cancelled");
            if (local) return local;
          }
        }
        // a device or an unknown failure is never tried again: the prompt may already have run
        if (retry.protected || attempt || visible || e.code !== "cloud_tool_used") throw e;
        fix = FIX.cloud; resume = undefined;
        continue;
      } finally {
        if (!attempt && prior.session) sessions.release(prior.session);
        if (releaseStop) {
          stopsInFlight.delete(slot);
          releaseStop();
        }
      }
      if (signal.aborted) throw disconnected();
      const check = checkRead(result, ask);
      if (verifying) trace?.checked(check);
      if (check.issue) {
        if (attempt || retry.protected) {
          const reason = check.missing ? `${check.missing}/${ask.marks.length} 个校验码缺失或不匹配` : readIssues[check.issue];
          throw new CliError(`附件读取校验${attempt ? "重试仍" : ""}未通过：${reason}（计划 ${ask.pages} 页，完成 ${result.reads ?? 0} 次读取）。已拒绝本次回答。`, "context_not_read");
        }
        retryRead = check.issue;
        fix = FIX.read(check.issue); resume = undefined;
        continue;
      }
      // Even the verified paging fallback for an unusually long template
      // must never route a historical call through the executable parser.
      if (compact?.native) {
        const summary = nativeSummary(applyStops(clean(check.text), stops));
        if (summary) return compactReply(summary, "model");
        const local = extract("local_format");
        if (local) return local;
        throw new CliError("云端没有返回完整的 <summary>，无法生成适用的本地接续记录。未采用这次回答。", "compact_summary_missing");
      }
      const verified = { ...result, answer: stopBeforeCalls(check.text, stops, tools) };
      // A complete JSON value may contain a literal example of our tool
      // protocol. Only look for calls outside a structured response.
      const output = format && readJson(applyStops(verified.answer, stops) || verified.answer, format);
      const read = output && !output.syntaxError ? { text: verified.answer, calls: [] } : readCalls(verified.answer, tools);
      if (!format || read.calls.length) read.text = clean(read.text).trim();
      const forced = forcedTool(body.tool_choice);
      if (read.broken) why = read.broken;
      else if (forced && read.calls.some((c) => c.function.name !== forced)) why = `only ${forced} is allowed`;
      if (!why && !read.calls.length && format) {
        const bad = output.error;
        if (applyStops(read.text, stops)) json = output.text; // cut to nothing by a stop sequence stays nothing
        if (bad) why = bad === "not valid JSON" || bad === "not a JSON object" ? "__json" : `__schema:${bad}`;
      }
      if (why || (need && !read.calls.length)) {
        if (visible) throw new CliError("已开始返回正文，后续工具请求无效，已停止自动重试。", "tool_call_unreadable");
        if (retry.compact) throw new CliError("压缩回复中的工具调用未通过校验。", "tool_call_unreadable");
        if (attempt) throw new CliError(why ? `模型的${why.startsWith("__") ? "JSON 输出" : "工具调用"}无法使用（${why.replace(/^__(json|schema):?/, "")}），重试后仍然如此。` : "模型没有按要求调用工具，重试后仍然如此。", why?.startsWith("__") ? "json_invalid" : why ? "tool_call_unreadable" : "tool_call_missing");
        if (retry.protected && !result.threadId) {
          throw new CliError("回答未通过格式校验，缺少原线程 ID，已停止自动纠错。",
            why?.startsWith("__") ? "json_invalid" : why ? "tool_call_unreadable" : "tool_call_missing");
        }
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
      if (visible && !message.content?.startsWith(visible)) {
        throw new CliError("回答在传输途中改变，已停止，未自动重发。", "answer_changed");
      }
      // Snapshot what the client was given, so its echo matches next turn — even when parallel calls were cut.
      if (result.threadId) {
        // the definitions the session was really given
        const told = body.tool_choice !== "none" ? undefined : resumed ? prior.session.tools : [];
        const original = prior.session?.threadId === result.threadId ? prior.session : undefined;
        const saved = sessions.put(key, body, message, result.threadId, names,
          { now, tools: told, cut, scope, identified, bornAt: original?.bornAt ?? original?.at });
        if (saved && calls.length && !cut && !verifying && turn?.sources.size) inlineResults.set(saved, turn.sources);
      }
      let usage;
      if (!body.stream || body.stream_options?.include_usage) {
        const prompt = promptEstimate(msgs, now) + estimate(JSON.stringify(tools)), out = estimate(JSON.stringify({ ...message, content: tagsIn(message.content) }));
        usage = { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out };
      }
      return { id: `chatcmpl-${randomUUID()}`, model: id, message, finish: calls.length ? "tool_calls" : "stop", usage };
    }
  }

  // After a heartbeat the HTTP status is fixed. Magpie reads the numeric
  // status from the error event to classify and record the actual failure.
  function failure(e) {
    const status = e.status ?? 500;
    const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error"
      : status < 500 ? "invalid_request_error" : "upstream_error";
    const message = e instanceof CliError || e instanceof RequestError ? e.message : "插件内部错误。";
    return { error: { status, type, code: e.code ?? "internal_error", message } };
  }
  const errorResponse = (e) => Response.json(failure(e), {
    status: e.status ?? 500, headers: e.retryAfter ? { "Retry-After": String(e.retryAfter) } : {},
  });

  return async function handle(body, clientSignal, scope, identified = false, lookup, claudeLead = false) {
    if (!body || typeof body !== "object" || Array.isArray(body) || (body.messages != null && !(Array.isArray(body.messages) && body.messages.every((m) => m && typeof m === "object")))) {
      return Response.json(failure(new RequestError("请求必须是 JSON 对象，messages 必须是消息列表。")), { status: 400 });
    }
    const gone = new AbortController();
    const signal = clientSignal ? AbortSignal.any([clientSignal, gone.signal]) : gone.signal;
    const trace = onRun ? startTrace(onRun) : undefined;
    async function run(onText, onProgress, status) {
      const compact = claudeLead && identified && !!scope && !jsonFormat(body) && compactRequest(body);
      const retry = { compact, protected: !!compact };
      if (trace && compact) trace.stats.compact = compact.joined ? "joined" : "direct";
      let key;
      const fingerprint = () => key ??= createHash("sha256").update(scope).update("\0").update(JSON.stringify(body)).digest("hex");
      if (identified && scope && failures.size) {
        const now = performance.now();
        for (const [id, previous] of failures) {
          if (previous.expiry <= now) failures.delete(id);
          else if (previous.scope === scope && id === fingerprint()) {
            throw new RequestError(`同一${compact ? "压缩" : ""}请求刚刚失败（${previous.code}），15 秒内不重复提交。本次未发送到云端。`,
              compact ? "compact_retry_blocked" : "request_retry_blocked");
          }
        }
      }
      try {
        return await complete(body, signal, scope, onText, onProgress, trace, identified, status, lookup, retry);
      } catch (e) {
        if (!retry.protected || signal.aborted) throw e;
        // A transport failure can follow an accepted upload. Preserve its
        // original status; suppress only an identical immediate resubmission.
        const uncertain = e.sent && (compact || retry.large) && UNCERTAIN_SEND.has(e.code);
        if (!uncertain && !REPLAY_FAILURES.has(e.code)) throw e;
        failures.set(fingerprint(), { scope, code: e.code, expiry: performance.now() + RETRY_WINDOW_MS });
        if (failures.size > 64) failures.delete(failures.keys().next().value);
        if (uncertain) throw e;
        const note = compact ? "插件没有自动重发压缩请求。" : "插件没有另开线程重传历史。";
        throw new RequestError(`${e.message} ${note}`, e.code);
      }
    }
    const created = Math.floor(Date.now() / 1000);
    if (!body.stream) {
      try {
        const r = await run();
        const response = Response.json({ id: r.id, object: "chat.completion", created, model: r.model, choices: [{ index: 0, message: r.message, finish_reason: r.finish }], usage: r.usage });
        trace?.finish(r.message);
        return response;
      } catch (e) { gone.abort(); trace?.finish(null, e); return errorResponse(e); }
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
    const started = performance.now();
    let stage = "prepare", updated = started, limitMs, lastStage, lastNotice, context;
    const status = (value, limit, info) => { stage = value; updated = performance.now(); limitMs = limit; context = info; };
    const beat = setInterval(() => {
      if (closed || signal.aborted) return;
      begin();
      put(": waiting\n\n");
    }, 15_000);
    // Claude can count thinking deltas as generated tokens while waiting.
    // Debounce unchanged stages; SSE comments keep the transport open.
    const notify = progressMs && !jsonFormat(body) && setInterval(() => {
      if (closed || signal.aborted || sent) return;
      const now = performance.now(), seconds = Math.round((now - started) / 1000);
      const label = `${stage}:${context?.retryRead ?? ""}:${context?.reads ?? 0}`;
      if (lastStage === label && now - lastNotice < 59_500) return;
      lastStage = label;
      lastNotice = now;
      const idle = Math.round((now - updated) / 1000);
      const stalled = idle >= 30 && limitMs != null
        ? `，无进展 ${idle}${limitMs ? `/${Math.ceil(limitMs / 1000)}` : ""} 秒` : "";
      begin();
      const retry = context?.retryRead ? `重新读取（上次${readIssues[context.retryRead]}） · ` : "";
      const counts = context ? ` · 计划 ${context.pages} 页，完成 ${context.reads} 次读取` : "";
      chunk({ reasoning_content: `[Perplexity] ${retry}${stages[stage]}${counts} · ${seconds} 秒${stalled}\n` });
    }, progressMs);
    const grow = (text) => { if (text.length > sent.length && text.startsWith(sent)) { begin(); chunk({ content: text.slice(sent.length) }); sent = text; trace?.visible(); } };
    run(grow, begin, status).then((r) => {
      begin();
      const text = r.message.content ?? "";
      if (sent !== text) chunk({ content: text.slice(sent.length) });
      r.message.tool_calls?.forEach((c, index) => chunk({ tool_calls: [{ index, ...c }] }));
      trace?.finish(r.message);
      chunk({}, r.finish);
      if (body.stream_options?.include_usage) put(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: r.usage })}\n\n`);
      put("data: [DONE]\n\n");
    }, (e) => {
      trace?.finish(null, e);
      gone.abort();
      if (!opened) { opened = true; closed = true; open(errorResponse(e)); return; }
      // Some gateway paths forward only the message after hiding progress.
      const { error } = failure(e);
      error.message = `HTTP ${error.status}: ${error.message}`;
      put(`data: ${JSON.stringify({ error })}\n\n`);
    }).finally(() => { clearInterval(beat); clearInterval(notify); if (!closed) { closed = true; ctl.close(); } });
    return ready;
  };
}

// One entry per CLI attempt. A heartbeat or an empty assistant event is not
// user-visible text. Measure from the request, including preparation and retries.
function startTrace(write) {
  const start = performance.now(), elapsed = () => Math.round(performance.now() - start);
  const stats = { historyHits: 0, mediaHits: 0, mediaRetries: 0 };
  let current;
  const visible = () => { stats.firstVisibleMs ??= elapsed(); };
  return {
    stats, elapsed, visible,
    report(entry) {
      if (current) write({ ...current, ...stats, delivery: "retry" });
      current = entry;
    },
    checked({ issue, missing }) {
      if (current) Object.assign(current, { readCheck: issue ?? "ok", missingReadChecks: missing });
    },
    finish(message, error) {
      if (message?.content) visible();
      if (message?.tool_calls?.length) {
        stats.toolReadyMs = elapsed();
        stats.toolCount = message.tool_calls.length;
      }
      const code = error && (/^[a-z_]{1,60}$/.test(error.code ?? "") ? error.code : "internal_error");
      write({ ...(current ?? { at: new Date().toISOString(), outcome: code, attempt: 0 }),
        ...stats, delivery: code ?? "ok", totalMs: elapsed() });
    },
  };
}
