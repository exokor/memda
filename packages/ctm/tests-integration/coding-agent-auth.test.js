'use strict';

// This file pins login
// truth for the coding-agent CLIs. Fake `claude` / `codex` scripts on a temp PATH
// stand in for the real CLIs; a monkey-patched child_process.execFile counts how many
// times a probe actually launched a process (the gate regression).
// The probe launches through execFile
// (lib/process-launch.js) instead of a hand-rolled spawn, so the counter wraps
// execFile — and the fake launchers below are execFile-shaped.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const realExecFile = childProcess.execFile;
let spawnCount = 0;
childProcess.execFile = (...args) => {
  spawnCount += 1;
  return realExecFile(...args);
};

const auth = require('../lib/coding-agent-auth');

let root;
let homeDir;
let seq = 0;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coding-agent-auth-'));
  homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
});

after(() => {
  childProcess.execFile = realExecFile;
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  auth.invalidate();
  spawnCount = 0;
});

// One temp bin dir per fake, so a case can also be "the CLI is absent".
function binWith(name, script) {
  const dir = fs.mkdtempSync(path.join(root, `bin-${++seq}-`));
  if (script) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, script);
    fs.chmodSync(file, 0o755);
  }
  return dir;
}

function probeOpts(binDir, extra = {}) {
  return {
    env: { PATH: binDir, HOME: homeDir },
    extraBinDirs: [],
    cacheFile: path.join(root, `cli-cache-${seq}.json`),
    now: 1_700_000_000_000 + (seq * 1000),
    ...extra,
  };
}

const CLAUDE_IN = `#!/bin/sh
echo '{"loggedIn":true,"authMethod":"claude.ai","email":"dev@example.test","subscriptionType":"max"}'
exit 0
`;
// The real signed-out shape: valid JSON AND exit 1 (verified against the CLI).
const CLAUDE_OUT = `#!/bin/sh
echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
exit 1
`;
// A signed-out answer that still exits 0 must read the same way.
const CLAUDE_OUT_ZERO = `#!/bin/sh
echo '{"loggedIn":false,"authMethod":"none"}'
exit 0
`;
// Claims a login and fails: contradictory, so a failed probe rather than trust.
const CLAUDE_LIES = `#!/bin/sh
echo '{"loggedIn":true,"authMethod":"oauth_token"}'
exit 3
`;
const CLAUDE_CRASH = `#!/bin/sh
echo 'permission denied' >&2
exit 4
`;
const CLAUDE_GARBAGE = `#!/bin/sh
echo 'not json at all'
exit 0
`;
const CODEX_IN = `#!/bin/sh
echo 'Logged in using ChatGPT' >&2
exit 0
`;
const CODEX_OUT = `#!/bin/sh
echo 'Not logged in' >&2
exit 1
`;
const CODEX_CRASH = `#!/bin/sh
echo 'codex: internal error' >&2
exit 2
`;
// A CLI that never answers: a fake execFile that honours the caller's own `timeout`/`killSignal`
// the way node's execFile does — it kills the child it would have spawned with that signal and
// calls back with the killed error (killed true, code null) — so a case can still assert the probe
// put the CLI down with SIGKILL on timeout. `calls` records the options the probe asked for.
function hangingLauncher() {
  const calls = [];
  const killed = [];
  const execFile = (command, args, options, cb) => {
    calls.push({ command, args, options });
    const timer = setTimeout(() => {
      killed.push(options.killSignal);
      const error = new Error(`Command failed: ${command}`);
      error.killed = true;
      error.code = null;
      error.signal = options.killSignal;
      cb(error, '', '');
    }, options.timeout);
    if (typeof timer.unref === 'function') timer.unref();
    return { pid: 4242, killed, kill: (signal) => { killed.push(signal); return true; } };
  };
  return { execFile, calls, killed };
}

// ENOENT for a bare command name cannot be produced through bin/run-test-suite.js's
// hermetic agent guard (the guard refuses a non-fixture `claude`/`codex` before exec),
// so the missing-binary case injects the same error Node's execFile reports for ENOENT.
const { notInstalledError } = require('../lib/host-identity-access');

function missingBinaryExecFile(file) {
  return (command, args, options, cb) => {
    process.nextTick(() => cb(notInstalledError(file), '', ''));
    return { pid: undefined, kill: () => false };
  };
}

function writeCodexAuthJson(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const idToken = `${b64({ alg: 'none' })}.${b64({
    email: claims.email,
    'https://api.openai.com/auth': { chatgpt_plan_type: claims.plan },
  })}.sig`;
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: idToken, access_token: idToken, refresh_token: 'r' },
  }));
}

describe('coding agent auth probes', () => {
  test('claude signed in reports the CLI answer and its account fields', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_IN)));
    assert.equal(status.agentId, 'claude-code');
    assert.equal(status.signedIn, true);
    assert.equal(status.email, 'dev@example.test');
    assert.equal(status.plan, 'max');
    assert.equal(status.authMethod, 'claude.ai');
    assert.equal(status.reason, '');
    assert.equal(typeof status.checkedAt, 'string');
    assert.equal(spawnCount, 1);
  });

  test('claude signed out is signedIn false (not null) even though the CLI exits 1', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_OUT)));
    assert.equal(status.signedIn, false);
    assert.equal(status.reason, '');
  });

  test('claude signed out with exit 0 reads the same', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_OUT_ZERO)));
    assert.equal(status.signedIn, false);
    assert.equal(status.reason, '');
  });

  test('claude claiming a login while exiting non-zero is a failed probe', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_LIES)));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_error');
  });

  test('claude crashing is signedIn null / probe_error, never "signed out"', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_CRASH)));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_error');
    assert.match(status.detail, /permission denied/);
  });

  test('claude answering non-JSON is probe_error, not a signed-out answer', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_GARBAGE)));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_error');
  });

  test('a hanging claude probe times out with signedIn null', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const launcher = hangingLauncher();
    const pending = auth.probeAccount('claude-code', probeOpts(binWith('claude', null), { execFile: launcher.execFile }));
    t.mock.timers.tick(auth.PROBE_TIMEOUT_MS);
    const status = await pending;
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_timeout');
    assert.equal(launcher.calls[0].options.timeout, auth.PROBE_TIMEOUT_MS);
    assert.equal(launcher.calls[0].options.killSignal, 'SIGKILL');
    assert.deepEqual(launcher.killed, ['SIGKILL']);
  });

  test('a missing claude CLI is cli_missing, signedIn null', async () => {
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', null), {
      execFile: missingBinaryExecFile('claude'),
      // The auto-update re-probe is exercised on its own below; keep this case instant.
      sleep: () => Promise.resolve(),
    }));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'cli_missing');
    assert.match(status.detail, /ENOENT/);
  });

  test('codex signed in takes plan/email from ~/.codex/auth.json', async () => {
    writeCodexAuthJson({ email: 'dev@example.test', plan: 'pro' });
    const status = await auth.probeAccount('codex', probeOpts(binWith('codex', CODEX_IN)));
    assert.equal(status.signedIn, true);
    assert.equal(status.plan, 'pro');
    assert.equal(status.email, 'dev@example.test');
    assert.equal(status.authMethod, 'chatgpt');
    assert.equal(status.reason, '');
  });

  test('codex printing "Not logged in" (exit 1) is signedIn false', async () => {
    fs.rmSync(path.join(homeDir, '.codex'), { recursive: true, force: true });
    const status = await auth.probeAccount('codex', probeOpts(binWith('codex', CODEX_OUT)));
    assert.equal(status.signedIn, false);
    assert.equal(status.reason, '');
  });

  test('codex crashing with no recognisable answer is probe_error / null', async () => {
    const status = await auth.probeAccount('codex', probeOpts(binWith('codex', CODEX_CRASH)));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_error');
  });

  test('a hanging codex probe times out with signedIn null', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const launcher = hangingLauncher();
    const pending = auth.probeAccount('codex', probeOpts(binWith('codex', null), { execFile: launcher.execFile }));
    t.mock.timers.tick(auth.PROBE_TIMEOUT_MS);
    const status = await pending;
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_timeout');
    assert.equal(launcher.calls[0].options.killSignal, 'SIGKILL');
    assert.deepEqual(launcher.killed, ['SIGKILL']);
  });

  test('a missing codex CLI is cli_missing, signedIn null', async () => {
    const status = await auth.probeAccount('codex', probeOpts(binWith('codex', null), {
      execFile: missingBinaryExecFile('codex'),
      // The auto-update re-probe is exercised on its own below; keep this case instant.
      sleep: () => Promise.resolve(),
    }));
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'cli_missing');
  });

  // Auto-update window: the CLI's symlink is briefly
  // missing while npm reifies, so a single `cli_missing` answer is not yet the truth. One re-probe
  // after PROBE_MISSING_RETRY_MS decides, and the launcher must run exactly twice — never more.
  test('a claude CLI missing once then present is signed in after exactly one re-probe', async () => {
    const sleeps = [];
    let launches = 0;
    const flaky = (command, args, options, cb) => {
      launches += 1;
      if (launches === 1) {
        process.nextTick(() => cb(notInstalledError('claude'), '', ''));
        return { pid: undefined, kill: () => false };
      }
      return childProcess.execFile(command, args, options, cb);
    };
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', CLAUDE_IN), {
      execFile: flaky,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    }));
    assert.equal(launches, 2, 'the re-probe launches the CLI exactly once more');
    assert.equal(spawnCount, 1, 'and that second launch is a real one');
    assert.deepEqual(sleeps, [auth.PROBE_MISSING_RETRY_MS]);
    assert.equal(status.signedIn, true);
    assert.equal(status.email, 'dev@example.test');
    assert.equal(status.reason, '');
  });

  test('a CLI still missing after the re-probe reports cli_missing after exactly two launches', async () => {
    const sleeps = [];
    let launches = 0;
    const absent = (command, args, options, cb) => {
      launches += 1;
      process.nextTick(() => cb(notInstalledError('claude'), '', ''));
      return { pid: undefined, kill: () => false };
    };
    const status = await auth.probeAccount('claude-code', probeOpts(binWith('claude', null), {
      execFile: absent,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    }));
    assert.equal(launches, 2, 'one attempt plus exactly one re-probe');
    assert.deepEqual(sleeps, [auth.PROBE_MISSING_RETRY_MS]);
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'cli_missing');
    assert.match(status.detail, /ENOENT/);
  });

  test('two probes inside CACHE_MS spawn once, and a later probe spawns again', async () => {
    const opts = probeOpts(binWith('claude', CLAUDE_IN));
    const first = await auth.probeAccount('claude-code', opts);
    const second = await auth.probeAccount('claude-code', opts);
    assert.equal(spawnCount, 1);
    assert.equal(second.checkedAt, first.checkedAt);

    const later = await auth.probeAccount('claude-code', { ...opts, now: opts.now + auth.CACHE_MS + 1 });
    assert.equal(spawnCount, 2);
    assert.notEqual(later.checkedAt, first.checkedAt);
  });

  test('an injected opts.execFile spy sees exactly one launch inside the cache window', async () => {
    const opts = probeOpts(binWith('claude', CLAUDE_IN));
    let launches = 0;
    const spy = (...args) => { launches += 1; return childProcess.execFile(...args); };
    await auth.probeAccount('claude-code', { ...opts, execFile: spy });
    await auth.probeAccount('claude-code', { ...opts, execFile: spy });
    assert.equal(launches, 1);
  });

  test('invalidate() forces the next probe to run again', async () => {
    const opts = probeOpts(binWith('claude', CLAUDE_IN));
    await auth.probeAccount('claude-code', opts);
    auth.invalidate('claude-code');
    await auth.probeAccount('claude-code', opts);
    assert.equal(spawnCount, 2);
  });

  test('concurrent probes for one agent share a single spawn', async () => {
    const opts = probeOpts(binWith('claude', CLAUDE_IN));
    const [a, b] = await Promise.all([
      auth.probeAccount('claude-code', opts),
      auth.probeAccount('claude-code', opts),
    ]);
    assert.equal(spawnCount, 1);
    assert.equal(a.checkedAt, b.checkedAt);
  });

  test('with no injected opts the host-identity gate refuses without spawning', async () => {
    const status = await auth.probeAccount('claude-code');
    assert.equal(status.signedIn, null);
    assert.equal(status.reason, 'probe_unavailable');
    assert.equal(spawnCount, 0);
  });

  test('probeAccount rejects an unknown agent id', async () => {
    await assert.rejects(() => auth.probeAccount('gemini'), /unknown agent/);
  });

  test('probeAll answers for both agents', async () => {
    const binDir = binWith('claude', CLAUDE_IN);
    fs.writeFileSync(path.join(binDir, 'codex'), CODEX_IN);
    fs.chmodSync(path.join(binDir, 'codex'), 0o755);
    writeCodexAuthJson({ email: 'dev@example.test', plan: 'pro' });
    const all = await auth.probeAll(probeOpts(binDir));
    assert.deepEqual(Object.keys(all), ['claude-code', 'codex']);
    assert.equal(all['claude-code'].signedIn, true);
    assert.equal(all.codex.signedIn, true);
  });
});
