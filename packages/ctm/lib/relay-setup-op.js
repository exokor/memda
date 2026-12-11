'use strict';

// Set up a POOL MEMBER's internet access from the hub's Machines page, with no ssh.
//
// The box half already exists: the relay plugin serves `POST /api/plugins/relay/setup` and
// `GET /api/plugins/relay/setup-state` (`plugins/relay/src/routes.js`), returning
// `{state, steps[], hostname, caa_record, dns, policy}` and refusing with the codes. This module
// adds the two bridge ops and the ONE hub-side dispatch, and nothing else:
//
//   relay.setup        (tier `mutating`) — runs ON THE BOX. Invokes the box's OWN plugin route
//                      in-process and returns the plugin's response body UNCHANGED.
//   relay.setup_state  (tier `none`)     — the same, read-only.
//
// WHY IN-PROCESS AND NOT A LOOPBACK HTTP CALL. Core already has an in-process path to a plugin
// route: the plugin host's route table (`packages/shared/plugin-host` `matchHttpRoute('ctm', method,
// pathname)` — the SAME lookup `lib/api-router.js` `dispatchPluginRoute` uses, and the same one
// `lib/auth-rules/parts/01-rule.js` derives a plugin route's auth rule from). This module takes that
// path: it resolves the route from the table and invokes its handler with the same
// `{dataDir, logger, json, url}` context core hands it, over a synthesized request/response pair.
// There is no port, no bearer, no ingress admission and no second auth decision, and the op inherits
// every refusal the plugin's own route already makes (its `outbound_only_machine`, its invitation
// decoding, its revision check). A loopback HTTP call would add a listener dependency and a
// credentials path for no behaviour the in-process path lacks.
//
// The invariant (the hub/company laptop never runs relay software) is enforced in TWO places, both before
// anything is dispatched: this op REFUSES `outbound_only_machine` when it is asked for a target that
// is this very machine and this machine is outbound-only (`dispatchRelaySetup`), and the box's own
// plugin route refuses the same code for itself (`setupRoute` first line). The hub therefore only
// ever DISPATCHES; the setup runs on the member.
//
// CANARY: the invitation code and DNS token are consumed on the box. Nothing here logs them,
// echoes them, or puts them in a refusal message — the only thing that travels back is the plugin's
// own response body, which never carries them (plugins/relay/src/routes.js's own rule). The
// hub-bridge lane's audit row digests `args` (lib/hub-bridge-access.js `audit`) and derives a label
// only for `exec` / `fs.*` / `mcp.call`, so no row can carry them either.

const { Readable } = require('node:stream');

const { boolFlag, registerFlag } = require('./env-flags');

const RELAY_SETUP_OP = 'relay.setup';
const RELAY_SETUP_STATE_OP = 'relay.setup_state';
// The plugin group (host 'ctm') and the two routes this op drives. Both are the plugin's own public
// paths — this module never names a plugin-internal module
//
const RELAY_SETUP_PLUGIN_ID = 'relay';
const RELAY_SETUP_ROUTE = '/api/plugins/relay/setup';
const RELAY_SETUP_STATE_ROUTE = '/api/plugins/relay/setup-state';
// `relaySetup` may legitimately run for ENROLL_TIMEOUT_MS (60 s) plus the service/DNS
// steps, so the op asks for a deadline below the bridge's own MAX (122 000 — lib/hub-bridge-box.js)
// rather than at it, and clamps whatever a caller names to that same ceiling. The default is that same value (110 000 ms).
const RELAY_SETUP_DEFAULT_DEADLINE_MS = 110000;
const RELAY_SETUP_MAX_DEADLINE_MS = 122000;
// The op's own named deadline. A stalled box answers a NAMED code — never an unhandled
// rejection and never a bare `op_failed`.
const RELAY_SETUP_TIMEOUT_CODE = 'relay_setup_timeout';
// No plugin route to drive (the relay plugin is not installed/loaded in this process).
const RELAY_SETUP_UNAVAILABLE_CODE = 'relay_setup_unavailable';
// The plugin handler threw (its own 500 path).
const RELAY_SETUP_FAILED_CODE = 'relay_setup_failed';
// The request body cap the plugin's own `_readJsonBody` enforces (MAX_BODY_BYTES there). A body
// larger than this is refused HERE, before the route is reached, so the refusal is this op's and not
// a truncated read.
const RELAY_SETUP_BODY_MAX_BYTES = 65536;

// Default ON in source: `CTM_RELAY_HUB_SETUP=0`
// leaves the two ops UNREGISTERED (lib/hub-bridge-ops.js `registerRelayOps`) and the Machines card
// renders no control. Read at call/registration time, never at module load.
registerFlag('CTM_RELAY_HUB_SETUP', {
  kind: 'bool',
  default: true,
  desc: 'Turn on a pool member\'s relay/internet access from the hub Machines page over the hub-bridge lane; 0 leaves the relay.setup / relay.setup_state ops unregistered and renders no control',
});

/** The flag, read at CALL time so a test can flip it per-process. */
function relayHubSetupEnabled() {
  return boolFlag('CTM_RELAY_HUB_SETUP', true);
}

/** A refusal as the lane speaks it: the code rides the error (lib/hub-bridge.js maps it by name). */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The op's dependencies, every one injectable (a unit test never loads the plugin host, never opens
 * a socket and never touches the real registry).
 */
function relaySetupDeps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    // The plugin host's route table — the in-process path to the box's own plugin route. Lazy: this
    // module is loadable in a process where the plugin host has never been configured.
    findRoute: typeof d.findRoute === 'function'
      ? d.findRoute
      : (method, pathname) => require('@memda/shared/plugin-host').matchHttpRoute('ctm', method, pathname),
    dataDir: typeof d.dataDir === 'function' ? d.dataDir : () => require('./data-dir').getDataDir(),
    // The plugin's own context seams (a test can hand the route a fake host api / spawn).
    pluginApi: d.pluginApi || null,
    pluginDeps: d.pluginDeps && typeof d.pluginDeps === 'object' ? d.pluginDeps : {},
    logger: d.logger && typeof d.logger === 'object' ? d.logger : console,
    now: typeof d.now === 'function' ? d.now : Date.now,
    setTimeoutFn: typeof d.setTimeoutFn === 'function' ? d.setTimeoutFn : (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn: typeof d.clearTimeoutFn === 'function' ? d.clearTimeoutFn : (timer) => clearTimeout(timer),
    // ---- the hub-side dispatch ----
    machineRows: typeof d.machineRows === 'function'
      ? d.machineRows
      : () => require('./remote-machine-catalog').machineRows(),
    selfIdentity: typeof d.selfIdentity === 'function'
      ? d.selfIdentity
      : () => require('./hub-bridge').selfIdentity(),
    outboundOnly: typeof d.outboundOnly === 'function'
      ? d.outboundOnly
      : () => require('./machine-self').current().outboundOnly === true,
    forward: typeof d.forward === 'function'
      ? d.forward
      : (request) => require('./remote-machine-proxy').forwardMachineHttp(request),
    runLocalOp: typeof d.runLocalOp === 'function'
      ? d.runLocalOp
      : (...args) => require('./hub-bridge').runLocalOp(...args),
  };
}

/** the request body the plugin's `setup` route takes, from the op's own argument names. */
function setupRequestBody(args = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const body = {};
  if (typeof a.invite === 'string' && a.invite) body.invite = a.invite;
  if (typeof a.code === 'string' && a.code) body.code = a.code;
  if (typeof a.slug === 'string' && a.slug) body.slug = a.slug;
  const machineName = a.machineName === undefined ? a.machine_name : a.machineName;
  if (typeof machineName === 'string' && machineName) body.machine_name = machineName;
  const relayUrl = a.relayUrl === undefined ? a.relay_url : a.relayUrl;
  if (typeof relayUrl === 'string' && relayUrl) body.relay_url = relayUrl;
  // the scoped DNS token rides once, is stored by the plugin at 0600 and is never echoed.
  const dnsToken = a.dnsToken === undefined ? a.dns_token : a.dnsToken;
  if (typeof dnsToken === 'string' && dnsToken) body.dns_token = dnsToken;
  // the policy revision the page was rendered with. Passed through when it is an integer,
  // omitted otherwise — the plugin's own validator owns the refusal.
  if (Number.isInteger(a.revision)) body.revision = a.revision;
  return body;
}

/** the op's deadline, clamped into (0, RELAY_SETUP_MAX_DEADLINE_MS]. */
function relaySetupDeadlineMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return RELAY_SETUP_DEFAULT_DEADLINE_MS;
  return Math.min(Math.floor(value), RELAY_SETUP_MAX_DEADLINE_MS);
}

/**
 * Invoke ONE plugin route handler in-process and resolve its `{status, body}`.
 *
 * The synth pair is exactly what `lib/api-router.js` `dispatchPluginRoute` provides, minus the
 * socket: a readable request carrying the JSON body, a response object the handler only ever reaches
 * through `ctx.json`, and the plugin's own `?fresh=1` query read off `req.url`. The handler is
 * `await`ed, so a plugin that answers asynchronously is answered here too.
 */
function _invokeRoute(route, { method, pathname, search = '', body, ctx }) {
  return new Promise((resolve, reject) => {
    let text = '';
    try {
      text = body === undefined || body === null ? '' : JSON.stringify(body);
    } catch (error) {
      /* RETHROW as a named refusal: a body that cannot be serialised is a malformed call, never a
 verdict the plugin sent.*/
      reject(_namedError('bad_request', `request body is not serialisable: ${error && error.message}`));
      return;
    }
    if (Buffer.byteLength(text, 'utf8') > RELAY_SETUP_BODY_MAX_BYTES) {
      reject(_namedError('args_too_large', `request body exceeds ${RELAY_SETUP_BODY_MAX_BYTES} bytes`));
      return;
    }
    const req = Readable.from(text ? [Buffer.from(text, 'utf8')] : []);
    req.method = method;
    req.url = `${pathname}${search}`;
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      writeHead() {},
      end() { this.writableEnded = true; },
    };
    let settled = false;
    const json = (response, status, payload) => {
      if (settled) return;
      settled = true;
      if (response && typeof response === 'object') response.statusCode = Number(status) || 200;
      resolve({ status: Number(status) || 200, body: payload === undefined ? null : payload });
    };
    Promise.resolve()
      .then(() => route.handler(req, res, { ...ctx, json, url: new URL(`http://localhost${req.url}`) }))
      .catch((error) => {
        if (settled) return;
        settled = true;
        reject(_namedError(RELAY_SETUP_FAILED_CODE, `the relay plugin route failed: ${String((error && error.message) || error)}`));
      });
  });
}

/**
 * Run ONE setup op ON THE BOX — resolve the box's own plugin route from the plugin
 * host's route table and invoke it, bounded by the caller's `deadlineMs`.
 *
 * @param {{invite?:string, code?:string, slug?:string, machineName?:string, dnsToken?:string,
 *          revision?:number, deadlineMs?:number}} [rawArgs]
 * @param {{machineInstanceId?:string, callerSessionId?:string}} [callCtx] unused for identity: the
 *   op runs on the machine it is asked to run on, and the box's own route is the authority.
 * @param {object} [deps]
 * @returns {Promise<object>} the plugin route's response body, UNCHANGED.
 */
async function runRelaySetupOp(rawArgs, callCtx = {}, deps = {}) {
  const d = relaySetupDeps(deps);
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const body = setupRequestBody(args);
  const route = d.findRoute('POST', RELAY_SETUP_ROUTE);
  if (!route || typeof route.handler !== 'function') {
    throw _namedError(
      RELAY_SETUP_UNAVAILABLE_CODE,
      `this machine has no ${RELAY_SETUP_ROUTE} route — the ${RELAY_SETUP_PLUGIN_ID} plugin is not installed or not loaded`,
    );
  }
  const ctx = {
    dataDir: String(d.dataDir()),
    logger: d.logger,
    api: d.pluginApi || undefined,
    deps: d.pluginDeps,
  };
  return _withDeadline(
    _invokeRoute(route, { method: 'POST', pathname: RELAY_SETUP_ROUTE, body, ctx }),
    relaySetupDeadlineMs(args.deadlineMs),
    d,
  );
}

/**
 * the read-only twin — the box's `GET /api/plugins/relay/setup-state`, invoked the same
 * way. It mutates nothing (the plugin runs its state machine with `resume:false`).
 */
async function runRelaySetupStateOp(rawArgs, callCtx = {}, deps = {}) {
  const d = relaySetupDeps(deps);
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const route = d.findRoute('GET', RELAY_SETUP_STATE_ROUTE);
  if (!route || typeof route.handler !== 'function') {
    throw _namedError(
      RELAY_SETUP_UNAVAILABLE_CODE,
      `this machine has no ${RELAY_SETUP_STATE_ROUTE} route — the ${RELAY_SETUP_PLUGIN_ID} plugin is not installed or not loaded`,
    );
  }
  const ctx = {
    dataDir: String(d.dataDir()),
    logger: d.logger,
    api: d.pluginApi || undefined,
    deps: d.pluginDeps,
  };
  const search = args.fresh === true ? '?fresh=1' : '';
  return _withDeadline(
    _invokeRoute(route, { method: 'GET', pathname: RELAY_SETUP_STATE_ROUTE, search, ctx }),
    relaySetupDeadlineMs(args.deadlineMs),
    d,
  );
}

/** Race one invocation against the caller's deadline; the loser is a NAMED refusal. */
async function _withDeadline(pending, budgetMs, d) {
  let timer = null;
  const expired = Symbol('relay_setup_deadline');
  const timeout = new Promise((resolve) => {
    timer = d.setTimeoutFn(() => resolve(expired), budgetMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    const outcome = await Promise.race([pending, timeout]);
    if (outcome === expired) {
      throw _namedError(RELAY_SETUP_TIMEOUT_CODE, `the relay setup did not answer inside ${budgetMs} ms`);
    }
    return outcome.body;
  } finally {
    if (timer) d.clearTimeoutFn(timer);
  }
}

/**
 * the HUB half — dispatch ONE op to `machine` and return the member's response unchanged.
 *
 * The lane is the relay lane's own: `POST /api/hub-bridge/relay` on the TARGET
 * (`lib/api/hub-bridge.js` `handleRelay`), with an `actor` carrying THIS machine's identity and the
 * op name as data. That route requires the op to be in `lib/hub-bridge.js` `RELAYABLE_OPS`, which is
 * why `relay.setup` / `relay.setup_state` are appended to that closed set: a member that is not this
 * machine is reached exactly as every other relayable op is.
 *
 * Shortcuts, both deliberate:
 *   * the target IS this machine — run the op locally (the owner executing, never a relay of one's
 *     own identity), but REFUSE `outbound_only_machine` FIRST when this machine is outbound-only
 *
 *   * a target that matches no member is `machine_unknown`, naming the members, never a silent
 *     fallback to a local run.
 *
 * @param {{machine:string, op:string, args?:object, callerSessionId?:string, deadlineMs?:number}} request
 * @param {object} [deps]
 * @returns {Promise<object>} the member's response body, unchanged.
 */
async function dispatchRelaySetupToMember(request = {}, deps = {}) {
  const d = relaySetupDeps(deps);
  const wanted = String(request.machine == null ? '' : request.machine).trim();
  if (!wanted) throw _namedError('bad_request', 'machine is required');
  const op = request.op === RELAY_SETUP_STATE_OP ? RELAY_SETUP_STATE_OP : RELAY_SETUP_OP;
  const args = request.args && typeof request.args === 'object' ? request.args : {};
  const callerSessionId = String(request.callerSessionId || '');
  const deadlineMs = relaySetupDeadlineMs(request.deadlineMs);

  const self = d.selfIdentity() || {};
  const selfId = String(self.instanceId || '');
  const selfName = String(self.displayName || '');
  const matchesSelf = (value) => value === selfId || (!!selfName && value.toLowerCase() === selfName.toLowerCase());
  let rows = [];
  try {
    const read = d.machineRows();
    rows = Array.isArray(read) ? read.filter((row) => row && row.enabled !== false) : [];
  } catch {
    // REPORT via the machine_unknown refusal below: an unreadable registry matches nothing.
    rows = [];
  }
  const isSelf = matchesSelf(wanted);
  const target = rows.find((row) => String(row.instanceId || '') === wanted)
    || rows.find((row) => String(row.displayName || '').toLowerCase() === wanted.toLowerCase())
    || null;
  if (!target && !isSelf) {
    const names = rows.map((row) => String(row.displayName || row.instanceId || '')).filter(Boolean).join(', ');
    throw _namedError('machine_unknown', `no pool member matches '${wanted}' (members: ${names})`);
  }

  // Refused BEFORE any frame is sent, and before the local run.
  if (isSelf && d.outboundOnly()) {
    throw _namedError(
      'outbound_only_machine',
      `${selfName || selfId || 'this machine'} is outbound-only, so it takes no inbound relay path`,
    );
  }

  if (isSelf) {
    const verdict = await d.runLocalOp(op, args, {
      machineInstanceId: `${selfId}#relay-self`,
      callerSessionId,
      via: 'relay:self',
    });
    if (!verdict || verdict.ok !== true) {
      const error = (verdict && verdict.error) || {};
      throw _namedError(String(error.code || 'op_failed'), String(error.message || error.code || `${op} failed on this machine`));
    }
    return verdict.result;
  }

  const forwarded = await d.forward({
    machine: target,
    pathname: '/api/hub-bridge/relay',
    method: 'POST',
    body: JSON.stringify({
      v: 1,
      op,
      args,
      actor: { machineInstanceId: selfId, machineName: selfName, callerSessionId },
      via: { hubInstanceId: selfId },
    }),
    deps: { timeoutMs: deadlineMs },
  });
  const targetName = String(target.displayName || target.instanceId || wanted);
  if (!forwarded || forwarded.ok !== true) {
    // A request this hub could not SIGN keeps its own code: the target is not down.
    if (forwarded && forwarded.code === 'peer_sign_failed') throw _namedError('peer_sign_failed', String(forwarded.error || 'peer_sign_failed'));
    throw _namedError('machine_unreachable', `'${targetName}' is unreachable: ${(forwarded && forwarded.error) || 'unknown'}`);
  }
  const status = Number(forwarded.status) || 0;
  if (status === 404) {
    throw _namedError('relay_unsupported', `'${targetName}' has no relay route; update its CTM`);
  }
  if (status < 200 || status >= 300) {
    throw _namedError('machine_unreachable', `'${targetName}' is unreachable: HTTP ${status}`);
  }
  let body = null;
  try {
    body = JSON.parse(String(forwarded.text == null ? '' : forwarded.text));
  } catch {
    throw _namedError('machine_unreachable', `'${targetName}' sent an unreadable answer`);
  }
  if (body && body.ok === false) {
    const error = body.error && typeof body.error === 'object' ? body.error : {};
    throw _namedError(String(error.code || 'op_failed'), String(error.message || error.code || 'relay setup failed'));
  }
  return body ? body.result : null;
}

/**
 * Register the two ops on a hub bridge (lib/hub-bridge.js). Called from
 * lib/hub-bridge-ops.js's `registerRelayOps` — the relay family's own registration site — beside the
 * `relay.*` forms, because these two names ARE the relay-lane op names (they run on the TARGET
 * through its `POST /api/hub-bridge/relay`, and on this machine through its own lane).
 *
 * `CTM_RELAY_HUB_SETUP=0` registers NOTHING: an unregistered name answers `op_unknown`, which is the
 * honest answer for a build where the feature is switched off.
 */
function registerRelaySetupOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerRelaySetupOps: hubBridge.registerOp must be a function');
  }
  if (!relayHubSetupEnabled()) return hubBridge;
  const d = relaySetupDeps(deps);
  hubBridge.registerOp(RELAY_SETUP_OP, {
    // Tier `mutating` — the same class as `POST /api/hub-bridge/relay` other
    // state-changing ops. It is NOT in the decider's tier vocabulary (lib/hub-bridge-access.js
    // `TIER_RANK`), and that is the honest answer rather than a missing case: this op is the OWNER's
    // Machines-page action, whose authority is the owner's step-up on the FORWARDING hub (the forward
    // above carries `callerSessionId: ''`). The TARGET never gated it. An earlier comment here claimed
    // "both lanes run the lane's own access decision first" — false, and the correction is that
    // the relay route now names this op in
    // lib/api/hub-bridge.js's `OWNER_MACHINE_RELAY_OPS` and keeps its earlier direct path, while every
    // other relayable op runs the target's own decision.
    tier: 'mutating',
    run: (args, callCtx) => runRelaySetupOp(args, callCtx, d),
  });
  hubBridge.registerOp(RELAY_SETUP_STATE_OP, {
    // A pure read, exactly like `machine.state` / `session.read`.
    tier: 'none',
    run: (args, callCtx) => runRelaySetupStateOp(args, callCtx, d),
  });
  return hubBridge;
}

module.exports = {
  RELAY_SETUP_OP,
  RELAY_SETUP_STATE_OP,
  RELAY_SETUP_PLUGIN_ID,
  RELAY_SETUP_ROUTE,
  RELAY_SETUP_STATE_ROUTE,
  RELAY_SETUP_DEFAULT_DEADLINE_MS,
  RELAY_SETUP_MAX_DEADLINE_MS,
  RELAY_SETUP_TIMEOUT_CODE,
  RELAY_SETUP_UNAVAILABLE_CODE,
  RELAY_SETUP_FAILED_CODE,
  RELAY_SETUP_BODY_MAX_BYTES,
  relayHubSetupEnabled,
  relaySetupDeps,
  relaySetupDeadlineMs,
  setupRequestBody,
  runRelaySetupOp,
  runRelaySetupStateOp,
  dispatchRelaySetupToMember,
  registerRelaySetupOps,
};
