'use strict';

// a Codex tab's first ~1-1.5 s publishes `action_state: 'owner_not_ready'` on
// GET /api/sessions/:id/lead-model/options (its thread id has not linked yet, so the server has no
// owner tuple to review and no action snapshot can exist). The picker must then say the session is
// still STARTING — both in the Lead footer and in the Apply refusal — instead of the stale-snapshot
// guidance "Models changed. Refresh and review before applying.", which names a review that never
// happened. Every other `action_state`, OpenCode's own footer, and the genuinely-stale guidance are
// byte-identical to today.
//
// The footer cases drive the REAL `buildLeadRows` (the same seam tests/lead-row-route-circuit.test.js
// uses); the refusal case drives the pure message selector the Lead Apply path evaluates.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sessionPickerApi = require('../public/js/session-model-picker');

// The ONE sentence for a session whose owner has not linked yet.
const NOTE = 'This session is still starting — press Refresh in a moment to switch models.';
// The stale-snapshot guidance this task must NOT show for a starting session (private-model-lifetime.js
// ACTION_STALE_GUIDANCE, coding-session-model-presentation.js MODEL_ACTION_SNAPSHOT_STALE_GUIDANCE).
const STALE_GUIDANCE = 'Models changed. Refresh and review before applying.';

// The same Claude fixture tests/lead-row-route-circuit.test.js and tests/memda-session-model-catalog.test.js
// use, plus the settled action fields the server publishes with the rows.
const CLAUDE_OPTIONS = {
  ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
  cli_default: { value: 'opus', source: 'claude-settings' },
  lead_route: null,
  expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'thread-a', processGeneration: 0 },
  intent_revision: 0, intent: null, action_state: 'ready',
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
    { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
  ],
};

// Both providers serve the claude agent, so the catalog's single item yields a routed row — the
// "with a catalog in `extra`" arm of the footer cases.
const ROUTE_CATALOG = {
  providers: [
    { id: 'r-bedrock', routable: true, upstream_apis: ['openai-chat'] },
    { id: 'r-vertex', routable: true, upstream_apis: ['openai-chat'] },
  ],
  items: [{
    catalog_id: 'anthropic|claude-opus-5-5', model_id: 'anthropic.claude-opus-5-5',
    display_name: 'Opus 5.5', provider_type: 'anthropic', provider_name: 'Anthropic',
    identity_id: 'anthropic/claude-opus-5.5', route_count: 2,
    routes: [
      { provider_id: 'r-bedrock', model_id: 'anthropic.claude-opus-5-5', connection_kind: 'bedrock' },
      { provider_id: 'r-vertex', model_id: 'anthropic.claude-opus-5-5@vertex', connection_kind: 'vertex' },
    ],
  }],
};

const footerWith = (options, extra) => sessionPickerApi.buildLeadRows(options, '', null, null, extra).footer;
const catalogExtra = { catalog: ROUTE_CATALOG, servableAgents: sessionPickerApi.servableAgents, labelFor: (v) => v };

// Captured from the unmodified buildLeadRows (the "today's footer" literals), so a `ready` body is
// proven byte-identical rather than merely self-consistent.
const TODAY_FOOTER_WITH_CATALOG = '4 native · 1 via gateway';
const TODAY_FOOTER_NO_CATALOG = '4 native · gateway models unavailable';

test('an owner_not_ready Lead footer ends with the starting sentence (with and without a catalog)', () => {
  const ready = { ...CLAUDE_OPTIONS, action_state: 'owner_not_ready' };
  const withCatalog = footerWith(ready, catalogExtra);
  const noCatalog = footerWith(ready, {});
  [withCatalog, noCatalog].forEach((footer) => {
    assert.ok(footer.endsWith(NOTE), 'footer ends with the starting sentence: ' + JSON.stringify(footer));
    assert.ok(!footer.includes(STALE_GUIDANCE), 'never the stale-snapshot guidance');
  });
  // The note is additive: the footer is today's text plus the one sentence, never a replacement.
  assert.equal(withCatalog, TODAY_FOOTER_WITH_CATALOG + ' · ' + NOTE);
  assert.equal(noCatalog, TODAY_FOOTER_NO_CATALOG + ' · ' + NOTE);
});

test('a ready Lead footer is byte-identical to today, with and without a catalog', () => {
  assert.equal(footerWith({ ...CLAUDE_OPTIONS, action_state: 'ready' }, catalogExtra), TODAY_FOOTER_WITH_CATALOG);
  assert.equal(footerWith({ ...CLAUDE_OPTIONS, action_state: 'ready' }, {}), TODAY_FOOTER_NO_CATALOG);
  // An older server omits action_state entirely: same footer, no note.
  assert.equal(footerWith(CLAUDE_OPTIONS, catalogExtra), TODAY_FOOTER_WITH_CATALOG);
  assert.equal(footerWith(CLAUDE_OPTIONS, {}), TODAY_FOOTER_NO_CATALOG);
});

const OPENCODE_OPTIONS = {
  ok: true, agent: 'opencode', source: 'opencode-cli',
  cli_default: { value: 'glm-5.3', source: 'opencode-config' },
  lead_route: null,
  opencode: { line: 'v1', switch_mode: 'fresh_relaunch', reason: '' },
  rows: [{ value: 'glm-5.3', label: 'GLM 5.3', kind: 'model', sublabel: 'glm-5.3', provider: 'zai' }],
};

test('an OpenCode body with owner_not_ready keeps opencodeFooterText byte-identical', () => {
  const fresh = 'Restarts OpenCode on the new model. Nothing has been sent yet, so nothing is lost.';
  assert.equal(footerWith({ ...OPENCODE_OPTIONS, action_state: 'owner_not_ready' }, {}), fresh);
  assert.equal(footerWith({ ...OPENCODE_OPTIONS, action_state: 'ready' }, {}), fresh);
  // The conservative verdict (no `opencode` block) is unchanged too, note or not.
  const conservative = 'CTM could not read this OpenCode version, so switching is off.';
  const noBlock = { ...OPENCODE_OPTIONS, opencode: undefined };
  assert.equal(footerWith({ ...noBlock, action_state: 'owner_not_ready' }, {}), conservative);
  assert.equal(footerWith(noBlock, {}), conservative);
});

test('the Apply refusal for a starting session is the named sentence, the stale snapshot keeps its guidance', () => {
  const refusal = sessionPickerApi.leadApplyRefusalMessage;
  assert.equal(typeof refusal, 'function', 'the Lead Apply refusal selector is exposed');
  assert.equal(refusal({ action_state: 'owner_not_ready' }, STALE_GUIDANCE), NOTE);
  assert.equal(refusal({ ...CLAUDE_OPTIONS, action_state: 'ready' }, STALE_GUIDANCE), STALE_GUIDANCE);
  // No options at all (or an older server without the field) is never upgraded into the note.
  assert.equal(refusal(null, STALE_GUIDANCE), STALE_GUIDANCE);
  assert.equal(refusal(undefined, STALE_GUIDANCE), STALE_GUIDANCE);
  assert.equal(refusal({}, STALE_GUIDANCE), STALE_GUIDANCE);
  // The named constant is the ONE statement of the sentence.
  assert.equal(sessionPickerApi.LEAD_OWNER_NOT_READY_NOTE, NOTE);
  // …and the Lead Apply path really evaluates it at the unreviewed-snapshot refusal, rather than
  // carrying a private copy of the sentence. The genuine 409 conflict keeps `life.actions.guidance`.
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'session-model-picker.js'), 'utf8');
  assert.match(source, /if \(!snapshotOk\) return \{ ok: false, message: leadApplyRefusalMessage\(options, life\.actions\.guidance\) \};/,
    'the Apply refusal routes the message through the selector');
  assert.equal((source.match(/message: life\.actions\.guidance/g) || []).length, 1,
    'only the genuine 409 conflict keeps the raw stale-snapshot guidance');
});
