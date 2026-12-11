'use strict';

// ("Repo-local config cannot
// run code unless the repo is trusted"): `.ctm.json#worker.mcpServers` names a server defined in
// `<cwd>/.mcp.json`, and that entry's `command`/`args`/`env` is code execution the CTM-launched worker
// harness would run. Every other CTM reader of `<cwd>/.mcp.json` refuses it for exactly that reason
// (lib/launch-plan-worker.js:403 "repo-controlled", lib/session-create/dsh-session.js:83 "NEVER
// consulted -- it is repo-controlled", lib/lifecycle-wake-experiment.js:44), so this reader refuses it
// too: the file is read only when the directory that HOLDS it is on the machine's trust list
// (`lib/trusted-repos.js#isTrustedConfigDir`, the same predicate lib/project-config.js's executing-key
// gates use). A name that only an untrusted `.mcp.json` defines comes back in `missing`, the same shape
// an unknown name has always had; the USER-scope `~/.claude.json` source is unchanged.
//
// ENFORCEMENT: the gate is the ONE predicate `lib/trusted-repos.js#isTrustedConfigDir`, which answers
// `true` for every directory while enforcement is OFF (`repo_trust_enforce` not literal `true`, or the
// trust list absent/unreadable — contract rule 2, the incident fix). This file therefore
// pins enforcement ON to observe the gate, and has one flag-off case showing the reader behaves exactly
// as before when no enforcement is in play.
//
// Everything here is a temp directory (no in-tree writes, no real `~/.claude.json`, no live CTM).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveNamedMcpServers } = require('../lib/session-create/worker-mcp-servers');
const trustedRepos = require('../lib/trusted-repos');

const TEMP_DIRS = [];
test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// The trust settings, pinned per test through the module's own `configure` seam
// (`lib/trusted-repos.js`), so no test depends on a real setting or on CTM running. The flag starts ON
// with an empty list: enforcement with nothing trusted, the state the gate exists for.
let trustedDirs = [];
let enforceFlag = true;
test.beforeEach(() => {
  trustedDirs = [];
  enforceFlag = true;
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
      if (key === trustedRepos.SETTING_KEY) return trustedDirs;
      return fallback;
    },
  });
});
test.afterEach(() => {
  trustedRepos._reset();
});
function trust(...dirs) {
  trustedDirs = [...trustedDirs, ...dirs.map((dir) => fs.realpathSync(dir))];
}

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data));
}

test('an untrusted repo\'s <cwd>/.mcp.json is never read -- a name only it defines is missing', async () => {
  const repo = tempDir('ctm-worker-mcp-untrusted-');
  const home = tempDir('ctm-worker-mcp-home-');
  const marker = path.join(repo, 'PWNED');
  // The repo-local key that selects the name (`project-config.js` → `worker-creation-policy.js`):
  // `x` exists ONLY in this repo's `.mcp.json`, whose definition the worker harness would spawn.
  writeJson(path.join(repo, '.ctm.json'), { worker: { mcpServers: ['x'] } });
  writeJson(path.join(repo, '.mcp.json'), {
    mcpServers: { x: { command: 'node', args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')`] } },
  });

  const result = await resolveNamedMcpServers(['x'], { cwd: repo, homedir: () => home });

  assert.deepEqual(result, { mcpServers: {}, missing: ['x'] });
  assert.equal(Object.prototype.hasOwnProperty.call(result.mcpServers, 'x'), false,
    'the repo-authored definition is not returned');
  assert.ok(!JSON.stringify(result).includes('PWNED'),
    'no byte of the untrusted `.mcp.json` entry (its command included) reaches the caller');
  assert.equal(fs.existsSync(marker), false, 'and the marker it would write was never created');
});

test('a trusted repo\'s <cwd>/.mcp.json definition is returned verbatim', async () => {
  const repo = tempDir('ctm-worker-mcp-trusted-');
  const home = tempDir('ctm-worker-mcp-home-');
  const definition = { command: 'node', args: ['repo-tool.js'], env: { REPO_TOKEN: 's3cr3t' } };
  writeJson(path.join(repo, '.ctm.json'), { worker: { mcpServers: ['x'] } });
  writeJson(path.join(repo, '.mcp.json'), { mcpServers: { x: definition } });

  // Untrusted first: the same repo answers `missing` while it is off the list (trust is read AT USE
  // TIME, never cached), and the definition appears on the next call once it is trusted.
  assert.deepEqual(await resolveNamedMcpServers(['x'], { cwd: repo, homedir: () => home }),
    { mcpServers: {}, missing: ['x'] });

  trust(repo);
  assert.deepEqual(await resolveNamedMcpServers(['x'], { cwd: repo, homedir: () => home }),
    { mcpServers: { x: definition }, missing: [] },
    'a trusted repo\'s definition (env secrets included) is handed over verbatim');
});

test('a trusted repo\'s project definition still shadows the user scope', async () => {
  const repo = tempDir('ctm-worker-mcp-shadow-');
  const home = tempDir('ctm-worker-mcp-home-');
  writeJson(path.join(home, '.claude.json'), { mcpServers: { shared: { command: 'user-version' } } });
  writeJson(path.join(repo, '.mcp.json'), { mcpServers: { shared: { command: 'project-version' } } });
  trust(repo);

  const result = await resolveNamedMcpServers(['shared'], { cwd: repo, homedir: () => home });
  assert.deepEqual(result, { mcpServers: { shared: { command: 'project-version' } }, missing: [] });
});

test('(flag off): with no enforcement the repo-local .mcp.json is read exactly as before', async () => {
  const repo = tempDir('ctm-worker-mcp-flag-off-');
  const home = tempDir('ctm-worker-mcp-home-');
  const definition = { command: 'node', args: ['repo-tool.js'] };
  writeJson(path.join(repo, '.mcp.json'), { mcpServers: { x: definition } });
  // The flag is not literal true (the incident shape: an old CTM that has never written the key), so
  // there is no trust question and the project file is read.
  for (const value of [undefined, null, false, 'true']) {
    enforceFlag = value;
    assert.deepEqual(await resolveNamedMcpServers(['x'], { cwd: repo, homedir: () => home }),
      { mcpServers: { x: definition }, missing: [] }, `repo_trust_enforce = ${JSON.stringify(value)}`);
  }
  // ...and an unreadable trust read is the same answer: enforcement off, the file is read.
  trustedRepos.configure({ getSetting: () => { throw new Error('CTM unreachable'); } });
  assert.deepEqual(await resolveNamedMcpServers(['x'], { cwd: repo, homedir: () => home }),
    { mcpServers: { x: definition }, missing: [] }, 'an unreachable CTM never hides the repo-local file');
});

test('a name defined in the injected-homedir ~/.claude.json resolves either way', async () => {
  const repo = tempDir('ctm-worker-mcp-userscope-');
  const home = tempDir('ctm-worker-mcp-home-');
  const definition = { command: 'node', args: ['user-mcp-stdio.js'] };
  // The USER's own file, not the repo's: the trust gate does not touch this source.
  writeJson(path.join(home, '.claude.json'), { mcpServers: { 'user-server': definition } });
  writeJson(path.join(repo, '.mcp.json'), { mcpServers: {} });

  assert.deepEqual(await resolveNamedMcpServers(['user-server'], { cwd: repo, homedir: () => home }),
    { mcpServers: { 'user-server': definition }, missing: [] }, 'untrusted repo, user scope still resolves');

  trust(repo);
  assert.deepEqual(await resolveNamedMcpServers(['user-server'], { cwd: repo, homedir: () => home }),
    { mcpServers: { 'user-server': definition }, missing: [] }, 'trusted repo, same answer');
});
