'use strict';

// The
// credential-group engine — CAPTURE own items, SEAL them to every member with a verified encKey, the
// hub SWEEP that pushes/adopts ciphertext envelopes, the peer APPLY path, the per-group SHARE switch,
// UNSHARE (remove pool-provenance items, keep own) and FORGET (drop every pool item, used before a
// rotation). The hub never decrypts and never stores plaintext.
//
// SHAPE (the injected deps, plus the two the module cannot infer):
//   createPoolCredentials({
//     db,          // register-handle resolver: prepare() | dbFor() | getDb()
//     adapters,    // group id -> { list, export, import, remove, health } (the real ones ship later;
//                  //   the DEFAULT bundle is EMPTY until then)
//     crypto,      // lib/pool-credential-crypto (seal, rewrap, open, verifyEncKey, canonicalJSON)
//     identity,    // this machine: { instanceId, privateKey, memberKey, encKey, signDetached, salt? }
//     members,     // () => [{ instanceId, displayName, peer:{ memberKey, encKey, encKeySig } }]
//     readSwitch,  // (groupId) => boolean   (default: read pool_config_registers' pool.share.<g>)
//     forward,     // the same forwardMachineHttp contract lib/pool-config.js uses
//     machineOnly, // () => [{provider, code, detail}]  (this machine's own status rows, SYNC)
//     ownAccounts, // { read(): {google, googleReauth} } (this machine's OWN Google account
//                  //   counts, SYNC — a null is the `unknown` word; the google group only, so an
//                  //   `ai_keys` row never carries it)
//     log, now, participant, hlc, groups,
//   })
//
// Every per-machine fact (self instance id, the native store, the roster, the clock, the timer) is
// injected, so the whole engine is unit-testable in-process with no server, no port and no real
// timer — exactly like lib/pool-config.js.
//
// PLAINTEXT RULE. A bundle only ever exists in (a) the native store, (b) process memory
// during seal/open/apply, and (c) the sealed `payload` ciphertext. NOTHING here writes a bundle into
// a CTM row, a log line or a response body: only item keys, revs, labels (emails / provider names,
// never secret) and named codes cross those boundaries.

const { createHlc } = require('./pool-config-hlc');
const { ensurePoolCredentialsSchema } = require('./migrations/v95-pool-credentials');
// The process-wide
// shutdown latch — a member sweep that starts after closeDb has no identity to sign with, so it is
// skipped rather than dialled.
const { shuttingDown } = require('./shutdown-latch');
// The hub's per-member GET dial revalidates — the server already
// answers it through sendConditionalJson (lib/api/pool-credentials.js:84), so an unchanged snapshot
// comes back as a bodiless 304.
const { createRevalidatingCache } = require('./revalidating-cache');

// Module-level so a hub keeps each member's last credential snapshot between its 15 s sweeps.
const credentialsCache = createRevalidatingCache();

// The two credential groups. One switch each; the switch is a v1 register row.
const GROUPS = Object.freeze([
  { groupId: 'google', label: 'Google accounts' },
  { groupId: 'ai_keys', label: 'AI provider keys' },
]);
// Capital-L Labels for the UI group row.
const GROUP_LABELS = Object.freeze({ google: 'Google accounts', ai_keys: 'AI provider keys' });

// The peer route the hub's fan-out dials (lib/api/pool-credentials.js registers it).
const FORWARD_PATH = '/api/pool/credentials';
// A member call is bounded (mirrors lib/pool-config.js).
const FORWARD_TIMEOUT_MS = 5000;
// Analogous to lib/pool-config.js: an incoming rev further than a day ahead of this machine's clock is refused.
const FUTURE_SKEW_MS = 86_400_000;

const LOCAL_SELECT = 'SELECT item_key, group_id, rev, origin_instance_id, digest, provenance, label, status, status_code, status_detail, updated_at FROM pool_credential_local ORDER BY item_key';
const ENVELOPE_SELECT = 'SELECT item_key, group_id, rev, origin_instance_id, tombstone, header_json, payload_json, sig, wraps_json, updated_at FROM pool_credential_envelopes ORDER BY item_key';

function _text(value) { return value === undefined || value === null ? '' : String(value); }

// Normalize one machine's machine-only rows ({provider, code, detail}). A throwing reader,
// a non-array, or a malformed row reads as "no rows" — never a fake state. Module scope on purpose:
// createPoolCredentials is at its function-size budget, so the plumbing lives out here.
function _normalizeMachineOnly(raw) {
  let rows;
  try { rows = typeof raw === 'function' ? raw() : raw; } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({ provider: _text(row.provider), code: _text(row.code) || 'unknown', detail: _text(row.detail) }));
}

// The owner status() machine-only list — this machine's own rows (tagged with its instance id)
// then every swept member's rows (each tagged with the member's id). `views` is the per-machine map's
// value iterator; a self view (if any) is skipped so this machine is never listed twice.
function _machineOnlyRows(self, raw, views) {
  const out = _normalizeMachineOnly(raw).map((row) => ({ instanceId: self, ...row }));
  for (const view of views) {
    if (!view || view.instanceId === self) continue;
    for (const row of (Array.isArray(view.machineOnly) ? view.machineOnly : [])) out.push({ instanceId: view.instanceId, ...row });
  }
  return out;
}

// Record the hub's per-machine view (state/code/detail) plus that member's own machine-only rows
// and the member's OWN Google account counts that rode its snapshot. Module scope on purpose
// (createPoolCredentials is at its function-size budget).
function _recordMachineInto(machineStates, machine, state, code, detail, rows = [], own = null) {
  const id = _instanceIdOf(machine);
  machineStates.set(id, { instanceId: id, displayName: _displayNameOf(machine), state, code, detail, machineOnly: Array.isArray(rows) ? rows : [], ownAccounts: own });
}

function _instanceIdOf(machine) {
  return _text(machine && (machine.instanceId || machine.instance_id));
}

function _displayNameOf(machine) {
  return _text(machine && (machine.displayName || machine.display_name));
}

// `participant` may be a boolean (legacy) or a FUNCTION (the sandbox guard, re-evaluated on
// every capture/sweep). A throwing predicate reads as "not a participant" (fail closed). Module scope on
// purpose: createPoolCredentials is at its own-line budget (tools/file-size-lint.js).
function _makeParticipantGate(participant) {
  return () => {
    if (typeof participant === 'function') {
      try { return participant() === true; } catch { return false; /* expected: fail closed */ }
    }
    return participant !== false;
  };
}

// This machine's own state — a refusal wins; else a pool row reads `using_shared`; else own. Module
// scope on purpose (createPoolCredentials is at its own-line budget).
function _selfStateOf(self, rows) {
  const flagged = rows.find((row) => row.status === 'cant_use' && row.status_code);
  if (flagged) return { instanceId: self, displayName: '', state: 'cant_use', code: flagged.status_code, detail: flagged.status_detail || '' };
  const shared = rows.some((row) => row.provenance === 'pool' || row.status === 'using_shared');
  if (shared) return { instanceId: self, displayName: '', state: 'using_shared', code: '' };
  return { instanceId: self, displayName: '', state: 'own_account', code: '' };
}

// The OWNER-facing state for one swept member row on ONE group. The internal sweep words
// (`reachable` / `unreachable`) never reach the JSON: a reachable member that is really sharing this
// group reads `using_shared` when the switch is on AND the group has items, else `own_account`; an
// unreachable member is `cant_use` with the recorded code (unreachable is one such reason); a
// `cant_use` (member_too_old / waiting_for_holder) passes through. Module scope on purpose
// (createPoolCredentials is at its own-line budget).
function _memberStateOf(view, shared, hasItems) {
  const code = _text(view && view.code);
  if (view && view.state === 'reachable') return { state: shared && hasItems ? 'using_shared' : 'own_account', code: '' };
  if (view && view.state === 'unreachable') return { state: 'cant_use', code };
  return { state: _text(view && view.state), code };
}

// A
// machine's Google state comes from THAT machine's own account list, never the hub's pool item count.
// The count is normalized to two numbers-or-null — a non-integer, a negative, a string or an email
// reads as null (the `unknown` word), so a malformed reader can never become a false state.
function _ownCounts(own) {
  const src = own && typeof own === 'object' ? own : {};
  return {
    google: Number.isInteger(src.google) && src.google >= 0 ? src.google : null,
    googleReauth: Number.isInteger(src.googleReauth) && src.googleReauth >= 0 ? src.googleReauth : null,
  };
}

// The own-count word — `own_account` is NEVER said without a count ≥ 1.
function _ownStateWord(counts) {
  if (counts.google === null) return { state: 'unknown', code: '' };
  return counts.google >= 1 ? { state: 'own_account', code: '' } : { state: 'no_account', code: '' };
}

// Read the injected own-account counter defensively — a missing or throwing reader is the
// `unknown` word (nulls), never a failed snapshot/status. Module scope on purpose.
function _readOwn(ownAccounts) {
  try {
    return _ownCounts(ownAccounts && typeof ownAccounts.read === 'function' ? ownAccounts.read() : null);
  } catch {
    return _ownCounts(null); // expected: a throwing counter reads as "unknown"
  }
}

// Refresh the injected counter, if it can collect. Called on the TICK (which pool-config runs
// immediately before the same pass's sweep), so the snapshot a member serves the hub — and the hub's
// own status row — carry a fresh count rather than the last owner read. Best-effort: a failed or
// missing collect leaves the counter's current value (the `unknown` word before the first one).
async function _collectOwn(ownAccounts) {
  try {
    if (ownAccounts && typeof ownAccounts.collect === 'function') await ownAccounts.collect();
  } catch {
    /* expected: a failed own-account refresh is not a failed tick */
  }
}

// This machine: `using_shared` (a pool row is applied) > `cant_use` (a refusal code) > the
// own-count word. Module scope on purpose (createPoolCredentials is at its own-line budget).
function _googleSelfStateOf(self, rows, own) {
  const counts = _ownCounts(own);
  const shared = rows.some((row) => row.provenance === 'pool' || row.status === 'using_shared');
  if (shared) return { instanceId: self, displayName: '', state: 'using_shared', code: '', ownAccounts: counts };
  const flagged = rows.find((row) => row.status === 'cant_use' && row.status_code);
  if (flagged) return { instanceId: self, displayName: '', state: 'cant_use', code: flagged.status_code, detail: flagged.status_detail || '', ownAccounts: counts };
  return { instanceId: self, displayName: '', ..._ownStateWord(counts), ownAccounts: counts };
}

// One swept member: a reachable member sharing the group reads `using_shared`; else the OWN-COUNT
// word from its snapshot (never the hub's item count, never a false `own_account`). An unreachable or
// refused member keeps its recorded `cant_use` code. Module scope on purpose.
function _googleMemberStateOf(view, shared, hasItems, own) {
  const counts = _ownCounts(own);
  const code = _text(view && view.code);
  if (view && view.state === 'reachable') {
    if (shared && hasItems) return { state: 'using_shared', code: '', ownAccounts: counts };
    return { ..._ownStateWord(counts), ownAccounts: counts };
  }
  if (view && view.state === 'unreachable') return { state: 'cant_use', code, ownAccounts: counts };
  return { state: _text(view && view.state), code, ownAccounts: counts };
}

// The same LWW compare lib/pool-config.js uses — higher rev wins; an equal rev breaks by origin string.
function _isNewer(rev, originInstanceId, existing) {
  if (!existing) return true;
  const localRev = Number(existing.rev) || 0;
  if (rev > localRev) return true;
  if (rev === localRev) return _text(originInstanceId) > _text(existing.origin_instance_id);
  return false;
}

function _isNewerEnv(env, existing) {
  return _isNewer(Number(env && env.rev) || 0, env && env.origin, existing);
}

function _labelOf(bundle, itemKey) {
  if (bundle && typeof bundle === 'object') {
    if (typeof bundle.email === 'string' && bundle.email) return bundle.email;
    if (typeof bundle.name === 'string' && bundle.name) return bundle.name;
    if (typeof bundle.id === 'string' && bundle.id) return bundle.id;
  }
  return _text(itemKey);
}

// The register handle, from any of the shapes CTM hands a module (prepare() / dbFor(table) / getDb()),
// then ensured up-to-date (the ensure-only migration module owns the two pool tables).
function _resolveHandle(db) {
  if (db && typeof db.prepare === 'function') return db;
  if (db && typeof db.dbFor === 'function') return db.dbFor('pool_credential_local');
  if (db && typeof db.getDb === 'function') return db.getDb();
  throw new Error('pool-credentials: no database handle');
}

function _handleFor(db) {
  const handle = _resolveHandle(db);
  ensurePoolCredentialsSchema({ getDb: () => handle });
  return handle;
}

function createPoolCredentials({
  db,
  adapters = {},
  crypto,
  identity = {},
  members = () => [],
  readSwitch = null,
  forward = null,
  groups = GROUPS,
  // This machine's MACHINE-ONLY status rows ([{provider, code, detail}]) — SYNC on purpose
  // (the engine's status() is sync; the aggregator caches its probes and hands back the last read).
  machineOnly = () => [],
  ownAccounts = { read: () => ({ google: null, googleReauth: null }) }, // (see the SHAPE header)
  selfInstanceId = identity.instanceId || '',
  participant = true,
  hlc = null,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (!crypto || typeof crypto.seal !== 'function') throw new TypeError('pool-credentials: crypto (seal/open/rewrap/verifyEncKey) is required');
  const self = _text(selfInstanceId || identity.instanceId);
  const clock = hlc || createHlc({ now });
  const _isParticipant = _makeParticipantGate(participant);
  const lastError = new Map();
  // The hub's per-machine view (state/code/detail), keyed by instance id.
  const machineStates = new Map();
  // The envelopes THIS machine sealed — what a member answers with as `localEnvelopes`; process-only.
  const originated = new Map();

  function _handle() { return _handleFor(db); }

  function _dropOriginated(groupId) { for (const key of [...originated.keys()]) if ((originated.get(key) || {}).groupId === groupId) originated.delete(key); }
  function _noteError(key, error) {
    const message = (error && (error.message || String(error))) || 'failed';
    if (lastError.get(key) === message) return;
    lastError.set(key, message);
    try { log.warn(`[pool-credentials] ${key}: ${message} (at ${now()})`); } catch { /* expected: a throwing injected log must not fail the pass */ }
  }

  // The local salt: never leaves the machine; a stable per-instance value when not injected.
  function _salt() {
    const injected = identity.salt;
    if (injected) return Buffer.isBuffer(injected) ? injected : Buffer.from(String(injected), 'utf8');
    return Buffer.from(`ctm-pool-cred-salt:${self}`, 'utf8');
  }

  function _digest(bundle) {
    const json = crypto.canonicalJSON(bundle === undefined ? null : bundle);
    return require('node:crypto').createHmac('sha256', _salt()).update(json).digest('hex');
  }

  // ---- local item rows -------------------------------------------------------------------------

  function _readLocalAll() {
    const rows = _handle().prepare(LOCAL_SELECT).all() || [];
    const byKey = new Map();
    for (const row of rows) byKey.set(row.item_key, row);
    return byKey;
  }

  function _readLocal(itemKey) {
    try { return _readLocalAll().get(itemKey) || null; } catch { return null; /* expected: an unreadable store reads as no local row */ }
  }

  function _upsertLocal({ itemKey, groupId, rev, originInstanceId, digest, provenance, label, status, code = '', detail = '' }) {
    _handle().prepare(
      `INSERT INTO pool_credential_local (item_key, group_id, rev, origin_instance_id, digest, provenance, label, status, status_code, status_detail, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(item_key) DO UPDATE SET
         group_id = excluded.group_id, rev = excluded.rev, origin_instance_id = excluded.origin_instance_id,
         digest = excluded.digest, provenance = excluded.provenance, label = excluded.label,
         status = excluded.status, status_code = excluded.status_code, status_detail = excluded.status_detail,
         updated_at = datetime('now')`
    ).run(itemKey, groupId, rev, originInstanceId, digest, provenance, label, status, code, detail);
  }

  function _setStatus(itemKey, groupId, status, code, detail) {
    const existing = _readLocal(itemKey);
    if (!existing) return;
    _handle().prepare(
      `UPDATE pool_credential_local SET status = ?, status_code = ?, status_detail = ?, updated_at = datetime('now') WHERE item_key = ?`
    ).run(status, code, detail, itemKey);
  }

  // ---- hub envelope rows -----------------------------------------------------------------------

  function _readEnvelopes() {
    const rows = _handle().prepare(ENVELOPE_SELECT).all() || [];
    const byKey = new Map();
    for (const row of rows) byKey.set(row.item_key, row);
    return byKey;
  }

  function _readEnvelope(itemKey) {
    try { return _readEnvelopes().get(itemKey) || null; } catch { return null; /* expected: an unreadable store reads as no envelope */ }
  }

  function _envelopeFromRow(row) {
    const header = JSON.parse(row.header_json);
    const payload = row.payload_json == null ? null : JSON.parse(row.payload_json);
    const wraps = row.wraps_json ? JSON.parse(row.wraps_json) : {};
    return {
      v: header.v, itemKey: header.itemKey, groupId: header.groupId, rev: header.rev,
      origin: header.origin, payloadSha256: header.payloadSha256,
      payload, wraps, sig: row.sig, tombstone: Number(row.tombstone) === 1 ? 1 : 0,
    };
  }

  function _upsertEnvelope({ envelope, tombstone = 0 }) {
    const header = {
      v: envelope.v, itemKey: envelope.itemKey, groupId: envelope.groupId,
      rev: envelope.rev, origin: envelope.origin, payloadSha256: envelope.payloadSha256,
    };
    _handle().prepare(
      `INSERT INTO pool_credential_envelopes (item_key, group_id, rev, origin_instance_id, tombstone, header_json, payload_json, sig, wraps_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(item_key) DO UPDATE SET
         group_id = excluded.group_id, rev = excluded.rev, origin_instance_id = excluded.origin_instance_id,
         tombstone = excluded.tombstone, header_json = excluded.header_json, payload_json = excluded.payload_json,
         sig = excluded.sig, wraps_json = excluded.wraps_json, updated_at = datetime('now')`
    ).run(
      envelope.itemKey, envelope.groupId, envelope.rev, envelope.origin, tombstone ? 1 : 0,
      JSON.stringify(header), JSON.stringify(envelope.payload || null), _text(envelope.sig), JSON.stringify(envelope.wraps || {}),
    );
  }

  function _deleteGroupEnvelopes(groupId) {
    try { _handle().prepare('DELETE FROM pool_credential_envelopes WHERE group_id = ?').run(groupId); } catch (error) { _noteError('envelope-delete', error); }
  }

  // ---- switches (a v1 register row `pool.share.<group>`) -----------------------------------------

  function _switchKey(groupId) { return `pool.share.${groupId}`; }

  function _readRegisterValue(key) {
    try {
      const row = _handle().prepare('SELECT value_json FROM pool_config_registers WHERE key = ?').get(key);
      if (!row || row.value_json == null) return undefined;
      return JSON.parse(row.value_json);
    } catch { return undefined; /* expected: no registers table yet reads as "no switch row" */ }
  }

  function _isSwitchOn(groupId) {
    if (typeof readSwitch === 'function') {
      try { return readSwitch(groupId) === true; } catch { return false; /* expected: a throwing switch read is "off" */ }
    }
    return _readRegisterValue(_switchKey(groupId)) === true;
  }

  // The switch's SOURCE OF TRUTH is the CTM settings store (`pool.share.<group>`) — settings write
  // FIRST (a failed write refuses the PUT, nothing half-applied), then the register mirror the hub captures.
  async function _writeSwitch(groupId, on) {
    const value = on === true;
    if (db && typeof db.setSetting === 'function') await db.setSetting(_switchKey(groupId), value);
    try {
      const rev = clock.next();
      _handle().prepare(
        `INSERT INTO pool_config_registers (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 'served', '', '', datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, store_json = excluded.store_json,
           rev = excluded.rev, origin_instance_id = excluded.origin_instance_id, status = 'served', status_code = '', status_detail = '', updated_at = datetime('now')`
      ).run(_switchKey(groupId), JSON.stringify(value), JSON.stringify(value), rev, self);
    } catch (error) { _noteError(`switch:${groupId}`, error); }
  }

  // ---- the roster ------------------------------------------------------------------------------

  function _members(ctx) {
    const list = (ctx && ctx.members) || members;
    let rows;
    try { rows = typeof list === 'function' ? list() : list; } catch { return []; /* expected: a catalog that cannot answer is "no members" */ }
    if (!Array.isArray(rows)) return [];
    return rows.filter((m) => m && _instanceIdOf(m));
  }

  function _peerOf(machine) {
    const peer = machine && machine.peer;
    return peer && typeof peer === 'object' ? peer : null;
  }

  function _verified(machine) {
    const peer = _peerOf(machine);
    if (!peer || !peer.encKey) return false;
    try {
      return crypto.verifyEncKey({ instanceId: _instanceIdOf(machine), encKey: peer.encKey, encKeySig: peer.encKeySig, memberKey: peer.memberKey }) === true;
    } catch { return false; /* expected: an unverifiable peer block is "no encKey" */ }
  }

  function _recipients(list) {
    const out = [];
    const seen = new Set();
    // THIS machine is a recipient of its own seal first, so it holds its OWN wrap and can
    // later re-wrap the content key for a member that joined after the seal (the "holder" path).
    if (identity.encKey) { out.push({ instanceId: self, encKey: _text(identity.encKey) }); seen.add(self); }
    for (const machine of list) {
      const id = _instanceIdOf(machine);
      if (!id || seen.has(id)) continue;
      if (_verified(machine)) { out.push({ instanceId: id, encKey: _peerOf(machine).encKey }); seen.add(id); }
    }
    return out;
  }

  // The roster row for `instanceId`, or null — used to resolve a holder to ask for a rewrap.
  function _memberRowFor(instanceId) {
    const id = _text(instanceId);
    if (!id) return null;
    for (const machine of _members(null)) if (_instanceIdOf(machine) === id) return machine;
    return null;
  }

  function _memberKeyOf(originInstanceId) {
    const id = _text(originInstanceId);
    if (!id) return '';
    if (id === self) return _text(identity.memberKey);
    for (const machine of _members(null)) {
      if (_instanceIdOf(machine) === id) return _text(_peerOf(machine) && _peerOf(machine).memberKey);
    }
    return '';
  }

  // ---- capture --------------------------------------------------------------------------

  async function _exportItem(adapter, itemKey) {
    try {
      if (typeof adapter.export === 'function') return await adapter.export(itemKey);
      return undefined;
    } catch { return undefined; /* expected: an unexportable item is skipped this pass */ }
  }

  async function _sealAndStore({ bundle, itemKey, groupId, rev, origin, recipients, tombstone }) {
    const envelope = crypto.seal({ bundle: tombstone ? null : bundle, itemKey, groupId, rev, origin, recipients }, { signDetached: identity.signDetached });
    envelope.tombstone = tombstone ? 1 : 0;
    originated.set(itemKey, envelope);
    _upsertEnvelope({ envelope, tombstone: tombstone ? 1 : 0 });
    return envelope;
  }

  async function _captureGroup(group, ctx) {
    const { groupId } = group;
    const adapter = adapters[groupId];
    if (!adapter || typeof adapter.list !== 'function') return;
    let listed;
    try { listed = await adapter.list(); } catch (error) { _noteError(`list:${groupId}`, error); return; }
    const rows = Array.isArray(listed) ? listed : [];
    const memberList = _members(ctx);
    const recipients = _recipients(memberList);
    const seen = new Set();
    for (const entry of rows) {
      const itemKey = _text(entry && (entry.itemKey || entry.item_key));
      if (!itemKey) continue;
      seen.add(itemKey);
      const bundle = await _exportItem(adapter, itemKey);
      if (bundle === undefined) continue;
      const digest = _digest(bundle);
      const local = _readLocal(itemKey);
      if (local && local.digest === digest) continue; // No local change → no new rev
      const rev = clock.next();
      const label = _labelOf(bundle, itemKey);
      await _sealAndStore({ bundle, itemKey, groupId, rev, origin: self, recipients, tombstone: 0 });
      _upsertLocal({ itemKey, groupId, rev, originInstanceId: self, digest, provenance: 'own', label, status: 'served' });
    }
    // A local OWN item that vanished from the store is a DISCONNECT → a tombstone rev. A row
    // already `removed` is skipped so a vanished item does not re-tombstone (and bump the HLC) every pass.
    for (const row of _readLocalAll().values()) {
      if (row.group_id !== groupId || row.provenance !== 'own' || row.status === 'removed' || seen.has(row.item_key)) continue;
      const rev = clock.next();
      await _sealAndStore({ bundle: null, itemKey: row.item_key, groupId, rev, origin: self, recipients, tombstone: 1 });
      _upsertLocal({ itemKey: row.item_key, groupId, rev, originInstanceId: self, digest: row.digest, provenance: 'own', label: row.label, status: 'removed' });
    }
  }

  async function capture(ctx = {}) {
    if (!_isParticipant()) return; // A non-participant never captures
    try { _handle(); } catch (error) { _noteError('__schema__', error); return; }
    for (const group of (Array.isArray(groups) ? groups : GROUPS)) {
      if (!_isSwitchOn(group.groupId)) {
        await _removePoolItems(group.groupId);
        _dropOriginated(group.groupId);        // stop answering the hub with this group's envelopes
        continue;
      }
      await _captureGroup(group, ctx);
    }
  }

  async function tickLocal(ctx = {}) {
    // Refresh this machine's OWN Google account count on the tick — pool-config runs this
    // immediately before the same pass's sweep, so the snapshot a member serves the hub (and the hub's
    // own status row) carries a fresh count, not just the value from the last owner status read.
    await _collectOwn(ownAccounts);
    await capture(ctx);
  }

  // ---- unshare / forget -----------------------------------------------------------------

  async function _removeItem(itemKey, groupId) {
    const adapter = adapters[groupId];
    try { if (adapter && typeof adapter.remove === 'function') await adapter.remove(itemKey); return true; }
    catch { return false; /* expected: an unremovable store item is reported, never thrown */ }
  }

  async function _removePoolItems(groupId) {
    // Drop every pool item from the native store, keeping a TOMBSTONE row (status 'removed', original
    // rev) as a rev floor, so an OLDER replayed envelope can never re-apply over the unshare.
    let removed = 0;
    for (const row of _readLocalAll().values()) {
      if (row.group_id !== groupId || row.provenance !== 'pool' || row.status === 'removed') continue;
      await _removeItem(row.item_key, groupId);
      _upsertLocal({ itemKey: row.item_key, groupId, rev: row.rev, originInstanceId: row.origin_instance_id, digest: row.digest, provenance: 'pool', label: row.label, status: 'removed' });
      removed += 1;
    }
    return removed;
  }

  async function setShare(groupId, on) {
    if (!GROUP_LABELS[groupId]) throw Object.assign(new Error(`pool-credentials: unknown group ${groupId}`), { code: 'unknown_group' });
    const value = on === true;
    await _writeSwitch(groupId, value); // Settings first; a failed settings write rejects the PUT
    if (!value) {
      _deleteGroupEnvelopes(groupId);        // the hub drops every envelope of the group
      _dropOriginated(groupId);              // this machine stops answering the hub with them
      await _removePoolItems(groupId);        // every member drops its pool-provenance items
    }
    return { groupId, shared: value };
  }

  async function forget() {
    let removed = 0;
    for (const row of _readLocalAll().values()) {
      if (row.provenance !== 'pool' || row.status === 'removed') continue;
      await _removeItem(row.item_key, row.group_id);
      // Keep a tombstone row (status 'removed' at the last rev) as a durable rev floor against replay.
      _upsertLocal({ itemKey: row.item_key, groupId: row.group_id, rev: row.rev, originInstanceId: row.origin_instance_id, digest: row.digest, provenance: 'pool', label: row.label, status: 'removed' });
      removed += 1;
    }
    return { ok: true, removed };
  }

  // ---- peer apply ------------------------------------------------------------------

  // Answer the hub's `rewrapRequests` — return wraps for each named instance when this machine can
  // re-derive the content key (it holds the plaintext and its own wrap); else nothing → `waiting_for_holder`.
  async function _rewrapFor(requests) {
    const out = [];
    for (const req of Array.isArray(requests) ? requests : []) {
      const itemKey = _text(req && req.itemKey);
      if (!itemKey) continue;
      const row = _readEnvelope(itemKey);
      if (!row || Number(row.rev) !== Number(req.rev)) continue;
      const member = _memberRowFor(req.forInstanceId);
      if (!member || !_verified(member)) continue;
      let fills = null;
      try { fills = await _fillWraps(row, member); } catch { fills = null; /* expected: a holder that cannot re-derive is "not a holder" */ }
      if (fills && Object.keys(fills).length) out.push({ itemKey, rev: Number(row.rev), wraps: fills });
    }
    return out;
  }

  async function applyIncoming(input) {
    const applied = [];
    const refused = [];
    const list = Array.isArray(input) ? input : (input && Array.isArray(input.envelopes) ? input.envelopes : []);
    const rewrapRequests = input && !Array.isArray(input) && Array.isArray(input.rewrapRequests) ? input.rewrapRequests : [];
    try { _handle(); } catch (error) { _noteError('__schema__', error); }
    for (const env of list) {
      const itemKey = _text(env && env.itemKey);
      try {
        if (!itemKey) { refused.push({ itemKey, code: 'invalid_envelope' }); continue; }
        // An envelope for a group this machine has switched OFF is refused outright — an unshare must
        // not be undone by a late/replayed push.
        if (!_isSwitchOn(env.groupId)) { refused.push({ itemKey, code: 'switch_off' }); continue; }
        const incomingRev = Number(env.rev) || 0;
        if (incomingRev > now() + FUTURE_SKEW_MS) { refused.push({ itemKey, code: 'rev_from_future' }); continue; }
        const local = _readLocal(itemKey);
        if (!_isNewerEnv(env, local)) { refused.push({ itemKey, code: 'stale_rev' }); continue; }
        const originMemberKey = _memberKeyOf(env.origin);
        if (!originMemberKey) { _setStatus(itemKey, env.groupId, 'cant_use', 'origin_unknown', ''); refused.push({ itemKey, code: 'origin_unknown' }); continue; }
        let bundle;
        try {
          bundle = crypto.open({ envelope: env, selfInstanceId: self, privateKey: identity.privateKey, originMemberKey });
        } catch (error) {
          const code = (error && error.code) || 'decrypt_failed';
          _setStatus(itemKey, env.groupId, 'cant_use', code, '');
          refused.push({ itemKey, code });
          continue;
        }
        clock.observe(incomingRev);
        // An item that existed LOCALLY before its first receipt keeps provenance 'own' and is
        // never deleted by unshare/forget; a pool-only item is recorded 'pool'. Either way the row's
        // STATE reports it came from the pool (`using_shared` for an own item the pool value won).
        const ownItem = !!(local && local.provenance === 'own');
        if (Number(env.tombstone) === 1) {
          // A remote tombstone only drops a POOL-provenance item from the native store.
          // An item this machine owned before the pool (`own`) keeps its own connection untouched.
          if (!ownItem) await _removeItem(itemKey, env.groupId);
          _upsertLocal({ itemKey, groupId: env.groupId, rev: incomingRev, originInstanceId: env.origin, digest: _digest(bundle), provenance: ownItem ? 'own' : 'pool', label: ownItem ? (local.label || '') : '', status: 'removed' });
          applied.push(itemKey);
          continue;
        }
        const adapter = adapters[env.groupId];
        if (!adapter || typeof adapter.import !== 'function') { refused.push({ itemKey, code: 'unknown_group' }); continue; }
        try { await adapter.import(itemKey, bundle); }
        catch (error) {
          const code = `apply_refused:${(error && error.code) || 'import_failed'}`;
          _setStatus(itemKey, env.groupId, 'cant_use', code, '');
          refused.push({ itemKey, code });
          continue;
        }
        _upsertLocal({
          itemKey, groupId: env.groupId, rev: incomingRev, originInstanceId: env.origin,
          digest: _digest(bundle), provenance: ownItem ? 'own' : 'pool',
          label: _labelOf(bundle, itemKey), status: ownItem ? 'using_shared' : 'served',
        });
        applied.push(itemKey);
      } catch (error) { _noteError(itemKey || '__envelope__', error); refused.push({ itemKey, code: 'write_failed' }); }
    }
    const result = { applied, refused };
    if (rewrapRequests.length) {
      const rewraps = await _rewrapFor(rewrapRequests);
      if (rewraps.length) result.rewraps = rewraps;
    }
    return result;
  }

  // ---- hub exchange -----------------------------------------------------------------

  async function _forwardOnce(request) {
    if (typeof forward !== 'function') return { ok: false, code: 'forward_unavailable' };
    try {
      const response = await forward({ ...request, deps: { timeoutMs: FORWARD_TIMEOUT_MS } });
      if (!response || response.ok !== true) return { ok: false, code: (response && response.code) || 'machine_unreachable' };
      return response;
    } catch (error) { return { ok: false, code: (error && (error.code || error.message)) || 'forward_failed' }; }
  }

  // The holder path: this hub re-derives the content key from its OWN wrap and re-wraps it for the
  // new recipients, reading the plaintext from its native store. Null when not a holder (no self wrap /
  // no plaintext) → waiting_for_holder.
  async function _fillWraps(row, member) {
    const envelope = _envelopeFromRow(row);
    const selfWrap = envelope.wraps && envelope.wraps[self];
    if (!selfWrap || !identity.privateKey) return null;
    const adapter = adapters[row.group_id];
    const bundle = await _exportItem(adapter, row.item_key);
    if (bundle === undefined) return null;
    const originMemberKey = _memberKeyOf(envelope.origin) || _text(identity.memberKey);
    try {
      return crypto.rewrap({
        envelope, plaintextBundle: bundle,
        recipients: [{ instanceId: _instanceIdOf(member), encKey: _peerOf(member).encKey }],
        selfInstanceId: self, privateKey: identity.privateKey, originMemberKey,
      });
    } catch { return null; /* expected: a holder that cannot re-derive the key is "not a holder" */ }
  }

  // Ask the envelope's ORIGIN member (it sealed it, so it holds the plaintext and its own wrap) to
  // re-wrap the content key for `targetMachine`. Null when the origin is unknown/unreachable or not a
  // holder. One bounded call; never throws.
  async function _askHolderFor(row, targetMachine, fwd) {
    if (typeof fwd !== 'function') return null;
    const envelope = _envelopeFromRow(row);
    const originId = _text(envelope.origin);
    if (!originId || originId === self) return null;
    const holder = _memberRowFor(originId);
    if (!holder || !_verified(holder)) return null;
    let response;
    try {
      response = await fwd({
        machine: holder, pathname: FORWARD_PATH, method: 'PUT', purpose: 'pool-credentials-rewrap',
        body: JSON.stringify({ rewrapRequests: [{ itemKey: row.item_key, rev: Number(row.rev), forInstanceId: _instanceIdOf(targetMachine) }] }),
        deps: { timeoutMs: FORWARD_TIMEOUT_MS },
      });
    } catch { return null; /* expected: an unreachable holder leaves the member at waiting_for_holder */ }
    if (!response || !response.ok || Number(response.status) !== 200) return null;
    try {
      const parsed = JSON.parse(response.text || 'null');
      const entry = parsed && Array.isArray(parsed.rewraps) ? parsed.rewraps.find((r) => r && r.itemKey === row.item_key) : null;
      return entry ? entry.wraps : null;
    } catch { return null; /* expected: a non-JSON holder answer is "no rewrap" */ }
  }

  async function sweepMember(machine, ctx = {}) {
    // A clean exit has begun ⇒ no credential dial starts (there is no key id to sign with).
    if (shuttingDown()) return { ok: false, code: 'shutting_down' };
    const fwd = (ctx && ctx.forward) || forward;
    // Ask with the validator we last saw for this member; a 304 folds back to the held
    // snapshot. `ifNoneMatch` is ignored by a forward that does not support it, so nothing changes
    // for a caller that has not adopted the validator.
    const cacheKey = credentialsCache.key(_instanceIdOf(machine), 'GET', FORWARD_PATH, '');
    const held = credentialsCache.validatorFor(cacheKey);
    const dialed = await (async () => {
      if (typeof fwd !== 'function') return { ok: false, code: 'forward_unavailable' };
      try {
        const r = await fwd({ machine, pathname: FORWARD_PATH, method: 'GET', purpose: 'pool-credentials', ...(held ? { ifNoneMatch: held } : {}), deps: { timeoutMs: FORWARD_TIMEOUT_MS } });
        return r || { ok: false };
      } catch (error) { return { ok: false, code: (error && (error.code || error.message)) || 'forward_failed' }; }
    })();
    const response = dialed && dialed.ok === true ? await credentialsCache.settle(cacheKey, dialed) : dialed;
    if (!response.ok || Number(response.status) !== 200) {
      _recordMachineInto(machineStates, machine,'unreachable', response.code || `http_${response.status}`, '');
      return { ok: false, code: response.code || `http_${response.status}` };
    }
    let snap;
    try { snap = JSON.parse(response.text || 'null'); } catch { snap = null; /* expected: a non-JSON answer is a failed read */ }
    if (!snap || typeof snap !== 'object') { _recordMachineInto(machineStates, machine,'unreachable', 'invalid_json', ''); return { ok: false, code: 'invalid_json' }; }
    // Without a VERIFIED encKey this member can open nothing — send it NOTHING (not even
    // ciphertext), and never adopt its envelopes into the hub.
    const canPush = _verified(machine);
    if (!canPush) { _recordMachineInto(machineStates, machine,'cant_use', 'member_too_old', ''); return { ok: false, code: 'member_too_old' }; }
    // Adopt the member's originated envelopes (the hub adopts a member's own copy). Never adopt an
    // envelope for a group whose switch is OFF — an unshare must not be undone by a stale member copy.
    for (const env of snap.localEnvelopes || []) {
      if (!env || !env.itemKey || !_isSwitchOn(env.groupId)) continue;
      const existing = _readEnvelope(env.itemKey);
      if (existing && !_isNewerEnv(env, existing)) continue;
      _upsertEnvelope({ envelope: env, tombstone: Number(env.tombstone) === 1 ? 1 : 0 });
    }
    // Push every hub envelope the member lacks or that is newer, filling a missing wrap first.
    const targetId = _instanceIdOf(machine);
    // The hold-back is a THIS-SWEEP fact, never the previous sweep's stored verdict. Reading
    // `machineStates` here made a member that was ever `cant_use` (e.g. member_too_old, before its
    // verified encKey pair landed) stick at `cant_use` for the rest of the process, even once its pair
    // arrived — the live dev pair showed each instance stuck seeing the other as cant_use.
    let heldBack = false;
    const memberItems = new Map((snap.items || []).map((item) => [item && item.itemKey, item]));
    const toPush = [];
    for (const row of _readEnvelopes().values()) {
      if (!_isSwitchOn(row.group_id)) continue; // an unshared group is never pushed
      let current = row;
      if (!row.wraps_json || !JSON.parse(row.wraps_json)[targetId]) {
        // This hub may itself be the holder, else ask the ORIGIN member (a holder) to rewrap. The
        // row is re-read afterwards so the pushed envelope carries the wrap just stored (TOCTOU).
        let fills = await _fillWraps(row, machine);
        if (!fills) fills = await _askHolderFor(row, machine, fwd);
        if (fills && Object.keys(fills).length) current = _storeWraps(row.item_key, row.rev, fills) || row;
        else { heldBack = true; _recordMachineInto(machineStates, machine,'cant_use', 'waiting_for_holder', ''); }
      }
      const memberItem = memberItems.get(row.item_key);
      const envelope = _envelopeFromRow(current);
      if (!memberItem || _isNewerEnv(envelope, memberItem)) toPush.push(envelope);
    }
    if (toPush.length > 0) {
      const put = await (async () => {
        if (typeof fwd !== 'function') return { ok: false };
        try {
          const r = await fwd({ machine, pathname: FORWARD_PATH, method: 'PUT', purpose: 'pool-credentials-put', body: JSON.stringify({ envelopes: toPush }), deps: { timeoutMs: FORWARD_TIMEOUT_MS } });
          return r || { ok: false };
        } catch (error) { return { ok: false, code: (error && (error.code || error.message)) || 'forward_failed' }; }
      })();
      if (!put.ok || Number(put.status) !== 200) { _recordMachineInto(machineStates, machine,'unreachable', put.code || `http_${put.status}`, ''); return { ok: false, code: put.code || 'push_failed' }; }
    }
    // The member's OWN machine-only rows ride its snapshot, so the hub can show every machine.
    // So does the member's OWN Google account count (`ownAccounts`) — the hub derives the
    // member's google state from it, never from the hub's own item count.
    if (!heldBack) _recordMachineInto(machineStates, machine,'reachable', '', '', snap.machineOnly, snap.ownAccounts);
    return { ok: true };
  }

  function _storeWraps(itemKey, rev, wraps) {
    const row = _readEnvelope(itemKey);
    if (!row || Number(row.rev) !== Number(rev)) return null;
    const envelope = _envelopeFromRow(row);
    envelope.wraps = { ...(envelope.wraps || {}), ...wraps };
    _upsertEnvelope({ envelope, tombstone: Number(row.tombstone) === 1 ? 1 : 0 });
    return _readEnvelope(itemKey); // the row as stored, so a caller can push the just-filled wraps
  }

  function forgetMemberWraps(instanceId) {
    // Drop every wrap addressed to a departing machine from the hub's stored envelopes.
    const id = _text(instanceId);
    if (!id) return 0;
    let changed = 0;
    for (const row of _readEnvelopes().values()) {
      const envelope = _envelopeFromRow(row);
      if (!envelope.wraps || !Object.prototype.hasOwnProperty.call(envelope.wraps, id)) continue;
      delete envelope.wraps[id];
      _upsertEnvelope({ envelope, tombstone: Number(row.tombstone) === 1 ? 1 : 0 });
      changed += 1;
    }
    return changed;
  }

  // ---- reads -----------------------------------------------------------------------------------

  // The peer GET body — this machine's `localEnvelopes`; named codes only. `rewraps` is always [].
  function snapshot() {
    let rows = [];
    try { rows = Array.from(_readLocalAll().values()); } catch { rows = []; /* expected: an unreadable store reads as "no items yet" */ }
    return {
      instanceId: self,
      // This machine's own machine-only rows (provider + code only; never a secret).
      machineOnly: _normalizeMachineOnly(machineOnly),
      // This machine's OWN Google account counts (numbers only; never an email/token).
      ownAccounts: _readOwn(ownAccounts),
      items: rows.map((row) => ({
        itemKey: row.item_key, groupId: row.group_id, rev: Number(row.rev), origin: row.origin_instance_id,
        tombstone: row.status === 'removed' ? 1 : 0, digestRev: Number(row.rev), status: row.status, status_code: row.status_code,
      })),
      localEnvelopes: Array.from(originated.values()),
      rewraps: [],
    };
  }

  // The owner STATUS read. Groups → items (labels only, never secret) + per-machine state rows.
  function status() {
    // The OWN Google count is read once and rides ONLY the google group's rows — an `ai_keys`
    // row never carries it (its state is unchanged by this).
    const ownSelf = _readOwn(ownAccounts);
    const out = [];
    for (const group of (Array.isArray(groups) ? groups : GROUPS)) {
      const groupId = group.groupId;
      const isGoogle = groupId === 'google';
      let rows = [];
      try { rows = Array.from(_readLocalAll().values()).filter((row) => row.group_id === groupId && row.status !== 'removed'); } catch { rows = []; /* expected: no items yet */ }
      const machines = [];
      if (isGoogle) {
        // The honest google word — a count-backed own_account/no_account/unknown, never
        // `own_account` for an empty machine.
        machines.push(_googleSelfStateOf(self, rows, ownSelf));
      } else {
        // Self first, from local provenance/status — the ai_keys group is unchanged.
        machines.push(rows.length === 0 ? { instanceId: self, displayName: '', state: 'own_account', code: '' } : _selfStateOf(self, rows));
      }
      for (const view of machineStates.values()) {
        if (view.instanceId === self) continue;
        const mapped = isGoogle
          ? _googleMemberStateOf(view, _isSwitchOn(groupId), rows.length > 0, view.ownAccounts)
          : _memberStateOf(view, _isSwitchOn(groupId), rows.length > 0);
        const row = { instanceId: view.instanceId, displayName: view.displayName, state: mapped.state, code: mapped.code, detail: view.detail };
        machines.push(isGoogle ? { ...row, ownAccounts: mapped.ownAccounts } : row);
      }
      out.push({
        groupId, label: group.label || GROUP_LABELS[groupId] || groupId,
        shared: _isSwitchOn(groupId),
        items: rows.map((row) => ({ itemKey: row.item_key, label: row.label })),
        machines,
      });
    }
    // This machine's own rows first, then every swept member's — one row per machine per surface.
    return { groups: out, machineOnly: _machineOnlyRows(self, machineOnly, machineStates.values()) };
  }

  return {
    get participant() { return _isParticipant(); }, // GETTER re-evaluates the sandbox guard per read
    capture,
    tickLocal,
    sweepMember,
    applyIncoming,
    setShare,
    forget,
    forgetAll: forget,
    forgetMemberWraps,
    snapshot,
    status,
  };
}

module.exports = { createPoolCredentials, GROUPS, FORWARD_PATH, FORWARD_TIMEOUT_MS };
