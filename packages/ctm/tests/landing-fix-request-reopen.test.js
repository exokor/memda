'use strict';
// The operator half of the fix-request channel.
//
//   (a) `close <id> --reason <text> --fix-commit <sha>` must NEVER fall through to an immediate
//       administrative close. The failure: the reason was free text, not a claim
//       word, so `closeFixRequest`'s non-claim branch wrote `closed {by:'land'}` with no `provenBy` on a
//       request whose red was not proven gone. A `--fix-commit` is meaningful
//       only with a CLAIM reason; the CLI refuses anything else (`claim_reason_required`) and writes
//       nothing.
//   (b) `reopen <id> --reason <text>` — the operator's undo for a close: appends one
//       `{ at, by:'land', action:'reopen', reason, priorClosed }` audit entry to the record's history[]
//       and clears `closed`, so every reader sees the request OPEN again.
//
//   (c) `land fix-request list` must tell a request whose red its own settle CONFIRMED apart from a merely
//       provisional one (`stream-red.js#promote` flips `provisional.confirmed` to true; the stored `reason`
//       is never rewritten), so the reader surface carries the fact. Moved here whole from
//       tests/landing-fix-request-cli-confirmed.test.js (the file-count ratchet only goes down, so the
//       suite goes into an existing file rather than a new one).
//
// The store-level claim/proof rules live in tests/landing-fix-request.test.js; this file owns the CLI
// VERB (`cmdFixRequest`) and the new `reopenFixRequest` writer. It stays a unit file: it never requires
// `child_process` and never spells a spawn call (the scratch repo is built through the shared
// landing-world helper, exactly as tests/landing-fix-request.test.js builds its temp dirs).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fixRequest = require('../lib/landing/fix-request');
const fixRequestCli = require('../lib/landing/fix-request-cli');
const failureIdentity = require('../lib/landing/failure-identity');

const { mkTmp, initRepo, cleanup } = require('./helpers/landing-world').createWorldRegistry();

after(async () => {
  await cleanup();
});

function unit(file, cases = ['a case']) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases,
    paths: [file],
  };
}

// `cmdFixRequest` resolves its landing root from the git common dir (`lib/landing/git.js#commonDir`), so
// the CLI cases need a real repository — the same `<repo>/.git/landing` root the integration CLI case
// builds. The store-level cases below use a plain temp dir.
function repoWorld() {
  const repo = mkTmp('fix-request-reopen-');
  initRepo(repo);
  return { repo, root: path.join(repo, '.git', 'landing') };
}

const CLI = (flags, values, ...positionals) => ({ flags: new Set(flags), values, positionals });

function capture(stream) {
  const chunks = [];
  const original = stream.write;
  stream.write = (chunk, ...rest) => { chunks.push(String(chunk)); return original.call(stream, chunk, ...rest); };
  return { text: () => chunks.join(''), restore: () => { stream.write = original; } };
}

// Run the verb with both streams captured; `code` is the exit code the CLI returned.
async function run(fn) {
  const out = capture(process.stdout);
  const err = capture(process.stderr);
  let code;
  try {
    code = await fn();
  } finally {
    out.restore();
    err.restore();
  }
  return { code, out: out.text(), err: err.text() };
}

// ================================================================================================
// A free-text reason beside --fix-commit never closes on the spot.
// ================================================================================================
describe('close --fix-commit with a non-claim reason is refused (claim_reason_required)', () => {
  test('the CLI refuses it, names the allowed words, and writes NO closed record', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'main_red', units: [unit('t/a.test.js')] });

    const { code, err } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'fixed by hand, trust me', 'fix-commit': 'a'.repeat(40) }, 'close', written.id), repo,
    ));

    assert.strictEqual(code, 2, `a refusal to act is a usage error: ${err}`);
    assert.ok(err.includes('claim_reason_required'), `the typed code is named: ${err}`);
    assert.ok(err.includes('fixed'), `the allowed words are named: ${err}`);
    assert.ok(err.includes('already_green'), `the allowed words are named: ${err}`);
    // (a) NOTHING is written: the incident's whole defect was the immediate `closed` stamp.
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'never a closed record from this path');
    assert.strictEqual(record.history, undefined, 'and no history is invented either');
  });

  test('--json echoes the typed refusal object', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/b.test.js')] });

    const { code, out } = await run(() => fixRequestCli.cmdFixRequest(
      CLI(['json'], { reason: 'done', 'fix-commit': 'b'.repeat(40) }, 'close', written.id), repo,
    ));

    assert.strictEqual(code, 2);
    const refusal = JSON.parse(out.trim());
    assert.strictEqual(refusal.ok, false);
    assert.strictEqual(refusal.code, 'claim_reason_required');
    assert.strictEqual(refusal.id, written.id);
    assert.deepStrictEqual(refusal.allowed, ['fixed', 'already_green']);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });

  test('a claim word with --fix-commit still behaves as today (claimed, not closed, with no verdict)', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'main_red', units: [unit('t/c.test.js')] });

    const { code, out } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'fixed', 'fix-commit': 'c'.repeat(40) }, 'close', written.id), repo,
    ));

    // No verdict contains the fix commit, so the claim is recorded and the request stays OPEN.
    assert.strictEqual(code, 1, 'a claim is not a close');
    assert.ok(out.includes('claimed'), out);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined, 'still open on disk');
  });

  test('the claim word is read through whitespace (the store trims), so "  already_green  " passes the guard', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/d.test.js')] });

    const { code } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: '  already_green  ', 'fix-commit': 'd'.repeat(40) }, 'close', written.id), repo,
    ));

    assert.strictEqual(code, 1, 'treated as a claim (no verdict yet): claimed, not refused, not closed');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });

  test('the claim match is case-sensitive: "Fixed" is not a claim word and is refused', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/e.test.js')] });

    const { code, err } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'Fixed', 'fix-commit': 'e'.repeat(40) }, 'close', written.id), repo,
    ));

    assert.strictEqual(code, 2, err);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });
});

// ================================================================================================
// A free-text reason WITHOUT --fix-commit keeps today's behaviour: an administrative close.
// ================================================================================================
describe('close with a non-claim reason and NO --fix-commit still closes (unchanged)', () => {
  test('the CLI closes it and stamps closed {reason, by:"land", at}', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/f.test.js')] });

    const { code, out } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'withdrawn: not our red' }, 'close', written.id), repo,
    ));

    assert.strictEqual(code, 0, out);
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed.reason, 'withdrawn: not our red');
    assert.strictEqual(record.closed.by, 'land');
    assert.ok(Number.isFinite(Date.parse(record.closed.at)), `an instant is stamped: ${record.closed.at}`);
  });
});

// ================================================================================================
// `land fix-request reopen`.
// ================================================================================================
describe('reopen clears the closed state and appends exactly one audit entry', () => {
  test('a closed request is open again, one audit entry is appended, and the prior close is kept', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'code_red', units: [unit('t/g.test.js')] });
    await fixRequest.closeFixRequest(root, written.id, { reason: 'fence_advanced', by: 'land', at: '2026-12-06T00:00:00.000Z' });

    const { code, out } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'the fence never advanced' }, 'reopen', written.id), repo,
    ));

    assert.strictEqual(code, 0, out);
    assert.ok(out.includes('reopened'), out);
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the request is OPEN again');
    assert.strictEqual(record.history.length, 1, 'exactly one audit entry was appended');
    assert.deepStrictEqual(record.history[0], {
      at: record.history[0].at,
      by: 'land',
      action: 'reopen',
      reason: 'the fence never advanced',
      priorClosed: { reason: 'fence_advanced', by: 'land', at: '2026-12-06T00:00:00.000Z' },
    });
    assert.ok(Number.isFinite(Date.parse(record.history[0].at)), 'the audit entry is stamped');
    // The reader the CTM tick/status use now sees it open.
    const [reread] = await fixRequest.readFixRequests(root);
    assert.strictEqual(reread.closed, undefined);
  });

  test('reopen of an OPEN (never-closed) request refuses not_closed and writes nothing', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'main_red', units: [unit('t/h.test.js')] });
    const before = fs.readFileSync(written.path, 'utf8');

    const { code, err } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'why not' }, 'reopen', written.id), repo,
    ));

    assert.strictEqual(code, 1);
    assert.ok(err.includes('not_closed'), err);
    assert.strictEqual(fs.readFileSync(written.path, 'utf8'), before, 'the open record is byte-for-byte untouched');
  });

  test('reopen of an unknown id is the existing not_found refusal', async () => {
    const { repo } = repoWorld();
    const { code, err } = await run(() => fixRequestCli.cmdFixRequest(
      CLI([], { reason: 'x' }, 'reopen', 'no-such-request'), repo,
    ));
    assert.strictEqual(code, 1);
    assert.ok(err.includes('not_found'), err);
  });

  test('reopen needs --reason and a request id', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/i.test.js')] });
    await fixRequest.closeFixRequest(root, written.id, { reason: 'x' });

    const noReason = await run(() => fixRequestCli.cmdFixRequest(CLI([], {}, 'reopen', written.id), repo));
    assert.strictEqual(noReason.code, 2);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed.reason, 'x', 'still closed');

    const noId = await run(() => fixRequestCli.cmdFixRequest(CLI([], { reason: 'x' }, 'reopen'), repo));
    assert.strictEqual(noId.code, 2);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed.reason, 'x', 'still closed');
  });

  test('--json echoes the reopen result', async () => {
    const { repo, root } = repoWorld();
    const written = fixRequest.writeFixRequest(root, { kind: 'fix_forward', units: [unit('t/j.test.js')] });
    await fixRequest.closeFixRequest(root, written.id, { reason: 'x' });

    const { code, out } = await run(() => fixRequestCli.cmdFixRequest(
      CLI(['json'], { reason: 'undo' }, 'reopen', written.id), repo,
    ));
    assert.strictEqual(code, 0);
    const result = JSON.parse(out.trim());
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'reopened');
    assert.strictEqual(result.id, written.id);
    assert.strictEqual(result.reason, 'undo');
  });

  test('reopen APPENDS to existing history — no earlier entry is rewritten', async () => {
    const dir = mkTmp('fix-request-reopen-store-');
    const written = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/k.test.js')], verifierTip: 'tip-1' });
    // A recurrence writes one history entry; then two operator closes/reopens add two more.
    await fixRequest.closeFixRequest(dir, written.id, { reason: 'first', by: 'land', at: '2026-12-06T01:00:00.000Z' });
    fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/k.test.js')], verifierTip: 'tip-2' });
    const before = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(before.history.length, 1, 'the recurrence archived one entry');
    const archived = JSON.stringify(before.history[0]);

    await fixRequest.closeFixRequest(dir, written.id, { reason: 'second', by: 'land', at: '2026-12-06T02:00:00.000Z' });
    const result = await fixRequest.reopenFixRequest(dir, written.id, { reason: 'undo the second', at: '2026-12-06T02:05:00.000Z' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'reopened');
    assert.strictEqual(result.history, 2, 'the reopen appended exactly one entry');

    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed, undefined);
    assert.strictEqual(record.history.length, 2);
    assert.strictEqual(JSON.stringify(record.history[0]), archived, 'the earlier history entry is untouched');
    assert.strictEqual(record.history[1].action, 'reopen');
    assert.deepStrictEqual(record.history[1].priorClosed, { reason: 'second', by: 'land', at: '2026-12-06T02:00:00.000Z' });
  });

  test('reopen clears the proof marker a proven close wrote (resolvedByVerdictTip)', async () => {
    const dir = mkTmp('fix-request-reopen-proven-');
    const written = fixRequest.writeFixRequest(dir, { kind: 'main_red', units: [unit('t/l.test.js')], verifierTip: 'tip-old' });
    // A proven close: `closed.provenBy` plus the back-reference.
    const proof = { tip: 'tip-new', at: '2026-12-06T03:00:00.000Z', verdict: 'PASS' };
    const file = written.path;
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, `${JSON.stringify({ ...record, closed: { reason: 'fixed', by: 'fix-landed', at: '2026-12-06T03:00:00.000Z', provenBy: proof }, resolvedByVerdictTip: proof.tip }, null, 2)}\n`);

    const result = await fixRequest.reopenFixRequest(dir, written.id, { reason: 'main went red again', at: '2026-12-06T04:00:00.000Z' });
    assert.strictEqual(result.code, 'reopened');
    const updated = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(updated.closed, undefined);
    assert.strictEqual(updated.resolvedByVerdictTip, undefined, 'the proof back-reference is cleared with the close');
    assert.deepStrictEqual(updated.history[0].priorClosed.provenBy, proof, 'the proof is preserved in the audit entry');
    // The record now reads as open through the same reader the queue uses.
    const [reread] = await fixRequest.readFixRequests(dir);
    assert.strictEqual(reread.closed, undefined);
  });

  test('reopen leaves the rest of the record alone (units, session, attempts)', async () => {
    const dir = mkTmp('fix-request-reopen-rest-');
    const written = fixRequest.writeFixRequest(dir, { kind: 'conflict', units: [unit('t/m.test.js')], evidence: { tip: 'x' } });
    await fixRequest.recordAttempt(dir, written.id, { sessionId: 'fixer-1', attempt: 1, at: '2026-12-06T00:00:00.000Z', outcome: 'failed', why: 'idle' });
    await fixRequest.closeFixRequest(dir, written.id, { reason: 'withdrawn' });
    const before = JSON.parse(fs.readFileSync(written.path, 'utf8'));

    await fixRequest.reopenFixRequest(dir, written.id, { reason: 'not withdrawn after all' });

    const after = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.deepStrictEqual(after.units, before.units);
    assert.strictEqual(after.session, before.session);
    assert.deepStrictEqual(after.attempts, before.attempts);
    assert.deepStrictEqual(after.evidence, before.evidence);
    assert.strictEqual(after.kind, before.kind);
  });

  test('reopen of a torn/missing record is not_found, never a throw', async () => {
    const dir = mkTmp('fix-request-reopen-torn-');
    fs.mkdirSync(fixRequest.fixRequestsDir(dir), { recursive: true });
    fs.writeFileSync(fixRequest.fixRequestFile(dir, 'torn'), '{"kind":');
    assert.deepStrictEqual(await fixRequest.reopenFixRequest(dir, 'torn', { reason: 'x' }), { ok: false, code: 'not_found', id: 'torn' });
    assert.deepStrictEqual(await fixRequest.reopenFixRequest(dir, 'missing', { reason: 'x' }), { ok: false, code: 'not_found', id: 'missing' });
  });
});

// ================================================================================================
// `list` surfaces the settle's CONFIRMATION (moved here whole from
// tests/landing-fix-request-cli-confirmed.test.js).
//
// `stream-red.js#promote` flips `record.provisional.confirmed` to true when the settle sees the same unit
// red; the STORED `reason` (`provisional_stream`) is never rewritten, so the reader surface is where the
// fact has to show up:
//
//   * the plain line's reason column reads `provisional_stream(confirmed)`;
//   * the `--json` rows carry `confirmed: true|false`;
//   * nothing is written to disk — the file is the contract and keeps its own shape.
// ================================================================================================

// Capture one stream for the duration of a verb call. The write is FORWARDED (the runner reports through
// the same `process.stdout`, and swallowing its frames corrupts its own TAP stream) and the chunks are
// kept RAW, one per write. Under `node --test` the runner writes its v8-framed protocol through this same
// function, so a captured window holds frames BESIDE the verb's text and the joined string is not
// byte-clean — the two readers below therefore locate the verb's own output inside the window instead of
// assuming the window is only that output.
function captureChunks(stream) {
  const chunks = [];
  const original = stream.write;
  stream.write = (chunk, ...rest) => { chunks.push(String(chunk)); return original.call(stream, chunk, ...rest); };
  return { chunks, text: () => chunks.join(''), restore: () => { stream.write = original; } };
}

async function runCapturing(fn) {
  const out = captureChunks(process.stdout);
  const err = captureChunks(process.stderr);
  let code;
  try {
    code = await fn();
  } finally {
    out.restore();
    err.restore();
  }
  return { code, out: out.text(), chunks: out.chunks, err: err.text() };
}

// The `--json` verb writes its array in ONE chunk and a runner frame is not a JSON array, so the first
// chunk that parses IS the verb's own output, wherever the interleaving put it.
function jsonRows(chunks) {
  for (const chunk of chunks) {
    try {
      const parsed = JSON.parse(chunk);
      if (Array.isArray(parsed)) return parsed;
    } catch (error) {
      /* expected: a runner frame is not JSON — keep looking for the verb's own write */
      void error;
    }
  }
  return null;
}

// The plain line's columns for ONE record, starting at its id (the line's first field). Whatever frame
// bytes precede the id on the packed line, the slice from the id to the next newline is the record's row.
function rowFor(text, id) {
  const at = text.indexOf(id);
  if (at === -1) return '';
  const end = text.indexOf('\n', at);
  return text.slice(at, end === -1 ? undefined : end);
}

// A provisional request, optionally marked CONFIRMED by the settle the way `stream-red.js#promote` does.
function writeProvisional(root, { file, confirmed }) {
  const written = fixRequest.writeFixRequest(root, {
    kind: 'quarantine_fix',
    units: [unit(file)],
    verifierTip: 'tip1234',
    reason: 'provisional_stream',
  });
  const reqFile = fixRequest.fixRequestFile(root, written.id);
  const record = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  record.provisional = {
    verifyJobId: 'verify-main-tip1234',
    phase: '',
    failingAt: '2026-01-01T00:00:00Z',
    mintedAt: '2026-01-01T00:00:00Z',
    confirmed,
  };
  fs.writeFileSync(reqFile, JSON.stringify(record, null, 2));
  return written.id;
}

describe('fix-request list surfaces the settle\'s confirmation', () => {
  test('lineFor marks a confirmed provisional request and leaves the unconfirmed one plain', () => {
    const confirmed = { id: 'aaa', kind: 'quarantine_fix', reason: 'provisional_stream', provisional: { confirmed: true } };
    const unconfirmed = { id: 'bbb', kind: 'quarantine_fix', reason: 'provisional_stream', provisional: { confirmed: false } };
    const plain = { id: 'ccc', kind: 'main_red', reason: 'main_red' };

    assert.match(fixRequestCli.lineFor(confirmed), /provisional_stream\(confirmed\)/);
    assert.match(fixRequestCli.lineFor(unconfirmed), /provisional_stream\b/);
    assert.ok(!fixRequestCli.lineFor(unconfirmed).includes('(confirmed)'), fixRequestCli.lineFor(unconfirmed));
    assert.ok(!fixRequestCli.lineFor(plain).includes('(confirmed)'), fixRequestCli.lineFor(plain));
  });

  test('`list --json` carries confirmed: true/false and never rewrites the stored record', async () => {
    const { repo, root } = repoWorld();
    const confirmedId = writeProvisional(root, { file: 'tests/confirmed.test.js', confirmed: true });
    const unconfirmedId = writeProvisional(root, { file: 'tests/unconfirmed.test.js', confirmed: false });
    const filesBefore = new Map([confirmedId, unconfirmedId].map((id) => [id, fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8')]));

    const listed = await runCapturing(() => fixRequestCli.cmdFixRequest(CLI(['json'], {}, 'list'), repo));

    assert.strictEqual(listed.code, 0, listed.err);
    const rows = jsonRows(listed.chunks);
    assert.ok(rows, `no JSON array in the captured window: ${JSON.stringify(listed.out)}`);
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.strictEqual(byId.get(confirmedId).confirmed, true);
    assert.strictEqual(byId.get(unconfirmedId).confirmed, false);
    assert.strictEqual(byId.get(confirmedId).reason, 'provisional_stream', 'the stored reason is not rewritten');

    for (const id of [confirmedId, unconfirmedId]) {
      assert.strictEqual(fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8'), filesBefore.get(id), `${id} unchanged on disk`);
      assert.strictEqual(JSON.parse(filesBefore.get(id)).confirmed, undefined, 'the derived column is never persisted');
    }
  });

  test('the plain (non-json) list prints the marker for the confirmed row only', async () => {
    const { repo, root } = repoWorld();
    const confirmedId = writeProvisional(root, { file: 'tests/p-confirmed.test.js', confirmed: true });
    const unconfirmedId = writeProvisional(root, { file: 'tests/p-unconfirmed.test.js', confirmed: false });

    const listed = await runCapturing(() => fixRequestCli.cmdFixRequest(CLI([], {}, 'list'), repo));

    assert.strictEqual(listed.code, 0, listed.err);
    const confirmedRow = rowFor(listed.out, confirmedId);
    const unconfirmedRow = rowFor(listed.out, unconfirmedId);
    assert.ok(confirmedRow, `no row for ${confirmedId} in ${JSON.stringify(listed.out)}`);
    assert.ok(unconfirmedRow, `no row for ${unconfirmedId} in ${JSON.stringify(listed.out)}`);
    assert.match(confirmedRow, /provisional_stream\(confirmed\)/);
    assert.ok(!unconfirmedRow.includes('(confirmed)'), unconfirmedRow);
  });
});
