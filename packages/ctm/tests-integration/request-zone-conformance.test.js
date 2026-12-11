'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createMediaJournal } = require('../lib/media-journal');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../lib/domain-db-paths');
const remoteCommandStore = require('../lib/remote-command-store');
const remoteRelayStore = require('../lib/remote-relay-store');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const { createRequestZoneServer } = require('../tests/helpers/request-zone-server');
const { requestGuardAssertMode } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

const ROOT = path.resolve(__dirname, '..');
const zone = createRequestZoneServer();
const { PNG, waitFor, waitForMessage, expectStatus, createSession, draftUrl } = zone;

function fixtureTablePath(tableName) {
  const base = path.join(zone.dataDir, 'task-manager.db');
  // This fixture server's command runtime owns the base-file handle; the core
  // table resolver is pinned to that actual fixture routing state.
  return resolveTableDbPath(tableName, base, { flipped: false });
}

before(() => zone.init());

// Teardown: dispose the fixture, then assert nothing it spawned is still referenced.
// The fixture server is spawned detached with pipe stdio, so a child process handle that
// outlives dispose() pins this file's event loop: the TAP records all pass and the process
// never exits (killed much later as an anonymous exit-hang, handle dump showed
// the dead child's process handle plus its two stdio pipes still active and referenced).
// Failing here names the leak instead of stalling the file -- cheap, and no timer or sleep.
after(async () => {
  await zone.dispose();
  const leaked = process._getActiveHandles().filter(handle => Number.isInteger(handle?.pid));
  assert.deepEqual(leaked.map(handle => handle.pid), [],
    `request-zone fixture leaked ${leaked.length} child process handle(s) past dispose()`);
});

test('all image lanes and draft verbs stay off the main DB in throw mode', async () => {
  const sessionId = await createSession();
  const created = await expectStatus(testFetch(draftUrl(sessionId, '', '?provider=claude&request_id=create-1&filename=first.png'), {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: PNG,
  }), 201, 'create draft');

  const listed = await expectStatus(testFetch(draftUrl(sessionId)), 200, 'list drafts');
  assert.equal(listed.images.some(item => item.attachmentId === created.attachmentId), true);
  const content = await testFetch(draftUrl(sessionId, `/${created.attachmentId}/content`));
  assert.equal(content.status, 200, `read content: ${await content.text()}`);

  const applied = await expectStatus(testFetch(draftUrl(sessionId, `/${created.attachmentId}`, '?filename=edited.png'), {
    method: 'PUT',
    headers: { 'Content-Type': 'image/png', 'If-Match': created.etag },
    body: PNG,
  }), 200, 'apply draft edit');
  const frozen = await expectStatus(testFetch(draftUrl(sessionId, `/${created.attachmentId}/freeze`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': applied.etag },
    body: JSON.stringify({ submittedInputId: 'input-1' }),
  }), 200, 'freeze draft');
  await expectStatus(testFetch(draftUrl(sessionId, `/${created.attachmentId}/submit`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': frozen.etag },
    body: JSON.stringify({ submittedInputId: 'input-1' }),
  }), 200, 'submit draft');

  const removable = await expectStatus(testFetch(draftUrl(sessionId, '', '?provider=claude&request_id=create-2&filename=second.png'), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'create removable draft');
  await expectStatus(testFetch(draftUrl(sessionId, `/${removable.attachmentId}`), {
    method: 'DELETE', headers: { 'If-Match': removable.etag },
  }), 200, 'delete draft');

  const deliverable = await expectStatus(testFetch(draftUrl(sessionId, '', '?provider=claude&request_id=create-3&filename=third.png'), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'create deliverable draft');
  const requestId = 'delivery-1';
  zone.ws.send(JSON.stringify({
    type: 'attach-image',
    id: sessionId,
    attachmentId: deliverable.attachmentId,
    requestId,
    deliveryAttemptId: requestId,
  }));
  const deliveryBegun = await waitForMessage(message => (
    message.type === 'terminal-image-attach-result' && message.requestId === requestId
  ));
  assert.equal(deliveryBegun.ok, true, JSON.stringify(deliveryBegun));
  await expectStatus(testFetch(draftUrl(sessionId, `/${deliverable.attachmentId}/delivery`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': deliveryBegun.etag },
    body: JSON.stringify({ attemptId: requestId, outcome: 'unconfirmed', reason: 'test acknowledgement pending' }),
  }), 200, 'complete delivery');

  await expectStatus(testFetch(`${zone.baseUrl}/api/images/upload?defer_row=1&source=terminal-path&filename=legacy.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'legacy image lane');
  await expectStatus(testFetch(`${zone.baseUrl}/api/mobile/attachments/upload?kind=image&filename=mobile.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'mobile image lane');
  await expectStatus(testFetch(`${zone.baseUrl}/api/sessions/search?q=request-zone`), 200, 'session search');
  await expectStatus(testFetch(`${zone.baseUrl}/api/sessions/search?q=describe+the+thing+i+remember`), 200,
    'descriptive session search with semantic read-pool fallback');
});

test('synthetic image canary executes the real draft path inside the request zone', async () => {
  const status = await waitFor(async () => {
    const response = await testFetch(`${zone.baseUrl}/api/services/status`);
    if (!response.ok) return null;
    const body = await response.json();
    return body.image_upload?.state === 'pending' ? null : body;
  });
  assert.deepEqual(status.image_upload, {
    state: 'healthy',
    code: '',
    reason: '',
    checkedAt: status.image_upload.checkedAt,
    durationMs: status.image_upload.durationMs,
    // A healthy canary carries no outage start.
    failingSince: null,
    failingSinceMs: null,
  }, zone.log.slice(-4000));
  assert.match(zone.log, /\[img-canary\] ok ms=\d+/);

  // terminal_draft_images is core-domain — open against its resolved (possibly
  // sibling core.db) path, not always the base file. A fresh install's
  // core/telemetry domains boot-enroll AND immediately flip (zero rows to copy at first
  // boot -- db.js migrateToV18 / lib/domain-split-migration.js runBootEnroll), so by the
  // time /api/health is up this table already lives in core.db.
  const fixtureDb = new Database(
    resolveTableDbPath('terminal_draft_images', path.join(zone.dataDir, 'task-manager.db')),
    { readonly: true },
  );
  try {
    const remaining = fixtureDb.prepare(`SELECT COUNT(*) AS count
      FROM terminal_draft_images WHERE session_id LIKE '__ctm_image_canary__:%'`).get();
    assert.equal(remaining.count, 0, 'a successful canary must purge its synthetic draft row');
  } finally {
    fixtureDb.close();
  }
});

test('a mirrored session is rejected by the public draft adapter with the ownership contract', async () => {
  const sessionId = await createSession();
  // ctm_sessions/startup_tasks are core-domain — same immediate-flip reasoning as the
  // canary test above.
  const fixtureDb = new Database(resolveTableDbPath('ctm_sessions', path.join(zone.dataDir, 'task-manager.db')));
  try {
    // createSession() only waits for the WS 'created' ack; the server's own startup_tasks
    // row write (addStartupTask, off a detached mutation) is a SEPARATE async op with no
    // ordering guarantee relative to that ack -- a genuine race in this fixture, not a
    // property of the ownership contract under test. Order them explicitly: wait for the
    // row to actually exist before mirroring ownership onto it, instead of assuming it is
    // already there the instant 'created' arrives.
    await waitFor(() => {
      const row = fixtureDb.prepare('SELECT 1 FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
      return !!row;
    });
    const changes = fixtureDb.transaction(() => ({
      canonical: fixtureDb.prepare(
        "UPDATE ctm_sessions SET current_owner_instance_id = 'peer-host' WHERE id = ?",
      ).run(sessionId).changes,
      restore: fixtureDb.prepare(
        "UPDATE startup_tasks SET current_owner_instance_id = 'peer-host' WHERE ctm_session_id = ?",
      ).run(sessionId).changes,
    }))();
    assert.deepEqual(changes, { canonical: 1, restore: 1 },
      'mirror fixture must update canonical and crash-restore ownership atomically');
  } finally {
    fixtureDb.close();
  }
  // This fixture writes SQLite out of band and therefore bypasses the normal
  // ownership-mutation cache invalidation, which lags by up to the configured cache
  // lifetime (CTM_SESSION_OWNERSHIP_PROJECTION_TTL_MS=250 above). Rather than sleep a
  // fixed margin past that, poll the real adapter (a distinct request_id per attempt,
  // so an early pre-refresh success doesn't get swallowed by request-id dedup) until it
  // reports the refreshed decision.
  let response;
  let body;
  let attempt = 0;
  await sharedWaitFor(async () => {
    attempt += 1;
    response = await testFetch(draftUrl(
      sessionId, '', `?provider=claude&request_id=mirror-create-${attempt}&filename=mirror.png`,
    ), {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
    });
    body = await response.json();
    return response.status === 409;
    // expected: the poll is a liveness wait, not the verdict -- the assert on response.status below
    // owns the answer, and a timeout here still leaves the last response for it to inspect.
  }, { intervalMs: 50, label: 'refreshed ownership-mismatch decision' }).catch(() => {});
  assert.equal(response.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'CTM_SESSION_OWNER_MISMATCH');
});

test('request-safe image boundary has no unawaited or accidental sync owner assertion', () => {
  const mediaStore = fs.readFileSync(path.join(ROOT, 'lib', 'media-store.js'), 'utf8');
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const imageApi = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');
  const syncOwnerReferences = server.match(/assertLocalTerminalDraftOwnerSync/g) || [];
  assert.equal(syncOwnerReferences.length, 1,
    'the sync owner assertion is allowed only in the explicit rollback adapter');
  assert.match(server, /assertOwnerSync:\s*id\s*=>\s*dbModule\.raw\.assertLocalTerminalDraftOwnerSync\(id\)/);
  assert.doesNotMatch(mediaStore, /(?<!await\s)assertDraftOwner\(/,
    'every media-store ownership assertion must be awaited');
  const imageSection = imageApi.slice(imageApi.indexOf('// --- Images ---'), imageApi.indexOf('async function handleSessionImageRefs'));
  assert.doesNotMatch(imageSection, /\bdb\.getDb\s*\(/,
    'image request adapters must not open the main DB handle');
  assert.doesNotMatch(server, /function _getCtmEmbeddings|_countSessionAnalysisEmbeddings/,
    'session search must initialize and query embeddings only in the read pool');
});

// POST /api/remote/messages is the phone's only action lane (send, Activate, approval,
// choice). On a primary the guard is in throw mode, and the route's first synchronous
// main-DB read (the idempotency lookup) used to fail every message with "Main DB get is
// forbidden in request zone". Dev servers default to observe mode, which hid it.
async function postRemoteMessage(type, body, id) {
  const response = await testFetch(`${zone.baseUrl}/api/remote/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        id: id || `rz-${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        type,
        version: 1,
        created_at: new Date().toISOString(),
        body,
      },
    }),
  });
  const raw = await response.text();
  return { status: response.status, raw, json: raw ? JSON.parse(raw) : {} };
}

test('POST /api/remote/messages stays off the main DB in throw mode', async () => {
  const sessionId = await createSession();
  const outcomes = [];

  const status = await postRemoteMessage('instance.status', {});
  outcomes.push(status);
  assert.equal(status.status, 200, status.raw);
  assert.equal(status.json.ok, true, status.raw);

  const listed = await postRemoteMessage('sessions.list', {});
  outcomes.push(listed);
  assert.equal(listed.status, 200, listed.raw);
  assert.equal(listed.json.ok, true, listed.raw);

  const sendId = `rz-send-${Date.now().toString(36)}`;
  const sendBody = { session_id: sessionId, text: 'request zone remote send' };
  const sent = await postRemoteMessage('session.send_message', sendBody, sendId);
  outcomes.push(sent);
  assert.equal(sent.status, 200, sent.raw);
  assert.equal(sent.json.type, 'session.send_message', sent.raw);
  const duplicate = await postRemoteMessage('session.send_message', sendBody, sendId);
  outcomes.push(duplicate);
  assert.equal(duplicate.status, 200, duplicate.raw);
  assert.equal(duplicate.json.duplicate, true, `second send of the same id must be a duplicate: ${duplicate.raw}`);

  // A live (non-deferred) session answers activate with a handler result rather than a
  // request-zone failure; the point is that no main-DB op escapes the zone.
  const activated = await postRemoteMessage('session.activate', { session_id: sessionId });
  outcomes.push(activated);
  assert.equal(activated.status, 200, activated.raw);
  assert.equal(activated.json.result?.status, 'already_live', activated.raw);
  assert.equal(Object.hasOwn(activated.json.result || {}, 'submission_id'), false, activated.raw);

  const approval = await postRemoteMessage('approval.respond', { session_id: sessionId, decision: 'approve' });
  outcomes.push(approval);
  const choice = await postRemoteMessage('session.select_choice', { session_id: sessionId, choice: '1' });
  outcomes.push(choice);

  for (const outcome of outcomes) {
    assert.doesNotMatch(outcome.raw, /forbidden in request zone/, outcome.raw);
  }
  const body = await expectStatus(testFetch(`${zone.baseUrl}/api/services/status`), 200, 'services status');
  const violations = (body.dbRequestGuard?.recent || [])
    .filter(event => event.pathname === '/api/remote/messages');
  assert.deepEqual(violations, [], `main-DB ops inside POST /api/remote/messages: ${JSON.stringify(violations)}`);
});

test('Activate on Mac for a restore-deferred session stays off the main DB in throw mode', async () => {
  const initialPort = Number(new URL(zone.baseUrl).port);
  const reservedPorts = String(process.env.CTM_TEST_RESERVED_PORTS || '').split(',').map(Number);
  assert.ok(reservedPorts.includes(initialPort),
    `initial request-zone port ${initialPort} must come from this test's scheduler lease`);
  // In-process PTYs only (no surviving session host): with a host the restarted server
  // ADOPTS the live process instead of leaving a deferred placeholder.
  const deferredEnv = { CTM_SESSION_HOST_PROCESS: '0', CTM_AUTO_RESUME_DEFERRED: 'off' };
  await zone.stop();
  await zone.start({ extraEnv: deferredEnv });
  assert.equal(Number(new URL(zone.baseUrl).port), initialPort,
    'fresh-data restart must reuse the request-zone fixture port owned by this test');
  const sessionId = await createSession();
  // Let the startup_tasks recipe land, then restart on the SAME data dir: the session
  // comes back as a restore-deferred placeholder (no PTY), exactly the phone's case.
  const fixtureDb = new Database(resolveTableDbPath('startup_tasks', path.join(zone.dataDir, 'task-manager.db')), { readonly: true });
  try {
    await waitFor(() => !!fixtureDb.prepare('SELECT 1 FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId),
      undefined, 'startup_tasks row for the new session');
  } finally { fixtureDb.close(); }
  await zone.crash();
  await zone.start({ keepData: true, extraEnv: deferredEnv });

  // Restore is a post-listen background pass: wait for the placeholder to exist.
  await waitFor(async () => (await postRemoteMessage('sessions.get', { session_id: sessionId })).json.result?.ok === true,
    undefined, 'restored placeholder visible via sessions.get');
  const sendDeferred = await postRemoteMessage('session.send_message', { session_id: sessionId, text: 'hello deferred' });
  assert.equal(sendDeferred.json.result?.restore_deferred, true,
    `fixture must produce a restore-deferred session: ${sendDeferred.raw} log=${zone.log.split('\n').filter(l => /restore|adopt|defer|resum/i.test(l)).join('\n').slice(-2500)}`);
  assert.doesNotMatch(sendDeferred.raw, /forbidden in request zone/, sendDeferred.raw);

  const messageId = `rz-activate-${Date.now().toString(36)}`;
  const activated = await postRemoteMessage('session.activate', {
    session_id: sessionId,
    pending_text: 'queued text for activation',
    pending_message_id: `${messageId}-pending`,
  }, messageId);
  assert.equal(activated.status, 200, activated.raw);
  assert.doesNotMatch(activated.raw, /forbidden in request zone/, activated.raw);
  assert.equal(activated.json.result?.status, 'activating', activated.raw);
  assert.equal(activated.json.result?.submission_id, `${messageId}-pending`, activated.raw);
  assert.doesNotMatch(activated.raw, /remote-v2:/u, 'the private child receipt ID never reaches the response');
  const activatedReplay = await postRemoteMessage('session.activate', {
    session_id: sessionId,
    pending_text: 'queued text for activation',
    pending_message_id: `${messageId}-pending`,
  }, messageId);
  assert.equal(activatedReplay.status, 200, activatedReplay.raw);
  assert.equal(activatedReplay.json.duplicate, true, activatedReplay.raw);
  assert.equal(activatedReplay.json.result?.submission_id, `${messageId}-pending`, activatedReplay.raw);

  // The follow-up work runs on timers started inside the request; wait for the outcome.
  let live = false;
  let submission = null;
  await sharedWaitFor(async () => {
    // A second activate answers `already_live` once the PTY exists; before that it re-kicks
    // (idempotent no-op while a restore is in flight).
    const probe = await postRemoteMessage('session.activate', { session_id: sessionId });
    live = probe.json.result?.status === 'already_live';
    const subs = await expectStatus(testFetch(`${zone.baseUrl}/api/remote/submissions?session_id=${sessionId}`), 200, 'submissions');
    submission = (subs.submissions || []).find(row => row.message_id === `${messageId}-pending` || row.id === `${messageId}-pending`) || null;
    return live && submission && submission.status !== 'queued';
  }, { intervalMs: 250, label: 'deferred activation: session live and terminal submission outcome surfaced' })
    .catch((error) => { throw new Error(`${error.message} live=${live} submission=${JSON.stringify(submission)}\n${zone.log.slice(-3000)}`); });

  // Already-live Activate with carried text: the drain is scheduled on a timer started
  // inside the request (inherits the zone), and the ledger row is written before the answer.
  const liveMessageId = `${messageId}-live-pending`;
  const liveParentId = `${messageId}-live-parent`;
  const liveActivate = await postRemoteMessage('session.activate', {
    session_id: sessionId, pending_text: 'queued text on a live session', pending_message_id: liveMessageId,
  }, liveParentId);
  assert.equal(liveActivate.json.result?.status, 'already_live', liveActivate.raw);
  assert.equal(liveActivate.json.result?.queued, true, liveActivate.raw);
  assert.equal(liveActivate.json.result?.submission_id, liveMessageId, liveActivate.raw);
  assert.doesNotMatch(liveActivate.raw, /remote-v2:/u, 'the private child receipt ID never reaches the live response');
  const liveReplay = await postRemoteMessage('session.activate', {
    session_id: sessionId, pending_text: 'queued text on a live session', pending_message_id: liveMessageId,
  }, liveParentId);
  assert.equal(liveReplay.status, 200, liveReplay.raw);
  assert.equal(liveReplay.json.duplicate, true, liveReplay.raw);
  assert.equal(liveReplay.json.result?.submission_id, liveMessageId, liveReplay.raw);
  let liveSubmission = null;
  await sharedWaitFor(async () => {
    const subs = await expectStatus(testFetch(`${zone.baseUrl}/api/remote/submissions?session_id=${sessionId}`), 200, 'submissions');
    liveSubmission = (subs.submissions || []).find(row => row.message_id === liveMessageId) || null;
    return liveSubmission && liveSubmission.status !== 'queued';
  }, { intervalMs: 250, label: 'live activate: terminal submission outcome surfaced' })
    .catch((error) => { throw new Error(`${error.message} submission=${JSON.stringify(liveSubmission)}\n${zone.log.slice(-3000)}`); });

  const body = await expectStatus(testFetch(`${zone.baseUrl}/api/services/status`), 200, 'services status');
  const ring = body.dbRequestGuard?.recent || [];
  const detail = JSON.stringify(ring.map(e => ({ path: e.pathname, op: e.op, sql: e.sql })));
  assert.deepEqual(ring.filter(e => e.pathname === '/api/remote/messages'), [], `request-zone main-DB ops: ${detail}`);
  assert.deepEqual(ring.filter(e => e.pathname === '/api/remote/submissions'), [], `request-zone main-DB ops: ${detail}`);
  assert.ok(liveSubmission && liveSubmission.status !== 'queued',
    `live-session carried text must reach a terminal submission outcome: ${JSON.stringify(liveSubmission)}`);
  assert.equal(live, true, `session must become live after Activate. ring=${detail} log=${zone.log.slice(-1500)}`);
  assert.ok(submission, 'the queued text must have a submission record');
  assert.notEqual(submission.status, 'queued',
    `deferred carried submission must reach a terminal outcome: ${JSON.stringify(submission)} ring=${detail}`);

  // The fixture's Node PTY process only keeps a terminal lifetime open; it is not a
  // provider and cannot acknowledge ingestion. Inspect the actual canonical rows
  // committed by the real HTTP path, and call their result accepted-job evidence.
  const commandsDb = new Database(
    fixtureTablePath('ctm_remote_command_receipts'),
    { readonly: true, fileMustExist: true },
  );
  const submissionsDb = new Database(
    fixtureTablePath('ctm_remote_submissions'),
    { readonly: true, fileMustExist: true },
  );
  try {
    for (const item of [
      { parentId: messageId, childId: `${messageId}-pending`, text: 'queued text for activation' },
      { parentId: liveParentId, childId: liveMessageId, text: 'queued text on a live session' },
    ]) {
      const parent = commandsDb.prepare(`SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?`).get(item.parentId);
      const child = commandsDb.prepare(`SELECT * FROM ctm_remote_command_receipts WHERE command_id = ?`).get(item.childId);
      assert.equal(commandsDb.prepare('SELECT COUNT(*) AS count FROM ctm_remote_command_receipts WHERE command_id = ?')
        .get(item.parentId).count, 1, 'parent replay retains one canonical row');
      assert.equal(commandsDb.prepare('SELECT COUNT(*) AS count FROM ctm_remote_command_receipts WHERE command_id = ?')
        .get(item.childId).count, 1, 'each public child ID has one canonical carried row');
      assert.ok(parent, `canonical parent receipt exists for ${item.parentId}`);
      assert.ok(child, `canonical carried child receipt exists for ${item.childId}`);
      assert.equal(parent.state, 'completed');
      assert.equal(child.state, 'completed');
      assert.equal(parent.action, 'session.activate');
      assert.equal(child.action, 'session.activate.carried_input');
      assert.equal(parent.namespace_hash, child.namespace_hash);
      assert.equal(parent.instance_id, child.instance_id);
      assert.equal(parent.session_id, sessionId);
      assert.equal(child.session_id, sessionId);
      assert.notEqual(parent.receipt_id, child.receipt_id);
      assert.equal(parent.payload_hash, remoteCommandStore.remoteCommandPayloadHash({
        session_id: sessionId, pending_text: item.text, pending_message_id: item.childId,
      }));
      assert.equal(child.payload_hash, remoteCommandStore.remoteCommandPayloadHash({
        session_id: sessionId, pending_text: item.text,
      }));
      const submission = submissionsDb.prepare(`
        SELECT message_id, session_id, message_type, text_hash
        FROM ctm_remote_submissions WHERE message_id = ?
      `).get(child.receipt_id);
      assert.deepEqual(submission, {
        message_id: child.receipt_id, session_id: sessionId, message_type: 'session.send_message',
        text_hash: remoteRelayStore.submissionTextHash(item.text),
      });
    }
    const parent = commandsDb.prepare(`SELECT receipt_id FROM ctm_remote_command_receipts WHERE command_id = ?`).get(messageId);
    assert.equal(commandsDb.prepare(`SELECT COUNT(*) AS count FROM ctm_remote_command_receipts WHERE receipt_id = ?`)
      .get(parent.receipt_id).count, 1, 'same-parent duplicate does not append a second parent receipt');
  } finally {
    commandsDb.close();
    submissionsDb.close();
  }
});

test('legacy mode recovers a pending durable cancellation before accepting uploads, without consuming content', async () => {
  // The preceding test deliberately uses in-process, non-resumable PTYs. Give this restart
  // test its own hosted-session lifetime; a graceful exit of that prior fixture retires its row.
  await zone.stop();
  await zone.start();
  const sessionId = await createSession();
  const recipeDb = new Database(resolveTableDbPath('startup_tasks', path.join(zone.dataDir, 'task-manager.db')), { readonly: true });
  try {
    await waitFor(() => !!recipeDb.prepare('SELECT 1 FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId),
      undefined, 'restart fixture startup recipe committed');
  } finally { recipeDb.close(); }
  await zone.stop();
  const requestId = 'legacy-pending-cancel-mode-switch';
  const journal = await createMediaJournal({ dir: path.join(zone.dataDir, 'media-journal'), bootId: 'legacy-cancel-fixture' });
  try {
    await journal.append({ v: 1, ignoredLegacyPayload: 'x'.repeat(2 * 1024 * 1024),
      kind: 'terminal-draft-request-cancel', sessionId, clientRequestId: requestId });
  } finally { await journal.close(); }
  const journalPath = journal.journalPath;
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(journalPath)).digest('hex');
  const originalHash = hash();
  const cursorExisted = fs.existsSync(journalPath + '.cursor');
  const originalCursor = cursorExisted ? fs.readFileSync(journalPath + '.cursor', 'utf8') : null;
  // Reuse the file's owned fixture rather than starting a second live server beside it.
  for (let boot = 0; boot < 2; boot += 1) {
    await zone.start({ keepData: true, mediaWriteBehind: '0' });
    await waitFor(async () => {
      const response = await testFetch(draftUrl(sessionId));
      await response.text();
      return response.status === 200;
    }, undefined, 'logical session restored before the cancellation assertion');
    await expectStatus(testFetch(draftUrl(sessionId)), 200, 'logical session survives the owned restart');
    const result = await expectStatus(testFetch(draftUrl(sessionId, '',
      '?provider=claude&request_id=' + requestId + '&filename=fixture.png'), {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
    }), 409, 'a durable cancellation cannot turn into a fresh upload');
    assert.equal(result.code, 'CTM_DRAFT_REQUEST_CANCELLED');
    assert.equal(hash(), originalHash, 'recovery never rewrites valid legacy bytes');
    assert.equal(fs.existsSync(journalPath + '.cursor'), cursorExisted);
    if (cursorExisted) assert.equal(fs.readFileSync(journalPath + '.cursor', 'utf8'), originalCursor);
    const core = new Database(resolveTableDbPath('terminal_draft_request_cancellations',
      path.join(zone.dataDir, 'task-manager.db')), { readonly: true });
    try {
      assert.equal(core.prepare(`SELECT COUNT(*) AS n FROM terminal_draft_request_cancellations
        WHERE session_id = ? AND request_id = ?`).get(sessionId, requestId).n, 1);
      assert.equal(core.prepare(`SELECT COUNT(*) AS n FROM terminal_draft_images
        WHERE session_id = ? AND client_request_id = ?`).get(sessionId, requestId).n, 0);
    } finally { core.close(); }
    await expectStatus(testFetch(draftUrl(sessionId, '',
      '?provider=claude&request_id=uncancelled-' + boot + '&filename=fixture.png'), {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
    }), 201, 'unrelated valid uploads still succeed');
    if (boot === 0) await zone.stop();
  }
});

// The staffing read
// must come from the request-safe control snapshot, not a synchronous main-DB `getSetting`. On the old
// wiring the get was refused here ("forbidden in request zone") and `readStaffing` turned that into an
// empty table — so lane create always refused `staffing_default_unset` and a set dropped the other
// entries. The refusal is not in this 200 body; it is in the guard ring, which is what this asserts.
test('GET /api/programs/staffing stays off the main DB in throw mode', async () => {
  const response = await testFetch(`${zone.baseUrl}/api/programs/staffing`);
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  assert.doesNotMatch(raw, /forbidden in request zone/, raw);
  const body = JSON.parse(raw);
  assert.equal(body.ok, true, raw);
  assert.equal(typeof body.staffing, 'object', raw);

  const status = await expectStatus(testFetch(`${zone.baseUrl}/api/services/status`), 200, 'services status');
  const violations = (status.dbRequestGuard?.recent || [])
    .filter(event => event.pathname === '/api/programs/staffing');
  assert.deepEqual(violations, [], `main-DB ops inside GET /api/programs/staffing: ${JSON.stringify(violations)}`);
});

test('request-id cancellation ingress authorizes remote callers and a purged draft cannot be edited', async () => {
  await zone.stop();
  await zone.start({ extraEnv: {
    CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
    CTM_AUTH_TEST_TOKENS: JSON.stringify({ 'draft-fixture-reader': ['read'], 'draft-fixture-responder': ['respond'] }),
  } });
  const sessionId = await createSession();
  const requestId = 'api-boundary-cancel';
  const created = await expectStatus(testFetch(draftUrl(sessionId, '',
    '?provider=claude&request_id=' + requestId + '&filename=fixture.png'), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'create a real owned draft');
  // Deliberately NO wait for the create projection here: the request-id cancellation must be
  // read-your-write on its own (lib/media-draft-owner.js joins the pending create projection before
  // the committed-row purge decision), so this case exercises the real race — create, then cancel
  // immediately — instead of racing the projector itself.
  const remoteRefusals = [
    ['', 401, 'unauthorized'],
    ['draft-fixture-reader', 403, 'insufficient_scope'],
  ];
  for (const [token, status, code] of remoteRefusals) {
    const headers = { 'X-CTM-Test-Remote': '1' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const denied = await expectStatus(testFetch(draftUrl(sessionId, '', '?request_id=' + requestId), {
      method: 'DELETE', headers,
    }), status, 'remote cancellation must use the declared authorization policy');
    assert.equal(denied.error, code);
  }
  const listed = await expectStatus(testFetch(draftUrl(sessionId)), 200, 'read after denied cancellation');
  assert.equal(listed.images.some(item => item.attachmentId === created.attachmentId), true,
    'denied requests must not cancel or purge the draft');

  // Step-up was retired in a later change: a remote caller holding `respond` is ADMITTED to the
  // same request-id cancellation a local caller performs — no passkey ceremony, so this is no longer
  // a 403 step_up_required.
  const remoteCancelled = await expectStatus(testFetch(draftUrl(sessionId, '', '?request_id=' + requestId), {
    method: 'DELETE', headers: { 'X-CTM-Test-Remote': '1', Authorization: 'Bearer draft-fixture-responder' },
  }), 200, 'a remote responder is admitted to request-id cancellation');
  assert.equal(remoteCancelled.cancelled, true);
  assert.equal(remoteCancelled.attachmentId, created.attachmentId);
  assert.equal(remoteCancelled.purged, true);
  const gone = await expectStatus(testFetch(draftUrl(sessionId, '/' + created.attachmentId), {
    method: 'PUT', headers: { 'Content-Type': 'image/png', 'If-Match': created.etag }, body: PNG,
  }), 410, 'permanently purged draft is not a transient server failure');
  assert.equal(gone.code, 'CTM_DRAFT_PURGED');

  // …and a LOCAL (loopback) caller still cancels its own draft with no ceremony.
  const localRequestId = 'api-boundary-cancel-local';
  const createdLocal = await expectStatus(testFetch(draftUrl(sessionId, '',
    '?provider=claude&request_id=' + localRequestId + '&filename=fixture-local.png'), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'create a second owned draft');
  const localCancelled = await expectStatus(testFetch(draftUrl(sessionId, '', '?request_id=' + localRequestId), {
    method: 'DELETE',
  }), 200, 'local authorized cancellation still works');
  assert.equal(localCancelled.cancelled, true);
  assert.equal(localCancelled.attachmentId, createdLocal.attachmentId);
  assert.equal(localCancelled.purged, true);
});

// The fixture teardown really fails when a route reads the main DB inside its request
// zone, naming the tuple AND its stack -- and the SAME teardown resolves once that tuple is a known
// baseline row. The offending route was found by driving the golden GET-exact set against a throw-mode
// fixture: `GET /api/phone/admin-health` reads `ctm_push_subs` on the main handle
// (server/parts/15-runtime-dev.js:78) inside a try/catch that swallows the guard error, so the
// response is still 200 while the violation is recorded -- exactly that shape.
test('a main-DB read inside the zone fails dispose() with the tuple and its stack; a baseline row clears it', async (t) => {
  if (requestGuardAssertMode() !== 'assert') {
    // The collect pass (CTM_TEST_REQUEST_GUARD_ASSERT=collect) turns the teardown
    // assertion INTO a recorder, so the rejection this proof exists to observe cannot occur there.
    // Skip -- never fail a collection run for being a collection run; the gate run (mode 'assert')
    // is where this proof counts.
    t.skip('request-zone teardown assertions are disabled in this run');
    return;
  }
  const ROUTE = '/api/phone/admin-health';
  const proof = createRequestZoneServer();
  const cleared = createRequestZoneServer();
  let observedRow = null;
  let proofDisposed = false;
  let clearedDisposed = false;
  try {
    // The checked-in baseline is NOT read here: this boot names an EMPTY baseline, so the tuple is a
    // violation and dispose() must reject after killing the child. Naming `[]` (rather than relying on
    // the default file) keeps this proof true whatever the committed baseline later holds -- the row it
    // observes may well be baselined for whichever OTHER consumer trips the same route.
    await proof.init({ requestGuardBaseline: [] });
    await expectStatus(testFetch(`${proof.baseUrl}${ROUTE}`), 200, 'phone admin health');
    const snapshot = await proof.requestGuardTuples();
    assert.equal(snapshot.status, 'ok', JSON.stringify(snapshot));
    const observed = (snapshot.tuples || []).find((tuple) => tuple.pathname === ROUTE);
    assert.ok(observed, `expected a guard tuple for ${ROUTE}: ${JSON.stringify(snapshot.tuples)}`);
    observedRow = { method: observed.method, pathname: observed.pathname, op: observed.op, sql: observed.sql };

    proofDisposed = true;
    await assert.rejects(proof.dispose(), (error) => {
      assert.match(error.message, /request-zone violation\(s\) not in tests\/request-zone-baseline\.json/);
      assert.match(error.message, new RegExp(ROUTE.replace(/\//g, '\\/')));
      assert.match(error.message, /op=all/);
      assert.match(error.message, /server\/parts\/15-runtime-dev\.js/,
        `the teardown failure must name the call site: ${error.message}`);
      return true;
    });

    // Same fixture, same route, but now the tuple is named for THIS boot: dispose() must resolve.
    await cleared.init({ requestGuardBaseline: [observedRow] });
    await expectStatus(testFetch(`${cleared.baseUrl}${ROUTE}`), 200, 'phone admin health with the baseline row present');
    clearedDisposed = true;
    await cleared.dispose();
  } finally {
    // expected: cleanup after an earlier assertion already failed; that failure is the verdict, and a
    // second (guard) rejection from this dispose must not replace it.
    if (!proofDisposed) await proof.dispose().catch(() => {});
    if (!clearedDisposed) await cleared.dispose().catch(() => {});
  }
});
