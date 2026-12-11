// @test-inputs: ../lib/migrate/integrations.js ../lib/brand.js
'use strict';

// The coding-client token files a migrated install must still find (the review's item 9).
//
// A Memda install writes two things under the coding-client HOME (`~/.claude`) under its OWN brand
// spelling:
//   * `<home>/.claude/<slug>-slack-token.json`          (packages/agent/tools/slack-mcp.js:25 through
//                                                        packages/agent/lib/oauth-token-file.js:24, 0600);
//   * `<home>/.claude/<slug>-mcp-tokens/<server>.json`  (packages/agent/skills/mcp-client.js:730 tokenDir,
//                                                        :783 writeTokenFile0600).
// The migrated install's client reads them back under the CURRENT spelling (the export renames those
// writers), so without a carry the migrated home reports "Slack not connected" and every MCP server
// "no token". They live OUTSIDE the migrated home, so the file walk never reaches them: the
// integrations step owns the carry.
//
// What the tests pin:
//   * the COPY: the legacy file/dir is left exactly where it was (the old install may still run during
//     the 14-day overlap) and the current-brand twin appears beside it, 0600 in a 0700 directory;
//   * never overwrite: an existing target is counted `kept` and its bytes are untouched;
//   * nothing to do: with the identity brand pair (tools' own) source and target are the same file;
//   * counts only: the result carries `{copied, kept, absent}` and never a token -- the assertion
//     searches the whole result for the fixture's token string.
//
// Every name is DERIVED from brand.js (LEGACY.slackTokenFileName / mcpTokensDirName and the export's
// positional spelling map), so no brand literal appears here and the file stays true in the export.
//
// Safety: every fixture is a SYNTHETIC sandbox under fs.mkdtempSync(os.tmpdir()), asserted to be
// there before the first write. No real `~/.claude`, no real home, no token of any real service: the
// fixture values are obviously fake.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const integrations = require('../lib/migrate/integrations');

// brand.js CURRENT as the oss export leaves it (position-aligned with LEGACY.spellings).
const EXPORT_SPELLINGS = Object.freeze([
  'Memda', 'Memda', 'Memda', 'Memda', 'Memda',
  'MEMDA', 'MEMDA', 'MEMDA',
  'memda', 'memda', 'memda', 'memda',
]);
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = Object.freeze({ ...CURRENT, spellings: EXPORT_SPELLINGS });
const brand = { legacy: LEGACY, current: EXPORT_CURRENT };

// The legacy and current names, both derived -- never literals.
const LEGACY_SLACK = LEGACY.slackTokenFileName;
const CURRENT_SLACK = cur(LEGACY.slackTokenFileName);
const LEGACY_TOKENS = LEGACY.mcpTokensDirName;
const CURRENT_TOKENS = cur(LEGACY.mcpTokensDirName);
// Obviously fake, and never printed: the assertions compare it in memory and search for it.
const FAKE_SLACK_TOKEN = 'xoxb-test-0000-not-a-real-slack-token';

function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-agent-tokens-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(home.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${home}`);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return home;
}

const write = (file, content, mode) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
  return file;
};

/** Seed the legacy slack token file and two MCP per-server token files. */
function seedTokens(home) {
  write(path.join(home, '.claude', LEGACY_SLACK), `${FAKE_SLACK_TOKEN}\n`);
  write(path.join(home, '.claude', LEGACY_TOKENS, 'alpha.json'), '{"token":"fake-alpha"}\n');
  write(path.join(home, '.claude', LEGACY_TOKENS, 'beta.json'), '{"token":"fake-beta"}\n');
}

const plan = (home) => integrations.planIntegrations({ home, targetRoot: path.join(home, 'target'), legacy: brand.legacy, current: brand.current, fs });
const apply = (home, p) => integrations.applyIntegrations(p, { home, targetRoot: path.join(home, 'target'), exec: () => { throw new Error('exec must never run'); }, fs });

test('the two names are derived from brand.js and really differ in the export pair', () => {
  assert.equal(typeof LEGACY_SLACK, 'string');
  assert.equal(typeof LEGACY_TOKENS, 'string');
  assert.notEqual(CURRENT_SLACK, LEGACY_SLACK, 'the export renames the slack token file');
  assert.notEqual(CURRENT_TOKENS, LEGACY_TOKENS, 'the export renames the mcp token directory');
  // This tree's own CURRENT is the brand map's image of LEGACY: in tools the pair is the identity,
  // in the export it is the renamed brand. The relationship is read FROM brand.js rather than
  // asserted as "legacy equals current", so it holds in whichever layout this file runs in.
  assert.equal(CURRENT.slackTokenFileName, renameSpelling(LEGACY_SLACK, LEGACY.spellings, CURRENT.spellings));
  assert.equal(CURRENT.mcpTokensDirName, renameSpelling(LEGACY_TOKENS, LEGACY.spellings, CURRENT.spellings));
});

test('plan: read-only, and it reports the two bindings present', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  const before = fs.readdirSync(path.join(home, '.claude')).sort();
  const p = integrations.planIntegrations({ home, targetRoot: path.join(home, 'target'), legacy: brand.legacy, current: brand.current, fs });

  assert.deepEqual(p.agentTokens.items.map((i) => [i.kind, i.state]), [
    ['token-file', 'present'],
    ['token-dir', 'present'],
  ]);
  assert.deepEqual(p.agentTokens.items.map((i) => i.file), [path.join('.claude', LEGACY_SLACK), path.join('.claude', LEGACY_TOKENS)]);
  assert.deepEqual(p.agentTokens.items.map((i) => i.target), [path.join('.claude', CURRENT_SLACK), path.join('.claude', CURRENT_TOKENS)]);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claude')).sort(), before, 'the plan wrote nothing');
});

test('apply: copies each token to the current-brand name, leaves the legacy one in place', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  const p = plan(home);
  const result = apply(home, p);

  assert.deepEqual(result.agentTokens, { copied: 3, kept: 0, absent: 0 });
  // The legacy names are still there, byte for byte (the old install keeps working).
  assert.equal(fs.readFileSync(path.join(home, '.claude', LEGACY_SLACK), 'utf8'), `${FAKE_SLACK_TOKEN}\n`);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claude', LEGACY_TOKENS)).sort(), ['alpha.json', 'beta.json']);
  // The current-brand twins exist with the same bytes, at the writers' own modes.
  const slackTarget = path.join(home, '.claude', CURRENT_SLACK);
  assert.equal(fs.readFileSync(slackTarget, 'utf8'), `${FAKE_SLACK_TOKEN}\n`);
  assert.equal(fs.statSync(slackTarget).mode & 0o777, 0o600, 'a token file is 0600');
  const tokensTarget = path.join(home, '.claude', CURRENT_TOKENS);
  assert.equal(fs.statSync(tokensTarget).mode & 0o777, 0o700, 'the token directory is 0700');
  for (const name of ['alpha.json', 'beta.json']) {
    assert.equal(fs.readFileSync(path.join(tokensTarget, name), 'utf8'), fs.readFileSync(path.join(home, '.claude', LEGACY_TOKENS, name), 'utf8'));
    assert.equal(fs.statSync(path.join(tokensTarget, name)).mode & 0o777, 0o600, `${name} is 0600`);
  }
  // Counts only: no token value reaches the result or the summary line.
  assert.equal(JSON.stringify(result).includes(FAKE_SLACK_TOKEN), false, 'a token is never carried into the result');
  assert.deepEqual(integrations.formatAgentTokens({ integrations: result }), ['  agent_tokens copied=3 kept=0 absent=0']);
});

test('apply: an existing target is never overwritten and is counted kept', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  const ownerBytes = '{"token":"the install already wrote this one"}\n';
  write(path.join(home, '.claude', CURRENT_SLACK), ownerBytes);
  write(path.join(home, '.claude', CURRENT_TOKENS, 'alpha.json'), ownerBytes);
  const result = apply(home, plan(home));

  assert.deepEqual(result.agentTokens, { copied: 1, kept: 2, absent: 0 });
  assert.equal(fs.readFileSync(path.join(home, '.claude', CURRENT_SLACK), 'utf8'), ownerBytes, 'the owner\'s file is untouched');
  assert.equal(fs.readFileSync(path.join(home, '.claude', CURRENT_TOKENS, 'alpha.json'), 'utf8'), ownerBytes);
  assert.equal(fs.readFileSync(path.join(home, '.claude', CURRENT_TOKENS, 'beta.json'), 'utf8'), '{"token":"fake-beta"}\n');
});

test('apply twice equals apply once (the second pass keeps every file it wrote)', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  const p = plan(home);
  assert.deepEqual(apply(home, p).agentTokens, { copied: 3, kept: 0, absent: 0 });
  assert.deepEqual(apply(home, p).agentTokens, { copied: 0, kept: 3, absent: 0 });
});

test('a missing source is counted absent, never invented', (t) => {
  const home = sandbox(t);
  const result = apply(home, plan(home));
  assert.deepEqual(result.agentTokens, { copied: 0, kept: 0, absent: 2 });
  assert.equal(fs.existsSync(path.join(home, '.claude', CURRENT_SLACK)), false, 'no token file is fabricated');
  assert.equal(fs.existsSync(path.join(home, '.claude', CURRENT_TOKENS)), false, 'no token directory is fabricated');
});

test('an identity brand pair has one name, so there is nothing to copy', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  // The IDENTITY brand pair, built here from the map (legacy and current spell the same side). This tree
  // ships that pair field for field; the export ships the renamed one, and the property under test --
  // one name, so there is nothing to copy -- belongs to the pair, not to the layout.
  const p = integrations.planIntegrations({ home, targetRoot: path.join(home, 'target'), legacy: LEGACY, current: LEGACY, fs });
  assert.deepEqual(p.agentTokens.items.map((i) => i.state), ['current', 'current']);
  const result = apply(home, p);
  assert.deepEqual(result.agentTokens, { copied: 0, kept: 0, absent: 0 });
  assert.deepEqual(integrations.formatAgentTokens({ integrations: result }), [], 'nothing to report');
});

test('a token file is never turned into a backup under the target', (t) => {
  const home = sandbox(t);
  seedTokens(home);
  const result = apply(home, plan(home));
  const backups = path.join(home, 'target', 'migrate', 'backups');
  const names = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
  assert.equal(names.some((name) => name.startsWith('agent-token')), false, `no token backup: ${names.join(', ')}`);
  assert.equal(result.agentTokens.copied, 3);
});
