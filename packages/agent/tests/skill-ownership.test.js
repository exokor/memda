'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  OWNED_SOURCES,
  BORROWED_SOURCES,
  skillOwnership,
  skillTelemetryName,
  deriveTriggerType,
  planOwnedSkillSync,
} = require('../skills/skill-ownership');

const OWNED = ['workspace', 'user', 'bundled', 'registry', 'project'];
const BORROWED = [
  'codex-user', 'codex-project',
  'opencode-user', 'opencode-project',
  'claude-user', 'claude-project',
  'gemini-user', 'gemini-project',
  'agents-user', 'agents-project',
];
const NOW = '2026-07-30T12:00:00.000Z';

function entry(overrides = {}) {
  return {
    name: 'fixture',
    description: 'A sufficiently descriptive fixture skill',
    source: 'bundled',
    filePath: '/skills/fixture/SKILL.md',
    contentHash: 'hash-fixture',
    execution: 'agent',
    instructions: 'Do the fixture work.',
    trigger: { type: 'manual' },
    ...overrides,
  };
}

function row(overrides = {}) {
  return {
    id: 'row-1',
    name: 'fixture',
    description: 'A sufficiently descriptive fixture skill',
    trigger_type: 'manual',
    trigger_config: null,
    prompt_template: 'Do the fixture work.',
    execution: 'agent',
    enabled: 1,
    success_count: 0,
    failure_count: 0,
    last_run: null,
    import_source_tool: 'bundled',
    import_source_path: '/skills/fixture/SKILL.md',
    import_content_hash: 'hash-fixture',
    archived_at: null,
    archive_reason: null,
    restore_enabled: null,
    ...overrides,
  };
}

function plan(args = {}) {
  return planOwnedSkillSync({
    entries: args.entries || [],
    dbRows: args.dbRows || [],
    ownedSources: args.ownedSources,
    now: args.now || NOW,
  });
}

describe('skill ownership sources', () => {
  it('exports the exact owned source set', () => {
    assert.deepEqual([...OWNED_SOURCES], OWNED);
  });

  it('exports the exact borrowed source set', () => {
    assert.deepEqual([...BORROWED_SOURCES], BORROWED);
  });

  for (const source of OWNED) {
    it(`owns ${source} by directory default`, () => {
      assert.deepEqual(skillOwnership({ source }), {
        owned: true,
        reason: 'owned_source',
        declared: false,
      });
    });
  }

  for (const source of BORROWED) {
    it(`borrows ${source} by directory default`, () => {
      assert.deepEqual(skillOwnership({ source }), {
        owned: false,
        reason: 'borrowed_source',
        declared: false,
      });
    });
  }

  const ownedDeclarations = [
    ['agents', { agents: ['memda'] }],
    ['agent', { agent: 'Memda' }],
    ['compatible_agents', { compatible_agents: ['codex', 'memda'] }],
    ['compatibleAgents', { compatibleAgents: 'memda' }],
    ['compatibility string', { compatibility: 'codex, memda' }],
    ['compatibility.agents', { compatibility: { agents: ['memda'] } }],
  ];
  for (const [label, declaration] of ownedDeclarations) {
    it(`${label} declaration adopts a foreign source`, () => {
      assert.deepEqual(skillOwnership({ source: 'codex-user', ...declaration }), {
        owned: true,
        reason: 'declared_agent',
        declared: true,
      });
    });
  }

  it('a declaration for another agent borrows an owned directory', () => {
    assert.deepEqual(skillOwnership({ source: 'bundled', agents: ['codex'] }), {
      owned: false,
      reason: 'declared_other_agent',
      declared: true,
    });
  });

  it('an all-agent declaration adopts a foreign source', () => {
    assert.equal(skillOwnership({ source: 'claude-user', agents: ['all'] }).owned, true);
  });

  it('loader-inferred agents are not treated as declarations', () => {
    assert.deepEqual(skillOwnership({
      source: 'codex-user',
      agents: ['codex'],
      _agentsInferred: true,
    }), {
      owned: false,
      reason: 'borrowed_source',
      declared: false,
    });
  });

  it('keeps owned telemetry labels and hashes borrowed skill names', () => {
    assert.equal(
      skillTelemetryName({ name: 'owned-fixture', source: 'bundled' }),
      'owned-fixture',
    );
    const borrowed = skillTelemetryName({
      name: 'private-borrowed-skill',
      source: 'codex-user',
    });
    assert.match(borrowed, /^borrowed:[a-f0-9]{16}$/);
    assert.equal(borrowed.includes('private-borrowed-skill'), false);
  });
});

describe('trigger derivation', () => {
  // A skill has no schedule, so even a declared
  // `interval` trigger yields no trigger_config. Cadence lives on `jobs` rows.
  for (const type of ['interval', 'manual', 'webhook', 'event']) {
    it(`derives known ${type} triggers`, () => {
      const result = deriveTriggerType({
        trigger: type === 'interval'
          ? { type, interval_ms: 1234 }
          : { type },
      });
      assert.equal(result.trigger_type, type);
      assert.equal(result.derived_from, 'trigger.type');
      assert.equal(result.warning, null);
      assert.equal(result.trigger_config, null, `${type} keeps no schedule in trigger_config`);
    });
  }

  it('drops every schedule key from a declared cadence and keeps non-schedule config', () => {
    const result = deriveTriggerType({
      trigger: {
        type: 'interval',
        schedule: 'every 1h',
        interval_ms: 3_600_000,
        interval_seconds: 3600,
        intervalMs: 3_600_000,
        intervalSeconds: 3600,
        cron: '0 * * * *',
        every: '1h',
        at: '07:00',
        kind: 'interval',
        expression: 'hourly',
        timeZone: 'UTC',
        normalized_schedule: { kind: 'interval', intervalMs: 3_600_000 },
        schedule_schema_version: 1,
        model_candidates: ['llama3.1-8b'],
      },
    });
    assert.equal(result.trigger_type, 'interval');
    assert.deepEqual(JSON.parse(result.trigger_config), { model_candidates: ['llama3.1-8b'] });
  });

  it('defaults an absent trigger to manual with a warning', () => {
    assert.deepEqual(deriveTriggerType({ execution: 'script' }), {
      trigger_type: 'manual',
      trigger_config: null,
      derived_from: 'default',
      warning: 'missing trigger.type; defaulted to manual',
    });
  });

  it('defaults an unknown trigger to manual with a warning', () => {
    assert.deepEqual(deriveTriggerType({ trigger: { type: 'agent' } }), {
      trigger_type: 'manual',
      trigger_config: null,
      derived_from: 'default',
      warning: 'unknown trigger.type "agent"; defaulted to manual',
    });
  });

  it('never derives a trigger from execution', () => {
    assert.equal(deriveTriggerType({ execution: 'interval' }).trigger_type, 'manual');
  });
});

describe('owned skill sync planner', () => {
  it('is pure for deeply frozen inputs and an explicit clock', () => {
    const args = Object.freeze({
      entries: Object.freeze([Object.freeze(entry())]),
      dbRows: Object.freeze([]),
      now: NOW,
    });
    assert.deepEqual(planOwnedSkillSync(args), planOwnedSkillSync(args));
  });

  it('inserts an owned skill with complete provenance', () => {
    const result = plan({ entries: [entry()] });
    assert.equal(result.insert.length, 1);
    assert.deepEqual(
      {
        source: result.insert[0].import_source_tool,
        path: result.insert[0].import_source_path,
        hash: result.insert[0].import_content_hash,
        trigger: result.insert[0].trigger_type,
      },
      {
        source: 'bundled',
        path: '/skills/fixture/SKILL.md',
        hash: 'hash-fixture',
        trigger: 'manual',
      },
    );
  });

  it('starts dependency-gated skills disabled until install reconciliation detects them', () => {
    const result = plan({
      entries: [entry({ requires: { env: ['PRIVATE_TOKEN'] } })],
    });
    assert.equal(result.insert[0].enabled, 0);
  });

  // Sync runs on every boot, so the strip has to happen here too — a
  // SKILL.md that still declares a cadence must not put the keys back.
  it('a SKILL.md declaring a cadence yields a row whose trigger_config has no schedule key', () => {
    const result = plan({
      entries: [entry({
        trigger: {
          type: 'interval',
          schedule: 'every 30m',
          interval_ms: 1_800_000,
          interval_seconds: 1800,
          cron: '*/30 * * * *',
          every: '30m',
          kind: 'interval',
          model_candidates: ['llama3.1-8b'],
        },
      })],
    });
    assert.equal(result.insert.length, 1);
    const inserted = result.insert[0];
    assert.equal(inserted.trigger_type, 'interval');
    const config = JSON.parse(inserted.trigger_config);
    assert.deepEqual(config, { model_candidates: ['llama3.1-8b'] });
    for (const key of [
      'interval_ms', 'interval_seconds', 'schedule', 'cron', 'every', 'kind',
      'normalized_schedule', 'schedule_schema_version',
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(config, key), false, `${key} must be gone`);
    }
  });

  it('a cadence-only SKILL.md trigger yields a null trigger_config', () => {
    const result = plan({ entries: [entry({ trigger: { type: 'interval', schedule: 'daily at 7am' } })] });
    assert.equal(result.insert[0].trigger_config, null);
  });

  it('never inserts a borrowed skill', () => {
    const result = plan({ entries: [entry({ source: 'codex-user' })] });
    assert.equal(result.insert.length, 0);
    assert.equal(result.skipped[0].reason, 'borrowed_source');
  });

  it('updates changed owned metadata and includes all provenance fields', () => {
    const result = plan({
      entries: [entry({ description: 'A changed and sufficiently long description' })],
      dbRows: [row()],
    });
    assert.equal(result.update.length, 1);
    assert.equal(result.update[0].changes.description, 'A changed and sufficiently long description');
    assert.equal(result.update[0].changes.import_source_tool, 'bundled');
    assert.equal(result.update[0].changes.import_source_path, '/skills/fixture/SKILL.md');
    assert.equal(result.update[0].changes.import_content_hash, 'hash-fixture');
  });

  it('does not write an unchanged owned row', () => {
    const result = plan({ entries: [entry()], dbRows: [row()] });
    assert.equal(result.insert.length, 0);
    assert.equal(result.update.length, 0);
    assert.equal(result.archive.length, 0);
  });

  it('archives a disappeared owned row without deleting it', () => {
    const result = plan({ dbRows: [row()] });
    assert.deepEqual(result.archive, [{
      id: 'row-1',
      name: 'fixture',
      reason: 'disk_gone',
      archived_at: NOW,
      restore_enabled: 1,
    }]);
    assert.equal(Object.hasOwn(result, 'delete'), false);
  });

  // The borrowed bulk import is deleted. It used to archive every
  // never-run borrowed row as 'borrowed_never_run' (a whole bulk-import run); a
  // borrowed row is now only ever skipped — not archived, not adopted, and not
  // exempted by its trigger_type (no skill is scheduled from a skill row).
  it('never archives a borrowed row, whatever its trigger or run history', () => {
    for (const shape of [
      { trigger_type: 'agent' },
      { trigger_type: 'interval', trigger_config: '{"interval_ms":5000}' },
      { trigger_type: 'agent', success_count: 1 },
    ]) {
      const result = plan({
        entries: [entry({ source: 'codex-user' })],
        dbRows: [row(Object.assign({ import_source_tool: 'codex-user' }, shape))],
      });
      assert.equal(result.archive.length, 0, JSON.stringify(shape));
      assert.equal(result.update.length, 0, JSON.stringify(shape));
      assert.equal(result.skipped[0].reason, 'borrowed_source');
    }
  });

  it('does not archive a borrowed row that has execution history', () => {
    const result = plan({
      entries: [entry({ source: 'codex-user' })],
      dbRows: [row({
        import_source_tool: 'codex-user',
        trigger_type: 'agent',
        success_count: 1,
      })],
    });
    assert.equal(result.archive.length, 0);
  });

  it('recognizes a directory rename by matching content hash', () => {
    const result = plan({
      entries: [entry({
        name: 'new-name',
        filePath: '/skills/new-name/SKILL.md',
      })],
      dbRows: [row({
        name: 'old-name',
        import_source_path: '/skills/old-name/SKILL.md',
      })],
    });
    assert.equal(result.update.length, 1);
    assert.equal(result.update[0].changes.name, 'new-name');
    assert.equal(result.update[0].why, 'renamed');
    assert.equal(result.insert.length, 0);
    assert.equal(result.archive.length, 0);
  });

  it('recognizes a frontmatter rename by matching source path', () => {
    const result = plan({
      entries: [entry({ name: 'new-name', contentHash: 'new-hash' })],
      dbRows: [row({ name: 'old-name', import_content_hash: 'old-hash' })],
    });
    assert.equal(result.update.length, 1);
    assert.equal(result.update[0].changes.name, 'new-name');
    assert.equal(result.insert.length, 0);
    assert.equal(result.archive.length, 0);
  });

  it('makes an owned entry win a name collision against a borrowed entry', () => {
    const result = plan({
      entries: [
        entry({ source: 'codex-user', filePath: '/codex/fixture/SKILL.md', contentHash: 'borrowed' }),
        entry(),
      ],
    });
    assert.equal(result.insert.length, 1);
    assert.equal(result.insert[0].import_source_tool, 'bundled');
    assert.equal(result.shadowed.length, 1);
    assert.match(result.shadowed[0].winner, /bundled/);
  });

  it('reports owned skills with missing triggers for repair', () => {
    const result = plan({ entries: [entry({ trigger: {} })] });
    assert.ok(result.repair.some(item => item.problem === 'no_trigger'));
  });

  it('reports thin and oversized descriptions for repair', () => {
    const thin = plan({ entries: [entry({ description: 'short' })] });
    const large = plan({ entries: [entry({ description: 'x'.repeat(1025) })] });
    assert.ok(thin.repair.some(item => item.problem === 'thin_description'));
    assert.ok(large.repair.some(item => item.problem === 'oversize_description'));
  });

  it('emits diagnostics for skip, shadow, archive, and repair decisions', () => {
    const result = plan({
      entries: [
        entry({ name: 'owned-thin', description: 'thin', trigger: {} }),
        entry({
          name: 'owned-thin',
          source: 'codex-user',
          filePath: '/codex/owned-thin/SKILL.md',
          contentHash: 'foreign',
        }),
        entry({ name: 'borrowed', source: 'claude-user' }),
      ],
      dbRows: [row({
        id: 'gone',
        name: 'gone',
        import_source_path: '/skills/gone/SKILL.md',
        import_content_hash: 'gone-hash',
      })],
    });
    const messages = result.diagnostics.map(item => item.message);
    assert.ok(messages.some(message => /Skipped borrowed skill/.test(message)));
    assert.ok(messages.some(message => /Shadowed skill/.test(message)));
    assert.ok(messages.some(message => /Archived skill/.test(message)));
    assert.ok(messages.some(message => /Skill needs repair/.test(message)));
  });

  it('supports all-sources equivalence as an explicit test helper input', () => {
    const allSources = new Set([...OWNED, ...BORROWED]);
    const entries = [];
    for (let i = 0; i < 20; i++) {
      entries.push(entry({
        name: `fixture-${i}`,
        source: ['bundled', 'codex-user', 'claude-project', 'registry'][i % 4],
        filePath: `/skills/fixture-${i}/SKILL.md`,
        contentHash: `hash-${i}`,
      }));
    }
    const result = plan({ entries, ownedSources: allSources });
    assert.equal(result.insert.length, 20);
    assert.deepEqual(
      result.insert.map(item => item.name),
      entries.map(item => item.name).sort(),
    );
  });
});
