'use strict';

// Proves the "12 holders / 3 reset paths" problem is fixed -- every one of
// the 5 reset paths (bootstrap seed, socket-generation change, apply-gap reactivation,
// projection publish, L0 evicted-cache rehydrate) now goes through the ONE reset function
// (resetFrameApplyState) and the ONE tuple (_stateSyncBaseline). The bootstrap-seed and
// socket-generation tests below replace the RED-ON-BASE evidence twins this file used to carry.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const stateSyncClient = require('../public/js/state-sync-client');
// The desync-latch block folded in at the foot of this file calls the same module
// `StateSyncClient`; one require, two spellings, no second copy of it.
const StateSyncClient = stateSyncClient;

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const runtime01 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-01.js'), 'utf8');

function runSlicedFunction(source, name, sourcePath) {
  const { text } = extractFunctionSource(source, name, { kind: 'function', sourcePath });
  // The sliced functions now call `window.StateSyncClient.resetFrameApplyState`/
  // `commitBaseline` -- inject the real module as `window.StateSyncClient` so the
  // slice exercises the real reset/commit logic, not a mock.
  const context = { Number, Math, window: { StateSyncClient: stateSyncClient, send: () => {} } };
  vm.createContext(context);
  vm.runInContext(`${text}\nthis.__fn = ${name};`, context);
  return context.__fn;
}

// A session with 240 applied frames' worth of "verified" state -- the shape every reset path
// under test is supposed to clear (`resetFrameApplyState` is the only function allowed to
// clear the tuple, and every reset path must call it).
function staleSession() {
  return {
    _id: 'sess-stale',
    _stateSyncBaseline: { seq: 240, gridRevision: 238, surfaceEpoch: 3, socketGeneration: 3 },
    _stateSyncFrameContent: {
      protocol: 2, surfaceEpoch: 3, receivedSeq: 240, parsedSeq: 240,
      verifiedSeq: 240, verifiedGridRevision: 238, pendingFrame: null,
      lastMismatch: null, automaticRecoveryCount: 0, degraded: false,
    },
    _contentAppliedSeq: 240,
    _stateSyncLastReceivedSeq: 240,
    _stateSyncLastRenderedSeq: 240,
    _stateSyncSequenceSocketGeneration: 3,
  };
}

// The generic post-reset contract: once a reset path has run, (1) the tuple is
// null, (2) a delta is refused with 'request-keyframe', (3) a keyframe commits a fresh tuple,
// (4) the next delta matching that tuple applies. This is the SAME chain after every reset path
// (they all funnel through the one resetFrameApplyState + the one stateSyncFrameAction/
// commitBaseline), so it is asserted once per site rather than duplicating the whole apply
// pipeline per site.
function assertPostResetContract(s) {
  assert.equal(s._stateSyncBaseline, null, 'every reset path must clear the tuple');
  const delta = { seq: 241, baseSeq: 240, gridRevision: 239, baseGridRevision: 238 };
  assert.equal(
    stateSyncClient.stateSyncFrameAction(s._stateSyncBaseline, delta),
    'request-keyframe',
    'a delta against the pre-reset baseline is refused once the tuple is null',
  );
  const keyframe = { seq: 300, baseSeq: 0, gridRevision: 1, baseGridRevision: 0, socketGeneration: 3 };
  assert.equal(stateSyncClient.stateSyncFrameAction(s._stateSyncBaseline, keyframe), 'apply');
  stateSyncClient.commitBaseline(s, keyframe, { gridRevision: keyframe.gridRevision, surfaceEpoch: 1 });
  assert.deepEqual(s._stateSyncBaseline, { seq: 300, gridRevision: 1, surfaceEpoch: 1, socketGeneration: 3 });
  const nextDelta = { seq: 301, baseSeq: 300, gridRevision: 2, baseGridRevision: 1, surface: { epoch: 1 } };
  assert.equal(stateSyncClient.stateSyncFrameAction(s._stateSyncBaseline, nextDelta), 'apply');
}

test('bootstrap seed resets the tuple then commits the reservation-proved baseline', () => {
  const seed = runSlicedFunction(html, '_seedTerminalBootstrapSequence', path.join(__dirname, '..', 'public', 'index.html'));
  const s = staleSession();
  seed(s, { baseSeq: 12, socketGeneration: 5, gridRevision: 4, surfaceEpoch: 1 });
  // The seed both resets (clearing the stale 240-lineage verified state) AND
  // immediately commits the NEW baseline the bootstrap reservation proved -- so the tuple is
  // never observably null here, but it must be the reservation's values, not a stale mix.
  assert.deepEqual(s._stateSyncBaseline, { seq: 12, gridRevision: 4, surfaceEpoch: 1, socketGeneration: 5 },
    'the bootstrap seed commits gridRevision/surfaceEpoch from the reservation, not just baseSeq');
  assert.equal(s._stateSyncFrameContent.verifiedGridRevision, 0, 'the reset clears the stale verified-content tuple before recommitting');
  assert.equal(s._stateSyncFrameContent.verifiedSeq, 0);
});

test('a socket-generation change resets the tuple (no re-seed)', () => {
  const reset = runSlicedFunction(runtime01, '_resetStateSyncSequenceWatermarks', path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-01.js'));
  const s = staleSession();
  reset(s, 4);
  assert.equal(s._stateSyncSequenceSocketGeneration, 4);
  assertPostResetContract(s);
});

test('resetFrameApplyState is the one function every reset path shares', () => {
  const s = staleSession();
  stateSyncClient.resetFrameApplyState(s, 'unit-test');
  assertPostResetContract(s);
});

// The test "apply-gap reactivation calls resetFrameApplyState with a reason" is DELETED:
// the delivery-path reset deleted
// _onTerminalApplyGapReactivation (runtime-02.js) along with the 'terminal-reactivate-required'
// dispatch case it was reached from -- grep confirms zero senders of that wire type anywhere in
// server.js/lib/, so `_collectVisibleSessionIds()...resetFrameApplyState?.(s, 'apply-gap')`
// call site this test pinned no longer exists. The shared-reset test above already covers resetFrameApplyState's own
// post-reset contract independent of any one caller.

// The test "projection publish copies the tuple through commitBaseline or resets" is DELETED:
// the delivery-path reset removed
// the detached-candidate projection-recovery mechanism whose promotion step (_stageDetachedTerminal
// Projection's publish() closure, index.html) was the only site that ever reset via
// resetFrameApplyState(incumbent, 'projection-publish') -- that reset path no longer exists
// (`grep -c "'projection-publish'" public/index.html` is 0), so there is nothing left to pin.

test('L0 evicted-cache rehydrate resets, never Math.max-seeds, the tuple', () => {
  assert.match(
    html,
    /resetFrameApplyState\?\.\(s, 'l0-rehydrate'\)/,
    'the L0 rehydrate path must reset the tuple, not claim an accepted seq via Math.max',
  );
  assert.doesNotMatch(
    html.slice(html.indexOf('_l0CacheApplied = true'), html.indexOf('_l0CacheApplied = true') + 800),
    /_stateSyncLastSeq\s*=\s*Math\.max/,
    'the L0 rehydrate path must never Math.max-merge a seq across lifetimes',
  );
  const s = staleSession();
  stateSyncClient.resetFrameApplyState(s, 'l0-rehydrate');
  assertPostResetContract(s);
});

test('commitBaseline is the only writer of _stateSyncBaseline outside resetFrameApplyState\'s null', () => {
  // Source-level contract test: exactly one `_stateSyncBaseline =` write site
  // across public/** outside resetFrameApplyState's `= null` -- inside commitBaseline itself.
  const publicDir = path.join(__dirname, '..', 'public');
  const jsFiles = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') || entry.name === 'index.html') jsFiles.push(full);
    }
  })(publicDir);
  const assignmentSites = [];
  for (const file of jsFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /_stateSyncBaseline\s*=(?!=)/g;
    let match;
    while ((match = re.exec(text))) {
      const before = text.slice(0, match.index);
      const line = before.split('\n').length;
      const lineText = text.split('\n')[line - 1];
      // Object-literal field declarations (`_stateSyncBaseline: null,` or a property name
      // followed by `: null`) and `resetFrameApplyState`'s own `session._stateSyncBaseline =
      // null;` are the sanctioned "start empty" / "reset" shapes -- everything else must be
      // inside commitBaseline.
      if (/_stateSyncBaseline\s*:\s*null/.test(lineText)) continue; // literal init, not an assignment
      if (/session\._stateSyncBaseline\s*=\s*null;/.test(lineText)) continue; // resetFrameApplyState's own reset
      assignmentSites.push({ file: path.relative(publicDir, file), line, lineText: lineText.trim() });
    }
  }
  const outsideCommitBaseline = assignmentSites.filter((site) => {
    // The client is one file or, once split by tools/split-file.js, its state-sync-client/ directory;
    // any hit outside it is a violation.
    if (!/(^|\/)state-sync-client(\.js$|\/)/.test(site.file)) return true;
    // Inside the client: only commitBaseline's own body (in the file that holds the hit) may assign the tuple.
    const siteSource = fs.readFileSync(path.join(publicDir, site.file), 'utf8');
    const commitBaselineStart = siteSource.indexOf('function commitBaseline');
    if (commitBaselineStart < 0) return true;
    const commitBaselineEnd = siteSource.indexOf('\n  }', commitBaselineStart);
    const offset = siteSource.split('\n').slice(0, site.line - 1).join('\n').length;
    return !(offset >= commitBaselineStart && offset <= commitBaselineEnd);
  });
  assert.deepEqual(outsideCommitBaseline, [], 'only commitBaseline may write _stateSyncBaseline');
});

test('terminal-bootstrap-client.js parser round-trips gridRevision/surfaceEpoch', () => {
  const { createTerminalBootstrapClient } = require('../public/js/terminal-bootstrap-client');
  const client = createTerminalBootstrapClient();
  client.request('sess-1', 0, 0, {});
  const action = client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'sess-1', mode: 'base', baseSeq: 5,
    cols: 80, rows: 24, ansi: '', gridRevision: 3, surfaceEpoch: 1,
  });
  assert.equal(action, 'apply-base');
});

test('terminal-bootstrap-client.js rejects an old-shape result missing gridRevision/surfaceEpoch', () => {
  const { createTerminalBootstrapClient } = require('../public/js/terminal-bootstrap-client');
  const client = createTerminalBootstrapClient();
  client.request('sess-2', 0, 0, {});
  assert.throws(() => client.acceptResult({
    type: 'terminal-bootstrap-result', id: 'sess-2', mode: 'unchanged', baseSeq: 0,
  }), /gridRevision/, 'an old-shape result (no gridRevision/surfaceEpoch) must fail strict parsing -- the existing client-build-skew reload nudge handles this, not a new fallback');
});

// =============================================================================================

// The desync latch after a bootstrap:
//   - a baseline reset ends the desync episode: `resetFrameApplyState` now clears
//     `_stateSyncDesyncReqHaveSeq`, so a reset-to-null episode whose haveSeq (0) repeats
//     the stale latch value still asks.
//   - every dropped delta has a recovery that reaches the sender, or a beacon says why:
//     `deps.onSkipped(gate, frame, info)` now carries requestSent / latchHaveSeq / have,
//     and the index.html beacon forwards them.
// The bug shape: once a socket-generation reset leaves the client holding haveSeq 0 in the
// latch, every later reset-to-null episode computes haveSeq 0, matches the stale latch, and
// stays silent -- no keyframe-req reaches the box, its 8-frame window fills, and typing freezes
// until the sweep.

// A base-mismatched delta: its base tuple is NOT the committed baseline, so
// stateSyncFrameAction returns 'request-keyframe'. No `type: 'frame-v2'`, so
// validateFrameEnvelope passes it through untouched -- the same shape the existing
// apply-accounting desync rig uses.
function mismatchedDelta(seq, baseSeq = 11, baseGridRevision = 11, surfaceEpoch = 1) {
  return { seq, baseSeq, baseGridRevision, surface: { epoch: surfaceEpoch, cols: 80, rows: 24 } };
}

function rig() {
  const requests = [];
  const skipped = [];
  const session = { _stateSyncBaseline: null };
  const deps = {
    requestKeyframe: (...args) => { requests.push(args); },
    onSkipped: (gate, frame, info) => { skipped.push({ gate, seq: frame.seq, info }); },
  };
  return { session, deps, requests, skipped };
}

// --- A reset ends the desync episode ---------------------------------------------
test('a reset clears the one-shot desync latch, so the next episode asks again', () => {
  const r = rig();

  // Episode 1: baseline null -> haveSeq 0. The first mismatch asks...
  assert.strictEqual(StateSyncClient.applyFrame(r.session, null, mismatchedDelta(100), r.deps), 'request-keyframe');
  assert.strictEqual(r.requests.length, 1, 'baseline null: the first mismatch asks');
  assert.deepStrictEqual(r.requests[0][1], { haveSeq: 0 }, 'haveSeq is 0 with no committed baseline');
  assert.strictEqual(r.session._stateSyncDesyncReqHaveSeq, 0, 'the latch remembers the episode');

  // ...and a second mismatch in the same episode stays silent (dedupe kept).
  assert.strictEqual(StateSyncClient.applyFrame(r.session, null, mismatchedDelta(101), r.deps), 'request-keyframe');
  assert.strictEqual(r.requests.length, 1, 'a repeat at the same haveSeq stays silent');

  // A reset starts a NEW episode. With the original resetFrameApplyState the stale latch (0)
  // survived and this third mismatch -- haveSeq 0 again -- never sent a request.
  assert.strictEqual(StateSyncClient.resetFrameApplyState(r.session, 'bootstrap'), true);
  assert.strictEqual(r.session._stateSyncDesyncReqHaveSeq, undefined, 'the reset clears the latch');
  assert.strictEqual(StateSyncClient.applyFrame(r.session, null, mismatchedDelta(102), r.deps), 'request-keyframe');
  assert.strictEqual(r.requests.length, 2, 'a post-reset desync asks again (fails before the fix)');
  assert.deepStrictEqual(r.requests[1][1], { haveSeq: 0 });

  // Dedupe still holds inside the new episode.
  assert.strictEqual(StateSyncClient.applyFrame(r.session, null, mismatchedDelta(103), r.deps), 'request-keyframe');
  assert.strictEqual(r.requests.length, 2, 'the new episode asks exactly once');
});

// --- The skip beacon carries the baseline tuple and the request truth ------------
test('a desync onSkipped info carries requestSent, latchHaveSeq and the baseline tuple', () => {
  const fixtureBaseline = { seq: 10, gridRevision: 10, surfaceEpoch: 1, socketGeneration: 7 };
  const requests = [];
  const skipped = [];
  const session = { _stateSyncBaseline: { ...fixtureBaseline } };
  const deps = {
    requestKeyframe: (...args) => { requests.push(args); },
    onSkipped: (gate, frame, info) => { skipped.push({ gate, seq: frame.seq, info }); },
  };
  // A delta whose base (seq 11 / gridRevision 11 / epoch 1) does not match the baseline tuple.
  const delta = mismatchedDelta(50);

  assert.strictEqual(StateSyncClient.applyFrame(session, null, delta, deps), 'request-keyframe');
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(skipped.length, 1);
  const first = skipped[0];
  assert.strictEqual(first.gate, 'request-keyframe');
  assert.strictEqual(first.info.requestSent, true, 'the first mismatch of an episode sent the request');
  assert.strictEqual(first.info.latchHaveSeq, 10, 'the latch records the baseline seq');
  assert.deepStrictEqual(first.info.have, fixtureBaseline, 'the beacon carries the committed baseline tuple');

  // A repeat delta in the same episode is still skipped/reported, but sends nothing.
  assert.strictEqual(StateSyncClient.applyFrame(session, null, mismatchedDelta(51), deps), 'request-keyframe');
  assert.strictEqual(skipped.length, 2);
  assert.strictEqual(skipped[1].info.requestSent, false, 'the deduped repeat sent no request');
  assert.strictEqual(skipped[1].info.latchHaveSeq, 10);
  assert.deepStrictEqual(skipped[1].info.have, fixtureBaseline);

  // A null baseline reports have: null (and latchHaveSeq 0 after the first ask).
  const nullRig = rig();
  StateSyncClient.applyFrame(nullRig.session, null, mismatchedDelta(60), nullRig.deps);
  assert.strictEqual(nullRig.skipped[0].info.have, null);
  assert.strictEqual(nullRig.skipped[0].info.requestSent, true);
  assert.strictEqual(nullRig.skipped[0].info.latchHaveSeq, 0);

  // sendOk is the page's send() verdict: requestKeyframe returning true / false / nothing.
  for (const [returned, expected] of [[true, true], [false, false], [undefined, false]]) {
    const seen = [];
    StateSyncClient.applyFrame({ _stateSyncBaseline: { ...fixtureBaseline } }, null, mismatchedDelta(70), {
      requestKeyframe: () => returned,
      onSkipped: (gate, frame, info) => { seen.push(info); },
    });
    assert.strictEqual(seen[0].sendOk, expected, `requestKeyframe returned ${returned}`);
  }
  assert.strictEqual(first.info.sendOk, false, 'a spy that returns nothing is not a confirmed send');
  assert.strictEqual(skipped[1].info.sendOk, false, 'a deduped repeat sends nothing');
});

test('a dims-skip carries {requestSent:true, sendOk:null, latchHaveSeq:-1, have:null}', () => {
  const skipped = [];
  const session = { _stateSyncBaseline: { seq: 40, gridRevision: 12, surfaceEpoch: 3, socketGeneration: 1 } };
  const deps = {
    requestKeyframe: () => {},
    setDims: () => true,
    onSkipped: (gate, frame, info) => { skipped.push({ gate, frame, info }); },
  };
  const term = { cols: 80, rows: 24 };
  const frame = { seq: 300, baseSeq: 40, baseGridRevision: 12, surface: { epoch: 3, cols: 100, rows: 24 } };
  assert.strictEqual(StateSyncClient.applyFrame(session, term, frame, deps), 'request-keyframe');
  assert.deepStrictEqual(skipped[0].info, { requestSent: true, sendOk: null, latchHaveSeq: -1, have: null });
});

// --- Meta-test: N resets each followed by an 8-delta window produce N requests ----------
test('meta: 5 resets, each followed by a window of 8 mismatched deltas, produce exactly 5 requests', () => {
  const r = rig();
  for (let episode = 0; episode < 5; episode += 1) {
    assert.strictEqual(StateSyncClient.resetFrameApplyState(r.session, 'bootstrap'), true);
    for (let i = 0; i < 8; i += 1) {
      assert.strictEqual(
        StateSyncClient.applyFrame(r.session, null, mismatchedDelta(500 + episode * 10 + i), r.deps),
        'request-keyframe',
      );
    }
  }
  assert.strictEqual(r.requests.length, 5, 'one request per episode: the latch dedupes inside, the reset re-arms');
  assert.strictEqual(r.skipped.length, 40, 'every skipped frame is still reported');
});
