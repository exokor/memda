'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The approval-rule burn-down's ARCHIVE table (`core.db/perm_rules_retired`), written by
//
// packages/ctm/lib/migrations/approval-rule-burn-down.js:97 creates it ensure-only inside its
// single transaction, and the ONLY caller is the CLI
// packages/ctm/bin/approval-rule-burn-down.js --apply — nothing in db/parts, server/ or the
// ladder requires the module, so a fresh install never has it. It PERSISTS as the restore source, so a
// real home where the burn-down ran DOES hold it, and the migrator refused the WHOLE core.db before the
// manifest classed it (packages/installer/lib/migrate/engine.js:378-382, :779-783).
//
// The table is `perm_rules`' shape, read at run time out of `PRAGMA table_info(perm_rules)`
// (approval-rule-burn-down.js:91,95), plus the two audit columns `retired_at` / `retire_reason`. So its
// columns — `rule` above all — carry perm_rules' classes: `rule` is `mcp-tokens`, and `mcp-tokens`
// rewrites exactly the MCP permission-rule text that names the legacy MCP server
// (`MCP(<server>)`, `MCP(<server>/<tool>)`, `MCP(<server>/*)`, `mcp__<server>__*`), or a migrated
// always-allow rule would name an MCP server this build does not serve.
//
// Every expectation is DERIVED: the fixture's DDL is the manifest's own column keys, the brand pair
// comes from packages/installer/lib/brand.js (LEGACY/CURRENT + renameSpelling), and the rewritten value is
// compared against the class's own map. No brand literal is pinned here, so the oss export's renamed
// twin runs the same assertions.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home, no service, no port and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { planDb, migrateDb } = require('../lib/migrate/engine');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const COLUMNS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.reasons.json'), 'utf8'));

const CORE = COLUMNS.dbs['core.db'].tables;
const PERM_RULES = CORE.perm_rules;
const RETIRED = CORE.perm_rules_retired;

// The NON-identity brand pair (the export's, built as packages/installer/tests/migrate-brand-cells.test.js
// builds it), so the rewrite is exercised rather than the tools tree's identity maps.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = Object.freeze({ ...CURRENT, spellings: EXPORT_SPELLINGS });

// The permission-rule text whose server part names the LEGACY MCP server. Both spellings the class
// handles: the structured rule token and the client-normalized qualified tool name.
const legacyRule = () => `MCP(${LEGACY.mcpServerName}/example_tool)`;
const legacyGlobRule = () => `mcp__${LEGACY.mcpServerName}__*`;

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-perm-retired-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);

  const srcPath = path.join(dir, 'core.db');
  const db = new DatabaseSync(srcPath);
  // The DDL is the manifest's OWN column keys, so the fixture cannot drift from the reviewed list: a
  // source column the manifest lacks is a refusal, and a manifest column the source lacks is reported
  // (engine.js) — building from the manifest keys keeps the second case empty instead of noise.
  const columnsOf = (table) => Object.keys(table).filter((key) => !key.startsWith('$'));
  db.exec(`CREATE TABLE perm_rules (${columnsOf(PERM_RULES).map((c) => `"${c}" TEXT`).join(', ')})`);
  db.exec(`CREATE TABLE perm_rules_retired (${columnsOf(RETIRED).map((c) => `"${c}" TEXT`).join(', ')})`);

  // One live rule (the text under test) and one archived rule: the migrator must rewrite the archive
  // exactly as it rewrites the live table, so the restored row lands on the current server name.
  const live = Object.fromEntries(columnsOf(PERM_RULES).map((c) => [c, null]));
  Object.assign(live, { id: 'live-1', rule: legacyRule(), list_type: 'allow', scope: 'global', exceptions: '[]' });
  const archived = Object.fromEntries(columnsOf(RETIRED).map((c) => [c, null]));
  Object.assign(archived, {
    id: 'retired-1', rule: legacyRule(), list_type: 'allow', scope: 'global', exceptions: '[]',
    retired_at: '2026-01-02 03:04:05', retire_reason: 'unparseable',
  });
  const archivedGlob = { ...archived, id: 'retired-2', rule: legacyGlobRule() };
  const insert = (table, row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .run(...keys.map((k) => row[k]));
  };
  insert('perm_rules', live);
  insert('perm_rules_retired', archived);
  insert('perm_rules_retired', archivedGlob);
  db.close();
  return { dir, srcPath };
}

const rulesOf = (dbPath, table) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return new Map(db.prepare(`SELECT id, rule FROM ${table}`).all().map((row) => [row.id, row.rule]));
  } finally {
    db.close();
  }
};

test('the manifest classes core.db/perm_rules_retired the way it classes perm_rules, with a reason', () => {
  assert.equal(typeof RETIRED, 'object', 'core.db/perm_rules_retired must be a per-column manifest entry');
  // The archive copies every perm_rules column VERBATIM (the creator reads PRAGMA table_info(perm_rules)),
  // so each shared column carries perm_rules' own class — read from the manifest rather than restated.
  for (const [column, cls] of Object.entries(PERM_RULES)) {
    assert.equal(RETIRED[column], cls, `perm_rules_retired.${column} must mirror perm_rules.${column}`);
  }
  assert.equal(RETIRED.rule, 'mcp-tokens', 'the archived permission-rule text names the MCP server');
  // The two audit columns the mirror table does not have: a datetime stamp and a free-text reason, the
  // same class the timestamp/free-text columns beside them carry.
  assert.deepEqual(
    [RETIRED.retired_at, RETIRED.retire_reason],
    [PERM_RULES.created_at, PERM_RULES.created_at],
    'a timestamp and a free-text reason carry the same class as perm_rules.created_at',
  );
  assert.equal(typeof REASONS['legacyTables/core.db/perm_rules_retired'], 'string', 'the declaration has no reason row');
  assert.match(REASONS['legacyTables/core.db/perm_rules_retired'], /approval-rule-burn-down\.js/,
    'the reason must name the creator');
});

test('a core.db holding perm_rules_retired plans with no unclassified entry', (t) => {
  const f = fixture(t);
  const plan = planDb({ srcPath: f.srcPath, dbFile: 'core.db', classes: COLUMNS, maps: createMaps() });
  assert.deepEqual(plan.unclassified, [], `the archive table must be classed:\n${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.refusals, [], 'a classed table must not refuse');
  assert.deepEqual(plan.missing, [], 'the fixture is built from the manifest keys, so nothing is missing');
  // The table the guard is about is really the one the source holds, and it was WALKED, not carried:
  // the `mcp-tokens` scan is recorded per examined column, and it is not in any carry-over kind.
  assert.ok(!plan.ignored.includes('perm_rules_retired'), 'perm_rules_retired must not be an ignored table');
  assert.ok(!plan.residue.includes('perm_rules_retired'), 'perm_rules_retired must not be a residue table');
  assert.ok(Object.prototype.hasOwnProperty.call(plan.mcpTokens, 'perm_rules_retired.rule'),
    `the archive's rule column must be the scanned mcp-tokens column:\n${Object.keys(plan.mcpTokens).join(', ')}`);
  // The scan really ran over the archive's rule column: the plan's counts equal the class map's own
  // counts over the fixture's rule values (derived, so a change to the class moves both sides), and
  // nothing was left partial/unrewritten — a bare-server or URL/path run would land there.
  const maps = createMaps();
  const counted = { rewritten: { qualified: 0, bare: 0 }, unrewritten: { partial: 0, 'url-or-path': 0, 'bare-server-name': 0 } };
  for (const rule of rulesOf(f.srcPath, 'perm_rules_retired').values()) {
    const per = maps.mcpTokenCounts(rule);
    for (const kind of Object.keys(counted)) {
      for (const key of Object.keys(counted[kind])) counted[kind][key] += per[kind][key];
    }
  }
  assert.ok(counted.rewritten.qualified + counted.rewritten.bare > 0, 'the fixture must hold brand-named rules');
  assert.deepEqual(plan.mcpTokens['perm_rules_retired.rule'], counted);
});

test('the archived rule is rewritten to the current MCP server name (the class\'s own map)', (t) => {
  const f = fixture(t);
  const dstPath = path.join(path.dirname(f.srcPath), 'out-core.db');
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome: '/Users/example-alice', toHome: '/Users/example-bob' });
  const result = migrateDb({ srcPath: f.srcPath, dstPath, dbFile: 'core.db', classes: COLUMNS, maps });
  assert.equal(result.integrity, 'ok');

  // The expectation is the CLASS'S OWN MAP over the legacy literal, never a restated brand spelling, so
  // the export's renamed twin (LEGACY.mcpServerName -> the export spelling) runs the same assertion.
  assert.equal(maps.mapMcpTokens(legacyRule()), `MCP(${renameSpelling(LEGACY.mcpServerName, LEGACY.spellings, EXPORT_SPELLINGS)}/example_tool)`);
  const live = rulesOf(dstPath, 'perm_rules');
  const archived = rulesOf(dstPath, 'perm_rules_retired');
  assert.equal(live.get('live-1'), maps.mapMcpTokens(legacyRule()));
  assert.equal(archived.get('retired-1'), maps.mapMcpTokens(legacyRule()));
  // The `mcp__<server>__*` form is the same archive column, so the restore source keeps naming a server
  // this build serves — an untouched legacy token would silently stop matching after the migration.
  assert.equal(archived.get('retired-2'), maps.mapMcpTokens(legacyGlobRule()));
  // A brand-spelled server name in the legacy build is not the current one, so the rewrite is visible:
  // the tools tree's own pair is the identity, the export pair's is not (asserted on the value itself).
  assert.equal(renameSpelling(LEGACY.mcpServerName, LEGACY.spellings, CURRENT.spellings), CURRENT.mcpServerName);
});
