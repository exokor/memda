'use strict';
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { resolveHooks, commandForState, PROJECT_FILE, _clearCache } = require('../lib/status-hooks-config');

function makeMockDb(settings) {
  return { getSetting: (k, d) => (k in settings ? settings[k] : d) };
}

function mkTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hooks-'));
  return dir;
}

describe('status-hooks-config.resolveHooks', () => {
  beforeEach(() => { _clearCache(); });

  test('returns null when no config anywhere', () => {
    const db = makeMockDb({});
    const dir = mkTmpDir();
    const cfg = resolveHooks({ cwd: dir, dbModule: db });
    assert.strictEqual(cfg, null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('reads global config from DB', () => {
    const db = makeMockDb({ ctm_status_hooks: { onIdle: 'notify-send idle' } });
    const dir = mkTmpDir();
    const cfg = resolveHooks({ cwd: dir, dbModule: db });
    assert.ok(cfg);
    assert.strictEqual(cfg.onIdle, 'notify-send idle');
    assert.strictEqual(cfg.enabled, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The PROJECT layer is a shell command taken from the checkout, so it applies only
  // while ENFORCEMENT IS ON — `repo_trust_enforce` literal `true` AND a usable `trusted_repo_roots`
  // list — read through the SAME `dbModule.getSetting` the global layer uses. The per-project cases
  // below pin the trusted behaviour, then prove the gate in the same scenario (enforcement on, the
  // repo's realpath absent), then prove the flag-off half of contract rule 2: the same file with no
  // enforcement in play applies exactly as before. `dir` is realpath'd into the mock because the
  // trust list stores realpaths (os.tmpdir() may itself be a symlink).
  const trust = (dir) => ({ repo_trust_enforce: true, trusted_repo_roots: [fs.realpathSync(dir)] });
  // ENFORCEMENT ON WITH A REAL, EMPTY LIST — the one state where a trust check refuses. (A flag of
  // `true` with the list ABSENT is NOT enforcement: contract rule 2.)
  const enforced = (settings) => ({ repo_trust_enforce: true, trusted_repo_roots: [], ...settings });

  test('reads per-project config from .ctm-hooks.json', () => {
    const dir = mkTmpDir();
    fs.writeFileSync(path.join(dir, PROJECT_FILE), JSON.stringify({
      onWaitingInput: 'say waiting',
      timeoutMs: 5000,
    }));
    const cfg = resolveHooks({ cwd: dir, dbModule: makeMockDb(trust(dir)) });
    assert.ok(cfg);
    assert.strictEqual(cfg.onWaitingInput, 'say waiting');
    assert.strictEqual(cfg.timeoutMs, 5000);
    // The gate: enforcement ON, the repo's realpath absent ⇒ nothing at all.
    assert.strictEqual(resolveHooks({ cwd: dir, dbModule: makeMockDb(enforced({})) }), null,
      'an untrusted repo cannot run its own project hooks');
    // Flag off (or an unreadable read): the SAME file applies — the pre-enforcement behaviour.
    assert.strictEqual(resolveHooks({ cwd: dir, dbModule: makeMockDb({}) }).onWaitingInput, 'say waiting',
      'with no enforcement in play a project hook is not a trust question');
    assert.strictEqual(resolveHooks({ cwd: dir, dbModule: makeMockDb({ repo_trust_enforce: false }) }).onWaitingInput, 'say waiting');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('project overrides global for present keys only', () => {
    const dir = mkTmpDir();
    fs.writeFileSync(path.join(dir, PROJECT_FILE), JSON.stringify({
      onBusy: 'project busy',  // overrides
      // onIdle/onWaitingInput: not present → inherited from global
    }));
    const global = {
      ctm_status_hooks: {
        onIdle: 'global idle',
        onBusy: 'global busy',
        onWaitingInput: 'global waiting',
      },
    };
    const cfg = resolveHooks({ cwd: dir, dbModule: makeMockDb({ ...global, ...trust(dir) }) });
    assert.strictEqual(cfg.onIdle, 'global idle');
    assert.strictEqual(cfg.onBusy, 'project busy');
    assert.strictEqual(cfg.onWaitingInput, 'global waiting');
    // The gate: enforced but unlisted, the project key never overrides the global one.
    const untrusted = resolveHooks({ cwd: dir, dbModule: makeMockDb(enforced(global)) });
    assert.strictEqual(untrusted.onBusy, 'global busy', 'an untrusted repo cannot override the global hook');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('project enabled:false disables everything', () => {
    const dir = mkTmpDir();
    fs.writeFileSync(path.join(dir, PROJECT_FILE), JSON.stringify({ enabled: false }));
    const cfg = resolveHooks({ cwd: dir, dbModule: makeMockDb({ ctm_status_hooks: { onIdle: 'x' }, ...trust(dir) }) });
    // Cfg still returned (has onIdle from global) but disabled.
    assert.ok(cfg);
    assert.strictEqual(cfg.enabled, false);
    // The gate: an unlisted repo cannot switch the user's own global hooks off either.
    const untrusted = resolveHooks({ cwd: dir, dbModule: makeMockDb(enforced({ ctm_status_hooks: { onIdle: 'x' } })) });
    assert.ok(untrusted);
    assert.strictEqual(untrusted.enabled, true, 'an untrusted repo cannot disable the global hooks');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('invalid project JSON is ignored (no throw)', () => {
    const db = makeMockDb({});
    const dir = mkTmpDir();
    fs.writeFileSync(path.join(dir, PROJECT_FILE), '{bad json');
    const cfg = resolveHooks({ cwd: dir, dbModule: db });
    assert.strictEqual(cfg, null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('empty-string commands are treated as absent', () => {
    const db = makeMockDb({ ctm_status_hooks: { onIdle: '', onBusy: '  ' } });
    const dir = mkTmpDir();
    const cfg = resolveHooks({ cwd: dir, dbModule: db });
    assert.strictEqual(cfg, null, 'all commands empty → no config');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('status-hooks-config.commandForState', () => {
  test('maps state names correctly', () => {
    const cfg = { enabled: true, onIdle: 'i', onBusy: 'b', onWaitingInput: 'w' };
    assert.strictEqual(commandForState(cfg, 'idle'), 'i');
    assert.strictEqual(commandForState(cfg, 'busy'), 'b');
    assert.strictEqual(commandForState(cfg, 'waiting_input'), 'w');
    assert.strictEqual(commandForState(cfg, 'other'), null);
  });

  test('disabled config returns null', () => {
    const cfg = { enabled: false, onIdle: 'i' };
    assert.strictEqual(commandForState(cfg, 'idle'), null);
  });

  test('missing hook for state returns null', () => {
    const cfg = { enabled: true, onIdle: 'i' };
    assert.strictEqual(commandForState(cfg, 'busy'), null);
  });
});
