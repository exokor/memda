'use strict';

// Probe: when a provider keeps emitting UNRECOVERABLE text-form (DSML) tool
// calls — i.e. tool names that match nothing in the allowed set, with no plain
// prose around them — chat() must still finalize with a clean, non-empty,
// human-readable reply (never blank, never raw DSML/tool-control markup, never
// a silent dead-end). Some non-Claude providers emit this DeepSeek-style DSML
// that a real Claude route never produces.

const { before, beforeEach, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const chatModule = require('../chat');
const providerAvailability = require('../llm/provider-availability').default;

let testDir;

const DSML_ONLY = `<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="nonexistent_tool_xyz">
<｜｜DSML｜｜parameter name="target" string="true">production</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`;

before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-dsml-final-'));
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
});

beforeEach(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  const db = brain.getDb();
  db.prepare('DELETE FROM model_defaults').run();
  db.prepare('DELETE FROM model_registry').run();
  db.prepare('DELETE FROM model_providers').run();
});

after(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
});

test('chat finalizes with a clean reply when the provider only emits unrecoverable DSML', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.upsertModelProvider({ id: 'anthropic-portkeyish', name: 'Anthropic via Portkey', type: 'anthropic', apiKeyEncrypted: 'test-key', enabled: true });
  brain.upsertModelRegistryEntry({ id: 'anthropic:opus', providerId: 'anthropic-portkeyish', modelId: 'claude-opus-4-8', displayName: 'Claude Opus 4.8' });

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };

  let calls = 0;
  let response;
  try {
    response = await chatModule.chat('Deploy the site.', {
    session_id: 'dsml-finalization-test',
    provider: 'anthropic',
    model: 'claude-opus-4-8',
    providerFactory: (type) => ({
      type,
      async chat() {
        calls += 1;
        // Always emit pure, unrecoverable DSML — the tool name matches nothing,
        // and there is no prose to fall back to.
        return {
          content: DSML_ONLY,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 5, output: 5 },
          model: 'claude-opus-4-8',
          provider: type,
        };
      },
      }),
    });
  } finally {
    console.warn = origWarn;
  }

  const reply = String(response.reply || '');
  assert.ok(reply.trim().length > 0, 'reply must not be blank');
  assert.ok(!/DSML/i.test(reply), `reply must not leak raw DSML markup; got: ${reply.slice(0, 200)}`);
  assert.ok(!/<｜｜|invoke name=|tool_calls>/.test(reply), `reply must not leak tool-call markup; got: ${reply.slice(0, 200)}`);
  assert.ok(calls >= 1, 'provider should have been called');

  // The Anthropic-protocol route emitting DSML must be flagged as a likely
  // misconfigured route (real Claude never emits DSML).
  const mismatch = warnings.find((w) => /Route mismatch/.test(w) && /anthropic/.test(w) && /dsml/.test(w));
  assert.ok(mismatch, 'expected a route-mismatch warning for an anthropic route emitting DSML');
});
