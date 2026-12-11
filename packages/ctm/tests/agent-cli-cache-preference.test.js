'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getAvailableAgents, discoverAgent, findAgentCliInstallInFlight, candidateBinDirsForEnv, resolveCliCommand } = require('../lib/agent-cli-cache');
const { canAutoUpgrade, resolveUpgrade } = require('../lib/agent-upgrade-planner');
const { AGENT_DEFINITIONS, definitionForCli } = require('../lib/agent-definitions');

let root;
const locked = [];

function exe(dir, name = 'codex') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cli-pref-')); });
after(() => {
  for (const d of locked) { try { fs.chmodSync(d, 0o755); } catch { /* expected: already removed */ } }
  fs.rmSync(root, { recursive: true, force: true });
});

function lockedDirWithBinary(name) {
  const dir = path.join(root, name);
  const file = exe(dir);
  fs.chmodSync(file, 0o555);
  fs.chmodSync(dir, 0o555);
  locked.push(dir);
  return { dir, file };
}

// A Homebrew-cask layout: <prefix>/Caskroom/codex/<v>/codex, linked from <prefix>/bin/codex.
function caskInstall(name) {
  const prefix = path.join(root, name);
  const real = exe(path.join(prefix, 'Caskroom', 'codex', '1.0.0'));
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  const link = path.join(prefix, 'bin', 'codex');
  fs.symlinkSync(real, link);
  return { link, real, bin: path.join(prefix, 'bin') };
}

const scan = (envPath, extra = {}) => getAvailableAgents({
  cacheFile: path.join(root, `cache-${Math.random().toString(36).slice(2)}.json`),
  agents: ['codex'], env: { PATH: envPath }, extraBinDirs: [], ...extra,
});

describe('agent-cli-cache candidate preference', () => {
  test('an unwritable first candidate loses to a writable cask install', () => {
    const a = lockedDirWithBinary('unwritable-a');
    const b = caskInstall('brew-b');
    const res = scan([a.dir, b.bin].join(path.delimiter));
    const e = res.agents.codex;
    assert.equal(e.path, b.link);
    assert.deepEqual(e.candidates.map((c) => [c.path, c.preferred]), [[a.file, false], [b.link, true]]);
  });

  test('with only unwritable candidates the first is chosen', () => {
    const a = lockedDirWithBinary('only-a');
    const b = lockedDirWithBinary('only-b');
    const res = scan([a.dir, b.dir].join(path.delimiter));
    assert.equal(res.agents.codex.path, a.file);
    assert.equal(res.agents.codex.candidates.length, 2);
  });

  test('a fresh entry is not rescanned unless rescan is true', () => {
    const a = exe(path.join(root, 'fresh-a'));
    const cacheFile = path.join(root, 'fresh-cache.json');
    const calls = [];
    const preferCandidate = (bin, c) => { calls.push(c.path); return true; };
    const b = exe(path.join(root, 'fresh-b'));
    const env = { PATH: [path.dirname(a), path.dirname(b)].join(path.delimiter) };
    const opts = { cacheFile, agents: ['codex'], env, extraBinDirs: [], preferCandidate };
    getAvailableAgents(opts);
    const first = calls.length;
    assert.ok(first > 0);
    getAvailableAgents(opts);
    assert.equal(calls.length, first, 'fresh entry: no scan');
    getAvailableAgents({ ...opts, rescan: true });
    assert.ok(calls.length > first, 'rescan scans again');
  });

  test('a candidate whose realpath throws is skipped', () => {
    const dir = path.join(root, 'broken');
    fs.mkdirSync(dir);
    fs.symlinkSync(path.join(root, 'nonexistent-target'), path.join(dir, 'codex'));
    const good = exe(path.join(root, 'good'));
    const res = scan([dir, path.dirname(good)].join(path.delimiter));
    assert.deepEqual(res.agents.codex.candidates.map((c) => c.path), [good]);
  });

  test('a bin with no definition keeps first-match behaviour', () => {
    assert.equal(definitionForCli('mystery-cli'), null);
    const a = path.join(root, 'nodef-a');
    const b = path.join(root, 'nodef-b');
    const first = exe(a, 'mystery-cli');
    exe(b, 'mystery-cli');
    const res = scan([a, b].join(path.delimiter), { agents: ['mystery-cli'] });
    assert.equal(res.agents['mystery-cli'].path, first);
    assert.equal(res.agents['mystery-cli'].candidates.length, 2);
  });

  test('duplicate realpaths are deduplicated, keeping the first', () => {
    const cask = caskInstall('dedupe');
    const other = path.join(root, 'dedupe-other');
    fs.mkdirSync(other);
    fs.symlinkSync(cask.real, path.join(other, 'codex'));
    const e = discoverAgent('codex', { env: { PATH: [cask.bin, other].join(path.delimiter) }, extraBinDirs: [] });
    assert.equal(e.candidates.length, 1);
    assert.equal(e.path, cask.link);
  });
});

// ── win32 PATHEXT extension probe ────────────────────────────
// The New Session grid showed `"sub":"Anthropic (not found)"` on win32 while `where claude` printed
// `…\.local\bin\claude.exe`: Node's fs does NOT apply PATHEXT, so statting the bare name missed the
// `.exe`. These legs inject `platform: 'win32'` (no Windows host needed) and prove the extension
// probe; the POSIX legs just above prove the single bare-name stat is unchanged.
describe('win32 resolves a bare name through PATHEXT', () => {
  const winDir = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const touch = (dir, name) => { const file = path.join(dir, name); fs.writeFileSync(file, ''); fs.chmodSync(file, 0o755); return file; };
  const winScan = (dirs, extra = {}) => getAvailableAgents({
    cacheFile: path.join(root, `win-cache-${Math.random().toString(36).slice(2)}.json`),
    env: { PATH: [].concat(dirs).join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    extraBinDirs: [],
    platform: 'win32',
    ...extra,
  });

  test('claude.exe and codex.CMD are found from their bare names', () => {
    const dir = winDir('win-ext');
    const claude = touch(dir, 'claude.exe');
    const codex = touch(dir, 'codex.CMD');
    const res = winScan(dir, { agents: ['claude', 'codex'] });
    assert.equal(res.agents.claude.path, claude);
    assert.equal(res.agents.claude.available, true);
    assert.equal(res.agents.codex.path, codex);
    assert.equal(res.agents.codex.available, true);
  });

  test('matching is case-insensitive and returns the real directory spelling', () => {
    const dir = winDir('win-case');
    const claude = touch(dir, 'CLAUDE.EXE');
    const res = winScan(dir, { agents: ['claude'] });
    assert.equal(res.agents.claude.path, claude, 'the real spelling is returned, not a guessed one');
  });

  test('the bare name still wins over an extension probe', () => {
    const dir = winDir('win-bare-first');
    // A real extension-less PE launcher: the bare name still wins over `.exe`, because the
    // probe now asks Windows' question -- can this be launched? -- rather than "does the name exist?".
    const bare = path.join(dir, 'gemini');
    fs.writeFileSync(bare, 'MZ\x90\x00\x03\x00\x00\x00');
    fs.chmodSync(bare, 0o755);
    touch(dir, 'gemini.exe');
    const res = winScan(dir, { agents: ['gemini'] });
    assert.equal(res.agents.gemini.path, bare);
  });

  test('an unset PATHEXT falls back to the cmd.exe defaults', () => {
    const dir = winDir('win-default-pathext');
    const claude = touch(dir, 'claude.exe');
    const res = winScan(dir, { agents: ['claude'], env: { PATH: dir } });
    assert.equal(res.agents.claude.path, claude);
  });

  test('a name with no matching file stays null', () => {
    const dir = winDir('win-miss');
    touch(dir, 'codex.exe');
    const res = winScan(dir, { agents: ['claude'] });
    assert.equal(res.agents.claude.path, null);
    assert.equal(res.agents.claude.available, false);
  });

  test('POSIX keeps the single bare-name stat (claude.exe is not found)', () => {
    const dir = winDir('win-posix');
    touch(dir, 'claude.exe');
    const res = getAvailableAgents({
      cacheFile: path.join(root, `posix-cache-${Math.random().toString(36).slice(2)}.json`),
      env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      extraBinDirs: [],
      platform: 'linux',
      agents: ['claude'],
    });
    assert.equal(res.agents.claude.path, null);
    assert.equal(res.agents.claude.available, false);
  });
});

// ── native Windows launcher layout ──────────────────────────────────────────────────────────────
// `npm install -g @openai/codex` drops THREE files in the npm prefix: `codex` (a 421-byte POSIX
// `#!/bin/sh` shim), `codex.cmd` and `codex.ps1`. The bare-name-first probe matched `codex` and
// published it, and the PTY died in CreateProcess with Win32 error 193 (ERROR_BAD_EXE_FORMAT) -- an
// extension-less sh script is not a PE image. Discovery now counts a win32 candidate only when the
// seam says Windows can launch it (`isLaunchableWin32File`): a PATHEXT extension, or an extension-less
// file whose first two bytes are `MZ`. These legs inject `platform: 'win32'` on the Linux host (real
// files, no spawn); POSIX is covered above and unchanged.
describe('win32 resolves the npm layout to the launchable `.cmd`', () => {
  const winDir = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const write = (dir, name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o755);
    return file;
  };
  const WIN_ENV = (dir) => ({ PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' });
  const winScan = (dir, extra = {}) => getAvailableAgents({
    cacheFile: path.join(root, `win-cmd-cache-${Math.random().toString(36).slice(2)}.json`),
    env: WIN_ENV(dir), extraBinDirs: [], platform: 'win32', ...extra,
  });

  test('the npm three-file layout resolves to the `.cmd`, not the sh shim', () => {
    const dir = winDir('win-cmd-npm-layout');
    write(dir, 'codex', '#!/bin/sh\nexit 0\n');            // npm's POSIX shim (not a PE image)
    const cmd = write(dir, 'codex.cmd', '@ECHO off\r\n');
    write(dir, 'codex.ps1', 'codex\n');
    const res = winScan(dir, { agents: ['codex'] });
    assert.equal(res.agents.codex.available, true);
    assert.equal(res.agents.codex.path, cmd, 'the launchable `.cmd` sibling wins over the sh shim');
  });

  test('detection, discovery and resolveCliCommand agree on the `.cmd`', () => {
    const dir = winDir('win-cmd-agree');
    write(dir, 'codex', '#!/bin/sh\nexit 0\n');
    const cmd = write(dir, 'codex.cmd', '@ECHO off\r\n');
    const cacheFile = path.join(root, `win-cmd-agree-${Math.random().toString(36).slice(2)}.json`);
    const opts = { cacheFile, agents: ['codex'], env: WIN_ENV(dir), extraBinDirs: [], platform: 'win32' };
    assert.equal(getAvailableAgents(opts).agents.codex.path, cmd, 'detection');
    assert.equal(discoverAgent('codex', { env: WIN_ENV(dir), extraBinDirs: [], platform: 'win32' }).path, cmd, 'discovery');
    assert.equal(resolveCliCommand('codex', opts), cmd, 'the resolver the launch plan reads');
  });

  test('an extension-less PE executable still wins over its `.cmd` sibling', () => {
    const dir = winDir('win-cmd-pe-wins');
    const pe = write(dir, 'codex', 'MZ\x90\x00\x03\x00\x00\x00');
    write(dir, 'codex.cmd', '@ECHO off\r\n');
    const res = winScan(dir, { agents: ['codex'] });
    assert.equal(res.agents.codex.path, pe, 'a real extension-less PE launcher is unchanged behaviour');
  });

  test('an extension-less NON-PE file alone is not offered as available', () => {
    const dir = winDir('win-cmd-shim-only');
    write(dir, 'codex', '#!/bin/sh\nexit 0\n');
    const res = winScan(dir, { agents: ['codex'] });
    assert.equal(res.agents.codex.available, false, 'a sh shim Windows cannot launch is not "installed"');
    assert.equal(res.agents.codex.path, null);
  });
});

// ── native Windows checks ──────────────────────────────────────────────────────────────
// On win32 a caller may hand discovery a PLAIN COPY of the process env (`{ ...process.env }`), whose
// keys are `Path` and `PathExt`, not `PATH`/`PATHEXT`. Windows reads environment NAMES
// case-insensitively; the copy does not, so `env.PATH` was undefined. Discovery now folds the name on
// win32 (`envValue`), and POSIX stays case-sensitive.
describe('discovery reads a copied win32 env spelled `Path`/`PathExt`', () => {
  const winDir = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const touch = (dir, name) => { const file = path.join(dir, name); fs.writeFileSync(file, ''); fs.chmodSync(file, 0o755); return file; };
  const cacheFile = (tag) => path.join(root, `win-env-cache-${tag}-${Math.random().toString(36).slice(2)}.json`);

  test('win32 resolves `claude.exe` from an env whose key is `Path`', () => {
    const dir = winDir('win-env-path');
    const claude = touch(dir, 'claude.exe');
    const res = getAvailableAgents({
      cacheFile: cacheFile('path'),
      agents: ['claude'],
      env: { Path: dir, PathExt: '.EXE' },
      extraBinDirs: [],
      platform: 'win32',
    });
    assert.equal(res.agents.claude.available, true, 'the copied env is read the way Windows reads it');
    assert.equal(res.agents.claude.path, claude);
  });

  test('win32 with the folded `Path` naming an empty dir finds nothing', () => {
    const dir = winDir('win-env-empty');
    const res = getAvailableAgents({
      cacheFile: cacheFile('empty'),
      agents: ['claude'],
      env: { Path: dir, PATHEXT: '.EXE' },
      extraBinDirs: [],
      platform: 'win32',
    });
    assert.equal(res.agents.claude.available, false, 'no fall-through to the process env');
  });

  test('POSIX does NOT fold a `Path`-only env', () => {
    const dir = winDir('win-env-posix-path');
    // POSIX reads only `PATH`; a `Path`-keyed entry is invisible to the scan dirs (the process PATH is
    // the fallback, and it never names this temp dir).
    assert.equal(candidateBinDirsForEnv({ env: { Path: dir }, extraBinDirs: [], platform: 'linux' }).includes(dir), false);
    const claude = touch(dir, 'claude');
    const entry = discoverAgent('claude', { env: { PATH: dir }, extraBinDirs: [], platform: 'linux' });
    assert.equal(entry.path, claude, 'an explicit POSIX PATH still resolves');
  });
});

// ── follow-up: win32 in-flight reinstall detection ────────────────────────────────────────────────────
// On win32 an npm global install of `codex` leaves `codex`, `codex.cmd` and `codex.ps1` beside each
// other, and npm's reify retires EACH of them aside as `.<name>-<8 chars>` while it writes the new
// one. The old bare-name regex matched only `.codex-…`, so an in-flight reinstall whose `.cmd`
// sibling had already been retired was misread as "CLI not found". The detector now builds its
// candidate names from the same PATHEXT rule `_findOnPath` uses (`_win32CandidateNames`); POSIX keeps
// the single bare name.
describe('findAgentCliInstallInFlight: win32 matches the .cmd/.exe siblings', () => {
  const dirFor = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const retire = (dir, name) => { const file = path.join(dir, name); fs.writeFileSync(file, ''); return file; };
  const detect = (dir, bin = 'codex', extra = {}) => findAgentCliInstallInFlight(bin, {
    env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, extraBinDirs: [], platform: 'win32', ...extra,
  });

  test('win32: the retired bare launcher is detected (baseline behaviour)', () => {
    const dir = dirFor('in-flight-bare');
    const file = retire(dir, '.codex-ssqAiRu4');
    assert.deepEqual(detect(dir), { dir, name: '.codex-ssqAiRu4', path: file });
  });

  test('win32: a retired .cmd sibling is detected — the reported case', () => {
    const dir = dirFor('in-flight-cmd');
    const file = retire(dir, '.codex.cmd-Ab12Cd34');
    assert.deepEqual(detect(dir), { dir, name: '.codex.cmd-Ab12Cd34', path: file });
  });

  test('win32: a retired .exe sibling is detected, case-insensitively', () => {
    const dir = dirFor('in-flight-exe');
    retire(dir, '.codex.EXE-Zz09Yy87');
    assert.equal(detect(dir)?.path, path.join(dir, '.codex.EXE-Zz09Yy87'));
  });

  test('win32: the PATHEXT seam is honoured (.ps1 is not a candidate)', () => {
    const dir = dirFor('in-flight-ps1');
    retire(dir, '.codex.ps1-Zz09Yy87');
    assert.equal(detect(dir), null);
  });

  test('win32: a sibling that is not npm\'s temp shape is not a match', () => {
    const dir = dirFor('in-flight-other');
    retire(dir, '.codex-copy');      // too short
    retire(dir, '.codex-ssqAiRu');   // 7 chars, not 8
    retire(dir, '.codexx-ssqAiRu4'); // the alternation is exact, never a prefix match
    assert.equal(detect(dir), null);
  });

  test('POSIX is unchanged: only the bare retired name matches', () => {
    const dir = dirFor('in-flight-posix');
    const bare = retire(dir, '.codex-ssqAiRu4');
    assert.deepEqual(detect(dir, 'codex', { platform: 'linux' }), { dir, name: '.codex-ssqAiRu4', path: bare });
    retire(dir, '.codex.cmd-Ab12Cd34');
    assert.deepEqual(detect(dir, 'codex', { platform: 'linux' }), { dir, name: '.codex-ssqAiRu4', path: bare });
  });
});

describe('canAutoUpgrade agrees with resolveUpgrade', () => {
  const denied = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  const ok = () => {};
  const run = async () => ({ ok: false });
  const cases = [
    ['codex', '/u/lib/node_modules/@openai/codex/bin/codex', 'npm-global'],
    ['codex', '/opt/homebrew/Caskroom/codex/1.0.0/codex', 'homebrew-cask'],
    ['codex', '/opt/tools/codex', 'self-update'],
    ['gemini-cli', '/opt/tools/gemini', 'unknown'],
  ];
  for (const [id, real, label] of cases) {
    for (const [mode, accessImpl] of [['writable', ok], ['unwritable', denied]]) {
      test(`${label} ${mode}`, async () => {
        const def = AGENT_DEFINITIONS[id];
        const opts = { accessImpl, existsImpl: () => false, platform: 'linux', arch: 'x64' };
        const upgrade = await resolveUpgrade(def, { available: true, path: real, realpath: real }, '2.0.0', opts, run);
        const expected = label === 'unknown' ? false : !!upgrade.upgradeExec;
        assert.equal(canAutoUpgrade(def, { path: real, realpath: real }, opts), expected);
        assert.equal(expected, label !== 'unknown' && mode === 'writable');
      });
    }
  }
});

// ── the turned-off-agent switch ──────────────────────────────────────────────────────────────────────

// Client half: the New Session agent grid must NOT offer an agent the host turned off. The
// module is shipped as a classic script (it assigns `globalThis.NewSessionAgentGrid`), so requiring it
// here exposes the PURE availability rule the card table keys on — no DOM, no network.
require('../public/js/new-session-agent-grid.js');
const grid = globalThis.NewSessionAgentGrid;
const defFor = (detect) => grid._agentDefs.filter((d) => d.detect === detect)[0];

describe('the new-session grid does not offer a turned-off agent', () => {
  const payload = {
    agents: {
      claude: { available: true, disabled: false, present: true, path: '/usr/local/bin/claude' },
      codex: { available: false, disabled: true, present: true, path: '/usr/local/bin/codex' },
    },
    claude: true,
    codex: false,
  };

  test('a disabled agent is flagged, reported installed, and not offered', () => {
    const availability = grid._agentAvailability(payload, 'codex');
    assert.equal(availability.disabled, true, 'the switch is surfaced to the grid');
    assert.equal(availability.available, false, 'and the agent is not offered');
    assert.equal(availability.path, '/usr/local/bin/codex', 'installed-but-turned-off keeps its path');
    assert.equal(grid._agentDisabledInSettings(defFor('codex'), payload), true);
  });

  test('an enabled agent is offered exactly as before', () => {
    assert.equal(grid._agentDisabledInSettings(defFor('claude'), payload), false);
    assert.equal(grid._agentAvailability(payload, 'claude').available, true);
  });

  test('an older payload with no `disabled` field offers the agent (unknown != off)', () => {
    assert.equal(grid._agentDisabledInSettings(defFor('codex'), { agents: { codex: { available: true } } }), false);
  });
});

// The automation hook, read ONLY through lib/env-flags.js (tools/flag-lint.js).
const envFlags = require('../lib/env-flags');
const prefs = require('../lib/agent-cli-prefs');

describe('CTM_DISABLED_AGENTS: the per-host enable switch automation hook', () => {
  let saved;
  before(() => { saved = process.env.CTM_DISABLED_AGENTS; });
  after(() => {
    if (saved === undefined) delete process.env.CTM_DISABLED_AGENTS;
    else process.env.CTM_DISABLED_AGENTS = saved;
  });

  test('parses a comma list (trimmed, lower-cased, de-duplicated); unset means nothing disabled', () => {
    delete process.env.CTM_DISABLED_AGENTS;
    assert.deepEqual(envFlags.disabledAgentsList(), [], 'absent means nothing is disabled (the ON default)');
    process.env.CTM_DISABLED_AGENTS = ' Codex , gemini ,codex, ';
    assert.deepEqual(envFlags.disabledAgentsList(), ['codex', 'gemini']);
  });

  test('getDisabledAgents unions the persisted file with the env override; [] is the default', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cli-prefs-env-'));
    try {
      const file = path.join(root, 'agent-cli-prefs.json');
      fs.writeFileSync(file, JSON.stringify({ disabled: ['opencode'] }));
      delete process.env.CTM_DISABLED_AGENTS;
      assert.deepEqual(prefs.getDisabledAgents({ file }), ['opencode'], 'the file alone');
      process.env.CTM_DISABLED_AGENTS = 'codex';
      assert.deepEqual(prefs.getDisabledAgents({ file }).sort(), ['codex', 'opencode'], 'file ∪ env');
      assert.equal(prefs.isAgentDisabled('CODEX', { file }), true, 'case-insensitive');
      assert.equal(prefs.isAgentDisabled('claude', { file }), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('setAgentEnabled round-trips through the file (async write seam)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cli-prefs-set-'));
    try {
      const file = path.join(root, 'agent-cli-prefs.json');
      delete process.env.CTM_DISABLED_AGENTS;
      assert.deepEqual(await prefs.setAgentEnabled('codex', false, { file }), ['codex']);
      assert.equal(prefs.isAgentDisabled('codex', { file }), true);
      assert.deepEqual(await prefs.setAgentEnabled('gemini', false, { file }), ['codex', 'gemini']);
      assert.deepEqual(await prefs.setAgentEnabled('codex', true, { file }), ['gemini']);
      assert.equal(prefs.isAgentDisabled('codex', { file }), false);
      // The write is temp-then-rename in the same directory: no stray temp file survives it.
      assert.deepEqual(fs.readdirSync(root), ['agent-cli-prefs.json']);
      // An absent agent on enable is a no-op that does not rewrite the file.
      const before = fs.readFileSync(file, 'utf8');
      assert.deepEqual(await prefs.setAgentEnabled('codex', true, { file }), ['gemini']);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('setAgentEnabled REJECTS when the preference could not be persisted', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cli-prefs-fail-'));
    try {
      // A regular FILE where the directory has to be: mkdir fails, so the switch is not persisted.
      const blocker = path.join(root, 'blocker');
      fs.writeFileSync(blocker, 'not a directory\n');
      await assert.rejects(
        prefs.setAgentEnabled('codex', false, { file: path.join(blocker, 'nested', 'agent-cli-prefs.json') }),
        /ENOTDIR|EEXIST|ENOENT/,
        'a write that did not land must reach the caller as a failure, never as a silent success');
      assert.equal(prefs.isAgentDisabled('codex', { file: path.join(blocker, 'nested', 'agent-cli-prefs.json') }), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
