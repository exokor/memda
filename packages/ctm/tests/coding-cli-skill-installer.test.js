'use strict';

// Unit tests for lib/coding-cli-skill-installer.js -- the content-fingerprint installer for
// managed coding-CLI skills. Every test gets its own temp home via withTestHome(t) and passes
// homeDir, env:{} (so a caller's CODEX_HOME / CLAUDE_CONFIG_DIR can never leak in) and realHome
// explicitly: nothing here can touch the real ~/.claude or ~/.codex.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { withTestHome } = require('./helpers/lib-test-home');
const { gitTemplateText } = require('./helpers/delegate-template-history');
const installer = require('../lib/coding-cli-skill-installer');

const { sha256 } = installer._internals;
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TEMPLATE_DIR = path.join(REPO_ROOT, 'packages', 'agent', 'skills', '_templates', 'delegate-worker');
const BUNDLED_VERSION = fs.readFileSync(path.join(TEMPLATE_DIR, 'VERSION'), 'utf8').trim();
// The template an agent's copy is read from is TEMPLATE_AGENT[agent] (dsh reads Claude Code's
// skill format, so `bundled('dsh')` is the claude text until a dsh-specific template lands).
const bundled = (agent) => fs.readFileSync(
  path.join(TEMPLATE_DIR, 'templates', installer._internals.templateAgentFor(agent), 'SKILL.md'),
);

// ---- helpers ----------------------------------------------------------------------------------

/** A per-test world: a fake HOME (`home`) and a separate fake "real home" (`realHome`). */
function world(t) {
  const { home, dataDir } = withTestHome(t);
  const base = { homeDir: home, env: {}, realHome: dataDir };
  // The home dir each agent's root resolves under with `env: {}` (dsh: $DSH_HOME, default ~/.dsh).
  const dotDir = (agent) => (agent === 'claude' ? '.claude' : agent === 'dsh' ? '.dsh' : '.codex');
  return {
    home,
    realHome: dataDir,
    base,
    root: (agent) => path.join(home, dotDir(agent), 'skills'),
    dir: (agent) => path.join(home, dotDir(agent), 'skills', 'delegate'),
    plan: (agent, extra = {}) => installer.planSkillInstall(agent, 'delegate', { ...base, ...extra }),
    apply: (plan, extra = {}) => installer.applySkillInstall(plan, { ...base, ...extra }),
  };
}

const schema1 = (version) => ({
  name: 'delegate', version, installedAt: '2026-09-27T15:18:42.933Z', source: 'ctm-coding-cli-skill-installer',
});
const schema2 = (text, version) => ({
  schema: 2, name: 'delegate', version, sha256: sha256(text), installedAt: '2026-09-27T15:18:42.933Z',
  updatedAt: '2026-09-27T15:18:42.933Z', updatedBy: 'user', previousVersion: null, source: 'ctm-coding-cli-skill-installer',
});

async function seed(dir, { text, marker } = {}) {
  await fsp.mkdir(dir, { recursive: true });
  if (text !== undefined) await fsp.writeFile(path.join(dir, 'SKILL.md'), text);
  if (marker !== undefined) await fsp.writeFile(path.join(dir, '.ctm-managed'), JSON.stringify(marker, null, 2) + '\n');
}

/** Bytes of a template as committed at `commit`, or null when git / the commit is unavailable. */
const gitText = gitTemplateText;

/** An older pristine copy: the real 3.0.0 text under a schema-1 marker when git has it, otherwise a
 *  synthetic text made pristine by a schema-2 marker (same classification path: a known hash). */
function oldCopy(agent) {
  const real = gitText('0a1b2c3d4', agent);
  if (real) return { text: real, marker: schema1('3.0.0'), version: '3.0.0' };
  const text = Buffer.from(`synthetic old ${agent} copy\n`);
  return { text, marker: schema2(text, '1.0.0'), version: '1.0.0' };
}

const edited = (agent) => Buffer.concat([bundled(agent), Buffer.from('\nlocal tweak by the user\n')]);
const read = (file) => fsp.readFile(file);
const names = (dir) => fs.readdirSync(dir).sort();

// ---- fleet-sync is a managed skill again -------------------------------------------
// An earlier release introduced the second managed skill (fleet-sync); a later one
// took it out (its body was tools-repo-only), and the current release
// put it back with a template that drives
// CTM's own `land` CLI. Everything that keyed off "the one skill" must handle several: the same
// roots/marker/root-record rules apply per skill, and delegate's own behavior is unchanged. One
// deviation from the original wording is deliberate and asserted below: mode `boot` may
// only apply `update`, so boot never CREATES the copy (the create path is `install`/`user`, exactly as
// for delegate).

const FLEET_TEMPLATE_DIR = path.join(REPO_ROOT, 'packages', 'agent', 'skills', '_templates', 'fleet-sync');
const FLEET_VERSION = fs.readFileSync(path.join(FLEET_TEMPLATE_DIR, 'VERSION'), 'utf8').trim();
const fleetBundled = (agent) => fs.readFileSync(
  path.join(FLEET_TEMPLATE_DIR, 'templates', installer._internals.templateAgentFor(agent), 'SKILL.md'),
);
const fleetDir = (w, agent) => path.join(w.root(agent), 'fleet-sync');
const fleetPlan = (w, agent, extra = {}) => installer.planSkillInstall(agent, 'fleet-sync', { ...w.base, ...extra });
const fleetApply = (w, plan, extra = {}) => installer.applySkillInstall(plan, { ...w.base, ...extra });
const fleetMarker = (text, version) => ({
  schema: 2, name: 'fleet-sync', version, sha256: sha256(text), installedAt: '2026-09-27T15:18:42.933Z',
  updatedAt: '2026-09-27T15:18:42.933Z', updatedBy: 'user', previousVersion: null, source: 'ctm-coding-cli-skill-installer',
});
const readJson = async (file) => JSON.parse(await fsp.readFile(file, 'utf8'));

/** Put the on-disk state for one action in the claude skill dir. */
async function setupAction(w, action) {
  const dir = w.dir('claude');
  const text = Buffer.from('custom text\n');
  switch (action) {
    case 'create': return;
    case 'removed':
      await fsp.mkdir(w.root('claude'), { recursive: true });
      await fsp.writeFile(path.join(w.root('claude'), installer._internals.ROOT_RECORD_FILE), JSON.stringify({
        schema: 1, source: 'x', skills: { delegate: { firstInstalledAt: 'x', lastVersion: '3.0.0', lastSha256: 'x', lastWrittenAt: 'x', lastWrittenBy: 'user' } },
      }));
      return;
    case 'conflict': return seed(dir, { text: 'my own skill\n' });
    case 'edited': return seed(dir, { text: edited('claude'), marker: schema1('3.7.0') });
    case 'noop': return seed(dir, { text: bundled('claude'), marker: schema1(BUNDLED_VERSION) });
    case 'newer': return seed(dir, { text, marker: schema2(text, '99.0.0') });
    case 'update': return seed(dir, { text, marker: schema2(text, '1.0.0') });
    default: throw new Error(action);
  }
}

// ---- classification, one case per row -----------------------------------------------------------

test('create: nothing on disk and no root record', async (t) => {
  const w = world(t);
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'create');
  assert.equal(plan.installedVersion, null);
  assert.equal(plan.bundledVersion, BUNDLED_VERSION);
  assert.equal(plan.bundledSha256, sha256(bundled('claude')));
  assert.equal(plan.diskSha256, null);
  assert.equal(plan.marker, null);
  assert.equal(plan.writeAllowed, true);
  assert.equal(plan.root, w.root('claude'));
  assert.equal(plan.targetDir, w.dir('claude'));
  assert.equal(plan.targetFile, path.join(w.dir('claude'), 'SKILL.md'));
  assert.ok(plan.targetDir.startsWith(w.home), 'the root resolves against the injected home, never the real one');
});

test('removed: SKILL.md absent but the root record remembers the skill', async (t) => {
  const w = world(t);
  await setupAction(w, 'removed');
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'removed');
  assert.equal(plan.installedVersion, null);
  assert.equal(plan.record.lastVersion, '3.0.0');
});

test('conflict: SKILL.md without a usable marker is user-authored', async (t) => {
  const w = world(t);
  await setupAction(w, 'conflict');
  assert.equal((await w.plan('claude')).action, 'conflict');
  const dir = w.dir('claude');
  // A marker for another skill, an unparsable marker and a non-object marker are not proof of ownership.
  await fsp.writeFile(path.join(dir, '.ctm-managed'), JSON.stringify({ name: 'other', version: '1.0.0' }));
  assert.equal((await w.plan('claude')).action, 'conflict');
  await fsp.writeFile(path.join(dir, '.ctm-managed'), '{not json');
  assert.equal((await w.plan('claude')).action, 'conflict');
  await fsp.writeFile(path.join(dir, '.ctm-managed'), '[1,2]');
  assert.equal((await w.plan('claude')).action, 'conflict');
  const plan = await w.plan('claude');
  assert.equal(plan.installedVersion, null);
  assert.equal((await w.apply(plan, { mode: 'user' })).skipped, 'not_allowed_in_mode');
  assert.equal((await read(path.join(dir, 'SKILL.md'))).toString(), 'my own skill\n');
});

test('edited: a managed copy whose bytes are not a known text', async (t) => {
  const w = world(t);
  await setupAction(w, 'edited');
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'edited');
  assert.equal(plan.installedVersion, '3.7.0', 'an edited copy reports the marker version');
});

test('noop: the bundled text, whatever version a schema-1 marker claims', async (t) => {
  const w = world(t);
  const dir = w.dir('claude');
  await seed(dir, { text: bundled('claude'), marker: schema1('1.0.0') });
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'noop');
  assert.equal(plan.installedVersion, BUNDLED_VERSION);
  const before = fs.statSync(plan.targetFile).mtimeMs;
  const result = await w.apply(plan, { mode: 'user' });
  assert.deepEqual([result.written, result.action, result.skipped], [false, 'noop', null]);
  assert.equal(fs.statSync(plan.targetFile).mtimeMs, before, 'noop must not rewrite the file');
});

test('newer: a pristine copy written by a later release is never downgraded', async (t) => {
  const w = world(t);
  await setupAction(w, 'newer');
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'newer');
  assert.equal(plan.installedVersion, '99.0.0');
  assert.equal((await w.apply(plan, { mode: 'user' })).skipped, 'not_allowed_in_mode');
  assert.equal((await read(plan.targetFile)).toString(), 'custom text\n');
});

test('update: a pristine older text, including same-version different text', async (t) => {
  const w = world(t);
  await setupAction(w, 'update');
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'update');
  assert.equal(plan.installedVersion, '1.0.0');
  // Same version as the bundle but a different (once released) text still updates.
  const text = Buffer.from('same version, other text\n');
  await seed(w.dir('claude'), { text, marker: schema2(text, BUNDLED_VERSION) });
  const same = await w.plan('claude');
  assert.equal(same.action, 'update');
  assert.equal(same.installedVersion, BUNDLED_VERSION);
});

test('plan fields: unknown agent / skill name throw; "exe" is not a managed skill', async (t) => {
  const w = world(t);
  await assert.rejects(w.plan('gemini'), /Unknown skill-install agent/);
  await assert.rejects(installer.planSkillInstall('claude', 'not-a-real-skill', w.base), /No bundled template/);
  await assert.rejects(installer.planSkillInstall('claude', 'exe', w.base), /No bundled template/);
  await assert.rejects(installer.planSkillInstall('claude', 'constructor', w.base), /No bundled template/);
  // `fleet-sync` is managed again. Its
  // legacy row is gone because the retirement sweep walks MANAGED_SKILLS U LEGACY_MANAGED_NAMES, so the
  // copies CTM shipped under that name are still classified and retired (the fleet-sync lifecycle
  // cases below keep asserting exactly that).
  assert.deepEqual(installer.MANAGED_SKILLS, { delegate: 'delegate-worker', sa: 'super-agent', 'fleet-sync': 'fleet-sync' });
  assert.deepEqual(installer.LEGACY_MANAGED_NAMES, { 'super-agent': 'super-agent' });
  assert.deepEqual([...installer.MANAGED_AGENTS], ['claude', 'codex', 'dsh']);
});

test('codex copy installs under the codex root, independent of claude, without Claude-only frontmatter', async (t) => {
  const w = world(t);
  const plan = await w.plan('codex');
  assert.equal(plan.action, 'create');
  assert.ok(plan.targetDir.endsWith(path.join('.codex', 'skills', 'delegate')));
  const result = await w.apply(plan, { mode: 'user' });
  assert.equal(result.written, true);
  assert.ok(!fs.existsSync(path.join(w.home, '.claude')), 'must not touch ~/.claude for a codex-only plan');
  assert.doesNotMatch((await read(plan.targetFile)).toString(), /user-invocable/);
});

test('installing "delegate" never touches a pre-existing user-authored "exe" skill', async (t) => {
  const w = world(t);
  const exeDir = path.join(w.root('codex'), 'exe');
  await seed(exeDir, { text: '---\nname: exe\ndescription: my own version\n---\nmine.\n' });
  const before = fs.statSync(path.join(exeDir, 'SKILL.md'));
  const result = await w.apply(await w.plan('codex'), { mode: 'user' });
  assert.equal(result.written, true);
  assert.ok(fs.existsSync(path.join(w.dir('codex'), 'SKILL.md')));
  assert.match((await read(path.join(exeDir, 'SKILL.md'))).toString(), /mine\./);
  assert.equal(fs.statSync(path.join(exeDir, 'SKILL.md')).mtimeMs, before.mtimeMs);
  assert.deepEqual(names(exeDir), ['SKILL.md'], 'no marker or backup is ever written into exe');
});

test('create writes marker (schema 2) + SKILL.md + root record, no temp leftovers', async (t) => {
  const w = world(t);
  const plan = await w.plan('claude');
  const result = await w.apply(plan, { mode: 'user' });
  assert.deepEqual([result.written, result.action, result.skipped, result.backupPath], [true, 'create', null, null]);
  assert.equal(result.version, BUNDLED_VERSION);
  const bytes = await read(plan.targetFile);
  assert.ok(bytes.equals(bundled('claude')), 'installed bytes equal the bundled bytes');
  const marker = JSON.parse(await read(path.join(plan.targetDir, '.ctm-managed'), 'utf8'));
  assert.equal(marker.schema, 2);
  assert.equal(marker.name, 'delegate');
  assert.equal(marker.version, BUNDLED_VERSION);
  assert.equal(marker.sha256, sha256(bytes));
  assert.equal(marker.updatedBy, 'user');
  assert.equal(marker.previousVersion, null);
  assert.equal(marker.source, 'ctm-coding-cli-skill-installer');
  assert.ok(!Number.isNaN(Date.parse(marker.installedAt)) && !Number.isNaN(Date.parse(marker.updatedAt)));
  const record = JSON.parse(await read(path.join(w.root('claude'), '.ctm-managed-skills.json'), 'utf8'));
  assert.equal(record.skills.delegate.lastVersion, BUNDLED_VERSION);
  assert.equal(record.skills.delegate.lastSha256, sha256(bytes));
  assert.equal(record.skills.delegate.lastWrittenBy, 'user');
  assert.deepEqual(names(plan.targetDir), ['.ctm-managed', 'SKILL.md']);
  assert.deepEqual(names(w.root('claude')), ['.ctm-managed-skills.json', 'delegate']);
  assert.equal((await w.plan('claude')).action, 'noop');
});

test('a corrupt root record is treated as absent and rewritten, with one log line', async (t) => {
  const w = world(t);
  await fsp.mkdir(w.root('claude'), { recursive: true });
  await fsp.writeFile(path.join(w.root('claude'), '.ctm-managed-skills.json'), '{oops');
  const lines = [];
  const plan = await w.plan('claude', { log: (l) => lines.push(l) });
  assert.equal(plan.action, 'create');
  await w.apply(plan, { mode: 'user', log: (l) => lines.push(l) });
  assert.ok(lines.length <= 1, `at most one warning per process, got ${lines.length}`);
  const record = JSON.parse(await read(path.join(w.root('claude'), '.ctm-managed-skills.json'), 'utf8'));
  assert.ok(record.skills.delegate);
});

// ---- field copies -------------------------------------------------------------------------------

for (const agent of ['claude', 'codex']) {
  test(`field copy (${agent}): schema-1 marker + the exact 3.0.0 text plans update; boot rewrites it as schema 2`, async (t) => {
    const w = world(t);
    const old = gitText('0a1b2c3d4', agent);
    if (!old) return t.skip('git show 0a1b2c3d4 unavailable (shallow clone?)');
    await seed(w.dir(agent), { text: old, marker: schema1('3.0.0') });
    const plan = await w.plan(agent);
    assert.equal(plan.action, 'update');
    assert.equal(plan.installedVersion, '3.0.0');
    const result = await w.apply(plan, { mode: 'boot' });
    assert.equal(result.written, true);
    const marker = JSON.parse(await read(path.join(w.dir(agent), '.ctm-managed'), 'utf8'));
    assert.equal(marker.schema, 2);
    assert.equal(marker.previousVersion, '3.0.0');
    assert.equal(marker.updatedBy, 'boot');
    assert.equal(marker.installedAt, '2026-09-27T15:18:42.933Z', 'installedAt is carried over');
    const bytes = await read(plan.targetFile);
    assert.equal(marker.sha256, sha256(bytes));
    assert.ok(bytes.equals(bundled(agent)));
    assert.equal((await w.plan(agent)).action, 'noop');
  });

  test(`(${agent}): the same 3.0.0 text plus one edited line is edited, not update`, async (t) => {
    const w = world(t);
    const old = gitText('0a1b2c3d4', agent);
    if (!old) return t.skip('git show 0a1b2c3d4 unavailable (shallow clone?)');
    await seed(w.dir(agent), { text: Buffer.concat([old, Buffer.from('one more line\n')]), marker: schema1('3.0.0') });
    const plan = await w.plan(agent);
    assert.equal(plan.action, 'edited');
    assert.equal((await w.apply(plan, { mode: 'boot' })).written, false);
  });

  test(`same-version re-text (${agent}): schema-1 marker 3.8.0 + the 1a2b3c4d5 text is update, not noop`, async (t) => {
    const w = world(t);
    const older = gitText('1a2b3c4d5', agent);
    if (!older) return t.skip('git show 1a2b3c4d5 unavailable (shallow clone?)');
    if (older.equals(bundled(agent))) return t.skip(`the 1a2b3c4d5 ${agent} text equals the current bundle, so there is no re-text to deliver`);
    await seed(w.dir(agent), { text: older, marker: schema1('3.8.0') });
    const plan = await w.plan(agent);
    assert.equal(plan.action, 'update');
    assert.equal(plan.installedVersion, '3.8.0');
    assert.equal((await w.apply(plan, { mode: 'boot' })).written, true);
    assert.ok((await read(plan.targetFile)).equals(bundled(agent)));
  });
}

// ---- mode x action matrix -----------------------------------------------------------------

const ACTIONS = ['create', 'removed', 'conflict', 'edited', 'noop', 'newer', 'update'];

// expected[mode][action] = null (nothing to write) | true (written) | the skipped reason
const MATRIX = {
  boot: { create: 'not_allowed_in_mode', removed: 'not_allowed_in_mode', conflict: 'not_allowed_in_mode', edited: 'not_allowed_in_mode', noop: null, newer: 'not_allowed_in_mode', update: true },
  install: { create: 'mcp_not_configured', removed: 'not_allowed_in_mode', conflict: 'not_allowed_in_mode', edited: 'not_allowed_in_mode', noop: null, newer: 'not_allowed_in_mode', update: true },
  user: { create: true, removed: true, conflict: 'not_allowed_in_mode', edited: 'not_allowed_in_mode', noop: null, newer: 'not_allowed_in_mode', update: true },
};

for (const [mode, row] of Object.entries(MATRIX)) {
  for (const action of ACTIONS) {
    test(`${mode} x ${action}`, async (t) => {
      const w = world(t);
      await setupAction(w, action);
      const plan = await w.plan('claude');
      assert.equal(plan.action, action);
      const snapshot = async () => (fs.existsSync(plan.targetFile) ? (await read(plan.targetFile)).toString('base64') : null);
      const before = await snapshot();
      const result = await w.apply(plan, { mode });
      const want = row[action];
      assert.equal(result.action, action);
      if (want === true) {
        assert.equal(result.written, true);
        assert.equal(result.skipped, null);
        assert.ok((await read(plan.targetFile)).equals(bundled('claude')));
      } else {
        assert.equal(result.written, false);
        assert.equal(result.skipped, want);
        assert.equal(await snapshot(), before, 'a skipped apply leaves SKILL.md byte-identical');
      }
    });
  }
}

test('install mode creates only where isMcpConfigured(agent) === true', async (t) => {
  const w = world(t);
  const plan = await w.plan('claude');
  assert.equal((await w.apply(plan, { mode: 'install', isMcpConfigured: () => false })).skipped, 'mcp_not_configured');
  assert.equal((await w.apply(plan, { mode: 'install', isMcpConfigured: () => 'yes' })).skipped, 'mcp_not_configured', 'only a strict true counts');
  assert.ok(!fs.existsSync(plan.targetFile));
  const asked = [];
  const result = await w.apply(plan, { mode: 'install', isMcpConfigured: (agent) => { asked.push(agent); return true; } });
  assert.equal(result.written, true);
  assert.deepEqual(asked, ['claude']);
  assert.equal(JSON.parse(await read(path.join(plan.targetDir, '.ctm-managed'), 'utf8')).updatedBy, 'install');
});

test('user mode replaces an edited copy only with overwrite === "edited"', async (t) => {
  const w = world(t);
  await setupAction(w, 'edited');
  const plan = await w.plan('claude');
  assert.equal((await w.apply(plan, { mode: 'user', overwrite: 'nope' })).skipped, 'not_allowed_in_mode');
  assert.equal((await w.apply(plan, { mode: 'boot', overwrite: 'edited' })).skipped, 'not_allowed_in_mode');
  assert.equal((await w.apply(plan, { mode: 'install', overwrite: 'edited' })).skipped, 'not_allowed_in_mode');
  assert.ok((await read(plan.targetFile)).equals(edited('claude')));
  assert.equal((await w.apply(plan, { mode: 'user', overwrite: 'edited' })).written, true);
});

test('mode is required and validated', async (t) => {
  const w = world(t);
  const plan = await w.plan('claude');
  await assert.rejects(installer.applySkillInstall(plan, w.base), TypeError);
  await assert.rejects(installer.applySkillInstall(plan, { ...w.base, mode: 'sudo' }), TypeError);
  await assert.rejects(installer.applySkillInstall(plan), TypeError);
  await assert.rejects(installer.applySkillInstall(null, { mode: 'user' }), /invalid plan/);
  assert.ok(!fs.existsSync(plan.targetFile));
});

test('boot seeds a missing root-record entry for a marker-owned copy without touching SKILL.md', async (t) => {
  const w = world(t);
  await seed(w.dir('claude'), { text: bundled('claude'), marker: schema1('3.8.0') });
  const plan = await w.plan('claude');
  assert.equal(plan.record, null);
  const before = fs.statSync(plan.targetFile).mtimeMs;
  const result = await w.apply(plan, { mode: 'boot' });
  assert.equal(result.written, false);
  assert.equal(fs.statSync(plan.targetFile).mtimeMs, before);
  const record = JSON.parse(await read(path.join(w.root('claude'), '.ctm-managed-skills.json'), 'utf8'));
  assert.ok(record.skills.delegate, 'the entry is seeded');
  assert.equal(record.skills.delegate.firstInstalledAt, '2026-09-27T15:18:42.933Z');
  // ...so a later user deletion is `removed`, not `create`.
  await fsp.rm(w.dir('claude'), { recursive: true });
  assert.equal((await w.plan('claude')).action, 'removed');
});

test('boot never seeds a record for a user-authored (conflict) copy', async (t) => {
  const w = world(t);
  await setupAction(w, 'conflict');
  await w.apply(await w.plan('claude'), { mode: 'boot' });
  assert.ok(!fs.existsSync(path.join(w.root('claude'), '.ctm-managed-skills.json')));
});

// ---- backup of an edited copy -------------------------------------------------------------------

test('replacing an edited copy keeps the edit in a dotfile backup', async (t) => {
  const w = world(t);
  await setupAction(w, 'edited');
  const plan = await w.plan('claude');
  const oldBytes = await read(plan.targetFile);
  const result = await w.apply(plan, { mode: 'user', overwrite: 'edited' });
  assert.equal(result.written, true);
  assert.equal(result.action, 'edited');
  assert.ok(result.backupPath);
  assert.equal(path.dirname(result.backupPath), plan.targetDir);
  assert.match(path.basename(result.backupPath), /^\.SKILL\.md\.edited-\d{8}T\d{6}Z\.bak$/);
  assert.ok((await read(result.backupPath)).equals(oldBytes), 'the backup holds the user\'s old bytes');
  assert.ok((await read(plan.targetFile)).equals(bundled('claude')));
  const marker = JSON.parse(await read(path.join(plan.targetDir, '.ctm-managed'), 'utf8'));
  assert.equal(marker.previousVersion, '3.7.0');
  assert.equal(marker.updatedBy, 'user');
  assert.deepEqual(names(plan.targetDir), ['.SKILL.md.edited-' + path.basename(result.backupPath).slice('.SKILL.md.edited-'.length), '.ctm-managed', 'SKILL.md'].sort());
  assert.equal((await w.plan('claude')).action, 'noop');
});

test('two replacements within one second never overwrite each other\'s backup', async (t) => {
  const w = world(t);
  const fixed = () => new Date('2026-10-09T12:00:00.000Z');
  await setupAction(w, 'edited');
  const first = await w.apply(await w.plan('claude'), { mode: 'user', overwrite: 'edited', now: fixed });
  await fsp.writeFile(path.join(w.dir('claude'), 'SKILL.md'), 'second edit\n');
  const second = await w.apply(await w.plan('claude'), { mode: 'user', overwrite: 'edited', now: fixed });
  assert.notEqual(first.backupPath, second.backupPath);
  assert.equal(path.basename(first.backupPath), '.SKILL.md.edited-20261009T120000Z.bak');
  assert.equal((await read(second.backupPath)).toString(), 'second edit\n');
  assert.ok((await read(first.backupPath)).equals(edited('claude')));
});

test('loaders see exactly one delegate skill: the backup dotfile is invisible to Memda\'s directory scan', async (t) => {
  const w = world(t);
  await setupAction(w, 'edited');
  const result = await w.apply(await w.plan('claude'), { mode: 'user', overwrite: 'edited' });
  assert.ok(path.basename(result.backupPath).startsWith('.'));
  assert.notEqual(path.basename(result.backupPath), 'SKILL.md');
  let loader;
  try {
    loader = require('@memda/agent/skills/skill-loader.js');
  } catch (e) {
    return t.diagnostic(`skill-loader unavailable (${e.message}); asserted the dotfile basename only`);
  }
  const skills = loader.loadSkillsFromDir(w.root('claude'), 'claude-user');
  assert.deepEqual(skills.map((s) => s.name), ['delegate']);
  // skill-autocomplete.js exposes no directory-scoped scan (loadAllSkillEntries reads the fixed
  // user homes), so it is covered by the same basename guarantee: it reads only <dir>/SKILL.md.
});

// ---- removal memory -----------------------------------------------------------------------------

test('a deleted skill is `removed`; boot and install leave it absent; user re-creates it', async (t) => {
  const w = world(t);
  assert.equal((await w.apply(await w.plan('claude'), { mode: 'user' })).written, true);
  await fsp.rm(w.dir('claude'), { recursive: true });
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'removed');
  assert.equal((await w.apply(plan, { mode: 'boot' })).skipped, 'not_allowed_in_mode');
  assert.equal((await w.apply(plan, { mode: 'install', isMcpConfigured: () => true })).skipped, 'not_allowed_in_mode');
  assert.ok(!fs.existsSync(w.dir('claude')));
  const result = await w.apply(plan, { mode: 'user' });
  assert.deepEqual([result.written, result.action], [true, 'removed']);
  assert.equal((await w.plan('claude')).action, 'noop');
  const record = JSON.parse(await read(path.join(w.root('claude'), '.ctm-managed-skills.json'), 'utf8'));
  assert.ok(record.skills.delegate.firstInstalledAt, 'firstInstalledAt survives the re-install');
});

// ---- write gate and roots -----------------------------------------------------------------------

test('roots honour CODEX_HOME and CLAUDE_CONFIG_DIR from the passed env', () => {
  assert.equal(installer.skillsRootFor('codex', { env: { CODEX_HOME: '/tmp/x' }, homeDir: '/h' }), path.join('/tmp/x', 'skills'));
  assert.equal(installer.skillsRootFor('claude', { env: { CLAUDE_CONFIG_DIR: '/tmp/y' }, homeDir: '/h' }), path.join('/tmp/y', 'skills'));
  assert.equal(installer.skillsRootFor('codex', { env: {}, homeDir: '/h' }), path.join('/h', '.codex', 'skills'));
  assert.equal(installer.skillsRootFor('claude', { env: {}, homeDir: '/h' }), path.join('/h', '.claude', 'skills'));
  assert.throws(() => installer.skillsRootFor('gemini', { env: {}, homeDir: '/h' }), /Unknown skill-install agent/);
});

test('with the default env the codex root is the process CODEX_HOME (codexHome())', () => {
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = '/tmp/from-process-env';
  try {
    assert.equal(installer.skillsRootFor('codex', { homeDir: '/h' }), path.join('/tmp/from-process-env', 'skills'));
    assert.equal(installer.skillsRootFor('codex', { env: {}, homeDir: '/h' }), path.join('/h', '.codex', 'skills'), 'a passed env wins over the process env');
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
  }
});

test('writeAllowed: primary always; non-primary only outside the real home', async (t) => {
  const w = world(t);
  const inside = path.join(w.realHome, '.claude', 'skills');
  assert.equal(await installer.writeAllowed(inside, { isPrimary: false, realHome: w.realHome }), false);
  assert.equal(await installer.writeAllowed(inside, { isPrimary: true, realHome: w.realHome }), true);
  assert.equal(await installer.writeAllowed(w.realHome, { isPrimary: false, realHome: w.realHome }), false);
  assert.equal(await installer.writeAllowed(w.root('claude'), { isPrimary: false, realHome: w.realHome }), true);
  assert.equal(await installer.writeAllowed(w.realHome + '-sibling', { isPrimary: false, realHome: w.realHome }), true, 'a sibling that merely shares the prefix is outside');
  fs.mkdirSync(inside, { recursive: true });
  assert.equal(await installer.writeAllowed(inside, { isPrimary: false, realHome: w.realHome }), false, 'existing path');
});

test('a symlinked root (or a symlinked realHome) into the real home is blocked when not primary', async (t) => {
  const w = world(t);
  const target = path.join(w.realHome, 'real-skills');
  fs.mkdirSync(target);
  const link = path.join(w.home, 'linked-skills');
  fs.symlinkSync(target, link);
  assert.equal(await installer.writeAllowed(link, { isPrimary: false, realHome: w.realHome }), false);
  assert.equal(await installer.writeAllowed(path.join(link, 'not-yet'), { isPrimary: false, realHome: w.realHome }), false);
  assert.equal(await installer.writeAllowed(link, { isPrimary: true, realHome: w.realHome }), true);
  const homeLink = path.join(w.home, 'home-alias');
  fs.symlinkSync(w.realHome, homeLink);
  assert.equal(await installer.writeAllowed(path.join(target), { isPrimary: false, realHome: homeLink }), false);
  const dangling = path.join(w.home, 'dangling');
  fs.symlinkSync(path.join(w.realHome, 'does-not-exist-yet'), dangling);
  assert.equal(await installer.writeAllowed(dangling, { isPrimary: false, realHome: w.realHome }), false);
  // A symlink that leaves the real home is writable.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skill-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const out = path.join(w.realHome, 'points-out');
  fs.symlinkSync(outside, out);
  assert.equal(await installer.writeAllowed(out, { isPrimary: false, realHome: w.realHome }), true);
});

test('a blocked plan writes nothing: plan.writeAllowed false -> write_blocked_real_home (checked before the mode)', async (t) => {
  const w = world(t);
  // CLAUDE_CONFIG_DIR points the claude root into the (fake) real home.
  const env = { CLAUDE_CONFIG_DIR: path.join(w.realHome, '.claude') };
  const plan = await w.plan('claude', { env, isPrimary: false });
  assert.equal(plan.writeAllowed, false);
  assert.equal(plan.root, path.join(w.realHome, '.claude', 'skills'));
  for (const mode of ['boot', 'install', 'user']) {
    const result = await w.apply(plan, { mode, env, isPrimary: false, isMcpConfigured: () => true });
    assert.deepEqual([result.written, result.skipped], [false, 'write_blocked_real_home'], mode);
  }
  assert.ok(!fs.existsSync(path.join(w.realHome, '.claude')), 'nothing was created in the real home');
  // The same plan is writable for the primary.
  const primary = await w.plan('claude', { env, isPrimary: true });
  assert.equal(primary.writeAllowed, true);
  assert.equal((await w.apply(primary, { mode: 'user', env, isPrimary: true })).written, true);
});

test('sync from a non-primary instance reports every real-home target as blocked', async (t) => {
  const w = world(t);
  const env = {
    CLAUDE_CONFIG_DIR: path.join(w.realHome, '.claude'),
    CODEX_HOME: path.join(w.realHome, '.codex'),
    DSH_HOME: path.join(w.realHome, '.dsh'),
  };
  const out = await installer.syncManagedSkills({ mode: 'user', isPrimary: false, ...w.base, env });
  assert.equal(out.wrote, false);
  assert.equal(out.results.length, 9, '3 agents x 3 managed skills (fleet-sync is managed again)');
  for (const r of out.results) assert.equal(r.result.skipped, 'write_blocked_real_home');
  assert.deepEqual(fs.readdirSync(w.realHome), []);
});

// ---- crash safety -------------------------------------------------------------------------------

/** Make the nth fsp.rename of this process throw, run fn, then restore. */
async function withFailingRename(nth, fn) {
  const real = fsp.rename;
  let calls = 0;
  fsp.rename = async (...args) => {
    calls += 1;
    if (calls === nth) throw Object.assign(new Error(`injected rename failure #${nth}`), { code: 'EIO' });
    return real.apply(fsp, args);
  };
  try {
    return await fn();
  } finally {
    fsp.rename = real;
  }
}

for (const scenario of ['create', 'update']) {
  for (const nth of [1, 2, 3]) {
    test(`${scenario}: a failed rename at write #${nth} (marker, SKILL.md, record) never yields conflict or edited`, async (t) => {
      const w = world(t);
      if (scenario === 'update') {
        // The pre-crash text must be in the RELEASED MANIFEST (the marker is overwritten first
        // so only a manifest-known old text survives as pristine). The real 3.0.0 text is.
        const old = gitText('0a1b2c3d4', 'claude');
        if (!old) return t.skip('git show 0a1b2c3d4 unavailable (shallow clone?)');
        await seed(w.dir('claude'), { text: old, marker: schema1('3.0.0') });
      } else {
        await setupAction(w, scenario);
      }
      const plan = await w.plan('claude');
      assert.equal(plan.action, scenario);
      await assert.rejects(withFailingRename(nth, () => w.apply(plan, { mode: 'user' })), /injected rename failure/);
      const after = await w.plan('claude');
      assert.notEqual(after.action, 'conflict');
      assert.notEqual(after.action, 'edited');
      // The first two failures leave the starting action; the third leaves a complete copy.
      assert.equal(after.action, nth === 3 ? 'noop' : scenario);
      for (const dir of [w.root('claude'), w.dir('claude')]) {
        if (fs.existsSync(dir)) assert.ok(!names(dir).some((n) => n.includes('.tmp-')), `no temp leftover in ${dir}`);
      }
      // ...and a retry converges.
      const retry = await w.apply(after, { mode: 'user' });
      assert.equal(retry.written, after.action !== 'noop');
      assert.ok((await read(plan.targetFile)).equals(bundled('claude')));
      assert.equal((await w.plan('claude')).action, 'noop');
    });
  }
}

test('an old text known ONLY through the previous marker stays pristine after a crash between marker and SKILL.md', async (t) => {
  const w = world(t);
  const text = Buffer.from('synthetic release, not in the released manifest\n');
  await seed(w.dir('claude'), { text, marker: schema2(text, '1.0.0') });
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'update');
  // Write #1 is the marker, #2 is SKILL.md: fail the SKILL.md rename.
  await assert.rejects(withFailingRename(2, () => w.apply(plan, { mode: 'user' })), /injected rename failure/);
  const marker = JSON.parse(await read(path.join(w.dir('claude'), '.ctm-managed'), 'utf8'));
  assert.equal(marker.sha256, sha256(bundled('claude')), 'the marker was already rewritten for the bundle');
  assert.equal(marker.previousSha256, sha256(text));
  assert.equal(marker.previousVersion, '1.0.0');
  assert.ok((await read(plan.targetFile)).equals(text), 'SKILL.md still holds the old text');
  const after = await w.plan('claude');
  assert.equal(after.action, 'update', 'not edited');
  assert.equal(after.installedVersion, '1.0.0');
  assert.equal((await w.apply(after, { mode: 'boot' })).written, true);
  assert.ok((await read(plan.targetFile)).equals(bundled('claude')));
  assert.equal((await w.plan('claude')).action, 'noop');
  const final = JSON.parse(await read(path.join(w.dir('claude'), '.ctm-managed'), 'utf8'));
  assert.equal(final.previousSha256, sha256(text));
});

test('previousSha256 is null for create and for an edited overwrite', async (t) => {
  const w = world(t);
  await w.apply(await w.plan('claude'), { mode: 'user' });
  assert.equal(JSON.parse(await read(path.join(w.dir('claude'), '.ctm-managed'), 'utf8')).previousSha256, null);
  const w2 = world(t);
  await setupAction(w2, 'edited');
  await w2.apply(await w2.plan('claude'), { mode: 'user', overwrite: 'edited' });
  assert.equal(JSON.parse(await read(path.join(w2.dir('claude'), '.ctm-managed'), 'utf8')).previousSha256, null);
});

test('a failed write during an edited replacement (backup, marker, SKILL.md, record) never loses the edit', async (t) => {
  for (const nth of [1, 2, 3, 4]) {
    const w = world(t);
    await setupAction(w, 'edited');
    const plan = await w.plan('claude');
    await assert.rejects(withFailingRename(nth, () => w.apply(plan, { mode: 'user', overwrite: 'edited' })), /injected rename failure/);
    const after = await w.plan('claude');
    assert.notEqual(after.action, 'conflict', `#${nth}`);
    if (nth <= 2) assert.ok((await read(plan.targetFile)).equals(edited('claude')), `#${nth}: the user's SKILL.md is untouched`);
    // The marker is written with the BUNDLE's hash before SKILL.md, so a crash after it leaves a
    // copy that still holds the edit (backup exists) and is a safe `edited`/`update` candidate.
    const backups = names(plan.targetDir).filter((n) => n.endsWith('.bak'));
    if (nth >= 2) assert.equal(backups.length, 1, `#${nth}: the backup was written first`);
  }
});

// ---- concurrent boot syncs (abuse) --------------------------------------------------------------

test('20 concurrent boot syncs on one home with an old Codex copy converge without errors or temp files', async (t) => {
  const w = world(t);
  const old = oldCopy('codex');
  await seed(w.dir('codex'), { text: old.text, marker: old.marker });
  const runs = await Promise.all(Array.from({ length: 20 }, () => installer.syncManagedSkills({
    mode: 'boot', isPrimary: true, ...w.base,
  })));
  const codexFile = path.join(w.dir('codex'), 'SKILL.md');
  assert.ok((await read(codexFile)).equals(bundled('codex')));
  const marker = JSON.parse(await read(path.join(w.dir('codex'), '.ctm-managed'), 'utf8'));
  assert.equal(marker.sha256, sha256(await read(codexFile)));
  assert.equal(marker.schema, 2);
  for (const dir of [w.root('codex'), w.dir('codex')]) {
    assert.ok(!names(dir).some((n) => n.includes('.tmp-')), `no temp leftovers in ${dir}: ${names(dir)}`);
  }
  for (const run of runs) {
    for (const r of run.results) {
      assert.equal(r.error, null, String(r.error));
      // The old copy under test is the codex DELEGATE one; the fleet-sync copy is absent here, so boot
      // classifies it `create` and refuses -- never a write, never an error.
      if (r.plan.agent === 'codex' && r.plan.name === 'delegate') {
        assert.ok(['update', 'noop'].includes(r.plan.action) || r.result.skipped === 'plan_changed', `${r.plan.action} ${JSON.stringify(r.result)}`);
      }
      if (r.plan.name === 'fleet-sync') {
        assert.equal(r.result.written, false, 'boot never creates a fleet-sync copy that is absent');
        assert.ok(['create', 'noop'].includes(r.plan.action), `${r.plan.action}`);
      }
    }
  }
  assert.ok(runs.some((run) => run.wrote), 'at least one run wrote');
  // boot never created the absent Claude copy
  assert.ok(!fs.existsSync(w.dir('claude')));
  assert.equal((await w.plan('codex')).action, 'noop');
  // ...and never the absent fleet-sync copy either.
  assert.ok(!fs.existsSync(fleetDir(w, 'codex')));
});

// ---- syncManagedSkills ----------------------------------------------------------------------

test('syncManagedSkills: user mode installs every managed agent; results carry plan + result; wrote is true', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({ mode: 'user', isPrimary: false, ...w.base });
  assert.equal(out.wrote, true);
  assert.deepEqual(
    out.results.map((r) => [r.plan.name, r.plan.agent]),
    [['delegate', 'claude'], ['delegate', 'codex'], ['delegate', 'dsh'],
      ['sa', 'claude'], ['sa', 'codex'], ['sa', 'dsh'],
      ['fleet-sync', 'claude'], ['fleet-sync', 'codex'], ['fleet-sync', 'dsh']],
    'every managed skill x every managed agent, one pass',
  );
  for (const r of out.results) {
    assert.equal(r.error, null);
    assert.equal(r.result.written, true);
  }
  const again = await installer.syncManagedSkills({ mode: 'boot', isPrimary: false, ...w.base });
  assert.equal(again.wrote, false);
});

test('syncManagedSkills never throws: a missing mode lands in results[i].error', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({ isPrimary: true, ...w.base });
  assert.equal(out.wrote, false);
  assert.equal(out.results.length, 9, '3 agents x 3 managed skills');
  for (const r of out.results) assert.match(r.error, /mode must be one of/);
  assert.ok(!fs.existsSync(w.root('claude')));
  const none = await installer.syncManagedSkills();
  assert.equal(none.wrote, false);
});

// `agents` narrows the
// sweep. claude/codex load CTM's skills from the plugin, so the boot refresh maintains only dsh --
// and the default stays the full MANAGED_AGENTS list, so every earlier caller is unchanged.
test('syncManagedSkills({agents}) sweeps only the named agents and leaves the others alone', async (t) => {
  const w = world(t);
  const out = await installer.syncManagedSkills({ mode: 'user', isPrimary: false, agents: ['dsh'], ...w.base });
  assert.equal(out.wrote, true);
  assert.deepEqual(
    out.results.map((r) => [r.plan.name, r.plan.agent]),
    [['delegate', 'dsh'], ['sa', 'dsh'], ['fleet-sync', 'dsh']],
    'one entry per managed skill for dsh only',
  );
  for (const r of out.results) assert.equal(r.result.written, true);
  assert.ok(fs.existsSync(path.join(w.root('dsh'), 'delegate', 'SKILL.md')));
  assert.ok(!fs.existsSync(w.root('claude')), 'no claude copy is created');
  assert.ok(!fs.existsSync(w.root('codex')), 'no codex copy is created');

  const empty = await installer.syncManagedSkills({ mode: 'user', isPrimary: false, agents: [], ...w.base });
  assert.deepEqual(empty.results, [], 'an empty list sweeps nothing');
  assert.equal(empty.wrote, false);
});

test('module has no sync fs calls and exports the documented surface', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'coding-cli-skill-installer.js'), 'utf8');
  assert.doesNotMatch(src, /Sync\(/);
  assert.doesNotMatch(src, /agent-hooks-installer/);
  assert.deepEqual(Object.keys(installer).sort(), [
    // The installer also exposes LEGACY_MANAGED_NAMES + retireLegacyManagedCopies.
    'LEGACY_MANAGED_NAMES', 'MANAGED_AGENTS', 'MANAGED_SKILLS', '_internals', 'applySkillInstall',
    'planSkillInstall', 'retireLegacyManagedCopies', 'skillsRootFor', 'syncManagedSkills', 'writeAllowed',
  ]);
  assert.deepEqual(Object.keys(installer._internals).sort(), [
    'BUNDLED_TEMPLATES_ROOT', 'MARKER_FILE', 'ROOT_RECORD_FILE', 'compareVersions', 'readBundledVersion', 'readMarker',
    'readReleasedManifest', 'readRootRecord', 'sha256', 'templateAgentFor', 'writeRootRecord',
  ]);
});

test('compareVersions orders dotted-numeric versions and never throws on odd input', () => {
  const { compareVersions } = installer._internals;
  assert.equal(compareVersions('3.0.0', '3.8.0'), -1);
  assert.equal(compareVersions('3.10.0', '3.8.0'), 1);
  assert.equal(compareVersions('3.8.0', '3.8.0'), 0);
  assert.doesNotThrow(() => compareVersions('weird', null));
});

// A resume never uses a lease, so both
// bundled templates must say exactly that and drop the stale per-resume charge wording.
test('every managed agent\'s bundled template states that a resume never uses a lease', () => {
  for (const agent of installer.MANAGED_AGENTS) {
    const text = bundled(agent).toString('utf8');
    assert.ok(/a resume never uses a lease/i.test(text), `${agent}: the resume-never-uses-a-lease sentence`);
    assert.ok(!text.includes('uses one lease'), `${agent}: the stale per-resume charge wording must be gone`);
  }
});

// ---- dsh is a managed installer target ($DSH_HOME/skills) ----------------------------------------

test('dsh roots honour DSH_HOME and fall back to ~/.dsh', () => {
  assert.equal(installer.skillsRootFor('dsh', { env: { DSH_HOME: '/tmp/dsh' }, homeDir: '/h' }), path.join('/tmp/dsh', 'skills'));
  assert.equal(installer.skillsRootFor('dsh', { env: {}, homeDir: '/h' }), path.join('/h', '.dsh', 'skills'));
  assert.equal(installer._internals.templateAgentFor('dsh'), 'claude');
  assert.throws(() => installer._internals.templateAgentFor('gemini'), /Unknown skill-install agent/);
});

test('installing for dsh writes $DSH_HOME/skills/<name>/SKILL.md and nothing under ~/.claude', async (t) => {
  const w = world(t);
  const dshHome = path.join(w.home, 'dsh-home');
  const env = { DSH_HOME: dshHome };
  const plan = await w.plan('dsh', { env });
  assert.equal(plan.action, 'create');
  assert.equal(plan.root, path.join(dshHome, 'skills'));
  assert.equal(plan.targetFile, path.join(dshHome, 'skills', 'delegate', 'SKILL.md'));

  const result = await w.apply(plan, { mode: 'user', env });
  assert.equal(result.written, true);
  assert.ok((await read(result.targetFile)).equals(bundled('dsh')), 'the bundled dsh text was written');
  const marker = JSON.parse(await read(path.join(dshHome, 'skills', 'delegate', installer._internals.MARKER_FILE), 'utf8'));
  assert.equal(marker.sha256, sha256(await read(result.targetFile)));
  assert.equal(marker.schema, 2);
  assert.ok(!fs.existsSync(path.join(w.home, '.claude')), 'nothing was written under ~/.claude');
  assert.ok(!fs.existsSync(path.join(w.home, '.codex')), 'nothing was written under ~/.codex');
  // Idempotent: the same install now classifies as noop.
  assert.equal((await w.plan('dsh', { env })).action, 'noop');
});

// ---- fleet-sync lifecycle (helpers live with the other module-level helpers) ------

for (const agent of ['claude', 'codex']) {
  test(`(${agent}): the fleet-sync copy lands in its own root with a .ctm-managed marker, and delegate is untouched`, async (t) => {
    const w = world(t);
    const plan = await fleetPlan(w, agent);
    assert.equal(plan.action, 'create');
    assert.equal(plan.root, w.root(agent), 'the same skills root as delegate');
    assert.equal(plan.targetFile, path.join(fleetDir(w, agent), 'SKILL.md'));
    assert.equal(plan.bundledVersion, FLEET_VERSION);
    assert.ok(plan.targetDir.startsWith(w.home), 'resolved against the injected home');

    const result = await fleetApply(w, plan, { mode: 'user' });
    assert.deepEqual([result.written, result.action, result.skipped], [true, 'create', null]);
    assert.equal(result.version, FLEET_VERSION);
    assert.ok((await read(plan.targetFile)).equals(fleetBundled(agent)), 'the bundled fleet-sync text was written');
    const marker = await readJson(path.join(fleetDir(w, agent), installer._internals.MARKER_FILE));
    assert.equal(marker.schema, 2);
    assert.equal(marker.name, 'fleet-sync');
    assert.equal(marker.version, FLEET_VERSION);
    assert.equal(marker.sha256, sha256(await read(plan.targetFile)));
    assert.deepEqual(names(fleetDir(w, agent)), ['.ctm-managed', 'SKILL.md']);

    // Install delegate into the same root: two skills, one shared root record, no cross-talk.
    await w.apply(await w.plan(agent), { mode: 'user' });
    const record = await readJson(path.join(w.root(agent), installer._internals.ROOT_RECORD_FILE));
    assert.deepEqual(Object.keys(record.skills).sort(), ['delegate', 'fleet-sync']);
    assert.equal(record.skills.delegate.lastVersion, BUNDLED_VERSION);
    assert.equal(record.skills['fleet-sync'].lastVersion, FLEET_VERSION);
    assert.equal(record.skills['fleet-sync'].lastSha256, marker.sha256);
    assert.deepEqual(names(w.root(agent)), ['.ctm-managed-skills.json', 'delegate', 'fleet-sync']);
    assert.ok((await read(path.join(w.dir(agent), 'SKILL.md'))).equals(bundled(agent)), 'delegate bytes unchanged');
    assert.equal((await w.plan(agent)).action, 'noop');
    assert.equal((await fleetPlan(w, agent)).action, 'noop');
  });

  test(`(${agent}): boot updates a pristine older fleet-sync copy, leaves an edited one alone, and never recreates a removed one`, async (t) => {
    const w = world(t);

    // `boot` only ever applies `update`, so a box that never installed the skill stays without
    // it (creation is `install`/`user`, identical to delegate).
    assert.equal((await fleetPlan(w, agent)).action, 'create');
    assert.equal((await fleetApply(w, await fleetPlan(w, agent), { mode: 'boot' })).skipped, 'not_allowed_in_mode');
    assert.ok(!fs.existsSync(fleetDir(w, agent)), 'boot never creates the copy');
    assert.ok(!fs.existsSync(path.join(w.root(agent), installer._internals.ROOT_RECORD_FILE)), 'boot remembers nothing for an absent copy');

    // A pristine older text (its hash is declared by a schema-2 marker) is `update` under boot.
    const older = Buffer.from(`synthetic older fleet-sync ${agent} copy\n`);
    await seed(fleetDir(w, agent), { text: older, marker: fleetMarker(older, '0.9.0') });
    const plan = await fleetPlan(w, agent);
    assert.equal(plan.action, 'update');
    assert.equal(plan.installedVersion, '0.9.0');
    const updated = await fleetApply(w, plan, { mode: 'boot' });
    assert.deepEqual([updated.written, updated.action, updated.version], [true, 'update', FLEET_VERSION]);
    assert.ok((await read(plan.targetFile)).equals(fleetBundled(agent)));
    const marker = await readJson(path.join(fleetDir(w, agent), installer._internals.MARKER_FILE));
    assert.equal(marker.schema, 2);
    assert.equal(marker.name, 'fleet-sync');
    assert.equal(marker.updatedBy, 'boot');
    assert.equal(marker.previousVersion, '0.9.0');
    assert.equal((await fleetPlan(w, agent)).action, 'noop');

    // A user-edited copy is `edited`: boot and a plain user run both leave the bytes alone.
    const editedText = Buffer.concat([fleetBundled(agent), Buffer.from('\nlocal tweak by the user\n')]);
    await fsp.writeFile(plan.targetFile, editedText);
    assert.equal((await fleetPlan(w, agent)).action, 'edited');
    assert.equal((await fleetApply(w, await fleetPlan(w, agent), { mode: 'boot' })).skipped, 'not_allowed_in_mode');
    assert.equal((await fleetApply(w, await fleetPlan(w, agent), { mode: 'user' })).skipped, 'not_allowed_in_mode');
    assert.ok((await read(plan.targetFile)).equals(editedText), 'the edit survived');

    // A deleted copy is `removed` (the root record remembers it) and boot does not bring it back.
    await fsp.rm(fleetDir(w, agent), { recursive: true });
    const removed = await fleetPlan(w, agent);
    assert.equal(removed.action, 'removed');
    assert.equal((await fleetApply(w, removed, { mode: 'boot' })).skipped, 'not_allowed_in_mode');
    assert.ok(!fs.existsSync(fleetDir(w, agent)), 'boot never recreates a removed copy');
    assert.equal((await fleetApply(w, removed, { mode: 'install', isMcpConfigured: () => true })).skipped, 'not_allowed_in_mode');

    // ...and the user can put it back, keeping firstInstalledAt.
    const reinstalled = await fleetApply(w, await fleetPlan(w, agent), { mode: 'user' });
    assert.deepEqual([reinstalled.written, reinstalled.action], [true, 'removed']);
    assert.equal((await fleetPlan(w, agent)).action, 'noop');
    const record = await readJson(path.join(w.root(agent), installer._internals.ROOT_RECORD_FILE));
    assert.ok(record.skills['fleet-sync'].firstInstalledAt, 'firstInstalledAt survives the re-install');
    assert.equal(record.skills['fleet-sync'].lastWrittenBy, 'user');
  });
}

// Legacy copies are RETIRED (moved to <root>/.ctm-retired/, never deleted), and only when they are
// pristine and marker-owned. An edited copy and a user folder are reported, never touched.

const SUPER_TEMPLATE_DIR = path.join(installer._internals.BUNDLED_TEMPLATES_ROOT, 'super-agent');
const SUPER_VERSION = fs.readFileSync(path.join(SUPER_TEMPLATE_DIR, 'VERSION'), 'utf8').trim();
const superBundled = (agent) => fs.readFileSync(
  path.join(SUPER_TEMPLATE_DIR, 'templates', installer._internals.templateAgentFor(agent), 'SKILL.md'),
);
/** The pre-rename `super-agent` copy's schema-1 marker (its own name, so readMarker accepts it). */
const superMarker = (version) => ({
  name: 'super-agent', version, installedAt: '2026-09-27T00:00:00.000Z', source: 'ctm-coding-cli-skill-installer',
});

test('only the pristine marker-owned copy is retired; an edited copy and a user folder stay', async (t) => {
  const w = world(t);
  const root = w.root('claude');
  const log = [];
  // Pristine: the real installer writes the marker + the released-manifest bytes.
  assert.equal((await w.apply(await w.plan('claude'), { mode: 'user' })).written, true);
  // Edited: marker-owned, but the bytes are the user's.
  const editedFleet = Buffer.concat([fleetBundled('claude'), Buffer.from('\nlocal tweak by the user\n')]);
  await seed(fleetDir(w, 'claude'), { text: editedFleet, marker: fleetMarker(fleetBundled('claude'), FLEET_VERSION) });
  // The user's own folder: no marker at all.
  const userText = Buffer.from('my own super agent\n');
  await seed(path.join(root, 'super-agent'), { text: userText });

  const stamp = new Date('2026-11-07T12:34:56.789Z');
  const rows = await installer.retireLegacyManagedCopies({
    agent: 'claude', roots: [root], isPrimary: true, realHome: w.realHome, now: () => stamp, log: (line) => log.push(line),
  });
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName).sort(), ['delegate', 'fleet-sync', 'sa', 'super-agent'], 'MANAGED_SKILLS U LEGACY_MANAGED_NAMES');

  // `sa` is the managed name now -- nothing is installed under it in this fixture, so its row
  // reports the ordinary "absent" answer and the legacy `super-agent` folder is the one classified.
  assert.deepEqual([byName.sa.action, byName.sa.retired, byName.sa.skipped], ['create', false, 'absent']);

  const to = path.join(root, '.ctm-retired', 'delegate-20261107T123456Z');
  assert.deepEqual(byName.delegate, { name: 'delegate', root, action: 'noop', retired: true, to, skipped: null, error: null });
  assert.deepEqual(
    [byName['fleet-sync'].action, byName['fleet-sync'].retired, byName['fleet-sync'].skipped, byName['fleet-sync'].to],
    ['edited', false, 'not_pristine', null],
  );
  assert.deepEqual(
    [byName['super-agent'].action, byName['super-agent'].retired, byName['super-agent'].skipped],
    ['conflict', false, 'not_pristine'],
  );
  assert.deepEqual(log, [`[managed-skills] retired legacy claude skill delegate -> ${to}`]);

  // Moved, not deleted: the same bytes at the new path.
  assert.ok(!fs.existsSync(path.join(root, 'delegate')), 'the legacy copy left the skills root');
  assert.ok((await read(path.join(to, 'SKILL.md'))).equals(bundled('claude')));
  assert.deepEqual(names(to), ['.ctm-managed', 'SKILL.md']);
  // ...and the two copies CTM must not touch keep their bytes.
  assert.ok((await read(path.join(root, 'fleet-sync', 'SKILL.md'))).equals(editedFleet));
  assert.ok((await read(path.join(root, 'super-agent', 'SKILL.md'))).equals(userText));
  assert.deepEqual(names(root), ['.ctm-managed-skills.json', '.ctm-retired', 'fleet-sync', 'super-agent']);

  // The retired dir is a dot-dir, so a loader scanning the skills root (it skips dot-entries) does not
  // see them at all: the only visible entries are the two skills the user owns.
  assert.deepEqual(names(root).filter((name) => !name.startsWith('.')), ['fleet-sync', 'super-agent']);

  // The root record says where the copy went, keeping the install history.
  const record = await readJson(path.join(root, installer._internals.ROOT_RECORD_FILE));
  assert.equal(record.skills.delegate.retiredAt, stamp.toISOString());
  assert.equal(record.skills.delegate.retiredTo, to);
  assert.ok(record.skills.delegate.firstInstalledAt, 'the install history survives the retirement');
  assert.equal(record.skills['fleet-sync'], undefined, 'an untouched copy gets no record entry');
  assert.equal(record.skills['super-agent'], undefined, 'a user folder gets no record entry');
});

test('retiring twice is idempotent, and boot never writes a retired name back', async (t) => {
  const w = world(t);
  const root = w.root('claude');
  assert.equal((await w.apply(await w.plan('claude'), { mode: 'user' })).written, true);
  const stamp = new Date('2026-11-07T12:00:00.000Z');
  const retire = () => installer.retireLegacyManagedCopies({
    agent: 'claude', roots: [root], isPrimary: true, realHome: w.realHome, now: () => stamp,
  });
  const first = (await retire()).find((r) => r.name === 'delegate');
  assert.equal(first.retired, true);
  const to = first.to;

  const second = (await retire()).find((r) => r.name === 'delegate');
  assert.deepEqual([second.action, second.retired, second.to, second.skipped, second.error], ['removed', false, null, 'absent', null]);
  assert.ok(fs.existsSync(path.join(to, 'SKILL.md')), 'the first retirement is still where it went');

  // A later plan is `removed` (the record remembers the skill), and boot mode never recreates it.
  const plan = await w.plan('claude');
  assert.equal(plan.action, 'removed');
  assert.equal(plan.record.retiredTo, to);
  const boot = await w.apply(plan, { mode: 'boot' });
  assert.deepEqual([boot.written, boot.skipped], [false, 'not_allowed_in_mode']);
  assert.ok(!fs.existsSync(path.join(root, 'delegate')), 'boot never writes a retired name back');

  // A second retirement whose timestamp is already taken gets a -2 suffix; the old one is untouched.
  assert.equal((await w.apply(await w.plan('claude'), { mode: 'user' })).written, true);
  const third = (await retire()).find((r) => r.name === 'delegate');
  assert.equal(third.retired, true);
  assert.equal(third.to, `${to}-2`);
  assert.ok(fs.existsSync(path.join(third.to, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(to, 'SKILL.md')), 'the older retired copy is still there');
});

test('a symlinked root is skipped whole; a non-primary instance cannot write its real home; an absent root is absent', async (t) => {
  const w = world(t);

  // A root that is itself a symlink (a cloud-synced ~/.codex) is left alone: it is other machines' tree.
  const realRoot = path.join(w.home, 'elsewhere', 'skills');
  await seed(path.join(realRoot, 'delegate'), { text: bundled('claude'), marker: schema1(BUNDLED_VERSION) });
  const linkRoot = path.join(w.home, 'linked-skills');
  await fsp.symlink(realRoot, linkRoot, 'dir');
  const linked = await installer.retireLegacyManagedCopies({ agent: 'claude', roots: [linkRoot], isPrimary: true, realHome: w.realHome });
  assert.deepEqual(linked.map((r) => [r.name, r.skipped, r.retired, r.to]), [
    ['delegate', 'symlinked_root', false, null],
    ['fleet-sync', 'symlinked_root', false, null],
    ['sa', 'symlinked_root', false, null],
    ['super-agent', 'symlinked_root', false, null],
  ]);
  assert.ok(fs.existsSync(path.join(realRoot, 'delegate', 'SKILL.md')), 'the copy behind the link is untouched');
  assert.ok(!fs.existsSync(path.join(realRoot, '.ctm-retired')));

  // A non-primary instance never writes its own real home.
  const homeRoot = path.join(w.realHome, '.claude', 'skills');
  await seed(path.join(homeRoot, 'delegate'), { text: bundled('claude'), marker: schema1(BUNDLED_VERSION) });
  const blocked = await installer.retireLegacyManagedCopies({ agent: 'claude', roots: [homeRoot], isPrimary: false, realHome: w.realHome });
  assert.deepEqual(blocked.map((r) => [r.action, r.skipped, r.retired]), [
    [null, 'write_blocked_real_home', false],
    [null, 'write_blocked_real_home', false],
    [null, 'write_blocked_real_home', false],
    [null, 'write_blocked_real_home', false],
  ]);
  assert.ok(fs.existsSync(path.join(homeRoot, 'delegate', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(homeRoot, '.ctm-retired')));

  // A root that does not exist yet has nothing to retire (the ordinary fresh-machine answer).
  const absent = await installer.retireLegacyManagedCopies({
    agent: 'codex', roots: [path.join(w.home, 'nope', 'skills')], isPrimary: true, realHome: w.realHome,
  });
  assert.deepEqual(absent.map((r) => [r.action, r.skipped, r.error]), [
    [null, 'absent', null], [null, 'absent', null], [null, 'absent', null], [null, 'absent', null],
  ]);
});

test('a pristine legacy-name copy (super-agent) is classified against its own release and retired', async (t) => {
  const w = world(t);
  const root = w.root('codex');
  await seed(path.join(root, 'super-agent'), { text: superBundled('codex'), marker: superMarker(SUPER_VERSION) });

  const row = (await installer.retireLegacyManagedCopies({
    agent: 'codex', roots: [root], isPrimary: true, realHome: w.realHome, now: () => new Date('2026-11-07T01:02:03.000Z'),
  })).find((r) => r.name === 'super-agent');
  assert.equal(row.action, 'noop');
  assert.equal(row.retired, true);
  assert.equal(row.to, path.join(root, '.ctm-retired', 'super-agent-20261107T010203Z'));
  assert.ok((await read(path.join(row.to, 'SKILL.md'))).equals(superBundled('codex')));

  // `fleet-sync` is managed again, so it has no legacy row (the retired `super-agent` release
  // keeps its own -- its dir name is not the name users type).
  assert.deepEqual({ ...installer.LEGACY_MANAGED_NAMES }, { 'super-agent': 'super-agent' });
  assert.ok(Object.isFrozen(installer.LEGACY_MANAGED_NAMES));
});

test('a pristine fleet-sync copy is retired now that it is a legacy name', async (t) => {
  const w = world(t);
  const root = w.root('codex');
  const bundledFleet = fleetBundled('codex');
  await seed(path.join(root, 'fleet-sync'), { text: bundledFleet, marker: fleetMarker(bundledFleet, FLEET_VERSION) });

  const row = (await installer.retireLegacyManagedCopies({
    agent: 'codex', roots: [root], isPrimary: true, realHome: w.realHome, now: () => new Date('2026-11-10T01:02:03.000Z'),
  })).find((r) => r.name === 'fleet-sync');
  assert.deepEqual([row.action, row.retired, row.skipped], ['noop', true, null]);
  assert.equal(row.to, path.join(root, '.ctm-retired', 'fleet-sync-20261110T010203Z'));
  assert.ok((await read(path.join(row.to, 'SKILL.md'))).equals(bundledFleet), 'moved, not deleted');
  assert.ok(!fs.existsSync(path.join(root, 'fleet-sync')));
});
