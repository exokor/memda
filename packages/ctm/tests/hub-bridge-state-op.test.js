'use strict';

// The
// `machine.state` op, exercised against REAL git:
//
//   A temp repo whose `main` is 2 ahead / 1 behind `refs/remotes/origin/main`, with a dirty
//          tracked file -> the exact MachineState.repo values (and clean -> dirty false).
//   A hung git (a PATH stub dir whose `git` never returns) with an injected 200 ms per-call
//          deadline -> every repo field null and `errors.* === 'timeout'`, proved causally (a stub
//          that had FINISHED would exit 0, not time out) and never by a wall-clock budget.
//   `{ref:'x'}` is `invalid_request`, and the module never reaches a shell: no `exec(` other
//          than `execFile(`, no `shell: true`, no fetch/`git fetch` (static).
//   A directory that is not a repo -> every repo field null with `not_a_repo`.
//   Both names are registered (tier `read`), locally and as the relay form.
//
// Every git spawn of this file's fixtures goes through tests/helpers/git-repo-fixture.js, which
// routes it through tools/git-test-env.js#sanitizedGitEnv() (the GIT_DIR-leak incident) and
// keeps the spawn out of this unit-tier file (tools/classify-test-tier.js: a git spawn in a
// `tests/**.test.js` file is an integration/e2e placement signal). The op itself hands git only
// PATH/HOME/LANG, so it can never inherit an ambient GIT_DIR either.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { stripComments } = require('../../../tools/lib/lint-mask');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');
const hubBridge = require('../lib/hub-bridge');
const { registerHostOps, registerRelayOps } = require('../lib/hub-bridge-ops');
const { createMachineStateOp, gitTimeoutMsFor, GIT_TIMEOUT_MS, OP_TIMEOUT_MS } = require('../lib/hub-bridge-state-op');

const SELF = Object.freeze({ instanceId: 'machine-a-id', displayName: 'Machine A' });
const AT = 1762819200000;
const MODULE_PATH = path.join(__dirname, '..', 'lib', 'hub-bridge-state-op.js');

// The plugin report the op embeds. It is
// INJECTED so the state read stays hermetic — the production collector opens a loopback socket to
// Memda and reads the real plugin config. Every id is `example-*` and the spec is on example.invalid.
const PLUGIN_REPORT = Object.freeze({
  plugins: {
    ctm: { host: 'ctm', bootedAt: AT, plugins: [] },
    memda: { host: 'memda', bootedAt: AT, plugins: [] },
    configHash: 'f'.repeat(64),
    pins: [],
  },
  errors: {},
});

const repos = makeRepoTracker();
const strayDirs = [];

/** A plain temp dir (never in the tree) that this file owns and removes in `after`. */
function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  strayDirs.push(dir);
  return dir;
}

test.after(() => {
  repos.cleanup();
  for (const dir of strayDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(dir, name, contents) {
  fs.writeFileSync(path.join(dir, name), contents);
}

/**
 * The fixture repo's `main` = c1 (the helper's `init`) + c2 + c3; `refs/remotes/origin/main`
 * is the side commit s1, whose parent is c1. So `git rev-list --left-right --count origin/main...main`
 * is "1\t2": 1 behind, 2 ahead.
 */
function makeRepo() {
  const repo = repos.make({ prefix: 'ctm-machine-state-repo-' });
  const git = (...args) => repo.git(...args).trim();
  git('checkout', '-q', '-b', 'side');
  writeFile(repo.dir, 's.txt', 'side\n');
  git('add', '-A');
  git('commit', '-m', 's1');
  const originMainSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  writeFile(repo.dir, 'b.txt', 'two\n');
  git('add', '-A');
  git('commit', '-m', 'c2');
  writeFile(repo.dir, 'c.txt', 'three\n');
  git('add', '-A');
  git('commit', '-m', 'c3');
  git('update-ref', 'refs/remotes/origin/main', originMainSha);
  return { dir: repo.dir, mainSha: git('rev-parse', 'refs/heads/main'), originMainSha, git };
}

function makeOp(overrides = {}) {
  return createMachineStateOp({
    selfIdentity: () => SELF,
    now: () => AT,
    resolveBuildSha: () => 'deadbeef',
    collectPluginReport: async () => PLUGIN_REPORT,
    ...overrides,
  });
}

test('a real temp repo answers the exact heads, divergence and dirty flag', async () => {
  const repo = makeRepo();
  const op = makeOp({ repoRoot: repo.dir });

  assert.equal(op.tier, 'read', 'the state read is the READ tier — no exec grant needed');

  const clean = await op.run({});
  assert.deepEqual(clean, {
    instanceId: 'machine-a-id',
    displayName: 'Machine A',
    at: AT,
    ctm: { build: 'deadbeef', version: require('../package.json').version },
    repo: {
      root: repo.dir,
      branch: 'main',
      main: repo.mainSha.slice(0, 10),
      originMain: repo.originMainSha.slice(0, 10),
      aheadOfOrigin: 2,
      behindOrigin: 1,
      dirty: false,
    },
    plugins: PLUGIN_REPORT.plugins,
    errors: {},
  }, 'the MachineState shape is exactly the contract');
  assert.equal(clean.repo.main.length, 10, 'the heads are the --short=10 form');
  assert.equal(clean.repo.originMain.length, 10);

  // A modified TRACKED file is dirty (the op reads `git status --porcelain=v1 -uno`, and -uno keeps
  // untracked files out of the answer).
  writeFile(repo.dir, 'readme.txt', 'fixture changed\n');
  const dirty = await op.run(undefined);
  assert.equal(dirty.repo.dirty, true, 'a dirty tracked file is dirty: true');
  assert.equal(dirty.errors.dirty, undefined);

  writeFile(repo.dir, 'untracked.txt', 'x\n');
  const untracked = await op.run({});
  assert.equal(untracked.repo.dirty, true, 'still dirty (the tracked file)');
  fs.rmSync(path.join(repo.dir, 'untracked.txt'));
  repo.git('checkout', '--', 'readme.txt');
  const restored = await op.run({});
  assert.equal(restored.repo.dirty, false, 'a clean tree is false again');

  // `-uno`: an UNTRACKED file alone is not dirty (the op reports the tracked tree, nothing else).
  writeFile(repo.dir, 'untracked.txt', 'x\n');
  const untrackedOnly = await op.run({});
  assert.equal(untrackedOnly.repo.dirty, false, '-uno keeps untracked files out of the answer');
  fs.rmSync(path.join(repo.dir, 'untracked.txt'));
});

// The plugin block is additive, and a Memda half that did not answer is `null` with
// its own `errors.plugins_memda` code — never a failed state read, never a disturbance of the git
// field codes. The collector is injected, so no socket is opened.
test('machine.state embeds the plugin report, and a failed Memda read is null + errors.plugins_memda', async () => {
  const repo = makeRepo();
  const pinned = {
    plugins: {
      ctm: { host: 'ctm', bootedAt: AT, plugins: [{ id: 'example-alpha', name: 'example-alpha', version: '1.2.3', commit: null, dirty: null, status: 'active', source: 'git' }] },
      memda: { host: 'memda', bootedAt: AT, plugins: [] },
      configHash: 'a'.repeat(64),
      pins: [{ id: 'example-alpha', spec: `git+https://example.invalid/example-alpha.git#${'b'.repeat(40)}` }],
    },
    errors: {},
  };

  const answered = await makeOp({ repoRoot: repo.dir, collectPluginReport: async () => pinned }).run({});
  assert.deepEqual(answered.plugins, pinned.plugins, 'the report is embedded verbatim');
  assert.deepEqual(answered.plugins.pins, [{ id: 'example-alpha', spec: `git+https://example.invalid/example-alpha.git#${'b'.repeat(40)}` }]);
  assert.equal(JSON.stringify(answered.plugins).includes('"path"'), false, 'no record carries a path');
  assert.equal(answered.errors.plugins_memda, undefined);

  // A Memda that never answered within the collector's deadline: `null` plus the code, merged in
  // beside the git fields (which are untouched).
  const timedOut = await makeOp({
    repoRoot: repo.dir,
    collectPluginReport: async () => ({
      plugins: { ctm: { host: 'ctm', bootedAt: AT, plugins: [] }, memda: null, configHash: 'c'.repeat(64), pins: [] },
      errors: { plugins_memda: 'timeout' },
    }),
  }).run({});
  assert.equal(timedOut.plugins.memda, null);
  assert.equal(timedOut.errors.plugins_memda, 'timeout');
  assert.equal(timedOut.errors.branch, undefined, 'the git field codes are untouched');

  // A collector that throws is an omitted block, never a failed state read.
  const broken = await makeOp({ repoRoot: repo.dir, collectPluginReport: async () => { throw new Error('boom'); } }).run({});
  assert.equal(broken.plugins, null);
  assert.equal(broken.errors.plugins_memda, undefined);
  assert.equal(broken.repo.branch, 'main', 'the rest of the state read still answers');
});

test('a directory that is not a repo answers null fields with not_a_repo', async () => {
  const dir = mkTemp('ctm-machine-state-nonrepo-');
  const state = await makeOp({ repoRoot: dir }).run({});

  assert.deepEqual(state.repo, {
    root: null,
    branch: null,
    main: null,
    originMain: null,
    aheadOfOrigin: null,
    behindOrigin: null,
    dirty: null,
  });
  assert.deepEqual(state.errors, {
    branch: 'not_a_repo',
    main: 'not_a_repo',
    originMain: 'not_a_repo',
    aheadOfOrigin: 'not_a_repo',
    behindOrigin: 'not_a_repo',
    dirty: 'not_a_repo',
  });
  assert.equal(state.ctm.version, require('../package.json').version, 'the CTM version is local, not repo-derived');
});

test('the default build resolver reports THIS tree\'s sha (and null, never "unknown")', async () => {
  const repo = makeRepo();
  const state = await makeOp({ repoRoot: repo.dir, resolveBuildSha: undefined }).run({});

  assert.match(state.ctm.build, /^[0-9a-f]{4,40}$/, `the running build sha: ${state.ctm.build}`);
  assert.equal(state.ctm.build, repo.git('rev-parse', '--short', 'HEAD').trim(), 'lib/build-info.js resolveBootBuildSha');

  const missing = await makeOp({ repoRoot: path.join(repo.dir, 'does-not-exist'), resolveBuildSha: undefined }).run({});
  assert.equal(missing.ctm.build, null, 'an unresolvable sha is null, never the literal "unknown"');
});

test('a hung git is aborted by the per-call deadline, per field, with no wall-clock budget', async () => {
  const stubDir = mkTemp('ctm-machine-state-stub-');
  // `exec sleep 30` replaces the shell, so the DIRECT child — the one execFile's `timeout` kills — is
  // the sleeper itself. Nothing survives to run a later statement, and nothing here needs a clock.
  fs.writeFileSync(path.join(stubDir, 'git'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const op = makeOp({
    repoRoot: stubDir,
    // The stub shadows the real git for THIS op only; nothing global is mutated.
    env: { PATH: `${stubDir}${path.delimiter}${process.env.PATH}`, HOME: process.env.HOME },
    gitTimeoutMs: 200,
  });

  const state = await op.run({});

  // The causal proof, not a duration: a stub that had FINISHED would have exited 0 with empty
  // stdout, so `branch` would be '' and `errors` would be empty. Only the deadline path yields
  // 'timeout' for every field — i.e. the op abandoned five still-running children at 200 ms.
  assert.equal(state.errors.main, 'timeout', 'the hung field is named');
  assert.deepEqual(state.errors, {
    branch: 'timeout',
    main: 'timeout',
    originMain: 'timeout',
    aheadOfOrigin: 'timeout',
    behindOrigin: 'timeout',
    dirty: 'timeout',
  });
  assert.equal(state.repo.branch, null);
  assert.equal(state.repo.main, null);
  assert.equal(state.repo.originMain, null);
  assert.equal(state.repo.aheadOfOrigin, null);
  assert.equal(state.repo.behindOrigin, null);
  assert.equal(state.repo.dirty, null);
  assert.equal(state.repo.root, stubDir, 'the resolver root is reported even when git cannot answer');
  // The op's outer bound is arithmetic, never a clock: five CONCURRENT calls, each capped at
  // gitTimeoutMsFor(...) <= GIT_TIMEOUT_MS = 10 s. If the op ever waited a hung child out instead of
  // killing it, this file would sit past the unit-tier hang guard (27 s, tools/wait-for.js) and the
  // runner would fail it.
  assert.equal(GIT_TIMEOUT_MS, 10000, 'the per-call default is the documented 10 s');
});

test('the per-call deadline is injectable but can never lift the op past its own ceiling', () => {
  assert.equal(gitTimeoutMsFor({}), GIT_TIMEOUT_MS, 'the documented 10 s default');
  assert.equal(gitTimeoutMsFor({ gitTimeoutMs: 200 }), 200, 'a test injects its own deadline');
  assert.equal(gitTimeoutMsFor({ gitTimeoutMs: 10 * 60 * 1000 }), OP_TIMEOUT_MS, 'clamped to the op ceiling');
  assert.equal(gitTimeoutMsFor({ gitTimeoutMs: 'nope' }), GIT_TIMEOUT_MS);
  assert.equal(gitTimeoutMsFor({ gitTimeoutMs: -5 }), GIT_TIMEOUT_MS);
  assert.ok(GIT_TIMEOUT_MS < OP_TIMEOUT_MS, 'five CONCURRENT calls therefore bound the whole op');
});

test('any argument is invalid_request — the op takes none', async () => {
  const op = makeOp();

  for (const args of [{ ref: 'x' }, { path: '/etc/hosts' }, { command: 'git fetch' }, { machine: 'b' }, []]) {
    await assert.rejects(
      () => op.run(args),
      (error) => {
        assert.equal(error.code, 'invalid_request', `${JSON.stringify(args)} is a malformed call`);
        assert.match(error.message, /no arguments/);
        return true;
      },
    );
  }

  // ... while the two accepted spellings both work ({} and undefined).
  const repo = makeRepo();
  const opWithRepo = makeOp({ repoRoot: repo.dir });
  assert.equal((await opWithRepo.run({})).errors.branch, undefined);
  assert.equal((await opWithRepo.run()).errors.branch, undefined);
  assert.equal((await opWithRepo.run(null)).errors.branch, undefined);
});

test('static check: a fixed argv through execFile — no shell, no fetch, no dot-get', () => {
  // Comments may NAME the anti-goals ("no fetch"); only real code is checked.
  const source = stripComments(fs.readFileSync(MODULE_PATH, 'utf8'));

  // `execFile(` is the only exec-shaped call: a bare `exec(` (which takes a command STRING) is not.
  // (The assertion MESSAGES below deliberately avoid the literal `execFile(` spelling: stripComments
  // keeps string contents, so that spelling inside a string would read as a real spawn call to
  // tools/classify-test-tier.js and push this unit-tier file to the integration tier.)
  const bareExec = source.match(/(^|[^A-Za-z0-9_$])exec\s*\(/g) || [];
  assert.deepEqual(bareExec, [], 'the module never calls exec with a command string');
  assert.match(source, /execFile\(/, 'it does call execFile with an argv array');
  assert.equal(source.includes('shell:'), false, 'no shell option is ever passed');
  assert.equal(source.includes('shell :'), false);
  assert.equal(/shell\s*:\s*true/.test(source), false, 'never a shell');
  assert.equal(/git\s+fetch|['"]fetch['"]/.test(source), false, 'a read must not fetch');
  assert.equal(/\.exec\(/.test(source), false, 'no child_process.exec either');
});

test('machine.state and relay.machine.state are registered, both tier read', async () => {
  const repo = makeRepo();
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null, selfIdentity: () => SELF });
  registerHostOps(hubBridge, { repoRoot: repo.dir, selfIdentity: () => SELF, now: () => AT, resolveBuildSha: () => null, collectPluginReport: async () => PLUGIN_REPORT });
  registerRelayOps(hubBridge, { machineRows: () => [], access: { decideRelay: () => ({ allow: true }) } });

  const names = hubBridge.listOps();
  assert.ok(names.includes('machine.state'), 'the local op is registered');
  assert.ok(names.includes('relay.machine.state'), 'its relay form is registered');
  assert.ok(hubBridge.RELAYABLE_OPS.includes('machine.state'), 'the op is relayable');

  // The op is really reachable through the lane's dispatcher, and its refusal code rides out intact.
  const refused = await hubBridge.runLocalOp('machine.state', { ref: 'x' }, { machineInstanceId: 'box-a', callerSessionId: 's1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'invalid_request');

  const ran = await hubBridge.runLocalOp('machine.state', {}, { machineInstanceId: 'box-a', callerSessionId: 's1' });
  assert.equal(ran.ok, true);
  assert.equal(ran.result.repo.branch, 'main');
  assert.equal(ran.result.errors.branch, undefined);
  hubBridge._resetForTests();
});

// =============================================================================================
// The TYPED
// read-only diagnostics snapshot, `machine.diagnostics`:
//
//   Every section returns through one call, `{ instanceId, at, sections }`, each entry shaped
//          as `{ok:true, value}` per section, and `{}` asks for all of them in SECTIONS order.
//   The args are CLOSED: `{path:'/etc'}`, a non-array/unknown `sections`, an array and a
//          non-object all refuse with the named `bad_request`; no path, URL or command is accepted.
//   No credential-named key survives, at any depth (`token`, `apiSecret`, `bearer`,
//          `PASSWORD`, `authorization`), and the serialized result does not contain the fixture value.
//   A section that throws (or hangs past its 2 s deadline) is `{ok:false, code}` and the OTHER
//          sections still return; an over-128 KiB value is `section_too_large`.
//   Both names are registered — locally (tier `read`) and as the relay form — and the op is in
//          RELAYABLE_OPS.
//
// Hermetic: readers are inline fakes, the clock and the timers are injected, and no reader opens a
// socket or a file.
// =============================================================================================

const {
  SECTIONS,
  SECTION_TIMEOUT_MS,
  SECTION_MAX_BYTES,
  createMachineDiagnosticsOp,
} = require('../lib/hub-bridge-diagnostics-op');

/** A recording timer harness, so the per-section deadline is fired deterministically. */
function diagnosticsTimers() {
  const timers = new Map();
  let seq = 0;
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    fire: () => {
      const entry = [...timers.entries()][0];
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    delays: () => [...timers.values()].map((timer) => timer.ms),
    count: () => timers.size,
  };
}

/** One op over a reader table, with only the sections named in `readers` wired. */
function diagnosticsOp(readers, overrides = {}) {
  return createMachineDiagnosticsOp({ diagnostics: readers, selfIdentity: () => SELF, now: () => AT, ...overrides });
}

test('{} asks for every section, and the shape is { instanceId, at, sections }', async () => {
  const op = diagnosticsOp({
    process: () => ({ pid: 42, node: 'v20' }),
    population: () => ({ role: 'member' }),
    upload: () => ({ history: { lastTick: null }, native: { ready: false } }),
    hubBridge: () => ({ role: 'box' }),
    machines: () => [{ instanceId: 'm-1' }],
    memda: async () => ({ status: 200 }),
    // The owner-presence block — `{enabled, stats, surfaces, activeSummary}`, exactly
    // what server/init/13.js wires from lib/owner-presence-runtime.js.
    ownerPresence: () => ({ enabled: true, stats: { framesIn: 0, framesOut: 0 }, surfaces: 0, activeSummary: 'No owner surface known.' }),
    // The self-restart watchdog's own snapshot() — exactly what server/init/13.js reads.
    selfRestart: () => ({ enabled: true, mode: 'restart', state: 'watching' }),
  });
  assert.equal(op.tier, 'read', 'tier read — no exec grant is needed');

  const result = await op.run({});
  assert.equal(result.instanceId, SELF.instanceId);
  assert.equal(result.at, AT);
  assert.deepEqual(Object.keys(result.sections), [...SECTIONS], 'every section, in SECTIONS order');
  assert.deepEqual(result.sections.process, { ok: true, value: { pid: 42, node: 'v20' } });
  assert.deepEqual(result.sections.memda, { ok: true, value: { status: 200 } }, 'an async reader is awaited');
  assert.deepEqual(result.sections.ownerPresence,
    { ok: true, value: { enabled: true, stats: { framesIn: 0, framesOut: 0 }, surfaces: 0, activeSummary: 'No owner surface known.' } },
    'the payload carries the ownerPresence block');
  assert.deepEqual(result.sections.selfRestart,
    { ok: true, value: { enabled: true, mode: 'restart', state: 'watching' } },
    'the payload carries the self-restart watchdog snapshot()');

  // A subset is honoured, in SECTIONS order rather than the caller's order, and nothing else appears.
  const subset = await op.run({ sections: ['memda', 'process'] });
  assert.deepEqual(Object.keys(subset.sections), ['process', 'memda']);

  // A section this host never wired is a named per-section refusal, not a throw.
  assert.deepEqual((await diagnosticsOp({ process: () => 1 }).run({ sections: ['population'] })).sections.population,
    { ok: false, code: 'section_unavailable' });
});

// The section NAME is closed in lib/hub-bridge-diagnostics-op.js and the
// READER is wired in the boot pass — two files, one property. Pin both so the diagnostics section
// cannot be half-added (a name with no reader reads `section_unavailable` on every real box).
test('ownerPresence is a real section AND server/init/13.js wires its reader', () => {
  assert.ok(SECTIONS.includes('ownerPresence'), "SECTIONS must carry 'ownerPresence'");

  const boot = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  const reader = /\bownerPresence\s*:\s*(?:\(\s*\)|\bfunction\b|async)/.exec(boot);
  assert.ok(reader, "server/init/13.js must wire the 'ownerPresence' reader into the diagnostics table");
  // …and the reader must answer the four fields, from the runtime — not a re-implementation.
  const body = boot.slice(reader.index, boot.indexOf('\n    },', reader.index));
  for (const field of ['enabled', 'stats', 'surfaces', 'activeSummary']) {
    assert.match(body, new RegExp(`\\b${field}\\b`), `the reader must return '${field}'`);
  }
  assert.match(body, /owner-presence-runtime/, 'the reader reads the runtime singleton');
});

// Same two-file pin
// for the self-restart section — the NAME is closed in lib/hub-bridge-diagnostics-op.js and the READER
// (`S._selfRestartWatchdog ? snapshot() : { enabled:false, mode:'off' }`) is wired in server/init/13.js.
test('selfRestart is a real section AND server/init/13.js wires its reader', () => {
  assert.ok(SECTIONS.includes('selfRestart'), "SECTIONS must carry 'selfRestart'");

  const boot = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  const reader = /\bselfRestart\s*:\s*\(\s*\)\s*=>/.exec(boot);
  assert.ok(reader, "server/init/13.js must wire the 'selfRestart' reader into the diagnostics table");
  const body = boot.slice(reader.index, reader.index + 240);
  assert.match(body, /_selfRestartWatchdog/, 'the reader reads S._selfRestartWatchdog');
  assert.match(body, /snapshot\(\)/, 'the reader returns the watchdog snapshot()');
  assert.match(body, /enabled:\s*false/, "the reader falls back to {enabled:false, mode:'off'} when unwired");
  assert.match(body, /mode:\s*'off'/, "the reader falls back to {enabled:false, mode:'off'} when unwired");
});

// `hostSleep24h` is
// the 24 h host-sleep census — the shape `{suspends, asleepMs, longestMs, keepAwake}` the reader
// in server/init/13.js wires from lib/host-suspend-watch.js. Two files, one property: pin the NAME in
// SECTIONS and the READER in the boot pass.
test('hostSleep24h is a real section, and the op carries its shape', async () => {
  assert.ok(SECTIONS.includes('hostSleep24h'), "SECTIONS must carry 'hostSleep24h'");

  const op = diagnosticsOp({
    hostSleep24h: () => ({
      suspends: 3,
      asleepMs: 45000,
      longestMs: 30000,
      keepAwake: { role: 'hub', held: true, pid: 4242 },
    }),
  });
  const result = await op.run({ sections: ['hostSleep24h'] });
  assert.deepEqual(result.sections.hostSleep24h, {
    ok: true,
    value: { suspends: 3, asleepMs: 45000, longestMs: 30000, keepAwake: { role: 'hub', held: true, pid: 4242 } },
  });
});

test('server/init/13.js wires the hostSleep24h reader into the diagnostics table', () => {
  const boot = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  const reader = /\bhostSleep24h\s*:\s*\(\s*\)\s*=>/.exec(boot);
  assert.ok(reader, "server/init/13.js must wire the 'hostSleep24h' reader into the diagnostics table");
  const body = boot.slice(reader.index, reader.index + 200);
  assert.match(body, /host-suspend-watch/, 'the reader reads lib/host-suspend-watch.js');
  assert.match(body, /\.hostSleep24h\(\)/, 'the reader calls hostSleep24h()');
});

test('the args are closed — anything but {} / { sections: [...] } is bad_request', async () => {
  const op = diagnosticsOp({ process: () => 1 });
  const bad = [
    { path: '/etc' }, // a path is exactly what this op must never take
    { url: 'http://localhost:3456/api/services/status' },
    { command: 'curl localhost' },
    { sections: 'process' },
    { sections: ['nope'] },
    { sections: [7] },
    { sections: null },
    [],
    'process',
    42,
  ];
  for (const rawArgs of bad) {
    await assert.rejects(() => op.run(rawArgs), (error) => {
      assert.equal(error.code, 'bad_request', `${JSON.stringify(rawArgs)} refuses by name`);
      return true;
    });
  }
  // The op's own module reaches no shell, no fetch and no path reader.
  const source = stripComments(fs.readFileSync(path.join(__dirname, '..', 'lib', 'hub-bridge-diagnostics-op.js'), 'utf8'));
  assert.equal(/(^|[^A-Za-z0-9_$])(exec|execFile|spawn)\s*\(/.test(source), false, 'no child process is ever started');
  assert.equal(source.includes('fetch('), false, 'the op itself performs no fetch');
  assert.equal(source.includes('node:fs'), false, 'it reads no file');
});

test('credential-named keys are stripped at every depth before the value is returned', async () => {
  const op = diagnosticsOp({
    process: () => ({
      pid: 7,
      token: 'FIXTURE-TOKEN-VALUE',
      nested: { apiSecret: 'FIXTURE-SECRET-VALUE', bearer: 'FIXTURE-BEARER', PASSWORD: 'FIXTURE-PASSWORD', keep: 'ok' },
      list: [{ authorization: 'FIXTURE-AUTH', keep: 1 }],
    }),
  });
  const result = await op.run({ sections: ['process'] });
  assert.deepEqual(result.sections.process, {
    ok: true,
    value: { pid: 7, nested: { keep: 'ok' }, list: [{ keep: 1 }] },
  });
  const serialized = JSON.stringify(result);
  for (const secret of ['FIXTURE-TOKEN-VALUE', 'FIXTURE-SECRET-VALUE', 'FIXTURE-BEARER', 'FIXTURE-PASSWORD', 'FIXTURE-AUTH']) {
    assert.equal(serialized.includes(secret), false, `${secret} never crosses the lane`);
  }
});

test('a throwing section is {ok:false, code} and the others still return', async () => {
  const op = diagnosticsOp({
    process: () => { throw new Error('boom'); },
    population: () => Promise.reject(new Error('async boom')),
    machines: () => [{ instanceId: 'm-1' }],
  });
  const result = await op.run({});
  assert.deepEqual(result.sections.process, { ok: false, code: 'section_failed' });
  assert.deepEqual(result.sections.population, { ok: false, code: 'section_failed' });
  assert.deepEqual(result.sections.machines, { ok: true, value: [{ instanceId: 'm-1' }] }, 'one bad reader never blinds the rest');
});

test('a hung section is section_timeout at its own 2 s deadline, and never holds the call open', async () => {
  const timers = diagnosticsTimers();
  const op = diagnosticsOp({
    process: () => new Promise(() => {}), // never settles
    machines: () => [{ instanceId: 'm-1' }],
  }, timers);

  const pending = op.run({ sections: ['process', 'machines'] });
  assert.deepEqual(timers.delays(), [SECTION_TIMEOUT_MS, SECTION_TIMEOUT_MS], 'one 2 s deadline per section');
  assert.equal(timers.fire(), true, 'the hung section\'s deadline fires — and only it does');
  const result = await pending;
  assert.deepEqual(result.sections.process, { ok: false, code: 'section_timeout' });
  assert.deepEqual(result.sections.machines, { ok: true, value: [{ instanceId: 'm-1' }] });
  assert.equal(timers.count(), 0, 'a settled section clears its timer');
});

test('a serialized value over 128 KiB is section_too_large, never a truncated value', async () => {
  const op = diagnosticsOp({
    process: () => ({ blobs: ['x'.repeat(SECTION_MAX_BYTES)] }),
    machines: () => [],
  });
  const result = await op.run({});
  assert.deepEqual(result.sections.process, { ok: false, code: 'section_too_large' });
  assert.deepEqual(result.sections.machines, { ok: true, value: [] });

  // Just under the cap still returns, and a circular value is a failed section rather than a throw.
  const under = diagnosticsOp({ process: () => ({ blob: 'y'.repeat(1024) }) });
  assert.deepEqual((await under.run({ sections: ['process'] })).sections.process, { ok: true, value: { blob: 'y'.repeat(1024) } });
  const circular = { name: 'loop' };
  circular.self = circular;
  const looping = diagnosticsOp({ process: () => circular });
  assert.deepEqual((await looping.run({ sections: ['process'] })).sections.process, { ok: false, code: 'section_failed' });
});

test('machine.diagnostics is registered (tier read) with its relay form, and is relayable', async () => {
  hubBridge._resetForTests();
  hubBridge.configure({ now: () => 1, getMirrorSessionMachine: () => null, selfIdentity: () => SELF });
  registerHostOps(hubBridge, { diagnostics: { process: () => ({ pid: 1 }) }, selfIdentity: () => SELF, now: () => AT });
  registerRelayOps(hubBridge, { machineRows: () => [], access: { decideRelay: () => ({ allow: true }) } });

  const names = hubBridge.listOps();
  assert.ok(names.includes('machine.diagnostics'), 'the local op is registered');
  assert.ok(names.includes('relay.machine.diagnostics'), 'its relay form is registered');
  assert.ok(hubBridge.RELAYABLE_OPS.includes('machine.diagnostics'), 'the op is relayed to a named member');

  const ran = await hubBridge.runLocalOp('machine.diagnostics', { sections: ['process'] }, { machineInstanceId: 'box-a', callerSessionId: 's1' });
  assert.equal(ran.ok, true);
  assert.deepEqual(ran.result.sections, { process: { ok: true, value: { pid: 1 } } });

  const refused = await hubBridge.runLocalOp('machine.diagnostics', { path: '/etc/passwd' }, { machineInstanceId: 'box-a', callerSessionId: 's1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'bad_request', 'the refusal rides out through the lane intact');
  hubBridge._resetForTests();
});

// =============================================================================================
// The RELAY form
// of the session read — moved here from tests/hub-bridge-ops.test.js (the file-size ratchet), with
// only the relay fixture helpers it needs.
//
//   `relay.session.read` is registered at the inner op's own tier (`none`), and a call is
//          forwarded to the resolved member as `{ target, args }` with the actor/via identity.
//   The target's own `never` veto refuses it BEFORE anything is forwarded.
//
// Hermetic: the access module runs against a temp data dir and every transport is injected.
// =============================================================================================

const hubBridgeAccess = require('../lib/hub-bridge-access');
const { createRelayOp } = require('../lib/hub-bridge-ops');

const RELAY_ACTOR_ID = 'ctm-box-a';
const RELAY_TARGET_ID = 'ctm-laptop-b-local-3456';
const RELAY_HUB_ID = 'ctm-hub-instance-1';
const CALL_CTX = { machineInstanceId: RELAY_ACTOR_ID, callerSessionId: 'caller-session-1' };
// The hub's registry, as the relay resolves against it: the caller AND the target are both members.
const RELAY_ROWS = [
  { instanceId: RELAY_ACTOR_ID, displayName: 'Box A', enabled: true },
  { instanceId: RELAY_TARGET_ID, displayName: 'Box B', enabled: true },
];

let relayRoot = '';

/** The relay op's injected deps: a recording forward, a recording local-run seam, a fixed registry. */
function relayDeps(overrides = {}) {
  const forwardCalls = [];
  const runLocalCalls = [];
  const forward = async (request) => {
    forwardCalls.push(request);
    return { ok: true, status: 200, text: JSON.stringify({ ok: true, result: { ran: 'on-target' } }) };
  };
  forward.calls = forwardCalls;
  const runLocalOp = async (op, args, ctx) => {
    runLocalCalls.push({ op, args, ctx });
    return { ok: true, result: { ran: 'locally' } };
  };
  runLocalOp.calls = runLocalCalls;
  return {
    machineRows: () => RELAY_ROWS,
    selfInstanceId: () => RELAY_HUB_ID,
    forward,
    runLocalOp,
    access: hubBridgeAccess,
    ...overrides,
  };
}

/** Write the trust file the relay decision reads (mode 0600, temp dir). */
function setRelayTrust(machines, def = 'ask') {
  return hubBridgeAccess.writeTrust({ default: def, machines });
}

test.before(() => {
  relayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-relay-'));
});

test.after(() => {
  hubBridgeAccess._resetForTests();
  if (relayRoot) fs.rmSync(relayRoot, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(path.join(relayRoot, hubBridgeAccess.TRUST_FILE), { force: true });
  hubBridgeAccess._resetForTests();
  hubBridgeAccess.configure({ dataDir: relayRoot, now: () => 1_700_000_000_000, randomUUID: () => `pending-${Math.random()}` });
});

test('relay.session.read is registered tier none, forwards {target, args}, and a target `never` refuses it', async () => {
  // The registry seam: both new relay forms exist and carry their inner op's own tier.
  const registry = new Map();
  const { registerRelayOps } = require('../lib/hub-bridge-ops');
  registerRelayOps({ registerOp: (name, def) => registry.set(name, def) }, relayDeps());
  assert.ok(registry.has('relay.session.read'), 'the relay form is registered');
  assert.equal(registry.get('relay.session.read').tier, 'none', 'tier none, exactly as session.read is');
  assert.equal(registry.get('relay.machine.diagnostics').tier, 'read', 'the diagnostics relay is tier read');

  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'always' });
  const deps = relayDeps();
  const op = createRelayOp('session.read', 'none', deps);
  const result = await op.run({ target: 'Box B', args: { ref: 'abc' } }, CALL_CTX);
  assert.deepEqual(result, { ran: 'on-target' });
  assert.equal(deps.forward.calls.length, 1, 'exactly one forward');
  assert.equal(deps.forward.calls[0].pathname, '/api/hub-bridge/relay');
  assert.equal(deps.forward.calls[0].machine.instanceId, RELAY_TARGET_ID, 'the resolved target');
  assert.deepEqual(JSON.parse(deps.forward.calls[0].body), {
    v: 1,
    op: 'session.read',
    args: { ref: 'abc' },
    actor: { machineInstanceId: RELAY_ACTOR_ID, machineName: 'Box A', callerSessionId: CALL_CTX.callerSessionId },
    via: { hubInstanceId: RELAY_HUB_ID, resolvedVia: 'display' },
    // The frame now NAMES the machine it is addressed to, so the receiver can pin it.
    target: RELAY_TARGET_ID,
  });

  // The target's own `never` blocks it BEFORE anything is forwarded — same code, same tier
  // rider, and no pending ask — as the exec path above.
  await setRelayTrust({ [RELAY_ACTOR_ID]: 'always', [RELAY_TARGET_ID]: 'never' });
  const denied = relayDeps();
  await assert.rejects(() => createRelayOp('session.read', 'none', denied).run({ target: 'Box B', args: { ref: 'abc' } }, CALL_CTX), (error) => {
    assert.equal(error.code, 'hub_bridge_denied');
    assert.equal(error.tier, 'none');
    return true;
  });
  assert.equal(denied.forward.calls.length, 0, 'a denied relay is never forwarded');
  assert.deepEqual(hubBridgeAccess.listPending(), [], 'a `never` creates no ask');
});
