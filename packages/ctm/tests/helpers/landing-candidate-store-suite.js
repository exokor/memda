'use strict';
// Durable candidate reservation suite.
// Registered from tests-integration/landing-queue-abuse.test.js — require + call only there — because
// these cases build REAL throwaway landing roots and inject filesystem faults through the store's own
// `fsImpl` seam. Every case drives the production APIs (candidate-store, eventual-state); no fixture
// re-implements a rule the modules already own, and no production service, gate or ref is touched.
//
// Faults are injected by PATH, not by counting calls: a case fails the fsync of one specific thing (the
// record's temp file, the record directory entry, the progress file, the progress directory entry, or
// the directory-create boundary), so the case name says what broke and the assertion is about the
// observable outcome — thrown error, bytes on disk, progress revision and disposition.

const { describe, test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const store = require('../../lib/landing/candidate-store');
const eventual = require('../../lib/landing/eventual-state');

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

const digest = (label) => crypto.createHash('sha256').update(label, 'utf8').digest('hex');
const oid = (label) => digest(label).slice(0, 40);

function world(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cand-store-${label}-`));
  tmpDirs.push(root);
  return root;
}

// An enrolled v2 progress record at revision 1: publisher, generation 1, one integrated OID, a pending
// watermark through that OID, and a debt list the candidate has to match exactly.
function enroll(root, overrides = {}) {
  const integrated = overrides.integratedOid || oid('integrated');
  return eventual.initializeProgress(root, {
    contract: 2,
    revision: 1,
    generation: 1,
    installationId: 'box-a-01',
    publisherId: 'box-a-01',
    engineRevision: 'engine-rev-1',
    mode: 'optimistic-main',
    integrationRef: 'refs/heads/main',
    validatedRef: 'refs/heads/validated/main',
    integratedOid: integrated,
    certifiedOid: null,
    publishedOid: null,
    debtBatchIds: [],
    activeCandidateId: null,
    pendingThroughOid: integrated,
    publication: 'held',
    enrollmentVersion: 2,
    ...overrides,
  });
}

function candidateFor(progress, overrides = {}) {
  return {
    contract: 1,
    id: 'cand-1',
    generation: progress.generation,
    baseCertifiedOid: progress.certifiedOid,
    oid: progress.integratedOid,
    tree: oid('tree'),
    policyDigest: digest('policy'),
    toolchainDigest: digest('toolchain'),
    planDigest: digest('plan'),
    requiredProfiles: ['linux-x64'],
    jobPins: [{ jobId: 'job-1', tip: oid('tip') }],
    debtBatchIds: [...progress.debtBatchIds],
    engineRevision: progress.engineRevision,
    runIds: ['run-1'],
    state: 'queued',
    ...overrides,
  };
}

function refuses(code, run) {
  assert.throws(run, (error) => {
    assert.strictEqual(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

const readRaw = (root, id) => fs.readFileSync(store.candidateFile(root, id), 'utf8');

// Write a record the way a healthy store would, so a case can start from a durable orphan.
function plantRecord(root, candidate) {
  fs.mkdirSync(store.candidatesDir(root), { recursive: true, mode: 0o700 });
  fs.writeFileSync(store.candidateFile(root, candidate.id), `${JSON.stringify(candidate)}\n`, { mode: 0o600 });
}

function progressWith(progress, overrides) {
  return { ...progress, revision: progress.revision + 1, ...overrides };
}

// --- fault injection ------------------------------------------------------------------------------

// An fs that fails the fsync of exactly one named thing. Every open is remembered, so a predicate can
// name a directory entry or the temp file a durable write is about to rename.
function fsFaultOn(failOn) {
  const opened = new Map();
  return Object.assign(Object.create(fs), {
    openSync(target, flags, mode) {
      const fd = fs.openSync(target, flags, mode);
      opened.set(fd, String(target));
      return fd;
    },
    fsyncSync(fd) {
      const target = opened.get(fd);
      if (failOn(target)) {
        const error = new Error(`injected fsync failure for ${target}`);
        error.code = 'EIO';
        throw error;
      }
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      opened.delete(fd);
      return fs.closeSync(fd);
    },
  });
}

// Records WHICH paths were opened for syncing, so a replay case can assert that durability was
// re-established for the specific file and directory it is about.
function fsRecorder() {
  const opened = [];
  return {
    opened,
    fsImpl: Object.assign(Object.create(fs), {
      openSync(target, flags, mode) {
        opened.push(String(target));
        return fs.openSync(target, flags, mode);
      },
    }),
  };
}

// A fault armed by CAUSALITY, never by call counts or by a directory guess: the fsync that follows the
// successful RENAME of `armedFile` onto its final name fails. The store fsyncs that same parent
// directory while it creates the candidates directory — before any record exists — so "fail this path"
// would fire at the wrong boundary; only the rename proves the write reached that point.
function fsAfterRenameOf(armedFile, dir) {
  const opened = new Map();
  let armed = false;
  return Object.assign(Object.create(fs), {
    openSync(target, flags, mode) {
      const fd = fs.openSync(target, flags, mode);
      opened.set(fd, String(target));
      return fd;
    },
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (String(to) === armedFile) armed = true;
    },
    fsyncSync(fd) {
      const target = opened.get(fd);
      if (armed && target === dir) {
        armed = false;
        const error = new Error(`injected fsync failure after renaming ${armedFile}`);
        error.code = 'EIO';
        throw error;
      }
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      opened.delete(fd);
      return fs.closeSync(fd);
    },
  });
}

// The PRE-rename boundary for one specific durable write: armed by the open of the temp file that write
// creates beside `targetFile`, so it cannot fire for another file's write in the same directory.
function fsTempFaultFor(targetFile) {
  const opened = new Map();
  const dir = path.dirname(targetFile);
  const prefix = path.join(dir, `.${path.basename(targetFile)}.`);
  return Object.assign(Object.create(fs), {
    openSync(target, flags, mode) {
      const name = String(target);
      const fd = fs.openSync(target, flags, mode);
      opened.set(fd, name.startsWith(prefix) && name.endsWith('.tmp'));
      return fd;
    },
    fsyncSync(fd) {
      if (opened.get(fd) === true) {
        opened.set(fd, false);
        const error = new Error(`injected fsync failure for the temp of ${targetFile}`);
        error.code = 'EIO';
        throw error;
      }
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      opened.delete(fd);
      return fs.closeSync(fd);
    },
  });
}

// The fsync boundaries a durable write crosses, by the path they touch. The progress write's own two
// boundaries are armed by causality (above) because its directory is also the candidates directory's
// parent, which the store fsyncs before it writes anything.
const recordTemp = (root) => (target) => path.dirname(target) === store.candidatesDir(root);
const recordEntry = (root) => (target) => target === store.candidatesDir(root);
const createEntry = (root) => (target) => target === path.dirname(store.candidatesDir(root));

// A re-fsync that fails BOTH its fsync and the close of the same descriptor: the primary durability
// failure and a secondary cleanup failure the store has to keep, not swallow. The descriptor is really
// closed, so the fault is about the reported errors, not about leaking a handle.
function fsFaultSyncAndClose(file) {
  const opened = new Map();
  const close = (fd, fail) => {
    opened.delete(fd);
    fs.closeSync(fd);
    if (!fail) return;
    const error = new Error(`injected close failure for ${file}`);
    error.code = 'EIO';
    throw error;
  };
  return Object.assign(Object.create(fs), {
    openSync(target, flags, mode) {
      const fd = fs.openSync(target, flags, mode);
      opened.set(fd, String(target));
      return fd;
    },
    fsyncSync(fd) {
      if (opened.get(fd) === file) {
        const error = new Error(`injected fsync failure for ${file}`);
        error.code = 'EIO';
        throw error;
      }
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      return close(fd, opened.get(fd) === file);
    },
  });
}

function catches(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail('expected a failure');
}

function registerLandingCandidateStoreSuite() {
  describe('candidate store: reservation', () => {
    test('a reservation writes the record durably, publishes the pointer once and is idempotent', () => {
      const root = world('reserve');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const first = store.reserveCandidate(root, candidate);
      assert.strictEqual(first.disposition, 'reserved');
      assert.deepStrictEqual(first.candidate, candidate);
      assert.strictEqual(first.progress.activeCandidateId, 'cand-1');
      assert.strictEqual(first.progress.pendingThroughOid, null, 'the pending watermark is consumed once');
      assert.strictEqual(first.progress.revision, progress.revision + 1, 'the revision advances exactly once');
      assert.strictEqual(first.progress.certifiedOid, null, 'a reservation never certifies');
      const bytes = readRaw(root, 'cand-1');
      const replay = store.reserveCandidate(root, candidate);
      assert.strictEqual(replay.disposition, 'replayed');
      assert.strictEqual(readRaw(root, 'cand-1'), bytes, 'an exact replay does not rewrite the record');
      assert.strictEqual(replay.progress.revision, first.progress.revision, 'and does not advance progress');
    });

    test('100 newer descriptors stay busy while integration advances, and the active record never changes', () => {
      const root = world('busy');
      enroll(root);
      store.reserveCandidate(root, candidateFor(eventual.readProgress(root)));
      const bytes = readRaw(root, 'cand-1');
      let progress = eventual.readProgress(root);
      for (let index = 0; index < 100; index += 1) {
        // Integration really moves on beneath the active run: a new OID, a new pending watermark, a new
        // generation — which is exactly why an arrival must NOT be validated against a live candidate.
        const integrated = oid(`integrated-${index}`);
        progress = eventual.replaceProgress(root, progress.revision, progressWith(progress, {
          generation: progress.generation + 1,
          integratedOid: integrated,
          pendingThroughOid: integrated,
        }));
        const newer = candidateFor(progress, { id: `cand-newer-${index}`, runIds: [`run-${index}`] });
        const result = store.reserveCandidate(root, newer);
        assert.strictEqual(result.disposition, 'busy', `arrival ${index} is busy, not a refusal`);
        assert.strictEqual(result.candidate.id, 'cand-1', 'the active snapshot is returned, never replaced');
      }
      assert.strictEqual(readRaw(root, 'cand-1'), bytes, 'the active record is byte-identical after 100 arrivals');
      assert.strictEqual(eventual.readProgress(root).activeCandidateId, 'cand-1');
      assert.deepStrictEqual(fs.readdirSync(store.candidatesDir(root)), ['cand-1.json'], 'no arrival writes a second record');
    });

    test('a re-serialized record with reordered keys is the same record, not a collision', () => {
      const root = world('reorder');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      store.reserveCandidate(root, candidate);
      const reordered = {
        state: candidate.state,
        runIds: candidate.runIds,
        engineRevision: candidate.engineRevision,
        debtBatchIds: candidate.debtBatchIds,
        jobPins: candidate.jobPins.map(({ tip, jobId }) => ({ tip, jobId })),
        requiredProfiles: candidate.requiredProfiles,
        planDigest: candidate.planDigest,
        toolchainDigest: candidate.toolchainDigest,
        policyDigest: candidate.policyDigest,
        tree: candidate.tree,
        oid: candidate.oid,
        baseCertifiedOid: candidate.baseCertifiedOid,
        generation: candidate.generation,
        id: candidate.id,
        contract: candidate.contract,
      };
      assert.notDeepStrictEqual(Object.keys(reordered), Object.keys(candidate), 'the key order differs');
      assert.notDeepStrictEqual(Object.keys(reordered.jobPins[0]), Object.keys(candidate.jobPins[0]));
      assert.strictEqual(store.reserveCandidate(root, reordered).disposition, 'replayed');
    });

    test('an existing record with other content is a collision — on the active path and on the orphan path', () => {
      const activeRoot = world('collide-active');
      const progress = enroll(activeRoot);
      store.reserveCandidate(activeRoot, candidateFor(progress, { planDigest: digest('plan-a') }));
      refuses('candidate_collision', () => store.reserveCandidate(activeRoot, candidateFor(progress, { planDigest: digest('plan-b') })));
      assert.strictEqual(JSON.parse(readRaw(activeRoot, 'cand-1')).planDigest, digest('plan-a'), 'the recorded bytes survive');

      const orphanRoot = world('collide-orphan');
      const orphanProgress = enroll(orphanRoot);
      plantRecord(orphanRoot, candidateFor(orphanProgress, { planDigest: digest('plan-a') }));
      refuses('candidate_collision', () => store.reserveCandidate(orphanRoot, candidateFor(orphanProgress, { planDigest: digest('plan-b') })));
      assert.strictEqual(eventual.readProgress(orphanRoot).revision, 1, 'a collision publishes nothing');
    });

    test('a follower, an unenrolled root, a drifted generation, OID, debt or engine all refuse', () => {
      const cases = [
        ['candidate_not_publisher', { publisherId: 'other-box' }, () => ({})],
        ['candidate_generation_mismatch', {}, () => ({ generation: 2 })],
        ['candidate_engine_mismatch', {}, () => ({ engineRevision: 'engine-rev-2' })],
        ['candidate_oid_mismatch', {}, () => ({ oid: oid('other') })],
        ['candidate_base_mismatch', {}, () => ({ baseCertifiedOid: oid('other') })],
        ['candidate_debt_mismatch', {}, () => ({ debtBatchIds: ['b-1'] })],
      ];
      for (const [code, progressOverrides, candidateOverrides] of cases) {
        const root = world(code);
        const progress = enroll(root, progressOverrides);
        refuses(code, () => store.reserveCandidate(root, candidateFor(progress, candidateOverrides(progress))));
      }
      const unenrolled = world('unenrolled');
      refuses('progress_not_initialized', () => store.reserveCandidate(unenrolled, candidateFor({
        generation: 1, integratedOid: oid('integrated'), certifiedOid: null, debtBatchIds: [], engineRevision: 'engine-rev-1',
      })));
    });

    test('a freeze with no pending work through its own OID refuses', () => {
      const root = world('nowork');
      const progress = enroll(root, { pendingThroughOid: null });
      refuses('candidate_freeze_mismatch', () => store.reserveCandidate(root, candidateFor(progress)));
    });
  });

  describe('candidate store: durability faults', () => {
    test('a record-fsync failure reports invisible-and-unknown, leaves no record and no pointer', () => {
      const root = world('fault-record');
      const progress = enroll(root);
      const failure = catches(() => store.reserveCandidate(root, candidateFor(progress), { fsImpl: fsFaultOn(recordTemp(root)) }));
      assert.strictEqual(failure.writeVisible, false, 'the temp file was discarded, so nothing of ours is visible');
      assert.strictEqual(failure.durability, 'unknown');
      assert.strictEqual(store.readCandidate(root, 'cand-1'), null);
      assert.strictEqual(eventual.readProgress(root).revision, progress.revision, 'no pointer was published');
    });

    test('a record directory-entry fsync failure leaves the exact bytes visible and the pointer unpublished', () => {
      const root = world('fault-record-entry');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const failure = catches(() => store.reserveCandidate(root, candidate, { fsImpl: fsFaultOn(recordEntry(root)) }));
      assert.strictEqual(failure.writeVisible, true, 'the rename landed, so the EXACT intended bytes are readable');
      assert.strictEqual(failure.durability, 'unknown', 'visibility is not durability');
      assert.strictEqual(store.readCandidate(root, 'cand-1').id, 'cand-1', 'the orphan is left in place, never unlinked');
      assert.strictEqual(eventual.readProgress(root).activeCandidateId, null, 'no pointer was published');
      const retried = store.reserveCandidate(root, candidate);
      assert.strictEqual(retried.disposition, 'replayed');
      assert.strictEqual(retried.progress.activeCandidateId, 'cand-1');
      assert.strictEqual(retried.progress.pendingThroughOid, null);
      assert.strictEqual(retried.progress.revision, progress.revision + 1, 'the pointer is published exactly once');
    });

    test('a directory-create fsync failure publishes nothing, and the retry re-fsyncs that entry', () => {
      const root = world('fault-create');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const failure = catches(() => store.reserveCandidate(root, candidate, { fsImpl: fsFaultOn(createEntry(root)) }));
      assert.ok(failure !== null, 'the directory fsync failure propagates');
      assert.strictEqual(store.readCandidate(root, 'cand-1'), null, 'nothing was published');
      assert.strictEqual(eventual.readProgress(root).activeCandidateId, null);
      const recorder = fsRecorder();
      const retried = store.reserveCandidate(root, candidate, { fsImpl: recorder.fsImpl });
      assert.strictEqual(retried.disposition, 'reserved');
      assert.ok(
        recorder.opened.includes(path.dirname(store.candidatesDir(root))),
        'the retry re-fsyncs the EXISTING directory entry rather than assuming an earlier attempt made it durable',
      );
      assert.strictEqual(retried.progress.activeCandidateId, 'cand-1');
    });

    test('a progress directory-entry fsync failure is retried as an active replay without a revision advance', () => {
      const root = world('fault-progress-entry');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const failure = catches(() => store.reserveCandidate(root, candidate, {
        fsImpl: fsAfterRenameOf(eventual.progressFile(root), eventual.progressDir(root)),
      }));
      assert.strictEqual(failure.candidateDurable, true, 'the candidate itself is durable; only the pointer is unconfirmed');
      assert.strictEqual(eventual.readProgress(root).activeCandidateId, 'cand-1', 'the rename landed');
      assert.strictEqual(eventual.readProgress(root).revision, progress.revision + 1, 'the pointer write got as far as its rename');
      const recorder = fsRecorder();
      const replay = store.reserveCandidate(root, candidate, { fsImpl: recorder.fsImpl });
      assert.strictEqual(replay.disposition, 'replayed');
      assert.strictEqual(replay.progress.revision, progress.revision + 1, 'the revision does not advance a second time');
      assert.ok(recorder.opened.includes(store.candidateFile(root, 'cand-1')), 'the replay re-fsyncs the record');
      assert.ok(recorder.opened.includes(eventual.progressFile(root)), 'and the pointer it just re-read');
    });

    test('a progress-file fsync failure before its rename leaves no pointer, and the retry publishes it once', () => {
      const root = world('fault-progress-temp');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const failure = catches(() => store.reserveCandidate(root, candidate, {
        fsImpl: fsTempFaultFor(eventual.progressFile(root)),
      }));
      assert.strictEqual(failure.candidateDurable, true, 'the candidate itself is durable; the pointer never landed');
      assert.strictEqual(eventual.readProgress(root).activeCandidateId, null, 'the pre-rename failure publishes no pointer');
      assert.strictEqual(eventual.readProgress(root).revision, progress.revision, 'and does not advance the revision');
      assert.strictEqual(store.readCandidate(root, 'cand-1').id, 'cand-1', 'the durable orphan stays for the retry');
      const retried = store.reserveCandidate(root, candidate);
      assert.strictEqual(retried.disposition, 'replayed');
      assert.strictEqual(retried.progress.activeCandidateId, 'cand-1');
      assert.strictEqual(retried.progress.pendingThroughOid, null);
      assert.strictEqual(retried.progress.revision, progress.revision + 1, 'the pointer is published exactly once');
    });

    test('a refsync whose descriptor close also fails keeps the durability error and the cleanup error', () => {
      const root = world('fault-refsync-close');
      const progress = enroll(root);
      const candidate = candidateFor(progress);
      const first = store.reserveCandidate(root, candidate);
      assert.strictEqual(first.disposition, 'reserved');
      const failure = catches(() => store.reserveCandidate(root, candidate, {
        fsImpl: fsFaultSyncAndClose(store.candidateFile(root, 'cand-1')),
      }));
      assert.strictEqual(failure.code, 'candidate_durability', 'the primary failure is still the typed durability refusal');
      assert.match(failure.cause.message, /injected fsync failure/, 'the original durability cause stays attached');
      assert.ok(failure.cleanupError, 'the secondary cleanup failure is reported, never swallowed');
      assert.match(failure.cleanupError.message, /injected close failure/);
      assert.strictEqual(store.readCandidate(root, 'cand-1').state, 'queued', 'a failed refsync certifies nothing');
      assert.strictEqual(eventual.readProgress(root).revision, first.progress.revision, 'and advances no progress');
      const retried = store.reserveCandidate(root, candidate);
      assert.strictEqual(retried.disposition, 'replayed');
      assert.strictEqual(retried.progress.revision, first.progress.revision, 'the retry advances nothing either');
    });

    test('a transition whose directory fsync failed is repaired by the replay, not by a second state change', () => {
      const root = world('fault-transition');
      const progress = enroll(root);
      store.reserveCandidate(root, candidateFor(progress));
      const failure = catches(() => store.transitionCandidate(root, 'cand-1', 'queued', 'running', { fsImpl: fsFaultOn(recordEntry(root)) }));
      assert.ok(failure !== null, 'the transition write failure propagates');
      assert.strictEqual(store.readCandidate(root, 'cand-1').state, 'running', 'the rename landed');
      const recorder = fsRecorder();
      const replay = store.transitionCandidate(root, 'cand-1', 'queued', 'running', { fsImpl: recorder.fsImpl });
      assert.strictEqual(replay.disposition, 'replayed');
      assert.strictEqual(replay.changed, false);
      assert.ok(recorder.opened.includes(store.candidateFile(root, 'cand-1')), 'the replay re-fsyncs the record it refuses to rewrite');
    });
  });

  describe('candidate store: reading', () => {
    test('a missing record is null, and a corrupt, symlinked or world-readable one is a typed refusal', () => {
      const root = world('read');
      const progress = enroll(root);
      assert.strictEqual(store.readCandidate(root, 'absent'), null, 'nothing stored yet');
      assert.strictEqual(store.readCandidate(path.join(root, 'nowhere'), 'cand-1'), null, 'no eventual directory');
      const target = path.join(root, 'planted.json');
      fs.writeFileSync(target, `${JSON.stringify(candidateFor(progress))}\n`, { mode: 0o600 });
      fs.mkdirSync(store.candidatesDir(root), { recursive: true, mode: 0o700 });
      fs.writeFileSync(store.candidateFile(root, 'cand-1'), '{ not json', { mode: 0o600 });
      refuses('candidate_corrupt', () => store.readCandidate(root, 'cand-1'));
      fs.rmSync(store.candidateFile(root, 'cand-1'));
      fs.symlinkSync(target, store.candidateFile(root, 'cand-1'));
      refuses('candidate_unreadable', () => store.readCandidate(root, 'cand-1'));
      fs.rmSync(store.candidateFile(root, 'cand-1'));
      fs.writeFileSync(store.candidateFile(root, 'cand-1'), `${JSON.stringify(candidateFor(progress))}\n`, { mode: 0o644 });
      fs.chmodSync(store.candidateFile(root, 'cand-1'), 0o644); // umask-proof: the nightly's 0077 masks 0644 to 0600
      refuses('candidate_permissions', () => store.readCandidate(root, 'cand-1'));
      fs.rmSync(store.candidateFile(root, 'cand-1'));
      assert.strictEqual(store.readCandidate(root, 'cand-1'), null, 'a read never heals or invents');
      refuses('candidate_id_invalid', () => store.readCandidate(root, '../escape'));
      refuses('root_invalid', () => store.readCandidate('relative/root', 'cand-1'));
    });

    test('a symlinked candidates directory or eventual ancestor is refused, never followed', () => {
      const linked = world('link-dir');
      enroll(linked);
      const elsewhere = path.join(linked, 'elsewhere');
      fs.mkdirSync(elsewhere, { mode: 0o700 });
      fs.symlinkSync(elsewhere, store.candidatesDir(linked));
      refuses('candidates_unreadable', () => store.readCandidate(linked, 'cand-1'));

      const ancestor = world('link-ancestor');
      enroll(ancestor);
      fs.rmSync(path.join(ancestor, 'eventual'), { recursive: true, force: true });
      fs.mkdirSync(path.join(ancestor, 'real-eventual'), { mode: 0o700 });
      fs.symlinkSync(path.join(ancestor, 'real-eventual'), path.join(ancestor, 'eventual'));
      refuses('candidates_unreadable', () => store.readCandidate(ancestor, 'cand-1'));
    });

    test('a progress pointer naming a candidate that is not on disk is typed corruption', () => {
      const root = world('orphan-pointer');
      const progress = enroll(root);
      fs.mkdirSync(store.candidatesDir(root), { recursive: true, mode: 0o700 });
      eventual.replaceProgress(root, progress.revision, progressWith(progress, { activeCandidateId: 'cand-gone' }));
      refuses('candidate_active_missing', () => store.reserveCandidate(root, candidateFor(progress, { id: 'cand-gone' })));
    });
  });

  describe('candidate store: state transitions', () => {
    test('only the frozen ladder moves, and identity/content cannot change', () => {
      const root = world('transition');
      const progress = enroll(root);
      store.reserveCandidate(root, candidateFor(progress));
      const running = store.transitionCandidate(root, 'cand-1', 'queued', 'running');
      assert.strictEqual(running.disposition, 'transitioned');
      assert.strictEqual(running.candidate.state, 'running');
      assert.strictEqual(running.candidate.oid, progress.integratedOid, 'content is untouched');
      const replay = store.transitionCandidate(root, 'cand-1', 'queued', 'running');
      assert.strictEqual(replay.disposition, 'replayed', 'the same transition replayed is idempotent');
      assert.strictEqual(store.transitionCandidate(root, 'cand-1', 'running', 'repairing').candidate.state, 'repairing');
      assert.strictEqual(store.transitionCandidate(root, 'cand-1', 'repairing', 'superseded').candidate.state, 'superseded');
    });

    test('a refused transition, a stale expectation and a reopened terminal state all refuse', () => {
      const root = world('refuse');
      const progress = enroll(root);
      store.reserveCandidate(root, candidateFor(progress));
      refuses('candidate_transition_refused', () => store.transitionCandidate(root, 'cand-1', 'queued', 'certified'));
      refuses('candidate_transition_refused', () => store.transitionCandidate(root, 'cand-1', 'running', 'queued'));
      refuses('candidate_transition_invalid', () => store.transitionCandidate(root, 'cand-1', 'queued', 'published'));
      store.transitionCandidate(root, 'cand-1', 'queued', 'running');
      refuses('candidate_state_conflict', () => store.transitionCandidate(root, 'cand-1', 'queued', 'superseded'));
      store.transitionCandidate(root, 'cand-1', 'running', 'certified');
      refuses('candidate_transition_refused', () => store.transitionCandidate(root, 'cand-1', 'certified', 'running'));
      refuses('candidate_missing', () => store.transitionCandidate(root, 'cand-absent', 'queued', 'running'));
      assert.strictEqual(store.readCandidate(root, 'cand-1').state, 'certified');
    });

    test('a transition never touches progress, debt or publication', () => {
      const root = world('no-progress-write');
      const progress = enroll(root, { debtBatchIds: [] });
      store.reserveCandidate(root, candidateFor(progress));
      const before = eventual.readProgress(root);
      store.transitionCandidate(root, 'cand-1', 'queued', 'running');
      store.transitionCandidate(root, 'cand-1', 'running', 'certified');
      assert.deepStrictEqual(eventual.readProgress(root), before, 'storage is not authorization: progress is byte-identical');
    });
  });
}

module.exports = { registerLandingCandidateStoreSuite };
