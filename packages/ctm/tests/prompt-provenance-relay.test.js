'use strict';

// The RELAY and PHONE provenance layers.
//
// The hub mints a stamp at the owner's door and rides it on the frame it forwards to a box
// (lib/remote-machine-link-helpers.js#attachOriginStamp); a hub that is itself a RE-FORWARDER appends
// its own instance id to `hops` and never re-mints. The coordinator does the same for a phone's
// session command (lib/phone-owner-route.js), and the box honours the stamp only over the
// machine-principal link the forward arrived on. A frame the rule does not apply to is returned
// ITSELF (byte-identical), which is what keeps an old hub / a non-owner viewer on today's wire.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const helpers = require('../lib/remote-machine-link-helpers');
const stamp = require('../lib/prompt-origin-stamp');
const phoneRoute = require('../lib/phone-owner-route');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { ensurePromptProvenanceSchema } = require('../lib/migrations/v81-prompt-provenance');

// The hub now SIGNS the stamp it attaches, and the signing key lives under the data
// dir. Point CTM at a throwaway dir so this file mints its OWN test key and never touches the real
// `~/.memda/data/peer-identity/member-ed25519.pem` (env set in before(), restored in after()).
let dataDir;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provenance-relay-'));
  process.env.CTM_DATA_DIR = dataDir;
});
after(() => {
  delete process.env.CTM_DATA_DIR;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* expected: a removed temp dir needs no cleanup */ }
});

const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
const PHONE_AUTH = Object.freeze({
  source: 'device-token', authenticated: true, isLoopback: false, deviceId: 'device-phone',
});
function peerAuth(source, peerInstanceId) {
  return Object.freeze({ source, authenticated: true, peerInstanceId });
}
function ownerCtx(instanceAuth = OWNER_UI_AUTH) {
  return { ws: { auth: instanceAuth, clientId: 'surface-1' } };
}

// ── hub mint + attach ────────────────────────────────────────────────────────────

test('attachOriginStamp: an owner hub socket stamps and SIGNS a submit-prompt; nothing else is touched', () => {
  const frame = { type: 'submit-prompt', id: 's-1', data: 'hello', clientMessageId: 'cm-1' };
  const out = helpers.attachOriginStamp(frame, ownerCtx(), { selfInstanceId: 'H' });
  assert.notEqual(out, frame, 'a stamped frame is a shallow copy, never the caller object');
  assert.equal(frame.originStamp, undefined, 'the caller frame is never mutated');
  // Every field is unchanged and `binding` + `sigs` are purely additive.
  const { sigs, ...unsigned } = out.originStamp;
  assert.deepEqual(unsigned, {
    v: 1, actor: 'owner', source: 'owner_ui', surfaceKind: 'web',
    surfaceMachine: 'H', surfaceId: 'surface-1', hops: ['H'],
    binding: { targetSessionId: 's-1', textSha256: sourceTextSha256('hello'), submissionId: 'cm-1' },
  });
  assert.equal(sigs.length, 1, 'one signature per hop');
  assert.equal(sigs[0].keyid, 'H');
  assert.equal(typeof sigs[0].sig, 'string');
  assert.ok(sigs[0].sig.length > 0, 'a detached signature rode the stamp');
  assert.ok(Number.isFinite(sigs[0].created));
  assert.equal(out.id, 's-1');
  assert.equal(out.clientMessageId, 'cm-1', 'every id is forwarded as-is');

  // A type the rule does not cover, or a non-owner door, returns the SAME object (byte-identical).
  const attach = { type: 'attach', id: 's-1' };
  assert.equal(helpers.attachOriginStamp(attach, ownerCtx(), { selfInstanceId: 'H' }), attach);
  const peerFrame = { type: 'submit-prompt', id: 's-1' };
  assert.equal(helpers.attachOriginStamp(peerFrame, ownerCtx(peerAuth('machine-pool', 'U')), { selfInstanceId: 'H' }), peerFrame);
  // No viewer socket to mint from -> the frame is returned itself.
  const bare = { type: 'submit-prompt', id: 's-1' };
  assert.equal(helpers.attachOriginStamp(bare, {}, { selfInstanceId: 'H' }), bare);
});

test('attachOriginStamp: a re-forwarding hub appends itself to hops and never re-mints', () => {
  const origin = stamp.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const frame = { type: 'submit-prompt', id: 's-1', originStamp: origin };
  const out = helpers.attachOriginStamp(frame, ownerCtx(peerAuth('machine-pool', 'U')), { selfInstanceId: 'Q' });
  assert.deepEqual(out.originStamp.hops, ['H', 'Q']);
  assert.equal(out.originStamp.surfaceMachine, 'H', 'the owner door stays the surface machine');
  assert.equal(out.originStamp.source, 'owner_ui');

  // Already names this hub -> untouched (an idempotent re-forward is not a second hop).
  const already = { type: 'submit-prompt', id: 's-1', originStamp: { ...origin, hops: ['H', 'Q'] } };
  assert.equal(helpers.attachOriginStamp(already, ownerCtx(peerAuth('machine-pool', 'U')), { selfInstanceId: 'Q' }), already);

  // A full hop list is refused, not truncated (the box would refuse an over-long one anyway).
  const full = { type: 'submit-prompt', id: 's-1', originStamp: { ...origin, hops: ['H', 'A', 'B', 'C'] } };
  assert.equal(helpers.attachOriginStamp(full, ownerCtx(peerAuth('machine-pool', 'U')), { selfInstanceId: 'Q' }), full);

  // A stamp on a NON-machine socket is never forwarded as provenance: it is replaced by a fresh mint
  // from THIS socket's own auth (a browser cannot inject one), or dropped when the socket is not an
  // owner door either.
  const forged = { type: 'submit-prompt', id: 's-1', originStamp: { ...origin, surfaceMachine: 'X', hops: ['X'] } };
  const reminted = helpers.attachOriginStamp(forged, ownerCtx(), { selfInstanceId: 'H' });
  assert.equal(reminted.originStamp.surfaceMachine, 'H', 'a browser-supplied stamp is replaced, not trusted');
  const appForged = { type: 'submit-prompt', id: 's-1', originStamp: { ...origin } };
  const dropped = helpers.attachOriginStamp(appForged, ownerCtx({ source: 'app-internal', authenticated: true }), { selfInstanceId: 'H' });
  assert.equal(dropped.originStamp, undefined, 'a stamp over neither an owner door nor a machine socket is dropped');
});

// ── the box honours it only over a machine-principal link ────────────────────────

test('the box honours a hub stamp only over a machine-principal link', () => {
  const origin = stamp.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const honoured = stamp.honourOriginStamp({ stamp: origin, auth: peerAuth('machine-pool', 'H') });
  assert.equal(honoured.attestation, 'direct');
  assert.equal(honoured.surface_machine_id, 'H');
  assert.equal(honoured.attested_by, 'H');
  assert.equal(honoured.claimed_source, 'owner_ui');

  // The same stamp over an owner (non-machine) socket is refused, counted as ignored.
  assert.deepEqual(
    stamp.honourOriginStamp({ stamp: origin, auth: OWNER_UI_AUTH }),
    { ignored: 'not_machine_principal' },
  );

  // The row it produces carries the local door verdict unchanged and the claimed owner surface.
  const row = stamp.buildProvenanceRow({
    ctmSessionId: 's-1', transportKind: 'ws', auth: peerAuth('machine-pool', 'H'),
    selfInstanceId: 'B', deliveryPath: 'ws-submit', stamp: origin,
  });
  assert.equal(row.local_source, 'runtime_api');
  assert.equal(row.label, 'owner-web@H');
});

// ── phone forward ───────────────────────────────────────────────────────────────────────

function phoneHarness(ctmAuth) {
  const forwards = [];
  const proxy = {
    async forwardMachineHttp(args) {
      forwards.push(args);
      return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ok: true } }) };
    },
  };
  const mirror = { machineInstanceId: 'B', machineName: 'box-b', health: 'ok', source: 'catalog', at: 1 };
  const catalog = {
    getMirrorSessionMachine: () => mirror,
    resolveForwardTarget: () => ({ ok: true, machine: { instanceId: 'B', url: 'http://box.example.test' }, machineName: 'box-b', proxy }),
  };
  return { forwards, deps: { catalog, proxy, req: ctmAuth ? { ctmAuth } : { headers: {} }, selfInstanceId: 'K' } };
}

test('routePhoneMessage rides the phone device-token stamp (signed) inside body', async () => {
  const { forwards, deps } = phoneHarness(PHONE_AUTH);
  const result = await phoneRoute.routePhoneMessage(
    { id: 'm-1', type: 'session.send_message', version: 1, created_at: 'now', body: { session_id: 's-1', text: 'hi' } },
    deps,
  );
  assert.equal(result.payload.forwarded, true);
  const sent = JSON.parse(forwards[0].body);
  assert.deepEqual(sent.message.originStamp, undefined, 'the stamp never rides a top-level key (normalizeEnvelope drops those)');
  // The coordinator is the ORIGIN for the phone lane, so it signs over the values the
  // box will re-read: the session id, the sha256 of the phone's text and the phone's message id.
  const { sigs, ...unsigned } = sent.message.body.originStamp;
  assert.deepEqual(unsigned, {
    v: 1, actor: 'owner', source: 'owner_phone', surfaceKind: 'phone',
    surfaceMachine: 'K', surfaceId: null, hops: ['K'], deviceId: 'device-phone',
    binding: { targetSessionId: 's-1', textSha256: sourceTextSha256('hi'), submissionId: 'm-1' },
  });
  assert.equal(sigs.length, 1);
  assert.equal(sigs[0].keyid, 'K');
  assert.equal(sent.message.body.session_id, 's-1', 'the phone body is carried unchanged alongside the stamp');
});

test('routePhoneMessage forwards byte-identical bytes when there is no phone auth', async () => {
  const { forwards, deps } = phoneHarness(null);
  await phoneRoute.routePhoneMessage(
    { id: 'm-1', type: 'session.send_message', version: 1, created_at: 'now', body: { session_id: 's-1', text: 'hi' } },
    deps,
  );
  const sent = JSON.parse(forwards[0].body);
  assert.deepEqual(sent.message, {
    id: 'm-1', type: 'session.send_message', version: 1, created_at: 'now',
    body: { session_id: 's-1', text: 'hi' },
  }, 'with no resolved request auth the forwarded envelope is exactly today\'s shape');
});

test('the box records a phone-forward row: label owner-phone@K, device_id set, attestation direct', () => {
  const db = new Database(':memory:');
  ensurePromptProvenanceSchema({ getDb: () => db });
  const phoneStamp = stamp.mintPhoneForwardStamp({ auth: PHONE_AUTH, selfInstanceId: 'K' });
  // Exactly the payload lib/api/remote-sessions/parts/01-functions.js#_recordPhoneForwardProvenance builds.
  const result = stamp.recordPromptProvenance(db, {
    ctmSessionId: 's-1', submissionId: 'm-1', textSha256: 'a'.repeat(64),
    deliveryPath: 'phone-forward', transportKind: 'http',
    auth: peerAuth('sync-peer-token', 'K'), stamp: phoneStamp, queued: false, selfInstanceId: 'B',
    deviceId: 'device-phone',
  });
  assert.equal(result.label, 'owner-phone@K');
  const row = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  assert.equal(row.delivery_path, 'phone-forward');
  assert.equal(row.claimed_source, 'owner_phone');
  assert.equal(row.surface_kind, 'phone');
  assert.equal(row.surface_machine_id, 'K');
  assert.equal(row.attested_by, 'K');
  assert.equal(row.attestation, 'direct');
  assert.equal(row.device_id, 'device-phone');
  assert.equal(row.local_source, 'runtime_api', 'the box door verdict is unchanged');
  db.close();
});

// ── the box-side handler really calls the writer (source pin) ───────────────────────────────────

test('the box remote-sessions handler wires the phone-forward provenance write after delivery', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'api', 'remote-sessions', 'parts', '01-functions.js'), 'utf8',
  );
  assert.match(source, /_recordPhoneForwardProvenance\(\{ req, sessionId, text, body, message \}\)/);
  assert.match(source, /deliveryPath: 'phone-forward'/);
  assert.match(source, /exports\._recordPhoneForwardProvenance = _recordPhoneForwardProvenance;/);
});

// ── the queue / program / runtime delivery paths are wired at their real call sites ─────────────
// The writer behaviour is proved in tests/prompt-origin-stamp.test.js; these pins prove the
// PRODUCTION plumbing actually feeds it the right path, wrapper and stamp (a source pin is how this
// repo guards a call site the unit seam cannot reach without the whole db-owner worker).

function readSource(relPath) {
  const fs = require('node:fs');
  const path = require('node:path');
  return fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
}

test('the ROOT PENDING QUEUE re-drive records deliveryPath queue + queued (source pin)', () => {
  const source = readSource('lib/root-prompt-flow.js');
  assert.match(source, /queuedDrive = opts && opts\.automatic === true/,
    'the driver captures the runtime drive mode it never receives back');
  assert.match(source, /deliveryPath: queuedDrive \? 'queue' : undefined/);
  assert.match(source, /queued: queuedDrive/);
  assert.match(source, /transportKind === 'http' \? 'runtime-api' : 'ws-submit'/,
    'the runtime HTTP door is runtime-api; the ws composer door stays ws-submit');

  const drain = readSource('server/parts/13-remote-terminal.js');
  assert.match(drain, /originStamp: row\.result\?\.originStamp \|\| null/);
  assert.match(drain, /queued: true/);
  assert.match(drain, /deliveryPath: 'queue'/);
});

test('the program-event / session-ask / runtime-api deliveries declare their path (source pin)', () => {
  const events = readSource('lib/program/events-wiring.js');
  assert.match(events, /deliveryPath: programId === 'session-asks' \? 'session-ask' : 'program-event'/);
  const park = readSource('lib/program/park-wiring.js');
  assert.equal((park.match(/deliveryPath: 'program-event'/g) || []).length, 2,
    'both park submit sites (park + stop-compact) declare program-event');

  const api = readSource('lib/api/remote-sessions/parts/01-functions.js');
  assert.match(api, /_recordSubmissionProvenance\(\{ req, sessionId, text, options, messageId \}\)/,
    'the ONE internal submission path records on its ONE success return');
  assert.match(api, /originStamp: options\.originStamp !== undefined/,
    'the enqueuer stamp is copied into the stored submission record at enqueue');
  assert.ok(api.includes('options && options.originStamp !== undefined ? { ...details, originStamp: options.originStamp } : details'),
    'and the submission path threads that same stamp onto every status write (the drain reads row.result.originStamp)');
  assert.match(readSource('lib/remote-submission-status.js'), /\.\.\.originStampPassThrough\(details\.originStamp\)/,
    'the status writer keeps it through the fixed-key result rebuild (the drain reads row.result.originStamp)');
});

// ── the enqueue stamp SURVIVES the status writes (the drain's `row.result.originStamp`) ────
// A status write REBUILDS `result` from a fixed key set and `updateRemoteSubmission` REPLACES
// `result_json` with it, so an extra key is dropped on the first status write unless the writer carries
// it through. Proved through the REAL relay store, in the order the production path performs:
// enqueue (fixed key set, no stamp) -> status write -> the retryable-row query the drain uses.

const RELAY_STAMP = {
  v: 1, actor: 'owner', source: 'owner_phone', surfaceKind: 'phone',
  surfaceMachine: 'K', surfaceId: null, hops: ['K'], deviceId: 'device-phone',
};

function loadStatusWriter(db) {
  const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
  const relayStore = require('../lib/remote-relay-store');
  const writes = [];
  // ONE session object: the writer's identity check compares `deps.getSession(id)` by reference.
  const session = { id: 'sess-1' };
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => db, getDbPath: () => '/fixture/task-manager.db', getInstanceId: () => 'inst',
    getSession: () => session,
    updateRemoteSubmission: (handle, messageId, patch) => {
      writes.push({ messageId, patch });
      return relayStore.updateRemoteSubmission(handle, messageId, patch);
    },
    publicSubmission: row => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: async () => {},
    broadcastLegacyLoopbackStatus: async () => {},
    isWebPromptSubmission: () => false,
    submitterMap: new Map(),
    redact: payload => payload,
    buildPromptStatus: () => ({ status: 'blocked' }),
    broadcastPromptStatus: () => ({ status: 'blocked' }),
    counters: { increment: () => {} },
    runtimeResultForStatus: () => null,
    recordRuntimeInputResult: () => {},
    recordSessionDiagnostic: () => {},
    send: () => {},
    clients: () => [],
    broadcastAll: () => {},
    errorSink: { report: () => {} },
    isRootDeliveryJobLifetimeCurrent: () => true,
  });
  return { writer, writes };
}

function enqueueSubmission(db) {
  const relayStore = require('../lib/remote-relay-store');
  return relayStore.upsertRemoteSubmission(db, {
    messageId: 'msg-1', sessionId: 'sess-1', deviceId: 'device-phone',
    messageType: 'session.send_message', text: 'queued prompt', status: 'received',
    result: { reason: 'received', message: 'CTM received this phone reply.', source: 'phone' },
  });
}

test('a status write after enqueue keeps result.originStamp — and the drain reads it back', async () => {
  const relayStore = require('../lib/remote-relay-store');
  const db = new Database(':memory:');
  const { writer, writes } = loadStatusWriter(db);
  enqueueSubmission(db);
  assert.equal(
    relayStore.getRemoteSubmission(db, 'msg-1').result.originStamp, undefined,
    'the creation result alone carries no stamp (the drop this pass-through repairs)',
  );

  const row = await writer('sess-1', 'msg-1', 'blocked', {
    reason: 'session_not_live', message: 'CTM could not deliver this prompt yet.',
    retryable: true, source: 'phone', originStamp: RELAY_STAMP,
  });
  assert.ok(row, 'the status write stored a row');
  assert.deepEqual(writes[0].patch.result.originStamp, RELAY_STAMP, 'the rebuilt result carries the enqueuer stamp');
  assert.deepEqual(row.result.originStamp, RELAY_STAMP, 'as read back through the store');
  assert.deepEqual(JSON.parse(JSON.stringify(row.result)).originStamp, RELAY_STAMP,
    'it survives the result_json round trip');

  // EXACTLY the drain's read: the retryable blocked rows feed the queue-autosend loop.
  const listed = relayStore.listUndeliveredRetryableSubmissions(db, 'sess-1', { reasons: ['session_not_live'] });
  assert.equal(listed.length, 1, 'the row is a queue-autosend candidate');
  assert.deepEqual(listed[0].result.originStamp, RELAY_STAMP,
    "the drain's `row.result?.originStamp` is the enqueuer's stamp");

  // A SECOND status write (the drain's own re-drive) still keeps it — the key is not a one-shot.
  await writer('sess-1', 'msg-1', 'blocked', { reason: 'session_not_live', source: 'queue-autosend', originStamp: RELAY_STAMP });
  assert.deepEqual(relayStore.getRemoteSubmission(db, 'msg-1').result.originStamp, RELAY_STAMP);
  db.close();
});

test('a non-object, an array and an oversized stamp are dropped; every other result key is untouched', async () => {
  const db = new Database(':memory:');
  const { writer, writes } = loadStatusWriter(db);
  enqueueSubmission(db);

  for (const bad of ['a-stamp', 42, true, ['K'], { blob: 'x'.repeat(4096) }]) {
    await writer('sess-1', 'msg-1', 'blocked', { reason: 'session_not_live', originStamp: bad });
    assert.equal(
      Object.prototype.hasOwnProperty.call(writes.at(-1).patch.result, 'originStamp'), false,
      `dropped: ${JSON.stringify(bad).slice(0, 24)}`,
    );
  }

  await writer('sess-1', 'msg-1', 'blocked', {
    reason: 'session_not_live', message: 'unchanged keys', retryable: true, source: 'phone', originStamp: RELAY_STAMP,
  });
  const result = writes.at(-1).patch.result;
  assert.deepEqual(result.originStamp, RELAY_STAMP);
  assert.equal(result.reason, 'session_not_live', 'every other key keeps its own value');
  assert.equal(result.message, 'unchanged keys');
  assert.equal(result.retryable, true);
  assert.equal(result.source, 'phone');
  assert.ok(result.observed_at > 0, 'observed_at is still written');
  db.close();
});
