'use strict';
// `lib/landing/fix-landed.js` — the pass that notices a
// fix already on the verifier's validated tip and either closes the request (`code_red`, via the one
// proven-close rule) or marks it `fixLanded` (every other kind). Unit test: the git read and the record
// write are both injected/faked, so nothing here spawns git or touches a real landing root.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { markLandedFixes, newestCommitByName } = require('../lib/landing/fix-landed');
const fixRequest = require('../lib/landing/fix-request');

const roots = [];
function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-landed-'));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

// --- fixtures ------------------------------------------------------------------------------------

// A synthetic 16-hex request id. NEVER a real one: `tools/audit/check-public-session-ids.js` refuses a
// real session-derived token in a public-bound file (`lib/`, `tests/`).
const ID_A = '0123456789abcdef';
const ID_B = 'fedcba9876543210';
const SHA_NEW = 'b'.repeat(40);
const SHA_OLD = 'a'.repeat(40);

// The exact stream `git log --format=%H%x1f%s%x1f%b%x1e` prints: one record per commit, fields separated
// by `\x1f`, records by `\x1e`, each followed by git's own newline, NEWEST first.
function commitLog(commits) {
  return `${commits.map((c) => `${c.sha}\x1f${c.subject || ''}\x1f${c.body || ''}\x1e`).join('\n')}\n`;
}

function writeRequest(root, record) {
  const file = fixRequest.fixRequestFile(root, record.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

function readRequest(root, id) {
  return JSON.parse(fs.readFileSync(fixRequest.fixRequestFile(root, id), 'utf8'));
}

function request(over = {}) {
  return { contract: 1, kind: 'quarantine_fix', id: ID_A, units: [], createdAt: '2026-11-01T00:00:00.000Z', ...over };
}

// A `runGit` fake that records its calls and returns a fixed log body.
function gitReturning(body) {
  const calls = [];
  const runGit = async (args, options) => { calls.push({ args, options }); return body; };
  return { runGit, calls };
}

// A `closeFixRequest` fake that records its calls and answers with a fixed result.
function closingWith(result) {
  const calls = [];
  const closeFixRequest = async (root, id, opts) => { calls.push({ root, id, opts }); return result; };
  return { closeFixRequest, calls };
}

// --- tests ---------------------------------------------------------------------------------------

describe('markLandedFixes — no fence, no proof', () => {
  test('an empty validatedTip does nothing and never reads git', async () => {
    const root = tmpRoot();
    writeRequest(root, request());
    const { runGit, calls } = gitReturning('');
    const closed = closingWith({ ok: true, code: 'closed' });
    const result = await markLandedFixes(root, [request()], {
      repoRoot: root, runGit, validatedTip: '', closeFixRequest: closed.closeFixRequest,
    });
    assert.deepStrictEqual(result, { closed: [], marked: [] });
    assert.strictEqual(calls.length, 0, 'no git read without a validated tip');
    assert.strictEqual(closed.calls.length, 0);
    assert.strictEqual(readRequest(root, ID_A).fixLanded, undefined, 'nothing written');
  });
});

describe('markLandedFixes — quarantine_fix gets fixLanded', () => {
  test('writes fixLanded to disk, exposes it in memory, and reads git once with the right shape', async () => {
    const root = tmpRoot();
    writeRequest(root, request());
    const { runGit, calls } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `test(memory): claim-loop (red-fixer ${ID_A})` },
    ]));
    const closed = closingWith({ ok: true, code: 'closed' });
    const live = request();
    const result = await markLandedFixes(root, [live], {
      repoRoot: '/repo', runGit, validatedTip: SHA_NEW, nowMs: () => Date.parse('2026-11-25T12:00:00.000Z'),
      closeFixRequest: closed.closeFixRequest,
    });

    assert.deepStrictEqual(result, { closed: [], marked: [ID_A] });
    assert.strictEqual(closed.calls.length, 0, 'a quarantine_fix is never closed here');

    // ONE git call, through runGit, in the injected cwd.
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].args, ['log', '--format=%H%x1f%s%x1f%b%x1e', '-n', '2000', SHA_NEW]);
    assert.deepStrictEqual(calls[0].options, { cwd: '/repo' });

    const stored = readRequest(root, ID_A).fixLanded;
    assert.strictEqual(stored.commit, SHA_NEW);
    assert.strictEqual(stored.detectedAt, '2026-11-25T12:00:00.000Z');
    assert.strictEqual(stored.at, stored.detectedAt);
    assert.deepStrictEqual(live.fixLanded, stored, 'the in-memory record carries the same stamp');
  });

  test('a second call with the same commit writes nothing new', async () => {
    const root = tmpRoot();
    writeRequest(root, request());
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `fix (red-fixer ${ID_A})` },
    ]));
    const live = request();
    const opts = { repoRoot: root, runGit, validatedTip: SHA_NEW, nowMs: () => Date.parse('2026-11-25T12:00:00.000Z') };
    const first = await markLandedFixes(root, [live], opts);
    assert.deepStrictEqual(first.marked, [ID_A]);
    const onDisk = readRequest(root, ID_A).fixLanded;

    const second = await markLandedFixes(root, [request()], opts);
    assert.deepStrictEqual(second, { closed: [], marked: [] }, 'already stamped with this commit');
    assert.deepStrictEqual(readRequest(root, ID_A).fixLanded, onDisk);
  });

  test('a stamp for a DIFFERENT commit is rewritten', async () => {
    const root = tmpRoot();
    writeRequest(root, request({ fixLanded: { commit: SHA_OLD, at: '2026-01-01T00:00:00.000Z', detectedAt: '2026-01-01T00:00:00.000Z' } }));
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `fix (red-fixer ${ID_A})` },
    ]));
    const result = await markLandedFixes(root, [request()], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, nowMs: () => Date.parse('2026-11-25T12:00:00.000Z'),
    });
    assert.deepStrictEqual(result.marked, [ID_A]);
    assert.strictEqual(readRequest(root, ID_A).fixLanded.commit, SHA_NEW);
  });
});

describe('markLandedFixes — code_red closes through closeFixRequest', () => {
  test('calls close with reason fixed / by fix-landed / the fix commit', async () => {
    const root = tmpRoot();
    const record = request({ kind: 'code_red' });
    writeRequest(root, record);
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `stop the line (red-fixer ${ID_A})` },
    ]));
    const closed = closingWith({ ok: true, code: 'closed', id: ID_A });
    const result = await markLandedFixes(root, [record], {
      repoRoot: '/repo', runGit, validatedTip: SHA_NEW, closeFixRequest: closed.closeFixRequest,
    });
    assert.deepStrictEqual(result, { closed: [ID_A], marked: [] });
    assert.strictEqual(closed.calls.length, 1);
    assert.strictEqual(closed.calls[0].root, root);
    assert.strictEqual(closed.calls[0].id, ID_A);
    assert.strictEqual(closed.calls[0].opts.reason, 'fixed');
    assert.strictEqual(closed.calls[0].opts.by, 'fix-landed');
    assert.strictEqual(closed.calls[0].opts.fixCommit, SHA_NEW);
    assert.strictEqual(record.closed, true, 'a proven close marks the in-memory record closed for the rest of the pass');
  });

  test('a claimed (unproven) close leaves the in-memory record OPEN', async () => {
    const root = tmpRoot();
    const record = request({ kind: 'code_red' });
    writeRequest(root, record);
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `stop the line (red-fixer ${ID_A})` },
    ]));
    const closed = closingWith({ ok: true, code: 'claimed', state: 'claimed' });
    await markLandedFixes(root, [record], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, closeFixRequest: closed.closeFixRequest,
    });
    assert.strictEqual(record.closed, undefined, 'only a PROVEN close marks the record closed in memory');
  });

  test('a claimed (unproven) close is not reported as closed and writes nothing', async () => {
    const root = tmpRoot();
    writeRequest(root, request({ kind: 'code_red' }));
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `stop the line (red-fixer ${ID_A})` },
    ]));
    const closed = closingWith({ ok: true, code: 'claimed', state: 'claimed' });
    const result = await markLandedFixes(root, [request({ kind: 'code_red' })], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, closeFixRequest: closed.closeFixRequest,
    });
    assert.deepStrictEqual(result, { closed: [], marked: [] });
    assert.strictEqual(readRequest(root, ID_A).closed, undefined);
  });
});

describe('markLandedFixes — what is skipped', () => {
  test('a CLOSED request is skipped even when its id is on the tip', async () => {
    const root = tmpRoot();
    const closedRecord = request({ kind: 'code_red', closed: { reason: 'fixed', by: 'land', at: '2026-11-02T00:00:00.000Z' } });
    writeRequest(root, closedRecord);
    const { runGit } = gitReturning(commitLog([{ sha: SHA_NEW, subject: `fix (red-fixer ${ID_A})` }]));
    const closed = closingWith({ ok: true, code: 'closed' });
    const result = await markLandedFixes(root, [closedRecord], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, closeFixRequest: closed.closeFixRequest,
    });
    assert.deepStrictEqual(result, { closed: [], marked: [] });
    assert.strictEqual(closed.calls.length, 0);
    assert.strictEqual(readRequest(root, ID_A).fixLanded, undefined);
  });

  test('an id the log never mentions is untouched', async () => {
    const root = tmpRoot();
    writeRequest(root, request({ id: ID_B }));
    const { runGit } = gitReturning(commitLog([{ sha: SHA_NEW, subject: `fix (red-fixer ${ID_A})` }]));
    const result = await markLandedFixes(root, [request({ id: ID_B })], {
      repoRoot: root, runGit, validatedTip: SHA_NEW,
    });
    assert.deepStrictEqual(result, { closed: [], marked: [] });
    assert.strictEqual(readRequest(root, ID_B).fixLanded, undefined);
  });
});

describe('markLandedFixes — failures are reported, never thrown', () => {
  test('runGit throwing returns empty arrays without throwing', async () => {
    const root = tmpRoot();
    writeRequest(root, request());
    const warnings = [];
    const runGit = async () => { throw new Error('boom'); };
    const result = await markLandedFixes(root, [request()], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, logger: { warn: (line) => warnings.push(line) },
    });
    assert.deepStrictEqual(result, { closed: [], marked: [] });
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /no landed fixes detected/);
  });

  test('a throwing per-request step does not stop the pass', async () => {
    const root = tmpRoot();
    writeRequest(root, request({ id: ID_A }));
    writeRequest(root, request({ id: ID_B }));
    const { runGit } = gitReturning(commitLog([
      { sha: SHA_NEW, subject: `a (red-fixer ${ID_A}) b (red-fixer ${ID_B})` },
    ]));
    const warnings = [];
    const closeFixRequest = async () => { throw new Error('nope'); };
    const result = await markLandedFixes(root, [request({ id: ID_A, kind: 'code_red' }), request({ id: ID_B })], {
      repoRoot: root, runGit, validatedTip: SHA_NEW, closeFixRequest,
      logger: { warn: (line) => warnings.push(line) },
    });
    // ID_A threw (REPORTed); ID_B still got its stamp.
    assert.deepStrictEqual(result, { closed: [], marked: [ID_B] });
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], new RegExp(ID_A));
    assert.strictEqual(readRequest(root, ID_B).fixLanded.commit, SHA_NEW);
  });
});

describe('newestCommitByName — the commit-message parse', () => {
  test('reads the id from the SUBJECT and the BODY alike', () => {
    const map = newestCommitByName(commitLog([
      { sha: SHA_NEW, subject: `subject names (red-fixer ${ID_A})`, body: `body names (red-fixer ${ID_B})` },
    ]));
    assert.strictEqual(map.get(ID_A), SHA_NEW);
    assert.strictEqual(map.get(ID_B), SHA_NEW);
  });

  test('the NEWEST commit naming an id wins', () => {
    const map = newestCommitByName(commitLog([
      { sha: SHA_NEW, subject: `newest names (red-fixer ${ID_A})` },
      { sha: SHA_OLD, subject: `older names (red-fixer ${ID_A})` },
    ]));
    assert.strictEqual(map.get(ID_A), SHA_NEW);
  });

  test('a 15- or 17-hex run is not an id, and a bare prefix does not match', () => {
    const map = newestCommitByName(commitLog([
      { sha: SHA_NEW, subject: 'red-fixer 0123456789abcde short' },        // 15 hex
      { sha: SHA_NEW, subject: 'red-fixer 0123456789abcdef0 long' },       // 17 hex
      { sha: SHA_NEW, subject: 'xred-fixer 0123456789abcdef embedded' },   // not word-bounded on the left
    ]));
    assert.strictEqual(map.size, 0);
  });
});
