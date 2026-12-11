'use strict';

// Existing action-memory artifacts written before the
// canonical-repo-key fix (tests/gap4-action-memory-repo-identity.test.js) are
// keyed by whatever raw worktree path or `git rev-parse --show-toplevel` they
// were written with. migrateActionMemoryArtifactRepoKeys rewrites the
// `context.repoKey`/`context.repo` field IN THE ARTIFACT JSON FILES — proven
// against a copy of the user's real action-memory.db (never the live
// artifactsDir itself) that this is where the durable data actually lives:
// ActionMemoryStore always opens `:memory:` and rehydrates its SQL index from
// these files on every init(); an on-disk action-memory.db some deployments
// also have is a stale/separate snapshot, not what a running process reads.
//
// This test proves, against an isolated fixture:
//   - a linked worktree's repoKey collapses onto the main checkout's key
//   - it is idempotent (second run updates nothing)
//   - a since-deleted worktree path is left untouched (best-effort)
//   - a legacy "[object Object]" value is left untouched, not "canonicalized"
//     into a bogus path resolved against the migration's own cwd

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { migrateActionMemoryArtifactRepoKeys } = require('../coding/action-memory-store');

function git(args, cwd) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8' }).trim();
}

function writeArtifact(artifactsDir, name, document) {
  const filePath = path.join(artifactsDir, name);
  fs.writeFileSync(filePath, JSON.stringify(document, null, 2), 'utf8');
  return filePath;
}

test('migrateActionMemoryArtifactRepoKeys collapses a linked worktree onto the main checkout, idempotently, without touching unrecoverable values', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gap4-migration-'));
  const mainRepo = path.join(root, 'main');
  const worktree = path.join(root, 'linked-worktree');
  const artifactsDir = path.join(root, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  try {
    fs.mkdirSync(mainRepo);
    git(['init'], mainRepo);
    git(['config', 'user.email', 'test@example.com'], mainRepo);
    git(['config', 'user.name', 'Test'], mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), '# fixture\n');
    git(['add', '.'], mainRepo);
    git(['commit', '-m', 'init'], mainRepo);
    git(['branch', 'side'], mainRepo);
    git(['worktree', 'add', worktree, 'side'], mainRepo);
    const canonicalMainRepo = fs.realpathSync(mainRepo);
    const deletedWorktree = path.join(root, 'deleted-worktree-that-never-existed');

    // (a) flat live-writer schema, repoKey = the linked worktree's own path.
    const flatFile = writeArtifact(artifactsDir, 'flat.json', {
      schema_version: 2, tool: 'run_shell',
      context: { repoKey: worktree, intent: 'build' },
      outcome: { status: 'succeeded' },
    });
    // (b) wrapped recordActionMemoryEntry schema, context.repo = the same worktree.
    const wrappedFile = writeArtifact(artifactsDir, 'wrapped.json', {
      artifact_type: 'memda-action-memory', artifact_schema_version: 1, entry_id: 'am_x',
      payload: { schema_version: 2, tool: 'run_shell', context: { repo: worktree, intent: 'build' }, outcome: { status: 'succeeded' } },
    });
    // (c) a since-deleted worktree — must be left exactly as-is.
    const deletedFile = writeArtifact(artifactsDir, 'deleted.json', {
      schema_version: 2, tool: 'run_shell', context: { repoKey: deletedWorktree, intent: 'build' }, outcome: { status: 'succeeded' },
    });
    // (d) a legacy "[object Object]" value — must be left exactly as-is,
    // never "resolved" into a bogus absolute path against the migration's cwd.
    const junkFile = writeArtifact(artifactsDir, 'junk.json', {
      schema_version: 2, tool: 'run_shell', context: { repoKey: '[object Object]', intent: 'build' }, outcome: { status: 'succeeded' },
    });

    const dry = migrateActionMemoryArtifactRepoKeys(artifactsDir, { dryRun: true });
    assert.equal(dry.scanned, 4);
    assert.equal(dry.updated, 2, 'only the two worktree-keyed artifacts are updatable');
    assert.equal(JSON.parse(fs.readFileSync(flatFile, 'utf8')).context.repoKey, worktree, 'dry run must not write');

    const real = migrateActionMemoryArtifactRepoKeys(artifactsDir, { dryRun: false });
    assert.equal(real.updated, 2);
    assert.equal(real.errors, 0);

    assert.equal(JSON.parse(fs.readFileSync(flatFile, 'utf8')).context.repoKey, canonicalMainRepo);
    assert.equal(JSON.parse(fs.readFileSync(wrappedFile, 'utf8')).payload.context.repo, canonicalMainRepo);
    assert.equal(JSON.parse(fs.readFileSync(deletedFile, 'utf8')).context.repoKey, deletedWorktree, 'a since-deleted worktree path is left untouched');
    assert.equal(JSON.parse(fs.readFileSync(junkFile, 'utf8')).context.repoKey, '[object Object]', 'unrecoverable junk is left untouched, not resolved into a new bogus path');

    const again = migrateActionMemoryArtifactRepoKeys(artifactsDir, { dryRun: false });
    assert.equal(again.updated, 0, 'idempotent: nothing left to migrate on a second run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
