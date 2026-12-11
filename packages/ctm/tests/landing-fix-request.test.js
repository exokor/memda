'use strict';
// The fix-request file — idempotent per `(kind, units)`, written atomically, and never overwriting the
// `session` a tick already recorded.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
// No child_process import here on purpose: the one case that spawned `git` moved to
// tests-integration/landing-fix-request-git-probe.test.js, and this file must stay a unit file
// (a bare `require('child_process')` is what classified it as integration).

const fixRequest = require('../lib/landing/fix-request');
const failureIdentity = require('../lib/landing/failure-identity');

const { mkTmp, cleanup } = require('./helpers/landing-world').createWorldRegistry();

after(async () => {
  await cleanup();
});

function root() {
  return mkTmp('fix-request-');
}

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

describe('writeFixRequest / readFixRequests / annotateFixRequest', () => {
  test('the id is 16 hex chars, stable across unit order and distinct per kind', () => {
    const a = unit('t/a.test.js');
    const b = unit('t/b.test.js');
    const first = fixRequest.requestId('fix_forward', [a, b]);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.strictEqual(fixRequest.requestId('fix_forward', [b, a]), first, 'unit order does not matter');
    assert.notStrictEqual(fixRequest.requestId('main_red', [a, b]), first, 'the kind is part of the id');
    // The reason is NOT part of the id — `requestId` does not even see it — so a re-decision of
    // the same (kind, units) finds the same file whatever cap it names.
    assert.strictEqual(fixRequest.requestId('code_red', [a]), fixRequest.requestId('code_red', [a]));
  });

  // A verdict-less never_block row wrote a fix request whose id matched an
  // EARLIER push request that already carried a session, so the new red neither pushed nor started
  // anything. `requestId(kind, [])` was a constant.
  test('an EMPTY unit list on a different verifier tip is a different id', () => {
    const first = fixRequest.requestId('code_red', [], { verifierTip: 'a'.repeat(40) });
    const second = fixRequest.requestId('code_red', [], { verifierTip: 'b'.repeat(40) });
    assert.notStrictEqual(first, second, 'two verdict-less reds must not share one request');
    assert.strictEqual(first, fixRequest.requestId('code_red', [], { verifierTip: 'a'.repeat(40) }), 'stable per tip');
    assert.notStrictEqual(first, fixRequest.requestId('code_red', [], {}), 'an absent tip is its own case');
    // And the same tip on the same kind is still ONE request (idempotence).
    assert.strictEqual(
      fixRequest.writeFixRequest(root(), { kind: 'code_red', units: [], verifierTip: 'c'.repeat(40) }).id,
      fixRequest.requestId('code_red', [], { verifierTip: 'c'.repeat(40) }),
    );
  });

  test('a NON-empty unit list hashes exactly as before (the id is pinned)', () => {
    // The original algorithm, byte for byte: `sha256(kind + '\n' + unitKeys.sort().join('\n'))[0,16]`.
    // A change here would orphan every on-disk request (and every session recorded against one).
    assert.strictEqual(fixRequest.requestId('fix_forward', [unit('t/a.test.js')]), '43e9c59eb9dc5aa3');
    assert.strictEqual(
      fixRequest.requestId('fix_forward', [unit('t/a.test.js')], { verifierTip: 'ignored-when-units-exist' }),
      '43e9c59eb9dc5aa3',
      'the tip is hashed only when there is nothing else to hash',
    );
  });

  test('the decision reason is stored when given and null when not', () => {    const dir = root();
    const withReason = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')], reason: 'per_verify' });
    assert.strictEqual(JSON.parse(fs.readFileSync(withReason.path, 'utf8')).reason, 'per_verify');
    const without = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/b.test.js')] });
    assert.strictEqual(JSON.parse(fs.readFileSync(without.path, 'utf8')).reason, null);
    // A second write of the SAME (kind, units) with a different reason is idempotent: the first record
    // stands, reason and all (the id has no reason in it).
    const again = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')], reason: 'per_day' });
    assert.strictEqual(again.created, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(again.path, 'utf8')).reason, 'per_verify');
  });

  test('the file is written atomically, with no leftover tmp beside it', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, {
      kind: 'quarantine_fix',
      units: [unit('t/a.test.js', ['case one', 'case two'])],
      evidence: { verifierTip: 'abc', base: 'def' },
      verifierTip: 'abc',
    });
    assert.strictEqual(written.created, true);
    assert.strictEqual(written.path, fixRequest.fixRequestFile(dir, written.id));
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.contract, 1);
    assert.strictEqual(record.kind, 'quarantine_fix');
    assert.strictEqual(record.session, null);
    assert.deepStrictEqual(record.units.length, 1);
    assert.deepStrictEqual(record.members, []);
    assert.deepStrictEqual(
      fs.readdirSync(path.join(dir, 'fix-requests')).filter((name) => name.endsWith('.tmp')),
      [],
      'the tmp file was renamed away',
    );
  });

  test('a second write of the same (kind, units) is idempotent and never overwrites session', async () => {
    const dir = root();
    const units = [unit('t/a.test.js')];
    const first = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units, verifierTip: 'v1' });
    // A tick records the session it started, then the runner settles the same FAIL again.
    const record = JSON.parse(fs.readFileSync(first.path, 'utf8'));
    record.session = { id: 'sess-1', startedAt: '2026-11-14T00:00:00.000Z' };
    fs.writeFileSync(first.path, `${JSON.stringify(record, null, 2)}\n`);
    const second = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [...units], verifierTip: 'v2' });
    assert.strictEqual(second.created, false);
    assert.strictEqual(second.id, first.id);
    const reread = JSON.parse(fs.readFileSync(second.path, 'utf8'));
    assert.deepStrictEqual(reread.session, { id: 'sess-1', startedAt: '2026-11-14T00:00:00.000Z' });
  });

  test('readFixRequests skips a malformed file, names it, and still returns the good ones', async () => {
    const dir = root();
    const good = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')] });
    fs.writeFileSync(path.join(fixRequest.fixRequestsDir(dir), 'torn.json'), '{"kind":');
    const original = process.stderr.write;
    const seen = [];
    process.stderr.write = (chunk, ...rest) => { seen.push(String(chunk)); return original.call(process.stderr, chunk, ...rest); };
    let records;
    try {
      records = await fixRequest.readFixRequests(dir);
    } finally {
      process.stderr.write = original;
    }
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0].id, good.id);
    assert.ok(seen.join('').includes('torn.json'), `the skip names the file: ${seen.join('')}`);
  });

  test('readFixRequests on a repository with no requests is an empty list', async () => {
    assert.deepStrictEqual(await fixRequest.readFixRequests(root()), []);
  });

  test('annotateFixRequest merges the advisory culprit result and leaves the rest alone', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'main_red', units: [unit('t/a.test.js')], evidence: { tip: 'x' } });
    const updated = fixRequest.annotateFixRequest(dir, written.id, { advisory: { reason: 'found', culprit: 'abc', index: 0 } });
    assert.strictEqual(updated.advisory.reason, 'found');
    assert.strictEqual(updated.kind, 'main_red');
    const reread = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(reread.advisory.culprit, 'abc');
    assert.strictEqual(fixRequest.annotateFixRequest(dir, 'nope', { advisory: {} }), null);
  });
});

// ================================================================================================
// A fix request must carry the files, or it is not a fix request: a request whose units
// name nothing actionable is refused rather than written as `units: []`.
//
// The PRIMARY seam is the DECISION layer (`lib/landing/never-block.js` `decide()` — see
// tests/landing-never-block.test.js); this writer is the BACKSTOP, so that no caller, present or
// future, can put the forbidden shape on disk. Scoped STRICTLY to `kind === 'code_red'` — the other
// callers (`fix_forward`, `quarantine_fix`, `conflict`, `test_multi_toucher`) keep their old meaning.
//
// The rule as first written ("zero TEST-file units") was TOO BROAD: `code_red` is also the kind of
// the queue's own INFRASTRUCTURE self-report (`train-never-block.js#raiseInfraCodeRed`,
// reached by `successor-health.js#raiseSuccessorCodeRed`), whose single unit names an actionable
// COMMAND (`kind: 'infra'`, e.g. `run: 'exit 127'`) and NO test file — because an infrastructure fault
// has no test file by construction. Refusing it would silence the queue's own broken-runner report. The
// backstop therefore refuses what the rule is actually ABOUT — a request that names nothing actionable
// (`[]`, or only inert `phase`/`static`/`lint` output rows) — and WRITES an actionable `infra` red.
// The pinning case is the `infra` COMMAND case below; without it the exemption is unpinned.
// ================================================================================================
describe('writeFixRequest — a `code_red` that names nothing actionable is refused', () => {
  // A phase-output row (`lint`/`static`) or an unattributable identity — NOT a test file.
  const staticUnit = (file) => ({
    kind: 'static', identityKey: `static\u0000${file}`, phase: 'ctm-lint', file: null, cases: [], paths: [file],
  });
  const phaseUnit = (phase) => ({
    kind: 'phase', identityKey: `phase\u0000${phase}`, phase, file: null, cases: [], paths: [],
  });
  const lintUnit = (phase) => ({
    kind: 'lint', identityKey: `lint\u0000${phase}`, phase, file: null, cases: [], paths: [],
  });
  // The infrastructure facet: a COMMAND that could not run, no file by construction.
  const infraUnit = (code, run) => ({
    kind: 'infra', identityKey: `infra\u0000${code}\u0000${run}`, phase: code, file: null, cases: [], paths: [],
  });

  function captureStderr(fn) {
    const original = process.stderr.write;
    const seen = [];
    process.stderr.write = (chunk, ...rest) => { seen.push(String(chunk)); return original.call(process.stderr, chunk, ...rest); };
    try {
      return { value: fn(), seen: () => seen.join('') };
    } finally {
      process.stderr.write = original;
    }
  }

  test('zero units is refused — the shape is named, and NOTHING is written', () => {
    const dir = root();
    const { value: refused, seen } = captureStderr(() => fixRequest.writeFixRequest(dir, {
      kind: 'code_red', units: [], verifierTip: 'd'.repeat(40), reason: 'per_hour',
    }));
    // (a) the RETURN SHAPE names the refusal, so a caller can tell it apart from a write.
    assert.strictEqual(refused.created, false);
    assert.strictEqual(refused.refused, 'main_red_no_units');
    assert.strictEqual(
      refused.id, fixRequest.requestId('code_red', [], { verifierTip: 'd'.repeat(40) }),
      'the id is still derived the same way — the idempotency contract is untouched',
    );
    // (b) NOTHING is on disk (not the request, not even a leftover tmp).
    assert.strictEqual(fs.existsSync(refused.path), false, `no request file: ${refused.path}`);
    const dirPath = fixRequest.fixRequestsDir(dir);
    assert.deepStrictEqual(fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : [], [], 'the fix-requests dir is empty');
    // (c) the refusal is SURFACED, never swallowed.
    assert.ok(seen().includes('main_red_no_units'), `the refusal names the reason on stderr: ${seen()}`);
    assert.ok(seen().includes(refused.id), `the refusal names the request it refused: ${seen()}`);
    // (d) and a refusal is not a throw, and not a hold: the caller keeps its normal return contract.
    assert.strictEqual(refused.reopened, undefined);
  });

  test('phase/static/lint-only units do not satisfy the rule either — "the files" means TEST files', () => {
    const dir = root();
    for (const units of [
      [staticUnit('lib/a.js')],
      [phaseUnit('ctm-tests')],
      [lintUnit('ctm-lint')],
      [staticUnit('lib/a.js'), phaseUnit('ctm-tests')],
      [staticUnit('lib/a.js'), phaseUnit('ctm-tests'), lintUnit('ctm-lint')],
    ]) {
      const { value: refused } = captureStderr(() => fixRequest.writeFixRequest(dir, {
        kind: 'code_red', units, reason: 'per_verify',
      }));
      assert.strictEqual(refused.refused, 'main_red_no_units', `refused for ${JSON.stringify(units.map((u) => u.kind))}`);
      assert.strictEqual(fs.existsSync(refused.path), false, 'still nothing written');
    }
    const dirPath = fixRequest.fixRequestsDir(dir);
    assert.deepStrictEqual(fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : [], [], 'the file-less reds are unreachable');
  });

  test('ONE test unit among many is enough — the red is written as before', () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, {
      kind: 'code_red',
      units: [staticUnit('lib/a.js'), phaseUnit('ctm-tests'), unit('t/a.test.js', ['case one'])],
      reason: 'per_verify',
    });
    assert.strictEqual(written.created, true);
    assert.strictEqual(written.refused, undefined, 'a red that carries its files is never refused');
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.kind, 'code_red');
    assert.strictEqual(record.units.length, 3, 'every unit is carried, test file and all');
    assert.deepStrictEqual(record.units.filter((u) => u.kind === 'test').map((u) => u.file), ['t/a.test.js']);
  });

  test('an `infra` COMMAND unit IS actionable — the queue\'s self-report is WRITTEN', () => {
    // The pin for the exemption. `train-never-block.js#raiseInfraCodeRed` (also
    // reached by `successor-health.js#raiseSuccessorCodeRed`) writes `kind: 'code_red'` with a single
    // `infra` unit and NO test file — there IS no test file, the fault is a command that could not run.
    // A refusal here would silence the queue's own broken-runner report. This test
    // fails the moment the backstop goes back to "zero test units => refuse".
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, {
      kind: 'code_red',
      reason: 'infra:refresh_infra',
      units: [infraUnit('refresh_infra', 'exit 127')],
      evidence: { code: 'refresh_infra', run: 'exit 127' },
    });
    assert.strictEqual(written.created, true, 'an actionable infra red is written, never refused');
    assert.strictEqual(written.refused, undefined, 'no refusal is invented for it');
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.kind, 'code_red');
    assert.strictEqual(record.reason, 'infra:refresh_infra');
    assert.deepStrictEqual(record.units.map((u) => u.kind), ['infra'], 'the command unit is carried');
    assert.strictEqual(record.units[0].file, null, 'and it names no file — that is the whole point');
    // MIXED: an infra red alongside inert rows is still actionable (at least one actionable unit).
    const dir2 = root();
    const mixed = fixRequest.writeFixRequest(dir2, {
      kind: 'code_red', reason: 'infra:refresh_infra',
      units: [phaseUnit('ctm-tests'), infraUnit('refresh_infra', 'exit 127')],
    });
    assert.strictEqual(mixed.created, true, 'a red with ANY actionable unit writes');
    assert.strictEqual(mixed.refused, undefined);
  });

  test('the OTHER callers are untouched — a units-less request still writes, per kind', () => {
    // The four other call sites: never-block-settle.js (`fix_forward`, `main_red`, `quarantine_fix`),
    // conflict-resolve.js (`conflict`) and train-never-block.js (`test_multi_toucher` is a `fix_forward`).
    for (const kind of ['fix_forward', 'main_red', 'quarantine_fix', 'conflict']) {
      const dir = root();
      const written = fixRequest.writeFixRequest(dir, { kind, units: [], evidence: { verifierTip: 'e'.repeat(40) } });
      assert.strictEqual(written.created, true, `${kind}: still written with no units`);
      assert.strictEqual(written.refused, undefined, `${kind}: no refusal is invented for it`);
      const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
      assert.strictEqual(record.kind, kind);
      assert.deepStrictEqual(record.units, [], `${kind}: the empty unit list is carried as before`);
      assert.strictEqual(record.createdAt === undefined, false, `${kind}: the ordinary record shape`);
      assert.ok(Number.isFinite(Date.parse(record.createdAt)), `${kind}: the record is stamped`);
    }
  });

  test('a phase/static-only `fix_forward` (the no-units degradation) writes and READS BACK', async () => {
    // This is exactly what `decide()`'s `main_red_no_units` degradation produces: the same red the old
    // code escalated as a file-less `code_red`, now a file-less `main_red` request. It must be a real,
    // readable request — the degradation is not a silent drop.
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, {
      kind: 'main_red', units: [staticUnit('lib/a.js')], reason: 'main_red_no_units',
    });
    assert.strictEqual(written.created, true);
    const [record] = await fixRequest.readFixRequests(dir);
    assert.strictEqual(record.id, written.id);
    assert.strictEqual(record.kind, 'main_red');
    assert.strictEqual(record.reason, 'main_red_no_units', 'the row and the request name the same reason');
    assert.deepStrictEqual(record.units.map((u) => u.paths), [['lib/a.js']], 'the static paths are carried');
  });
});

// The two CTM-side writers, ASYNC because the tick
// that calls them runs on CTM's main thread — and never destructive: a request with a `session` (or a
// `notified`) already recorded is returned unchanged, so one request key is one session and one notice.
// The close path. Before it a request had no way to be closed, so an early red could stay
// open for ever and `land status` over-count it.
describe('closeFixRequest', () => {
  test('stamps `closed: {reason, by, at}`, keeps the rest, and leaves no tmp file', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')], reason: 'per_hour' });
    // A record this build still READS but no longer writes — the legacy `session` stamp (the dead
    // `recordSession` writer is gone; `lib/landing/fix-request.js` keeps only its readers).
    const legacy = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    fs.writeFileSync(written.path, `${JSON.stringify({ ...legacy, session: { id: 'sess-1', op: 'spawn', at: '2026-11-14T00:00:00.000Z' } }, null, 2)}\n`);
    const result = await fixRequest.closeFixRequest(dir, written.id, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-14T02:00:00.000Z' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'closed');
    assert.deepStrictEqual(result.closed, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-14T02:00:00.000Z' });
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.deepStrictEqual(record.closed, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-14T02:00:00.000Z' });
    assert.strictEqual(record.kind, 'code_red');
    assert.strictEqual(record.reason, 'per_hour', 'the decision reason is untouched');
    assert.strictEqual(record.session.id, 'sess-1', 'the recorded session is untouched');
    assert.deepStrictEqual(
      fs.readdirSync(path.join(dir, 'fix-requests')).filter((name) => name.endsWith('.tmp')),
      [],
      'the tmp file was renamed away',
    );
    // The reader the CTM tick/sweep/summary use sees the stamp.
    const [reread] = await fixRequest.readFixRequests(dir);
    assert.strictEqual(reread.closed.reason, 'fence_advanced');
    assert.strictEqual(typeof reread.closed.at, 'string');
  });

  test('refuses to re-stamp or reopen a closed request, and a missing one is not_found', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/a.test.js')] });
    assert.strictEqual((await fixRequest.closeFixRequest(dir, written.id, { reason: 'first' })).ok, true);
    const again = await fixRequest.closeFixRequest(dir, written.id, { reason: 'second' });
    assert.deepStrictEqual(again, { ok: false, code: 'already_closed' });
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed.reason, 'first', 'the first stamp stands');
    assert.deepStrictEqual(await fixRequest.closeFixRequest(dir, 'nope', { reason: 'x' }), { ok: false, code: 'not_found' });
    // A torn request is "nothing to close", never a throw.
    fs.writeFileSync(fixRequest.fixRequestFile(dir, 'torn'), '{"kind":');
    assert.deepStrictEqual(await fixRequest.closeFixRequest(dir, 'torn', { reason: 'x' }), { ok: false, code: 'not_found' });
  });

  test('the defaults are by=land and a stamped `at`, with a null reason when none is given', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'main_red', units: [unit('t/a.test.js')] });
    const result = await fixRequest.closeFixRequest(dir, written.id, {});
    assert.strictEqual(result.closed.by, 'land');
    assert.strictEqual(result.closed.reason, null);
    assert.ok(Number.isFinite(Date.parse(result.closed.at)), `an ISO instant is stamped: ${result.closed.at}`);
  });
});

// `recordSession` is DELETED —
// it had no production caller, and the one-off lifecycle records an attempt through `fixer`/`attempts[]`
// instead. What survives is the READER contract: a request file an older build wrote still parses and
// keeps its legacy `session` (and `notified`) fields, and no writer here drops them.
describe('legacy `session` records / recordNotified', () => {
  test('a request file carrying the legacy session fields still parses and keeps them', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units: [unit('t/a.test.js')] });
    const legacy = {
      ...JSON.parse(fs.readFileSync(written.path, 'utf8')),
      session: { id: 'sess-legacy', op: 'spawn', at: '2026-11-14T00:00:00.000Z' },
      notified: { at: '2026-11-14T00:05:00.000Z' },
    };
    fs.writeFileSync(written.path, `${JSON.stringify(legacy, null, 2)}\n`);

    const [record] = await fixRequest.readFixRequests(dir);
    assert.strictEqual(record.id, written.id, 'the file parses, and it is the record the id named');
    assert.deepStrictEqual(record.session, { id: 'sess-legacy', op: 'spawn', at: '2026-11-14T00:00:00.000Z' });
    assert.deepStrictEqual(record.notified, { at: '2026-11-14T00:05:00.000Z' });

    // A writer that rewrites the record spreads it, so the legacy field survives the round trip.
    const updated = await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:00:00.000Z', outcome: 'started',
    });
    assert.deepStrictEqual(updated.session, { id: 'sess-legacy', op: 'spawn', at: '2026-11-14T00:00:00.000Z' });
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(written.path, 'utf8')).session,
      { id: 'sess-legacy', op: 'spawn', at: '2026-11-14T00:00:00.000Z' },
      'the legacy stamp is on disk, untouched',
    );

    // And the idempotent write path still returns the existing record without rewriting it.
    const again = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units: [unit('t/a.test.js')] });
    assert.strictEqual(again.created, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(again.path, 'utf8')).session.id, 'sess-legacy');
  });

  test('the module no longer exports the dead recordSession writer', () => {
    assert.strictEqual(fixRequest.recordSession, undefined);
  });

  test('recordNotified is idempotent and never rewrites the first stamp', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')] });
    const first = await fixRequest.recordNotified(dir, written.id, { at: '2026-11-14T00:00:00.000Z' });
    assert.deepStrictEqual(first.notified, { at: '2026-11-14T00:00:00.000Z' });
    const second = await fixRequest.recordNotified(dir, written.id, { at: '2026-11-14T01:00:00.000Z' });
    assert.deepStrictEqual(second.notified, { at: '2026-11-14T00:00:00.000Z' });
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).notified.at, '2026-11-14T00:00:00.000Z');
    assert.strictEqual(await fixRequest.recordNotified(dir, 'missing', {}), null);
  });

  test('an unreadable/torn request file is null, never a throw', async () => {
    const dir = root();
    fs.mkdirSync(fixRequest.fixRequestsDir(dir), { recursive: true });
    fs.writeFileSync(fixRequest.fixRequestFile(dir, 'torn'), '{"kind":');
    assert.strictEqual(await fixRequest.recordNotified(dir, 'torn', {}), null);
  });
});

// The queue-owned fixer's own record fields — the single-flight stamp (`fixer`), the attempt log (`attempts[]`, an ARRAY
// now) and the give-up stamp (`escalated`).
describe('recordAttempt / failedAttempts', () => {
  test("'started' stamps fixer and appends nothing; 'ok'/'failed' clear it and append the attempt", async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/a.test.js')] });
    const started = await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:00:00.000Z', outcome: 'started',
    });
    assert.deepStrictEqual(started.fixer, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:00:00.000Z', startedAt: '2026-11-15T00:00:00.000Z',
    });
    assert.strictEqual(started.attempts, undefined, 'a started attempt is the stamp, not a log entry');

    const failed = await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:10:00.000Z', outcome: 'failed', why: 'idle',
    });
    assert.strictEqual(failed.fixer, undefined, 'the stamp is released');
    // The finished entry carries BOTH ends of the attempt — `outcomeAt` (this write) and the
    // `startedAt` the open stamp held for this very attempt — so FAIL -> fixer-start -> fix-landed is
    // computable per attempt even though the stamp itself is cleared.
    assert.deepStrictEqual(failed.attempts, [{
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:10:00.000Z', outcome: 'failed', why: 'idle',
      outcomeAt: '2026-11-15T00:10:00.000Z', startedAt: '2026-11-15T00:00:00.000Z',
    }]);
    assert.strictEqual(fixRequest.failedAttempts(failed), 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).attempts.length, 1);
    assert.deepStrictEqual(
      fs.readdirSync(path.join(fixRequest.fixRequestsDir(dir))).filter((name) => name.endsWith('.tmp')),
      [],
      'the tmp file was renamed away',
    );

    const ok = await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-2', attempt: 1, at: '2026-11-15T01:00:00.000Z', outcome: 'ok',
    });
    assert.deepStrictEqual(ok.attempts.map((attempt) => attempt.outcome), ['failed', 'ok']);
    assert.strictEqual(fixRequest.failedAttempts(ok), 1, 'an ok attempt is not a failure');
  });

  test('failedAttempts is 0 for a missing/odd attempts value, and the default why is empty', async () => {
    assert.strictEqual(fixRequest.failedAttempts({}), 0);
    assert.strictEqual(fixRequest.failedAttempts(null), 0);
    assert.strictEqual(fixRequest.failedAttempts({ attempts: null }), 0);
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/a.test.js')] });
    const record = await fixRequest.recordAttempt(dir, written.id, { sessionId: 's', attempt: 2, outcome: 'failed' });
    assert.strictEqual(record.attempts[0].why, '');
    assert.ok(Number.isFinite(Date.parse(record.attempts[0].at)), 'a missing `at` is stamped');
    assert.strictEqual(await fixRequest.recordAttempt(dir, 'missing', { sessionId: 's', outcome: 'started' }), null);
  });
});

describe('recordEscalated', () => {
  test('stamps {at, reason, attempts} and keeps the FIRST stamp on a second call', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [unit('t/a.test.js')] });
    const first = await fixRequest.recordEscalated(dir, written.id, {
      at: '2026-11-15T02:00:00.000Z', reason: 'attempts', attempts: 2,
    });
    assert.deepStrictEqual(first.escalated, { at: '2026-11-15T02:00:00.000Z', reason: 'attempts', attempts: 2 });
    const second = await fixRequest.recordEscalated(dir, written.id, {
      at: '2026-11-15T03:00:00.000Z', reason: 'daily_cap', attempts: 9,
    });
    assert.deepStrictEqual(second.escalated, { at: '2026-11-15T02:00:00.000Z', reason: 'attempts', attempts: 2 });
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(written.path, 'utf8')).escalated,
      { at: '2026-11-15T02:00:00.000Z', reason: 'attempts', attempts: 2 },
      'the instant the owner was first told stands',
    );
    assert.strictEqual(await fixRequest.recordEscalated(dir, 'missing', { reason: 'attempts' }), null);
  });

  // A spawn that never started is escalated with the reason `spawn_failed` AND the last
  // error, so the record says why the fixer never ran. The field is OPTIONAL and additive: a record
  // written without it is byte-for-byte the old shape, so every reader that predates it still works.
  test('reason spawn_failed carries the last error; without one the record is the old shape', async () => {
    const dir = root();
    const withError = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/a.test.js')] });
    const escalated = await fixRequest.recordEscalated(dir, withError.id, {
      at: '2026-11-16T04:48:00.000Z',
      reason: 'spawn_failed',
      attempts: 0,
      error: 'fatal: a branch named \'fix/red-0123456789abcdef-a1\' already exists',
    });
    assert.deepStrictEqual(escalated.escalated, {
      at: '2026-11-16T04:48:00.000Z',
      reason: 'spawn_failed',
      attempts: 0,
      error: 'fatal: a branch named \'fix/red-0123456789abcdef-a1\' already exists',
    });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(withError.path, 'utf8')).escalated, escalated.escalated);

    const withoutError = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/b.test.js')] });
    for (const args of [{ reason: 'attempts', attempts: 2 }, { reason: 'daily_cap', attempts: 0, error: '' }]) {
      const written = await fixRequest.recordEscalated(dir, withoutError.id, { at: '2026-11-16T04:48:00.000Z', ...args });
      assert.deepStrictEqual(Object.keys(written.escalated), ['at', 'reason', 'attempts'], 'no empty error field is written');
      assert.strictEqual(written.escalated.error, undefined);
    }
  });

  // `daily_cap` is NOT a terminal escalation any more. The old cap stamped it (and
  // `if (record.escalated) return record` then made that stamp permanent), so a legacy `daily_cap` record is
  // repaired by the next terminal escalation — while a TERMINAL stamp is still never replaced.
  test('a legacy daily_cap stamp is replaced by a terminal reason, a terminal one never is', async () => {
    const dir = root();
    for (const legacy of ['daily_cap', undefined]) {
      const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/a.test.js')] });
      if (legacy) {
        await fixRequest.recordEscalated(dir, written.id, { at: '2026-11-15T01:00:00.000Z', reason: legacy, attempts: 0 });
      }
      const repaired = await fixRequest.recordEscalated(dir, written.id, { at: '2026-11-15T02:00:00.000Z', reason: 'spawn_failed', attempts: 3 });
      assert.strictEqual(repaired.escalated.reason, 'spawn_failed', `${legacy || 'no stamp'} -> the terminal reason is written`);
      assert.strictEqual(repaired.escalated.at, '2026-11-15T02:00:00.000Z');
      const again = await fixRequest.recordEscalated(dir, written.id, { at: '2026-11-15T03:00:00.000Z', reason: 'attempts', attempts: 9 });
      assert.strictEqual(again.escalated.at, '2026-11-15T02:00:00.000Z', 'a terminal stamp stands');
      assert.strictEqual(again.escalated.reason, 'spawn_failed');
    }
  });

  test('isTerminalEscalation is true only for a stamp whose reason is not daily_cap', () => {
    assert.strictEqual(fixRequest.isTerminalEscalation(null), false);
    assert.strictEqual(fixRequest.isTerminalEscalation({}), false);
    assert.strictEqual(fixRequest.isTerminalEscalation({ escalated: { reason: 'daily_cap' } }), false);
    assert.strictEqual(fixRequest.isTerminalEscalation({ escalated: { reason: 'attempts' } }), true);
    assert.strictEqual(fixRequest.isTerminalEscalation({ escalated: { reason: 'spawn_failed' } }), true);
    // `overdue` (the missed-deadline alarm) is a PARKING stamp too, not a
    // give-up — the fixer is still spawned for the entry, exactly like the legacy `daily_cap` stamp.
    assert.strictEqual(fixRequest.isTerminalEscalation({ escalated: { reason: 'overdue' } }), false);
  });

  // An `overdue` stamp is the queue's own deadline alarm, not a give-up, so it must read like
  // `daily_cap` in both directions: a request carrying one is still spawnable, AND a later real terminal
  // reason may REPLACE the stamp (otherwise `planFixer` would re-propose the escalation on every pass and
  // `recordEscalated` would refuse it for ever). Reading it as terminal instead strands the request.
  test('an overdue stamp is non-terminal and is replaced by a terminal reason', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units: [unit('t/a.test.js')] });
    const stamp = await fixRequest.recordEscalated(dir, written.id, {
      at: '2026-11-22T04:00:00.000Z', reason: 'overdue', attempts: 0,
    });
    assert.strictEqual(stamp.escalated.reason, 'overdue', 'the alarm is on the record');
    assert.strictEqual(fixRequest.isTerminalEscalation(stamp), false, 'but it is not a give-up');

    const repaired = await fixRequest.recordEscalated(dir, written.id, {
      at: '2026-11-22T05:00:00.000Z', reason: 'attempts', attempts: 2,
    });
    assert.strictEqual(repaired.escalated.reason, 'attempts', 'overdue -> the terminal reason is written');
    assert.strictEqual(repaired.escalated.at, '2026-11-22T05:00:00.000Z');
    const again = await fixRequest.recordEscalated(dir, written.id, {
      at: '2026-11-22T06:00:00.000Z', reason: 'spawn_failed', attempts: 3,
    });
    assert.strictEqual(again.escalated.reason, 'attempts', 'once terminal, the stamp stands');
    assert.strictEqual(again.escalated.at, '2026-11-22T05:00:00.000Z');
  });
});

// A mass close swallowed every later recurrence of the
// same units, because `writeFixRequest` returned the CLOSED record for ever. A recurrence on a NEW
// verifier tip now reopens it, with the old close kept under `history[]`.
describe('writeFixRequest reopen', () => {
  test('a CLOSED request on a DIFFERENT verifier tip is overwritten with history; the same tip is idempotent', async () => {
    const dir = root();
    const units = [unit('t/a.test.js')];
    const closedAt = '2026-11-15T01:00:00.000Z';
    const first = fixRequest.writeFixRequest(dir, { kind: 'code_red', units, verifierTip: 'tip-1', reason: 'per_verify' });
    await fixRequest.recordAttempt(dir, first.id, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:30:00.000Z', outcome: 'failed', why: 'gone',
    });
    await fixRequest.closeFixRequest(dir, first.id, { reason: 'fixed on main', by: 'example-program-em', at: closedAt });

    const reopened = fixRequest.writeFixRequest(dir, { kind: 'code_red', units: [...units], verifierTip: 'tip-2', reason: 'per_hour' });
    assert.strictEqual(reopened.id, first.id, 'the identity is (kind, units), so the red is ONE request');
    assert.strictEqual(reopened.created, true);
    assert.strictEqual(reopened.reopened, true);

    const record = JSON.parse(fs.readFileSync(reopened.path, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the closed record is replaced, not merged');
    assert.strictEqual(record.verifierTip, 'tip-2');
    assert.strictEqual(record.reason, 'per_hour', 'the new decision reason is the live one');
    assert.strictEqual(record.session, null);
    assert.strictEqual(record.fixer, undefined);
    assert.strictEqual(record.attempts, undefined, 'the fresh record starts its own attempt log');
    assert.strictEqual(record.history.length, 1);
    assert.deepStrictEqual(record.history[0].closed, { reason: 'fixed on main', by: 'example-program-em', at: closedAt });
    assert.strictEqual(record.history[0].verifierTip, 'tip-1');
    assert.deepStrictEqual(record.history[0].attempts, [{
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-15T00:30:00.000Z', outcome: 'failed', why: 'gone',
      outcomeAt: '2026-11-15T00:30:00.000Z',
    }], 'the archive keeps the attempt readable, with its outcome instant named');
    assert.strictEqual(fixRequest.failedAttempts(record), 0, 'the reopened request owes no failed attempt yet');

    // (i) The SAME tip after another close: idempotent, nothing is written. The reason is not a
    // CLAIM here (`fixed` would need a verdict containing the fix commit to close at all).
    await fixRequest.closeFixRequest(dir, first.id, { reason: 'fixed on main', by: 'land', at: '2026-11-15T04:00:00.000Z' });
    const same = fixRequest.writeFixRequest(dir, { kind: 'code_red', units, verifierTip: 'tip-2' });
    assert.strictEqual(same.created, false);
    assert.strictEqual(same.reopened, undefined);
    const untouched = JSON.parse(fs.readFileSync(same.path, 'utf8'));
    assert.strictEqual(untouched.closed.reason, 'fixed on main');
    assert.strictEqual(untouched.history.length, 1, 'no second history entry for a same-tip repeat');
    // (ii) An OPEN request is never reopened, whatever tip it names.
    const probe = fixRequest.writeFixRequest(dir, { kind: 'main_red', units: [unit('t/b.test.js')], verifierTip: 'tip-x' });
    const again = fixRequest.writeFixRequest(dir, { kind: 'main_red', units: [unit('t/b.test.js')], verifierTip: 'tip-y' });
    assert.strictEqual(again.created, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(probe.path, 'utf8')).verifierTip, 'tip-x');
  });

  test('history accumulates across repeated reopens', async () => {
    const dir = root();
    const units = [unit('t/c.test.js')];
    const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units, verifierTip: 'v1' });
    await fixRequest.closeFixRequest(dir, written.id, { reason: 'first', by: 'land', at: '2026-11-15T01:00:00.000Z' });
    fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units, verifierTip: 'v2' });
    await fixRequest.closeFixRequest(dir, written.id, { reason: 'second', by: 'land', at: '2026-11-15T02:00:00.000Z' });
    fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units, verifierTip: 'v3' });
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.verifierTip, 'v3');
    assert.deepStrictEqual(record.history.map((entry) => entry.closed.reason), ['first', 'second']);
    assert.deepStrictEqual(record.history.map((entry) => entry.verifierTip), ['v1', 'v2']);
  });

  // The overdue alarm's reopen is a NARROW opt-in from its one caller
  // (`quarantine-reconcile.js#writeOverdueEscalation`), never a change to the default. A `quarantine_fix`
  // record with NO verifierTip (the DISPATCH kind, and every other kind) keeps the original behaviour
  // byte-for-byte: a closed one is not reopened — unless the caller asks for it explicitly.
  test('a CLOSED quarantine_fix with NO verifierTip is NOT reopened unless the caller opts in', async () => {
    const dir = root();
    const units = [unit('t/d.test.js')];
    const first = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units, reason: 'quarantine' });
    await fixRequest.closeFixRequest(dir, first.id, { reason: 'released', by: 'land', at: '2026-11-15T01:00:00.000Z' });

    const again = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units, reason: 'quarantine' });
    assert.strictEqual(again.created, false, 'the store default is unchanged: no tip, no reopen');
    assert.strictEqual(again.reopened, undefined);
    const untouched = JSON.parse(fs.readFileSync(again.path, 'utf8'));
    assert.strictEqual(untouched.closed.reason, 'released', 'the close is untouched');
    assert.strictEqual(untouched.history, undefined, 'and no history entry is invented');

    // The explicit opt-in is the ONE seam the overdue escalation uses: the same closed record reopens.
    const reopened = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units, reason: 'quarantine', reopenClosed: true });
    assert.strictEqual(reopened.created, true);
    assert.strictEqual(reopened.reopened, true);
    const record = JSON.parse(fs.readFileSync(reopened.path, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the reopen replaces the close, exactly like a recurrence reopen');
    assert.strictEqual(record.history.length, 1);
    assert.strictEqual(record.history[0].closed.reason, 'released');
  });

  test('reopenClosed on an OPEN record is a no-op (idempotent)', async () => {
    const dir = root();
    const units = [unit('t/e.test.js')];
    const first = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units, reason: 'quarantine' });
    const again = fixRequest.writeFixRequest(dir, { kind: 'quarantine_fix', units, reason: 'quarantine', reopenClosed: true });
    assert.strictEqual(again.created, false, 'an OPEN record is never rewritten, opt-in or not');
    assert.strictEqual(again.reopened, undefined);
    assert.strictEqual(JSON.parse(fs.readFileSync(first.path, 'utf8')).closed, undefined);
  });
});

// ================================================================================================
// A `fixed`/`already_green` close is PROVEN by a VERDICT, never by a landing and never by the
// `landing/main-red` ledger (that reader is deleted). A landing that claims a fix with no verdict
// containing the fix commit proves nothing — the close is only CLAIMED — and an `already_green` claim
// made while main is red on the identities it names cannot be made at all.
// ================================================================================================
describe('closeFixRequest — a claiming close is proven by a verdict', () => {
  const fixSessions = require('../lib/landing-fix-sessions');
  const SOURCE_FILE = path.join(__dirname, '..', 'lib', 'landing', 'fix-request.js');

  const FIX = 'f'.repeat(40);      // the commit a claim says fixed the red
  const OTHER = '0'.repeat(40);    // a commit no verdict in these fixtures contains
  const TIP_NEW = '2'.repeat(40);  // a verifier tip that CONTAINS FIX
  const TIP_OLD = '1'.repeat(40);  // the tip the request was raised on

  // One `{event:'verify'}` metrics row, exactly the shape `stats.readMetrics` hands back: the writer is
  // `merge-first.js` (`tip` + `identities`), and the day file is name-sorted.
  function writeVerifyRow(dir, row) {
    const file = path.join(dir, 'metrics', `${String(row.at).slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  }

  // The containment relation the cases own: the `[ancestor, descendant]` pairs that CONTAIN one another.
  // It stands in for the default probe, `git merge-base --is-ancestor <ancestor> <descendant>`; that
  // real probe has its own case at the end of this describe.
  function contains(pairs) {
    const set = new Set(pairs.map(([ancestor, descendant]) => `${ancestor} ${descendant}`));
    return (ancestor, descendant) => set.has(`${ancestor} ${descendant}`);
  }

  // Raise a request at a KNOWN tip, with the fixer's own attempt still OPEN — the case a landing must not
  // be able to close on its own say-so.
  async function raised(dir, { kind = 'code_red', file = 't/a.test.js', identityKey = null, tip = TIP_OLD } = {}) {
    const u = identityKey ? { ...unit(file), identityKey } : unit(file);
    const written = fixRequest.writeFixRequest(dir, { kind, units: [u], verifierTip: tip });
    await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-1', attempt: 1, at: '2026-11-19T00:00:00.000Z', outcome: 'started',
    });
    return { ...written, identityKey: u.identityKey };
  }

  test('with no verdict containing the fix commit the close is CLAIMED — open on disk, not re-dispatched', async () => {
    const dir = root();
    const { id, path: file, identityKey } = await raised(dir, { file: 't/claim.test.js' });
    // Verdicts exist (the FAIL the red was raised from, and a PASS elsewhere), but NONE of their tips
    // contains the claimed fix commit.
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T17:30:00.000Z', target: 'main', tip: TIP_OLD, verdict: 'FAIL', identities: [identityKey] });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T17:34:00.000Z', target: 'main', tip: OTHER, verdict: 'PASS', identities: [] });

    const result = await fixRequest.closeFixRequest(dir, id, {
      reason: 'fixed', by: 'land', at: '2026-11-19T17:35:32.000Z', fixCommit: FIX, isAncestor: contains([]),
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.state, 'claimed');
    assert.strictEqual(result.closed, undefined, 'a claim is not a close: nothing is stamped');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the request is still OPEN on disk');
    // …and the fixer tick does not start a second attempt for it: the open `fixer` stamp is the
    // single-flight lock (`planFixer` skips a request that carries one).
    const plan = fixSessions.planFixer([record], {});
    assert.strictEqual(plan.spawn, null, 'a claimed request is not re-dispatched');
  });

  test('the newest containing verdict still lists an identity — still_red, naming it', async () => {
    const dir = root();
    const { id, path: file, identityKey } = await raised(dir, { file: 't/red.test.js' });
    // An OLDER containing verdict is clean, a NEWER one lists the identity again: the newest wins.
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T10:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'PASS', identities: [] });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T11:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'FAIL', identities: [identityKey] });

    const result = await fixRequest.closeFixRequest(dir, id, {
      reason: 'fixed', by: 'land', fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]),
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'still_red');
    assert.strictEqual(result.id, id);
    assert.strictEqual(result.path, file);
    assert.deepStrictEqual(result.red, [identityKey], 'the refusal names the identities still red');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).closed, undefined, 'the record is left OPEN');
  });

  test('a containing verdict listing NONE of the identities closes it, with closed.provenBy', async () => {
    const dir = root();
    const { id, path: file, identityKey } = await raised(dir, { file: 't/proved.test.js' });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T09:00:00.000Z', target: 'main', tip: TIP_OLD, verdict: 'FAIL', identities: [identityKey] });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T12:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'PASS', identities: [`test\u0000other-phase\u0000t/other.test.js`] });

    const result = await fixRequest.closeFixRequest(dir, id, {
      reason: 'fixed', by: 'land', at: '2026-11-19T13:00:00.000Z', fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]),
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'closed');
    assert.deepStrictEqual(result.closed.provenBy, {
      tip: TIP_NEW, at: '2026-11-19T12:00:00.000Z', verdict: 'PASS',
    }, 'the proof a reader can check: which verdict, which tip, which instant');
    assert.strictEqual(result.closed.proven, undefined, 'a proven close is never also spelled `proven: false`');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(record.closed, result.closed, 'the proof is ON the record');
    assert.strictEqual(record.resolvedByVerdictTip, TIP_NEW, 'the tip that resolved the red is back-referenced');
  });

  test('a LANDING cannot produce a proven close', async () => {
    // (1) A landing claims a fix request closed `{reason:'fixed', by:'land'}` while the request's own
    // attempt is still open. main was red: the only verdict on record is the FAIL it was raised from.
    const dir = root();
    const first = await raised(dir, { kind: 'main_red', file: 't/landing.test.js' });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T17:08:00.000Z', target: 'main', tip: TIP_OLD, verdict: 'FAIL', identities: [first.identityKey] });
    const landed = await fixRequest.closeFixRequest(dir, first.id, {
      reason: 'fixed', by: 'land', at: '2026-11-19T17:35:32.000Z', fixCommit: '0123456789ab', isAncestor: contains([]),
    });
    assert.strictEqual(landed.state, 'claimed', 'a landing closes nothing on its own say-so');
    assert.strictEqual(landed.closed, undefined);
    const firstRecord = JSON.parse(fs.readFileSync(first.path, 'utf8'));
    assert.strictEqual(firstRecord.closed, undefined, 'never a silent `proven:false` close');
    assert.strictEqual(firstRecord.proven, undefined);

    // (2) a request: closed `{reason:'already_green'}` while main was red on the
    // very identities it named. With no verdict anywhere, the claim cannot be made at all.
    const dir2 = root();
    const second = await raised(dir2, { kind: 'code_red', file: 't/green.test.js' });
    const green = await fixRequest.closeFixRequest(dir2, second.id, {
      reason: 'already_green', by: 'land', at: '2026-11-19T06:07:47.000Z',
    });
    assert.strictEqual(green.ok, true);
    assert.strictEqual(green.state, 'claimed');
    assert.strictEqual(JSON.parse(fs.readFileSync(second.path, 'utf8')).closed, undefined, 'it stays OPEN');
  });

  test('a red that recurs on a tip containing the same verifierTip REOPENS a proven close', async () => {
    const dir = root();
    const { id, path: file, identityKey } = await raised(dir, { file: 't/again.test.js' });
    // The red went green on TIP_NEW (a proven close)…
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T12:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'PASS', identities: [] });
    const closed = await fixRequest.closeFixRequest(dir, id, {
      reason: 'fixed', by: 'land', at: '2026-11-19T13:00:00.000Z', fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]),
    });
    assert.strictEqual(closed.code, 'closed');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).closed.provenBy.tip, TIP_NEW);

    // …and came back on a LATER verdict whose tip CONTAINS the tip the request was raised on.
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T15:00:00.000Z', target: 'main', tip: OTHER, verdict: 'FAIL', identities: [identityKey] });
    const noRecurrence = await fixRequest.reopenRecurredRequests(dir, { isAncestor: contains([]) });
    assert.deepStrictEqual(noRecurrence.reopened, [], 'an unrelated tip is not a recurrence');
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).closed, 'the stale close still stands');

    const reopened = await fixRequest.reopenRecurredRequests(dir, { isAncestor: contains([[TIP_OLD, OTHER]]) });
    assert.deepStrictEqual(reopened.reopened, [id]);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the request is OPEN again');
    assert.strictEqual(record.resolvedByVerdictTip, undefined);
    assert.strictEqual(record.fixer, undefined, 'the reopened request starts with no live attempt');
    assert.strictEqual(record.session, null);
    assert.strictEqual(record.verifierTip, OTHER, 'the tip the red came back on is the live one');
    assert.strictEqual(record.reopened.tip, OTHER);
    assert.strictEqual(record.reopened.at, '2026-11-19T15:00:00.000Z');
    assert.strictEqual(record.history.length, 1, 'the proven close is kept as history');
    assert.strictEqual(record.history[0].closed.provenBy.tip, TIP_NEW);
    assert.strictEqual(record.history[0].recurredAt, '2026-11-19T15:00:00.000Z');
    // A second pass finds nothing to reopen (the record is open now).
    assert.deepStrictEqual((await fixRequest.reopenRecurredRequests(dir, { isAncestor: contains([[TIP_OLD, OTHER]]) })).reopened, []);
  });

  test('readFixProof reads the verdict rows, never the `landing/main-red` ledger', async () => {
    // (i) by SOURCE: the ledger reader and its constants are DELETED, not shadowed.
    const source = fs.readFileSync(SOURCE_FILE, 'utf8');
    assert.doesNotMatch(source, /readLedgerDir/, 'the ledger reader is gone');
    assert.doesNotMatch(source, /MAIN_RED_DIR|MAIN_RED_CLOSED_DIR/, 'its directories are gone');
    assert.match(source, /event !== 'verify'/, 'the proof source is the verify rows');

    // (ii) by BEHAVIOUR: a `main-red/` ledger that still reports the identity red changes NOTHING — the
    // proof comes from the verdict, so the same claim that the ledger would have refused is CLAIMED here.
    const dir = root();
    const { id, identityKey } = await raised(dir, { file: 't/ledgerless.test.js' });
    fs.mkdirSync(path.join(dir, 'main-red'), { recursive: true });
    // The file NAME is not the key: the identity key carries NUL separators, and the ledger reader keys
    // its map on the record's own `file` field.
    fs.writeFileSync(path.join(dir, 'main-red', 'ledgerless.json'), `${JSON.stringify({ file: identityKey, jobId: 'verify-main-0000' })}\n`);
    const claimed = await fixRequest.closeFixRequest(dir, id, { reason: 'fixed', by: 'land', fixCommit: FIX, isAncestor: contains([]) });
    assert.strictEqual(claimed.state, 'claimed', 'the ledger is not consulted — no verdict contains the fix');

    // …and a containing verdict listing none of the identities closes it while that ledger row still
    // exists, which the old ledger rule could never have allowed.
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T12:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'PASS', identities: [] });
    const closed = await fixRequest.closeFixRequest(dir, id, { reason: 'fixed', by: 'land', fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]) });
    assert.strictEqual(closed.code, 'closed');
  });

  // The real-probe case moved to tests-integration/landing-fix-request-git-probe.test.js: it spawns a
  // real `git` in a scratch repository, so the integration tier is where it belongs. Every case
  // that stays here injects `isAncestor` instead of spawning anything.

  test('a NON-claiming close reads no verdict and is written exactly as before', async () => {
    const dir = root();
    const { id, path: file, identityKey } = await raised(dir, { file: 't/withdraw.test.js' });
    writeVerifyRow(dir, { event: 'verify', at: '2026-11-19T12:00:00.000Z', target: 'main', tip: TIP_NEW, verdict: 'FAIL', identities: [identityKey] });
    const result = await fixRequest.closeFixRequest(dir, id, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-19T13:00:00.000Z', fixCommit: FIX });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.closed, { reason: 'fence_advanced', by: 'landing-fix-sessions', at: '2026-11-19T13:00:00.000Z' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).closed, result.closed, 'no proof field on a non-claim');
  });

  test('readFixProof names what it read, and a missing/rootless metrics stream says nothing', async () => {
    const dir = root();
    const { identityKey } = await raised(dir, { file: 't/proof.test.js' });
    const proof = await fixRequest.readFixProof(dir, { units: [{ identityKey }] }, { fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]) });
    assert.deepStrictEqual(proof, {
      identities: [identityKey], red: [], tip: null, at: null, verdict: null,
    }, 'no verdict row: nothing is proven and nothing is contradicted');
    // No fix commit at all (the CLI cannot pass one yet — its flag is its own WP): also unproven, and it
    // reads no metrics file.
    assert.deepStrictEqual(await fixRequest.readFixProof(dir, { units: [{ identityKey }] }), {
      identities: [identityKey], red: [], tip: null, at: null, verdict: null,
    });
    assert.strictEqual(fixRequest.isClaimReason('fixed'), true);
    assert.strictEqual(fixRequest.isClaimReason(' already_green '), true, 'the claim is read through whitespace');
    assert.strictEqual(fixRequest.isClaimReason('fence_advanced'), false);
    assert.deepStrictEqual(fixRequest.CLAIM_REASONS, ['fixed', 'already_green']);
  });

  test('an attempt log written before the timing fields still reads, and never invents them', async () => {
    const dir = root();
    const written = fixRequest.writeFixRequest(dir, { kind: 'fix_forward', units: [unit('t/legacy-attempt.test.js')] });
    // A record an older build wrote: no `startedAt`/`outcomeAt`, no `resolvedByVerdictTip`.
    const legacy = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    fs.writeFileSync(written.path, `${JSON.stringify({
      ...legacy,
      attempts: [{ sessionId: 'fixer-0', attempt: 1, at: '2026-11-14T23:00:00.000Z', outcome: 'failed', why: 'idle' }],
    }, null, 2)}\n`);
    const [record] = await fixRequest.readFixRequests(dir);
    assert.strictEqual(record.attempts[0].outcomeAt, undefined, 'a reader never back-fills a field the record did not carry');
    assert.strictEqual(record.attempts[0].startedAt, undefined);
    assert.strictEqual(record.resolvedByVerdictTip, undefined);
    assert.strictEqual(fixRequest.failedAttempts(record), 1, 'the old shape is still counted');

    // A fresh attempt on a legacy record writes the new fields additively.
    const updated = await fixRequest.recordAttempt(dir, written.id, {
      sessionId: 'fixer-1', attempt: 2, at: '2026-11-16T00:00:00.000Z', outcome: 'ok',
    });
    assert.strictEqual(updated.attempts.length, 2);
    assert.strictEqual(updated.attempts[1].outcomeAt, '2026-11-16T00:00:00.000Z');
    assert.strictEqual(updated.attempts[1].startedAt, undefined, 'an attempt with no open stamp has no `startedAt` — never a guess');
  });
});

// ================================================================================================
// A verdict that could not OBSERVE a test is never proof of its fix.
//
// While a unit is in a `tests/quarantine.json` ledger the runner reclassifies its failure as
// QUARANTINED, never FAIL (`tools/test-runner-adapter/parts/01-load-cache.js:270`), so its identity can
// never appear in a verdict's `identities`; and a narrow run may not select the file at all. Its
// ABSENCE proves nothing. A `quarantine_fix` request must therefore not be closed this way while its
// unit is still ACTIVE in the root ledger at the proving tip.
//
// THE EM'S RULE: a `quarantine_fix` may close only after its entry is RELEASED AND a verdict that
// actually RAN the test PASSES. So the proving verdict's OWN tip decides it — the ledgers are read AT
// THAT REVISION (`fix-request.js#readActiveQuarantineEntriesAt`; discovery still goes through
// `quarantine-reconcile.js`/`lib-repo-layout.js#projectDirs`, never a hardcoded project dir), never
// from the working checkout, because the checkout answers a DIFFERENT question: an entry released since
// then, or quarantined since then, would flip the answer. `showFile` is the read seam the cases inject
// (a real `git show <rev>:<path>` in production); an unreadable revision is `known:false` and keeps the
// request OPEN (fail closed). Every other kind and every non-claiming close is unchanged.
// ================================================================================================
describe('a claiming close a verdict could not observe stays OPEN while a unit is quarantined', () => {
  const FIX = 'f'.repeat(40);     // the commit a claim says fixed the red
  const TIP_NEW = '2'.repeat(40); // a verifier tip that CONTAINS FIX
  const TIP_OLD = '1'.repeat(40); // the tip the request was raised on
  const LEDGER_REL = path.posix.join('tests', 'quarantine.json');

  // A scratch checkout: the landing root is `<repo>/.git/landing`, the shape `lib/landing/state.js#landingDir`
  // resolves (`<git common dir>/landing`), so the module derives `<repo>` back out of it and discovers the
  // checkout's OWN ledgers — the same checkout the fixer tick is handed as `repoRoot`.
  function world() {
    const repo = mkTmp('qfix-repo-');
    return { repo, root: path.join(repo, '.git', 'landing') };
  }

  // One `{event:'verify'}` metrics row, the shape `stats.readMetrics` hands back (see the proven-close block above).
  function writeVerifyRow(dir, row) {
    const file = path.join(dir, 'metrics', `${String(row.at).slice(0, 10)}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  }

  // The containment relation the cases own: the `[ancestor, descendant]` pairs that CONTAIN one another.
  function contains(pairs) {
    const set = new Set(pairs.map(([ancestor, descendant]) => `${ancestor} ${descendant}`));
    return (ancestor, descendant) => set.has(`${ancestor} ${descendant}`);
  }

  // The CHECKOUT's root ledger (`<repo>/tests/quarantine.json`) — written so discovery finds a ledger
  // (a missing one is `known:false`, case (d)). `showFile` below is what the module reads AT A REVISION.
  function writeLedger(repo, entries) {
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'quarantine.json'), ledgerText(entries));
  }
  function ledgerText(entries) {
    return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  }
  function ledgerEntry(file, test = 'a case') {
    return {
      file,
      test,
      evidence: 'tests/.deflake/known-flaky-20200102.json',
      owner: 'maintainer',
      created: '2026-11-15T00:00:00.000Z',
      expires: '2999-01-01T00:00:00.000Z',
    };
  }
  // The `showFile` seam: the ROOT ledger's content AT A REVISION, whatever the checkout holds. `null` is
  // "no ledger at that revision"; the map is keyed by the repo-relative ledger path.
  function showFileFor(byRel) {
    return (revision, rel) => {
      assert.ok(revision, 'a revision is always named');
      const text = byRel[rel];
      return text === undefined ? null : text;
    };
  }

  // Raise a request at a KNOWN tip. `writeFixRequest` refuses nothing for a `quarantine_fix`.
  function raised(root, { kind = 'quarantine_fix', file = 'tests/quarantined.test.js' } = {}) {
    return fixRequest.writeFixRequest(root, { kind, units: [unit(file)], verifierTip: TIP_OLD });
  }

  // One verdict whose tip contains the claimed fix and which lists NONE of the request's identities —
  // true by construction for a quarantined unit, which is the whole defect.
  function writeVerdict(root, verdict, identities = []) {
    writeVerifyRow(root, { event: 'verify', at: '2026-11-22T21:28:56.000Z', target: 'main', tip: TIP_NEW, verdict, identities });
  }

  function closeArgs(extra = {}) {
    return { reason: 'fixed', by: 'red-fixer', at: '2026-11-22T21:29:22.000Z', fixCommit: FIX, isAncestor: contains([[FIX, TIP_NEW]]), ...extra };
  }

  test('a quarantine_fix whose unit is ACTIVE at the proving tip is CLAIMED, not closed', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');

    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      showFile: showFileFor({ [LEDGER_REL]: ledgerText([ledgerEntry('tests/quarantined.test.js')]) }),
    }));
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'claimed', 'the claim is not a close while the unit is still quarantined');
    assert.strictEqual(result.state, 'claimed');
    assert.strictEqual(result.closed, undefined, 'nothing is written');
    const record = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.strictEqual(record.closed, undefined, 'the request stays OPEN on disk');
    assert.strictEqual(record.resolvedByVerdictTip, undefined, 'no proof is back-referenced');
  });

  test('the same request with its ledger entry GONE at the tip is closed with provenBy', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');

    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      showFile: showFileFor({ [LEDGER_REL]: ledgerText([ledgerEntry('tests/other.test.js')]) }),
    }));
    assert.strictEqual(result.code, 'closed');
    assert.deepStrictEqual(result.closed.provenBy, {
      tip: TIP_NEW, at: '2026-11-22T21:28:56.000Z', verdict: 'PASS',
    });
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).resolvedByVerdictTip, TIP_NEW);
  });

  test('a main_red request in the SAME position is still closed with provenBy', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root, { kind: 'main_red', file: 'tests/red.test.js' });
    writeVerdict(root, 'FAIL');

    // No `showFile` at all: a non-quarantine kind never reads a ledger, so the verdict alone proves it —
    // exactly the behaviour before this rule, byte for byte.
    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({ by: 'land' }));
    assert.strictEqual(result.code, 'closed', 'every non-quarantine kind keeps closing on the verdict');
    assert.strictEqual(result.closed.provenBy.tip, TIP_NEW);
  });

  test('an UNREADABLE revision keeps the request OPEN (fail closed)', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');
    // Discovery finds the ledger, but the revision read answers nothing for it (`git show` non-zero): an
    // entry cannot be called released on a read that did not happen.
    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      reason: 'already_green', by: 'land', showFile: () => null,
    }));
    assert.strictEqual(result.state, 'claimed', 'a ledger that cannot be read proves nothing');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });

  test('a caller with NO at-revision reader stays CLAIMED (the reader is injected)', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');
    // The shape of a caller that has no git runner to hand over (`fix-request.js` owns no launch of its
    // own, on purpose — `bin/main-thread-lint.js` ledgers each launch site individually). Fail closed: the
    // request stays OPEN awaiting a verdict, never closes.
    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs());
    assert.strictEqual(result.state, 'claimed');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });

  test('the tip\'s ledger decides, not the checkout — released since, still quarantined then, stays CLAIMED', async () => {
    const { repo, root } = world();
    // The CHECKOUT names NO entry (it was released later); at the proving tip the entry was still ACTIVE.
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');

    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      showFile: showFileFor({ [LEDGER_REL]: ledgerText([ledgerEntry('tests/quarantined.test.js')]) }),
    }));
    assert.strictEqual(result.state, 'claimed', 'a verdict whose tip still quarantined the unit skipped it, so it proves nothing');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });

  test('a PASS verdict at a POST-RELEASE tip closes', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'PASS');

    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      showFile: showFileFor({ [LEDGER_REL]: ledgerText([]) }),
    }));
    assert.strictEqual(result.code, 'closed');
    assert.strictEqual(result.closed.provenBy.verdict, 'PASS');
  });

  test('a FAIL verdict at a POST-RELEASE tip stays CLAIMED', async () => {
    const { repo, root } = world();
    writeLedger(repo, []);
    const written = raised(root);
    writeVerdict(root, 'FAIL');

    const result = await fixRequest.closeFixRequest(root, written.id, closeArgs({
      showFile: showFileFor({ [LEDGER_REL]: ledgerText([]) }),
    }));
    assert.strictEqual(result.state, 'claimed', 'a FAIL observed a red — only a run that PASSED proves the fix');
    assert.strictEqual(JSON.parse(fs.readFileSync(written.path, 'utf8')).closed, undefined);
  });
});

// ================================================================================================
// Red-fixer 0000000000000000: the at-revision reader also reads the PER-DESTINATION ledgers
// (the destination quarantine ledger), mapping each row back to its TOOLS file through the
// reconcile's own locator, and names every destination ledger it read — so the fixer tick can tell
// "absent from a ledger it read" (released) from "never looked" (the overdue close/reopen loop).
// ================================================================================================
describe('readActiveQuarantineEntriesAt — per-destination ledgers', () => {
  const DEST_REL = 'tools/export/quarantine/oss/quarantine.json';
  const REV = '3'.repeat(40);
  const TOOLS_FILE = 'proj/tests/x.test.js';
  const DEST_FILE = 'dest-pkgs/proj/tests/x.test.js';
  function setup() {
    const repo = mkTmp('qfix-dest-');
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    return { repo, root: path.join(repo, '.git', 'landing') };
  }
  const ledgerText = (entries) => `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  const entry = (file) => ({
    file, test: '(file)', evidence: 'introduced; candidate abc', owner: 'export',
    created: '2026-11-23', expires: '2999-01-01',
  });
  const discover = async () => [{
    dest: 'oss', ledgerRel: DEST_REL, locator: (p) => (p === DEST_FILE ? TOOLS_FILE : null),
  }];

  test('a destination row is ACTIVE under its tools file, and the ledger is named as read', async () => {
    const { repo, root } = setup();
    const byRel = { 'tests/quarantine.json': ledgerText([]), [DEST_REL]: ledgerText([entry(DEST_FILE), entry('dest-pkgs/proj/tests/unmapped.test.js')]) };
    const read = await fixRequest.readActiveQuarantineEntriesAt(root, REV, {
      repoRoot: repo, showFile: async (rev, rel) => (byRel[rel] === undefined ? null : byRel[rel]), discoverDestinations: discover,
    });
    assert.strictEqual(read.known, true);
    assert.deepStrictEqual(read.active, [{ repoFile: TOOLS_FILE, test: '(file)' }], 'an unmapped row names no tools unit');
    assert.deepStrictEqual(read.destLedgers, [DEST_REL]);
  });

  test('a destination ledger absent at the revision is READ (no rows); an unreadable one is not', async () => {
    const { repo, root } = setup();
    const absent = await fixRequest.readActiveQuarantineEntriesAt(root, REV, {
      repoRoot: repo, showFile: async (rev, rel) => (rel === 'tests/quarantine.json' ? ledgerText([]) : null), discoverDestinations: discover,
    });
    assert.deepStrictEqual([absent.known, absent.active, absent.destLedgers], [true, [], [DEST_REL]]);
    const broken = await fixRequest.readActiveQuarantineEntriesAt(root, REV, {
      repoRoot: repo,
      showFile: async (rev, rel) => (rel === 'tests/quarantine.json' ? ledgerText([]) : '{not json'),
      discoverDestinations: discover,
    });
    assert.deepStrictEqual([broken.known, broken.destLedgers], [true, []],
      'an unreadable destination ledger keeps the tools answer and covers nothing');
  });
});

// ================================================================================================
// An `export dest quarantine
// <dest>` request is released on its OWN destination ledger — the overdue rule, extended to the one request
// shape the tick's tools-only fence probe can never pass (its row lives in the DESTINATION's ledger).
// PURE: the predicate is decided from the record, the caller's read, and V's committer instant alone; the
// "no unit is active at V" precondition is the caller's (`closeReleasedQuarantineRequests`).
// ================================================================================================
describe('destQuarantineReleasedFromReadLedger', () => {
  const OSS = 'tools/export/quarantine/oss/quarantine.json';
  const CREATED = '2026-11-25T00:00:00.000Z';
  const AFTER = Date.parse('2026-11-25T01:00:00.000Z');
  const read = (destLedgers = [OSS]) => ({ known: true, active: [], destLedgers });
  const request = (extra = {}) => ({
    id: 'a'.repeat(16), kind: 'quarantine_fix', reason: 'oss-sync dest quarantine oss', createdAt: CREATED, ...extra,
  });
  const released = (req, r, committedMs) => fixRequest.destQuarantineReleasedFromReadLedger(req, r, committedMs);

  test('destination: covered + absent at V + V committed after createdAt ⇒ released', () => {
    assert.strictEqual(released(request(), read(), AFTER), true);
  });

  test('the pre-rename reason prefix (`oss-sync dest quarantine <dest>`) still names its destination', () => {
    // A row written before the rename carries the old spelling; the READ accepts it and resolves the
    // SAME (current-spelling) destination ledger, so an old row is still release-closed.
    assert.strictEqual(released(request({ reason: 'oss-sync dest quarantine oss' }), read(), AFTER), true,
      'the pre-rename spelling is accepted');
  });

  test('only the request\'s OWN destination ledger releases it — a covered tools ledger is not enough', () => {
    assert.strictEqual(released(request(), read(['tests/quarantine.json']), AFTER), false, 'the tools ledgers are never this shape\'s proof');
    assert.strictEqual(released(request(), read([]), AFTER), false, 'a read that covered nothing proves nothing');
    assert.strictEqual(released(request(), read(['tools/export/quarantine/personal/quarantine.json']), AFTER), false,
      'another destination\'s ledger is not this request\'s');
  });

  test('destination: V at or before createdAt proves nothing — the request is written before its quarantine lands', () => {
    assert.strictEqual(released(request(), read(), Date.parse(CREATED)), false);
    assert.strictEqual(released(request(), read(), Date.parse(CREATED) - 1), false);
  });

  test('a destination request: an unreadable clock, read or instant never releases (fail closed)', () => {
    assert.strictEqual(released(request(), read(), Number.NaN), false);
    assert.strictEqual(released(request(), read(), undefined), false);
    assert.strictEqual(released(request(), null, AFTER), false);
    assert.strictEqual(released(request({ createdAt: 'torn' }), read(), AFTER), false);
    assert.strictEqual(released(request({ reason: 'oss-sync dest quarantine ' }), read(), AFTER), false, 'a reason naming no destination');
  });

  test('no other reason shape, and never a request with a verifierTip (the tip probe owns those)', () => {
    assert.strictEqual(released(request({ reason: 'overdue' }), read(), AFTER), false);
    assert.strictEqual(released(request({ reason: 'quarantine_ledger' }), read(), AFTER), false);
    assert.strictEqual(released(request({ verifierTip: 'e'.repeat(40) }), read(), AFTER), false);
  });
});

// ================================================================================================
// The overdue release-close is gated on V post-dating the request, exactly the destination rule's
// createdAt condition. Without that gate a freshly quarantined entry — on MAIN but not yet in V
// (`refs/landing/validated/main` is older than the quarantine merge) — would be released by "absent at V"
// on every pass while the reconciler (reading main's ledger) rewrote it: a close/reopen loop.
// PURE: record + read + V's committer instant.
// ================================================================================================
describe('overdueReleasedFromReadLedger', () => {
  const OSS = 'tools/export/quarantine/oss/quarantine.json';
  const CREATED = '2026-11-25T21:12:10.000Z';
  const AFTER = Date.parse('2026-11-25T21:13:00.000Z');
  const read = (destLedgers = [OSS]) => ({ known: true, active: [], destLedgers });
  const request = (extra = {}) => ({
    id: 'b'.repeat(16), kind: 'quarantine_fix', reason: 'overdue', createdAt: CREATED,
    evidence: { source: 'quarantine-overdue', ledger: OSS }, ...extra,
  });
  const released = (req, r, committedMs) => fixRequest.overdueReleasedFromReadLedger(req, r, committedMs);

  test('overdue: covered + absent at V + V committed after createdAt ⇒ released', () => {
    assert.strictEqual(released(request(), read(), AFTER), true);
  });

  test('overdue: V at or before createdAt proves nothing — the pre-landing window', () => {
    assert.strictEqual(released(request(), read(), Date.parse(CREATED)), false, 'V committed AT createdAt is not after it');
    assert.strictEqual(released(request(), read(), Date.parse(CREATED) - 1), false);
  });

  test('an overdue request: an unreadable clock, read or instant never releases (fail closed)', () => {
    assert.strictEqual(released(request(), read(), Number.NaN), false);
    assert.strictEqual(released(request(), read(), undefined), false);
    assert.strictEqual(released(request(), read(), null), false, 'a null instant is not "after" (Number(null) === 0)');
    assert.strictEqual(released(request({ createdAt: 'torn' }), read(), AFTER), false);
    assert.strictEqual(released(request(), null, AFTER), false);
    assert.strictEqual(released(request(), read(['tests/quarantine.json']), AFTER), false, 'a tools ledger is never this shape\'s proof');
  });

  test('overdue: no other reason shape', () => {
    assert.strictEqual(released(request({ reason: 'quarantine_ledger' }), read(), AFTER), false);
    assert.strictEqual(released(request({ reason: 'oss-sync dest quarantine oss' }), read(), AFTER), false);
  });
});
