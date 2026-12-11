'use strict';
// Durable-store test group,
// registered from tests-integration/landing-queue-abuse.test.js so that suite keeps file-size headroom.
// The suite's file-size ceiling is per FILE, and this group is ~45% of it: it lives here, in the same
// process and the same tier, and the abuse suite requires this module to register it. Nothing was
// skipped, compacted or re-tiered by the extraction — the bodies below are the originals.
//
// These cases drive the REAL production APIs — lib/landing/journal.js and lib/landing/eventual-state.js
// — against throwaway landing roots, with filesystem faults injected through each module's own
// `fsImpl` seam. Nothing here is a test mirror: no fixture re-implements a rule the module already
// owns. Every case is synchronous and clock-free — the modules have no clock, no timer and no child
// process — so each wait is a direct call.

const { describe, test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

(() => {
  const journal = require('../../lib/landing/journal');
  const eventual = require('../../lib/landing/eventual-state');
  const landingState = require('../../lib/landing/state');

  const OID_A = 'a'.repeat(40);
  const OID_B = 'b'.repeat(40);
  const OID_C = 'c'.repeat(40);
  const OID_64 = 'd'.repeat(64);
  const OID_E = 'e'.repeat(40);

  function root() {
    return mkTmp('landing-eventual-');
  }

  // The exact call shape of appendIntent: intentId rides ALONG the event and is moved into the record
  // envelope by the module.
  function intentInput(overrides = {}) {
    return {
      intentId: 'intent-1',
      installationId: 'box-a-01',
      engineRevision: 'engine-rev-1',
      generation: 3,
      revision: 7,
      ref: 'refs/heads/main',
      oldOid: OID_A,
      newOid: OID_B,
      jobPins: [{ jobId: 'job-1', tip: OID_B }, { jobId: 'job-2', tip: OID_B }],
      debtBatchIds: ['debt-1'],
      ...overrides,
    };
  }

  function progressValue(overrides = {}) {
    return {
      contract: 2,
      revision: 1,
      generation: 1,
      installationId: 'box-a-01',
      publisherId: 'box-a-01',
      engineRevision: 'engine-rev-1',
      mode: 'optimistic-main',
      integrationRef: 'refs/heads/main',
      validatedRef: 'refs/heads/validated/main',
      integratedOid: null,
      certifiedOid: null,
      publishedOid: null,
      debtBatchIds: [],
      activeCandidateId: null,
      pendingThroughOid: null,
      publication: 'held',
      enrollmentVersion: 2,
      ...overrides,
    };
  }

  // The SAME intent values with their keys built in another order: the canonical form sorts object
  // keys, so this must still be recognized as the recorded intent.
  function reorderedIntent() {
    return {
      debtBatchIds: ['debt-1'],
      jobPins: [{ jobId: 'job-1', tip: OID_B }, { jobId: 'job-2', tip: OID_B }],
      newOid: OID_B,
      oldOid: OID_A,
      ref: 'refs/heads/main',
      revision: 7,
      generation: 3,
      engineRevision: 'engine-rev-1',
      installationId: 'box-a-01',
      intentId: 'intent-1',
    };
  }

  function capture(fn) {
    try {
      fn();
      return null;
    } catch (error) {
      return error;
    }
  }

  function codeOf(fn) {
    const error = capture(fn);
    assert.ok(error instanceof Error, 'expected a typed refusal');
    return error.code;
  }

  function accepted(fn) {
    const error = capture(fn);
    assert.strictEqual(error, null, `expected no refusal, got ${error && error.code}: ${error && error.message}`);
  }

  function recordNames(dir) {
    return fs.readdirSync(journal.journalDir(dir)).sort();
  }

  function mutexReleased(dir) {
    return !fs.existsSync(landingState.mutexPath(dir));
  }

  // The same shape the publication-store cases use: a real fs with the boundary calls instrumented,
  // so one fsync can be made to fail and the ordering is read back from the events.
  function faultFs(hooks = {}) {
    const fds = new Map();
    const events = [];
    const fsImpl = Object.create(fs);
    const kindOf = (flags) => (String(flags).includes('w') ? 'file' : 'dir');
    fsImpl.openSync = (file, flags, mode) => {
      const fd = fs.openSync(file, flags, mode);
      fds.set(fd, { file, flags, mode });
      events.push({ op: 'open', fd, file, kind: kindOf(flags) });
      return fd;
    };
    fsImpl.closeSync = (fd) => {
      events.push({ op: 'close', fd });
      return fs.closeSync(fd);
    };
    fsImpl.fsyncSync = (fd) => {
      const entry = fds.get(fd) || { file: null, flags: '' };
      const kind = kindOf(entry.flags);
      events.push({ op: 'fsync', fd, file: entry.file, kind });
      if (hooks.onFsync) hooks.onFsync({ fd, kind, file: entry.file });
      return fs.fsyncSync(fd);
    };
    fsImpl.renameSync = (from, to) => {
      events.push({ op: 'rename', from, to });
      return fs.renameSync(from, to);
    };
    fsImpl.unlinkSync = (file) => {
      events.push({ op: 'unlink', file });
      return fs.unlinkSync(file);
    };
    return { fsImpl, events };
  }

  // Fail the directory fsync of ONE directory (the record's own directory, after its rename), so the
  // "failure after the rename committed the bytes" boundary is the one under test.
  function failFsyncOf(dirSuffix, boom) {
    return faultFs({
      onFsync: ({ kind, file }) => {
        if (kind === 'dir' && String(file).endsWith(dirSuffix)) throw boom;
      },
    });
  }

  describe('journal: the append-only record chain', () => {
    test('writes an ordered hash chain, commits each file, and re-reads it', () => {
      const dir = root();
      const intent = journal.appendIntent(dir, intentInput());
      assert.strictEqual(intent.sequence, 1);
      assert.strictEqual(intent.kind, 'intent');
      assert.strictEqual(intent.previousDigest, null, 'the first record has no predecessor');
      assert.deepStrictEqual(Object.keys(intent), journal.RECORD_KEYS);
      assert.deepStrictEqual(Object.keys(intent.event), journal.INTENT_EVENT_KEYS,
        'intentId is moved into the envelope, never left in the event');
      assert.strictEqual(intent.digest, journal.recordDigest(intent));

      const retry = journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A });
      const committed = journal.appendOutcome(dir, 'intent-1', { status: 'committed', actualOid: OID_B });
      assert.deepStrictEqual([retry.sequence, committed.sequence], [2, 3]);
      assert.deepStrictEqual(Object.keys(retry.event), journal.OUTCOME_EVENT_KEYS);

      const read = journal.readJournal(dir);
      assert.deepStrictEqual(read.records.map((record) => record.sequence), [1, 2, 3]);
      assert.deepStrictEqual(read.records.map((record) => record.kind), ['intent', 'outcome', 'outcome']);
      assert.strictEqual(read.records[1].previousDigest, read.records[0].digest);
      assert.strictEqual(read.records[2].previousDigest, read.records[1].digest);
      assert.strictEqual(read.latestDigest, read.records[2].digest);
      assert.strictEqual(read.nextSequence, 4);

      // Each record is its own immutable file, named by its zero-padded sequence, and the bytes on
      // disk are the record the reader accepted.
      assert.deepStrictEqual(recordNames(dir), ['00000001.json', '00000002.json', '00000003.json']);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(journal.recordPath(dir, 2), 'utf8')), retry);
      assert.strictEqual(journal.canonical({ b: 1, a: [{ z: 1, y: 2 }] }), '{"a":[{"y":2,"z":1}],"b":1}');
      assert.ok(mutexReleased(dir), 'the public append releases the root mutex');
    });

    test('accepts a 64-wide intent and refuses an unsafe or malformed one', () => {
      const dir = root();
      const wide = journal.appendIntent(dir, intentInput({
        intentId: 'intent-64',
        oldOid: OID_64,
        newOid: OID_64,
        jobPins: [{ jobId: 'job-1', tip: OID_64 }],
      }));
      assert.strictEqual(wide.event.oldOid.length, 64);

      const missingRef = intentInput({ intentId: 'i2' });
      delete missingRef.ref;
      const cases = [
        ['an unknown field', intentInput({ intentId: 'i2', extra: true })],
        ['a missing field', missingRef],
        ['a ref that is not fully qualified', intentInput({ intentId: 'i2', ref: 'main' })],
        ['a ref with a path escape', intentInput({ intentId: 'i2', ref: 'refs/heads/../../main' })],
        ['a zero OID', intentInput({ intentId: 'i2', oldOid: '0'.repeat(40) })],
        ['OIDs of different widths', intentInput({ intentId: 'i2', newOid: OID_64 })],
        ['a zero generation', intentInput({ intentId: 'i2', generation: 0 })],
        ['a traversal id', intentInput({ intentId: 'i2', debtBatchIds: ['../etc/passwd'] })],
        ['a repeated debt id', intentInput({ intentId: 'i2', debtBatchIds: ['d1', 'd1'] })],
        ['repeated job pins', intentInput({ intentId: 'i2', jobPins: [{ jobId: 'j', tip: OID_A }, { jobId: 'j', tip: OID_B }] })],
        ['a pin with an unknown key', intentInput({ intentId: 'i2', jobPins: [{ jobId: 'j', tip: OID_A, extra: 1 }] })],
      ];
      for (const [label, value] of cases) {
        assert.strictEqual(codeOf(() => journal.appendIntent(dir, value)), 'journal_invalid', label);
      }
      assert.strictEqual(journal.readJournal(dir).records.length, 1, 'no refused intent was written');
    });

    test('replays an identical intent and refuses a changed one under the same id', () => {
      const dir = root();
      const first = journal.appendIntent(dir, intentInput());
      const again = journal.appendIntent(dir, reorderedIntent());
      assert.strictEqual(again.digest, first.digest, 'the ORIGINAL record is returned');
      assert.strictEqual(again.sequence, first.sequence);
      assert.strictEqual(journal.readJournal(dir).records.length, 1, 'a replay adds no record');
      assert.strictEqual(codeOf(() => journal.appendIntent(dir, intentInput({ generation: 4 }))), 'journal_intent_conflict');
      assert.strictEqual(codeOf(() => journal.appendIntent(dir, intentInput({
        jobPins: [{ jobId: 'job-2', tip: OID_B }, { jobId: 'job-1', tip: OID_B }],
      }))), 'journal_intent_conflict', 'a list order is content, not formatting');
      assert.strictEqual(journal.readJournal(dir).records.length, 1);
    });

    test('refuses an outcome with no intent, and one that misreports the intent ref', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'nobody', { status: 'committed', actualOid: OID_B })),
        'journal_intent_unknown');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'committed', actualOid: OID_A })),
        'journal_invalid', 'committed must observe newOid');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_B })),
        'journal_invalid', 'retry must observe oldOid');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'external_move', actualOid: OID_B })),
        'journal_invalid', 'external_move must observe neither');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'landed', actualOid: OID_C })),
        'journal_invalid');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_C })),
        'journal_invalid');
      assert.strictEqual(journal.readJournal(dir).records.length, 1);
    });

    test('permits every newly observed transition and refuses only a reversal of a terminal one', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      const retry = journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A });
      const replay = journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A });
      assert.strictEqual(replay.digest, retry.digest, 'the identical LATEST outcome is a replay');
      // The ref genuinely moved again: retry -> external_move -> retry -> external_move B.
      const moved = journal.appendOutcome(dir, 'intent-1', { status: 'external_move', actualOid: OID_C });
      const back = journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A });
      const elsewhere = journal.appendOutcome(dir, 'intent-1', { status: 'external_move', actualOid: OID_E });
      assert.deepStrictEqual([moved.sequence, back.sequence, elsewhere.sequence], [3, 4, 5]);
      assert.notStrictEqual(back.digest, retry.digest, 'a repeated observation is a NEW record, not a replay');
      assert.notStrictEqual(elsewhere.digest, moved.digest, 'a different external oid is a new record');

      const committed = journal.appendOutcome(dir, 'intent-1', { status: 'committed', actualOid: OID_B });
      assert.strictEqual(committed.sequence, 6, 'any non-terminal latest may be followed by committed');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'external_move', actualOid: OID_C })),
        'journal_terminal_conflict');
      assert.strictEqual(codeOf(() => journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A })),
        'journal_terminal_conflict', 'a historical matching outcome is NOT a replay after committed');
      assert.strictEqual(journal.appendOutcome(dir, 'intent-1', { status: 'committed', actualOid: OID_B }).sequence, 6,
        'the identical committed outcome is still an idempotent replay');
      assert.deepStrictEqual(journal.readJournal(dir).records.map((record) => record.sequence), [1, 2, 3, 4, 5, 6]);

      const view = journal.readIntent(dir, 'intent-1');
      assert.strictEqual(view.intent.sequence, 1);
      assert.deepStrictEqual(view.outcomes.map((record) => record.sequence), [2, 3, 4, 5, 6]);
      assert.strictEqual(view.latestOutcome.digest, committed.digest);
      assert.strictEqual(view.outcomes.filter((record) => record.event.status === 'retry').length, 2,
        'two observations of the same ref are two records');
      assert.strictEqual(journal.readIntent(dir, 'not-recorded'), null, 'an absent id is null, not an error');
    });

    test('classifies a failed durable write by re-reading, never by assuming a rollback', () => {
      const dir = root();
      const boom = new Error('injected-file-fsync');
      const beforeRename = faultFs({ onFsync: ({ kind }) => { if (kind === 'file') throw boom; } });
      const failed = capture(() => journal.appendIntent(dir, intentInput(), { fsImpl: beforeRename.fsImpl }));
      assert.strictEqual(failed, boom, 'the injected failure is rethrown unchanged');
      assert.strictEqual(failed.writeVisible, false, 'nothing landed before the rename');
      assert.strictEqual(failed.record, null);
      assert.strictEqual(failed.durability, 'unknown', 'a failed write never claims durability');
      assert.strictEqual(journal.readJournal(dir).records.length, 0);
      assert.ok(mutexReleased(dir), 'a failed append still releases the root mutex');

      // The failed attempt consumed no sequence: the next real append is record 1.
      assert.strictEqual(journal.appendIntent(dir, intentInput()).sequence, 1);

      const dir2 = root();
      const boom2 = new Error('injected-dir-fsync');
      const afterRename = failFsyncOf('journal', boom2);
      const ambiguous = capture(() => journal.appendIntent(dir2, intentInput(), { fsImpl: afterRename.fsImpl }));
      assert.strictEqual(ambiguous, boom2);
      assert.strictEqual(ambiguous.writeVisible, true, 'the rename made the record VISIBLE through the directory');
      assert.strictEqual(ambiguous.record.sequence, 1);
      assert.strictEqual(ambiguous.durability, 'unknown', 'visible is not durable: the directory fsync failed');
      assert.deepStrictEqual(journal.readJournal(dir2).records.map((record) => record.sequence), [1],
        'the reread finds exactly the record whose directory fsync failed');
      assert.ok(afterRename.events.some((event) => event.op === 'rename'));
      assert.ok(mutexReleased(dir2));
    });

    test('a replay re-establishes durability and refuses when it cannot, instead of authorizing a failed write', () => {
      // 1. The first append fails AFTER its rename: the record is visible, its directory fsync never
      //    happened, so no caller may treat it as usable intent.
      const dir = root();
      const write = new Error('injected-dir-fsync-on-write');
      const firstAttempt = failFsyncOf('journal', write);
      const failed = capture(() => journal.appendIntent(dir, intentInput(), { fsImpl: firstAttempt.fsImpl }));
      assert.strictEqual(failed, write);
      assert.strictEqual(failed.writeVisible, true);
      assert.strictEqual(failed.durability, 'unknown');

      // 2. The idempotent retry finds the record and must refsync file + directory before handing it
      //    back; that refresh fails too, so the retry refuses rather than authorize the failed write.
      const refresh = new Error('injected-dir-fsync-on-replay');
      const stillBroken = failFsyncOf('journal', refresh);
      const refused = capture(() => journal.appendIntent(dir, intentInput(), { fsImpl: stillBroken.fsImpl }));
      assert.strictEqual(refused, refresh, 'the refresh failure is surfaced, not swallowed');
      assert.strictEqual(journal.readJournal(dir).records.length, 1, 'none of this wrote a second record');
      assert.ok(mutexReleased(dir));

      // 3. A refresh that can fsync returns the SAME record — and the replay added nothing.
      const repaired = journal.appendIntent(dir, intentInput());
      assert.strictEqual(repaired.sequence, 1);
      assert.strictEqual(journal.readJournal(dir).records.length, 1);

      // 4. The same rule for an outcome replay: the intent is committed first, then its outcome is
      //    replayed through an fsImpl whose directory fsync fails.
      const dir2 = root();
      journal.appendIntent(dir2, intentInput());
      const outcomeBoom = new Error('injected-dir-fsync-on-outcome');
      const outcomeFs = failFsyncOf('journal', outcomeBoom);
      const outcomeFailed = capture(() => journal.appendOutcome(dir2, 'intent-1', { status: 'retry', actualOid: OID_A },
        { fsImpl: outcomeFs.fsImpl }));
      assert.strictEqual(outcomeFailed.writeVisible, true);
      const outcomeRefused = capture(() => journal.appendOutcome(dir2, 'intent-1', { status: 'retry', actualOid: OID_A },
        { fsImpl: failFsyncOf('journal', new Error('injected-replay-fsync')).fsImpl }));
      assert.strictEqual(outcomeRefused.code, undefined, 'an unwrapped fsync failure propagates unchanged');
      assert.match(outcomeRefused.message, /injected-replay-fsync/);
      assert.strictEqual(journal.readJournal(dir2).records.length, 2, 'the replay added no record');
      assert.strictEqual(journal.appendOutcome(dir2, 'intent-1', { status: 'retry', actualOid: OID_A }).sequence, 2,
        'with a working filesystem the identical replay returns the original record');
    });

    test('refuses a tampered record, an interior gap, a symlink and a stray name', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      journal.appendOutcome(dir, 'intent-1', { status: 'retry', actualOid: OID_A });
      journal.appendOutcome(dir, 'intent-1', { status: 'committed', actualOid: OID_B });

      const third = journal.recordPath(dir, 3);
      const original = fs.readFileSync(third, 'utf8');
      fs.writeFileSync(third, JSON.stringify({ ...JSON.parse(original), digest: 'f'.repeat(64) }));
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_corrupt', 'a tampered digest');
      fs.writeFileSync(third, original);
      assert.strictEqual(journal.readJournal(dir).records.length, 3, 'restoring the bytes restores the read');

      const second = journal.recordPath(dir, 2);
      const secondBytes = fs.readFileSync(second, 'utf8');
      fs.unlinkSync(second);
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_corrupt', 'an interior gap');
      fs.writeFileSync(second, secondBytes);
      assert.strictEqual(journal.readJournal(dir).records.length, 3, 'restoring the record restores the chain');

      fs.symlinkSync(journal.recordPath(dir, 1), journal.recordPath(dir, 4));
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_corrupt', 'a symlinked record');
      fs.unlinkSync(journal.recordPath(dir, 4));

      fs.writeFileSync(path.join(journal.journalDir(dir), '1.json'), original);
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_unexpected_entry', 'an unpadded name');
      fs.unlinkSync(path.join(journal.journalDir(dir), '1.json'));

      fs.writeFileSync(path.join(journal.journalDir(dir), 'notes.txt'), 'hello');
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_unexpected_entry', 'a non-record entry');
      fs.unlinkSync(path.join(journal.journalDir(dir), 'notes.txt'));
      assert.strictEqual(journal.readJournal(dir).records.length, 3);
    });

    test('ignores only the temp names its own writer creates, and never enrolls on a read', () => {
      const dir = root();
      assert.deepStrictEqual(journal.readJournal(dir), { records: [], latestDigest: null, nextSequence: 1 });
      assert.strictEqual(fs.existsSync(journal.journalDir(dir)), false, 'a read never creates the directory');

      // A mkdir that happened, then a crash before the first record: genuinely empty, so the next
      // append starts at sequence 1 rather than refusing a directory that holds no damage.
      fs.mkdirSync(journal.journalDir(dir));
      assert.deepStrictEqual(journal.readJournal(dir).records, []);
      journal.appendIntent(dir, intentInput());
      // writeDurableJson names its temp `.` + record name + `.` + 12 hex + `.tmp`; that shape is
      // skipped, so an interrupted write is neither mistaken for a record nor allowed to hide one.
      fs.writeFileSync(path.join(journal.journalDir(dir), '.00000002.json.abcdef123456.tmp'), '{"partial":');
      assert.strictEqual(journal.readJournal(dir).records.length, 1);
      fs.writeFileSync(path.join(journal.journalDir(dir), '.00000002.json.ZZZZZZZZZZZZ.tmp'), '{"partial":');
      assert.strictEqual(codeOf(() => journal.readJournal(dir)), 'journal_unexpected_entry',
        'only the writer temp naming is ignored');
    });
  });

  describe('journal: recoverIntent decides only from the observed oid', () => {
    test('maps new/old/other to committed/retry/external_move and returns the original pins', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      const recovered = journal.recoverIntent(dir, 'intent-1', OID_B);
      assert.strictEqual(recovered.disposition, 'committed');
      assert.strictEqual(recovered.replayed, false);
      assert.strictEqual(recovered.outcome.event.actualOid, OID_B);
      assert.deepStrictEqual(recovered.pinned.jobPins,
        [{ jobId: 'job-1', tip: OID_B }, { jobId: 'job-2', tip: OID_B }]);
      assert.deepStrictEqual(recovered.pinned.debtBatchIds, ['debt-1']);
      assert.deepStrictEqual(
        [recovered.pinned.ref, recovered.pinned.oldOid, recovered.pinned.newOid,
          recovered.pinned.generation, recovered.pinned.revision],
        ['refs/heads/main', OID_A, OID_B, 3, 7],
      );
      assert.deepStrictEqual(recovered.pinned.jobPins, recovered.intent.event.jobPins);

      // Replaying the same observation returns the SAME record and appends nothing.
      const replay = journal.recoverIntent(dir, 'intent-1', OID_B);
      assert.strictEqual(replay.replayed, true);
      assert.strictEqual(replay.outcome.digest, recovered.outcome.digest);

      const oldDir = root();
      journal.appendIntent(oldDir, intentInput());
      assert.strictEqual(journal.recoverIntent(oldDir, 'intent-1', OID_A).disposition, 'retry');

      const movedDir = root();
      journal.appendIntent(movedDir, intentInput());
      assert.strictEqual(journal.recoverIntent(movedDir, 'intent-1', OID_C).disposition, 'external_move');
    });

    test('refuses a stale installation or generation, and appends nothing', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_B, { generation: 4 })),
        'journal_stale_intent');
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_B, { installationId: 'other' })),
        'journal_stale_intent');
      accepted(() => journal.recoverIntent(dir, 'intent-1', OID_B, { generation: 3, installationId: 'box-a-01' }));
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'nobody', OID_B)), 'journal_intent_unknown');
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', 'HEAD')), 'journal_invalid');
      assert.strictEqual(journal.readJournal(dir).records.length, 2, 'only the accepted observation was appended');
    });

    test('never invents a completion: a ref that moved after committed is refused, not recorded', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      journal.recoverIntent(dir, 'intent-1', OID_B);
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_A)), 'journal_terminal_conflict');
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_C)), 'journal_terminal_conflict');
      assert.deepStrictEqual(journal.readJournal(dir).records.map((record) => record.sequence), [1, 2]);
      assert.strictEqual(journal.readIntent(dir, 'intent-1').latestOutcome.event.status, 'committed');
      assert.ok(mutexReleased(dir));
    });

    test('recovery appends each newly observed ref, and only the latest observation is a replay', () => {
      const dir = root();
      journal.appendIntent(dir, intentInput());
      const observed = [
        journal.recoverIntent(dir, 'intent-1', OID_A),
        journal.recoverIntent(dir, 'intent-1', OID_C),
        journal.recoverIntent(dir, 'intent-1', OID_A),
        journal.recoverIntent(dir, 'intent-1', OID_E),
      ];
      assert.deepStrictEqual(observed.map((entry) => entry.disposition), ['retry', 'external_move', 'retry', 'external_move']);
      assert.deepStrictEqual(observed.map((entry) => entry.replayed), [false, false, false, false]);
      assert.deepStrictEqual(observed.map((entry) => entry.outcome.sequence), [2, 3, 4, 5],
        'a repeated observation after another ref movement is a new record');
      assert.notStrictEqual(observed[2].outcome.digest, observed[0].outcome.digest);

      const committed = journal.recoverIntent(dir, 'intent-1', OID_B);
      assert.deepStrictEqual([committed.disposition, committed.outcome.sequence], ['committed', 6]);
      const replay = journal.recoverIntent(dir, 'intent-1', OID_B);
      assert.deepStrictEqual([replay.disposition, replay.replayed, replay.outcome.digest],
        ['committed', true, committed.outcome.digest], 'the identical LATEST observation replays');
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_A)), 'journal_terminal_conflict',
        'a recorded retry is not reusable once the intent is committed');
      assert.strictEqual(codeOf(() => journal.recoverIntent(dir, 'intent-1', OID_E)), 'journal_terminal_conflict');
      assert.deepStrictEqual(journal.readJournal(dir).records.map((record) => record.sequence), [1, 2, 3, 4, 5, 6]);
      assert.ok(mutexReleased(dir));
    });
  });

  describe('eventual progress: one CAS document behind a directory sentinel', () => {
    test('initializes at revision 1, generation 1, held, and refuses a second enrollment', () => {
      const dir = root();
      assert.strictEqual(eventual.readProgress(dir), null, 'an absent directory is the only null');
      assert.strictEqual(fs.existsSync(eventual.progressDir(dir)), false, 'a read never enrolls the root');

      const stored = eventual.initializeProgress(dir, progressValue());
      assert.deepStrictEqual(stored, progressValue());
      assert.deepStrictEqual(eventual.readProgress(dir), progressValue());
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(eventual.progressFile(dir), 'utf8')), progressValue());
      assert.strictEqual(codeOf(() => eventual.initializeProgress(dir, progressValue())), 'progress_already_initialized');

      for (const value of [
        progressValue({ revision: 2 }),
        progressValue({ generation: 2 }),
        progressValue({ publication: 'ready', certifiedOid: OID_B }),
      ]) {
        assert.strictEqual(codeOf(() => eventual.initializeProgress(root(), value)), 'progress_invalid');
      }
      assert.ok(mutexReleased(dir));
    });

    test('treats a broken sentinel as damage and a partial record as corruption', () => {
      const partial = root();
      fs.mkdirSync(eventual.progressDir(partial));
      assert.strictEqual(codeOf(() => eventual.readProgress(partial)), 'progress_missing');

      const truncated = root();
      eventual.initializeProgress(truncated, progressValue());
      fs.writeFileSync(eventual.progressFile(truncated), '{"contract":2,"revision":');
      assert.strictEqual(codeOf(() => eventual.readProgress(truncated)), 'progress_corrupt');
      fs.writeFileSync(eventual.progressFile(truncated), JSON.stringify({ ...progressValue(), extra: 1 }));
      assert.strictEqual(codeOf(() => eventual.readProgress(truncated)), 'progress_invalid', 'unknown fields are refused');
      fs.writeFileSync(eventual.progressFile(truncated), JSON.stringify({ ...progressValue(), revision: 0 }));
      assert.strictEqual(codeOf(() => eventual.readProgress(truncated)), 'progress_invalid');

      const linked = root();
      eventual.initializeProgress(linked, progressValue());
      const real = eventual.progressFile(linked);
      fs.renameSync(real, `${real}.real`);
      fs.symlinkSync(`${real}.real`, real);
      assert.strictEqual(codeOf(() => eventual.readProgress(linked)), 'progress_unreadable', 'a symlinked record is refused');
    });

    test('CAS: a stale revision is refused and the revision advances by exactly one', () => {
      const dir = root();
      eventual.initializeProgress(dir, progressValue());
      assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 7, progressValue({ revision: 8 }))),
        'progress_revision_conflict');
      assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 1, progressValue({ revision: 3 }))),
        'progress_revision_conflict', 'a jump in the revision is refused');
      assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 1, progressValue({ revision: 0 }))),
        'progress_invalid');
      assert.strictEqual(codeOf(() => eventual.replaceProgress(root(), 1, progressValue({ revision: 2 }))),
        'progress_not_initialized');
      const next = eventual.replaceProgress(dir, 1, progressValue({ revision: 2, generation: 2 }));
      assert.deepStrictEqual([next.revision, next.generation], [2, 2]);
      assert.strictEqual(eventual.readProgress(dir).revision, 2);
      assert.ok(mutexReleased(dir), 'a refused CAS released the mutex');
    });

    test('keeps identity, mode and refs immutable, and never lets the generation go back or jump', () => {
      const dir = root();
      eventual.initializeProgress(dir, progressValue());
      assert.deepStrictEqual(
        [eventual.replaceProgress(dir, 1, progressValue({ revision: 2, generation: 2 })).generation],
        [2], 'one integration generation may advance by one',
      );
      const base = progressValue({ revision: 3, generation: 2 });
      const immutable = [
        ['installationId', { ...base, installationId: 'other' }],
        ['publisherId', { ...base, publisherId: 'other' }],
        ['mode', { ...base, mode: 'integration-ref' }],
        ['integrationRef', { ...base, integrationRef: 'refs/heads/other' }],
        ['validatedRef', { ...base, validatedRef: 'refs/heads/validated/other' }],
      ];
      for (const [label, value] of immutable) {
        assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 2, value)), 'progress_identity_mismatch', label);
      }
      assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 2, { ...base, generation: 1 })),
        'progress_revision_conflict', 'the generation never goes backwards');
      assert.strictEqual(codeOf(() => eventual.replaceProgress(dir, 2, { ...base, generation: 4 })),
        'progress_revision_conflict', 'the generation never jumps');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ validatedRef: 'refs/heads/main' }))),
        'progress_invalid', 'the integration ref and the validated ref must differ');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ enrollmentVersion: 3 }))),
        'progress_invalid', 'enrollmentVersion is fixed by the schema, so it can never drift');
      assert.deepStrictEqual(
        [eventual.replaceProgress(dir, 2, base).revision, eventual.readProgress(dir).generation],
        [3, 2], 'a staying generation is allowed',
      );
      const current = eventual.readProgress(dir);
      assert.deepStrictEqual([current.revision, current.generation, current.integrationRef], [3, 2, 'refs/heads/main'],
        'every refusal left the record alone');
    });

    test('open requires no debt and three agreeing watermarks; ready requires a certificate', () => {
      const open = { integratedOid: OID_B, certifiedOid: OID_B, publishedOid: OID_B };
      accepted(() => eventual.validateProgress(progressValue({ publication: 'open', ...open })));
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ publication: 'open', ...open, debtBatchIds: ['d1'] }))),
        'progress_invalid', 'open cannot carry debt');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ publication: 'open', certifiedOid: OID_B, publishedOid: OID_B }))),
        'progress_invalid', 'open needs an integrated oid');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ publication: 'open', integratedOid: OID_B, certifiedOid: OID_C, publishedOid: OID_B }))),
        'progress_invalid', 'the watermarks must agree');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ publication: 'ready' }))),
        'progress_invalid', 'ready requires a certified oid');
      accepted(() => eventual.validateProgress(progressValue({ publication: 'ready', certifiedOid: OID_B })));
      accepted(() => eventual.validateProgress(progressValue({ publication: 'publishing', certifiedOid: OID_B })));
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ integratedOid: OID_B, certifiedOid: OID_64 }))),
        'progress_invalid', 'one record carries one object width');
      assert.strictEqual(codeOf(() => eventual.validateProgress(progressValue({ debtBatchIds: ['a/../b'] }))),
        'progress_invalid', 'a debt id is never a path');
      // The debt cap is the controller's policy, not the schema's: an oversized list stays readable.
      const oversized = progressValue({ debtBatchIds: Array.from({ length: 32 }, (ignored, index) => `d${index}`) });
      accepted(() => eventual.validateProgress(oversized));
    });

    test('updateProgress composes a synchronous updater and refuses one that would await', () => {
      const dir = root();
      eventual.initializeProgress(dir, progressValue());
      const updated = eventual.updateProgress(dir, 1, (state) => ({
        ...state, revision: 2, generation: 2, integratedOid: OID_B, certifiedOid: OID_B, publication: 'ready',
      }));
      assert.deepStrictEqual([updated.revision, updated.publication, updated.certifiedOid], [2, 'ready', OID_B]);
      // The updater is handed a COPY: mutating it (or leaking it) cannot reach the stored record.
      let leaked = null;
      eventual.updateProgress(dir, 2, (state) => {
        leaked = state;
        return { ...state, revision: 3 };
      });
      leaked.engineRevision = 'mutated';
      assert.strictEqual(eventual.readProgress(dir).engineRevision, 'engine-rev-1');
      // An updater that throws leaves the stored record exactly as it was.
      const boom = new Error('updater-exploded');
      const thrown = capture(() => eventual.updateProgress(dir, 3, (state) => {
        state.revision = 99;
        throw boom;
      }));
      assert.strictEqual(thrown, boom);
      assert.strictEqual(eventual.readProgress(dir).revision, 3);
      assert.strictEqual(codeOf(() => eventual.updateProgress(dir, 3, async (state) => state)), 'progress_invalid');
      assert.strictEqual(codeOf(() => eventual.updateProgress(dir, 3, (state) => ({ ...state, revision: 9 }))),
        'progress_revision_conflict');
      assert.strictEqual(eventual.readProgress(dir).revision, 3, 'a refused update changed nothing');
      assert.ok(mutexReleased(dir));
    });

    test('the *Locked helpers compose journal and progress under ONE root mutex', () => {
      const dir = root();
      const composed = landingState.withMutex(dir, () => {
        eventual.initializeProgressLocked(dir, progressValue());
        const intent = journal.appendIntentLocked(dir, intentInput());
        const recovered = journal.recoverIntentLocked(dir, 'intent-1', OID_B);
        const next = eventual.replaceProgressLocked(dir, 1, progressValue({
          revision: 2, generation: 2, integratedOid: OID_B, certifiedOid: OID_B, publication: 'ready',
        }));
        return { intent, recovered, next, read: eventual.readProgress(dir), journal: journal.readJournal(dir) };
      });
      assert.deepStrictEqual([composed.intent.sequence, composed.recovered.outcome.sequence], [1, 2]);
      assert.deepStrictEqual([composed.next.revision, composed.read.revision], [2, 2]);
      assert.strictEqual(composed.journal.nextSequence, 3);
      assert.ok(mutexReleased(dir), 'the caller-owned mutex was released once, not twice');

      // The public (locking) form of the same calls inside a held mutex would time out, so the module
      // exposes the *Locked variants for exactly this composition and nothing else.
      const sequence = landingState.withMutex(dir, () => {
        const intent = journal.appendIntentLocked(dir, intentInput({ intentId: 'intent-2' }));
        eventual.updateProgressLocked(dir, 2, (state) => ({ ...state, revision: 3 }));
        return intent.sequence;
      });
      assert.strictEqual(sequence, 3);
      assert.strictEqual(eventual.readProgress(dir).revision, 3);
      assert.ok(mutexReleased(dir));
    });
  });
})();
