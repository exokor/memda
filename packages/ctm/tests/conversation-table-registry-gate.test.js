'use strict';

// Pure static gate (opens no database): every declared conversation-domain table
// (conversation_* / transcript_* / session_message*) must be registered in the
// conversation-storage contract. The boot inspection treats rows in an unregistered
// table as prohibited_rows and re-runs the irreversible purge.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { SCHEMA_SOURCE_FILES, TABLE_DOMAINS } = require('../lib/db-domains');
const { tablesDeclaredIn } = require('./helpers/tables-declared-in');
const {
  CTM_KNOWN_CONVERSATION_TABLES,
  CTM_RETIRED_HISTORY_TABLES,
  CONVERSATION_TABLE_NAME_RE,
} = require('@memda/shared/conversation-storage-v2-contract');
const migration = require('../../../tools/conversation-storage-v2-migration');

const CTM_ROOT = path.join(__dirname, '..');

test('every declared conversation-domain table is in the conversation-storage contract registry', () => {
  const declared = new Set();
  const files = new Set(SCHEMA_SOURCE_FILES);
  const migrationsDir = path.join(CTM_ROOT, 'lib', 'migrations');
  for (const f of fs.readdirSync(migrationsDir)) {
    if (f.endsWith('.js')) files.add(path.join('lib', 'migrations', f));
  }
  for (const rel of files) {
    for (const name of tablesDeclaredIn(path.join(CTM_ROOT, rel))) declared.add(name);
  }
  for (const name of Object.keys(TABLE_DOMAINS)) declared.add(name);

  const registry = new Set([
    ...CTM_KNOWN_CONVERSATION_TABLES,
    ...migration.CTM_LEGACY_CONVERSATION_TABLES,
    ...CTM_RETIRED_HISTORY_TABLES,
  ]);
  const unregistered = [...declared]
    // `<table>__vNN` names are in-migration rebuild scratch tables (create, copy, then
    // RENAME to the registered name inside the same migration, e.g. v25); they never persist.
    .filter((name) => CONVERSATION_TABLE_NAME_RE.test(name) && !/__v\d+$/.test(name) && !registry.has(name))
    .sort();
  assert.deepStrictEqual(unregistered, [], `unregistered conversation table(s): ${unregistered.join(', ')}`);
});

test('the migration inspector uses the contract regex (unregistered populated table is reported)', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE conversation_zz_probe (id INTEGER PRIMARY KEY, v TEXT);
      INSERT INTO conversation_zz_probe(v) VALUES ('x')`);
    assert.equal(CONVERSATION_TABLE_NAME_RE.test('conversation_zz_probe'), true);
    const result = migration.inspectDatabaseAbsence(db, {
      kind: 'ctm',
      allowEmptyLegacyTables: true,
      allowPostBootControlRows: true,
      allowRetainedCtmHistoryRows: true,
    });
    assert.ok(result.unknownTableRows.some((r) => r.table === 'conversation_zz_probe' && r.count === 1));
    assert.ok(result.violations.some((v) => v.code === 'unknown_conversation_table_rows' && v.objectId === 'conversation_zz_probe'));
  } finally {
    db.close();
  }
});
