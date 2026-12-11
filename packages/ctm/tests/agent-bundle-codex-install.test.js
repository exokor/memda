'use strict';

// lib/agent-bundle/codex-install.js — the box's Codex install-mode into $HOME/.agents/skills.
//
// Everything here is deterministic: HOME is a mkdtemp'd root (never the real one), the tree is a
// fixture directory whose modes match what store.js materializes (files 0444, dirs 0555), and the
// CLOCK IS INJECTED — NOW sits one hour in the FUTURE of every file the test writes, so "older than
// the run" (the apply-time leftover sweep) needs no sleep and no wall-clock drift.
//
//   Create into an empty root (user-writable modes, marker + root record written); a pristine
//          copy updated when the tree changes; an edited copy kept and reported `edited`; a
//          user-authored same-name folder `conflict` and byte-for-byte untouched; a user-deleted
//          copy with a record `removed` and never recreated; a hub-dropped pristine copy `retire`d
//          while an edited one is kept; `delegate` `skipped_managed`; a non-primary with the root
//          inside the real home `write_blocked_real_home`; a crash-left `.<name>.ctm-retired-*` with
//          the target missing `create`; `dirHash` ignoring dot-files; the scheduler single-flight
//
//          a managed name present in the hub's tree makes `_runCodexInstall` run the BOX's own
//          managed installer for `codex` — the hub's bytes never travel, `install` mode never
//          resurrects a deletion or touches an edit, the MCP gate and the
//          real-home gate are the installer's, and every outcome is logged.
//   `scheduleCodexInstallForAllHubsAtBoot` fans out over the box's hub pointers
//          and never rejects; a desktop with no pointer schedules nothing.
//
// No process.env is written at module scope and every path is inside a mkdtemp'd root.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const codexInstall = require('../lib/agent-bundle/codex-install');
const store = require('../lib/agent-bundle/store');
const { computeTreeHash } = require('../lib/agent-bundle/build');
const installer = require('../lib/coding-cli-skill-installer');
const { MANAGED_SKILLS } = installer;
/** The box release's own managed templates: the bytes a managed install must ALWAYS carry. */
const TEMPLATES_ROOT = path.join(__dirname, '..', '..', 'agent', 'skills', '_templates');

const HOUR = 60 * 60 * 1000;
/** One hour AHEAD of every fixture file: the only source of "older than the run" (no sleeps). */
const NOW = new Date(Date.now() + HOUR);
const HUB = 'hub-codex-install';

let tmpRoot = '';
let homeDir = '';
let realHome = '';

/** A fresh temp HOME per test: one test's installs must never be another's starting state. */
function newHome(label) {
  homeDir = path.join(tmpRoot, `home-${label}`);
  fs.mkdirSync(homeDir, { recursive: true });
  return homeDir;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function root() {
  return path.join(homeDir, '.agents', 'skills');
}

function recordPath() {
  return path.join(root(), '.ctm-managed-skills.json');
}

function readRecord() {
  try {
    return JSON.parse(fs.readFileSync(recordPath(), 'utf8'));
  } catch {
    /* expected: the record may not exist yet */
    return null;
  }
}

function readMarker(name) {
  return JSON.parse(fs.readFileSync(path.join(root(), name, '.ctm-managed'), 'utf8'));
}

/** chmod a directory tree writable again so rmSync can take it (our installs are 0755, the tree fixture 0555). */
function chmodWritable(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    /* expected: already gone */
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    fs.chmodSync(target, 0o700);
  } catch {
    /* expected: already removed */
  }
  for (const name of fs.readdirSync(target)) chmodWritable(path.join(target, name));
}

/**
 * A fixture tree in the exact shape store.js materializes: `<treeDir>/codex/<name>/…`, files 0444,
 * dirs 0555. `files` is `{ '<relative path>': '<content>' }` keyed under `codex/`.
 */
function makeTree(name, files) {
  const treeDir = path.join(tmpRoot, 'trees', name);
  fs.mkdirSync(treeDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(treeDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.chmodSync(target, 0o444);
  }
  for (const dir of allDirs(treeDir)) fs.chmodSync(dir, 0o555);
  return treeDir;
}

function allDirs(base) {
  const dirs = [base];
  for (let index = 0; index < dirs.length; index += 1) {
    for (const dirent of fs.readdirSync(dirs[index], { withFileTypes: true })) {
      if (dirent.isDirectory()) dirs.push(path.join(dirs[index], dirent.name));
    }
  }
  return dirs;
}

function plan(treeDir, extra = {}) {
  return codexInstall.planBundleCodexInstall(treeDir, {
    hubPeerId: HUB, homeDir, isPrimary: true, realHome, ...extra,
  });
}

function apply(aPlan, extra = {}) {
  return codexInstall.applyBundleCodexInstall(aPlan, {
    hubPeerId: HUB, now: () => new Date(NOW), ...extra,
  });
}

function actionOf(aPlan, name) {
  const entry = aPlan.plans.find((candidate) => candidate.name === name);
  return entry ? entry.action : null;
}

function resultOf(applied, name) {
  return applied.results.find((candidate) => candidate.name === name) || null;
}

/** The same hub-side bundle shape tests/agent-bundle-gc.test.js builds (sorted, four keys). */
function makeBundle(files) {
  const entries = [];
  const blobs = new Map();
  for (const file of files) {
    const buffer = Buffer.from(file.content);
    const digest = sha256(buffer);
    entries.push({ path: file.path, mode: 0o444, sha256: digest, size: buffer.length });
    if (!blobs.has(digest)) blobs.set(digest, buffer);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { manifest: { schema: 1, entries, items: [], heldBack: [] }, treeHash: computeTreeHash(entries), blobs };
}

async function materialize(dataDir, files, peer) {
  const bundle = makeBundle(files);
  for (const [digest, buffer] of bundle.blobs) await store.putBlob(dataDir, digest, buffer);
  const result = await store.putManifest(dataDir, bundle.treeHash, bundle.manifest, { peerInstanceId: peer });
  return { bundle, result };
}

// ---------------------------------------------------------------------------
// Helpers: the managed (box-release) install, driven through the REAL entry point.
// ---------------------------------------------------------------------------

/** The box's own CODEX_HOME under its temp home — never the developer's real ~/.codex and never
 *  process.env: injected, so `skillsRootFor('codex')` resolves inside the fixture. */
function codexEnv(home) {
  return { CODEX_HOME: path.join(home, '.codex') };
}

/** The managed copy's root, resolved by the INSTALLER (not re-derived here), so a root change is caught. */
function codexRoot(home) {
  return installer.skillsRootFor('codex', { env: codexEnv(home), homeDir: home });
}

/** The box's own Claude skills home, resolved by the INSTALLER (CLAUDE_CONFIG_DIR unset here →
 *  `<home>/.claude/skills`), so a root change is caught. */
function claudeRoot(home) {
  return installer.skillsRootFor('claude', { env: codexEnv(home), homeDir: home });
}

/** The claude-target rows of a run (`claudeResults`), one per name. */
function claudeResultOf(outcome, name) {
  return (outcome.claudeResults || []).find((row) => row.name === name) || null;
}

/** The bytes the box's release ships for (name, codex) — the only text a managed copy may carry. */
function templateBytes(name) {
  return fs.readFileSync(path.join(TEMPLATES_ROOT, MANAGED_SKILLS[name], 'templates', 'codex', 'SKILL.md'));
}

function managedMarker(home, name) {
  return JSON.parse(fs.readFileSync(path.join(codexRoot(home), name, '.ctm-managed'), 'utf8'));
}

/** A hub store whose current pointer names a tree carrying `files` (the real path reads the pointer). */
async function storedTree(label, files, peer = HUB) {
  const dir = path.join(tmpRoot, `data-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  await materialize(dir, files, peer);
  return dir;
}

/** The deps the box's Codex install runs with: temp home + its own CODEX_HOME + an injected MCP gate. */
function managedDeps(home, extra = {}) {
  return {
    hubPeerId: HUB,
    homeDir: home,
    env: codexEnv(home),
    isPrimary: true,
    realHome,
    isMcpConfigured: () => true,
    now: () => new Date(NOW),
    ...extra,
  };
}

function managedRow(outcome, name) {
  return outcome.managed.find((row) => row.name === name) || null;
}

/** Drive the real entry point (the manifest-PUT/boot seam); `_runCodexInstall` stays internal. */
function runInstall(dataDir, deps) {
  codexInstall._resetForTests();
  return codexInstall.scheduleBundleCodexInstall(dataDir, deps);
}

/** A 0o000 directory only refuses readdir for a non-root process; the EACCES test skips when it does not. */
function readdirDenied(dir) {
  fs.chmodSync(dir, 0o000);
  try {
    fs.readdirSync(dir);
  } catch {
    /* expected: the whole point of the probe */
    return true;
  }
  fs.chmodSync(dir, 0o700);
  return false;
}

/** Force CTM_SKILLS_PLUGIN for one test and return the restore fn (never at module scope). */
function setPluginFlag(value) {
  const previous = process.env.CTM_SKILLS_PLUGIN;
  if (value === undefined) delete process.env.CTM_SKILLS_PLUGIN;
  else process.env.CTM_SKILLS_PLUGIN = value;
  return () => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  };
}

let restorePluginFlag = () => {};

before(() => {
  // This file's contracts are the legacy-copy install, so the plugin lane is OFF here; the
  // lane-on case below flips it for its own test.
  restorePluginFlag = setPluginFlag('0');
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-bundle-codex-'));
  homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  // A separate directory standing in for the password-database home: the comparison is against THIS, and
  // using a second temp path (not the real one) keeps the assertion honest on any machine.
  realHome = path.join(tmpRoot, 'real-home');
  fs.mkdirSync(realHome, { recursive: true });
});

after(() => {
  restorePluginFlag();
  chmodWritable(tmpRoot);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* expected: best-effort temp cleanup */
  }
});

test('a fresh tree is created with user-writable modes, a marker and a root record', async () => {
  newHome('create');
  const treeDir = makeTree('a'.repeat(64), {
    'codex/alpha/SKILL.md': '# alpha\n',
    'codex/alpha/scripts/run.sh': '#!/bin/sh\necho hi\n',
  });
  fs.chmodSync(path.join(treeDir, 'codex/alpha/scripts/run.sh'), 0o555); // exec bit preserved
  const before0 = await plan(treeDir);
  assert.equal(before0.root, root(), 'the install root is $HOME/.agents/skills');
  assert.equal(before0.writeAllowed, true);
  assert.equal(actionOf(before0, 'alpha'), 'create');

  const applied = await apply(before0);
  const result = resultOf(applied, 'alpha');
  assert.deepEqual(result, { name: 'alpha', action: 'create', written: true, skipped: null });

  const installed = path.join(root(), 'alpha', 'SKILL.md');
  const stat = fs.statSync(installed);
  assert.equal(stat.mode & 0o777, 0o644, 'the tree copy is readable AND writable by the owner');
  assert.equal(fs.statSync(path.join(root(), 'alpha')).mode & 0o777, 0o755, 'dirs are 0755');
  assert.equal(fs.statSync(path.join(root(), 'alpha', 'scripts/run.sh')).mode & 0o777, 0o755, 'exec bit preserved');
  assert.equal(fs.readFileSync(installed, 'utf8'), '# alpha\n');

  const marker = readMarker('alpha');
  assert.equal(marker.schema, 2);
  assert.equal(marker.source, 'agent-bundle');
  assert.equal(marker.hubPeerId, HUB);
  assert.equal(marker.treeHash, `sha256:${'a'.repeat(64)}`);
  assert.equal(marker.sha256, await codexInstall.dirHash(path.join(treeDir, 'codex', 'alpha')));
  assert.equal(marker.installedAt, NOW.toISOString());

  const record = readRecord();
  assert.equal(record.skills.alpha.source, 'agent-bundle');
  assert.equal(record.skills.alpha.hubPeerId, HUB);
  assert.equal(record.skills.alpha.lastSha256, marker.sha256);
  assert.equal(record.skills.alpha.firstInstalledAt, NOW.toISOString());
});

test('a pristine copy is updated when the tree changes, and keeps its firstInstalledAt', async () => {
  newHome('update');
  const treeA = makeTree('b'.repeat(64), { 'codex/bravo/SKILL.md': '# bravo v1\n' });
  await apply(await plan(treeA));
  const first = readMarker('bravo').installedAt;

  const treeB = makeTree('c'.repeat(64), { 'codex/bravo/SKILL.md': '# bravo v2\n' });
  const next = await plan(treeB);
  assert.equal(actionOf(next, 'bravo'), 'update');
  const applied = await apply(next);
  assert.equal(resultOf(applied, 'bravo').written, true);
  assert.equal(fs.readFileSync(path.join(root(), 'bravo', 'SKILL.md'), 'utf8'), '# bravo v2\n');
  assert.equal(readMarker('bravo').installedAt, first, 'installedAt is the install, not the last write');

  // …and the updated copy is now `noop` against the tree it came from.
  assert.equal(actionOf(await plan(treeB), 'bravo'), 'noop');
});

test('an edited copy is kept and reported `edited` — nothing is written', async () => {
  newHome('edited');
  const treeA = makeTree('d'.repeat(64), { 'codex/charlie/SKILL.md': '# charlie v1\n' });
  await apply(await plan(treeA));
  fs.writeFileSync(path.join(root(), 'charlie', 'SKILL.md'), '# charlie edited on the box\n');

  const treeB = makeTree('e'.repeat(64), { 'codex/charlie/SKILL.md': '# charlie v2\n' });
  const next = await plan(treeB);
  assert.equal(actionOf(next, 'charlie'), 'edited');
  const applied = await apply(next);
  assert.deepEqual(resultOf(applied, 'charlie'), { name: 'charlie', action: 'edited', written: false, skipped: null });
  assert.equal(
    fs.readFileSync(path.join(root(), 'charlie', 'SKILL.md'), 'utf8'),
    '# charlie edited on the box\n',
    'the box edit survives — edited copies are kept',
  );
  assert.equal(
    readMarker('charlie').sha256,
    await codexInstall.dirHash(path.join(treeA, 'codex', 'charlie')),
    'the marker still describes the copy CTM wrote, not the box edit',
  );
});

test('a same-name user folder with no marker is a `conflict`, untouched byte-for-byte', async () => {
  newHome('conflict');
  const userDir = path.join(root(), 'delta');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'SKILL.md'), '# mine, not CTM\n');
  fs.writeFileSync(path.join(userDir, 'notes.txt'), 'keep me\n');

  const treeDir = makeTree('f'.repeat(64), { 'codex/delta/SKILL.md': '# from the hub\n' });
  const next = await plan(treeDir);
  assert.equal(actionOf(next, 'delta'), 'conflict');
  const applied = await apply(next);
  assert.equal(resultOf(applied, 'delta').written, false);
  assert.equal(fs.readFileSync(path.join(userDir, 'SKILL.md'), 'utf8'), '# mine, not CTM\n');
  assert.equal(fs.readFileSync(path.join(userDir, 'notes.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.existsSync(path.join(userDir, '.ctm-managed')), false, 'no marker is planted on a user folder');
});

test('a copy the user deleted is `removed` and never resurrected', async () => {
  newHome('removed');
  const treeDir = makeTree('0'.repeat(64), { 'codex/echo/SKILL.md': '# echo\n' });
  await apply(await plan(treeDir));
  assert.ok(readRecord().skills.echo, 'the install was recorded');

  fs.rmSync(path.join(root(), 'echo'), { recursive: true, force: true });
  const next = await plan(treeDir);
  assert.equal(actionOf(next, 'echo'), 'removed');
  const applied = await apply(next);
  assert.equal(resultOf(applied, 'echo').written, false);
  assert.equal(fs.existsSync(path.join(root(), 'echo')), false, 'the deletion sticks');
});

test('a hub-dropped pristine copy is retired; an edited one is kept', async () => {
  newHome('retire');
  const treeA = makeTree('1'.repeat(64), {
    'codex/foxtrot/SKILL.md': '# foxtrot\n',
    'codex/golf/SKILL.md': '# golf\n',
  });
  await apply(await plan(treeA));
  fs.writeFileSync(path.join(root(), 'golf', 'SKILL.md'), '# golf, edited on the box\n');

  const treeB = makeTree('2'.repeat(64), { 'codex/mike/SKILL.md': '# mike\n' });
  const next = await plan(treeB);
  assert.equal(actionOf(next, 'foxtrot'), 'retire', 'pristine + dropped by the hub → retire');
  assert.equal(actionOf(next, 'golf'), null, 'an edited copy is never retired');
  assert.equal(actionOf(next, 'mike'), 'create', 'a newly added hub skill is created in the same run');

  const applied = await apply(next);
  assert.deepEqual(resultOf(applied, 'foxtrot'), { name: 'foxtrot', action: 'retire', written: true, skipped: null });
  assert.equal(fs.existsSync(path.join(root(), 'foxtrot')), false);
  assert.equal(fs.readFileSync(path.join(root(), 'golf', 'SKILL.md'), 'utf8'), '# golf, edited on the box\n');
  assert.equal(readRecord().skills.foxtrot, undefined, 'the record entry is dropped, so a re-add is `create`');

  // A re-add by the hub is a `create`, not the `removed` the dropped record would otherwise imply.
  assert.equal(actionOf(await plan(treeA), 'foxtrot'), 'create');
});

test('a copy another hub installed is never retired by this hub', async () => {
  newHome('foreign');
  const treeA = makeTree('3'.repeat(64), { 'codex/hotel/SKILL.md': '# hotel\n' });
  await apply(await plan(treeA, { hubPeerId: 'some-other-hub' }), { hubPeerId: 'some-other-hub' });
  const next = await plan(makeTree('4'.repeat(64), { 'codex/india/SKILL.md': '# india\n' }));
  assert.equal(actionOf(next, 'hotel'), null, 'a foreign hub copy is left alone');
  await apply(next);
  assert.equal(fs.existsSync(path.join(root(), 'hotel')), true);
});

test('the box-owned `delegate` skill is skipped, never shadowed by a hub copy', async () => {
  newHome('managed');
  const name = Object.keys(MANAGED_SKILLS)[0];
  const treeDir = makeTree('5'.repeat(64), { [`codex/${name}/SKILL.md`]: '# hub copy\n' });
  const next = await plan(treeDir);
  assert.equal(actionOf(next, name), 'skipped_managed');
  const applied = await apply(next);
  assert.equal(resultOf(applied, name).written, false);
  assert.equal(fs.existsSync(path.join(root(), name)), false, 'nothing is written for a managed skill');
});

// ---------------------------------------------------------------------------
// The hub tree decides PRESENCE, the box release decides CONTENT.
// ---------------------------------------------------------------------------

test('every managed name in the tree is installed for codex from the box release', async () => {
  const home = newHome('managed-create');
  const names = Object.keys(MANAGED_SKILLS);
  const dataDir = await storedTree('managed-create', names.map((name) => ({
    path: `codex/${name}/SKILL.md`, content: `# hub copy of ${name}\n`,
  })));
  const outcome = await runInstall(dataDir, managedDeps(home));

  for (const name of names) {
    assert.deepEqual(resultOf(outcome, name), {
      name, action: 'skipped_managed', written: false, skipped: null,
    }, 'the bundle row is still skipped_managed — the hub bytes never travel');
    assert.deepEqual(managedRow(outcome, name), { name, action: 'create', written: true, skipped: null });

    const installed = path.join(codexRoot(home), name, 'SKILL.md');
    assert.deepEqual(fs.readFileSync(installed), templateBytes(name), 'the box release wrote the bytes');
    const marker = managedMarker(home, name);
    assert.equal(marker.source, 'ctm-coding-cli-skill-installer');
    assert.equal(marker.name, name);
    assert.equal(marker.schema, 2);
    assert.equal(fs.existsSync(path.join(root(), name)), false, 'no hub copy in $HOME/.agents/skills');
  }
  assert.equal(fs.existsSync(root()), false, 'the bundle root is never even created');
});

test('hub bytes are never the managed copy, and never land in $HOME/.agents/skills', async () => {
  const home = newHome('managed-hub-bytes');
  const dataDir = await storedTree('managed-hub-bytes', [{ path: 'codex/delegate/SKILL.md', content: 'HUB COPY\n' }]);
  const outcome = await runInstall(dataDir, managedDeps(home));

  assert.deepEqual(managedRow(outcome, 'delegate'), { name: 'delegate', action: 'create', written: true, skipped: null });
  const installed = fs.readFileSync(path.join(codexRoot(home), 'delegate', 'SKILL.md'));
  assert.deepEqual(installed, templateBytes('delegate'), 'the box text, not the hub text');
  assert.notDeepEqual(installed, Buffer.from('HUB COPY\n'), 'the hub bytes really did differ');
  assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'delegate')), false);
});

// With the plugin lane on, the
// box stops creating legacy `$CODEX_HOME/skills` copies for a managed name — Codex loads them from the
// CTM plugin — and every row says so. Presence (the hub's tree) is unchanged; only the copy is dropped.
test('with the plugin lane on, no managed copy is written and every row says ctm_plugin_lane', async (t) => {
  t.after(setPluginFlag('0'));
  setPluginFlag('1');
  const home = newHome('plugin-lane');
  const names = Object.keys(MANAGED_SKILLS);
  const dataDir = await storedTree('plugin-lane', names.map((name) => ({
    path: `codex/${name}/SKILL.md`, content: `# hub copy of ${name}\n`,
  })));
  const logs = [];
  const outcome = await runInstall(dataDir, managedDeps(home, { log: (line) => logs.push(line) }));

  for (const name of names) {
    assert.deepEqual(resultOf(outcome, name), {
      name, action: 'skipped_managed', written: false, skipped: null,
    }, 'the bundle row is unchanged — the hub bytes never travel');
    assert.deepEqual(managedRow(outcome, name), {
      name, action: 'skipped_managed', written: false, skipped: 'ctm_plugin_lane',
    }, 'no installer call, and the row names the lane');
    assert.equal(fs.existsSync(path.join(codexRoot(home), name)), false, 'no legacy copy is created');
    assert.ok(logs.includes(`[agent-bundle] codex managed ${name}: ctm plugin lane`), logs.join('\n'));
  }
  assert.equal(fs.existsSync(path.join(home, '.codex')), false, 'the managed root is not even created');
});

test('with Memda MCP unconfigured for codex, nothing is created', async () => {
  const home = newHome('managed-mcp-off');
  const names = Object.keys(MANAGED_SKILLS);
  const dataDir = await storedTree('managed-mcp-off', names.map((name) => ({
    path: `codex/${name}/SKILL.md`, content: `# hub copy of ${name}\n`,
  })));
  const outcome = await runInstall(dataDir, managedDeps(home, { isMcpConfigured: () => false }));

  for (const name of names) {
    assert.deepEqual(managedRow(outcome, name), {
      name, action: 'create', written: false, skipped: 'mcp_not_configured',
    });
  }
  assert.equal(fs.existsSync(codexRoot(home)), false, 'the managed root is not even created');
});

test('a managed copy the user deleted is `removed` and never resurrected', async () => {
  const home = newHome('managed-removed');
  const dataDir = await storedTree('managed-removed', [{ path: 'codex/delegate/SKILL.md', content: '# hub copy\n' }]);
  await runInstall(dataDir, managedDeps(home));
  const installedDir = path.join(codexRoot(home), 'delegate');
  assert.equal(fs.existsSync(installedDir), true, 'the first run created it');

  fs.rmSync(installedDir, { recursive: true, force: true });
  const outcome = await runInstall(dataDir, managedDeps(home));
  const row = managedRow(outcome, 'delegate');
  assert.equal(row.action, 'removed', 'the user deletion is respected, exactly as on a desktop');
  assert.equal(row.written, false);
  assert.equal(fs.existsSync(installedDir), false, 'the deletion sticks');
});

test('a managed copy the user edited is `edited` and left byte-for-byte alone', async () => {
  const home = newHome('managed-edited');
  const dataDir = await storedTree('managed-edited', [{ path: 'codex/delegate/SKILL.md', content: '# hub copy\n' }]);
  await runInstall(dataDir, managedDeps(home));
  const file = path.join(codexRoot(home), 'delegate', 'SKILL.md');
  fs.writeFileSync(file, '# edited on the box\n');

  const outcome = await runInstall(dataDir, managedDeps(home));
  const row = managedRow(outcome, 'delegate');
  assert.equal(row.action, 'edited');
  assert.equal(row.written, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '# edited on the box\n', 'the box edit survives');
});

test('a managed name the tree no longer carries is not touched, and gets no row', async () => {
  const home = newHome('managed-dropped');
  const dataDir = await storedTree('managed-dropped', [{ path: 'codex/delegate/SKILL.md', content: '# hub copy\n' }]);
  await runInstall(dataDir, managedDeps(home));
  const installed = fs.readFileSync(path.join(codexRoot(home), 'delegate', 'SKILL.md'));

  // The hub's next tree drops the managed name entirely.
  await materialize(dataDir, [{ path: 'codex/zulu/SKILL.md', content: '# zulu\n' }], HUB);
  const outcome = await runInstall(dataDir, managedDeps(home));
  assert.equal(managedRow(outcome, 'delegate'), null, 'no managed row for a name the tree does not carry');
  assert.deepEqual(managedRow(outcome, 'zulu'), null, 'a non-managed name stays a bundle row');
  assert.deepEqual(fs.readFileSync(path.join(codexRoot(home), 'delegate', 'SKILL.md')), installed,
    'the installed managed copy is untouched — only a user Uninstall removes it');
});

test('every MANAGED_SKILLS key in the tree gets exactly one managed row (coupling guard)', async () => {
  const home = newHome('managed-coupling');
  const names = Object.keys(MANAGED_SKILLS);
  const files = names.map((name) => ({ path: `codex/${name}/SKILL.md`, content: `# hub copy of ${name}\n` }));
  files.push({ path: 'codex/ordinary/SKILL.md', content: '# ordinary\n' });
  const dataDir = await storedTree('managed-coupling', files);
  const outcome = await runInstall(dataDir, managedDeps(home));

  assert.deepEqual(outcome.managed.map((row) => row.name).sort(), [...names].sort(),
    'exactly one managed row per MANAGED_SKILLS key, and none for anything else');
  assert.equal(outcome.managed.length, names.length);
  assert.deepEqual(resultOf(outcome, 'ordinary'), {
    name: 'ordinary', action: 'create', written: true, skipped: null,
  }, 'a non-managed item is still an ordinary bundle install');
});

test('a non-primary whose managed root is inside the real home writes nothing', async () => {
  const home = newHome('managed-real-home');
  const dataDir = await storedTree('managed-real-home', [{ path: 'codex/delegate/SKILL.md', content: '# hub copy\n' }]);
  // The temp HOME *is* the password-database home for this call: <home>/.codex/skills is inside it.
  const outcome = await runInstall(dataDir, managedDeps(home, { isPrimary: false, realHome: home }));

  assert.deepEqual(managedRow(outcome, 'delegate'), {
    name: 'delegate', action: 'create', written: false, skipped: 'write_blocked_real_home',
  });
  assert.equal(fs.existsSync(path.join(home, '.codex')), false, 'not even CODEX_HOME is created');
});

test('meta: a boot run and a manifest-PUT run back to back create exactly once per managed name', async () => {
  const names = Object.keys(MANAGED_SKILLS);
  for (let i = 0; i < 20; i += 1) {
    const home = newHome(`meta-${i}`);
    const dataDir = await storedTree(`meta-${i}`, names.map((name) => ({
      path: `codex/${name}/SKILL.md`, content: `# hub copy of ${name}\n`,
    })));
    const lines = [];
    const errors = [];
    const deps = managedDeps(home, { log: (line) => lines.push(line), report: (error) => errors.push(error) });

    codexInstall._resetForTests();
    const boot = codexInstall.scheduleBundleCodexInstall(dataDir, deps); // the boot fan-out's call
    const put = codexInstall.scheduleBundleCodexInstall(dataDir, deps); // a manifest PUT landing mid-run
    assert.equal(put, boot, 'the PUT coalesces onto the running boot install');
    await codexInstall._whenIdleForTests();

    for (const name of names) {
      assert.equal(
        lines.filter((line) => line === `[agent-bundle] codex managed ${name}: created`).length, 1,
        `iteration ${i}: exactly one create for ${name}`,
      );
      assert.deepEqual(fs.readFileSync(path.join(codexRoot(home), name, 'SKILL.md')), templateBytes(name));
    }

    // The next trigger re-plans against the freshly written copies: pristine -> noop, nothing written.
    lines.length = 0;
    const later = await codexInstall.scheduleBundleCodexInstall(dataDir, deps);
    await codexInstall._whenIdleForTests();
    for (const name of names) {
      assert.equal(
        lines.filter((line) => line === `[agent-bundle] codex managed ${name}: kept-noop`).length, 1,
        `iteration ${i}: the re-run reports noop for ${name}`,
      );
    }
    assert.deepEqual(later.managed.map((row) => row.action), names.map(() => 'noop'));
    assert.deepEqual(errors, [], `iteration ${i}: no managed failure was reported`);
  }
  codexInstall._resetForTests();
});

// ---------------------------------------------------------------------------
// The boot fan-out over the box's hub pointers.
// ---------------------------------------------------------------------------

test('the boot fan-out schedules one Codex install per hub pointer, sorted', async () => {
  const dataDir = path.join(tmpRoot, 'boot-fanout-data');
  fs.mkdirSync(dataDir, { recursive: true });
  await materialize(dataDir, [{ path: 'codex/lima/SKILL.md', content: '# lima\n' }], 'hub-b');
  await materialize(dataDir, [{ path: 'codex/mike/SKILL.md', content: '# mike\n' }], 'hub-a');

  const scheduled = [];
  const ids = await codexInstall.scheduleCodexInstallForAllHubsAtBoot(dataDir, {
    schedule: (dir, deps) => { scheduled.push({ dir, deps }); return Promise.resolve({ results: [], managed: [] }); },
    report: (error) => { throw error; },
  });

  assert.deepEqual(ids, ['hub-a', 'hub-b']);
  assert.deepEqual(scheduled.map((call) => call.deps.hubPeerId), ['hub-a', 'hub-b']);
  assert.ok(scheduled.every((call) => call.dir === dataDir), 'each call names this data dir');
});

test('the fan-out really installs for every hub the box holds', async () => {
  codexInstall._resetForTests();
  const home = newHome('boot-install');
  const dataDir = path.join(tmpRoot, 'boot-install-data');
  fs.mkdirSync(dataDir, { recursive: true });
  // Two hubs, each carrying a DIFFERENT managed name: both must land, from the box release.
  // Put `fleet-sync` back in
  // MANAGED_SKILLS; this case keeps naming `delegate` and `sa`, because what it proves is the fan-out,
  // not the list (the coupling guard above walks every MANAGED_SKILLS key).
  await materialize(dataDir, [{ path: 'codex/delegate/SKILL.md', content: '# hub copy\n' }], 'hub-a');
  await materialize(dataDir, [{ path: 'codex/sa/SKILL.md', content: '# hub copy\n' }], 'hub-b');

  assert.deepEqual(await codexInstall.scheduleCodexInstallForAllHubsAtBoot(dataDir, managedDeps(home)),
    ['hub-a', 'hub-b']);
  await codexInstall._whenIdleForTests();

  assert.deepEqual(fs.readFileSync(path.join(codexRoot(home), 'delegate', 'SKILL.md')), templateBytes('delegate'));
  assert.deepEqual(fs.readFileSync(path.join(codexRoot(home), 'sa', 'SKILL.md')), templateBytes('sa'));
  codexInstall._resetForTests();
});

test('a hub-listing fault never rejects — it is reported (REPORT)', async (t) => {
  const dataDir = path.join(tmpRoot, 'boot-fault-data');
  const hubs = path.join(store.storeRoot(dataDir), 'hubs');
  fs.mkdirSync(hubs, { recursive: true });
  if (!readdirDenied(hubs)) {
    t.skip('readdir of a 0o000 directory is permitted here (running as root)');
    return;
  }
  const errors = [];
  const ids = await codexInstall.scheduleCodexInstallForAllHubsAtBoot(dataDir, { report: (error) => errors.push(error) });
  fs.chmodSync(hubs, 0o700);

  assert.deepEqual(ids, [], 'nothing was scheduled');
  assert.equal(errors.length, 1, 'the fault reached the report sink');
  assert.equal(errors[0].code, 'EACCES');
});

test('a desktop with no hub pointer schedules nothing at all', async () => {
  const dataDir = path.join(tmpRoot, 'boot-desktop-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const calls = [];
  const ids = await codexInstall.scheduleCodexInstallForAllHubsAtBoot(dataDir, {
    schedule: (...args) => { calls.push(args); },
  });
  assert.deepEqual(ids, []);
  assert.equal(calls.length, 0, 'no hub pointer -> the scheduler is never called');
});

test('a non-primary instance whose root is inside the real home writes nothing', async () => {
  newHome('real-home');
  const treeDir = makeTree('6'.repeat(64), { 'codex/juliet/SKILL.md': '# juliet\n' });
  // The temp HOME IS the "real" home for this call: root = <realHome>/.agents/skills is inside it.
  const next = await plan(treeDir, { isPrimary: false, realHome: homeDir });
  assert.equal(next.writeAllowed, false);
  assert.equal(actionOf(next, 'juliet'), 'create');
  const applied = await apply(next);
  assert.deepEqual(resultOf(applied, 'juliet'), {
    name: 'juliet', action: 'create', written: false, skipped: 'write_blocked_real_home',
  });
  assert.equal(fs.existsSync(root()), false, 'not even the root directory is created');
});

test('a crash-left `.<name>.ctm-retired-*` with the target missing plans `create` and is swept', async () => {
  newHome('crash');
  const treeDir = makeTree('7'.repeat(64), { 'codex/kilo/SKILL.md': '# kilo\n' });
  await apply(await plan(treeDir));
  // Simulate the crash window: the old dir was renamed away, the record entry is still there.
  fs.renameSync(path.join(root(), 'kilo'), path.join(root(), '.kilo.ctm-retired-deadbeef'));
  assert.ok(readRecord().skills.kilo, 'the record still remembers the copy (the drop never ran)');

  const next = await plan(treeDir);
  assert.equal(actionOf(next, 'kilo'), 'create', 'the leftover retirement means "crashed mid-swap", not "deleted"');
  const applied = await apply(next);
  assert.equal(resultOf(applied, 'kilo').written, true);
  assert.equal(fs.readFileSync(path.join(root(), 'kilo', 'SKILL.md'), 'utf8'), '# kilo\n');
  assert.equal(fs.existsSync(path.join(root(), '.kilo.ctm-retired-deadbeef')), false, 'the leftover is swept');
});

test('dirHash ignores dot-names at every depth and is stable across copies', async () => {
  const dir = path.join(tmpRoot, 'hash-fixture');
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '# x\n');
  fs.writeFileSync(path.join(dir, 'nested', 'a.txt'), 'a\n');
  const withSeed = await codexInstall.dirHash(dir);

  fs.writeFileSync(path.join(dir, '.ctm-managed'), '{}');
  fs.writeFileSync(path.join(dir, 'nested', '.SKILL.md.edited-x.bak'), 'backup');
  assert.equal(await codexInstall.dirHash(dir), withSeed, 'dot-names never count');

  fs.writeFileSync(path.join(dir, 'nested', 'a.txt'), 'b\n');
  assert.notEqual(await codexInstall.dirHash(dir), withSeed, 'real content changes the hash');
});

test('the scheduler is single-flight per run and never rejects', async () => {
  codexInstall._resetForTests();
  newHome('scheduler');
  const dataDir = path.join(tmpRoot, 'scheduler-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const { bundle } = await materialize(dataDir, [
    { path: 'codex/lima/SKILL.md', content: '# lima\n' },
  ], HUB);
  assert.ok(bundle.treeHash);

  const deps = { hubPeerId: HUB, homeDir, isPrimary: true, realHome, now: () => new Date(NOW) };
  const first = codexInstall.scheduleBundleCodexInstall(dataDir, deps);
  const second = codexInstall.scheduleBundleCodexInstall(dataDir, deps);
  assert.equal(first, second, 'two concurrent calls share ONE run');
  const outcome = await first;
  assert.equal(outcome.results.length, 1);
  assert.equal(fs.readFileSync(path.join(root(), 'lima', 'SKILL.md'), 'utf8'), '# lima\n');

  const later = codexInstall.scheduleBundleCodexInstall(dataDir, deps);
  assert.notEqual(later, first, 'a call after the run settles starts a new one');
  await later;
  // The concurrent `second` call queued one follow-up run for its hub; let it (a noop) finish.
  await codexInstall._whenIdleForTests();

  // A hub that never pushed, and a hub id of '' — both resolve to "nothing to install", never a throw.
  assert.deepEqual(await codexInstall.scheduleBundleCodexInstall(dataDir, { hubPeerId: 'no-such-hub' }),
    { results: [], managed: [], claudeResults: [] });
  assert.deepEqual(await codexInstall.scheduleBundleCodexInstall(dataDir, { hubPeerId: '' }),
    { results: [], managed: [], claudeResults: [] });
  codexInstall._resetForTests();
});

test('a call that lands while another hub\'s run is in flight still gets its own install afterwards', async () => {
  codexInstall._resetForTests();
  newHome('scheduler-queued');
  const dataDir = path.join(tmpRoot, 'scheduler-queued-data');
  fs.mkdirSync(dataDir, { recursive: true });
  await materialize(dataDir, [{ path: 'codex/mike/SKILL.md', content: '# mike\n' }], 'hub-a');
  await materialize(dataDir, [{ path: 'codex/november/SKILL.md', content: '# november\n' }], 'hub-b');

  const base = { homeDir, isPrimary: true, realHome, now: () => new Date(NOW) };
  const first = codexInstall.scheduleBundleCodexInstall(dataDir, { ...base, hubPeerId: 'hub-a' });
  const queued = codexInstall.scheduleBundleCodexInstall(dataDir, { ...base, hubPeerId: 'hub-b' });
  assert.equal(queued, first, 'the in-flight call returns the running run');
  await codexInstall._whenIdleForTests();
  assert.equal(fs.readFileSync(path.join(root(), 'mike', 'SKILL.md'), 'utf8'), '# mike\n');
  assert.equal(fs.readFileSync(path.join(root(), 'november', 'SKILL.md'), 'utf8'), '# november\n',
    'hub-b was installed by the follow-up run, not dropped');
  codexInstall._resetForTests();
});

// ---------------------------------------------------------------------------
// The box's OWN Claude skills home.
// The hub tree's `claude/.claude/skills/<name>/` items land in `<configDir>/skills/<name>/`, so a
// Claude session created LOCALLY on the box (no hub bundle mount) still resolves `/design-doc`.
// Before the fix, the install wrote only `$HOME/.agents/skills` (the Codex side) and the box's
// `<configDir>/skills` stayed empty.
// ---------------------------------------------------------------------------

test('a tree item under claude/.claude/skills is installed into the box Claude home', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-create');
  const dataDir = await storedTree('claude-create', [
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# design-doc\n\nbody\n' },
  ]);
  const outcome = await runInstall(dataDir, managedDeps(home));

  assert.deepEqual(claudeResultOf(outcome, 'design-doc'),
    { name: 'design-doc', action: 'create', written: true, skipped: null });
  const installed = path.join(claudeRoot(home), 'design-doc', 'SKILL.md');
  assert.equal(fs.readFileSync(installed, 'utf8'), '# design-doc\n\nbody\n');
  assert.equal(fs.statSync(installed).mode & 0o777, 0o644, 'user-writable, like the codex side');
  const marker = JSON.parse(fs.readFileSync(path.join(claudeRoot(home), 'design-doc', '.ctm-managed'), 'utf8'));
  assert.equal(marker.source, 'agent-bundle');
  assert.equal(marker.hubPeerId, HUB);
  // The root record rides the SAME shared format as the codex root.
  const record = JSON.parse(fs.readFileSync(path.join(claudeRoot(home), '.ctm-managed-skills.json'), 'utf8'));
  assert.equal(record.skills['design-doc'].source, 'agent-bundle');
  assert.equal(record.skills['design-doc'].hubPeerId, HUB);
  // A tree with no `codex/` items produces no codex rows — the targets are independent.
  assert.deepEqual(outcome.results, []);
  codexInstall._resetForTests();
});

test('one run installs BOTH targets from one tree', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-both');
  const dataDir = await storedTree('claude-both', [
    { path: 'codex/agents-side/SKILL.md', content: '# agents side\n' },
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# design-doc\n' },
  ]);
  const outcome = await runInstall(dataDir, managedDeps(home));

  assert.deepEqual(resultOf(outcome, 'agents-side'),
    { name: 'agents-side', action: 'create', written: true, skipped: null });
  assert.equal(fs.readFileSync(path.join(root(), 'agents-side', 'SKILL.md'), 'utf8'), '# agents side\n');
  assert.deepEqual(claudeResultOf(outcome, 'design-doc'),
    { name: 'design-doc', action: 'create', written: true, skipped: null });
  assert.equal(fs.readFileSync(path.join(claudeRoot(home), 'design-doc', 'SKILL.md'), 'utf8'), '# design-doc\n');
  codexInstall._resetForTests();
});

test('a user-authored unmarked folder of the same name is left alone (conflict)', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-conflict');
  const userDir = path.join(claudeRoot(home), 'design-doc');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'SKILL.md'), '# mine, not CTM\n');
  fs.writeFileSync(path.join(userDir, 'notes.txt'), 'keep me\n');

  const dataDir = await storedTree('claude-conflict', [
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# from the hub\n' },
  ]);
  const outcome = await runInstall(dataDir, managedDeps(home));

  assert.deepEqual(claudeResultOf(outcome, 'design-doc'),
    { name: 'design-doc', action: 'conflict', written: false, skipped: null });
  assert.equal(fs.readFileSync(path.join(userDir, 'SKILL.md'), 'utf8'), '# mine, not CTM\n');
  assert.equal(fs.readFileSync(path.join(userDir, 'notes.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.existsSync(path.join(userDir, '.ctm-managed')), false, 'no marker is planted on a user folder');
  codexInstall._resetForTests();
});

test('a pristine copy is updated when the tree changes; a hub-dropped copy is retired', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-update-retire');
  const dataDir = await storedTree('claude-update-retire', [
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# design-doc v1\n' },
  ]);
  await runInstall(dataDir, managedDeps(home));
  const firstInstalledAt = JSON.parse(
    fs.readFileSync(path.join(claudeRoot(home), 'design-doc', '.ctm-managed'), 'utf8'),
  ).installedAt;

  // The hub changes the bytes → `update`, keeping firstInstalledAt.
  await materialize(dataDir, [
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# design-doc v2\n' },
  ], HUB);
  const updated = await runInstall(dataDir, managedDeps(home));
  assert.deepEqual(claudeResultOf(updated, 'design-doc'),
    { name: 'design-doc', action: 'update', written: true, skipped: null });
  assert.equal(fs.readFileSync(path.join(claudeRoot(home), 'design-doc', 'SKILL.md'), 'utf8'), '# design-doc v2\n');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(claudeRoot(home), 'design-doc', '.ctm-managed'), 'utf8')).installedAt,
    firstInstalledAt,
  );

  // The hub drops the name → the pristine copy is retired and the record entry dropped.
  await materialize(dataDir, [{ path: 'claude/.claude/skills/other/SKILL.md', content: '# other\n' }], HUB);
  const retired = await runInstall(dataDir, managedDeps(home));
  assert.deepEqual(claudeResultOf(retired, 'design-doc'),
    { name: 'design-doc', action: 'retire', written: true, skipped: null });
  assert.equal(fs.existsSync(path.join(claudeRoot(home), 'design-doc')), false);
  codexInstall._resetForTests();
});

test('a managed name on the claude side is skipped_managed — the hub bytes never land', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-managed');
  const names = [...Object.keys(MANAGED_SKILLS), ...Object.keys(installer.LEGACY_MANAGED_NAMES)];
  const dataDir = await storedTree('claude-managed', names.map((name) => ({
    path: `claude/.claude/skills/${name}/SKILL.md`, content: `# hub copy of ${name}\n`,
  })));
  const outcome = await runInstall(dataDir, managedDeps(home));

  for (const name of names) {
    assert.deepEqual(claudeResultOf(outcome, name),
      { name, action: 'skipped_managed', written: false, skipped: null }, name);
    assert.equal(fs.existsSync(path.join(claudeRoot(home), name)), false, `${name}: nothing is written`);
  }
  // No managed re-install step exists on the claude side: the plugin supplies these names.
  assert.deepEqual(outcome.managed, []);
  codexInstall._resetForTests();
});

test('a non-primary box writes nothing into the real-home Claude root', async () => {
  codexInstall._resetForTests();
  const home = newHome('claude-real-home');
  const dataDir = await storedTree('claude-real-home', [
    { path: 'claude/.claude/skills/design-doc/SKILL.md', content: '# design-doc\n' },
  ]);
  // The temp HOME *is* the password-database home for this call: <home>/.claude/skills is inside it.
  const outcome = await runInstall(dataDir, managedDeps(home, { isPrimary: false, realHome: home }));

  assert.deepEqual(claudeResultOf(outcome, 'design-doc'),
    { name: 'design-doc', action: 'create', written: false, skipped: 'write_blocked_real_home' });
  assert.equal(fs.existsSync(path.join(home, '.claude')), false, 'not even the Claude config dir is created');
  codexInstall._resetForTests();
});
