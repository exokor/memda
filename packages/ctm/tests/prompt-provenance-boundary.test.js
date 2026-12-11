'use strict';

// The DELIVERY BOUNDARY of the provenance table.
//
// This drives a REAL ws `submit-prompt` through `createRootPromptFlow` (the same real admission ->
// committed handle -> real delivery runtime path tests/root-prompt-reconcile-delivering.test.js
// uses) and asserts that ONE ctm_prompt_provenance row lands, with the expected label
//   *  a LOCAL owner tab          -> attestation 'local',  label owner-web@<this machine>
//   *  a relayed frame from hub H -> attestation 'direct', surface_machine_id H, label owner-web@H,
//      and local_* unchanged from today's classifyDoor verdict
//   *  the same frame over an OWNER (non-machine) socket -> `origin_stamp_ignored` is counted and
//      claimed_*/surface_* stay NULL
//   *  a frame with NO stamp -> the PTY write is byte-identical to today.
//
// The ONE writer (lib/agent-memory-bootstrap.js#recordPromptProvenance) is replaced for the duration
// of each test with a function that runs the real store against an in-memory table, so the row the
// production delivery boundary would write is the row asserted here -- no db-owner worker needed.

const { test, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const remoteCommandStore = require('../lib/remote-command-store');
const { ROOT_PROMPT_ACTION } = require('../lib/remote-command-purpose');
const { ensurePromptProvenanceSchema } = require('../lib/migrations/v81-prompt-provenance');
const stamp = require('../lib/prompt-origin-stamp');
const bootstrap = require('../lib/agent-memory-bootstrap');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const NOW = 1_700_000_000_000;
const CREATED_AT = NOW - 1_000;
const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;
const SESSION_ID = 'b7d20000-0000-4000-8000-0000000000e4';
const INSTANCE_ID = 'provenance-boundary-instance';
const NAMESPACE_HASH = 'd'.repeat(64);
const DB_PATH = '/fixture/prompt-provenance-boundary.db';
const TEXT = 'a prompt that must land exactly one provenance row';
const PUBLIC_ID = 'provenance-boundary-1';
// The root-prompt submission `source` vocabulary (unrelated to the provenance source column): `http`
// is CTM's own runtime source, the one the reconcile harness uses; anything else normalizes to
// 'unknown' and the admission's metadata read refuses it.
const SOURCE = 'http';

// Fresh auth contexts, exactly the shapes lib/prompt-origin-runtime.js#classifyDoor decides on.
const OWNER_UI_AUTH = Object.freeze({ source: 'loopback', authenticated: true, isLoopback: true });
function peerAuth(source, peerInstanceId) {
  return Object.freeze({ source, authenticated: true, peerInstanceId });
}

const db = new Database(':memory:');
ensurePromptProvenanceSchema({ getDb: () => db });
const written = [];
const realRecord = bootstrap.recordPromptProvenance;
// The delivery boundary dispatches through this seam; run the REAL store off a table so the row is
// the one production would persist, then record it for assertions.
bootstrap.recordPromptProvenance = (payload) => {
  const result = stamp.recordPromptProvenance(db, payload);
  written.push({ payload, result });
  return Promise.resolve(result);
};

afterEach(() => {
  written.length = 0;
  db.prepare('DELETE FROM ctm_prompt_provenance').run();
});

// ---------------------------------------------------------------------------------------------
// The flow, driven through the real admission + real delivery runtime (see the reconcile harness).
// ---------------------------------------------------------------------------------------------
function createFixture(reportEvents = []) {
  const delivered = [];
  const writePayloads = [];
  let parentMetadata = null;
  const databaseHandle = { prepare: () => ({}) };
  const session = { id: SESSION_ID, type: 'claude' };
  const fullTextHash = crypto.createHash('sha256').update(TEXT, 'utf8').digest('hex');
  const textBytes = Buffer.byteLength(TEXT, 'utf8');
  const submissionRecord = (sessionId, messageId) => ({
    message_id: messageId, session_id: sessionId, message_type: ROOT_PROMPT_ACTION,
    text_hash: fullTextHash.slice(0, 32), created_at: CREATED_AT, expires_at: EXPIRES_AT,
  });
  const runReadPoolOp = async (op, payload) => {
    if (op === 'listRemoteSubmissions') {
      return [submissionRecord(payload.options.sessionId, payload.options.messageIds[0])];
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const selector = payload.selector;
      parentMetadata = {
        receiptId: remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, selector.commandId),
        namespaceHash: selector.namespaceHash, commandId: selector.commandId,
        instanceId: selector.instanceId, sessionId: selector.sessionId, intentHash: selector.intentHash,
        textHash: fullTextHash, textBytes, source: SOURCE,
        createdAt: CREATED_AT, expiresAt: EXPIRES_AT, attempts: 0, status: 'accepted',
      };
      return parentMetadata;
    }
    if (op === 'getLatestRootJobDeliveryReceipt') return { ok: true, parent: parentMetadata, latest: null };
    if (op === 'getAcceptedRootJobText') {
      return { __resultBuffer: Buffer.from(TEXT, 'utf8'), __resultMetadata: parentMetadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  const dispatchThroughCoordinator = (request) => request.dispatch({
    ...request.message,
    id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
  });
  const scope = {
    databaseHandle, dbPath: DB_PATH, instanceId: INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: (request) => dispatchThroughCoordinator(request) },
    deliveryFor: () => ({ execute: async (request) => dispatchThroughCoordinator(request) }),
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async (client) => ({
        ok: true, auth: client?.auth,
        namespace: { instanceId: INSTANCE_ID, namespaceHash: NAMESPACE_HASH },
        actualInstanceId: INSTANCE_ID,
      }),
    },
    getDb: () => databaseHandle,
    getInstanceId: () => INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sessionId, _text, options) => submissionRecord(sessionId, options.messageId),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null,
    buildWritePayload: (_session, text) => { writePayloads.push(text); return text; },
    deliverTerminal: async ({ text }) => { delivered.push(text); return { ok: true }; },
    storeStatus: async () => {},
    markUnresolved: async () => {},
    sendWsJson: () => {},
    reportDiagnostic: (event) => reportEvents.push(event),
    maxPromptBytes: 4096,
    now: () => NOW,
  });
  return { flow, delivered, writePayloads };
}

async function submitOnce(auth, options = {}) {
  const reportEvents = [];
  const { flow, delivered, writePayloads } = createFixture(reportEvents);
  const ws = { readyState: 1, auth };
  await flow.submitWs(ws, SESSION_ID, TEXT, { clientMessageId: PUBLIC_ID, source: SOURCE, ...options });
  await waitFor(() => written.length > 0, {
    timeoutMs: hangGuardMsFor(__filename), intervalMs: 5,
    label: 'the delivery boundary records one provenance row',
  });
  return { reportEvents, delivered, writePayloads };
}

test('a local owner ws submit records one row, label owner-web@<this machine>', async () => {
  const { delivered } = await submitOnce(OWNER_UI_AUTH);
  assert.equal(written.length, 1, 'exactly one row per delivered prompt');
  assert.equal(delivered.length, 1, 'the prompt was delivered');
  const row = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  assert.equal(row.delivery_path, 'ws-submit');
  assert.equal(row.attestation, 'local');
  assert.equal(row.local_actor, 'owner');
  assert.equal(row.local_source, 'owner_ui');
  assert.equal(row.claimed_source, null, 'a local door claims nothing');
  const self = require('../lib/instance-identity-access').getCachedInstanceId() || null;
  assert.equal(row.surface_machine_id, self);
  assert.equal(row.label, `owner-web@${self || 'unknown'}`);
  db.prepare('DELETE FROM ctm_prompt_provenance').run();
});

test('a relayed frame from hub H lands attestation direct with surface_machine_id H', async () => {
  const originStamp = stamp.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const { reportEvents } = await submitOnce(peerAuth('machine-pool', 'H'), { originStamp });
  assert.equal(written.length, 1);
  const row = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  // local_* is UNCHANGED from today's classifyDoor verdict for a machine-principal ws socket.
  assert.equal(row.local_actor, 'application');
  assert.equal(row.local_source, 'runtime_api');
  assert.equal(row.claimed_actor, 'owner');
  assert.equal(row.claimed_source, 'owner_ui');
  assert.equal(row.surface_machine_id, 'H');
  assert.equal(row.surface_kind, 'web');
  assert.equal(row.attested_by, 'H');
  assert.equal(row.attestation, 'direct');
  assert.equal(row.hops_json, '["H"]');
  assert.equal(row.label, 'owner-web@H');
  assert.deepEqual(reportEvents.filter((e) => e.phase === 'origin_stamp_ignored'), [],
    'an honoured stamp is not counted as ignored');
  db.prepare('DELETE FROM ctm_prompt_provenance').run();
});

test('the same stamp over an OWNER socket is ignored, counted, and claims nothing', async () => {
  const originStamp = stamp.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' });
  const { reportEvents } = await submitOnce(OWNER_UI_AUTH, { originStamp });
  assert.equal(written.length, 1, 'the row is still written (the delivery happened)');
  const row = db.prepare('SELECT * FROM ctm_prompt_provenance').get();
  assert.equal(row.claimed_actor, null, 'claimed_* stays NULL');
  assert.equal(row.claimed_source, null);
  assert.equal(row.attestation, 'local', 'the local door verdict stands');
  const self = require('../lib/instance-identity-access').getCachedInstanceId() || null;
  assert.equal(row.label, `owner-web@${self || 'unknown'}`);
  assert.ok(reportEvents.some((e) => e.phase === 'origin_stamp_ignored' && e.code === 'not_machine_principal'),
    'the ignored stamp is counted with its reason');
});

test('a frame with NO stamp writes the byte-identical PTY payload and still records a row', async () => {
  const first = await submitOnce(peerAuth('machine-pool', 'H'));
  const unstamped = first.writePayloads[0];
  written.length = 0;
  db.prepare('DELETE FROM ctm_prompt_provenance').run();
  const second = await submitOnce(peerAuth('machine-pool', 'H'), {
    originStamp: stamp.mintOriginStamp({ auth: OWNER_UI_AUTH, transportKind: 'ws', selfInstanceId: 'H' }),
  });
  assert.equal(second.writePayloads[0], unstamped, 'the PTY write payload is unchanged with a stamp present');
});

after(() => {
  bootstrap.recordPromptProvenance = realRecord;
  db.close();
});

// Restore the seam even when a test throws before test.after runs its assertions.
process.on('exit', () => { bootstrap.recordPromptProvenance = realRecord; });
