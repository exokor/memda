'use strict';

// The one-time repo-trust card's decision path, end to end over the settings table:
// three
// registered projects, the trust list absent, and the card's two answers.
//
// What this file pins:
//   * the candidates route offers CTM's own checkout plus every registered project, nothing selected,
//     `listed: []` while the list has never been written;
//   * NOT NOW writes the marker only — the trust list is still ABSENT afterwards, not `[]`, the flag is
//     still absent, and every config dir is trusted (nothing is ignored);
//   * CONFIRM writes the list, THEN `repo_trust_enforce: true`, THEN the marker: the stored list is
//     EXACTLY the selected repo realpath, its linked worktree is trusted through it (trust identity is
//     the repo root) and an unlisted repo's `.ctm.json` env / `.ctm-hooks.json` hook is ignored;
//   * a stored WORKTREE entry is offered as its repo root, so the card can normalise it.
//
// The fixtures are hand-built git markers — `.git/HEAD` plus `objects/`, and for a linked worktree the
// pointer file plus the admin dir's `commondir`/`gitdir` pair. lib/trusted-repos.js resolves a repo
// root by READING exactly those files and never spawns git, so this file needs no child_process and
// stays in the unit tier. tests-integration/trusted-repos-upgrade.test.js builds the same shapes with a
// real `git init` + `git worktree add`, and spawns, for the enforcement case.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const { handlePutSettings } = require('../lib/api/settings-write');
const adminSettings = require('../lib/api/admin-settings');
const repoTrustCard = require('../lib/api/repo-trust-card');
const trustedRepos = require('../lib/trusted-repos');
const { classifySqliteError } = require('../lib/sqlite-driver');
const { routeError } = require('../lib/route-error');

const SETUP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-upgrade-')));

// --- the settings table the two real handlers write -------------------------------------------------

function createSettingsDb(base) {
  const writes = [];
  const upsert = base.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  );
  const select = base.prepare('SELECT value FROM settings WHERE key = ?');
  return {
    writes,
    setSetting(key, value) { writes.push([key, value]); upsert.run(key, JSON.stringify(value)); },
    getSetting(key, fallback) {
      const row = select.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },
  };
}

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

// The card's write plan, executed one request at a time through the SAME handlers the two routes
// dispatch into: the admin route for the trust list, PUT /api/settings for the `ui_` marker. A failed
// step stops the plan, exactly as the card does (the marker is never set over a failed list write).
async function runPlan(requests, db) {
  adminSettings.configure({
    dbModule: db,
    readJsonRequestBody: async (req) => req.body,
    sendJsonResponse: jsonResponse,
  });
  const responses = [];
  for (const request of requests) {
    const res = fakeRes();
    if (request.path.indexOf('/api/admin/settings/') === 0) {
      const key = request.path.slice('/api/admin/settings/'.length);
      await adminSettings.handlePutAdminSetting({ headers: {}, body: request.body }, res, new URL(`http://ctm.test${request.path}`), { key });
    } else {
      await handlePutSettings({ headers: {}, body: request.body }, res, {
        db,
        readBody: async (req) => req.body,
        withSqliteBusyRetry: async (fn) => fn(),
        jsonResponse,
        broadcastUiPrefs: null,
        reportRouteError: () => {},
        classifySqliteError,
        routeError,
      });
    }
    responses.push(res);
    if (res.status !== 200) break;
  }
  return responses;
}

async function readCard(db, projectRoots) {
  repoTrustCard.configure({
    getSetting: (key, fallback) => db.getSetting(key, fallback),
    listProjectRoots: async () => projectRoots,
    sendJsonResponse: jsonResponse,
  });
  const res = fakeRes();
  await repoTrustCard.handleGetRepoTrustCandidates({ headers: {} }, res);
  assert.equal(res.status, 200);
  return res.body;
}

// --- git-shaped fixtures ----------------------------------------------------------------------------

function makeDir(name) {
  const dir = path.join(SETUP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

// A directory that reads as a git checkout: a `.git` DIR holding HEAD and objects/ (lib/trusted-repos.js
// `_isGitDir`). Its repo root is the directory itself.
function mkRepo(name) {
  const dir = makeDir(name);
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return dir;
}

// A registered LINKED WORKTREE of `root`: `<root>/.git/worktrees/<name>/{commondir,gitdir}` plus the
// worktree's own `.git` pointer file — the exact three-file shape git writes, and the shape
// `_registeredCommonDir` requires both halves of.
function linkWorktree(root, name) {
  const wt = makeDir(`${path.basename(root)}-${name}`);
  const admin = path.join(root, '.git', 'worktrees', name);
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${admin}\n`);
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(wt, '.git')}\n`);
  return wt;
}

test.after(() => {
  trustedRepos._reset();
  fs.rmSync(SETUP_ROOT, { recursive: true, force: true });
});

test('with no list written, the card offers CTM plus the three projects, nothing selected', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const [one, two, three] = [mkRepo('proj-one'), mkRepo('proj-two'), mkRepo('proj-three')];
    linkWorktree(one, 'wt-one');

    const payload = await readCard(db, [one, two, three]);
    assert.equal(payload.ok, true);
    assert.equal(payload.enforce, false, 'the enforcement flag is absent, so nothing is gated');
    assert.equal(payload.answered, false, 'the card has not been answered yet');
    assert.deepEqual(payload.listed, [], 'the list was never written — ABSENT, never []');
    assert.deepEqual(
      payload.candidates.map((row) => row.root),
      [...trustedRepos.proposedSeed(), one, two, three],
      "CTM's own checkout first, then the three registered projects, each as its repo root",
    );
    for (const row of payload.candidates) {
      assert.equal(row.listed, false, `${row.root} is not trusted yet`);
    }
    assert.deepEqual(payload.candidates[trustedRepos.proposedSeed().length].sources, ['project']);
    assert.equal(db.getSetting(trustedRepos.SETTING_KEY, null), null, 'reading the card wrote nothing');
  });
});

test('NOT NOW writes the marker only — the list and the flag stay absent, nothing is ignored', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const one = mkRepo('dismiss-one');

    const payload = await readCard(db, [one]);
    const responses = await runPlan(cardModule().dismissRequests(cardModule().buildRows(payload)), db);
    assert.deepEqual(responses.map((res) => res.status), [200]);
    assert.equal(db.getSetting(repoTrustCard.CARD_ANSWERED_KEY, null), true, 'the marker is set');
    assert.equal(db.getSetting(trustedRepos.SETTING_KEY, null), null, 'the list is untouched — still absent');
    assert.equal(db.getSetting(trustedRepos.ENFORCE_KEY, null), null, 'enforcement is never written by the card');

    // Both keys absent is the "nothing changes" state: every config dir is trusted, so nothing is ignored.
    const reader = (key, fallback) => db.getSetting(key, fallback);
    assert.equal(trustedRepos.isEnforcing(reader), false);
    assert.equal(trustedRepos.isTrustedConfigDir(one, reader), true, 'nothing is ignored while the flag is absent');

    const after = await readCard(db, [one]);
    assert.equal(after.answered, true, 'the card does not come back');
    assert.deepEqual(after.listed, []);
  });
});

test('CONFIRM stores exactly the selected realpath AND turns enforcement on, so only it runs config', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const one = mkRepo('confirm-one');
    const two = mkRepo('confirm-two');
    const wt = linkWorktree(one, 'confirm-wt');
    assert.equal(trustedRepos.repoRootOf(wt), one, 'the worktree resolves to its main working tree');

    const payload = await readCard(db, [one, two]);
    // The card's own pre-selection rule: nothing is ticked except what is already listed (nothing is).
    const rows = cardModule().buildRows(payload);
    assert.deepEqual(rows.map((row) => row.checked), [false, false, false]);
    rows[1].checked = true; // the second row is `one` (the seed is row 0)

    // The plan, in order: the list, then the flag, then the marker.
    const plan = cardModule().confirmRequests(rows);
    assert.deepEqual(plan.map((request) => request.path), [
      '/api/admin/settings/trusted_repo_roots',
      '/api/admin/settings/repo_trust_enforce',
      '/api/settings',
    ]);
    const responses = await runPlan(plan, db);
    assert.deepEqual(responses.map((res) => res.status), [200, 200, 200], 'the list, the flag, then the marker');
    assert.deepEqual(db.getSetting(trustedRepos.SETTING_KEY, null), [one], 'exactly the selected repo realpath');
    assert.equal(db.getSetting(trustedRepos.ENFORCE_KEY, null), true, 'Confirm turned repo trust ON');
    assert.equal(db.getSetting(repoTrustCard.CARD_ANSWERED_KEY, null), true);

    // Enforcement is real, through the ONE predicate every gate calls: the listed repo — and a linked
    // worktree of it (trust identity is the repo root) — runs its `.ctm.json` env / `.ctm-hooks.json`
    // hook, and an unlisted repo is ignored.
    const reader = (key, fallback) => db.getSetting(key, fallback);
    assert.equal(trustedRepos.isEnforcing(reader), true);
    assert.equal(trustedRepos.isTrustedConfigDir(wt, reader), true, 'the listed repo covers its linked worktree');
    assert.equal(trustedRepos.isTrustedConfigDir(two, reader), false, 'the unlisted repo is ignored');

    const stored = db.getSetting(trustedRepos.SETTING_KEY, []);
    assert.equal(trustedRepos.isTrustedInList(wt, { enforce: true, state: 'list', list: stored }), true);
    assert.equal(trustedRepos.isTrustedInList(two, { enforce: true, state: 'list', list: stored }), false);

    const after = await readCard(db, [one, two]);
    assert.equal(after.answered, true);
    assert.equal(after.enforce, true, 'the route reports enforcement ON after Confirm');
    assert.deepEqual(after.listed, [one], 'the stored list is reported normalised');
    assert.equal(after.candidates.find((row) => row.root === one).listed, true);
    assert.equal(after.candidates.find((row) => row.root === two).listed, false);
  });
});

test('a stored WORKTREE entry is offered as its repo root, so the card can normalise it', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const one = mkRepo('stored-one');
    const wt = linkWorktree(one, 'stored-wt');

    // The owner (or an older tool) stored the WORKTREE path itself.
    await runPlan([{ method: 'PUT', path: `/api/admin/settings/${trustedRepos.SETTING_KEY}`, body: { value: [wt] } }], db);
    assert.deepEqual(db.getSetting(trustedRepos.SETTING_KEY, null), [wt], 'the raw row keeps the worktree path');

    const payload = await readCard(db, [one]);
    assert.deepEqual(payload.listed, [one], 'the card normalises the stored entry to its repo root');
    assert.equal(payload.candidates.find((row) => row.root === one).listed, true);
    assert.ok(
      payload.candidates.every((row) => row.root !== wt),
      'the worktree is never offered as a second, separate identity',
    );
    // Writing the card's answer back replaces the worktree entry with the root.
    const rows = cardModule().buildRows(payload);
    rows.find((row) => row.root === one).checked = true;
    await runPlan(cardModule().confirmRequests(rows), db);
    assert.deepEqual(db.getSetting(trustedRepos.SETTING_KEY, null), [one]);
  });
});

// The card module is a browser classic script (public/js/setup-repo-trust-card.js) — the same
// UMD-sibling shape as public/js/setup-private-services-*.js, so Node can require it directly. Loaded
// through a function so a missing/renamed asset fails HERE with a clear message.
function cardModule() {
  return require('../public/js/setup-repo-trust-card');
}
