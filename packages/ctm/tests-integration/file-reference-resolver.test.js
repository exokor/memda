'use strict';
const test = require('node:test');
const { describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const Database = require('better-sqlite3');
const { resolveFileReference } = require('../lib/file-reference-resolver');
const { createFileReferenceService } = require('../lib/file-reference-service');
const { GRANT_EXTENSIONS, containsPathToken, isSensitive, refusal } = require('../lib/session-path-grant');
const { findSessionTextMentions } = require('../lib/transcript-read-ops');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');
const clientFileReference = require('../public/js/file-reference');
// The `.git` probe below the grant lives in lib/worktree-cwd.js (reached from
// lib/file-reference-service.js ownRoots()); these cases pin it here because that is the
// repository probe this suite guards against a stray /tmp/.git breaking.
const { resolveWorktreeRepoRoot } = require('../lib/worktree-cwd');

test('resolves an exact path in the requested root before sibling candidates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const sibling = path.join(dir, 'sibling');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true }); fs.mkdirSync(path.join(sibling, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/report.html'), 'own'); fs.writeFileSync(path.join(sibling, 'docs/report.html'), 'other');
  const result = await resolveFileReference({ project: dir, requestedPath: 'docs/report.html', roots: [dir, sibling], inventory: [] });
  assert.equal(result.status, 'resolved'); assert.equal(result.root, fs.realpathSync(dir)); assert.equal(result.matchKind, 'exact');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('qualified suffix matches remain ambiguous and do not auto-select', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
  for (const root of [a,b]) { fs.mkdirSync(path.join(root, 'archive'), { recursive: true }); fs.writeFileSync(path.join(root, 'archive/report.html'), root); }
  const inventory = [a,b].map(root => ({ root, path: 'archive/report.html', worktree: root }));
  const result = await resolveFileReference({ project: dir, requestedPath: 'docs/report.html', roots: [dir,a,b], inventory });
  assert.equal(result.status, 'ambiguous'); assert.equal(result.candidates.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reports symlink escapes as denied', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-')); const dir = path.join(parent, 'repo'); const outside = path.join(parent, 'outside');
  fs.mkdirSync(dir); fs.writeFileSync(outside, 'secret'); fs.symlinkSync(outside, path.join(dir, 'escape.html'));
  const result = await resolveFileReference({ project: dir, requestedPath: 'escape.html', roots: [dir] });
  assert.equal(result.status, 'denied');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('rejects an inventory root reached through a descendant symlink', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const repo = path.join(parent, 'repo');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(repo); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.html'), 'secret');
  fs.symlinkSync(outside, path.join(repo, 'alias'));
  const result = await resolveFileReference({
    project: repo,
    requestedPath: 'secret.html',
    roots: [repo],
    inventory: [{ root: path.join(repo, 'alias'), path: 'secret.html' }],
  });
  assert.equal(result.status, 'not-found');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('deduplicates canonical root aliases and computes canonical relative paths', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const repo = path.join(parent, 'repo'); const alias = path.join(parent, 'alias');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs/report.html'), 'report');
  fs.symlinkSync(repo, alias);
  const result = await resolveFileReference({ project: alias, requestedPath: 'docs/report.html', roots: [alias, repo] });
  assert.equal(result.status, 'resolved');
  assert.equal(result.root, fs.realpathSync(repo));
  assert.equal(result.relPath, 'docs/report.html');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('requires a chooser for multiple sibling exact matches', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const own = path.join(parent, 'own'); const a = path.join(parent, 'a'); const b = path.join(parent, 'b');
  for (const root of [own, a, b]) fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(a, 'docs/report.html'), 'a'); fs.writeFileSync(path.join(b, 'docs/report.html'), 'b');
  const result = await resolveFileReference({ project: own, requestedPath: 'docs/report.html', roots: [own, a, b] });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 2);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('an absolute missing path in an authorized root stays not-found and never basename-falls back', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const repo = path.join(parent, 'repo'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'missing.html'), 'different identity');
  const requestedPath = path.join(repo, 'docs', 'missing.html');
  const result = await resolveFileReference({ project: repo, requestedPath, roots: [repo], inventory: [{ root: repo, path: 'missing.html' }] });
  assert.equal(result.status, 'not-found');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('does not treat an arbitrary filesystem ancestor as the own repository root', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const main = path.join(parent, 'main');
  const current = path.join(main, '.claude', 'worktrees', 'links');
  const sibling = path.join(main, '.claude', 'worktrees', 'other');
  for (const root of [main, current, sibling]) fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(main, 'docs/report.html'), 'main');
  fs.writeFileSync(path.join(sibling, 'docs/report.html'), 'other');
  const result = await resolveFileReference({
    project: current,
    requestedPath: 'docs/report.html',
    roots: [current, main, sibling],
    ownRoots: [current],
  });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 2);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('does not auto-resolve a lone sibling when the search is incomplete', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resolve-'));
  const own = path.join(parent, 'own'); const sibling = path.join(parent, 'sibling');
  fs.mkdirSync(own); fs.mkdirSync(path.join(sibling, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(sibling, 'docs/report.html'), 'other');
  const result = await resolveFileReference({ project: own, requestedPath: 'docs/report.html', roots: [own, sibling], complete: false });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.complete, false);
  fs.rmSync(parent, { recursive: true, force: true });
});

// --- Session read grant (terminal-file-link-session-read-grant) ---
//
// A throwaway world: HOME holds the session's own worktree (repo A — a real `.git` worktree
// marker so ownRoots() reports isGit), one admitted Review Hub worktree (repo B) and one plain
// "printed" directory with no registry row. Every path is realpath'd once so the grant's
// canonical-path comparisons are not confused by /var → /private/var.
//
// A stray /tmp/.git: this world used to sit directly in os.tmpdir(), so a stray
// EMPTY /tmp/.git (one level above it) made lib/worktree-cwd.js classify the world as inside a
// repository — resolution then took the "absolute" branch instead of the grant. The world
// now owns the two levels above it: an empty `.git` DIRECTORY sits in the fixture root's parent
// AND in that parent's parent, inside this sandbox, so the verdict is the same on a host whose
// temp dir is dirty. `sessionCwd` keeps a real marker (HEAD + objects), which is what a `.git`
// directory must be for the walk to accept it at all.
function grantWorld() {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-grant-')));
  const grandparent = path.join(sandbox, 'grandparent');
  const parent = path.join(grandparent, 'parent');
  fs.mkdirSync(path.join(grandparent, '.git'), { recursive: true });
  fs.mkdirSync(path.join(parent, '.git'), { recursive: true });
  const home = path.join(parent, 'world');
  const sessionCwd = path.join(home, 'repoA');
  const admitted = path.join(home, 'repoB');
  const printed = path.join(home, 'printed');
  for (const dir of [sessionCwd, admitted, printed]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(sessionCwd, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(sessionCwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return { sandbox, parent, grandparent, home, sessionCwd, admitted, printed };
}

function grantService({ admittedRoots = [], texts = [], calls = null, resolveSpecial = null }) {
  const source = typeof texts === 'function' ? texts : () => texts;
  return createFileReferenceService({
    runGitRead: async () => ({ searchedScopes: [], authorizedScopes: [], candidates: [], complete: true }),
    getSessionIdentity: async () => null,
    isValidProjectPath: async () => false,
    resolveSpecial,
    grantDeps: {
      admittedRootFor: value => admittedRoots.find(root => value === root || value.startsWith(root + path.sep)) || null,
      candidateTexts: async (sessionId, needles) => { if (calls) calls.push({ sessionId, needles }); return source(sessionId, needles); },
    },
  });
}

function withHome(home, run) {
  const previous = process.env.HOME;
  process.env.HOME = home;
  return Promise.resolve().then(run).finally(() => { process.env.HOME = previous; });
}

function collectGrantReferences(root) {
  const references = [];
  const topLevelTestTrees = new Set(['tests', 'tests-integration', 'tests-e2e', 'tests-slow']);
  const walk = (dir, isRoot = false) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'docs' || entry.name === 'vendor' || entry.name.startsWith('.')) continue;
      if (isRoot && topLevelTestTrees.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      const source = fs.readFileSync(full, 'utf8');
      if (!source.includes('grantForAbsolutePath')) continue;
      let found = false;
      try {
        acorn.parse(source, {
          ecmaVersion: 'latest',
          sourceType: 'script',
          allowImportExportEverywhere: true,
          allowAwaitOutsideFunction: true,
          allowReturnOutsideFunction: true,
          allowHashBang: true,
          onToken(token) {
            const value = token.value;
            if ((token.type.label === 'name' || token.type.label === 'string' || token.type.label === 'template')
                && typeof value === 'string' && value.includes('grantForAbsolutePath')) found = true;
            if (token.type.label === 'regexp' && typeof value?.pattern === 'string'
                && value.pattern.includes('grantForAbsolutePath')) found = true;
          },
        });
      } catch (error) {
        throw new Error(`Could not parse production grant reference candidate ${path.relative(root, full)}: ${error.message}`, { cause: error });
      }
      if (found) references.push(path.relative(root, full));
    }
  };
  walk(root, true);
  return references.sort();
}

test.describe('session read grant', () => {
  test('a file in an admitted worktree of another repo resolves as granted-repo', async () => {
    const world = grantWorld();
    const calls = [];
    const service = grantService({ admittedRoots: [world.admitted], calls });
    try {
      const target = path.join(world.admitted, 'doc.html');
      fs.writeFileSync(target, '<h1>b</h1>');
      const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
      assert.equal(result.status, 'resolved');
      assert.equal(result.matchKind, 'granted-repo');
      assert.deepEqual(result.grant, { kind: 'repo' });
      assert.equal(result.canonicalPath, target);
      assert.equal(result.root, world.admitted);
      assert.equal(result.relPath, 'doc.html');
      assert.equal(result.complete, true);
      assert.equal(calls.length, 0, 'E1 answers from the registry without reading the transcript');
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('the ~/… and absolute forms of a printed file resolve identically', async () => {
    const world = grantWorld();
    const target = path.join(world.printed, 'note.html');
    fs.writeFileSync(target, '<h1>printed</h1>');
    const calls = [];
    const service = grantService({ texts: [`I wrote ${target} just now`], calls });
    try {
      await withHome(world.home, async () => {
        const tilde = await service.resolveReviewFile(world.sessionCwd, '~/printed/note.html', { sessionId: 's1' });
        const absolute = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
        for (const result of [tilde, absolute]) {
          assert.equal(result.status, 'resolved');
          assert.equal(result.matchKind, 'granted-printed');
          assert.deepEqual(result.grant, { kind: 'printed' });
          assert.equal(result.canonicalPath, target);
          assert.equal(result.root, path.dirname(target), 'E2 root is dirname(real)');
        }
        assert.deepEqual(tilde, absolute);
      });
      assert.equal(calls.length, 2, 'one bounded transcript read per granted link');
      const distinct = [...new Set(['~/printed/note.html', path.join(world.home, 'printed/note.html'), target])].sort();
      assert.deepEqual([...calls[0].needles].sort(), distinct,
        'needles are the requested form, the expanded form and the realpath — deduped');
      assert.ok(calls[1].needles.length <= 4);
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('a path the session never printed is refused with the not-printed sentence', async () => {
    const world = grantWorld();
    const service = grantService({ texts: ['unrelated transcript text'] });
    try {
      const target = path.join(world.printed, 'secret.html');
      fs.writeFileSync(target, '<h1>nope</h1>');
      const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
      assert.equal(result.status, 'denied');
      assert.equal(result.code, 'not-printed');
      assert.equal(result.reason, refusal('not-printed').reason);
      assert.equal(result.reason,
        "This file is outside this session's project and this session has not mentioned it, so CTM will not open it. Open it from a session whose project contains it.");
      assert.doesNotMatch(result.reason, /authorized roots/);
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('a printed longer path is not evidence for its own prefix (boundary rule)', async () => {
    const world = grantWorld();
    const target = path.join(world.printed, 'a.md');
    fs.writeFileSync(target, '# a');
    // The session printed `/…/a.md.bak`; the linked `/…/a.md` is a strict prefix of it.
    const service = grantService({ texts: [`wrote ${target}.bak`] });
    try {
      const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
      assert.equal(result.status, 'denied');
      assert.equal(result.code, 'not-printed');
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('the deny list beats E1 and E2 — symlinked and directly named credentials', async () => {
    const world = grantWorld();
    const calls = [];
    const service = grantService({ admittedRoots: [world.admitted], calls, texts: () => { throw new Error('E2 must not run for a sensitive path'); } });
    try {
      // No fixture materialises a credential directory — the canonical
      // target is sensitive by BASENAME (`cert.pem`) in a neutral `vault/` dir, and the link
      // name `creds.html` is not sensitive, so the deny can only come from the realpath.
      fs.mkdirSync(path.join(world.home, 'vault'), { recursive: true });
      fs.writeFileSync(path.join(world.home, 'vault', 'cert.pem'), '-----BEGIN CERTIFICATE-----\n');
      const link = path.join(world.admitted, 'creds.html');
      fs.symlinkSync(path.join(world.home, 'vault', 'cert.pem'), link);
      const symlinked = await service.resolveReviewFile(world.sessionCwd, link, { sessionId: 's1' });
      assert.equal(symlinked.status, 'denied');
      assert.equal(symlinked.code, 'sensitive-path');
      assert.equal(symlinked.reason, refusal('sensitive-path').reason);

      for (const relative of ['.env', '.env.local', 'id_rsa', 'id_rsa.pub', 'cert.pem', 'x.key', 'credentials']) {
        const target = path.join(world.admitted, relative);
        fs.writeFileSync(target, 'secret');
        const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
        assert.equal(result.code, 'sensitive-path', `${relative} is denied as sensitive`);
      }
      // The lexical deny runs before realpath, so these five paths are
      // refused without existing — no mkdir, no write, no credential directory ever created.
      for (const relative of ['.ssh/config.html', '.aws/creds.html', '.git/config.html', 'gcloud/app.json', 'Library/Keychains/login.html']) {
        const target = path.join(world.admitted, relative);
        const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
        assert.equal(result.code, 'sensitive-path', `${relative} is denied by a path segment`);
      }
      assert.equal(calls.length, 0, 'the deny list short-circuits before any transcript read');
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('an unsupported extension is refused before E1/E2 run', async () => {
    const world = grantWorld();
    const calls = [];
    const service = grantService({ admittedRoots: [world.admitted], calls });
    try {
      const target = path.join(world.admitted, 'archive.zip');
      fs.writeFileSync(target, 'binary');
      const result = await service.resolveReviewFile(world.sessionCwd, target, { sessionId: 's1' });
      assert.equal(result.status, 'denied');
      assert.equal(result.code, 'unsupported-type');
      assert.equal(result.reason, refusal('unsupported-type').reason);
      assert.equal(calls.length, 0);
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('without a session id an absolute denial is explained, relative paths are untouched', async () => {
    const world = grantWorld();
    const service = grantService({ admittedRoots: [world.admitted] });
    const bare = createFileReferenceService({
      runGitRead: async () => ({ searchedScopes: [], authorizedScopes: [], candidates: [], complete: true }),
      getSessionIdentity: async () => null, isValidProjectPath: async () => false, resolveSpecial: null,
    });
    try {
      const target = path.join(world.admitted, 'doc.html');
      fs.writeFileSync(target, '<h1>b</h1>');
      const anonymous = await service.resolveReviewFile(world.sessionCwd, target, {});
      assert.equal(anonymous.status, 'denied');
      assert.equal(anonymous.code, 'not-printed');
      assert.equal(anonymous.reason, refusal('not-printed').reason);

      fs.mkdirSync(path.join(world.sessionCwd, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(world.sessionCwd, 'docs/note.md'), '# note');
      for (const requested of ['docs/note.md', '../outside/note.md', 'missing.md']) {
        const granted = await service.resolveReviewFile(world.sessionCwd, requested, { sessionId: 's1' });
        const baseline = await bare.resolveReviewFile(world.sessionCwd, requested, {});
        assert.deepEqual(granted, baseline, `${requested} is byte-identical to the pre-grant resolver`);
        assert.equal(Object.prototype.hasOwnProperty.call(granted, 'code'), false);
      }
      const found = await service.resolveReviewFile(world.sessionCwd, 'docs/note.md', { sessionId: 's1' });
      assert.equal(found.status, 'resolved');
      assert.equal(found.missing, undefined);
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('a non-git session cwd still gets E1 and E2 grants; a resolveSpecial result is never re-judged', async () => {
    const world = grantWorld();
    // Fixture guard: the two levels above the world hold an
    // EMPTY `.git` directory, so this verdict would flip on a host temp dir carrying a stray
    // marker unless the walk refuses a `.git` that is not a repository.
    assert.ok(fs.existsSync(path.join(world.parent, '.git')), 'fixture: EMPTY .git one level above the world');
    assert.ok(fs.existsSync(path.join(world.grandparent, '.git')), 'fixture: EMPTY .git two levels above the world');
    const plainCwd = path.join(world.home, 'plain-cwd');
    fs.mkdirSync(plainCwd, { recursive: true });
    const printedFile = path.join(world.printed, 'page.html');
    fs.writeFileSync(printedFile, '<h1>p</h1>');
    const service = grantService({ admittedRoots: [world.admitted], texts: [`opened ${printedFile}`] });
    try {
      const admittedFile = path.join(world.admitted, 'doc.html');
      fs.writeFileSync(admittedFile, '<h1>b</h1>');
      const repo = await service.resolveReviewFile(plainCwd, admittedFile, { sessionId: 's1' });
      assert.equal(repo.matchKind, 'granted-repo');
      const printed = await service.resolveReviewFile(plainCwd, printedFile, { sessionId: 's1' });
      assert.equal(printed.matchKind, 'granted-printed');

      const scratchpad = { status: 'denied', matchKind: 'scratchpad', provenance: 'session-scratchpad', reason: 'scratchpad refused' };
      const special = grantService({ admittedRoots: [world.admitted], texts: ['anything'], resolveSpecial: async () => scratchpad });
      const result = await special.resolveReviewFile(plainCwd, admittedFile, { sessionId: 's1' });
      assert.deepEqual(result, scratchpad);
      assert.equal(Object.prototype.hasOwnProperty.call(result, 'code'), false);
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('adversarial paths refuse without throwing and never reach the transcript read', async () => {
    const world = grantWorld();
    const calls = [];
    const service = grantService({ admittedRoots: [world.admitted], calls, texts: ['x'] });
    try {
      const long = '/' + 'a'.repeat(10000) + '.md';
      const nul = path.join(world.printed, 'nul\0.md');
      const loopA = path.join(world.printed, 'loop-a.html');
      const loopB = path.join(world.printed, 'loop-b.html');
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
      const escape = path.join(world.printed, '..', 'outside', 'x.md');
      fs.mkdirSync(path.join(world.home, 'outside'), { recursive: true });
      fs.writeFileSync(path.join(world.home, 'outside', 'x.md'), '# outside');
      for (const requested of [long, nul, loopA, world.printed]) {
        const result = await service.resolveReviewFile(world.sessionCwd, requested, { sessionId: 's1' });
        assert.ok(['denied', 'not-found', 'invalid', 'incomplete'].includes(result.status), `${requested.slice(0, 40)} → ${result.status}`);
      }
      assert.equal(calls.length, 0, 'short-circuits before the transcript is read');
      const escapee = await service.resolveReviewFile(world.sessionCwd, escape, { sessionId: 's1' });
      assert.equal(escapee.status, 'denied');
      assert.equal(escapee.code, 'not-printed', 'a `..` path that exists but was never printed is refused');
      assert.equal(calls.length, 1);
      const directory = await service.resolveReviewFile(world.sessionCwd, world.printed, { sessionId: 's1' });
      assert.equal(directory.status, 'not-found', 'a directory is never granted');
      const gone = await service.resolveReviewFile(world.sessionCwd, path.join(world.printed, 'gone.html'), { sessionId: 's1' });
      assert.equal(gone.status, 'not-found', 'an absolute path that does not exist is missing, never forbidden');
      assert.equal(gone.code, 'not-found');
      assert.equal(gone.reason, 'File not found');
      assert.equal(calls.length, 1, 'decides before E2 — no transcript read for a missing file');
    } finally { fs.rmSync(world.sandbox, { recursive: true, force: true }); }
  });

  test('meta: GRANT_EXTENSIONS mirrors terminal links and production JS references are scoped', () => {
    assert.deepEqual([...GRANT_EXTENSIONS].slice().sort(), [...clientFileReference.EXTENSIONS].sort(),
      'the grant serves exactly the types the terminal would linkify');
    assert.ok(Object.isFrozen(GRANT_EXTENSIONS));
    const root = path.resolve(__dirname, '..');
    const references = collectGrantReferences(root);
    assert.deepEqual(references, ['lib/file-reference-service.js', 'lib/session-path-grant.js'],
      'production JavaScript references are limited to the policy and service modules');
  });

  test('tables: containsPathToken boundaries and isSensitive segments', () => {
    assert.equal(containsPathToken('open /x/a.md now', '/x/a.md'), true);
    assert.equal(containsPathToken('`/x/a.md`', '/x/a.md'), true);
    assert.equal(containsPathToken('("/x/a.md:12")', '/x/a.md'), true);
    assert.equal(containsPathToken('/x/a.md\n', '/x/a.md'), true);
    assert.equal(containsPathToken('see /x/a.md.bak', '/x/a.md'), false);
    assert.equal(containsPathToken('see /x/a.md-backup', '/x/a.md'), false);
    assert.equal(containsPathToken('see /x/a.md2', '/x/a.md'), false);
    assert.equal(containsPathToken('see other/x/a.md', '/x/a.md'), false);
    assert.equal(containsPathToken('prefix see other/x/a.md and then /x/a.md', '/x/a.md'), true,
      'a boundary-failing first hit does not stop the scan');
    assert.equal(containsPathToken('', '/x/a.md'), false);
    assert.equal(containsPathToken('/x/a.md', ''), false);

    for (const value of ['/Users/example-u/.ssh/config', '/Users/example-u/.aws/credentials', '/u/Library/Keychains/login.html',
      '/u/proj/.git/config.html', '/u/.env', '/u/proj/.env.local', '/u/proj/id_rsa', '/u/proj/id_ed25519.pub',
      '/u/proj/cert.pem', '/u/proj/store.p12', '/u/proj/db.kdbx', '/u/proj/gcloud/app.json', '/u/proj/credentials']) {
      assert.equal(isSensitive(value), true, `${value} is sensitive`);
    }
    for (const value of ['/u/proj/README.md', '/u/projects/ssh/doc.html', '/u/proj/environment.md', '', '/u/proj/git/config.html']) {
      assert.equal(isSensitive(value), false, `${value} is not sensitive`);
    }
  });

  // The lexical deny runs BEFORE any filesystem call, so a sensitive expanded path is refused
  // without a realpath/stat — the server never touches a credential path for a link, and the
  // deny holds for a path that does not exist.
  test('the lexical deny decides before realpath/stat (order unit test)', async () => {
    const { grantForAbsolutePath } = require('../lib/session-path-grant');
    const calls = { realpath: 0, stat: 0, admittedRootFor: 0, candidateTexts: 0 };
    const mustNotBeCalled = name => async () => {
      calls[name] += 1;
      throw new Error(name + ' must not be called');
    };
    const deps = {
      realpath: mustNotBeCalled('realpath'),
      stat: mustNotBeCalled('stat'),
      admittedRootFor: () => {
        calls.admittedRootFor += 1;
        throw new Error('admittedRootFor must not be called');
      },
      candidateTexts: mustNotBeCalled('candidateTexts'),
      home: '',
    };
    for (const expanded of ['/h/.ssh/x.html', '/h/.aws/x.html', '/h/x/cert.pem']) {
      const result = await grantForAbsolutePath({ requested: expanded, expanded, sessionId: 's' }, deps);
      assert.deepEqual(result, { ok: false, code: 'sensitive-path' }, expanded + ' is refused lexically');
      assert.deepEqual(calls, { realpath: 0, stat: 0, admittedRootFor: 0, candidateTexts: 0 },
        expanded + ' must be refused before every filesystem and grant dependency');
    }
  });

  test('E2 query: findSessionTextMentions returns only the four supported kinds, bounded to 8 rows', () => {
    const db = new Database(':memory:');
    try {
      ensureConversationStoreV2(db);
      const insert = db.prepare(`INSERT INTO conversation_text_items_v2
        (item_id, stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider,
         source_event_digest, provider_message_digest, created_at_ms, content_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, '', 'claude', '', '', ?, 1)`);
      let id = 0;
      const add = (sessionId, kind, text) => insert.run(++id, `k${id}`, sessionId, 't1', kind, text, Buffer.from('h'), id);
      add('s1', 'assistant_reasoning', 'REASONING-ONLY /needle/target.md');
      for (let index = 0; index < 10; index += 1) add('s1', 'assistant_final', `final ${index} /needle/target.md`);
      add('s1', 'user_prompt', 'prompt /needle/target.md');
      add('s1', 'context_note', 'note /needle/target.md');
      add('s1', 'assistant_progress', 'progress /needle/target.md');
      add('s2', 'assistant_final', 'other session /needle/target.md');

      const result = findSessionTextMentions({ sessionId: 's1', needles: ['/needle/target.md'] }, db, () => {});
      assert.equal(result.texts.length, 8, 'LIMIT 8');
      assert.ok(result.texts.every(text => text.includes('/needle/target.md')));
      assert.ok(result.texts.every(text => !text.startsWith('REASONING')), 'reasoning rows are never E2 evidence');
      assert.ok(result.texts.every(text => !text.startsWith('other session')), 'other sessions are not evidence');

      const other = findSessionTextMentions({ sessionId: 's2', needles: ['/needle/target.md'] }, db, () => {});
      assert.equal(other.texts.length, 1);

      assert.deepEqual(findSessionTextMentions({ sessionId: 's1', needles: [] }, db, () => {}), { texts: [] });
      assert.deepEqual(findSessionTextMentions({ sessionId: 's1', needles: ['a', 'b', 'c', 'd', 'e'] }, db, () => {}), { texts: [] });
      assert.deepEqual(findSessionTextMentions({ sessionId: '', needles: ['a'] }, db, () => {}), { texts: [] });
      // A cancelled request must abort the read, never masquerade as an E2 miss.
      assert.throws(() => findSessionTextMentions({ sessionId: 's1', needles: ['/needle/target.md'] }, db, () => {
        throw Object.assign(new Error('cancelled'), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' });
      }), /cancelled/);
    } finally { db.close(); }

    const empty = new Database(':memory:');
    try {
      assert.deepEqual(findSessionTextMentions({ sessionId: 's1', needles: ['x.md'] }, empty, () => {}), { texts: [] },
        'a database without the conversation store is an E2 miss');
    } finally { empty.close(); }
  });
});

test('production grant reference guard: root test families and comments are excluded', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-reference-scope-'));
  try {
    const files = {
      'lib/session-path-grant.js': 'function grantForAbsolutePath() {}\n',
      'lib/file-reference-service.js': 'const grant = grantForAbsolutePath;\n',
      'lib/comment-only.js': '// grantForAbsolutePath is mentioned in a comment only\n',
      'tests/direct.test.js': 'grantForAbsolutePath();\n',
      'tests-integration/direct.test.js': 'grantForAbsolutePath();\n',
      'tests-e2e/direct.test.js': 'grantForAbsolutePath();\n',
      'tests-slow/direct.test.js': 'grantForAbsolutePath();\n',
      'node_modules/ignored.js': 'grantForAbsolutePath();\n',
      '.git/ignored.js': 'grantForAbsolutePath();\n',
      'docs/ignored.js': 'grantForAbsolutePath();\n',
      'vendor/ignored.js': 'grantForAbsolutePath();\n',
      '.hidden/ignored.js': 'grantForAbsolutePath();\n',
    };
    for (const [relative, contents] of Object.entries(files)) {
      const target = path.join(root, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }
    assert.deepEqual(collectGrantReferences(root), [
      'lib/file-reference-service.js', 'lib/session-path-grant.js',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('production grant reference guard: direct and computed-property references are found', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-reference-membership-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib/direct.js'), 'grantForAbsolutePath(request);\n');
    fs.writeFileSync(path.join(root, 'lib/computed.js'), "pathGrant['grantForAbsolutePath'](request);\n");
    fs.writeFileSync(path.join(root, 'lib/generated.js'), 'const source = "grantForAbsolutePath";\n');
    fs.mkdirSync(path.join(root, 'lib', 'tests', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib', 'tests', 'nested', 'direct.js'), 'grantForAbsolutePath(request);\n');
    assert.deepEqual(collectGrantReferences(root), [
      'lib/computed.js', 'lib/direct.js', 'lib/generated.js', path.join('lib', 'tests', 'nested', 'direct.js'),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('production grant reference guard: malformed candidate sources fail closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-reference-malformed-'));
  try {
    const malformed = path.join(root, 'lib', 'candidate.js');
    fs.mkdirSync(path.dirname(malformed), { recursive: true });
    fs.writeFileSync(malformed, 'function grantForAbsolutePath( {\n');
    assert.throws(() => collectGrantReferences(root), /candidate\.js/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('production grant reference guard: references beyond six directories are found', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-reference-depth-'));
  try {
    const deep = path.join(root, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'deep.js');
    fs.mkdirSync(path.dirname(deep), { recursive: true });
    fs.writeFileSync(deep, 'grantForAbsolutePath(request);\n');
    assert.deepEqual(collectGrantReferences(root), [
      path.join('d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'deep.js'),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Review Hub registry admits the longest containing worktree root, admitted rows only', () => {
  const rows = [
    { path: '/repos/main', admitted: 1 },
    { path: '/repos/main/.worktrees/feat', admitted: 1 },
    { path: '/repos/hidden', admitted: 0 },
  ];
  const registry = createReviewRepoRegistry({
    db: { listReviewRepos: () => rows },
    gitRead: async () => ({}),
    sessionFeed: () => [],
    readSources: () => ({ auto: false, roots: [], hidden: [] }),
  }, { watch: () => ({ close() {}, on() {}, unref() {} }), setIntervalFn: () => ({ unref() {} }), setTimeoutFn: () => 0 });
  try {
    assert.equal(registry.admittedRootFor('/repos/main/README.md'), '/repos/main');
    assert.equal(registry.admittedRootFor('/repos/main/.worktrees/feat/src/a.js'), '/repos/main/.worktrees/feat',
      'the longest matching root wins, so a nested worktree beats its repository root');
    assert.equal(registry.admittedRootFor('/repos/main'), '/repos/main', 'the root itself is inside itself');
    assert.equal(registry.admittedRootFor('/repos/main2/a.md'), null, 'a sibling with the same prefix is not a match');
    assert.equal(registry.admittedRootFor('/repos/hidden/a.md'), null, 'an unadmitted row is never an authorization root');
    assert.equal(registry.admittedRootFor('relative/a.md'), null, 'only canonical absolute paths are looked up');
    assert.equal(registry.admittedRootFor(''), null);
  } finally { registry.close(); }
});

// --- A stray /tmp/.git: git's own repository rules for the session cwd ---
//
// A stray EMPTY /tmp/.git (one level above os.tmpdir()) made lib/worktree-cwd.js report every
// fixture below it as inside a repository, which is how it came to see matchKind 'absolute'
// instead of 'granted-repo'. The walk now validates a `.git` the way git itself does and honours
// GIT_CEILING_DIRECTORIES. Every fixture here is its own mkdtemp sandbox; nothing is written in
// the real temp root.
describe('worktree probe: .git validity and GIT_CEILING_DIRECTORIES', () => {
  let sandbox;
  let previousCeilings;

  function writeRepo(dir) {
    fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    return dir;
  }

  beforeEach(() => {
    previousCeilings = process.env.GIT_CEILING_DIRECTORIES;
    delete process.env.GIT_CEILING_DIRECTORIES;
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wt-probe-')));
  });

  afterEach(() => {
    if (previousCeilings === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeilings;
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('an EMPTY .git directory in an ancestor is not a repository', async () => {
    const plain = path.join(sandbox, 'parent', 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'parent', '.git'));
    const result = await resolveWorktreeRepoRoot(plain, { fresh: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /Git work tree/);
  });

  test('a .git directory with HEAD plus objects is a repository', async () => {
    const repo = writeRepo(path.join(sandbox, 'valid'));
    const nested = path.join(repo, 'src', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const result = await resolveWorktreeRepoRoot(nested, { fresh: true });
    assert.equal(result.ok, true);
    assert.equal(result.cwd, repo);
    assert.equal(result.isPrimaryWorktree, true);
  });

  test('a worktree-style .git FILE pointing at an existing directory is a repository', async () => {
    const store = path.join(sandbox, 'gitdir-store');
    const wt = path.join(sandbox, 'worktree');
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ../gitdir-store\n`);
    const result = await resolveWorktreeRepoRoot(wt, { fresh: true });
    assert.equal(result.ok, true);
    assert.equal(result.worktreeRoot, wt);
  });

  test('a GIT_CEILING_DIRECTORIES ceiling hides a repository in the ceiling directory', async () => {
    const repo = writeRepo(path.join(sandbox, 'ceiling-repo'));
    const nested = path.join(repo, 'sub');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal((await resolveWorktreeRepoRoot(nested, { fresh: true })).ok, true, 'control: found without a ceiling');
    process.env.GIT_CEILING_DIRECTORIES = repo;
    const result = await resolveWorktreeRepoRoot(nested, { fresh: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /Git work tree/);
  });
});
