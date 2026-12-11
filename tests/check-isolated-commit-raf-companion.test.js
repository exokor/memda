'use strict';

// rAF site baseline removal companion.
// raf-site-lint refuses a stale row AND an unlisted site, so deleting a listed site was red in both
// commit orders until a removal-only baseline diff could ride with the code that deleted the site.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');
const { checkIsolatedCommit, isCompanionRatchet, ratchetCompanionScope } = require('../tools/check-isolated-commit');
const { RAF_SITE_BASELINE } = require('../tools/check-isolated-commit');
const { GOLDEN_FILES } = require('../tools/check-isolated-commit');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binScript } = require('../packages/shared/repo-root.js');
// The baseline's own project, never a spelled-out project path (layout-literal-lint).
const RAF_PROJECT = RAF_SITE_BASELINE.split('/')[0];

// --- rAF site baseline removal companion ---
// raf-site-lint refuses a stale row AND an unlisted site, so deleting a listed site is red in both
// orders unless a removal-only baseline diff rides with the code that deleted the site.
function rafRow(fn, file = `${RAF_PROJECT}/public/index.html`) {
  return { file, fn, ordinal: 1, reason: 'G', note: fn + ' gesture' };
}
function rafDoc(rows) {
  return JSON.stringify({ version: 1, primitiveFile: `${RAF_PROJECT}/public/js/core/frame-slot.js`, sites: rows }, null, 2);
}
function rafOptions(stagedRows, headRows) {
  return { readStaged: () => rafDoc(stagedRows), readParent: () => rafDoc(headRows) };
}
const RAF_HEAD = [rafRow('a'), rafRow('qpDragStart'), rafRow('z')];

test('raf companion: a removal-only baseline diff rides with code in the removed row\'s project', () => {
  const files = [RAF_SITE_BASELINE, `${RAF_PROJECT}/public/index.html`, `${RAF_PROJECT}/tests/rendering/scenarios/q.spec.js`];
  const options = rafOptions([rafRow('a'), rafRow('z')], RAF_HEAD);
  assert.equal(isCompanionRatchet(RAF_SITE_BASELINE, files, options), true);
  const result = checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.offenders, []);
});

test('raf companion: a file outside the removed row\'s project is refused, naming it', () => {
  const files = [RAF_SITE_BASELINE, `${RAF_PROJECT}/public/index.html`, 'tools/test-gate.sh'];
  const options = rafOptions([rafRow('a'), rafRow('z')], RAF_HEAD);
  assert.equal(isCompanionRatchet(RAF_SITE_BASELINE, files, options), false);
  const result = checkIsolatedCommit(files, options);
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders, ['tools/test-gate.sh']);
});

test('raf companion: an added, edited or reordered row, a header change or no change admits nothing', () => {
  const code = `${RAF_PROJECT}/public/index.html`;
  const files = [RAF_SITE_BASELINE, code];
  const cases = {
    added: rafOptions([...RAF_HEAD, rafRow('new')], RAF_HEAD),
    edited: rafOptions([rafRow('a'), { ...rafRow('z'), note: 'changed' }], RAF_HEAD),
    reordered: rafOptions([rafRow('z'), rafRow('a')], RAF_HEAD),
    unchanged: rafOptions(RAF_HEAD, RAF_HEAD),
    header: { readStaged: () => JSON.stringify({ version: 2, primitiveFile: 'x', sites: [rafRow('a')] }), readParent: () => rafDoc(RAF_HEAD) },
    unparsable: { readStaged: () => '{', readParent: () => rafDoc(RAF_HEAD) },
  };
  for (const [name, options] of Object.entries(cases)) {
    assert.equal(ratchetCompanionScope(RAF_SITE_BASELINE, files, options), null, name);
    const result = checkIsolatedCommit(files, options);
    assert.equal(result.ok, false, `${name}: ${result.reason}`);
    assert.deepEqual(result.offenders, [code], name);
  }
});

test('raf companion: a baseline-only removal commit stays green on its own', () => {
  const result = checkIsolatedCommit([RAF_SITE_BASELINE], rafOptions([rafRow('a')], RAF_HEAD));
  assert.equal(result.ok, true, result.reason);
});

// --- hash-pin retarget companion rule (program memory; precedes the precision-80 work) ---
//
// A lint baseline may PIN the sha256 of another file's bytes at a top-level key, and a companion test
// asserts the two match. The isolation rule forces `lint/*baseline*.json` commits to be isolated, so editing the
// pinned file has no green commit order: the ledger alone mismatches the old bytes, the file plus its
// code alone mismatches the old pin (both observed from the pre-commit hook). tools/check-isolated-hash-pin.js
// admits the narrow ledger diff that ONLY retargets declared `hash_pins` -- proved end to end here
// against throwaway git repos through the real hook, exactly like the split-move fixtures. The
// fixtures spell made-up ledgers/projects, never the rule's own paths (the rule names no path at all).

const CLI = binScript('check-isolated-commit.js', __dirname);

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}
function write(root, rel, text) {
  const absolute = path.join(root, rel);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}
function json(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
// No --files and no CTM_TEST_GATE_STAGED_FILES: the cases below need the REAL index (staged file list
// plus Git's own delete/rename data), the one path tools/check-isolated-commit.js#stagedRelocations runs on.
function runHook(root) {
  return spawnSync(process.execPath, [CLI], {
    cwd: root,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), CTM_TEST_GATE_MERGE_COMMIT: '0' },
  });
}

const LEDGER = 'app/lint/thing-baseline.json';
const FIXTURE = 'app/fixtures/blob.json';
const CODE = 'app/src/code.js';
const HEAD_FIXTURE = '{"turns":[{"id":"t1"}]}\n';
const NEXT_FIXTURE = '{"turns":[{"id":"t1"},{"id":"t2"}]}\n';
const HEAD_PIN = sha256(HEAD_FIXTURE);
const NEXT_PIN = sha256(NEXT_FIXTURE);

function headDoc(fixture = FIXTURE) {
  return {
    _comment: 'floors for the synthetic corpus',
    floors: { M1: 90, M2: 88.5 },
    corpus_sha256: HEAD_PIN,
    hash_pins: { corpus_sha256: fixture },
    'reason-2026-01-01-thing': 'the landing floors',
  };
}
function stagedDoc(fixture = FIXTURE, overrides = {}) {
  return {
    ...headDoc(fixture),
    corpus_sha256: NEXT_PIN,
    'reason-2026-02-02-refresh': 'the fixture bytes moved',
    ...overrides,
  };
}

// Build a throwaway repo whose HEAD holds `headDoc` and whose index stages `stagedDoc` plus a code
// change and (by default) the fixture's new bytes, then run the real pre-commit hook over it.
function hashPinRepo(options = {}) {
  const {
    ledgerPath = LEDGER, fixturePath = FIXTURE, codePath = CODE,
    head = headDoc(fixturePath), staged = stagedDoc(fixturePath),
    stageFixture = true, stageCode = true, deleteFixture = false, newLedger = false,
  } = options;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-pin-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.test']);
  git(root, ['config', 'user.name', 'Fixture User']);
  write(root, fixturePath, HEAD_FIXTURE);
  if (!newLedger) write(root, ledgerPath, json(head));
  write(root, codePath, 'module.exports = 1;\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'seed']);
  write(root, ledgerPath, json(staged));
  if (stageCode) write(root, codePath, 'module.exports = 2;\n');
  if (deleteFixture) git(root, ['rm', '-q', fixturePath]);
  else if (stageFixture) write(root, fixturePath, NEXT_FIXTURE);
  git(root, ['add', '-A']);
  return { root, result: runHook(root) };
}

test('hash-pin companion: a retarget-only ledger rides with the pinned fixture and code', (t) => {
  const { root, result } = hashPinRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /no sensitive files staged|isolated commit/i);
});

test('hash-pin companion: a new pin that does not match the staged fixture bytes refuses', (t) => {
  const { root, result } = hashPinRepo({ staged: stagedDoc(FIXTURE, { corpus_sha256: sha256('something else\n') }) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /G-6/);
});

test('hash-pin companion: every non-retarget edit refuses when co-staged with code', async (t) => {
  const cases = {
    'a floor value changed up': () => ({ staged: stagedDoc(FIXTURE, { floors: { M1: 91, M2: 88.5 } }) }),
    'a floor value changed down': () => ({ staged: stagedDoc(FIXTURE, { floors: { M1: 89, M2: 88.5 } }) }),
    'a top-level key removed': () => { const staged = stagedDoc(); delete staged['reason-2026-01-01-thing']; return { staged }; },
    'a non-reason key added': () => ({ staged: stagedDoc(FIXTURE, { extra_key: 1 }) }),
    'the pinned fixture is not staged': () => ({ stageFixture: false }),
    'the pinned fixture is staged as a deletion': () => ({ deleteFixture: true }),
    'hash_pins edited in the same diff': () => ({ staged: stagedDoc(FIXTURE, { hash_pins: { corpus_sha256: 'app/fixtures/other.json' } }) }),
    'hash_pins added in the same diff (HEAD declares none)': () => { const head = headDoc(); delete head.hash_pins; return { head }; },
    'no new reason-* row is added': () => { const staged = stagedDoc(); delete staged['reason-2026-02-02-refresh']; return { staged }; },
    'the ledger is brand new (absent at HEAD)': () => ({ newLedger: true }),
  };
  for (const [name, build] of Object.entries(cases)) {
    await t.test(name, (sub) => {
      const { root, result } = hashPinRepo(build());
      sub.after(() => fs.rmSync(root, { recursive: true, force: true }));
      assert.equal(result.status, 1, `${name}: expected refusal\n${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /G-6/, name);
    });
  }
});

test('hash-pin companion: the rule is name- and path-agnostic (two made-up ledgers)', (t) => {
  const specs = [
    { ledgerPath: 'app/lint/thing-baseline.json', fixturePath: 'app/fixtures/blob.json', codePath: 'app/src/code.js' },
    { ledgerPath: 'svc/lint/other-baseline.json', fixturePath: 'svc/data/blob.json', codePath: 'svc/src/code.js' },
  ];
  for (const spec of specs) {
    const { root, result } = hashPinRepo({
      ...spec,
      head: headDoc(spec.fixturePath),
      staged: stagedDoc(spec.fixturePath),
    });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.equal(result.status, 0, `${spec.ledgerPath}: ${result.stdout}${result.stderr}`);
  }
});

test('hash-pin companion: quarantine.json and a golden carrying hash_pins still refuse with code', (t) => {
  const goldenPath = [...GOLDEN_FILES][0];
  for (const ledgerPath of [`${RAF_PROJECT}/quarantine.json`, goldenPath]) {
    const { root, result } = hashPinRepo({ ledgerPath });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.equal(result.status, 1, `${ledgerPath} must still refuse\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /G-6/, ledgerPath);
  }
});

test('hash-pin companion: a solo ledger commit stays green (unchanged path)', (t) => {
  const { root, result } = hashPinRepo({ stageFixture: false, stageCode: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});
