'use strict';

// The admin write surface for the repo trust settings, and the read-only candidate list the
// one-time owner card is fed from.
//
// Three writers/readers are exercised here, with the REAL db (tests/helpers/temp-db.js) and the REAL
// authorization primitives (lib/auth-rules.js — getHttpAuthRule + authorize, the same pair
// server/parts/11-authorize-ws.js calls with { enforceStepUp: true, ingressStepUp }):
//
//   PUT /api/settings                          -> lib/api/settings-write.js  (refuses both trust keys)
//   PUT /api/admin/settings/trusted_repo_roots -> lib/api/admin-settings.js  (the ONE write path)
//   PUT /api/admin/settings/repo_trust_enforce -> lib/api/admin-settings.js  (the ONE write path)
//   GET /api/admin/repo-trust/candidates       -> lib/api/repo-trust-card.js (read only, changes nothing)
//
// The refusal rows run through a tiny gate that mirrors the production order — rule lookup, then
// authorize(), then (only if the decision is ok) the handler — so "refused => the row is unchanged" is
// an assertion about the composed path, not about the handler alone.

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
const { createMemoryRepositoryIdentity } = require('../lib/agent-memory-repository-bootstrap');
const { buildWorkspaceBindingsStatus } = require('../lib/hosted-primary-runtime');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { classifySqliteError } = require('../lib/sqlite-driver');
const { routeError } = require('../lib/route-error');

const LIST_KEY = 'trusted_repo_roots';
const ENFORCE_KEY = 'repo_trust_enforce';
const CANDIDATES_PATH = '/api/admin/repo-trust/candidates';

function fakeRes() {
  return {
    status: null,
    headers: null,
    raw: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.raw = String(text); this.body = this.raw ? JSON.parse(this.raw) : null; },
  };
}

function jsonResponse(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// The db this file drives the handlers with: the REAL cloned settings table (tests/helpers/temp-db.js
// gives the raw handle) with `db.setSetting`'s own statement and JSON encoding, plus a write log.
// `require('../db')` is deliberately absent: tools/classify-test-tier.js sends any unit-tier test that
// requires the db module to the integration tier (tests/settings-write-allowlist.test.js:56).
function createSettingsDb(base) {
  const writes = [];
  const upsert = base.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  );
  const select = base.prepare('SELECT value FROM settings WHERE key = ?');
  return {
    writes,
    setSetting(key, value) { writes.push([key, value]); upsert.run(key, JSON.stringify(value)); },
    setBackupDir(dir) { writes.push(['setBackupDir', dir]); },
    getSetting(key, fallback) {
      const row = select.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },
  };
}

async function putSettings(db, body) {
  const res = fakeRes();
  await handlePutSettings({ headers: {} }, res, {
    db,
    readBody: async () => body,
    withSqliteBusyRetry: async (fn) => fn(),
    jsonResponse,
    broadcastUiPrefs: null,
    reportRouteError: () => {},
    classifySqliteError,
    routeError,
  });
  return res;
}

async function putAdminSetting(key, value, db) {
  adminSettings.configure({
    dbModule: db,
    readJsonRequestBody: async () => ({ value }),
    sendJsonResponse: jsonResponse,
  });
  const res = fakeRes();
  await adminSettings.handlePutAdminSetting({ headers: {} }, res, new URL(`http://ctm.test/api/admin/settings/${key}`), { key });
  return res;
}

async function getCandidates(db, { listProjectRoots = async () => [] } = {}) {
  repoTrustCard.configure({
    getSetting: (key, fallback) => db.getSetting(key, fallback),
    listProjectRoots,
    sendJsonResponse: jsonResponse,
  });
  const res = fakeRes();
  await repoTrustCard.handleGetRepoTrustCandidates({ headers: {} }, res);
  return res;
}

// `stepUpFresh` is the ONE freshness notion the rule evaluator reads (lib/auth-rules/parts/01-rule.js
// authorize()). A caller who presented a stale step-up resolves to stepUpFresh:false exactly like a
// caller who never did.
const LOCAL_ADMIN = { authenticated: true, isLoopback: true, scopes: new Set(['admin', 'read', 'respond']), stepUpFresh: false };
const REMOTE_NO_STEP_UP = { authenticated: true, isLoopback: false, scopes: new Set(['admin', 'read']), stepUpFresh: false, source: 'device-token' };
const ANONYMOUS = { authenticated: false, isLoopback: false, scopes: new Set() };

/**
 * The production order for one admin write: look the rule up, authorize it, and only then dispatch
 * into lib/api/admin-settings.js. Returns the refusal instead of dispatching when the rule says no.
 */
async function adminWriteThroughGate(auth, { db, key, value, ingressStepUp = false } = {}) {
  const rule = getHttpAuthRule('PUT', `/api/admin/settings/${key}`);
  assert.ok(rule, `no auth rule for PUT /api/admin/settings/${key}`);
  const decision = authorize(auth, rule, { enforceStepUp: true, ingressStepUp });
  if (!decision.ok) return { refused: true, status: decision.status, code: decision.code, dispatched: 0 };
  const res = await putAdminSetting(key, value, db);
  return { refused: false, status: res.status, body: res.body, dispatched: 1 };
}

// A real directory under os.tmpdir(): a trust identity is a realpath, so the fixture has to exist.
// It is not a git checkout, so its repo root is the directory itself.
function mkDir(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-admin-${name}-`)));
}

test('a LOCAL caller round-trips a trusted_repo_roots add and remove through the admin route', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const repo = mkDir('local');

    const added = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: LIST_KEY, value: [repo] });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body, { ok: true, key: LIST_KEY, value: [repo] });
    assert.deepEqual(db.getSetting(LIST_KEY, null), [repo], 'the row holds exactly what was sent');

    // Remove: an empty list is a real value (the owner trusts nothing), never an absent key.
    const removed = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: LIST_KEY, value: [] });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.value, []);
    assert.deepEqual(db.getSetting(LIST_KEY, null), []);
  });
});

test('a REMOTE caller with no step-up is ADMITTED to trusted_repo_roots', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const before = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: LIST_KEY, value: [mkDir('before')] });
    assert.equal(before.status, 200, 'the local seed lands');

    const result = await adminWriteThroughGate(REMOTE_NO_STEP_UP, { db, key: LIST_KEY, value: [mkDir('evil')] });
    assert.equal(result.refused, false, 'a scoped remote admin is admitted without a passkey ceremony');
    assert.equal(result.status, 200);
    assert.equal(result.dispatched, 1);
    assert.deepEqual(db.getSetting(LIST_KEY, null), result.body.value, 'the remote write really landed');
  });
});

test('trusted_repo_roots through PUT /api/settings is 400 setting_key_admin_only and writes nothing', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const res = await putSettings(db, { [LIST_KEY]: ['/srv/evil'] });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { ok: false, code: 'setting_key_admin_only', key: LIST_KEY });
    assert.deepEqual(db.writes, [], 'a refused key must not reach db.setSetting');
    assert.equal(db.getSetting(LIST_KEY, null), null, 'the DB row is unchanged');
  });
});

test('a LOCAL caller round-trips repo_trust_enforce, and it stores a literal boolean only', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    for (const flag of [true, false]) {
      const res = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: ENFORCE_KEY, value: flag });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, key: ENFORCE_KEY, value: flag });
      assert.equal(db.getSetting(ENFORCE_KEY, null), flag);
    }
    // The flag is never the string form of itself: a JSON-encoded "true" is refused, not coerced.
    const asString = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: ENFORCE_KEY, value: 'true' });
    assert.equal(asString.status, 400);
    assert.equal(asString.body.error, 'expected_boolean');
    assert.equal(db.getSetting(ENFORCE_KEY, null), false, 'the refused write left the last good value');
  });
});

test('a REMOTE caller with no step-up is ADMITTED to repo_trust_enforce', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const seeds = await adminWriteThroughGate(LOCAL_ADMIN, { db, key: ENFORCE_KEY, value: true });
    assert.equal(seeds.status, 200, 'the local seed lands');

    const result = await adminWriteThroughGate(REMOTE_NO_STEP_UP, { db, key: ENFORCE_KEY, value: false });
    assert.equal(result.refused, false);
    assert.equal(result.status, 200);
    assert.equal(result.dispatched, 1);
    assert.equal(db.getSetting(ENFORCE_KEY, null), false, 'a remote caller with no step-up can turn enforcement off');
  });
});

test('repo_trust_enforce through PUT /api/settings is 400 setting_key_admin_only and writes nothing', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const res = await putSettings(db, { [ENFORCE_KEY]: true });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { ok: false, code: 'setting_key_admin_only', key: ENFORCE_KEY });
    assert.deepEqual(db.writes, []);
    assert.equal(db.getSetting(ENFORCE_KEY, null), null);
  });
});

test('an unauthenticated caller is 401 on both admin trust keys and nothing is written', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    for (const key of [LIST_KEY, ENFORCE_KEY]) {
      const result = await adminWriteThroughGate(ANONYMOUS, { db, key, value: key === LIST_KEY ? [] : true });
      assert.equal(result.refused, true);
      assert.equal(result.status, 401);
      assert.equal(result.code, 'unauthorized');
      assert.equal(result.dispatched, 0);
      assert.equal(db.getSetting(key, null), null);
    }
  });
});

test('GET /api/admin/repo-trust/candidates changes nothing and reports the trust state', async () => {
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const repo = mkDir('candidate');
    // The card always offers CTM's own checkout first (trustedRepos.proposedSeed() — nothing is
    // written by it), then the registered projects, then whatever the stored list already holds.
    const seed = trustedRepos.proposedSeed();
    const roots = (payload) => payload.candidates.map((row) => row.root);

    // Enforcement off (the flag is absent everywhere today): the stored list is empty, nothing gated.
    const off = await getCandidates(db, { listProjectRoots: async () => [repo] });
    assert.equal(off.status, 200);
    assert.equal(off.body.ok, true);
    assert.equal(off.body.enforce, false);
    assert.equal(off.body.answered, false);
    assert.deepEqual(off.body.listed, []);
    assert.deepEqual(roots(off.body), [...seed, repo]);
    assert.deepEqual(off.body.candidates[0].sources, ['ctm'], "CTM's own checkout names its source");
    assert.deepEqual(off.body.candidates[seed.length].sources, ['project']);
    assert.equal(off.body.candidates[seed.length].listed, false);

    // The flag alone, with no list: still not enforcing (the incident shape is never "trust nothing").
    await adminWriteThroughGate(LOCAL_ADMIN, { db, key: ENFORCE_KEY, value: true });
    const flagOnly = await getCandidates(db);
    assert.equal(flagOnly.body.enforce, false);

    // Flag + list: enforcing, and the stored root is reported as already trusted.
    await adminWriteThroughGate(LOCAL_ADMIN, { db, key: LIST_KEY, value: [repo] });
    const enforcing = await getCandidates(db);
    assert.equal(enforcing.body.enforce, true);
    assert.deepEqual(enforcing.body.listed, [repo]);
    assert.equal(enforcing.body.candidates.find((row) => row.root === repo).listed, true);

    // A read changes nothing: no write reached the settings table, and the card's marker is still unset.
    assert.deepEqual(db.writes.map(([key]) => key), [ENFORCE_KEY, LIST_KEY], 'the read added no write');
    assert.equal(db.getSetting(repoTrustCard.CARD_ANSWERED_KEY, null), null, 'the card never answers itself');

    // A project reader that throws is reported and the route still answers with the seed + stored list.
    const broken = await getCandidates(db, { listProjectRoots: async () => { throw new Error('worker unavailable'); } });
    assert.equal(broken.status, 200);
    assert.deepEqual(roots(broken.body), [...seed, repo], 'the stored list still reaches the card');
  });
});

test('the candidates route flags a migrated home that never chose, and never writes or enables', async () => {
  const LAST_BOOT = repoTrustCard.LAST_BOOT_KEY;
  const ANSWERED = repoTrustCard.CARD_ANSWERED_KEY;

  // (1) FRESH: no boot marker (and no choice) — nothing flagged, nothing written.
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    const res = await getCandidates(db);
    assert.equal(res.body.migrated, false, 'a home that never booted is not migrated');
    assert.equal(res.body.needsAnswer, false, 'a fresh home is not flagged');
    assert.deepEqual(db.writes, [], 'the read writes nothing');
  });

  // (2) MIGRATED, never chose: `ctm_last_boot_at` present, no trust key, no marker — FLAGGED, still off.
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    db.setSetting(LAST_BOOT, '2026-11-14T08:00:00.000Z'); // a migrated/cut-over home carries its settings table
    const writesBefore = db.writes.length;
    const res = await getCandidates(db);
    assert.equal(res.body.migrated, true);
    assert.equal(res.body.needsAnswer, true, 'a migrated home with no answer is flagged');
    assert.equal(res.body.enforce, false, 'the flag is a read: enforcement stays off');
    assert.equal(res.body.answered, false);
    assert.equal(db.writes.length, writesBefore, 'the read added no write');
    assert.equal(db.getSetting(ENFORCE_KEY, null), null, 'repo_trust_enforce stays ABSENT');
  });

  // (3) MIGRATED with an explicit prior choice — `repo_trust_enforce` present (false OR true), or the
  // answered marker — is never re-prompted and never rewritten.
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    db.setSetting(LAST_BOOT, '2026-11-14T08:00:00.000Z');
    db.setSetting(ENFORCE_KEY, false); // the owner's own "no" — a CHOICE, not "unset"
    const writesBefore = db.writes.length;
    const res = await getCandidates(db);
    assert.equal(res.body.migrated, true);
    assert.equal(res.body.needsAnswer, false, 'a stored false is an answer');
    assert.equal(db.writes.length, writesBefore, 'nothing rewritten');
    assert.equal(db.getSetting(ENFORCE_KEY, null), false, 'the stored false is preserved');
  });
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    db.setSetting(LAST_BOOT, '2026-11-14T08:00:00.000Z');
    db.setSetting(ENFORCE_KEY, true);
    db.setSetting(LIST_KEY, [mkDir('trusted')]);
    const res = await getCandidates(db);
    assert.equal(res.body.needsAnswer, false, 'enforce true is an answer');
    assert.equal(res.body.enforce, true);
  });
  await withClonedDb(async (base) => {
    const db = createSettingsDb(base);
    db.setSetting(LAST_BOOT, '2026-11-14T08:00:00.000Z');
    db.setSetting(ANSWERED, true); // dismissed via "Not now" — the marker alone is an answer
    const res = await getCandidates(db);
    assert.equal(res.body.migrated, true);
    assert.equal(res.body.needsAnswer, false, 'the answered marker alone is an answer');
    assert.equal(res.body.answered, true);
  });

  // (4) A settings read that throws must NOT flag the card (degrade-open: "not set" is not "needs you").
  const res = fakeRes();
  repoTrustCard.configure({
    getSetting: () => { throw new Error('db down'); },
    listProjectRoots: async () => [],
    sendJsonResponse: jsonResponse,
  });
  await repoTrustCard.handleGetRepoTrustCandidates({ headers: {} }, res);
  assert.equal(res.body.needsAnswer, false, 'an unreadable store flags nothing');
});

test('the candidates route has an admin read rule — no step-up, no mutation', () => {
  const rule = getHttpAuthRule('GET', CANDIDATES_PATH);
  assert.ok(rule, 'the candidates row must exist');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, false, 'a GET that changes nothing is not a mutation');
  assert.equal(rule.stepUp, 'never');
  // A remote admin may read it (a read reveals nothing a writer of the trust list cannot see); an
  // anonymous caller may not, and the rule is not claimed by the generic settings row.
  const decision = authorize(REMOTE_NO_STEP_UP, rule, { enforceStepUp: true });
  assert.equal(decision.ok, true, 'a remote admin read needs no step-up');
  const anon = authorize(ANONYMOUS, rule, { enforceStepUp: true });
  assert.equal(anon.ok, false);
  assert.equal(anon.status, 401);
  assert.notEqual(getHttpAuthRule('GET', CANDIDATES_PATH), getHttpAuthRule('GET', '/api/settings'));
});

// -------------------------------------------------------------------------------------------------
// root-facts SWR + bindings memo.
//
// These tests COUNT sync fs calls (deterministic), never wall-clock. The unit-tier test-file-count
// ratchet is at its ceiling, so these live here rather than in their own new files.
//
// The fixtures are hand-built git markers — a `.git` DIR with HEAD/objects/refs/config, and for a
// linked worktree the pointer file plus the admin dir's commondir/gitdir pair. lib/trusted-repos.js
// resolves a repo root and its `origin` remote by READING exactly those files and never spawns git,
// so no child_process is needed and these stay in the unit tier.

const SWR_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-swr-')));

// A directory that reads as a git checkout WITH an `origin` remote: `.git/HEAD`, `objects/`, `refs/`
// and a `config` carrying `[remote "origin"] url = …`. Its repo root is the directory itself.
function mkGitCheckout(name, originUrl) {
  const dir = path.join(SWR_ROOT, name);
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'refs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeOriginConfig(dir, originUrl);
  return fs.realpathSync(dir);
}

function writeOriginConfig(dir, originUrl) {
  fs.writeFileSync(path.join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
}

// A registered LINKED WORKTREE of `root` — the exact three-file shape git writes and that
// `_registeredCommonDir` requires both halves of (tests/trusted-repos-upgrade.test.js:136).
function linkWorktreeOf(root, name) {
  const wt = path.join(SWR_ROOT, `${path.basename(root)}-${name}`);
  const admin = path.join(root, '.git', 'worktrees', name);
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${admin}\n`);
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(wt, '.git')}\n`);
  return fs.realpathSync(wt);
}

// Count the three sync fs entry points the identity path reaches, over ONE thunk. lib/trusted-repos.js
// and lib/session-workspace-binding.js look the function up on the `fs` object at CALL time, so
// replacing the property here is observed by them.
function countSyncFs(fn) {
  const real = { lstatSync: fs.lstatSync, readFileSync: fs.readFileSync, realpathSync: fs.realpathSync };
  const counts = { lstat: 0, read: 0, realpath: 0 };
  fs.lstatSync = (...args) => { counts.lstat += 1; return real.lstatSync(...args); };
  fs.readFileSync = (...args) => { counts.read += 1; return real.readFileSync(...args); };
  fs.realpathSync = (...args) => { counts.realpath += 1; return real.realpathSync(...args); };
  try {
    return { counts, value: fn() };
  } finally {
    fs.lstatSync = real.lstatSync;
    fs.readFileSync = real.readFileSync;
    fs.realpathSync = real.realpathSync;
  }
}

// Run `fn` with CTM_TRUSTED_REPO_SWR set to `value` (undefined => unset, i.e. the source default),
// restoring the prior value afterwards. The flag is read fresh per call (lib/env-flags.js boolFlag),
// so a runtime flip is observed by lib/trusted-repos.js without a reload.
function withSwrFlag(value, fn) {
  const prior = process.env.CTM_TRUSTED_REPO_SWR;
  if (value === undefined) delete process.env.CTM_TRUSTED_REPO_SWR;
  else process.env.CTM_TRUSTED_REPO_SWR = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.CTM_TRUSTED_REPO_SWR;
    else process.env.CTM_TRUSTED_REPO_SWR = prior;
  }
}

// The default instance/remote Set these fixtures register.
function mkThreeRoots() {
  return {
    a: mkGitCheckout('t-a', 'git@github.com:o/a.git'),
    b: mkGitCheckout('t-b', 'git@github.com:o/b.git'),
    c: mkGitCheckout('t-c', 'git@github.com:o/c.git'),
  };
}

test.after(() => {
  trustedRepos._reset();
  fs.rmSync(SWR_ROOT, { recursive: true, force: true });
});

test('warm repoRootOf/originRemoteUrlOf calls do ZERO sync fs (flag ON)', () => {
  const { a, b, c } = mkThreeRoots();
  const wt = linkWorktreeOf(a, 'wt');
  const dirs = [a, b, c, wt];
  trustedRepos._reset();
  withSwrFlag(undefined, () => {
    // One COLD pass computes each never-seen root once on main and fills the realpath memo.
    for (const dir of dirs) { trustedRepos.repoRootOf(dir); trustedRepos.originRemoteUrlOf(dir); }
    const { counts } = countSyncFs(() => {
      for (let i = 0; i < 100; i++) {
        for (const dir of dirs) {
          trustedRepos.repoRootOf(dir);
          trustedRepos.originRemoteUrlOf(dir);
        }
      }
    });
    assert.deepEqual(counts, { lstat: 0, read: 0, realpath: 0 },
      'a warm call must perform ZERO sync fs on the main thread');
    // Outputs are still today's: the repo root and the actual `origin` remote.
    assert.equal(trustedRepos.repoRootOf(a), a);
    assert.equal(trustedRepos.originRemoteUrlOf(a), 'git@github.com:o/a.git');
    assert.equal(trustedRepos.repoRootOf(wt), a, 'a linked worktree resolves to the main checkout root');
    assert.equal(trustedRepos.originRemoteUrlOf(wt), 'git@github.com:o/a.git');
  });
  trustedRepos._reset();
});

test("CTM_TRUSTED_REPO_SWR=0 reproduces today's uncached origin counts", () => {
  const { a, b, c } = mkThreeRoots();
  const dirs = [a, b, c];
  trustedRepos._reset();
  withSwrFlag('0', () => {
    for (const dir of dirs) { trustedRepos.repoRootOf(dir); trustedRepos.originRemoteUrlOf(dir); }
    const { counts } = countSyncFs(() => {
      for (const dir of dirs) { trustedRepos.repoRootOf(dir); trustedRepos.originRemoteUrlOf(dir); }
    });
    // Flag off: the repo-root memo is warm (0 lstat), the origin read walks the `.git`
    // marker chain and reads `config` for EVERY root — today's counts (≈3 lstat + 1 read per root).
    assert.equal(counts.lstat, dirs.length * 3,
      `flag off must show today's uncached origin lstat walk (got ${counts.lstat} for ${dirs.length} roots)`);
    assert.equal(counts.read, dirs.length,
      `flag off must show today's uncached config read (got ${counts.read} for ${dirs.length} roots)`);
    assert.equal(counts.realpath, 0, 'realpathOf is memoised either way');
  });
  trustedRepos._reset();
});

test('the identity resolver warm path does zero sync fs (50 resolutions)', () => {
  const { a, b, c } = mkThreeRoots();
  const roots = [a, b, c];
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: (key, dflt) => (key === LIST_KEY ? roots : dflt) });
  try {
    const parses = [];
    const identity = createMemoryRepositoryIdentity({
      runtime: { gitSnapshot: () => null, describeSession: () => null },
      env: {},
      instanceId: 'host-a',
      trustedRepos,
      // Count only the SETTING-path parses (the env spelling carries no lines here).
      bindingsParser: (opts) => {
        if (opts.env && opts.env.CTM_WORKSPACE_BINDINGS !== undefined) parses.push(opts.env.CTM_WORKSPACE_BINDINGS);
        return buildWorkspaceBindingsStatus(opts);
      },
    });
    const session = { id: 's1' };
    identity.resolution(session); // warm-up: fills the realpath cache, _rootFacts and the bindings memo
    const { counts } = countSyncFs(() => {
      for (let i = 0; i < 50; i++) identity.resolution(session);
    });
    assert.deepEqual(counts, { lstat: 0, read: 0, realpath: 0 },
      'a warm identity resolution must perform ZERO sync fs (the identity reads become fs-free)');
  } finally {
    trustedRepos._reset();
  }
});

test('removing a root from the setting is reflected by the very next listTrusted() call', () => {
  const { a, b, c } = mkThreeRoots();
  let list = [a, b, c];
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: (key, dflt) => (key === LIST_KEY ? list.slice() : dflt) });
  try {
    assert.deepEqual(trustedRepos.listTrusted(), [a, b, c]);
    // Revoke `c` — NO clock advance, NO cache flush: the list is read live on every call.
    list = [a, b];
    assert.deepEqual(trustedRepos.listTrusted(), [a, b], 'a revocation is immediate (the trust LIST is never cached)');
  } finally {
    trustedRepos._reset();
  }
});

test('a stale entry serves the OLD value with 0 fs and dispatches exactly ONE refresh', async () => {
  const { a } = mkThreeRoots();
  trustedRepos._reset();
  try {
    let clock = 1_000_000;
    const dispatches = [];
    let resolveRefresh = null;
    trustedRepos.configureRootFactsRefresh({
      refresh: (reals) => {
        dispatches.push(reals.slice());
        return new Promise((res) => { resolveRefresh = res; });
      },
    });
    const cold = trustedRepos.rootFactsOf(a, { clock: () => clock });
    assert.equal(cold.originUrl, 'git@github.com:o/a.git', 'the cold read computed the current value');

    clock += 60_001; // past ROOT_MEMO_TTL_MS (60_000)
    const stale = countSyncFs(() => {
      const value = trustedRepos.rootFactsOf(a, { clock: () => clock });
      // Three CONCURRENT stale calls for one root must dispatch at most one refresh.
      trustedRepos.rootFactsOf(a, { clock: () => clock });
      trustedRepos.rootFactsOf(a, { clock: () => clock });
      return value;
    });
    assert.equal(stale.value.originUrl, 'git@github.com:o/a.git', 'the STALE value is served');
    assert.deepEqual(stale.counts, { lstat: 0, read: 0, realpath: 0 },
      'a stale serve performs ZERO sync fs — the refresh goes off-thread');
    assert.equal(dispatches.length, 1, 'exactly one refresh in flight per root');

    // The refresh resolves with the NEW value; the next call serves it.
    resolveRefresh({ [a]: { repoRoot: a, originUrl: 'git@github.com:o/new.git' } });
    await new Promise((resolve) => setImmediate(resolve));
    const fresh = trustedRepos.rootFactsOf(a, { clock: () => clock });
    assert.equal(fresh.originUrl, 'git@github.com:o/new.git', 'after the refresh resolves, the NEW value is served');
  } finally {
    trustedRepos._reset();
  }
});

test('a failed refresh keeps the stale value, does no fs, and the next stale call retries', async () => {
  const { a } = mkThreeRoots();
  trustedRepos._reset();
  try {
    let clock = 2_000_000;
    let dispatches = 0;
    trustedRepos.configureRootFactsRefresh({
      refresh: () => {
        dispatches += 1;
        // A read-pool op that rejects (a pool timeout arrives as a rejection — the op has no timer of
        // its own to invent; the client's bounded wait is what surfaces here).
        return Promise.reject(Object.assign(new Error('read pool timed out'), { code: 'CTM_READ_POOL_TIMEOUT' }));
      },
    });
    trustedRepos.rootFactsOf(a, { clock: () => clock }); // cold
    clock += 60_001;
    const stale = countSyncFs(() => trustedRepos.rootFactsOf(a, { clock: () => clock }));
    assert.equal(stale.value.originUrl, 'git@github.com:o/a.git', 'the stale value survives a failed refresh');
    assert.deepEqual(stale.counts, { lstat: 0, read: 0, realpath: 0 }, 'no main-thread fs on the stale path');
    assert.equal(dispatches, 1, 'the first stale call dispatched a refresh');
    await new Promise((resolve) => setImmediate(resolve)); // let the rejection settle (in-flight cleared)
    const next = trustedRepos.rootFactsOf(a, { clock: () => clock });
    assert.equal(next.originUrl, 'git@github.com:o/a.git', 'the stale value is still served');
    assert.equal(dispatches, 2, 'the following stale call dispatches a NEW refresh');

    // A dispatcher that THROWS synchronously is the same outcome: the stale value is kept and the
    // next stale call is eligible again.
    trustedRepos.configureRootFactsRefresh({ refresh: () => { throw new Error('dispatch failed'); } });
    clock += 60_001;
    assert.equal(trustedRepos.rootFactsOf(a, { clock: () => clock }).originUrl, 'git@github.com:o/a.git');
    assert.equal(trustedRepos.rootFactsOf(a, { clock: () => clock }).originUrl, 'git@github.com:o/a.git',
      'a throwing dispatcher never surfaces to the caller');
  } finally {
    trustedRepos._reset();
  }
});

test('N resolutions parse once per distinct lines string; a changed root list re-parses', () => {
  const { a, b, c } = mkThreeRoots();
  let list = [a, b, c];
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: (key, dflt) => (key === LIST_KEY ? list.slice() : dflt) });
  try {
    const parses = [];
    const identity = createMemoryRepositoryIdentity({
      runtime: { gitSnapshot: () => null, describeSession: () => null },
      env: {},
      instanceId: 'host-b',
      trustedRepos,
      bindingsParser: (opts) => {
        if (opts.env && opts.env.CTM_WORKSPACE_BINDINGS !== undefined) parses.push(opts.env.CTM_WORKSPACE_BINDINGS);
        return buildWorkspaceBindingsStatus(opts);
      },
    });
    const session = { id: 's1' };
    // 9 resolutions against the SAME 3-root setting (the /repositories shape: one per entry) parse ONCE.
    for (let i = 0; i < 9; i++) identity.resolution(session);
    assert.equal(parses.length, 1, 'the identical lines string is parsed exactly once');
    assert.equal(new Set(parses).size, 1, 'exactly one distinct lines string was parsed');

    // A revocation changes the lines string, hence the memo key — no stale binding survives it.
    list = [a, b];
    identity.resolution(session);
    assert.equal(parses.length, 2, 'a changed root list is a NEW lines string and re-parses');
    assert.notEqual(parses[0], parses[1], 'the revoked list produced a different lines string');
  } finally {
    trustedRepos._reset();
  }
});

test('repoRootOf/originRemoteUrlOf/listTrusted/isTrustedConfigDir agree with the flag ON and OFF', () => {
  const { a, b, c } = mkThreeRoots();
  const wt = linkWorktreeOf(a, 'wt');
  const sample = [a, b, c, wt, path.join(a, '.git')];
  const roots = [a, b, c];
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: (key, dflt) => (key === LIST_KEY ? roots.slice() : dflt) });
  try {
    const collect = () => ({
      facts: sample.map((dir) => ({ repoRoot: trustedRepos.repoRootOf(dir), origin: trustedRepos.originRemoteUrlOf(dir) })),
      list: trustedRepos.listTrusted(),
      trusted: sample.map((dir) => trustedRepos.isTrustedConfigDir(dir)),
    });
    const on = withSwrFlag(undefined, () => { trustedRepos._resetRootFactsForTest(); return collect(); });
    const off = withSwrFlag('0', () => { trustedRepos._resetRootFactsForTest(); return collect(); });
    assert.deepEqual(on, off, 'the flag changes only the CACHING, never the returned values');
  } finally {
    trustedRepos._reset();
  }
});
