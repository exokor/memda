'use strict';

// the FINAL-REVIEW LANDING GATE — `land submit` refuses a `reviewPolicy:'final'` lane whose tip no
// APPROVED review covers.
//
// Tier: unit. Every fixture is a REAL throwaway git repository built through the shared fixture helper
// (`tests/helpers/git-repo-fixture.js` owns the only spawn call, so this file stays unit-tier) and a
// REAL lane marker written by the real `writeLaneMarker`. The review store is stubbed per case
// (`deps.readFinalReviewRow`), except for the two cases that prove the REAL read-only reader against a
// real temp `core.db`.
//
// Case map:
//   A final lane with no receipt is refused and creates no job.
//   An approve receipt for the tip is admitted by 'head'.
//   Approved H, then `git merge main` giving T ≠ H, same patch-id.
//   Approved H, then an amend.
//   A receipt FILE with no lane_final_reviews row (a forgery).
//   'none'/'checkpoint'/marker-less lanes: no DB handle, no git command.
//   A corrupt marker.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test, after, beforeEach, afterEach } = require('node:test');

const { makeRepoTracker, patchIdRange } = require('./helpers/git-repo-fixture');
// The SERVER's reader (async, two-state) and the marker filename. The CLI's sync reader is imported
// from the gate below — moved it there so `lib/program/lane-marker.js` (loaded by the CTM
// server main thread) never gains sync `fs`.
const { writeLaneMarker, readLaneMarker, resolveWorktreeGitDir, patchLaneMarker, MARKER_FILENAME } = require('../lib/program/lane-marker');
const {
  finalReviewPrecheck, readFinalReviewRowFromStore, coreDbPath,
  readLaneMarkerSync, resolveWorktreeGitDirSync, reviewerDoubtRefusal,
} = require('../lib/landing/final-review-gate');
const { FINAL_RECEIPT_DIR, FINAL_RECEIPT_KIND } = require('../lib/lane-review/constants');
const { landingDir } = require('../lib/landing/state');
const submit = require('../lib/landing/submit');
// The gate's `deps.git` seam is the SYNC runner (`lib/landing/git.js#runGitRaw`), so
// a case can delegate every call except the one it wants to fail.
const { runGitRaw } = require('../lib/landing/git');

const tracker = makeRepoTracker();
const scratch = [];
after(() => {
  tracker.cleanup();
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

/* ------------------------------------------------------------------ *
 * fixtures: a real repo whose `lane` branch is one commit ahead of `main`
 * ------------------------------------------------------------------ */

const LANE_BRANCH = 'prog-lane-final';
const PROGRAM = 'prog_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';

/**
 * A real repo: `main` (the landing target) with one commit, plus a `lane` branch carrying ONE commit
 * of its own — exactly the shape `land submit` sees. Returns the tip of the lane branch.
 */
function makeLaneRepo() {
  const repo = tracker.make({ branch: 'main' });
  repo.git('checkout', '-q', '-b', LANE_BRANCH);
  fs.writeFileSync(path.join(repo.dir, 'work.txt'), 'reviewed change\n');
  repo.git('add', 'work.txt');
  repo.git('commit', '-q', '-m', 'lane change');
  return repo;
}

/** The lane's own change: the patch-id a receipt binds to. */
function lanePatchId(repo) {
  const base = repo.git('merge-base', 'main', 'HEAD').trim();
  return patchIdRange(repo.dir, base, repo.git('rev-parse', 'HEAD').trim());
}

/** Write a lane marker through the REAL writer (`reviewPolicy` only when one is named). */
function markLane(repo, { reviewPolicy = 'final', branch = LANE_BRANCH, ticketId = 'lane_0123456789abcdef' } = {}) {
  return writeLaneMarker({ worktreePath: repo.dir, programId: 'prog_0123456789abcdef', ticketId, branch, reviewPolicy });
}

function receiptDir(repo) {
  return path.join(repo.dir, '.git', FINAL_RECEIPT_DIR);
}

/** A receipt FILE, written by hand — the shape the gate scans for. `slot: 2` writes the '.s2.json'
 *  name and stamps `reviewer_slot: 2`; a slot-1 receipt carries no `reviewer_slot` key. */
function writeReceiptFile(repo, { reviewId, head, patchId, verdict = 'approve', slot = 1 }) {
  const dir = receiptDir(repo);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, slot === 2 ? `${head}.s2.json` : `${head}.json`);
  const receipt = {
    version: 1,
    kind: FINAL_RECEIPT_KIND,
    review_id: reviewId,
    ticket_id: 'lane_0123456789abcdef',
    head,
    merge_base: 'a'.repeat(40),
    patch_id: patchId,
    round: 1,
    verdict,
    confidence: 88,
    findings_count: 0,
    reviewer: { model: 'reviewer-model', route: 'reviewer-route' },
    at: '2026-11-27T00:00:00.000Z',
  };
  if (slot === 2) receipt.reviewer_slot = 2;
  fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
  return file;
}

/** The `lane_final_reviews` row the store would hand back for `reviewId` — or none. */
function rowFor(reviewId, { head, verdict = 'approve', reviewerSlot = /_s2$/.test(String(reviewId)) ? 2 : 1 }) {
  return { id: reviewId, head, verdict, state: 'done', ticketId: 'lane_0123456789abcdef', reviewerSlot };
}

/** A guard: a seam that must NEVER be reached in the case under test. */
function forbidden(what) {
  const calls = [];
  return { calls, fn: (...args) => { calls.push(args); throw new Error(`the gate ${what}`); } };
}

/** The refusal rows `queue.recordRefusal` wrote under the world's landing dir. */
function refusalRows(cwd) {
  const dir = path.join(landingDir(cwd), 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* expected: nothing has been refused in this world yet */
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(line));
  }
  return rows.filter((row) => row.event === 'refused');
}

/* ------------------------------------------------------------------ *
 * fixtures: the two shapes git puts at `<worktree>/.git`
 * ------------------------------------------------------------------ */

/** A LINKED WORKTREE: `<main>/.git/worktrees/x` on disk, and `<worktree>/.git` a pointer FILE. */
function makeLinkedWorktree({ relativePointer = false } = {}) {
  const main = tmpDir('ctm-lane-main-');
  const worktreePath = path.join(main, 'wt');
  fs.mkdirSync(worktreePath, { recursive: true });
  const gitDir = path.join(main, '.git', 'worktrees', 'x');
  fs.mkdirSync(gitDir, { recursive: true });
  const pointer = relativePointer ? path.relative(worktreePath, gitDir) : gitDir;
  fs.writeFileSync(path.join(worktreePath, '.git'), `gitdir: ${pointer}\n`);
  return { main, worktreePath, gitDir };
}

/** A PLAIN checkout: `<repo>/.git` is a real directory. */
function makePlainCheckout() {
  const root = tmpDir('ctm-lane-plain-');
  fs.mkdirSync(path.join(root, '.git'));
  return { root, gitDir: path.join(root, '.git') };
}

/* ------------------------------------------------------------------ *
 * the sync marker reader — CLI-only, so lane-marker.js stays async for the server
 * ------------------------------------------------------------------ */

describe('the sync marker reader (it lives in the gate, not in lane-marker.js)', () => {
  test('readLaneMarkerSync mirrors the server reader for a marker it can parse', async () => {
    const { worktreePath, gitDir } = makeLinkedWorktree();
    assert.deepEqual(readLaneMarkerSync(worktreePath), { state: 'absent', marker: null }, 'no marker yet');

    await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });

    const read = readLaneMarkerSync(worktreePath);
    assert.equal(read.state, 'present');
    assert.equal(read.marker.ticketId, TICKET);
    assert.equal(read.marker.branch, LANE_BRANCH);
    assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), true);
  });

  test('readLaneMarkerSync is a plain checkout too, and keeps `reviewPolicy` — the gate reads it', async () => {
    const { root, gitDir } = makePlainCheckout();
    await writeLaneMarker({ worktreePath: root, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, reviewPolicy: 'final' });

    const read = readLaneMarkerSync(root);

    assert.equal(read.state, 'present');
    assert.equal(read.marker.reviewPolicy, 'final');
    assert.equal(read.marker.programId, PROGRAM);
    assert.equal(readLaneMarkerSync(path.join(root, 'does-not-exist')).state, 'absent', 'a missing worktree has no marker');
    assert.equal(fs.existsSync(path.join(gitDir, MARKER_FILENAME)), true);
  });

  test('readLaneMarkerSync separates "absent" from "unreadable" — the distinction the gate fails closed on', async () => {
    const { worktreePath, gitDir } = makeLinkedWorktree();
    await writeLaneMarker({ worktreePath, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
    const markerPath = path.join(gitDir, MARKER_FILENAME);

    for (const raw of ['{ half-written', 'not json']) {
      fs.writeFileSync(markerPath, raw, 'utf8');
      assert.deepEqual(readLaneMarkerSync(worktreePath), { state: 'unreadable', marker: null }, `${JSON.stringify(raw)} is unreadable, not absent`);
      // …where the server reader (which has no refusal to make) reads the same bytes as "no marker".
      assert.equal(await readLaneMarker(worktreePath), null);
    }

    // A value that parses but is NOT a marker object: the sync reader still refuses to call it a marker.
    // The server reader only maps UNPARSABLE bytes to `null`, so it hands a scalar or array straight
    // through — a caller that trusted it would then read `.reviewPolicy` off a string. Strictness here
    // is the whole point of the sync reader having three states.
    for (const raw of ['"final"', '[1,2]', 'null', '7']) {
      fs.writeFileSync(markerPath, raw, 'utf8');
      assert.deepEqual(readLaneMarkerSync(worktreePath), { state: 'unreadable', marker: null }, `${raw} is not a marker object`);
    }
    fs.writeFileSync(markerPath, '"final"', 'utf8');
    assert.equal(await readLaneMarker(worktreePath), 'final', 'the server reader hands the scalar through');

    fs.rmSync(markerPath);
    assert.deepEqual(readLaneMarkerSync(worktreePath), { state: 'absent', marker: null }, 'a deleted marker is absent again');
  });

  test('resolveWorktreeGitDirSync agrees with the server resolver, and refuses the same shapes', async () => {
    const linked = makeLinkedWorktree();
    const relative = makeLinkedWorktree({ relativePointer: true });
    const plain = makePlainCheckout();

    assert.equal(resolveWorktreeGitDirSync(linked.worktreePath), await resolveWorktreeGitDir(linked.worktreePath));
    assert.equal(resolveWorktreeGitDirSync(linked.worktreePath), linked.gitDir);
    assert.equal(resolveWorktreeGitDirSync(relative.worktreePath), relative.gitDir, 'a relative pointer resolves against the worktree');
    assert.equal(resolveWorktreeGitDirSync(plain.root), plain.gitDir);

    const missing = path.join(plain.root, 'does-not-exist');
    assert.throws(() => resolveWorktreeGitDirSync(missing), /cannot read/);
    await assert.rejects(resolveWorktreeGitDir(missing), /cannot read/);

    const bogus = path.join(plain.root, 'bogus');
    fs.mkdirSync(bogus);
    fs.writeFileSync(path.join(bogus, '.git'), 'not a pointer\n');
    assert.throws(() => resolveWorktreeGitDirSync(bogus), /is not a "gitdir: <path>" pointer file/);

    const empty = path.join(plain.root, 'empty');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, '.git'), 'gitdir:\n');
    assert.throws(() => resolveWorktreeGitDirSync(empty), /is not a "gitdir: <path>" pointer file/);
  });
});

/* ------------------------------------------------------------------ *
 * Lanes this gate does not police
 * ------------------------------------------------------------------ */

describe('a worktree that is not on the final-review policy is not gated', () => {
  test('no marker at all: {gated:false}, no git command and no review-store read', () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    const git = forbidden('ran a git command');
    const row = forbidden('opened the review store');

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { git: git.fn, readFinalReviewRow: row.fn });

    assert.deepEqual(result, { ok: true, gated: false });
    assert.equal(git.calls.length, 0, 'a marker-less worktree runs no git command');
    assert.equal(row.calls.length, 0, 'a marker-less worktree opens no review store');
  });

  test('reviewPolicy "none" and "checkpoint": {gated:false}, no git command, no store read', async (t) => {
    for (const policy of ['none', 'checkpoint']) {
      const repo = makeLaneRepo();
      const tip = repo.git('rev-parse', 'HEAD').trim();
      await markLane(repo, { reviewPolicy: policy });
      t.diagnostic(`${policy}: ${MARKER_FILENAME} written`);
      const git = forbidden('ran a git command');
      const row = forbidden('opened the review store');

      const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { git: git.fn, readFinalReviewRow: row.fn });

      assert.deepEqual(result, { ok: true, gated: false }, `${policy} is not gated`);
      assert.equal(git.calls.length, 0);
      assert.equal(row.calls.length, 0);
    }
  });

  test('a marker from before the policy existed (no reviewPolicy key) is not gated — no retroactive gating', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final' });
    // The marker this lane would have carried had it been created before the policy existed:
    // same file, no `reviewPolicy` key at all.
    const markerPath = path.join(repo.dir, '.git', MARKER_FILENAME);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    delete marker.reviewPolicy;
    fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
    const git = forbidden('ran a git command');

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { git: git.fn });

    assert.deepEqual(result, { ok: true, gated: false });
    assert.equal(git.calls.length, 0);
  });

  test('the real reader still reports a final marker as present (the gate is not skipping)', async () => {
    const repo = makeLaneRepo();
    await markLane(repo, { reviewPolicy: 'final' });

    const read = readLaneMarkerSync(repo.dir);

    assert.equal(read.state, 'present');
    assert.equal(read.marker.reviewPolicy, 'final');
    assert.equal(read.marker.branch, LANE_BRANCH);
  });
});

/* ------------------------------------------------------------------ *
 * The refusals
 * ------------------------------------------------------------------ */

describe('an uncoverable tip is refused', () => {
  test('a final lane with no receipt: final_review_required, and the refusal is recorded', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    const recorded = [];

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: () => null,
        recordRefusal: (entry) => recorded.push(entry),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_required');
        assert.equal(error.tip, tip, 'the refusal names the tip it could not cover');
        assert.equal(error.next_step, 'call memda_checkpoint_review {kind:"final"}');
        return true;
      },
    );
    assert.deepEqual(recorded.map((entry) => entry.reason), ['final_review_required']);
  });

  test('an approve receipt for H does not cover an amended tip: final_review_required', async () => {
    const repo = makeLaneRepo();
    const head = repo.git('rev-parse', 'HEAD').trim();
    const patchId = lanePatchId(repo);
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_amend', head, patchId });
    // A one-line amend: same author, same intent, DIFFERENT diff and therefore a different patch-id.
    fs.writeFileSync(path.join(repo.dir, 'work.txt'), 'reviewed change, amended\n');
    repo.git('add', 'work.txt');
    repo.git('commit', '-q', '--amend', '--no-edit');
    const tip = repo.git('rev-parse', 'HEAD').trim();
    assert.notEqual(tip, head);

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: (id) => rowFor(id, { head }) }),
      (error) => error.code === 'final_review_required',
    );
  });

  test('a receipt FILE with no lane_final_reviews row is a forgery: refused', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_forged', head: tip, patchId: lanePatchId(repo) });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'final_review_required', 'a hand-written file alone is never an allow');
        return true;
      },
    );
  });

  test('a row whose head or verdict disagrees with the file is refused', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_stale', head: tip, patchId: lanePatchId(repo) });

    // The row exists and is approve — but for a DIFFERENT head (a review that was rewritten).
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: 'b'.repeat(40) }),
      }),
      (error) => error.code === 'final_review_required',
    );
    // …and an id match alone is not enough either: the verdict must be approve.
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip, verdict: 'request_changes' }),
      }),
      (error) => error.code === 'final_review_required',
    );
  });

  test('a request_changes receipt that covers the tip: final_review_changes_requested with its review id', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_rc', head: tip, patchId: lanePatchId(repo), verdict: 'request_changes' });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip, verdict: 'request_changes' }),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_changes_requested');
        assert.equal(error.review_id, 'frv_rc');
        assert.equal(error.next_step, 'fix, commit, call memda_checkpoint_review {kind:"final"}');
        return true;
      },
    );
  });

  test('a request_changes receipt for a commit that is NOT the tip is final_review_required, not changes_requested', async () => {
    const repo = makeLaneRepo();
    const reviewedHead = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_old', head: reviewedHead, patchId: lanePatchId(repo), verdict: 'request_changes' });
    // The author acted on the findings: the tip moved, and nothing covers it any more.
    fs.writeFileSync(path.join(repo.dir, 'fix.txt'), 'addressed\n');
    repo.git('add', 'fix.txt');
    repo.git('commit', '-q', '-m', 'address findings');
    const tip = repo.git('rev-parse', 'HEAD').trim();

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: reviewedHead }),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_required', 'a receipt that does not cover the tip blames no findings');
        return true;
      },
    );
  });
});

/* ------------------------------------------------------------------ *
 * The admissions
 * ------------------------------------------------------------------ */

describe('a covering approve receipt, backed by its row, admits the tip', () => {
  test('an approve receipt for the tip: gated, by:"head"', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_head', head: tip, patchId: lanePatchId(repo) });
    const seen = [];

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => { seen.push(id); return rowFor(id, { head: tip }); },
    });

    assert.deepEqual(result, { ok: true, gated: true, by: 'head', review_id: 'frv_head' });
    assert.deepEqual(seen, ['frv_head'], 'the row is read for exactly the covering receipt');
  });

  test('approved H, then `git merge main` (T ≠ H, same patch-id): gated, by:"patch_id"', async () => {
    const repo = makeLaneRepo();
    const head = repo.git('rev-parse', 'HEAD').trim();
    const patchId = lanePatchId(repo);
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_patch', head, patchId });

    // The target moves on (an unrelated file) and the lane merges it: the tip is a NEW commit whose
    // diff against the new merge-base is the SAME change the reviewer approved.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.dir, 'other.txt'), 'unrelated\n');
    repo.git('add', 'other.txt');
    repo.git('commit', '-q', '-m', 'main moves on');
    repo.git('checkout', '-q', LANE_BRANCH);
    repo.git('merge', '--no-edit', '-q', 'main');
    const tip = repo.git('rev-parse', 'HEAD').trim();

    assert.notEqual(tip, head, 'the merge produced a tip that is not the reviewed head');
    const newBase = repo.git('merge-base', 'main', tip).trim();
    assert.equal(patchIdRange(repo.dir, newBase, tip), patchId, 'the patch-id is the reviewed one');

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => rowFor(id, { head }),
    });

    assert.deepEqual(result, { ok: true, gated: true, by: 'patch_id', review_id: 'frv_patch' });
  });

  test('a patch_id match with no receipt file at all is still refused', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: () => { throw new Error('no receipt covers the tip, so no row is read'); },
      }),
      (error) => error.code === 'final_review_required',
    );
  });

  test('an approve receipt whose row is approve but whose file verdict is request_changes is refused', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_mixed', head: tip, patchId: lanePatchId(repo), verdict: 'request_changes' });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip, verdict: 'approve' }),
      }),
      (error) => error.code === 'final_review_changes_requested',
    );
  });
});

/* ------------------------------------------------------------------ *
 * A 'final2' lane needs BOTH reviewer slots approved on the tip
 * ------------------------------------------------------------------ */

describe("a 'final2' lane lands only when both reviewer slots approve the tip", () => {
  test('both slots approve the tip → gated, by:"head"', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    const patchId = lanePatchId(repo);
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId, slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head: tip, patchId, slot: 2 });

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => rowFor(id, { head: tip }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.gated, true);
    assert.equal(result.by, 'head');
    assert.deepEqual(result.review_ids, ['frv_s1', 'frv_s2']);
  });

  test('both slots approve a different head with the SAME patch-id → gated, by:"patch_id"', async () => {
    const repo = makeLaneRepo();
    const head = repo.git('rev-parse', 'HEAD').trim();
    const patchId = lanePatchId(repo);
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head, patchId, slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head, patchId, slot: 2 });

    // The target moves on (unrelated file) and the lane merges it: the tip is a NEW commit whose diff
    // against the new merge-base is the SAME change both reviewers approved.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.dir, 'other.txt'), 'unrelated\n');
    repo.git('add', 'other.txt');
    repo.git('commit', '-q', '-m', 'main moves on');
    repo.git('checkout', '-q', LANE_BRANCH);
    repo.git('merge', '--no-edit', '-q', 'main');
    const tip = repo.git('rev-parse', 'HEAD').trim();
    assert.notEqual(tip, head);
    assert.equal(patchIdRange(repo.dir, repo.git('merge-base', 'main', tip).trim(), tip), patchId);

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => rowFor(id, { head }),
    });

    assert.equal(result.gated, true);
    assert.equal(result.by, 'patch_id');
  });

  test('slot 1 approves but slot 2 is missing → final2_second_review_missing', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip }),
      }),
      (error) => {
        assert.equal(error.code, 'final2_second_review_missing');
        assert.deepEqual(error.missing_slots, [2]);
        assert.equal(error.next_step, 'call memda_checkpoint_review {kind:"final"}');
        return true;
      },
    );
  });

  test('slot 2 request_changes → the tip is not covered → final2_second_review_missing', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head: tip, patchId: lanePatchId(repo), verdict: 'request_changes', slot: 2 });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip, verdict: id === 'frv_s2' ? 'request_changes' : 'approve' }),
      }),
      (error) => error.code === 'final2_second_review_missing',
    );
  });

  test('slot 1 missing, slot 2 approves → refused (final_review_required)', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head: tip, patchId: lanePatchId(repo), slot: 2 });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip }),
      }),
      (error) => error.code === 'final_review_required',
    );
  });

  test('neither slot approved → final_review_required', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => error.code === 'final_review_required',
    );
  });

  test('slot 2 approved but its backing row is missing (a forged file) → refused, never admitted', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head: tip, patchId: lanePatchId(repo), slot: 2 });

    // Slot 1 has a row; slot 2's file has none.
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => (id === 'frv_s1' ? rowFor(id, { head: tip }) : null),
      }),
      (error) => error.code === 'final2_second_review_missing',
    );
  });
});

describe('slot 2 must be its own review', () => {
  test("a slot-1 review relabelled as slot 2 does not count as the second review", async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });
    // The same slot-1 review id written as a slot-2 receipt: its row is slot 1.
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 2 });
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip }),
      }),
      (error) => error.code === 'final2_second_review_missing',
    );
  });

  test('two slots approved by one review id is one review, not two', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_x', head: tip, patchId: lanePatchId(repo), slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_x', head: tip, patchId: lanePatchId(repo), slot: 2 });
    // A store that (wrongly) answers either slot for the one id still yields only one approval.
    let calls = 0;
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip, reviewerSlot: (calls++ % 2) + 1 }),
      }),
      (error) => error.code === 'final2_second_review_missing',
    );
  });
});

describe("a 'final' lane is unchanged by a stray slot-2 receipt", () => {
  test('a final lane with its slot-1 approval passes even beside a stray <head>.s2.json', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_stray', head: tip, patchId: lanePatchId(repo), slot: 2 });

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => rowFor(id, { head: tip }),
    });

    assert.equal(result.gated, true);
    assert.equal(result.review_id, 'frv_s1', 'the slot-1 review admits the final lane');
  });

  test('a final lane with ONLY a stray <head>.s2.json (no slot-1 receipt) is still refused', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final' });
    writeReceiptFile(repo, { reviewId: 'frv_stray', head: tip, patchId: lanePatchId(repo), slot: 2 });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => rowFor(id, { head: tip }),
      }),
      (error) => error.code === 'final_review_required',
    );
  });
});

/* ------------------------------------------------------------------ *
 * The marker states
 * ------------------------------------------------------------------ */

describe('an unreadable marker fails closed', () => {
  test('a corrupt marker: lane_marker_unreadable', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    fs.writeFileSync(path.join(repo.dir, '.git', MARKER_FILENAME), '{ this is not json\n');
    assert.equal(readLaneMarkerSync(repo.dir).state, 'unreadable');

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'lane_marker_unreadable');
        assert.equal(error.cwd, repo.dir);
        return true;
      },
    );
  });

  test('a marker that is not an object (a JSON scalar) is unreadable too', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    fs.writeFileSync(path.join(repo.dir, '.git', MARKER_FILENAME), '"final"\n');

    assert.equal(readLaneMarkerSync(repo.dir).state, 'unreadable');
    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => error.code === 'lane_marker_unreadable',
    );
  });

  test('a reader that throws is a refusal, never an allow', () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readLaneMarker: () => { throw new Error('EACCES'); },
        readFinalReviewRow: () => null,
      }),
      (error) => error.code === 'lane_marker_unreadable',
    );
  });
});

/* ------------------------------------------------------------------ *
 * the review store
 * ------------------------------------------------------------------ */

describe('the review store is read through a READ-ONLY core handle', () => {
  /** A temp core.db holding just the columns the store's row reader maps. */
  function makeCoreDb() {
    const dir = tmpDir('ctm-final-review-store-');
    const dbPath = path.join(dir, 'core.db');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE lane_final_reviews (
      id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, round INTEGER NOT NULL, head TEXT NOT NULL,
      merge_base TEXT NOT NULL, patch_id TEXT, state TEXT NOT NULL, verdict TEXT,
      confidence INTEGER, findings_count INTEGER, requested_at TEXT NOT NULL, settled_at TEXT)`);
    db.prepare('INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, state, verdict, requested_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('frv_real', 'lane_1', 1, 'c'.repeat(40), 'a'.repeat(40), 'd'.repeat(40), 'done', 'approve', '2026-11-27T00:00:00.000Z');
    db.close();
    return dbPath;
  }

  test('readFinalReviewRowFromStore returns the row through a read-only open', () => {
    const dbPath = makeCoreDb();

    const row = readFinalReviewRowFromStore('frv_real', dbPath);

    assert.equal(row.id, 'frv_real');
    assert.equal(row.head, 'c'.repeat(40));
    assert.equal(row.verdict, 'approve');
    assert.equal(readFinalReviewRowFromStore('frv_missing', dbPath), null, 'an unknown id reads as null');
  });

  test('an unopenable store fails closed with final_review_store_unavailable', () => {
    const missing = path.join(tmpDir('ctm-final-review-missing-'), 'core.db');

    assert.throws(
      () => readFinalReviewRowFromStore('frv_real', missing),
      (error) => {
        assert.equal(error.code, 'final_review_store_unavailable');
        assert.equal(error.path, missing);
        return true;
      },
    );
  });

  test('the store refusal reaches the caller as a typed refusal', () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    const missing = path.join(tmpDir('ctm-final-review-gone-'), 'core.db');
    return markLane(repo).then(() => {
      writeReceiptFile(repo, { reviewId: 'frv_x', head: tip, patchId: lanePatchId(repo) });

      assert.throws(
        () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
          readFinalReviewRow: (id) => readFinalReviewRowFromStore(id, missing),
        }),
        (error) => error.code === 'final_review_store_unavailable',
      );
    });
  });

  test('coreDbPath is the core DOMAIN file, not a hard-coded home path', () => {
    const resolved = coreDbPath();

    assert.equal(path.basename(resolved), 'core.db');
    assert.ok(path.isAbsolute(resolved));
    assert.equal(path.basename(path.dirname(resolved)), path.basename(path.dirname(coreDbPath())));
  });
});

/* ------------------------------------------------------------------ *
 * Through the REAL submit entry point (no job is created)
 * ------------------------------------------------------------------ */

describe('through submitPrecheck: the refusal is written and no job exists', () => {
  /** `submitPrecheck` reads only gates/target/regenerate/refresh out of the config. */
  function targetConfig() {
    return { target: 'main', configDir: '.', gates: [{ name: 'sentinel' }], regenerate: [], refresh: [] };
  }

  test('a final lane with no receipt refuses, records the refusal, and enqueues nothing', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    const ctx = { cwd: repo.dir, root: landingDir(repo.dir) };
    let thrown = null;
    try {
      submit.submitPrecheck(ctx, targetConfig(), repo.dir, LANE_BRANCH, tip, 'session-lane', { flags: new Set() });
    } catch (error) {
      thrown = error;
    }

    assert.ok(thrown, 'the submit was refused');
    assert.equal(thrown.code, 'final_review_required');
    assert.equal(thrown.tip, tip);
    const rows = refusalRows(repo.dir);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].reason, 'final_review_required');
    assert.equal(rows[0].session, 'session-lane');
    assert.equal(rows[0].branch, LANE_BRANCH);
    // No job record was created: the refusal happens before anything is enqueued.
    const jobsDir = path.join(landingDir(repo.dir), 'jobs');
    const jobs = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : [];
    assert.deepEqual(jobs, [], 'a refused submit creates no job');
  });

  test('a submit from a worktree with no marker never reaches the review store', () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    const ctx = { cwd: repo.dir, root: landingDir(repo.dir) };

    const preview = submit.submitPrecheck(ctx, targetConfig(), repo.dir, LANE_BRANCH, tip, 'session-lane', { flags: new Set() });

    assert.equal(preview, null, 'the precheck ran as it always did: no conflict, no preview');
    assert.deepEqual(refusalRows(repo.dir), [], 'nothing was refused');
  });

  test('the same submit is admitted once an approve receipt and its row exist', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_ok', head: tip, patchId: lanePatchId(repo) });
    const ctx = { cwd: repo.dir, root: landingDir(repo.dir) };

    const preview = submit.submitPrecheck(ctx, targetConfig(), repo.dir, LANE_BRANCH, tip, 'session-lane', {
      flags: new Set(),
      // The one seam `submit.js` threads through: the review store, which this process reads directly.
      finalReviewDeps: { readFinalReviewRow: (id) => rowFor(id, { head: tip }) },
    });

    assert.equal(preview, null, 'the merge-tree found no conflict, so the precheck returned its preview');
    assert.deepEqual(refusalRows(repo.dir), [], 'an admitted submit is not a refusal');
  });
});

/* ------------------------------------------------------------------ *
 * The gate must read the LIVE store, not the pinned scratch home
 * ------------------------------------------------------------------ */

// `bin/land.js` line 2 pins this whole `land` process to a fresh EMPTY scratch data home
// (lib/landing/data-home-pin.js#pinProcess) BEFORE anything else runs, so `getDataDir()` — and therefore
// the gate's `coreDbPath()` — used to resolve into `<os.tmpdir()>/ctm-land-data-home/…/ctm-data/core.db`
// and an APPROVED final lane could never land (`final_review_store_unavailable`). These cases drive the
// REAL path resolution: they pin the process exactly as the CLI does, then call the gate's own store
// reader with NO injected `readFinalReviewRow`, against a live core DB built by the real v86 migration.
//
// The pin mutates `process.env` IN PLACE, so each case snapshots it and restores it, then forgets the
// pin — never a module-top-level `process.env` write.
describe('the gate resolves the LIVE core store under a pinned land process', () => {
  const { pinProcess, _resetForTest } = require('../lib/landing/data-home-pin');
  const { getDataDir } = require('../lib/data-dir');
  const { resolveDomainDbPath } = require('../lib/domain-db-paths');
  const { ensureLaneFinalReviewsSchema } = require('../lib/migrations/v86-lane-final-reviews');
  const { DatabaseSync } = require('node:sqlite');

  let savedEnv = null;
  beforeEach(() => { savedEnv = { ...process.env }; });
  afterEach(() => {
    _resetForTest();
    if (!savedEnv) return;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value;
  });

  /** The absolute path `coreDbPath()` must answer for a given live data dir (split-aware, no pin). */
  function liveCoreDbPath(liveDir) {
    return resolveDomainDbPath('core', path.join(liveDir, 'task-manager.db'));
  }

  /** A live data dir holding a core DB with one APPROVED `lane_final_reviews` row. */
  function makeLiveStore() {
    const liveDir = tmpDir('ctm-live-data-home-');
    const dbPath = liveCoreDbPath(liveDir);
    const db = new DatabaseSync(dbPath);
    ensureLaneFinalReviewsSchema({ getDb: () => db });
    db.prepare(
      `INSERT INTO lane_final_reviews
         (id, ticket_id, round, head, merge_base, patch_id, lead_model, reviewer_model, reviewer_route, state, verdict, requested_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      'frv_live', 'lane_live', 1, 'c'.repeat(40), 'a'.repeat(40), 'd'.repeat(40),
      'lead-model', 'reviewer-model', 'reviewer-route', 'done', 'approve', '2026-11-27T00:00:00.000Z',
    );
    db.close();
    return { liveDir, dbPath };
  }

  /** Pin THIS process the way `bin/land.js` line 2 does, with the scratch root under our own temp dir. */
  function pinLikeLand() {
    const scratchTmp = tmpDir('ctm-pin-scratch-');
    pinProcess(['/usr/bin/node', 'land.js', 'submit', '--json'], { tmpdir: scratchTmp });
    return scratchTmp;
  }

  test('the pinned gate opens the LIVE core.db and finds the approve row', () => {
    const { liveDir, dbPath } = makeLiveStore();
    process.env.CTM_DATA_DIR = liveDir;
    pinLikeLand();

    // The pin really did repoint the process: a naive resolution would now name the scratch home.
    assert.notEqual(process.env.CTM_DATA_DIR, liveDir, 'the pin repointed CTM_DATA_DIR');
    assert.ok(process.env.CTM_DATA_DIR.includes('ctm-land-data-home'), 'the live CTM_DATA_DIR is the scratch one');

    // …and the gate still finds the row, through the REAL reader (no injected readFinalReviewRow).
    const row = readFinalReviewRowFromStore('frv_live');
    assert.equal(row.id, 'frv_live');
    assert.equal(row.verdict, 'approve');
    assert.equal(coreDbPath(), dbPath);
    assert.ok(!coreDbPath().includes('ctm-land-data-home'), 'the resolved store is never the scratch home');
  });

  test('an UNPINNED process resolves the same path the old getDataDir() rule did', () => {
    _resetForTest();
    const liveDir = tmpDir('ctm-unpinned-data-home-');
    process.env.CTM_DATA_DIR = liveDir;

    const expected = resolveDomainDbPath('core', path.join(getDataDir(), 'task-manager.db'));
    assert.equal(coreDbPath(), expected);
    assert.equal(coreDbPath(), liveCoreDbPath(liveDir));
  });

  test('a pinned process with NO live core DB still fails closed', () => {
    const liveDir = tmpDir('ctm-live-empty-');
    process.env.CTM_DATA_DIR = liveDir;
    pinLikeLand();

    assert.throws(
      () => readFinalReviewRowFromStore('frv_any'),
      (error) => {
        assert.equal(error.code, 'final_review_store_unavailable');
        assert.equal(error.path, liveCoreDbPath(liveDir), 'the refusal names the LIVE store it could not open');
        assert.ok(!error.path.includes('ctm-land-data-home'), 'never the scratch home');
        return true;
      },
    );
  });
});

/* ------------------------------------------------------------------ *
 * "the level follows the diff" at the LANDING door. The gate re-classifies the lane's real diff BEFORE
 * its policy logic, ratchets the marker up when the observed level sits above the declared one, and —
 * when the raised lane still has no approved final review covering its tip — refuses with the dedicated
 * `review_level_raised` (naming the level, where it rose from and the first raising paths).
 * ------------------------------------------------------------------ */

/** A real lane repo whose ONE lane commit writes exactly `paths` (repo-relative -> contents). */
function makeLevelRepo(paths) {
  const repo = tracker.make({ branch: 'main' });
  repo.git('checkout', '-q', '-b', LANE_BRANCH);
  for (const [rel, body] of Object.entries(paths)) {
    const full = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'lane change');
  return repo;
}

/** The marker the create site writes for a level-managed lane. */
function markLaneLevel(repo, overrides = {}) {
  return writeLaneMarker({
    worktreePath: repo.dir, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    reviewPolicy: 'none', workType: 'design_doc', reviewLevel: 'L0',
    allowedWrites: ['**/docs/**/*.html'], ...overrides,
  });
}

function markerBytes(repo) {
  return fs.readFileSync(path.join(repo.dir, '.git', MARKER_FILENAME), 'utf8');
}

describe('the level follows the diff at land submit', () => {
  test('a declared-L0 lane whose diff writes code is raised to L1 and refused review_level_raised', async () => {
    const repo = makeLevelRepo({ 'lib/foo.js': 'module.exports = 1;\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo);
    const recorded = [];

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: () => null,
        recordRefusal: (entry) => recorded.push(entry),
      }),
      (error) => {
        assert.equal(error.code, 'review_level_raised', 'a RAISED lane refuses under its own code');
        assert.equal(error.raised_to, 'L1');
        assert.equal(error.raised_from, 'L0');
        assert.deepEqual(error.raised_by, ['lib/foo.js'], 'the refusal names the paths that raised it');
        assert.equal(error.next_step, 'call memda_checkpoint_review {kind:"final"}');
        assert.match(error.message, /raised to L1 from L0/);
        assert.match(error.message, /lib\/foo\.js/);
        return true;
      },
    );
    assert.deepEqual(recorded.map((entry) => entry.reason), ['review_level_raised']);

    // The raise is WRITTEN, so the next boundary sees the lane at its true level.
    const marker = JSON.parse(markerBytes(repo));
    assert.equal(marker.reviewLevel, 'L1');
    assert.equal(marker.reviewPolicy, 'final');
    assert.equal(marker.raisedFrom, 'L0');
    assert.deepEqual(marker.raisedBy, ['lib/foo.js']);
    assert.equal(marker.ticketId, TICKET, 'every other key survives the raise');
  });

  test('a protected path raises straight to L3, and its policy is final', async () => {
    const repo = makeLevelRepo({ 'lib/landing/gate.js': '// landing\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo);

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'review_level_raised');
        assert.equal(error.raised_to, 'L3');
        assert.equal(error.raised_from, 'L0');
        assert.deepEqual(error.raised_by, ['lib/landing/gate.js']);
        return true;
      },
    );
    const marker = JSON.parse(markerBytes(repo));
    assert.equal(marker.reviewLevel, 'L3');
    assert.equal(marker.reviewPolicy, 'final', 'one Opus final review, not levelToPolicy\'s Opus-lead');
  });

  test('with an approve receipt for the raised tip, the lane is admitted', async () => {
    const repo = makeLevelRepo({ 'lib/foo.js': 'module.exports = 1;\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo);
    writeReceiptFile(repo, { reviewId: 'frv_raised', head: tip, patchId: lanePatchId(repo) });

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => rowFor(id, { head: tip }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.gated, true);
    assert.equal(result.by, 'head');
    // the raise still happened (the level follows the diff), it just no longer blocks
    assert.equal(JSON.parse(markerBytes(repo)).reviewLevel, 'L1');
  });

  test('a docs-only diff raises nothing — the marker is byte-identical', async () => {
    const repo = makeLevelRepo({ 'docs/lane.html': '<p>lane</p>\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo);
    const before = markerBytes(repo);

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null });
    assert.deepEqual(result, { ok: true, gated: false }, 'L0/none stays ungated');
    assert.equal(markerBytes(repo), before, 'no raise means no write');
  });

  test('a revert never lowers a raised lane', async () => {
    // The lane WAS raised (its code commit is behind it) and its current diff is docs-only.
    const repo = makeLevelRepo({ 'docs/lane.html': '<p>lane</p>\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo, { reviewLevel: 'L1', reviewPolicy: 'final' });
    // The raise keys come from the RAISE writer (`patchLaneMarker`), never from the create-time writer.
    const patched = await patchLaneMarker({
      worktreePath: repo.dir, patch: { raisedFrom: 'L0', raisedAt: '2026-11-28T00:00:00.000Z', raisedBy: ['lib/foo.js'] },
    });
    assert.equal(patched.patched, true);
    const before = markerBytes(repo);

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'review_level_raised', 'the level survives the revert');
        assert.equal(error.raised_to, 'L1');
        assert.equal(error.raised_from, 'L0');
        return true;
      },
    );
    assert.equal(markerBytes(repo), before, 'nothing to raise, nothing to rewrite');
  });

  test('a marker with no reviewLevel takes today\'s path: final_review_required, no raise keys, no git call', async () => {
    const repo = makeLaneRepo(); // writes work.txt, no reviewLevel (a lane from before reviewLevel existed)
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    const before = markerBytes(repo);
    const gitArgvs = [];
    const spyGit = (cwd, args) => { gitArgvs.push(args.join(' ')); return runGitRaw(cwd, args); };

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: () => null,
        // The raise block is guarded on the marker carrying a `reviewLevel`; a lane without one must
        // reach NO git call at all.
        git: spyGit,
      }),
      (error) => {
        assert.equal(error.code, 'final_review_required', 'not a level-managed lane: the old code stands');
        assert.equal(error.raised_to, undefined);
        return true;
      },
    );
    assert.equal(markerBytes(repo), before, 'a lane with no reviewLevel is never rewritten here');
    // The RAISE block is what is guarded: with no `reviewLevel` it must not run its changed-path walk
    // (`log --first-parent` / `show --cc`). (The patch-id read below the raise block is older and
    // still runs — it is part of today's byte-for-byte path.)
    assert.ok(
      !gitArgvs.some((argv) => argv.startsWith('log ') || argv.includes('--cc')),
      `no reviewLevel means no raise-block git call: ${JSON.stringify(gitArgvs)}`,
    );
  });

  test('a git fault on a LEVEL-managed lane FAILS CLOSED — review_level_unverified', async () => {
    // Before the fix the gate's catch logged and continued, so a level-managed lane whose diff could not
    // be recomputed landed on whatever policy the marker happened to declare — the "L0 that wrote code"
    // hole this whole level gate exists to close. The raise block now uses `laneChangedPaths(..., {strict:true})`
    // and refuses with its OWN code rather than passing.
    const repo = makeLevelRepo({ 'lib/foo.js': 'module.exports = 1;\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLaneLevel(repo);
    const before = markerBytes(repo);
    const recorded = [];
    const gitFailingOn = (needle) => (cwd, args, opts) => (args.includes(needle)
      ? { status: 128, stdout: '', stderr: `fatal: ${needle} broke` }
      : runGitRaw(cwd, args, opts));

    for (const needle of ['merge-base', 'log']) {
      assert.throws(
        () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
          readFinalReviewRow: () => null,
          recordRefusal: (entry) => recorded.push(entry),
          git: gitFailingOn(needle),
        }),
        (error) => {
          assert.equal(error.code, 'review_level_unverified', `${needle} fails -> fail closed`);
          assert.equal(error.review_level, 'L0', 'the refusal names the level it could not verify');
          assert.match(error.message, /reviewLevel L0/);
          assert.match(error.message, new RegExp(needle), 'the refusal carries the failing git argv');
          assert.match(error.message, /re-running land submit retries/);
          return true;
        },
      );
    }
    assert.deepEqual(
      recorded.map((entry) => entry.reason),
      ['review_level_unverified', 'review_level_unverified'],
      'the refusal is recorded as its own reason',
    );
    assert.equal(markerBytes(repo), before, 'a failed verification rewrites nothing');
  });
});

/* ------------------------------------------------------------------ *
 * An approve with OPEN reviewer doubts
 * holds the landing gate until each doubt is closed
 * ------------------------------------------------------------------ */

describe('the landing gate holds an approve with open reviewer doubts', () => {
  /** Run `fn` with CTM_REVIEWER_DOUBT_GATE forced, restoring the previous value once it settles. */
  async function withDoubtGate(value, fn) {
    const saved = process.env.CTM_REVIEWER_DOUBT_GATE;
    if (value === undefined) delete process.env.CTM_REVIEWER_DOUBT_GATE;
    else process.env.CTM_REVIEWER_DOUBT_GATE = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env.CTM_REVIEWER_DOUBT_GATE;
      else process.env.CTM_REVIEWER_DOUBT_GATE = saved;
    }
  }

  /** The store row the gate reads for one covering approve receipt, with the reviewer-doubt facts attached. */
  function approveRowWithDoubts(reviewId, { head, doubtsOpen = 0, reviewerDoubtIds = [], closedDoubtIds = [] }) {
    return { ...rowFor(reviewId, { head, verdict: 'approve' }), doubtsOpen, reviewerDoubtIds, closedDoubtIds };
  }

  /**
   * A temp core.db holding the store's row columns — plus, with `withDoubts`, the
   * `doubts_open`/`reviewer_doubt_ids` columns and a `lane_review_doubt_closures` table. The NO-doubts
   * shape is a store that predates this feature.
   */
  function makeCoreDb({ head = 'c'.repeat(40), withDoubts = false, row = {}, closures = [] } = {}) {
    const dir = tmpDir('ctm-final-review-doubts-');
    const dbPath = path.join(dir, 'core.db');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const extraCols = withDoubts ? ', doubts_open INTEGER NOT NULL DEFAULT 0, reviewer_doubt_ids TEXT' : '';
    db.exec(`CREATE TABLE lane_final_reviews (
      id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, round INTEGER NOT NULL, head TEXT NOT NULL,
      merge_base TEXT NOT NULL, patch_id TEXT, state TEXT NOT NULL, verdict TEXT,
      confidence INTEGER, findings_count INTEGER, requested_at TEXT NOT NULL, settled_at TEXT${extraCols})`);
    const base = ['frv_real', 'lane_1', 1, head, 'a'.repeat(40), 'd'.repeat(40), 'done', 'approve', '2026-11-27T00:00:00.000Z'];
    if (withDoubts) {
      db.prepare('INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, state, verdict, requested_at, doubts_open, reviewer_doubt_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(...base, row.doubtsOpen === undefined ? 0 : row.doubtsOpen, row.reviewerDoubtIds === undefined ? null : row.reviewerDoubtIds);
      db.exec(`CREATE TABLE lane_review_doubt_closures (
        review_id TEXT NOT NULL, doubt_id TEXT NOT NULL, how TEXT NOT NULL, evidence TEXT NOT NULL, closed_at TEXT NOT NULL,
        PRIMARY KEY (review_id, doubt_id))`);
      closures.forEach((closure, index) => {
        db.prepare('INSERT INTO lane_review_doubt_closures (review_id, doubt_id, how, evidence, closed_at) VALUES (?,?,?,?,?)')
          .run('frv_real', closure.doubtId || `R1.D${index + 1}`, closure.how || 're_review', closure.evidence || 'the re-review found no gap', '2026-11-27T00:00:00.000Z');
      });
    } else {
      db.prepare('INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, state, verdict, requested_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(...base);
    }
    db.close();
    return dbPath;
  }

  test('an approve with one open R doubt is refused `final_review_doubts_open`, naming the id', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_doubt', head: tip, patchId: lanePatchId(repo) });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => approveRowWithDoubts(id, { head: tip, doubtsOpen: 1, reviewerDoubtIds: ['R1.D1'] }),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_doubts_open');
        assert.equal(error.review_id, 'frv_doubt');
        assert.deepEqual(error.doubt_ids, ['R1.D1']);
        assert.equal(error.next_step, 'call memda_checkpoint_review {kind:"final"}');
        assert.match(error.message, /R1\.D1/, 'the refusal NAMES the open doubt so the lead can act on it');
        assert.match(error.message, /close them and call memda_checkpoint_review/);
        return true;
      },
    );
  });

  test('closing every doubt with a `lane_review_doubt_closures` row clears the gate', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_doubt', head: tip, patchId: lanePatchId(repo) });

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => approveRowWithDoubts(id, { head: tip, doubtsOpen: 1, reviewerDoubtIds: ['R1.D1'], closedDoubtIds: ['R1.D1'] }),
    });

    assert.deepEqual(result, { ok: true, gated: true, by: 'head', review_id: 'frv_doubt' });
  });

  test('a PARTIAL closure still refuses, naming only the doubt still open', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_doubt', head: tip, patchId: lanePatchId(repo) });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => approveRowWithDoubts(id, {
          head: tip, doubtsOpen: 2, reviewerDoubtIds: ['R1.D1', 'R1.D2'], closedDoubtIds: ['R1.D1'],
        }),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_doubts_open');
        assert.equal(error.doubt_ids.length && String(error.message).includes('R1.D2'), true);
        assert.deepEqual(error.doubt_ids, ['R1.D2'], 'the closed id is not named');
        return true;
      },
    );
  });

  test('with CTM_REVIEWER_DOUBT_GATE=0 the refusal is off (the kill switch)', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_doubt', head: tip, patchId: lanePatchId(repo) });

    const result = await withDoubtGate('0', async () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => approveRowWithDoubts(id, { head: tip, doubtsOpen: 1, reviewerDoubtIds: ['R1.D1'] }),
    }));

    assert.equal(result.gated, true, 'the gate ignores doubts_open with the flag off');
    assert.equal(result.review_id, 'frv_doubt');
  });

  test("a 'final2' lane refuses when a slot's approve row has open doubts", async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo, { reviewPolicy: 'final2' });
    writeReceiptFile(repo, { reviewId: 'frv_s1', head: tip, patchId: lanePatchId(repo), slot: 1 });
    writeReceiptFile(repo, { reviewId: 'frv_s2', head: tip, patchId: lanePatchId(repo), slot: 2 });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
        readFinalReviewRow: (id) => (String(id) === 'frv_s1'
          ? approveRowWithDoubts(id, { head: tip, doubtsOpen: 1, reviewerDoubtIds: ['R2.D1'] })
          : rowFor(id, { head: tip, reviewerSlot: 2 })),
      }),
      (error) => {
        assert.equal(error.code, 'final_review_doubts_open');
        assert.deepEqual(error.doubt_ids, ['R2.D1']);
        return true;
      },
    );
  });

  test('an OLD store (no doubt columns, no closures table) admits as it did before', async () => {
    const repo = makeLaneRepo();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markLane(repo);
    writeReceiptFile(repo, { reviewId: 'frv_real', head: tip, patchId: lanePatchId(repo) });

    // `readFinalReviewRowFromStore` over a store predating this feature: the column SELECT and the closures
    // SELECT both fail and are REPORTED as zero, so the row is exactly today's.
    const dbPath = makeCoreDb({ head: tip });
    const row = readFinalReviewRowFromStore('frv_real', dbPath);
    assert.equal(row.doubtsOpen, 0);
    assert.deepEqual(row.reviewerDoubtIds, []);
    assert.deepEqual(row.closedDoubtIds, []);

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: (id) => readFinalReviewRowFromStore(id, dbPath),
    });
    assert.equal(result.gated, true, 'an old store still admits its approved tip');
  });

  test('readFinalReviewRowFromStore attaches the doubt facts from a store', () => {
    const dbPath = makeCoreDb({
      head: 'c'.repeat(40), withDoubts: true,
      row: { doubtsOpen: 2, reviewerDoubtIds: '["R1.D1","R1.D2"]' },
      closures: [{ how: 're_review', evidence: 'the re-review found no gap' }],
    });

    const row = readFinalReviewRowFromStore('frv_real', dbPath);

    assert.equal(row.doubtsOpen, 2);
    assert.deepEqual(row.reviewerDoubtIds, ['R1.D1', 'R1.D2']);
    assert.deepEqual(row.closedDoubtIds, ['R1.D1'], 'the one closure row is read back');
  });

  test('reviewerDoubtRefusal is a MESSAGE: a null row admits, a malformed ids column refuses by count', () => {
    const refuse = (code, message, extra) => { const e = new (class extends Error {})(message); e.code = code; e.extra = extra; return e; };

    assert.equal(reviewerDoubtRefusal({ row: null, tip: 'a'.repeat(40), refuse }), null, 'no row -> nothing to hold');
    assert.equal(
      reviewerDoubtRefusal({ row: { id: 'r', doubtsOpen: 0, reviewerDoubtIds: [], closedDoubtIds: [] }, tip: 'a'.repeat(40), refuse }),
      null, 'no open doubts -> the tip lands',
    );
    const malformed = reviewerDoubtRefusal({
      row: { id: 'r', doubtsOpen: 1, reviewerDoubtIds: 'not json', closedDoubtIds: [] }, tip: 'a'.repeat(40), refuse,
    });
    assert.equal(malformed.code, 'final_review_doubts_open');
    assert.match(malformed.message, /ids unavailable/, 'a malformed ids column still refuses by count');

    const tied = reviewerDoubtRefusal({
      row: { id: 'r', doubtsOpen: 1, reviewerDoubtIds: ['R1.D1'], closedDoubtIds: ['R1.D1', 'R9.D9'] }, tip: 'a'.repeat(40), refuse,
    });
    assert.equal(tied, null, 'a closure beyond the count never over-opens');
  });
});
