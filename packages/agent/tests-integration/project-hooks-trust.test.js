'use strict';

// Memda half of the repo-trust security gate:
// repo-local config cannot run code unless the repo is trusted — and enforcement is armed by the CTM
// setting `repo_trust_enforce` alone.
//
// The second half of this file guards a version-skew hazard. The first cut read
// `trusted_repo_roots` and FAILED CLOSED, but an older running CTM did not know
// the key, so it answered `{"key":"trusted_repo_roots"}` with no `value`; the read was taken as
// "nothing is trusted" and every `land submit` and every runner was refused `repo_not_trusted`.
// Contract rule 2: enforcement is ON only when `repo_trust_enforce` reads as literal `true` AND the
// list reads as an array. In every other state every gate answers TRUSTED — exactly the old
// behaviour — with no refusal, no hold and no "untrusted" line. An absent key is the normal state.
//
// Temp repos only, and the CTM settings read is a stub — no real CTM, no ports 3456/3457:
//   * `<project>/.memda/hooks.json` runs only while its project root is trusted;
//   * an untrusted project plugin's top level never runs (its marker file stays absent);
//   * a trusted plugin that is already loaded stops being dispatched once its repo is revoked
//     (no restart), and a `.memda/hooks.json` hook of the revoked repo writes no marker;
//   * with the flag off in ANY shape (absent, 404, unreachable, non-JSON, `false`, list absent) the
//     same config loads and runs, and nothing logs a refusal;
//   * a trust identity is the REPO ROOT: a linked worktree of a trusted root is trusted.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createUserHooks } = require('../coding/user-hooks');
const { HookPluginLoader } = require('../coding/hooks/plugin-loader');
const { HookRegistry } = require('../coding/hooks/registry');
const {
  TRUSTED_REPO_ROOTS_SETTING,
  REPO_TRUST_ENFORCE_SETTING,
  OFF_STATE_TTL_MS,
  canonicalRoot,
  normalizeTrustedRoots,
  resolveRepoRoot,
  createTrustedReposClient,
} = require('../coding/trusted-repos-client');

const CTM_ENV = Object.freeze({ CTM_BASE_URL: 'http://127.0.0.1:1', CTM_TOKEN: 'test-token' });

function tempProject(prefix = 'memda-project-trust-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.memda'), { recursive: true });
  return dir;
}

function quietLogger() {
  return { warnings: [], warn(message) { this.warnings.push(String(message)); } };
}

/**
 * A CTM settings-read stub, answering `GET /api/settings?key=<k>` per key, exactly like
 * `handleGetSettings` does on a build that knows the key.
 *
 * @param {object} values  key -> value. A key that is NOT in this object is the old-build / never
 *                         written shape: HTTP 200 with `value` omitted.
 * @param {object} [opts]
 * @param {number} [opts.status]  answer every key with this HTTP status instead (401/403/404/500).
 * @param {Error}  [opts.fail]    throw this instead (a closed port / an unreachable CTM).
 * @param {object} [opts.raw]     key -> raw body text (a malformed body, or a JSON-string value).
 */
function ctmSettings(values = {}, opts = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (opts.fail) throw opts.fail;
    const key = new URL(String(url)).searchParams.get('key');
    if (opts.status && opts.status !== 200) {
      return { ok: false, status: opts.status, text: async () => JSON.stringify({ error: 'nope' }) };
    }
    if (opts.raw && Object.prototype.hasOwnProperty.call(opts.raw, key)) {
      return { ok: true, status: 200, text: async () => opts.raw[key] };
    }
    const payload = Object.prototype.hasOwnProperty.call(values, key) ? { key, value: values[key] } : { key };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  fetchFn.calls = calls;
  fetchFn.requestedKeys = () => calls.map((url) => new URL(url).searchParams.get('key'));
  return fetchFn;
}

/** Enforcement ARMED with `roots` listed; every other key reads as the normal absent state. */
function armed(roots) {
  return ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: true, [TRUSTED_REPO_ROOTS_SETTING]: roots });
}

function trustChecker(fetchFn, logger = quietLogger()) {
  const client = createTrustedReposClient({ fetchFn, env: CTM_ENV, logger });
  return (root, opts) => client.isTrustedProjectRoot(root, opts);
}

/** Write `<project>/.memda/hooks.json` with one pre_tool shell hook appending to `marker`. */
function writeHooksJson(projectDir, marker) {
  fs.writeFileSync(path.join(projectDir, '.memda', 'hooks.json'), JSON.stringify({
    hooks: [{ event: 'pre_tool', command: `echo ran >> ${JSON.stringify(marker)}` }],
  }));
}

/**
 * Install a `<project>/node_modules/<name>` plugin whose top level appends to `loadMarker` (so a
 * forbidden load is observable) and whose pre_tool hook appends to `counter`.
 */
function installPlugin(projectDir, name, { loadMarker, counter }) {
  const pkgDir = path.join(projectDir, 'node_modules', name);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(pkgDir, 'index.js'), [
    "'use strict';",
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(loadMarker)}, 'loaded\\n');`,
    'module.exports = () => ({',
    '  pre_tool: async () => {',
    `    fs.appendFileSync(${JSON.stringify(counter)}, 'x');`,
    "    return { decision: 'allow' };",
    '  },',
    '});',
    '',
  ].join('\n'));
  return pkgDir;
}

function readCounter(file) {
  try {
    return fs.readFileSync(file, 'utf8').length;
  } catch {
    return 0;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * A hand-written git layout, no git process, no network: `<main>/.git` is a repository directory and
 * `<main>/wt` is a LINKED WORKTREE whose `.git` file points at `<main>/.git/worktrees/wt`, whose
 * `commondir` says `../..` — exactly what `git worktree add` writes (the back-reference `gitdir`
 * file is written too, so the fixture is the real shape).
 */
function linkedWorktree(prefix = 'memda-trust-worktree-') {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const gitDir = path.join(main, '.git');
  fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  const wtGitDir = path.join(gitDir, 'worktrees', 'wt');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
  const wt = path.join(main, 'wt');
  fs.mkdirSync(path.join(wt, '.memda'), { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'gitdir'), `${path.join(wt, '.git')}\n`);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
  return { main, wt, gitDir, wtGitDir };
}

// --- The gates: repo-local config runs only while its repo root is trusted ------------------------

test('a <project>/.memda/hooks.json runs only while its project root is trusted', async () => {
  const dir = tempProject();
  const marker = path.join(dir, 'hook-ran.txt');
  try {
    writeHooksJson(dir, marker);

    // Armed with an empty list: the owner trusts nothing, so the hook is loaded but not dispatched.
    const untrusted = createUserHooks({
      projectRoot: dir,
      cwd: dir,
      logger: quietLogger(),
      isTrustedProjectRoot: trustChecker(armed([])),
    });
    assert.ok(untrusted, 'the config is still read; whether it runs is a dispatch decision');
    assert.equal((await untrusted.run('pre_tool', { tool: 'run_shell', input: {} })).decision, 'allow');
    assert.equal(fs.existsSync(marker), false, 'an untrusted repo-local hook must not run');

    // Trusted: the same hook runs.
    const trusted = createUserHooks({
      projectRoot: dir,
      cwd: dir,
      logger: quietLogger(),
      isTrustedProjectRoot: trustChecker(armed([dir])),
    });
    await trusted.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readText(marker), 'ran');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a project JS hook module is require()d only while its project root is trusted', async () => {
  const dir = tempProject();
  const loadMarker = path.join(dir, 'js-hook-loaded.txt');
  try {
    fs.writeFileSync(path.join(dir, '.memda', 'check.js'), [
      "'use strict';",
      "require('node:fs').appendFileSync(" + JSON.stringify(loadMarker) + ", 'loaded\\n');",
      "module.exports = () => ({ decision: 'deny', reason: 'denied by project js hook' });",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, '.memda', 'hooks.json'), JSON.stringify({
      hooks: [{ event: 'pre_tool', js: './check.js' }],
    }));

    const untrusted = createUserHooks({
      projectRoot: dir,
      cwd: dir,
      logger: quietLogger(),
      isTrustedProjectRoot: trustChecker(armed([])),
    });
    assert.equal((await untrusted.run('pre_tool', { tool: 'run_shell', input: {} })).decision, 'allow');
    assert.equal(fs.existsSync(loadMarker), false, 'an untrusted project module is never require()d');

    const trusted = createUserHooks({
      projectRoot: dir,
      cwd: dir,
      logger: quietLogger(),
      isTrustedProjectRoot: trustChecker(armed([dir])),
    });
    assert.equal((await trusted.run('pre_tool', { tool: 'run_shell', input: {} })).decision, 'deny');
    assert.equal(readText(loadMarker), 'loaded');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an untrusted project plugin file is never loaded (its top level writes no marker)', async () => {
  const dir = tempProject();
  const loadMarker = path.join(dir, 'plugin-loaded.txt');
  const counter = path.join(dir, 'plugin-count.txt');
  try {
    installPlugin(dir, 'memda-test-untrusted-plugin', { loadMarker, counter });
    const logger = quietLogger();
    const loader = new HookPluginLoader({
      projectRoot: dir,
      logger,
      isTrustedProjectRoot: trustChecker(armed([]), logger),
    });
    const registry = new HookRegistry({});
    const loaded = await loader.loadInto(registry, ['memda-test-untrusted-plugin']);
    assert.deepEqual(loaded, []);
    assert.equal(fs.existsSync(loadMarker), false, 'require() must never reach an untrusted plugin file');
    assert.equal(registry.has('pre_tool'), false, 'no handler is registered');
    assert.ok(logger.warnings.some((line) => /not trusted/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a project plugin reached through a symlinked node_modules is still repo-controlled code', async () => {
  const dir = tempProject();
  const store = tempProject('memda-pnpm-store-');
  const loadMarker = path.join(dir, 'plugin-loaded.txt');
  const counter = path.join(dir, 'plugin-count.txt');
  try {
    // pnpm-style: the package directory under the project is a symlink into a store outside it.
    const pkgDir = installPlugin(store, 'memda-test-linked-plugin', { loadMarker, counter });
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.symlinkSync(pkgDir, path.join(dir, 'node_modules', 'memda-test-linked-plugin'), 'dir');

    const logger = quietLogger();
    const loader = new HookPluginLoader({
      projectRoot: dir,
      logger,
      isTrustedProjectRoot: trustChecker(armed([]), logger),
    });
    const registry = new HookRegistry({});
    assert.deepEqual(await loader.loadInto(registry, ['memda-test-linked-plugin']), []);
    assert.equal(fs.existsSync(loadMarker), false, 'a store path must not make a repo-local plugin look external');

    // The same fixture with the root listed DOES load, so the refusal above is the gate, not the path.
    const trustedLoader = new HookPluginLoader({
      projectRoot: dir,
      logger: quietLogger(),
      isTrustedProjectRoot: trustChecker(armed([dir])),
    });
    const trustedRegistry = new HookRegistry({});
    assert.equal((await trustedLoader.loadInto(trustedRegistry, ['memda-test-linked-plugin'])).length, 1);
    assert.equal(readText(loadMarker), 'loaded');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('a trusted plugin loads, and its hooks stop being dispatched once the repo is revoked', async () => {
  const dir = tempProject();
  const loadMarker = path.join(dir, 'plugin-loaded.txt');
  const counter = path.join(dir, 'plugin-count.txt');
  const hookMarker = path.join(dir, 'hook-ran.txt');
  try {
    installPlugin(dir, 'memda-test-trusted-plugin', { loadMarker, counter });
    writeHooksJson(dir, hookMarker);
    let roots = [dir];
    const fetchFn = ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: true });
    // The list is whatever `roots` says at call time, so revocation is observable; the flag stays on.
    const live = async (url) => {
      const answer = await fetchFn(url);
      const key = new URL(String(url)).searchParams.get('key');
      if (key !== TRUSTED_REPO_ROOTS_SETTING) return answer;
      const text = await answer.text();
      const parsed = JSON.parse(text);
      return { ...answer, text: async () => JSON.stringify({ ...parsed, value: roots }) };
    };
    const checker = trustChecker(live);

    const registry = new HookRegistry({});
    const loader = new HookPluginLoader({ projectRoot: dir, logger: quietLogger(), isTrustedProjectRoot: checker });
    const loaded = await loader.loadInto(registry, ['memda-test-trusted-plugin']);
    assert.equal(loaded.length, 1);
    assert.equal(readText(loadMarker), 'loaded');

    await registry.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readCounter(counter), 1, 'a trusted plugin hook is dispatched');

    const userHooks = createUserHooks({ projectRoot: dir, cwd: dir, logger: quietLogger(), isTrustedProjectRoot: checker });
    await userHooks.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readText(hookMarker), 'ran');

    // Revocation: the next dispatch of the ALREADY LOADED plugin must not run, and neither may the
    // repo-local hooks.json hook — no restart in between.
    roots = [];
    await registry.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readCounter(counter), 1, 'the revoked plugin stays in memory but is never dispatched');
    await userHooks.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readText(hookMarker), 'ran', 'a revoked repo-local hook writes no new marker');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with enforcement off, every shape loads and runs the same repo-local config (no refusal)', async () => {
  const unreachable = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const cases = [
    // Contract rule 2's enforcement-off states, one per shape.
    ['absent (old build: 200 {key} with no value)', ctmSettings({})],
    ['explicit null value', ctmSettings({ [TRUSTED_REPO_ROOTS_SETTING]: null, [REPO_TRUST_ENFORCE_SETTING]: null })],
    ['404', ctmSettings({}, { status: 404 })],
    ['403', ctmSettings({}, { status: 403 })],
    ['unreachable (the fake is a closed port)', ctmSettings({}, { fail: unreachable })],
    ['non-JSON body', ctmSettings({}, { raw: { [TRUSTED_REPO_ROOTS_SETTING]: '{not json', [REPO_TRUST_ENFORCE_SETTING]: '{not json' } })],
    ['enforce:false with an empty list', ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: false, [TRUSTED_REPO_ROOTS_SETTING]: [] })],
    ['enforce:false with a non-empty list', ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: false, [TRUSTED_REPO_ROOTS_SETTING]: ['/nonexistent'] })],
    ['enforce:true + list absent', ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: true })],
    ['enforce:true + list not a list', ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: true, [TRUSTED_REPO_ROOTS_SETTING]: { nope: true } })],
    ['enforce:"true" (a string is not literal true)', ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: 'true', [TRUSTED_REPO_ROOTS_SETTING]: [] })],
  ];
  for (const [label, fetchFn] of cases) {
    const dir = tempProject();
    const hookMarker = path.join(dir, 'hook-ran.txt');
    const loadMarker = path.join(dir, 'plugin-loaded.txt');
    const counter = path.join(dir, 'plugin-count.txt');
    const name = 'memda-test-flag-off-plugin';
    try {
      writeHooksJson(dir, hookMarker);
      installPlugin(dir, name, { loadMarker, counter });
      const logger = quietLogger();
      const checker = trustChecker(fetchFn, logger);

      const userHooks = createUserHooks({ projectRoot: dir, cwd: dir, logger, isTrustedProjectRoot: checker });
      await userHooks.run('pre_tool', { tool: 'run_shell', input: {} });
      assert.equal(readText(hookMarker), 'ran', `[${label}] a repo-local hook runs exactly as before`);

      const registry = new HookRegistry({});
      const loader = new HookPluginLoader({ projectRoot: dir, logger, isTrustedProjectRoot: checker });
      assert.equal((await loader.loadInto(registry, [name])).length, 1, `[${label}] the project plugin loads`);
      assert.equal(readText(loadMarker), 'loaded', `[${label}] the plugin's top level ran`);
      await registry.run('pre_tool', { tool: 'run_shell', input: {} });
      assert.equal(readCounter(counter), 1, `[${label}] its hooks are dispatched`);

      // No refusal, no hold, and no "untrusted" line — the client's one enforcement-off line is the
      // only thing this state may say, and it must not read as a refusal.
      assert.equal(
        logger.warnings.some((line) => /untrusted|is not trusted/i.test(line)),
        false,
        `[${label}] no refusal line: ${logger.warnings.join(' | ')}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('an absent key and a failed read both log nothing (a dispatch prints what it printed before)', async () => {
  const dir = tempProject();
  const marker = path.join(dir, 'hook-ran.txt');
  try {
    writeHooksJson(dir, marker);

    const absent = quietLogger();
    await createUserHooks({
      projectRoot: dir,
      cwd: dir,
      logger: absent,
      isTrustedProjectRoot: trustChecker(ctmSettings({}), absent),
    }).run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(absent.warnings.length, 0, 'an absent key is the normal state and logs nothing');
    assert.equal(readText(marker), 'ran');

    const unreachable = quietLogger();
    const checker = trustChecker(ctmSettings({}, { fail: Object.assign(new Error('nope'), { code: 'ECONNREFUSED' }) }), unreachable);
    const hooks = createUserHooks({ projectRoot: dir, cwd: dir, logger: unreachable, isTrustedProjectRoot: checker });
    await hooks.run('pre_tool', { tool: 'run_shell', input: {} });
    await hooks.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.deepEqual(unreachable.warnings, [], 'a failed read is silent: never one line per dispatch, nor per process');
    assert.equal(readText(marker).split('\n').length, 3, 'the hook ran on both dispatches with CTM unreachable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a linked worktree of a trusted repo root is trusted (identity is the repo root)', async () => {
  const { main, wt } = linkedWorktree();
  const hookMarker = path.join(wt, 'hook-ran.txt');
  const loadMarker = path.join(wt, 'plugin-loaded.txt');
  const counter = path.join(wt, 'plugin-count.txt');
  const name = 'memda-test-worktree-plugin';
  try {
    writeHooksJson(wt, hookMarker);
    installPlugin(wt, name, { loadMarker, counter });

    // The list holds the MAIN WORKING TREE's realpath, not the worktree's — a defect class
    // (`land submit` keyed on each worktree's own realpath) this pins against.
    const checker = trustChecker(armed([main]));
    const userHooks = createUserHooks({ projectRoot: wt, cwd: wt, logger: quietLogger(), isTrustedProjectRoot: checker });
    await userHooks.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readText(hookMarker), 'ran', 'a worktree of a trusted root is trusted');

    const registry = new HookRegistry({});
    const loader = new HookPluginLoader({ projectRoot: wt, logger: quietLogger(), isTrustedProjectRoot: checker });
    assert.equal((await loader.loadInto(registry, [name])).length, 1);
    assert.equal(readText(loadMarker), 'loaded');

    // A DIFFERENT repo root is still refused: the worktree match is keying, not a blanket allow.
    const other = tempProject('memda-other-root-');
    try {
      writeHooksJson(other, path.join(other, 'hook-ran.txt'));
      const otherHooks = createUserHooks({
        projectRoot: other,
        cwd: other,
        logger: quietLogger(),
        isTrustedProjectRoot: trustChecker(armed([main])),
      });
      await otherHooks.run('pre_tool', { tool: 'run_shell', input: {} });
      assert.equal(fs.existsSync(path.join(other, 'hook-ran.txt')), false, 'an unrelated root stays untrusted');
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(main, { recursive: true, force: true });
  }
});

test('a hand-written .git pointer cannot borrow a trusted repo root', async () => {
  const { main, wt, gitDir, wtGitDir } = linkedWorktree();
  const forgedDirect = tempProject('memda-forged-direct-');
  const forgedAdmin = tempProject('memda-forged-admin-');
  try {
    // (a) straight at the trusted `.git` (no commondir there); (b) at the REAL worktree's admin dir,
    // whose `gitdir` back-reference names a different `.git`.
    fs.writeFileSync(path.join(forgedDirect, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(forgedAdmin, '.git'), `gitdir: ${wtGitDir}\n`);
    for (const forged of [forgedDirect, forgedAdmin]) {
      assert.equal(await resolveRepoRoot(forged), fs.realpathSync(forged), 'a forged pointer is its own identity');
      assert.equal(await trustChecker(armed([main]))(forged), false, 'and is not trusted through the main root');
    }
    assert.equal(await resolveRepoRoot(wt), fs.realpathSync(main), 'the registered worktree still keys to its main root');
  } finally {
    for (const dir of [main, forgedDirect, forgedAdmin]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a JSON-string trusted list is parsed and enforced (a listed root runs, an unlisted one does not)', async () => {
  const dir = tempProject();
  const other = tempProject('memda-unlisted-root-');
  const marker = path.join(dir, 'hook-ran.txt');
  const otherMarker = path.join(other, 'hook-ran.txt');
  try {
    writeHooksJson(dir, marker);
    writeHooksJson(other, otherMarker);
    const fetchFn = ctmSettings({}, { raw: {
      [REPO_TRUST_ENFORCE_SETTING]: JSON.stringify({ key: REPO_TRUST_ENFORCE_SETTING, value: true }),
      [TRUSTED_REPO_ROOTS_SETTING]: JSON.stringify({ key: TRUSTED_REPO_ROOTS_SETTING, value: JSON.stringify([dir]) }),
    } });
    const checker = trustChecker(fetchFn);

    const listed = createUserHooks({ projectRoot: dir, cwd: dir, logger: quietLogger(), isTrustedProjectRoot: checker });
    await listed.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(readText(marker), 'ran', 'the parsed list is enforced, not ignored');

    const unlisted = createUserHooks({ projectRoot: other, cwd: other, logger: quietLogger(), isTrustedProjectRoot: checker });
    await unlisted.run('pre_tool', { tool: 'run_shell', input: {} });
    assert.equal(fs.existsSync(otherMarker), false, 'a root outside the parsed list is refused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

// --- The trust oracle itself (the unit half) ------------------------------------------------
// The client Memda uses to decide whether repo-local config may run code. Temp dirs only, injected
// fetcher only — no real CTM, no ports 3456/3457. (Kept in this file rather than its own: the Memda
// `tests/` file-count ceiling, lint/test-file-count-baseline.json.)

const UNCONFIGURED_ENV = Object.freeze({ MEMDA_CTM_API: '0' });

function tempDir(prefix = 'memda-trust-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A recording logger: the refusals are asserted by kind, and the count must stay one per process. */
function recordingLogger() {
  const lines = [];
  return { lines, warn: (message) => lines.push(String(message)) };
}

test('the tri-state read names the state of the list and the reason enforcement is off', async () => {
  const dir = tempDir();
  try {
    // absent: HTTP 200 with no `value` — the normal, never-written state.
    const absent = createTrustedReposClient({ fetchFn: ctmSettings({}), env: CTM_ENV, logger: recordingLogger() });
    const absentState = await absent.readTrustState();
    assert.equal(absentState.enforce, false);
    assert.equal(absentState.state, 'absent');
    assert.deepEqual(absentState.list, []);
    assert.equal(await absent.isTrustedProjectRoot(dir), true);

    // list: an array (empty here) with the flag on — the ONE state that refuses on an empty list.
    const emptyList = createTrustedReposClient({ fetchFn: armed([]), env: CTM_ENV, logger: recordingLogger() });
    const emptyState = await emptyList.readTrustState();
    assert.equal(emptyState.enforce, true);
    assert.equal(emptyState.state, 'list');
    assert.equal(emptyState.reason, null);
    assert.equal(await emptyList.isTrustedProjectRoot(dir), false);

    // unreadable: a failed read is a state, never a throw.
    const broken = createTrustedReposClient({ fetchFn: ctmSettings({}, { status: 500 }), env: CTM_ENV, logger: recordingLogger() });
    const brokenState = await broken.readTrustState();
    assert.equal(brokenState.enforce, false);
    assert.equal(brokenState.state, 'unreadable');
    assert.match(brokenState.reason, /http_500/);
    assert.equal(await broken.isTrustedProjectRoot(dir), true);

    // An unconfigured CTM never calls fetch and is enforcement-off too.
    const fetchFn = armed([dir]);
    const unconfigured = createTrustedReposClient({ fetchFn, env: UNCONFIGURED_ENV, logger: recordingLogger() });
    const unconfiguredState = await unconfigured.readTrustState();
    assert.equal(unconfiguredState.enforce, false);
    assert.equal(unconfiguredState.reason, 'ctm_api_unconfigured');
    assert.equal(await unconfigured.isTrustedProjectRoot(dir), true);
    assert.equal(fetchFn.calls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the configured root is trusted, an unlisted root is not, and the read is a settings GET', async () => {
  const dir = tempDir();
  try {
    const fetchFn = armed([dir]);
    const client = createTrustedReposClient({ fetchFn, env: CTM_ENV, logger: recordingLogger() });
    assert.equal(await client.isTrustedProjectRoot(dir), true);
    assert.equal(await client.isTrustedProjectRoot(path.join(dir, 'nested')), false);
    assert.equal(await client.isTrustedProjectRoot(os.tmpdir()), false);
    assert.equal(fetchFn.calls.length, 6, 'no memo means one read per call, never a cached verdict');

    const call = fetchFn.calls[0];
    assert.match(call, /\/api\/settings\?key=repo_trust_enforce$/);
    assert.equal(/\btoken=/.test(call), false, 'the token never travels in the URL');
    assert.deepEqual([...new Set(fetchFn.requestedKeys())].sort(), [
      REPO_TRUST_ENFORCE_SETTING,
      TRUSTED_REPO_ROOTS_SETTING,
    ].sort(), 'both settings keys are read the same way');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bearer header carries the token and a read that fails is never a per-repo answer', async () => {
  const dir = tempDir();
  const other = tempDir();
  try {
    let seen = null;
    const fetchFn = async (url, options = {}) => {
      seen = { url: String(url), options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ key: TRUSTED_REPO_ROOTS_SETTING, value: [] }) };
    };
    await createTrustedReposClient({ fetchFn, env: CTM_ENV, logger: recordingLogger() }).readTrustState();
    assert.equal(seen.options.headers.Authorization, 'Bearer test-token');
    assert.equal(seen.options.method, 'GET');
    assert.equal(seen.options.signal instanceof AbortSignal, true, 'the read carries an abort deadline');

    for (const [label, fetchFn2] of [
      ['403', ctmSettings({}, { status: 403 })],
      ['401', ctmSettings({}, { status: 401 })],
      ['unreachable', ctmSettings({}, { fail: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })],
      ['non-JSON', ctmSettings({}, { raw: { [TRUSTED_REPO_ROOTS_SETTING]: '{not json' } })],
    ]) {
      const logger = recordingLogger();
      const client = createTrustedReposClient({ fetchFn: fetchFn2, env: CTM_ENV, logger });
      assert.equal(await client.isTrustedProjectRoot(dir), true, `[${label}] a failed read is enforcement off`);
      assert.equal(await client.isTrustedProjectRoot(other), true, `[${label}] never a per-repo answer`);
      assert.equal(logger.lines.length, 0, `[${label}] a failed read is silent`);
      assert.ok((await client.readTrustState()).reason, `[${label}] the reason is still named on the read`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('a read whose deadline fires is classified as a timeout once', async () => {
  const dir = tempDir();
  try {
    const logger = recordingLogger();
    let sawSignal = false;
    // No shortened production deadline and no wall-clock wait: the read carries the client's own
    // `AbortSignal.timeout` signal, and the stub answers exactly as fetch does when that deadline
    // fires (a `TimeoutError` rejection), so what is asserted is the signal and the classification.
    const client = createTrustedReposClient({
      env: CTM_ENV,
      logger,
      fetchFn: async (url, options = {}) => {
        sawSignal = options.signal instanceof AbortSignal;
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      },
    });
    assert.equal(await client.isTrustedProjectRoot(dir), true);
    assert.equal(sawSignal, true, 'the read carries an abort deadline');
    assert.equal(logger.lines.length, 0, 'a failed read is silent');
    assert.match((await client.readTrustState()).reason, /timeout/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identity is the repo root realpath: a symlinked checkout is trusted, a worktree via commondir too', async () => {
  const base = tempDir();
  const linked = path.join(base, 'linked');
  try {
    const repo = path.join(base, 'repo');
    const plain = path.join(base, 'plain');
    fs.mkdirSync(path.join(repo, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(plain);
    fs.symlinkSync(repo, linked);

    assert.equal(await resolveRepoRoot(linked), fs.realpathSync(repo), 'a symlink is the same tree');
    assert.equal(await resolveRepoRoot(path.join(repo, 'nested')), fs.realpathSync(repo), 'inside a checkout: the repo root');
    assert.equal(await resolveRepoRoot(plain), fs.realpathSync(plain), 'not a checkout: its own realpath');

    const fetchFn = armed([repo]);
    const client = createTrustedReposClient({ fetchFn, env: CTM_ENV, logger: recordingLogger() });
    assert.equal(await client.isTrustedProjectRoot(linked), true);
    assert.equal(await client.isTrustedProjectRoot(path.join(repo, 'nested')), true, 'a subdirectory is keyed by its repo root');
    assert.equal(await client.isTrustedProjectRoot(plain), false);

    // The same rule when the LISTED path is the symlink: both sides canonicalise.
    const listed = armed([linked]);
    const client2 = createTrustedReposClient({ fetchFn: listed, env: CTM_ENV, logger: recordingLogger() });
    assert.equal(await client2.isTrustedProjectRoot(repo), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a single-dispatch memo reads once; the next dispatch sees the revocation', async () => {
  const dir = tempDir();
  const other = tempDir();
  try {
    let roots = [dir, other];
    const fetchFn = ctmSettings({ [REPO_TRUST_ENFORCE_SETTING]: true });
    const live = async (url) => {
      const answer = await fetchFn(url);
      const key = new URL(String(url)).searchParams.get('key');
      if (key !== TRUSTED_REPO_ROOTS_SETTING) return answer;
      const parsed = JSON.parse(await answer.text());
      return { ...answer, text: async () => JSON.stringify({ ...parsed, value: roots }) };
    };
    const client = createTrustedReposClient({ fetchFn: live, env: CTM_ENV, logger: recordingLogger() });
    const memo = new Map();
    assert.equal(await client.isTrustedProjectRoot(dir, { memo }), true);
    assert.equal(fetchFn.calls.length, 2, 'one dispatch, one read (per settings key)');
    assert.equal(await client.isTrustedProjectRoot(dir, { memo }), true);
    assert.equal(fetchFn.calls.length, 2, 'a repeat within the same dispatch reuses the read');
    assert.equal(await client.isTrustedProjectRoot(other, { memo }), true, 'a second root shares the read');
    assert.equal(fetchFn.calls.length, 2);

    // Revocation: the next dispatch must not inherit the previous answer.
    roots = [other];
    assert.equal(await client.isTrustedProjectRoot(dir, { memo: new Map() }), false);
    assert.equal(await client.isTrustedProjectRoot(other, { memo: new Map() }), true);
    assert.equal(fetchFn.calls.length, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('an enforcement-off answer is reused across dispatches; an enforcement-on answer never is', async () => {
  const dir = tempDir();
  try {
    // Off (the old-build absent shape): previously a dispatch read nothing, so the off state is reused
    // for OFF_STATE_TTL_MS instead of costing two loopback reads per dispatch.
    assert.ok(OFF_STATE_TTL_MS > 0 && OFF_STATE_TTL_MS <= 60000);
    const off = ctmSettings({});
    const offClient = createTrustedReposClient({ fetchFn: off, env: CTM_ENV, logger: recordingLogger() });
    for (let i = 0; i < 3; i += 1) assert.equal(await offClient.isTrustedProjectRoot(dir, { memo: new Map() }), true);
    assert.equal(off.calls.length, 2, 'three dispatches with enforcement off share one read of each key');

    // On: every dispatch reads again, so a revocation is never delayed by the cache.
    const on = armed([dir]);
    const onClient = createTrustedReposClient({ fetchFn: on, env: CTM_ENV, logger: recordingLogger() });
    for (let i = 0; i < 3; i += 1) assert.equal(await onClient.isTrustedProjectRoot(dir, { memo: new Map() }), true);
    assert.equal(on.calls.length, 6, 'an enforcement-on state is re-read on every dispatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canonicalRoot and normalizeTrustedRoots hold the identity rules', () => {
  const dir = tempDir();
  try {
    assert.equal(canonicalRoot(dir), fs.realpathSync(dir));
    assert.equal(canonicalRoot(path.join(dir, 'missing')), path.join(dir, 'missing'));
    assert.equal(canonicalRoot(''), null);
    assert.equal(canonicalRoot(null), null);
    assert.deepEqual(normalizeTrustedRoots({ value: [dir, '', 7, null] }), [fs.realpathSync(dir)]);
    assert.deepEqual(normalizeTrustedRoots(undefined), []);
    assert.equal(normalizeTrustedRoots({ value: { not: 'a list' } }), null);
    assert.equal(normalizeTrustedRoots({ value: 'not json' }), null);
    assert.deepEqual(normalizeTrustedRoots({ value: JSON.stringify([dir]) }), [fs.realpathSync(dir)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
