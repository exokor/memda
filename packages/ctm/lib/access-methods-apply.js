'use strict';

// The write side of every access method — preview, apply,
// confirm and rollback — as a PURE LIBRARY. It registers no route and reads no global state: every
// home it writes through is injected, so a unit test drives the whole thing with fakes and a temp dir.
//
// The contract: each method keeps its OWN existing home and this module is only the adapter that
// writes it —
//   outbound_only -> machineSelf.setSelf({outbound_only})          (the machine_self fact, migration v63)
//   tailnet_bind -> writeEnvTransportConfig with CTM_HOST (the served .env; restart-gated)
//   lan_listener -> prefs.set('lan_listener',...) (the store; live reconcile)
//   mdns -> prefs.set('mdns',...) (the store; live reconcile)
//   relay         -> relay.enable(enabled)                         (the plugin owns its policy file)
//   dev_tunnel    -> devTunnel.start()/stop()                      (behind lib/api/setup-network.js)
//   ssh_forward:* -> the launchctl adapter (lib/access-methods-forwards.js)
//
// outbound-only BLOCKS, it does not erase. While it is in force every method it blocks
// (when the bind is non-loopback) refuses a change with 409 `outbound_only_machine`;
// turning it off restores each method to its own stored preference.
//
// Preview NEVER writes a byte — no DB row, no `.env` line, no plist rename. It answers
// with the after-set, the methods that open, the methods that close (naming every method outbound-only
// will close), whether a restart is needed, and whether the change cuts the caller off.
//
// A change that can cut off the owner self-reverts after ACCESS_REVERT_MS unless confirmed, and a
// restart re-arms the remaining time at boot. Which method cut the caller off comes from
// `accessPathOfRequest(req)`. A restart-gated change (tailnet_bind, and the outbound-only
// bind) NEVER self-reverts: it takes effect only after a restart the owner starts.
//
// Every apply/rollback appends one `access_method_changes` row (through prefs.recordChange, or
// through prefs.set for the two prefs-backed methods, which writes its own row); rollback replays the
// row's from_json through the SAME adapter and records a new row whose `reverts` names the change.

const os = require('node:os');
const path = require('node:path');
const { normalizeBindHost, isLoopbackHost, isTailscaleIPv4, isTailscaleIPv6 } = require('./transport-security');
const { isPrivateLanIPv4 } = require('./lan-shared');
// The descriptor module owns the constant; importing it keeps one value for the client and here.
const { ACCESS_REVERT_MS } = require('./access-methods');

// The methods outbound-only renders `blocked` and refuses to switch. `tailnet_bind` is conditional on the
// bind actually being non-loopback (a loopback bind is already what outbound-only wants).
const BLOCKED_BY_OUTBOUND_ONLY = Object.freeze(['tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel']);
// The changes that take effect only after a restart, and therefore never self-revert.
const RESTART_GATED = Object.freeze(['tailnet_bind', 'outbound_only']);
// The method a caller arrived through, from `accessPathOfRequest`.
const PATH_METHOD = Object.freeze({
  lan: 'lan_listener',
  tailnet: 'tailnet_bind',
  relay: 'relay',
  dev_tunnel: 'dev_tunnel',
  pool_link: 'pool_links',
});

const REACH_MARK = Symbol.for('ctm.ingress.reach');
const PLUGIN_MARK = Symbol.for('ctm.ingress.plugin');
const LAN_MARK = Symbol.for('ctm.ingress.lan');

/**
 * (`accessPathOfRequest`): how did this request reach THIS box?
 *
 * The marks the ingress listeners already set on the socket decide first — a reach link
 * (`lib/reach-ingress.js`), a plugin ingress (`lib/plugin-ingress.js`, the relay's Unix socket) and the
 * LAN listener (`lib/lan-listener.js`) — because a plugin/LAN ingress arrives on a loopback or Unix
 * socket and the address class alone cannot tell them apart. Otherwise the LOCAL address the request
 * arrived on is classified: loopback, tailnet, private LAN. A managed public tunnel (dev tunnels and
 * the like) is the last transport class. Anything unclassifiable is `'unknown'`, and 'unknown' never
 * sets cutsOffCaller.
 *
 * @param {import('http').IncomingMessage} req
 * @returns {'loopback'|'lan'|'tailnet'|'relay'|'dev_tunnel'|'pool_link'|'unknown'}
 */
function accessPathOfRequest(req) {
  if (!req || typeof req !== 'object') return 'unknown';
  const socket = req.socket || {};
  if (socket[REACH_MARK]) return 'pool_link';
  const plugin = socket[PLUGIN_MARK];
  if (plugin && typeof plugin === 'object') {
    const pluginId = String(plugin.pluginId || '').toLowerCase();
    if (pluginId === 'relay') return 'relay';
    if (pluginId.includes('tunnel')) return 'dev_tunnel';
    return 'unknown'; // an unknown plugin ingress is never one of the named methods
  }
  if (socket[LAN_MARK]) return 'lan';
  // A managed public tunnel forwards to loopback, so the address class is loopback while the request
  // really arrived over the tunnel host. Only asked when the address class cannot already answer.
  const local = String(socket.localAddress || '');
  if (local && !isLoopbackHost(local) && !isTailscaleIPv4(local) && !isTailscaleIPv6(local) && isPrivateLanIPv4(local)) return 'lan';
  const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
  const forwardedHost = String(headers['x-forwarded-host'] || '').toLowerCase();
  if (forwardedHost.endsWith('.devtunnels.ms') || forwardedHost.endsWith('.trycloudflare.com')) return 'dev_tunnel';
  if (!local || isLoopbackHost(local)) return 'loopback';
  if (isTailscaleIPv4(local) || isTailscaleIPv6(local)) return 'tailnet';
  if (isPrivateLanIPv4(local)) return 'lan';
  return 'unknown';
}

/** The first Tailscale IPv4 this host holds, or '' (the default value for tailnet_bind on). */
function firstTailscaleHost(interfaces = os.networkInterfaces()) {
  for (const list of Object.values(interfaces || {})) {
    for (const entry of list || []) {
      const address = String((entry && entry.address) || '');
      if (isTailscaleIPv4(address)) return address;
    }
  }
  return '';
}

/** Is this method one whose write takes effect only at the next restart? */
function isRestartGated(method) {
  return RESTART_GATED.includes(method);
}

/** Body sugar: `{mode:'lan'|'away'}` is exactly the switch. */
function normalizeChange(change) {
  if (!change || typeof change !== 'object') return { error: 'invalid_change' };
  if (typeof change.mode === 'string') {
    if (change.mode !== 'lan' && change.mode !== 'away') return { error: 'invalid_mode' };
    return { method: 'outbound_only', enabled: change.mode === 'away' };
  }
  const method = String(change.method || change.id || '').trim();
  if (!method) return { error: 'invalid_change' };
  if (typeof change.enabled !== 'boolean') return { error: 'invalid_change' };
  if (change.value !== undefined && change.value !== null && typeof change.value !== 'string') return { error: 'invalid_change' };
  return { method, enabled: change.enabled, value: change.value === undefined ? null : String(change.value) };
}

/** One change, as the body may carry it: a single `{...}`, an array, or `{changes:[...]}`. */
function changeList(change) {
  if (Array.isArray(change)) return change;
  if (change && typeof change === 'object' && Array.isArray(change.changes)) return change.changes;
  return [change];
}

function cloneRow(row) {
  return { ...row, exposes: row.exposes ? { ...row.exposes } : row.exposes, detail: row.detail ? { ...row.detail } : row.detail };
}

/**
 * The write-result contract. A write home that REPORTS its own outcome (devTunnel.start/stop,
 * relay.enable, forwards.set) reports it with `ok`: `ok === true` is a COMMITTED write, and anything
 * else is a FAILED write — `{ok:false, error_code}`, an `ok` that is falsy, or a FALSY result. A
 * failed write must record NO ledger row and must not move the descriptor, or the owner is told a
 * method is on that is not (e.g. a dev tunnel that returned `{ok:false,
 * error_code:'devtunnel_cli_missing'}`). This is the same rule the ssh_forward adapter already
 * applies (`!result || result.ok !== true`), now shared by every result-reporting home.
 *
 * The two homes with a DIFFERENT contract are deliberately NOT routed through this helper:
 * `writeEnvTransportConfig` returns nothing and `machineSelf.setSelf` returns the new machine-self
 * snapshot (whose object carries no `ok`); for both, only a thrown error is a failure, which the
 * caller's `await` surfaces.
 *
 * @param {any} result what the write home returned
 * @param {{status?: number, error?: string}} [defaults] the typed refusal when the result names none
 * @returns {{status:number, error:string}|null} the typed failure, or null for a committed write
 */
function _writeFailure(result, { status = 502, error = 'adapter_failed' } = {}) {
  if (result && typeof result === 'object' && result.ok === true) return null;
  const object = result && typeof result === 'object';
  const code = object ? (result.error_code || result.error) : null;
  const chosenStatus = object && Number.isFinite(result.status) ? result.status : status;
  return { status: chosenStatus, error: code ? String(code).slice(0, 120) : error };
}

/** The descriptor row's own access state — 'blocked'/'unknown' are not "open". */
function rowIsOpen(row) {
  return !!row && row.state === 'on';
}

function rowBindNonLoopback(row) {
  if (row && row.detail && (row.detail.boundClass || row.detail.servedClass)) {
    return row.detail.boundClass !== 'loopback' || row.detail.servedClass !== 'loopback';
  }
  return rowIsOpen(row);
}

/**
 * The write side for every access method.
 *
 * @param {object} deps
 * @param {object} deps.prefs the store ({get,set,recordChange,listChanges,pendingReverts,markConfirmed,markReverted})
 * @param {object} deps.machineSelf lib/machine-self.js ({setSelf})
 * @param {Function} deps.writeEnvTransportConfig lib/setup-network-config.js's writer
 * @param {{start:Function,stop:Function}} [deps.devTunnel] the dev-tunnel start/stop seam
 * @param {{enable:(enabled:boolean)=>Promise<any>}} [deps.relay] the relay plugin's own toggle
 * @param {{set:(label:string,enabled:boolean)=>Promise<object>}} [deps.forwards] lib/access-methods-forwards.js
 * @param {Function} deps.buildAccessMethods the bound descriptor builder (called with no args)
 * @param {() => number} [deps.now] the clock
 * @param {Function} [deps.setTimer] `setTimeout`-shaped (injected so a test drives the clock)
 * @param {Function} [deps.clearTimer] `clearTimeout`-shaped
 * @param {Function} [deps.accessPathOfRequest] (default: the real classifier above)
 * @param {object} [deps.env] the map the tailnet writer passes every other transport key through
 * @returns {{preview:Function, apply:Function, confirm:Function, rollback:Function, rearmPendingReverts:Function}}
 */
function createAccessMethodsApply(deps = {}) {
  const {
    prefs,
    machineSelf,
    writeEnvTransportConfig,
    devTunnel,
    relay,
    forwards,
    buildAccessMethods,
    now = Date.now,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle),
    accessPathOfRequest: pathOfRequest = accessPathOfRequest,
    env = process.env,
    logger = console,
  } = deps;
  if (typeof buildAccessMethods !== 'function') throw new TypeError('createAccessMethodsApply: buildAccessMethods is required');

  // changeId -> timer handle. A restarted box has no handles, which is exactly why boot also re-arms
  // from the ledger (`rearmPendingReverts`).
  const timers = new Map();

  function _timer(handle) {
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function _arm(changeId, deadlineMs) {
    const remaining = Math.max(0, Number(deadlineMs) - now());
    const handle = _timer(setTimer(() => {
      timers.delete(changeId);
      Promise.resolve(rollback(changeId)).catch((error) => {
        // REPORT: a failed self-revert must be visible, and the deadline stays in the ledger for a
        // later boot to re-arm.
        logger.warn(`[access-methods-apply] self-revert of ${changeId} failed: ${(error && error.message) || 'unknown error'}`);
      });
    }, remaining));
    timers.set(changeId, handle);
  }

  function _cancel(changeId) {
    const handle = timers.get(changeId);
    if (handle === undefined) return;
    timers.delete(changeId);
    clearTimer(handle);
  }

  /**
   * Project the descriptor after a change without touching anything. Returns the read and the
   * refusal list; `apply` reuses it so preview and apply can never disagree.
   */
  function _plan(before, change) {
    const rows = (before && Array.isArray(before.methods) ? before.methods : []).map(cloneRow);
    const accepted = [];
    const refused = [];
    const opens = new Set();
    const closes = new Set();
    let restartNeeded = false;

    for (const raw of changeList(change)) {
      const normalized = normalizeChange(raw);
      if (normalized.error) {
        refused.push({ id: String((raw && (raw.method || raw.id)) || ''), code: 'invalid_change' });
        continue;
      }
      const { method, enabled } = normalized;
      const beforeRow = rows.find((row) => row.id === method);
      if (!beforeRow) {
        refused.push({ id: method, code: 'not_changeable' });
        continue;
      }
      if (beforeRow.blockedBy === 'outbound_only') {
        refused.push({ id: method, code: 'outbound_only_machine' });
        continue;
      }
      if (beforeRow.changeable === false) {
        refused.push({ id: method, code: 'not_changeable' });
        continue;
      }

      // outbound-only blocks, never erases. Turning it ON closes every method it blocks (by
      // name — only when the bind is really non-loopback); turning it OFF restores them.
      const bindNonLoopback = rowBindNonLoopback(beforeRowOf(rows, 'tailnet_bind'));
      if (method === 'outbound_only') {
        const changed = enabled !== rowIsOpen(beforeRow);
        // Captured BEFORE the projection mutates the rows: what was blocked comes back when the fact
        // turns off, and what is closed is named when it turns on.
        const restored = rows.filter((row) => row.state === 'blocked' && BLOCKED_BY_OUTBOUND_ONLY.includes(row.id)).map((row) => row.id);
        const closed = enabled
          ? BLOCKED_BY_OUTBOUND_ONLY.filter((id) => id !== 'tailnet_bind' || bindNonLoopback)
          : [];
        for (const row of rows) {
          if (row.id === 'outbound_only') {
            row.state = enabled ? 'on' : 'off';
            row.blockedBy = null;
            row.reason = null;
            row.changeable = true;
            row.pendingRestart = enabled ? bindNonLoopback : false;
          } else if (BLOCKED_BY_OUTBOUND_ONLY.includes(row.id)) {
            if (enabled) {
              row.state = 'blocked';
              row.blockedBy = 'outbound_only';
              row.reason = 'outbound_only_machine';
              row.changeable = false;
            } else if (row.state === 'blocked') {
              // Turning the fact off restores each blocked method to its own preference; the
              // precise per-method state is resolved by the next descriptor read.
              row.state = 'off';
              row.blockedBy = null;
              row.reason = null;
              row.changeable = true;
            }
          }
        }
        if (!enabled) for (const id of restored) opens.add(id);
        for (const id of closed) closes.add(id);
        // A restart is needed only while the bind must MOVE to loopback, i.e. while
        // the running bind is non-loopback.
        if (enabled && bindNonLoopback) restartNeeded = true;
        accepted.push({ method, enabled, value: null, changed, closes: closed });
        continue;
      }

      const wasOpen = rowIsOpen(beforeRow);
      const afterRow = rows.find((row) => row.id === method);
      afterRow.state = enabled ? 'on' : 'off';
      afterRow.blockedBy = null;
      afterRow.reason = null;
      if (method === 'tailnet_bind') restartNeeded = true; // CTM_HOST is resolved once, at require time
      const closed = wasOpen && !enabled ? [method] : [];
      if (!wasOpen && enabled) opens.add(method);
      for (const id of closed) closes.add(id);
      accepted.push({ method, enabled, value: normalized.value, changed: wasOpen !== enabled, closes: closed });
    }

    return { rows, accepted, refused, opens: [...opens], closes: [...closes], restartNeeded };
  }

  function beforeRowOf(rows, id) {
    return rows.find((row) => row.id === id) || null;
  }

  /**
   * The after-set and what it opens/closes. This function performs NO write of any kind.
   */
  async function preview(req, change) {
    const before = await buildAccessMethods();
    const plan = _plan(before, change);
    const path = pathOfRequest ? pathOfRequest(req) : 'unknown';
    const pathMethod = PATH_METHOD[path] || null;
    const cutsOffCaller = !!pathMethod && plan.closes.includes(pathMethod);
    const restartAppliesAt = plan.restartNeeded ? 'next_restart' : null;
    return {
      after: plan.rows,
      opens: plan.opens,
      closes: plan.closes,
      restartNeeded: plan.restartNeeded,
      cutsOffCaller,
      restartAppliesAt,
      refused: plan.refused,
      path,
    };
  }

  /** The tailnet_bind value: an explicit Tailscale address, else the first this host holds. */
  function _tailnetHost(value) {
    const candidate = String(value || '').trim() || firstTailscaleHost();
    if (!candidate) return null;
    const decision = normalizeBindHost(candidate);
    if (!decision.ok) return null;
    // A NON-Tailscale value is refused — a loopback value would silently mean "off".
    if (!isTailscaleIPv4(decision.host) && !isTailscaleIPv6(decision.host)) return null;
    return decision.host;
  }

  /** Every other transport key rides through, like lib/api/egress.js:227-235, so the rewrite keeps them. */
  function _transportValues(host) {
    let keys = ['CTM_HOST'];
    try {
      keys = require('./setup-network-config').TRANSPORT_ENV_KEYS;
    } catch {
      keys = ['CTM_HOST']; // expected: the writer's key list is optional; CTM_HOST is the one this method owns
    }
    const values = {};
    for (const key of keys) values[key] = env[key] || '';
    values.CTM_HOST = host;
    return values;
  }

  /**
   * Write one accepted change through its own home. Returns `{changeId?}` for a home that records its
   * own ledger row, or `{status, error}` when the home is not wired / refuses.
   */
  async function _writeMethod(change, ctx) {
    const { method, enabled } = change;
    if (method === 'outbound_only') {
      if (!machineSelf || typeof machineSelf.setSelf !== 'function') return { status: 503, error: 'adapter_unavailable' };
      await machineSelf.setSelf({ outbound_only: enabled ? 1 : 0 }, now());
      return {};
    }
    if (method === 'tailnet_bind') {
      if (typeof writeEnvTransportConfig !== 'function') return { status: 503, error: 'adapter_unavailable' };
      writeEnvTransportConfig(_transportValues(change.host || '127.0.0.1'), {});
      return {};
    }
    if (method === 'lan_listener' || method === 'mdns') {
      if (!prefs || typeof prefs.set !== 'function') return { status: 503, error: 'adapter_unavailable' };
      // The store writes this row itself. `reverts` is forwarded for a rollback so the link is
      // recorded the moment the store accepts it (the store persists it as the row's own `reverts`).
      const changeId = prefs.set(method, enabled, { by: ctx.by, revertDeadline: ctx.revertDeadline, reverts: ctx.reverts });
      return { changeId };
    }
    if (method === 'relay') {
      if (!relay || typeof relay.enable !== 'function') return { status: 503, error: 'adapter_unavailable' };
      const result = await relay.enable(enabled === true);
      return _writeFailure(result) || {};
    }
    if (method === 'dev_tunnel') {
      const fn = enabled ? devTunnel && devTunnel.start : devTunnel && devTunnel.stop;
      if (typeof fn !== 'function') return { status: 503, error: 'adapter_unavailable' };
      const result = await fn.call(devTunnel);
      return _writeFailure(result) || {};
    }
    if (method.startsWith('ssh_forward:')) {
      if (!forwards || typeof forwards.set !== 'function') return { status: 503, error: 'adapter_unavailable' };
      const result = await forwards.set(method.slice('ssh_forward:'.length), enabled === true);
      return _writeFailure(result, { status: 409, error: 'not_changeable' }) || {};
    }
    return { status: 409, error: 'not_changeable' };
  }

  /**
   * POST /apply: validate, write through each method's own home, append the ledger row(s) and arm
   * the self-revert when the change can cut the caller off.
   */
  async function apply(req, change) {
    const before = await buildAccessMethods();
    const plan = _plan(before, change);
    if (plan.refused.length > 0) {
      return { status: 409, error: plan.refused[0].code, refused: plan.refused };
    }
    if (plan.accepted.length === 0) {
      return { ok: true, changeIds: [], revertDeadline: null, descriptor: before };
    }
    // Validate every tailnet value BEFORE the first write, so a refusal leaves `.env` untouched.
    for (const accepted of plan.accepted) {
      if (accepted.method !== 'tailnet_bind') continue;
      if (accepted.enabled) {
        const host = _tailnetHost(accepted.value);
        if (!host) return { status: 409, error: 'invalid_tailnet_address' };
        accepted.host = host;
      } else {
        accepted.host = '127.0.0.1';
      }
    }

    const path = pathOfRequest ? pathOfRequest(req) : 'unknown';
    const pathMethod = PATH_METHOD[path] || null;
    const cutsOffCaller = !!pathMethod && plan.closes.includes(pathMethod);
    const by = _byOf(req);
    const changeIds = [];
    let revertDeadline = null;
    for (const accepted of plan.accepted) {
      // Arm only when this very change closes the path the caller arrived through, and never for a
      // restart-gated change (it cannot take effect before the owner restarts).
      const cuts = !!pathMethod && accepted.closes.includes(pathMethod);
      const deadline = cuts && !isRestartGated(accepted.method) ? now() + ACCESS_REVERT_MS : null;
      const beforeRow = beforeRowOf(before.methods || [], accepted.method);
      const from = beforeRow && (beforeRow.state === 'on' || beforeRow.state === 'off')
        ? { enabled: beforeRow.state === 'on' }
        : null;
      const written = await _writeMethod(accepted, { by, revertDeadline: deadline });
      if (written.error) return { status: written.status || 409, error: written.error };
      const changeId = written.changeId || prefs.recordChange({
        method: accepted.method,
        from,
        to: { enabled: accepted.enabled },
        by,
        at: now(),
        revertDeadline: deadline,
      });
      changeIds.push(changeId);
      if (deadline) {
        revertDeadline = deadline;
        _arm(changeId, deadline);
      }
    }
    const descriptor = await buildAccessMethods();
    return { ok: true, changeIds, revertDeadline, cutsOffCaller, descriptor };
  }

  function _byOf(req) {
    return String((req && (req.by || (req.user && req.user.id))) || 'owner').slice(0, 200);
  }

  /** The owner keeps the change — the deadline is cleared and the timer cancelled. */
  function confirm(changeId) {
    const ok = !!(prefs && typeof prefs.markConfirmed === 'function' && prefs.markConfirmed(changeId));
    _cancel(changeId);
    return { ok };
  }

  /**
   * Replay the change's from_json through the same adapter and record a NEW row whose `reverts`
   * names the change it undoes.
   */
  async function rollback(changeId) {
    const row = _findChange(changeId);
    if (!row) return { status: 404, error: 'unknown_change' };
    const from = row.from && typeof row.from === 'object' ? row.from : {};
    const enabled = typeof from.enabled === 'boolean' ? from.enabled : true;
    const method = row.method;
    if (method === 'tailnet_bind' && enabled) {
      const host = _tailnetHost(null);
      if (!host) return { status: 409, error: 'invalid_tailnet_address' };
    }
    const written = await _writeMethod(
      { method, enabled, host: method === 'tailnet_bind' && enabled ? _tailnetHost(null) : '127.0.0.1' },
      { by: 'rollback', revertDeadline: null, reverts: changeId },
    );
    if (written.error) return { status: written.status || 409, error: written.error };
    _cancel(changeId);
    if (prefs && typeof prefs.markReverted === 'function') prefs.markReverted(changeId);
    const newId = written.changeId || prefs.recordChange({
      method,
      from: { enabled: !enabled },
      to: { enabled },
      by: 'rollback',
      at: now(),
      reverts: changeId,
    });
    const descriptor = await buildAccessMethods();
    return { ok: true, changeIds: [newId], descriptor };
  }

  function _findChange(changeId) {
    if (!prefs) return null;
    const id = String(changeId || '');
    if (!id) return null;
    const rows = typeof prefs.listChanges === 'function' ? prefs.listChanges(500) : [];
    const found = (rows || []).find((row) => row && row.id === id);
    if (found) return found;
    const pending = typeof prefs.pendingReverts === 'function' ? prefs.pendingReverts() : [];
    return (pending || []).find((row) => row && row.id === id) || null;
  }

  /**
   * At boot, re-arm every pending revert for the time REMAINING. An already-expired
   * deadline reverts now.
   */
  function rearmPendingReverts() {
    const pending = prefs && typeof prefs.pendingReverts === 'function' ? prefs.pendingReverts() : [];
    let armed = 0;
    for (const row of pending || []) {
      if (!row || !row.id || !row.revertDeadline) continue;
      _cancel(row.id);
      _arm(row.id, row.revertDeadline);
      armed += 1;
    }
    return { armed };
  }

  return { preview, apply, confirm, rollback, rearmPendingReverts };
}

/**
 * Does `dispatchPluginRoute` accept a synthetic in-process request? This builds one
 * — a readable stream carrying the JSON body, a loopback socket and the plugin mount path — and drives
 * the dispatcher with it, so the relay toggle needs no HTTP hop and no loopback port.
 *
 * Measured by tests/access-methods-apply.test.js against a stub `POST /api/plugins/relay/enable` route.
 *
 * @param {object} input
 * @param {Function} input.dispatchPluginRoute lib/api-router.js's dispatcher
 * @param {string} [input.pluginId] the plugin whose route to drive (default 'relay')
 * @param {string} [input.actionPath] the route path on that plugin (default '/enable')
 * @returns {{enable: (enabled: boolean) => Promise<{ok:boolean,status:number,body:any}>}}
 */
function createInProcessPluginAdapter({ dispatchPluginRoute, pluginId = 'relay', actionPath = '/enable' } = {}) {
  return {
    async enable(enabled) {
      if (typeof dispatchPluginRoute !== 'function') throw new Error('plugin_dispatch_unavailable');
      const { Readable } = require('node:stream');
      const url = `/api/plugins/${pluginId}${actionPath}`;
      const payload = JSON.stringify({ enabled: enabled === true });
      const req = Readable.from([Buffer.from(payload)]);
      req.method = 'POST';
      req.url = url;
      req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) };
      req.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      const capture = createCaptureResponse();
      const handled = await dispatchPluginRoute(req, capture.res, new URL(`http://127.0.0.1${url}`));
      if (!handled) throw new Error('plugin_route_unmatched');
      if (capture.statusCode >= 400) throw new Error(`plugin_route_refused_${capture.statusCode}`);
      return { ok: true, status: capture.statusCode, body: capture.body() };
    },
  };
}

/** A minimal ServerResponse stand-in that records status, headers and body. */
function createCaptureResponse() {
  const chunks = [];
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    writeHead(code, headers) {
      res.statusCode = Number(code) || 0;
      res.headersSent = true;
      void headers;
      return res;
    },
    setHeader() {},
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.writableEnded = true;
      return res;
    },
    write(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
  };
  return {
    res,
    get statusCode() { return res.statusCode; },
    body() {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text; // expected: a non-JSON plugin body is returned as text, never a throw out of the adapter
      }
    },
  };
}

module.exports = {
  createAccessMethodsApply,
  createInProcessPluginAdapter,
  accessPathOfRequest,
  firstTailscaleHost,
  isRestartGated,
  normalizeChange,
  BLOCKED_BY_OUTBOUND_ONLY,
  RESTART_GATED,
  PATH_METHOD,
};
