'use strict';

// Hub -> BOX HTTP forwarders for a MIRROR session, hand-split VERBATIM out of
// lib/remote-machine-catalog.js when that file reached the 1500-line cap (tools/file-size-lint.js).
//
// A hub-side session the hub does not own (a box-owned mirror id, deliberately NOT in the hub's
// sessions Map) is acted on THE BOX: the lifecycle verbs, the model picker's four calls, the
// delegate-prefs ladder read/writes, "Clear N finished" and the rename/star write all dial the
// owning machine over the proxy leg and return the box's own status + body VERBATIM, falling
// back to the shared 503 refusal shape when the box cannot be reached. resume-on-machine is the
// same decision for a resume.
//
// A FACTORY taking the catalog's private helpers, so this module never requires the catalog back
// (lib/** stays acyclic). Every identifier keeps its name, so every call site in the catalog is
// byte-identical to before the move.

// The shared refusal names
// the machine by its LABEL — `name || id` is never re-derived here. The helper reads its registry
// lazily, so this edge adds no load-order cycle to the catalog's graph.
const { ownerNameOf } = require('./machine-owner-label');

//
// plain-words dial refusals
//
// The ONE place a dial code becomes a sentence. `code` stays on the wire for machines; this is
// the `message` a client shows when it has no code→text table of its own, so the desktop and the
// phone can never drift. No status codes and no transport jargon ("origin", "demoted", "tunnel") are
// allowed in the words — a client that renders the raw status is the bug this replaces.
//
// One clause per code FAMILY, the same family split lib/dial-outcome.js lists (the errno/unreachable
// group, the demoted-direct refusal, the connect deadline, the TLS group, the policy group), plus a
// default so a code this table has never seen still gets words. A caller that owns the verb passes it
// (`{ action: 'cleared' }`); the default verb is "changed".

const DIAL_UNREACHABLE_REASON = "can't be reached from this machine right now.";
const DIAL_TLS_VERIFY_REASON = "couldn't be verified as the machine you trust.";

/** dial code → the clause that follows the machine name. Every code in lib/dial-outcome.js is here. */
const DIAL_FAILURE_REASONS = Object.freeze({
  // The machine is gone/disabled, or a plain connect(2) refusal — off, asleep, or off the network.
  machine_unreachable: DIAL_UNREACHABLE_REASON,
  ECONNREFUSED: DIAL_UNREACHABLE_REASON,
  ENOTFOUND: DIAL_UNREACHABLE_REASON,
  EHOSTUNREACH: DIAL_UNREACHABLE_REASON,
  ENETUNREACH: DIAL_UNREACHABLE_REASON,
  EAI_AGAIN: DIAL_UNREACHABLE_REASON,
  EHOSTDOWN: DIAL_UNREACHABLE_REASON,
  ENETDOWN: DIAL_UNREACHABLE_REASON,
  EADDRNOTAVAIL: DIAL_UNREACHABLE_REASON,
  // The machine is up but will not take a fresh direct connection from this machine just now.
  machine_origin_demoted: "isn't taking a direct connection from this machine right now.",
  // The connect phase ran out its budget before the machine answered.
  machine_connect_deadline: "didn't answer in time.",
  // The secure handshake to the machine did not finish.
  machine_tls_handshake_timeout: 'took too long to set up a secure connection.',
  // The machine could not prove it is the one this hub trusts.
  machine_tls_pin_missing: DIAL_TLS_VERIFY_REASON,
  machine_tls_pin_mismatch: DIAL_TLS_VERIFY_REASON,
  // The machine requires an encrypted connection this hub could not offer.
  machine_plaintext_refused: 'refused the secure connection this machine needs.',
  // Local policy refuses the dial before any socket is opened.
  CTM_EXTERNAL_NETWORK_DISABLED: DIAL_UNREACHABLE_REASON,
  CTM_PRIMARY_PORT_FROM_TEST: DIAL_UNREACHABLE_REASON,
  // The machine is on its way back, so this is a wait, not an outage.
  machine_restarting: 'is restarting.',
});

const DIAL_FAILURE_REASON_DEFAULT = DIAL_UNREACHABLE_REASON;

/**
 * One or two plain sentences for a failed dial: the machine can't be reached from this machine right
 * now, nothing was `<action>`, and what to try next. `code` is any dial code (lib/dial-outcome.js,
 * plus this module's own `machine_unreachable`/`machine_restarting`); an unknown code gets the default
 * clause. The machine name is always named. No status codes and no transport jargon appear.
 *
 * @param {string} code
 * @param {string} machineName
 * @param {{action?: string}} [opts] the verb the caller's action used ("cleared", "changed", …)
 * @returns {string}
 */
function dialFailureMessage(code, machineName, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const label = String(machineName == null ? '' : machineName).trim() || 'The machine';
  const action = String(options.action == null ? '' : options.action).trim() || 'changed';
  const reason = DIAL_FAILURE_REASONS[String(code == null ? '' : code)] || DIAL_FAILURE_REASON_DEFAULT;
  return `${label} ${reason} Nothing was ${action}. Try again in a minute; if it keeps failing, check that ${label} is awake and on the network.`;
}

function createMachineForwarders({ _d, _string, _peer, _findMachine, _enabledMachines, getMirrorSessionMachine }) {
  //
  // lifecycle routing for a mirror session
  //

  /**
   * The registry row a mirror lookup resolved to (null when the machine is gone/disabled).
   *
   * Exported as `machineRowForMirror` for the forwarder: the mirror lookup answers WHO owns an id, this answers WHERE to
   * send it (and whether the box is known to be down). Same function, same behaviour — the internal
   * name stays for the lifecycle forwarder below.
   */
  function _machineRowForMirror(mirror, d) {
    if (!mirror) return null;
    const machine = _findMachine(mirror.machineInstanceId, d);
    if (!machine || machine.enabled === false || !_string(machine.url, 1000)) return null;
    return machine;
  }

  /**
   * The shared middle of every mirror forwarder (lifecycle + the lead-model): resolve the mirror to
   * the registry row that owns it, or name the ONE refusal shape when the box cannot be reached.
   *
   * Split this into a VALUE-returning twin so
   * a forwarder that owns its own HTTP answer (lib/phone-owner-route.js) reaches the same row/health
   * decision: `{ok:true, machine, machineName, proxy}` or `{ok:false, status:503, body}`.
   *
   * @returns {{ok: true, machine: object, machineName: string, proxy: object}
   *         | {ok: false, status: number, body: object}}
   */
  function resolveForwardTarget(mirror, deps = {}) {
    const d = _d(deps);
    const machine = _machineRowForMirror(mirror, d);
    const machineName = ownerNameOf(machine || mirror);
    const refuse = (code, error) => ({
      ok: false, status: 503, body: { ok: false, code, error, machine: mirror.machineInstanceId, machineName },
    });
    // Never a local act: an action on a session the hub does not own is refused, not silently applied
    // to a same-id session on this host (which does not exist anyway).
    if (!machine) return refuse('machine_unreachable', `Machine ${machineName} is not available`);
    if (_string(machine.health, 40) === 'unreachable') return refuse('machine_unreachable', `Machine ${machineName} is unreachable`);
    // The box is coming back, so this is a RETRY, not a death — the same 503 and
    // the same shape, with its own code so the UI can say "restarting" instead of "unreachable".
    if (_string(machine.health, 40) === 'restarting') return refuse('machine_restarting', `${machineName} is restarting — try again in a few seconds`);
    const proxy = _peer('proxy', d);
    if (!proxy || typeof proxy.forwardMachineHttp !== 'function') return refuse('machine_unreachable', `Machine ${machineName} could not be reached`);
    return { ok: true, machine, machineName, proxy };
  }

  /**
   * The writing half of the same decision (the three bodies below are byte-identical to what each
   * forwarder used to write inline): write the refusal and answer the request.
   *
   * @returns {{machine: object, machineName: string, proxy: object}|null} null = already refused here
   */
  function _forwardTarget(res, mirror, d) {
    const target = resolveForwardTarget(mirror, d);
    if (!target.ok) { _sendJson(res, target.status, target.body); return null; }
    return { machine: target.machine, machineName: target.machineName, proxy: target.proxy };
  }

  /**
   * The shared tail: a failed dial is the one refusal shape, and the box's own status + body are
   * returned VERBATIM — the client parses the box's answer exactly as it parses the local one.
   *
   * A 503 body also carries `message`: the plain-words refusal for `code`, so the client shows text
   * and never maps a code itself. `code`/`error`/`machine`/`machineName` are unchanged; the caller
   * passes the action verb (`{ action: 'cleared' }`) so the sentence says what did not happen.
   *
   * @returns {true} always — the request was answered here.
   */
  function _relayBoxAnswer(res, result, mirror, machineName, opts = {}) {
    if (!result || !result.ok) {
      const code = (result && result.code) || 'machine_unreachable';
      _sendJson(res, 503, {
        ok: false, code,
        error: (result && result.error) || `Machine ${machineName} is unreachable`,
        message: dialFailureMessage(code, machineName, opts),
        machine: mirror.machineInstanceId, machineName,
      });
      return true;
    }
    if (!res.headersSent) {
      res.writeHead(Number(result.status) || 502, { 'Content-Type': result.contentType || 'application/json' });
      res.end(result.text || '');
    }
    return true;
  }

  /**
   * ownership routing, HTTP half: `POST /api/sessions/:id/(park|revive|pin|wake|attention-dismiss)` for a
   * MIRROR session must be acted on the BOX, never locally — the hub's `parkSession`/`getSession`
   * would otherwise be asked about a session it does not have (mirror sessions are deliberately
   * NOT in the hub's sessions Map).
   *
   * @returns {Promise<boolean>} true = the request was answered here (do NOT run the local handler)
   */
  async function forwardLifecycleRequest(req, res, sessionId, action, deps = {}) {
    const d = _d(deps);
    const verb = _string(action, 20);
    if (!['park', 'revive', 'pin', 'wake', 'attention-dismiss'].includes(verb)) return false;
    const mirror = getMirrorSessionMachine(sessionId, d);
    if (!mirror) return false; // local requests retain their unread stream
    const target = _forwardTarget(res, mirror, d);
    if (!target) return true;
    let body;
    try {
      body = await _readForwardBody(req, LIFECYCLE_BODY_LIMIT_BYTES);
    } catch (error) {
      return _sendJson(res, error && error.message === 'request_body_too_large' ? 413 : 400, { ok: false, code: 'invalid_request', message: error && error.message || 'Invalid request.' });
    }
    const result = await target.proxy.forwardMachineHttp({
      machine: target.machine,
      pathname: `/api/sessions/${encodeURIComponent(sessionId)}/${verb}`,
      method: 'POST',
      body,
      deps: d,
    });
    return _relayBoxAnswer(res, result, mirror, target.machineName);
  }

  //
  // the model picker's four calls for a MIRROR session
  //
  //
  // `GET .../lead-model/options`, `POST .../lead-model`, `GET .../lead-model/request` and
  // `DELETE .../lead-model/request` are answered hub-locally today, and for a mirror id that is a
  // `404 session_not_found` (the id is deliberately NOT in the hub's sessions Map, so
  // lib/lead-model-options.js can never serve it). The BOX owns the session, its CLI and its
  // servability rules, so the four calls are forwarded there exactly like the lifecycle verbs
  // above: a local id takes the byte-identical existing path, an unknown/down box is the shared 503
  // `machine_unreachable`, and otherwise the box's status + body come back VERBATIM.

  /** kind → the BOX route it belongs to. `switch` is the only kind that carries a body. */
  const LEAD_MODEL_FORWARDS = Object.freeze({
    options: { method: 'GET', suffix: '/lead-model/options' },
    switch: { method: 'POST', suffix: '/lead-model' },
    request: { method: 'GET', suffix: '/lead-model/request' },
    'request-cancel': { method: 'DELETE', suffix: '/lead-model/request' },
  });

  // The local POST handler's own bound (lib/api/sessions.js handleLeadModelSwitch: 4 KiB), so a body
  // the hub itself would refuse is never dialled out. The bytes forwarded are the caller's, as-is.
  const LEAD_MODEL_BODY_LIMIT_BYTES = 4 * 1024;
  const LIFECYCLE_BODY_LIMIT_BYTES = 64 * 1024;

  /** The request's query string, unchanged ('' when there is none). */
  function _searchOf(req) {
    const raw = String((req && req.url) || '');
    const at = raw.indexOf('?');
    return at < 0 ? '' : raw.slice(at);
  }

  /** The request's own path — the part of `req.url` before `?`, never decoded/re-encoded. */
  function _pathOf(req) {
    const raw = String((req && req.url) || '');
    const at = raw.indexOf('?');
    return at < 0 ? raw : raw.slice(0, at);
  }

  // (lib/remote-session-forward.js:58-61): the hub's OWN device token and the picker's routing
  // param belong to the first hop and must never be dialled to the box — the box's own `getAuthToken`
  // prefers `?token=` over the peer Bearer, so a forwarded `token` would shadow the peer credential.
  const DELEGATE_PREFS_STRIPPED_PARAMS = Object.freeze(['token', 'machine']);

  // The delegate-prefs
  // READ plus the two WRITES that set a rung of the box's own ladder cross the same peer leg. Any other
  // verb is not a delegate-prefs forward at all (the caller keeps its unchanged local path).
  const DELEGATE_PREFS_FORWARD_METHODS = Object.freeze(['GET', 'PUT', 'DELETE']);

  /**
   * The delegate-prefs read's query string with the hub's protocol params removed ('' when nothing is
   * left). `ctm_session_id` and `agent` — everything that is the box's business — cross unchanged.
   */
  function _delegatePrefsSearch(req) {
    const raw = _searchOf(req);
    if (!raw) return '';
    const params = new URLSearchParams(raw);
    for (const key of DELEGATE_PREFS_STRIPPED_PARAMS) params.delete(key);
    const rest = params.toString();
    return rest ? `?${rest}` : '';
  }

  /** The request body as the caller wrote it, bounded like the local handler. */
  function _readForwardBody(req, limitBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (fn, value) => { if (done) return; done = true; fn(value); };
      req.on('data', (chunk) => {
        if (done) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > limitBytes) { finish(reject, new Error('request_body_too_large')); return; }
        chunks.push(buf);
      });
      req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
      req.on('error', (error) => finish(reject, error));
    });
  }

  /**
   * Like forwardLifecycleRequest: true = the request was answered here (do NOT run the local handler).
   *
   * @param {'options'|'switch'|'request'|'request-cancel'} kind
   * @returns {Promise<boolean>}
   */
  async function forwardLeadModelRequest(req, res, sessionId, kind, deps = {}) {
    const d = _d(deps);
    const spec = LEAD_MODEL_FORWARDS[_string(kind, 20)];
    if (!spec) return false;
    const mirror = getMirrorSessionMachine(sessionId, d);
    if (!mirror) return false; // a LOCAL session takes the byte-identical existing path
    const target = _forwardTarget(res, mirror, d);
    if (!target) return true;
    let body = '';
    if (spec.method === 'POST') {
      // Mirrors lib/api/sessions.js handleLeadModelSwitch's own admission (413 too large / 400
      // otherwise, same body) so the two agreement points cannot drift.
      try { body = await _readForwardBody(req, LEAD_MODEL_BODY_LIMIT_BYTES); }
      catch (error) { return _sendJson(res, error && error.message === 'request_body_too_large' ? 413 : 400, { ok: false, code: 'invalid_request', message: error && error.message || 'Invalid request.' }); }
    }
    const result = await target.proxy.forwardMachineHttp({
      machine: target.machine,
      pathname: `/api/sessions/${encodeURIComponent(sessionId)}${spec.suffix}`,
      search: _searchOf(req),
      method: spec.method,
      body,
      deps: d,
    });
    return _relayBoxAnswer(res, result, mirror, target.machineName);
  }

  /**
   * GET,
   * and PUT/DELETE:
   * /api/models/delegate-prefs[?ctm_session_id=<id>&agent=<a>] for a BOX-owned session is answered by
   * the box's own Memda ladder (session pick > per-agent default > vendor), not the hub's — the READ,
   * and the per-session / per-agent WRITES that set those rungs, take the same peer leg. Returns true
   * when the response was written (forwarded or refused); false for a local/unclaimed id or an
   * unsupported verb (the caller takes the unchanged proxyHttp path).
   *
   * @returns {Promise<boolean>}
   */
  async function forwardDelegatePrefsRequest(req, res, sessionId, deps = {}) {
    const d = _d(deps);
    const method = String((req && req.method) || '').toUpperCase();
    if (!DELEGATE_PREFS_FORWARD_METHODS.includes(method)) return false;
    const mirror = getMirrorSessionMachine(sessionId, d);
    if (!mirror) return false; // a LOCAL session takes the byte-identical existing path
    const target = _forwardTarget(res, mirror, d);
    if (!target) return true;
    let body = '';
    if (method === 'PUT') {
      // Mirrors lib/api/sessions.js handleLeadModelSwitch's own admission (413 too large / 400
      // otherwise, same body) so the two agreement points cannot drift.
      try { body = await _readForwardBody(req, LEAD_MODEL_BODY_LIMIT_BYTES); }
      catch (error) { return _sendJson(res, error && error.message === 'request_body_too_large' ? 413 : 400, { ok: false, code: 'invalid_request', message: error && error.message || 'Invalid request.' }); }
    }
    const result = await target.proxy.forwardMachineHttp({
      machine: target.machine,
      pathname: _pathOf(req),
      search: _delegatePrefsSearch(req),
      method,
      body,
      deps: d,
    });
    return _relayBoxAnswer(res, result, mirror, target.machineName);
  }

  /**
   * The
   * sidebar's "Clear N finished" retires a lead's finished workers by POSTing { lead } (or { ids }) to
   * /api/sessions/workers/retire. For a BOX-owned lead those rows live in the box's worker_sessions,
   * so the call is forwarded to the owning machine by looking the ids up in the mirror union.
   * Returns true when the response was written (forwarded, or refused); false when every id is local
   * or unclaimed (the caller runs the byte-identical local path).
   *
   * Unlike the per-session forwards above, this route carries the ids in its BODY, not in the path — so
   * the ownership decision is made here, after the caller has parsed and validated the JSON, and the
   * body is re-serialized byte-for-byte to the one machine that owns every id.
   *
   * @param {object} body the already-parsed, already-validated request body ({ ids?: string[], lead?: string })
   * @returns {Promise<boolean>}
   */
  async function forwardWorkersRetireRequest(req, res, body, deps = {}) {
    const d = _d(deps);
    const raw = body && typeof body === 'object' ? body : {};
    const candidates = [];
    if (typeof raw.lead === 'string' && raw.lead.trim()) candidates.push(raw.lead.trim());
    if (Array.isArray(raw.ids)) {
      for (const entry of raw.ids) {
        const id = _string(entry, 200);
        if (id) candidates.push(id);
      }
    }
    if (!candidates.length) return false;
    const mirrors = candidates.map((id) => getMirrorSessionMachine(id, d));
    const claimed = mirrors.filter(Boolean);
    if (!claimed.length) return false; // every id is local or unclaimed: the byte-identical local path
    const machineInstanceId = claimed[0].machineInstanceId;
    // A mix of local and mirror ids, or mirrors of two different machines, has no single owner to send
    // the one POST to — never split the call, never apply half of it here.
    if (claimed.length !== candidates.length || claimed.some((m) => m.machineInstanceId !== machineInstanceId)) {
      _sendJson(res, 400, { ok: false, code: 'mixed_owners', message: 'Retire ids must all belong to one machine.' });
      return true;
    }
    const mirror = claimed[0];
    const target = _forwardTarget(res, mirror, d);
    if (!target) return true; // a refusal was already written
    const result = await target.proxy.forwardMachineHttp({
      machine: target.machine,
      pathname: '/api/sessions/workers/retire',
      search: '',
      method: 'POST',
      // forwardMachineHttp sets `Content-Type: application/json` itself for a non-GET/HEAD verb; the
      // caller's own JSON body crosses unmodified.
      body: JSON.stringify(raw),
      deps: d,
    });
    if (!result || !result.ok) {
      // One operator line per failed retire forward — the route, the machine id and the dial code —
      // so a clear that never reached the box is provable from the hub's own log (no owner text).
      console.warn(`[catalog-forward] route=workers-retire machine=${_string(target.machine.instanceId, 160)} code=${(result && result.code) || 'machine_unreachable'}`); /* machine-id-ok: operator log key=value field, never shown to a person */
    }
    return _relayBoxAnswer(res, result, mirror, target.machineName, { action: 'cleared' });
  }

  /**
   * A rename or
   * star of a BOX-owned session is the box's write. Body-keyed like forwardWorkersRetireRequest: the
   * caller has parsed and validated the JSON; the body is re-serialized to the owning box's same route.
   * Returns true when the response was written (forwarded or refused); false for a local/unclaimed id
   * (the caller runs the byte-identical local path).
   *
   * @param {object} body the already-parsed request body ({ sessionId?: string, id?: string, ... })
   * @returns {Promise<boolean>}
   */
  async function forwardSessionTitleWrite(req, res, body, deps = {}) {
    const d = _d(deps);
    const raw = body && typeof body === 'object' ? body : {};
    const id = _string(raw.sessionId || raw.id, 200);
    if (!id) return false;
    const mirror = getMirrorSessionMachine(id, d);
    if (!mirror) return false;
    const target = _forwardTarget(res, mirror, d);
    if (!target) return true;
    const result = await target.proxy.forwardMachineHttp({
      machine: target.machine, pathname: _pathOf(req), search: '', method: 'POST',
      body: JSON.stringify(raw), deps: d,
    });
    return _relayBoxAnswer(res, result, mirror, target.machineName);
  }

  function _sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    if (res.headersSent) return true;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return true;
  }

  /**
   * Action half: the machine a stopped session should be RESUMED on, when its origin
   * instance is a registered, reachable box. '' / not-registered / not-reachable ⇒ null (today's flow).
   */
  function resumeMachineFor(ctmSessionId, deps = {}) {
    const d = _d(deps);
    const id = _string(ctmSessionId, 200);
    if (!id) return null;
    const machines = _enabledMachines(d);
    if (!machines.length) return null;
    let originId = '';
    try {
      const facts = _peer('originFacts', d);
      if (!facts || typeof facts.resumeOriginFacts !== 'function') return null;
      // `resumeOriginFacts` is the ONE relative-origin rule (lib/resume-origin-facts.js): it already
      // knows how to compare the row's origin against THIS instance's lineage, and it now also carries
      // the raw origin id, which is the key the machine registry is pinned by.
      const looked = facts.resumeOriginFacts(d.db || null, id, {}) || {};
      if (looked.origin !== 'other_instance') return null;
      originId = _string(looked.originInstanceId, 160);
    } catch {
      return null; // expected: no DB / pre-boot -> today's flow, byte-identical
    }
    if (!originId) return null;
    const machine = machines.find((row) => _string(row.instanceId, 160) === originId) || null;
    if (!machine || _string(machine.health, 40) !== 'reachable') return null;
    return { instanceId: _string(machine.instanceId, 160), displayName: _string(machine.displayName, 200) };
  }

  /** action half: resume this session ON the box, through the allowlist (no widening —
   *  a resume needs `id`, `cmd`, `args`, `cwd`, `label`/`title`, all of which are already on it). */
  async function forwardResumeOnMachine({ launch, machine } = {}, deps = {}) {
    const d = _d(deps);
    const row = (machine && machine.url ? machine : null) || _findMachine(machine && machine.instanceId, d);
    if (!row || !_string(row.url, 1000)) return { ok: false, code: 'machine_unreachable', error: 'machine_url_missing' };
    const create = _peer('create', d);
    if (!create || typeof create.filterRemoteCreateForward !== 'function' || typeof create.sendRemoteCreate !== 'function') {
      return { ok: false, code: 'machine_unreachable', error: 'catalog_create_peer_not_wired' };
    }
    const payload = create.filterRemoteCreateForward({
      id: launch && launch.id,
      cmd: launch && launch.cmd,
      args: launch && launch.args,
      cwd: launch && launch.cwd,
      label: launch && launch.title,
      title: launch && launch.title,
    });
    // Pool: name the target so a pool member gets the pool credential (a no-target dial is env-only).
    const result = await create.sendRemoteCreate({ machineUrl: row.url, payload, deps: { ...d, instanceId: _string(row.instanceId, 160), row } }); // The row carries the LAN pin
    // a box that answers
    // `resume-blocked` (its deterministic refusal — no transcript to resume) is a failure WITH the
    // answer attached. Pass the frame through untouched so the caller can surface the same card the
    // local path shows; nothing is mirrored, because nothing was created. The field is absent on every
    // other failure, so a caller that does not read it is byte-identical to before.
    if (!result.ok) return { ok: false, code: result.code, error: result.error, ...(result.blockedFrame ? { blockedFrame: result.blockedFrame } : {}) };
    const frame = result.frame || {};
    const sessionId = _string(frame.id || payload.id, 200);
    if (sessionId && typeof create.recordMirrorSession === 'function') create.recordMirrorSession(sessionId, row);
    return {
      ok: true,
      sessionId: sessionId || _string(payload.id, 200),
      machineInstanceId: _string(row.instanceId, 160),
      machineName: _string(row.displayName, 200),
    };
  }
  return {
    _machineRowForMirror,
    resolveForwardTarget,
    _forwardTarget,
    _relayBoxAnswer,
    forwardLifecycleRequest,
    forwardLeadModelRequest,
    forwardDelegatePrefsRequest,
    forwardWorkersRetireRequest,
    forwardSessionTitleWrite,
    _sendJson,
    resumeMachineFor,
    forwardResumeOnMachine,
  };
}

module.exports = { createMachineForwarders, dialFailureMessage };
