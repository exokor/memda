'use strict';

// CTM chrome-door executor — the impure half of the door: it drives the ONE shared
// chrome-devtools-mcp client through `lib/hub-bridge-mcp.js`, decides every call with the pure
// policy (`lib/chrome-door/policy.js`), races it against the deadline, and audits the outcome
// with the audit row shape (`tool@origin`).
//
// Measurements:
// (tool table/args, result
// shapes/sizes, `list_pages` text, pageIds are per server process).
//
// A machine whose OWN
// owner-profile Chrome has remote debugging on and listening IS the Chrome host — box role no longer
// matters. `isHost()` is injected (the production signal is lib/hub-bridge-ops.js#isChromeHost, the
// synchronous 10 s verdict cache) and every call on any other machine answers `chrome_not_host` BEFORE
// the client is touched — so a demand- or peer-lane forward to a non-host can never spawn a Chrome
// client. That refusal now names the real step on this machine.
//
// Everything is injectable (`createChromeExecutor({ mcp, access, dataDir, isHost, now, timers })`), so
// the integration tests drive a stub MCP server on a leased port and never touch the real gateway or
// the owner's Chrome.

const fs = require('node:fs');
const path = require('node:path');

const policy = require('./policy');
// This CTM's own port + canonical public origin,
// so the pure policy can refuse a target that is this hub's own page. Resolved through mount.js
// (lib/env-flags.js is the one env reader); `deps.ctmSelfOriginOptions` lets a caller inject both.
const { ctmSelfOriginOptions } = require('./mount');
// The ask row names the machine and the session in words (the sentence needs both), so the
// door resolves them through the same helpers the hub's own routes use. The edge is leaf-ward —
// `lib/hub-bridge-browser-access.js` requires nothing that leads back here — so it adds no cycle.
const browserAccess = require('../hub-bridge-browser-access');

const SERVER = 'chrome-devtools';
const GLOBAL_TIMERS = Object.freeze({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
});

// The `!userEnabled` refusal carries the fix, verbatim — the model
// reads it and tells the owner what to click. (`chrome_not_running` needs none: it is transient.)
const REMOTE_DEBUGGING_FIX = 'Open chrome://inspect/#remote-debugging on the Chrome host and turn on remote debugging.';
// The host-refusal text. The old
// text named a `chromeHost` key that does not exist and a `CTM_CHROME_HOST=1` env step the owner
// cannot take from the UI. The real step ON THIS MACHINE is what matters — the two states the new predicate
// (lib/hub-bridge-ops.js#isChromeHost) refuses on — or, when the executor cannot read the status at
// all, a neutral sentence. The code stays `chrome_not_host`.
const REMOTE_DEBUGGING_OFF_TEXT = 'Chrome remote debugging is off on this machine. Turn it on at chrome://inspect/#remote-debugging in this machine\'s Chrome.';
const CHROME_NOT_RUNNING_TEXT = 'Chrome is not running on this machine.';
const CHROME_UNAVAILABLE_TEXT = 'this machine\'s Chrome is not available to agents';
// `list_pages` is the ONE door tool that answers WITHOUT a live Chrome (the package's
// `tools/list` succeeds with no browser at all, and `list_pages` is how the door learns page state
// before deciding anything). Gating it would make the door unusable exactly when the refusal message
// is most useful, so the status gate skips it.
const STATUS_GATE_EXEMPT = new Set(['list_pages']);

/** The text blocks of an MCP result, joined — the one shape `list_pages` / `new_page` parse. */
function resultText(result) {
  const blocks = result && Array.isArray(result.content) ? result.content : [];
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function refusal(code, message, extra) {
  return { ok: false, error: Object.assign({ code, message }, extra || {}) };
}

/**
 * Resolve every path the synchronous upload check will ask about — each `upload_file.filePaths`
 * entry and the `<dataDir>/hub-inbox/` staging root — with the ASYNC realpath, BEFORE `decideCall`
 * runs, so the request path never blocks the main thread on the filesystem.
 *
 * A path that cannot be resolved is stored as its Error and rethrown by the lookup below; the policy
 * catches that and answers its own refusal (`… does not exist on the Chrome host`), exactly as the
 * synchronous throw it replaced did.
 *
 * @returns {Promise<Map<string, string|Error>>} keyed by the EXACT string the policy passes back in
 */
async function resolveUploadPaths(filePaths, rootPath) {
  const resolved = new Map();
  for (const candidate of [...filePaths, rootPath]) {
    if (typeof candidate !== 'string' || candidate === '' || resolved.has(candidate)) continue;
    try {
      resolved.set(candidate, await fs.promises.realpath(candidate));
    } catch (error) {
      resolved.set(candidate, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return resolved;
}

/** The empty lookup: consulted by nobody but `upload_file`, where it resolves nothing. */
const NO_PATHS = new Map();

/**
 * @param {{ mcp: object, access: object, dataDir?: string, isHost: () => boolean,
 *           status?: () => Promise<{userEnabled:boolean,port:number|null,listening:boolean}>,
 *           now?: () => number, timers?: {setTimeout:Function, clearTimeout:Function} }} deps
 */
function createChromeExecutor(deps = {}) {
  const mcp = deps.mcp || require('../hub-bridge-mcp');
  const access = deps.access || require('../hub-bridge-access');
  const dataDir = deps.dataDir === undefined ? require('../data-dir').getDataDir() : deps.dataDir;
  const isHost = typeof deps.isHost === 'function' ? deps.isHost : () => true;
  // The status probe the gate below reads — `null` when the caller supplied none, and
  // then there is no verdict to gate on (the same DI shape as `isHost` above: the executor's own
  // defaults are permissive and the FACTORY supplies the real signal — lib/hub-bridge-ops.js
  // `chromeExecutorFor` passes lib/chrome-door/status.js's `chromeStatus` in production, and its
  // `deps.status` wins when a caller wants its own verdict).
  const statusProbe = typeof deps.status === 'function' ? deps.status : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const timers = deps.timers && typeof deps.timers.setTimeout === 'function' ? deps.timers : GLOBAL_TIMERS;
  // The two facts that name this hub's own CTM page. The env is fixed for the process, so they
  // are read once here; a caller (a test, or a dev instance) may inject its own pair via
  // `deps.ctmSelfOriginOptions`.
  const selfOriginOptions = deps.ctmSelfOriginOptions && typeof deps.ctmSelfOriginOptions === 'object'
    ? deps.ctmSelfOriginOptions
    : ctmSelfOriginOptions();

  const ownership = new policy.PageOwnership();
  // Two CONSECUTIVE deadline expiries close the client; any success resets the streak.
  let consecutiveTimeouts = 0;

  function hostOk() {
    try {
      return isHost() !== false;
    } catch {
      return false; // REPORT via the refusal: an unreadable host signal is not proof this is the host
    }
  }

  /**
   * The host's own enablement verdict, or null when there is none to read — no probe wired, a
   * probe that faults, or a non-object answer. Never throws.
   *
   * `null` means "no verdict" and the gate below lets the call through: a probe fault is not proof
   * that Chrome is down, and the door must not become unusable because `lsof` was missing.
   */
  async function readStatus() {
    if (!statusProbe) return null;
    try {
      const value = await statusProbe();
      return value && typeof value === 'object' ? value : null;
    } catch (error) {
      console.warn(`[chrome-door] status probe failed: ${error && error.message ? error.message : error}`);
      return null;
    }
  }

  /**
   * The TWO typed refusals a call gets BEFORE the client is touched, both carrying the
   * fix when the owner has to act. `list_pages` is exempt (STATUS_GATE_EXEMPT).
   *
   * @returns {Promise<object|null>} a refusal envelope, or null when the call may proceed
   */
  async function statusRefusal(toolName) {
    if (STATUS_GATE_EXEMPT.has(toolName)) return null;
    const status = await readStatus();
    if (!status) return null;
    if (status.userEnabled !== true) {
      return refusal(
        'chrome_remote_debugging_off',
        'remote debugging is off for the Chrome profile this host controls',
        { fix: REMOTE_DEBUGGING_FIX },
      );
    }
    if (status.listening !== true) {
      return refusal('chrome_not_running', 'Chrome is not listening on its remote-debugging port');
    }
    return null;
  }

  /**
   * The `chrome_not_host` refusal for a machine that is not the host — its OWN Chrome is not
   * usable. The reason is read from the SAME status probe the gate uses, so the sentence names the
   * real step rather than a `chromeHost` key that does not exist:
   *
   *   switch off      -> turn remote debugging on at chrome://inspect/#remote-debugging IN THIS machine
   *   on, not running -> "Chrome is not running on this machine."
   *   unreadable       -> a neutral sentence ("not available to agents")
   *
   * Awaited only on the REFUSAL path: the host-OK path stays synchronous, so a call's deadline is still
   * armed in the same tick.
   */
  async function hostRefusal() {
    const status = await readStatus();
    if (status && status.userEnabled !== true) return refusal('chrome_not_host', REMOTE_DEBUGGING_OFF_TEXT);
    if (status && status.listening !== true) return refusal('chrome_not_host', CHROME_NOT_RUNNING_TEXT);
    return refusal('chrome_not_host', CHROME_UNAVAILABLE_TEXT);
  }

  /** The grant in force for this (machine, session), or null. Never throws. */
  function grantFor(machineId, callerSessionId) {
    try {
      return access.browserGrantFor(machineId, callerSessionId);
    } catch {
      return null; // expected: no grant store in this process ⇒ no grant (the strict answer)
    }
  }

  /** The audit row. Best-effort: a failed audit write must never fail the call it describes. */
  function auditCall({ machineId, callerSessionId, tool, tier, pageId, origin, verdict, ms, leadSessionId }) {
    try {
      access.audit({
        machineId,
        callerSessionId,
        op: 'mcp.call',
        via: 'chrome-door',
        // `tier` here is the DOOR tier (observe|act|developer), `tool` the tool name and
        // `origin` its target — lib/hub-bridge-access.js labels the row `tool@origin` when both are
        // present. The lane's own op-run row (lib/hub-bridge.js runLocalOp) stays tier `browser`.
        tier,
        tool,
        pageId,
        origin,
        verdict,
        leadSessionId,
        args: {},
      });
    } catch {
      // expected: the audit sink is best-effort — a write fault is not a call failure
    }
  }

  /** Race one promise against the deadline. Never rejects: `{value}` or `{error}` or `{timeout}`. */
  function raceDeadline(promise) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ timeout: true });
      }, policy.CALL_DEADLINE_MS);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          try { timers.clearTimeout(timer); } catch { /* expected: the timer already fired */ }
          resolve({ value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          try { timers.clearTimeout(timer); } catch { /* expected: the timer already fired */ }
          resolve({ error });
        },
      );
    });
  }

  /** One deadline expiry. Two in a row close the shared client. */
  async function onTimeout() {
    consecutiveTimeouts += 1;
    if (consecutiveTimeouts >= 2) {
      consecutiveTimeouts = 0;
      try {
        await mcp.closeServer(SERVER);
      } catch {
        // expected: a client that never answered may already be gone — closeServer is idempotent
      }
    }
    return refusal('chrome_call_timeout', `chrome-devtools did not answer within ${policy.CALL_DEADLINE_MS} ms`);
  }

  function onSuccess() {
    consecutiveTimeouts = 0;
  }

  /**
   * The page's CURRENT url, read through the SAME shared client, from our own `list_pages`. This is
   * not the session's call and is never audited as one: it is how the door learns the origin
   * the call is about to touch — the act/developer origin CHECK and the observe envelope's provenance
   * alike.
   */
  async function pageUrlFor(pageId) {
    const raced = await raceDeadline(mcp.callToolRaw(SERVER, 'list_pages', {}));
    if (raced.timeout) return { timeout: true };
    if (raced.error) return { error: raced.error };
    const row = policy.parseListPages(resultText(raced.value)).find((entry) => entry.pageId === Number(pageId));
    return { url: row ? row.url : null };
  }

  /**
   * Turn the two owner-answerable refusals into a pending browser ask.
   *
   * `chrome_origin_required` carries the exact origin the call wanted. `chrome_grant_required` carries
   * none (the session holds no browser grant at all), so the ask names the tool's own page origin when
   * the door knows it — otherwise there is nothing to pre-fill and no card is worth showing.
   *
   * The row also carries `machineName`, `toolTier`, `sessionTitle` and `leadTitle`, so the card
   * can say "‹session› wants to ‹verb› ‹host›" without a second lookup and without the hub having
   * to guess a session from a prefix.
   *
   * @returns {string|null} the pending row's id, or null when there is no ask to record
   */
  function recordBrowserAsk({ machineId, callerSessionId, tool, code, origin, args, pageUrl, leadSessionId }) {
    if (code !== 'chrome_origin_required' && code !== 'chrome_grant_required') return null;
    const callArgs = args && typeof args === 'object' ? args : {};
    const wanted = (typeof origin === 'string' && origin)
      // `chrome_grant_required` carries no origin (the session holds no grant at all), so the ask names
      // the URL the call is about — the page it is on, or the URL it was about to load.
      || policy.originOf(typeof callArgs.url === 'string' ? callArgs.url : pageUrl)
      || null;
    if (!wanted) return null;
    const askMachineId = String(machineId || '');
    try {
      const row = access.requestBrowserPending({
        machineId: askMachineId,
        machineName: browserAccess.machineNameFor(askMachineId),
        callerSessionId: String(callerSessionId || ''),
        leadSessionId,
        origin: wanted,
        tool,
        toolTier: policy.classifyTool(tool),
        sessionTitle: browserAccess.sessionLabelFor(askMachineId, callerSessionId).title,
        leadTitle: browserAccess.sessionLabelFor(askMachineId, leadSessionId).title,
      });
      return row ? String(row.id) : null;
    } catch (error) {
      // expected: an access store without the ask (an old store, or a store fault) — the refusal
      // still reaches the agent, it just carries no pendingId
      console.warn(`[chrome-door] could not record the browser ask: ${error && error.message ? error.message : error}`);
      return null;
    }
  }

  async function listTools({ machineId, callerSessionId } = {}) {
    if (!hostOk()) {
      return hostRefusal();
    }
    let raw;
    try {
      raw = await mcp.listTools(SERVER);
    } catch (error) {
      return refusal(String((error && error.code) || 'chrome_not_running'), String((error && error.message) || error));
    }
    const grant = grantFor(machineId, callerSessionId);
    return { ok: true, tools: policy.listFor(raw, grant) };
  }

  async function call({ machineId, callerSessionId, tool, args } = {}) {
    const startedAt = now();
    if (!hostOk()) {
      return hostRefusal();
    }
    const toolName = String(tool || '');
    if (!toolName) return refusal('chrome_tool_refused', 'tool is required');
    // The host reports its own enablement BEFORE the client is touched, so a call on a profile
    // whose toggle is off (or whose Chrome has stopped) answers a typed refusal with the fix instead
    // of the package's raw `Could not connect to Chrome …` text. `list_pages` is exempt.
    //
    // The `statusProbe` guard is what keeps the NO-PROBE path free of an await: a caller that wired no
    // probe (every unit test of this module) reaches the same statements, in the same tick, as it did
    // before this rule — so a test that arms its own deadline synchronously is not raced by the gate.
    if (statusProbe) {
      const gate = await statusRefusal(toolName);
      if (gate) return gate;
    }
    const callArgs = args && typeof args === 'object' ? args : {};
    const tier = policy.classifyTool(toolName);
    const grant = grantFor(machineId, callerSessionId);
    const leadSessionId = grant && typeof grant.leadSessionId === 'string' ? grant.leadSessionId : null;

    // Read the page's own url FIRST for EVERY page-scoped call — observe
    // included. decideCall uses it for the act/developer origin CHECK (an observe call is never
    // origin-checked, it still allows), and the same value is what `shapeResult` stamps into the
    // untrusted-content envelope. Without this, a `take_snapshot` on an owned page carried
    // `origin=""` — provenance that named nothing; the page's real origin is the honest value.
    let pageUrl = null;
    if (policy.isPageScoped(toolName)) {
      const looked = await pageUrlFor(callArgs.pageId);
      if (looked.timeout) {
        const timedOut = await onTimeout();
        auditCall({ machineId, callerSessionId, tool: toolName, tier, pageId: callArgs.pageId, origin: null, verdict: 'timeout', ms: Math.max(0, now() - startedAt), leadSessionId });
        return timedOut;
      }
      if (looked.error) {
        const code = String((looked.error && looked.error.code) || 'chrome_not_running');
        auditCall({ machineId, callerSessionId, tool: toolName, tier, pageId: callArgs.pageId, origin: null, verdict: code, ms: Math.max(0, now() - startedAt), leadSessionId });
        return refusal(code, String((looked.error && looked.error.message) || looked.error));
      }
      pageUrl = looked.url;
    }

    // The ONE filesystem fact the upload check needs is resolved ASYNC here and read back by
    // the synchronous policy through the lookup below (main-thread-lint: no sync fs on the request
    // path). policy.js consults it for `upload_file.filePaths` plus the hub-inbox/ staging root only,
    // so every other tool gets a lookup that resolves nothing and throws if it is ever asked.
    const resolvedPaths = toolName === 'upload_file' && Array.isArray(callArgs.filePaths)
      ? await resolveUploadPaths(
        callArgs.filePaths,
        typeof dataDir === 'string' && dataDir !== '' ? path.join(dataDir, policy.UPLOAD_ROOT_REL) : null,
      )
      : NO_PATHS;

    const decision = policy.decideCall({
      grant,
      tool: toolName,
      args: callArgs,
      ownership,
      sessionId: callerSessionId,
      pageUrl,
      now: now(),
      dataDir,
      realpath: (p) => {
        if (!resolvedPaths.has(p)) throw new Error(`unresolved path: ${p}`);
        const value = resolvedPaths.get(p);
        if (value instanceof Error) throw value;
        return value;
      },
      // This hub's own CTM UI is never a door target.
      ctmPort: selfOriginOptions.ctmPort,
      ctmCanonicalOrigin: selfOriginOptions.ctmCanonicalOrigin,
    });

    if (decision.allow !== true) {
      auditCall({
        machineId,
        callerSessionId,
        tool: toolName,
        tier,
        pageId: Number.isInteger(callArgs.pageId) ? callArgs.pageId : null,
        origin: decision.origin === undefined ? null : decision.origin,
        verdict: decision.code,
        ms: Math.max(0, now() - startedAt),
        leadSessionId,
      });
      const extra = {};
      if (decision.arg !== undefined) extra.arg = decision.arg;
      if (decision.origin !== undefined) extra.origin = decision.origin;
      // An
      // origin/grant refusal is exactly the ask an owner can answer, so it is RECORDED as a browser
      // ask on the same pending list the Machines banner reads — deduplicated per (session, origin) —
      // and its id rides the refusal. Best-effort: a store fault must never turn the refusal the agent
      // already has into a different failure.
      const pendingId = recordBrowserAsk({
        machineId,
        callerSessionId,
        tool: toolName,
        code: decision.code,
        origin: decision.origin,
        args: callArgs,
        pageUrl,
        leadSessionId,
      });
      if (pendingId) extra.pendingId = pendingId;
      return refusal(decision.code, decision.message, extra);
    }

    const raced = await raceDeadline(mcp.callToolRaw(SERVER, toolName, decision.args));
    if (raced.timeout) {
      auditCall({ machineId, callerSessionId, tool: toolName, tier: decision.tier, pageId: decision.args.pageId ?? null, origin: decision.origin, verdict: 'chrome_call_timeout', ms: Math.max(0, now() - startedAt), leadSessionId });
      return onTimeout();
    }
    if (raced.error) {
      const code = String((raced.error && raced.error.code) || 'chrome_call_failed');
      const safe = /^[a-z][a-z0-9_]{0,39}$/.test(code) ? code : 'chrome_not_running';
      auditCall({ machineId, callerSessionId, tool: toolName, tier: decision.tier, pageId: decision.args.pageId ?? null, origin: decision.origin, verdict: safe, ms: Math.max(0, now() - startedAt), leadSessionId });
      return refusal(safe, String((raced.error && raced.error.message) || raced.error));
    }
    onSuccess();

    // Ownership bookkeeping on the two tools that change it, and `list_pages` filtered to our
    // own pages. Both happen BEFORE the envelope, so the wrapped text is the filtered text.
    let result = raced.value;
    let pageId = Number.isInteger(decision.args.pageId) ? decision.args.pageId : null;
    if (toolName === 'new_page') {
      const created = policy.parseNewPageId(resultText(result));
      if (created !== null) {
        ownership.own(callerSessionId, created);
        pageId = created;
      }
    } else if (toolName === 'close_page') {
      if (pageId !== null) ownership.release(callerSessionId, pageId);
    } else if (toolName === 'list_pages') {
      const shared = {
        sharedPageIds: grant && Array.isArray(grant.sharedPageIds) ? grant.sharedPageIds : [],
        sharedGeneration: grant ? grant.sharedGeneration : undefined,
      };
      result = Object.assign({}, result, {
        content: (Array.isArray(result && result.content) ? result.content : []).map((block) => (
          block && block.type === 'text' && typeof block.text === 'string'
            ? Object.assign({}, block, { text: policy.filterListPages(block.text, callerSessionId, ownership, shared) })
            : block
        )),
      });
    }

    const shaped = policy.shapeResult(result, { origin: decision.origin, pageId });
    auditCall({ machineId, callerSessionId, tool: toolName, tier: decision.tier, pageId, origin: decision.origin, verdict: 'allow', ms: Math.max(0, now() - startedAt), leadSessionId });
    const out = { ok: true, content: shaped.content, isError: shaped.isError };
    if (shaped.truncated) out.truncated = true;
    return out;
  }

  /**
   * A new MCP client process re-assigns every pageId, so every pageId ever handed out is
   * void — including the ids a live grant pinned to the old generation. Wire this to
   * `hub-bridge-mcp`'s `onGeneration(server, gen)` hook.
   */
  function onClientGeneration() {
    return ownership.reset();
  }

  return { listTools, call, ownership, onClientGeneration, SERVER };
}

module.exports = {
  createChromeExecutor, SERVER, resultText, REMOTE_DEBUGGING_FIX, STATUS_GATE_EXEMPT,
  // The host-refusal sentences, exported so a test can assert them byte for byte.
  REMOTE_DEBUGGING_OFF_TEXT, CHROME_NOT_RUNNING_TEXT, CHROME_UNAVAILABLE_TEXT,
};
