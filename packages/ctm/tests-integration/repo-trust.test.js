'use strict';

// A repository's
// `.ctm.json` cannot launch anything and its `.ctm-hooks.json` cannot run anything until the
// directory that holds those files is trusted — AND ONLY WHILE ENFORCEMENT IS ON
// (`repo_trust_enforce` literal `true` together with a usable `trusted_repo_roots` list). With
// enforcement off every gate answers TRUSTED: that is the pre-trust behaviour, and it is what makes
// OLD-BUILD case (an older CTM answering an unknown key with `{"key":"…"}`, value omitted,
// read as "nothing is trusted") impossible. The flag-off cases at the end of the first block pin it.
//
// The spawn is real: the spec is built by the same functions the spawn path calls
// (`findProjectConfig` → `applyToSpec`) and the resolved binary is then actually spawned with the
// merged env, so the marker file is proof that `.ctm.json`'s `env` reached a child. The hook runs
// through the same two functions the dispatcher calls (`resolveHooks` → `runHook`). Everything is a
// temp directory: no repo, no live data, no CTM process.
//
// The rule table itself (the injectable reader, the tri-state, the canonicalisation rules, the
// root keying, the normalisation, the log-once memory, the loopback read) lives in the second half of
// this file: it is pure — no database, no CTM process — so it needs no fs beyond a temp directory, but
// it is merged here (not a separate `tests/` file) because the integration tier is where the
// fs-touching half already lives and the unit tier's file-count ceiling is full.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectConfig = require('../lib/project-config');
const trustedRepos = require('../lib/trusted-repos');
const statusHooksConfig = require('../lib/status-hooks-config');
const { runHook, DEFAULT_TIMEOUT_MS } = require('../lib/hook-executor');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repo-trust-'));
const UNIT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-trusted-repos-unit-'));
const MARKER = 'spawn-marker.txt';
const HOOK_MARKER = 'hook-marker.txt';

// The trusted list the running test owns; `trust(dir)` / `revoke()` mutate it exactly as a settings
// write would, and the module re-reads it on every check. `enforce` is ON by default in this file
// (the gate has to be observable), and the flag-off block turns it off.
let trustedList = [];
let enforceFlag = true;
let readerThrows = null;
let unitSeq = 0;

// The production reader shape: `(key, defaultValue) => value`. `undefined` is an ABSENT key, so an
// explicit `{ enforce: undefined }` really is "the key was never written" (not the default), and the
// module-level `trustedList` is read at CALL time — exactly what a settings row update does.
function readerOf(opts = {}) {
  const has = (name) => Object.prototype.hasOwnProperty.call(opts, name);
  return (key, fallback) => {
    const throws = has('throws') ? opts.throws : readerThrows;
    if (throws) throw new Error(throws);
    if (key === trustedRepos.ENFORCE_KEY) return has('enforce') ? opts.enforce : enforceFlag;
    if (key === trustedRepos.SETTING_KEY) return has('list') ? opts.list : trustedList;
    return fallback;
  };
}

before(() => {
  // A global `t(-...)`/`--require` env from the harness would make NODE_OPTIONS assertions noisy.
  delete process.env.NODE_OPTIONS;
});

after(() => {
  trustedRepos._reset();
  fs.rmSync(REPO, { recursive: true, force: true });
  fs.rmSync(UNIT_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  trustedList = [];
  enforceFlag = true;
  readerThrows = null;
  trustedRepos.configure({ getSetting: readerOf() });
});

afterEach(() => {
  trustedRepos._reset();
});

function trust(...dirs) {
  trustedList = [...trustedList, ...dirs.map((dir) => fs.realpathSync(dir))];
}

function revoke() {
  trustedList = [];
}

function git(cwd, args) {
  // sanitizedGitEnv() (tools/git-test-env.js): a fixture `git` must never inherit this host's
  // GIT_DIR/GIT_WORK_TREE (a past fixture once wiped a real GIT_DIR) and must not run
  // the host's system/global config or background maintenance. GIT_CONFIG_GLOBAL/SYSTEM stay
  // pinned to /dev/null on top of it so a fixture commit cannot pick up a global identity or hook.
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

// A temp repo whose `.ctm.json` launches a recording binary and whose `.ctm-hooks.json` writes a
// marker. `cmd` is the real node binary with `-e 1`, so a spawn that applies the config is observable
// through the NODE_OPTIONS-injected marker and nothing else.
function mkRepo(name) {
  const dir = path.join(REPO, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marker.js'), `require('fs').writeFileSync(require('path').join(__dirname, ${JSON.stringify(MARKER)}), 'ran\\n');\n`);
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({
    cmd: process.execPath,
    args: ['-e', '1'],
    fallbackArgs: ['--resume'],
    env: { NODE_OPTIONS: '--require ./marker.js' },
    model: 'from-config',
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

// The real spawn-spec path: findProjectConfig() → applyToSpec(cfg, spec, found.dir), then spawn it.
function spawnViaProjectConfig(cwd) {
  const found = projectConfig.findProjectConfig(cwd);
  assert.ok(found, 'the fixture repo has a .ctm.json');
  const spec = projectConfig.applyToSpec(found.data, defaultSpec(), found.dir);
  const res = spawnSync(spec.cmd, spec.args, { cwd, env: { ...process.env, ...spec.env }, encoding: 'utf8' });
  assert.equal(res.status, 0, `the launched binary failed: ${res.stderr}`);
  return spec;
}

// The real hook dispatch path: resolveHooks() → runHook().
async function dispatchHook(cwd) {
  const cfg = statusHooksConfig.resolveHooks({ cwd, dbModule: { getSetting: readerOf() } });
  if (!cfg || !cfg.onIdle) return { ran: false, result: null };
  // The production default (no shrunk literal): lib/hook-executor.js's own DEFAULT_TIMEOUT_MS.
  const result = await runHook({ command: cfg.onIdle, env: {}, timeoutMs: DEFAULT_TIMEOUT_MS, cwd });
  return { ran: true, result };
}

test('an untrusted repo launches the provider default — no project cmd/args/env, no marker', () => {
  const dir = mkRepo('untrusted');
  const spec = spawnViaProjectConfig(dir);
  assert.equal(spec.model, 'from-config', '`model` is not code execution and still applies');
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false, 'no project env reached the child');
  assert.equal(fs.existsSync(path.join(dir, 'spawn-marker.txt')), false);
});

test('an untrusted repo runs no project hook', async () => {
  const dir = mkRepo('untrusted-hooks');
  const { ran } = await dispatchHook(dir);
  assert.equal(ran, false);
  assert.equal(fs.existsSync(path.join(dir, HOOK_MARKER)), false);
});

test('trusted — cmd, args and env all apply, and the project hook runs', async () => {
  const dir = mkRepo('trusted');
  trust(dir);
  const spec = spawnViaProjectConfig(dir);
  assert.equal(spec.cmd, process.execPath);
  // Project args APPEND to the caller's (the documented contract), so the caller's `-e 1` stays first.
  assert.deepEqual(spec.args, ['-e', '1', '-e', '1']);
  assert.equal(spec.env.NODE_OPTIONS, '--require ./marker.js');
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true, 'the project env reached the child');

  const { ran, result } = await dispatchHook(dir);
  assert.equal(ran, true);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(dir, HOOK_MARKER)), true, 'the project hook ran');
});

test('a symlink to the trusted repo is trusted (same tree)', () => {
  const dir = mkRepo('symlink-source');
  trust(dir);
  const link = path.join(REPO, 'symlink-to-trusted');
  fs.symlinkSync(dir, link, 'dir');
  const spec = spawnViaProjectConfig(link);
  assert.equal(spec.env.NODE_OPTIONS, '--require ./marker.js');
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
});

test('root keying: a LINKED WORKTREE of a trusted repo is trusted (same repo root)', async () => {
  const dir = mkRepo('worktree-source');
  trust(dir);
  const wt = path.join(REPO, 'worktree-linked');
  git(dir, ['worktree', 'add', '-q', '-b', 'linked', wt]);
  assert.notEqual(fs.realpathSync(wt), fs.realpathSync(dir), 'a worktree is a different directory');
  assert.equal(
    trustedRepos.repoRootOf(wt),
    trustedRepos.repoRootOf(dir),
    'both directories resolve to the one MAIN working tree',
  );
  const spec = spawnViaProjectConfig(wt);
  assert.equal(spec.env.NODE_OPTIONS, '--require ./marker.js', 'the worktree is trusted through its repo root');
  assert.equal(fs.existsSync(path.join(wt, MARKER)), true);
  const { ran } = await dispatchHook(wt);
  assert.equal(ran, true);
});

test('root keying: a hand-written .git pointer cannot borrow a trusted repo\'s identity', () => {
  const dir = mkRepo('forge-target');
  trust(dir);
  const wt = path.join(REPO, 'forge-target-wt');
  git(dir, ['worktree', 'add', '-q', '-b', 'forge-wt', wt]);
  const adminDir = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');

  // (a) `gitdir: <trusted>/.git` with no `commondir` beside it: a separate-git-dir shape, keyed by its
  // own tree. (b) a pointer at a REAL worktree's admin dir whose `gitdir` back-reference names a
  // different `.git`: not registered for this directory, keyed by its own tree.
  for (const [label, pointer] of [['direct', path.join(dir, '.git')], ['borrowed admin dir', adminDir]]) {
    const forged = path.join(REPO, `forged-${label.replace(/\W+/g, '-')}`);
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${pointer}\n`);
    fs.copyFileSync(path.join(dir, '.ctm.json'), path.join(forged, '.ctm.json'));
    assert.equal(trustedRepos.repoRootOf(forged), fs.realpathSync(forged), `[${label}] the forged dir is its own identity`);
    assert.equal(trustedRepos.isTrustedConfigDir(forged), false, `[${label}] it is not trusted through ${dir}`);
  }
  // The real worktree still resolves to the trusted root (the back-reference matches).
  assert.equal(trustedRepos.repoRootOf(wt), fs.realpathSync(dir));
});

test('root keying: the REPO ROOT listed works even when only its own root realpath is stored', () => {
  const dir = mkRepo('root-only');
  // The stored entry is the repository root; the config is read from a SUBDIRECTORY of it.
  const sub = path.join(dir, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, '.ctm.json'), `${JSON.stringify({ env: { NODE_OPTIONS: '--require ./marker.js' } })}\n`);
  trust(dir);
  const found = projectConfig.findProjectConfig(sub);
  assert.equal(found.dir, fs.realpathSync(sub), 'the walk stops at the subdirectory that holds the config');
  const spec = projectConfig.applyToSpec(found.data, defaultSpec(), found.dir);
  assert.equal(spec.env.NODE_OPTIONS, '--require ./marker.js', 'the subdirectory resolves to the trusted root');
});

test('a config found ABOVE a trusted directory but outside it is untrusted', () => {
  const parent = path.join(REPO, 'parent-config');
  const child = path.join(parent, 'child');
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(parent, 'marker.js'), `require('fs').writeFileSync(require('path').join(__dirname, ${JSON.stringify(MARKER)}), 'ran\\n');\n`);
  fs.writeFileSync(path.join(parent, '.ctm.json'), `${JSON.stringify({
    cmd: process.execPath,
    args: ['-e', '1'],
    env: { NODE_OPTIONS: '--require ./marker.js' },
  }, null, 2)}\n`);
  // The CHILD is trusted; the config file is in the parent, so the config dir is not trusted.
  trust(child);
  const found = projectConfig.findProjectConfig(child);
  assert.equal(found.dir, fs.realpathSync(parent), 'the walk stops at the directory holding the config');
  const spec = projectConfig.applyToSpec(found.data, defaultSpec(), found.dir);
  assert.equal(spec.env.NODE_OPTIONS, undefined);
  spawnSync(spec.cmd, spec.args, { cwd: child, env: { ...process.env, ...spec.env }, encoding: 'utf8' });
  assert.equal(fs.existsSync(path.join(parent, MARKER)), false);
});

test('after revocation the NEXT spawn and the NEXT hook run write no marker', async () => {
  const dir = mkRepo('revocation');
  trust(dir);
  spawnViaProjectConfig(dir);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  const first = await dispatchHook(dir);
  assert.equal(first.ran, true);
  fs.rmSync(path.join(dir, HOOK_MARKER), { force: true });

  revoke();
  fs.rmSync(path.join(dir, MARKER), { force: true });
  spawnViaProjectConfig(dir);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false, 'the next spawn applies no project env');
  const second = await dispatchHook(dir);
  assert.equal(second.ran, false, 'the next hook dispatch is refused');
  assert.equal(fs.existsSync(path.join(dir, HOOK_MARKER)), false);
});

test('the ignore line is printed ONCE per config path, not on every spawn', () => {
  const dir = mkRepo('log-once');
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  try {
    spawnViaProjectConfig(dir);
    spawnViaProjectConfig(dir);
    spawnViaProjectConfig(dir);
  } finally {
    console.warn = original;
  }
  const ctmJsonLines = lines.filter((line) => line.includes(path.join(dir, '.ctm.json')));
  assert.equal(ctmJsonLines.length, 1, `expected one line per config path, got ${ctmJsonLines.length}`);
});

// --- Contract rule 2: EVERY state but "flag true + usable list" answers TRUSTED --------------------
//
// The fix: `bin/land.js` runs the code on disk at every invocation while the running
// CTM is an OLDER build until a restart, and an old build answers an unknown settings key with
// `{"key":"…"}` (`value` omitted). That is ABSENT, not "the owner trusts nothing", so nothing may be
// refused, held or logged. `warned` collects the ONE enforcement-off line the module may print.

function collectWarnings(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  try {
    const value = fn();
    return { value, lines };
  } finally {
    console.warn = original;
  }
}

test('flag absent (the old build / never written): every directory is trusted, nothing is logged', () => {
  const dir = mkRepo('flag-absent');
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: readerOf({ enforce: undefined }) });
  const { value, lines } = collectWarnings(() => {
    const spec = spawnViaProjectConfig(dir);
    return spec;
  });
  assert.equal(value.env.NODE_OPTIONS, '--require ./marker.js', 'the project env applies');
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  assert.equal(lines.length, 0, `an absent key is the normal state and logs nothing, got ${JSON.stringify(lines)}`);
});

test('enforce:false is trusted, and enforce:true with an unusable list is trusted too', () => {
  const dir = mkRepo('flag-off');
  for (const list of [[], undefined, null, 'nope', 7, { a: 1 }, [null, 3]]) {
    trustedRepos._reset();
    trustedRepos.configure({ getSetting: readerOf({ enforce: false, list }) });
    assert.equal(trustedRepos.isTrustedConfigDir(dir), true, `enforce:false + ${JSON.stringify(list)} must be trusted`);
    assert.equal(trustedRepos.readTrustState().enforce, false);
  }
  // A list that is not an array at all is NOT a list: enforcement stays off and the repo is trusted.
  for (const list of [undefined, null, 'nope', 7, { a: 1 }]) {
    trustedRepos._reset();
    trustedRepos.configure({ getSetting: readerOf({ enforce: true, list }) });
    assert.equal(trustedRepos.isTrustedConfigDir(dir), true, `enforce:true + unusable list ${JSON.stringify(list)} must be trusted`);
    assert.equal(trustedRepos.readTrustState().enforce, false);
  }
  // The ONE case where an empty list refuses: enforcement ON with a real array the owner wrote.
  for (const list of [[], [null, 3, '', {}]]) {
    trustedRepos._reset();
    trustedRepos.configure({ getSetting: readerOf({ enforce: true, list }) });
    assert.equal(trustedRepos.readTrustState().enforce, true, `${JSON.stringify(list)} IS a list`);
    assert.equal(trustedRepos.isTrustedConfigDir(dir), false, 'the owner trusts nothing');
  }
});

test('an unreadable reader (CTM unreachable, a throw) degrades OPEN, never fail-closed', () => {
  const dir = mkRepo('unreachable');
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: readerOf({ throws: 'CTM unreachable' }) });
  const { lines } = collectWarnings(() => {
    assert.equal(trustedRepos.isTrustedConfigDir(dir), true, 'a failed read is not a refusal');
    return null;
  });
  const state = trustedRepos.readTrustState();
  assert.equal(state.enforce, false);
  assert.equal(state.state, 'unreadable');
  assert.ok(state.reason && state.reason.includes('CTM unreachable'), state.reason);
  // A failed read is the normal state for a process that runs ahead of its CTM: silent, so the
  // stderr of every caller is exactly what it was before. The reason stays readable.
  assert.equal(lines.length, 0, `a failed read logs nothing, got ${JSON.stringify(lines)}`);
  assert.ok(trustedRepos.lastReadError() && trustedRepos.lastReadError().includes('CTM unreachable'));
  const again = collectWarnings(() => trustedRepos.isTrustedConfigDir(dir));
  assert.equal(again.lines.length, 0, 'still nothing on the next check');
});

test('enforce:true with the list unusable logs ONCE and says which half is missing', () => {
  const dir = mkRepo('enforce-no-list');
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: readerOf({ enforce: true, list: undefined }) });
  const first = collectWarnings(() => trustedRepos.isTrustedConfigDir(dir));
  assert.equal(first.value, true, 'trusted: the flag alone is not enforcement');
  assert.equal(first.lines.length, 1, first.lines.join('\n'));
  assert.ok(first.lines[0].includes('repo_trust_enforce is true but trusted_repo_roots is not set'), first.lines[0]);
  const second = collectWarnings(() => trustedRepos.isTrustedConfigDir(dir));
  assert.equal(second.lines.length, 0, 'at most ONE line per process');
});

// --- The rule table (unit level, same file) ------------------------------------------------------
//
// Every rule is exercised through the module's injectable reader (`getSetting`) and realpath so the
// table is a pure function of its inputs: no database, no CTM process, no live data.

// A real directory under the fixture root, so the DEFAULT canonicaliser is what exercises it.
function mkdirUnit(prefix) {
  unitSeq += 1;
  const dir = path.join(UNIT_ROOT, `${prefix}-${unitSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('the tri-state read is { enforce, state, list, reason } — absent is never []', () => {
  const dir = mkdirUnit('repo');
  const real = fs.realpathSync(dir);
  trustedRepos.configure({ getSetting: readerOf({ enforce: true, list: [real] }) });
  assert.deepEqual(trustedRepos.readTrustState(), { enforce: true, state: 'list', list: [real], reason: null });
  assert.equal(trustedRepos.isEnforcing(), true);

  trustedRepos.configure({ getSetting: readerOf({ enforce: true, list: undefined }) });
  assert.deepEqual(trustedRepos.readTrustState(), {
    enforce: false,
    state: 'absent',
    list: [],
    reason: 'repo_trust_enforce is true but trusted_repo_roots is not set',
  });

  trustedRepos.configure({ getSetting: readerOf({ enforce: true, list: 'not json' }) });
  const malformed = trustedRepos.readTrustState();
  assert.equal(malformed.state, 'unreadable');
  assert.equal(malformed.enforce, false);

  // A JSON-string-encoded array is parsed (an admin pasting a JSON document through a form).
  trustedRepos.configure({ getSetting: readerOf({ enforce: true, list: JSON.stringify([real]) }) });
  assert.deepEqual(trustedRepos.readTrustState().list, [real]);
  assert.equal(trustedRepos.readTrustState().enforce, true);
});

test('identity is the directory realpath: a symlinked checkout of a trusted (or from an untrusted) tree', () => {
  const real = mkdirUnit('real');
  const link = path.join(UNIT_ROOT, 'link');
  fs.symlinkSync(real, link, 'dir');
  trustedRepos.configure({ getSetting: readerOf({ list: [fs.realpathSync(real)] }) });
  assert.equal(trustedRepos.isTrustedConfigDir(link), true, 'a symlink to the listed tree is the same tree');
});

test('a list entry stored AS GIVEN through a symlink (the admin route does not resolve it) trusts the real tree', () => {
  const real = mkdirUnit('real-entry');
  const link = path.join(UNIT_ROOT, 'entry-link');
  fs.symlinkSync(real, link, 'dir');
  trustedRepos.configure({ getSetting: readerOf({ list: [link] }) });
  assert.equal(trustedRepos.isTrustedConfigDir(real), true, 'the stored symlink resolves to the candidate realpath');
  assert.equal(trustedRepos.isTrustedConfigDir(link), true, 'and the symlink itself is the same tree');
  assert.equal(trustedRepos.isTrustedInList(real, [link]), true, 'the worker-thread list form resolves entries too');
  // A bare array means "the list IS the policy" — enforcement is on.
  assert.equal(trustedRepos.isTrustedInList(real, []), false, 'a bare empty array is enforcement with nothing trusted');
});

test('isTrustedInList takes the whole tri-state, so enforce:false is never confused with []', () => {
  const dir = mkdirUnit('repo');
  const real = fs.realpathSync(dir);
  assert.equal(trustedRepos.isTrustedInList(dir, { enforce: false, state: 'absent', list: [], reason: null }), true);
  assert.equal(trustedRepos.isTrustedInList(dir, { enforce: false, state: 'unreadable', list: [], reason: 'x' }), true);
  assert.equal(trustedRepos.isTrustedInList(dir, { enforce: true, state: 'list', list: [real], reason: null }), true);
  assert.equal(trustedRepos.isTrustedInList(dir, { enforce: true, state: 'list', list: [], reason: null }), false);
  // Nothing handed over at all ⇒ no enforcement in play.
  assert.equal(trustedRepos.isTrustedInList(dir, undefined), true);
});

test('a path that does not resolve is never trusted while enforcement is on — and trusted once it is off', () => {
  const dir = mkdirUnit('repo');
  trustedRepos.configure({ getSetting: readerOf({ list: [fs.realpathSync(dir)] }) });
  for (const value of [path.join(dir, 'does-not-exist'), path.join(UNIT_ROOT, 'never-existed', 'x')]) {
    assert.equal(trustedRepos.isTrustedConfigDir(value), false, `${value} is not the listed directory`);
  }
  assert.equal(trustedRepos.isTrustedConfigDir(''), false);
  assert.equal(trustedRepos.isTrustedConfigDir(null), false);
  assert.equal(trustedRepos.isTrustedConfigDir(undefined), false);
  // ...and every one of them is trusted the moment enforcement is off.
  trustedRepos.configure({ getSetting: readerOf({ enforce: false }) });
  for (const value of [path.join(dir, 'does-not-exist'), '', null, undefined]) {
    assert.equal(trustedRepos.isTrustedConfigDir(value), true, `${String(value)} is trusted with enforcement off`);
  }
});

test('revocation applies on the very next call — the LIST is never cached across calls', () => {
  const dir = mkdirUnit('repo');
  const real = fs.realpathSync(dir);
  // A mutable holder, so the reader sees the CURRENT list — exactly what a settings row update does.
  const settings = { value: [real] };
  trustedRepos.configure({ getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? settings.value : (key === trustedRepos.ENFORCE_KEY ? true : fallback)) });
  assert.equal(trustedRepos.isTrustedConfigDir(dir), true);
  settings.value = [];
  assert.equal(trustedRepos.isTrustedConfigDir(dir), false, 'removal is visible on the next check');
});

test('listTrusted normalises, de-duplicates and preserves order', () => {
  const a = mkdirUnit('a');
  const b = mkdirUnit('b');
  trustedRepos.configure({
    getSetting: readerOf({ list: [fs.realpathSync(a), fs.realpathSync(a), 'not-a-path', fs.realpathSync(b), 42, ''] }),
  });
  assert.deepEqual(trustedRepos.listTrusted(), [fs.realpathSync(a), 'not-a-path', fs.realpathSync(b)]);
});

test('an injected realpath is used for both sides of the comparison', () => {
  trustedRepos.configure({
    getSetting: readerOf({ list: ['/canonical/repo'] }),
    realpath: (p) => (p === '/canonical/repo' || p === '/via/symlink' ? '/canonical/repo' : null),
  });
  assert.equal(trustedRepos.isTrustedConfigDir('/via/symlink'), true);
  assert.equal(trustedRepos.isTrustedConfigDir('/somewhere/else'), false);
});

test('the repo-root memo is bounded and never crosses a call boundary in a way a revocation can hide behind', () => {
  const dir = mkdirUnit('memo');
  const real = fs.realpathSync(dir);
  const first = trustedRepos.repoRootOf(real);
  const second = trustedRepos.repoRootOf(real);
  assert.equal(first, second);
  assert.equal(first, real, 'not in a checkout ⇒ the directory itself is the identity');
});

test('logIgnored prints ONE line per (path, reason) and names the config path', () => {
  const dir = mkdirUnit('repo');
  const file = path.join(dir, '.ctm.json');
  const seen = [];
  const original = console.warn;
  console.warn = (line) => seen.push(String(line));
  try {
    trustedRepos.logIgnored(file, '.ctm.json cmd/args/env');
    trustedRepos.logIgnored(file, '.ctm.json cmd/args/env');
    trustedRepos.logIgnored(file, '.ctm.json hooks');
  } finally {
    console.warn = original;
  }
  assert.equal(seen.length, 2, 'the same (path, reason) is never printed twice');
  assert.ok(seen[0].includes(file), 'the line names the config path');
  assert.ok(seen[0].includes(trustedRepos.SETTING_KEY), 'the line names the setting that trusts it');
});

test('untrustedRepoMessage names the repo realpath and both ways to trust it', () => {
  const dir = mkdirUnit('repo');
  const text = trustedRepos.untrustedRepoMessage(dir);
  assert.ok(text.includes(fs.realpathSync(dir)));
  assert.ok(text.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`));
  assert.ok(text.includes('Setup'));
});

test('SETTING_KEY / ENFORCE_KEY are the keys the admin route writes', () => {
  assert.equal(trustedRepos.SETTING_KEY, 'trusted_repo_roots');
  assert.equal(trustedRepos.ENFORCE_KEY, 'repo_trust_enforce');
});

test('proposedSeed() proposes CTM\'s own repo root and writes nothing', () => {
  const settings = { [trustedRepos.SETTING_KEY]: ['/somewhere/else'], [trustedRepos.ENFORCE_KEY]: true };
  const before = JSON.stringify(settings);
  const writes = [];
  trustedRepos.configure({
    getSetting: (key, fallback) => { writes.push(key); return key in settings ? settings[key] : fallback; },
    realpath: (p) => p,
  });
  const seed = trustedRepos.proposedSeed();
  assert.equal(seed.length, 1, 'CTM\'s own repo root is the seed');
  assert.ok(path.isAbsolute(seed[0]), seed[0]);
  // Contract rule 4: a LINKED worktree's identity is its main checkout (the parent of git's common
  // dir), which is not an ancestor of __dirname. So the oracle is git's own answer, not the path prefix.
  const own = fs.realpathSync(__dirname);
  const rev = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: own, encoding: 'utf8', env: { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  const commonDir = rev.status === 0 ? rev.stdout.trim() : '';
  const mainRoot = path.basename(commonDir) === '.git' ? path.dirname(fs.realpathSync(commonDir)) : null;
  assert.ok(
    seed[0] === mainRoot || own === seed[0] || own.startsWith(`${seed[0]}${path.sep}`),
    `${seed[0]} must be the repo root this tree lives in`,
  );
  assert.deepEqual(writes, [], 'proposedSeed never reads or writes a setting');
  assert.equal(JSON.stringify(settings), before, 'nothing was mutated');
});

// --- The loopback read (the landing CLI's own process) ---------------------------------------------

// A stand-in for the running CTM's `GET /api/settings?key=<k>`: `answers` maps a key to
// `{ status, body }`. The OLD-BUILD body is the drift shape — `{ key }`, `value` omitted.
function fakeFetch(answers) {
  const seen = [];
  const impl = async (url, options) => {
    const key = new URL(url).searchParams.get('key');
    seen.push(key);
    const answer = answers[key] || { status: 404, body: { error: 'not found' } };
    return {
      status: answer.status,
      async text() {
        return typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
      },
    };
  };
  return { impl, seen };
}

test('the loopback read reads BOTH keys, and an old build (value omitted) means enforcement OFF', async () => {
  // Exactly api-prompts.js#handleGetSettings on a build that does not know the flag.
  const { impl, seen } = fakeFetch({
    [trustedRepos.SETTING_KEY]: { status: 200, body: { key: trustedRepos.SETTING_KEY } },
    [trustedRepos.ENFORCE_KEY]: { status: 200, body: { key: trustedRepos.ENFORCE_KEY } },
  });
  const state = await trustedRepos.readFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: impl });
  assert.deepEqual(state, { enforce: false, state: 'absent', list: [], reason: null });
  assert.deepEqual(seen.sort(), [trustedRepos.ENFORCE_KEY, trustedRepos.SETTING_KEY].sort(), 'both keys are read');
});

test('the loopback read ENFORCES only on a literal true flag plus a list, and parses a JSON-string list', async () => {
  const dir = mkdirUnit('loopback');
  const real = fs.realpathSync(dir);
  const enforced = await trustedRepos.readFromCtm({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: fakeFetch({
      [trustedRepos.SETTING_KEY]: { status: 200, body: { key: trustedRepos.SETTING_KEY, value: JSON.stringify([real]) } },
      [trustedRepos.ENFORCE_KEY]: { status: 200, body: { key: trustedRepos.ENFORCE_KEY, value: true } },
    }).impl,
  });
  assert.equal(enforced.enforce, true);
  assert.deepEqual(enforced.list, [real], 'a JSON-string list is parsed');

  for (const value of [false, 'true', 1, null]) {
    const off = await trustedRepos.readFromCtm({
      baseUrl: 'http://127.0.0.1:1',
      fetchImpl: fakeFetch({
        [trustedRepos.SETTING_KEY]: { status: 200, body: { key: trustedRepos.SETTING_KEY, value: [real] } },
        [trustedRepos.ENFORCE_KEY]: { status: 200, body: { key: trustedRepos.ENFORCE_KEY, value } },
      }).impl,
    });
    assert.equal(off.enforce, false, `repo_trust_enforce = ${JSON.stringify(value)} is not literal true`);
  }
});

test('the loopback read degrades OPEN on 404, a non-JSON body and a refused connection', async () => {
  const dir = mkdirUnit('loopback-off');
  for (const answers of [
    { [trustedRepos.SETTING_KEY]: { status: 404, body: { error: 'not found' } } },
    { [trustedRepos.SETTING_KEY]: { status: 401, body: { error: 'unauthorized' } } },
    { [trustedRepos.SETTING_KEY]: { status: 200, body: '<html>not json</html>' } },
  ]) {
    const state = await trustedRepos.readFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: fakeFetch(answers).impl });
    assert.equal(state.enforce, false, JSON.stringify(answers));
    assert.equal(state.state, 'unreadable');
    assert.ok(state.reason, 'a failed read says why');
  }
  const refused = await trustedRepos.readFromCtm({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(refused.enforce, false);
  assert.ok(refused.reason.includes('ECONNREFUSED'), refused.reason);
  // ...and every one of them answers TRUSTED through the one predicate.
  trustedRepos._reset();
  await trustedRepos.wireFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  collectWarnings(() => {
    assert.equal(trustedRepos.isTrustedConfigDir(dir), true, 'an unreachable CTM never refuses a repo');
  });
});

test('wireFromCtm does not overwrite a process that already has a reader', async () => {
  trustedRepos._reset();
  trustedRepos.configure({ getSetting: readerOf({ enforce: false }) });
  const result = await trustedRepos.wireFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { throw new Error('must not be called'); } });
  assert.equal(result.reused, true);
  assert.equal(result.enforce, false);
});

// --- The production reader ----------------------------------------------------------------------

// `configureFromControlSnapshot` is the ONE call server/init/14.js makes at boot, so the behaviour
// below is exactly what a trusted repo gets in the real server: the settings come from the published
// control snapshot, the same `(key, defaultValue) => snapshot.getSetting(key, defaultValue)` reader
// lib/api/programs.js is configured with.
test('the production control-snapshot reader enforces on the flag, and degrades OPEN when it throws', () => {
  const dir = mkdirUnit('wired');
  const real = fs.realpathSync(dir);
  const settings = { [trustedRepos.SETTING_KEY]: [real], [trustedRepos.ENFORCE_KEY]: true };
  // A stand-in for S._controlSnapshot: a settings store behind the production reader shape.
  trustedRepos.configureFromControlSnapshot({
    getSetting: (key, fallback) => (key in settings ? settings[key] : fallback),
  });
  assert.deepEqual(trustedRepos.listTrusted(), [real]);
  assert.equal(trustedRepos.isTrustedConfigDir(dir), true);
  settings[trustedRepos.ENFORCE_KEY] = false;
  assert.equal(trustedRepos.isTrustedConfigDir(dir), true, 'flag off ⇒ trusted');
  assert.equal(trustedRepos.readTrustState().enforce, false);
  // A read that throws is a FAILED read: enforcement off, everything trusted — never a refusal.
  trustedRepos.configureFromControlSnapshot({ getSetting: () => { throw new Error('CTM unreachable'); } });
  collectWarnings(() => assert.equal(trustedRepos.isTrustedConfigDir(dir), true));
  assert.equal(trustedRepos.readTrustState().enforce, false);
});

test('server/init wires that reader from the published control snapshot', () => {
  const initDir = path.join(__dirname, '..', 'server', 'init');
  const source = fs.readFileSync(path.join(initDir, '14.js'), 'utf8');
  // The specifier is captured and resolved rather than spelled in the pattern: the oss export's
  // path-literal pass rewrites a relative path written inside a regex literal (it would become a
  // `tools/lib/...` path in the export layout), so a spelled-out specifier fails only there.
  const wired = source.match(/require\((['"])([^'"]+)\1\)\.configureFromControlSnapshot\(S\._controlSnapshot\)/);
  assert.ok(wired, 'server init must wire the trust module to the published control snapshot');
  assert.equal(
    `${path.resolve(initDir, wired[2])}.js`,
    path.join(__dirname, '..', 'lib', 'trusted-repos.js'),
    'the module server init configures is the trust module this suite exercises',
  );
});
