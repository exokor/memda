#!/usr/bin/env node
'use strict';

// W10: READ-ONLY storage-brand / rewrite detector.
//
// WHY. A CTM machine can be refused `storage_brand_mismatch` by the storage-brand guard while a
// peer on the same build syncs fine. The brand a node presents is `settings.storage_brand` when it
// names a valid brand, else the build constant (`packages/shared/storage-brand.js:15` STORAGE_BRAND, :17
// STORAGE_BRAND_SETTING, :32-42 resolveStorageBrand), and the ONLY legitimate writer of that setting is
// the MIGRATOR, into a TARGET database (`packages/installer/lib/migrate/engine.js:843-852` stampBrandMarker,
// called at :914-915 for both marker tables). A LIVE machine whose settings carry the OTHER family's
// brand is therefore the fingerprint of a migrate/readopt run against a live home. This script is the
// instrument that answers that, and whether the brand-classed values were already rewritten.
//
// WHAT IT READS.
//   1. The CTM database's `settings(key, value, updated_at)` row `key = 'storage_brand'` (the table's
//      DDL: packages/ctm/lib/migrations/dc-legacy-upgrade-settings.js:5-9; the CTM write path is
//      lib/memda-default-model.js:9-style getSetting readers). `settings` is BASE-RESIDENT — it never
//      extracts to a domain sibling (packages/ctm/lib/db-domains.js:317-319) — so the base file
//      is probed first; the flipped core sibling is probed only as a fallback, the same candidate order
//      bin/owner-channel-check.js#candidateDbPaths uses.
//   2. The BRAIN database's marker row. Settled from source: `brain_metadata(key, value)`
//      (packages/agent/brain/schema.js:393-396), the second table the migrator stamps
//      (packages/installer/lib/migrate/engine.js:843 comment and :915), and one of the two `MARKER_TABLES`
//      packages/installer/lib/migrate/verify.js:889-891 expects to carry `storage_brand`. The brain db path is
//      CTM's own data dir (`lib/data-dir.js#getDataDir`) plus the brand table's `CURRENT.brainDbFile`
//      (`packages/installer/lib/brand.js:346`; packages/agent/brain.js:96-97), with packages/agent/lib/brain-owner-env.js:5
//      `defaultBrainDbPath()` as a second candidate.
//   3. The build constant the checkout would use: `packages/shared/storage-brand.js` STORAGE_BRAND /
//      STORAGE_BRAND_SETTING, required defensively (the tools build is `memda`; the oss export ships its
//      own literal).
//   4. A rewrite detector — COUNTS ONLY — for three brand-classed columns the migrator rewrites
//      (`packages/installer/lib/migrate/column-classes.json`): `memories.source` (class `tag`,
//      column-classes.json:3437-3439), `conversation_text_items_v2.provider` (class `tag`,
//      column-classes.json:1571-1580 — filed under `task-manager.db` in that manifest, NOT the brain, so
//      it is probed against the CTM candidates too), and an identity-class column by prefix, default
//      `brain_local_identity.instance_id` (class `identity`, column-classes.json:4627-4629) with
//      `brain_vv.origin_instance_id` (:4635-4638) and `brain_row_clock.origin_instance_id` (:4619-4624)
//      as cited fallbacks.
//
// CLASSIFICATION (the one thing this tool must not get wrong). Each cell is classified by the brand
// TOKEN it carries — case-folded and with `-`/`_` stripped — into the family `memda` or the family
// `memda` (the family keys come from the brand table, never from a literal here). Relative to THIS
// build's own brand: the build's own family ⇒ `newFamily`, the other family ⇒ `oldFamily`, anything
// else (including a cell carrying both tokens, and NULL/empty) ⇒ `other`. It is deliberately NOT a
// LEGACY-vs-CURRENT comparison: in the tools build `LEGACY.spellings` and `CURRENT.spellings` are equal
// field for field (packages/installer/lib/brand.js:16-21 and :106 vs :38), so that comparison is degenerate on
// the very machine this tool diagnoses (the migrator says the same: maps.js `hasLegacyBrand` reports the
// brand even where the map is the identity).
//
// WHAT IT NEVER DOES. It never opens a live database in place: it copies `<db>` (plus its `-wal`, the
// file an uncheckpointed write lives in) into a PRIVATE temp dir and opens the COPY read-only
// (`readonly: true`, `fileMustExist: true`) — every `-shm`/`-wal` SQLite needs is created beside the
// copy, never beside the source — then deletes the temp dir. No network, no port, no server, no write
// under the data dir, no restart. The output carries no id, no hostname, no absolute path and no token.
//
// USAGE
//   node bin/memory-brand-check.js [--db <path>] [--json]
//
//   --db <path>   the CTM database file (default: `<data dir>/task-manager.db`, then its flipped core
//                 sibling `<data dir>/core.db`). An explicit path names exactly one CTM file; the brain
//                 database is always probed as well, because its marker row lives there.
//   --json        accepted for symmetry with the other bin checkers; the output is ALWAYS the one JSON
//                 line below (never multi-line JSON, never a table).
//
// OUTPUT (ONE line on stdout):
//   {"tool":"memory-brand-check","ctmSettingsBrand":...,"ctmSettingsSource":"present|absent|unreadable",
//    "brainBrand":...,"buildConstant":...,"buildSource":"packages/shared/storage-brand.js",
//    "sentinels":{"memories.source":{"oldFamily":N,"newFamily":N,"other":N}|"absent",...},"notes":[...]}
//   `(unset)` is a settings/marker row that is absent or empty; `(absent)` is a read that could not be
//   established from source; a sentinel value of the string `"absent"` means the table or column is not
//   in any database read — a missing table is NOT evidence of a clean one.
//
// EXIT CODES: 0 on success (including every `(unset)` / `(absent)` case); 2 when the CTM database cannot
// be read at all, with a message that never carries the home part of a path.
//
// LIMITS (stated rather than guessed). Counts are row counts over the copy of whichever database offered
// the table first; a value that is not a string is stringified before classification. The identity
// column is whichever cited candidate exists — named in `notes` — and never a name invented here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getDataDir } = require('../lib/data-dir');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

const EXIT_OK = 0;
const EXIT_UNREADABLE = 2;
// The copy this file may create is a throwaway `<db>` + `-wal` pair; nothing else is ever read.
const COPY_SUFFIXES = Object.freeze(['', '-wal']);
const COPY_PREFIX = 'ctm-memory-brand-check-';
const UNSET = '(unset)';
const ABSENT = '(absent)';
const ABSENT_COUNT = 'absent';
const BUILD_SOURCE = 'packages/shared/storage-brand.js';
// The two brand-classed `tag` sentinel columns, in output order (column-classes.json citations above).
const SENTINEL_SPECS = Object.freeze([
  Object.freeze({ key: 'memories.source', table: 'memories', column: 'source', citation: 'packages/installer/lib/migrate/column-classes.json:3437-3439' }),
  Object.freeze({ key: 'conversation_text_items_v2.provider', table: 'conversation_text_items_v2', column: 'provider', citation: 'packages/installer/lib/migrate/column-classes.json:1571-1580' }),
]);
// The identity-class sentinel, in the order the citations are tried. The one used is named in `notes`.
const IDENTITY_SPECS = Object.freeze([
  Object.freeze({ table: 'brain_local_identity', column: 'instance_id', citation: 'packages/installer/lib/migrate/column-classes.json:4627-4629' }),
  Object.freeze({ table: 'brain_vv', column: 'origin_instance_id', citation: 'packages/installer/lib/migrate/column-classes.json:4635-4638' }),
  Object.freeze({ table: 'brain_row_clock', column: 'origin_instance_id', citation: 'packages/installer/lib/migrate/column-classes.json:4619-4624' }),
]);
// The brain-side marker store, in probe order. `brain_metadata` is the settled one (schema, engine,
// verify above); the rest are only reached when it is absent, and the table used is named in `notes`.
const BRAIN_BRAND_TABLES = Object.freeze(['brain_metadata', 'settings', 'metadata', 'kv_store']);

// ── the brand table and the build's own family ───────────────────────────────────────────────────

/** The brand table, or null when this layout carries none (probed as lib/program/peer-family-note.js does). */
function loadBrandTable() {
  try {
    return require('create-memda/lib/brand.js');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error; // RETHROW: a broken module is not a missing one
    return null; // HANDLE: no brand table here -> the build constant is the only family we know
  }
}

/** The build constant, from the module the running checkout would use; '' when no table is reachable. */
function buildConstantFrom() {
  try {
    const mod = require('@memda/shared/storage-brand.js');
    const brand = mod && mod.STORAGE_BRAND;
    if (typeof brand === 'string' && brand) return brand;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error; // RETHROW: a broken module is not a missing one
  }
  // HANDLE: no storage-brand module -> the lowercase spelling the brand table publishes
  const table = loadBrandTable();
  const spellings = table && table.CURRENT && Array.isArray(table.CURRENT.spellings) ? table.CURRENT.spellings : [];
  return typeof spellings[11] === 'string' ? spellings[11] : '';
}

const isSpellingList = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item);

/**
 * The brand families this build knows, CURRENT first — `[[own spellings...], [other spellings...]]`.
 *
 * `packages/shared/brand-family.js#brandFamilies` also exists, but this file deliberately does NOT require it:
 * this file ships in the create-memda payload, so a new relative load would have to be added to
 * `packages/installer/lib/runtime-closure-policy.json` — and a read-only diagnostic must not widen the
 * shipped closure to run. The rule below IS that module's rule, applied to the brand table: the three
 * position-aligned spelling lists, malformed ones and repeats dropped. With no table (or a
 * pre-`ossBrandSpellings` table) there is exactly ONE family, and `notes` says so.
 */
function brandFamilies() {
  const table = loadBrandTable();
  const lists = [
    table && table.CURRENT && table.CURRENT.spellings,
    table && table.LEGACY && table.LEGACY.ossBrandSpellings,
    table && table.LEGACY && table.LEGACY.spellings,
  ].filter(isSpellingList);
  const width = lists.length ? lists[0].length : 0;
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (list.length !== width) continue; // not position-aligned with the first list: not a family
    const key = list.join('\u0000');
    if (seen.has(key)) continue; // the same family twice (tools: CURRENT === LEGACY): one entry
    seen.add(key);
    out.push([...list]);
  }
  return out;
}

/** The brand token a text carries: case-folded, with every non-alphanumeric character stripped. */
function brandKey(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/** The brand tokens of one family, de-duplicated (`['memda']` for the tools family, `['memda']` for the export's). */
function familyTokens(list) {
  return [...new Set(list.map(brandKey).filter(Boolean))];
}

/**
 * The classifier: `{ownKeys, otherKeys}` resolved against THIS build's brand. The own family is the one
 * that spells the build constant; CURRENT comes first, so a build whose constant is unknown takes the
 * brand table's own first entry.
 */
function makeClassifier(families, buildConstant) {
  const tokens = families.map(familyTokens);
  const own = brandKey(buildConstant);
  let ownIndex = own ? tokens.findIndex((keys) => keys.includes(own)) : -1;
  if (ownIndex < 0) ownIndex = 0; // CURRENT first: the family the brand table itself spells first
  return Object.freeze({
    ownKeys: tokens[ownIndex] || [],
    otherKeys: tokens.filter((_, index) => index !== ownIndex).flat(),
  });
}

/**
 * ONE cell into `oldFamily` / `newFamily` / `other`, by brand token only: the build's own family is the
 * NEW family (what a correct migration produces), the other family is the OLD one, and a cell carrying
 * neither — or both, which is ambiguous — is `other` (never guessed into a family).
 */
function classifyCell(value, classifier) {
  const key = brandKey(value);
  if (!key) return 'other';
  const own = classifier.ownKeys.some((token) => key.includes(token));
  const other = classifier.otherKeys.some((token) => key.includes(token));
  if (own && !other) return 'newFamily';
  if (other && !own) return 'oldFamily';
  return 'other';
}

// ── reading the databases (read-only, on private copies) ─────────────────────────────────────────

/** Copy `<db>` (+ its uncheckpointed `-wal`) into `dir`; returns the copy's path. */
function copyForRead(dbPath, dir, index) {
  const target = path.join(dir, `${index}-${path.basename(dbPath)}`);
  for (const suffix of COPY_SUFFIXES) {
    const source = `${dbPath}${suffix}`;
    if (!fs.existsSync(source)) continue;
    fs.copyFileSync(source, `${target}${suffix}`);
  }
  return target;
}

function sqlIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function tableExists(handle, table) {
  try {
    return !!handle.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table);
  } catch {
    return false; // expected: an unreadable/foreign copy is "no such table", never a crash
  }
}

function columnNames(handle, table) {
  try {
    return handle.prepare(`PRAGMA table_info(${sqlIdent(table)})`).all().map((row) => String(row.name));
  } catch {
    return []; // expected: a copy this driver cannot introspect has no column we may cite
  }
}

function hasTableColumn(handle, table, column) {
  return tableExists(handle, table) && columnNames(handle, table).includes(column);
}

/**
 * The candidate CTM database files, in the order CTM itself resolves them: the base file, then its
 * flipped core sibling. An explicit `--db` names exactly one file (bin/owner-channel-check.js's rule).
 */
function candidateCtmPaths(dbArg) {
  const base = path.resolve(String(dbArg || '').trim() || path.join(getDataDir(), 'task-manager.db'));
  const candidates = [base];
  if (!String(dbArg || '').trim()) {
    try {
      const core = resolveDomainDbPath('core', base, { flipped: true });
      if (core && core !== base) candidates.push(core);
    } catch {
      // expected: a domain resolver that cannot answer leaves the base file as the only candidate
    }
  }
  return candidates;
}

/** The candidate brain database files: CTM's data dir first, then the brain's own resolver's answer. */
function candidateBrainPaths() {
  const table = loadBrandTable();
  const file = table && table.CURRENT && typeof table.CURRENT.brainDbFile === 'string' && table.CURRENT.brainDbFile
    ? table.CURRENT.brainDbFile
    : 'memda-brain.db';
  const candidates = [path.join(getDataDir(), file)];
  try {
    const { defaultBrainDbPath } = require('@memda/agent/lib/brain-owner-env.js');
    if (typeof defaultBrainDbPath === 'function') {
      const other = path.resolve(defaultBrainDbPath());
      if (other && !candidates.includes(other)) candidates.push(other);
    }
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error; // RETHROW: a broken module is not a missing one
    // HANDLE: no brain-owner-env here -> the data-dir candidate above is the only one
  }
  return candidates;
}

/**
 * The probe targets in read order: the CTM candidates (labelled as the CTM database, or its flipped core
 * sibling) first, then the brain candidates. Each target is copied into the private dir and opened
 * read-only; a target whose file does not exist is kept, marked absent, so a caller can say which read
 * was impossible instead of reporting it as clean.
 */
function openTargets({ dbArg } = {}) {
  const ctmPaths = candidateCtmPaths(dbArg);
  const ctmLabels = ctmPaths.map((_, index) => (index === 0 ? 'the CTM database' : 'its flipped core sibling'));
  const targets = ctmPaths.map((file, index) => ({ kind: 'ctm', label: ctmLabels[index], file, canonical: index === 0 }));
  for (const file of candidateBrainPaths()) {
    if (targets.some((target) => path.resolve(target.file) === path.resolve(file))) continue;
    targets.push({ kind: 'brain', label: 'the brain database', file, canonical: true });
  }
  if (targets.every((target) => !fs.existsSync(target.file))) {
    return { ok: false, reason: 'ctm database not found', path: ctmPaths[0] };
  }
  // READ-ONLY: the driver's own auto-repair path runs `npm rebuild`/`npm install` (lib/sqlite-driver.js
  // shouldAttemptRepair), which a diagnostic that promises "no network" must never take; a driver this
  // process cannot load is reported as exit 2 instead.
  const Database = loadSqliteDriver({ source: 'memory-brand-check', autoRepair: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), COPY_PREFIX));
  const opened = [];
  try {
    targets.forEach((target, index) => {
      if (!fs.existsSync(target.file)) return;
      const copy = copyForRead(target.file, dir, index);
      let handle = null;
      try {
        handle = new Database(copy, { readonly: true, fileMustExist: true });
        // A file that is not a database opens lazily and only fails on the first real read, which would
        // otherwise be reported as "no such table" — i.e. as a clean machine. Touch the schema inside the
        // try so "cannot be read at all" is a failure, not an empty report.
        handle.prepare('SELECT count(*) AS n FROM sqlite_master').get();
      } catch (error) {
        // REPORT: a copy this driver cannot read is reported by name; an unusable CTM file is fatal below
        if (handle) closeQuietly({ handle });
        handle = null;
        opened.push({ ...target, handle: null, openError: `sqlite ${String((error && error.code) || 'open_failed')}` });
        return;
      }
      opened.push({ ...target, handle });
    });
    const ctmOpen = opened.filter((target) => target.kind === 'ctm');
    const usable = ctmOpen.find((target) => target.handle);
    if (!usable) {
      for (const target of opened) closeQuietly(target);
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, reason: (ctmOpen[0] && ctmOpen[0].openError) || 'ctm database not found', path: ctmPaths[0] };
    }
    return { ok: true, targets: opened, dir };
  } catch (error) {
    for (const target of opened) closeQuietly(target);
    fs.rmSync(dir, { recursive: true, force: true });
    throw error; // RETHROW: only the caller's exit-2 path can report an unexpected failure
  }
}

function closeQuietly(target) {
  try {
    if (target && target.handle) target.handle.close();
  } catch {
    // expected: a copy that will not close is deleted with the temp dir
  }
}

// ── the three reads ─────────────────────────────────────────────────────────────────────────────

/** The `settings.storage_brand` row from the first CTM target that carries a `settings` table. */
function readCtmSettings(ctmTargets) {
  for (const target of ctmTargets) {
    if (!target.handle || !tableExists(target.handle, 'settings')) continue;
    try {
      const row = target.handle.prepare('SELECT value FROM settings WHERE key = ?').get('storage_brand');
      const value = row && row.value !== undefined && row.value !== null ? String(row.value).trim() : '';
      return { source: row ? 'present' : 'absent', value, label: target.label };
    } catch {
      // REPORT: the table is there but the row will not read; the report says so instead of guessing
      return { source: 'unreadable', value: '', label: target.label };
    }
  }
  return { source: 'absent', value: '', label: '' };
}

/**
 * The brain-side brand. The settled store is `brain_metadata(key, value)`; the table that supplied the
 * value is named in `notes`, and a store that only has `key`/`value` columns is all this read needs.
 */
function readBrainBrand(brainTargets) {
  for (const table of BRAIN_BRAND_TABLES) {
    for (const target of brainTargets) {
      if (!target.handle || !hasTableColumn(target.handle, table, 'key') || !hasTableColumn(target.handle, table, 'value')) continue;
      try {
        const row = target.handle.prepare(`SELECT value FROM ${sqlIdent(table)} WHERE key = ?`).get('storage_brand');
        return {
          value: row && row.value !== undefined && row.value !== null ? String(row.value).trim() : '',
          found: true,
          table,
        };
      } catch {
        // REPORT: the marker table is there but the row will not read; falls through to the next store
        return { value: '', found: true, table, unreadable: true };
      }
    }
  }
  return { value: '', found: false, table: '' };
}

/** Count one classed column by brand family over every target, first reader wins. */
function readSentinel(targets, spec, classifier) {
  for (const target of targets) {
    if (!target.handle || !hasTableColumn(target.handle, spec.table, spec.column)) continue;
    try {
      const counts = { oldFamily: 0, newFamily: 0, other: 0 };
      const statement = target.handle.prepare(
        `SELECT ${sqlIdent(spec.column)} AS value, count(*) AS n FROM ${sqlIdent(spec.table)} GROUP BY 1`,
      );
      for (const row of statement.iterate()) counts[classifyCell(row.value, classifier)] += Number(row.n) || 0;
      return { counts, label: target.label };
    } catch {
      // REPORT: a column that will not read is not a zero — fall through to the next reader, else absent
      return { counts: null, label: target.label };
    }
  }
  return { counts: null, label: '' };
}

/** The identity-class sentinel: the first cited candidate that exists anywhere, then its counts. */
function readIdentitySentinel(targets, classifier) {
  for (const spec of IDENTITY_SPECS) {
    const found = readSentinel(targets, spec, classifier);
    if (found.counts) return { spec, ...found };
  }
  return { spec: null, counts: null, label: '' };
}

// ── output ───────────────────────────────────────────────────────────────────────────────────────

/** A path with its home part removed — the only form a refusal message may carry. */
function hideHome(value) {
  const home = os.homedir();
  const text = String(value === undefined || value === null ? '' : value);
  return home && text.startsWith(home) ? `~${text.slice(home.length)}` : text;
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { db: '', json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--json') { out.json = true; continue; }
    if (item === '--help' || item === '-h') { out.help = true; continue; }
    if (item === '--db') { out.db = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--db=')) { out.db = item.slice('--db='.length); continue; }
  }
  return out;
}

/** The one JSON object the script prints. Pure: every fact is passed in. */
function buildReport({ classifier, buildConstant, settings, brain, sentinels, identity, singleFamily }) {
  const notes = [
    'classification is by brand FAMILY token (case-folded, -/_ stripped), never by comparing LEGACY to '
      + 'CURRENT: in the tools build those two lists are equal field for field (packages/installer/lib/brand.js:16-21, '
      + ':38 vs :106), so a LEGACY-vs-CURRENT split is degenerate on the machine being diagnosed',
    `brand tokens in use: own family ${JSON.stringify(classifier.ownKeys)} (NEW), other family ${JSON.stringify(classifier.otherKeys)} (OLD)`,
    brain.found
      ? (brain.table === 'brain_metadata'
        ? 'brain brand read from brain_metadata(key, value), the migrator\'s second marker table (packages/installer/lib/migrate/engine.js:843-852, :915; packages/installer/lib/migrate/verify.js:889-891; the agent project\'s brain/schema.js:393-396)'
        : `brain brand read from ${brain.table}(key, value) — the marker table brain_metadata is absent, so this value comes from a store the migrator never stamps (probe order ${BRAIN_BRAND_TABLES.join(', ')})`)
      : `brain brand is ${ABSENT}: no key/value store carrying the marker row was readable (probed ${BRAIN_BRAND_TABLES.join(', ')}); a missing marker is not evidence of a clean one`,
    `CTM settings read from ${settings.label || 'no target with a settings table'}; source=${settings.source} means the row is ${settings.source === 'present' ? 'there' : settings.source === 'absent' ? 'missing' : 'unreadable'}`,
    `identity-class sentinel column: ${identity.spec ? `${identity.spec.table}.${identity.spec.column} (${identity.spec.citation})` : `${ABSENT_COUNT} — none of the cited identity-class candidates exists in any database read`}`,
    'counts are rows; a cell carrying neither brand token (including NULL/empty) and a cell carrying BOTH were both counted in `other` — never guessed into a family',
  ];
  if (singleFamily) {
    notes.push('only ONE brand family is known in this checkout (no packages/shared/brand-family.js and no LEGACY.ossBrandSpellings in the brand table): every other-family value reads as `other`, so re-run on a checkout whose brand table publishes both families');
  }
  for (const entry of sentinels) {
    notes.push(entry.counts
      ? `sentinel ${entry.key} counted in ${entry.label} (${entry.citation})`
      : `sentinel ${entry.key} is ${ABSENT_COUNT} in every database read (${entry.citation}): a missing table or column is not evidence of a clean one`);
  }
  const sentinel = {};
  for (const entry of sentinels) sentinel[entry.key] = entry.counts || ABSENT_COUNT;
  return {
    tool: 'memory-brand-check',
    ctmSettingsBrand: settings.value || UNSET,
    ctmSettingsSource: settings.source,
    brainBrand: brain.value || ABSENT,
    buildConstant: buildConstant || ABSENT,
    buildSource: BUILD_SOURCE,
    sentinels: sentinel,
    notes,
  };
}

/** Exit code + the streams this bin writes. Returns 0/2 — never throws. */
function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write('usage: node bin/memory-brand-check.js [--db <path>] [--json]\n');
    return EXIT_OK;
  }
  let opened = null;
  try {
    opened = openTargets({ dbArg: options.db });
  } catch (error) {
    process.stderr.write(`memory-brand-check: cannot read the CTM database (${hideHome(String((error && error.message) || error))})\n`);
    return EXIT_UNREADABLE;
  }
  if (!opened.ok) {
    process.stderr.write(`memory-brand-check: cannot read the CTM database (${opened.reason}; ${hideHome(opened.path)})\n`);
    return EXIT_UNREADABLE;
  }
  try {
    const targets = opened.targets;
    const families = brandFamilies();
    const buildConstant = buildConstantFrom();
    const classifier = makeClassifier(families, buildConstant || (families[0] && families[0][11]) || '');
    const settings = readCtmSettings(targets.filter((target) => target.kind === 'ctm'));
    const brain = readBrainBrand(targets.filter((target) => target.kind === 'brain'));
    const sentinels = SENTINEL_SPECS.map((spec) => ({ key: spec.key, citation: spec.citation, ...readSentinel(targets, spec, classifier) }));
    const identity = readIdentitySentinel(targets, classifier);
    sentinels.push({
      key: identity.spec ? `${identity.spec.table}.${identity.spec.column}` : `${IDENTITY_SPECS[0].table}.${IDENTITY_SPECS[0].column}`,
      citation: identity.spec ? identity.spec.citation : IDENTITY_SPECS.map((spec) => spec.citation).join(', '),
      counts: identity.counts,
      label: identity.label,
    });
    const report = buildReport({
      classifier,
      buildConstant,
      settings,
      brain,
      sentinels,
      identity,
      singleFamily: families.length < 2,
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return EXIT_OK;
  } finally {
    for (const target of opened.targets) closeQuietly(target);
    fs.rmSync(opened.dir, { recursive: true, force: true });
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  main,
  classifyCell,
  brandKey,
  makeClassifier,
  brandFamilies,
  buildConstantFrom,
  buildReport,
  candidateCtmPaths,
  candidateBrainPaths,
  parseArgs,
};
