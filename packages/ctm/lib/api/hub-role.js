'use strict';

// The hub-role HTTP surface.
//
//   GET    /api/hub-role                                    authorized read (safe summary, no operations)
//   POST   /api/hub-role/preflight                          admin + loopbackOnly (owner preview)
//   PUT    /api/hub-role                                    admin + loopbackOnly (owner commit, 202)
//   GET    /api/hub-role/operations/:requestId              admin + loopbackOnly (owner read by id)
//   GET    /api/machine-responsibilities                    admin + loopbackOnly
//   PUT    /api/machine-responsibilities/:name              admin + loopbackOnly
//   POST   /api/machine-identity/successor                  admin + loopbackOnly (owner re-key)
//   POST   /api/machines/:id/hub-role/preflight             owner dashboard orchestrator
//   PUT    /api/machines/:id/hub-role                       owner dashboard orchestrator
//   GET    /api/machines/:id/hub-role/operations/:requestId owner dashboard orchestrator
//   GET    /api/population-assignment                      admin + loopbackOnly (owner config read)
//   PUT    /api/population-assignment                      admin + loopbackOnly (owner config write)
//   POST   /api/population-assignment/auto                 admin + step-up (owner "Finish setup")
//   GET    /api/machines/:id/population-assignment         owner dashboard orchestrator
//   PUT    /api/machines/:id/population-assignment         owner dashboard orchestrator
//
// THE SUMMARY IS AN ORDINARY AUTHORIZED READ. lib/auth-rules.js gives it `read` scope and no
// step-up; the auth wall is the whole gate. It publishes the same bounded role view the manifest
// does — no operations, no actors, no secrets — so it needs no owner check of its own.
//
// EVERY OTHER ROUTE IS OWNER-ONLY, TWICE: the auth wall (admin + loopbackOnly, and never
// peerControl — the pool bearer can never reach a role write, so the wall answers 403 loopback_only
// first), then this module's own principal check (403 not_owner for any machine/pool/reach/sync
// caller the wall could ever admit). The owner principal comes from `req.ctmAuth` ONLY — never a
// header, a query parameter or a body field.
//
// Adds FOUR routes on the same posture: the owner-pinned population
// assignment, read and written through lib/population-configuration.js. The two `/api/machines/:id/`
// orchestrators reuse the EXACT verified owner channel and manifest identity pin the hub-role
// orchestrators use — a LAN/public row, a reach link or a shared pool bearer is never an owner
// channel, and a pool/shared-token caller is never promoted to owner, loopback or not.
//
// Also registers the coordinator switch's participant surface from `register()` below
// (`lib/api/coordinator-switch.js`: PUT/DELETE /api/coordinator-switch/claim[/:switchId], PUT
// /api/coordinator-switch/fence, GET /api/coordinator-switch/capacity, POST
// /api/coordinator-switch/rehome, GET /api/coordinator-switch/facts) — same owner principal, same
// reader, same frozen flag gate, and the same closed name vocabulary below for the orchestrator that
// forwards them over the owner channel.

const { registerApiRoutes } = require('../api-router');
// The ONE rule table, read (never copied) to decide which rows carry `peerOwner`.
const authRules = require('../auth-rules');
// The SAME proven-owner predicate
// authorize() applies, so the handler's own context can never widen what the wall just narrowed. The
// definition is the leaf's (lib/peer-sign.js); importing it from lib/peer-identity.js here would close
// a require cycle through db.js (peer-identity ->../db-owner-client -> db.js -> lib/hub-role.js ->
// lib/auth-rules.js -> lib/auth-rules/parts/01-rule.js -> peer-identity).
const { isOwnerMachine } = require('../peer-sign');
// The pure half lives in the LEAF core (lib/peer-sign.js).
const { isProvenRequest, canBindPeerBody, readJsonBodyBoundToProof } = require('../peer-sign');
const { peerProvenIdentityEnabled } = require('../env-flags');
const hubRole = require('../hub-role');
const populationConfiguration = require('../population-configuration');
const ownerChannel = require('../owner-machine-channel');
// The automatic main machine. A LEAF facade — it requires no route module, so
// this require opens no cycle and the module is configured by server/init/13.js with the owner
// facades the handler already holds.
const autoMainMachine = require('../auto-main-machine');
// The coordinator
// switch's PARTICIPANT surface (`/api/coordinator-switch/*`) lives in its own module and is registered
// from `register()` below with the deps this module already holds — ONE owner principal, ONE body
// reader, ONE process singleton, and no second boot wiring (server/init/13.js is untouched). The
// require is at load time only for the module object; that module requires this one lazily, inside its
// functions, so there is no cycle.
const coordinatorSwitchApi = require('./coordinator-switch');
// The machine-id SUCCESSOR rule. The
// owner door below is a THIN shell over the SAME two functions the automatic paths already call —
// `rekeyMachineRow` (the ONE row/pool/trust writer) and `recordAlias` (the durable proof + pointer
// re-key). No per-table patch lives here. The require is top-level because nothing in that module's
// own load-time graph reaches this one (`./machine-registry/state` is the split-state object, not the
// registry initializer), so there is no cycle.
const machineSuccessor = require('../machine-successor');
// The SAME member-key accessor `successorVerdict` reads (`peerKeyOf(machine) = machine.peer.memberKey`)
// — so the owner path and the probe path can never disagree about what "the same machine" means.
const { peerKeyOf } = require('../member-peer-probe');
// The main-process owner mutation disposition (it observes a detached rejection rather than swallowing
// it) — the same wrapper lib/machine-successor.js's own writers use.
const { dispatchOwnerMutation } = require('../owner-mutation-disposition');

const BODY_LIMIT_BYTES = 256 * 1024;
// The closed set of structured fields a refusal may carry, so a UI can act on it without ever
// seeing an internal message, a stack or an arbitrary property.
const SAFE_ERROR_FIELDS = Object.freeze([
  'field', 'machine', 'settingsUrl', 'preflightId', 'requestId', 'expectedRevision', 'currentRevision',
  'current', 'name', 'from', 'to', 'coordinatorBlockers', 'coordinatorIds', 'reason',
  // The two facts a refused responsibility MOVE publishes — the primary the
  // assignment actually applies (`appliedPrimary`) and the assignment revision this machine holds
  // (`heldRevision`). Both are scalars the store itself computed, so a reconciler can retry at the
  // right primary without ever seeing an internal message.
  'appliedPrimary', 'heldRevision',
]);
// `name` is a STANDARD Error property (HubRoleError, HubRoleStoreError, TypeError …). A refusal may
// carry `name` only when the value is one of the two responsibility names this module knowingly puts
// there — an internal error-class name is never published.
const RESPONSIBILITY_NAMES = Object.freeze(['memory-home', 'fleet-updates']);
const ARRAY_ERROR_FIELDS = Object.freeze(['coordinatorIds', 'coordinatorBlockers']);

// The CLOSED orchestrator route vocabulary: each name has exactly ONE (method, does-it-read-a-body)
// shape, paired with a fixed path in lib/owner-machine-channel.js. A caller supplies a NAME, never a
// path, a method or an arbitrary body shape — so a read can never be turned into a write.
const ORCHESTRATOR_ROUTES = Object.freeze({
  rolePreflight: Object.freeze({ method: 'POST', body: true }),
  roleCommit: Object.freeze({ method: 'PUT', body: true }),
  roleOperation: Object.freeze({ method: 'GET', body: false }),
  // The role-revision fallback: the reconciler reads a box's `hub.revision` here when that box's
  // facts route published no role revision. The path is fixed in lib/owner-machine-channel.js.
  manifest: Object.freeze({ method: 'GET', body: false }),
  populationRead: Object.freeze({ method: 'GET', body: false }),
  populationSet: Object.freeze({ method: 'PUT', body: true }),
  // The coordinator switch's participant verbs. The names are declared
  // here (the one closed vocabulary the orchestrator forwards through) and the paths in
  // lib/owner-machine-channel.js's OWNER_CHANNEL_ROUTES/ALLOWED_ROUTES — so a switch step reaches a
  // machine only by name, on the owner's verified channel, never by a caller-supplied path. The two
  // responsibility moves are the memory-home/fleet-updates writes the memory-home move ceremony needs;
  // `switchClaimRelease` is the one dynamic name — its id rides `options.operationId`, exactly as
  // `roleOperation`'s does.
  switchClaim: Object.freeze({ method: 'PUT', body: true }),
  switchClaimRelease: Object.freeze({ method: 'DELETE', body: false }),
  switchFence: Object.freeze({ method: 'PUT', body: true }),
  switchCapacity: Object.freeze({ method: 'GET', body: false }),
  switchRehome: Object.freeze({ method: 'POST', body: true }),
  switchFacts: Object.freeze({ method: 'GET', body: false }),
  // The phone-auth replica pair -- the coordinator pulls
  // `export`, and the switch copies it onto the target.
  phoneAuthExport: Object.freeze({ method: 'GET', body: false }),
  phoneAuthImport: Object.freeze({ method: 'POST', body: true }),
  responsibilityMoveHome: Object.freeze({ method: 'PUT', body: true }),
  responsibilityMoveUpdates: Object.freeze({ method: 'PUT', body: true }),
  // The owner's "id A is now B" verb — a POST carrying `{priorId, successorId}`. Declared here
  // (the ONE closed orchestrator vocabulary) with its fixed path in lib/owner-machine-channel.js.
  machineIdentitySuccessor: Object.freeze({ method: 'POST', body: true }),
  // The owner's fix for a PEER box — a POST carrying `{machineId}`. Declared here (the
  // ONE closed orchestrator vocabulary) with its fixed path in lib/owner-machine-channel.js, so a
  // peer reconcile reaches a machine only by name, on the owner's verified channel.
  pluginsFix: Object.freeze({ method: 'POST', body: true }),
});

/** The closed, type-checked value of one safe field, or `undefined` when it must not be published. */
function _safeErrorValue(field, error) {
  if (!error) return undefined;
  if (field === 'name') {
    return Object.prototype.hasOwnProperty.call(error, 'name') && RESPONSIBILITY_NAMES.includes(error.name)
      ? error.name
      : undefined;
  }
  const value = error[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (ARRAY_ERROR_FIELDS.includes(field) && Array.isArray(value)) {
    return field === 'coordinatorIds'
      ? value.filter((item) => typeof item === 'string' && item).slice(0, 2)
      : value.slice(0, 32).filter((item) => item && typeof item === 'object');
  }
  return undefined; // an object/function/other shape is never published
}

let _deps = {
  dbModule: null,
  hubRole,
  population: populationConfiguration,
  autoMainMachine,
  resolveOwnerMachineChannel: ownerChannel.resolveOwnerMachineChannel,
  safeSettingsUrl: ownerChannel.safeSettingsUrl,
  ownerChannelRequest: ownerChannel.ownerChannelRequest,
  buildOwnerChannelRoute: ownerChannel.buildOwnerChannelRoute,
  fetchManifestJson: null,
  forwardOwnerRequest: null,
  now: () => Date.now(),
  readJsonRequestBody: null,
  selfInstanceId: null,
};

function _defaultDeps() {
  return {
    dbModule: null,
    hubRole,
    population: populationConfiguration,
    autoMainMachine,
    resolveOwnerMachineChannel: ownerChannel.resolveOwnerMachineChannel,
    safeSettingsUrl: ownerChannel.safeSettingsUrl,
    ownerChannelRequest: ownerChannel.ownerChannelRequest,
    buildOwnerChannelRoute: ownerChannel.buildOwnerChannelRoute,
    fetchManifestJson: null,
    forwardOwnerRequest: null,
    now: () => Date.now(),
    readJsonRequestBody: null,
    selfInstanceId: null,
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...deps };
}

function _resetForTests() {
  _deps = _defaultDeps();
}

function selfId() {
  const fromDeps = typeof _deps.selfInstanceId === 'function' ? _deps.selfInstanceId() : _deps.selfInstanceId;
  if (fromDeps) return String(fromDeps);
  try { return String(_deps.hubRole.selfInstanceId() || ''); } catch { return ''; }
}

/**
 * The OWNER principal: a loopback caller that is not a machine/pool/reach/sync credential. A peer
 * bearer arrives on loopback too (the pool link is a local socket), so "isLoopback" alone is NOT
 * enough — the source is what distinguishes the owner's browser from a paired machine.
 */
function ownerPrincipal(auth) {
  if (!auth || auth.authenticated !== true) return null;
  const source = String(auth.source || '');
  // Kept a literal — converting the `machine-pool` clause would ADD sync-peer-token /
  // pool-uplink (a set change matching neither incident); peerInstanceId below refuses them anyway.
  if (source === 'machine-pool' || source === 'reach-grant' || source === 'sync' || source === 'peer-control') return null;
  if (auth.peerInstanceId) return null;
  if (auth.isLoopback !== true && auth.owner !== true) return null;
  return { principalId: String(auth.principalId || auth.deviceId || 'owner-local'), isOwner: true };
}

function sendJson(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/** A refusal keeps its code and its SAFE closed fields — never an internal message or a stack. */
function fail(res, error) {
  const code = String((error && error.code) || 'internal_error');
  // Two closed business tables, because this module serves two families: the hub role and the
  // owner-pinned population assignment. A status the error already carries always wins.
  const status = Number(error && error.status) || hubRole.BUSINESS_STATUS[code]
    || populationConfiguration.BUSINESS_STATUS[code] || 500;
  const body = { ok: false, code };
  for (const field of SAFE_ERROR_FIELDS) {
    const value = _safeErrorValue(field, error);
    if (value !== undefined) body[field] = value;
  }
  sendJson(res, status, body);
}

/**
 * A bounded body read. An oversized body STOPS being buffered and answers 413; malformed JSON is a
 * 400, never an empty success. Returns `{ok:true, body}` or `{ok:false, status, code}`.
 */
async function readJsonSafe(req) {
  // Body binding: a PROVEN pool principal's bytes must match the `content-digest`
  // its signature covered. The wall could only trust the declared header (it runs before the stream is
  // read) and the injected reader hands back the PARSED body, so the proven path reads the raw stream
  // here — lib/peer-identity.js `readJsonBodyBoundToProof`, whose refusal shape is this function's own
  // (`{ok:false, status, code}`; a mismatch is 401 `peer_digest_mismatch`). The guard also requires a
  // READABLE request, so an in-process dispatch (a plain object whose body the caller already parsed)
  // keeps today's path below instead of faulting on a stream it does not have.
  if (canBindPeerBody(req)) return readJsonBodyBoundToProof(req, { limitBytes: BODY_LIMIT_BYTES });
  if (typeof _deps.readJsonRequestBody === 'function') {
    try {
      // The bound is passed IN: the production reader enforces it, and its oversize code is mapped
      // here rather than being flattened into a 400.
      const body = await _deps.readJsonRequestBody(req, { limitBytes: BODY_LIMIT_BYTES });
      return { ok: true, body: body && typeof body === 'object' ? body : {} };
    } catch (error) {
      // The production reader (server/parts/04-handle-memda.js) signals the bound with the plain
      // message `request_body_too_large` and NO code/status — that exact spelling is the convention
      // this maps; a code or a 413 status is accepted too, for any future reader that adds one.
      const code = String((error && error.code) || '');
      const message = String((error && error.message) || '');
      if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
        return { ok: false, status: 413, code: 'request_too_large' };
      }
      return { ok: false, status: 400, code: 'role_invalid' };
    }
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        // Stop buffering at the limit: the extra bytes are dropped, not accumulated.
        chunks.length = 0;
        finish({ ok: false, status: 413, code: 'request_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        const parsed = JSON.parse(text);
        finish({ ok: true, body: parsed && typeof parsed === 'object' ? parsed : {} });
      } catch {
        finish({ ok: false, status: 400, code: 'role_invalid' });
      }
    });
    req.on('error', () => finish({ ok: false, status: 400, code: 'role_invalid' }));
    // A client that aborts or closes mid-body never emits `end`: settle it, so the handler cannot
    // hang on a promise nobody will resolve.
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'role_invalid' }));
    req.on('close', () => {
      if (!req.complete) finish({ ok: false, status: 400, code: 'role_invalid' });
    });
  });
}

async function _body(req, res) {
  const parsed = await readJsonSafe(req);
  if (!parsed.ok) {
    sendJson(res, parsed.status, { ok: false, code: parsed.code });
    return null;
  }
  return parsed.body;
}

/** A machine row from this box's own registry (the pin the target identity is verified against). */
function machineRowFor(instanceId) {
  const id = String(instanceId || '');
  if (!id) return null;
  const db = _deps.dbModule;
  try {
    if (db && typeof db.listMachineRows === 'function') {
      const row = (db.listMachineRows() || []).find((candidate) => String(candidate && candidate.instanceId) === id);
      if (row) return row;
    }
  } catch { /* expected: an empty/unavailable registry resolves no row */ }
  return null;
}

/** The request path, without a query — the shape the auth-rule table is keyed by. */
function _peerOwnerPathname(req) {
  const raw = String((req && req.url) || '');
  try {
    return new URL(raw, 'http://localhost').pathname;
  } catch {
    return ''; // expected: an unparsable url matches no peerOwner row, so it yields no owner context
  }
}

/**
 * The owner
 * context of a request that arrived with the PEER-CONTROL principal on one of the TARGET-side rows
 * the owner machine channel dials (lib/auth-rules/init/02.js marks them `peerOwner: true`).
 *
 * `ownerPrincipal` above must refuse every machine credential — the owner dashboard is the owner's own
 * browser, and a peer reaching it would chain a second hop. Once the ssh `*.localhost` forward is
 * gone, the owner channel reaches those rows over the pool bearer from a non-loopback
 * socket, and the auth wall (lib/auth-rules authorize()) admits it there. Without this branch the
 * handler's own `not_owner` check would undo exactly what the wall just allowed.
 *
 * The row itself decides: the rule is read back from the ONE rule table, so this can never drift from
 * lib/auth-rules/init/02.js and can never reach a route outside that set. The context carries
 * `via: 'peer-owner'` so audit and logs can tell it apart from a real loopback owner.
 */
function peerOwnerContextFor(req) {
  const auth = req && req.ctmAuth;
  if (!auth || auth.authenticated !== true) return null;
  if (!authRules.hasPeerControlScope(auth)) return null;
  let rule = null;
  try {
    rule = authRules.getHttpAuthRule(String((req && req.method) || ''), _peerOwnerPathname(req));
  } catch {
    return null; // expected: an unknown method/path is simply not a peerOwner row
  }
  if (!rule || rule.peerOwner !== true) return null;
  // The wall (lib/auth-rules authorize()) already decided this row with the same
  // predicate; repeat it here so this context is never produced for a caller the wall would have
  // refused (defence in depth, and it is what keeps a non-coordinator from reaching the handler if
  // the rule set is read slightly differently). Flag off keeps today's behaviour.
  if (peerProvenIdentityEnabled() && (auth.proven !== true || !isOwnerMachine(auth.provenInstanceId))) {
    return null;
  }
  return {
    principalId: String(auth.deviceId || auth.principalId || 'peer-owner'),
    isOwner: true,
    via: 'peer-owner',
    peerInstanceId: String(auth.peerInstanceId || auth.peer_instance_id || ''),
    channel: { kind: 'self', targetInstanceId: selfId() },
  };
}

function ownerContextFor(req, channel) {
  const principal = ownerPrincipal(req && req.ctmAuth);
  if (principal) return { ...principal, channel: channel || { kind: 'self', targetInstanceId: selfId() } };
  const peerOwner = peerOwnerContextFor(req);
  if (!peerOwner) return null;
  return channel ? { ...peerOwner, channel } : peerOwner;
}

async function handleSummary(req, res) {
  // An ordinary authorized read: the auth wall already decided. Nothing owner-only is exposed.
  sendJson(res, 200, { ok: true, role: _deps.hubRole.currentHubRole() });
}

async function handlePreflight(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  try {
    sendJson(res, 200, await _deps.hubRole.preflightHubRole(body, ctx));
  } catch (error) { fail(res, error); }
}

/**
 * A coordinator switch enables the target's hub role through THIS handler, and the
 * automatic main-machine promotion that follows a commit would let the target assign ITSELF
 * `memory-home` (lib/auto-main-machine.js) — the one row the copy feed refuses to run without naming
 * the OLD primary (`memory_home_required` / `memory_home_migration_required`,
 * lib/population-data-policy.js:250-255,457-460). The promotion is therefore skipped for a commit
 * that a switch owns.
 *
 * The body's claim proves nothing by itself: the skip needs THIS machine's own store to hold an
 * ACTIVE `target` row with that switch id (the row `PUT /api/coordinator-switch/claim` wrote here).
 * A missing, mismatched, unreadable or absent claim leaves the promotion running exactly as today.
 */
async function switchClaimOwnsCommit(body) {
  const switchId = String((body && body.switchId) || '');
  if (!switchId) return false;
  const store = _deps.hubRole;
  if (!store || typeof store.switchStoreCall !== 'function') return false;
  try {
    const result = await store.switchStoreCall('switchRead', { role: 'target', active: true });
    const rows = result && Array.isArray(result.rows) ? result.rows : [];
    return rows.some((row) => row && String(row.switchId) === switchId);
  } catch { return false; /* expected: an unreadable switch store leaves the promotion running */ }
}

async function handleCommit(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  try {
    const result = await _deps.hubRole.setHubRole(body, ctx);
    // 202: the configuration is saved and the operation is PENDING. A saved
    // configuration is never advertised as ready here.
    const payload = { ok: true, operation: result.operation, role: result.role };
    // Promoting THIS machine to hub is one of the owner's own moments that names the main
    // machine — only when the committed role is ENABLED, and never failing the commit itself.
    // Excepts a commit a coordinator switch owns: the switch moves `memory-home` to the old
    // primary during the copy and applies the assignment itself, so an automatic self-assignment
    // here would both strand the copy feed and write a second revision under the switch's pool.
    if (result.role && result.role.enabled === true && !(await switchClaimOwnsCommit(body))) {
      payload.mainMachine = await _deps.autoMainMachine.ensureAutomaticMainMachine(ctx, { reason: 'promote' });
    }
    sendJson(res, 202, payload);
  } catch (error) { fail(res, error); }
}

async function handleOperationRead(req, res, _url, params) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  try {
    const result = await _deps.hubRole.getHubRoleOperation(String((params && params[1]) || ''), ctx);
    if (!result) { sendJson(res, 404, { ok: false, code: 'operation_not_found' }); return; }
    sendJson(res, 200, result);
  } catch (error) { fail(res, error); }
}

async function handleResponsibilityList(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  try {
    const responsibilities = [];
    for (const name of ['memory-home', 'fleet-updates']) {
      // Sequential on purpose: two small owner reads, never a parallel burst on a shared handle.
      // eslint-disable-next-line no-await-in-loop
      const row = await _deps.hubRole.readMachineResponsibility(name, ctx);
      if (row) responsibilities.push(row);
    }
    sendJson(res, 200, { ok: true, responsibilities });
  } catch (error) { fail(res, error); }
}

async function handleResponsibilitySet(req, res, _url, params) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  try {
    const result = await _deps.hubRole.setMachineResponsibility({ ...body, name: String((params && params[1]) || '') }, ctx);
    sendJson(res, 200, { ok: true, responsibility: result.responsibility });
  } catch (error) { fail(res, error); }
}

// --- The switch-driven responsibility MOVE ------------------------------------------------------

/**
 * `PUT /api/machine-responsibilities/:name/move` — the owner-only door a member's machine calls when
 * a switch has converged, so the home follows the APPLIED primary. Same owner-principal check and
 * same bounded body reader as its `set` sibling; the body carries `{assigneeInstanceId,
 * assignmentRevision}` and is passed through verbatim (an ill-typed value must reach the store's own
 * `role_invalid` 400, never be coerced here into a revision the caller never sent). The refusal is
 * the store's `responsibility_move_refused` 409, and `fail()` publishes its two facts —
 * `appliedPrimary` and `heldRevision` — because they are in SAFE_ERROR_FIELDS.
 */
async function handleResponsibilityMove(req, res, _url, params) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  try {
    const result = await _deps.hubRole.moveMachineResponsibility({ ...body, name: String((params && params[1]) || '') }, ctx);
    sendJson(res, 200, { ok: true, responsibility: result.responsibility });
  } catch (error) { fail(res, error); }
}

// --- The owner's machine-id SUCCESSOR door -------------------------------------------------------
//
// A pool member's CTM instance id can be re-minted (id A -> B, same machine, same Ed25519 member
// key). Everything that still names A — the two pool roles (`machine_responsibilities`), the
// population/hub-role coordinator (`coordinator_ids_json[0]`) and a stale duplicate `machines` row —
// is repaired through the ONE rule the automatic paths already use: `machine-successor.rekeyMachineRow`
// for the row, then `machine-identity-continuity.recordAlias({proof:'owner'})` for the durable alias
// and the pointer re-key. This route is a thin owner shell over exactly those two calls; it adds no
// per-table patch and no second opinion about the rule.

/** A coded refusal in the shape `fail()` maps (`error.status` wins, then the business tables). */
function _codedError(code, message, status) {
  const error = new Error(message);
  error.name = 'MachineIdentitySuccessorError';
  error.code = code;
  error.status = status;
  return error;
}

/** The writers, taken from the SAME owner surface the rest of this module holds. */
function _successorWriters() {
  const db = _deps.dbModule;
  const upsertRow = db && typeof db.upsertMachineRow === 'function'
    ? (row) => dispatchOwnerMutation(db, 'upsertMachineRow', [row], 'machine identity successor')
    : null;
  const deleteRow = db && typeof db.deleteMachineRow === 'function'
    ? (id) => dispatchOwnerMutation(db, 'deleteMachineRow', [id], 'machine identity successor')
    : null;
  return { upsertRow: upsertRow || undefined, deleteRow: deleteRow || undefined };
}

/**
 * The collision decision for the OWNER path, delegated to lib/machine-successor.js's
 * `successorVerdict` so the two paths can never disagree about merged-vs-refused. A synthetic probe
 * stands in for the manifest the owner never read: it names `priorRow.instanceId` as its predecessor
 * and carries `priorRow`'s OWN stored member key, exactly the `{identity, peer.memberKey}` shape the
 * pure verdict reads. `ctx.rowKeyFor` still reads the REAL successor row's key, so:
 *   * equal keys  -> `{ok:true, merged:true}`  (B kept, A dropped);
 *   * different   -> `{ok:false}`              (the route answers 409 `successor_key_mismatch`).
 * The wire-integrity rules (`unpinned_channel`, `no_lineage`) exist because a PROBE can be spoofed;
 * the owner's own `proof:'owner'` assertion is not, so a verdict that fails ONLY on those rules still
 * decides the collision — through the SAME `peerKeyOf` accessor, never a second key shape.
 */
function _ownerCollisionVerdict(priorRow, successorRow) {
  // No row for B ⇒ nothing to collide with (`_hasRow(ctx,toId)` is false): a plain re-key.
  if (!successorRow) return { ok: true, merged: false };
  const storedKey = peerKeyOf(priorRow);
  const rowKeyFor = (id) => peerKeyOf(machineRowFor(id));
  const verdict = machineSuccessor.successorVerdict(priorRow, {
    ok: true,
    instanceId: String(successorRow.instanceId || ''),
    identity: { priorInstanceId: String(priorRow.instanceId || '') },
    peer: { memberKey: storedKey },
  }, {
    url: String(priorRow.url || ''),
    storedKey,
    hasRow: (id) => !!machineRowFor(id),
    rowKeyFor,
  });
  if (verdict.ok) return { ok: true, merged: verdict.merged === true };
  if (verdict.reason !== 'successor_row_exists') {
    // Only a probe-integrity rule can remain; decide the collision with the same accessor the verdict uses.
    const existingKey = peerKeyOf(successorRow);
    return { ok: !!(storedKey && existingKey && existingKey === storedKey), merged: true };
  }
  return { ok: false, merged: false };
}

async function handleMachineIdentitySuccessor(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  const priorId = String(body.priorId == null ? '' : body.priorId).trim();
  const successorId = String(body.successorId == null ? '' : body.successorId).trim();
  if (!priorId || !successorId || priorId === successorId) {
    sendJson(res, 400, { ok: false, code: 'alias_invalid' });
    return;
  }
  // The successor must be a machine this box knows: its own id, or a row in its own registry.
  const successorRow = machineRowFor(successorId);
  if (successorId !== selfId() && !successorRow) {
    sendJson(res, 404, { ok: false, code: 'successor_unknown' });
    return;
  }
  try {
    let machineRow = 'none';
    const priorRow = machineRowFor(priorId);
    if (priorRow) {
      const verdict = _ownerCollisionVerdict(priorRow, successorRow);
      if (!verdict.ok) {
        sendJson(res, 409, { ok: false, code: 'successor_key_mismatch', priorId, successorId });
        return;
      }
      const writers = _successorWriters();
      if (!writers.upsertRow || !writers.deleteRow) {
        throw _codedError('role_unavailable', 'the machine registry owner writers are not available', 503);
      }
      const result = await machineSuccessor.rekeyMachineRow(priorId, successorId, {
        ...writers,
        row: priorRow,
        merged: verdict.merged === true,
        proof: 'owner',
      });
      if (!result || result.ok !== true) {
        throw _codedError(
          result && result.code === 'no_writer' ? 'role_unavailable' : 'successor_rekey_failed',
          'the machine row could not be re-keyed',
          503,
        );
      }
      machineRow = result.merged === true ? 'merged' : 'rekeyed';
    }
    // The durable alias + the current-owner pointer re-key, over the SAME owner surface lib/hub-role.js
    // uses. Idempotent: a second identical call is a replay with an empty `changed`.
    const alias = await machineSuccessor.recordAlias({ priorId, successorId, proof: 'owner', db: _deps.dbModule, at: _deps.now() });
    sendJson(res, 200, {
      ok: true,
      alias: (alias && alias.alias) || null,
      rekey: (alias && alias.rekey) || null,
      changed: (alias && alias.rekey && alias.rekey.changed) || { responsibilities: [], coordinator: false, hubRole: false },
      machineRow,
    });
  } catch (error) { fail(res, error); }
}

// --- The owner-pinned population assignment (self target) ---------------------------------------

/** The owner configuration READ — served from the cache, which performs no store call and no I/O. */
async function handlePopulationAssignmentRead(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  sendJson(res, 200, { ok: true, ..._deps.population.currentPopulationConfiguration() });
}

/** The owner configuration WRITE: the same bounded body reader, then the strict facade. */
async function handlePopulationAssignmentSet(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const body = await _body(req, res);
  if (!body) return;
  try {
    sendJson(res, 200, { ok: true, ...await _deps.population.setPopulationConfiguration(body, ctx) });
  } catch (error) { fail(res, error); }
}

/**
 * The owner's "Finish setup" — re-run the automatic main machine step on demand,
 * with THIS request's owner context. Unlike the other three call sites it is not a side effect of a
 * pool/role mutation: it is the recovery path for a step that partially failed. It writes
 * only when no assignment exists and exactly one hub is enabled; it never overwrites anything.
 */
async function handlePopulationAssignmentAuto(req, res) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  try {
    const mainMachine = await _deps.autoMainMachine.ensureAutomaticMainMachine(ctx, { reason: 'finish' });
    sendJson(res, 200, { ok: true, mainMachine });
  } catch (error) { fail(res, error); }
}

// --- the owner dashboard orchestrators -----------------------------------------------------------

function _routeFor(name, operationId) {
  const builder = typeof _deps.buildOwnerChannelRoute === 'function' ? _deps.buildOwnerChannelRoute : ownerChannel.buildOwnerChannelRoute;
  return builder(name, { requestId: operationId });
}

// The fixed TRANSPORT REFUSALS the identity probe can come back with — decisions
// lib/owner-machine-channel.js made about the row itself (its transport is refused before a socket
// exists, or the credential/pin it needs is missing). They are not network symptoms, so a refusal is
// answered to the owner AS ITSELF, with its own status, naming the row: only a genuine
// unreachable/timeout/parse failure stays `machine_unreachable`. A code this set does not name —
// `machine_unreachable` itself, `owner_channel_route_invalid`, a pin mismatch proved during the
// handshake, a non-JSON body — is unchanged.
const PROBE_REFUSAL_CODES = Object.freeze(new Set([
  'machine_insecure_owner_channel',
  'machine_plaintext_refused',
  'machine_tls_pin_missing',
  'peer_credential_missing',
]));

async function _fetchManifestJson(machine, channel) {
  if (typeof _deps.fetchManifestJson === 'function') return Promise.resolve(_deps.fetchManifestJson(machine, channel));
  const route = _routeFor('manifest');
  // The row the handler ALREADY resolved for this channel rides the call, so a
  // DIRECT channel whose host is a private LAN address can dial against the row's published pin
  // (lib/owner-machine-channel.js reads `deps.row`). No route, no path and no credential is added.
  const result = await _deps.ownerChannelRequest(channel, route, undefined, { row: machine });
  if (!result || result.ok !== true) {
    const code = String((result && result.code) || '');
    const error = new Error(`manifest probe failed: ${code || 'unknown'}`);
    // Carry a REFUSAL'S code and status on the thrown error so the probe's caller can
    // answer it as itself (see PROBE_REFUSAL_CODES above and the probe catch below). Only a closed,
    // fixed code travels — never a message, a host, a path or a credential.
    if (PROBE_REFUSAL_CODES.has(code)) {
      error.code = code;
      error.status = Number(result.status) || 503;
    }
    throw error;
  }
  return result.json;
}

/**
 * The forward is used ONLY after the target proved it is the row we pinned. The transport keeps its
 * own strict `ok === true` contract (a 4xx/5xx is a failure), and the route is one of the FIXED
 * shapes — including the operation read, which is built with the encoded id, never mapped to the
 * manifest route.
 */
async function _forwardOwnerRequest(machine, channel, request) {
  if (typeof _deps.forwardOwnerRequest === 'function') return Promise.resolve(_deps.forwardOwnerRequest(machine, request, channel));
  const route = _routeFor(request.routeName, request.operationId);
  if (!route) return { ok: false, status: 400, code: 'owner_channel_route_invalid' };
  // The row rides the call (see _fetchManifestJson) — the pin is the one the
  // manifest probe already verified this row against, never re-read and never a second lookup.
  return _deps.ownerChannelRequest(channel, route, request.body, { row: machine });
}

async function routeOwnerRequest(req, res, instanceId, routeName, localCall, operationId) {
  // A business refusal raised anywhere below (a stale revision, a missing assignment, a local
  // facade throw on the SELF path, a transport failure) is answered through the same safe mapper,
  // never as an unhandled 500.
  try {
    await routeOwnerRequestInner(req, res, instanceId, routeName, localCall, operationId);
  } catch (error) {
    if (!res.headersSent && !res.writableEnded) fail(res, error);
  }
}

/**
 * The non-HTTP owner-channel orchestration: resolve the target's own owner channel from its
 * registry row, pin its identity with a manifest probe, then forward ONE closed route over it.
 *
 * BOTH callers share it — the HTTP orchestrator below and lib/auto-main-machine.js, which must
 * not re-derive (or drift from) the owner-channel rule. It never throws: a transport/probe failure is
 * a `{ok:false, status, payload}` exactly as the HTTP route answers it, so a caller that is not an
 * HTTP handler (the automatic main machine) can report `code`/`settingsUrl` without a response object.
 *
 * `options.machine` lets a caller that ALREADY resolved the row (the HTTP route, which answers 404
 * before it reads a body) hand it over instead of re-reading the registry. `options.operationId`
 * carries the one dynamic route's id (roleOperation); it is empty for every other route.
 *
 * @returns {Promise<{ok: boolean, status: number, payload: object}>}
 */
async function forwardOwnerRoute(instanceId, routeName, body, options = {}) {
  // The route NAME is CLOSED here: an unknown name is refused before the identity probe and before
  // any transport call, so it can never reach a path this module did not register.
  const shape = ORCHESTRATOR_ROUTES[String(routeName)];
  if (!shape) return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
  // The id is verified against this box's own registry. THIS box is its own target too: a local
  // owner asking for its own machine is verified by identity (the id we minted for ourselves), not by
  // a roster row it would have to have written about itself.
  const machine = options.machine || machineRowFor(instanceId)
    || (String(instanceId) && String(instanceId) === selfId() ? { instanceId: String(instanceId), url: '' } : null);
  if (!machine) return { ok: false, status: 404, payload: { ok: false, code: 'machine_unknown' } };
  const targetId = String(machine.instanceId || instanceId);
  const channel = _deps.resolveOwnerMachineChannel({ machine, selfInstanceId: selfId() });
  if (channel.kind === 'none') {
    return {
      ok: false,
      status: 403,
      payload: { ok: false, code: 'owner_channel_required', machine: targetId, settingsUrl: _deps.safeSettingsUrl(machine) },
    };
  }
  // A `self` channel is NOT a forward: the HTTP orchestrator runs its localCall for it, and the
  // automatic main machine never hands self to this helper (it excludes self). A `self` here means the
  // caller mis-routed, so it is refused rather than silently turned into a transport call.
  if (channel.kind === 'self') return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
  try {
    const manifest = await _fetchManifestJson(machine, channel);
    const servedId = String((manifest && manifest.manifest && manifest.manifest.instanceId) || (manifest && manifest.instanceId) || '');
    if (servedId !== String(machine.instanceId)) {
      return { ok: false, status: 409, payload: { ok: false, code: 'machine_identity_mismatch', machine: targetId } };
    }
  } catch (error) {
    // A fixed transport REFUSAL is a DECISION about the row, not a network symptom —
    // keep its code and its status and name the row, so the owner is told what to fix. Everything else
    // (a refused connection, a timeout, a transport that threw, a non-JSON body) stays
    // `machine_unreachable`, exactly as before.
    if (error && PROBE_REFUSAL_CODES.has(String(error.code || ''))) {
      return { ok: false, status: Number(error.status) || 503, payload: { ok: false, code: String(error.code), machine: targetId } };
    }
    return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable', machine: targetId } };
  }
  const operationId = String(options.operationId || '');
  let forwarded;
  try {
    forwarded = await _forwardOwnerRequest(machine, channel, {
      routeName: String(routeName),
      operationId,
      method: shape.method,
      path: (_routeFor(routeName, operationId) || {}).path || '',
      body,
    });
  } catch {
    // A transport that THREW could not prove anything about the target: unreachable, never a 500.
    return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable', machine: targetId } };
  }
  if (!forwarded || forwarded.ok !== true) {
    // The TARGET's business refusal is the useful answer (409 role_revision_conflict, 409
    // coordinator_assignment_required, 404 operation_not_found …): keep its status, its code and its
    // safe closed fields instead of flattening every refusal into machine_unreachable.
    const remote = forwarded && forwarded.json && typeof forwarded.json === 'object' ? forwarded.json : null;
    const payload = {
      ok: false,
      code: String((remote && remote.code) || (forwarded && forwarded.code) || 'machine_unreachable'),
      machine: targetId,
    };
    for (const field of SAFE_ERROR_FIELDS) {
      if (remote && remote[field] !== undefined && remote[field] !== null) payload[field] = remote[field];
    }
    return { ok: false, status: Number(forwarded && forwarded.status) || 503, payload };
  }
  const payload = forwarded.json;
  if (!payload || typeof payload !== 'object') {
    // A 2xx that is not a JSON object is a broken peer answer — never an implicit success.
    return { ok: false, status: 502, payload: { ok: false, code: 'owner_channel_bad_response', machine: targetId } };
  }
  return { ok: true, status: Number(forwarded.status) || 200, payload };
}

async function routeOwnerRequestInner(req, res, instanceId, routeName, localCall, operationId) {
  const ctx = ownerContextFor(req);
  if (!ctx) { sendJson(res, 403, { ok: false, code: 'not_owner' }); return; }
  const shape = ORCHESTRATOR_ROUTES[String(routeName)];
  if (!shape) { sendJson(res, 400, { ok: false, code: 'owner_channel_route_invalid' }); return; }
  const machine = machineRowFor(instanceId)
    || (String(instanceId) && String(instanceId) === selfId() ? { instanceId: String(instanceId), url: '' } : null);
  if (!machine) { sendJson(res, 404, { ok: false, code: 'machine_unknown' }); return; }
  const channel = _deps.resolveOwnerMachineChannel({ machine, selfInstanceId: selfId() });
  if (channel.kind === 'none') {
    sendJson(res, 403, {
      ok: false,
      code: 'owner_channel_required',
      machine: String(instanceId),
      settingsUrl: _deps.safeSettingsUrl(machine),
    });
    return;
  }
  if (channel.kind === 'self') {
    await localCall({ ...ctx, channel: { kind: 'self', targetInstanceId: selfId() } });
    return;
  }
  // A GET route carries NO body — its request stream is never read at all.
  const body = shape.body ? await _body(req, res) : undefined;
  if (shape.body && !body) return;
  const result = await forwardOwnerRoute(instanceId, routeName, body, { machine, operationId });
  sendJson(res, result.status, result.payload);
}

function register() {
  registerApiRoutes('hub-role', [
    { method: 'GET', path: '/api/hub-role', handler: handleSummary },
    { method: 'POST', path: '/api/hub-role/preflight', handler: handlePreflight },
    { method: 'PUT', path: '/api/hub-role', handler: handleCommit },
    { method: 'GET', regex: /^\/api\/hub-role\/operations\/([^/]+)$/, handler: handleOperationRead },

    { method: 'GET', path: '/api/machine-responsibilities', handler: handleResponsibilityList },
    { method: 'PUT', regex: /^\/api\/machine-responsibilities\/([^/]+)$/, handler: handleResponsibilitySet },
    // The move is a distinct two-segment path (the `:name` regex above is
    // anchored with `$`, so it never shadows this one) and its own owner-only handler.
    { method: 'PUT', regex: /^\/api\/machine-responsibilities\/([^/]+)\/move$/, handler: handleResponsibilityMove },
    // The owner's "id A is now B" door — its own exact literal path, owner-only (admin +
    // loopbackOnly, peerOwner per lib/auth-rules/init/02.js).
    { method: 'POST', path: '/api/machine-identity/successor', handler: handleMachineIdentitySuccessor },

    // The owner-pinned population assignment — the SELF target reads from cache and writes
    // through the strict facade, and the orchestrator pair forwards to a verified owner channel.
    { method: 'GET', path: '/api/population-assignment', handler: handlePopulationAssignmentRead },
    { method: 'PUT', path: '/api/population-assignment', handler: handlePopulationAssignmentSet },
    // The owner's on-demand "Finish setup" — the FOURTH (and last) caller of
    // the automatic main machine. A distinct literal path, so it is its own exact route; registered
    // here so all four population-assignment routes read as one family.
    { method: 'POST', path: '/api/population-assignment/auto', handler: handlePopulationAssignmentAuto },

    { method: 'POST', regex: /^\/api\/machines\/([^/]+)\/hub-role\/preflight$/, handler: (req, res, url, params) => routeOwnerRequest(req, res, (params && params[1]) || '', 'rolePreflight', async (ctx) => {
      const body = await _body(req, res);
      if (!body) return;
      sendJson(res, 200, await _deps.hubRole.preflightHubRole(body, ctx));
    }) },
    { method: 'PUT', regex: /^\/api\/machines\/([^/]+)\/hub-role$/, handler: (req, res, url, params) => routeOwnerRequest(req, res, (params && params[1]) || '', 'roleCommit', async (ctx) => {
      const body = await _body(req, res);
      if (!body) return;
      const result = await _deps.hubRole.setHubRole(body, ctx);
      const payload = { ok: true, operation: result.operation, role: result.role };
      // The localCall runs ONLY on the `self` channel (lib/api/hub-role.js's
      // routeOwnerRequestInner), so this is always "promote THIS machine" — same step as handleCommit.
      if (result.role && result.role.enabled === true) {
        payload.mainMachine = await _deps.autoMainMachine.ensureAutomaticMainMachine(ctx, { reason: 'promote' });
      }
      sendJson(res, 202, payload);
    }) },
    { method: 'GET', regex: /^\/api\/machines\/([^/]+)\/hub-role\/operations\/([^/]+)$/, handler: (req, res, url, params) => routeOwnerRequest(req, res, (params && params[1]) || '', 'roleOperation', async (ctx) => {
      const result = await _deps.hubRole.getHubRoleOperation(String((params && params[2]) || ''), ctx);
      if (!result) { sendJson(res, 404, { ok: false, code: 'operation_not_found' }); return; }
      sendJson(res, 200, result);
    }, (params && params[2]) || '') },

    { method: 'GET', regex: /^\/api\/machines\/([^/]+)\/population-assignment$/, handler: (req, res, url, params) => routeOwnerRequest(req, res, (params && params[1]) || '', 'populationRead', async (ctx) => {
      sendJson(res, 200, { ok: true, ..._deps.population.currentPopulationConfiguration() });
    }) },
    { method: 'PUT', regex: /^\/api\/machines\/([^/]+)\/population-assignment$/, handler: (req, res, url, params) => routeOwnerRequest(req, res, (params && params[1]) || '', 'populationSet', async (ctx) => {
      const body = await _body(req, res);
      if (!body) return;
      sendJson(res, 200, { ok: true, ...await _deps.population.setPopulationConfiguration(body, ctx) });
    }) },
  ]);
  // The coordinator switch's participant routes. ONE call, with the deps this module already
  // holds (the db owner proxy, the hub-role facade, the population cache, this box's identity and the
  // clock) PLUS the two checks it owns itself — `ownerPrincipal` and `readJsonSafe`. Those two are
  // passed rather than re-derived on the other side: requiring './hub-role' back from
  // lib/api/coordinator-switch.js would be a require cycle between two route surfaces, and a
  // second owner check is exactly how two surfaces come to disagree about who the owner is. The call
  // is idempotent, so a second `register()` — the route-golden generator requires every lib/api/*.js
  // module and registers each — writes nothing.
  // `ownerContextFor` is handed over alongside `ownerPrincipal` so the switch's
  // participant routes run the SAME req-aware owner check as this module's own — the peer-owner
  // branch is decided by the ONE rule table, never by a second literal list held over there.
  coordinatorSwitchApi.register({ ..._deps, ownerPrincipal, ownerContextFor, readJsonSafe, forwardOwnerRoute });
}

module.exports = {
  configure, register, _resetForTests, ownerPrincipal, ownerContextFor, peerOwnerContextFor,
  forwardOwnerRoute,
  readJsonSafe, BODY_LIMIT_BYTES, ORCHESTRATOR_ROUTES,
  // Exported so a UNIT-tier test can drive the owner "Finish setup" verb without lib/api-router
  // (which the tier classifier tags integration): the handler's own contract — owner context,
  // `{reason:'finish'}`, `{ok:true, mainMachine}`, 403 `not_owner` — is what it owes. The literal
  // path is declared in `register()` above and proved end-to-end by the route-golden parity test
  // (tests-integration/api-router-parity.test.js).
  handlePopulationAssignmentAuto,
};
