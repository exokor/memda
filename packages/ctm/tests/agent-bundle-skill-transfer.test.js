'use strict';

/**
 * lib/agent-bundle/skill-transfer.js.
 *
 *   A box item imports into the hub's own skill root and the hub's NEXT build sees it with the
 *          SAME item hash — against a hub root that is a SYMLINK (the Dropbox/`~/.claude` shape).
 *   Importing over an existing hub copy writes a verified BACKUP of the old copy first.
 *   A box copy that changed since review is refused on BOTH legs (import 409, retire 409) and
 *          nothing is written on either side.
 *   A retire MOVES the box folder under `<data dir>/agent-bundles/retired/` — never deletes —
 *          and a copy that carried an `agent-bundle` marker also loses its root-record entry, so the
 *          hub's next Codex install re-creates the pristine copy instead of reading it as a deletion.
 *   the ref  a name that could escape a root is refused (422), and a `ctm-managed` copy is never
 *          exportable (404).
 *   corrupt  an export whose bytes disagree with its own hashes is 502 and writes nothing.
 *   exclude  the per-machine plugin exclusion store round-trips, validates, and is what the push
 *          reads (`remote-machine-create`'s production dep resolves through it).
 *
 * The box and the hub are BOTH in-process here, wired with the real lib functions, and the transports
 * between them are the same shape lib/api/machines.js builds (so this file covers the exchange logic
 * without an HTTP listener — the route/status/auth coverage lives in
 * tests-integration/agent-bundles-route.test.js and tests-integration/api-machines.test.js).
 *
 * Every home and data dir is under ONE mkdtemp; the real `~/.claude`, `~/.agents`, `~/.codex` and this
 * machine's CTM data dir are never read or written. `now` is injected everywhere, so nothing sleeps.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const skillTransfer = require('../lib/agent-bundle/skill-transfer');
const build = require('../lib/agent-bundle/build');
const codexInstall = require('../lib/agent-bundle/codex-install');
const installer = require('../lib/coding-cli-skill-installer');

const { AgentSkillError } = skillTransfer;
const { MARKER_FILE, ROOT_RECORD_FILE, readRootRecord } = installer._internals;
const PEER_ID = 'hub-skill-transfer';
const NOW = 1_786_000_000_000; // injected clock: no assertion depends on the wall clock

let root = '';
let boxHome = '';
let hubHome = '';
let hubRealClaude = '';
let hubDataDir = '';
let boxDataDir = '';
let treesDir = '';

async function write(file, content, mode) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  if (mode != null) await fsp.chmod(file, mode);
  return file;
}

async function readOrNull(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error; // RETHROW: a real read fault must not read as "absent"
  }
}

async function statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error; // RETHROW: a real stat fault must not read as "absent"
  }
}

/**
 * The box the hub dials, as the two transports lib/api/machines.js builds — but calling the box's own
 * lib functions in-process instead of over a socket. A box failure is relayed as `{status, body}`,
 * exactly the shape `_fetchJson` returns, so the hub's error mapping is what is under test.
 */
function boxTransports(boxHomeDir = boxHome, boxData = boxDataDir) {
  return {
    async fetchExport({ agent, name }) {
      try {
        const body = await skillTransfer.exportBoxSkill({ homeDir: boxHomeDir, env: {}, agent, name });
        return { status: 200, body };
      } catch (error) {
        if (error instanceof AgentSkillError) return { status: error.status, body: { code: error.code } };
        throw error;
      }
    },
    async retire({ agent, name, expectHash }) {
      try {
        const body = await skillTransfer.retireBoxSkill({
          homeDir: boxHomeDir, env: {}, dataDir: boxData, agent, name, expectHash, now: () => NOW,
        });
        return { status: 200, body };
      } catch (error) {
        if (error instanceof AgentSkillError) return { status: error.status, body: { code: error.code } };
        throw error;
      }
    },
  };
}

function importFromBox({ agent, name, expectBoxHash, dataDir = hubDataDir, home = hubHome, transport = boxTransports() }) {
  return skillTransfer.importBoxSkillToHub({
    agent, name, expectBoxHash, dataDir, hubHomeDir: home, hubEnv: {}, now: () => NOW,
    fetchExport: transport.fetchExport, retire: transport.retire,
  });
}

async function assertRejects(operation, code, status) {
  let thrown = null;
  try {
    await operation();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected ${code} but nothing was thrown`);
  assert.equal(thrown.code, code);
  assert.equal(thrown.status, status);
  return thrown;
}

test.before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-agent-skill-transfer-'));
  boxHome = path.join(root, 'box-home');
  hubHome = path.join(root, 'hub-home');
  hubRealClaude = path.join(root, 'hub-claude-real');
  hubDataDir = path.join(root, 'hub-data');
  boxDataDir = path.join(root, 'box-data');
  treesDir = path.join(root, 'trees');
  await fsp.mkdir(hubDataDir, { recursive: true });
  await fsp.mkdir(boxDataDir, { recursive: true });
  await fsp.mkdir(path.join(hubHome), { recursive: true });

  // The hub's `.claude` is a SYMLINK to another directory — the Dropbox/`~/.claude` shape the
  // design calls the observed real one. The write must land through the symlink's TARGET.
  await fsp.mkdir(path.join(hubRealClaude, 'skills'), { recursive: true });
  await fsp.symlink(hubRealClaude, path.join(hubHome, '.claude'), 'dir');

  // The box's own work: an item the hub has never seen, an item the hub WILL already hold, an edited
  // copy of a hub install (below), and the managed installer's own skill.
  await write(path.join(boxHome, '.claude', 'skills', 'new-on-box', 'SKILL.md'), '# new on box\n\nbody\n');
  await write(path.join(boxHome, '.claude', 'skills', 'new-on-box', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);
  await write(path.join(boxHome, '.claude', 'skills', 'existing', 'SKILL.md'), '# box version\n');
  await write(path.join(boxHome, '.claude', 'skills', 'delegate', 'SKILL.md'), '# delegate: CTM managed\n');
  await write(path.join(boxHome, '.claude', 'skills', 'changing', 'SKILL.md'), '# at review time\n');
  await write(path.join(boxHome, '.claude', 'skills', 'corrupt-source', 'SKILL.md'), '# the hub must refuse a lie\n');

  // The hub already holds its OWN `existing` (different bytes) — the overwrite case.
  await write(path.join(hubRealClaude, 'skills', 'existing', 'SKILL.md'), '# hub version, keep a backup\n');
  await write(path.join(hubRealClaude, 'skills', 'existing', 'notes.txt'), 'hub notes\n');
});

/* ------------------------------------------------------------------------------------------------
 * ref validation
 * ---------------------------------------------------------------------------------------------- */

test('a name that could escape a directory is refused, and the three agents are the only ones', async () => {
  for (const name of ['../escape', 'a/b', '', '.', '..', 'x'.repeat(129)]) {
    await assertRejects(() => skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name }),
      'agent_skill_invalid', 422);
  }
  for (const agent of ['gemini', '', undefined]) {
    await assertRejects(() => skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent, name: 'new-on-box' }),
      'agent_skill_invalid', 422);
  }
});

test('a ctm-managed copy is never exportable, and an absent item is a 404', async () => {
  // `delegate` is MANAGED_SKILLS by name alone: the EXPORT says 404, never a 409 — it is
  // not an item that can be proposed for import, so the hub must never render it as one.
  await assertRejects(() => skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'delegate' }),
    'agent_skill_not_found', 404);
  await assertRejects(() => skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'nope' }),
    'agent_skill_not_found', 404);
  // The RETIRE leg names the refusal instead: whatever the hub believed, this copy is CTM's own release
  // and is never shipped away (409 agent_skill_managed).
  await assertRejects(() => skillTransfer.retireBoxSkill({
    homeDir: boxHome, env: {}, dataDir: boxDataDir, agent: 'claude', name: 'delegate', expectHash: 'sha256:x', now: () => NOW,
  }), 'agent_skill_managed', 409);
  // The refused retire left the managed copy exactly where it was.
  assert.equal(await readOrNull(path.join(boxHome, '.claude', 'skills', 'delegate', 'SKILL.md')), '# delegate: CTM managed\n');
});

/* ------------------------------------------------------------------------------------------------
 * Import into a SYMLINKED hub root, then the hub's own build sees it
 * ---------------------------------------------------------------------------------------------- */

test('an import writes through the hub root symlink and the hub build then reads the same item hash', async () => {
  const exported = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'new-on-box' });
  assert.equal(exported.agent, 'claude');
  assert.equal(exported.name, 'new-on-box');
  assert.ok(Array.isArray(exported.files) && exported.files.length === 2);
  assert.equal(exported.files[0].path, 'SKILL.md');
  // build.js's normalization: an exec bit is 0o555, anything else 0o444 — never a platform mode.
  assert.equal(exported.files.find((f) => f.path === 'scripts/run.sh').mode, 0o555);
  assert.equal(exported.files.find((f) => f.path === 'SKILL.md').mode, 0o444);

  const result = await importFromBox({ agent: 'claude', name: 'new-on-box', expectBoxHash: exported.itemHash });
  assert.equal(result.retired, true, 'the box copy stops shadowing the bundle');
  assert.ok(result.retiredTo && result.retiredTo.includes(path.join('agent-bundles', 'retired', 'claude')));
  assert.equal(result.backupDir, null, 'nothing was there to back up');

  // The bytes landed THROUGH the symlink (the real target), byte for byte.
  const installed = path.join(hubRealClaude, 'skills', 'new-on-box');
  assert.equal(await readOrNull(path.join(installed, 'SKILL.md')), '# new on box\n\nbody\n');
  assert.equal(await readOrNull(path.join(installed, 'scripts', 'run.sh')), '#!/bin/sh\necho hi\n');
  // Files the user edits: never a read-only mode.
  assert.equal((await fsp.stat(path.join(installed, 'SKILL.md'))).mode & 0o777, 0o644);
  assert.equal((await fsp.stat(path.join(installed, 'scripts', 'run.sh'))).mode & 0o111, 0o111);

  // The retired box copy is GONE from its skill root and PRESENT under the retired dir.
  assert.equal(await statOrNull(path.join(boxHome, '.claude', 'skills', 'new-on-box')), null);
  assert.equal(await readOrNull(path.join(result.retiredTo, 'SKILL.md')), '# new on box\n\nbody\n');

  // The hub's own builder now produces the item with the SAME hash the box exported (the whole point).
  const bundle = await build.buildAgentBundle({ targetPlatform: process.platform, homeDir: hubHome, env: {} });
  const item = bundle.items.find((entry) => entry.name === 'new-on-box');
  assert.ok(item, 'the hub build must include the imported item');
  assert.equal(item.itemHash, exported.itemHash);
  assert.equal(item.agent, 'claude');
});

/* ------------------------------------------------------------------------------------------------
 * Backup first, then swap
 * ---------------------------------------------------------------------------------------------- */

test('importing over an existing hub copy backs it up first, and the backup holds the OLD bytes', async () => {
  const exported = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'existing' });
  const result = await importFromBox({ agent: 'claude', name: 'existing', expectBoxHash: exported.itemHash });

  assert.ok(result.backupDir, 'an existing copy must be backed up');
  assert.ok(result.backupDir.startsWith(path.join(hubDataDir, 'skill-import-backups', 'claude')));
  assert.equal(await readOrNull(path.join(result.backupDir, 'SKILL.md')), '# hub version, keep a backup\n');
  assert.equal(await readOrNull(path.join(result.backupDir, 'notes.txt')), 'hub notes\n');

  const installed = path.join(hubRealClaude, 'skills', 'existing');
  assert.equal(await readOrNull(path.join(installed, 'SKILL.md')), '# box version\n');
  assert.equal(await statOrNull(path.join(installed, 'notes.txt')), null, 'the box copy replaces, never merges');
  // No staging or replaced directory survives the swap.
  const leftovers = (await fsp.readdir(path.join(hubRealClaude, 'skills'))).filter((n) => n.startsWith('.'));
  assert.deepEqual(leftovers, []);
});

/* ------------------------------------------------------------------------------------------------
 * Changed since review, on both legs, writing nothing
 * ---------------------------------------------------------------------------------------------- */

test('a box copy that changed after review is refused on both legs and nothing is written', async () => {
  const reviewed = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'changing' });
  // The box edits its copy after the review.
  await write(path.join(boxHome, '.claude', 'skills', 'changing', 'SKILL.md'), '# edited after review\n');

  await assertRejects(() => importFromBox({ agent: 'claude', name: 'changing', expectBoxHash: reviewed.itemHash }),
    'agent_skill_changed_since_review', 409);
  assert.equal(await statOrNull(path.join(hubRealClaude, 'skills', 'changing')), null, 'nothing written on the hub');

  await assertRejects(() => skillTransfer.retireBoxSkill({
    homeDir: boxHome, env: {}, dataDir: boxDataDir, agent: 'claude', name: 'changing',
    expectHash: reviewed.itemHash, now: () => NOW,
  }), 'agent_skill_changed_since_review', 409);
  // The refused retire left the box's edited copy exactly where it was.
  assert.equal(await readOrNull(path.join(boxHome, '.claude', 'skills', 'changing', 'SKILL.md')), '# edited after review\n');
});

/* ------------------------------------------------------------------------------------------------
 * corrupt export — 502, nothing written
 * ---------------------------------------------------------------------------------------------- */

test('an export whose bytes disagree with its own hashes is 502 and writes nothing', async () => {
  const good = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'claude', name: 'corrupt-source' });
  const tampered = JSON.parse(JSON.stringify(good));
  const first = Buffer.from(tampered.files[0].contentBase64, 'base64');
  first[0] = first[0] === 0x23 ? 0x24 : 0x23; // one flipped byte; the recorded sha256 no longer matches
  tampered.files[0].contentBase64 = first.toString('base64');

  await assertRejects(() => importFromBox({
    agent: 'claude', name: 'corrupt-target', expectBoxHash: tampered.itemHash,
    transport: { fetchExport: async () => ({ status: 200, body: tampered }), retire: null },
  }), 'agent_skill_export_corrupt', 502);
  assert.equal(await statOrNull(path.join(hubRealClaude, 'skills', 'corrupt-target')), null);

  // A body that lies about its own ITEM hash (every file individually consistent) is the same fault.
  const rehashed = JSON.parse(JSON.stringify(good));
  rehashed.itemHash = `sha256:${'0'.repeat(64)}`;
  await assertRejects(() => importFromBox({
    agent: 'claude', name: 'corrupt-target', expectBoxHash: rehashed.itemHash,
    transport: { fetchExport: async () => ({ status: 200, body: rehashed }), retire: null },
  }), 'agent_skill_export_corrupt', 502);
});

test('a box that cannot be reached is 502, and a missing box copy is 404', async () => {
  await assertRejects(() => importFromBox({
    agent: 'claude', name: 'corrupt-source', expectBoxHash: 'sha256:x',
    transport: { fetchExport: async () => { throw new Error('ECONNREFUSED'); }, retire: null },
  }), 'agent_skill_box_unreachable', 502);
  await assertRejects(() => importFromBox({
    agent: 'claude', name: 'corrupt-source', expectBoxHash: 'sha256:x',
    transport: { fetchExport: async () => ({ status: 0, body: null }), retire: null },
  }), 'agent_skill_box_unreachable', 502);
  await assertRejects(() => importFromBox({
    agent: 'claude', name: 'corrupt-source', expectBoxHash: 'sha256:x',
    transport: { fetchExport: async () => ({ status: 404, body: { code: 'agent_skill_not_found' } }), retire: null },
  }), 'agent_skill_not_found', 404);
});

/* ------------------------------------------------------------------------------------------------
 * the marker retire — the hub's next Codex install re-creates the pristine copy
 * ---------------------------------------------------------------------------------------------- */

test('retiring an edited agent-bundle copy drops its record entry, so the next Codex install re-creates it', async () => {
  const treeHashHex = 'c0ffee'.repeat(0) + 'a1b2c3d4'.repeat(8);
  const treeDir = path.join(treesDir, treeHashHex);
  await write(path.join(treeDir, 'codex', 'marked', 'SKILL.md'), '# pristine marked\n');
  const boxCodexRoot = path.join(boxHome, '.agents', 'skills');

  // An install of this hub's tree, through the REAL apply path (marker + root record written).
  const plan = await codexInstall.planBundleCodexInstall(treeDir, {
    hubPeerId: PEER_ID, homeDir: boxHome, isPrimary: true, realHome: boxHome,
  });
  await codexInstall.applyBundleCodexInstall(plan, {
    hubPeerId: PEER_ID, treeHash: `sha256:${treeHashHex}`, now: () => new Date(NOW),
  });
  assert.equal(await readOrNull(path.join(boxCodexRoot, 'marked', 'SKILL.md')), '# pristine marked\n');
  assert.ok(await statOrNull(path.join(boxCodexRoot, 'marked', MARKER_FILE)), 'the install wrote its marker');
  assert.ok((await readRootRecord(boxCodexRoot)).skills.marked, 'and its root-record entry');

  // The box edits that copy: it is box work now (managed === null), so it is exportable and retirable.
  await write(path.join(boxCodexRoot, 'marked', 'SKILL.md'), '# edited by the box\n');
  const exported = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'codex', name: 'marked' });

  const retired = await skillTransfer.retireBoxSkill({
    homeDir: boxHome, env: {}, dataDir: boxDataDir, agent: 'codex', name: 'marked',
    expectHash: exported.itemHash, now: () => NOW,
  });
  assert.equal(await readOrNull(path.join(retired.retiredTo, 'SKILL.md')), '# edited by the box\n');
  assert.equal(await statOrNull(path.join(boxCodexRoot, 'marked')), null);
  // The record entry is gone — without that, the next install would read the missing target as a USER
  // DELETION (`removed`) and leave the box without the hub's copy forever.
  const recordAfter = await readRootRecord(boxCodexRoot);
  assert.ok(!recordAfter || !recordAfter.skills || !Object.hasOwn(recordAfter.skills, 'marked'));

  const replan = await codexInstall.planBundleCodexInstall(treeDir, {
    hubPeerId: PEER_ID, homeDir: boxHome, isPrimary: true, realHome: boxHome,
  });
  assert.equal(replan.plans.find((entry) => entry.name === 'marked').action, 'create');
  await codexInstall.applyBundleCodexInstall(replan, {
    hubPeerId: PEER_ID, treeHash: `sha256:${treeHashHex}`, now: () => new Date(NOW + 60_000),
  });
  assert.equal(await readOrNull(path.join(boxCodexRoot, 'marked', 'SKILL.md')), '# pristine marked\n');
});

/* ------------------------------------------------------------------------------------------------
 * per-machine plugin exclusions
 * ---------------------------------------------------------------------------------------------- */

test('the per-machine plugin exclusion store round-trips and validates its input', async () => {
  const dataDir = path.join(root, 'exclude-data');
  skillTransfer._resetExcludePluginsCacheForTests();

  assert.deepEqual(skillTransfer.excludePluginsFor(dataDir, 'box-1'), [], 'no file yet means nothing excluded');

  // Deduped + sorted, and written as ONE hub-side file.
  assert.deepEqual(await skillTransfer.setExcludePlugins(dataDir, 'box-1', ['zeta', 'alpha', 'alpha']), ['alpha', 'zeta']);
  const file = path.join(dataDir, skillTransfer.EXCLUDE_FILE);
  const stored = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(stored.schema, 1);
  assert.deepEqual(stored.machines, { 'box-1': ['alpha', 'zeta'] });

  // Cached in memory, and re-read per data dir (a second hub dir is a second file).
  assert.deepEqual(skillTransfer.excludePluginsFor(dataDir, 'box-1'), ['alpha', 'zeta']);
  assert.deepEqual(skillTransfer.excludePluginsFor(dataDir, 'box-2'), []);
  assert.deepEqual(skillTransfer.excludePluginsFor(path.join(root, 'other-data'), 'box-1'), []);
  skillTransfer._resetExcludePluginsCacheForTests();
  assert.deepEqual(skillTransfer.excludePluginsFor(dataDir, 'box-1'), [], 'an unloaded store reads as nothing excluded');
  await skillTransfer.loadExcludePlugins(dataDir);
  assert.deepEqual(skillTransfer.excludePluginsFor(dataDir, 'box-1'), ['alpha', 'zeta'], 'a fresh (async) load sees the file');

  for (const bad of [null, 'alpha', { alpha: true }, [1], [''], ['x'.repeat(201)]]) {
    await assertRejects(() => skillTransfer.setExcludePlugins(dataDir, 'box-1', bad), 'exclude_plugins_invalid', 422);
  }
  await assertRejects(() => skillTransfer.setExcludePlugins(dataDir, '', ['alpha']), 'agent_skill_invalid', 422);
});

/* ------------------------------------------------------------------------------------------------
 * The dsh target: $DSH_HOME/skills (default ~/.dsh/skills)
 * ---------------------------------------------------------------------------------------------- */

test('the dsh hub root is $DSH_HOME/skills, defaults to ~/.dsh/skills, and leaves its neighbours alone', async () => {
  // macOS: os.tmpdir() is /var/... while its realpath is /private/var/... — resolveHubSkillsRoot
  // realpaths an EXISTING root, so every expectation here is built from the resolved parent.
  const realRoot = await fsp.realpath(root);

  const dshHome = path.join(root, 'hub-dsh-root');
  await fsp.mkdir(path.join(dshHome, 'skills'), { recursive: true });
  assert.equal(await skillTransfer.resolveHubSkillsRoot('dsh', hubHome, { DSH_HOME: dshHome }),
    path.join(realRoot, 'hub-dsh-root', 'skills'));

  await fsp.mkdir(path.join(hubHome, '.dsh', 'skills'), { recursive: true });
  assert.equal(await skillTransfer.resolveHubSkillsRoot('dsh', hubHome, {}),
    path.join(realRoot, 'hub-home', '.dsh', 'skills'), 'no $DSH_HOME means ~/.dsh/skills');

  // The two pre-existing agents still resolve exactly where they did (Claude through its symlink).
  await fsp.mkdir(path.join(hubHome, '.agents', 'skills'), { recursive: true });
  assert.equal(await skillTransfer.resolveHubSkillsRoot('codex', hubHome, {}),
    path.join(realRoot, 'hub-home', '.agents', 'skills'));
  assert.equal(await skillTransfer.resolveHubSkillsRoot('claude', hubHome, {}),
    path.join(realRoot, 'hub-claude-real', 'skills'));
});

test('a dsh import writes $DSH_HOME/skills/<name>/SKILL.md and nothing under ~/.claude', async () => {
  const realRoot = await fsp.realpath(root);
  const dshHome = path.join(root, 'import-dsh-home');
  const dshSkills = path.join(dshHome, 'skills');
  await fsp.mkdir(dshSkills, { recursive: true });

  // Box work: a dsh skill the box authored under its own $DSH_HOME/skills.
  await write(path.join(boxHome, '.dsh', 'skills', 'dsh-box-item', 'SKILL.md'), '# dsh box item\n\nbody\n');
  await write(path.join(boxHome, '.dsh', 'skills', 'dsh-box-item', 'run.sh'), '#!/bin/sh\necho dsh\n', 0o755);

  const claudeRoot = path.join(hubRealClaude, 'skills');
  const claudeBefore = (await fsp.readdir(claudeRoot)).sort();

  const exported = await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent: 'dsh', name: 'dsh-box-item' });
  assert.equal(exported.agent, 'dsh');
  assert.equal(exported.name, 'dsh-box-item');

  const result = await skillTransfer.importBoxSkillToHub({
    agent: 'dsh', name: 'dsh-box-item', expectBoxHash: exported.itemHash, dataDir: hubDataDir,
    hubHomeDir: hubHome, hubEnv: { DSH_HOME: dshHome, HOME: hubHome },
    fetchExport: async ({ agent, name }) => ({
      status: 200, body: await skillTransfer.exportBoxSkill({ homeDir: boxHome, env: {}, agent, name }),
    }),
    retire: null, now: () => NOW,
  });
  assert.equal(result.importedTo, path.join(realRoot, 'import-dsh-home', 'skills', 'dsh-box-item'));
  assert.equal(result.backupDir, null, 'the hub held no dsh copy to back up');

  assert.equal(await readOrNull(path.join(dshSkills, 'dsh-box-item', 'SKILL.md')), '# dsh box item\n\nbody\n');
  assert.equal((await fsp.stat(path.join(dshSkills, 'dsh-box-item', 'run.sh'))).mode & 0o111, 0o111);

  // Nothing landed under the hub's ~/.claude (or a ~/.codex the dsh branch must never invent).
  assert.deepEqual((await fsp.readdir(claudeRoot)).sort(), claudeBefore, '~/.claude is untouched');
  assert.equal(await statOrNull(path.join(hubHome, '.codex')), null);
  assert.equal(await statOrNull(path.join(hubHome, '.dsh', 'skills', 'dsh-box-item')), null,
    'the default dsh root stays empty — $DSH_HOME was set');
});

test('the machine row surfaces excludePlugins, and a row with nothing else still gets a block', async () => {
  const dataDir = path.join(root, 'row-exclude-data');
  await skillTransfer.setExcludePlugins(dataDir, 'box-row', ['plugin-x']);
  skillTransfer._resetExcludePluginsCacheForTests();
  // Re-read through a fresh cache so this test does not rely on another test's write.
  await skillTransfer.loadExcludePlugins(dataDir);
  const machines = require('../lib/machine-registry');
  machines._resetMachineRegistryStateForTests();
  const db = {
    listMachineRows: () => [{
      instanceId: 'box-row', displayName: 'row', url: 'http://box:3556', urls: [], enabled: 1,
      health: 'reachable', healthDetail: '', lastSeenAt: NOW,
    }],
  };
  const view = machines.listMachines({ db, excludePluginsFor: (id) => skillTransfer.excludePluginsFor(dataDir, id) });
  assert.deepEqual(view.machines[0].skills, {
    sentTreeHash: null, sentAt: 0, sentCount: 0, heldBack: [], pushError: null, pushTimings: null, plugins: [],
    onBox: null, checkedAt: null, excludePlugins: ['plugin-x'],
  });
  // And the earlier contract holds: nothing pushed, nothing read, nothing excluded ⇒ no block at all.
  const bare = machines.listMachines({ db });
  assert.equal(bare.machines[0].skills, null);
});
