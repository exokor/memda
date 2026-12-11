'use strict';
// Completed-history archive capture/reader cases, partitioned out of
// tests-integration/deflake-source-integrity.test.js (TM-4: 75 s per integration file). Every test
// name, assertion and fixture behaviour is preserved verbatim; the shared owned-world helpers live
// in tests/helpers/deflake-source-world.js.
// @test-inputs: ../tools/deflake-source-snapshot.js ../tools/deflake-source-pin.js ../tools/strict-node-attempt-evidence.js ../tools/test-result-schema.js ../tools/test-process-launcher.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { resolveBinDir, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync } = require('node:child_process');
const { sh, makeDeflakeFixture, runDeflake, PASSING_DEFLAKE_RUNNER, deflakeCampaignRoot, requireCampaignHistory, listDeflakeArchiveLeaves, CTM_DIR } = require('../tests/helpers/deflake-fixture');
// The canonical raw-output parse envelope and the declared-path digest recipe, imported
// rather than restated: the bounds below are the EXISTING ones, never a new cap.
const { TAP_PARSE_BYTES, digestFiles } = require('../tools/test-process-launcher');
const { ROOT_TEST_REL, makeRootTierFixture, runOwnedStrictAttempt, runFrozenVerb, runOwnedCapturedCampaign, runOwnedCapturedWorld } = require('../tests/helpers/deflake-source-world');

const REPO_ROOT = path.resolve(__dirname, '..');

// A settled campaign now ALSO copies its final run log, content-addressed by
// sha256, into the local evidence store (`<XDG_STATE_HOME>/ctm-memda/deflake-evidence/logs/<sha>.log`;
// tools/deflake.sh). That store is state, not a published Node ARCHIVE, so the "no archive" assertions
// below filter it out -- the same filter tests-integration/deflake-lifecycle-evidence.test.js applies.
const EVIDENCE_STORE_REL = path.join('ctm-memda', 'deflake-evidence');
function archiveLeaves(stateHome) {
  return listDeflakeArchiveLeaves(stateHome).filter((leaf) => !leaf.startsWith(`${EVIDENCE_STORE_REL}${path.sep}`));
}

// ---------------------------------------------------------------------------
// The completed-history capture contract:
// the frozen source owner's two NEW production verbs
// (`capture-node-attempt <record> <result>` and `seal-node-campaign <record> <n>`), its
// extended `cleanup`, and the offline historical reader. TESTS ONLY in this packet: the
// history owner is required lazily, after an existence assertion, so a tests-only tree
// reports the ABSENT behavior instead of failing to load at import time.
//
// Every attempt below is the shared owned SYNTHETIC producer: a green receipt from it
// never proves that a real application body ran. The facts it records are real (the frozen
// checkout's own tree, the selected file's real bytes, retained TAP bytes and their real
// digests, a real removed private fixture), and every archive assertion is about THOSE
// bytes -- never a rewritten receipt and never a second attempt lifecycle.
// ---------------------------------------------------------------------------

const CAMPAIGN_ATTEMPT_MEMBERS = ['source.json', 'receipt.json', 'output.log', 'selected.bin', 'capture.json'];
// "Record policy revision and hashes of source helper, strict verifier, schema and launcher".
const POLICY_FILES = ['deflake-source-snapshot.js', 'strict-node-attempt-evidence.js', 'test-result-schema.js', 'test-process-launcher.js'];

// tools/test-process-launcher.js digestFiles: the declared absolute path string, then the
// bytes at it. The archive must keep that binding after the path itself is gone.
function declaredArtifactDigest(selectedPath, bytes) {
  return crypto.createHash('sha256').update(selectedPath).update(bytes).digest('hex');
}
function assertPrivateDirectory(directory, label) {
  const stat = fs.lstatSync(directory);
  assert.equal(stat.isDirectory() && !stat.isSymbolicLink(), true, `${label} is an owned directory`);
  assert.equal(stat.uid, process.getuid(), `${label} is owned by this user`);
  assert.equal(stat.mode & 0o777, 0o700, `${label} is a private directory`);
}

// Moved here with the metadata-bound leaf-read group: this suite is their only consumer, so they are suite-private
// here rather than exported from tests/helpers/deflake-source-world.js.
function assertPrivateLeaf(file, label) {
  const stat = fs.lstatSync(file);
  assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `${label} is an owned regular file`);
  assert.equal(stat.uid, process.getuid(), `${label} is owned by this user`);
  assert.equal(stat.mode & 0o777, 0o600, `${label} is a private leaf`);
}

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

// The reader's own fixed refusal vocabulary: content-free categories only.
const HISTORY_REFUSAL_CATEGORY = /^history (identity|manifest|members|binding|completion)$/;

// A narrow injected filesystem for the publication seams: the REAL fs for every operation
// the caller does not override, so only the fault under test is simulated. `archiveOwnerFs`
// is the module's own storage seam, never a test hook.
function archiveOwnerFs(overrides = {}) {
  return {
    constants: fs.constants,
    lstatSync: fs.lstatSync, fstatSync: fs.fstatSync, readSync: fs.readSync,
    openSync: fs.openSync, closeSync: fs.closeSync, writeFileSync: fs.writeFileSync,
    writeSync: fs.writeSync, readFileSync: fs.readFileSync, fsyncSync: fs.fsyncSync,
    linkSync: fs.linkSync, unlinkSync: fs.unlinkSync, mkdirSync: fs.mkdirSync,
    chmodSync: fs.chmodSync, realpathSync: fs.realpathSync, readdirSync: fs.readdirSync,
    ...overrides,
  };
}

// A SETTLED campaign -- state 'cleaned' -- discards its temporary
// record root (tools/deflake-source-snapshot.js `discard`, called at the very end of tools/deflake.sh),
// so a test may not read its record afterwards. The durable facts a settled campaign leaves are
// the ones it published itself: the `SOURCE: {json}` provenance line and the `TALLY:` line in its
// owned evidence log, plus the removal of its temporary root. Refusals and interrupts that exit
// BEFORE the settled cleanup still retain their records, and their tests still read them.
function settledCampaign(out, fixture, project = fixture.project) {
  const logPath = out.match(/\[deflake\] evidence log: (.+)/)?.[1];
  assert.ok(logPath, out);
  assert.equal(fs.realpathSync(path.dirname(logPath)), fs.realpathSync(path.join(project, 'tests', '.deflake')),
    'the durable campaign body is the owned project evidence log');
  const text = fs.readFileSync(logPath, 'utf8');
  const sourceLine = /^SOURCE: (.+)$/m.exec(text);
  assert.ok(sourceLine, `the settled campaign published its source provenance: ${text.slice(0, 400)}`);
  const source = JSON.parse(sourceLine[1]);
  const tally = /^TALLY: (.+)$/m.exec(text)?.[1];
  assert.ok(tally, 'the settled campaign published its tally');
  const runs = (text.match(/^=== run \d+\/\d+: [A-Z]+ /gm) || []).length;
  const recordPath = out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, out);
  assert.equal(fs.existsSync(path.dirname(recordPath)), false, 'a settled campaign discards its temporary record root');
  return { logPath, text, source, tally, runs };
}

// The completion identity a SEALED campaign publishes on stdout -- the durable
// replacement for the discarded record's `historyCompleted` (`{manifestPath, manifestDigest}`).
// tools/deflake.sh prints this line only past the existing settled cleanup, strict-quarantine
// removal and post-cleanup interrupt guards, so it is never a claim that the observations of
// this run did not happen. A failed, incomplete, interrupted, unsealed or root/browser campaign
// prints nothing here.
function publishedCompletion(out) {
  const match = out.match(/\[deflake\] completed campaign \(historical-only\): (\S+) ([a-f0-9]{64})/);
  assert.ok(match, `a completed campaign publishes its archive identity: ${out}`);
  return { manifestPath: match[1], manifestDigest: match[2] };
}

function archiveTempNames(directory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith('.tmp')).sort();
}

// Counts PAYLOAD reads of exactly one target through the owner's own fs seam, so a refusal
// that was decided from metadata can be told apart from one that buffered the bytes first.
function outputReadAccounting(target) {
  const opened = new Map();
  let payloadReads = 0;
  return {
    fsImpl: archiveOwnerFs({
      openSync(path_, ...rest) {
        const fd = fs.openSync(path_, ...rest);
        opened.set(fd, path_);
        return fd;
      },
      readSync(fd, ...rest) {
        if (opened.get(fd) === target) payloadReads += 1;
        return fs.readSync(fd, ...rest);
      },
      closeSync(fd) {
        opened.delete(fd);
        return fs.closeSync(fd);
      },
    }),
    payloadReads: () => payloadReads,
  };
}

// A private COPY of a settled archive whose every stored digest is recomputed consistently
// after `mutate` runs, so a refusal can only come from a CROSS-BINDING the reader re-checks
// -- never from a stale member hash or a stale seal/manifest digest. This is a
// self-consistency witness for the reader's own bindings; it is not, and does not claim to
// be, authentication against an actor who could also replace the caller's expected digest.
function rehashedArchiveCopy(sourceRoot, destination, mutate) {
  fs.rmSync(destination, { recursive: true, force: true });
  execFileSync('cp', ['-R', '-p', sourceRoot, destination]);
  const manifestPath = path.join(destination, 'completed.json');
  const sealPath = path.join(destination, 'seal.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const seal = JSON.parse(fs.readFileSync(sealPath, 'utf8'));
  for (const entry of seal.captures) {
    const directory = path.join(destination, 'attempts', String(entry.ordinal));
    const capturePath = path.join(directory, 'capture.json');
    const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
    mutate({
      capture,
      directory,
      readJson: (name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')),
      writeJson: (name, value) => fs.writeFileSync(path.join(directory, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }),
    });
    for (const member of ['source.json', 'receipt.json', 'output.log', 'selected.bin']) {
      const memberPath = path.join(directory, member);
      fs.chmodSync(memberPath, 0o600);
      const bytes = fs.readFileSync(memberPath);
      capture.members[member] = { bytes: bytes.length, sha256: sha256(bytes) };
    }
    const captureBytes = Buffer.from(`${JSON.stringify(capture, null, 2)}\n`);
    fs.writeFileSync(capturePath, captureBytes, { mode: 0o600 });
    entry.captureDigest = sha256(captureBytes);
  }
  const sealBytes = Buffer.from(`${JSON.stringify(seal, null, 2)}\n`);
  fs.writeFileSync(sealPath, sealBytes, { mode: 0o600 });
  manifest.sealDigest = sha256(sealBytes);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
  return { manifestPath, expectedDigest: sha256(manifestBytes) };
}

test('the frozen owner captures, seals and completes a real strict attempt into a private archive', (t) => {
  const campaign = runOwnedCapturedCampaign(t);
  const { fixture, record, capturedRecord, sealedRecord, completedRecord, capture, seal, receiptBytes, rawOutputBytes, selectedSourceBytes, liveAttempt } = campaign;
  const campaignRoot = deflakeCampaignRoot(fixture, record.runId);
  const attemptDir = path.join(campaignRoot, 'attempts', '1');

  // --- capture: identity, layout and the retained execution bytes ---
  assert.equal(capture.campaignRoot, campaignRoot, "the capture publishes the run's own archive root");
  assert.equal(capture.attempt, 1, 'the capture ordinal is the attempt the record binds');
  assert.match(capture.captureDigest, /^[a-f0-9]{64}$/);
  assert.equal(capturedRecord.historyRoot, campaignRoot, 'the private record names the archive it now has');
  for (const directory of [
    path.join(fixture.stateHome, 'ctm-memda'),
    path.join(fixture.stateHome, 'ctm-memda', 'deflake-campaigns'),
    campaignRoot,
    path.join(campaignRoot, 'attempts'),
    attemptDir,
  ]) assertPrivateDirectory(directory, `archive directory ${path.relative(fixture.stateHome, directory)}`);
  for (const member of CAMPAIGN_ATTEMPT_MEMBERS) assertPrivateLeaf(path.join(attemptDir, member), `archive member ${member}`);

  // Original execution bytes, unmodified: the receipt and the native output spool.
  assert.equal(fs.readFileSync(path.join(attemptDir, 'receipt.json')).equals(receiptBytes), true, 'receipt.json is the unmodified original receipt');
  const archivedOutput = fs.readFileSync(path.join(attemptDir, 'output.log'));
  assert.equal(archivedOutput.equals(rawOutputBytes), true, 'output.log is the retained native output bytes');
  assert.equal(sha256(archivedOutput), liveAttempt.outputDigest, 'the archived output keeps its recorded digest');
  assert.equal(archivedOutput.length, liveAttempt.outputBytes, 'the archived output keeps its recorded byte count');
  // The executed selected source, still bound to the declared path it ran at.
  const selectedBytes = fs.readFileSync(path.join(attemptDir, 'selected.bin'));
  assert.equal(sha256(selectedBytes), record.testSha256, 'selected.bin is the executed selected source');
  assert.equal(selectedBytes.equals(selectedSourceBytes), true, 'selected.bin is byte-equal to the executed selected source');
  assert.equal(selectedBytes.length, selectedSourceBytes.length);

  const captureJson = JSON.parse(fs.readFileSync(path.join(attemptDir, 'capture.json'), 'utf8'));
  assert.equal(captureJson.schema, 1);
  assert.equal(captureJson.kind, 'deflake-node-attempt-capture');
  assert.equal(captureJson.runId, record.runId);
  assert.equal(captureJson.ordinal, 1);
  assert.equal(captureJson.project, record.project);
  assert.equal(captureJson.rel, record.rel);
  assert.equal(captureJson.selectedFile, record.selectedFile);
  assert.equal(captureJson.sourceTree, record.sourceTree);
  assert.equal(captureJson.snapshotCommit, record.snapshotCommit);
  assert.equal(captureJson.originalSelectedPath, path.resolve(record.snapshotRoot, record.selectedFile),
    'the original execution path stays identity; relocation never relabels it');
  assert.equal(captureJson.artifactDigest, declaredArtifactDigest(captureJson.originalSelectedPath, selectedBytes),
    'artifactDigest is the declared-path-plus-bytes recipe over the retained bytes');
  // The capture records the attempt's result path as an INDEPENDENT fact, so the reader can
  // corroborate `source.evidence[ordinal-1].runResult` instead of only reading it back out of
  // the same archived source. It is the run's own result path, never a derived or alias name.
  assert.equal(captureJson.originalResultPath, campaign.runResult,
    'the capture records the result path its ordinal bound, independently of the archived source');
  const captureText = JSON.stringify(captureJson);
  // SUPPLEMENTARY substring checks on the capture descriptor. They are NOT provenance by
  // themselves: the authoritative bindings in this test are the exact byte comparisons above
  // (receipt.json, output.log, selected.bin) and the artifactDigest recipe recomputation, and
  // the structural identity/observation assertions below.
  assert.match(captureText, /strict-node-attempt-v1/, 'the capture records its policy revision');
  for (const policy of POLICY_FILES) {
    assert.equal(captureText.includes(sha256(fs.readFileSync(path.join(resolveBinDir(__dirname, { root: REPO_ROOT }), policy)))), true, `the capture records the ${policy} policy hash`);
  }
  for (const member of ['source.json', 'receipt.json', 'output.log', 'selected.bin']) {
    assert.equal(captureText.includes(member), true, `capture.json describes its ${member} member`);
    assert.equal(captureText.includes(sha256(fs.readFileSync(path.join(attemptDir, member)))), true, `capture.json binds the actual ${member} bytes`);
    assert.equal(captureText.includes(String(fs.statSync(path.join(attemptDir, member)).size)), true, `capture.json records the ${member} byte length`);
  }
  // The captured observation is an explicit recorded-time claim, never a new native close.
  // These three are the descriptor's own recorded fields, checked as presence only.
  assert.match(captureText, /"strictVerified":true/);
  assert.match(captureText, /"fixtureAbsent":true/);
  assert.match(captureText, /DEAD/, 'the capture records the source closure it observed');
  // The exact source record is archived with its original execution paths.
  const archivedSource = JSON.parse(fs.readFileSync(path.join(attemptDir, 'source.json'), 'utf8'));
  for (const key of ['runId', 'project', 'rel', 'selectedFile', 'sourceTree', 'snapshotCommit', 'originHEAD', 'testBlob', 'testSha256', 'logFile']) {
    assert.equal(archivedSource[key], record[key], `the archived source keeps its ${key}`);
  }
  assert.deepEqual(archivedSource.evidence, record.evidence, 'the archived source retains the original execution evidence paths');

  // --- seal: exactly the contiguous captures that were published ---
  assert.equal(seal.campaignRoot, campaignRoot);
  assert.match(seal.sealDigest, /^[a-f0-9]{64}$/);
  assert.equal(sealedRecord.historySeal.root, campaignRoot, 'the private record names the seal it now has');
  assert.equal(sealedRecord.historySeal.digest, seal.sealDigest);
  const sealPath = path.join(campaignRoot, 'seal.json');
  assertPrivateLeaf(sealPath, 'archive seal');
  const sealText = fs.readFileSync(sealPath, 'utf8');
  const sealJson = JSON.parse(sealText);
  assert.equal(sealJson.schema, 1);
  assert.equal(sealJson.kind, 'deflake-node-campaign-seal');
  assert.equal(sealJson.runId, record.runId);
  assert.equal(sealJson.expectedAttempts, 1);
  assert.equal(sealText.includes(capture.captureDigest), true, 'the seal names the capture digest it seals');

  // --- completion: published only after the snapshot really is gone ---
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'completion follows an actual snapshot removal');
  const completed = completedRecord.historyCompleted;
  assert.ok(completed, 'a sealed, cleaned campaign publishes its completed pointer');
  assert.equal(path.resolve(completed.manifestPath), path.join(campaignRoot, 'completed.json'));
  const manifestBytes = fs.readFileSync(completed.manifestPath);
  assert.equal(sha256(manifestBytes), completed.manifestDigest, "the completed digest is the manifest bytes' own SHA256");
  const completedJson = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(completedJson.schema, 1);
  assert.equal(completedJson.kind, 'deflake-node-campaign-completed');
  assert.equal(completedJson.runId, record.runId);
  assert.equal(completedJson.sealDigest, seal.sealDigest);
  assert.equal(completedJson.expectedAttempts, 1);
  assert.equal(completedJson.sourceTree, record.sourceTree);
  assert.equal(completedJson.selectedFile, record.selectedFile);
  assert.equal(completedJson.authority, 'historical-only');
  assert.equal(completedJson.cleanupObserved.snapshotAbsent, true);
  assert.equal(completedJson.cleanupObserved.recordState, 'cleaned');
  assertPrivateLeaf(completed.manifestPath, 'completed manifest');

  // --- the offline reader: a historical observation, never a verdict ---
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const before = fs.statSync(completed.manifestPath, { bigint: true });
  const read = inspectCompletedCampaign(completed.manifestPath, { expectedDigest: completed.manifestDigest });
  assert.equal(read.ok, true, `a complete archive must read: ${JSON.stringify(read)}`);
  assert.equal(read.kind, 'CAPTURED_HISTORY');
  assert.equal(read.runId, record.runId);
  assert.equal(read.sourceTree, record.sourceTree);
  assert.equal(read.selectedFile, record.selectedFile);
  assert.equal(read.attempts, 1);
  assert.equal(read.authority, 'historical-only');
  assert.equal(/(?:PASS|CACHED|FAIL)/.test(JSON.stringify(read)), false, 'a historical read is never a native verdict');
  const after = fs.statSync(completed.manifestPath, { bigint: true });
  assert.equal(after.ino, before.ino, 'the reader has no filesystem effects');
  assert.equal(after.size, before.size);

  // No raw private payload is checked into the campaign's own checkout: the state
  // namespace never appears anywhere in the captured source tree.
  assert.equal(fs.existsSync(path.join(fixture.root, 'ctm-memda')), false, 'the state namespace never enters the captured source tree');

  // --- relocation and a genuinely offline read ---
  // cleanup above already released the frozen checkout, so the only live fixture-owned
  // source left is the ORIGIN checkout. Move it to a tombstone under this fixture's own
  // tmpRoot (the existing tmpRoot teardown owner removes it; the extra after() is belt and
  // braces), and drop the raw tuple the manual frozen world still retained, so the read
  // below cannot be served by any original execution path.
  const originPath = fs.realpathSync(fixture.root);
  const tombstone = path.join(fixture.tmpRoot, 'origin-tombstone');
  t.after(() => fs.rmSync(tombstone, { recursive: true, force: true }));
  fs.renameSync(originPath, tombstone);
  assert.throws(() => fs.lstatSync(originPath), (error) => error.code === 'ENOENT', 'the original origin checkout path is gone');
  assert.throws(() => fs.lstatSync(record.snapshotRoot), (error) => error.code === 'ENOENT', 'the original snapshot path stays gone');
  for (const [label, raw] of [['run log', record.evidence[0].runLog], ['run result', record.evidence[0].runResult], ['native spool', liveAttempt.outputPath]]) {
    fs.rmSync(raw, { recursive: true, force: true });
    assert.throws(() => fs.lstatSync(raw), (error) => error.code === 'ENOENT', `the original ${label} is gone`);
  }

  const relocated = path.join(fixture.tmpRoot, 'relocated-completed-campaign');
  fs.renameSync(campaignRoot, relocated);
  assert.equal(fs.existsSync(campaignRoot), false);
  const relocatedRead = inspectCompletedCampaign(path.join(relocated, 'completed.json'), { expectedDigest: completed.manifestDigest });
  assert.equal(relocatedRead.ok, true, `a relocated complete archive still reads: ${JSON.stringify(relocatedRead)}`);
  assert.equal(relocatedRead.attempts, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(relocated, 'attempts', '1', 'capture.json'), 'utf8')).originalSelectedPath, captureJson.originalSelectedPath);
  assert.equal(fs.existsSync(path.join(tombstone, 'ctm-memda')), false, 'the archived state never travelled with the moved checkout');
});

test('the frozen capture refuses an unsafe archive root and keeps the temporary tuple', (t) => {
  // Positive control first: the same world captures cleanly, so the refusals below are
  // about the archive root and not about an absent verb.
  const control = runOwnedStrictAttempt(t);
  const captured = runFrozenVerb(control.fixture, [control.frozen, 'capture-node-attempt', control.recordPath, control.runResult]);
  assert.equal(captured.status, 0, `the control capture must succeed: ${captured.out}`);
  assert.equal(JSON.parse(fs.readFileSync(control.recordPath, 'utf8')).historyRoot, deflakeCampaignRoot(control.fixture, control.record.runId));

  const cases = [
    ['an existing run directory with unsafe permissions', (campaignRoot) => {
      fs.mkdirSync(campaignRoot, { recursive: true, mode: 0o700 });
      fs.chmodSync(campaignRoot, 0o755);
    }, (campaignRoot) => {
      assert.equal(fs.statSync(campaignRoot).mode & 0o777, 0o755, "an unsafe existing directory is never chmod'd");
      assert.deepEqual(fs.readdirSync(campaignRoot), []);
    }],
    ['a regular file occupying the run directory', (campaignRoot) => {
      fs.writeFileSync(campaignRoot, 'occupied\n');
    }, (campaignRoot) => {
      assert.equal(fs.readFileSync(campaignRoot, 'utf8'), 'occupied\n', 'an occupied archive path is never adopted or overwritten');
    }],
  ];
  for (const [label, prepare, verify] of cases) {
    const world = runOwnedStrictAttempt(t);
    const { fixture, record, recordPath, frozen, runLog, runResult } = world;
    const campaignRoot = deflakeCampaignRoot(fixture, record.runId);
    fs.mkdirSync(path.join(fixture.stateHome, 'ctm-memda', 'deflake-campaigns'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(fixture.stateHome, 'ctm-memda'), 0o700);
    fs.chmodSync(path.join(fixture.stateHome, 'ctm-memda', 'deflake-campaigns'), 0o700);
    prepare(campaignRoot);
    const result = runFrozenVerb(fixture, [frozen, 'capture-node-attempt', recordPath, runResult]);
    assert.equal(result.status, 1, `${label}: an unsafe archive root must refuse: ${result.out}`);
    assert.doesNotMatch(result.out, /deflake-campaigns|deflake-snapshot-|\/private\/|\/var\/folders/, `${label}: a refusal never serializes a private path`);
    assert.equal(JSON.parse(fs.readFileSync(recordPath, 'utf8')).historyRoot, undefined, `${label}: a refused capture records no archive root`);
    for (const [kind, file] of [['run log', runLog], ['run result', runResult]]) {
      const stat = fs.lstatSync(file);
      assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `${label}: the refused capture retained its ${kind}`);
      assert.equal(fs.readFileSync(file).length > 0, true, `${label}: the retained ${kind} is readable`);
    }
    assert.equal(fs.existsSync(path.join(campaignRoot, 'attempts', '1')), false, `${label}: no attempt directory was published`);
    verify(campaignRoot);
  }
});

test('the offline reader refuses every integrity mutation with one fixed content-free category', (t) => {
  const campaign = runOwnedCapturedCampaign(t);
  const { fixture, record, completedRecord } = campaign;
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const sourceRoot = deflakeCampaignRoot(fixture, record.runId);
  const expectedDigest = completedRecord.historyCompleted.manifestDigest;
  const manifest = path.join(sourceRoot, 'completed.json');
  const refusal = (label, result) => {
    assert.equal(result.ok, false, `${label}: must be refused`);
    assert.equal(Array.isArray(result.errors) && result.errors.length > 0, true, `${label}: a refusal carries its fixed category`);
    for (const error of result.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, `${label}: fixed content-free category`);
    const text = JSON.stringify(result);
    assert.equal(text.includes(record.runId), false, `${label}: a refusal never echoes the run identity`);
    assert.doesNotMatch(text, /deflake-campaigns|\/private\/|\/var\/folders|sample\.test\.js/, `${label}: a refusal never serializes a path or a test name`);
  };

  const pristine = inspectCompletedCampaign(manifest, { expectedDigest });
  assert.equal(pristine.ok, true, `the settled archive must read: ${JSON.stringify(pristine)}`);
  // The reader requires the caller's expected digest; it never trusts a self-declared one.
  refusal('a wrong expected digest', inspectCompletedCampaign(manifest, { expectedDigest: 'f'.repeat(64) }));
  refusal('a missing expected digest', inspectCompletedCampaign(manifest, {}));

  // Single-corruption controls on private copies of the settled archive. Each copy is
  // proved readable BEFORE it is mutated, so a refusal can never come from the copy itself
  // (mode loss, a stale path, a missing member the mutation did not touch).
  const copies = path.join(fixture.tmpRoot, 'archive-copies');
  fs.mkdirSync(copies);
  const mutations = [
    ['a missing member', (root) => fs.rmSync(path.join(root, 'attempts', '1', 'selected.bin'))],
    ['a corrupted member', (root) => fs.appendFileSync(path.join(root, 'attempts', '1', 'output.log'), 'tampered\n')],
    ['a member replaced by a symlink to its own bytes', (root) => {
      const member = path.join(root, 'attempts', '1', 'selected.bin');
      const bytes = fs.readFileSync(member);
      fs.rmSync(member);
      fs.writeFileSync(`${member}.foreign`, bytes, { mode: 0o600 });
      fs.symlinkSync(`${member}.foreign`, member);
    }],
    ['an unsafe member mode', (root) => fs.chmodSync(path.join(root, 'attempts', '1', 'source.json'), 0o644)],
    ['an unsafe attempt directory mode', (root) => fs.chmodSync(path.join(root, 'attempts', '1'), 0o755)],
    // A mutated capture.json changes the member bytes the seal names, so the reader may
    // refuse through any of its fixed layers; the requirement is that it refuses.
    ['a changed artifact binding', (root) => {
      const file = path.join(root, 'attempts', '1', 'capture.json');
      const captureJson = JSON.parse(fs.readFileSync(file, 'utf8'));
      captureJson.artifactDigest = 'd'.repeat(64);
      fs.writeFileSync(file, JSON.stringify(captureJson));
    }],
    ['a changed original selected path', (root) => {
      const file = path.join(root, 'attempts', '1', 'capture.json');
      const captureJson = JSON.parse(fs.readFileSync(file, 'utf8'));
      captureJson.originalSelectedPath = `${captureJson.originalSelectedPath}-moved`;
      fs.writeFileSync(file, JSON.stringify(captureJson));
    }],
    // The retained SOURCE subject is a cross-binding too: a mutated subject/tree field changes
    // the archived source bytes, so the reader must refuse rather than report the run it names.
    ['a changed archived source subject', (root) => {
      const file = path.join(root, 'attempts', '1', 'source.json');
      const source = JSON.parse(fs.readFileSync(file, 'utf8'));
      source.sourceTree = 'e'.repeat(40);
      fs.writeFileSync(file, JSON.stringify(source));
    }],
    // The seal's own ordered capture list is what binds each attempt directory to a digest.
    ['a changed seal capture list', (root) => {
      const file = path.join(root, 'seal.json');
      const sealJson = JSON.parse(fs.readFileSync(file, 'utf8'));
      sealJson.captures[0].captureDigest = 'a'.repeat(64);
      fs.writeFileSync(file, JSON.stringify(sealJson));
    }],
    ['no completion marker', (root) => fs.rmSync(path.join(root, 'completed.json'))],
  ];
  let index = 0;
  for (const [name, mutate] of mutations) {
    index += 1;
    const root = path.join(copies, `case-${index}`);
    execFileSync('cp', ['-R', '-p', sourceRoot, root]);
    const copyManifest = path.join(root, 'completed.json');
    const untouched = inspectCompletedCampaign(copyManifest, { expectedDigest });
    assert.equal(untouched.ok, true, `${name}: the untouched copy must still read: ${JSON.stringify(untouched)}`);
    mutate(root);
    refusal(name, inspectCompletedCampaign(copyManifest, { expectedDigest }));
  }
});

test('root-tier and browser campaigns keep their existing semantics and publish no Node archive', (t) => {
  // Root tier: the gate's own wrapper shape, stubbed only in the command it runs.
  const root = makeRootTierFixture(t, `
    const { test } = require('node:test');
    test('root archive fixture case', () => {});
  `);
  // ROOT_WRAPPER_STUB always writes the command it was handed, so the root lane -- like every
  // existing root case in this file -- must be given its own private marker path.
  const rootCommand = path.join(root.tmpRoot, 'root-command.json');
  const rootResult = runDeflake(root, { DEFLAKE_ROOT_COMMAND: rootCommand });
  assert.equal(rootResult.status, 0, rootResult.out);
  assert.match(rootResult.out, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  assert.deepEqual(JSON.parse(fs.readFileSync(rootCommand, 'utf8')).argv,
    ['--phase', 'deflake-root', '--', 'node', '--test', '--test-reporter=tap', ROOT_TEST_REL]);
  // A settled campaign discards its temporary record, so the durable facts are its own
  // owned log (the `SOURCE:` line names the executed file and the run identity) and the absence
  // of any published completion or archive root for that identity.
  const rootCampaign = settledCampaign(rootResult.out, root, root.root);
  assert.equal(rootCampaign.source.selectedFile, ROOT_TEST_REL, "the root campaign's provenance names the root-tier file");
  assert.doesNotMatch(rootResult.out, /\[deflake\] completed campaign \(historical-only\):/, 'a root campaign publishes no Node completion');
  assert.equal(fs.existsSync(deflakeCampaignRoot(root, rootCampaign.source.runId)), false, 'a root campaign records no Node archive root');
  assert.deepEqual(archiveLeaves(root.stateHome), [], 'a root campaign publishes no Node archive');

  // Browser lane: the project's rendering-spec branch, with the launcher stubbed for the
  // Playwright JSON artifact the EXISTING strict check already consults.
  const browser = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const spec = path.join(browser.project, 'tests', 'rendering', 'sample.spec.js');
  fs.mkdirSync(path.dirname(spec), { recursive: true });
  fs.writeFileSync(spec, '// browser archive fixture\n');
  fs.writeFileSync(path.join(browser.root, REPO_BIN_DIR, 'with-test-slots.js'), `
    const fs = require('node:fs');
    if (process.env.PLAYWRIGHT_JSON_OUTPUT_FILE) {
      fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
        suites: [{ specs: [{ tests: [{ results: [{ status: 'passed' }] }] }] }], errors: [],
      }));
    }
  `);
  browser.args = [browser.args[0], path.join(CTM_DIR, 'tests/rendering/sample.spec.js'), '1'];
  const browserResult = runDeflake(browser);
  assert.equal(browserResult.status, 0, browserResult.out);
  assert.match(browserResult.out, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  const browserCampaign = settledCampaign(browserResult.out, browser);
  assert.equal(browserCampaign.source.selectedFile, path.join(CTM_DIR, 'tests', 'rendering', 'sample.spec.js'),
    'the browser campaign names its own rendering spec');
  assert.doesNotMatch(browserResult.out, /\[deflake\] completed campaign \(historical-only\):/, 'a browser campaign publishes no Node completion');
  assert.equal(fs.existsSync(deflakeCampaignRoot(browser, browserCampaign.source.runId)), false, 'a browser campaign records no Node archive root');
  assert.deepEqual(archiveLeaves(browser.stateHome), [], 'a browser campaign publishes no Node archive');
});

test('an ordinary 0755 state base is accepted while every owned archive level must stay 0700', (t) => {
  // (1) The harness creates XDG state with a PLAIN mkdir (tools/lib-test-env.js:220), so a 0755
  // base is the ordinary case rather than a violation. Privacy is scoped to the levels this
  // module OWNS below the base -- and it never chmods the pre-existing base to get there.
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  fs.chmodSync(fixture.stateHome, 0o755);
  const result = runDeflake(fixture);
  assert.equal(result.status, 0, result.out);
  const campaign = settledCampaign(result.out, fixture);
  const campaignRoot = deflakeCampaignRoot(fixture, campaign.source.runId);
  assert.equal(fs.statSync(campaignRoot).isDirectory(), true, 'an ordinary 0755 state base does not block the archive');
  assert.equal(fs.statSync(fixture.stateHome).mode & 0o777, 0o755, 'the pre-existing state base is never chmod\'d');
  for (const directory of [
    path.join(fixture.stateHome, 'ctm-memda'),
    path.join(fixture.stateHome, 'ctm-memda', 'deflake-campaigns'),
    campaignRoot,
    path.join(campaignRoot, 'attempts'),
    path.join(campaignRoot, 'attempts', '1'),
  ]) assertPrivateDirectory(directory, `owned archive level ${path.relative(fixture.stateHome, directory)}`);

  // (2) An EXISTING module-owned level that is not private is refused, never chmod'd and never
  // adopted: the capture publishes no archive root, so the campaign is unqualified.
  const world = runOwnedStrictAttempt(t);
  const owned = path.join(world.fixture.stateHome, 'ctm-memda');
  fs.mkdirSync(owned, { recursive: true, mode: 0o755 });
  fs.chmodSync(owned, 0o755);
  const refused = runFrozenVerb(world.fixture, [world.frozen, 'capture-node-attempt', world.recordPath, world.runResult]);
  assert.equal(refused.status, 1, `an unsafe existing owned level must refuse: ${refused.out}`);
  assert.doesNotMatch(refused.out, /deflake-campaigns|\/private\/|\/var\/folders/, 'a refusal never serializes a private path');
  assert.equal(fs.statSync(owned).mode & 0o777, 0o755, 'an unsafe existing owned level is never chmod\'d');
  assert.deepEqual(fs.readdirSync(owned), [], 'an unsafe existing owned level is never adopted or written into');
  assert.equal(JSON.parse(fs.readFileSync(world.recordPath, 'utf8')).historyRoot, undefined, 'a refused capture records no archive root');
});

test('archive publication faults fail closed, never overwrite an occupied marker and never follow a symlink', (t) => {
  const { sealNodeCampaign } = requireCampaignHistory();
  const world = runOwnedCapturedWorld(t);
  const campaignRoot = deflakeCampaignRoot(world.fixture, world.record.runId);
  const sealPath = path.join(campaignRoot, 'seal.json');

  // Every publication seam the module owns, held open by a narrow injected fs. Each fault is
  // the ONLY difference from the real filesystem, so a refusal is attributable to that seam.
  // `temporaryFd` RETAINS the observed temporary-descriptor identity for the whole test, so
  // every close attempt on it is counted -- including one after this test's own controlled
  // release. That is what makes `temporaryCloseAttempts === 1` a real retry detector rather
  // than a counter that a second close could slip past.
  let temporaryFd = null;
  let temporaryReleased = false;
  let temporaryCloseAttempts = 0;
  const faults = [
    ['a write failure', () => archiveOwnerFs({ writeFileSync: () => { throw new Error('injected write failure'); } })],
    ['a link failure', () => archiveOwnerFs({ linkSync: () => { throw new Error('injected link failure'); } })],
    ['a close failure', () => archiveOwnerFs({
      openSync(target, ...rest) {
        const fd = fs.openSync(target, ...rest);
        if (typeof target === 'string' && target.endsWith('.tmp')) temporaryFd = fd;
        return fd;
      },
      closeSync(fd) {
        if (fd === temporaryFd) {
          // This test OWNS that descriptor: it is released exactly once, and only then does the
          // controlled failure surface. A candidate that closes again would be counted here and
          // must NEVER be handed a second close of an unknown descriptor.
          temporaryCloseAttempts += 1;
          if (!temporaryReleased) { temporaryReleased = true; fs.closeSync(fd); }
          throw new Error('injected close failure');
        }
        return fs.closeSync(fd);
      },
    })],
  ];
  for (const [label, build] of faults) {
    assert.throws(() => sealNodeCampaign({ record: world.record, expectedAttempts: 1 }, { fsImpl: build() }), `${label} must fail loudly`);
    assert.equal(fs.existsSync(sealPath), false, `${label}: no marker is published`);
    assert.deepEqual(archiveTempNames(campaignRoot), [], `${label}: this call's own temporary is removed, not swept`);
    assert.equal(JSON.parse(fs.readFileSync(world.recordPath, 'utf8')).historySeal, undefined, `${label}: the record names no seal`);
  }
  assert.equal(temporaryCloseAttempts, 1, 'the ambiguous close is attempted once, released once and never retried');
  assert.equal(temporaryReleased, true, 'the test-owned descriptor was really released');

  // The real publication still succeeds afterwards, so no fault left adopted or half-written
  // bytes behind; and the marker it publishes is the module's own complete serialization.
  const sealed = sealNodeCampaign({ record: world.record, expectedAttempts: 1 });
  assert.equal(sealed.campaignRoot, campaignRoot);
  const sealBytes = fs.readFileSync(sealPath);
  assert.equal(sha256(sealBytes), sealed.sealDigest);
  assert.equal(JSON.parse(sealBytes.toString('utf8')).captures.length, 1);

  // An OCCUPIED marker is never overwritten: the second call refuses and the published bytes
  // are byte-identical, with no residue left beside it.
  assert.throws(() => sealNodeCampaign({ record: world.record, expectedAttempts: 1 }), /EEXIST/);
  assert.equal(fs.readFileSync(sealPath).equals(sealBytes), true, 'an occupied marker is never replaced');
  assert.deepEqual(archiveTempNames(campaignRoot), [], 'a refused publication leaves no owned temporary');

  // A symlinked marker refuses too, through the same no-replace link, and the FOREIGN referent
  // is never written through.
  fs.rmSync(sealPath);
  const referent = path.join(world.fixture.tmpRoot, 'foreign-seal-referent');
  fs.writeFileSync(referent, 'foreign seal bytes\n', { mode: 0o600 });
  fs.symlinkSync(referent, sealPath);
  assert.throws(() => sealNodeCampaign({ record: world.record, expectedAttempts: 1 }));
  assert.equal(fs.readFileSync(referent, 'utf8'), 'foreign seal bytes\n', 'a symlinked marker referent is never written through');
  assert.equal(fs.lstatSync(sealPath).isSymbolicLink(), true, 'the foreign marker itself is never replaced');
  assert.deepEqual(archiveTempNames(campaignRoot), [], 'a symlinked marker leaves no owned temporary');
});

// ---------------------------------------------------------------------------
// Review corrections (B–H). Each case below was written TESTS-FIRST as a
// RED witness against the archive owner's own boundaries -- the refusals it must decide from
// recorded METADATA, the cross-bindings it must re-derive, and the ordering its completion
// must preserve -- and was observed RED in the review-corrections log before the corresponding
// source fixes landed. Nothing here invents a new cap, a new policy or a new public surface.
// ---------------------------------------------------------------------------

test('seal and the offline reader refuse an oversized output.log without reading its payload', (t) => {
  const { sealNodeCampaign, inspectCompletedCampaign } = requireCampaignHistory();

  // (1) SEAL: the retained spool is one byte longer than the capture recorded. The member
  // index already names its exact byte length, so the refusal is a METADATA decision.
  const sealWorld = runOwnedCapturedWorld(t);
  const sealRoot = deflakeCampaignRoot(sealWorld.fixture, sealWorld.record.runId);
  const sealSpool = path.join(sealRoot, 'attempts', '1', 'output.log');
  const originalBytes = fs.statSync(sealSpool).size;
  fs.appendFileSync(sealSpool, 'x');
  assert.equal(fs.statSync(sealSpool).size, originalBytes + 1, 'the retained spool is now one byte over its recorded length');
  const sealing = outputReadAccounting(sealSpool);
  assert.throws(() => sealNodeCampaign({ record: sealWorld.record, expectedAttempts: 1 }, { fsImpl: sealing.fsImpl }),
    'an oversized retained spool must refuse the seal');
  assert.equal(sealing.payloadReads(), 0, 'the over-length spool is refused from its recorded length, never by reading its payload');

  // (2) READER: the same over-length shape in a settled archive, made SPARSE out to one byte
  // past the canonical TAP parse envelope (truncate, never a one-megabyte allocation).
  const completed = runOwnedCapturedCampaign(t);
  const completedRoot = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const copy = path.join(completed.fixture.tmpRoot, 'oversized-spool-copy');
  execFileSync('cp', ['-R', '-p', completedRoot, copy]);
  const readerSpool = path.join(copy, 'attempts', '1', 'output.log');
  const recorded = JSON.parse(fs.readFileSync(path.join(copy, 'attempts', '1', 'capture.json'), 'utf8')).members['output.log'];
  fs.truncateSync(readerSpool, TAP_PARSE_BYTES + 1);
  assert.equal(fs.statSync(readerSpool).size, TAP_PARSE_BYTES + 1);
  assert.equal(fs.statSync(readerSpool).size > recorded.bytes, true, 'the retained spool now exceeds both its record and the parse envelope');
  const reading = outputReadAccounting(readerSpool);
  const read = inspectCompletedCampaign(path.join(copy, 'completed.json'), {
    expectedDigest: completed.completedRecord.historyCompleted.manifestDigest, fsImpl: reading.fsImpl,
  });
  assert.equal(read.ok, false, 'a settled archive with an oversized spool must be refused');
  for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY);
  assert.equal(reading.payloadReads(), 0, 'the oversized spool is refused from its recorded length, never by reading its payload');
});

test('a completion I/O failure after the real Git removal already leaves the persisted record cleaned', (t) => {
  const fixture = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  // A CHILD-ONLY fault: the deflake helper's own Node process gets a preload that fails the
  // single publication of completed.json. Nothing on the host is mutated, and no other
  // publication (capture.json, seal.json, the source record's own atomic rename) is touched.
  const preload = path.join(fixture.tmpRoot, 'fault-completed-publication.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const linkSync = fs.linkSync;
    fs.linkSync = (existing, target) => {
      if (typeof target === 'string' && target.endsWith('completed.json')) {
        throw Object.assign(new Error('injected completion publication failure'), { code: 'EIO' });
      }
      return linkSync(existing, target);
    };
  `);
  const result = runDeflake(fixture, { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${preload}`.trim() });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /snapshot cleanup failed/);
  assert.doesNotMatch(result.out, /evidence string for quarantine\.json/, 'a refused completion never qualifies');
  const recordPath = result.out.match(/\[deflake\] source records: (.+)/)?.[1];
  assert.ok(recordPath, result.out);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const campaignRoot = deflakeCampaignRoot(fixture, record.runId);
  assert.equal(record.historySeal.root, campaignRoot, 'the campaign really was sealed before its cleanup');
  // The release really happened: Git already removed the checkout, so the PERSISTED record
  // must already say so. The completion is what failed, not the cleanup.
  assert.equal(fs.existsSync(record.snapshotRoot), false, 'the actual Git removal already happened');
  assert.equal(record.materialized, false, 'the persisted record already records the release');
  assert.equal(record.state, 'cleaned', 'the persisted record already records the release');
  assert.equal(record.historyCompleted, undefined, 'a refused completion publishes no pointer');
  assert.equal(fs.existsSync(path.join(campaignRoot, 'completed.json')), false, 'no completed marker exists');
  assert.deepEqual(archiveTempNames(campaignRoot), [], 'the refused publication left no owned temporary');
  for (const [label, raw] of [['run log', record.evidence[0].runLog], ['run result', record.evidence[0].runResult]]) {
    const stat = fs.lstatSync(raw);
    assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `a refused completion retains its ${label}`);
  }
});

test('an absent state base behind a symlinked ancestor is refused before any source mutation', (t) => {
  // (1) The requested base is ABSENT and its parent is a symlink pointing back INTO the
  // captured checkout. A lexical resolve cannot see that, so the owner must resolve the
  // nearest EXISTING ancestor before it creates anything and refuse a canonical base inside
  // the origin -- otherwise the campaign mutates the very tree it is capturing.
  const aliased = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const insideOrigin = path.join(aliased.root, 'state-alias');
  fs.mkdirSync(insideOrigin, { mode: 0o700 });
  const alias = path.join(aliased.tmpRoot, 'state-alias-link');
  fs.symlinkSync(insideOrigin, alias);
  const refused = runDeflake(aliased, { XDG_STATE_HOME: path.join(alias, 'new-state') });
  assert.notEqual(refused.status, 0, refused.out);
  assert.doesNotMatch(refused.out, /evidence string for quarantine\.json/);
  assert.equal(fs.existsSync(path.join(insideOrigin, 'new-state')), false,
    'a refused capture never creates a directory inside the captured source');
  assert.deepEqual(fs.readdirSync(insideOrigin), [], 'the aliased origin directory is left untouched');

  // (2) An ordinary ABSENT base outside the checkout still succeeds, and the root it publishes
  // is the CANONICAL one (macOS os.tmpdir() is /var/... whose realpath is /private/var/...), so
  // the record and the archive agree on ONE identity.
  const external = makeDeflakeFixture(t, PASSING_DEFLAKE_RUNNER);
  const absent = path.join(external.tmpRoot, 'new-state');
  const ok = runDeflake(external, { XDG_STATE_HOME: absent });
  assert.equal(ok.status, 0, ok.out);
  // The record that named this root is discarded by the settled campaign, so the identity is read
  // from the run's own provenance line and its published completion: the archive root must be the
  // CANONICAL spelling of the requested base (`absent` is an uncanonicalized /var/... path whose
  // realpath is /private/var/...), which a string comparison of the printed path still proves.
  const campaign = settledCampaign(ok.out, external);
  const campaignRoot = path.dirname(publishedCompletion(ok.out).manifestPath);
  assert.equal(campaignRoot, path.join(fs.realpathSync(absent), 'ctm-memda', 'deflake-campaigns', campaign.source.runId),
    'the published archive root is the canonical spelling of the state base');
  assert.equal(campaignRoot.startsWith(fs.realpathSync(external.root) + path.sep), false,
    'the archive stays outside the captured checkout');
});

test('completion requires positive active===false and closure===\'DEAD\', never a falsy proxy', (t) => {
  const { completeNodeCampaign } = requireCampaignHistory();
  // A real sealed campaign whose source owner has really released its tree, with the
  // completion marker removed again so every case starts from "cleaned, not yet completed".
  const world = runOwnedCapturedCampaign(t);
  const campaignRoot = deflakeCampaignRoot(world.fixture, world.record.runId);
  const manifestPath = path.join(campaignRoot, 'completed.json');
  fs.rmSync(manifestPath);
  const record = JSON.parse(fs.readFileSync(world.recordPath, 'utf8'));
  delete record.historyCompleted;

  // Positive control: this exact record completes, and it publishes exactly this marker.
  const published = completeNodeCampaign({ record });
  assert.equal(published.manifestPath, manifestPath);
  assert.equal(fs.existsSync(manifestPath), true, 'the cleaned sealed record really can complete');
  fs.rmSync(manifestPath);

  const cases = [
    ['a missing active flag', (variant) => { delete variant.active; }],
    ['a null active flag', (variant) => { variant.active = null; }],
    ['a missing closure', (variant) => { delete variant.closure; }],
    ['a null closure', (variant) => { variant.closure = null; }],
    ['an active campaign', (variant) => { variant.active = true; }],
    ['an unknown closure', (variant) => { variant.closure = 'UNKNOWN'; }],
  ];
  for (const [name, mutate] of cases) {
    const variant = JSON.parse(JSON.stringify(record));
    mutate(variant);
    assert.throws(() => completeNodeCampaign({ record: variant }), `${name} must refuse`);
    assert.equal(fs.existsSync(manifestPath), false, `${name}: a refusal publishes no completed marker`);
    assert.deepEqual(archiveTempNames(campaignRoot), [], `${name}: a refusal leaves no owned temporary`);
  }
});

test('a shared-namespace creation race reuses a safe private parent, while per-run levels stay exclusive', (t) => {
  const { captureNodeAttempt } = requireCampaignHistory();
  const world = runOwnedStrictAttempt(t);
  const artifactDigest = digestFiles([path.resolve(world.record.snapshotRoot, world.record.selectedFile)], { required: true });
  const runCapture = (overrides, archiveRoot) => captureNodeAttempt(
    { record: world.record, resultPath: world.runResult, artifactDigest, ...(archiveRoot === undefined ? {} : { archiveRoot }) },
    { fsImpl: archiveOwnerFs(overrides) },
  );
  // The archive owner canonicalizes every requested archive path, so these fixtures are
  // spelled canonically too (`os.tmpdir()` is /var/... whose realpath is /private/var/...).
  const canonicalTmpRoot = fs.realpathSync(world.fixture.tmpRoot);

  // (1) The SHARED namespace parent -- the caller-owned directory that holds per-run roots --
  // is a creation RACE, not an exclusive allocation: a concurrent winner that published a safe
  // 0700 directory is validated and reused, and the capture still completes. The module's
  // caller-owned `archiveRoot` override is used so the case is deterministic and needs no
  // process-wide environment mutation.
  const sharedParent = path.join(canonicalTmpRoot, 'raced-shared-parent');
  const raced = [];
  const captured = runCapture({
    mkdirSync(target, options) {
      fs.mkdirSync(target, options);
      if (target === sharedParent) { raced.push(target); throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' }); }
    },
  }, sharedParent);
  assert.deepEqual(raced, [sharedParent], 'the shared-parent race was really exercised');
  assert.equal(captured.campaignRoot, path.join(fs.realpathSync(sharedParent), world.record.runId));
  assertPrivateDirectory(sharedParent, 'the raced shared parent is validated, not replaced');
  assert.equal(fs.existsSync(path.join(captured.campaignRoot, 'attempts', '1', 'capture.json')), true, 'the raced capture really published');

  // (2) An UNSAFE raced shared parent is still refused, never adopted and never chmod'd.
  const unsafeParent = path.join(canonicalTmpRoot, 'raced-unsafe-parent');
  assert.throws(() => runCapture({
    mkdirSync(target, options) {
      if (target !== unsafeParent) return fs.mkdirSync(target, options);
      fs.mkdirSync(target, { mode: 0o755 });
      fs.chmodSync(target, 0o755);
      throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
    },
  }, unsafeParent), 'an unsafe raced shared parent must refuse');
  assert.equal(fs.statSync(unsafeParent).mode & 0o777, 0o755, 'an unsafe raced shared parent is never chmod\'d');

  // (3) A SYMLINK shared parent is refused too: it is never replaced, and its target is
  // never written into. The target is deliberately ordinary, so the refusal does not depend
  // on the target's own mode.
  const realParent = path.join(canonicalTmpRoot, 'raced-real-parent');
  const symlinkParent = path.join(canonicalTmpRoot, 'raced-symlink-parent');
  fs.mkdirSync(realParent, { mode: 0o755 });
  fs.chmodSync(realParent, 0o755);
  fs.symlinkSync(realParent, symlinkParent);
  assert.throws(() => runCapture({}, symlinkParent), 'a symlinked shared parent must refuse');
  assert.equal(fs.lstatSync(symlinkParent).isSymbolicLink(), true, 'a symlinked shared parent is never replaced');
  assert.deepEqual(fs.readdirSync(realParent), [], 'a symlinked shared parent is never followed into');

  // (4) PER-RUN levels stay EXCLUSIVE: an existing runId or attempt directory is a collision,
  // never adopted, never retried and never inspected for reusable bytes.
  const exclusiveParent = path.join(canonicalTmpRoot, 'exclusive-parent');
  const runIdPath = path.join(exclusiveParent, world.record.runId);
  assert.throws(() => runCapture({
    mkdirSync(target, options) {
      if (target === runIdPath) { fs.mkdirSync(target, { mode: 0o700 }); throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); }
      fs.mkdirSync(target, options);
    },
  }, exclusiveParent), 'a raced runId directory is never adopted or retried');
  assert.deepEqual(fs.readdirSync(runIdPath), [], 'the raced runId directory is left untouched');

  const attemptParent = path.join(canonicalTmpRoot, 'attempt-race-parent');
  const attemptPath = path.join(attemptParent, world.record.runId, 'attempts', '1');
  assert.throws(() => runCapture({
    mkdirSync(target, options) {
      if (target === attemptPath) { fs.mkdirSync(target, { mode: 0o700 }); throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); }
      fs.mkdirSync(target, options);
    },
  }, attemptParent), 'a raced attempt directory is never adopted or retried');
  assert.deepEqual(fs.readdirSync(attemptPath), [], 'the raced attempt directory is left untouched');
});

test('the offline reader re-checks the archived source, receipt and ordinal cross-bindings', (t) => {
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const campaign = runOwnedCapturedCampaign(t);
  const sourceRoot = deflakeCampaignRoot(campaign.fixture, campaign.record.runId);
  const copies = path.join(campaign.fixture.tmpRoot, 'rehashed-archive-copies');
  fs.mkdirSync(copies);
  const sourceCase = (mutate) => ({ readJson, writeJson }) => { const source = readJson('source.json'); mutate(source); writeJson('source.json', source); };
  const receiptCase = (mutate) => ({ readJson, writeJson }) => { const receipt = readJson('receipt.json'); mutate(receipt); writeJson('receipt.json', receipt); };
  const cases = [
    // CONTROL: rehashing a settled archive changes no meaning, so it must still read. If this
    // case ever fails, the rehash itself is wrong and no other case below is evidence.
    ['a consistent rehash of the settled archive', () => {}, true],
    ['a source snapshotRoot that no longer derives the archived original path', sourceCase((source) => { source.snapshotRoot = `${source.snapshotRoot}-moved`; }), false],
    ['a source selectedFile that no longer derives the archived original path', sourceCase((source) => { source.selectedFile = `${source.selectedFile}.moved`; }), false],
    ['a source snapshotCommit that disagrees with the capture', sourceCase((source) => { source.snapshotCommit = 'c'.repeat(40); }), false],
    ['a source that is no longer prepared', sourceCase((source) => { source.state = 'cleaned'; }), false],
    ['a source that is no longer materialized', sourceCase((source) => { source.materialized = false; }), false],
    ['a source that is still active', sourceCase((source) => { source.active = true; }), false],
    ['a source with an unknown closure', sourceCase((source) => { source.closure = 'UNKNOWN'; }), false],
    ['a source whose terminal code is not zero', sourceCase((source) => { source.terminal.code = 1; }), false],
    ['a source whose terminal signal is not null', sourceCase((source) => { source.terminal.signal = 'SIGTERM'; }), false],
    ['a source whose evidence length disagrees with the ordinal', sourceCase((source) => { source.evidence = []; }), false],
    ['a source whose evidence no longer names the captured result', sourceCase((source) => { source.evidence[0].runResult = `${source.evidence[0].runResult}.moved`; }), false],
    ['a receipt whose overall verdict is not PASS', receiptCase((receipt) => { receipt.verdict = 'FAIL'; }), false],
    ['a receipt that reports skips', receiptCase((receipt) => { receipt.skips = [{ file: 'owned' }]; }), false],
    ['a receipt that reports flakes', receiptCase((receipt) => { receipt.flaky = [{ file: 'owned' }]; }), false],
    ['a receipt that reports quarantine', receiptCase((receipt) => { receipt.quarantined = [{ file: 'owned' }]; }), false],
    ['a receipt whose subject row is marked cached', receiptCase((receipt) => { receipt.tests[0].cached = true; }), false],
  ];
  let index = 0;
  for (const [name, mutate, readable] of cases) {
    index += 1;
    const rewritten = rehashedArchiveCopy(sourceRoot, path.join(copies, `case-${index}`), mutate);
    const read = inspectCompletedCampaign(rewritten.manifestPath, { expectedDigest: rewritten.expectedDigest });
    if (readable) {
      assert.equal(read.ok, true, `${name}: a consistently rehashed copy must still read: ${JSON.stringify(read)}`);
      assert.equal(read.attempts, 1, name);
      continue;
    }
    assert.equal(read.ok, false, `${name}: must be refused`);
    for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, name);
    assert.equal(JSON.stringify(read).includes(campaign.record.runId), false, `${name}: a refusal never echoes the run identity`);
  }
});

test('a capture I/O refusal reports a fixed content-free category', (t) => {
  const world = runOwnedStrictAttempt(t);
  // The reporting boundary under test is the capture VERB, so the child here is the frozen
  // helper running `capture-node-attempt` -- not the outer shell, whose own source-record
  // locator line legitimately names a private path and must keep doing so.
  const spool = JSON.parse(fs.readFileSync(world.runResult, 'utf8')).tests[0].attempts[0].outputPath;
  // A CHILD-ONLY fault for the EXACT spool path (embedded JSON-escaped, never matched by
  // basename), and its message deliberately CARRIES that path: if the fixed content-free
  // wrapper were ever removed, this test would see the leaked path and fail. A
  // permission-based fault was rejected -- under a root UID (Linux CI) mode 000 is still
  // readable, which would turn a real refusal into a false pass.
  const preload = path.join(world.fixture.tmpRoot, 'fault-native-spool-open.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const openSync = fs.openSync;
    const target = ${JSON.stringify(spool)};
    fs.openSync = (candidate, ...rest) => {
      if (candidate === target) throw Object.assign(new Error('EIO: injected open failure for ' + target), { code: 'EIO' });
      return openSync(candidate, ...rest);
    };
  `);
  const refused = runFrozenVerb(world.fixture, [world.frozen, 'capture-node-attempt', world.recordPath, world.runResult],
    { NODE_OPTIONS: `${world.fixture.env.NODE_OPTIONS || ''} --require=${preload}`.trim() });
  assert.equal(refused.status, 1, `an unreadable native spool must refuse the capture: ${refused.out}`);
  assert.match(refused.out, /history capture failed: EIO\b/, 'the refusal reports the fixed content-free category plus the errno code, not the raw I/O message');
  assert.doesNotMatch(refused.out, /deflake-campaigns|deflake-snapshot-|\/private\/|\/var\/folders|\/tmp\/|attempt-1\.tap/,
    'a refusal never serializes a private path or the spool it failed on');
  assert.equal(JSON.parse(fs.readFileSync(world.recordPath, 'utf8')).historyRoot, undefined, 'a refused capture records no archive root');
  // The refusal is a REFUSAL, not a side effect: the attempt's own original evidence survives.
  for (const [label, raw] of [['native spool', spool], ['run result', world.runResult]]) {
    const stat = fs.lstatSync(raw);
    assert.equal(stat.isFile() && !stat.isSymbolicLink(), true, `a refused capture retains its ${label}`);
    assert.equal(fs.readFileSync(raw).length > 0, true, `the retained ${label} is readable`);
  }
});

test('a content-free archive refusal reaches the capture verb\'s output with its category', (t) => {
  const world = runOwnedStrictAttempt(t);
  // A state base inside the captured tree printed only "history capture
  // failed". The archive owner's own literal reason must now follow the category -- and
  // still no path.
  const inside = path.join(fs.realpathSync(world.record.originRoot), '.inside-state');
  const refused = runFrozenVerb(world.fixture, [world.frozen, 'capture-node-attempt', world.recordPath, world.runResult],
    { XDG_STATE_HOME: inside });
  assert.equal(refused.status, 1, `a state base inside the captured tree must refuse the capture: ${refused.out}`);
  assert.match(refused.out, /history capture failed: archive state base is inside the captured source tree/,
    'the refusal names the archive owner\'s content-free reason after the category');
  assert.doesNotMatch(refused.out, /deflake-campaigns|deflake-snapshot-|\/private\/|\/var\/folders|\/tmp\/|\.inside-state/,
    'the surfaced reason never serializes a private path');
});

test('a state base replaced between its creation and first use is refused before the namespace is created', (t) => {
  const { captureNodeAttempt } = requireCampaignHistory();
  const world = runOwnedStrictAttempt(t);
  const artifactDigest = digestFiles([path.resolve(world.record.snapshotRoot, world.record.selectedFile)], { required: true });
  const canonicalTmpRoot = fs.realpathSync(world.fixture.tmpRoot);
  const stateBase = path.join(canonicalTmpRoot, 'revalidated-state');
  const foreign = path.join(canonicalTmpRoot, 'revalidated-foreign');
  fs.mkdirSync(foreign, { mode: 0o700 });
  fs.chmodSync(foreign, 0o700);

  // A controlled filesystem-IDENTITY seam, not a hostile same-UID claim: the base this call
  // creates is REPLACED, so the identity it validated is no longer the identity it is about to
  // write into. The owner must re-read its canonical identity after creation and refuse before
  // creating `ctm-memda` in the foreign target.
  const seam = archiveOwnerFs({
    mkdirSync(target, options) {
      fs.mkdirSync(target, options);
      if (target !== stateBase) return;
      fs.rmdirSync(target);
      fs.symlinkSync(foreign, target);
    },
  });

  // The narrow process-wide permission this case needs (a private, ABSENT default state base);
  // set and restored inside this synchronous test only, never at module load.
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateBase;
  try {
    assert.throws(() => captureNodeAttempt({ record: world.record, resultPath: world.runResult, artifactDigest }, { fsImpl: seam }),
      'a state base whose canonical identity changed after creation must refuse');
    assert.deepEqual(fs.readdirSync(foreign), [], 'the replacement target is never written into');
    assert.equal(fs.lstatSync(stateBase).isSymbolicLink(), true, 'the replaced base is never adopted or chmod\'d');
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
  assert.equal(JSON.parse(fs.readFileSync(world.recordPath, 'utf8')).historyRoot, undefined, 'a refused capture records no archive root');
});

// ---------------------------------------------------------------------------
// Metadata-bound archive leaf reads. The seal and the offline reader both consult
// the capture's OWN member index before any payload read, and every leaf read is bound to
// the identity and length observed for it, so a leaf that changed between the owner's own
// lstat and its open -- or while it is being read -- is refused without buffering the
// changed payload. Written TESTS-FIRST against the earlier reader, which buffered each
// member to EOF and compared the recorded length only afterwards. Nothing here changes the
// archive format, adds a cap or introduces a new public surface.
// ---------------------------------------------------------------------------

// A narrow injected filesystem for the read boundaries below: the REAL fs for every
// operation the caller does not override, plus (1) one injected mutation at a chosen
// boundary, (2) payload-read accounting for exactly one target leaf -- through both
// primitives a payload could travel through -- and (3) descriptor accounting, so "refused
// before reading" and "closed exactly once" are observations rather than inferences.
function memberReadSeam(target, options = {}) {
  const { beforeOpen, afterFirstRead, invalidCount } = options;
  // Numeric descriptors are REUSED by the process, so an fd number is never an identity: the
  // current owning path is recorded for EVERY open (a non-target open takes the number over),
  // and each TARGET open gets its own record. A close is charged to the target open that
  // currently owns the number -- and stays charged until the next open of that number, so a
  // duplicate close is still seen while a later non-target reuse is never charged to it.
  const currentOwner = new Map();
  const targetOpens = [];
  const openByFd = new Map();
  let payloadReads = 0, bytesReturned = 0, mutatedBeforeOpen = false, mutatedAfterFirstRead = false, servedInvalid = false;
  const isTarget = (candidate) => typeof candidate === 'string' && candidate === target;
  return {
    fsImpl: archiveOwnerFs({
      openSync(candidate, ...rest) {
        // Runs BETWEEN the owner's own lstat of this leaf and its open of it: the observation
        // it validated is deliberately no longer the object it is about to read.
        if (isTarget(candidate) && beforeOpen && !mutatedBeforeOpen) { mutatedBeforeOpen = true; beforeOpen(); }
        const fd = fs.openSync(candidate, ...rest);
        currentOwner.set(fd, candidate);
        if (isTarget(candidate)) {
          const record = { fd, closes: 0 };
          targetOpens.push(record);
          openByFd.set(fd, record);
        } else {
          openByFd.delete(fd);
        }
        return fd;
      },
      readSync(fd, buffer, offset, length, position) {
        if (currentOwner.get(fd) !== target) return fs.readSync(fd, buffer, offset, length, position);
        payloadReads += 1;
        if (invalidCount === true && !servedInvalid) { servedInvalid = true; return length + 1; }
        const count = fs.readSync(fd, buffer, offset, length, position);
        bytesReturned += count;
        if (afterFirstRead && !mutatedAfterFirstRead) { mutatedAfterFirstRead = true; afterFirstRead(); }
        return count;
      },
      readFileSync(candidate, ...rest) {
        if (isTarget(candidate)) payloadReads += 1;
        return fs.readFileSync(candidate, ...rest);
      },
      closeSync(fd) {
        const record = openByFd.get(fd);
        if (record !== undefined) record.closes += 1;
        return fs.closeSync(fd);
      },
    }),
    payloadReads: () => payloadReads,
    bytesReturned: () => bytesReturned,
    allClosedExactlyOnce: () => targetOpens.length >= 1 && targetOpens.every((record) => record.closes === 1),
  };
}

// Three bytes per read for EVERY leaf: ordinary POSIX short reads, never a fault.
function chunkedReadFs() {
  return archiveOwnerFs({
    readSync(fd, buffer, offset, length, position) { return fs.readSync(fd, buffer, offset, Math.min(length, 3), position); },
  });
}

// The three indexed members whose payload is not the native spool: for these the capture
// member index already carries the exact byte length, so a length disagreement is decidable
// from METADATA alone.
const INDEXED_NON_OUTPUT_MEMBERS = ['source.json', 'receipt.json', 'selected.bin'];

test('seal and the offline reader refuse an indexed member length mismatch before reading its payload', (t) => {
  const { sealNodeCampaign, inspectCompletedCampaign } = requireCampaignHistory();

  // (1) SEAL: a real appended byte makes the retained leaf one byte longer than the capture's
  // own member index records. The index is already in hand at that point, so the refusal must
  // be taken from it -- the earlier reader buffered the whole member first and compared
  // lengths only afterwards.
  const sealWorld = runOwnedCapturedWorld(t);
  const sealRoot = deflakeCampaignRoot(sealWorld.fixture, sealWorld.record.runId);
  for (const member of INDEXED_NON_OUTPUT_MEMBERS) {
    const leaf = path.join(sealRoot, 'attempts', '1', member);
    const original = fs.readFileSync(leaf);
    try {
      fs.appendFileSync(leaf, 'x');
      assert.equal(fs.statSync(leaf).size, original.length + 1, `${member}: the retained leaf is now one byte over its recorded length`);
      // Both primitives a payload could travel through are accounted: this refusal must be
      // decided from the member index alone.
      const reads = memberReadSeam(leaf);
      assert.throws(() => sealNodeCampaign({ record: sealWorld.record, expectedAttempts: 1 }, { fsImpl: reads.fsImpl }),
        `${member}: an over-length retained member must refuse the seal`);
      assert.equal(reads.payloadReads(), 0, `${member}: refused from its recorded length, never by reading its payload`);
      assert.equal(fs.existsSync(path.join(sealRoot, 'seal.json')), false, `${member}: a refused seal publishes no marker`);
    } finally {
      fs.writeFileSync(leaf, original, { mode: 0o600 });
    }
    assert.equal(fs.readFileSync(leaf).equals(original), true, `${member}: the injected bytes are restored`);
  }
  assertPrivateLeaf(path.join(sealRoot, 'attempts', '1', 'selected.bin'), 'restored seal member');

  // (2) READER: the same over-length shape in a settled archive.
  const completed = runOwnedCapturedCampaign(t);
  const completedRoot = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const manifestPath = path.join(completedRoot, 'completed.json');
  const expectedDigest = completed.completedRecord.historyCompleted.manifestDigest;
  const pristine = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(pristine.ok, true, `the settled archive must read before any mutation: ${JSON.stringify(pristine)}`);
  for (const member of INDEXED_NON_OUTPUT_MEMBERS) {
    const leaf = path.join(completedRoot, 'attempts', '1', member);
    const original = fs.readFileSync(leaf);
    try {
      fs.appendFileSync(leaf, 'x');
      assert.equal(fs.statSync(leaf).size, original.length + 1, `${member}: the retained leaf is now one byte over its recorded length`);
      const reads = memberReadSeam(leaf);
      const read = inspectCompletedCampaign(manifestPath, { expectedDigest, fsImpl: reads.fsImpl });
      assert.equal(read.ok, false, `${member}: a settled archive with an over-length member must be refused`);
      for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, member);
      assert.equal(reads.payloadReads(), 0, `${member}: refused from its recorded length, never by reading its payload`);
    } finally {
      fs.writeFileSync(leaf, original, { mode: 0o600 });
    }
    assert.equal(fs.readFileSync(leaf).equals(original), true, `${member}: the injected bytes are restored`);
  }
  const restored = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(restored.ok, true, `the restored settled archive still reads: ${JSON.stringify(restored)}`);
});

test('seal refuses a member replaced between its observed lstat and its open, reading no payload and closing once', (t) => {
  const { sealNodeCampaign } = requireCampaignHistory();
  const world = runOwnedCapturedWorld(t);
  const root = deflakeCampaignRoot(world.fixture, world.record.runId);
  const sealPath = path.join(root, 'seal.json');
  const leaf = path.join(root, 'attempts', '1', 'selected.bin');
  const original = fs.readFileSync(leaf);

  // The three shapes a same-UID actor can use to make the object the owner OPENED differ from
  // the object it VALIDATED. All three are private, owned regular files, so only the missing
  // identity/length binding -- never a mode or type refusal -- can reject them.
  const scenarios = [
    ['a same-length, same-bytes private replacement inode', () => {
      const replacement = path.join(root, 'attempts', '1', '.replacement-selected.bin');
      fs.writeFileSync(replacement, original, { mode: 0o600 });
      fs.renameSync(replacement, leaf);
    }],
    ['an in-place shrink of one byte', () => fs.truncateSync(leaf, original.length - 1)],
    ['an in-place extension of one byte', () => fs.appendFileSync(leaf, 'x')],
  ];
  for (const [label, mutate] of scenarios) {
    fs.rmSync(sealPath, { force: true });
    const seam = memberReadSeam(leaf, { beforeOpen: mutate });
    try {
      assert.throws(() => sealNodeCampaign({ record: world.record, expectedAttempts: 1 }, { fsImpl: seam.fsImpl }),
        `${label}: a member whose identity or length changed after the owner's lstat must refuse the seal`);
      assert.equal(seam.payloadReads(), 0, `${label}: the refusal is taken before any payload read`);
      assert.equal(seam.allClosedExactlyOnce(), true, `${label}: the opened descriptor is closed exactly once`);
      assert.equal(fs.existsSync(sealPath), false, `${label}: a refused seal publishes no marker`);
      assert.equal(JSON.parse(fs.readFileSync(world.recordPath, 'utf8')).historySeal, undefined, `${label}: the record names no seal`);
    } finally {
      fs.writeFileSync(leaf, original, { mode: 0o600 });
    }
    assert.equal(fs.readFileSync(leaf).equals(original), true, `${label}: the injected bytes are restored`);
    assertPrivateLeaf(leaf, `${label}: restored member`);
  }
  // Nothing above left a half-applied mutation behind: the restored world still seals.
  assert.equal(sealNodeCampaign({ record: world.record, expectedAttempts: 1 }).campaignRoot, root, 'the restored world still seals');
});

test('the offline reader refuses a member replaced between its observed lstat and its open, reading no payload and closing once', (t) => {
  const { inspectCompletedCampaign } = requireCampaignHistory();
  const completed = runOwnedCapturedCampaign(t);
  const root = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const manifestPath = path.join(root, 'completed.json');
  const expectedDigest = completed.completedRecord.historyCompleted.manifestDigest;

  for (const member of INDEXED_NON_OUTPUT_MEMBERS) {
    const leaf = path.join(root, 'attempts', '1', member);
    const original = fs.readFileSync(leaf);
    const scenarios = [
      ['a same-length, same-bytes private replacement inode', () => {
        const replacement = path.join(root, 'attempts', '1', `.replacement-${member}`);
        fs.writeFileSync(replacement, original, { mode: 0o600 });
        fs.renameSync(replacement, leaf);
      }],
      ['an in-place shrink of one byte', () => fs.truncateSync(leaf, original.length - 1)],
      ['an in-place extension of one byte', () => fs.appendFileSync(leaf, 'x')],
    ];
    for (const [label, mutate] of scenarios) {
      const seam = memberReadSeam(leaf, { beforeOpen: mutate });
      let read;
      try {
        read = inspectCompletedCampaign(manifestPath, { expectedDigest, fsImpl: seam.fsImpl });
      } finally {
        fs.writeFileSync(leaf, original, { mode: 0o600 });
      }
      assert.equal(read.ok, false, `${member} ${label}: must be refused`);
      for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, `${member} ${label}`);
      assert.equal(JSON.stringify(read).includes(completed.record.runId), false, `${member} ${label}: a refusal never echoes the run identity`);
      assert.equal(seam.payloadReads(), 0, `${member} ${label}: the refusal is taken before any payload read`);
      assert.equal(seam.allClosedExactlyOnce(), true, `${member} ${label}: the opened descriptor is closed exactly once`);
    }
    assert.equal(fs.readFileSync(leaf).equals(original), true, `${member}: the injected bytes are restored`);
  }
  const restored = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(restored.ok, true, `the restored settled archive still reads: ${JSON.stringify(restored)}`);
});

test('a member that grows or shrinks while it is read is refused inside its observed byte bound', (t) => {
  const { sealNodeCampaign, inspectCompletedCampaign } = requireCampaignHistory();

  // (1) SEAL. The leaf's own recorded length is the bound: at most that many bytes plus the
  // one EOF probe byte may ever be returned, so a growing target can never be accumulated into
  // an expanding spool. The earlier reader looped to EOF and returned every appended byte.
  const sealWorld = runOwnedCapturedWorld(t);
  const sealRoot = deflakeCampaignRoot(sealWorld.fixture, sealWorld.record.runId);
  const sealPath = path.join(sealRoot, 'seal.json');
  const sealLeaf = path.join(sealRoot, 'attempts', '1', 'selected.bin');
  const sealBytes = fs.readFileSync(sealLeaf);
  assert.equal(sealBytes.length > 1, true, 'the retained member has a real length to bound');
  const sealCases = [
    ['a member that grows while it is read', { afterFirstRead: () => fs.appendFileSync(sealLeaf, Buffer.alloc(4096, 'g')) }],
    ['a member that shrinks while it is read', { afterFirstRead: () => fs.truncateSync(sealLeaf, sealBytes.length - 1) }],
    ['an injected read count larger than the requested length', { invalidCount: true }],
  ];
  for (const [label, options] of sealCases) {
    fs.rmSync(sealPath, { force: true });
    const seam = memberReadSeam(sealLeaf, options);
    try {
      assert.throws(() => sealNodeCampaign({ record: sealWorld.record, expectedAttempts: 1 }, { fsImpl: seam.fsImpl }), `${label}: must refuse the seal`);
      assert.equal(seam.bytesReturned() <= sealBytes.length + 1, true, `${label}: at most the recorded length plus the one EOF probe byte is returned`);
      assert.equal(seam.allClosedExactlyOnce(), true, `${label}: the opened descriptor is closed exactly once`);
      assert.equal(fs.existsSync(sealPath), false, `${label}: a refused seal publishes no marker`);
      assert.equal(JSON.parse(fs.readFileSync(sealWorld.recordPath, 'utf8')).historySeal, undefined, `${label}: the record names no seal`);
    } finally {
      fs.writeFileSync(sealLeaf, sealBytes, { mode: 0o600 });
    }
    assert.equal(fs.readFileSync(sealLeaf).equals(sealBytes), true, `${label}: the injected bytes are restored`);
  }

  // (2) READER: the same during-read mutations in a settled archive, where a mutation must
  // yield a refusal rather than a CAPTURED_HISTORY observation.
  const completed = runOwnedCapturedCampaign(t);
  const completedRoot = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const manifestPath = path.join(completedRoot, 'completed.json');
  const expectedDigest = completed.completedRecord.historyCompleted.manifestDigest;
  const readerLeaf = path.join(completedRoot, 'attempts', '1', 'selected.bin');
  const readerBytes = fs.readFileSync(readerLeaf);
  const readerCases = [
    ['a member that grows while it is read', { afterFirstRead: () => fs.appendFileSync(readerLeaf, Buffer.alloc(4096, 'g')) }],
    ['a member that shrinks while it is read', { afterFirstRead: () => fs.truncateSync(readerLeaf, readerBytes.length - 1) }],
    ['an injected read count larger than the requested length', { invalidCount: true }],
  ];
  for (const [label, options] of readerCases) {
    const seam = memberReadSeam(readerLeaf, options);
    let read;
    try {
      read = inspectCompletedCampaign(manifestPath, { expectedDigest, fsImpl: seam.fsImpl });
    } finally {
      fs.writeFileSync(readerLeaf, readerBytes, { mode: 0o600 });
    }
    assert.equal(read.ok, false, `${label}: the settled archive must be refused, never observed as history`);
    for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, label);
    assert.equal(seam.bytesReturned() <= readerBytes.length + 1, true, `${label}: at most the recorded length plus the one EOF probe byte is returned`);
    assert.equal(seam.allClosedExactlyOnce(), true, `${label}: the opened descriptor is closed exactly once`);
  }
  const restored = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(restored.ok, true, `the restored settled archive still reads: ${JSON.stringify(restored)}`);
});

test('an unindexed descriptor leaf that grows while it is read is refused inside its observed size bound', (t) => {
  const { inspectCompletedCampaign } = requireCampaignHistory();
  // The descriptor JSON carries no recorded length to check against, so its bound is the
  // length OBSERVED for it -- still exactly one observed length plus the one EOF probe byte,
  // never an unbounded EOF stream. This is the observed-size branch, not the indexed
  // recorded-length branch exercised above.
  const completed = runOwnedCapturedCampaign(t);
  const root = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const manifestPath = path.join(root, 'completed.json');
  const expectedDigest = completed.completedRecord.historyCompleted.manifestDigest;
  const pristine = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(pristine.ok, true, `the settled archive must read before any mutation: ${JSON.stringify(pristine)}`);

  const descriptors = ['completed.json', 'seal.json', path.join('attempts', '1', 'capture.json')];
  for (const relative of descriptors) {
    const leaf = path.join(root, relative);
    const original = fs.readFileSync(leaf);
    const seam = memberReadSeam(leaf, { afterFirstRead: () => fs.appendFileSync(leaf, Buffer.alloc(4096, 'g')) });
    let read;
    try {
      read = inspectCompletedCampaign(manifestPath, { expectedDigest, fsImpl: seam.fsImpl });
    } finally {
      fs.writeFileSync(leaf, original, { mode: 0o600 });
    }
    assert.equal(read.ok, false, `${relative}: a descriptor that grows under the reader must be refused, never observed as history`);
    for (const error of read.errors) assert.match(error, HISTORY_REFUSAL_CATEGORY, relative);
    assert.equal(seam.bytesReturned() <= original.length + 1, true, `${relative}: at most the observed length plus the one EOF probe byte is returned`);
    assert.equal(seam.allClosedExactlyOnce(), true, `${relative}: the opened descriptor is closed exactly once`);
    assert.equal(fs.readFileSync(leaf).equals(original), true, `${relative}: the injected bytes are restored`);
  }
  const restored = inspectCompletedCampaign(manifestPath, { expectedDigest });
  assert.equal(restored.ok, true, `the restored settled archive still reads: ${JSON.stringify(restored)}`);
  assert.equal(restored.kind, 'CAPTURED_HISTORY');
  assert.equal(restored.authority, 'historical-only');
});

test('a member returned in several positive chunks and then genuine EOF still reconstructs', (t) => {
  const { sealNodeCampaign, inspectCompletedCampaign } = requireCampaignHistory();
  // Short reads are ordinary POSIX behaviour, not a fault: the contract is that the
  // reconstructed bytes equal the recorded identity. Both owners must therefore keep reading
  // across positive short reads until the genuine EOF, and both are proved here through a
  // filesystem that never returns more than three bytes at a time for ANY leaf.
  const sealWorld = runOwnedCapturedWorld(t);
  const sealRoot = deflakeCampaignRoot(sealWorld.fixture, sealWorld.record.runId);
  const sealed = sealNodeCampaign({ record: sealWorld.record, expectedAttempts: 1 }, { fsImpl: chunkedReadFs() });
  assert.equal(sealed.campaignRoot, sealRoot, 'a short-chunk filesystem still reconstructs every indexed member');
  assert.match(sealed.sealDigest, /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sealRoot, 'seal.json'), 'utf8')).captures.length, 1);

  const completed = runOwnedCapturedCampaign(t);
  const completedRoot = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const read = inspectCompletedCampaign(path.join(completedRoot, 'completed.json'), {
    expectedDigest: completed.completedRecord.historyCompleted.manifestDigest,
    fsImpl: chunkedReadFs(),
  });
  assert.equal(read.ok, true, `a short-chunk filesystem still reconstructs the settled archive: ${JSON.stringify(read)}`);
  assert.equal(read.kind, 'CAPTURED_HISTORY');
  assert.equal(read.authority, 'historical-only');
});

test('a valid zero-length non-output member is still accepted at seal', (t) => {
  const { sealNodeCampaign } = requireCampaignHistory();
  const world = runOwnedCapturedWorld(t);
  const root = deflakeCampaignRoot(world.fixture, world.record.runId);
  const leaf = path.join(root, 'attempts', '1', 'selected.bin');
  const capturePath = path.join(root, 'attempts', '1', 'capture.json');
  const originalBytes = fs.readFileSync(leaf);
  const originalCapture = fs.readFileSync(capturePath);
  assert.equal(originalBytes.length > 0, true, 'the real captured selected source is a positive-length member');
  try {
    // The member index is the only stored fact about this member's STORAGE shape, so the
    // fixture declares the zero length the truncated leaf now has: a storage-shape case that
    // must not become a global positive-length requirement. It claims no real execution and no
    // authentication of the mutated fixture -- the strict native verifier is untouched.
    fs.truncateSync(leaf, 0);
    const capture = JSON.parse(originalCapture.toString('utf8'));
    capture.members['selected.bin'] = { bytes: 0, sha256: sha256(Buffer.alloc(0)) };
    fs.writeFileSync(capturePath, `${JSON.stringify(capture, null, 2)}\n`, { mode: 0o600 });
    const sealed = sealNodeCampaign({ record: world.record, expectedAttempts: 1 });
    assert.equal(sealed.campaignRoot, root, 'a zero-length non-output member does not block the seal');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'seal.json'), 'utf8')).captures.length, 1);
  } finally {
    fs.writeFileSync(leaf, originalBytes, { mode: 0o600 });
    fs.writeFileSync(capturePath, originalCapture, { mode: 0o600 });
  }
  assert.equal(fs.readFileSync(leaf).equals(originalBytes), true, 'the truncated member bytes are restored');
  assert.equal(fs.readFileSync(capturePath).equals(originalCapture), true, 'the member index is restored');
});

test('the untouched capture seals and its settled archive still reads as CAPTURED_HISTORY historical-only', (t) => {
  const { sealNodeCampaign, inspectCompletedCampaign } = requireCampaignHistory();
  // The positive control for the metadata-first refusals above: an untouched world must still
  // seal, and an untouched settled archive must still be observed as history -- never as a
  // verdict, and never through a loosened check.
  const world = runOwnedCapturedWorld(t);
  const root = deflakeCampaignRoot(world.fixture, world.record.runId);
  const sealed = sealNodeCampaign({ record: world.record, expectedAttempts: 1 });
  assert.equal(sealed.campaignRoot, root);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'seal.json'), 'utf8')).captures.length, 1);

  const completed = runOwnedCapturedCampaign(t);
  const completedRoot = deflakeCampaignRoot(completed.fixture, completed.record.runId);
  const read = inspectCompletedCampaign(path.join(completedRoot, 'completed.json'), {
    expectedDigest: completed.completedRecord.historyCompleted.manifestDigest,
  });
  assert.equal(read.ok, true, `an untouched settled archive must still read: ${JSON.stringify(read)}`);
  assert.equal(read.kind, 'CAPTURED_HISTORY');
  assert.equal(read.authority, 'historical-only');
  assert.equal(read.attempts, 1);
  assert.equal(read.runId, completed.record.runId);
  assert.equal(read.sourceTree, completed.record.sourceTree);
});
