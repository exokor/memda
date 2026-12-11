'use strict';

// The unit truth table for lib/codex-sandbox-home.js. Every probe cell that is a
// function of CTM's inputs (symlinked ~/.codex, top-level opt-in, effective CODEX_HOME) is
// rebuilt here with TEMP dirs only -- never the real ~/.codex, never process.env mutated at
// module top level.
//
// The `-c` flags of probe cells C and D are NOT inputs to the predicate (Codex honours the
// opt-in only from the base user layer, so a session flag cannot change the verdict), so C
// and D are asserted with A's fixture.
//
// It ALSO hosts the delegate-side refusal (the `describe('delegate refusal')` block
// at the bottom). That block carries its own before()/after() that set and
// restore process.env.CODEX_HOME/HOME, scoped to the describe, so the top-level tests
// (which delete/restore CODEX_HOME themselves) are unaffected regardless of run order.

const test = require('node:test');
const { describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assessCodexSandboxHome, ALLOW_SYMLINKED_CODEX_HOME_RE } = require('../lib/codex-sandbox-home');
const delegateWorker = require('../lib/session-create/delegate-worker');
const { DelegateError } = delegateWorker;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sandbox-home-'));
const TMPS = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(ROOT, prefix));
  TMPS.push(dir);
  return dir;
}

test.after(() => {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* cleanup is best-effort */ }
});

// A temp HOME whose .codex is a symlink to a real target dir carrying a config.toml.
function mkSymlinkedHome({ optIn = false } = {}) {
  const home = mkTmp('home-');
  const target = mkTmp('linktarget-');
  const config = optIn
    ? 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "x"\n'
    : '[profiles.default]\nmodel = "x"\n';
  fs.writeFileSync(path.join(target, 'config.toml'), config);
  fs.symlinkSync(target, path.join(home, '.codex'));
  return { home, target };
}

// A temp HOME whose .codex is a real directory.
function mkRealHome() {
  const home = mkTmp('home-');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  return home;
}

// A relocated CODEX_HOME, optionally carrying the top-level opt-in.
function mkRelocatedCodexHome({ optIn = false } = {}) {
  const dir = mkTmp('devcodex-');
  fs.writeFileSync(path.join(dir, 'config.toml'), optIn
    ? 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "y"\n'
    : 'model = "y"\n');
  return dir;
}

function verdict(opts) {
  const v = assessCodexSandboxHome(opts);
  return { usable: v.usable, reason: v.reason };
}

test('cell A: symlinked HOME/.codex, relocated CODEX_HOME, no opt-in -> home_relocated', () => {
  const { home } = mkSymlinkedHome();
  const codexHomeDir = mkRelocatedCodexHome();
  assert.deepEqual(verdict({ homedir: () => home, codexHomeDir }), { usable: false, reason: 'home_relocated' });
});

test('cell B: CODEX_HOME IS the symlinked HOME/.codex, opt-in at its top level -> allowed', () => {
  const { home } = mkSymlinkedHome({ optIn: true });
  assert.deepEqual(verdict({ homedir: () => home, codexHomeDir: path.join(home, '.codex') }), { usable: true, reason: 'allowed' });
});

test('cells C and D: -c writable_roots / -c allow_symlinked_codex_home are not inputs -> A verdict', () => {
  // The predicate takes only (homedir, codexHomeDir); the flags of probes C and D cannot be
  // passed to it, and Codex reads the opt-in only from the base user layer (probe D rejected
  // it; probe C was beaten by the MDM layer). Same fixture as A -> same verdict.
  const { home } = mkSymlinkedHome();
  const codexHomeDir = mkRelocatedCodexHome();
  assert.deepEqual(verdict({ homedir: () => home, codexHomeDir }), { usable: false, reason: 'home_relocated' });
});

test('cell E: real HOME/.codex dir, relocated CODEX_HOME -> not_symlinked (usable)', () => {
  const home = mkRealHome();
  const codexHomeDir = mkRelocatedCodexHome();
  assert.deepEqual(verdict({ homedir: () => home, codexHomeDir }), { usable: true, reason: 'not_symlinked' });
});

test('cell F: symlinked HOME/.codex (control for E) -> unusable', () => {
  const { home } = mkSymlinkedHome();
  const codexHomeDir = mkRelocatedCodexHome();
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir });
  assert.equal(v.usable, false);
  assert.equal(v.relocated, true);
});

test('cell G: relocated CODEX_HOME WITH the opt-in in ITS config -> home_relocated (precedence)', () => {
  const { home } = mkSymlinkedHome();
  const codexHomeDir = mkRelocatedCodexHome({ optIn: true });
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: false, reason: 'home_relocated' });
  assert.equal(v.optIn, true, 'the relocated opt-in is detected but must not help');
});

test('cell H: CODEX_HOME = symlinked HOME/.codex with the opt-in -> allowed', () => {
  const { home, target } = mkSymlinkedHome({ optIn: true });
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir: path.join(home, '.codex') });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: true, reason: 'allowed' });
  assert.equal(v.userCodexDir, path.join(home, '.codex'));
  // userCodexTarget is the realpath (macOS /var -> /private/var, so compare realpath-to-realpath).
  assert.equal(v.userCodexTarget, fs.realpathSync(target));
  assert.equal(v.message, '');
});

test('cell I: CODEX_HOME = symlinked HOME/.codex WITHOUT the opt-in -> no_opt_in', () => {
  const { home } = mkSymlinkedHome();
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir: path.join(home, '.codex') });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: false, reason: 'no_opt_in' });
  assert.match(v.message, /Codex refuses to run commands when ~\/\.codex is a symlink/);
  assert.ok(v.message.includes(`${path.join(home, '.codex')}/config.toml`), 'no_opt_in names the effective CODEX_HOME config path');
});

test('realpath variant: CODEX_HOME given as the symlink TARGET is still at/beneath -> allowed', () => {
  const { home, target } = mkSymlinkedHome({ optIn: true });
  // C is the real target dir, U is HOME/.codex (a symlink to C). Raw relative escapes via
  // '..'? No: realpath(C) === realpath(U) === target, so the realpath pair is beneath.
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir: target });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: true, reason: 'allowed' });
});

test('missing CODEX_HOME dir: symlinked HOME/.codex, CODEX_HOME does not exist -> home_relocated', () => {
  const { home } = mkSymlinkedHome({ optIn: true });
  const missing = path.join(ROOT, 'does-not-exist-devcodex');
  assert.equal(fs.existsSync(missing), false);
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir: missing });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: false, reason: 'home_relocated' });
});

test('missing HOME/.codex dir: nothing to be a symlink -> not_symlinked (usable)', () => {
  const home = mkTmp('home-');
  const codexHomeDir = mkRelocatedCodexHome();
  assert.deepEqual(verdict({ homedir: () => home, codexHomeDir }), { usable: true, reason: 'not_symlinked' });
});

test('opt-in INSIDE a [section] does not count -> no_opt_in', () => {
  const home = mkTmp('home-');
  const target = mkTmp('linktarget-');
  fs.writeFileSync(path.join(target, 'config.toml'), '[profiles.default]\nallow_symlinked_codex_home = true\n');
  fs.symlinkSync(target, path.join(home, '.codex'));
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir: path.join(home, '.codex') });
  assert.deepEqual({ usable: v.usable, reason: v.reason }, { usable: false, reason: 'no_opt_in' });
  assert.equal(v.optIn, false);
});

test('CODEX_HOME unset + symlinked HOME/.codex with opt-in -> allowed (primary unchanged)', () => {
  const saved = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    const { home } = mkSymlinkedHome({ optIn: true });
    assert.deepEqual(verdict({ homedir: () => home }), { usable: true, reason: 'allowed' });
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
  }
});

test('CODEX_HOME unset + symlinked HOME/.codex WITHOUT opt-in -> no_opt_in', () => {
  const saved = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    const { home } = mkSymlinkedHome();
    assert.deepEqual(verdict({ homedir: () => home }), { usable: false, reason: 'no_opt_in' });
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
  }
});

test('home_relocated message names the target and the effective CODEX_HOME', () => {
  const { home, target } = mkSymlinkedHome();
  const codexHomeDir = mkRelocatedCodexHome();
  const v = assessCodexSandboxHome({ homedir: () => home, codexHomeDir });
  assert.equal(v.reason, 'home_relocated');
  assert.ok(v.message.includes(`(to ${fs.realpathSync(target)})`), 'names the symlink target');
  assert.ok(v.message.includes(`CODEX_HOME=${codexHomeDir}`), 'names the effective CODEX_HOME');
  assert.ok(v.message.includes('make ~/.codex a real directory'), 'names the fix');
});

test('ALLOW_SYMLINKED_CODEX_HOME_RE is anchored to a top-level true assignment', () => {
  assert.equal(ALLOW_SYMLINKED_CODEX_HOME_RE.test('allow_symlinked_codex_home = true\n'), true);
  assert.equal(ALLOW_SYMLINKED_CODEX_HOME_RE.test('allow_symlinked_codex_home = false\n'), false);
});

// no-bypass guard. CTM must never route around Codex's symlinked-root
// boundary: no product code writes `allow_symlinked_codex_home` into a config, and nothing
// overrides a writable root. Occurrences are allowed only in the one module that ENCODES the
// rule, in comment lines, or in the explicit pre-existing allowlist below.
test('no-bypass: lib/**/*.js and server.js carry no sandbox-bypass strings', () => {
  const LIB = path.join(__dirname, '..', 'lib');
  const SERVER = path.join(__dirname, '..', 'server.js');
  const TOKENS = ['sandbox_workspace_write', 'allow_symlinked_codex_home'];
  const ALLOWED_MODULE = path.join(LIB, 'codex-sandbox-home.js');
  // Pre-existing occurrences that are NOT bypasses (they are CLI argv, not config
  // writes, and are pinned here as reviewed diffs). Listed so the guard still fails on any NEW
  // site.
  const ALLOWLIST = new Map([
    [path.join(LIB, 'session-create', 'worker-launch-sandbox.js'), new Set(['sandbox_workspace_write'])],
    [path.join(LIB, 'create', 'resolve-launch-params.js'), new Set(['allow_symlinked_codex_home'])],
    // Provider transitions replay and verify the session's OWN existing sandbox
    // policy across a native fork; they add no root. Only the key name is allowlisted here.
    [path.join(LIB, 'lead-model-transition-runtime.js'), new Set(['sandbox_workspace_write'])],
    [path.join(LIB, 'native-history-control.js'), new Set(['sandbox_workspace_write'])],
  ]);

  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  })(LIB);
  if (fs.existsSync(SERVER)) files.push(SERVER);

  const offenders = [];
  for (const file of files) {
    if (file === ALLOWED_MODULE) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      for (const token of TOKENS) {
        if (!lines[i].includes(token)) continue;
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        const allowed = ALLOWLIST.get(file);
        if (allowed && allowed.has(token)) continue;
        offenders.push(`${path.relative(path.join(__dirname, '..'), file)}:${i + 1}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `sandbox-bypass strings found at:\n${offenders.join('\n')}`);
});

// ---------------------------------------------------------------------------------------------
// Delegate refusal: the /delegate-side refusal. A codex worker whose
// effective CODEX_HOME cannot host a symlinked ~/.codex is refused with `codex_home_symlinked`
// (400) and the reason carried in the DelegateError's extra, BEFORE any token mint, session row
// or worker row. This is the regression the old real-home symlink pre-check could not catch: it
// read the REAL ~/.codex (via deps.homedir here), so a relocated CODEX_HOME whose symlink target
// HAS the opt-in was reported "allowed" and the worker launched. Fixtures are temp dirs; the real
// ~/.codex is never read or written.
//
// The before()/after() below are scoped to this describe, so the top-level tests (which
// delete/restore CODEX_HOME themselves) are unaffected regardless of run order.
// ---------------------------------------------------------------------------------------------
describe('delegate refusal', () => {
  // Caller door: checkCallerAuthority runs FIRST, so every launch below needs a LIVE lead.
  const LEAD = 'lead-ctm-id';
  let ROOT = '';
  let DEV_CODEX_HOME = '';
  let HOME = '';
  let SAVED_CODEX_HOME;
  let SAVED_HOME;

  before(() => {
    ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delegate-codex-sbx-'));
    // A temp HOME whose .codex is a symlink to a target that CARRIES the opt-in -- i.e. exactly
    // the host state the old real-home check called "allowed".
    const home = path.join(ROOT, 'home');
    const linkTarget = path.join(ROOT, 'linktarget');
    fs.mkdirSync(linkTarget, { recursive: true });
    fs.writeFileSync(path.join(linkTarget, 'config.toml'), 'allow_symlinked_codex_home = true\n\n[profiles.default]\nmodel = "x"\n');
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(linkTarget, path.join(home, '.codex'));
    HOME = home;

    // The dev-style relocation: CODEX_HOME is a separate dir, so ~/.codex is NOT beneath it.
    DEV_CODEX_HOME = path.join(ROOT, 'devcodex');
    fs.mkdirSync(DEV_CODEX_HOME, { recursive: true });
    fs.writeFileSync(path.join(DEV_CODEX_HOME, 'config.toml'), 'model = "y"\n');

    SAVED_CODEX_HOME = process.env.CODEX_HOME;
    SAVED_HOME = process.env.HOME;
    process.env.CODEX_HOME = DEV_CODEX_HOME;
    process.env.HOME = HOME;
  });

  after(() => {
    if (SAVED_CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = SAVED_CODEX_HOME;
    if (SAVED_HOME === undefined) delete process.env.HOME; else process.env.HOME = SAVED_HOME;
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* cleanup is best-effort */ }
  });

  function makeTmpProject() {
    const dir = fs.mkdtempSync(path.join(ROOT, 'proj-'));
    const briefPath = path.join(dir, 'brief.md');
    fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/example.js`\n');
    return { dir, briefPath };
  }

  function makeDeps() {
    const calls = {
      isRunning: 0, start: 0, waitForHealth: 0, pushRoutesNow: 0, probeRoute: 0,
      mintWorkerToken: 0, createSession: 0,
    };
    const deps = {
      getDataDir: () => ROOT,
      oauthProxyPort: () => 3459,
      findProjectConfig: () => ({ data: {} }),
      homedir: () => HOME,
      listProviders: async () => [
        { id: 'codex-route', enabled: true, routable: true, upstream_apis: ['openai-chat'], base_url: 'https://x' },
      ],
      oauthProxySupervisor: {
        isRunning: () => { calls.isRunning += 1; return true; },
        start: () => { calls.start += 1; return { ok: true }; },
        waitForHealth: async () => { calls.waitForHealth += 1; return true; },
        pushRoutesNow: async () => { calls.pushRoutesNow += 1; },
        probeRoute: async () => { calls.probeRoute += 1; return { reachable: true }; },
        mintWorkerToken: async () => { calls.mintWorkerToken += 1; return 'ctmw_' + '1'.repeat(32); },
        revokeToken: async () => {},
        revokeWorkerToken: async () => {},
        extendWorkerToken: async () => {},
      },
      createSession: async () => { calls.createSession += 1; return { id: 'x' }; },
      getSession: (id) => (id === LEAD ? { id: LEAD, cwd: ROOT } : null),
      dbModule: {},
    };
    return { deps, calls };
  }

  test('codex is refused with codex_home_symlinked/400/home_relocated and no side effects', async () => {
    const { dir, briefPath } = makeTmpProject();
    const { deps, calls } = makeDeps();
    delegateWorker.configure(deps);

    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd: dir, briefPath, agent: 'codex', route: 'codex-route', model: 'm', parentAgentSessionId: LEAD }),
      (err) => {
        assert.ok(err instanceof DelegateError);
        assert.equal(err.code, 'codex_home_symlinked');
        assert.equal(err.status, 400);
        // DelegateError carries `extra`; lib/api/sessions.js spreads it into the HTTP body.
        assert.equal(err.extra && err.extra.reason, 'home_relocated');
        assert.equal(err.extra && err.extra.codex_home, DEV_CODEX_HOME);
        assert.equal(err.extra && err.extra.relocated, true);
        assert.equal(err.extra && err.extra.user_codex_dir, path.join(HOME, '.codex'));
        assert.match(err.message, /Codex cannot run commands in this CTM instance/);
        return true;
      },
    );

    assert.equal(calls.mintWorkerToken, 0, 'no token may be minted');
    assert.equal(calls.createSession, 0, 'no session row may be created');
    assert.equal(calls.start, 0, 'no proxy start');
    assert.equal(calls.pushRoutesNow, 0, 'no route push');
    assert.equal(calls.probeRoute, 0, 'no upstream probe');
    assert.equal(calls.waitForHealth, 0, 'no health wait');
  });

  test('the same setup with agent:"claude" is not refused by the codex symlink check', async () => {
    const { dir, briefPath } = makeTmpProject();
    const { deps } = makeDeps();
    delegateWorker.configure(deps);

    let result = null;
    let err = null;
    try {
      result = await delegateWorker.createWorkerSession({ cwd: dir, briefPath, agent: 'claude', parentAgentSessionId: LEAD });
    } catch (error) { err = error; }

    assert.notEqual(err && err.code, 'codex_home_symlinked', `claude must not hit the codex-home check; got ${err && err.code}`);
    if (!err) assert.equal(result.agent, 'claude');
  });

  test('variant: the refusal names the effective CODEX_HOME config path, not the real ~/.codex', async () => {
    const { dir, briefPath } = makeTmpProject();
    const { deps } = makeDeps();
    delegateWorker.configure(deps);
    await assert.rejects(
      () => delegateWorker.createWorkerSession({ cwd: dir, briefPath, agent: 'codex', route: 'codex-route', model: 'm', parentAgentSessionId: LEAD }),
      (err) => {
        assert.ok(err.message.includes(`CODEX_HOME=${DEV_CODEX_HOME}`), err.message);
        return true;
      },
    );
  });
});
