'use strict';

// @test-inputs: ../lib/program/push-guard.js ../lib/program/grants.js ../lib/program/ref-canonical.js
//   ../../../tools/git-test-env.js

// The REAL
// fixture this case needs — a lane's fast-forward push that lands in a LOCAL BARE REPO while
// the remote is spelled as the ssh URL the grant names.
//
// WHY `url.<base>.insteadOf` IS THE ONLY WAY TO WRITE THIS FIXTURE. `isLocalRemote`
// (push-guard.js) makes a push addressed by a local path or a `file://` URL a `pass` before any grant
// is consulted, so a fixture named by its path never reaches the matcher at all. git-config's
// `url.<base>.insteadOf` rewrites the ssh spelling to the local bare repo (longest match wins), so the
// command the guard sees carries the ssh URL — exactly what a lane's push runs — while the objects
// really land in the throwaway bare repo. No network, no GitHub, no credential.
//
// Tier: integration (spawns real `git`). Hermetic: a temp directory, invented owner/repo names, and the
// repo-local insteadOf rewrite; the ONLY remote is the local bare fixture.

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../lib/program/push-guard');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

// Invented owner/repo — never contacted (the insteadOf rewrite makes it a local path).
const SSH_URL = 'git@github.com:acme/widgets.git';
const REF_MAIN = 'refs/heads/main';
const REF_MASTER = 'refs/heads/master';
const LANE = 'lane-sess-1';
const PROGRAM = 'prog-1';

const world = { tmpRoot: '', bare: '', work: '', sha: '' };

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv({ ...process.env }), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

before(() => {
  world.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-ref-canonical-'));

  // 1. The bare fixture the push will land in, with `master` as its HEAD.
  world.bare = path.join(world.tmpRoot, 'bare.git');
  fs.mkdirSync(world.bare, { recursive: true });
  git(world.tmpRoot, ['init', '--bare', '-q', world.bare]);
  git(world.bare, ['symbolic-ref', 'HEAD', REF_MASTER]);

  // 2. The lane's worktree checkout.
  world.work = path.join(world.tmpRoot, 'work');
  fs.mkdirSync(world.work, { recursive: true });
  git(world.work, ['init', '-q', '-b', 'master']);
  git(world.work, ['config', 'user.email', 'fixture@example.com']);
  git(world.work, ['config', 'user.name', 'Fixture']);
  git(world.work, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(world.work, 'work.txt'), 'fixture content\n');
  git(world.work, ['add', 'work.txt']);
  git(world.work, ['commit', '-q', '-m', 'base']);
  world.sha = git(world.work, ['rev-parse', 'HEAD']).trim();

  // 3. The rewrite. `origin` names the ssh URL; the machine's config sends it to the bare fixture.
  git(world.work, ['remote', 'add', 'origin', SSH_URL]);
  git(world.work, ['config', `url.file://${world.bare}.insteadOf`, SSH_URL]);

  // 4. The real fast-forward pushes — by the SSH URL the grant names, exactly as a lane runs
  //    it. git applies the insteadOf rewrite, so both refs land in the bare fixture.
  git(world.work, ['push', SSH_URL, `master:${REF_MASTER}`]);
  git(world.work, ['push', SSH_URL, `master:${REF_MAIN}`]);
});

after(() => {
  if (world.tmpRoot) fs.rmSync(world.tmpRoot, { recursive: true, force: true });
});

// The guard's injected resolver, mirroring lib/api/permissions.js#gitResolver exactly (remote get-url
// for a name, rev-parse for a source, --abbrev-ref for the default push ref) — but over the fixture.
function realResolver(cwd) {
  return {
    async remoteUrl(remote) {
      const raw = String(remote || '');
      if (raw.includes('/') || raw.includes(':')) return raw;
      return git(cwd, ['remote', 'get-url', raw]).trim();
    },
    async revParse(src) {
      return git(cwd, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`]).trim();
    },
    async defaultPushRef() {
      const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      return branch && branch !== 'HEAD' ? `refs/heads/${branch}` : '';
    },
  };
}

function standingGrant(ref) {
  return {
    id: 'gs-1', state: 'active', action: 'git_push', programId: PROGRAM,
    granteeSessionId: `program:${PROGRAM}`,
    target: { remote_url: SSH_URL, ref, standing: true },
    expiresAtMs: Date.parse('2099-01-01T00:00:00.000Z'), maxUses: 20, consumedUses: 0,
  };
}

const lane = { isProgram: true, role: 'tl', sessionId: LANE, programId: PROGRAM };

function readyFor(ref) {
  return [{ report_id: 42, lane_session_id: LANE, remote_url: SSH_URL, ref, sha: world.sha, created_at: '2026-11-19T00:00:00.000Z' }];
}

async function decide(command, grantRef, readyRef) {
  const spent = [];
  const verdict = await guard.decidePush({
    parsed: guard.parseGitPush(command),
    lane,
    grants: [standingGrant(grantRef)],
    readyTargets: readyFor(readyRef),
    consume: async (g, use) => { spent.push([g.id, use]); return { ok: true, consumedUses: 1 }; },
    resolve: realResolver(world.work),
    standingEnabled: true,
  });
  return { verdict, spent };
}

test('the fixture really is local — the insteadOf rewrite landed both refs in the bare repo', () => {
  assert.equal(git(world.work, ['config', '--get', `url.file://${world.bare}.insteadOf`]).trim(), SSH_URL);
  assert.equal(git(world.bare, ['rev-parse', REF_MASTER]).trim(), world.sha);
  assert.equal(git(world.bare, ['rev-parse', REF_MAIN]).trim(), world.sha);
  assert.ok(world.bare.startsWith(os.tmpdir()), 'the only remote is the throwaway bare fixture');
});

test('REGRESSION: a bare-name standing grant lets the lane\'s fast-forward push proceed', async () => {
  // The fixture's shape: the grant row holds the bare `master`; previously this was
  // `deny:no_matching_owner_grant` for every push form.
  const { verdict, spent } = await decide(`git push ${SSH_URL} master`, 'master', 'master');
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
  assert.equal(verdict.reason, 'ok');
  assert.equal(verdict.standing, true);
  assert.deepEqual(verdict.standing_uses, [{ grant_id: 'gs-1', sha: world.sha, report_id: 42 }]);
  assert.deepEqual(spent, [['gs-1', { sha: world.sha, report_id: 42 }]], 'exactly one consumed use');
});

test('the same fixture with the full refspec spelling is allowed too (and the heads/ spelling)', async () => {
  const full = await decide(`git push ${SSH_URL} ${world.sha}:${REF_MASTER}`, 'master', 'master');
  assert.equal(full.verdict.decision, 'allow', JSON.stringify(full.verdict));

  const heads = await decide(`git push ${SSH_URL} master`, 'heads/master', 'master');
  assert.equal(heads.verdict.decision, 'allow', JSON.stringify(heads.verdict));
});

test('the memda-oss shape (ref: refs/heads/main) still passes — no regression on the working path', async () => {
  const { verdict } = await decide(`git push ${SSH_URL} master:${REF_MAIN}`, REF_MAIN, REF_MAIN);
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
  assert.equal(verdict.reason, 'ok');
});

test('over the real fixture, `git push <ssh-url> HEAD:refs/heads/master` is allowed under the bare-`master` standing grant', async () => {
  // The full refspec form, resolved by the fixture's REAL `git rev-parse HEAD`
  // (realResolver.revParse) — the fix that lets a `HEAD` SOURCE flow through the normal path.
  const { verdict, spent } = await decide(`git push ${SSH_URL} HEAD:${REF_MASTER}`, 'master', 'master');
  assert.equal(verdict.decision, 'allow', JSON.stringify(verdict));
  assert.equal(verdict.reason, 'ok');
  assert.equal(verdict.standing, true);
  assert.deepEqual(verdict.standing_uses, [{ grant_id: 'gs-1', sha: world.sha, report_id: 42 }]);
  assert.deepEqual(spent, [['gs-1', { sha: world.sha, report_id: 42 }]], 'exactly one consumed use');
});

test('the deny path over the same fixture names the field that diverged', async () => {
  const { verdict } = await decide(`git push ${SSH_URL} master`, 'refs/heads/release', 'master');
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.reason, guard.REASON.NO_MATCHING_GRANT);
  assert.deepEqual(verdict.mismatch, { field: 'ref', granted: 'refs/heads/release', asked: 'master' });
  assert.match(guard.denyMessage(verdict.reason, verdict.mismatch), /\(ref: grant has "refs\/heads\/release", push is "master"\)/);
});
