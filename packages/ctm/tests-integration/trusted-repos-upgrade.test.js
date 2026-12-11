'use strict';

// AC-S3d (integration half) — the repo-trust card's answer against REAL git checkouts and REAL spawns.
// The pure
// decisions (candidates, pre-selection, the write plans, worktree normalisation) are pinned in
// tests/trusted-repos-upgrade.test.js; this file exists for the two things that need a real checkout
// and a real child process:
//
//   * `repo_trust_enforce: true` with the list `[]` — the owner trusts NOTHING — leaves a repo's
//     `.ctm.json` env and its `.ctm-hooks.json` hook ignored: the spec carries no project env, the
//     marker file is never written, and the hook dispatcher resolves no command;
//   * after CONFIRM stores one repo realpath AND turns enforcement on (its two admin writes, run
//     through the real admin route), a LINKED WORKTREE of that repo launches WITH the project env and
//     runs its project hook — trust identity is the repo root, and the entry the card wrote is exactly
//     the realpath that produces it — while an UNLISTED repo beside it is ignored.
//
// The spawn is real (lib/project-config.js's own findProjectConfig → applyToSpec, then the resolved
// binary with the merged env), so the marker file is proof the env reached a child. Everything is a
// temp directory: no repo, no live data, no CTM process.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { withClonedDb } = require('../tests/helpers/temp-db');
const adminSettings = require('../lib/api/admin-settings');
const repoTrustCard = require('../lib/api/repo-trust-card');
const repoTrustCardClient = require('../public/js/setup-repo-trust-card');
const trustedRepos = require('../lib/trusted-repos');
const projectConfig = require('../lib/project-config');
const statusHooksConfig = require('../lib/status-hooks-config');
const { runHook, DEFAULT_TIMEOUT_MS } = require('../lib/hook-executor');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-s3d-upgrade-int-'));
const MARKER = 'spawn-marker.txt';
const HOOK_MARKER = 'hook-marker.txt';

function jsonResponse(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function fakeRes() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(text) { this.body = JSON.parse(String(text)); },
  };
}

// The REAL settings table (tests/helpers/temp-db.js), with db.setSetting's own statement and JSON
// encoding, so the card's writes land exactly where a production write lands.
function createSettingsDb(base) {
  const upsert = base.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  );
  const select = base.prepare('SELECT value FROM settings WHERE key = ?');
  return {
    setSetting(key, value) { upsert.run(key, JSON.stringify(value)); },
    getSetting(key, fallback) {
      const row = select.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },
  };
}

// The card's CONFIRM, step for step, through the admin route's own handler — the ONE write path for
// `trusted_repo_roots` AND for `repo_trust_enforce`. The plan's third step (the `ui_repo_trust_card_answered`
// marker through PUT /api/settings) trusts nothing and is pinned in tests/trusted-repos-upgrade.test.js.
async function confirmThroughAdminRoute(db, plan) {
  adminSettings.configure({
    dbModule: db,
    readJsonRequestBody: async (req) => req.body,
    sendJsonResponse: jsonResponse,
  });
  const statuses = [];
  for (const request of plan.filter((step) => step.path.indexOf('/api/admin/settings/') === 0)) {
    const key = request.path.slice('/api/admin/settings/'.length);
    const res = fakeRes();
    await adminSettings.handlePutAdminSetting(
      { headers: {}, body: request.body }, res, new URL(`http://ctm.test${request.path}`), { key },
    );
    statuses.push(res.status);
    if (res.status !== 200) break;
  }
  return statuses;
}

function git(cwd, args) {
  // sanitizedGitEnv() (tools/git-test-env.js): a fixture `git` must never inherit this host's
  // GIT_DIR/GIT_WORK_TREE, and must not run the host's global config or background maintenance.
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

// A temp checkout whose `.ctm.json` launches a recording binary (the real node binary) and whose
// `.ctm-hooks.json` writes a marker: applying the config is observable through the marker and nothing
// else.
function mkRepo(name) {
  const dir = path.join(REPO, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marker.js'), `require('fs').writeFileSync(require('path').join(__dirname, ${JSON.stringify(MARKER)}), 'ran\\n');\n`);
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({
    cmd: process.execPath,
    args: ['-e', '1'],
    env: { NODE_OPTIONS: '--require ./marker.js' },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, '.ctm-hooks.json'), `${JSON.stringify({
    onIdle: `${process.execPath} -e "require('fs').writeFileSync('${HOOK_MARKER}','ran')"`,
  }, null, 2)}\n`);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'add', '-A']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'base']);
  return dir;
}

// The provider default this repo would launch with, absent any project config.
function defaultSpec() {
  return { cmd: process.execPath, args: ['-e', '1'], env: {}, model: '' };
}

// The real spawn-spec path, then the spawn itself.
function spawnViaProjectConfig(cwd) {
  const found = projectConfig.findProjectConfig(cwd);
  assert.ok(found, 'the fixture repo has a .ctm.json');
  const spec = projectConfig.applyToSpec(found.data, defaultSpec(), found.dir);
  const res = spawnSync(spec.cmd, spec.args, { cwd, env: { ...process.env, ...spec.env }, encoding: 'utf8' });
  assert.equal(res.status, 0, `the launched binary failed: ${res.stderr}`);
  return spec;
}

// The real hook dispatch path: resolveHooks() → runHook().
async function dispatchHook(cwd, reader) {
  statusHooksConfig._clearCache();
  const cfg = statusHooksConfig.resolveHooks({ cwd, dbModule: { getSetting: reader } });
  if (!cfg || !cfg.onIdle) return { ran: false, result: null };
  const result = await runHook({ command: cfg.onIdle, env: {}, timeoutMs: DEFAULT_TIMEOUT_MS, cwd });
  return { ran: true, result };
}

function readerFrom(db) {
  return (key, fallback) => db.getSetting(key, fallback);
}

after(() => {
  trustedRepos._reset();
  fs.rmSync(REPO, { recursive: true, force: true });
});

beforeEach(() => {
  trustedRepos._reset();
});

test('AC-S3d: three real checkouts (one with a linked worktree) are offered by the candidates route', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const one = mkRepo('route-one');
    const two = mkRepo('route-two');
    const three = mkRepo('route-three');
    const wt = path.join(REPO, 'route-one-wt');
    git(one, ['worktree', 'add', '-q', '-b', 'linked', wt]);
    assert.equal(trustedRepos.repoRootOf(wt), fs.realpathSync(one), 'the linked worktree resolves to its main tree');

    repoTrustCard.configure({
      getSetting: readerFrom(db),
      listProjectRoots: async () => [one, two, three].map((dir) => fs.realpathSync(dir)),
      sendJsonResponse: jsonResponse,
    });
    const res = fakeRes();
    await repoTrustCard.handleGetRepoTrustCandidates({ headers: {} }, res);

    assert.equal(res.status, 200);
    assert.equal(res.body.enforce, false, 'no flag is written, so nothing is gated');
    assert.equal(res.body.answered, false);
    assert.deepEqual(res.body.listed, []);
    assert.deepEqual(
      res.body.candidates.map((row) => row.root),
      [...trustedRepos.proposedSeed(), ...[one, two, three].map((dir) => fs.realpathSync(dir))],
    );
    assert.ok(res.body.candidates.every((row) => row.listed === false), 'nothing is pre-selected');
    assert.equal(db.getSetting(trustedRepos.SETTING_KEY, null), null, 'the read wrote nothing');
  });
});

test('AC-S3d: with enforcement on and the list [], a repo\'s .ctm.json env and hook stay ignored', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const repo = mkRepo('enforcing-empty');
    // The owner trusts nothing: the card's own plan with no row ticked — flag true, list [] — the ONE
    // state a gate refuses on an empty list.
    const plan = repoTrustCardClient.confirmRequests(repoTrustCardClient.buildRows({ candidates: [] }));
    assert.deepEqual(plan[0].body, { value: [] });
    assert.deepEqual(await confirmThroughAdminRoute(db, plan), [200, 200], 'the empty list, then the flag');
    assert.equal(db.getSetting(trustedRepos.ENFORCE_KEY, null), true);
    assert.deepEqual(db.getSetting(trustedRepos.SETTING_KEY, null), []);
    const reader = readerFrom(db);
    trustedRepos.configure({ getSetting: reader });
    assert.equal(trustedRepos.isEnforcing(), true, 'flag true + list [] IS enforcement');

    const spec = spawnViaProjectConfig(repo);
    assert.equal(spec.env.NODE_OPTIONS, undefined, 'no project env reached the child');
    assert.equal(fs.existsSync(path.join(repo, MARKER)), false, 'the project env never ran');

    const { ran } = await dispatchHook(repo, reader);
    assert.equal(ran, false, 'no project hook was resolved');
    assert.equal(fs.existsSync(path.join(repo, HOOK_MARKER)), false);
  });
});

test('AC-S3d: after CONFIRM stores one realpath and turns enforcement on, only it (and its worktree) runs config', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const repo = mkRepo('confirmed');
    const unlisted = mkRepo('confirmed-unlisted');
    const wt = path.join(REPO, 'confirmed-wt');
    git(repo, ['worktree', 'add', '-q', '-b', 'linked', wt]);
    const realRepo = fs.realpathSync(repo);
    const realWt = fs.realpathSync(wt);
    const realUnlisted = fs.realpathSync(unlisted);

    // The card's plan, built from its own rows, then executed through the admin route.
    assert.equal(repoTrustCardClient.MARKER_KEY, repoTrustCard.CARD_ANSWERED_KEY, 'the card and the route agree on the marker key');
    const rows = repoTrustCardClient.buildRows({
      candidates: [{ root: realRepo, sources: ['ctm', 'project'], listed: false }],
    });
    assert.equal(rows[0].checked, false, 'a fresh candidate is not pre-selected');
    rows[0].checked = true;
    const plan = repoTrustCardClient.confirmRequests(rows);
    assert.deepEqual(plan[0], { method: 'PUT', path: repoTrustCardClient.TRUSTED_ROOTS_PATH, body: { value: [realRepo] } });
    assert.deepEqual(plan[1], { method: 'PUT', path: repoTrustCardClient.ENFORCE_PATH, body: { value: true } });
    assert.deepEqual(plan[2].body, { [repoTrustCardClient.MARKER_KEY]: true });

    assert.deepEqual(await confirmThroughAdminRoute(db, plan), [200, 200], 'the list, then the flag');
    assert.deepEqual(db.getSetting(trustedRepos.SETTING_KEY, null), [realRepo], 'exactly the selected realpath');
    assert.equal(db.getSetting(trustedRepos.ENFORCE_KEY, null), true, 'Confirm turned repo trust ON');

    // The flag + the card's list, read exactly as production reads them: the stored ROOT covers the
    // worktree too, and the unlisted repo beside it is ignored.
    trustedRepos.configure({ getSetting: (key, fallback) => db.getSetting(key, fallback) });
    assert.equal(trustedRepos.isEnforcing(), true);

    const spec = spawnViaProjectConfig(realWt);
    assert.equal(spec.env.NODE_OPTIONS, '--require ./marker.js', 'the worktree is trusted through its repo root');
    assert.equal(fs.existsSync(path.join(realWt, MARKER)), true, 'the project env reached the child');

    const reader = (key, fallback) => db.getSetting(key, fallback);
    const { ran, result } = await dispatchHook(realWt, reader);
    assert.equal(ran, true);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(realWt, HOOK_MARKER)), true, 'the worktree project hook ran');

    // The same code path on an unlisted repo: no project env, no project hook.
    const unlistedSpec = spawnViaProjectConfig(realUnlisted);
    assert.equal(unlistedSpec.env.NODE_OPTIONS, undefined, 'an unlisted repo gets no project env');
    assert.equal(fs.existsSync(path.join(realUnlisted, MARKER)), false, 'and its .ctm.json never ran');
    const unlistedHook = await dispatchHook(realUnlisted, reader);
    assert.equal(unlistedHook.ran, false, 'and its .ctm-hooks.json is ignored');
    assert.equal(fs.existsSync(path.join(realUnlisted, HOOK_MARKER)), false);
  });
});
