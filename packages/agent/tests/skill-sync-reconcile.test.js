'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  planOwnedSkillSync,
} = require('../skills/skill-ownership');

const NOW = '2026-07-30T15:00:00.000Z';

function applyPlan(rows, syncPlan, seed) {
  const next = rows.map(row => ({ ...row }));
  for (const item of syncPlan.insert) {
    next.push({
      id: `insert-${seed}-${next.length}`,
      success_count: 0,
      failure_count: 0,
      last_run: null,
      archived_at: null,
      archive_reason: null,
      restore_enabled: null,
      ...item,
    });
  }
  for (const operation of syncPlan.update) {
    Object.assign(next.find(row => row.id === operation.id), operation.changes);
  }
  for (const operation of syncPlan.archive) {
    Object.assign(next.find(row => row.id === operation.id), {
      enabled: 0,
      archived_at: operation.archived_at,
      archive_reason: operation.reason,
      restore_enabled: operation.restore_enabled,
    });
  }
  return next;
}

function seededState(seed) {
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const entries = [];
  const dbRows = [];
  for (let index = 0; index < 12; index++) {
    const name = `seed-${seed}-skill-${index}`;
    const source = random() < 0.65 ? 'bundled' : 'codex-user';
    if (random() < 0.8) {
      entries.push({
        name,
        description: `A deterministic property fixture ${seed}-${index}`,
        source,
        filePath: `/fixtures/${seed}/${index}/SKILL.md`,
        contentHash: `hash-${seed}-${index}`,
        execution: 'agent',
        instructions: `Run fixture ${seed}-${index}.`,
        trigger: random() < 0.5
          ? { type: 'interval', interval_ms: 60000 + index }
          : { type: 'manual' },
      });
    }
    if (random() < 0.7) {
      dbRows.push({
        id: `row-${seed}-${index}`,
        name,
        description: random() < 0.5
          ? `A deterministic property fixture ${seed}-${index}`
          : 'stale description',
        trigger_type: source === 'codex-user' ? 'manual' : 'interval',
        trigger_config: source === 'codex-user' ? null : `{"interval_ms":${60000 + index}}`,
        prompt_template: `Run fixture ${seed}-${index}.`,
        execution: 'agent',
        enabled: random() < 0.8 ? 1 : 0,
        success_count: 0,
        failure_count: 0,
        last_run: null,
        import_source_tool: source,
        import_source_path: `/fixtures/${seed}/${index}/SKILL.md`,
        import_content_hash: `hash-${seed}-${index}`,
        archived_at: null,
        archive_reason: null,
        restore_enabled: null,
      });
    }
  }
  return { entries, dbRows };
}

describe('owned skill reconciliation', () => {
  for (const seed of [1, 7, 19, 42, 137, 991]) {
    it(`is mutation-idempotent and never deletes for property seed ${seed}`, () => {
      const initial = seededState(seed);
      const first = planOwnedSkillSync({ ...initial, now: NOW });
      assert.equal(Object.hasOwn(first, 'delete'), false);
      const applied = applyPlan(initial.dbRows, first, seed);
      const second = planOwnedSkillSync({
        entries: initial.entries,
        dbRows: applied,
        now: NOW,
      });
      assert.deepEqual(
        {
          insert: second.insert,
          update: second.update,
          archive: second.archive,
        },
        { insert: [], update: [], archive: [] },
        `seed ${seed}`,
      );
      assert.equal(Object.hasOwn(second, 'delete'), false);
    });
  }

  it('reconciles all three historical rename shapes as updates only', () => {
    const cases = [
      ['legacy-assistant', 'assistant-skill'],
      ['legacy-profile', 'profile-tool'],
      ['preview-single', 'preview-beta'],
    ];
    for (const [oldName, newName] of cases) {
      const contentHash = `hash-${oldName}`;
      const result = planOwnedSkillSync({
        now: NOW,
        entries: [{
          name: newName,
          description: `A renamed fixture for ${newName}`,
          source: 'user',
          filePath: `/skills/${newName}/SKILL.md`,
          contentHash,
          instructions: 'Run it.',
          trigger: { type: 'manual' },
        }],
        dbRows: [{
          id: `row-${oldName}`,
          name: oldName,
          enabled: 1,
          success_count: 0,
          failure_count: 0,
          import_source_tool: 'user',
          import_source_path: `/skills/${oldName}/SKILL.md`,
          import_content_hash: contentHash,
        }],
      });
      assert.equal(result.update.length, 1, oldName);
      assert.equal(result.update[0].why, 'renamed', oldName);
      assert.equal(result.insert.length, 0, oldName);
      assert.equal(result.archive.length, 0, oldName);
    }
  });

  it('agent and API sync call sites delegate ownership and trigger logic', () => {
    const repoRoot = path.join(__dirname, '..');
    const agentSource = fs.readFileSync(path.join(repoRoot, 'agent.js'), 'utf8');
    const apiSource = fs.readFileSync(path.join(repoRoot, 'api-memda.js'), 'utf8');
    assert.match(agentSource, /function syncOwnedSkills/);
    assert.doesNotMatch(agentSource, /syncBundledSkills/);
    assert.match(agentSource, /planOwnedSkillSync/);
    assert.match(apiSource, /planOwnedSkillSync/);
    assert.match(apiSource, /deriveTriggerType/);
    assert.doesNotMatch(`${agentSource}\n${apiSource}`, /\|\|\s*skill\.execution\s*\|\|/);
    assert.doesNotMatch(`${agentSource}\n${apiSource}`, /MEMDA_SKILL_OWNERSHIP/);
  });
});
