'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const L = require('../lib/layout');
const { LEGACY, CURRENT } = require('../lib/brand');
const { install, update, uninstall, requireInstall } = require('../lib/lifecycle');
const { main } = require('../bin/create-memda');
const {
  fakeDeps, tmpDir, TEST_TAG, TEST_COMMIT, sha256Hex, tarGz, releaseEntries, treeDigest, oneShotFs, routeGet,
} = require('./helpers');

// The source layout this installer installs FROM: the published tree keeps its agent package under
// `packages/agent/`, which is where packages/installer/lib/lifecycle.js carries the MCP endpoint file over
// from. Spelled as path SEGMENTS, so the export's own pass never has to map a whole literal -- and no
// single segment is a layout name there.
const SOURCE_AGENT_DIR = path.join('packages', 'agent');
const ENDPOINT_REL = path.join(SOURCE_AGENT_DIR, '.mcp-endpoint.json');

function setup(t, flags = {}, depOverrides = {}) {
  const base = tmpDir(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst'), ...flags }, env: {}, home, cwd: base });
  const f = fakeDeps({ statfsOk: true, ...depOverrides });
  f.deps.env = { MEMDA_REPO_URL: 'https://github.com/example/memda' };
  return { base, home, layout, ...f };
}
// The release this installer targets. The tools tree ships an UNBAKED identity, so every network
// install/update spells one out (an explicit identity must be complete).
const withRepo = { repo: 'https://github.com/example/memda', ref: TEST_TAG, commit: TEST_COMMIT };

// A tarball install: no git, and an injected single-hop GET serving the fixture release archive.
async function tarballInstall(t, { entries, tag = TEST_TAG } = {}) {
  const s = setup(t);
  const body = tarGz(entries || releaseEntries(tag));
  const url = `https://github.com/example/memda/archive/${tag}.tar.gz`;
  const run = s.deps.run;
  s.deps.run = (cmd, args) => { s.calls.run.push([cmd, ...args]); return cmd === 'git' ? { status: 127, stdout: '' } : run(cmd, args); };
  s.deps.get = routeGet({ [url]: { statusCode: 200, headers: {}, body } });
  const flags = { ...withRepo, ref: tag, sha256: sha256Hex(body) };
  await install(s.deps, { layout: s.layout, flags, repoUrl: withRepo.repo });
  assert.equal(L.readMarker(s.layout).method, 'tarball');
  return { s, flags, body };
}

// A git install with a file the fake clone never produces, so "the old tree is still there" is
// observable after a failed update.
async function gitInstall(t) {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  const markerText = fs.readFileSync(s.layout.marker, 'utf8');
  fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old tree\n');
  return { s, before: treeDigest(s.layout.source), markerText };
}

// The activation rollback matrix: one injected failure per step, after which the old tree,
// its node_modules and the marker must be exactly what they were.
async function expectRollback(t, label, predicate) {
  const { s, before, markerText } = await gitInstall(t);
  s.deps.fs = oneShotFs(predicate);
  await assert.rejects(update(s.deps, { layout: s.layout, flags: { ...withRepo } }), /injected/, label);
  assert.ok(s.deps.fs.__fired(), `${label}: the injected failure actually fired`);
  assert.equal(treeDigest(s.layout.source), before, `${label}: source and node_modules are byte-identical`);
  assert.equal(fs.readFileSync(s.layout.marker, 'utf8'), markerText, `${label}: marker byte-identical`);
  assert.equal(fs.existsSync(`${s.layout.source}.old`), false, `${label}: no .old left behind`);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false, `${label}: no .new left behind`);
  assert.equal(requireInstall(s.layout).status, 'installed', `${label}: the marker still reads installed`);
  assert.ok(fs.existsSync(path.join(s.layout.source, 'OLD.txt')), `${label}: the old tree is still in place`);
  // ...and the CLI status command still works on that install.
  s.calls.logs.length = 0;
  assert.equal(await main(['status', '--dir', s.layout.root], s.deps), 1, `${label}: status reports "stopped"`);
  assert.match(s.calls.logs.join('\n'), /^stopped /, `${label}: status printed`);
  return s;
}

test('install clones, runs npm ci once at the source root, and writes the marker', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  const clone = s.calls.runLive.find((c) => c[0] === 'git' && c[1] === 'clone');
  assert.ok(clone, 'git clone ran');
  assert.deepEqual(clone.slice(2), ['--branch', TEST_TAG, '--depth', '1', withRepo.repo, s.layout.source]);
  assert.deepEqual(s.calls.runLive.filter((c) => c[0] === 'npm'), [['npm', 'ci', '--no-audit', '--no-fund']]);
  const marker = L.readMarker(s.layout);
  assert.equal(marker.status, 'installed');
  assert.equal(marker.method, 'git');
  assert.equal(marker.ref, TEST_TAG);
  assert.equal(marker.commit, TEST_COMMIT);
  assert.equal(marker.port, 3456);
  assert.equal(marker.dataDir, path.join(s.layout.root, 'data'));
  // The Node that ran npm ci (and so built the native modules) is recorded, and npm ran with it first on PATH.
  assert.equal(marker.nodePath, s.deps.execPath);
  assert.equal(marker.nodeAbi, s.deps.nodeAbi);
});

test('install refuses an unbaked installer with no explicit identity, before anything is created', async (t) => {
  const s = setup(t);
  await assert.rejects(
    install(s.deps, { layout: s.layout, flags: { repo: withRepo.repo }, repoUrl: withRepo.repo }),
    /carries no release identity/,
  );
  assert.equal(fs.existsSync(s.layout.root), false);
  await assert.rejects(
    install(s.deps, { layout: s.layout, flags: { ref: TEST_TAG, repo: withRepo.repo }, repoUrl: withRepo.repo }),
    /must be complete/,
  );
  assert.equal(fs.existsSync(s.layout.root), false);
  assert.deepEqual(s.calls.runLive, []);
  assert.deepEqual(s.calls.run, []);
});

test('install refuses an existing non-empty directory that is not ours, and leaves it untouched', async (t) => {
  const s = setup(t);
  fs.mkdirSync(s.layout.root);
  fs.writeFileSync(path.join(s.layout.root, 'precious.txt'), 'keep');
  await assert.rejects(install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo }), /not empty and was not created by this installer/);
  assert.deepEqual(fs.readdirSync(s.layout.root), ['precious.txt']);
  assert.equal(s.calls.runLive.length, 0);
});

test('install refuses an existing install, and the previous installer\'s home', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  await assert.rejects(install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo }), /already holds an install/);
  // LEGACY.homeDirName is held out of the export's rename (brand.js keep block), so this names the
  // previous installer's home in both trees; a literal here would become the current home in the export.
  // In tools the two brands share one home (which makes it the default install root), so there is no
  // separate previous-installer home to refuse there; the guard is only observable in the export.
  if (LEGACY.homeDirName !== CURRENT.homeDirName) {
    const legacy = L.resolveLayout({ flags: { dir: path.join(s.home, LEGACY.homeDirName) }, env: {}, home: s.home, cwd: s.base });
    await assert.rejects(install(s.deps, { layout: legacy, flags: {}, repoUrl: 'x' }), /previous installer/);
  } else {
    assert.equal(L.resolveLayout({ flags: {}, env: {}, home: s.home, cwd: s.base }).root, path.join(s.home, CURRENT.homeDirName));
  }
});

test('a failed install removes what it created and nothing else', async (t) => {
  const s = setup(t, {}, {});
  const live = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' ? { status: 1 } : live(cmd, args, opts));
  await assert.rejects(install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo }), /npm ci failed/);
  assert.equal(fs.existsSync(s.layout.root), false, 'root created by this run is gone');

  fs.mkdirSync(s.layout.root);
  await assert.rejects(install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo }), /npm ci failed/);
  assert.deepEqual(fs.readdirSync(s.layout.root), [], 'a pre-existing empty root is kept, emptied');
});

test('failed environment checks install nothing', async (t) => {
  const s = setup(t, {}, { nodeVersion: 'v20.0.0' });
  await assert.rejects(install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo }), /environment checks failed/);
  assert.equal(fs.existsSync(s.layout.root), false);
});

test('uninstall removes source/logs/run/marker but keeps data by default', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.mkdirSync(s.layout.dataDir, { recursive: true });
  fs.writeFileSync(path.join(s.layout.dataDir, 'brain.db'), 'data');
  fs.mkdirSync(s.layout.logsDir, { recursive: true });
  const outside = path.join(s.base, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  const r = await uninstall(s.deps, { layout: s.layout, flags: { yes: true } });
  assert.equal(r.removed, true);
  assert.equal(r.dataKept, true);
  assert.deepEqual(fs.readdirSync(s.layout.root), ['data']);
  assert.equal(fs.readFileSync(path.join(s.layout.dataDir, 'brain.db'), 'utf8'), 'data');
  assert.ok(fs.existsSync(outside));
});

test('uninstall removes the install own gws routing (bin/ and gws/ under the root) even with a custom data dir', async (t) => {
  const s = setup(t);
  const custom = path.join(path.dirname(s.layout.root), 'custom-data');
  const layout = { ...s.layout, dataDir: custom };
  await install(s.deps, { layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.mkdirSync(custom, { recursive: true });
  const binDir = path.join(layout.root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gws'), '#!/usr/bin/env python3\n"""Generic gws account router (installed by Memda)"""\n');
  fs.writeFileSync(path.join(binDir, 'gws.state-dir'), `${path.join(layout.root, 'gws')}\n`);
  fs.mkdirSync(path.join(layout.root, 'gws'));
  fs.writeFileSync(path.join(layout.root, 'gws', 'gws-account-map.json'), '{}');
  // A same-named bin dir beside the custom data dir is not ours and must survive.
  const sibling = path.join(path.dirname(custom), 'bin');
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'gws'), '"""Generic gws account router"""');
  await uninstall(s.deps, { layout, flags: { yes: true } });
  assert.equal(fs.existsSync(binDir), false);
  assert.equal(fs.existsSync(path.join(layout.root, 'gws')), false);
  assert.ok(fs.existsSync(path.join(sibling, 'gws')));
  assert.ok(fs.existsSync(custom));
});

test('uninstall leaves a bin/gws that is not the Memda wrapper alone', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.mkdirSync(s.layout.dataDir, { recursive: true });
  const binDir = path.join(s.layout.root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gws'), '#!/bin/sh\necho user script\n');
  await uninstall(s.deps, { layout: s.layout, flags: { yes: true } });
  assert.equal(fs.readFileSync(path.join(binDir, 'gws'), 'utf8'), '#!/bin/sh\necho user script\n');
});

test('uninstall --purge-data deletes data, and asks twice without --yes', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.mkdirSync(s.layout.dataDir, { recursive: true });
  const questions = [];
  s.deps.confirm = async (q) => { questions.push(q); return true; };
  const r = await uninstall(s.deps, { layout: s.layout, flags: { purgeData: true } });
  assert.equal(questions.length, 2);
  assert.equal(r.dataKept, false);
  assert.equal(fs.existsSync(s.layout.root), false);
});

test('uninstall does nothing when the user declines', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  s.deps.confirm = async () => false;
  const r = await uninstall(s.deps, { layout: s.layout, flags: {} });
  assert.equal(r.removed, false);
  assert.ok(fs.existsSync(s.layout.source));
  assert.ok(fs.existsSync(s.layout.marker));
});

test('uninstall refuses a directory without our marker, and a running install', async (t) => {
  const s = setup(t);
  fs.mkdirSync(s.layout.root);
  fs.writeFileSync(path.join(s.layout.root, 'x'), '1');
  await assert.rejects(uninstall(s.deps, { layout: s.layout, flags: { yes: true } }), /no install found/);
  assert.ok(fs.existsSync(path.join(s.layout.root, 'x')));

  fs.rmSync(s.layout.root, { recursive: true });
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.mkdirSync(s.layout.runDir, { recursive: true });
  fs.writeFileSync(s.layout.pidFile, JSON.stringify({ pid: 4242, port: 3456 }));
  s.alive.add(4242);
  await assert.rejects(uninstall(s.deps, { layout: s.layout, flags: { yes: true } }), /stop the service first/);
  assert.ok(fs.existsSync(s.layout.source));
});

test('update on a git install stages a fresh clone of the tag, then swaps it in', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old\n');
  s.calls.runLive.length = 0;
  await update(s.deps, { layout: s.layout, flags: { ...withRepo } });
  assert.deepEqual(s.calls.runLive.map((c) => c.slice(0, 6).join(' ')), [
    `git clone --branch ${TEST_TAG} --depth 1`,
    'npm ci --no-audit --no-fund',
  ]);
  assert.ok(s.calls.runLive[0].includes(`${s.layout.source}.new`), 'cloned into <source>.new, not the live tree');
  assert.equal(fs.existsSync(path.join(s.layout.source, 'OLD.txt')), false, 'the new tree replaced the old one');
  assert.equal(fs.existsSync(`${s.layout.source}.old`), false);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
  assert.equal(L.readMarker(s.layout).ref, TEST_TAG);
  assert.equal(L.readMarker(s.layout).commit, TEST_COMMIT);

  // An update under another Node rebuilds node_modules with it, so the marker records that Node.
  s.deps.execPath = '/opt/node-next/bin/node';
  s.deps.nodeAbi = '147';
  await update(s.deps, { layout: s.layout, flags: { ...withRepo } });
  assert.equal(L.readMarker(s.layout).nodePath, '/opt/node-next/bin/node');
  assert.equal(L.readMarker(s.layout).nodeAbi, '147');

  // A tree with local changes is still refused, before anything is staged.
  const base = s.deps.run;
  s.deps.run = (c, a) => (c === 'git' && a.includes('status') ? { status: 0, stdout: ' M file\n' } : base(c, a));
  await assert.rejects(update(s.deps, { layout: s.layout, flags: { ...withRepo } }), /local changes/);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
});

test('update refuses an unbaked identity and an incomplete explicit one, leaving the install alone', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  const before = treeDigest(s.layout.source);
  const markerText = fs.readFileSync(s.layout.marker, 'utf8');
  await assert.rejects(update(s.deps, { layout: s.layout, flags: {} }), /carries no release identity/);
  await assert.rejects(update(s.deps, { layout: s.layout, flags: { ref: TEST_TAG } }), /must be complete/);
  assert.equal(treeDigest(s.layout.source), before);
  assert.equal(fs.readFileSync(s.layout.marker, 'utf8'), markerText);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
});

test('a staged failure deletes .new and leaves the old source, node_modules and marker byte-identical', async (t) => {
  for (const [label, breakIt] of [
    ['after the revision change (npm ci fails)', (s) => {
      const live = s.deps.runLive;
      s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' ? { status: 1 } : live(cmd, args, opts));
    }],
    ['after npm ci (the .env carry-over fails)', (s) => { s.deps.fs = oneShotFs((method) => method === 'copyFileSync'); }],
  ]) {
    const s = setup(t);
    await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
    fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old\n');
    writeEnv(s.layout);
    const before = treeDigest(s.layout.source);
    const markerText = fs.readFileSync(s.layout.marker, 'utf8');
    breakIt(s);
    await assert.rejects(update(s.deps, { layout: s.layout, flags: { ...withRepo } }), /failed|injected/, label);
    assert.equal(treeDigest(s.layout.source), before, `${label}: the old tree is untouched`);
    assert.equal(fs.readFileSync(s.layout.marker, 'utf8'), markerText, `${label}: the marker is untouched`);
    assert.equal(fs.existsSync(`${s.layout.source}.new`), false, `${label}: .new was deleted`);
    assert.equal(fs.existsSync(`${s.layout.source}.old`), false, `${label}: no .old was ever made`);
    assert.equal(requireInstall(s.layout).status, 'installed', label);
  }
});

test('activation rollback: an injected failure at each step leaves the old install working', async (t) => {
  const endsWith = (value, suffix) => String(value).endsWith(suffix);
  // (i) source -> .old
  await expectRollback(t, 'rename source -> .old fails',
    (method, args) => method === 'renameSync' && path.basename(String(args[0])) === 'source' && endsWith(args[1], '.old'));
  // (ii) .new -> source
  await expectRollback(t, 'rename .new -> source fails',
    (method, args) => method === 'renameSync' && endsWith(args[0], '.new') && path.basename(String(args[1])) === 'source');
  // (iii) the marker temp-file write
  await expectRollback(t, 'the marker temp write fails',
    (method, args) => method === 'writeFileSync' && /\.create-memda\.json\.\d+\.tmp$/.test(String(args[0])));
  // (iv) the marker rename (temp file -> marker)
  await expectRollback(t, 'the marker rename fails',
    (method, args) => method === 'renameSync' && /\.create-memda\.json\.\d+\.tmp$/.test(String(args[0])) && path.basename(String(args[1])) === L.MARKER_NAME);
});

test('a failure deleting .old after the marker write only warns: the new install works', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old\n');
  const old = `${s.layout.source}.old`;
  const warnings = [];
  s.deps.warn = (line) => warnings.push(String(line));
  // The FIRST rmSync(<source>.old) clears a stale copy before the swap; the one that must fail here
  // is the deletion after the marker write.
  let seen = 0;
  s.deps.fs = oneShotFs((method, args) => {
    if (method !== 'rmSync' || args[0] !== old) return false;
    seen += 1;
    return seen === 2;
  });
  await update(s.deps, { layout: s.layout, flags: { ...withRepo } });
  assert.ok(s.deps.fs.__fired(), 'the .old deletion was injected');
  assert.ok(fs.existsSync(old), '.old is still there (the deletion failed)');
  assert.equal(fs.existsSync(path.join(s.layout.source, 'OLD.txt')), false, 'the NEW tree is in place');
  assert.equal(L.readMarker(s.layout).ref, TEST_TAG);
  assert.equal(requireInstall(s.layout).status, 'installed');
  assert.ok(warnings.some((line) => /could not remove the previous source/.test(line)), 'a warning was emitted');
});

test('update refuses when nothing is installed', async (t) => {
  const s = setup(t);
  await assert.rejects(update(s.deps, { layout: s.layout, flags: {} }), /no install found/);
});

// --- update keeps <source>/.env (the setup page writes user settings there) ---

const ENV_TEXT = 'ANTHROPIC_API_KEY=placeholder\nCTM_TELEMETRY=0\n';

function writeEnv(layout) {
  const p = path.join(layout.source, '.env');
  fs.writeFileSync(p, ENV_TEXT, { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return p;
}

// `--source` now copies only git-TRACKED files and REFUSES a checkout git cannot enumerate, so a
// fixture checkout has to be a real repository. A synthetic author (`-c user.*`) keeps the commit
// independent of the host's git identity. Returns a runner bound to the checkout.
function initCheckout(checkout) {
  const author = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  const git = (...a) => childProcess.execFileSync('git', ['-C', checkout, ...author, ...a], { stdio: 'pipe' });
  git('init', '-q');
  return git;
}

// The fake `run` answers every unhandled git command with status 1, which the fail-closed `--source`
// reads as "cannot enumerate". Route the fixture checkout's `git ls-files` to the real binary so the
// tracked set is real; every other command keeps the fake's recorded behaviour.
function withRealGit(run, checkout) {
  return (cmd, args) => {
    if (cmd === 'git' && args.includes('ls-files')) {
      const r = childProcess.spawnSync('git', ['-C', checkout, 'ls-files', '-z', '--cached'], { encoding: 'utf8' });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    return run(cmd, args);
  };
}

async function localInstall(t) {
  const s = setup(t);
  const checkout = path.join(s.base, 'checkout');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'package.json'), '{"engines":{"node":">=24.22.0"}}');
  const git = initCheckout(checkout);
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  s.deps.run = withRealGit(s.deps.run, checkout);
  await install(s.deps, { layout: s.layout, flags: { source: checkout }, repoUrl: '' });
  assert.equal(L.readMarker(s.layout).method, 'local');
  return { s, checkout, git };
}

test('update keeps source/.env (mode included) for a local install', async (t) => {
  const { s, checkout, git } = await localInstall(t);
  writeEnv(s.layout);
  fs.writeFileSync(path.join(checkout, 'NEW.txt'), 'v2');
  git('add', 'NEW.txt');
  git('commit', '-q', '-m', 'v2');
  await update(s.deps, { layout: s.layout, flags: {} });
  const kept = path.join(s.layout.source, '.env');
  assert.equal(fs.readFileSync(kept, 'utf8'), ENV_TEXT);
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(path.join(s.layout.source, 'NEW.txt')), 'the new source was swapped in');
  assert.equal(fs.existsSync(`${s.layout.source}.old`), false);
});

test(`update carries ${ENDPOINT_REL} over like .env`, async (t) => {
  const { s } = await localInstall(t);
  const ep = path.join(s.layout.source, ENDPOINT_REL);
  fs.mkdirSync(path.dirname(ep), { recursive: true });
  fs.writeFileSync(ep, '{"port":7701}\n');
  await update(s.deps, { layout: s.layout, flags: {} });
  assert.equal(fs.readFileSync(ep, 'utf8'), '{"port":7701}\n');
});

test('a tarball install and update verify the archive and keep source/.env', async (t) => {
  const { s, flags } = await tarballInstall(t);
  assert.equal(fs.readFileSync(path.join(s.layout.source, 'package.json'), 'utf8'), '{"name":"memda","engines":{"node":">=24.22.0"}}\n');
  assert.equal(L.readMarker(s.layout).tarballSha256, flags.sha256);
  writeEnv(s.layout);
  fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old\n');
  await update(s.deps, { layout: s.layout, flags });
  assert.equal(fs.readFileSync(path.join(s.layout.source, '.env'), 'utf8'), ENV_TEXT);
  assert.equal(fs.statSync(path.join(s.layout.source, '.env')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(s.layout.source, 'OLD.txt')), false, 'the new tree was swapped in');
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
  assert.equal(fs.existsSync(`${s.layout.source}.old`), false);
});

test('a failed tarball update (npm ci) leaves the old source, node_modules and marker byte-identical', async (t) => {
  const { s, flags } = await tarballInstall(t);
  writeEnv(s.layout);
  fs.writeFileSync(path.join(s.layout.source, 'OLD.txt'), 'old\n');
  const before = treeDigest(s.layout.source);
  const markerText = fs.readFileSync(s.layout.marker, 'utf8');
  const live = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' ? { status: 1 } : live(cmd, args, opts));
  await assert.rejects(update(s.deps, { layout: s.layout, flags }), /npm ci failed/);
  assert.equal(treeDigest(s.layout.source), before, 'the old source and its node_modules are untouched');
  assert.equal(fs.readFileSync(s.layout.marker, 'utf8'), markerText, 'the old marker is untouched');
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false, '.new was deleted');
  assert.equal(requireInstall(s.layout).status, 'installed');
  s.calls.logs.length = 0;
  assert.equal(await main(['status', '--dir', s.layout.root], s.deps), 1, 'status still reports "stopped"');
});

test('a tarball update refuses a digest that does not match, leaving the install alone', async (t) => {
  const { s, flags } = await tarballInstall(t);
  writeEnv(s.layout);
  const before = treeDigest(s.layout.source);
  const markerText = fs.readFileSync(s.layout.marker, 'utf8');
  await assert.rejects(update(s.deps, { layout: s.layout, flags: { ...flags, sha256: 'f'.repeat(64) } }), /has sha256 .* not the expected/);
  assert.equal(treeDigest(s.layout.source), before);
  assert.equal(fs.readFileSync(s.layout.marker, 'utf8'), markerText);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
});

test('update does not follow a .env symlink', async (t) => {
  const { s } = await localInstall(t);
  const target = path.join(s.base, 'elsewhere.env');
  fs.writeFileSync(target, 'SECRET=1\n');
  fs.symlinkSync(target, path.join(s.layout.source, '.env'));
  s.calls.logs.length = 0;
  await update(s.deps, { layout: s.layout, flags: {} });
  assert.equal(fs.existsSync(path.join(s.layout.source, '.env')), false);
  assert.ok(s.calls.logs.some((l) => /\.env is a symlink.*not carried over/.test(l)), 'the skipped symlink is reported');
});

test('a failed stage leaves the old source and its .env intact', async (t) => {
  const { s } = await localInstall(t);
  writeEnv(s.layout);
  const live = s.deps.runLive;
  s.deps.runLive = (cmd, args, opts) => (cmd === 'npm' ? { status: 1 } : live(cmd, args, opts));
  await assert.rejects(update(s.deps, { layout: s.layout, flags: {} }), /npm ci failed/);
  assert.equal(fs.readFileSync(path.join(s.layout.source, '.env'), 'utf8'), ENV_TEXT);
  assert.equal(fs.existsSync(`${s.layout.source}.new`), false);
});

test('update on a git install carries source/.env over to the new tree', async (t) => {
  const s = setup(t);
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  const p = writeEnv(s.layout);
  await update(s.deps, { layout: s.layout, flags: { ...withRepo } });
  assert.equal(fs.readFileSync(p, 'utf8'), ENV_TEXT);
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
});

// --- an extracted folder (no git) must not carry the checkout's per-install state ---

async function extractedFolderInstall(t) {
  const s = setup(t);
  const checkout = path.join(s.base, 'extracted');
  fs.mkdirSync(path.join(checkout, SOURCE_AGENT_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'package.json'), '{"engines":{"node":">=24.22.0"}}');
  fs.writeFileSync(path.join(checkout, '.env'), 'FROM_CHECKOUT=1\n');
  fs.writeFileSync(path.join(checkout, ENDPOINT_REL), '{"memdaPort":3457,"ctmPort":3456}');
  fs.writeFileSync(path.join(checkout, SOURCE_AGENT_DIR, 'keep.js'), 'k');
  const git = initCheckout(checkout);
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  s.deps.run = withRealGit(s.deps.run, checkout);
  await install(s.deps, { layout: s.layout, flags: { source: checkout }, repoUrl: '' });
  return { s, checkout };
}

test('install from a --source checkout copies neither .env nor the endpoint file, even when tracked', async (t) => {
  const { s } = await extractedFolderInstall(t);
  assert.equal(fs.existsSync(path.join(s.layout.source, '.env')), false);
  assert.equal(fs.existsSync(path.join(s.layout.source, ENDPOINT_REL)), false);
  assert.ok(fs.existsSync(path.join(s.layout.source, SOURCE_AGENT_DIR, 'keep.js')), 'other files still copy');
});

test('update for a --source install keeps the install\'s own .env, not the checkout\'s', async (t) => {
  const { s } = await extractedFolderInstall(t);
  writeEnv(s.layout);
  await update(s.deps, { layout: s.layout, flags: {} });
  assert.equal(fs.readFileSync(path.join(s.layout.source, '.env'), 'utf8'), ENV_TEXT);
  assert.equal(fs.existsSync(path.join(s.layout.source, ENDPOINT_REL)), false);
});

test('--source refuses a folder git cannot enumerate, and copies nothing', async (t) => {
  const s = setup(t);
  const plain = path.join(s.base, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'package.json'), '{"engines":{"node":">=24.22.0"}}');
  // No `git init`: the fake `run` reports a failed `git ls-files`, which must be a refusal -- never a
  // recursive copy that would carry the folder's ignored/untracked files.
  await assert.rejects(
    install(s.deps, { layout: s.layout, flags: { source: plain }, repoUrl: '' }),
    /git ls-files/,
  );
  assert.equal(fs.existsSync(s.layout.source), false, 'nothing was copied on the refusal');
});

test('uninstall reports MCP client configs that still register this install bridge, and never writes them', async (t) => {
  const s = setup(t);
  s.deps.home = s.home;
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  const bridge = path.join(s.layout.source, 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
  fs.mkdirSync(path.dirname(bridge), { recursive: true });
  fs.writeFileSync(bridge, '// bridge\n');
  const link = path.join(s.base, 'link-to-source');
  fs.symlinkSync(s.layout.source, link);
  const other = path.join(s.base, 'elsewhere', 'packages', 'agent', 'bin', 'memda-mcp-stdio.js');
  const files = {
    '.claude.json': JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [bridge] } } }),
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [path.join(link, 'packages', 'agent', 'bin', 'memda-mcp-stdio.js')] } } }),
    '.codeium/windsurf/mcp_config.json': JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: [other] } } }),
    '.codex/config.toml': `[mcp_servers.other]\nargs = ["${bridge}"]\n\n[mcp_servers."memda"]\ncommand = "node"\nargs = ["${bridge}"]\n`,
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(s.home, rel)), { recursive: true });
    fs.writeFileSync(path.join(s.home, rel), text);
  }
  const r = await uninstall(s.deps, { layout: s.layout, flags: { yes: true } });
  assert.deepEqual(r.mcpRegistrations.map((f) => path.relative(s.home, f)).sort(), ['.claude.json', '.codex/config.toml', '.cursor/mcp.json']);
  const notice = s.calls.logs.find((l) => l.startsWith('Memda is still registered as the `memda` MCP server in:'));
  assert.ok(notice, 'notice printed');
  assert.match(notice, /memda-memory-routing:start/);
  assert.match(notice, /endpoint file/);
  assert.ok(!notice.includes('mcp_config.json'), 'a foreign install registration is not reported');
  for (const [rel, text] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(s.home, rel), 'utf8'), text, `${rel} untouched`);
});

test('uninstall prints no MCP notice when nothing registers this install', async (t) => {
  const s = setup(t);
  s.deps.home = s.home;
  await install(s.deps, { layout: s.layout, flags: { ...withRepo }, repoUrl: withRepo.repo });
  fs.writeFileSync(path.join(s.home, '.claude.json'), JSON.stringify({ mcpServers: { 'memda': { args: ['/x/memda-mcp-stdio.js'] } } }));
  const r = await uninstall(s.deps, { layout: s.layout, flags: { yes: true } });
  assert.deepEqual(r.mcpRegistrations, []);
  assert.equal(s.calls.logs.some((l) => l.includes('still registered')), false);
});
