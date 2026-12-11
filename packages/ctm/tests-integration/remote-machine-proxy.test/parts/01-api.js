'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
// Must equal the tag the sibling sections' peer-token roster is built from (init/01.js
// `S.PEER_TOKENS`), or the fixture servers refuse each other's peer credential.
const HUB_TAG = 'ctm-wp4-hub';
const OBSERVED_AT = 1_731_111_111_000;



function api(server, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

async function readInstanceId(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && (res.body.instanceId || (res.body.manifest && res.body.manifest.instanceId))) || '');
  assert.ok(instanceId, `the manifest must name the host's minted instance id: ${res.text.slice(0, 300)}`);
  return instanceId;
}

function hookDeps(overrides = {}) {
  return {
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: HUB_TAG },
    localInstanceId: 'hub-instance-1',
    registry: { listMachines: () => ({ machines: [S.BOX_ROW], hubNetworkSuspect: false }) },
    buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': HUB_TAG }),
    ...overrides,
  };
}

function jsonResponse(status, payload) {
  return {
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload),
  };
}

// A non-2xx forward names the box's OWN reason, never its body

/** A non-2xx box answer whose body is raw text/code, not a JSON object from `jsonResponse`. */
function boxResponse(status, body, contentType = 'application/json') {
  return { status, headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) }, text: async () => body };
}

/** Drive the hook exactly as server.js will: the fake req is started only if the hook needs it. */
async function callHook({ method = 'GET', url = '/', headers = {}, body, deps = {}, route }) {
  const req = new S.FakeRequest({ method, url, headers, body });
  const res = new S.FakeResponse();
  const started = req.start();
  void started;
  const handled = await S.proxy.maybeProxyMachineRequest(req, res, new URL(url, 'http://localhost'), { route, deps });
  return { handled, res, req };
}

/** capture the hub's own `[remote-proxy]` trace while one hook call runs.*/
async function captureProxyLog(run) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map((a) => String(a)).join(' ')); };
  try {
    const result = await run();
    return { result, lines };
  } finally {
    console.warn = original;
  }
}

/** The REAL registry observation write over FAKE rows, with a fixed hub clock (the registry's deps.now). */
function observationDeps(fetchImpl, overrides = {}) {
  return hookDeps({
    registry: {
      listMachines: () => ({ machines: [S.SIGNIN_BOX_A, S.SIGNIN_BOX_B], hubNetworkSuspect: false }),
      recordAgentAuthObservation: S.registry.recordAgentAuthObservation,
    },
    fetchImpl,
    now: () => OBSERVED_AT,
    ...overrides,
  });
} // the BOX must not see this repository

function hostEnv(tag, home, extra = {}) {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: S.PEER_TOKENS,
    // Both fixture servers' project root is this checkout (server/init/12.js, no env knob); a
    // GET /api/worktrees?cwd=<non-git> falls back to it behind a fixed 60 s worker budget
    // (server/parts/39-handle-kill.js). A higher concurrency than the probe default finishes the
    // fan-out inside the budget, and the long TTL keeps each server to one fan-out per run.
    CTM_WORKTREE_GIT_CONCURRENCY: '48',
    CTM_RICH_WORKTREES_CACHE_TTL_MS: '900000',
    HOME: home,
    // The transcript root this fixture OWNS, stated explicitly (packages/shared/memda-sessions-dir.js throws
    // in a test context that reaches the live ~/.memda/sessions fallback, and a runner-supplied
    // MEMDA_DATA_DIR is not this file's to rely on — the export layout renames it).
    MEMDA_SESSIONS_DIR: path.join(home, 'memda-sessions'),
    ...S.KIND_OPTOUT,
    ...extra,
  };
}

// apiGetProjects reads serverConfig.HOME/.claude/projects (server.js:17214), so distinct seeded
// entries per side is what makes "the BOX's rows, not the hub's" a real assertion.
//
// api/projects now lists a row only when its DECODED path really is a directory (the entry
// name is lossy — Claude encodes every non-alphanumeric char as '-', so a hyphenated entry name
// naive-decodes to a path that never existed). Real transcripts record the true cwd on every line,
// which is the decoder's authoritative fallback, so seed a session the way Claude does: the row then
// keeps this entry as its id and resolves to a directory that exists. The workspace lives beside the
// home (not inside it) so the /api/path-suggest assertions still see only the box's own home entries.
function seedProjectEntry(home, dirName) {
  const dir = path.join(home, '.claude', 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  const workspace = path.join(path.dirname(home), `workspace${dirName}`);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fx4-seed-session.jsonl'), `${JSON.stringify({ type: 'summary', cwd: workspace })}\n`);
  return dir;
}

async function hubRegistryRows() {
  const res = await api(S.hub, 'GET', '/api/machines');
  assert.equal(res.status, 200, `GET /api/machines: ${res.status} ${res.text.slice(0, 300)}`);
  return res.body.machines;
}

// The hook driven with the HUB's real registry contents (`GET /api/machines` above) and the REAL
// box over HTTP: this is production behaviour minus the one-line call the lead adds to server.js.
async function proxied({ method = 'GET', url, headers = {}, body, rows }) {
  const req = new S.FakeRequest({ method, url, headers, body });
  const res = new S.FakeResponse();
  req.start();
  const handled = await S.proxy.maybeProxyMachineRequest(req, res, new URL(url, 'http://localhost'), {
    route: `${method} ${url.split('?')[0]}`,
    deps: {
      // The hub's own identity + peer map, exactly as its process runs: buildPeerControlHeaders
      // signs with CTM_INSTANCE_TAG and looks its token up in CTM_SYNC_PEER_TOKENS.
      env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: HUB_TAG, CTM_SYNC_PEER_TOKENS: S.PEER_TOKENS },
      localInstanceId: S.hubInstanceId,
      registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
      fetchImpl: globalThis.fetch,
    },
  });
  return { handled, res };
}

// The fixture's OWN project root
// The servers this file boots get their project root from PRODUCT code
// (server/init/12.js:381, `path.resolve(S.__dirname, '..')` — the checkout the server lives in),
// and `GET /api/worktrees?cwd=<non-git>` re-roots such a probe onto it and lists its worktrees
// (server/parts/51-compute-worktree.js:161-166 -> server/parts/39-handle-kill.js:610). A checkout
// that holds many worktrees can spend the worker's whole 60 s budget listing them, so the runtime
// would measure the host, not the assertions.
// These two helpers move the project root onto a repository this fixture creates and removes:
// `mkProjectRootRepo` builds it under the fixture root, and `pinProjectRootEnv` hands both servers
// the preload (tests/helpers/project-root-pin.js) that installs it in the child's server state.
const PROJECT_REPO_WORKTREES = ['fx247-wt-a', 'fx247-wt-b'];
const PROJECT_ROOT_PIN_PRELOAD = path.resolve(__dirname, '../../../tests/helpers/project-root-pin.js');

/** A real repository with a handful of worktrees, under the fixture's own tmp root. */
function mkProjectRootRepo(root) {
  const repo = path.join(root, 'project-root');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fx247@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), '# fx247 project root\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');
  for (const name of PROJECT_REPO_WORKTREES) git('worktree', 'add', '-q', path.join(root, name), '-b', name);
  return repo;
}

/** The env both servers need so their `S._projectRoot` is the fixture's repository, not the checkout. */
function pinProjectRootEnv(repo) {
  const inherited = String(process.env.NODE_OPTIONS || '').trim();
  return {
    CTM_TEST_PROJECT_ROOT_PIN: repo,
    NODE_OPTIONS: `${inherited ? `${inherited} ` : ''}--require=${JSON.stringify(PROJECT_ROOT_PIN_PRELOAD)}`,
  };
}

function repoPathForCache() {
  const p = path.join(S.tmpRoot, 'cached-repo');
  if (!fs.existsSync(p)) {
    fs.mkdirSync(p, { recursive: true });
    S.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: p, env: S.sanitizedGitEnv() });
    S.execFileSync('git', ['remote', 'add', 'origin', 'ssh://git@ghe.corp.example:2222/team/sub/Repo.git'], { cwd: p, env: S.sanitizedGitEnv() });
  }
  return p;
}

/** A directory that is not a repository by its OWN boundary: an invalid `.git` FILE (a stray
 *  `.git` above os.tmpdir() must never make the verdict depend on an unrelated repository). */
function mkNonGitDir(name) {
  const dir = path.join(S.tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.git'), 'invalid marker: this fixture is deliberately not a repository\n');
  return dir;
}

/** A real Git repository under the fixture root, plus a `sub/` directory to probe from (a repository
 *  that is a GIT_CEILING_DIRECTORIES entry is still visible when the start dir IS that entry, so the
 *  probe must start one level below it — measured behaviour of lib/worktree-cwd.js). */
function mkRepoWithSub(name) {
  const dir = path.join(S.tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => S.execFileSync('git', args, { cwd: dir, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fx1@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(dir, 'README.md'), '# fx1\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  return sub;
}
exports.api = api;
exports.readInstanceId = readInstanceId;
exports.hookDeps = hookDeps;
exports.jsonResponse = jsonResponse;
exports.boxResponse = boxResponse;
exports.callHook = callHook;
exports.captureProxyLog = captureProxyLog;
exports.observationDeps = observationDeps;
exports.hostEnv = hostEnv;
exports.seedProjectEntry = seedProjectEntry;
exports.hubRegistryRows = hubRegistryRows;
exports.proxied = proxied;
exports.repoPathForCache = repoPathForCache;
exports.mkProjectRootRepo = mkProjectRootRepo;
exports.pinProjectRootEnv = pinProjectRootEnv;
exports.PROJECT_REPO_WORKTREES = PROJECT_REPO_WORKTREES;
exports.mkNonGitDir = mkNonGitDir;
exports.mkRepoWithSub = mkRepoWithSub;
