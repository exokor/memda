'use strict';

// The chrome-door HTTP surface — the loopback routes the `ctm-chrome` stdio shim
// forwards to.
//
//   GET  /api/chrome-door/tools   -> 200 { ok:true, tools: McpTool[] }        (this session's grant)
//                                 -> 200 { ok:false, error: { code, message, fix? } }
//   POST /api/chrome-door/call    body { tool, arguments? } (<= 256 KiB)
//                                 -> 200 { ok:true, content, isError?, truncated? }
//                                 -> 200 { ok:false, error: { code, message, origin?, pendingId?, fix? } }
//   GET  /api/chrome-door/status  -> 200 { ok:true, status: { userEnabled, port, listening, userDataDir } }
//                                 -> 200 { ok:false, error: { code, message, fix? } }
//
//
//   GET  /api/chrome-door/tools   -> 200 { ok:true, tools:[capture_page, browser_status, …ownerTools],
//                                           ownerLane: { ok:true } | { ok:false, code, message, fix? } }
//                                 (an invalid token / a disabled door keeps today's 401/`chrome_door_disabled`
//                                  refusal — listing tools is NOT a need, so nothing is reported here)
//   POST /api/chrome-door/call    `capture_page` / `browser_status` are served LOCALLY on every machine
//                                 (host or box) and NEVER travel the box lane or the executor. Any other
//                                 tool is the owner-Chrome lane, unchanged.
//   POST /api/chrome-door/need    the CLI half: loopback-only, token OPTIONAL, body <= 4 KiB
//                                 `{ ok?:true, code?, message?, fix?, source:'cli', sessionId? }` ->
//                                 reportNeed / reportSuccess({ code:'local', source:'cli' }), `{ ok:true }`;
//                                 rate-limited to 30 requests/minute per process (429 beyond).
//
// AUTH. Two independent facts, both required:
//
//   1. the request is loopback by PROVENANCE (`packages/shared/request-provenance.js#isLoopbackRequest` — a
//      loopback socket peer with no proxy/tunnel marker, a loopback Host, and no plugin/relay ingress
//      mark), and
//   2. `X-CTM-Chrome-Token` resolves to a live session through lib/chrome-door/tokens.js.
//
// Either failure is `chrome_token_invalid` with HTTP 401. The token IS the caller's identity: a
// `session` field in the body is IGNORED ("identity by capability file, not argument"), which is
// what stops a caller from naming another session and reading its pages.
//
// The auth-rules row for all four routes is `loopbackOnly` with NO scope widening beyond
// `read`/`admin` (lib/auth-rules/init/02.js; the `/api/chrome-door/need` row is appended in
// lib/auth-rules/init/03.js, so the frozen rules array in 02.js keeps its own line budget), so a
// non-loopback caller is refused by the wall before this handler runs (403 `loopback_only`) and the
// census reads `loopback-only`.
//
// LOCAL LANE (lead decision). `capture_page` / `browser_status` are served on EVERY machine by
// SPAWNING packages/ctm/bin/ctm-screenshot.js as an async child process
// (lib/chrome-door/local-capture-runner.js). This module therefore requires NO lib/local-browser/*
// module: those are CLI-only (their sync fs probes and multi-megabyte CDP frames are the typing-freeze
// class), and the child boundary is what keeps them off the server main thread.
//
// LANES. The door runs on EVERY machine; the CHROME runs on exactly one.
//
//   host-local  this machine is the Chrome host (`lib/hub-bridge-ops.js#isChromeHost`) -> drive the
//               door executor DIRECTLY (`lib/hub-bridge-ops.js#chromeExecutorFor`) with this machine's
//               own instance id (the ONE "self" helper the bridge already uses,
//               `lib/hub-bridge.js#selfIdentity`).
//   box         any other machine -> frame `mcp.list` / `mcp.call` (args `{ server:'chrome-devtools' }`)
//               and `chrome.status` over the SAME internal path `POST /api/hub-bridge/call` uses —
//               `lib/hub-bridge-box.js#call({ callerSessionId, op, args })`, which is the box lane's
//               own `call` dep wired in server/init/13.js. Lane selection here is a CALL to that
//               primitive, never a re-implementation of it.
//
// FLAG. `CTM_CHROME_DOOR`, read through lib/env-flags.js (`boolFlag`), default ON. `'0'` makes
// every route answer `chrome_door_disabled` and nothing is mounted on the caller's side.
//
// Everything is injectable (`configure`), so the integration test drives the handlers directly with a
// stub executor, a stub token store and a stub box lane and never binds 3456/3457 or the owner's
// Chrome. (Its one end-to-end case deliberately uses the production runner against a throwaway page on
// an ephemeral 127.0.0.1 port, which launches a DISPOSABLE headless browser — never the owner's.)

const { registerApiRoutes } = require('../api-router');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { boolFlag } = require('../env-flags');
const { localTools, isLocalTool, isCapturePage, isBrowserStatus } = require('../chrome-door/local-tools');
// (lead decision): the local lane drives the CLI as an async CHILD PROCESS. This
// module must never require lib/local-browser/* — those are CLI-only modules (sync fs probes +
// multi-megabyte CDP frames), and requiring them here is exactly the main-thread typing-freeze class
// lib/main-thread-lint-exemptions.json's `cliOnlyModules` list exists to catch.
const localCaptureRunner = require('../chrome-door/local-capture-runner');

const SERVER = 'chrome-devtools';
const TOKEN_HEADER = 'x-ctm-chrome-token';
// The same ARGS_MAX_BYTES the bridge lane enforces, so a body this route accepts can never be
// refused one hop later for being too large.
const MAX_BODY_BYTES = 256 * 1024;

// Inline an image block only while its base64 stays under this; above it the call answers the
// text block alone and says the file holds the full image ("downscaled to fit" is the capture
// module's business — the door never adds a resize dependency).
const MAX_INLINE_BASE64 = 5 * 1024 * 1024;

// "When": a door call that ends in one of these codes is a NEED and is reported once (the
// notification module owns the 12 h dedupe). Listing tools is explicitly NOT a need.
// `chrome_remote_debugging_off` is lib/chrome-door/executor.js's own code for "the owner's Chrome has
// remote debugging off" (`chrome_remote_debugging_off`).
const NEED_CODES = new Set([
  'local_browser_missing',
  'chrome_host_ambiguous',
  'chrome_host_unreachable',
  'chrome_remote_debugging_off',
]);

// The CLI's need route — loopback-only, token optional, a small body, and a simple
// per-process rate cap so a runaway shell loop cannot spam the feed.
const NEED_MAX_BODY_BYTES = 4 * 1024;
const NEED_RATE_MAX = 30;
const NEED_RATE_WINDOW_MS = 60 * 1000;
let _needWindowStart = 0;
let _needCount = 0;

// The lane codes that mean "the host could not be reached at all" (the `chrome_host_unreachable`).
const UNREACHABLE_LANE_CODES = new Set([
  'hub_unreachable',
  'machine_unreachable',
  'hub_ambiguous',
  'hub_no_lane',
  'no_hub',
  'timeout',
  'chrome_call_timeout',
]);

let _deps = null;
let _registered = false;

/**
 * Configure the module. Mirrors lib/api/hub-bridge.js: a SPARSE merge, so a later partial `configure`
 * (a test wiring only its own response capture) never erases what an entrypoint already wired.
 */
function configure(deps = {}) {
  _deps = { ...(_deps || {}) };
  for (const [key, value] of Object.entries(deps || {})) {
    if (value !== undefined) _deps[key] = value;
  }
  return _deps;
}

/** Reset every seam (tests only). */
function _resetForTests() {
  _deps = null;
  _needWindowStart = 0;
  _needCount = 0;
}

/** The flag, read at CALL time so a test can flip CTM_CHROME_DOOR per-process. */
function enabled() {
  if (_deps && typeof _deps.enabled === 'function') return _deps.enabled() !== false;
  return boolFlag('CTM_CHROME_DOOR', true);
}

/** The session token store; production is the one process-wide store. */
function tokenStore() {
  if (_deps && _deps.tokenStore) return _deps.tokenStore;
  return require('../chrome-door/tokens').chromeTokenStore();
}

/** This machine's own instance id — the SAME helper the bridge lane names "self" with. */
function selfInstanceId() {
  if (_deps && typeof _deps.selfInstanceId === 'function') return String(_deps.selfInstanceId() || '');
  try {
    return String(require('../hub-bridge').selfIdentity().instanceId || '');
  } catch {
    return ''; // REPORT via an empty id: the executor keeps its own ownership table either way
  }
}

/** Is this machine the one that owns the owner's Chrome? */
function isChromeHost() {
  if (_deps && typeof _deps.isHost === 'function') return _deps.isHost() !== false;
  return require('../hub-bridge-ops').isChromeHost() !== false;
}

/** Host lane: the door executor (`lib/hub-bridge-ops.js#chromeExecutorFor`). */
function executor() {
  if (_deps && _deps.executor) return _deps.executor;
  return require('../hub-bridge-ops').chromeExecutorFor();
}

/** Box lane: the ONE internal call path `POST /api/hub-bridge/call` uses. */
function callBridge(options) {
  if (_deps && typeof _deps.callBridge === 'function') return _deps.callBridge(options);
  return require('../hub-bridge-box').call(options);
}

/** Host lane: the status probe. */
function statusProbe() {
  if (_deps && typeof _deps.status === 'function') return _deps.status({});
  return require('../chrome-door/status').chromeStatus();
}

/**
 * The local capture seam — `lib/chrome-door/local-capture-runner.js#runLocalCapture`, i.e. one
 * async CLI child process. A test injects its stub through `configure({ runLocalCapture })`.
 */
function runLocalCaptureDep() {
  if (_deps && typeof _deps.runLocalCapture === 'function') return _deps.runLocalCapture;
  return localCaptureRunner.runLocalCapture;
}

/** The local browser resolver — the CLI's `--status --json`, through the same runner. */
function runLocalStatusDep() {
  if (_deps && typeof _deps.runLocalStatus === 'function') return _deps.runLocalStatus;
  return localCaptureRunner.runLocalStatus;
}

/** The need-notification module (another worker's file), lazily required, never fatal. */
function notifyModule() {
  if (_deps && _deps.needNotify) return _deps.needNotify;
  try {
    return require('../local-browser/need-notify');
  } catch (error) {
    // REPORT: a missing notifier must never break a door call — the call's own answer is unaffected.
    console.warn(`[chrome-door] need-notify unavailable: ${error && error.message ? error.message : error}`);
    return null;
  }
}

/** Which hub the box lane should pin to (lib/chrome-door/hub-choice.js). */
function resolveDoorHub({ sessionId, op }) {
  if (_deps && typeof _deps.resolveHub === 'function') return _deps.resolveHub({ sessionId, op });
  try {
    const hubChoice = require('../chrome-door/hub-choice');
    return hubChoice.chooseHub({
      listHubs: () => require('../hub-bridge-box').listHubs(),
      probeHub: (hub) => callBridge({
        callerSessionId: sessionId,
        op: 'chrome.status',
        args: {},
        machine: hub.hubInstanceId,
        deadlineMs: hubChoice.PROBE_TIMEOUT_MS,
        source: 'chrome-door',
      }),
    });
  } catch (error) {
    // REPORT: no choice machinery is no ambiguity to resolve — the box lane's own rules stand.
    console.warn(`[chrome-door] hub choice unavailable: ${error && error.message ? error.message : error}`);
    return { ok: true, machine: null };
  }
}

/** The injected clock (tests pin the need-rate window without waiting a minute). */
function _nowMs() {
  return _deps && typeof _deps.now === 'function' ? Number(_deps.now()) : Date.now();
}

/** One rolling-minute counter; false means the caller is over the cap (-> 429). */
function _needAllowed() {
  const now = _nowMs();
  if (now - _needWindowStart >= NEED_RATE_WINDOW_MS) {
    _needWindowStart = now;
    _needCount = 0;
  }
  _needCount += 1;
  return _needCount <= NEED_RATE_MAX;
}

function _send(res, statusCode, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, statusCode, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

/** The one refusal shape: `{ ok:false, error:{ code, message, …riders } }`. */
function _refuse(res, statusCode, code, message, riders) {
  return _send(res, statusCode, { ok: false, error: Object.assign({ code, message }, riders || {}) });
}

/**
 * Read the request body, or null when it is malformed / over the cap. `over` tells the caller which
 * refusal to send. Never rejects.
 */
async function _readBody(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') {
    try {
      const parsed = await _deps.readJsonRequestBody(req);
      return parsed && typeof parsed === 'object' ? { body: parsed } : { body: {} };
    } catch (error) {
      // HANDLE: the injected reader names its own two refusals; anything else is "not a body this
      // route can parse" (REPORTed by the 400 the caller sends).
      return { failure: error && error.code === 'body_too_large' ? 'too_large' : 'invalid_json' };
    }
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return { failure: 'too_large' };
      chunks.push(chunk);
    }
  } catch (error) {
    // REPORT via invalid_json: a body stream that errors mid-read is not a body this route can parse
    console.warn(`[chrome-door] request body read failed: ${error && error.message ? error.message : error}`);
    return { failure: 'invalid_json' };
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return { body: {} };
  try {
    const parsed = JSON.parse(raw);
    return { body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    // expected: the bytes are not JSON — the caller answers 400 `chrome_arg_refused`
    return { failure: 'invalid_json' };
  }
}

/**
 * The two gates every route shares. Returns `{ sessionId }` when the caller is admitted, or
 * null after the refusal has been SENT (the handler then just returns).
 */
async function _admit(req, res) {
  if (!enabled()) {
    _refuse(res, 200, 'chrome_door_disabled', 'CTM_CHROME_DOOR=0 on this machine');
    return null;
  }
  // The provenance primitive, never a raw address. A socket marked as plugin/relay ingress is
  // never loopback (packages/shared/request-provenance.js#isLoopbackRequest), so a relay-delivered request
  // cannot ride the door even when its TCP peer looks like 127.0.0.1.
  if (!isLoopbackRequest(req)) {
    _refuse(res, 401, 'chrome_token_invalid', 'the chrome door is loopback-only; the caller is not a local request');
    return null;
  }
  const token = String((req && req.headers && req.headers[TOKEN_HEADER]) || '').trim();
  let sessionId = null;
  if (token) {
    try {
      sessionId = await tokenStore().resolve(token);
    } catch (error) {
      // REPORT via the 401 below: an unreadable token store proves nothing about the caller
      console.warn(`[chrome-door] token resolve failed: ${error && error.message ? error.message : error}`);
      sessionId = null;
    }
  }
  if (!sessionId) {
    _refuse(res, 401, 'chrome_token_invalid', 'X-CTM-Chrome-Token is missing or does not name a live session');
    return null;
  }
  return { sessionId: String(sessionId) };
}

/**
 * Error mapping from the BOX lane. The hub's own refusal codes are REWRITTEN into the door's
 * vocabulary so the shim renders one code set whatever lane answered: a missing browser grant becomes
 * `chrome_grant_required` (keeping `pendingId`, which is what the approval card needs), an unreachable
 * or timed-out host becomes `chrome_host_unreachable`, and `hub_busy` stays `hub_busy` (it is
 * transient and says "retry", not "fix something"). An executor code (`chrome_*`) passes through with
 * its `origin`/`arg` riders — the lane frames them on the thrown error (lib/hub-bridge.js).
 */
function laneRefusal(reply) {
  const error = (reply && reply.error) || {};
  const code = String(error.code || 'chrome_host_unreachable');
  const message = String(error.message || code);
  if (code === 'hub_grant_required') {
    const riders = {};
    if (error.pendingId !== undefined) riders.pendingId = error.pendingId;
    if (error.tier !== undefined) riders.tier = error.tier;
    return { code: 'chrome_grant_required', message, riders };
  }
  if (code === 'hub_busy') return { code: 'hub_busy', message, riders: {} };
  if (UNREACHABLE_LANE_CODES.has(code)) return { code: 'chrome_host_unreachable', message, riders: {} };
  const riders = {};
  if (error.origin !== undefined) riders.origin = error.origin;
  if (error.arg !== undefined) riders.arg = error.arg;
  if (error.fix !== undefined) riders.fix = error.fix;
  // An executor code already speaks the door's vocabulary; anything else is passed through unchanged
  // rather than flattened, so a lane fault a future version invents is visible instead of masked.
  return { code, message, riders };
}

/**
 * "When": report one need, or one success, through the notification module. Both are best-effort
 * — a notifier that throws or is absent never changes the door's own answer (REPORT via console.warn).
 */
async function _forwardNeed(payload) {
  const notify = notifyModule();
  if (!notify || typeof notify.reportNeed !== 'function') return;
  try {
    await notify.reportNeed(payload);
  } catch (error) {
    // REPORT: the need already reached the caller as the tool result; the feed is best-effort.
    console.warn(`[chrome-door] reportNeed failed: ${error && error.message ? error.message : error}`);
  }
}

async function _forwardSuccess(payload) {
  const notify = notifyModule();
  if (!notify || typeof notify.reportSuccess !== 'function') return;
  try {
    await notify.reportSuccess(payload);
  } catch (error) {
    // REPORT: a failed success report is not the caller's problem.
    console.warn(`[chrome-door] reportSuccess failed: ${error && error.message ? error.message : error}`);
  }
}

/** Report a door call's failure — ONLY for the unavailable codes (the notifier owns the dedupe). */
async function _reportNeed({ code, message, fix, sessionId, tool }) {
  if (!NEED_CODES.has(String(code))) return;
  await _forwardNeed({ code, message, fix, sessionId, source: 'door', tool });
}

/** Report a door call's success so the notifier can clear the machine's dedupe key. */
async function _reportSuccess({ code, sessionId, tool }) {
  await _forwardSuccess({ code, source: 'door', sessionId, tool });
}

/**
 * The MCP snake_case arguments as the capture module's camelCase seam. `out_path` is
 * deliberately NOT mapped: the MCP caller is an agent, and a caller-chosen absolute write path would
 * let any session holding the door token overwrite any file the CTM user can write with PNG bytes.
 * The capture lands under the CTM data dir (`<dataDir>/screenshots/<session>/…`) instead; the CLI
 * still accepts `--out` for a shell user.
 */
function mapCaptureArgs(args = {}) {
  const out = {};
  if (args.url !== undefined) out.url = args.url;
  if (args.viewport !== undefined) out.viewport = args.viewport;
  if (args.full_page !== undefined) out.fullPage = args.full_page;
  if (args.wait_for !== undefined) out.waitFor = args.wait_for;
  if (args.steps !== undefined) out.steps = args.steps;
  if (args.color_scheme !== undefined) out.colorScheme = args.color_scheme;
  return out;
}

/**
 * Serve `capture_page` LOCALLY (this machine's disposable headless browser, reached through the
 * async CLI runner) — never the box lane, never the owner's Chrome executor. Answers the door's
 * `{ ok:true, content }` shape, or a flat refusal `{ ok:false, code, message, riders }` (riders carry
 * `fix`).
 */
async function serveCapturePage(sessionId, args) {
  let outcome;
  try {
    outcome = await runLocalCaptureDep()({ ...mapCaptureArgs(args), sessionId: String(sessionId) });
  } catch (error) {
    // REPORT via a named code: a capture seam that throws is still answerable.
    console.warn(`[chrome-door] capturePage threw: ${error && error.message ? error.message : error}`);
    return { ok: false, code: 'chrome_call_failed', message: String((error && error.message) || error), riders: {} };
  }
  if (!outcome || outcome.ok !== true) {
    const code = String((outcome && outcome.code) || 'chrome_call_failed');
    const message = String((outcome && outcome.message) || code);
    const riders = {};
    if (outcome && outcome.fix !== undefined) riders.fix = outcome.fix;
    return { ok: false, code, message, riders };
  }
  const base64 = Buffer.isBuffer(outcome.png) ? outcome.png.toString('base64') : String(outcome.png || '');
  const kb = Math.max(1, Math.round(Number(outcome.bytes || base64.length) / 1024));
  const saved = `saved: ${outcome.path} (${outcome.width}x${outcome.height}@${outcome.deviceScaleFactor}, ${kb} KB)`;
  const content = base64.length <= MAX_INLINE_BASE64
    ? [{ type: 'image', mimeType: 'image/png', data: base64 }, { type: 'text', text: saved }]
    : [{ type: 'text', text: `${saved} — image too large to inline; the file holds the full image` }];
  return { ok: true, content, lane: 'local', path: outcome.path };
}

/** `browser_status` — the local browser, the owner lane's state, and the CLI line. Never refuses. */
async function serveBrowserStatus(sessionId) {
  const lines = [];
  let browser = null;
  try {
    browser = await runLocalStatusDep()();
  } catch (error) {
    // REPORT via the missing-browser line: an unresolvable browser is the same story to the caller.
    console.warn(`[chrome-door] local browser status threw: ${error && error.message ? error.message : error}`);
    browser = null;
  }
  if (browser && browser.ok === true) {
    lines.push(`local browser: ${browser.path} (source: ${browser.source})`);
  } else {
    const code = String((browser && browser.code) || 'local_browser_missing');
    const message = String((browser && browser.message) || 'no Chromium-family browser found');
    lines.push(`local browser: ${code}: ${message}${browser && browser.fix ? ` Fix: ${browser.fix}` : ''}`);
  }
  const owner = await doorTools(sessionId);
  if (owner.ok) {
    lines.push(`owner Chrome lane: ok (${(owner.tools || []).length} tools)`);
  } else {
    const fix = owner.riders && owner.riders.fix ? ` Fix: ${owner.riders.fix}` : '';
    lines.push(`owner Chrome lane: ${owner.code}: ${owner.message}${fix}`);
  }
  lines.push('From a shell: node packages/ctm/bin/ctm-screenshot.js <url> --viewport phone');
  return { ok: true, content: [{ type: 'text', text: lines.join('\n') }], lane: 'local' };
}

/** A call routes to the local lane for the two local tools, else to the owner-Chrome lane. */
async function serveCall({ sessionId, tool, args }) {
  if (isCapturePage(tool)) return serveCapturePage(sessionId, args);
  if (isBrowserStatus(tool)) return serveBrowserStatus(sessionId);
  const outcome = await doorCall({ sessionId, tool, args });
  return outcome.ok ? { ...outcome, lane: 'owner' } : outcome;
}

/** The box lane: one op through lib/hub-bridge-box.js#call — the same path /api/hub-bridge/call uses. */
async function runBoxLane({ op, sessionId, args }) {
  // Pin the call to the hub the door chose when several are connected, so the
  // `hub_ambiguous` cannot hide the owner lane; with one hub (or none) nothing is pinned and this is
  // byte-for-byte today's call.
  const choice = await resolveDoorHub({ sessionId, op });
  if (choice && choice.ok === false) {
    const riders = choice.fix ? { fix: choice.fix } : {};
    return { ok: false, code: choice.code, message: choice.message, riders };
  }
  const machine = choice && choice.ok === true && choice.machine ? { machine: choice.machine } : {};
  let reply = null;
  try {
    // The frame names its
    // sender, so an ask this call raises on the serving machine records `source:'chrome-door'` and
    // the "which session polls the tool list?" question is a lookup, not a guess. Diagnostic only —
    // the bridge never reads it for a decision.
    reply = await callBridge({ callerSessionId: sessionId, op, args, ...machine, source: 'chrome-door' });
  } catch (error) {
    // REPORT: the lane's own contract is "never rejects"; a throw is answered as unreachable.
    console.warn(`[chrome-door] box lane ${op} threw: ${error && error.message ? error.message : error}`);
    reply = { ok: false, error: { code: 'hub_unreachable', message: String((error && error.message) || error) } };
  }
  if (!reply || reply.ok !== true) return { ok: false, ...laneRefusal(reply) };
  return { ok: true, result: reply.result === undefined ? null : reply.result };
}

/** The tools lane: host-local executor, else `mcp.list` framed to the host. */
async function doorTools(sessionId) {
  if (isChromeHost()) {
    const outcome = await executor().listTools({ machineId: selfInstanceId(), callerSessionId: sessionId });
    if (outcome && outcome.ok === true) return { ok: true, tools: outcome.tools || [] };
    return { ok: false, ...laneRefusal(outcome) };
  }
  const lane = await runBoxLane({ op: 'mcp.list', sessionId, args: { server: SERVER } });
  if (!lane.ok) return lane;
  const result = lane.result || {};
  return { ok: true, tools: Array.isArray(result.tools) ? result.tools : [] };
}

/** The call lane: host-local executor, else `mcp.call` framed to the host. */
async function doorCall({ sessionId, tool, args }) {
  if (isChromeHost()) {
    const outcome = await executor().call({ machineId: selfInstanceId(), callerSessionId: sessionId, tool, args });
    if (outcome && outcome.ok === true) {
      const out = { ok: true, content: outcome.content, isError: outcome.isError };
      if (outcome.truncated) out.truncated = true;
      return out;
    }
    return { ok: false, ...laneRefusal(outcome) };
  }
  const lane = await runBoxLane({ op: 'mcp.call', sessionId, args: { server: SERVER, tool, arguments: args } });
  if (!lane.ok) return lane;
  const result = lane.result || {};
  const out = { ok: true, content: result.content, isError: result.isError };
  if (result.truncated) out.truncated = true;
  return out;
}

/** The status lane: host-local probe, else `chrome.status` framed to the host. */
async function doorStatus(sessionId) {
  if (isChromeHost()) {
    try {
      return { ok: true, status: await statusProbe() };
    } catch (error) {
      // REPORT: the host's own probe could not answer — the same code the lane answers for an
      // unreachable host, so the shim renders one refusal whatever leg failed
      return { ok: false, code: 'chrome_host_unreachable', message: String((error && error.message) || error), riders: {} };
    }
  }
  // The frame carries the TOKEN's session, exactly like the tools/call legs: the hub checks that the
  // caller session is one of the calling machine's own, so an empty id would be refused there.
  const lane = await runBoxLane({ op: 'chrome.status', sessionId, args: {} });
  if (!lane.ok) return lane;
  return { ok: true, status: lane.result };
}

/**
 * `GET /api/chrome-door/tools`. The two LOCAL tools are ALWAYS listed, whatever the owner
 * lane answers — an unreachable/ambiguous owner lane is carried in `ownerLane` instead of hiding the
 * whole list (the tool always appears; the cause rides alongside it).
 */
async function handleTools(req, res) {
  const admitted = await _admit(req, res);
  if (!admitted) return true;
  const owner = await doorTools(admitted.sessionId);
  const tools = localTools();
  let ownerLane;
  if (owner.ok) {
    ownerLane = { ok: true };
    tools.push(...(owner.tools || []));
  } else {
    ownerLane = { ok: false, code: owner.code, message: owner.message };
    if (owner.riders && owner.riders.fix !== undefined) ownerLane.fix = owner.riders.fix;
  }
  return _send(res, 200, { ok: true, tools, ownerLane });
}

/**
 * `POST /api/chrome-door/call`. The body's `session` — and any other identity-shaped field — is
 * deliberately unread: the token admitted above is the only identity this route knows.
 */
async function handleCall(req, res) {
  const admitted = await _admit(req, res);
  if (!admitted) return true;
  const read = await _readBody(req);
  if (read.failure === 'too_large') {
    return _refuse(res, 413, 'chrome_arg_refused', `request body exceeds ${MAX_BODY_BYTES} bytes`);
  }
  if (read.failure === 'invalid_json') {
    return _refuse(res, 400, 'chrome_arg_refused', 'request body is not valid JSON');
  }
  const body = read.body || {};
  const tool = String(body.tool || '');
  if (!tool) return _refuse(res, 200, 'chrome_tool_refused', 'tool is required');
  const args = body.arguments && typeof body.arguments === 'object' ? body.arguments : {};
  const outcome = await serveCall({ sessionId: admitted.sessionId, tool, args });
  if (!outcome.ok) {
    // "When": a call ending in one of the unavailable codes is a need — reported once (the
    // notification module owns the 12 h dedupe). A successful CALL is the success signal, EXCEPT
    // browser_status: it is a status read that can succeed while the owner lane is down, so it must
    // never clear the owner lane's key (it still reports its own failure path as a need).
    await _reportNeed({
      code: outcome.code,
      message: outcome.message,
      fix: outcome.riders && outcome.riders.fix,
      sessionId: admitted.sessionId,
      tool,
    });
    return _refuse(res, 200, outcome.code, outcome.message, outcome.riders);
  }
  if (!isBrowserStatus(tool)) {
    await _reportSuccess({ code: isLocalTool(tool) ? 'local' : 'owner', sessionId: admitted.sessionId, tool });
  }
  const payload = { ok: true, content: outcome.content, isError: outcome.isError };
  if (outcome.truncated) payload.truncated = true;
  return _send(res, 200, payload);
}

/**
 * Read the `/need` body (<= NEED_MAX_BODY_BYTES), or null with a `failure` the caller turns into a
 * refusal. Separate from `_readBody` because the CLI's cap (4 KiB) is much smaller than the call
 * route's 256 KiB.
 */
async function _readNeedBody(req) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > NEED_MAX_BODY_BYTES) return { failure: 'too_large' };
      chunks.push(chunk);
    }
  } catch (error) {
    // REPORT via invalid_json: a body stream that errors mid-read is not a body this route can parse.
    console.warn(`[chrome-door] need body read failed: ${error && error.message ? error.message : error}`);
    return { failure: 'invalid_json' };
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return { body: {} };
  try {
    const parsed = JSON.parse(raw);
    return { body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    // expected: the bytes are not JSON — the caller answers 400 `chrome_arg_refused`
    return { failure: 'invalid_json' };
  }
}

/**
 * `POST /api/chrome-door/need` — the CLI half ("The CLI posts its unavailable codes
 * to POST /api/chrome-door/need so the same dedupe applies"). Loopback-only like its three siblings,
 * but the token is OPTIONAL: the CLI has no capability file and reports only an unavailable code.
 */
async function handleNeed(req, res) {
  if (!enabled()) {
    return _refuse(res, 200, 'chrome_door_disabled', 'CTM_CHROME_DOOR=0 on this machine');
  }
  // Same provenance gate as _admit — a plugin/relay-ingress socket is never loopback.
  if (!isLoopbackRequest(req)) {
    return _refuse(res, 401, 'chrome_token_invalid', 'the chrome door is loopback-only; the caller is not a local request');
  }
  if (!_needAllowed()) {
    return _refuse(res, 429, 'chrome_need_rate_limited', `more than ${NEED_RATE_MAX} need reports in ${NEED_RATE_WINDOW_MS / 1000} s`);
  }
  const read = await _readNeedBody(req);
  if (read.failure === 'too_large') {
    return _refuse(res, 413, 'chrome_arg_refused', `request body exceeds ${NEED_MAX_BODY_BYTES} bytes`);
  }
  if (read.failure === 'invalid_json') {
    return _refuse(res, 400, 'chrome_arg_refused', 'request body is not valid JSON');
  }
  const body = read.body || {};
  const sessionId = body.sessionId === undefined || body.sessionId === null ? '' : String(body.sessionId);
  // The CLI's source is fixed here — a body field can never claim to be the door. `ok:true` (or a
  // body with no code) is the success signal; anything with a code is a need.
  if (body.ok === true || !body.code) {
    await _forwardSuccess({ code: 'local', source: 'cli', sessionId });
  } else {
    await _forwardNeed({ code: String(body.code), message: body.message, fix: body.fix, sessionId, source: 'cli' });
  }
  return _send(res, 200, { ok: true });
}

/** `GET /api/chrome-door/status`: served through the SAME lane logic as the two above. */
async function handleStatus(req, res) {
  const admitted = await _admit(req, res);
  if (!admitted) return true;
  const outcome = await doorStatus(admitted.sessionId);
  if (!outcome.ok) return _refuse(res, 200, outcome.code, outcome.message, outcome.riders);
  return _send(res, 200, { ok: true, status: outcome.status });
}

// Idempotent, the same shape as lib/api/hub-bridge-demand.js#register: this module is composed from
// lib/api/hub-bridge.js#register() AND is reachable on its own (tools/generate-route-golden.js calls
// every lib/api/*.js register() in turn), so a second call must be a no-op rather than a
// duplicate-exact-route throw out of ApiRouter.
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('chrome-door', [
    { method: 'GET', path: '/api/chrome-door/tools', handler: (req, res) => handleTools(req, res) },
    { method: 'POST', path: '/api/chrome-door/call', handler: (req, res) => handleCall(req, res) },
    { method: 'GET', path: '/api/chrome-door/status', handler: (req, res) => handleStatus(req, res) },
    { method: 'POST', path: '/api/chrome-door/need', handler: (req, res) => handleNeed(req, res) },
  ]);
}

function _resetRegistrationForTests() {
  _registered = false;
}

module.exports = {
  register,
  configure,
  _resetForTests,
  _resetRegistrationForTests,
  handleTools,
  handleCall,
  handleStatus,
  handleNeed,
  doorTools,
  doorCall,
  doorStatus,
  serveCall,
  serveCapturePage,
  serveBrowserStatus,
  mapCaptureArgs,
  laneRefusal,
  enabled,
  SERVER,
  TOKEN_HEADER,
  MAX_BODY_BYTES,
  MAX_INLINE_BASE64,
  NEED_CODES,
  NEED_MAX_BODY_BYTES,
  NEED_RATE_MAX,
  NEED_RATE_WINDOW_MS,
};
