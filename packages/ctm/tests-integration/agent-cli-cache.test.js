'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('node:stream');
const {
  DEFAULT_AGENTS,
  getAvailableAgents,
  getCachedAvailableAgents,
  resolveCliCommand,
  isAgentCliAvailable,
  findAgentCliInstallInFlight,
  candidateBinDirsForEnv,
  cliBinForAgentType,
  _extraBinDirs,
} = require('../lib/agent-cli-cache');

// API half: the enable switch's WRITE route. Integration tier on purpose — it drives the
// REAL lib/api-router table (register() writes the process-wide table, so it runs exactly once) and
// the REAL handler in server/parts/04-handle-memda.js, with only the module-scope `server/state`
// bindings the handler reads installed by hand.
const apiRouter = require('../lib/api-router');
const modelsApi = require('../lib/api/models');
const S = require('../server/state');
const memdaPart = require('../server/parts/04-handle-memda');
const agentCliPrefs = require('../lib/agent-cli-prefs');

function makeExecutable(dir, name, body = '#!/bin/sh\nexit 0\n') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

describe('agent-cli-cache', () => {
  test('default discovery includes OpenCode', () => {
    assert.ok(DEFAULT_AGENTS.includes('opencode'));
  });

  test('first discovery scans PATH and persists CLI paths', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const claudePath = makeExecutable(bin, 'claude');
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({
      cacheFile,
      env: { PATH: bin },
      now: 1000,
      extraBinDirs: [], // hermetic: scan only the provided PATH, not real system dirs
    });

    assert.strictEqual(result.claude, true);
    assert.strictEqual(result.codex, false);
    assert.strictEqual(result.gemini, false);
    assert.strictEqual(result.agents.claude.path, claudePath);
    assert.ok(fs.existsSync(cacheFile));

    const cached = getCachedAvailableAgents({ cacheFile, env: { PATH: bin } });
    assert.strictEqual(cached.claude, true);
    assert.strictEqual(cached.agents.claude.path, claudePath);
  });

  test('detects a CLI in a user-local bin dir absent from PATH', () => {
    // Regression: GUI-launched CTM inherits a minimal PATH that omits
    // ~/.local/bin, where cursor-agent installs. extraBinDirs must still find it.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-'));
    const sysBin = path.join(root, 'sys');   // simulates the minimal app PATH
    const localBin = path.join(root, 'local'); // simulates ~/.local/bin (NOT on PATH)
    fs.mkdirSync(sysBin);
    fs.mkdirSync(localBin);
    const cursorPath = makeExecutable(localBin, 'cursor-agent');
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({
      cacheFile,
      agents: ['cursor-agent'],
      env: { PATH: sysBin }, // cursor-agent is NOT on this PATH
      now: 1000,
      extraBinDirs: [localBin],
    });
    assert.strictEqual(result['cursor-agent'], true);
    assert.strictEqual(result.agents['cursor-agent'].path, cursorPath);

    // resolveCliCommand returns the absolute path so spawn works off-PATH too.
    assert.strictEqual(
      resolveCliCommand('cursor-agent', { cacheFile, agents: ['cursor-agent'], env: { PATH: sysBin }, now: 1000, extraBinDirs: [localBin] }),
      cursorPath,
    );
  });

  test('PATH changes pick the new effective binary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-'));
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const firstCodex = makeExecutable(first, 'codex', '#!/bin/sh\nexit 0\n');
    const secondCodex = makeExecutable(second, 'codex', '#!/bin/sh\nexit 0\n');
    const cacheFile = path.join(root, 'cache.json');

    const initial = getAvailableAgents({ cacheFile, env: { PATH: first }, now: 1000 });
    assert.strictEqual(initial.agents.codex.path, firstCodex);

    const updated = getAvailableAgents({ cacheFile, env: { PATH: `${second}${path.delimiter}${first}` }, now: 2000 });
    assert.strictEqual(updated.agents.codex.path, secondCodex);
  });

  test('resolveCliCommand uses cached path for bare known agent commands', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const geminiPath = makeExecutable(bin, 'gemini');
    const cacheFile = path.join(root, 'cache.json');

    assert.strictEqual(resolveCliCommand('gemini', { cacheFile, env: { PATH: bin }, now: 1000, extraBinDirs: [] }), geminiPath);
    assert.strictEqual(resolveCliCommand('bash', { cacheFile, env: { PATH: bin }, now: 1000, extraBinDirs: [] }), 'bash');
  });

  test('removed explicit path falls back to current PATH for known agents', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-'));
    const oldBin = path.join(root, 'old', 'claude');
    const newDir = path.join(root, 'new');
    fs.mkdirSync(path.dirname(oldBin), { recursive: true });
    fs.mkdirSync(newDir);
    const newClaude = makeExecutable(newDir, 'claude');
    const cacheFile = path.join(root, 'cache.json');

    assert.strictEqual(resolveCliCommand(oldBin, { cacheFile, env: { PATH: newDir }, now: 1000 }), newClaude);
  });
});

// Linux-appropriate bin-dir fallbacks so a correctly-installed CLI
// outside a systemd unit's bare PATH still resolves.
describe('_extraBinDirs Linux fallbacks', () => {
  test('includes ~/.local/bin, /usr/bin, /usr/local/bin, and the running node\'s own bin dir', () => {
    const dirs = _extraBinDirs({
      homeDir: '/home/example',
      execPath: '/home/example/.nvm/versions/node/v25.2.1/bin/node',
    });

    assert.ok(dirs.includes('/home/example/.local/bin'), '~/.local/bin present');
    assert.ok(dirs.includes('/usr/bin'), '/usr/bin present');
    assert.ok(dirs.includes('/usr/local/bin'), '/usr/local/bin present (pre-existing macOS entry retained)');
    assert.ok(dirs.includes('/opt/homebrew/bin'), '/opt/homebrew/bin present (pre-existing macOS entry retained)');
    // "nvm current bin" derived from the running node's own directory — the
    // running process IS the nvm node, so this is the sibling-CLI install dir.
    assert.ok(
      dirs.includes('/home/example/.nvm/versions/node/v25.2.1/bin'),
      'nvm current bin dir (derived from process.execPath) present',
    );
  });

  test('derives the npm global bin dir from npm_config_prefix when cheaply available', () => {
    const dirs = _extraBinDirs({
      homeDir: '/home/example',
      execPath: '/usr/bin/node',
      npmPrefix: '/home/example/.npm-global',
    });
    assert.ok(dirs.includes('/home/example/.npm-global/bin'), 'npm global bin dir present');
  });

  test('never throws when homeDir/execPath are absent', () => {
    assert.doesNotThrow(() => _extraBinDirs({ homeDir: '', execPath: '' }));
    const dirs = _extraBinDirs({ homeDir: '', execPath: '' });
    assert.ok(dirs.includes('/usr/local/bin'));
    assert.ok(dirs.includes('/usr/bin'));
  });

  test('a CLI in a Linux fallback dir (not on PATH, not in extraBinDirs override) resolves via getAvailableAgents', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-linux-'));
    const sysBin = path.join(root, 'sys'); // simulates the bare systemd PATH
    const nvmBin = path.join(root, 'nvm-bin'); // simulates the nvm current bin dir
    fs.mkdirSync(sysBin);
    fs.mkdirSync(nvmBin);
    const codexPath = makeExecutable(nvmBin, 'codex');
    const cacheFile = path.join(root, 'cache.json');

    // Compute the same fallback list _extraBinDirs would produce for this
    // "host" (the running node's dir stands in for the nvm bin dir), and feed
    // it through the existing extraBinDirs injection point — proving the
    // Linux fallback dirs are consulted, without touching the real host PATH.
    // Keep the test hermetic against whatever the *real* dev/CI machine has
    // installed at the hardcoded system fallbacks (/opt/homebrew/bin,
    // /usr/local/bin, /usr/bin may genuinely have a codex/claude on this
    // machine) by scoping to only the dirs computed under our temp root.
    const linuxFallbacks = _extraBinDirs({ homeDir: root, execPath: path.join(nvmBin, 'node') })
      .filter((dir) => dir.startsWith(root));
    assert.ok(linuxFallbacks.includes(nvmBin), 'computed fallback list includes the simulated nvm bin dir');

    const result = getAvailableAgents({
      cacheFile,
      agents: ['codex'],
      env: { PATH: sysBin }, // codex is NOT on this PATH
      now: 1000,
      extraBinDirs: linuxFallbacks,
    });

    assert.strictEqual(result.codex, true);
    assert.strictEqual(result.agents.codex.path, codexPath);
  });
});

describe('isAgentCliAvailable', () => {
  test('ok:false with code agent_disabled (deterministic) when the owner turned the agent off', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-disabled-'));
    // A synthetic PATH directory, deliberately NOT named after the repository's bin directory: the
    // fixture only needs "a directory the scan walks", and spelling a layout name here fails
    // tools/layout-literal-lint.js (join-segment) in the oss export.
    const bin = path.join(root, 'pathdir');
    fs.mkdirSync(bin);
    makeExecutable(bin, 'codex'); // installed…
    const cacheFile = path.join(root, 'cache.json');

    // …but the owner turned it off (API half): the switch wins over the host fact.
    const result = isAgentCliAvailable('codex', {
      cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000, disabledAgents: ['codex'],
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_disabled');
    assert.strictEqual(result.deterministic, true, 'not transient: no wait-and-replan, no spawn');
    assert.match(result.message, /turned off/i);
  });

  test('a disabled agent that is NOT installed stays agent_cli_not_found (two distinct states)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-disabled-'));
    const bin = path.join(root, 'pathdir'); // empty — nothing installed
    fs.mkdirSync(bin);
    const cacheFile = path.join(root, 'cache.json');

    const result = isAgentCliAvailable('codex', {
      cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000, disabledAgents: ['codex'],
    });
    assert.strictEqual(result.code, 'agent_cli_not_found', 'the switch never masks a genuine miss');
  });

  test('ok:true with the resolved path when the claude CLI is present', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-avail-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const claudePath = makeExecutable(bin, 'claude');
    const cacheFile = path.join(root, 'cache.json');

    const result = isAgentCliAvailable('claude', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.path, claudePath);
  });

  test('ok:true with the resolved path when the codex CLI is present', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-avail-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const codexPath = makeExecutable(bin, 'codex');
    const cacheFile = path.join(root, 'cache.json');

    const result = isAgentCliAvailable('codex', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.path, codexPath);
  });

  test('agent_cli_not_found when the CLI genuinely is not on PATH or any fallback dir', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-avail-'));
    const bin = path.join(root, 'bin'); // empty — nothing installed
    fs.mkdirSync(bin);
    const cacheFile = path.join(root, 'cache.json');

    const result = isAgentCliAvailable('codex', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_not_found');
    assert.match(result.message, /codex/i);
  });

  test('resolves via an injected Linux fallback dir when absent from PATH', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-avail-'));
    const sysBin = path.join(root, 'sys');
    const localBin = path.join(root, 'local-bin');
    fs.mkdirSync(sysBin);
    fs.mkdirSync(localBin);
    const codexPath = makeExecutable(localBin, 'codex');
    const cacheFile = path.join(root, 'cache.json');

    const result = isAgentCliAvailable('codex', { cacheFile, env: { PATH: sysBin }, extraBinDirs: [localBin], now: 1000 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.path, codexPath);
  });
});

// the name `dsh` is NOT unique on this host — homebrew ships the unrelated "Dancer's
// shell" under it. Discovery therefore counts a `dsh` install only when the resolved realpath is
// inside the @deepseek-ai/dsh package (agent-definitions.js `installIdentity`); everything else
// reports as not installed rather than probing the wrong binary. No other agent is touched.
describe('installIdentity gates dsh — a wrong-named binary is not an install', () => {
  function realExecutableAt(root, relDir, name = 'dsh') {
    const dir = path.join(root, relDir);
    fs.mkdirSync(dir, { recursive: true });
    return makeExecutable(dir, name);
  }

  function symlinkedExecutableAt(binDir, target, name = 'dsh') {
    fs.mkdirSync(binDir, { recursive: true });
    const link = path.join(binDir, name);
    fs.symlinkSync(target, link);
    return link;
  }

  test("homebrew's Dancer's shell (`/opt/homebrew/Cellar/dsh/...`) reads available:false", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-dsh-'));
    const bin = path.join(root, 'bin');
    const cellar = realExecutableAt(root, 'Cellar/dsh/0.25.10/bin');
    const link = symlinkedExecutableAt(bin, cellar);
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({ cacheFile, agents: ['dsh'], env: { PATH: bin }, extraBinDirs: [], now: 1000 });

    assert.strictEqual(result.dsh, false, 'the flat verdict is false');
    assert.strictEqual(result.agents.dsh.available, false);
    // The discovered location is still reported (it is what the box resolved), but it is not an install.
    assert.strictEqual(result.agents.dsh.path, link);
    assert.strictEqual(result.agents.dsh.realpath, cellar);
  });

  test('a real @deepseek-ai/dsh install reads available:true', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-dsh-'));
    const bin = path.join(root, 'bin');
    const real = realExecutableAt(root, 'node_modules/@deepseek-ai/dsh/bin');
    const link = symlinkedExecutableAt(bin, real);
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({ cacheFile, agents: ['dsh'], env: { PATH: bin }, extraBinDirs: [], now: 1000 });

    assert.strictEqual(result.dsh, true);
    assert.strictEqual(result.agents.dsh.available, true);
    assert.strictEqual(result.agents.dsh.realpath, real);
    assert.strictEqual(result.agents.dsh.path, link);
  });

  test('a bare `dsh` on PATH with no package identity is not an install either', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-dsh-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    makeExecutable(bin, 'dsh');
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({ cacheFile, agents: ['dsh'], env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    assert.strictEqual(result.dsh, false);
    assert.strictEqual(result.agents.dsh.available, false);
  });

  test('getCachedAvailableAgents applies the same gate', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-dsh-'));
    const bin = path.join(root, 'bin');
    const cellar = realExecutableAt(root, 'Cellar/dsh/0.25.10/bin');
    symlinkedExecutableAt(bin, cellar);
    const cacheFile = path.join(root, 'cache.json');

    getAvailableAgents({ cacheFile, agents: ['dsh'], env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    const cached = getCachedAvailableAgents({ cacheFile, agents: ['dsh'], env: { PATH: bin } });
    assert.strictEqual(cached.dsh, false);
    assert.strictEqual(cached.agents.dsh.available, false);
  });

  test('claude / codex / opencode read exactly as before (no installIdentity on their definitions)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-dsh-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const claudePath = makeExecutable(bin, 'claude');
    const codexPath = makeExecutable(bin, 'codex');
    const opencodePath = makeExecutable(bin, 'opencode');
    const cacheFile = path.join(root, 'cache.json');

    const result = getAvailableAgents({
      cacheFile,
      agents: ['claude', 'codex', 'opencode', 'dsh'],
      env: { PATH: bin },
      extraBinDirs: [],
      now: 1000,
    });

    assert.strictEqual(result.claude, true);
    assert.strictEqual(result.codex, true);
    assert.strictEqual(result.opencode, true);
    assert.strictEqual(result.dsh, false);
    assert.strictEqual(result.agents.claude.path, claudePath);
    assert.strictEqual(result.agents.codex.path, codexPath);
    assert.strictEqual(result.agents.opencode.path, opencodePath);
    // No `installIdentity` on these definitions → the entry is passed through untouched.
    assert.strictEqual(result.agents.claude.available, true);
    assert.strictEqual(result.agents.codex.available, true);
    assert.strictEqual(result.agents.opencode.available, true);
  });
});

// npm's reify step retires
// the current binary to `<prefix>/bin/.<bin>-<8 chars>` while it writes the new one, so the
// binary is genuinely absent for the 3-7 s of the install. Discovery must classify that miss as
// the transient `agent_cli_updating`, and every other miss as today's deterministic not-found.
describe('npm in-flight reinstall detection', () => {
  function tempBin() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-inflight-'));
    // NOT named `bin`: the fixture dir name is arbitrary, and naming it after the real layout
    // segment would add a new literal layout spelling for the oss export (tools/layout-literal-lint.js).
    const dir = path.join(root, 'fixture-cli');
    fs.mkdirSync(dir);
    return { root, bin: dir, cacheFile: path.join(root, 'cache.json') };
  }

  test('a retired sibling and no claude -> agent_cli_updating with the sibling path', () => {
    const { bin, cacheFile } = tempBin();
    fs.writeFileSync(path.join(bin, '.claude-ab12CD34'), '#!/bin/sh\nexit 0\n');

    const result = isAgentCliAvailable('claude', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'agent_cli_updating');
    assert.ok(result.retiredSibling.endsWith('/.claude-ab12CD34'), result.retiredSibling);
    assert.match(result.message, /is being reinstalled on this host/);
    assert.match(result.message, /npm's in-flight copy/);
  });

  test('without the sibling the miss is exactly today\'s agent_cli_not_found object', () => {
    const { bin, cacheFile } = tempBin();

    const result = isAgentCliAvailable('claude', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });

    assert.deepStrictEqual(result, {
      ok: false,
      code: 'agent_cli_not_found',
      message:
        'The claude CLI ("claude") was not found on this host. Install it, or make sure it is on ' +
        "PATH (or one of CTM's standard fallback bin dirs), then retry.",
    });
  });

  test('neither another name\'s sibling, a short name, a 9-char suffix, nor a bare dotfile matches', () => {
    for (const name of ['.claude', '.claude-short', '.claude-code-ab12CD34', '.claude-ab12CD345']) {
      const { bin, cacheFile } = tempBin();
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n');
      const result = isAgentCliAvailable('claude', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });
      assert.strictEqual(result.code, 'agent_cli_not_found', `${name} must not read as an in-flight reinstall`);
      assert.strictEqual(findAgentCliInstallInFlight('claude', { env: { PATH: bin }, extraBinDirs: [] }), null, name);
    }
  });

  test('a missing or non-directory candidate PATH entry does not throw', () => {
    const { root, bin } = tempBin();
    const notADir = path.join(root, 'not-a-dir');
    fs.writeFileSync(notADir, 'x');

    assert.doesNotThrow(() => findAgentCliInstallInFlight('claude', { env: { PATH: path.join(root, 'missing') }, extraBinDirs: [] }));
    assert.strictEqual(findAgentCliInstallInFlight('claude', { env: { PATH: path.join(root, 'missing') }, extraBinDirs: [] }), null);
    assert.doesNotThrow(() => findAgentCliInstallInFlight('claude', { env: { PATH: notADir }, extraBinDirs: [] }));
    assert.doesNotThrow(() => findAgentCliInstallInFlight('claude', { env: { PATH: `${bin}${path.delimiter}${notADir}${path.delimiter}${path.join(root, 'gone')}` }, extraBinDirs: [] }));
  });

  test('the detector walks the same candidate dirs discovery does, and cliBinForAgentType is exported', () => {
    const { root, bin } = tempBin();
    const offline = path.join(root, 'offline-bin');
    fs.mkdirSync(offline);
    fs.writeFileSync(path.join(offline, '.codex-deadBEEF'), '#!/bin/sh\nexit 0\n');

    assert.deepStrictEqual(candidateBinDirsForEnv({ env: { PATH: bin }, extraBinDirs: [offline] }), [bin, offline]);
    assert.deepStrictEqual(
      findAgentCliInstallInFlight('codex', { env: { PATH: bin }, extraBinDirs: [offline] }),
      { dir: offline, name: '.codex-deadBEEF', path: path.join(offline, '.codex-deadBEEF') },
    );
    assert.strictEqual(findAgentCliInstallInFlight('', { env: { PATH: bin }, extraBinDirs: [] }), null);
    assert.strictEqual(cliBinForAgentType('claude-code'), 'claude');
    assert.strictEqual(cliBinForAgentType('cursor'), 'cursor-agent');
  });
});

// the per-host agent
// enable switch. Availability is a HOST FACT (the PATH scan); the switch is a PREFERENCE layer over
// it, consulted by the picker feed and every launch gate. `disabled` marks the switch, `present` keeps
// the raw detection fact, and `available` is present ∧ ¬disabled. Reversible; never touches the cache.
describe('the per-host agent enable switch', () => {
  function tempBin(prefix = 'ctm-agent-cli-switch-') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const bin = path.join(root, 'pathdir');
    fs.mkdirSync(bin);
    return { root, bin, cacheFile: path.join(root, 'cache.json'), prefsFile: path.join(root, 'agent-cli-prefs.json') };
  }

  test('a disabled agent reads available:false + disabled:true, keeping present + its path', () => {
    const { bin, cacheFile } = tempBin();
    const codexPath = makeExecutable(bin, 'codex');
    makeExecutable(bin, 'gemini');

    const result = getAvailableAgents({
      cacheFile, agents: ['codex', 'gemini'], env: { PATH: bin }, extraBinDirs: [], now: 1000,
      disabledAgents: ['codex'],
    });

    const codex = result.agents.codex;
    assert.strictEqual(codex.available, false, 'the switch forces unavailable');
    assert.strictEqual(codex.disabled, true, 'and names itself');
    assert.strictEqual(codex.present, true, 'the raw detection fact is kept ("installed but turned off")');
    assert.strictEqual(codex.path, codexPath, 'the discovered location is still reported');
    assert.strictEqual(result.codex, false, 'the flat verdict agrees');
    // The untouched sibling is exactly as before.
    assert.strictEqual(result.agents.gemini.disabled, false);
    assert.strictEqual(result.gemini, true);
    // API half: server/parts/04-handle-memda.js#handleAvailableAgentsApi serialises exactly
    // this object into GET /api/models/available-agents, so the switch survives the wire unchanged.
    const wire = JSON.parse(JSON.stringify(result)).agents.codex;
    assert.strictEqual(wire.available, false);
    assert.strictEqual(wire.disabled, true);
  });

  test('re-enabling restores the exact pre-disable behaviour (the PATH scan is the authority)', () => {
    const { bin, cacheFile } = tempBin();
    makeExecutable(bin, 'codex');
    const opts = { cacheFile, agents: ['codex'], env: { PATH: bin }, extraBinDirs: [], now: 1000 };

    const before = getAvailableAgents(opts);
    assert.strictEqual(before.agents.codex.available, true);
    assert.strictEqual(before.agents.codex.disabled, false);

    const disabled = getAvailableAgents({ ...opts, disabledAgents: ['codex'] });
    assert.strictEqual(disabled.agents.codex.available, false);

    const reEnabled = getAvailableAgents({ ...opts, disabledAgents: [] });
    assert.deepStrictEqual(reEnabled.agents.codex, before.agents.codex, 'byte-for-byte the pre-disable entry');
    assert.strictEqual(reEnabled.codex, true);
  });

  test('disabling an agent that is NOT installed keeps the two states distinct', () => {
    const { bin, cacheFile } = tempBin();
    const result = getAvailableAgents({
      cacheFile, agents: ['codex'], env: { PATH: bin }, extraBinDirs: [], now: 1000,
      disabledAgents: ['codex'],
    });
    assert.strictEqual(result.agents.codex.present, false, 'never installed');
    assert.strictEqual(result.agents.codex.available, false, 'and so still unavailable');
    assert.strictEqual(result.agents.codex.disabled, false, 'the switch never names an agent the host never found');
    assert.strictEqual(result.codex, false);
  });

  test('disabling an agent never deletes or rewrites agent-cli-cache.json', () => {
    const { bin, cacheFile } = tempBin();
    makeExecutable(bin, 'codex');
    const opts = { cacheFile, agents: ['codex'], env: { PATH: bin }, extraBinDirs: [], now: 1000 };

    getAvailableAgents(opts); // the boot scan writes the cache
    const before = fs.readFileSync(cacheFile, 'utf8');

    getAvailableAgents({ ...opts, disabledAgents: ['codex'] });

    assert.ok(fs.existsSync(cacheFile), 'the cache file is not deleted');
    assert.strictEqual(fs.readFileSync(cacheFile, 'utf8'), before, 'the switch is not persisted into the cache');
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).agents.codex;
    assert.strictEqual(cached.available, true, 'the cache still holds the detection fact');
    assert.strictEqual(cached.disabled, undefined, 'the switch is never written into the cache entry');
  });

  test('the switch can be read from the prefs file beside the cache file (lib/agent-cli-prefs.js)', () => {
    const { bin, cacheFile, prefsFile } = tempBin();
    makeExecutable(bin, 'codex');
    fs.writeFileSync(prefsFile, JSON.stringify({ disabled: ['codex'] }));

    const result = getAvailableAgents({
      cacheFile, agents: ['codex'], env: { PATH: bin }, extraBinDirs: [], now: 1000, prefsFile,
    });
    assert.strictEqual(result.agents.codex.disabled, true);
    assert.strictEqual(result.codex, false);
  });
});

// ── POST /api/models/available-agents/enabled ────────────────────────────────────────
// The switch's write half. `agent` must be one of the KNOWN agent ids, `enabled` a real boolean, and
// a successful toggle answers with the FRESH available-agents payload (what GET serves). The route
// lives in lib/api/models.js beside its read, in the DEFAULT 'api' phase — apiRouter.dispatchApi() is
// reached from server/parts/11-authorize-ws.js only after _authorizeHttpRequest, so it sits behind the
// same credential wall as the neighbouring GET; nothing about it is unauthenticated.
describe('POST /api/models/available-agents/enabled', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-switch-route-'));
  const pathdir = path.join(root, 'pathdir');
  const cacheFile = path.join(root, 'agent-cli-cache.json');
  const prefsFile = path.join(root, 'agent-cli-prefs.json');
  let savedCache;
  let savedCacheFile;
  let savedPath;

  // A response the handler can write: sendJsonResponse touches only writeHead/end.
  function fakeRes() {
    const res = { statusCode: null, headers: null, body: '' };
    res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers || {}; };
    res.end = (chunk) => { res.body += chunk == null ? '' : String(chunk); };
    return res;
  }

  // A request readJsonRequestBody can read: it subscribes to 'data'/'end' on the stream. `method`
  // matters — lib/api-router.js keys its exact table on (phase, method, path).
  function jsonReq(body, method = 'POST') {
    const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    return req;
  }

  // The route table is process-wide, so the registration happens once for the whole describe.
  // `detectedAt` is a clock reading taken per scan, never state — normalised out of every comparison.
  const entry = (agent) => ({ ...agent, detectedAt: 0 });

  async function toggle(body) {
    const res = fakeRes();
    const handled = await apiRouter.dispatchApi(
      jsonReq(body), res, new URL('http://127.0.0.1/api/models/available-agents/enabled'), {});
    return { handled, res, payload: res.body ? JSON.parse(res.body) : null };
  }

  before(() => {
    fs.mkdirSync(pathdir, { recursive: true });
    makeExecutable(pathdir, 'codex');
    savedPath = process.env.PATH;
    // Deterministic presence: the detector always adds a fixed set of extra dirs to the scan, so
    // PREPENDING a directory that really holds `codex` makes the agent present on every host.
    process.env.PATH = `${pathdir}${path.delimiter}${savedPath || ''}`;
    savedCache = S.agentCliCache;
    savedCacheFile = S.AGENT_CLI_CACHE_FILE;
    S.agentCliCache = require('../lib/agent-cli-cache');
    S.AGENT_CLI_CACHE_FILE = cacheFile;
    modelsApi.configure({
      handleAvailableAgentsApi: memdaPart.handleAvailableAgentsApi,
      handleAvailableAgentsEnabledApi: memdaPart.handleAvailableAgentsEnabledApi,
      handleAgentVersionsApi: () => {},
      handleModelsHealthApi: () => {},
      handleModelOverviewApi: () => {},
      broadcastDataChanged: () => {},
      invalidateLeadModelOptions: () => {},
    });
    modelsApi.register();
  });

  after(() => {
    S.agentCliCache = savedCache;
    S.AGENT_CLI_CACHE_FILE = savedCacheFile;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("the route table registers it as an exact POST in the default (post-auth) 'api' phase", () => {
    const rows = apiRouter.listRegisteredRoutes().filter(
      (route) => route.method === 'POST' && route.spec === '/api/models/available-agents/enabled');
    assert.strictEqual(rows.length, 1, 'exactly one registration');
    assert.strictEqual(rows[0].kind, 'exact');
    assert.strictEqual(rows[0].group, 'models');
    // listRegisteredRoutes() omits `phase` for the default 'api' phase — the one dispatched AFTER
    // _authorizeHttpRequest (server/parts/11-authorize-ws.js). A phase string here would mean the
    // route ran somewhere else; absent means "behind the same wall as the GET beside it".
    assert.strictEqual(rows[0].phase, undefined, 'default api phase (post-authorize dispatch)');
  });

  test('the route turns codex off and back on, answering with the fresh payload', async () => {
    const baseline = getAvailableAgents({ cacheFile });
    assert.strictEqual(baseline.agents.codex.present, true, 'the fixture dir makes codex present');

    // OFF ───────────────────────────────────────────────────────────────────────────────────────
    const off = await toggle({ agent: 'codex', enabled: false });
    assert.strictEqual(off.handled, true, 'the route handled it (not ROUTE_DECLINED)');
    assert.strictEqual(off.res.statusCode, 200);
    assert.ok(fs.existsSync(prefsFile), 'the switch is persisted beside the detection cache');
    assert.strictEqual(agentCliPrefs.isAgentDisabled('codex', { cacheFile }), true, 'the write is readable back');
    // `disabled` names the switch, `present`/`path` keep the raw detection fact.
    assert.strictEqual(off.payload.agents.codex.disabled, true);
    assert.strictEqual(off.payload.agents.codex.available, false);
    assert.strictEqual(off.payload.agents.codex.present, true);
    assert.strictEqual(off.payload.agents.codex.path, baseline.agents.codex.path);
    assert.strictEqual(off.payload.codex, false, 'the flat verdict agrees');
    // The response IS the fresh available-agents payload — the same object the GET serves (modulo the
    // per-scan `detectedAt` clock stamp, normalised here).
    const fresh = getAvailableAgents({ cacheFile });
    assert.deepStrictEqual(entry(off.payload.agents.codex), entry(fresh.agents.codex));
    assert.strictEqual(off.payload.codex, fresh.codex, 'the flat verdict agrees with a fresh read');

    // ON ────────────────────────────────────────────────────────────────────────────────────────
    const on = await toggle({ agent: 'codex', enabled: true });
    assert.strictEqual(on.res.statusCode, 200);
    assert.strictEqual(agentCliPrefs.isAgentDisabled('codex', { cacheFile }), false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(prefsFile, 'utf8')), { disabled: [] }, 'the switch is cleared, not left behind');
    // re-enabling restores the exact pre-disable entry (the PATH scan is the authority).
    assert.deepStrictEqual(entry(on.payload.agents.codex), entry(baseline.agents.codex), 'the pre-disable entry, modulo the scan clock');
  });

  test('an unknown agent is refused with 400 and is never persisted', async () => {
    const { handled, res, payload } = await toggle({ agent: 'not-an-agent', enabled: false });
    assert.strictEqual(handled, true);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(payload.error, 'unknown_agent');
    assert.deepStrictEqual(payload.known, [...DEFAULT_AGENTS], 'the refusal names the agents it does know');
    const file = fs.existsSync(prefsFile) ? JSON.parse(fs.readFileSync(prefsFile, 'utf8')) : { disabled: [] };
    assert.deepStrictEqual(file.disabled, [], 'nothing was written for the unknown name');
  });

  test('a missing (or non-boolean) `enabled` is refused with 400', async () => {
    for (const body of [{ agent: 'codex' }, { agent: 'codex', enabled: 'false' }]) {
      const { res, payload } = await toggle(body);
      assert.strictEqual(res.statusCode, 400, JSON.stringify(body));
      assert.strictEqual(payload.error, 'enabled_must_be_boolean');
    }
    assert.strictEqual(agentCliPrefs.isAgentDisabled('codex', { cacheFile }), false, 'and nothing changed');
  });
});
