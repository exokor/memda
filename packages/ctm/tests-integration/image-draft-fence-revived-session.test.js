'use strict';

// The image-draft retirement fence belongs to ONE RUN of a session id, not to the id for the rest
// of the CTM process's life. `orphanSessionDrafts` raises it when a run of that id ends; before this change
// nothing ever lowered it, so the same id started again in the same process (resume, hub re-create,
// deferred restore, crash auto-restart) was refused with CTM_DRAFT_SESSION_RETIRING (409) on every
// image-draft mutation until CTM restarted.
//
// What this file pins, in the order below:
//   The store pair (retire -> reopen -> a new run may create again; reopen joins an
//                 in-flight retirement, success or failure; an id is never fenced by someone else's
//                 reopen);
//   The committed-PTY call site: a COMMITTED PTY generation reopens the fence, even with
//                 CTM_RESUME_LIFECYCLE_V2='0' (the fence is not part of that flag's contract);
//   The superseded-run guard: a retirement triggered by an exiting run never fences,
//                 never orphans and never removes the startup row of a DIFFERENT live run under the
//                 same id — checked before the store-preparation await and again after it.
//
// Store coverage deliberately lives here rather than in tests-integration/media-store.test.js: that
// file is at its freeze ceiling (lint/file-size-freeze.json, "frozen files only shrink"), so the new
// store cases cannot grow it. Both files run together in the same command.
//
// Seam: server/parts/*.js modules read their collaborators off the shared `S` object (server/state.js)
// at CALL time, so this file stubs exactly the fields these two functions touch and restores them in
// after() — the same seam tests/session-ownership-projection-broadcast.test.js uses.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const runCtm = require('../server/parts/06-run-ctm');
const checkpointWal = require('../server/parts/10-checkpoint-wal');
const getHeadless = require('../server/parts/08-get-headless');
const waitState = require('../server/parts/30-wait-state');
const { createMediaStore } = require('../lib/media-store');
const { waitFor } = require('../../../tools/wait-for');
const { PNG } = require('../tests/helpers/media-store-fixture');

const SID = 'session-revived';

function tempDataDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-draft-fence-${tag}-`));
}

function draftInput(sessionId, requestId) {
  return { sessionId, provider: 'codex', ordinal: 1, requestId, filename: 'fence.png', mimeType: 'image/png', buffer: PNG };
}

// A deterministic "let the promise machinery run" checkpoint. Deliberately not a sleep: the only
// thing under test is whether the reopen has SETTLED, and a macrotask turn is enough for a reopen
// that is ready to settle to have settled.
function flushTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

// ---------------------------------------------------------------------------------------------
// The fence comes down for a new run of the same id, and never for anyone else.
// ---------------------------------------------------------------------------------------------

test('after a retirement, reopening the id lets the revived run create drafts again', async () => {
  const dataDir = tempDataDir('reopen');
  const store = await createMediaStore({ dataDir, projectEntry: async () => ({}), assertDraftOwner: () => 'local-test' });
  try {
    const first = await store.createDraft(draftInput(SID, 'revive-1'));
    const retirement = await store.orphanSessionDrafts(SID);
    assert.deepEqual(retirement, { sessionId: SID, orphaned: [first.attachmentId] });
    assert.equal(store.isSessionRetiring(SID), true, 'retirement raises the fence');

    const reopened = await store.reopenSessionDrafts(SID);
    assert.deepEqual(reopened, {
      sessionId: SID, reopened: true, waitedForRetirement: false, retirementFailed: false,
    });
    assert.equal(store.isSessionRetiring(SID), false, 'a new run of the id is not fenced');

    const revived = await store.createDraft(draftInput(SID, 'revive-2'));
    assert.notEqual(revived.attachmentId, first.attachmentId, 'the revived run gets a new attachment id');
    assert.equal(store.draftRegistrySnapshot().find(row => row.attachmentId === first.attachmentId).state, 'orphaned',
      'the retired run keeps its orphaned draft — reopening never resurrects it');
    await store.flush();
    assert.equal(store.getStatus().journal.backlog, 0, 'the revived create is committed, not merely admitted');
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('reopening an id that was never fenced is a no-op and leaves other fences up', async () => {
  const dataDir = tempDataDir('noop');
  const store = await createMediaStore({ dataDir, projectEntry: async () => ({}), assertDraftOwner: () => 'local-test' });
  const neverFenced = 'session-never-fenced';
  const other = 'session-other';
  try {
    assert.deepEqual(await store.reopenSessionDrafts(neverFenced), {
      sessionId: neverFenced, reopened: false, waitedForRetirement: false, retirementFailed: false,
    });
    await store.orphanSessionDrafts(other);
    assert.equal(store.isSessionRetiring(other), true);
    assert.deepEqual(await store.reopenSessionDrafts(neverFenced), {
      sessionId: neverFenced, reopened: false, waitedForRetirement: false, retirementFailed: false,
    });
    assert.equal(store.isSessionRetiring(other), true, "another session's fence is untouched by this reopen");
    await assert.rejects(store.reopenSessionDrafts(''), error => error?.code === 'CTM_DRAFT_SESSION_REQUIRED');
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Reopen JOINS an in-flight retirement (it never cuts the fence -> drain -> orphan ->
// projection ordering short), and reports a failed retirement instead of throwing it at the caller.
// ---------------------------------------------------------------------------------------------

test('a reopen issued while the retirement is mid-projection settles only after it', async () => {
  const dataDir = tempDataDir('inflight');
  const projected = [];
  let releaseOrphan = () => {};
  const orphanGate = new Promise(resolve => { releaseOrphan = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      projected.push(`${entry.kind}:${entry.draft?.state || ''}`);
      if (entry.draft?.state === 'orphaned') await orphanGate;
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    await store.createDraft(draftInput(SID, 'inflight-1'));
    const orphaning = store.orphanSessionDrafts(SID);
    await waitFor(() => projected.includes('terminal-draft-state:orphaned'), { label: 'orphan projection started' });

    let reopenedSettled = false;
    const reopening = store.reopenSessionDrafts(SID).then(result => { reopenedSettled = true; return result; });
    await flushTurn();
    assert.equal(reopenedSettled, false, 'reopen must not settle while the retirement it joined is still running');
    assert.equal(store.isSessionRetiring(SID), true, 'the fence stays up until the retirement settles');

    releaseOrphan();
    const reopened = await reopening;
    assert.deepEqual(reopened, {
      sessionId: SID, reopened: true, waitedForRetirement: true, retirementFailed: false,
    });
    assert.equal(store.isSessionRetiring(SID), false);
    assert.deepEqual((await orphaning).orphaned.length, 1, 'the joined retirement still completed its own work');
  } finally {
    releaseOrphan();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a retirement whose projection fails is reported by reopen, which still resolves', async () => {
  const dataDir = tempDataDir('failed');
  const failure = Object.assign(new Error('injected projector failure'), { code: 'CTM_MEDIA_PROJECTION_INJECTED' });
  const projected = [];
  let releaseOrphan = () => {};
  const orphanGate = new Promise(resolve => { releaseOrphan = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      if (entry.draft?.state !== 'orphaned') return {};
      projected.push(`${entry.kind}:${entry.draft.state}`);
      await orphanGate;
      throw failure;
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    await store.createDraft(draftInput(SID, 'failed-1'));
    const orphaning = store.orphanSessionDrafts(SID);
    const retirementOutcome = orphaning.then(() => null, error => error);
    await waitFor(() => projected.length === 1, { label: 'orphan projection started' });

    const reopening = store.reopenSessionDrafts(SID);
    releaseOrphan();
    const reopened = await reopening;
    assert.deepEqual(reopened, {
      sessionId: SID, reopened: true, waitedForRetirement: true, retirementFailed: true,
    });
    assert.equal(store.isSessionRetiring(SID), false, 'the revived run is not held hostage by the failure');
    assert.equal(await retirementOutcome, failure, 'the retirement still reports its own failure');
  } finally {
    releaseOrphan();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The two call sites, driven through the shipped server modules.
// ---------------------------------------------------------------------------------------------

let saved;
let reopenCalls;
let diagnostics;
let workerOps;

before(() => {
  saved = {
    serverConfig: S.serverConfig,
    waitStateFp: S._waitStateFp,
    mediaStore: S._mediaStore,
    mediaWriteBehindEnabled: S._mediaWriteBehindEnabled,
    getSession: S.getSession,
    ctmDbClosing: S._ctmDbClosingForProcessExit,
    runCtmWorkerOp: runCtm._runCtmDbWorkerOp,
    prepareMediaStore: checkpointWal._prepareMediaStore,
    recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  };
});

after(() => {
  S.serverConfig = saved.serverConfig;
  S._waitStateFp = saved.waitStateFp;
  S._mediaStore = saved.mediaStore;
  S._mediaWriteBehindEnabled = saved.mediaWriteBehindEnabled;
  S.getSession = saved.getSession;
  S._ctmDbClosingForProcessExit = saved.ctmDbClosing;
  runCtm._runCtmDbWorkerOp = saved.runCtmWorkerOp;
  checkpointWal._prepareMediaStore = saved.prepareMediaStore;
  wsOutbound.recordSessionDiagnostic = saved.recordSessionDiagnostic;
});

function installServerSeams({ liveSession = null, reopenResult = null } = {}) {
  reopenCalls = [];
  diagnostics = [];
  workerOps = [];
  S.serverConfig = { CTM_RESUME_LIFECYCLE_V2: '0' };
  S._waitStateFp = { deleteSession: () => {}, deleteGeneration: () => {} };
  S._ctmDbClosingForProcessExit = false;
  S._mediaWriteBehindEnabled = true;
  S.getSession = id => (liveSession && id === liveSession.id ? liveSession : null);
  S._mediaStore = {
    orphanSessionDrafts: async () => ({ sessionId: '', orphaned: [] }),
    isSessionRetiring: () => false,
    reopenSessionDrafts: async (id) => {
      reopenCalls.push(id);
      return reopenResult || { sessionId: id, reopened: true, waitedForRetirement: false, retirementFailed: false };
    },
  };
  runCtm._runCtmDbWorkerOp = async (op, payload) => {
    workerOps.push({ op, payload });
    return { retired: true, op };
  };
  wsOutbound.recordSessionDiagnostic = (sessionId, event, details) => {
    diagnostics.push({ sessionId, event, details });
    return null;
  };
}

// Re-installed after every installServerSeams(): that call swaps in a FRESH store stub object, so a
// spy captured from a previous one stops observing the call the next retirement actually makes.
function countOrphanCalls() {
  const orphaned = [];
  S._mediaStore.orphanSessionDrafts = async (sessionId) => {
    orphaned.push(sessionId);
    return { sessionId, orphaned: [] };
  };
  return orphaned;
}

test("a committed generation reopens the fence even with CTM_RESUME_LIFECYCLE_V2='0'", async () => {
  installServerSeams();
  const session = { id: SID, _launchPlanGeneration: 2, _resumeAutoAnswerGeneration: 0 };
  waitState._retireResumeGenerationLocalState(session, { all: true });
  assert.deepEqual(reopenCalls, [SID], 'the per-committed-generation hook reopens synchronously');
  await waitFor(() => diagnostics.length === 1, { label: 'image-draft-fence-reopened recorded' });
  assert.deepEqual(diagnostics[0], {
    sessionId: SID,
    event: 'image-draft-fence-reopened',
    details: { waitedForRetirement: false, retirementFailed: false },
  });

  reopenCalls.length = 0;
  diagnostics.length = 0;
  waitState._retireResumeGenerationLocalState(session);
  waitState._retireResumeGenerationLocalState(session, {});
  await flushTurn();
  assert.deepEqual(reopenCalls, [], 'the non-`all` callers must not reopen the fence');
  assert.deepEqual(diagnostics, []);

  reopenCalls.length = 0;
  waitState._retireResumeGenerationLocalState(session, { all: true });
  assert.deepEqual(reopenCalls, [SID], 'the freeze-flag early return is downstream of the reopen');
});

test('a reopen that found no fence and no retirement records no diagnostic', async () => {
  installServerSeams({ reopenResult: { sessionId: SID, reopened: false, waitedForRetirement: false, retirementFailed: false } });
  waitState._retireResumeGenerationLocalState({ id: SID }, { all: true });
  await flushTurn();
  assert.deepEqual(reopenCalls, [SID]);
  assert.deepEqual(diagnostics, [], 'nothing was fenced, so nothing is announced');
});

test('a retirement triggered by a superseded run never touches the live run', async () => {
  const exitingRun = { id: SID, _launchPlanGeneration: 1 };
  const liveRun = { id: SID, _launchPlanGeneration: 2 };
  installServerSeams({ liveSession: liveRun });
  const orphaned = countOrphanCalls();

  const superseded = await getHeadless._retireStartupTaskOnDbOwner(SID, 'session-exit', { exitingSession: exitingRun });
  assert.deepEqual(superseded, { retired: false, skipped: 'superseded-run' });
  assert.deepEqual(orphaned, [], 'a superseded retirement never fences/orphans through the store');
  assert.deepEqual(workerOps, [], 'and never runs the retireStartupTask worker op');

  // The live run IS the exiting run: unchanged behaviour, retirement proceeds.
  const sameRun = await getHeadless._retireStartupTaskOnDbOwner(SID, 'session-exit', { exitingSession: liveRun });
  assert.deepEqual(sameRun, { retired: true, op: 'retireStartupTask' });
  assert.deepEqual(orphaned, [SID]);
  assert.equal(workerOps.length, 1);

  // No live session under that id (already destroyed): unchanged behaviour too.
  installServerSeams({ liveSession: null });
  const orphanedAfterDestroy = countOrphanCalls();
  const gone = await getHeadless._retireStartupTaskOnDbOwner(SID, 'session-exit', { exitingSession: exitingRun });
  assert.deepEqual(gone, { retired: true, op: 'retireStartupTask' });
  assert.deepEqual(orphanedAfterDestroy, [SID]);

  // Callers that do not know their run (no `exitingSession`) behave exactly as before this change.
  installServerSeams({ liveSession: liveRun });
  const orphanedAnonymous = countOrphanCalls();
  const anonymous = await getHeadless._retireStartupTaskOnDbOwner(SID, 'startup-task-retire');
  assert.deepEqual(anonymous, { retired: true, op: 'retireStartupTask' });
  assert.deepEqual(orphanedAnonymous, [SID]);
});

test('the guard is re-checked after the media-store preparation await', async () => {
  const exitingRun = { id: SID, _launchPlanGeneration: 1 };
  const liveRun = { id: SID, _launchPlanGeneration: 2 };
  installServerSeams({ liveSession: exitingRun });
  const orphaned = countOrphanCalls();
  const store = S._mediaStore;
  S._mediaStore = null;
  checkpointWal._prepareMediaStore = async () => {
    // A new run of the id commits while the store is being prepared — exactly the superseded-run race.
    S.getSession = id => (id === SID ? liveRun : null);
    return store;
  };

  const superseded = await getHeadless._retireStartupTaskOnDbOwner(SID, 'session-exit', { exitingSession: exitingRun });
  assert.deepEqual(superseded, { retired: false, skipped: 'superseded-run' });
  assert.deepEqual(orphaned, [], 'the late retirement must not orphan the newer live run');
  assert.deepEqual(workerOps, []);
});
