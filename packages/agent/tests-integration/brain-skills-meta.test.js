'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { BrainReadPoolClient } = require('../lib/brain-read-pool-client');
const {
  boundSkillMetaRows,
} = require('@memda/shared/storage/skill-meta-projection');

const EXPECTED_META_FIELDS = [
  'archive_reason',
  'archived_at',
  'auth_profile_id',
  'auto_disabled_at',
  'auto_disabled_attempts',
  'auto_disabled_reason',
  'config_values',
  'created_at',
  'description',
  'enabled',
  'execution',
  'failure_count',
  'id',
  'import_content_hash',
  'import_customized',
  'import_source_path',
  'import_source_tool',
  'import_update_available',
  'import_updated_at',
  'last_probe_at',
  'last_result',
  'last_run',
  'name',
  'restore_enabled',
  'success_count',
  'trigger_config',
  'trigger_type',
].sort();

let dir;
let dbPath;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-meta-'));
  dbPath = path.join(dir, 'brain.db');
  brain.initDb(dbPath);
});

after(() => {
  try { brain.closeDb(true); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listSkillsMeta returns the exact BASIC field set and preserves listSkills FULL rows', () => {
  const enabled = brain.insertSkill({
    name: 'meta-enabled',
    description: 'metadata',
    prompt_template: 'private instructions',
    tool_definitions: JSON.stringify([{ name: 'private-tool' }]),
  });
  const disabled = brain.insertSkill({
    name: 'meta-disabled',
    prompt_template: 'disabled instructions',
  });
  brain.updateSkill(disabled.id, { enabled: 0 });

  const rows = brain.listSkillsMeta({});
  const row = rows.find(item => item.id === enabled.id);
  assert.ok(row);
  assert.deepEqual(Object.keys(row).sort(), EXPECTED_META_FIELDS);
  assert.equal(Object.hasOwn(row, 'prompt_template'), false);
  assert.equal(Object.hasOwn(row, 'tool_definitions'), false);

  const enabledRows = brain.listSkillsMeta({ enabled: 1 });
  const disabledRows = brain.listSkillsMeta({ enabled: 0 });
  assert.ok(enabledRows.every(item => item.enabled === 1));
  assert.ok(disabledRows.every(item => item.enabled === 0));

  const full = brain.listSkills({}).find(item => item.id === enabled.id);
  assert.equal(full.prompt_template, 'private instructions');
  assert.match(full.tool_definitions, /private-tool/);
});

test('a single oversized BASIC metadata row fails with structured size evidence', () => {
  assert.throws(
    () => boundSkillMetaRows([{ id: 'oversized', description: 'x'.repeat(300 * 1024) }]),
    error => {
      assert.equal(error.code, 'MEMDA_QUERY_RESULT_TOO_LARGE');
      assert.equal(error.op, 'listSkillsMeta');
      assert.equal(error.maxResultBytes, 256 * 1024);
      assert.ok(error.resultBytes > error.maxResultBytes);
      return true;
    },
  );
});

test('500 large skill bodies stay below the BASIC budget while the FULL pool read fails honestly', async () => {
  const body = 'x'.repeat(20 * 1024);
  for (let index = 0; index < 500; index += 1) {
    brain.insertSkill({
      name: `budget-skill-${String(index).padStart(3, '0')}`,
      description: 'budget fixture',
      prompt_template: body,
      tool_definitions: body,
    });
  }

  const metaBytes = Buffer.byteLength(JSON.stringify(brain.listSkillsMeta({})), 'utf8');
  assert.ok(metaBytes < 256 * 1024, `BASIC skill catalog used ${metaBytes} bytes`);
  assert.equal(brain.listSkillsMeta({})[0].truncated, true);

  brain.closeDb(true);
  // No shrunk production timeout: the pool's own default request budget is
  // 20 000 ms (read at `lib/brain-read-pool-client.js:13,488`) — no shorter than
  // the 10 s literal this replaces — and this file has no disabling value to
  // pass: `_durationMs(..., 1)` clamps a 0 up to a 1 ms timer (`:21-24,289`),
  // which is why the option is dropped rather than set to 0. The verdicts below
  // are result-size codes, never a timeout.
  const pool = new BrainReadPoolClient({
    dbPath,
    size: 2,
    maxResultBytes: 1024 * 1024,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const pooledMeta = await pool.brainCall('listSkillsMeta', [{}]);
    assert.ok(Buffer.byteLength(JSON.stringify(pooledMeta), 'utf8') < 256 * 1024);
    let fullError = null;
    try {
      await pool.brainCall('listSkills', [{}]);
    } catch (error) {
      fullError = error;
    }
    assert.ok(fullError, 'FULL pooled read must fail at the result cap');
    assert.equal(fullError.code, 'MEMDA_QUERY_RESULT_TOO_LARGE');
    assert.equal(fullError.op, 'listSkills');
    assert.ok(fullError.resultBytes > fullError.maxResultBytes, JSON.stringify({
      resultBytes: fullError.resultBytes,
      maxResultBytes: fullError.maxResultBytes,
    }));
  } finally {
    await pool.close();
    brain.initDb(dbPath);
  }
});
