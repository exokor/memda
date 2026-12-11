'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db.js');
const { createErrorSink } = require('../lib/error-sink');
const tempDb = require('../tests/helpers/temp-db');

test('prompt FTS inserts new rows without a delete command and replaces existing rows on update', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-fts-write-'));
  const errors = [];
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    db.setErrorSink({
      report(scope, error) {
        errors.push({ scope, code: error?.code, message: error?.message });
      },
      expected() {},
    });

    const promptId = db.createPrompt({ title: 'alpha title', content: 'firstterm body' });
    assert.deepEqual(errors, [], 'creating a prompt must not issue an FTS delete for a row that was never indexed');
    assert.ok(db.ftsSearchPrompts('firstterm').some((prompt) => prompt.id === promptId));

    db.updatePrompt(promptId, { title: 'beta title', content: 'secondterm body' });
    assert.deepEqual(errors, [], 'updating a prompt must replace its existing FTS row without database errors');
    assert.equal(db.ftsSearchPrompts('firstterm').some((prompt) => prompt.id === promptId), false);
    assert.ok(db.ftsSearchPrompts('secondterm').some((prompt) => prompt.id === promptId));
  } finally {
    db.setErrorSink(createErrorSink({ name: 'db' }));
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DB_DOMAIN_SPLIT;
  }
});
