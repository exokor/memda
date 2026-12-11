'use strict';

// tests/oss-routed-only.test.js — the `--routed-only` agent-auth switch of tools/dev.sh and
// tools/oss-instance.sh: a routed-only instance is never signed in and nothing is copied into it.
//
// With the switch: dev.sh skips the --sandbox-home claude login preflight and the keychain link and
// seeds NOTHING from the real home (no Codex auth.json, no plugin config); oss-instance.sh copies or
// links nothing into the sandbox home and passes the switch on. Each prints one line saying so.
// Without it: the files the launcher has always seeded are still seeded, byte for byte.
//
// NOTHING REAL IS STARTED. The REAL dev.sh is copied into a temp tree beside stubs for every helper it
// calls through "$ROOT/..." (found by reading the script, so the test follows the exported layout too)
// and for the server entry, which records its environment and exits 0. lsof/pkill are stubbed through
// PATH (no port is probed or signalled) and so is `find` for /tmp (the launcher's stale-dir sweep
// never touches the real /tmp). HOME is a fixture home with invented credential files.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root.js');

const DEV_SH = binScript('dev.sh', __dirname);
const OSS_SH = binScript('oss-instance.sh', __dirname);
const DEV_PORT = 7310; // non-primary; lsof is stubbed, so nothing is probed
const OSS_PORT = 7320;
const ROUTED_LINE = /agent auth: routed-only; provider login preflight skipped; credential seeding skipped/g;

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(file, body, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Invented credential and identity files: every byte is fixture data.
const FAKE_HOME_FILES = {
  '.codex/auth.json': '{"fixture":"codex login stand-in A"}\n',
  '.claude/.credentials.json': '{"fixture":"claude login stand-in B"}\n',
  '.claude.json': '{"fixture":"claude account stand-in C"}\n',
  '.gitconfig': '[user]\n\tname = Fixture Person\n\temail = fixture@example.invalid\n',
  '.memda/config.json': '{"plugins":[],"fixture":"plugin config stand-in D"}\n',
};

function makeFakeHome(root) {
  const home = path.join(root, 'real-home');
  for (const [rel, body] of Object.entries(FAKE_HOME_FILES)) writeFile(path.join(home, rel), body, 0o600);
  fs.mkdirSync(path.join(home, 'Library', 'Keychains'), { recursive: true });
  return home;
}

// "$ROOT/<rel>" paths the script references, plus the server entry it runs after `cd "$ROOT"`.
function helperPaths(scriptText) {
  const rels = new Set();
  for (const match of scriptText.matchAll(/\$ROOT\/([A-Za-z0-9_./-]+\.(?:js|sh))/g)) rels.add(match[1]);
  const entry = scriptText.match(/"\$NODE_BIN" ([A-Za-z0-9_./-]*ctm-service-entry\.js) &/);
  assert.ok(entry, 'dev.sh must still launch the server entry as `"$NODE_BIN" <path>ctm-service-entry.js &`');
  rels.add(entry[1]);
  return [...rels];
}

function makeDevFixture() {
  const root = tempDir('agent-auth-dev-');
  const tree = path.join(root, 'tree');
  const binDir = path.join(tree, path.basename(path.dirname(DEV_SH)));
  const record = path.join(root, 'record');
  fs.mkdirSync(record, { recursive: true });
  const text = fs.readFileSync(DEV_SH, 'utf8');
  writeFile(path.join(binDir, 'dev.sh'), text, 0o755);
  for (const rel of helperPaths(text)) {
    const file = path.join(tree, rel);
    const base = path.basename(rel);
    if (base === 'node-bin.sh') {
      writeFile(file, `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`, 0o755);
    } else if (base === 'sandbox-cli.js') {
 // The login preflight: records that it ran and answers "logged in" (exit 0).
      writeFile(file, `require('fs').writeFileSync(${JSON.stringify(path.join(record, 'preflight-ran'))}, process.argv.slice(2).join(' '));\n`);
    } else if (base === 'codex-sandbox-home.js') {
      writeFile(file, 'module.exports = { assessCodexSandboxHome: () => ({ usable: true, message: "" }) };\n');
    } else if (base === 'ctm-service-entry.js') {
      writeFile(file, [
        "const fs = require('fs');",
        `fs.writeFileSync(${JSON.stringify(path.join(record, 'entry-env.json'))}, JSON.stringify({ HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME }));`,
        '',
      ].join('\n'));
    } else {
      writeFile(file, base.endsWith('.sh') ? '#!/bin/bash\nexit 0\n' : '// fixture stub\n', 0o755);
    }
  }
  const stubDir = path.join(root, 'stub');
  writeFile(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n', 0o755);
  writeFile(path.join(stubDir, 'pkill'), '#!/bin/bash\nexit 1\n', 0o755);
  const realFind = spawnSync('bash', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
  writeFile(path.join(stubDir, 'find'), `#!/bin/bash\n[[ "$1" == /tmp ]] && exit 0\nexec ${realFind} "$@"\n`, 0o755);
  const home = makeFakeHome(root);
  return { root, tree, binDir, record, stubDir, home, dataDir: path.join(root, 'data'), sandbox: path.join(root, 'sandbox-home') };
}

function runDev(fixture, extraArgs) {
  return spawnSync('bash', [path.join(fixture.binDir, 'dev.sh'), '--reuse', '--sandbox-home', fixture.sandbox, ...extraArgs], {
    encoding: 'utf8',
    timeout: 60000,
    cwd: fixture.root,
    env: {
      HOME: fixture.home,
      USER: 'fixture',
      PATH: `${fixture.stubDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: fixture.root,
      MEMDA_DEV_DIR: fixture.dataDir,
      DEV_CTM_PORT: String(DEV_PORT),
    },
  });
}

// Every entry under `dir`: relative path, kind, mode, and content hash or link target.
function manifest(dir) {
  const rows = [];
  (function walk(current) {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) rows.push(`l ${rel} -> ${fs.readlinkSync(full)}`);
      else if (st.isDirectory()) { rows.push(`d ${rel}`); walk(full); } else rows.push(`f ${rel} ${(st.mode & 0o777).toString(8)} ${sha(fs.readFileSync(full))}`);
    }
  }(dir));
  return rows;
}

function homeHashes() {
  return new Map(Object.entries(FAKE_HOME_FILES).map(([rel, body]) => [sha(Buffer.from(body)), rel]));
}

// Files under the instance dirs whose bytes equal a real-home credential/identity file, and links into the home.
function copiedFromHome(fixture, dirs) {
  const hashes = homeHashes();
  const hits = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const row of manifest(dir)) {
      if (row.startsWith('f ')) {
        const hash = row.split(' ').pop();
        if (hashes.has(hash)) hits.push(`${path.relative(fixture.root, dir)}/${row.split(' ')[1]} == ~/${hashes.get(hash)}`);
      } else if (row.startsWith('l ')) {
        const target = row.split(' -> ')[1];
        if (path.resolve(dir, target).startsWith(fixture.home)) hits.push(`${row} (link into the real home)`);
      }
    }
  }
  return hits;
}

describe('dev.sh --routed-only', () => {
  it('skips the login preflight and the keychain link and copies nothing from ~/.codex, ~/.claude or ~/.memda', () => {
    const fixture = makeDevFixture();
    const run = runDev(fixture, ['--routed-only']);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal((run.stdout.match(ROUTED_LINE) || []).length, 1, 'exactly one routed-only line');
    assert.match(run.stdout, /Sandbox home ready: .*routed-only: no claude login checked or expected/);
    assert.equal(fs.existsSync(path.join(fixture.record, 'preflight-ran')), false, 'the login preflight must not run');
    assert.deepEqual(copiedFromHome(fixture, [fixture.dataDir, fixture.sandbox]), []);
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'codex', 'auth.json')), false);
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'plugin-home', 'config.json')), false);
    assert.equal(fs.existsSync(path.join(fixture.sandbox, 'Library')), false, 'no keychain link');
    const entryEnv = JSON.parse(fs.readFileSync(path.join(fixture.record, 'entry-env.json'), 'utf8'));
    assert.equal(entryEnv.HOME, fixture.sandbox);
    assert.equal(entryEnv.CODEX_HOME, path.join(fixture.dataDir, 'codex'));
  });

  it('without the switch seeds exactly what it always has, byte for byte', () => {
    const fixture = makeDevFixture();
    const run = runDev(fixture, []);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.doesNotMatch(run.stdout + run.stderr, /routed-only/);
    assert.match(run.stdout, /Sandbox home ready: HOME=.* \(claude is logged in there\)/);
    assert.match(fs.readFileSync(path.join(fixture.record, 'preflight-ran'), 'utf8'), /--require-claude-auth/);
    const seeded = (rel) => fs.readFileSync(path.join(fixture.dataDir, rel), 'utf8');
    assert.equal(seeded('codex/auth.json'), FAKE_HOME_FILES['.codex/auth.json']);
    assert.equal(seeded('plugin-home/config.json'), FAKE_HOME_FILES['.memda/config.json']);
    assert.equal(fs.readlinkSync(path.join(fixture.sandbox, 'Library', 'Keychains')), path.join(fixture.home, 'Library', 'Keychains'));
 // The sandbox home is exactly what the launcher has always written there (modes follow the umask).
    const sandboxRows = manifest(fixture.sandbox).map((row) => row.replace(/ [0-7]{3} [0-9a-f]{64}$/, ''));
    assert.deepEqual(sandboxRows.filter((row) => !row.includes('backups')).sort(), [
      'd .claude',
      'd Library',
      'f .claude.json',
      'f .claude/settings.json',
      `l Library/Keychains -> ${path.join(fixture.home, 'Library', 'Keychains')}`,
    ]);
    assert.equal(fs.readFileSync(path.join(fixture.sandbox, '.claude', 'settings.json'), 'utf8'), '{"tui":"fullscreen"}\n');
  });
});

// ---------------------------------------------------------------------------------------------
// oss-instance.sh: the wrapper. Its dev.sh is a stub that records argv; REAL_HOME comes from the
// passwd database, so the "default" case only checks what the wrapper hands dev.sh.
// ---------------------------------------------------------------------------------------------

function makeOssFixture() {
  const root = tempDir('agent-auth-oss-');
  const binDir = path.join(root, path.basename(path.dirname(OSS_SH)));
  const stubDir = path.join(binDir, 'stub');
  const recordFile = path.join(root, 'dev-argv.txt');
  writeFile(path.join(binDir, path.basename(OSS_SH)), fs.readFileSync(OSS_SH, 'utf8'), 0o755);
  writeFile(path.join(binDir, 'dev.sh'), [
    '#!/bin/bash',
    `printf '%s\\n' "$*" > ${JSON.stringify(recordFile)}.tmp`,
    `mv ${JSON.stringify(recordFile)}.tmp ${JSON.stringify(recordFile)}`,
    'sleep 2',
    '',
  ].join('\n'), 0o755);
  writeFile(path.join(binDir, 'node-bin.sh'), `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`, 0o755);
  writeFile(path.join(stubDir, 'curl'), [
    '#!/bin/bash',
    `i=0; while [ ! -f ${JSON.stringify(recordFile)} ] && [ "$i" -lt 200 ]; do i=$((i + 1)); sleep 0.05; done`,
    'echo 200',
    '',
  ].join('\n'), 0o755);
  writeFile(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n', 0o755);
  return { root, binDir, stubDir, recordFile, ossDir: path.join(root, 'oss') };
}

function runOss(fixture, args, extraEnv = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return spawnSync('bash', [path.join(fixture.binDir, path.basename(OSS_SH)), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...env, PATH: `${fixture.stubDir}:${process.env.PATH}`, OSS_DIR: fixture.ossDir, OSS_CTM_PORT: String(OSS_PORT), ...extraEnv },
  });
}

describe('oss-instance.sh start --routed-only', () => {
  it('passes --routed-only to dev.sh, prints the line once and puts nothing from the real home in the sandbox home', () => {
    const fixture = makeOssFixture();
    const run = runOss(fixture, ['start', '--routed-only'], { OSS_SANDBOX_LINK_DIRS: '' });
    try {
      assert.equal(run.status, 0, run.stderr);
      assert.equal((run.stdout.match(ROUTED_LINE) || []).length, 1);
      assert.match(fs.readFileSync(fixture.recordFile, 'utf8'), /--reuse --sandbox-home \S+ --routed-only/);
      assert.deepEqual(fs.readdirSync(path.join(fixture.ossDir, 'home')), [], 'the sandbox home stays empty (no .gitconfig, no links)');
    } finally {
      runOss(fixture, ['stop']);
    }
  });

  it('refuses OSS_SANDBOX_LINK_DIRS under --routed-only before starting anything', () => {
    const fixture = makeOssFixture();
    const run = runOss(fixture, ['start', '--routed-only'], { OSS_SANDBOX_LINK_DIRS: 'fixture-dir' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /--routed-only refuses OSS_SANDBOX_LINK_DIRS/);
    assert.equal(fs.existsSync(fixture.recordFile), false);
  });

  it('without the switch hands dev.sh the same argv as before and prints no routed-only line', () => {
    const fixture = makeOssFixture();
    const run = runOss(fixture, ['start'], { OSS_SANDBOX_LINK_DIRS: '' });
    try {
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stdout + run.stderr, /routed-only/);
      assert.equal(fs.readFileSync(fixture.recordFile, 'utf8').trim(), `--reuse --sandbox-home ${path.join(fixture.ossDir, 'home')}`);
    } finally {
      runOss(fixture, ['stop']);
    }
  });
});
