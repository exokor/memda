'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const brain = require('../brain');

let tempDir = null;

function closeAndRemove() {
  try { brain.closeDb(); } catch {}
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
}

function reopenAtVersion(dbPath, version) {
  brain.closeDb();
  const db = new Database(dbPath);
  db.pragma(`user_version = ${version}`);
  db.close();
  brain.initDb(dbPath);
}

describe('skill trigger boot migration', () => {
  afterEach(closeAndRemove);

  it('heals 204 execution-shaped rows, strips the cadence from surviving interval rows, and is idempotent', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-trigger-migration-'));
    const dbPath = path.join(tempDir, 'brain.db');
    brain.initDb(dbPath);

    for (let index = 0; index < 204; index++) {
      brain.insertSkill({
        name: `execution-shaped-${String(index).padStart(3, '0')}`,
        trigger_type: index % 2 === 0 ? 'agent' : 'script',
        trigger_config: index % 3 === 0 ? `{"legacy":${index}}` : null,
        execution: index % 2 === 0 ? 'agent' : 'script',
      });
    }
    for (let index = 0; index < 13; index++) {
      brain.insertSkill({
        name: `interval-${String(index).padStart(2, '0')}`,
        trigger_type: 'interval',
        trigger_config: `{"interval_ms":${(index + 1) * 12345},"marker":"${index}"}`,
      });
    }
    const intervalsBefore = brain.listSkills({})
      .filter(skill => skill.trigger_type === 'interval')
      .map(skill => ({ id: skill.id, trigger_config: skill.trigger_config }));
    assert.equal(intervalsBefore.length, 13, 'the fixture declares 13 interval rows');
    for (const declared of intervalsBefore) {
      assert.ok(JSON.parse(declared.trigger_config).interval_ms > 0, 'each declares a cadence before the rewind');
    }

    // The heal lives in brain.js's migration 51 specifically
    // (healExecutionShapedSkillTriggers, bolted onto the archive-columns
    // migration), NOT in whichever migration happens to be last. Rewinding
    // to `SCHEMA_VERSION - 1` only re-runs the LAST migration — SCHEMA_VERSION
    // has grown to 54 since 51 was added, so that no longer touches 51 at
    // all and the heal never fires. Rewind to one below 51 so runMigrations
    // replays 51 (and every migration after it) on reopen.
    reopenAtVersion(dbPath, 50);

    const migrated = brain.listSkills({});
    assert.equal(
      migrated.filter(skill => ['agent', 'script'].includes(skill.trigger_type)).length,
      0,
    );
    assert.equal(migrated.filter(skill => skill.trigger_type === 'manual').length, 204);
    const intervalsAfter = migrated.filter(skill => skill.trigger_type === 'interval');
    // Migration 96 strips the cadence from every
    // surviving row — a skill has no schedule — while a non-schedule key stays.
    assert.deepEqual(
      intervalsAfter.map(skill => skill.id),
      intervalsBefore.map(declared => declared.id),
      'the strip rewrites rows; it never deletes them',
    );
    for (const skill of intervalsAfter) {
      const config = JSON.parse(skill.trigger_config);
      assert.deepEqual(Object.keys(config), ['marker'], `${skill.name} keeps only its non-schedule key`);
      assert.equal(config.marker, String(Number(skill.name.replace('interval-', ''))));
    }

    const snapshot = migrated.map(skill => ({
      id: skill.id,
      trigger_type: skill.trigger_type,
      trigger_config: skill.trigger_config,
    }));
    // The heal lives in brain.js's migration 51 specifically
    // (healExecutionShapedSkillTriggers, bolted onto the archive-columns
    // migration), NOT in whichever migration happens to be last. Rewinding
    // to `SCHEMA_VERSION - 1` only re-runs the LAST migration — SCHEMA_VERSION
    // has grown to 54 since 51 was added, so that no longer touches 51 at
    // all and the heal never fires. Rewind to one below 51 so runMigrations
    // replays 51 (and every migration after it) on reopen.
    reopenAtVersion(dbPath, 50);
    assert.deepEqual(
      brain.listSkills({}).map(skill => ({
        id: skill.id,
        trigger_type: skill.trigger_type,
        trigger_config: skill.trigger_config,
      })),
      snapshot,
    );
  });
});
