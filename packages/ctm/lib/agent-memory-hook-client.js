'use strict';

// The shared
// client every NATIVE provider bridge (Codex `agent-memory-hook`, Gemini `gemini-hook`,
// Cursor `cursor-hook`) uses to ask CTM for a memory briefing on the user's first turn.
//
// Contract:
//   * one bounded POST to /api/agent-memory/context over the NATIVE `node:http` client;
//   * authenticated with the same runtime bearer every other runtime-bearer client uses
//     (lib/runtime-goal-api.js `resolveRuntimeGoalToken`) — this module adds no new secret surface,
//     and a MISSING bearer makes no request at all (an unauthenticated call is not a memory read);
//   * the port is only ever taken from `CTM_PORT` or the caller's argument, and only as a validated
//     integer in 1..65535. Anything else means "no request" (never a default port, never a throw);
//   * `ctm_session_id` and `process_generation` come from the bridge's OWN environment, never from the
//     hook payload — a provider-supplied session id is a claim, not identity — and the generation must
//     be a strict decimal safe integer (`'1e0'` is not generation 1);
//   * `provider_session_id` is the native hook's own session id, Codex preferring `CODEX_THREAD_ID`
//     (the thread id names the provider transcript; `session_id` can be stale in a resumed process);
//   * any of `agent_id` / `parent_session_id` / `child_session_id` means a child/subagent turn, and a
//     child turn never carries a memory request: the child's scope is the child, and promoting it to
//     the parent would hand it the parent's private context;
//   * the QUERY is the user's own prompt (a string, multiline/tab/Unicode bytes intact, truncated to
//     8000 chars for the query only). The hook payload is never modified, and a non-string prompt is
//     refused rather than stringified into words the user never typed;
//   * `origin: 'native-hook'` marks the authenticated native event so the API can capture first-turn
//     identity from it (lib/api/agent-memory.js);
//   * nothing private is ever logged (no bearer, no query, no recalled context — reason codes only);
//   * the reader is bounded on BOTH sides: at most 65536 response bytes and at most 65536 stdin bytes,
//     counted as BYTES, and the response body must be HTTP 2xx and VALID UTF-8 (a fatal TextDecoder,
//     never a replacing decode) to count as a briefing at all;
//   * every terminal event (end / error / aborted / close, plus the deadline) settles the caller
//     EXACTLY once; cleanup detaches only the listeners this call owns, and a no-op error sink stays
//     attached so a late asynchronous reset can never surface as an unhandled 'error';
//   * the exported helpers NEVER throw and NEVER reject: a failure is an empty notice, because a
//     memory outage may not break the user's prompt.

const http = require('node:http');
const { renderMemoryNotice, REQUESTED_BUDGET } = require('./agent-memory-broker');
const { boundedPromptId } = require('./turn-route-ledger');
const { resolveRuntimeGoalToken } = require('./runtime-goal-api');
// The ONE closed LOCAL carrier-stage vocabulary (pure, no I/O). These are the hook
// client's own transport stages — deliberately NOT the server receipt's stages (a local transport
// failure is not a delivery verdict, and a collected HTTP body is not provider consumption). The
// outcome labels come from the same shared contract, so this module re-implements neither list.
const { sanitizeLocalCarrierStage, sanitizeCarrierOutcome } = require('@memda/shared/agent-memory-delivery-contract');
const envFlags = require('./env-flags');

const DEFAULT_TIMEOUT_MS = 8152; // Outer cap over the broker recall deadline (7,152 = 6,000 + V; V is the verifier p99 plus a 300 ms offset) + 1,000 ms
const MAX_RESPONSE_BYTES = 65536;
const MAX_PROMPT_CHARS = 8000;
const MAX_STDIN_BYTES = 65536;
const MAX_SESSION_ID_CHARS = 256;
const ORIGIN = 'native-hook';
const CONTEXT_PATH = '/api/agent-memory/context';
// The rendered notice budget: 1800 characters for the WHOLE notice including the wrapper. The
// broker owns the constant; this module only enforces it on its own output.
const MAX_NOTICE_CHARS = REQUESTED_BUDGET;
// The DEFAULT cap applies only when the broker's answer names no budget of its own. The
// budget is the broker's own recipe value (1800 for every family, 4000 for owner prose) and it rides
// the response as `notice_budget` — the client compares against the number the server ACTUALLY used
// rather than re-deriving the recipe here, so the two ends can never disagree about which turns are
// allowed a longer notice.
const NOOP = () => {};

// ── local carrier evidence ─────────────────────────────────────────────────────────
// ONE event per call, and only ever this shape: `{ stage, outcome }`. No response body, no query, no
// capability/session id, no token, no exception, no path and no status number can ride it — the stage
// is a fixed literal from the shared closed list, and an unrecognised value is DROPPED rather than
// reported. The reporter is an OBSERVATION: our own or the caller's reporter throwing can never fail
// the user's prompt.
function reportLocalCarrier(report, stage, outcome) {
  const safeStage = sanitizeLocalCarrierStage(stage);
  if (!safeStage) return;
  // The outcome is validated by the SHARED contract rather than by a second inline mapping. A valid
  // value is carried verbatim; anything else (absent, unknown, a non-string) falls back to `failed` —
  // never to `delivered`, which would claim a hand-off nothing observed.
  const safeOutcome = sanitizeCarrierOutcome(outcome) || 'failed';
  try {
    report({ stage: safeStage, outcome: safeOutcome });
  } catch {
    // REPORT: reason code only — a reporter is an observation, never a failure of the turn it observes.
    console.error('[agent-memory] carrier report failed (reason=carrier_report_failed)');
  }
}

// The SAFE DEFAULT reporter: a bounded, fixed line for a FAILED carrier event (the stage literal only —
// never the response, the prompt or a status number) and total silence for a success. A collected HTTP
// body is not evidence that anything consumed the notice, so it is not logged as if it were.
function defaultCarrierReporter(event) {
  if (!event || event.outcome !== 'failed') return;
  console.error(`[agent-memory] memory carrier failed (stage=${event.stage})`);
}

function resolveCarrierReporter(reportCarrier) {
  return typeof reportCarrier === 'function' ? reportCarrier : defaultCarrierReporter;
}

// One reader per supplied env object, so a caller that passes its own env gets flags bound to THAT
// object (lib/env-flags.js#createEnvFlags) instead of the process singleton — and the hot path does
// not rebuild a registry per call. `undefined`/the real process.env keep using the singleton.
const boundReaders = new WeakMap();

function flagsFor(env) {
  if (!env || typeof env !== 'object' || env === process.env) return envFlags;
  let reader = boundReaders.get(env);
  if (!reader) {
    reader = envFlags.createEnvFlags({ env, warn: NOOP });
    boundReaders.set(env, reader);
  }
  return reader;
}

// A port is usable only as a validated integer in 1..65535. `parseInt` is deliberately NOT used: it
// would accept '3456abc' and silently address a different port than the caller meant.
function resolvePort(candidate, env = process.env) {
  const raw = candidate === undefined || candidate === null || candidate === ''
    ? flagsFor(env).strFlag('CTM_PORT', '')
    : candidate;
  const text = typeof raw === 'number' ? String(raw) : String(raw == null ? '' : raw).trim();
  if (!/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

// A strict decimal safe integer, or null — the SAME contract lib/telemetry-receiver.js#safeModelGeneration
// enforces on the server, so the two ends can never disagree about which payloads are provable.
// `Number('1e0')`, `Number(' 1')`, `Number('+1')` and `Number('1.5')` are all refused here rather than
// coerced into a generation the session never had; the text is NOT trimmed (whitespace is a different
// string, not the generation) and a non-string/non-number is refused by the `String` shape check below.
function parseGeneration(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = typeof value === 'number' ? String(value) : value;
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const generation = Number(text);
  return Number.isSafeInteger(generation) ? generation : null;
}

// CTM_SESSION_ID and the model process generation are read from the bridge's environment through the
// one flag parser (lib/env-flags.js) so this file adds no raw `process.env.CTM_*` read. The generation
// is returned as a NUMBER or null — null is the explicit "unknown" the API refuses.
function localIdentity(env = process.env) {
  const flags = flagsFor(env);
  const ctmSessionId = String(flags.strFlag('CTM_SESSION_ID', '') || '').trim();
  return {
    ctm_session_id: bounded(ctmSessionId, MAX_SESSION_ID_CHARS),
    process_generation: parseGeneration(flags.strFlag('CTM_MODEL_PROCESS_GENERATION', '')),
  };
}

function bounded(value, max) {
  const text = value == null ? '' : String(value);
  if (!text || text.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

// The native hook's own provider session id. Codex is the one provider that exposes two spellings of
// it: `CODEX_THREAD_ID` names the transcript the process is actually running, while a `session_id`
// forwarded in the payload can be a stale pre-resume value — so the env thread id WINS for Codex.
function providerSessionId(hook, client, env = process.env) {
  const codexThread = client === 'codex' ? bounded(flagsFor(env).strFlag('CODEX_THREAD_ID', ''), MAX_SESSION_ID_CHARS) : null;
  if (codexThread) return { ok: true, value: codexThread };
  const source = hook && typeof hook === 'object' ? hook : {};
  for (const key of ['session_id', 'thread_id', 'conversation_id']) {
    const value = bounded(source[key], MAX_SESSION_ID_CHARS);
    if (value) return { ok: true, value };
  }
  return { ok: false, reason: 'provider_session_unknown' };
}

// A child/subagent/delegated turn: never a request at all.
function isChildHook(hook) {
  if (!hook || typeof hook !== 'object') return false;
  return Boolean(hook.agent_id || hook.parent_session_id || hook.child_session_id);
}

// The user's prompt, or a typed refusal. A string is the ONLY accepted shape: an object or number is
// a payload we do not understand, and stringifying it would put words in the user's mouth.
function buildPrompt(hook) {
  const raw = hook && typeof hook === 'object' ? hook.prompt : undefined;
  if (typeof raw !== 'string') return { ok: false, reason: 'prompt_not_string' };
  if (!raw.trim()) return { ok: false, reason: 'prompt_empty' };
  return { ok: true, value: truncatePrompt(raw) };
}

// Truncating the QUERY only (the hook's payload is never touched). The cut never splits a surrogate
// pair: half a character is not the user's text, and the query travels as JSON over the wire.
function truncatePrompt(text) {
  if (text.length <= MAX_PROMPT_CHARS) return text;
  let cut = MAX_PROMPT_CHARS;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

// The request body, or a typed refusal. Pure: no I/O.
function buildContextRequest({ hook, client, env = process.env } = {}) {
  const normalizedClient = bounded(client, 32);
  if (!normalizedClient) return { ok: false, reason: 'client_unknown' };
  if (isChildHook(hook)) return { ok: false, reason: 'child_turn' };
  const identity = localIdentity(env);
  if (!identity.ctm_session_id) return { ok: false, reason: 'ctm_session_unknown' };
  const provider = providerSessionId(hook, normalizedClient, env);
  if (!provider.ok) return provider;
  const prompt = buildPrompt(hook);
  if (!prompt.ok) return prompt;
  // The provider's own turn key rides along WHEN IT HAS ONE — Claude Code's `prompt_id`
  // or Codex's `turn_id` — so the route ledger can key its row by the turn the provider actually ran.
  // A provider that names no turn adds no field at all (the body stays byte-identical for it, which is
  // what makes the ledger key an honest ''), and the value is bounded/dropped rather than truncated.
  const turnKey = turnKeyOf(hook);
  return {
    ok: true,
    body: {
      client: normalizedClient,
      ctm_session_id: identity.ctm_session_id,
      provider_session_id: provider.value,
      // A missing generation crosses as `null` (an explicit "unknown"), never as 0 and never as a
      // timestamp: the API refuses an unprovable generation rather than inventing one.
      process_generation: identity.process_generation,
      prompt: prompt.value,
      origin: ORIGIN,
      ...(turnKey ? { prompt_id: turnKey } : {}),
    },
  };
}

// The provider's own turn identity, or '' — the two spellings a native hook payload uses. Never
// generated here: a turn id this process invented would name no turn the provider ever ran.
function turnKeyOf(hook) {
  if (!hook || typeof hook !== 'object') return '';
  for (const key of ['prompt_id', 'turn_id']) {
    const value = boundedPromptId(hook[key]);
    if (value) return value;
  }
  return '';
}

// The bounded response reader: at most MAX_RESPONSE_BYTES collected, then the rest of the channel is
// dropped. Returns null for anything that is not a parseable JSON object.
function parseContextResponse(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a non-JSON body (an HTML error page, an empty 200) is simply no briefing
    return null;
  }
}

/**
 * POST the request and settle EXACTLY once with the response text ('' for every other outcome).
 *
 * Lifecycle rules, in order of what they protect:
 *   * no validated port or no bearer -> NO request;
 *   * only HTTP 2xx counts as a briefing: a 403 whose body pretends `status: "ok"` is refused by the
 *     status line, never by trusting the JSON inside it;
 *   * the body is counted in BYTES and decoded with a FATAL TextDecoder, so an over-cap or malformed
 *     payload is an empty notice rather than a silently repaired one;
 *   * cleanup removes only the listeners THIS call attached, and a no-op 'error' sink stays attached to
 *     the request and the response for their whole life — `req.destroy()` reports ECONNRESET on a
 *     LATER tick, and an 'error' with no listener would take the hook process down;
 *   * a response that arrives after the deadline is dropped and destroyed, never read.
 *
 * The OPTIONAL `reportCarrier` callback receives exactly ONE bounded event per call
 * `{ stage, outcome }` — naming WHERE the local transport stopped (a fixed literal from
 * packages/shared/agent-memory-delivery-contract.js) and whether the HTTP body was collected. It carries no
 * body, query, id, token, exception, path or status number, it never adds an RPC or a retry, and a
 * throwing reporter can neither fail the prompt nor change the resolved string. Absent, the safe
 * default logs a bounded line for a FAILED event only.
 */
function postContext({
  port, body, timeoutMs = DEFAULT_TIMEOUT_MS, token, env = process.env, request = http.request,
  reportCarrier,
} = {}) {
  return new Promise((resolve) => {
    const report = resolveCarrierReporter(reportCarrier);
    // EXACTLY one carrier event per call: the first terminal condition wins, and every later emission
    // (a late reset, a response arriving after the deadline, finish-then-error) is a no-op.
    let carrierReported = false;
    const carrier = (stage, outcome) => {
      if (carrierReported) return;
      carrierReported = true;
      reportLocalCarrier(report, stage, outcome);
    };
    const resolvedPort = resolvePort(port, env);
    const bearer = token === undefined ? resolveRuntimeGoalToken(env) : String(token || '');
    if (resolvedPort === null || !bearer) { carrier('request_unavailable', 'failed'); resolve(''); return; }
    let payload = null;
    // REPORT: an unserializable body is no briefing
    try { payload = JSON.stringify(body); } catch { carrier('request_unavailable', 'failed'); resolve(''); return; }
    let settled = false;
    let timer = null;
    let req = null;
    let res = null;
    const owned = [];
    const listen = (target, name, fn) => { target.on(name, fn); owned.push([target, name, fn]); };
    const detach = () => {
      for (const [target, name, fn] of owned) {
        try { target.removeListener(name, fn); } catch { /* expected: an already-torn-down emitter has nothing to detach */ }
      }
      owned.length = 0;
    };
    // Release our half of the connection: the peer is gone (or the budget is spent), and a half-closed
    // socket left open would hold the hook process's event loop. The response is released first so a
    // stream still mid-flight stops being read instead of draining into nothing.
    const tearDown = () => {
      try { if (res) res.destroy(); } catch { /* expected: destroying an already-destroyed response is a no-op */ }
      try { if (req) req.destroy(); } catch { /* expected: destroying an already-destroyed request is a no-op */ }
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      detach();
      resolve(value);
    };
    try {
      req = request({
        hostname: 'localhost',
        port: resolvedPort,
        path: CONTEXT_PATH,
        method: 'POST',
        // One-shot hook process: never pool a socket that would outlive this single call.
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          authorization: `Bearer ${bearer}`,
        },
      });
    } catch {
      // REPORT: a request that could not even be created is a missing briefing, never a failed prompt.
      carrier('request_unavailable', 'failed');
      finish('');
      return;
    }
    // Attached first and NEVER detached (it is not in `owned`): a late ECONNRESET must find a listener.
    req.on('error', NOOP);
    // Also never detached: a response that arrives AFTER this call settled (deadline, request error, a
    // synchronous end failure) is disposed of here — with its own no-op error sink, so the destroy
    // cannot surface as an unhandled 'error' — and is never collected. Keeping this minimal listener
    // for the request's whole life is what makes that case reachable at all: `finish` detaches the
    // collecting listener below, so its own `settled` branch could never run.
    req.on('response', (response) => {
      if (!settled) return;
      try { response.on('error', NOOP); response.destroy(); } catch { /* expected: an already-torn-down response ignores destroy */ }
    });
    listen(req, 'error', () => { carrier('request_error', 'failed'); finish(''); tearDown(); });
    listen(req, 'timeout', () => { carrier('request_timeout', 'failed'); finish(''); tearDown(); });
    listen(req, 'response', (response) => {
      // A response that arrives after this call settled was already disposed of by the permanent
      // listener above; it is never collected, and never becomes this call's tracked response.
      if (settled) return;
      res = response;
      response.on('error', NOOP);
      const status = Number(response.statusCode) || 0;
      if (status < 200 || status > 299) { carrier('response_status', 'failed'); finish(''); tearDown(); return; }
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '';
      let bytes = 0;
      let done = false;
      const stop = (stage) => {
        if (done) return;
        done = true;
        carrier(stage, 'failed');
        finish('');
        tearDown();
      };
      listen(response, 'data', (chunk) => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        bytes += buf.length;
        if (bytes > MAX_RESPONSE_BYTES) { stop('response_oversize'); return; }
        try {
          text += decoder.decode(buf, { stream: true });
        } catch {
          // expected: invalid UTF-8 is an empty briefing — never a silently replaced character
          stop('response_encoding');
        }
      });
      listen(response, 'end', () => {
        if (done) return;
        done = true;
        let out = text;
        try { out += decoder.decode(); } catch {
          // expected: a truncated multibyte tail is malformed — an empty briefing, and a real local
          // encoding failure that says so instead of looking like an ordinary empty answer
          carrier('response_encoding', 'failed');
          finish('');
          return;
        }
        // The HTTP body was collected. This is the ONLY success stage, and it claims nothing more than
        // that: not that the notice rendered, and not that the provider consumed it.
        carrier('response_complete', 'delivered');
        finish(out);
      });
      listen(response, 'aborted', () => stop('response_aborted'));
      listen(response, 'error', () => stop('response_error')); // a response-level reset is a truncated briefing
      listen(response, 'close', () => stop('response_closed')); // a close before `end` is a truncated response
    });
    timer = setTimeout(() => { carrier('deadline', 'failed'); finish(''); tearDown(); }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    // REPORT: a socket that is already closed at end() is a missing briefing; the tracked request (and
    // whatever response it may still be holding) is cancelled like every other failed path.
    try { req.end(payload); } catch { carrier('request_error', 'failed'); finish(''); tearDown(); }
  });
}

// The notice budget the SERVER used for this turn: a positive safe integer from the response, else
// the conservative default. A missing/unreadable value is the OLD behaviour (the 1800-char code
// budget), never "unbounded" — an unproven claim must not widen what this process prints.
function noticeBudgetFor(result) {
  const budget = Number(result && result.notice_budget);
  return Number.isSafeInteger(budget) && budget > 0 ? budget : REQUESTED_BUDGET;
}

// The one place a broker result becomes stdout text. `ok` with a string context renders through the
// EXISTING broker renderer; every other verdict (refused / empty / degraded / unparseable / over the
// notice budget the response names) is the empty string, i.e. "print nothing". The budget compared
// against is the broker's OWN for this turn: an owner-prose recall legitimately
// exceeds the 1800-char code budget and is delivered, while a turn the broker answered under the code
// budget is still refused above it.
function memoryNoticeFor(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.status !== 'ok' || typeof result.context !== 'string' || !result.context) return '';
  const notice = renderMemoryNotice(result.context);
  if (notice.length > noticeBudgetFor(result)) return '';
  return notice;
}

// The live "Situation" notice the
// server rode on this response as `situation: { text }` (a CTM-authored, ≤700-char text). It is
// INDEPENDENT of the memory briefing — the bridge prints it even when memory returned nothing, was
// disabled or was withheld — and its own bound is the composer's, never this file's. An absent or
// malformed field renders nothing.
function situationTextFor(result) {
  if (!result || typeof result !== 'object') return '';
  const carried = result.situation;
  if (!carried || typeof carried !== 'object') return '';
  return typeof carried.text === 'string' ? carried.text : '';
}

// The one stdout text this bridge prints: the memory notice first, then the situation text, joined by
// a blank line. Either side may be empty; both empty is '' (the literal `{}` the bridge prints).
function joinNotice(memoryNotice, situationText) {
  if (memoryNotice && situationText) return `${memoryNotice}\n\n${situationText}`;
  return memoryNotice || situationText;
}

// A bounded stdin reader for the bridge processes. Reading stops at `max` BYTES: the stream is
// destroyed rather than buffered further, so a runaway payload cannot grow the process's memory. Every
// terminal event (`end`, a `close` without `end`, `error`, `aborted`, the cap) settles exactly once and
// detaches only this call's listeners; `truncated` is what lets a caller distinguish "no payload" from
// "payload too large".
function readBoundedStdin(stream = process.stdin, { max = MAX_STDIN_BYTES } = {}) {
  return new Promise((resolve) => {
    if (!stream || typeof stream.on !== 'function') {
      resolve({ text: '', truncated: false });
      return;
    }
    let text = '';
    let bytes = 0;
    let done = false;
    const owned = [];
    const listen = (name, fn) => { stream.on(name, fn); owned.push([name, fn]); };
    const finish = (truncated) => {
      if (done) return;
      done = true;
      for (const [name, fn] of owned) {
        try { stream.removeListener(name, fn); } catch { /* expected: an unreadable stream has no listeners to drop */ }
      }
      resolve({ text: truncated ? '' : text, truncated });
    };
    if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
    listen('data', (chunk) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > max) {
        try { stream.destroy(); } catch { /* expected: a destroyed stdin has nothing left to stop */ }
        finish(true);
        return;
      }
      text += chunk;
    });
    listen('end', () => finish(false));
    // A provider that closes the pipe without ever signalling `end` is an EOF, not a hang.
    listen('close', () => finish(false));
    listen('error', () => finish(true));
    listen('aborted', () => finish(true));
  });
}

// The whole bridge turn, testable without a provider: read stdin (bounded), build the request, POST
// it, render the notice. Returns the stdout text the bridge should print ('' = print nothing).
async function collectMemoryNotice({
  port, client, stdinText, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, request = http.request,
  reportCarrier,
} = {}) {
  // The SAME optional local-carrier callback the transport uses, forwarded rather than
  // replaced, so a bridge that wants the evidence gets every stage from one place. This function adds
  // only the two stages IT owns (response_parse / notice_render), and only when they really fail.
  const report = resolveCarrierReporter(reportCarrier);
  // `postContext` resolves the SAME '' for "the transport failed" and for "a 2xx body arrived but was
  // empty", so the only honest way to tell them apart WITHOUT widening its string API is its own
  // bounded carrier event: intercept it, forward every event unchanged to the caller/default reporter,
  // and remember whether the HTTP body was actually COLLECTED (`response_complete`). Only then can a
  // missing parse be this layer's OWN failure — an empty 2xx body included. A transport failure
  // already reported its own stage, so it can never pick up a fake `response_parse`.
  let collected = false;
  const forward = (event) => {
    const stage = event && event.stage;
    if (stage === 'response_complete') collected = true;
    reportLocalCarrier(report, stage, event && event.outcome);
  };
  // Validated at this boundary too, not only in the bridges: '3456junk' must never become port 3456.
  if (resolvePort(port, env) === null) { reportLocalCarrier(report, 'request_unavailable', 'failed'); return ''; }
  if (!resolveRuntimeGoalToken(env)) { reportLocalCarrier(report, 'request_unavailable', 'failed'); return ''; }
  let hook = null;
  try {
    hook = stdinText ? JSON.parse(stdinText) : {};
  } catch {
    // expected: a provider that hands us non-JSON gets no briefing (never an error on the user's turn)
    return '';
  }
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return '';
  const built = buildContextRequest({ hook, client, env });
  if (!built.ok) return '';
  let result = null;
  let text = '';
  try {
    text = await postContext({ port, body: built.body, timeoutMs, env, request, reportCarrier: forward });
    result = parseContextResponse(text);
  } catch {
    // REPORT: postContext resolves rather than rejects, so this is belt-and-braces only.
    return '';
  }
  // A 2xx body that was COLLECTED but is not a JSON object is this layer's own parse failure — and an
  // EMPTY collected body is exactly that, not an indistinguishable twin of a transport failure. A
  // transport failure never sets `collected`, so it keeps its own single stage and gains nothing here.
  if (collected && !result) reportLocalCarrier(report, 'response_parse', 'failed');
  const notice = memoryNoticeFor(result);
  // The one render failure this layer can observe: `ok` WITH context, which the renderer still refused
  // (the notice is over its own character budget). A valid empty/refused/degraded result renders
  // nothing by design and is NOT a failure.
  if (!notice && result && result.status === 'ok' && typeof result.context === 'string' && result.context) {
    reportLocalCarrier(report, 'notice_render', 'failed');
  }
  // The situation text is joined AFTER the memory notice, never counted against its budget. It
  // reaches the provider even when the memory notice rendered nothing.
  return joinNotice(notice, situationTextFor(result));
}

module.exports = {
  resolvePort,
  parseGeneration,
  localIdentity,
  providerSessionId,
  isChildHook,
  buildPrompt,
  buildContextRequest,
  parseContextResponse,
  postContext,
  memoryNoticeFor,
  situationTextFor,
  joinNotice,
  noticeBudgetFor,
  turnKeyOf,
  readBoundedStdin,
  collectMemoryNotice,
  defaultCarrierReporter,
  CONTEXT_PATH,
  ORIGIN,
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_PROMPT_CHARS,
  MAX_STDIN_BYTES,
  MAX_NOTICE_CHARS,
};
