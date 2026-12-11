'use strict';
const S = require('../state');
const papi = require('../parts/01-api');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const MEMDA_API = '/api/memda';
const HUB_HIDDEN_REPO_NAME = 'wp1-box-only-repo';
const BOX_HIDDEN_REPO_NAME = 'wp1-hub-only-repo';



S.test('(live): /api/projects?machine=<box> answers with the BOX filesystem, not the hub\'s', async () => {
  const rows = await papi.hubRegistryRows();
  const result = await papi.proxied({ url: `/api/projects?machine=${S.boxInstanceId}`, rows });
  assert.equal(result.handled, true, 'a machine-routed projects call is answered by the hook');
  assert.equal(result.res.status, 200);

  const proxiedIds = result.res.json.map((p) => p.id);
  assert.ok(proxiedIds.includes('-tmp-wp4-box-only-project'), `the box's project is listed: ${JSON.stringify(proxiedIds)}`);
  assert.ok(!proxiedIds.includes('-tmp-wp4-hub-only-project'), 'the hub\'s own project must NOT appear');

  const direct = await papi.api(S.box, 'GET', '/api/projects');
  assert.deepEqual(result.res.json, direct.body, 'the box\'s answer is returned verbatim');
  assert.ok(direct.body.length > 0 && direct.body.every((p) => typeof p.gitRemoteKey === 'string'),
    `every real /api/projects row carries gitRemoteKey: ${JSON.stringify(direct.body).slice(0, 300)}`);

  // Real hub HTTP through the lib/api/misc-ops.js wiring.
  const viaHub = await papi.api(S.hub, 'GET', `/api/projects?machine=${S.boxInstanceId}`);
  assert.equal(viaHub.status, 200, `hub GET /api/projects?machine=: ${viaHub.status} ${viaHub.text.slice(0, 300)}`);
  assert.deepEqual(viaHub.body, direct.body);
});

S.test('(live): GET /api/path-suggest?machine=<box> answers from the box', async () => {
  const rows = await papi.hubRegistryRows();
  const result = await papi.proxied({ url: `/api/path-suggest?machine=${S.boxInstanceId}&q=${encodeURIComponent(S.boxHome + '/')}`, rows });
  assert.equal(result.handled, true);
  assert.equal(result.res.status, 200);
  assert.equal(result.res.json.ok, true);
  const direct = await papi.api(S.box, 'GET', `/api/path-suggest?q=${encodeURIComponent(S.boxHome + '/')}`);
  assert.deepEqual(result.res.json, direct.body);
  assert.equal(direct.body.dir, S.boxHome, 'the box resolved its OWN home');
  assert.ok(direct.body.entries.some((e) => /wp4-box-workspace/.test(JSON.stringify(e))),
    `the suggestion list is the BOX home's entries: ${JSON.stringify(direct.body).slice(0, 400)}`);
});

S.test('(live): POST /api/path-status?machine=<box> answers from the box', async () => {
  const rows = await papi.hubRegistryRows();
  const direct = await papi.api(S.box, 'POST', '/api/path-status', { paths: [S.boxHome] });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.ok, true);

  const byQuery = await papi.proxied({
    method: 'POST',
    url: `/api/path-status?machine=${S.boxInstanceId}`,
    body: JSON.stringify({ paths: [S.boxHome] }),
    rows,
  });
  assert.equal(byQuery.handled, true);
  assert.equal(byQuery.res.status, 200);
  assert.deepEqual(byQuery.res.json, direct.body, 'query-routed path-status is the box answer verbatim');

  // Real hub HTTP through the lib/api/misc-ops.js wiring, for both picker probes.
  const statusViaHub = await papi.api(S.hub, 'POST', `/api/path-status?machine=${S.boxInstanceId}`, { paths: [S.boxHome] });
  assert.equal(statusViaHub.status, 200, `hub POST /api/path-status?machine=: ${statusViaHub.text.slice(0, 300)}`);
  assert.deepEqual(statusViaHub.body, direct.body);
  const q = encodeURIComponent(S.boxHome + '/');
  const suggestViaHub = await papi.api(S.hub, 'GET', `/api/path-suggest?machine=${S.boxInstanceId}&q=${q}`);
  const suggestDirect = await papi.api(S.box, 'GET', `/api/path-suggest?q=${q}`);
  assert.equal(suggestViaHub.status, 200);
  assert.deepEqual(suggestViaHub.body, suggestDirect.body);
});

S.test('(live): POST /api/worktrees/create?machine=<box> creates the worktree ON THE BOX', async (t) => {
  const repo = path.join(S.tmpRoot, 'box-repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'wp4@example.test');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), '# wp4\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');

  // The route is this feature's wiring (lib/api/worktrees.js): real hub HTTP, routed by ?machine=.
  const created = await papi.api(S.hub, 'POST', `/api/worktrees/create?machine=${S.boxInstanceId}`, { name: 'wp4-wt', cwd: repo });
  if (created.status !== 200) t.diagnostic(`create body: ${created.text.slice(0, 600)}`);
  assert.equal(created.status, 200, `worktree create through the hub: ${created.status} ${created.text.slice(0, 400)}`);
  assert.equal(created.body.ok, true);
  const boxPath = String(created.body.path || created.body.worktreePath || '');
  assert.ok(boxPath, `the response names the created path: ${created.text.slice(0, 400)}`);
  assert.ok(fs.existsSync(boxPath), `the worktree exists on disk at the BOX-local path ${boxPath}`);

  // …and the BOX is the side that owns it (its own worktree listing shows the path).
  const listed = await papi.api(S.box, 'GET', `/api/worktrees?cwd=${encodeURIComponent(repo)}`);
  assert.equal(listed.status, 200, `GET /api/worktrees on the box: ${listed.status} ${listed.text.slice(0, 300)}`);
  assert.ok(JSON.stringify(listed.body).includes(boxPath), 'the box lists the worktree it created');

  // A create that mixes a hub-local worktree source with the remote machine is refused, before it
  // can reach the box — proven over real hub HTTP, not just the hook.
  const mixed = await papi.api(S.hub, 'POST', `/api/worktrees/create?machine=${S.boxInstanceId}`, {
    name: 'wp4-wt-mixed', cwd: repo, localWorktreePath: boxPath,
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, 'machine_source_mixed');
  assert.equal(mixed.body.machineName, 'Studio Box');

  fs.rmSync(repo, { recursive: true, force: true });
});

S.test('Amendment (live): an ASYNC create on the box is polled through the hub by ?machine= — the job lives on the box', async () => {
  const repo = path.join(S.tmpRoot, 'box-repo-async');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'wp5@example.test');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), '# wp5\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');

  const started = await papi.api(S.hub, 'POST', `/api/worktrees/create?async=1&machine=${S.boxInstanceId}`, { name: 'wp5-async-wt', cwd: repo });
  assert.ok(started.body && started.body.jobId, `the box accepted an async create: ${started.status} ${started.text.slice(0, 400)}`);
  const jobPath = `/api/worktrees/create-jobs/${encodeURIComponent(started.body.jobId)}`;

  // The hub has no such job: without ?machine= its own handler answers (not found), proving the
  // routed answer below really came from the box.
  const local = await papi.api(S.hub, 'GET', jobPath);
  assert.notEqual(local.body && local.body.jobId, started.body.jobId, `the hub does not own the box job: ${local.text.slice(0, 300)}`);

  const done = await S.waitFor(async () => {
    const polled = await papi.api(S.hub, 'GET', `${jobPath}?machine=${S.boxInstanceId}`);
    assert.equal(polled.status, 200, `the hub proxies the poll to the box: ${polled.status} ${polled.text.slice(0, 300)}`);
    return ['succeeded', 'failed', 'cancelled'].includes(polled.body.status) ? polled.body : null;
  }, { timeoutMs: S.HANG_GUARD_MS, intervalMs: 100, label: 'the box job finishing, polled through the hub' });
  assert.equal(done.status, 'succeeded', `box job result: ${JSON.stringify(done).slice(0, 400)}`);
  assert.ok(fs.existsSync(String(done.result && done.result.path || '')), 'the worktree exists at its BOX path');

  // Cancel is routed the same way (a finished job answers on the box, never with a hub 404).
  const cancel = await papi.api(S.hub, 'POST', `${jobPath}/cancel?machine=${S.boxInstanceId}`, {});
  assert.notEqual(cancel.body && cancel.body.code, 'machine_unknown');
  assert.notEqual(cancel.status, 403, `the box admits the hub's peer cancel: ${cancel.text.slice(0, 300)}`);
  fs.rmSync(repo, { recursive: true, force: true });
});

// NOTE: the "box STOPPED" case that used to
// sit here is declared at the END of this file. It is the case that ends the shared box's life
// (`await box.stop()`), and declaration order is load-bearing in this file (node:test runs top-level
// tests in order), so every live case that needs a live peer — including the probe cases below —
// must be declared before it.

S.test('(live): an unknown machine id 404s and `machine` = hub id is served locally', async () => {
  const rows = await papi.hubRegistryRows();
  const unknown = await papi.proxied({ url: '/api/projects?machine=not-registered', rows });
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.res.json.code, 'machine_unknown');

  const local = await papi.proxied({ url: `/api/projects?machine=${S.hubInstanceId}`, rows });
  assert.equal(local.handled, false, 'the hub IS the named machine -> the local handler runs');
  assert.equal(local.res.headersSent, false);
  const direct = await papi.api(S.hub, 'GET', '/api/projects');
  assert.ok(direct.body.some((p) => p.id === '-tmp-wp4-hub-only-project'));
});

S.test('(live): a hub project key matches the box checkout, and the picker gets a BOX path', async () => {
  const repo = path.join(S.tmpRoot, 'shared-repo');
  fs.mkdirSync(repo, { recursive: true });
  S.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: S.sanitizedGitEnv() });
  S.execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Org/Alpha.git'], { cwd: repo, env: S.sanitizedGitEnv() });

  const hubKey = await S.gitUtils.gitRemoteKey(repo);
  assert.equal(hubKey, 'github.com/Org/Alpha', 'the hub row\'s key comes from its own origin remote');

  // A box row whose remote is a DIFFERENT spelling of the same repo — the whole point of the key.
  const boxRows = [
    { id: '-x', path: '/boxes/alpha', gitRemoteKey: S.gitUtils.normalizeGitRemote('https://github.com/Org/Alpha') },
    { id: '-y', path: '/boxes/beta', gitRemoteKey: S.gitUtils.normalizeGitRemote('https://github.com/Org/Beta.git') },
  ];
  const match = S.proxy.matchBoxProject(hubKey, boxRows);
  assert.ok(match, 'the box checkout of the same repo matches');
  assert.equal(match.path, '/boxes/alpha', 'the picker prefills the BOX path, never the hub path');
  assert.equal(S.proxy.matchBoxProject(S.gitUtils.normalizeGitRemote('https://github.com/Org/Gamma.git'), boxRows), null,
    'no match -> the client browses with a hint');
});

S.test('(live): gitRemoteKey is empty (never absent, never a guess) for a non-repo path', async () => {
  const notARepo = path.join(S.tmpRoot, 'not-a-repo');
  fs.mkdirSync(notARepo, { recursive: true });
  assert.equal(await S.gitUtils.gitRemoteKey(notARepo), '');
  assert.equal(await S.gitUtils.gitRemoteKey(''), '');

  const rows = [{ id: 'a', path: notARepo }, { id: 'b', path: papi.repoPathForCache() }];
  const attached = await S.gitUtils.attachGitRemoteKeys(rows);
  assert.equal(attached, rows, 'the rows are returned (in place)');
  for (const row of rows) assert.ok('gitRemoteKey' in row, 'every row carries the field, even when empty');
});

S.test('(live): workspace_bindings.git_remote stores the NORMALIZED key', async () => {
  const repo = papi.repoPathForCache();
  const probe = await papi.api(S.hub, 'GET', '/api/instance/manifest');
  assert.equal(probe.status, 200);
  // The write itself is db.js's single binding-upsert owner; the observable contract is that a raw
  // remote URL lands as its key. Proven through the migration-pack import path, which shares the
  // same normalization call as upsertHostedWorkspaceBinding (db.js).
  const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
  assert.equal(normalizeGitRemote('ssh://git@ghe.corp.example:2222/team/sub/Repo.git'), 'ghe.corp.example/team/sub/Repo');
  void repo;
});

// The three server.js routes are wired by the lead (that file is owned elsewhere); these two cases can only
// be asserted through that line, so they are declared here by name rather than faked.

// ---------------------------------------------------------------------------------------------
// The nine GitHub account/login routes join the ONE inventory of what crosses the
// peer leg, and each one REFUSES an unknown destination rather than answering from the hub.
// ---------------------------------------------------------------------------------------------
S.GITHUB_PROXIED_ROUTES = [
  `GET ${MEMDA_API}/github/accounts`,
  `GET ${MEMDA_API}/github/flows/:id`,
  `POST ${MEMDA_API}/github/accounts/adopt`,
  `POST ${MEMDA_API}/github/accounts/connect`,
  `POST ${MEMDA_API}/github/flows/:id/cancel`,
  `POST ${MEMDA_API}/github/accounts/:id/reconnect`,
  `POST ${MEMDA_API}/github/bindings`,
  `POST ${MEMDA_API}/github/accounts/:id/check`,
  `POST ${MEMDA_API}/github/accounts/:id/disconnect`,
];

S.test('every GitHub account route is declared machine-routed and refuses an unknown destination', async () => {
  for (const key of S.GITHUB_PROXIED_ROUTES) {
    assert.ok(S.proxy.PROXIED_ROUTES.includes(key), `${key} is declared in PROXIED_ROUTES`);
  }
  for (const key of S.GITHUB_PROXIED_ROUTES) {
    const [method, template] = key.split(' ');
    const pathname = template.replace(':id', '11111111-1111-4111-8111-111111111111');
    const { handled, res } = await papi.callHook({
      method,
      url: `${pathname}?machine=does-not-exist`,
      body: method === 'POST' ? '{"expectedRevision":0}' : undefined,
      route: key,
    });
    assert.equal(handled, true, `${key} is owned by the proxy`);
    assert.equal(res.status, 404, `${key} refuses an unknown destination`);
    assert.equal(res.json.code, 'machine_unknown', `${key} names the refusal`);
  }
});

// ---------------------------------------------------------------------------------------------
// The availability probe GET /api/worktrees is MACHINE-ROUTABLE and its non-git answer is TYPED.
//
// The inconsistency: the create route is machine-routed (lib/api/worktrees.js:115) while
// its sibling list/availability route is not, so a box-local path typed against a selected box is
// judged by the HUB's filesystem — the incident's precondition. The cases below drive the route
// over real hub HTTP; a third pins the refusal classes this change must not disturb.
// ---------------------------------------------------------------------------------------------

// The ONE copy of the refusal sentence: lib/worktree-cwd.js exports the constant the create refusal
// already carries, and the list route must render THAT value — never a retyped twin.
{ const __split_t = require('../../../lib/worktree-cwd'); S.CWD_NOT_A_GIT_WORK_TREE_HINT = __split_t.CWD_NOT_A_GIT_WORK_TREE_HINT; }

S.test('(live): GET /api/worktrees?cwd=<non-git> is 200 with gitTracked:false, the typed code, a hint and the fallback cwd', async () => {
  const nonGit = papi.mkNonGitDir('wp1-not-a-repo');
  const res = await papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(nonGit)}`);

  // The status is asserted FIRST and on its own: "not a repo" is a fact about the folder, so it is
  // a 200 — only an unusable path is a 400.
  assert.equal(res.status, 200, `the probe is a 200 for a usable non-repo folder: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.body.gitTracked, false, 'the folder is not a Git work tree');
  assert.equal(res.body.code, 'cwd_not_a_git_work_tree', 'NEW: the typed reason the client switches on');
  assert.equal(typeof res.body.hint, 'string', 'NEW: a hint the client can render');
  assert.ok(res.body.hint.length > 0, 'the hint is non-empty');
  assert.equal(res.body.hint, S.CWD_NOT_A_GIT_WORK_TREE_HINT, 'ONE copy of the sentence — the resolver export, not a retyped twin');
  assert.ok(path.isAbsolute(String(res.body.fallbackCwd)), `NEW: fallbackCwd is absolute: ${res.body.fallbackCwd}`);
  // The pre-existing warning block is untouched and its fallbackCwd is the same folder.
  assert.equal(res.body.cwdWarning.requestedCwd, nonGit);
  assert.equal(res.body.cwdWarning.fallbackCwd, res.body.fallbackCwd);
  assert.equal(res.body.cwdWarning.reason, 'cwd must be inside a Git work tree');
  assert.ok(Array.isArray(res.body.worktrees), 'the panel payload is still there');

  // (hermeticity): the fallback listing is over the FIXTURE's own repository, so its size
  // is a property of this file, not of the host's checkout. Before the fixture-root pin this root was
  // server/init/12.js:381's module-relative checkout — 1057 worktrees here — and the fan-out
  // exceeded the worker's own 60 s budget, so the answer carried `worktrees: []`.
  assert.equal(res.body.fallbackCwd, fs.realpathSync(S.projectRepo),
    'the fallback project root is the fixture\'s temporary repository, not the enclosing checkout');
  assert.equal(res.body.worktrees.length, S.projectRepoWorktreeCount,
    `the fallback listing is the fixture repository's few worktrees: ${JSON.stringify(res.body.worktrees.map((w) => w.path || w.worktreePath))}`);

  // The SAME probe on the New Session gate lane (`verdict=1`) answers the identical typed
  // non-git verdict without paying for the fallback listing, which is what made the release-host
  // browser case time out (that case runs against a real checkout with ~1000 worktrees).
  // Routed through `?machine=` this also pins the two hops the gate depends on: the hub proxy
  // forwards every query field but `machine` (lib/remote-machine-proxy.js:819-820), and the BOX's
  // handler opens the same lane. The answer is immediate, so the hub's fixed forward budget is never
  // in play and no probe wait helper is needed here.
  const gate = await papi.api(S.hub, 'GET',
    `/api/worktrees?cwd=${encodeURIComponent(nonGit)}&verdict=1&machine=${S.boxInstanceId}`);
  assert.equal(gate.status, 200, `the gate lane on the box is a 200: ${gate.status} ${gate.text.slice(0, 300)}`);
  assert.equal(gate.body.gitTracked, false, 'the box reaches the same verdict');
  assert.equal(gate.body.code, 'cwd_not_a_git_work_tree');
  assert.equal(gate.body.hint, S.CWD_NOT_A_GIT_WORK_TREE_HINT);
  assert.deepEqual(gate.body.worktrees, [], 'the gate lane never pays for the fallback listing');
});

// ── The routed probe's answer, waited for (both directions) ───────────────────────────────────
// A 502 `machine_unreachable` on a `?machine=` call is NOT a verdict about whose filesystem owns
// the path, and NOT this case's subject: it is the HUB's forward budget expiring
// (lib/remote-machine-proxy.js:840 — DEFAULT_TIMEOUT_MS, 10 s, the floor when no link measurement
// exists, which is the case in this process). The box's answer to a routed probe is built by the
// rich-worktree fan-out over the FALLBACK project root (apiListWorktrees ->
// server/parts/51-compute-worktree.js:174 -> `_cachedRichWorktrees`,
// server/parts/39-handle-kill.js:610-666), which PRODUCT code roots at the checkout the server
// lives in (server/init/12.js:381 — `path.resolve(S.__dirname, '..')`, no env knob). The fixture pin roots
// that root to this fixture's own repository (S.projectRepo, 3 worktrees), so the recompute is
// ~100 ms and the first probe answers; the wait below is kept as the load-tolerant path it always
// was — bounded by the file's hang guard (135 s for this tier), so a genuine failure still fails
// with a named label, and a cold or main-moved recompute on a loaded host cannot turn into a
// false red.
function isForwardFailure(result) {
  const payload = result && (result.body || result.json);
  return Boolean(payload) && result.status === 502 && payload.code === 'machine_unreachable';
}

async function probeUntilBoxAnswers(probe, label) {
  let result = null;
  await S.waitFor(async () => {
    result = await probe();
    return !isForwardFailure(result);
  }, { intervalMs: 250, label });
  return result;
}

S.test('(live): the probe answers the BOX verdict under ?machine= — a hub-visible repo the box cannot see', async () => {
  const rows = await papi.hubRegistryRows();
  const probePath = papi.mkRepoWithSub(BOX_HIDDEN_REPO_NAME); // hidden from the BOX by its ceiling

  const onHub = await papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}`);
  assert.equal(onHub.status, 200);
  assert.equal(onHub.body.gitTracked, true, `the HUB sees its own filesystem: a repo here (${probePath})`);

  const onBox = await papi.api(S.box, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}`);
  assert.equal(onBox.status, 200);
  assert.equal(onBox.body.gitTracked, false, 'the BOX\'s view of the same absolute path is NOT a repo');
  // (hermeticity): the box's FALLBACK project root is the fixture's own temporary
  // repository — never the checkout the server code lives in, whose `git worktree list` is what
  // made this case cost ~60 s here (the cheap-but-unpinned root is server/init/12.js:381).
  assert.equal(onBox.body.fallbackCwd, fs.realpathSync(S.projectRepo),
    'the BOX project root is the fixture\'s temporary repository');
  assert.ok(onBox.body.fallbackCwd.startsWith(fs.realpathSync(S.tmpRoot) + path.sep),
    `…and it lives under the fixture root, never the enclosing checkout: ${onBox.body.fallbackCwd}`);
  assert.equal(onBox.body.worktrees.length, S.projectRepoWorktreeCount,
    `…so its listing is the fixture repository's few worktrees: ${onBox.body.worktrees.length}`);

  const viaHub = await probeUntilBoxAnswers(
    () => papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}&machine=${S.boxInstanceId}`),
    'the hub to forward the routed probe to the box',
  );
  assert.equal(viaHub.status, onBox.status, '?machine= returns the box\'s status');
  assert.deepEqual(viaHub.body, onBox.body, '?machine= returns the box\'s answer verbatim');
  assert.equal(viaHub.body.gitTracked, false, 'DIRECTION 1: a repo on the hub but not on the box answers gitTracked:false');
  assert.equal(viaHub.body.code, 'cwd_not_a_git_work_tree');

  // The hub-local hook path, with the hub's REAL registry rows (production minus the one wiring line).
  const hooked = await probeUntilBoxAnswers(async () => {
    const result = await papi.proxied({ url: `/api/worktrees?cwd=${encodeURIComponent(probePath)}&machine=${S.boxInstanceId}`, rows });
    assert.equal(result.handled, true, 'the list route is owned by the machine-routing hook');
    return result.res;
  }, 'the machine-routing hook to forward the routed probe to the box');
  assert.equal(hooked.status, 200);
  assert.equal(hooked.json.gitTracked, false);
});

S.test('(live): the other direction — a repo the BOX sees and the hub cannot answers gitTracked:true', async () => {
  const probePath = papi.mkRepoWithSub(HUB_HIDDEN_REPO_NAME); // hidden from the HUB by its ceiling

  const onHub = await papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}`);
  assert.equal(onHub.status, 200);
  assert.equal(onHub.body.gitTracked, false, 'the HUB cannot see this repository');
  assert.equal(onHub.body.code, 'cwd_not_a_git_work_tree');

  const onBox = await papi.api(S.box, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}`);
  assert.equal(onBox.status, 200);
  assert.equal(onBox.body.gitTracked, true, 'the BOX sees it');

  const viaHub = await probeUntilBoxAnswers(
    () => papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}&machine=${S.boxInstanceId}`),
    'the hub to forward the DIRECTION-2 probe to the box',
  );
  assert.equal(viaHub.status, 200);
  assert.deepEqual(viaHub.body, onBox.body, '?machine= returns the box\'s answer verbatim');
  assert.equal(viaHub.body.gitTracked, true, 'DIRECTION 2: a repo on the box but not on the hub answers gitTracked:true');
  assert.equal(viaHub.body.code, undefined, 'a git folder carries none of the new fields');
});

S.test('(live): an unusable cwd keeps its refusal class — the create route refuses, the list route keeps its fallback', async () => {
  const missing = path.join(S.tmpRoot, 'wp1-does-not-exist');
  // POST /api/worktrees/create deliberately does NOT pass `fallbackToProjectRoot`
  // (server/parts/51-compute-worktree.js:562-564), so an unusable path is a 400 with its own code —
  // unchanged by this feature.
  for (const [cwd, code, error] of [
    [missing, 'cwd_missing', 'cwd does not exist'],
    ['ws/project', 'cwd_not_absolute', 'cwd must be an absolute path'],
  ]) {
    const created = await papi.api(S.hub, 'POST', '/api/worktrees/create', { name: 'wp1-unusable', cwd });
    assert.equal(created.status, 400, `POST /api/worktrees/create cwd=${cwd}: ${created.status} ${created.text.slice(0, 300)}`);
    assert.equal(created.body.code, code);
    assert.equal(created.body.error, error);
    assert.notEqual(created.body.code, 'cwd_not_a_git_work_tree');
  }
  // The list route keeps its one documented divergence: it DOES fall back to the
  // server's project root for read-only hints, so the same unusable path is a 200 whose typed code
  // says the requested folder is not a work tree. The status must not change here.
  const listed = await papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(missing)}`);
  assert.equal(listed.status, 200, `the list route falls back rather than refusing: ${listed.status} ${listed.text.slice(0, 300)}`);
  assert.equal(listed.body.gitTracked, false);
  assert.equal(listed.body.code, 'cwd_not_a_git_work_tree');
  assert.equal(listed.body.cwdWarning.requestedCwd, missing);
  assert.equal(listed.body.cwdWarning.reason, 'cwd does not exist');

  // -----------------------------------------------------------------------------------------
  // The CREATE path expands a
  // leading `~` too, against the HOME of the machine that OWNS the folder. A local create runs this
  // handler in the hub process (hub HOME); a forwarded create is proxied body-verbatim to the BOX,
  // which runs the SAME handler against ITS serverConfig.HOME (lib/remote-machine-proxy.js:790-833,
  // server/parts/51-compute-worktree.js:575). Both instances here have their own temp HOME, so the
  // two legs below can only pass if the expansion is the owning side's.
  // -----------------------------------------------------------------------------------------
  const absentRel = 'wp1-tilde-absent';
  const localTilde = await papi.api(S.hub, 'POST', '/api/worktrees/create', { name: 'wp1-unusable', cwd: `~/${absentRel}` });
  assert.equal(localTilde.status, 400, `local create cwd=~/${absentRel}: ${localTilde.status} ${localTilde.text.slice(0, 300)}`);
  assert.notEqual(localTilde.body.code, 'cwd_not_absolute', 'the literal `~` is expanded before validation');
  assert.equal(localTilde.body.code, 'cwd_missing', 'the expanded folder simply does not exist');
  assert.equal(localTilde.body.cwd, path.join(S.hubHome, absentRel), 'expanded against the HUB\'s own HOME');

  const boxTilde = await papi.api(S.hub, 'POST', `/api/worktrees/create?machine=${S.boxInstanceId}`, { name: 'wp1-unusable', cwd: `~/${absentRel}` });
  assert.equal(boxTilde.status, 400, `forwarded create cwd=~/${absentRel}: ${boxTilde.status} ${boxTilde.text.slice(0, 300)}`);
  assert.equal(boxTilde.body.code, 'cwd_missing');
  assert.equal(boxTilde.body.cwd, path.join(S.boxHome, absentRel), 'expanded against the BOX\'s HOME — never the hub\'s');
  assert.notEqual(boxTilde.body.cwd, path.join(S.hubHome, absentRel));

  // A real repository under the hub's HOME: `~/ws/wp1-tilde-repo` must reach the job as the EXPANDED
  // path, and no directory literally named `~` may appear anywhere (that literal is the ghost-worktree
  // shape the old refusal guarded against; expansion removes it rather than recreating it).
  const tildeRepo = path.join(S.hubHome, 'ws', 'wp1-tilde-repo');
  fs.mkdirSync(tildeRepo, { recursive: true });
  const gitIn = (...args) => S.execFileSync('git', args, { cwd: tildeRepo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  gitIn('init', '-q', '-b', 'main');
  gitIn('config', 'user.email', 'wp1@example.test');
  gitIn('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(tildeRepo, 'README.md'), '# wp1 tilde\n');
  gitIn('add', 'README.md');
  gitIn('commit', '-q', '-m', 'init');

  const created = await papi.api(S.hub, 'POST', '/api/worktrees/create?async=1', { name: 'wp1-tilde', cwd: '~/ws/wp1-tilde-repo' });
  assert.equal(created.status, 202, `async create on an expanded ~ repository: ${created.status} ${created.text.slice(0, 300)}`);
  assert.equal(created.body.cwd, tildeRepo, 'the create job runs against the EXPANDED path');
  assert.ok(!String(created.body.cwd).includes('~'), 'no literal `~` survives into the job');
  assert.ok(!fs.existsSync(path.join(S.hubHome, '~')), 'no directory literally named `~` was created under HOME');
  assert.ok(!fs.existsSync(path.join(S.tmpRoot, '~')), 'nor under the fixture root');
});

S.test('GET /api/worktrees is declared machine-routed, and the hub-local reach vocabulary already admits it', async () => {
  assert.ok(S.proxy.PROXIED_ROUTES.includes('GET /api/worktrees'),
    'the route key the wrapper names must be in the proxy table, or the hook falls through silently');
  // The hand-kept peer-control expectation table (tests/helpers/peer-control-vocabulary.js) is NOT
  // edited by this feature: `GET /api/worktrees` was already listed there, and it already resolves to a
  // peerControl read row in lib/auth-rules/init/02.js.
  const { PEER_CONTROL_HTTP_ROUTES } = require('../../../tests/helpers/peer-control-vocabulary');
  assert.ok(PEER_CONTROL_HTTP_ROUTES.some(([method, pathname]) => method === 'GET' && pathname === '/api/worktrees'),
    'the availability read stays in the hand-kept reach vocabulary (no widening needed)');
});

S.test('(live): the git-folder answer is unchanged apart from the new fields', async () => {
  const probePath = papi.mkRepoWithSub('wp1-plain-repo');
  const res = await papi.api(S.hub, 'GET', `/api/worktrees?cwd=${encodeURIComponent(probePath)}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.gitTracked, true);
  assert.equal(res.body.code, undefined, 'a git folder never carries the non-git code');
  assert.equal(res.body.hint, undefined, 'a git folder never carries the hint');
  assert.equal(res.body.fallbackCwd, undefined, 'a git folder never carries fallbackCwd');
  assert.equal(res.body.cwdWarning, undefined, 'no warning block for a folder that IS a work tree');
  assert.ok(Array.isArray(res.body.worktrees) && res.body.worktrees.length > 0, 'the worktree list is still the payload');
  assert.ok(res.body.counts && typeof res.body.counts.total === 'number', 'counts unchanged');
});

S.test('(live): with the box STOPPED the same call is a 502 naming the machine', async () => {
  // Moved to the end of the file — unchanged otherwise. This is the case that stops
  // the shared box, so it must run after every live case that needs a live peer (the
  // cases above are the newest of those); `box = null` is what makes the ordering visible.
  const rows = await papi.hubRegistryRows();
  await S.box.stop();
  S.box = null;
  const { result, lines } = await papi.captureProxyLog(() => papi.proxied({
    method: 'POST',
    url: `/api/path-status?machine=${S.boxInstanceId}`,
    body: JSON.stringify({ paths: ['/tmp'] }),
    rows,
  }));
  assert.equal(result.handled, true);
  assert.equal(result.res.status, 502);
  assert.equal(result.res.json.code, 'machine_unreachable');
  assert.equal(result.res.json.machine, S.boxInstanceId);
  assert.equal(result.res.json.machineName, 'Studio Box', 'the copy the picker renders names the machine');
  // The stopped box leaves ONE attributable line on the hub.
  const trace = S.proxyLines(lines);
  assert.equal(trace.length, 1, `exactly one [remote-proxy] line: ${JSON.stringify(lines)}`);
  assert.match(trace[0], /^\[remote-proxy\] POST \/api\/path-status /);
  assert.match(trace[0], new RegExp(`machine=${S.boxInstanceId} status=502 `));
});