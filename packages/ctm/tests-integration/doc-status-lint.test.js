'use strict';

// Meta-tests for
// tools/doc-status-lint.js, run against fixture trees built fresh in a tmp dir per
// test -- same convention as tests-integration/dependency-lint-scanner.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
// The fault regressions below drive the real writer directly (never through the CLI) so a
// publication refusal can be proven to leave the previous archive and any foreign path
// untouched, at the exact syscall boundary.
const { captureCommitArchive } = require('../../../tools/doc-commit-provenance');

const { createHash } = crypto;

const LINT_BIN = path.resolve(__dirname, '..', '..', '..', 'tools', 'doc-status-lint.js');

function makeFixture(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-doc-status-lint-${prefix}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const docsDir = path.join(root, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  return { root, docsDir };
}

function writeDoc(fixture, name, { title = 'A doc', metaTag = '' } = {}) {
  const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title}</title>${metaTag}</head><body>hi</body></html>\n`;
  fs.writeFileSync(path.join(fixture.docsDir, name), html);
}

function statusMeta({ content, baseCommit = '', implementingCommits = '', supersededBy = '' } = {}) {
  return `<meta name="ctm-doc-status" content="${content}" data-base-commit="${baseCommit}" data-implementing-commits="${implementingCommits}" data-superseded-by="${supersededBy}">`;
}

function run(args) {
  try {
    const output = execFileSync(process.execPath, [LINT_BIN, ...args], { env: fixtureGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout: output, stderr: '' };
  } catch (error) {
    return { status: error.status, stdout: error.stdout, stderr: error.stderr };
  }
}

// All Git mutations below are confined to the owning test's temporary repo. The shared
// helper (tools/git-test-env.js) strips host Git context (GIT_DIR/GIT_WORK_TREE/...); this
// adds fixture identity, ignores host Git configuration and disables hooks/signing.
function fixtureGitEnv(baseEnv = sanitizedGitEnv()) {
  const env = {
    ...baseEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
    GIT_AUTHOR_NAME: 'Test User', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  return env;
}

function gitResult(fixture, args, { input, encoding = 'utf8' } = {}) {
  return spawnSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', ...args,
  ], { cwd: fixture.root, env: fixtureGitEnv(sanitizedGitEnv()), input, encoding });
}

function git(fixture, args, options) {
  const result = gitResult(fixture, args, options);
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function makeGitFixture(t, prefix) {
  const fixture = makeFixture(t, prefix);
  git(fixture, ['init', '--initial-branch=main']);
  git(fixture, ['commit', '--allow-empty', '-m', 'normal main history']);
  fixture.mainOid = git(fixture, ['rev-parse', 'HEAD']).trim();
  fixture.archivePath = path.join(fixture.docsDir, 'commit-provenance.json');
  return fixture;
}

function sourceCommit(fixture, branch = 'historical-source') {
  git(fixture, ['checkout', '-b', branch, 'main']);
  git(fixture, ['commit', '--allow-empty', '-m', `original source on ${branch}`]);
  const oid = git(fixture, ['rev-parse', 'HEAD']).trim();
  const payload = git(fixture, ['cat-file', 'commit', oid], { encoding: null });
  git(fixture, ['checkout', 'main']);
  return { oid, contentBase64: payload.toString('base64') };
}

function cite(fixture, oid) {
  writeDoc(fixture, 'history.html', {
    metaTag: statusMeta({ content: 'PARTIAL', baseCommit: fixture.mainOid, implementingCommits: oid }),
  });
}

function scan(fixture, ...args) {
  return run(['--repo-root', fixture.root, '--docs-dir', fixture.docsDir, ...args]);
}

function writeArchive(fixture, commits) {
  fs.writeFileSync(fixture.archivePath, JSON.stringify({
    version: 1, commits: [...commits].sort((a, b) => byOid(a.oid, b.oid)),
  }, null, 2) + '\n');
}

// Explicit code-point order so the archive fixtures and the writer's own ordering
// cannot drift through locale collation.
function byOid(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function commitOid(payload) {
  return createHash('sha1').update(Buffer.from(`commit ${payload.length}\0`)).update(payload).digest('hex');
}

function assertLintStatus(result, expected, message = '') {
  assert.equal(result.status, expected, `${message}\n${result.stdout}${result.stderr}`);
}

// RED-FIRST: a fixture doc without a status meta tag fails the corpus scan.
test('RED-FIRST: a doc with no ctm-doc-status meta fails the corpus scan', (t) => {
  const fixture = makeFixture(t, 'no-status');
  writeDoc(fixture, 'undated-thing.html'); // no metaTag
  const result = run(['--docs-dir', fixture.docsDir]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /no <meta name="ctm-doc-status">/);
});

// GREEN: the same doc with a parseable status passes.
test('GREEN: a doc with a valid ctm-doc-status meta passes the corpus scan', (t) => {
  const fixture = makeFixture(t, 'has-status');
  writeDoc(fixture, 'undated-thing.html', { metaTag: statusMeta({ content: 'UNTRIAGED' }) });
  const result = run(['--docs-dir', fixture.docsDir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('RED: an unknown status value fails the corpus scan', (t) => {
  const fixture = makeFixture(t, 'bad-status-value');
  writeDoc(fixture, 'x.html', { metaTag: statusMeta({ content: 'DONE' }) });
  const result = run(['--docs-dir', fixture.docsDir]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /is not one of/);
});

test('RED: SUPERSEDED without data-superseded-by fails', (t) => {
  const fixture = makeFixture(t, 'superseded-no-reason');
  writeDoc(fixture, 'x.html', { metaTag: statusMeta({ content: 'SUPERSEDED' }) });
  const result = run(['--docs-dir', fixture.docsDir]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /requires a non-empty data-superseded-by/);
});

test('RED: a fabricated (nonexistent) implementing commit fails with commit verification on', (t) => {
  const fixture = makeFixture(t, 'fake-sha');
  writeDoc(fixture, 'x.html', { metaTag: statusMeta({ content: 'IMPLEMENTED', implementingCommits: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) });
  const result = run(['--docs-dir', fixture.docsDir]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /does not exist in this repo/);
});

test('GREEN: --no-verify-commits skips the SHA existence check', (t) => {
  const fixture = makeFixture(t, 'fake-sha-skip');
  writeDoc(fixture, 'x.html', { metaTag: statusMeta({ content: 'IMPLEMENTED', implementingCommits: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) });
  const result = run(['--docs-dir', fixture.docsDir, '--no-verify-commits']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// RED-FIRST: a fixture commit message citing a doc without touching its
// status (nor the project's docs/INDEX.html) fails --check-commit-message.
test('RED-FIRST: a commit message citing a doc without a status change fails', (t) => {
  const fixture = makeFixture(t, 'cites-untouched-doc');
  const msgFile = path.join(fixture.root, 'msg.txt');
  const stagedFile = path.join(fixture.root, 'staged.txt');
  fs.writeFileSync(msgFile, 'docs(ctm): note re docs/example-design.html\n');
  fs.writeFileSync(stagedFile, 'server.js\nlib/unrelated.js\n');
  const result = run(['--check-commit-message', msgFile, '--staged-files', stagedFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /cites docs\/example-design\.html but neither/);
});

// GREEN: citing the doc AND touching it directly passes.
test('GREEN: a commit message citing a doc it also touches passes', (t) => {
  const fixture = makeFixture(t, 'cites-touched-doc');
  const msgFile = path.join(fixture.root, 'msg.txt');
  const stagedFile = path.join(fixture.root, 'staged.txt');
  fs.writeFileSync(msgFile, 'docs(ctm): reconcile docs/example-design.html\n');
  fs.writeFileSync(stagedFile, 'docs/example-design.html\n');
  const result = run(['--check-commit-message', msgFile, '--staged-files', stagedFile]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// GREEN: citing the doc but touching the generated index instead also passes (a
// reconciliation-commit shape where many docs' status changes are summarized via
// the regenerated index).
test('GREEN: a commit message citing a doc that touches docs/INDEX.html instead passes', (t) => {
  const fixture = makeFixture(t, 'cites-index-touched');
  const msgFile = path.join(fixture.root, 'msg.txt');
  const stagedFile = path.join(fixture.root, 'staged.txt');
  fs.writeFileSync(msgFile, 'docs(ctm): reconcile packages/ctm/docs/example-design.html\n');
  fs.writeFileSync(stagedFile, 'packages/ctm/docs/INDEX.html\n');
  const result = run(['--check-commit-message', msgFile, '--staged-files', stagedFile]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('portable provenance: HEAD-reachable full and abbreviated commit citations pass', (t) => {
  const fixture = makeGitFixture(t, 'reachable');
  cite(fixture, `${fixture.mainOid},${fixture.mainOid.slice(0, 12)}`);
  assertLintStatus(scan(fixture), 0);
  assert.equal(fs.existsSync(fixture.archivePath), false, 'normal lint must remain read-only');
});

test('portable provenance: a blob citation is rejected', (t) => {
  const fixture = makeGitFixture(t, 'blob');
  const blob = git(fixture, ['hash-object', '-w', '--stdin'], { input: 'not a commit\n' }).trim();
  cite(fixture, blob);
  assertLintStatus(scan(fixture), 1);
});

for (const retainBranch of [true, false]) {
  test(`portable provenance: off-HEAD commit is rejected with source branch ${retainBranch ? 'retained' : 'deleted'}`, (t) => {
    const fixture = makeGitFixture(t, retainBranch ? 'off-branch' : 'unreferenced');
    const source = sourceCommit(fixture);
    if (!retainBranch) git(fixture, ['branch', '-D', 'historical-source']);
    assert.equal(git(fixture, ['cat-file', '-t', source.oid]).trim(), 'commit', 'the local object must exist');
    assert.equal(gitResult(fixture, ['merge-base', '--is-ancestor', source.oid, 'HEAD']).status, 1, 'source must be outside HEAD');
    cite(fixture, source.oid);

    const result = scan(fixture);
    assertLintStatus(result, 1); // RED: the old local-object-only check returns 0.
    assert.match(result.stderr, /--archive-commits/, 'diagnostic must name the explicit capture command');
    assert.equal(fs.existsSync(fixture.archivePath), false, 'normal lint must not create an archive');
  });
}

test('portable provenance: captured exact commit bytes survive an independent branch-only clone', (t) => {
  const fixture = makeGitFixture(t, 'capture-clone');
  const source = sourceCommit(fixture);
  cite(fixture, source.oid);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  const archive = JSON.parse(fs.readFileSync(fixture.archivePath, 'utf8'));
  assert.deepEqual(archive, { version: 1, commits: [source] }, 'capture must preserve exact Git bytes and omit reachable citations');
  git(fixture, ['add', 'docs']);
  git(fixture, ['commit', '-m', 'retain historical identity evidence']);

  const cloneParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-provenance-clone-'));
  t.after(() => fs.rmSync(cloneParent, { recursive: true, force: true }));
  const clone = { root: path.join(cloneParent, 'checkout') };
  git(fixture, ['clone', '--no-local', '--single-branch', '--no-tags', '--branch', 'main', fixture.root, clone.root]);
  clone.docsDir = path.join(clone.root, 'docs');
  assert.notEqual(gitResult(clone, ['cat-file', '-e', `${source.oid}^{commit}`]).status, 0, 'clone must genuinely lack historical source commit object');
  assert.equal(fs.existsSync(path.join(clone.root, '.git', 'objects', 'info', 'alternates')), false, 'clone must not borrow source objects');
  assert.deepEqual(fs.readFileSync(path.join(clone.docsDir, 'commit-provenance.json')), fs.readFileSync(fixture.archivePath));
  assertLintStatus(scan(clone), 0);
  assert.notEqual(gitResult(clone, ['cat-file', '-e', source.oid]).status, 0, 'read-only lint must not materialize archived objects');
});

test('portable provenance: archive writer is byte-idempotent and preserves earlier records incrementally', (t) => {
  const fixture = makeGitFixture(t, 'incremental');
  const first = sourceCommit(fixture, 'first-source');
  cite(fixture, first.oid);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  const original = fs.readFileSync(fixture.archivePath);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original, 'repeat capture must leave identical file bytes');

  const second = sourceCommit(fixture, 'second-source');
  cite(fixture, second.oid);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture.archivePath, 'utf8')), {
    version: 1, commits: [first, second].sort((a, b) => byOid(a.oid, b.oid)),
  }, 'capture must retain an uncited earlier record and sort by full object ID');
});

test('portable provenance: archive writer refuses missing fabricated citations without modifying prior evidence', (t) => {
  const fixture = makeGitFixture(t, 'capture-missing');
  const source = sourceCommit(fixture);
  writeArchive(fixture, [source]);
  const original = fs.readFileSync(fixture.archivePath);
  const missing = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  assert.notEqual(gitResult(fixture, ['cat-file', '-e', missing]).status, 0);
  cite(fixture, missing);
  const result = scan(fixture, '--archive-commits');
  assertLintStatus(result, 1);
  assert.match(result.stderr, new RegExp(missing), 'refusal must identify the missing input');
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original, 'failed capture must not replace the archive');
});

test('portable provenance: archive generation cannot combine with fixture-only verification bypass', (t) => {
  const fixture = makeGitFixture(t, 'capture-bypass');
  cite(fixture, fixture.mainOid);
  const result = scan(fixture, '--archive-commits', '--no-verify-commits');
  assertLintStatus(result, 1);
  assert.match(result.stderr, /--no-verify-commits/);
  assert.equal(fs.existsSync(fixture.archivePath), false);
});

test('portable provenance: an exact archived payload validates a source citation without a local object', (t) => {
  const fixture = makeGitFixture(t, 'archive-only');
  const source = sourceCommit(fixture);
  const raw = Buffer.from(source.contentBase64, 'base64');
  const historicalPayload = Buffer.concat([raw, Buffer.from('\narchived identity only\n')]);
  const historical = { oid: commitOid(historicalPayload), contentBase64: historicalPayload.toString('base64') };
  assert.notEqual(gitResult(fixture, ['cat-file', '-e', historical.oid]).status, 0);
  writeArchive(fixture, [historical]);
  cite(fixture, historical.oid.slice(0, 12));
  assertLintStatus(scan(fixture), 0);
});

test('portable provenance: every archive row is validated even when current citations are reachable', async (t) => {
  const fixture = makeGitFixture(t, 'archive-integrity');
  const source = sourceCommit(fixture);
  cite(fixture, fixture.mainOid);
  const payload = Buffer.from(source.contentBase64, 'base64');
  const nonCommit = Buffer.from('this is a blob body, without commit headers\n');
  // Structurally invalid but hash-matching payloads: a header line is exactly
  // `<key> SP <value>`, so a bare key or an empty value is not a commit header.
  const keyOnlyHeader = Buffer.from(
    'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n' +
    'author\n' +
    'committer Test User <test@example.com> 1700000000 +0000\n\n' +
    'malformed header fixture\n',
  );
  const emptyHeaderValue = Buffer.from(
    'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n' +
    'author Test User <test@example.com> 1700000000 +0000\n' +
    'committer \n\n' +
    'malformed header fixture\n',
  );
  const cases = [
    ['corrupt payload', { version: 1, commits: [{ ...source, contentBase64: Buffer.concat([payload, Buffer.from('corruption')]).toString('base64') }] }],
    ['wrong object ID', { version: 1, commits: [{ ...source, oid: '0'.repeat(40) }] }],
    ['unknown schema version', { version: 2, commits: [source] }],
    ['missing record payload', { version: 1, commits: [{ oid: source.oid }] }],
    ['invalid commits collection', { version: 1, commits: {} }],
    ['abbreviated record ID', { version: 1, commits: [{ ...source, oid: source.oid.slice(0, 12) }] }],
    ['duplicate record IDs', { version: 1, commits: [source, source] }],
    ['noncanonical base64', { version: 1, commits: [{ ...source, contentBase64: `${source.contentBase64}\n` }] }],
    ['invalid base64', { version: 1, commits: [{ ...source, contentBase64: '!!!!' }] }],
    ['non-commit payload with matching hash', { version: 1, commits: [{ oid: commitOid(nonCommit), contentBase64: nonCommit.toString('base64') }] }],
    ['key-only header line', { version: 1, commits: [{ oid: commitOid(keyOnlyHeader), contentBase64: keyOnlyHeader.toString('base64') }] }],
    ['empty header value', { version: 1, commits: [{ oid: commitOid(emptyHeaderValue), contentBase64: emptyHeaderValue.toString('base64') }] }],
  ];
  for (const [name, archive] of cases) {
    await t.test(name, () => {
      fs.writeFileSync(fixture.archivePath, JSON.stringify(archive));
      assertLintStatus(scan(fixture), 1);
    });
  }
  await t.test('malformed JSON', () => {
    fs.writeFileSync(fixture.archivePath, '{"version":1,"commits":[');
    assertLintStatus(scan(fixture), 1);
  });
});

test('portable provenance: conflicting existing evidence is never overwritten by archive capture', (t) => {
  const fixture = makeGitFixture(t, 'archive-conflict');
  const source = sourceCommit(fixture);
  cite(fixture, source.oid);
  writeArchive(fixture, [{ ...source, contentBase64: Buffer.from('conflicting bytes').toString('base64') }]);
  const original = fs.readFileSync(fixture.archivePath);
  assertLintStatus(scan(fixture, '--archive-commits'), 1);
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original);
});

test('portable provenance: prefixes resolve against deduplicated HEAD ancestry and archived commits', (t) => {
  const fixture = makeGitFixture(t, 'ambiguous-history');
  // Fixed payloads with a precomputed four-hex collision. No runtime search.
  const identities = [
    [54, '5c3296459cf8f181bcd19c45598cf95293367dca'],
    [290, '5c32a469605fb1fe4532ca608ff423ac05b75200'],
  ];
  const records = identities.map(([messageId, oid]) => {
    const payload = Buffer.from(
      'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n' +
      'author Test User <test@example.com> 1700000000 +0000\n' +
      'committer Test User <test@example.com> 1700000000 +0000\n\n' +
      `precomputed history ${messageId}\n`,
    );
    assert.equal(git(fixture, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: payload }).trim(), oid);
    return { oid, contentBase64: payload.toString('base64') };
  });
  writeArchive(fixture, records);
  cite(fixture, records.map(({ oid }) => oid).join(','));
  assertLintStatus(scan(fixture), 0, 'full historical identities must remain valid');
  cite(fixture, records[0].oid.slice(0, 4));
  const result = scan(fixture);
  assertLintStatus(result, 1);
  assert.match(result.stderr, /ambiguous/i);

  // Move only this temporary main ref: one candidate is now HEAD-reachable and
  // archived, the other is historical. Identical full IDs must deduplicate.
  git(fixture, ['update-ref', 'refs/heads/main', records[0].oid]);
  fixture.mainOid = records[0].oid;
  cite(fixture, records[0].oid);
  assertLintStatus(scan(fixture), 0, 'the same ID in HEAD ancestry and archive is not ambiguous');
  cite(fixture, records[0].oid.slice(0, 4));
  const combined = scan(fixture);
  assertLintStatus(combined, 1);
  assert.match(combined.stderr, /ambiguous/i, 'HEAD/archive collision must remain ambiguous');
});

test('portable provenance: a non-empty legacy graft file is refused, never traversed', (t) => {
  const fixture = makeGitFixture(t, 'grafts');
  cite(fixture, fixture.mainOid);
  const graftFile = path.join(fixture.root, '.git', 'info', 'grafts');
  fs.writeFileSync(graftFile, `${fixture.mainOid}\n`);
  const result = scan(fixture);
  assertLintStatus(result, 1, 'a graft rewires ancestry locally and must not make a citation look reachable');
  assert.match(result.stderr, /graft/i);
  fs.writeFileSync(graftFile, '');
  assertLintStatus(scan(fixture), 0, 'an empty graft file rewrites nothing');
});

test('portable provenance: capture records the original payload despite a replacement object', (t) => {
  const fixture = makeGitFixture(t, 'replace-capture');
  const source = sourceCommit(fixture, 'replace-source');
  git(fixture, ['checkout', '-b', 'replacement-branch', 'main']);
  git(fixture, ['commit', '--allow-empty', '-m', 'replacement content']);
  const replacement = git(fixture, ['rev-parse', 'HEAD']).trim();
  git(fixture, ['checkout', 'main']);
  git(fixture, ['replace', source.oid, replacement]);

  // Prove the replacement ref really rewrites what Git reports for the original ID,
  // so this case only passes when replacement objects are disabled for the read.
  const replaced = git(fixture, ['cat-file', 'commit', source.oid], { encoding: null });
  assert.equal(commitOid(replaced), replacement, 'the replacement object is what a plain read returns');

  cite(fixture, source.oid);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  const archive = JSON.parse(fs.readFileSync(fixture.archivePath, 'utf8'));
  assert.deepEqual(archive.commits.map(({ oid }) => oid), [source.oid], 'capture must not archive rewritten bytes under the original id');
  assert.equal(commitOid(Buffer.from(archive.commits[0].contentBase64, 'base64')), source.oid);
});

test('portable provenance: annotated tag object ids and symbolic revisions are rejected', (t) => {
  const fixture = makeGitFixture(t, 'tag-and-symbolic');
  git(fixture, ['tag', '-a', '-m', 'annotated tag', 'v1']);
  const tagObject = git(fixture, ['rev-parse', 'v1']).trim();
  assert.notEqual(tagObject, fixture.mainOid, 'the tag object is a distinct object from the commit it names');
  for (const spelling of [tagObject, 'HEAD', 'main', 'main~1', `${fixture.mainOid}^{commit}`]) {
    cite(fixture, spelling);
    const result = scan(fixture);
    assertLintStatus(result, 1, `expected ${spelling} to be rejected as a citation`);
    assert.match(result.stderr, /is not a commit ID/, `unexpected diagnostic for ${spelling}`);
  }
});

test('portable provenance: an embedded newline in a citation is rejected', (t) => {
  const fixture = makeGitFixture(t, 'newline');
  cite(fixture, 'dead\nbeef');
  const result = scan(fixture);
  assertLintStatus(result, 1);
  assert.match(result.stderr, /is not a commit ID/);
});

test('portable provenance: a busy archive lock fails explicitly and mutates nothing', (t) => {
  const fixture = makeGitFixture(t, 'busy-lock');
  const first = sourceCommit(fixture, 'first-source');
  cite(fixture, first.oid);
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  const original = fs.readFileSync(fixture.archivePath);

  const second = sourceCommit(fixture, 'second-source');
  cite(fixture, second.oid);
  const lock = `${fixture.archivePath}.lock`;
  fs.writeFileSync(lock, 'another writer');
  const result = scan(fixture, '--archive-commits');
  assertLintStatus(result, 1);
  assert.match(result.stderr, /holds/);
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original, 'a refused publish must not touch the archive');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another writer', "another writer's lock is never removed");
  assert.equal(fs.readdirSync(fixture.docsDir).some((name) => name.includes('.tmp')), false, 'no temporary is left behind');
});

// Fault regression: ownership of a temporary pathname must be claimed by the
// exclusive open, never before it. A foreign file already sitting at this call's own
// temporary name must refuse capture (EEXIST) and must survive untouched.
test('portable provenance: a foreign file at the capture temporary name is refused and never unlinked', (t) => {
  const fixture = makeGitFixture(t, 'capture-foreign-temp');
  const alreadyArchived = sourceCommit(fixture, 'already-archived');
  writeArchive(fixture, [alreadyArchived]);
  const originalArchive = fs.readFileSync(fixture.archivePath);

  const pending = sourceCommit(fixture, 'pending-source');
  cite(fixture, pending.oid);

  const token = 'fixed-token-for-exclusive-open';
  t.mock.method(crypto, 'randomUUID', () => token);
  const foreignTemporary = `${fixture.archivePath}.${token}.tmp`;
  const foreignBytes = Buffer.from('bytes another writer put here first\n');
  fs.writeFileSync(foreignTemporary, foreignBytes);

  assert.throws(
    () => captureCommitArchive([pending.oid], fixture.root),
    (error) => Boolean(error) && error.code === 'EEXIST',
    'an occupied temporary name must refuse the publish',
  );
  assert.deepEqual(fs.readFileSync(fixture.archivePath), originalArchive, 'a refused publish must leave the prior archive byte-for-byte');
  assert.deepEqual(fs.readFileSync(foreignTemporary), foreignBytes, 'a file this call never created is never unlinked');
  assert.equal(fs.existsSync(`${fixture.archivePath}.lock`), false, 'the call still releases its own lock');
});

// Fault regression: a write failure after the exclusive open must still close the
// owned descriptor and remove the owned temporary + lock, while preserving the archive.
test('portable provenance: a failed temporary write closes and removes only this call\'s own temporary', (t) => {
  const fixture = makeGitFixture(t, 'capture-write-failure');
  const alreadyArchived = sourceCommit(fixture, 'archived-before-write-failure');
  writeArchive(fixture, [alreadyArchived]);
  const originalArchive = fs.readFileSync(fixture.archivePath);

  const pending = sourceCommit(fixture, 'unwritten-source');
  cite(fixture, pending.oid);

  const realOpenSync = fs.openSync;
  const realWriteFileSync = fs.writeFileSync;
  let temporaryDescriptor = null;
  t.mock.method(fs, 'openSync', function (target, ...args) {
    const descriptor = realOpenSync.call(fs, target, ...args);
    if (String(target).endsWith('.tmp')) temporaryDescriptor = descriptor;
    return descriptor;
  });
  t.mock.method(fs, 'writeFileSync', function (target, ...args) {
    if (target === temporaryDescriptor) {
      throw Object.assign(new Error('simulated temporary write failure'), { code: 'EIO' });
    }
    return realWriteFileSync.call(fs, target, ...args);
  });

  assert.throws(
    () => captureCommitArchive([pending.oid], fixture.root),
    (error) => Boolean(error) && error.code === 'EIO',
    'the write failure must surface to the caller',
  );
  assert.notEqual(temporaryDescriptor, null, 'the temporary must have been opened exclusively');
  assert.throws(
    () => fs.fstatSync(temporaryDescriptor),
    (error) => Boolean(error) && error.code === 'EBADF',
    'the owned temporary descriptor is closed, not leaked',
  );
  assert.deepEqual(fs.readFileSync(fixture.archivePath), originalArchive, 'a failed capture must preserve the prior archive');
  assert.deepEqual(fs.readdirSync(fixture.docsDir).filter((name) => name.includes('.tmp')), [], 'the owned temporary is removed');
  assert.equal(fs.existsSync(`${fixture.archivePath}.lock`), false, 'the owned lock is released');
});

test('portable provenance: a symlinked archive and an external symlink docs directory are refused', (t) => {
  const fixture = makeGitFixture(t, 'symlink');
  cite(fixture, fixture.mainOid);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-provenance-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'commit-provenance.json'), JSON.stringify({ version: 1, commits: [] }));
  fs.symlinkSync(path.join(outside, 'commit-provenance.json'), fixture.archivePath);
  const symlinked = scan(fixture);
  assertLintStatus(symlinked, 1);
  assert.match(symlinked.stderr, /symbolic link/);
  fs.unlinkSync(fixture.archivePath);

  const outsideDocs = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-provenance-outside-docs-'));
  t.after(() => fs.rmSync(outsideDocs, { recursive: true, force: true }));
  fs.rmSync(fixture.docsDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDocs, fixture.docsDir);
  const external = scan(fixture);
  assertLintStatus(external, 1);
  assert.match(external.stderr, /outside the repository/);
});

test('portable provenance: a structurally malformed local commit is never archived', (t) => {
  const fixture = makeGitFixture(t, 'literally-malformed');
  const good = sourceCommit(fixture);
  writeArchive(fixture, [good]);
  const original = fs.readFileSync(fixture.archivePath);

  // `--literally` writes an object of type commit whose payload is not a commit. Its ID
  // still matches its bytes, so only a structural check can refuse it.
  const malformedPayload = Buffer.from('this is not a commit object\n');
  const malformed = git(fixture, ['hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], { input: malformedPayload }).trim();
  assert.equal(malformed, commitOid(malformedPayload), 'a --literally object still carries its own object ID');
  assert.equal(git(fixture, ['cat-file', '-t', malformed]).trim(), 'commit', 'git stores it under type commit');
  cite(fixture, malformed);

  const result = scan(fixture, '--archive-commits');
  assertLintStatus(result, 1, 'a payload that is not a commit must not be captured');
  assert.match(result.stderr, new RegExp(malformed));
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original, 'structurally invalid bytes must not replace good evidence');
});

test('portable provenance: archive records must be schema-exact and strictly ascending', (t) => {
  const fixture = makeGitFixture(t, 'archive-order');
  const first = sourceCommit(fixture, 'order-first');
  const second = sourceCommit(fixture, 'order-second');
  const [low, high] = byOid(first.oid, second.oid) < 0 ? [first, second] : [second, first];
  cite(fixture, low.oid);

  const cases = [
    ['extra top-level key', { version: 1, commits: [low], extra: true }],
    ['missing version key', { commits: [low] }],
    ['descending record order', { version: 1, commits: [high, low] }],
    ['duplicate record order', { version: 1, commits: [low, low] }],
  ];
  for (const [name, archive] of cases) {
    // The fixture helper sorts; these negatives are written unsorted on purpose.
    fs.writeFileSync(fixture.archivePath, JSON.stringify(archive));
    const result = scan(fixture);
    assertLintStatus(result, 1, `expected the archive to be refused: ${name}\n${result.stdout}${result.stderr}`);
  }

  writeArchive(fixture, [low, high]);
  assertLintStatus(scan(fixture), 0, 'the writer order (ascending) is accepted and resolves the citation');
});

test('portable provenance: a shallow clone is refused with a full-history diagnostic', (t) => {
  const fixture = makeGitFixture(t, 'shallow');
  git(fixture, ['commit', '--allow-empty', '-m', 'second main commit']);
  const tip = git(fixture, ['rev-parse', 'HEAD']).trim();
  const ancestor = git(fixture, ['rev-parse', 'HEAD~1']).trim();

  const cloneParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-provenance-shallow-'));
  t.after(() => fs.rmSync(cloneParent, { recursive: true, force: true }));
  const clone = { root: path.join(cloneParent, 'checkout') };
  git(fixture, ['clone', '--depth=1', '--no-local', '--single-branch', '--branch', 'main', fixture.root, clone.root]);
  clone.docsDir = path.join(clone.root, 'docs');
  assert.equal(fs.existsSync(path.join(clone.root, '.git', 'shallow')), true, 'fixture must be a genuinely shallow clone');
  assert.notEqual(gitResult(clone, ['cat-file', '-e', ancestor]).status, 0, 'the shallow clone must lack the older commit');

  fs.mkdirSync(clone.docsDir, { recursive: true });
  writeDoc(clone, 'history.html', {
    metaTag: statusMeta({ content: 'PARTIAL', baseCommit: tip, implementingCommits: ancestor }),
  });
  const result = scan(clone);
  assertLintStatus(result, 1, 'incomplete history must not silently read as a missing citation');
  assert.match(result.stderr, /shallow/i);
  assert.match(result.stderr, /--unshallow/);
});

test('portable provenance: capture publishes nothing while the corpus has status problems', (t) => {
  const fixture = makeGitFixture(t, 'capture-corpus-problem');
  const source = sourceCommit(fixture);
  cite(fixture, source.oid);
  const brokenDoc = 'broken-status.html';
  writeDoc(fixture, brokenDoc, { metaTag: statusMeta({ content: 'DONE' }) });

  const first = scan(fixture, '--archive-commits');
  assertLintStatus(first, 1);
  assert.match(first.stderr, /is not one of/);
  assert.match(first.stderr, /--archive-commits skipped/);
  assert.equal(fs.existsSync(fixture.archivePath), false, 'a rejected corpus must not be accompanied by new archive evidence');

  // With prior evidence in place the same refusal leaves those exact bytes untouched.
  fs.rmSync(path.join(fixture.docsDir, brokenDoc));
  assertLintStatus(scan(fixture, '--archive-commits'), 0);
  const original = fs.readFileSync(fixture.archivePath);
  writeDoc(fixture, brokenDoc, { metaTag: statusMeta({ content: 'DONE' }) });
  const second = scan(fixture, '--archive-commits');
  assertLintStatus(second, 1);
  assert.deepEqual(fs.readFileSync(fixture.archivePath), original);
});
