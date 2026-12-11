'use strict';
const { readCtmDbSource } = require('./helpers/ctm-server-source');

// Enforcement of the CTM main-loop / DB-lock fix: every storage op
// declares a domain, so the core/firehose/telemetry split does not erode as
// tables are added. This is pure metadata verification: it parses source
// files and requires the pure lib/db-domains.js + packages/shared/storage/contract.js
// modules. It never opens a database (no db.initDb() — see project
// CLAUDE.md's "never bare db.initDb()" rule; this gate doesn't need a DB at
// all, isolated or otherwise).
//
// Two scans, deliberately different scope:
//   1. db.js only — the narrower scope.
//   2. db.js + the small set of lib/*.js modules that own their own schema
//      and are called from db.js's migration ladder (SCHEMA_SOURCE_FILES in
//      lib/db-domains.js) — several firehose tables
//      (transcript_events, conversation_sources, …) are declared there, not
//      in db.js, so scan #1 alone would under-count the live schema.
// Both must be fully covered by TABLE_DOMAINS.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DOMAINS,
  SCHEMA_SOURCE_FILES,
  TABLE_DOMAINS,
  FTS_CONTENT_TABLE,
  CTM_WRITE_OPS,
  CROSS_DOMAIN_OPS,
  domainForTable,
  isKnownTable,
  isBaseResidentTable,
  describeMutationRouting,
} = require('../lib/db-domains');
const { USER_BLOCKING_MUTATION_ACTIONS, getDbOwnerDispatchDeclaration } = require('../lib/db-owner-op-registry');
const { createUsageAccountingBindings } = require('../lib/usage-accounting-store');
const { tablesDeclaredIn } = require('./helpers/tables-declared-in');

const { OP_META } = require('@memda/shared/storage/contract');
const {
  CTM_DOMAIN_OPERATION_META,
  WORKSPACE_ACTIVITY_OWNER_WRITE_OPS,
} = require('@memda/shared/storage/ctm-domain-operation-contract');

const REPO_ROOT = path.join(__dirname, '..');

test('Gate 2a: every table declared in db.js is classified in TABLE_DOMAINS', () => {
  const declared = tablesDeclaredIn(path.join(REPO_ROOT, 'db.js'));
  assert.ok(declared.size > 50, `sanity: expected many CREATE TABLE statements in db.js, found ${declared.size}`);
  const unclassified = [...declared].filter((name) => !isKnownTable(name)).sort();
  assert.deepStrictEqual(unclassified, [], `unclassified table(s) found in db.js: ${unclassified.join(', ')}`);
});

test('TABLE_DOMAINS is the same canonical frozen map through the db-domains API', () => {
  const canonical = require('../lib/db-domain-tables').TABLE_DOMAINS;
  assert.strictEqual(TABLE_DOMAINS, canonical,
    'db-domains re-exports the canonical table map without a drift-prone copy');
  assert.equal(Object.isFrozen(TABLE_DOMAINS), true);
});

test('Gate 2a-full: every table declared across SCHEMA_SOURCE_FILES is classified in TABLE_DOMAINS', () => {
  const declared = new Set();
  for (const rel of SCHEMA_SOURCE_FILES) {
    for (const name of tablesDeclaredIn(path.join(REPO_ROOT, rel))) declared.add(name);
  }
  assert.ok(declared.size > 100, `sanity: expected 100+ live tables across SCHEMA_SOURCE_FILES, found ${declared.size}`);
  const unclassified = [...declared].filter((name) => !isKnownTable(name)).sort();
  assert.deepStrictEqual(unclassified, [], `unclassified table(s) found across SCHEMA_SOURCE_FILES: ${unclassified.join(', ')}`);

  // The converse also matters: every table this module CLAIMS is live should
  // actually be declared somewhere in SCHEMA_SOURCE_FILES, so TABLE_DOMAINS
  // never silently accumulates a stale/renamed entry.
  const stale = Object.keys(TABLE_DOMAINS).filter((name) => !declared.has(name)).sort();
  assert.deepStrictEqual(stale, [], `TABLE_DOMAINS has table(s) not declared in any SCHEMA_SOURCE_FILES: ${stale.join(', ')}`);
});

test('Gate 2a-preflight: retained-history migration schema stays in the firehose inventory', () => {
  const migrationSource = '../../tools/conversation-storage-v2-migration.js';
  assert.ok(
    SCHEMA_SOURCE_FILES.includes(migrationSource),
    'the restart preflight creates persistent schema before CTM init and must be part of the schema inventory'
  );
  assert.equal(
    TABLE_DOMAINS.conversation_retained_history_guard_v2,
    'firehose',
    'the guard must remain beside the retained firehose history it certifies'
  );
});

test('Gate 2b: every FTS table shares its content table\'s domain', () => {
  const mismatches = [];
  for (const [fts, content] of Object.entries(FTS_CONTENT_TABLE)) {
    const ftsDomain = domainForTable(fts);
    const contentDomain = domainForTable(content);
    if (ftsDomain !== contentDomain) {
      mismatches.push(`${fts}(${ftsDomain}) != ${content}(${contentDomain})`);
    }
  }
  assert.deepStrictEqual(mismatches, [], `FTS/content domain mismatch: ${mismatches.join('; ')}`);
});

test('Gate 2c: every CTM write op in OP_META declares a valid domain', () => {
  const missing = [];
  const invalid = [];
  const wrongKind = [];
  for (const name of CTM_WRITE_OPS) {
    const meta = OP_META[name];
    if (!meta) { missing.push(name); continue; }
    if (meta.kind !== 'write') { wrongKind.push(`${name} (kind=${meta.kind})`); continue; }
    if (!meta.domain || !DOMAINS.includes(meta.domain)) invalid.push(`${name} (domain=${meta.domain})`);
  }
  assert.deepStrictEqual(missing, [], `CTM_WRITE_OPS name(s) not found in OP_META at all: ${missing.join(', ')}`);
  assert.deepStrictEqual(wrongKind, [], `CTM_WRITE_OPS entrie(s) whose OP_META kind isn't 'write': ${wrongKind.join(', ')}`);
  assert.deepStrictEqual(invalid, [], `untagged or invalid-domain write op(s): ${invalid.join(', ')}`);
});

test('Gate 2c-inventory: no OTHER OP_META write op accidentally carries a CTM domain tag', () => {
  // A write op outside CTM_WRITE_OPS (e.g. a Memda brain.db op) picking up a
  // domain tag would be a false claim — CTM's core/firehose/telemetry split
  // is specific to task-manager.db and says nothing about brain.db. This
  // guards against a future edit tagging the wrong op by mistake.
  const ctmSet = new Set(CTM_WRITE_OPS);
  const unexpected = Object.entries(OP_META)
    .filter(([name, meta]) => meta && meta.kind === 'write' && meta.domain !== undefined && !ctmSet.has(name))
    .map(([name]) => name)
    .sort();
  assert.deepStrictEqual(unexpected, [], `write op(s) outside CTM_WRITE_OPS unexpectedly carry a domain tag: ${unexpected.join(', ')}`);
});

// ── Gate 2d ──
// Gates 2a-2c verify the OP_META METADATA tag is present and valid, but say nothing
// about whether the function's own IMPLEMENTATION actually resolves its handle by
// domain at runtime. That gap is real: a function can carry a correct
// `domain: 'core'` OP_META tag while its db.js body still
// calls bare getDb() — invisible to Gates 2a-2c.
// This gate closes that gap with a mechanical sweep: for every CTM_WRITE_OPS name
// whose implementation lives in db.js, extract the function body (brace-matched) and flag it
// if it references getDb() (not getDomainDb(...)) AND touches a table classified to a real
// domain (core/telemetry) that is neither firehose (never splits) nor base-resident (declared
// core/telemetry for TAGGING but physically never extracts, per BASE_RESIDENT_TABLES).
//
// A function landing on the flagged list is not automatically a bug — see KNOWN_SAFE_BARE_GETDB
// below for the two reviewed exceptions — but a NEW name appearing here unreviewed is exactly
// the class of routing mismatch this gate exists to catch before it reaches production.
// Strip `//` and `/* */` comments (replacing their content with spaces so byte offsets
// used by _findDbJsFunctionBody's brace-matching are unaffected) before scanning for
// getDb()/table identifiers below. Without this, a function's OWN explanatory comment
// about why it does or doesn't call getDb() (exactly what this fix's commit adds) would
// trip the sweep on prose, not code — a real false-positive this gate hit while it was
// being written. Not fully string-literal-aware (doesn't special-case `//` inside a JS
// string), but db.js's write-op function bodies don't contain URLs/comments-in-strings
// that would matter here, so this stays a lightweight heuristic mirroring
// bin/main-thread-lint.js's maskNonCode rather than a full JS parser.
function _maskComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
    } else if (two === '/*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (let j = i; j < stop; j++) out += (source[j] === '\n') ? '\n' : ' ';
      i = stop;
    } else {
      out += source[i];
      i += 1;
    }
  }
  return out;
}

function _findDbJsFunctionBody(source, name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = re.exec(source);
  if (!m) return null;
  const startBrace = source.indexOf('{', m.index);
  if (startBrace === -1) return null;
  let depth = 0;
  for (let i = startBrace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(m.index, i + 1);
    }
  }
  return null;
}

// Tables this sweep is KNOWN to flag, reviewed and left alone, with why:
const KNOWN_SAFE_BARE_GETDB = Object.freeze({
  // settings is deliberately base-resident so startup can resolve domain-routing flip markers
  // before the split databases are open. setSetting uses the base handle for that primary row
  // and an explicit dbFor('sync_outbox') handle for its best-effort cross-domain fan-out; the
  // source sweep sees the outbox table name but there is no bare-handle routing mismatch.
  setSetting:
    "base-resident settings write plus explicitly routed dbFor('sync_outbox') fan-out",
  // deleteSetting is setSetting's DELETE sibling: same
  // base-resident settings handle, same explicitly routed dbFor('sync_outbox') fan-out.
  deleteSetting:
    "base-resident settings delete plus explicitly routed dbFor('sync_outbox') fan-out (setSetting's sibling)",
  // Already the documented CROSS_DOMAIN_OPS case — its primary table is core but it
  // deliberately spans firehose/telemetry in one transaction today; a real
  // per-domain-atomic fix is a separate concern, out of scope here.
  deleteCtmSession:
    'documented CROSS_DOMAIN_OPS case (lib/db-domains.js) — cross-domain single-transaction, saga scope, a separate concern',
  // NOTE: flushSessionMetadataUpdates was previously allowlisted here as "worker-exclusive
  // dispatch, no main-thread bypass call site exists" — but tests/conversation-reimport-storm.test.js
  // and tests/session-metadata-updates-batch.test.js both call db.flushSessionMetadataUpdates()
  // directly from a no-worker test context, which IS a bypass of _runCtmDbWorkerOp's routing (the
  // allowlist justification was wrong about "anywhere"). Fixed to dbFor('agent_sessions') instead
  // of getDb(), root-caused via those
  // two tests' SQLITE_ERROR/AssertionError failures under CTM_DB_DOMAIN_SPLIT=1. No longer bare
  // getDb(), so no longer flagged by this sweep — entry removed per the staleness check below.
  //
  // NOTE: detachPromotedProviderChildSessions was previously allowlisted here as "migration-only
  // (runs pre-flip only) + cross-domain single-transaction (core + firehose/telemetry), same shape
  // as deleteCtmSession" — but tests/migration-v1.test.js's "detaches accidentally promoted Codex
  // subagents without deleting their identity" failed under CTM_DB_DOMAIN_SPLIT=1 (a bare-init
  // consumer running the function post-flip, not the migration-only path the allowlist assumed).
  // Root cause: detachPromotedProviderChildSessions itself now reads/updates/deletes
  // agent_sessions/ctm_sessions (both 'core') via getDomainDb('core') instead of getDb() — safe
  // because both tables are the SAME domain, unlike the "naive swap" this entry used to warn
  // against. Its cross-domain fan-out, _cleanupDetachedProviderChildCtmSession, was changed
  // separately: instead of writing every table through the caller's single handle, each table's
  // DELETE now resolves its OWN domain handle via _resolveTableDb(table) — the per-domain-statement
  // split requires, not an ATTACH and not a single shared handle.
  // No longer bare getDb(), so no longer
  // flagged by this sweep — entry removed per the staleness check below.
});

test('Gate 2d: no NEW bare-getDb() domain-routing mismatch among db.js CTM_WRITE_OPS implementations', () => {
  const dbJsSource = _maskComments(readCtmDbSource());
  const tableNamesLongestFirst = Object.keys(TABLE_DOMAINS).sort((a, b) => b.length - a.length);
  const flagged = [];

  for (const name of CTM_WRITE_OPS) {
    const body = _findDbJsFunctionBody(dbJsSource, name);
    if (!body) continue; // implementation lives elsewhere (worker op, lib/*.js store) — out of this sweep's scope
    if (!/\bgetDb\s*\(\s*\)/.test(body)) continue; // never touches the bare handle at all
    const referenced = tableNamesLongestFirst.filter((t) => new RegExp(`\\b${t}\\b`).test(body));
    const mismatched = referenced.filter((t) => TABLE_DOMAINS[t] !== 'firehose' && !isBaseResidentTable(t));
    if (mismatched.length) flagged.push({ name, tables: mismatched });
  }

  const unreviewed = flagged.filter((f) => !Object.prototype.hasOwnProperty.call(KNOWN_SAFE_BARE_GETDB, f.name));
  assert.deepStrictEqual(
    unreviewed.map((f) => `${f.name} (${f.tables.join(', ')})`),
    [],
    'CTM_WRITE_OPS function(s) in db.js reference getDb() (not getDomainDb) while touching a ' +
    'core/telemetry table that is not base-resident — this is the routing-mismatch ' +
    'class (correct OP_META tag, wrong runtime handle). Either convert the function to ' +
    'getDomainDb(<domain>) or add it to KNOWN_SAFE_BARE_GETDB above with a reviewed justification.'
  );

  // The allowlist itself must stay minimal and every entry must still actually be flagged —
  // an unused entry means the function was fixed (or removed) and the allowlist is stale.
  const flaggedNames = new Set(flagged.map((f) => f.name));
  const staleAllowlistEntries = Object.keys(KNOWN_SAFE_BARE_GETDB).filter((n) => !flaggedNames.has(n));
  assert.deepStrictEqual(
    staleAllowlistEntries, [],
    `KNOWN_SAFE_BARE_GETDB entrie(s) no longer flagged by the sweep (remove them): ${staleAllowlistEntries.join(', ')}`
  );
});

// ── Gates 2g/2h/2i ──
// Gates 2a-2d verify the METADATA of ops someone remembered to list. An action that
// has no OP_META row at all is the gap this gate targets: a
// runDbMutation payload whose action carries no .domain falls through lib/dal.js's
// resolveDomain() to the BASE (firehose) writer — the same serial thread that runs
// conversation import, byte backfill and WAL checkpoints. Nothing could notice, because
// every existing gate enumerated a narrower set (Gate 2c walks CTM_WRITE_OPS; the
// integration routing gate skips actions with no same-named db.js function).
//
// These three gates are derived from the ACTION REGISTRY itself via
// lib/db-domains.js's describeMutationRouting(), so a new action cannot be
// forgotten: the only way to pass is to add an OP_META row that names a domain or pins
// `writer: 'base'`.
//
// The action list is derived WITHOUT `require('../db')` — requiring db.js from a unit
// tier file reclassifies it as integration (bin/classify-test-tier.js's
// HEAVY_REQUIRE_RE), and this file deliberately never opens a database (header comment).
// Instead db.js's SOURCE is parsed for the closed literal map, and the one spread the map
// contains (usage-accounting actions) is resolved by calling its own factory with a
// throwing accessor — neither path opens a handle. (Same source-contract pattern as
// tests/worker-sessions-single-writer.test.js.)
const { maskNonCode } = require('../../../tools/lib/lint-mask');

// Extract the string keys of `const DB_OWNER_MUTATION_ACTIONS = Object.freeze({ ... })`
// from db.js's source, at nesting depth 0 of the object literal. Comment/string content is
// masked first so prose and quoted SQL can't be mistaken for keys.
function _dbOwnerMutationActionNames(source) {
  const masked = maskNonCode(source);
  const marker = /\bDB_OWNER_MUTATION_ACTIONS\s*=\s*Object\.freeze\s*\(\s*\{/.exec(masked);
  assert.ok(marker, 'db.js must still declare the closed DB_OWNER_MUTATION_ACTIONS map');
  const open = masked.indexOf('{', marker.index);
  let depth = 0;
  let close = -1;
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') { depth -= 1; if (depth === 0) { close = i; break; } }
  }
  assert.ok(close > open, 'DB_OWNER_MUTATION_ACTIONS object literal must be brace-balanced');
  const body = masked.slice(open + 1, close);
  const names = [];
  let nest = 0;
  let token = '';
  const flush = () => {
    const t = token.trim();
    token = '';
    const m = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(t);
    if (m) names.push(m[1]);
  };
  for (const ch of body) {
    if (ch === '(' || ch === '[' || ch === '{') nest += 1;
    else if (ch === ')' || ch === ']' || ch === '}') nest -= 1;
    if (nest === 0 && ch === ',') { flush(); continue; }
    token += ch;
  }
  flush();
  return names;
}

// The map's one spread: `...usageAccountingStore.dbOwnerMutationActions`. Resolved by
// calling the factory with a throwing `getDomainDb` — it builds the closed map eagerly and
// only ever calls the accessor from inside its ops, so no handle is opened.
function _mutationActionNames() {
  const staticNames = _dbOwnerMutationActionNames(readCtmDbSource());
  const usageNames = Object.keys(createUsageAccountingBindings(() => {
    throw new Error('db-domains gate: no handle may be opened while enumerating mutation actions');
  }).dbOwnerMutationActions);
  return { staticNames, usageNames, all: [...new Set([...staticNames, ...usageNames])] };
}

const MUTATION_ACTIONS = _mutationActionNames();

function _routingRows(mutationActions) {
  return describeMutationRouting({
    mutationActions,
    opMeta: OP_META,
    userBlocking: USER_BLOCKING_MUTATION_ACTIONS,
  });
}

test('Gate 2g: every db-owner mutation action declares a writer (domain or writer:\'base\')', () => {
  // Sanity: the derivation must actually see the whole registry, not an empty/partial parse.
  assert.ok(MUTATION_ACTIONS.all.length > 200,
    `expected 200+ mutation actions, derived ${MUTATION_ACTIONS.all.length}`);
  assert.equal(MUTATION_ACTIONS.all.length, new Set(MUTATION_ACTIONS.all).size, 'no duplicate action names');

  const unrouted = _routingRows(MUTATION_ACTIONS.all)
    .filter((row) => row.domain === null && row.writer !== 'base')
    .map((row) => row.action);
  assert.deepStrictEqual(unrouted, [],
    'db-owner mutation action(s) with NO routing declaration — each runs on the BASE (firehose) '
    + 'writer behind conversation import. Add an OP_META entry in packages/shared/storage/contract.js that '
    + 'names the op for its domain (`domain: \'core\'|\'telemetry\'|\'firehose\'`), or pin it with '
    + '`writer: \'base\'` when running on the base worker is deliberate (see the block\'s '
    + 'comments for the CROSS-DOMAIN / file-level cases): ' + unrouted.join(', '));

  // The converse keeps the declarations honest: a declared domain must be a real one.
  const badDomains = _routingRows(MUTATION_ACTIONS.all)
    .filter((row) => row.domain !== null && !DOMAINS.includes(row.domain))
    .map((row) => `${row.action} (domain=${row.domain})`);
  assert.deepStrictEqual(badDomains, [], `mutation action(s) with an unknown domain: ${badDomains.join(', ')}`);
});

test('Gate 2h: a user-blocking mutation action never lands on firehose, null, or writer:\'base\'', () => {
  // The user-blocking set is the registry's own (lib/db-owner-op-registry.js) — reclassifying
  // an action out of this gate means editing that registry, which server.js already guards
  // ("Do NOT reclassify the op as background to dodge the assert").
  const rows = _routingRows(MUTATION_ACTIONS.all).filter((row) => row.userBlocking);
  assert.ok(rows.length >= 20, `expected 20+ user-blocking actions in the registry, saw ${rows.length}`);

  const bad = rows
    .filter((row) => row.domain === null || row.domain === 'firehose' || row.writer === 'base')
    .map((row) => `${row.action} (domain=${row.domain}, writer=${row.writer})`);
  assert.deepStrictEqual(bad, [],
    'user-blocking mutation action(s) routed to the base/firehose writer — a permission prompt, '
    + 'session title or pasted-image row would then queue behind conversation import and blow the '
    + '10 s client timeout: ' + bad.join(', '));

  // Telemetry is allowed (the approval-decision family is telemetry by TABLE_DOMAINS), but a
  // user-blocking action must never be left UNTAGGED — that is the same base-worker fall-through.
  const untagged = rows.filter((row) => row.domain === null).map((row) => row.action);
  assert.deepStrictEqual(untagged, [], `user-blocking action(s) with no domain tag: ${untagged.join(', ')}`);
});

test('Gate 2i: an OP_META domain tag matches the domain of every table the entry lists', () => {
  // `tables: [...]` is new. It records what the op writes, so a later SQL edit
  // that adds a cross-domain table (the hazard: a domain worker's getDb() is that domain's
  // file, so a firehose table there would fail or no-op) is caught here rather than in
  // production. writer:'base' entries are exempt — a pinned op deliberately spans domains
  // (that is WHY it is pinned), so a single tag cannot describe it. (A later SQL edit is only
  // caught if `tables` is updated too; that is this gate's stated limit.)
  const mismatches = [];
  let checked = 0;
  for (const [name, meta] of Object.entries(OP_META)) {
    if (!meta || !Array.isArray(meta.tables)) continue;
    if (meta.writer === 'base') continue; // pinned: cross-domain or file-level by construction
    assert.ok(meta.domain, `OP_META.${name} lists tables but declares no domain`);
    for (const table of meta.tables) {
      checked += 1;
      let tableDomain;
      try {
        tableDomain = domainForTable(table);
      } catch (err) {
        mismatches.push(`${name}: ${err.message}`);
        continue;
      }
      if (tableDomain !== meta.domain) mismatches.push(`${name}: ${table}(${tableDomain}) != ${meta.domain}`);
    }
  }
  assert.ok(checked > 60, `expected 60+ declared table/tag pairs to check, saw ${checked}`);
  assert.deepStrictEqual(mismatches, [],
    `OP_META entry whose declared domain disagrees with a table it lists: ${mismatches.join('; ')}`);
});

test('the routing list is derived at runtime — a new action is reported unrouted', () => {
  // The gate above must not be satisfiable by a stale hand-list: feed describeMutationRouting
  // a COPY of the real action list plus a fake action and confirm it comes back unrouted.
  const fake = 'aBrandNewMutationActionThatNobodyRoutedYet';
  assert.ok(!MUTATION_ACTIONS.all.includes(fake), 'the fake action must not already exist');
  const withFake = [...MUTATION_ACTIONS.all, fake];
  const unrouted = _routingRows(withFake)
    .filter((row) => row.domain === null && row.writer !== 'base')
    .map((row) => row.action);
  assert.deepStrictEqual(unrouted, [fake],
    'a runtime-added action must be reported unrouted (and only it)');

  // ...and giving it a routing declaration removes it, i.e. the gate is driven by OP_META.
  const routed = describeMutationRouting({
    mutationActions: withFake,
    opMeta: { ...OP_META, [fake]: { kind: 'write', equality: 'exact', domain: 'core' } },
    userBlocking: USER_BLOCKING_MUTATION_ACTIONS,
  }).filter((row) => row.domain === null && row.writer !== 'base');
  assert.deepStrictEqual(routed, [], 'declaring a domain for the fake action satisfies the gate');

  const pinned = describeMutationRouting({
    mutationActions: withFake,
    opMeta: { ...OP_META, [fake]: { kind: 'write', equality: 'exact', writer: 'base' } },
    userBlocking: USER_BLOCKING_MUTATION_ACTIONS,
  }).find((row) => row.action === fake);
  assert.deepStrictEqual(pinned, { action: fake, domain: null, writer: 'base', userBlocking: false },
    'writer:\'base\' is reported as an explicit pin, not as an omission');
});

test('domainForTable throws on an unknown table name', () => {
  assert.throws(() => domainForTable('this_table_does_not_exist'), /no domain classification/);
});

test('domainForTable returns a value from DOMAINS for every classified table', () => {
  const bad = Object.entries(TABLE_DOMAINS).filter(([, domain]) => !DOMAINS.includes(domain));
  assert.deepStrictEqual(bad, [], `table(s) with an invalid domain: ${bad.map(([n]) => n).join(', ')}`);
});

// ── The workspace-activity owner-write contracts ──
// The two `session_workspace_activity` owner writes are declared ONCE, in the existing
// domain-operation metadata module the frozen dispatcher contract spreads — not as a second
// hand-kept list. These are PRODUCTION-module contracts (require + assert), never a source
// scan: the metadata module, its dispatcher spread, the derived subset, CTM_WRITE_OPS's
// membership of it, and the owner registry's dispatch class.
const WORKSPACE_ACTIVITY_TABLE = 'session_workspace_activity';
const WORKSPACE_ACTIVITY_OWNER_OPS = {
  revalidateSessionWorkspaceSelection: { kind: 'write', equality: 'exact', domain: 'core', tables: [WORKSPACE_ACTIVITY_TABLE] },
  bindSessionWorkspaceActivitySource: { kind: 'write', equality: 'exact', domain: 'core', tables: [WORKSPACE_ACTIVITY_TABLE] },
};

test('both workspace-activity owner writes keep their exact core write metadata', () => {
  assert.deepStrictEqual(Object.keys(WORKSPACE_ACTIVITY_OWNER_OPS).sort(),
    ['bindSessionWorkspaceActivitySource', 'revalidateSessionWorkspaceSelection'],
    'sanity: exactly the two owner actions are under contract here');
  for (const [name, meta] of Object.entries(WORKSPACE_ACTIVITY_OWNER_OPS)) {
    assert.deepStrictEqual(CTM_DOMAIN_OPERATION_META[name], meta,
      `${name} must keep kind:'write' / equality:'exact' / domain:'core' on ${WORKSPACE_ACTIVITY_TABLE}`);
    assert.deepStrictEqual(OP_META[name], meta,
      `the frozen dispatcher contract must SPREAD the same ${name} entry, not keep a divergent copy`);
  }
});

test('both owner writes dispatch to the core writer as background work, never base/firehose', () => {
  const names = Object.keys(WORKSPACE_ACTIVITY_OWNER_OPS);
  const rows = describeMutationRouting({
    mutationActions: names,
    opMeta: OP_META,
    userBlocking: USER_BLOCKING_MUTATION_ACTIONS,
  });
  assert.deepStrictEqual(rows.map((row) => `${row.action}|${row.domain}|${row.writer}|${row.userBlocking}`),
    names.map((name) => `${name}|core|null|false`),
    "each op must resolve to the core domain with no writer:'base' pin, as background (non-user-blocking) work");
  for (const name of names) {
    assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: name }).opClass, 'background',
      `${name} must stay classified background in the owner registry`);
  }
  assert.equal(domainForTable(WORKSPACE_ACTIVITY_TABLE), 'core',
    'the table these ops write must itself be core — the tag and the table cannot disagree');
});

test('CTM_WRITE_OPS carries each owner write exactly once', () => {
  for (const name of Object.keys(WORKSPACE_ACTIVITY_OWNER_OPS)) {
    assert.equal(CTM_WRITE_OPS.filter((entry) => entry === name).length, 1,
      `${name} must appear exactly once in CTM_WRITE_OPS`);
  }
  assert.equal(new Set(CTM_WRITE_OPS).size, CTM_WRITE_OPS.length,
    'CTM_WRITE_OPS must not gain a duplicate name');
  assert.ok(Object.isFrozen(CTM_WRITE_OPS), 'CTM_WRITE_OPS stays frozen');
  assert.deepStrictEqual(CTM_WRITE_OPS.slice(-WORKSPACE_ACTIVITY_OWNER_WRITE_OPS.length),
    [...WORKSPACE_ACTIVITY_OWNER_WRITE_OPS],
    'the literal list concatenates the exported subset (db-domains.js must not re-list the names)');
});

test('the exported subset is exactly the metadata\'s session_workspace_activity writes', () => {
  const derived = Object.entries(CTM_DOMAIN_OPERATION_META)
    .filter(([, meta]) => meta.kind === 'write' && Array.isArray(meta.tables)
      && meta.tables.includes(WORKSPACE_ACTIVITY_TABLE))
    .map(([name]) => name);
  assert.deepStrictEqual([...WORKSPACE_ACTIVITY_OWNER_WRITE_OPS], derived,
    'the subset must be DERIVED from the metadata — a hand-kept second list would drift');
  assert.deepStrictEqual([...WORKSPACE_ACTIVITY_OWNER_WRITE_OPS].sort(),
    Object.keys(WORKSPACE_ACTIVITY_OWNER_OPS).sort(),
    'no other metadata write declares the table, and neither owner write is missing');
  assert.ok(Object.isFrozen(WORKSPACE_ACTIVITY_OWNER_WRITE_OPS), 'the subset must be immutable');
  for (const name of WORKSPACE_ACTIVITY_OWNER_WRITE_OPS) {
    assert.equal(CTM_DOMAIN_OPERATION_META[name].kind, 'write', `${name} in the write subset must be kind:'write'`);
    assert.ok(CTM_DOMAIN_OPERATION_META[name].tables.includes(WORKSPACE_ACTIVITY_TABLE),
      `${name} must declare the table it writes`);
  }
});

test('the domain-operation metadata module has exactly one copy, the canonical packages/shared/ one', () => {
  // The memda/shared duplicates were removed: Memda requires ../shared/X directly, so the
  // drift this case once guarded (canonical vs vendored mirror) can no longer happen. What it guards
  // now is that the single copy exists and no mirror comes back.
  // Located through the module this file already requires, never a repo-relative literal: the OSS
  // export moves the shared project (its tools-repo path -> packages/shared/), so a `packages/shared...`
  // join named a path that only exists in the tools layout.
  const canonical = require.resolve('@memda/shared/storage/ctm-domain-operation-contract');
  const sharedDir = path.resolve(path.dirname(canonical), '..');
  const inShared = path.join(path.basename(sharedDir), path.relative(sharedDir, canonical));
  assert.ok(fs.existsSync(canonical), `${inShared} (the canonical copy) is missing`);
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, '..', 'agent', inShared)),
    `packages/agent/${inShared} is back: Memda must require the single ../shared copy, not a vendored mirror`);
});

test('queue-origin authority table and schema source stay in the canonical core domain', () => {
  const { TABLE } = require('../lib/migrations/queue-session-origin');
  assert.equal(TABLE, 'session_queue_origin');
  assert.equal(domainForTable(TABLE), 'core');
  assert.ok(SCHEMA_SOURCE_FILES.some(file => file.endsWith('lib/migrations/queue-session-origin.js')));
});

// ── The bound registry ──
// Every core table declares HOW its row count is bounded (live-cardinality / retention /
// compaction / fixed), and every sweep reference resolves to an exported function. Derived from
// TABLE_DOMAINS (never a hand-kept second list), so a new core table cannot land without a
// declaration, and a renamed/removed sweep fn fails the same case by name.
const { CORE_TABLE_BOUNDS } = require('../lib/db-domain-tables');

const CORE_BOUND_KINDS = new Set(['live-cardinality', 'retention', 'compaction', 'fixed']);

function _coreTablesOf(domains) {
  return Object.keys(domains).filter((name) => domains[name] === 'core');
}

/** The gate's decision procedure, callable with a fixture map so a test can prove it fails. */
function _coreBoundViolations(coreTables, bounds) {
  const problems = [];
  for (const table of coreTables) {
    const bound = bounds[table];
    if (!bound) { problems.push(`${table}: no CORE_TABLE_BOUNDS entry`); continue; }
    if (!CORE_BOUND_KINDS.has(bound.kind)) { problems.push(`${table}: unknown bound kind ${JSON.stringify(bound.kind)}`); continue; }
    if (bound.kind === 'live-cardinality') {
      if (typeof bound.of !== 'string' || !(bound.of in TABLE_DOMAINS)) {
        problems.push(`${table}: live-cardinality of unknown table ${JSON.stringify(bound.of)}`);
      }
      continue;
    }
    if (bound.kind === 'retention' || bound.kind === 'compaction') {
      if (typeof bound.sweep !== 'string' || !bound.sweep.includes('#')) {
        problems.push(`${table}: ${bound.kind} needs a 'module#fn' sweep`);
        continue;
      }
      const [mod, fn] = bound.sweep.split('#');
      // A closed, literal table of sweep modules (dynamic-require-lint): a new sweep module is added here.
      const SWEEP_MODULES = {
        'db/parts/14-record-sync.js': () => require('../db/parts/14-record-sync.js'),
        'lib/storage/population-history-store.js': () => require('../lib/storage/population-history-store.js'),
        'lib/storage/population-history-compaction.js': () => require('../lib/storage/population-history-compaction.js'),
      };
      if (!Object.prototype.hasOwnProperty.call(SWEEP_MODULES, mod)) {
        problems.push(`${table}: sweep module ${mod} is not in the gate's SWEEP_MODULES table`);
        continue;
      }
      let exported;
      try {
        exported = SWEEP_MODULES[mod]();
      } catch (err) {
        problems.push(`${table}: cannot require sweep module ${mod}: ${err.message}`);
        continue;
      }
      if (typeof exported?.[fn] !== 'function') problems.push(`${table}: ${bound.sweep} does not export function ${fn}`);
      continue;
    }
    // 'fixed' — nothing further to resolve.
  }
  return problems;
}

test('Gate 2j: every core table declares a growth bound, and every sweep reference resolves', () => {
  const coreTables = _coreTablesOf(TABLE_DOMAINS);
  assert.ok(coreTables.length > 100, `sanity: expected 100+ core tables, saw ${coreTables.length}`);
  assert.deepStrictEqual(_coreBoundViolations(coreTables, CORE_TABLE_BOUNDS), []);

  // The converse keeps the registry honest: no entry for a non-core or unknown table.
  const nonCore = Object.keys(CORE_TABLE_BOUNDS).filter((name) => TABLE_DOMAINS[name] !== 'core').sort();
  assert.deepStrictEqual(nonCore, [], `CORE_TABLE_BOUNDS entrie(s) for non-core/unknown tables: ${nonCore.join(', ')}`);

  // The two headline growth tables name the pinned sweeps.
  assert.deepStrictEqual(CORE_TABLE_BOUNDS.sync_outbox,
    { kind: 'retention', sweep: 'db/parts/14-record-sync.js#pruneSyncOutbox' });
  assert.equal(CORE_TABLE_BOUNDS.population_history_entries.kind, 'compaction');
  assert.equal(CORE_TABLE_BOUNDS.population_history_entries.sweep,
    'lib/storage/population-history-compaction.js#runCompactionSweep');
  assert.deepStrictEqual(CORE_TABLE_BOUNDS.population_history_fanout, CORE_TABLE_BOUNDS.population_history_entries);
});

test('a core table with no bound declaration is reported by name (the gate fails)', () => {
  const fixture = 'a_brand_new_core_table_with_no_bound';
  assert.ok(!(fixture in TABLE_DOMAINS), 'the fixture table must not already exist');
  assert.ok(!(fixture in CORE_TABLE_BOUNDS), 'and it must not already be declared');

  const fixtureDomains = { ...TABLE_DOMAINS, [fixture]: 'core' };
  assert.deepStrictEqual(
    _coreBoundViolations(_coreTablesOf(fixtureDomains), CORE_TABLE_BOUNDS),
    [`${fixture}: no CORE_TABLE_BOUNDS entry`],
    'the gate must name exactly the undeclared core table');

  // ...and giving it a declaration clears it (the gate is driven by CORE_TABLE_BOUNDS, not a hand list).
  const declared = { ...CORE_TABLE_BOUNDS, [fixture]: { kind: 'fixed' } };
  assert.deepStrictEqual(_coreBoundViolations(_coreTablesOf(fixtureDomains), declared), []);

  // A declared sweep that no longer exists is caught by the same case (require + typeof).
  const broken = {
    ...CORE_TABLE_BOUNDS,
    sync_outbox: { kind: 'retention', sweep: 'db/parts/14-record-sync.js#notARealSweep' },
  };
  assert.deepStrictEqual(_coreBoundViolations(['sync_outbox'], broken),
    ['sync_outbox: db/parts/14-record-sync.js#notARealSweep does not export function notARealSweep']);

  // A live-cardinality bound naming a table the map does not know is a violation too.
  const badOf = { ...CORE_TABLE_BOUNDS, ctm_sessions: { kind: 'live-cardinality', of: 'no_such_table' } };
  assert.deepStrictEqual(_coreBoundViolations(['ctm_sessions'], badOf),
    ['ctm_sessions: live-cardinality of unknown table "no_such_table"']);
});
