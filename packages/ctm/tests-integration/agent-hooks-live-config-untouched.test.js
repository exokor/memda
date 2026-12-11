'use strict';

// Isolation meta-test: a test run of the installer modified
// the user's real ~/.codex/config.toml. This runs install, uninstall and hookStatus for every
// preset under a temporary HOME and asserts every real config path (derived from AGENT_PRESETS,
// expanded with the REAL home captured at module load, not the HOME env) is unchanged.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PRESETS } = require('../lib/agent-presets');

const REAL_HOME = os.userInfo().homedir;

function realPath(configPath) {
  if (configPath === '~') return REAL_HOME;
  return configPath.startsWith('~/') ? path.join(REAL_HOME, configPath.slice(2)) : configPath;
}
function fingerprint(p) {
  try {
    const st = fs.statSync(p);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { exists: false };
    throw e;
  }
}

const REAL_PATHS = Object.values(PRESETS).map((p) => p.configPath).filter(Boolean).map(realPath);
let tmpHome;
let origHome;
let ai;

before(() => {
  origHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-live-untouched-'));
  process.env.HOME = tmpHome;
  ai = require('../lib/agent-hooks-installer');
});
after(() => {
  process.env.HOME = origHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('the list of real config paths is derived from AGENT_PRESETS and is not empty', () => {
  assert.ok(REAL_PATHS.length >= 3);
  assert.ok(REAL_PATHS.some((p) => p.endsWith('/.claude/settings.json')));
  assert.ok(REAL_PATHS.some((p) => p.endsWith('/.codex/config.toml')));
  assert.ok(REAL_PATHS.some((p) => p.endsWith('/.config/opencode/plugins/ctm-status.js')), 'the OpenCode plugin path is covered');
  assert.ok(REAL_PATHS.some((p) => p.endsWith('/.cursor/hooks.json')), 'the Cursor hooks path is covered');
});

test('os.homedir() follows HOME here, so a temporary HOME redirects every installer path', () => {
  assert.strictEqual(os.homedir(), tmpHome);
  assert.notStrictEqual(tmpHome, REAL_HOME);
});

test('install, uninstall and hookStatus for every preset leave the real config files unchanged', () => {
  const before = new Map(REAL_PATHS.map((p) => [p, fingerprint(p)]));
  for (const id of Object.keys(PRESETS)) {
    ai.install(id, 3456);
    if (id === 'claude-code') assert.ok(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json')), 'the write landed under the temporary HOME');
    if (id === 'opencode') assert.ok(fs.existsSync(path.join(tmpHome, '.config', 'opencode', 'plugins', 'ctm-status.js')), 'the plugin write landed under the temporary HOME');
    if (id === 'cursor') assert.ok(fs.existsSync(path.join(tmpHome, '.cursor', 'hooks.json')), 'the Cursor hooks write landed under the temporary HOME');
    ai.hookStatus(id, 3456);
    ai.install(id, 3456);
    ai.isInstalled(id, 3456);
    ai.uninstall(id, 3456);
  }
  const changed = [];
  for (const p of REAL_PATHS) {
    const was = before.get(p);
    const now = fingerprint(p);
    if (JSON.stringify(was) !== JSON.stringify(now)) changed.push(`${p}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`);
  }
  assert.deepStrictEqual(changed, [], `real config changed: ${changed.join('; ')}`);
});
