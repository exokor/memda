'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { call, callAbortedUpload, draftReceipt, makePublisherHarness } = require('../tests/helpers/terminal-draft-api-harness');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const api = require('../api-prompts');
const { setRouteErrorSink } = require('../lib/route-error');
const { createTerminalDraftPublisher, DRAFT_SNAPSHOT_FIELDS } = require('../lib/terminal-draft-publication');
const {
  createTerminalDraftWriteProofTracker, imageWriteProofHint,
} = require('../lib/terminal-draft-publication-write-proof');
const { SessionHostManager } = require('../lib/session-host-manager');
const { resolveRealNode } = require('../lib/real-node');
const { waitFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');
const { createOwnedInputFrame } = require('../lib/host-input-ack');
const {
  loadDeliverImageDraftAttempt, createMediaStore, CANCEL_RACE_PNG, assertCancelledSenderDoesNotDispatch,
} = require('./helpers/terminal-draft-api-fixtures');

afterEach(() => {
  api.setTerminalDraftRunner(null);
  setRouteErrorSink(null);
});

test('terminal image draft API never returns a host path and requires If-Match for edits', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return { attachmentId: 'att-1', sessionId: payload.sessionId, revision: 1,
      etag: '"terminal-draft-att-1-1"', previewUrl: '/api/sessions/s/image-drafts/att-1/content', state: 'ready' };
  });
  const created = await call('/api/sessions/s/image-drafts?provider=codex&filename=paste.png&request_id=paste-1', {
    method: 'POST', body: Buffer.from('png'), headers: { 'content-type': 'image/png' },
  });
  assert.equal(created.status, 201);
  assert.equal('workingPath' in created.body, false);
  assert.equal(calls[0].op, 'create');
  assert.equal(calls[0].payload.provider, 'codex');
  assert.equal(calls[0].payload.requestId, 'paste-1');

  const missing = await call('/api/sessions/s/image-drafts/att-1', {
    method: 'PUT', body: Buffer.from('png'), headers: { 'content-type': 'image/png' },
  });
  assert.equal(missing.status, 428);

  const applied = await call('/api/sessions/s/image-drafts/att-1', {
    method: 'PUT', body: Buffer.from('png'), headers: {
      'content-type': 'image/png', 'if-match': '"terminal-draft-att-1-1"',
    },
  });
  assert.equal(applied.status, 200);
  assert.equal(calls.at(-1).payload.expectedRevision, 1);
});

test('terminal image draft API preserves path mode as a draft-plane contract', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return {
      attachmentId: 'att-path', sessionId: payload.sessionId, mode: payload.mode,
      revision: 1, etag: '"terminal-draft-att-path-1"', state: 'ready',
    };
  });
  const created = await call('/api/sessions/s/image-drafts?provider=claude&mode=path&request_id=path-1', {
    method: 'POST', body: Buffer.from('png'), headers: { 'content-type': 'image/png' },
  });
  assert.equal(created.status, 201);
  assert.equal(calls[0].payload.mode, 'path');
  assert.equal(created.body.mode, 'path');
});

test('aborted terminal image upload returns early without creating a draft', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return {};
  });
  const response = await callAbortedUpload('/api/sessions/s/image-drafts?provider=codex&request_id=abort-1');
  assert.equal(response.status, 499);
  assert.equal(response.body.code, 'CTM_UPLOAD_ABORTED');
  assert.deepEqual(calls, []);
});

test('purge request soft-orphans first and reports guarded purge truth', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    if (op === 'state') return {
      attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: 'orphaned',
      revision: 2, etag: '"terminal-draft-att-1-2"',
    };
    return { purged: false, reason: 'submitted_reference' };
  });
  const response = await call('/api/sessions/s/image-drafts/att-1?purge=1', {
    method: 'DELETE', headers: { 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.state, 'orphaned');
  assert.equal(response.body.purged, false);
  assert.equal(response.body.reason, 'submitted_reference');
  assert.deepEqual(calls.map(call => call.op), ['state', 'purge-if-unreferenced']);
  assert.equal(calls[1].payload.expectedRevision, 2);
});

test('successful guarded purge is reported after the orphan revision is committed', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    if (op === 'state') return {
      attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: 'orphaned',
      revision: 4, etag: '"terminal-draft-att-2-4"',
    };
    return { purged: true, reason: 'purged' };
  });

  const response = await call('/api/sessions/s/image-drafts/att-2?purge=1', {
    method: 'DELETE', headers: { 'if-match': '"terminal-draft-att-2-3"' },
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.state, 'orphaned');
  assert.equal(response.body.purged, true);
  assert.equal(response.body.reason, 'purged');
  assert.deepEqual(calls.map(call => call.op), ['state', 'purge-if-unreferenced']);
  assert.equal(calls[1].payload.expectedRevision, 4);
});

test('terminal image delivery completion requires an attempt identity and revision', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return { attachmentId: 'att-1', sessionId: payload.sessionId, revision: 1,
      etag: '"terminal-draft-att-1-1"', state: payload.outcome || 'delivery_pending' };
  });

  const missingRevision = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'attached' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(missingRevision.status, 428);

  const completed = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'failed', reason: 'No provider token' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(completed.status, 200);
  assert.deepEqual(calls.at(-1), {
    op: 'delivery-complete',
    payload: {
      sessionId: 's', attachmentId: 'att-1', expectedRevision: 1,
      attemptId: 'attempt-1', outcome: 'failed', reason: 'No provider token',
    },
  });

  const attached = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-2', outcome: 'attached', providerOrdinal: 11 }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(attached.status, 200);
  assert.equal(calls.at(-1).payload.providerOrdinal, 11);
});

test('terminal image freeze enqueues its projection urgent without awaiting it', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return { attachmentId: payload.attachmentId, sessionId: payload.sessionId, revision: 1,
      etag: '"terminal-draft-att-1-1"', state: payload.state };
  });

  const frozen = await call('/api/sessions/s/image-drafts/att-1/freeze', {
    method: 'POST',
    body: JSON.stringify({ submittedInputId: 'submit-1' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(frozen.status, 200);
  assert.deepEqual(calls[0], {
    op: 'state',
    payload: {
      sessionId: 's', attachmentId: 'att-1', state: 'frozen', expectedRevision: 1,
      submittedInputId: 'submit-1', projectionPriority: 'urgent',
    },
  });
});

test('terminal image delivery reports invalid completion input as a client error', async () => {
  api.setTerminalDraftRunner(async () => {
    const error = new Error('Invalid terminal draft delivery outcome');
    error.code = 'CTM_DRAFT_DELIVERY_OUTCOME_INVALID';
    throw error;
  });

  const response = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'unknown' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'CTM_DRAFT_DELIVERY_OUTCOME_INVALID');
});

test('terminal image draft maps request invariant failures to non-retryable 501 and records diagnostics', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    if (op === 'diagnostic') return { accepted: true };
    const error = new Error('Main DB get is forbidden in request zone');
    error.code = 'CTM_MAIN_DB_REQUEST_FORBIDDEN';
    throw error;
  });
  const response = await call('/api/sessions/s/image-drafts?provider=claude', {
    method: 'POST', body: Buffer.from('png'), headers: { 'content-type': 'image/png' },
  });
  assert.equal(response.status, 501);
  assert.equal(response.body.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
  assert.equal(response.body.errorClass, 'IMPLEMENTATION_INVARIANT_VIOLATED');
  assert.equal(calls.at(-1).op, 'diagnostic');
  assert.equal(calls.at(-1).payload.event, 'image-server-error');
  assert.equal(calls.at(-1).payload.details.status, 501);
});

test('terminal image draft maps unavailable ownership to retryable 503 with Retry-After', async () => {
  api.setTerminalDraftRunner(async () => {
    const error = new Error('Session ownership is temporarily unavailable');
    error.code = 'CTM_OWNERSHIP_UNAVAILABLE';
    throw error;
  });
  const response = await call('/api/sessions/s/image-drafts');
  assert.equal(response.status, 503);
  assert.equal(response.headers['Retry-After'], '2');
  assert.equal(response.body.code, 'CTM_OWNERSHIP_UNAVAILABLE');
});

test('terminal image lifecycle errors remain typed HTTP outcomes rather than server failures', async (t) => {
  for (const [code, status] of [
    ['CTM_DRAFT_PURGED', 410],
    ['CTM_DRAFT_SESSION_RETIRING', 409],
    ['CTM_DRAFT_NOT_FOUND', 404],
    ['CTM_DRAFT_REVISION_CONFLICT', 412],
    ['CTM_DRAFT_REQUEST_CANCELLED', 409],
    ['CTM_MEDIA_JOURNAL_UNAVAILABLE', 503],
    ['UNRECOGNIZED_DRAFT_FAILURE', 500],
  ]) {
    await t.test(code, async () => {
      const calls = [];
      api.setTerminalDraftRunner(async (op, payload) => {
        calls.push({ op, payload });
        if (op === 'diagnostic') return { accepted: true };
        // A declared status alone is not authority: only the known typed code may
        // select a client outcome; unknown errors must still pass through as500.
        throw Object.assign(new Error('controlled draft lifecycle failure'), { code, status: 400 });
      });
      const response = await call('/api/sessions/s/image-drafts/att-1', {
        method: 'PUT', body: Buffer.from('png'), headers: {
          'content-type': 'image/png', 'if-match': '"terminal-draft-att-1-1"',
        },
      });
      assert.equal(response.status, status);
      assert.equal(response.body.code, code);
      assert.equal(response.headers['Retry-After'], status === 503 ? '2' : undefined);
      assert.deepEqual(calls.map(item => item.op), ['apply', 'diagnostic']);
      assert.deepEqual(calls[1].payload.details, { op: 'apply', code, status });
    });
  }
});

test('terminal image failure reports once without duplicate direct logging', async () => {
  const reports = [];
  setRouteErrorSink({
    report(scope, error) {
      reports.push({ scope, error });
    },
  });
  api.setTerminalDraftRunner(async (op) => {
    if (op === 'diagnostic') return { accepted: true };
    throw Object.assign(new Error('draft persistence failed'), { code: 'SQLITE_IOERR_WRITE' });
  });
  const originalError = console.error;
  const directLogs = [];
  console.error = (...args) => directLogs.push(args);
  try {
    const response = await call('/api/sessions/s/image-drafts');
    assert.equal(response.status, 500);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].scope, 'route:GET /api/sessions/s/image-drafts');
    assert.equal(directLogs.length, 0);
  } finally {
    console.error = originalError;
  }
});

test('terminal image diagnostics accept a bounded client evidence envelope', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return { accepted: true };
  });
  const response = await call('/api/sessions/s/image-drafts/diagnostics', {
    method: 'POST',
    body: JSON.stringify({
      event: 'image-ack-timeout',
      attachmentId: 'att-1',
      details: { elapsedMs: 5001, composerKnown: true },
      metrics: Array.from({ length: 30 }, (_, index) => ({ event: 'snapshot', index })),
    }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(response.status, 202);
  assert.equal(calls[0].op, 'diagnostic');
  assert.equal(calls[0].payload.sessionId, 's');
  assert.equal(calls[0].payload.event, 'image-ack-timeout');
  assert.equal(calls[0].payload.metrics.length, 20);
});

test('terminal image content is same-origin, no-store, and nosniff', async () => {
  api.setTerminalDraftRunner(async () => ({ buffer: Buffer.from('image'), mimeType: 'image/png', etag: '"draft"' }));
  const response = await call('/api/sessions/s/image-drafts/att-1/content');
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(response.body, Buffer.from('image'));
});

// The API
// projections must carry the durable lifecycle version and the DISTINCT observed acknowledgement
// fields (providerOrdinal/providerLabel) alongside the preserved legacy ordinal, plus
// submittedInputId — without inventing observed evidence the server never received.
test('terminal image draft API exposes the lifecycle version and observed evidence fields', async () => {
  api.setTerminalDraftRunner(async (op, payload) => {
    if (op !== 'create') return { attachmentId: 'att-projection', sessionId: payload.sessionId };
    return {
      attachmentId: 'att-projection', sessionId: payload.sessionId, provider: 'codex', mode: 'token',
      ordinal: 11, providerOrdinal: 11, providerLabel: '11', stateVersion: 3, revision: 1,
      submittedInputId: 'submit-1', state: 'attached', etag: '"terminal-draft-att-projection-1"',
      previewUrl: '/api/sessions/s/image-drafts/att-projection/content?v=1',
    };
  });
  const created = await call('/api/sessions/s/image-drafts?provider=codex&request_id=paste-projection', {
    method: 'POST', body: Buffer.from('png'), headers: { 'content-type': 'image/png' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.ordinal, 11);
  assert.equal(created.body.providerOrdinal, 11);
  assert.equal(created.body.providerLabel, '11');
  assert.equal(created.body.stateVersion, 3);
  assert.equal(created.body.submittedInputId, 'submit-1');
  assert.equal('workingPath' in created.body, false);
});

// The image-draft event ordering:
// the delivery API must forward the ACTUAL scanner label it was given (it used to drop
// body.providerLabel, so the durable completion recorded generic evidence rather than the token
// the provider really echoed), and the returned mutation receipt must be the full canonical
// projection the WS publication also carries — same raw values, no internal store fields.
test('terminal image delivery forwards the actual scanner label and only a real observation', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async (op, payload) => {
    calls.push({ op, payload });
    return draftReceipt({
      attachmentId: payload.attachmentId,
      providerOrdinal: payload.providerOrdinal === undefined ? null : payload.providerOrdinal,
      providerLabel: payload.providerLabel === undefined ? '' : String(payload.providerLabel),
    });
  });

  const observed = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'attached', providerOrdinal: 11, providerLabel: '11' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(observed.status, 200);
  assert.equal(calls.at(-1).op, 'delivery-complete');
  assert.equal(calls.at(-1).payload.providerOrdinal, 11);
  assert.equal(calls.at(-1).payload.providerLabel, '11', 'the real scanner label must reach the store');

  // An unknown observation stays unknown: no label is invented, and the projection says so.
  const unknown = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'attached' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(unknown.status, 200);
  assert.equal('providerLabel' in calls.at(-1).payload, false, 'an absent observation is forwarded as absent');
  assert.equal(unknown.body.providerOrdinal, null);
  assert.equal(unknown.body.providerLabel, '');
});

test('terminal image delivery returns the complete canonical projection the publication also carries', async () => {
  api.setTerminalDraftRunner(async (op, payload) => (op === 'delivery-complete'
    ? draftReceipt({ sessionId: payload.sessionId, attachmentId: payload.attachmentId })
    : draftReceipt({ sessionId: payload.sessionId, attachmentId: payload.attachmentId, state: 'ready' })));

  const response = await call('/api/sessions/s/image-drafts/att-1/delivery', {
    method: 'POST',
    body: JSON.stringify({ attemptId: 'attempt-1', outcome: 'attached', providerOrdinal: 11, providerLabel: '11' }),
    headers: { 'content-type': 'application/json', 'if-match': '"terminal-draft-att-1-1"' },
  });
  assert.equal(response.status, 200);
  for (const field of DRAFT_SNAPSHOT_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(response.body, field), `HTTP projection must carry ${field}`);
  }
  for (const internal of ['workingPath', 'path', 'currentPath', 'currentFilename', 'currentHash']) {
    assert.equal(internal in response.body, false, `${internal} must never be returned`);
  }

  // HTTP/list restore and the WS publication are the SAME canonical raw values: the message the
  // publication owner builds from this exact receipt matches the HTTP body field for field.
  const messages = [];
  const publisher = createTerminalDraftPublisher({
    transport: ({ message }) => messages.push(message),
    now: () => 1_700_000_000_000,
  });
  const published = publisher.publish({
    sessionId: 's',
    attachmentId: 'att-1',
    kind: 'committed',
    receipt: response.body,
    hint: null,
  });
  assert.equal(published.published, true);
  const message = messages[0];
  assert.equal(message.type, 'terminal-image-draft-state');
  assert.equal(message.id, 's');
  for (const field of DRAFT_SNAPSHOT_FIELDS) {
    assert.deepEqual(message[field], response.body[field], `${field} must be identical over HTTP and WS`);
  }
  assert.equal(message.stateVersion, 2);
  assert.equal(message.providerLabel, '11');
  assert.equal(message.providerOrdinal, 11);
  // The wire message is the envelope plus EXACTLY the allowlisted snapshot fields — nothing else
  // (no internal store field, no local-only patch key) can ride along.
  const envelope = new Set(['type', 'id', 'hint', 'waitReason', 'providerWriteObserved', 'timestamp']);
  assert.deepEqual(
    Object.keys(message).filter((key) => !envelope.has(key)).sort(),
    [...DRAFT_SNAPSHOT_FIELDS].sort(),
  );
});

// --- the real host-ack write-proof boundary ---------------------------------------
//
// `_writeLifecyclePty` only reports whether a frame was POSTED (HostedPtyAdapter.write queues it on the
// host channel); the byte-write fact arrives later as that inputSeq's 'input-ack' frame from the real
// host worker. These controls run the REAL worker, the REAL manager frame funnel and the REAL tracker/
// publisher, so "proof" here is the production semantics rather than a house-styled stub.

const IMAGE_PASTE_PAYLOAD = '\u001b[200~/tmp/ctm-draft-a1-r1.png\u001b[201~';

function forkHostWorker(dataDir) {
  return fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: { ...process.env, CTM_PROCESS_ROLE: 'ctm-session-host-pool', CTM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

// A real host worker + its real frame stream. Waiting is condition-based through the sanctioned
// tools/wait-for.js poller (never a literal sleep), so the controls stay deterministic.
function spawnRealHostSession(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-ack-'));
  const child = forkHostWorker(dataDir);
  const frames = [];
  child.on('message', (msg) => frames.push(msg));
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  const sessionId = crypto.randomUUID();
  return { child, frames, sessionId };
}

// The manager's own frame funnel (real production function) — the same object graph server.js wires
// `onInputAck: (sessionId, ack) => _onHostInputAck(sessions.get(sessionId), ack)` through.
// The adapter that owns the route is created FIRST, so the outbound frame carries ITS
// builder-minted epoch, the REAL host echoes that exact epoch, and the ack it really produced is
// then forwarded UNMUTATED through the same bound origin -- never stamped by the test.
function makeBoundAckOrigin(sessionId) {
  const manager = Object.create(SessionHostManager.prototype);
  const origin = { sessionId, closed: false, ptyClosed: false };
  manager.hosts = new Map([[sessionId, origin]]);
  return { manager, origin };
}

function forwardAckThroughRealManager(manager, sessionId, origin, frame) {
  const forwarded = [];
  manager._onInputAck = (id, ack, source) => forwarded.push({ id, ack, source });
  SessionHostManager.prototype._handleInputAckFrame.call(manager, sessionId, frame, origin);
  return forwarded;
}

// --- REAL server-boundary controls ----------------------------------------------
//
// These slice the ACTUAL server.js function bodies (the same extraction pattern
// tests/session-input-server-wiring.test.js uses for _writeInputWithEchoTracking) and execute them with
// injected deps, so the ordering rules under test are the production ones rather than a re-wiring done
// by the test.
const SERVER_SOURCE = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  // Shard S13: _runTerminalDraftOperation + its two private helpers (_runLegacyTerminalDraftDbAction,
  // _publishCommittedDraft) moved VERBATIM out of server.js into lib/terminal-draft-operation.js, so
  // their bodies read server.js bindings as `_deps.<name>`; append the module with that seam prefix
  // stripped. Every assertion below is unchanged.
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-draft-operation.js'), 'utf8')
    .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\//g, "require('./lib/") /* shard S13: moved terminal draft-operation cluster */;

function serverBodyBetween(startNeedle) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const name = startNeedle.match(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/)?.[1];
  assert.ok(name, 'the requested source must name a function');
  return extractFunctionSource(SERVER_SOURCE, name).text;
}

function loadOnHostInputAck(deps) {
  const src = serverBodyBetween('function _onHostInputAck(session, ack) {', '\nfunction _recordInputEchoFromFrame(');
  const names = ['_imageWriteProofs', '_publishImageWriteProof', 'recordSessionDiagnostic',
    '_noteInputEchoSequence', '_noteTypingInteraction', '_sendWsJsonBounded', 'Date', 'imageDraftAttemptDelivery'];
  return new Function(...names, `${src}\n; return _onHostInputAck;`)(...names.map((name) => deps[name]));
}


// The REAL ack funnel, sliced from server.js, with the write-proof tracker as the only real dependency
// that matters here: keystroke seqs must stay in the echo domain, image seqs must never touch it.
test('the real ack funnel keeps keystroke echo identity and the image proof domain apart', () => {
  const tracker = createTerminalDraftWriteProofTracker({ now: () => 5_000 });
  const echoNotes = [];
  const proofCalls = [];
  const onHostInputAck = loadOnHostInputAck({
    _imageWriteProofs: tracker,
    _publishImageWriteProof: (proof) => { proofCalls.push(proof); return Promise.resolve(); },
    recordSessionDiagnostic: () => {},
    _noteInputEchoSequence: (session, inputSeq) => echoNotes.push(inputSeq),
    _noteTypingInteraction: () => {},
    _sendWsJsonBounded: () => {},
    Date,
  });
  const pty = { write: () => true };
  const session = { id: 's-ack', ptyProcess: pty, clients: [], _pendingTypingWriteSeqs: new Set([7]) };

  // A keystroke (its own _inputEchoSequence counter) still feeds the echo barrier…
  onHostInputAck(session, { inputSeq: 7, bytes: 1, outcome: 'written' }, pty);
  assert.deepEqual(echoNotes, [7]);
  assert.equal(tracker.inFlightCount(), 0, 'a keystroke ack can never resolve an image write proof');

  // …while an image-domain seq at the SAME session is resolved as proof and never enters the echo map.
  const imageSeq = 8;
  tracker.notePosted({ session, inputSeq: imageSeq, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1' });
  onHostInputAck(session, { inputSeq: imageSeq, bytes: 64, outcome: 'written' }, pty);
  assert.deepEqual(echoNotes, [7], 'an image paste ack must not move the keystroke echo watermark');
  assert.equal(proofCalls.length, 1, 'the image ack resolves exactly one proof');
  assert.equal(proofCalls[0].attachmentId, 'att-1');
  assert.equal(proofCalls[0].attemptId, 'attempt-1');

  // A COLLIDING numeric seq can never arrive from the keystroke domain, so a keystroke ack carrying an
  // image-paste length (or an image ack carrying a keystroke length) grants nothing.
  tracker.notePosted({ session, inputSeq: imageSeq + 1, bytes: 64, attachmentId: 'att-2', attemptId: 'attempt-2' });
  onHostInputAck(session, { inputSeq: imageSeq + 1, bytes: 1, outcome: 'written' });
  assert.equal(proofCalls.length, 1, 'a length mismatch is not this frame\'s write');

  // A failed ack never produces a proof call either.
  tracker.notePosted({ session, inputSeq: imageSeq + 2, bytes: 64, attachmentId: 'att-3', attemptId: 'attempt-3' });
  onHostInputAck(session, { inputSeq: imageSeq + 2, bytes: 64, outcome: 'failed' });
  assert.equal(proofCalls.length, 1);
});

test('a frame that was never posted fails the attempt instead of concluding delivery', async () => {
  const ops = [];
  const writeProofs = createTerminalDraftWriteProofTracker({ now: () => 1_000 });
  const deliver = loadDeliverImageDraftAttempt({
    _ownerRecovery: { assertAdmission: () => {} },
    sessions: new Map([['s-post', { id: 's-post', ptyProcess: { write: () => false }, _restoreDeferred: false }]]),
    _runTerminalDraftOperation: async (op, payload) => {
      ops.push({ op, payload: payload || {} });
      if (op === 'internal') {
        return {
          attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: 'ready', revision: 1,
          mode: 'path', workingPath: '/tmp/ctm-draft-att-1-r1.png', deliveryAttemptId: '',
        };
      }
      return { attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: payload.state || 'failed', revision: 1, deliveryAttemptId: payload.attemptId || '' };
    },
    providerPathReferenceText: (workingPath) => `"${workingPath}"`,
    providerPathPastePayload: (workingPath) => `\u001b[200~${workingPath}\u001b[201~`,
    restoreRuntime: { restoreStartingActive: () => false },
    recordSessionDiagnostic: () => {},
    _attachmentTimeline: { onDeliveryBegin: () => {} },
    _awaitRawInputSettle: async () => ({ rawInputGapMs: null, settleWaitMs: 0 }),
    _writeLifecyclePty: () => ({ posted: false, inputSeq: 1, dispatchDisposition: 'preflight-refused' }),
    _markMeaningfulActivity: () => {},
    _scheduleDeferredRestoreStart: () => {},
    Buffer,
    _imageWriteProofs: writeProofs,
    _sessionHostOwnsLivePty: () => true,
    _imageDeliveryAckWindowMs: () => 50,
    _imageWriteFailureReason: (error) => String((error && error.code) || 'Provider delivery could not be started'),
    Date,
  });

  // The stubbed funnel explicitly reports preflight-refused; an opaque writer returning false
  // alone would be uncertain, not proof that the frame never left this process.
  await assert.rejects(
    () => deliver('s-post', 'att-1', 'attempt-1', { expectedRevision: 1 }),
    (error) => error.code === 'pty_write_not_posted',
  );
  const failure = ops.find((entry) => entry.op === 'state');
  assert.ok(failure, 'the existing failure transition ran');
  assert.equal(failure.payload.state, 'failed');
  assert.equal(failure.payload.reason, 'pty_write_not_posted');
  assert.equal(ops.some((entry) => entry.op === 'state' && entry.payload.state === 'attached'), false,
    'a false POST must never produce an attached conclusion');
  assert.equal(writeProofs.inFlightCount(), 0, 'nothing was registered for a frame that was never posted');
});

for (const disposition of [undefined, 'dispatch-uncertain', 'dispatch-asserted']) {
  test('false image post with ' + String(disposition) + ' observation is not zero-effect proof', async () => {
    const ops = [];
    const writeProofs = createTerminalDraftWriteProofTracker({ now: () => 1000 });
    const reasonSource = serverBodyBetween('function _imageWriteFailureReason(error) {');
    const actualReason = new Function(reasonSource + '\nreturn _imageWriteFailureReason;')();
    const deliver = loadDeliverImageDraftAttempt({
      _ownerRecovery: { assertAdmission() {} },
      sessions: new Map([['uncertain-image-session', { id: 'uncertain-image-session', ptyProcess: {} }]]),
      _runTerminalDraftOperation: async (op, payload) => {
        ops.push({ op, payload });
        if (op === 'internal') return { attachmentId: payload.attachmentId, sessionId: payload.sessionId,
          state: 'ready', revision: 1, mode: 'path', workingPath: '/synthetic/owned-image.png', deliveryAttemptId: '' };
        return { attachmentId: payload.attachmentId, state: payload.state, revision: 1 };
      },
      providerPathReferenceText: value => JSON.stringify(value),
      providerPathPastePayload: value => value,
      restoreRuntime: { restoreStartingActive: () => false },
      recordSessionDiagnostic() {},
      _attachmentTimeline: { onDeliveryBegin() {} },
      _awaitRawInputSettle: async () => ({ rawInputGapMs: null, settleWaitMs: 0 }),
      _writeLifecyclePty: () => ({ posted: false, inputSeq: 1,
        ...(disposition === undefined ? {} : { dispatchDisposition: disposition }) }),
      _markMeaningfulActivity() {}, _scheduleDeferredRestoreStart() {}, Buffer,
      _imageWriteProofs: writeProofs, _sessionHostOwnsLivePty: () => true,
      _imageDeliveryAckWindowMs: () => 8000, _imageWriteFailureReason: actualReason, Date,
    });
    await assert.rejects(deliver('uncertain-image-session', 'uncertain-attachment', 'uncertain-attempt'),
      error => error.code === 'pty_dispatch_uncertain');
    const failed = ops.find(entry => entry.op === 'state');
    assert.equal(failed.payload.state, 'failed', 'the existing failure transition is retained');
    assert.equal(failed.payload.reason, 'pty_dispatch_uncertain', 'the real formatter retains uncertainty');
    assert.equal(ops.some(entry => entry.op === 'state' && entry.payload.state === 'attached'), false);
    assert.equal(writeProofs.inFlightCount(), 0, 'uncertainty is never native write proof');
  });
}

test('a hosted path paste reaches attached only on the real written ack, and fails on a failed one', async () => {
  const run = async (outcome) => {
    const ops = [];
    const writeProofs = createTerminalDraftWriteProofTracker({ now: () => 1_000 });
    // The real allocator lives in _writeLifecyclePty (unit-pinned in
    // tests/session-input-server-wiring.test.js); this slice stands in for it and CAPTURES the frame it
    // was handed, so the ack below reports the bytes that were really written instead of a re-derivation.
    let posted = null;
    let writtenBytes = null;
    const session = { id: 's-path', ptyProcess: { write: () => true }, _restoreDeferred: false };
    const deliver = loadDeliverImageDraftAttempt({
      _ownerRecovery: { assertAdmission: () => {} },
      sessions: new Map([['s-path', session]]),
      _runTerminalDraftOperation: async (op, payload) => {
        ops.push({ op, payload: payload || {} });
        if (op === 'internal') {
          return {
            attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: 'ready', revision: 1,
            mode: 'path', workingPath: '/tmp/ctm-draft-att-1-r1.png', deliveryAttemptId: '',
          };
        }
        return { attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: payload.state || outcome, revision: 1, deliveryAttemptId: payload.attemptId || '' };
      },
      providerPathReferenceText: (workingPath) => `"${workingPath}"`,
      providerPathPastePayload: (workingPath) => `\u001b[200~${workingPath}\u001b[201~`,
      restoreRuntime: { restoreStartingActive: () => false },
      recordSessionDiagnostic: () => {},
      _attachmentTimeline: { onDeliveryBegin: () => {} },
      _awaitRawInputSettle: async () => ({ rawInputGapMs: null, settleWaitMs: 0 }),
      _writeLifecyclePty: (target, data) => {
        posted = Number(target._lifecycleInputSeq || 0) + 1;
        target._lifecycleInputSeq = posted;
        writtenBytes = Buffer.byteLength(String(data), 'utf8');
        return { posted: true, inputSeq: posted };
      },
      _markMeaningfulActivity: () => {},
      _scheduleDeferredRestoreStart: () => {},
      Buffer,
      _imageWriteProofs: writeProofs,
      _sessionHostOwnsLivePty: () => true,
      // A generous window: this control never relies on it firing (the ack is a held signal), so no
      // wall-clock budget is asserted anywhere here.
      _imageDeliveryAckWindowMs: () => 60_000,
      _imageWriteFailureReason: (error) => String((error && error.code) || 'Provider delivery could not be started'),
      Date,
    });

    // Explicit registration signal: wait until the delivery path has armed its waiter (the tracker holds
    // the correlation), then answer with the host's own frame length for that exact seq. Both orderings —
    // ack settled before the await, and ack settling the pending await — are therefore exercised without
    // any real deadline.
    const pending = deliver('s-path', 'att-1', 'attempt-1', { expectedRevision: 1 });
    await waitFor(() => writeProofs.inFlightCount('s-path') === 1, { label: 'path write correlation registered' });
    writeProofs.noteAck({ session, inputSeq: posted, outcome, bytes: writtenBytes });
    return { ops, pending, session };
  };

  const written = await run('written');
  await written.pending;
  assert.ok(written.ops.some((entry) => entry.op === 'state' && entry.payload.state === 'attached'),
    'a written ack commits the attached conclusion');
  assert.equal(written.ops.some((entry) => entry.op === 'state' && entry.payload.state === 'failed'), false);

  const failed = await run('failed');
  await assert.rejects(() => failed.pending, (error) => String(error.code).startsWith('pty_write_ack_'));
  assert.ok(failed.ops.some((entry) => entry.op === 'state' && entry.payload.state === 'failed'),
    'a failed ack takes the existing failure transition');
  assert.equal(failed.ops.some((entry) => entry.op === 'state' && entry.payload.state === 'attached'), false,
    'a failed ack must never produce an attached conclusion');
});

test('a non-hosted PTY keeps the documented legacy lane (attaches without a proof claim)', async () => {
  const ops = [];
  const writeProofs = createTerminalDraftWriteProofTracker({ now: () => 1_000 });
  const session = { id: 's-legacy', ptyProcess: { write: () => true }, _restoreDeferred: false };
  const deliver = loadDeliverImageDraftAttempt({
    _ownerRecovery: { assertAdmission: () => {} },
    sessions: new Map([['s-legacy', session]]),
    _runTerminalDraftOperation: async (op, payload) => {
      ops.push({ op, payload: payload || {} });
      if (op === 'internal') {
        return {
          attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: 'ready', revision: 1,
          mode: 'path', workingPath: '/tmp/ctm-draft-att-1-r1.png', deliveryAttemptId: '',
        };
      }
      return { attachmentId: payload.attachmentId, sessionId: payload.sessionId, state: payload.state || 'attached', revision: 1, deliveryAttemptId: '' };
    },
    providerPathReferenceText: (workingPath) => `"${workingPath}"`,
    providerPathPastePayload: (workingPath) => `\u001b[200~${workingPath}\u001b[201~`,
    restoreRuntime: { restoreStartingActive: () => false },
    recordSessionDiagnostic: () => {},
    _attachmentTimeline: { onDeliveryBegin: () => {} },
    _awaitRawInputSettle: async () => ({ rawInputGapMs: null, settleWaitMs: 0 }),
    _writeLifecyclePty: (target) => {
      const seq = Number(target._lifecycleInputSeq || 0) + 1;
      target._lifecycleInputSeq = seq;
      return { posted: true, inputSeq: seq };
    },
    _markMeaningfulActivity: () => {},
    _scheduleDeferredRestoreStart: () => {},
    Buffer,
    _imageWriteProofs: writeProofs,
    // Not host-owned: no ack channel exists at all.
    _sessionHostOwnsLivePty: () => false,
    _imageDeliveryAckWindowMs: () => 50,
    _imageWriteFailureReason: () => 'Provider delivery could not be started',
    Date,
  });

  const result = await deliver('s-legacy', 'att-1', 'attempt-1', { expectedRevision: 1 });
  assert.equal(result.state, 'attached', 'the legacy lane still completes (no indefinite input freeze)');
  assert.ok(ops.some((entry) => entry.op === 'state' && entry.payload.state === 'attached'));
  // …and it claims no proof: the correlation is registered but never resolved by an ack that cannot come.
  assert.equal(writeProofs.inFlightCount('s-legacy'), 1);
});

// The REAL proof-publication continuation, sliced from server.js: the proof carries the LIFETIME that
// posted the frame, and both identity checks (before and after the store read) must hold.
function loadPublishImageWriteProof(deps) {
  const src = serverBodyBetween(
    'async function _publishImageWriteProof(proof) {',
    '\nfunction _draftRowAdmits(',
  );
  // Shard S13 moved _runTerminalDraftOperation VERBATIM out of server.js into
  // lib/terminal-draft-operation.js, so this unmoved body reaches it through the module seam
  // (terminalDraftOperation._runTerminalDraftOperation). The sandbox therefore needs that object
  // holding the same fake the call site already supplies; every assertion is unchanged.
  const names = ['_draftPublication', '_imageWriteProofs', 'sessions', 'terminalDraftOperation',
    'imageWriteProofHint', 'recordSessionDiagnostic'];
  const values = names.map((name) => (name === 'terminalDraftOperation'
    ? { _runTerminalDraftOperation: deps._runTerminalDraftOperation } : deps[name]));
  return new Function(...names, `${src}\n; return _publishImageWriteProof;`)(...values);
}

test('a proof whose session/PTY lifetime was replaced during the row read is never published', async () => {
  const published = [];
  const pty = { write: () => true };
  const session = { id: 's-rep', ptyProcess: pty };
  const sessions = new Map([['s-rep', session]]);
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  const publishImageWriteProof = loadPublishImageWriteProof({
    _draftPublication: { publish: (request) => { published.push(request); return { published: true }; } },
    _imageWriteProofs: createTerminalDraftWriteProofTracker({ now: () => 1_000 }),
    sessions,
    _runTerminalDraftOperation: async () => {
      await readGate;                       // the row read is held open across the replacement
      return draftReceipt({
        sessionId: 's-rep', attachmentId: 'att-1', state: 'delivery_pending', deliveryAttemptId: 'attempt-1',
      });
    },
    imageWriteProofHint,
    recordSessionDiagnostic: () => {},
  });
  const proof = { sessionId: 's-rep', attachmentId: 'att-1', attemptId: 'attempt-1', session, pty };

  // (1) the PTY is replaced while the read is in flight: the delayed proof must not be published.
  const held = publishImageWriteProof(proof);
  session.ptyProcess = { write: () => true };
  releaseRead();
  await held;
  assert.equal(published.length, 0, 'a proof from a replaced PTY incarnation cannot be published');
  session.ptyProcess = pty;

  // (2) the session object itself is replaced (destroy + same-id recreate): same refusal.
  const heldAgain = publishImageWriteProof(proof);
  sessions.set('s-rep', { id: 's-rep', ptyProcess: pty });
  await heldAgain;
  assert.equal(published.length, 0, 'a proof from a replaced session object cannot be published');
});

test('admission: the legacy lane asks the DB row (not the receipt) and refuses a moved-on attempt', () => {
  // The store-lane fence and the legacy-lane fence share this comparison, so a stale receipt with the
  // same id can never first-announce an older state after the owner moved on.
  const snapshot = { stateVersion: 4, deliveryAttemptId: 'attempt-1' };
  const admits = (row, wanted = snapshot) => {
    if (!row) return false;
    if (String(row.sessionId || '') !== 's-1') return false;
    if (Number(row.stateVersion || 0) < wanted.stateVersion) return false;
    if (wanted.deliveryAttemptId && String(row.deliveryAttemptId || '') !== wanted.deliveryAttemptId) return false;
    return true;
  };
  assert.equal(admits(draftReceipt({ sessionId: 's-1', attachmentId: 'att-1', stateVersion: 4, deliveryAttemptId: 'attempt-1' })), true);
  assert.equal(admits(null), false, 'a purged/retired row is not admitted');
  assert.equal(admits(draftReceipt({ sessionId: 's-1', attachmentId: 'att-1', stateVersion: 4, deliveryAttemptId: 'attempt-2' })), false,
    'a newer attempt owns the row now');
  assert.equal(admits(draftReceipt({ sessionId: 's-1', attachmentId: 'att-1', stateVersion: 2, deliveryAttemptId: 'attempt-1' })), false,
    'an older lifecycle version cannot be announced after the owner moved on');
});

test('a real host written-ack (and only that) resolves an image paste write proof', async (t) => {
  const { child, frames, sessionId } = spawnRealHostSession(t);
  await waitFor(() => frames.some((msg) => msg?.type === 'ready'), { label: 'host worker ready' });
  child.send({ type: 'start', sessionId, cmd: 'cat', args: [], cwd: process.cwd(), env: process.env, cols: 80, rows: 24 });
  await waitFor(() => frames.some((msg) => msg?.type === 'started' && msg.sessionId === sessionId), { label: 'host session started' });

  // The pending publication happens on its own, BEFORE any ack exists, and claims no proof.
  const harness = makePublisherHarness();
  const row = draftReceipt({
    attachmentId: 'att-1', sessionId, state: 'delivery_pending', deliveryAttemptId: 'attempt-1', stateVersion: 4,
  });
  harness.publish({ sessionId, attachmentId: 'att-1', kind: 'committed', receipt: row, hint: null });
  assert.equal(harness.messages.length, 1);
  assert.equal('providerWriteObserved' in harness.messages.at(-1), false, 'a posted frame is not a write');

  // The REAL host produces the ack for this inputSeq.
  const tracker = createTerminalDraftWriteProofTracker({ now: () => 1_700_000_000_000 });
  const pty = { write: () => true };
  const session = { id: sessionId, ptyProcess: pty };
  const inputSeq = 4242;
  const ackOrigin = makeBoundAckOrigin(sessionId);
  const outbound = createOwnedInputFrame(ackOrigin.origin, IMAGE_PASTE_PAYLOAD, inputSeq);
  child.send({ type: 'input', sessionId, data: outbound.data, inputSeq, inputEpoch: outbound.inputEpoch });
  const ackPredicate = (msg) => msg?.type === 'input-ack' && msg.sessionId === sessionId && msg.inputSeq === inputSeq;
  await waitFor(() => frames.some(ackPredicate), { label: 'host input ack' });
  const frame = frames.find(ackPredicate);
  assert.equal(frame.outcome, 'written');
  assert.equal(frame.bytes, Buffer.byteLength(IMAGE_PASTE_PAYLOAD, 'utf8'));
  assert.equal(frame.inputEpoch, outbound.inputEpoch, 'the real host echoes the exact epoch of the frame it was sent');

  // Held ack: the post is correlated, but nothing is resolved and nothing is published.
  tracker.notePosted({ session, inputSeq, attachmentId: 'att-1', attemptId: 'attempt-1' });
  assert.equal(tracker.inFlightCount(sessionId), 1);
  assert.equal(harness.messages.length, 1, 'a held ack publishes nothing');

  const forwarded = forwardAckThroughRealManager(ackOrigin.manager, sessionId, ackOrigin.origin, frame);
  assert.equal(forwarded.length, 1, 'the manager forwards exactly one ack per frame');
  assert.equal(forwarded[0].id, sessionId);
  assert.equal(forwarded[0].ack.inputSeq, inputSeq);
  assert.equal(forwarded[0].ack.outcome, 'written');

  const resolved = tracker.noteAck({ session, inputSeq: forwarded[0].ack.inputSeq, outcome: forwarded[0].ack.outcome });
  assert.equal(resolved.reason, 'written');
  assert.equal(tracker.inFlightCount(sessionId), 0, 'the ack consumes its one in-flight entry');
  const publication = imageWriteProofHint(resolved.proof, row);
  assert.deepEqual(publication, {
    sessionId, attachmentId: 'att-1', kind: 'hint', hint: { providerWriteObserved: true },
  });
  harness.publish({ ...publication, receipt: row });
  const proofMessage = harness.messages.at(-1);
  assert.equal(proofMessage.state, 'delivery_pending');
  assert.equal(proofMessage.deliveryAttemptId, 'attempt-1');
  assert.equal(proofMessage.stateVersion, 4);
  assert.equal(proofMessage.hint.providerWriteObserved, true);
  assert.equal(proofMessage.hint.hintSequence, 1);
});

test('failed ack, replaced PTY, replaced session, length mismatch and unknown seq all grant nothing', () => {
  const tracker = createTerminalDraftWriteProofTracker({ now: () => 1_000, maxInFlightPerSession: 2 });
  const pty = { write: () => true };
  const session = { id: 's1', ptyProcess: pty };

  // (1) failed ack: the host reported the write did not land.
  tracker.notePosted({ session, inputSeq: 11, bytes: 30, attachmentId: 'att-1', attemptId: 'attempt-1' });
  assert.deepEqual(tracker.noteAck({ session, inputSeq: 11, outcome: 'failed' }), { matched: true, reason: 'failed' });

  // (2) replaced PTY incarnation (restart / re-spawn): the old correlation can never prove the new one.
  tracker.notePosted({ session, inputSeq: 12, bytes: 30, attachmentId: 'att-1', attemptId: 'attempt-1' });
  session.ptyProcess = { write: () => true }; // same session object, NEW PTY incarnation
  assert.equal(tracker.noteAck({ session, inputSeq: 12, outcome: 'written' }).reason, 'pty-incarnation-changed');
  session.ptyProcess = pty;

  // (3) replaced session object for the same id.
  tracker.notePosted({ session, inputSeq: 13, bytes: 30, attachmentId: 'att-1', attemptId: 'attempt-1' });
  assert.equal(tracker.noteAck({ session: { id: 's1', ptyProcess: pty }, inputSeq: 13, outcome: 'written' }).reason, 'session-replaced');

  // (4) a numeric seq match whose byte length is not this frame's: a keystroke-length ack can never
  //     stand in for an image paste even inside one numeric domain.
  tracker.notePosted({ session, inputSeq: 14, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1' });
  assert.equal(tracker.noteAck({ session, inputSeq: 14, outcome: 'written', bytes: 1 }).reason, 'length-mismatch');

  // (4b) no TTL: an admitted attempt is never silently expired into a denial — it stays resolvable
  //      until its own ack or an explicit release (the owned-lifetime boundary).
  const late = tracker.notePosted({ session, inputSeq: 15, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1' });
  assert.ok(late, 'a post is registered regardless of elapsed wall time');
  assert.equal(tracker.noteAck({ session, inputSeq: 15, outcome: 'written', bytes: 64 }).reason, 'written');

  // (5) unknown/never-posted seq allocates nothing and resolves to nothing.
  assert.deepEqual(tracker.noteAck({ session, inputSeq: 99, outcome: 'written' }), { matched: false, reason: 'unknown-seq' });
  assert.equal(tracker.inFlightCount(), 0);

  // (6) bounded: a burst of posts keeps at most maxInFlightPerSession entries, and teardown clears them.
  for (let seq = 100; seq < 110; seq += 1) {
    tracker.notePosted({ session, inputSeq: seq, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1' });
  }
  assert.equal(tracker.inFlightCount('s1'), 2);
  tracker.releaseSessionObject(session);
  assert.equal(tracker.inFlightCount(), 0);

  // (7) an ack that RACES its receipt: a written ack that lands before the delivery path awaits it is
  //     retained and resolved immediately (never lost, never re-resolved).
  const raceTracker = createTerminalDraftWriteProofTracker({ now: () => 1_000 });
  raceTracker.notePosted({ session, inputSeq: 21, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1', awaitAck: true });
  raceTracker.noteAck({ session, inputSeq: 21, outcome: 'written', bytes: 64 });
  // The proof is already settled, so waitForAck resolves before arming anything: no caller
  // deadline is needed (the production default bounds a genuinely unanswered ack).
  return raceTracker.waitForAck({ session, inputSeq: 21 }).then((result) => {
    assert.equal(result.ok, true, 'an ack that arrived before the wait is not lost');
    assert.equal(result.reason, 'written');
    assert.equal(raceTracker.inFlightCount(), 0);
  });
});

test('a resolved proof is refused when the store row moved on (new attempt, terminal state, or gone)', () => {
  const proof = { sessionId: 's1', attachmentId: 'att-1', attemptId: 'attempt-1' };
  // Still the owning attempt, still usable: publishable.
  assert.ok(imageWriteProofHint(proof, draftReceipt({ sessionId: 's1', attachmentId: 'att-1', state: 'delivery_pending', deliveryAttemptId: 'attempt-1' })));
  assert.ok(imageWriteProofHint(proof, draftReceipt({ sessionId: 's1', attachmentId: 'att-1', state: 'unconfirmed', deliveryAttemptId: 'attempt-1' })));
  // A retry/new attempt owns the row now — the old proof must not decorate it.
  assert.equal(imageWriteProofHint(proof, draftReceipt({ sessionId: 's1', attachmentId: 'att-1', state: 'delivery_pending', deliveryAttemptId: 'attempt-2' })), null);
  // Terminal states never take proof.
  for (const state of ['attached', 'failed', 'ready', 'orphaned', 'frozen', 'submitted']) {
    assert.equal(
      imageWriteProofHint(proof, draftReceipt({ sessionId: 's1', attachmentId: 'att-1', state, deliveryAttemptId: 'attempt-1' })),
      null,
      `${state} must never accept write proof`,
    );
  }
  // Identity/session mismatch or a gone row.
  assert.equal(imageWriteProofHint(proof, draftReceipt({ sessionId: 's1', attachmentId: 'att-2', state: 'delivery_pending', deliveryAttemptId: 'attempt-1' })), null);
  assert.equal(imageWriteProofHint(proof, draftReceipt({ sessionId: 's2', attachmentId: 'att-1', state: 'delivery_pending', deliveryAttemptId: 'attempt-1' })), null);
  assert.equal(imageWriteProofHint(proof, null), null);
});


test('publication admission rejects a captured receipt after the authoritative owner advances', () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const admits = new Function('return (' + extractFunctionSource(SERVER_SOURCE, '_draftRowAdmits').text + ');')();
  const row = draftReceipt({ stateVersion: 5, state: 'attached', deliveryAttemptId: 'attempt-1' });
  const request = { sessionId: row.sessionId, attachmentId: row.attachmentId,
    snapshot: draftReceipt({ stateVersion: 4, state: 'delivery_pending', deliveryAttemptId: 'attempt-1' }) };
  assert.equal(admits(row, request), false, 'same attempt cannot first-publish an older lifecycle version');
  assert.equal(admits(row, { ...request, snapshot: row }), true);
  assert.equal(admits(row, { ...request, snapshot: { ...row, stateVersion: 6 } }), false);
});


test('image write proof requires the actual ACK source even when session and sequence were reused', () => {
  const tracker = createTerminalDraftWriteProofTracker();
  const currentPty = {};
  const oldPty = {};
  const session = { id: 's-origin', ptyProcess: currentPty, clients: [] };
  const proofs = [];
  const acknowledge = loadOnHostInputAck({ _imageWriteProofs: tracker,
    _publishImageWriteProof: async proof => { proofs.push(proof); }, recordSessionDiagnostic() {},
    _noteInputEchoSequence() {}, _noteTypingInteraction() {}, _sendWsJsonBounded() {}, Date });
  tracker.notePosted({ session, inputSeq: 1, bytes: 64, attachmentId: 'att-1', attemptId: 'new-attempt' });
  const frame = { inputSeq: 1, bytes: 64, outcome: 'written' };
  acknowledge(session, frame, oldPty);
  acknowledge(session, frame);
  assert.equal(proofs.length, 0);
  assert.equal(tracker.inFlightCount(), 1);
  acknowledge(session, frame, currentPty);
  assert.equal(proofs.length, 1);
  assert.equal(tracker.inFlightCount(), 0);
});


test('an unconfirmed store completion retains the owned late-write correlation until a terminal outcome', async () => {
  const tracker = createTerminalDraftWriteProofTracker();
  const session = { id: 's1', ptyProcess: {} };
  tracker.notePosted({ session, inputSeq: 1, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1' });
  const store = { isSessionRetiring: () => false,
    completeDraftDelivery: async payload => draftReceipt({ state: payload.outcome }) };
  const deps = { MUTATING_DRAFT_OPS: new Set(['delivery-complete']), _mediaStore: store,
    _mediaWriteBehindEnabled: true, _prepareMediaStore: async () => store,
    sanitizeTerminalImageDiagnostic: value => value, recordSessionDiagnostic() {},
    _attachmentTimeline: { onTerminal() {} }, _publishCommittedDraft: async () => {}, _imageWriteProofs: tracker };
  const run = new Function(...Object.keys(deps), serverBodyBetween('async function _runTerminalDraftOperation(op, payload) {')
    + '\nreturn _runTerminalDraftOperation;')(...Object.values(deps));
  const payload = { sessionId: 's1', attachmentId: 'att-1', attemptId: 'attempt-1' };
  await run('delivery-complete', { ...payload, outcome: 'unconfirmed' });
  assert.equal(tracker.inFlightCount(), 1, 'unconfirmed still owns its attempt and may receive a late real-write ACK');
  await run('delivery-complete', { ...payload, outcome: 'attached' });
  assert.equal(tracker.inFlightCount(), 0, 'committed attachment ends the write correlation');
});

test('a path ACK deadline releases correlation and refuses any late ACK without a real-clock assertion', async () => {
  let deadline;
  const tracker = createTerminalDraftWriteProofTracker({ setTimeoutFn: callback => { deadline = callback; return {}; } });
  const session = { id: 's1', ptyProcess: {} };
  tracker.notePosted({ session, inputSeq: 1, bytes: 64, attachmentId: 'att-1', attemptId: 'attempt-1', awaitAck: true });
  const waiting = tracker.waitForAck({ session, inputSeq: 1 });
  deadline();
  assert.equal((await waiting).reason, 'timeout');
  assert.equal(tracker.inFlightCount(), 0);
  assert.equal(tracker.noteAck({ session, inputSeq: 1, bytes: 64, outcome: 'written' }).matched, false);
});


// Controlled API/store/sender seam: the operation bridge below models a closed
// fixture with no submitted references. It is not SQL arbitration, legacy-journal
// handover or evidence of a native PTY/provider write.


for (const mode of ['path', 'token']) {
  test(`controlled ${mode}: acknowledged cancellation fences a held sender`, async () => {
    await assertCancelledSenderDoesNotDispatch(mode);
  });
}


// Actual operation funnel, worker, journal projection and reference reader.
// Owner admission and the PTY write remain synthetic; this does not exercise a provider.
const { withClonedDb: withA2ClonedDb } = require('../tests/helpers/temp-db');
const a2Db = require('../db');
const { createDbOwnerWorkerClient: createA2Worker } = require('../lib/db-owner-worker-client');
const { buildMediaStoreOptions: buildA2StoreOptions } = require('../lib/media-store-options');
const { submittedAttachmentReference: a2SubmittedReference } = require('../lib/session-image-ref-reader');
const a2Funnel = require('../lib/terminal-draft-operation');

// Actual-funnel config every A2/A4 fixture shares (publication is outside this fixture's authority; the
// real funnel uses its no-receipt branch).
function configureA2FunnelFixture({ store, imagesDir }) {
  a2Funnel.configure({
    MUTATING_DRAFT_OPS: new Set(['create', 'apply', 'state', 'purge', 'purge-if-unreferenced',
      'delivery-begin', 'delivery-complete', 'cancel-request']),
    _mediaWriteBehindEnabled: true, _mediaStore: store, _prepareMediaStore: async () => store,
    _assertTerminalDraftOwnerAsync: async () => 'synthetic-owner',
    _attachmentTimeline: { onCreated() {}, onTerminal() {} }, _imageWriteProofs: null,
    _notePurgedDraftsInMediaStore() {}, _releaseDraftPublicationOwnership() {},
    draftReceiptPublication: () => null,
    recordSessionDiagnostic() {}, sanitizeTerminalImageDiagnostic: value => value,
    submittedAttachmentReference: a2SubmittedReference,
    dbModule: { SESSION_IMAGES_DIR: imagesDir }, fs, imageDeliveryReconciler: null,
  });
}

// Shared teardown: the runner seam, the store, the owner client and every worker the client spawned.
async function closeA2FunnelFixture({ store, worker, ownedWorkers }) {
  api.setTerminalDraftRunner(null);
  try { await store?.close?.(); } finally {
    try { if (worker) await worker.close(); } finally {
      for (const owned of ownedWorkers) {
        try { await owned.terminate(); } catch { /* expected: the owned fixture worker may already have exited */ }
      }
      a2Funnel.configure({});
    }
  }
}

async function assertActualFunnelCancelsHeldSender(mode, admittedBeforeCancel = false) {
  await withA2ClonedDb(async (_handle, dataDir) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const sessionId = 'a2-actual-' + mode;
    const requestId = 'a2-actual-request';
    const imagesDir = path.join(dataDir, 'session-images');
    let worker;
    const ownedWorkers = new Set();
    let store;
    let sender;
    let writes = 0;
    try {
      const core = a2Db.getDomainDb('core');
      core.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(sessionId);
      a2Db.addStartupTask(sessionId, sessionId, 'bash', [], dataDir);
      worker = createA2Worker({ dbPath: a2Db.getDbPath(), requestTimeoutMs: 0 });
      let currentWorker = worker._worker;
      Object.defineProperty(worker, '_worker', {
        configurable: true,
        get() { return currentWorker; },
        set(value) { currentWorker = value; if (value) ownedWorkers.add(value); },
      });
      await worker.start();
      const runDbWorkerOp = (op, payload, options) => worker.request(op, payload, options);
      const registry = await runDbWorkerOp('loadMediaStoreRegistry', {});
      store = await createMediaStore({
        ...buildA2StoreOptions({ dataDir, bootId: 'a2-fixture', registry,
          assertDraftOwner: () => 'synthetic-owner', runDbWorkerOp }),
        scheduleReconcile: fn => setImmediate(fn),
      });
      configureA2FunnelFixture({ store, imagesDir });
      api.setTerminalDraftRunner(a2Funnel._runTerminalDraftOperation);
      const deliver = loadDeliverImageDraftAttempt({
        _ownerRecovery: { assertAdmission() {} },
        sessions: new Map([[sessionId, { id: sessionId, ptyProcess: {} }]]),
        _runTerminalDraftOperation: a2Funnel._runTerminalDraftOperation,
        _runCtmDbWorkerOp: runDbWorkerOp,
        providerPathReferenceText: value => JSON.stringify(value), providerPathPastePayload: value => value,
        restoreRuntime: { restoreStartingActive: () => false },
        recordSessionDiagnostic() {}, _attachmentTimeline: { onDeliveryBegin() {} },
        _awaitRawInputSettle: async () => {
          entered.resolve();
          await release.promise;
          return { rawInputGapMs: null, settleWaitMs: 0 };
        },
        _writeLifecyclePty: () => {
          writes += 1;
          return { posted: true, inputSeq: 1, dispatchDisposition: 'dispatch-asserted' };
        },
        _markMeaningfulActivity() {}, _scheduleDeferredRestoreStart() {}, Buffer,
        _imageWriteProofs: null, _sessionHostOwnsLivePty: () => false,
        _imageDeliveryAckWindowMs: () => 8000,
        _imageWriteFailureReason: error => String(error?.code || 'synthetic-failure'), Date,
      });
      const draft = await a2Funnel._runTerminalDraftOperation('create', {
        sessionId, requestId, provider: 'codex', mode,
        filename: 'paste.png', mimeType: 'image/png', buffer: CANCEL_RACE_PNG,
      });
      await waitFor(() => core.prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(draft.attachmentId),
        { label: 'the real draft create projection' });
      assert.deepEqual(await a2SubmittedReference(imagesDir, sessionId, draft.attachmentId),
        { referenced: false, reason: 'unreferenced' });
      sender = deliver(sessionId, draft.attachmentId, 'a2-actual-attempt').then(
        value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }),
      );
      await Promise.race([entered.promise,
        sender.then(() => { throw new Error('sender settled before the actual-funnel barrier'); })]);
      if (admittedBeforeCancel) {
        await store.beginDraftDelivery({ sessionId, attachmentId: draft.attachmentId,
          attemptId: 'a2-actual-attempt', expectedRevision: draft.revision, awaitProjection: true });
        const grant = await runDbWorkerOp('runDbMutation', {
          action: 'admitTerminalDraftImageDelivery', args: [sessionId, draft.attachmentId, 'a2-actual-attempt',
            { grantNonce: 'controlled-earlier-invocation', expectedRevision: draft.revision }],
        }, { priority: 'urgent', requestClass: 'user-blocking' });
        assert.equal(grant.dispatchGranted, true);
      }
      const response = await call('/api/sessions/' + sessionId + '/image-drafts?request_id=' + requestId,
        { method: 'DELETE' });
      assert.equal(response.status, 200);
      assert.equal(response.body.cancelled, true);
      assert.equal(await runDbWorkerOp('hasTerminalDraftRequestCancellation', { sessionId, requestId }), true,
        'the actual cancellation marker committed on the core handle');
      if (admittedBeforeCancel) {
        assert.equal(response.body.dispatchCancelled, false, 'an earlier dispatch grant vetoes cancellation success');
        assert.equal(response.body.purged, false);
        assert.equal(response.body.reason, 'dispatch-admitted');
        assert.ok(core.prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(draft.attachmentId),
          'a nonwithdrawn dispatch grant retains its draft');
        const retained = await store.getDraftInternal(sessionId, draft.attachmentId);
        assert.equal(fs.existsSync(retained.workingPath), true, 'cancellation retains the admitted working file');
        assert.equal(core.prepare("SELECT COUNT(*) AS n FROM media_journal_applied WHERE kind = 'terminal-draft-purge' AND attachment_id = ?")
          .get(draft.attachmentId).n, 0, 'no destructive purge may be acknowledged for an admitted dispatch');
      } else {
        assert.equal(response.body.purged, true);
        assert.equal(core.prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?').get(draft.attachmentId), undefined,
          'the actual SQL purge committed before the cancellation response');
      }
      assert.equal(writes, 0, 'the sender is held while real cancellation and purge complete');
      release.resolve();
      await sender;
      assert.equal(writes, 0, 'acknowledged real-funnel cancellation must prevent subsequent synthetic dispatch');
    } finally {
      release.resolve();
      if (sender) await sender;
      await closeA2FunnelFixture({ store, worker, ownedWorkers });
    }
  }, { dbModule: a2Db });
}

for (const mode of ['path', 'token']) {
  test(`actual-funnel ${mode}: committed cancellation fences a held sender`, async () => {
    await assertActualFunnelCancelsHeldSender(mode);
  });
}

for (const mode of ['path', 'token']) {
  test(`actual-funnel ${mode}: cancellation retains an already admitted dispatch and its files`, async () => {
    await assertActualFunnelCancelsHeldSender(mode, true);
  });
}

// Regression: request-id cancellation is READ-YOUR-WRITE — the write-behind store answers the 201 from
// MEMORY and only SCHEDULES its terminal_draft_images projection (lib/terminal-draft-request-cancellations.js
// reads that COMMITTED row). Holding the drain open across the DELETE used to answer the nightly cleanup
// acknowledgement `{ cancelled: true, dispatchCancelled: true }` while the draft survived;
// the owner now joins the pending projection and names the draft from memory if that join is missed.
async function assertCancellationReadsTheCommittedCreateRow(mode) {
  await withA2ClonedDb(async (_handle, dataDir) => {
    const sessionId = 'a4-held-drain-' + mode;
    const requestId = 'a4-held-drain-request';
    const imagesDir = path.join(dataDir, 'session-images');
    const decisionEntered = Promise.withResolvers();
    const joinEntered = Promise.withResolvers();
    let rowAtDecision;
    let drainWakeup = null;
    let worker;
    const ownedWorkers = new Set();
    let store;
    try {
      const core = a2Db.getDomainDb('core');
      core.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(sessionId);
      a2Db.addStartupTask(sessionId, sessionId, 'bash', [], dataDir);
      worker = createA2Worker({ dbPath: a2Db.getDbPath(), requestTimeoutMs: 0 });
      let currentWorker = worker._worker;
      Object.defineProperty(worker, '_worker', {
        configurable: true,
        get() { return currentWorker; },
        set(value) { currentWorker = value; if (value) ownedWorkers.add(value); },
      });
      await worker.start();
      const runDbWorkerOp = (op, payload, options) => {
        // Pin what the cancellation's committed-row read saw: this pin IS the read-your-write property.
        if (op === 'runDbMutation' && payload?.action === 'cancelTerminalDraftRequest') {
          rowAtDecision = core.prepare(`SELECT attachment_id FROM terminal_draft_images
            WHERE session_id = ? AND client_request_id = ?`).get(sessionId, requestId) || null;
          decisionEntered.resolve();
        }
        return worker.request(op, payload, options);
      };
      const registry = await runDbWorkerOp('loadMediaStoreRegistry', {});
      store = await createMediaStore({
        ...buildA2StoreOptions({ dataDir, bootId: 'a4-fixture', registry,
          assertDraftOwner: () => 'synthetic-owner', runDbWorkerOp }),
        // Hold every drain wakeup ("the 201 was answered before terminal_draft_images committed") with a
        // join ceiling above this test's own wait, so the JOIN — not its timeout fallback — is exercised.
        // `trace` observes the join-entered signal so the held drain is released causally, never on a delay.
        scheduleReconcile: fn => { drainWakeup = fn; },
        draftProjectionJoinMs: 5_000,
        trace: event => { if (event === 'draft-projection-join') joinEntered.resolve(); },
      });
      configureA2FunnelFixture({ store, imagesDir });
      api.setTerminalDraftRunner(a2Funnel._runTerminalDraftOperation);
      const draft = await a2Funnel._runTerminalDraftOperation('create', {
        sessionId, requestId, provider: 'codex', mode,
        filename: 'paste.png', mimeType: 'image/png', buffer: CANCEL_RACE_PNG,
      });
      const committedRow = () => core.prepare('SELECT 1 FROM terminal_draft_images WHERE attachment_id = ?')
        .get(draft.attachmentId);
      assert.equal(committedRow(), undefined, 'the create projection has not committed when the cancellation arrives');

      const deletion = call('/api/sessions/' + sessionId + '/image-drafts?request_id=' + requestId, { method: 'DELETE' });
      // Release the held drain on the causal signal: the cancellation reached its commit decision (old
      // behavior) or parked in the read-your-write join — never on a delay. Then pump held wakeups until
      // the deletion settles (the file's hang guard owns a genuine hang).
      await Promise.race([decisionEntered.promise, joinEntered.promise]);
      let settled = false;
      void deletion.then(() => { settled = true; }, () => { settled = true; });
      await waitFor(() => {
        const run = drainWakeup;
        drainWakeup = null;
        if (run) run();
        return settled;
      }, { label: 'held-drain cancellation settles' });
      const response = await deletion;
      assert.ok(rowAtDecision, 'the cancellation decision must read the committed create row (read-your-write)');
      assert.equal(rowAtDecision.attachment_id, draft.attachmentId);
      assert.deepEqual({ status: response.status, cancelled: response.body.cancelled,
        dispatchCancelled: response.body.dispatchCancelled, attachmentId: response.body.attachmentId,
        purged: response.body.purged },
      { status: 200, cancelled: true, dispatchCancelled: true, attachmentId: draft.attachmentId, purged: true });
      assert.equal(committedRow(), undefined, 'the purge committed on the core handle');
      assert.equal(await store.getDraftInternal(sessionId, draft.attachmentId), null, 'the purged draft is gone');
    } finally {
      await closeA2FunnelFixture({ store, worker, ownedWorkers });
    }
  }, { dbModule: a2Db });
}

test('held-drain token: a request-id cancellation reads the committed create row before it purges', async () => {
  await assertCancellationReadsTheCommittedCreateRow('token');
});


test('admitted write correlations survive attachment release and keep an older attempt acknowledgement', () => {
  const tracker = createTerminalDraftWriteProofTracker();
  const session = { id: 'retained-ack', ptyProcess: {} };
  try {
    tracker.notePosted({ session, inputSeq: 71, bytes: 4, attachmentId: 'draft', attemptId: 'old', grantNonce: 'old-nonce' });
    assert.equal(tracker.release(session.id, 'draft'), 0, 'logical completion must not erase a physical admitted attempt');
    tracker.notePosted({ session, inputSeq: 72, bytes: 4, attachmentId: 'draft', attemptId: 'new', grantNonce: 'new-nonce' });
    for (const [inputSeq, outcome, attemptId, grantNonce] of [[71, 'written', 'old', 'old-nonce'], [72, 'failed', 'new', 'new-nonce']]) {
      const ack = tracker.noteAck({ session, inputSeq, outcome, bytes: 4 });
      assert.deepEqual(ack.deliveryAck, { sessionId: session.id, attachmentId: 'draft', attemptId, grantNonce, outcome });
    }
    assert.equal(tracker.inFlightCount(), 0);
  } finally { tracker.dispose(); }
});

test('an admitted path timeout retains correlation for a later real acknowledgement', async () => {
  let fireTimeout;
  const tracker = createTerminalDraftWriteProofTracker({ setTimeoutFn: fn => { fireTimeout = fn; return { unref() {} }; } });
  const session = { id: 'late-path-ack', ptyProcess: {} };
  try {
    tracker.notePosted({ session, inputSeq: 81, bytes: 4, attachmentId: 'draft', attemptId: 'old',
      grantNonce: 'late-nonce', awaitAck: true });
    const waiting = tracker.waitForAck({ session, inputSeq: 81 });
    fireTimeout();
    assert.deepEqual(await waiting, { ok: false, reason: 'timeout' });
    assert.equal(tracker.inFlightCount(), 1, 'timeout is uncertainty, not proof of no dispatch');
    const late = tracker.noteAck({ session, inputSeq: 81, outcome: 'written', bytes: 4 });
    assert.equal(late.deliveryAck.grantNonce, 'late-nonce');
    assert.equal(tracker.inFlightCount(), 0);
  } finally { tracker.dispose(); }
});


test('matching synthetic host ACKs settle old physical ledger rows without changing the newer draft attempt', async () => {
  await withA2ClonedDb(async (_handle, dataDir) => {
    const sessionId = 'a2-durable-ack';
    const core = a2Db.getDomainDb('core');
    core.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(sessionId);
    a2Db.addStartupTask(sessionId, sessionId, 'bash', [], dataDir);
    const tracker = createTerminalDraftWriteProofTracker();
    const session = { id: sessionId, ptyProcess: {}, clients: [] };
    const pending = [];
    const realDelivery = require('../lib/image-draft-attempt-delivery');
    let store;
    try {
      realDelivery.configure({ _runCtmDbWorkerOp(op, payload) {
        assert.equal(op, 'runDbMutation');
        assert.equal(payload.action, 'recordTerminalDraftImageWriteAck');
        return a2Db.recordTerminalDraftImageWriteAck(...payload.args);
      } });
      store = await createMediaStore({ dataDir, bootId: 'durable-ack',
        projectEntry: entry => a2Db.applyMediaJournalEntry(entry), assertDraftOwner: () => 'synthetic-owner',
        scheduleReconcile: fn => setImmediate(fn) });
      const draft = await store.createDraft({ sessionId, requestId: 'request', provider: 'codex',
        filename: 'paste.png', mimeType: 'image/png', buffer: CANCEL_RACE_PNG });
      for (const [attemptId, supersedeAttemptId, inputSeq] of [['old', '', 91], ['new', 'old', 92]]) {
        await store.beginDraftDelivery({ sessionId, attachmentId: draft.attachmentId,
          attemptId, supersedeAttemptId, expectedRevision: draft.revision, awaitProjection: true });
        assert.equal((await a2Db.admitTerminalDraftImageDelivery(sessionId, draft.attachmentId, attemptId,
          { grantNonce: attemptId + '-nonce', expectedRevision: draft.revision })).dispatchGranted, true);
        tracker.notePosted({ session, inputSeq, bytes: 4, attachmentId: draft.attachmentId,
          attemptId, grantNonce: attemptId + '-nonce' });
      }
      const onAck = loadOnHostInputAck({ _imageWriteProofs: tracker,
        imageDraftAttemptDelivery: { recordDeliveryAck(ack) {
          const operation = realDelivery.recordDeliveryAck(ack); pending.push(operation); return operation;
        } },
        _publishImageWriteProof: async () => {}, recordSessionDiagnostic() {},
        _noteInputEchoSequence() {}, _noteTypingInteraction() {}, _sendWsJsonBounded() {}, Date,
      });
      onAck(session, { inputSeq: 91, outcome: 'written', bytes: 4 }, session.ptyProcess);
      onAck(session, { inputSeq: 92, outcome: 'failed', bytes: 4 }, session.ptyProcess);
      await Promise.all(pending);
      assert.deepEqual(core.prepare('SELECT attempt_id, state FROM terminal_draft_delivery_ledger ORDER BY attempt_id').all(),
        [{ attempt_id: 'new', state: 'write_failed' }, { attempt_id: 'old', state: 'write_confirmed' }]);
      assert.deepEqual(core.prepare('SELECT delivery_attempt_id, state FROM terminal_draft_images WHERE attachment_id = ?')
        .get(draft.attachmentId), { delivery_attempt_id: 'new', state: 'delivery_pending' });
      assert.equal((await a2Db.cancelTerminalDraftRequest(sessionId, 'request', { awaitDispatchDecision: true })).dispatchCancelled, false);
    } finally {
      try { await Promise.allSettled(pending); await store?.close(); }
      finally { tracker.dispose(); realDelivery.configure({}); }
    }
  }, { dbModule: a2Db });
});


test('sender decisions preserve admission and dispatch uncertainty at each controlled boundary', async t => {
  for (const scenario of ['admit-refused', 'admit-lost-reply', 'preflight-refused', 'dispatch-uncertain',
    'write-exception', 'record-rejected', 'ack-won-race', 'rollback-error']) {
    await t.test(scenario, async () => {
      const item = { attachmentId: 'draft', sessionId: 'control', revision: 1, state: 'ready',
        mode: 'token', workingPath: '/synthetic/draft.png', etag: 'revision-1' };
      const session = { id: 'control', ptyProcess: {} };
      const events = [];
      const decisions = [];
      let writeCalls = 0;
      const original = Object.assign(new Error('controlled original failure'), { code: 'EIO' });
      const rollback = new Error('controlled failure-state write');
      const deliver = loadDeliverImageDraftAttempt({
        _ownerRecovery: { assertAdmission() {} }, getSession: id => { assert.equal(id, 'control'); return session; },
        _runTerminalDraftOperation: async (op, payload) => {
          if (op === 'internal') return item;
          if (op === 'delivery-begin') { events.push(payload.awaitProjection ? 'join' : 'reserve'); return { ...item, state: 'delivery_pending' }; }
          if (op === 'delivery-complete') {
            if (scenario === 'rollback-error') throw rollback;
            return { ...item, state: 'failed' };
          }
          throw new Error('unexpected control operation ' + op);
        },
        _runCtmDbWorkerOp: async (op, payload) => {
          assert.equal(op, 'runDbMutation');
          decisions.push(payload);
          events.push(payload.action);
          if (payload.action === 'admitTerminalDraftImageDelivery') {
            if (scenario === 'admit-refused') return { dispatchGranted: false, reason: 'request-cancelled' };
            if (scenario === 'admit-lost-reply') throw original;
            return { dispatchGranted: true };
          }
          if (payload.action === 'recordTerminalDraftImageDispatch') {
            if (scenario === 'record-rejected') throw original;
            if (scenario === 'ack-won-race') return { ok: false, state: 'write_confirmed' };
          }
          return { ok: true };
        },
        providerPathReferenceText: value => value, providerPathPastePayload: value => value,
        restoreRuntime: { restoreStartingActive: () => false }, recordSessionDiagnostic() {},
        _attachmentTimeline: { onDeliveryBegin() {} },
        _awaitRawInputSettle: async () => { events.push('settle'); return { rawInputGapMs: null, settleWaitMs: 0 }; },
        _writeLifecyclePty: () => {
          writeCalls += 1; events.push('write');
          if (scenario === 'write-exception' || scenario === 'rollback-error') throw original;
          if (scenario === 'preflight-refused') return { posted: false, dispatchDisposition: 'preflight-refused' };
          if (scenario === 'dispatch-uncertain') return { posted: false, dispatchDisposition: 'dispatch-uncertain' };
          return { posted: true, inputSeq: 1, dispatchDisposition: 'dispatch-asserted' };
        },
        _imageWriteProofs: { notePosted() { events.push('correlate'); } },
        _markMeaningfulActivity() {}, _scheduleDeferredRestoreStart() {}, Buffer,
        _sessionHostOwnsLivePty: () => false, _imageDeliveryAckWindowMs: () => 8000,
        _imageWriteFailureReason: error => error?.code || 'failure', Date,
      });
      const operation = deliver('control', 'draft', 'attempt');
      if (scenario === 'ack-won-race') {
        assert.equal((await operation).state, 'delivery_pending');
      } else {
        await assert.rejects(operation, error => {
          if (scenario === 'admit-refused') return error.code === 'CTM_DRAFT_DELIVERY_NOT_ADMITTED';
          if (scenario === 'preflight-refused') return error.code === 'pty_write_not_posted';
          if (scenario === 'dispatch-uncertain') return error.code === 'pty_dispatch_uncertain';
          if (scenario === 'record-rejected') return error.code === 'pty_dispatch_uncertain' && error.cause === original;
          if (scenario === 'rollback-error') return error === original && error.deliveryCleanupErrors?.[0] === rollback;
          return error === original;
        });
      }
      assert.equal(writeCalls, scenario.startsWith('admit-') ? 0 : 1);
      assert.deepEqual(events.slice(0, 4), ['reserve', 'settle', 'join', 'admitTerminalDraftImageDelivery']);
      const withdrawals = decisions.filter(call => call.action === 'withdrawTerminalDraftImageDelivery');
      assert.equal(withdrawals.length, scenario === 'preflight-refused' ? 1 : 0);
      for (const decision of decisions) {
        assert.deepEqual(decision.args.slice(0, 3), ['control', 'draft', 'attempt']);
        assert.equal(decision.args[3].grantNonce, decisions[0].args[3].grantNonce);
      }
      if (withdrawals.length) assert.equal(withdrawals[0].args[3].evidence, 'preflight-refused');
      if (scenario === 'ack-won-race') assert.ok(events.indexOf('correlate') < events.indexOf('recordTerminalDraftImageDispatch'));
    });
  }
});


test('cancellation without an authoritative dispatch verdict fails closed with a retryable response', async () => {
  const calls = [];
  api.setTerminalDraftRunner(async op => { calls.push(op); return {}; });
  try {
    const response = await call('/api/sessions/unconfirmed-cancel/image-drafts?request_id=request', { method: 'DELETE' });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'CTM_DRAFT_ADMISSION_UNAVAILABLE');
    assert.equal(response.body.cancelled, undefined);
    assert.deepEqual(calls, ['cancel-request', 'diagnostic'], 'missing authority must not orphan or purge a draft');
  } finally { api.setTerminalDraftRunner(null); }
});
