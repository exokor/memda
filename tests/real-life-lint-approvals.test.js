'use strict';
// @test-inputs: ../tools/real-life-lint/approvals.js ../tools/real-life-lint.js ../tools/person-name-lint.js ../packages/shared/real-life-approval-key.js ../tools/privacy/company-normalize.js ../lint/real-life-approvals.json

// Unit tier for the real-life approvals path -- the pure LINT CLIENT
// (tools/real-life-lint/approvals.js) and its WIRING into tools/real-life-lint.js. Both take an
// injectable `fetch` (and `git`); every git-subprocess case builds a throwaway repo under the OS temp
// dir. Every fixture uses visibly SYNTHETIC placeholders, and the fixture VALUE is read from the lint
// itself (a run-time "Given Surname" pair), so no test ever guesses a matched value.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const client = require('../tools/real-life-lint/approvals.js');
const key = require('../packages/shared/real-life-approval-key.js');
const synthetic = require('../packages/shared/test-synthetic.js');
const lint = require('../tools/real-life-lint.js');
const nameLint = require('../tools/person-name-lint.js');

const REPO = path.join(__dirname, '..');
const VALUE = synthetic.place(0); // 'Exampleville'

const tmpRoots = [];
after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function gitRepo(branch = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-life-approvals-'));
  tmpRoots.push(dir);
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git(['init', '-q', '-b', branch]);
  git(['config', 'user.email', 'person1@example.com']);
  git(['config', 'user.name', 'Person1 Example']);
  return { dir, git };
}

function writeApprovals(dir, doc) {
  fs.mkdirSync(path.join(dir, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lint', 'real-life-approvals.json'), JSON.stringify(doc, null, 2));
}

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeIo() {
  const state = { out: '', err: '' };
  return {
    write: (t) => { state.out += t; },
    error: (t) => { state.err += t; },
    get out() { return state.out; },
    get err() { return state.err; },
  };
}

/** Run the real-life lint IN PROCESS with an injected fetch (never a live port). */
async function lintRun(argv, deps = {}) {
  const io = makeIo();
  const code = await lint.run(argv, io, deps);
  return { code, out: io.out, err: io.err };
}

/** `n` "Given Surname" pairs built at run time from the shipped lists -- all fire, all distinct. */
function syntheticNamePairs(n) {
  const given = nameLint.loadWords(nameLint.GIVEN_NAMES_FILE);
  const surnames = nameLint.loadWords(nameLint.SURNAMES_FILE);
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  const out = [];
  for (const g of given) {
    for (const s of surnames) {
      if (nameLint.STOP_WORDS.has(g) || nameLint.STOP_WORDS.has(s)) continue;
      if (nameLint.pairFires(given, surnames, cap(g), cap(s))) {
        out.push([cap(g), cap(s)]);
        if (out.length >= n) return out;
      }
    }
  }
  throw new Error(`fewer than ${n} synthetic name pairs in the shipped lists`);
}

/** The value of the (single) `people` finding in `relPath`: read from the lint itself, never guessed. */
function peopleFindingValue(root, relPath) {
  const resources = lint.loadResources({}, root);
  const text = fs.readFileSync(path.join(root, relPath), 'utf8');
  const found = lint.detectGeneric(text, { relPath, scope: lint.scopeOf(relPath) || 'C', resources });
  const hit = found.find((f) => f.family === 'people');
  assert.ok(hit, `expected a people finding in ${relPath}`);
  return hit.value;
}

test('valueSha256Of: the client shares CTM\'s one implementation', () => {
  assert.equal(client.valueSha256Of, key.valueSha256Of);
  assert.match(client.valueSha256Of(VALUE), /^[0-9a-f]{64}$/);
  assert.equal(client.valueSha256Of(VALUE), key.valueSha256Of(VALUE));
});

test('loadApprovals: the repo file is the empty document, and an absent file reads the same', () => {
  const repoDoc = client.loadApprovals(REPO);
  assert.equal(repoDoc.version, 1);
  assert.ok(Array.isArray(repoDoc.approvals));
  const missing = client.loadApprovals(path.join(os.tmpdir(), 'no-such-approvals-repo'));
  assert.deepEqual(missing, { version: 1, approvals: [] });
});

test('loadApprovals: reads the document at a git ref', () => {
  const { dir, git } = gitRepo();
  writeApprovals(dir, { version: 1, approvals: [{ id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }] });
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'one']);
  const atHead = client.loadApprovals(dir, { ref: 'HEAD' });
  assert.equal(atHead.approvals.length, 1);
  assert.equal(atHead.approvals[0].id, 'rla_0000000000000001');
});

test('newEntriesSinceBase returns only entries absent at the base ref', () => {
  const { dir, git } = gitRepo();
  writeApprovals(dir, { version: 1, approvals: [{ id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }] });
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  git(['branch', 'base-ref']);
  writeApprovals(dir, {
    version: 1,
    approvals: [
      { id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'rla_0000000000000002', path: 'b.txt', family: 'place', valueSha256: 'b'.repeat(64), createdAt: '2026-01-02T00:00:00.000Z' },
    ],
  });
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'add a second']);
  const fresh = client.newEntriesSinceBase(dir, 'base-ref');
  assert.deepEqual(fresh.map((e) => e.id), ['rla_0000000000000002']);
});

test('verifyEntry is never "ok" on a 404, a mismatch, or an unreachable CTM', async () => {
  const entry = { id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64) };
  const notFound = await client.verifyEntry(entry, { fetch: async () => ({ status: 404, json: async () => ({ error: 'not_found' }) }) });
  assert.equal(notFound, 'not_found');
  const mismatch = await client.verifyEntry(entry, { fetch: async () => ({ status: 200, json: async () => ({ id: entry.id, path: 'other.txt', family: 'place', value_sha256: 'b'.repeat(64), revoked: false }) }) });
  assert.equal(mismatch, 'mismatch');
  const unreachable = await client.verifyEntry(entry, { fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } });
  assert.equal(unreachable, 'unreachable');
});

test('verifyEntry: a revoked approval is "revoked", a matching live one is "ok"', async () => {
  const entry = { id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64) };
  const revoked = await client.verifyEntry(entry, { fetch: async () => ({ status: 200, json: async () => ({ id: entry.id, path: entry.path, family: entry.family, value_sha256: entry.valueSha256, revoked: true }) }) });
  assert.equal(revoked, 'revoked');
  const ok = await client.verifyEntry(entry, { fetch: async () => ({ status: 200, json: async () => ({ id: entry.id, path: entry.path, family: entry.family, value_sha256: entry.valueSha256, revoked: false }) }) });
  assert.equal(ok, 'ok');
});

test('requestApproval sends the fingerprint, never the raw value, and reports the status and body', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, options };
    return { status: 201, json: async () => ({ id: 'rla_0000000000000001', basis: 'owner_words', basis_ref: null }) };
  };
  // The owner's words name the file (not the value), so any occurrence of the VALUE in the wire body
  // would be the module echoing it — which it must never do.
  const result = await client.requestApproval({ repoRoot: '/synthetic/repo', path: 'a.txt', family: 'place', value: VALUE, ownerWords: 'Approve a.txt' }, { ctmUrl: 'http://localhost:9', token: 'tk', fetch: fetchImpl });
  assert.equal(result.status, 201);
  assert.equal(result.body.basis, 'owner_words');
  const sent = JSON.parse(seen.options.body);
  assert.equal(sent.value_sha256, client.valueSha256Of(VALUE));
  assert.equal('value' in sent, false, 'the payload carries no raw `value` field');
  assert.equal(JSON.stringify(sent).includes(VALUE), false, 'the raw value must never be sent');
});

test('transport reads CTM_PORT and the bearer env in CTM\'s precedence', () => {
  assert.deepEqual(client.transport({ CTM_PORT: '4567', CTM_TOKEN: 'ctm', MEMDA_CTM_TOKEN: 'memda', CTM_API_TOKEN: 'api' }), { ctmUrl: 'http://localhost:4567', token: 'ctm' });
  assert.deepEqual(client.transport({ MEMDA_CTM_TOKEN: 'memda' }), { ctmUrl: 'http://localhost:3456', token: 'memda' });
  assert.deepEqual(client.transport({ CTM_API_TOKEN: 'api' }), { ctmUrl: 'http://localhost:3456', token: 'api' });
});

// ---------------------------------------------------------------------------------------------
// The approvals wiring in tools/real-life-lint.js.

const X_PATH = 'tests/fixtures/x.txt';

test('an honoured approval lets value A pass while a different value B in the same file fails', async () => {
  const { dir } = gitRepo();
  const [pairA, pairB] = syntheticNamePairs(2);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const valueA = peopleFindingValue(dir, X_PATH);
  const id = 'rla_00000000000000a1';
  writeApprovals(dir, {
    version: 1,
    approvals: [{ id, path: X_PATH, family: 'people', valueSha256: client.valueSha256Of(valueA), createdAt: '2026-01-01T00:00:00.000Z' }],
  });
  const fetchOk = async () => ({
    status: 200,
    json: async () => ({ id, path: X_PATH, family: 'people', value_sha256: client.valueSha256Of(valueA), revoked: false }),
  });

  const ok = await lintRun([X_PATH, '--root', dir], { fetch: fetchOk });
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(`${ok.out}${ok.err}`.includes(valueA), false, 'the report printed the approved value');

  // A DIFFERENT value in the same file is not covered by the entry and still fails.
  write(dir, X_PATH, `${pairB[0]} ${pairB[1]}\n`);
  const bad = await lintRun([X_PATH, '--root', dir], { fetch: fetchOk });
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.match(bad.out, /tests\/fixtures\/x\.txt:1 real-life people col \d+/);
  assert.equal(`${bad.out}${bad.err}`.includes(`${pairB[0]} ${pairB[1]}`), false, 'the report printed the value');
});

test('a fabricated entry new since base is never honoured -- 2 when unreachable, 1 on 404 / mismatch', async () => {
  const { dir } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const id = 'rla_ffffffffffffffff';
  writeApprovals(dir, {
    version: 1,
    approvals: [{ id, path: X_PATH, family: 'people', valueSha256: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }],
  });

  const unreachable = await lintRun([X_PATH, '--root', dir], {
    fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(unreachable.code, 2, unreachable.out + unreachable.err);
  assert.ok(unreachable.err.includes(id), 'the error did not name the entry id');

  const notFound = await lintRun([X_PATH, '--root', dir], { fetch: async () => ({ status: 404, json: async () => ({ error: 'not_found' }) }) });
  assert.equal(notFound.code, 1, notFound.out + notFound.err);
  assert.ok(notFound.err.includes(id), 'the error did not name the entry id');

  const mismatch = await lintRun([X_PATH, '--root', dir], {
    fetch: async () => ({ status: 200, json: async () => ({ id, path: 'other.txt', family: 'people', value_sha256: 'b'.repeat(64), revoked: false }) }),
  });
  assert.equal(mismatch.code, 1, mismatch.out + mismatch.err);
});

test('an entry present at the merge base is honoured offline -- the fetch is never called', async () => {
  const { dir, git } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const value = peopleFindingValue(dir, X_PATH);
  writeApprovals(dir, {
    version: 1,
    approvals: [{ id: 'rla_00000000000000d1', path: X_PATH, family: 'people', valueSha256: client.valueSha256Of(value), createdAt: '2026-01-01T00:00:00.000Z' }],
  });
  git(['add', '-A']);
  git(['commit', '-q', '--no-verify', '-m', 'base with the approval']);

  let called = 0;
  const fetchSpy = async () => { called += 1; throw new Error('the fetch must not be called'); };
  const run = await lintRun([X_PATH, '--root', dir], { fetch: fetchSpy });
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(called, 0, 'CTM was contacted for an entry already at the merge base');
});

test('a verify answering "revoked" stops honouring the entry (exit 1)', async () => {
  const { dir } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const value = peopleFindingValue(dir, X_PATH);
  const id = 'rla_00000000000000g1';
  writeApprovals(dir, {
    version: 1,
    approvals: [{ id, path: X_PATH, family: 'people', valueSha256: client.valueSha256Of(value), createdAt: '2026-01-01T00:00:00.000Z' }],
  });
  const run = await lintRun([X_PATH, '--root', dir], {
    fetch: async () => ({ status: 200, json: async () => ({ id, path: X_PATH, family: 'people', value_sha256: client.valueSha256Of(value), revoked: true }) }),
  });
  assert.equal(run.code, 1, run.out + run.err);
  assert.ok(run.err.includes(id), 'the error did not name the entry id');
  assert.equal(`${run.out}${run.err}`.includes(value), false, 'the report printed the value');
});

test('approve: a 201 appends exactly one pointer entry (id, path, family, valueSha256, createdAt)', async () => {
  const { dir } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const id = 'rla_00000000000000c1';
  const run = await lintRun(['approve', '--path', X_PATH, '--family', 'people', '--line', '1', '--owner-words', 'Approve the synthetic placeholder in this fixture', '--root', dir], {
    fetch: async () => ({ status: 201, json: async () => ({ id, basis: 'owner_words', basis_ref: null }) }),
  });
  assert.equal(run.code, 0, run.out + run.err);

  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'lint', 'real-life-approvals.json'), 'utf8'));
  assert.equal(doc.version, 1);
  assert.equal(doc.approvals.length, 1, 'expected exactly one entry');
  const entry = doc.approvals[0];
  assert.equal(entry.id, id);
  assert.equal(entry.path, X_PATH);
  assert.equal(entry.family, 'people');
  assert.equal(entry.valueSha256, client.valueSha256Of(`${pairA[0]} ${pairA[1]}`));
  assert.ok(entry.createdAt, 'the entry carries a createdAt');
  assert.equal(`${run.out}${run.err}`.includes(`${pairA[0]} ${pairA[1]}`), false, 'the output printed the value');
});

test('approve: a 409 prints the error code and reason, exits 1, and leaves the file byte-identical', async () => {
  const { dir } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  writeApprovals(dir, {
    version: 1,
    approvals: [{ id: 'rla_0000000000000001', path: 'z.txt', family: 'place', valueSha256: 'c'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }],
  });
  const approvalsFile = path.join(dir, 'lint', 'real-life-approvals.json');
  const before = fs.readFileSync(approvalsFile);

  const run = await lintRun(['approve', '--path', X_PATH, '--family', 'people', '--line', '1', '--owner-words', 'Approve the synthetic placeholder', '--root', dir], {
    fetch: async () => ({ status: 409, json: async () => ({ error: 'approval_unbased', reason: 'no basis' }) }),
  });
  assert.equal(run.code, 1, run.out + run.err);
  assert.match(run.err, /approval_unbased/);
  assert.match(run.err, /no basis/);
  assert.deepEqual(fs.readFileSync(approvalsFile), before, 'the approvals file was modified');
});

test('approve: a value CTM did not return (no id) writes nothing', async () => {
  const { dir } = gitRepo();
  const [pairA] = syntheticNamePairs(1);
  write(dir, X_PATH, `${pairA[0]} ${pairA[1]}\n`);
  const run = await lintRun(['approve', '--path', X_PATH, '--family', 'people', '--line', '1', '--owner-words', 'Approve the synthetic placeholder', '--root', dir], {
    fetch: async () => ({ status: 200, json: async () => ({ basis: 'owner_words' }) }),
  });
  assert.equal(run.code, 2, run.out + run.err);
  assert.equal(fs.existsSync(path.join(dir, 'lint', 'real-life-approvals.json')), false, 'an entry was written without an id');
});

test('approvals --verify: 2 when CTM is unreachable, 1 on a refusal, 0 when every entry is ok', async () => {
  const { dir } = gitRepo();
  writeApprovals(dir, {
    version: 1,
    approvals: [
      { id: 'rla_0000000000000001', path: 'a.txt', family: 'place', valueSha256: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'rla_0000000000000002', path: 'b.txt', family: 'place', valueSha256: 'b'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' },
    ],
  });

  const unreachable = await lintRun(['approvals', '--verify', '--root', dir], {
    fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); },
  });
  assert.equal(unreachable.code, 2, unreachable.out + unreachable.err);

  const bad = await lintRun(['approvals', '--verify', '--root', dir], { fetch: async () => ({ status: 404, json: async () => ({ error: 'not_found' }) }) });
  assert.equal(bad.code, 1, bad.out + bad.err);

  const ok = await lintRun(['approvals', '--verify', '--root', dir], {
    fetch: async (url) => {
      const id = decodeURIComponent(url.split('/').pop());
      const letter = id.endsWith('1') ? 'a' : 'b';
      return { status: 200, json: async () => ({ id, path: `${letter}.txt`, family: 'place', value_sha256: letter.repeat(64), revoked: false }) };
    },
  });
  assert.equal(ok.code, 0, ok.out + ok.err);
});
