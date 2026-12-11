// @test-inputs: ../lib/migrate/integrations.js ../lib/migrate/maps.js ../lib/brand.js ../lib/mcp-registrations.js
'use strict';

// The plugin-marketplace bindings. The `ctm-local` marketplace
// every client registers names a directory under the legacy install home, and the migrator re-points it
// at the same relative path under the new home -- through the run's OWN maps, never a brand literal.
//
// Every fixture is SYNTHETIC and built under fs.mkdtempSync(os.tmpdir()): no real client config
// (~/.claude/**, ~/.codex/**), no real home and no service command is read, run or written, and the
// fixture root is asserted to be under os.tmpdir() before the first write. The fixture is BUILT from
// brand.js LEGACY and driven with an injected export pair, so no brand literal appears here.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LEGACY: B, renameSpelling } = require('../lib/brand');
const integrations = require('../lib/migrate/integrations');

// brand.js CURRENT as the oss export rewrites it, positionally aligned with LEGACY.spellings.
const EXPORT_SPELLINGS = Object.freeze([
  'Memda', 'Memda', 'Memda', 'Memda', 'Memda',
  'MEMDA', 'MEMDA', 'MEMDA',
  'memda', 'memda', 'memda', 'memda',
]);
const cur = (value) => renameSpelling(value, B.spellings, EXPORT_SPELLINGS);
const CUR = Object.freeze({
  homeDirName: cur(B.homeDirName),
  spellings: EXPORT_SPELLINGS,
  routingMarkers: Object.freeze(B.routingMarkers.map(cur)),
  serviceLabel: cur(B.serviceLabel),
  hotkeyLabel: cur(B.hotkeyLabel),
  relayBundleId: cur(B.hotkeyBundleId),
  binDirName: cur(B.binDirName),
  mcpServerName: cur(B.mcpServerName),
});

const jsonText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

// ── fixture ──────────────────────────────────────────────────────────────────────────────────────

const SETTINGS_REL = '.claude/settings.json';
const KNOWN_REL = path.join('.claude', 'plugins', 'known_marketplaces.json');
const CODEX_REL = path.join('.codex', 'config.toml');

const mkTmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-marketplace-')));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A sandbox HOME plus the legacy install home the three client configs name. */
function fixture(t, { layout = 'legacy' } = {}) {
  const home = mkTmp(t);
  const legacyHome = path.join(home, B.homeDirName); // <home>/<legacy home dir>, the real shape
  const newHome = path.join(home, CUR.homeDirName);
  // `layout`: 'legacy' points every entry at the legacy home; 'current' already points at the new one;
  // 'foreign' points somewhere else entirely (the user's own marketplace).
  const claudeDir = layout === 'current' ? newHome : legacyHome;
  const codexDir = layout === 'current' ? newHome : legacyHome;
  const claudePath = layout === 'foreign' ? '/opt/other/marketplace' : path.join(claudeDir, 'data', 'ctm-plugin', 'claude-marketplace');
  const installedPath = layout === 'foreign' ? '/opt/other/marketplace' : path.join(claudeDir, 'data', 'ctm-plugin', 'claude-marketplace');
  const codexPath = layout === 'foreign' ? '/opt/other/marketplace' : path.join(codexDir, 'data', 'ctm-plugin', 'marketplace');

  write(path.join(home, SETTINGS_REL), jsonText({
    extraKnownMarketplaces: {
      [integrations.MARKETPLACE_NAME]: { source: { source: 'directory', path: claudePath } },
      'user-own-marketplace': { source: { source: 'github', repo: 'example/their-plugins' } },
    },
    permissions: { allow: ['Bash(git status)'] },
  }));
  write(path.join(home, KNOWN_REL), jsonText({
    [integrations.MARKETPLACE_NAME]: {
      source: { source: 'directory', path: claudePath },
      installLocation: installedPath,
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
    'user-own-marketplace': { source: { source: 'github', repo: 'example/their-plugins' }, lastUpdated: '2026-01-01T00:00:00.000Z' },
  }));
  write(path.join(home, CODEX_REL), [
    '# Codex config -- kept by hand, do not reformat',
    'model = "gpt-5"',
    '',
    `[marketplaces.${integrations.MARKETPLACE_NAME}]`,
    'source_type = "local"',
    `source = ${JSON.stringify(codexPath)}`,
    '',
    '[features]',
    'web_search = true',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(home, CODEX_REL), 0o600);
  return { home, legacyHome, newHome, claudePath, codexPath };
}

const planOpts = (f) => ({ home: f.home, targetRoot: path.join(f.home, CUR.homeDirName), legacy: B, current: CUR, fs, legacyHome: f.legacyHome });
const byId = (plan, id) => plan.items.find((item) => item.id === id);
const read = (f, rel) => fs.readFileSync(path.join(f.home, rel), 'utf8');

/** Every file under `home` with its bytes and mode: the proof that only the marketplace leaf moved. */
function snapshot(dir, base = dir, out = new Map()) {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) snapshot(abs, base, out);
    else out.set(path.relative(base, abs), { bytes: fs.readFileSync(abs), mode: stat.mode & 0o777 });
  }
  return out;
}
const treeHash = (dir) => {
  const hash = crypto.createHash('sha256');
  for (const [rel, entry] of snapshot(dir)) hash.update(rel).update(entry.bytes).update(String(entry.mode));
  return hash.digest('hex');
};

// ── plan ─────────────────────────────────────────────────────────────────────────────────────────

test('plan: all three bindings are present and planned for rewrite, with the mapped path', (t) => {
  const f = fixture(t);
  const before = treeHash(f.home);
  const plan = integrations.planIntegrations(planOpts(f));

  assert.deepEqual(plan.refusals, []);
  for (const id of ['marketplace-claude-settings', 'marketplace-claude-known', 'marketplace-codex']) {
    const entry = byId(plan, id);
    assert.equal(entry.state, 'present', `${id} is present`);
    assert.equal(entry.action, 'rewrite', `${id} is planned for a rewrite`);
    assert.equal(entry.kind, 'marketplace', id);
    assert.match(entry.note, /CLI/, `${id} names the writer CLI`);
  }
  // Every leaf, and only the legacy-home one, is re-pointed: settings.path, known.source.path,
  // known.installLocation and the codex `source`.
  assert.deepEqual(
    plan.rewrites.map((rewrite) => [rewrite.id, rewrite.from, rewrite.to]).sort(),
    [
      ['marketplace-claude-known', f.claudePath, path.join(f.newHome, 'data', 'ctm-plugin', 'claude-marketplace')],
      ['marketplace-claude-known', f.claudePath, path.join(f.newHome, 'data', 'ctm-plugin', 'claude-marketplace')],
      ['marketplace-claude-settings', f.claudePath, path.join(f.newHome, 'data', 'ctm-plugin', 'claude-marketplace')],
      ['marketplace-codex', f.codexPath, path.join(f.newHome, 'data', 'ctm-plugin', 'marketplace')],
    ].sort(),
  );
  assert.equal(treeHash(f.home), before, 'plan is read-only');
});

test('plan: an entry pointing somewhere else is reported, never touched', (t) => {
  const f = fixture(t, { layout: 'foreign' });
  const plan = integrations.planIntegrations(planOpts(f));
  for (const id of ['marketplace-claude-settings', 'marketplace-claude-known', 'marketplace-codex']) {
    assert.equal(byId(plan, id).state, 'foreign', id);
    assert.equal(byId(plan, id).action, 'report', id);
    assert.match(byId(plan, id).note, /not ours/, id);
  }
  assert.deepEqual(plan.rewrites, []);
});

test('plan: an entry already under the new home is a no-op', (t) => {
  const f = fixture(t, { layout: 'current' });
  const plan = integrations.planIntegrations(planOpts(f));
  for (const id of ['marketplace-claude-settings', 'marketplace-claude-known', 'marketplace-codex']) {
    assert.equal(byId(plan, id).state, 'present', id);
    assert.equal(byId(plan, id).action, 'none', id);
  }
  assert.deepEqual(plan.rewrites, []);
  assert.deepEqual(applyThen(f, plan).applied, [], 'nothing is written for an already-current entry');
});

test('plan: a malformed config is a NAMED refusal, never a silent skip', (t) => {
  const f = fixture(t);
  const minified = '{"extraKnownMarketplaces":{"' + integrations.MARKETPLACE_NAME + '":{"source":{"source":"directory","path":"' + f.claudePath + '"}}}}';
  write(path.join(f.home, SETTINGS_REL), minified);
  const plan = integrations.planIntegrations(planOpts(f));

  // Both bindings that read this file (the Claude hooks and the marketplace entry) refuse it, and the
  // marketplace one names the file and the reason -- never a silent skip.
  assert.ok(plan.refusals.length >= 1);
  assert.ok(plan.refusals.every((line) => /settings\.json: not in canonical JSON form/.test(line)), plan.refusals.join('; '));
  assert.equal(byId(plan, 'marketplace-claude-settings').state, 'absent');
  assert.equal(byId(plan, 'marketplace-claude-settings').action, 'none');
  assert.equal(read(f, SETTINGS_REL), minified, 'bytes untouched');
  // The other two files are still planned: one malformed config never hides the rest.
  assert.equal(byId(plan, 'marketplace-codex').action, 'rewrite');
});

test('plan: an unparseable config is refused with the parse error named', (t) => {
  const f = fixture(t);
  write(path.join(f.home, KNOWN_REL), '{ not json');
  const plan = integrations.planIntegrations(planOpts(f));
  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0], /known_marketplaces\.json: unparseable JSON/);
});

// ── apply / rollback ─────────────────────────────────────────────────────────────────────────────

const applyOpts = (f) => ({ home: f.home, targetRoot: path.join(f.home, CUR.homeDirName), exec: () => ({ code: 0 }), fs, legacy: B, current: CUR });

function applyThen(f, plan) {
  return integrations.applyIntegrations(plan, applyOpts(f));
}

test('apply: re-points every legacy-home leaf, keeps every other byte and the file mode', (t) => {
  const f = fixture(t);
  const before = snapshot(f.home);
  const plan = integrations.planIntegrations(planOpts(f));
  const result = applyThen(f, plan);

  assert.deepEqual(result.applied.sort(), ['marketplace-claude-known', 'marketplace-claude-settings', 'marketplace-codex']);
  assert.deepEqual(result.backedUp.sort(), ['marketplace-claude-known', 'marketplace-claude-settings', 'marketplace-codex']);

  const settings = JSON.parse(read(f, SETTINGS_REL));
  assert.equal(settings.extraKnownMarketplaces[integrations.MARKETPLACE_NAME].source.path, path.join(f.newHome, 'data', 'ctm-plugin', 'claude-marketplace'));
  assert.deepEqual(settings.permissions, { allow: ['Bash(git status)'] }, 'unrelated keys stay');
  assert.deepEqual(settings.extraKnownMarketplaces['user-own-marketplace'], { source: { source: 'github', repo: 'example/their-plugins' } }, 'another marketplace stays');

  const known = JSON.parse(read(f, KNOWN_REL));
  const mapped = path.join(f.newHome, 'data', 'ctm-plugin', 'claude-marketplace');
  assert.equal(known[integrations.MARKETPLACE_NAME].source.path, mapped);
  assert.equal(known[integrations.MARKETPLACE_NAME].installLocation, mapped, 'the installLocation copy is re-pointed too');
  assert.equal(known[integrations.MARKETPLACE_NAME].lastUpdated, '2026-01-01T00:00:00.000Z');

  const toml = read(f, CODEX_REL);
  assert.ok(toml.includes(`source = ${JSON.stringify(path.join(f.newHome, 'data', 'ctm-plugin', 'marketplace'))}`), toml);
  assert.ok(toml.includes('source_type = "local"'), 'source_type stays');
  assert.ok(toml.includes('# Codex config -- kept by hand, do not reformat'), 'the comment stays');
  assert.ok(toml.includes('web_search = true'), 'the rest of the file stays');
  assert.equal(toml.includes(f.legacyHome), false, 'no legacy-home path is left in the codex config');

  // Mode kept, and nothing else under the sandbox moved.
  assert.equal(snapshot(f.home).get(CODEX_REL).mode, 0o600, 'the file mode is kept');
  assert.equal(snapshot(f.home).get(CODEX_REL).mode, before.get(CODEX_REL).mode);
  for (const rel of before.keys()) assert.ok(snapshot(f.home).has(rel), `${rel} still exists`);

  // Backups hold the PRE-apply bytes, 0600, so rollback is a byte-for-byte restore.
  for (const id of result.applied) {
    const backup = path.join(f.home, CUR.homeDirName, 'migrate', 'backups', id);
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600, `${id} backup mode`);
    assert.deepEqual(fs.readFileSync(backup), before.get(byId(plan, id).file).bytes, `${id} backup holds the pre-apply bytes`);
  }

  const restored = integrations.rollbackIntegrations(applyOpts(f)).restored;
  assert.deepEqual(restored.sort(), ['marketplace-claude-known', 'marketplace-claude-settings', 'marketplace-codex']);
  for (const [rel, entry] of before) {
    assert.deepEqual(snapshot(f.home).get(rel).bytes, entry.bytes, `${rel} is byte-identical after rollback`);
    assert.equal(snapshot(f.home).get(rel).mode, entry.mode, `${rel} keeps its mode after rollback`);
  }
});

test('apply twice equals apply once: the second plan is a no-op and the backups are never rewritten', (t) => {
  const f = fixture(t);
  const plan = integrations.planIntegrations(planOpts(f));
  applyThen(f, plan);
  const afterFirst = treeHash(f.home);
  const backups = snapshot(path.join(f.home, CUR.homeDirName, 'migrate', 'backups'));

  const replan = integrations.planIntegrations(planOpts(f));
  assert.deepEqual(replan.rewrites, [], 'the entries now name the new home');
  assert.deepEqual(replan.items.filter((item) => item.kind === 'marketplace').map((item) => item.action), ['none', 'none', 'none']);
  assert.deepEqual(applyThen(f, replan).applied, []);
  assert.equal(treeHash(f.home), afterFirst, 'the second apply changed no byte');
  assert.deepEqual(snapshot(path.join(f.home, CUR.homeDirName, 'migrate', 'backups')), backups, 'backups not rewritten');
});

test('finalize never removes or re-points a marketplace entry', (t) => {
  const f = fixture(t);
  const plan = integrations.planIntegrations(planOpts(f));
  applyThen(f, plan);
  const after = treeHash(f.home);

  const removed = integrations.finalizeIntegrations(plan, applyOpts(f)).removed;
  assert.deepEqual(removed, [], 'a marketplace entry is the current install\'s own registration');
  assert.equal(treeHash(f.home), after, 'finalize wrote nothing');
  assert.equal(JSON.parse(read(f, SETTINGS_REL)).extraKnownMarketplaces[integrations.MARKETPLACE_NAME].source.path.startsWith(f.newHome), true);
});

// ── the binding catalog ──────────────────────────────────────────────────────────────────────────

test('the marketplace name is brand-neutral and the three binding files are the expected ones', () => {
  assert.equal(integrations.MARKETPLACE_NAME, 'ctm-local');
  assert.deepEqual(
    integrations.MARKETPLACE_BINDINGS.map((binding) => binding.file).sort(),
    [SETTINGS_REL, KNOWN_REL, CODEX_REL].sort(),
  );
  for (const binding of integrations.MARKETPLACE_BINDINGS) {
    assert.equal(binding.kind, 'marketplace');
    assert.equal(binding.row, 11);
    assert.equal(typeof binding.writer, 'string');
    assert.equal(renameSpelling(binding.file, B.spellings, EXPORT_SPELLINGS), binding.file, `${binding.file} carries no brand spelling`);
  }
});
