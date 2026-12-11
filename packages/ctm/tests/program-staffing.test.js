'use strict';

// Staffing resolution table.
// Proves: unset -> staffing_default_unset with only HEALTHY options; set -> the exact model/effort/
// route; an invalid model is refused; set_by is capped at 50; and resolve never consults any session's
// model state (a spy that throws if called).
//
// Also covers: the ACCEPTANCE set is the whole catalog (a model at position 15 of 20 is staffable), the
// pick resolves by wire id -> identity id -> normalized display/identity name, an explicit route scopes
// every tier, a refusal is capped-but-ranked and names the uncapped listing, a degraded option is never
// accepted, and two identities sharing one normalized name are refused as ambiguous rather than guessed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  STAFFING_SETTING_KEY, MAX_OPTIONS, ALL_OPTIONS_HINT, ProgramError, resolveStaffing, setStaffing,
  readStaffing, emptyStaffing, listAllHealthyOptions, resolvePick, rankOptions, resolveModelOption,
  ownerWordsName,
} = require('../lib/program/staffing');
// The per-lane stated request, its closed NEEDS set, and the door's refusal→status map.
const { createLane } = require('../lib/program/lane-create');
const { NEEDS, parseLaneCreateArgs, parseNeeds, REFUSAL_CODES } = require('../lib/program/lane-create-args');
const { laneRefusalStatus } = require('../lib/api/programs/parts/02-handle-post');
const { binDirName } = require('@memda/shared/repo-root');
const { createProgramStore } = require('../lib/storage/program-store');
const { getLane, listLanes } = require('../lib/program/store-read');
// The HTTP door itself, for the wire-level half (the pass-through line that puts `model` in
// front of the validator at all).
const programsApi = require('../lib/api/programs');
// The ONE home for the native-lead-model rule, shared by this write/read path and the switch.
const { isNativeLeadModel } = require('../lib/native-lead-model');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const HARNESS = 'claude-code';

// One throttled route is included on purpose: it must never appear in the refusal's options.
const CATALOG = Object.freeze({
  'claude-code': [
    { model: 'claude-opus-5-5', health: 'healthy' },
    { model: 'claude-sonnet-5-5', health: 'healthy' },
    { model: '@portkey/deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', health: 'healthy' },
    { model: 'claude-haiku-4-5', health: 'throttled' },
  ],
  'codex-cli': [
    { model: 'gpt-6.1-sol', health: 'healthy' },
    { model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', health: 'healthy' },
  ],
});

function makeStore(initial = {}) {
  const rows = new Map(Object.entries(initial));
  const writes = [];
  return {
    writes,
    getSetting: (key, def) => (rows.has(key) ? rows.get(key) : def),
    setSetting: (key, value) => { writes.push(key); rows.set(key, value); },
    listModelOptions: (harness) => CATALOG[harness] || [],
  };
}

test('unset -> staffing_default_unset carrying only healthy options', async () => {
  const deps = makeStore();
  await assert.rejects(
    () => resolveStaffing('tl', HARNESS, deps),
    (error) => {
      assert.ok(error instanceof ProgramError, 'must be a ProgramError');
      assert.equal(error.code, 'staffing_default_unset');
      assert.equal(error.role, 'tl');
      assert.equal(error.harness, HARNESS);
      const models = error.options.map((o) => o.model);
      assert.deepEqual(models, ['claude-opus-5-5', 'claude-sonnet-5-5', '@portkey/deepseek-v4p1-flash']);
      assert.ok(!models.includes('claude-haiku-4-5'), 'a throttled route is never offered as an option');
      const routed = error.options.find((o) => o.model === '@portkey/deepseek-v4p1-flash');
      assert.equal(routed.route, 'portkey-int-example-dev-modal', 'routed options are included with their route');
      return true;
    },
  );
});

test('unset options are capped at 8', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ model: `model-${i}`, health: 'healthy' }));
  const deps = { ...makeStore(), listModelOptions: () => many };
  await assert.rejects(() => resolveStaffing('em', HARNESS, deps), (error) => {
    assert.equal(error.options.length, 8);
    return true;
  });
});

test('set -> resolve returns the exact model/effort/route with source staffing', async () => {
  const deps = makeStore();
  await setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-opus-5-5', effort: 'high', said: 'use claude-opus-5-5 for leads' }, deps);
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: 'claude-opus-5-5', effort: 'high', route: null, source: 'staffing',
  });
  // A different role/harness is still unset — the write touched exactly one entry.
  await assert.rejects(() => resolveStaffing('em', HARNESS, deps), (error) => error.code === 'staffing_default_unset');
});

test('routed entry round-trips its route', async () => {
  const deps = makeStore();
  await setStaffing({ role: 'tl', harness: 'codex-cli', model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', effort: 'high', said: 'use deepseek-v4p1-flash' }, deps);
  assert.deepEqual(await resolveStaffing('tl', 'codex-cli', deps), {
    model: 'deepseek-v4p1-flash', effort: 'high', route: 'portkey-int-example-dev-modal', source: 'staffing',
  });
});

test('a model outside the catalog is refused and nothing is written', async () => {
  const deps = makeStore();
  await assert.rejects(
    () => setStaffing({ role: 'tl', harness: HARNESS, model: 'not-a-real-model' }, deps),
    (error) => error instanceof ProgramError && error.code === 'invalid_model',
  );
  assert.equal(deps.writes.length, 0, 'a refused model never reaches settings');
});

test('role and harness are validated', async () => {
  const deps = makeStore();
  await assert.rejects(() => resolveStaffing('boss', HARNESS, deps), (error) => error.code === 'invalid_role');
  await assert.rejects(() => resolveStaffing('tl', 'cursor', deps), (error) => error.code === 'invalid_harness');
  await assert.rejects(() => setStaffing({ role: 'tl', harness: 'nope', model: 'claude-opus-5-5' }, deps), (error) => error.code === 'invalid_harness');
  await assert.rejects(() => setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-opus-5-5', effort: '1' }, deps), (error) => error.code === 'invalid_effort');
});

test('set_by is appended and capped at the last 50', async () => {
  const deps = makeStore();
  for (let i = 0; i < 60; i += 1) {
    await setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-opus-5-5', effort: 'high', said: `claude-opus-5-5 said-${i}` }, deps);
  }
  const stored = readStaffing(deps);
  assert.equal(stored.set_by.length, 50);
  assert.equal(stored.set_by[0].said, 'claude-opus-5-5 said-10');
  assert.equal(stored.set_by[49].said, 'claude-opus-5-5 said-59');
  assert.equal(stored.set_by[49].role, 'tl');
  assert.equal(stored.set_by[49].harness, HARNESS);
  assert.match(stored.set_by[49].at, /^\d{4}-\d{2}-\d{2}T/);
});

test('resolve never consults a session model (a spy that throws if read)', async () => {
  const deps = makeStore();
  await setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-sonnet-5-5', effort: 'high', said: 'use claude-sonnet-5-5' }, deps);
  const forbidding = {
    ...deps,
    getSession: () => { throw new Error('resolveStaffing must never read session state'); },
    getSessionModel: () => { throw new Error('resolveStaffing must never read session state'); },
    getSessionLeadModel: () => { throw new Error('resolveStaffing must never read session state'); },
    getSessionLeadRoute: () => { throw new Error('resolveStaffing must never read session state'); },
  };
  assert.equal((await resolveStaffing('tl', HARNESS, forbidding)).model, 'claude-sonnet-5-5');
});

test('a catalog read failure yields no options and STILL refuses — never a fallback model', async () => {
  const deps = {
    ...makeStore(),
    listModelOptions: () => { const error = new Error('catalog down'); error.code = 'MEMDA_UPSTREAM_TIMEOUT'; throw error; },
  };
  await assert.rejects(() => resolveStaffing('tl', HARNESS, deps), (error) => {
    assert.equal(error.code, 'staffing_default_unset');
    assert.deepEqual(error.options, []);
    return true;
  });
});

test('a corrupt stored row degrades to "unset" rather than a bad model', async () => {
  const deps = makeStore({ [STAFFING_SETTING_KEY]: { v: 1, tl: { [HARNESS]: { model: '-oops' } }, em: {}, set_by: [] } });
  await assert.rejects(() => resolveStaffing('tl', HARNESS, deps), (error) => error.code === 'staffing_default_unset');
  assert.deepEqual(readStaffing({ getSetting: () => null }), emptyStaffing());
});

// --- the acceptance set --------

// A 20-row harness catalog. Position 15 is the model the owner asks for, and it sorts
// past the display cap of 8 — which is exactly what the acceptance path must no longer inherit.
const WIDE_CATALOG = Object.freeze(Array.from({ length: 20 }, (_, i) => ({ model: `model-a-${i}`, health: 'healthy' })));

function storeWith(catalog) {
  return { ...makeStore(), listModelOptions: () => catalog };
}

// The fixture catalog: one identity, one wire id per market, one route each. `us.openai.…` is
// the Bedrock spelling the capped list can show INSTEAD of the model the owner asked for.
const ROUTED_CATALOG = Object.freeze([
  { model: 'gpt-6.1-sol', identity_id: 'openai/gpt-6.1-sol', display_name: 'GPT 6.1 Sol', route: 'r-openai', health: 'healthy' },
  { model: 'us.openai.gpt-6.1-sol', identity_id: 'openai/gpt-6.1-sol', display_name: 'GPT 6.1 Sol', route: 'r-bedrock-us', health: 'healthy' },
  { model: 'claude-opus-5-5', identity_id: 'anthropic/claude-opus-5-5', display_name: 'Claude Opus 5.5', health: 'healthy' },
]);

// A deterministic shuffle (LCG) so the meta-test is reproducible: acceptance must depend on neither
// catalog order nor position.
function seededShuffle(values, seed) {
  const out = values.slice();
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('a model at position 15 of 20 is accepted — the display cap is not the acceptance set', async () => {
  const deps = storeWith(WIDE_CATALOG);
  assert.equal(WIDE_CATALOG[14].model, 'model-a-14');
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: 'model-a-14', effort: 'high', said: 'use model-a-14' }, deps);
  assert.deepEqual(entry, { model: 'model-a-14', effort: 'high' });
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: 'model-a-14', effort: 'high', route: null, source: 'staffing',
  });
  assert.equal((await listAllHealthyOptions(HARNESS, deps)).length, 20, 'the uncapped reader returns every row');
});

test('identity id and display name both resolve to the wire id, storing the route they resolved to', async () => {
  const deps = storeWith(ROUTED_CATALOG);
  const byIdentity = await setStaffing({ role: 'tl', harness: HARNESS, model: 'openai/gpt-6.1-sol', said: 'use GPT 6.1 Sol' }, deps);
  assert.deepEqual(byIdentity.entry, { model: 'gpt-6.1-sol', effort: null, route: 'r-openai' });
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: 'gpt-6.1-sol', effort: null, route: 'r-openai', source: 'staffing',
  });
  const byDisplay = await setStaffing({ role: 'tl', harness: HARNESS, model: 'GPT 6.1 Sol', said: 'use GPT 6.1 Sol' }, deps);
  assert.deepEqual(byDisplay.entry, { model: 'gpt-6.1-sol', effort: null, route: 'r-openai' });
  // Tier (a) without a route keeps today's entry byte-for-byte: the wire id, no route added.
  const wireOnly = await setStaffing({ role: 'tl', harness: HARNESS, model: 'us.openai.gpt-6.1-sol', said: 'use GPT 6.1 Sol' }, deps);
  assert.deepEqual(wireOnly.entry, { model: 'us.openai.gpt-6.1-sol', effort: null });
});

test('with a route given, only that route\'s options count at every tier', async () => {
  const deps = storeWith(ROUTED_CATALOG);
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: 'openai/gpt-6.1-sol', route: 'r-bedrock-us', said: 'use GPT 6.1 Sol' }, deps);
  assert.deepEqual(entry, { model: 'us.openai.gpt-6.1-sol', effort: null, route: 'r-bedrock-us' });
  await assert.rejects(
    () => setStaffing({ role: 'tl', harness: HARNESS, model: 'gpt-6.1-sol', route: 'r-nonexistent' }, deps),
    (error) => error.code === 'invalid_model' && error.route === 'r-nonexistent',
  );
});

test('an unknown pick is refused with ≤8 closest-first options, total, and the uncapped hint', async () => {
  const deps = storeWith(WIDE_CATALOG);
  await assert.rejects(
    () => setStaffing({ role: 'tl', harness: HARNESS, model: 'model-a-14-turbo' }, deps),
    (error) => {
      assert.equal(error.code, 'invalid_model');
      assert.equal(error.total, 20, 'total is the whole healthy catalog, never the capped view');
      assert.equal(error.hint, ALL_OPTIONS_HINT);
      assert.match(error.hint, /all=1/);
      assert.equal(error.options.length, MAX_OPTIONS);
      assert.equal(error.options[0].model, 'model-a-14', 'the closest name is listed first');
      assert.ok(!error.options.some((o) => o.model === 'model-a-14-turbo'), 'the unknown id is not invented');
      return true;
    },
  );
  assert.equal(deps.writes.length, 0, 'a refused pick never reaches settings');
  // Ranking is pure and order-stable: ties keep catalog order, and the cap is the display budget.
  const ranked = rankOptions(WIDE_CATALOG, 'model-a-0', 3);
  assert.deepEqual(ranked.map((o) => o.model), ['model-a-0', 'model-a-1', 'model-a-2']);
});

test('a degraded option is never accepted, however the owner phrases it', async () => {
  // A Memda `route_issue` identity reaches the resolver as health 'unavailable' (programs.js).
  const degraded = [
    { model: 'gpt-6.1-sol', identity_id: 'openai/gpt-6.1-sol', display_name: 'GPT 6.1 Sol', route: 'r-openai', health: 'unavailable' },
    { model: 'claude-opus-5-5', health: 'healthy' },
  ];
  const deps = storeWith(degraded);
  for (const phrase of ['gpt-6.1-sol', 'openai/gpt-6.1-sol', 'GPT 6.1 Sol', 'r-openai']) {
    await assert.rejects(
      () => setStaffing({ role: 'tl', harness: HARNESS, model: phrase }, deps),
      (error) => error.code === 'invalid_model',
      `${phrase} must be refused`,
    );
  }
  assert.deepEqual((await listAllHealthyOptions(HARNESS, deps)).map((o) => o.model), ['claude-opus-5-5']);
  assert.equal(deps.writes.length, 0);
});

test('one normalized name over two identities is refused as ambiguous, with its candidates', async () => {
  const catalog = [
    { model: 'alpha-x', identity_id: 'vendor-a/x', display_name: 'X_Model', health: 'healthy' },
    { model: 'beta-x', identity_id: 'vendor-b/x', display_name: 'X Model', health: 'healthy' },
  ];
  const deps = storeWith(catalog);
  await assert.rejects(() => setStaffing({ role: 'tl', harness: HARNESS, model: 'x model' }, deps), (error) => {
    assert.equal(error.code, 'invalid_model');
    assert.deepEqual(error.ambiguous.map((o) => o.model).sort(), ['alpha-x', 'beta-x']);
    assert.equal(error.total, 2);
    return true;
  });
  assert.equal(deps.writes.length, 0, 'an ambiguous pick is never guessed');
  // The exact tiers are still unambiguous: the identity id resolves to its one option.
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: 'vendor-a/x', said: 'use x model' }, deps);
  assert.equal(entry.model, 'alpha-x');
});

test('meta: 50 shuffled options each resolve by wire id, identity id and display name', async () => {
  const options = Array.from({ length: 50 }, (_, i) => ({
    model: `model-b-${i}`, identity_id: `vendor-${i}/model-b-${i}`, display_name: `Model B ${i}`, route: `r-${i}`, health: 'healthy',
  }));
  const deps = storeWith(seededShuffle(options, 20261107));
  const all = await listAllHealthyOptions(HARNESS, deps);
  assert.equal(all.length, 50, 'no cap and no dedupe loss over the whole catalog');
  for (const option of all) {
    assert.equal(resolvePick(all, { model: option.model }), option, `wire id ${option.model}`);
    assert.equal(resolvePick(all, { model: option.identityId }), option, `identity ${option.identityId}`);
    assert.equal(resolvePick(all, { model: option.displayName }), option, `display name ${option.displayName}`);
  }
  const target = all[all.length - 1];
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: target.displayName, said: target.displayName }, deps);
  assert.equal(entry.model, target.model);
  assert.equal(entry.route, target.route);
});

// --- an unreadable settings row ----------------
//
// An unreadable settings row is NOT "nothing is set". The old `catch -> emptyStaffing()` hid
// CTM_MAIN_DB_REQUEST_FORBIDDEN behind every request-zone read (so lane create always refused
// staffing_default_unset) and let `setStaffing`'s read-modify-write drop every other entry.

// The read failure this guards: a synchronous main-DB get refused inside a request zone.
function throwingStore() {
  return {
    ...makeStore(),
    getSetting: () => { throw Object.assign(new Error('x'), { code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN' }); },
  };
}

test('a read failure throws the typed staffing_unreadable carrying its cause', () => {
  assert.throws(() => readStaffing(throwingStore()), (error) => {
    assert.ok(error instanceof ProgramError, 'must be a ProgramError');
    assert.equal(error.code, 'staffing_unreadable');
    assert.equal(error.cause, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
    return true;
  });
});

test('setStaffing after a failed read rejects and never calls setSetting', async () => {
  const writes = [];
  const deps = {
    ...throwingStore(),
    setSetting: (key, value) => { writes.push(key); void value; },
  };
  await assert.rejects(
    () => setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-opus-5-5', effort: 'high', said: 'use opus' }, deps),
    (error) => {
      assert.ok(error instanceof ProgramError, 'must be a ProgramError');
      assert.equal(error.code, 'staffing_unreadable');
      return true;
    },
  );
  assert.deepEqual(writes, [], 'a write built on a failed read would overwrite every other entry');
});

// --- the owner's words name no model ------
//
// The owner's stated words are the only door to a model pick: an EM that stores its OWN running model
// when the words name a different one is refused. `setStaffing` refuses any model the owner's own words
// do not name (`model_not_in_owner_words`), comparing ONLY the fields the option ROW carries (its wire
// id, its display name, its identity id); there is deliberately no list of model names in code.
// Made-up ids/names throughout.

const STATED_WORDS = 'EM default: prefer Opus 9.5 or GPT 6.2 Sol for TL sessions.';
const OWNER_WORDS_CATALOG = Object.freeze([
  { model: 'model-fable-x', display_name: 'Fable 9.9', health: 'healthy' },
  { model: 'model-opus-x', display_name: 'Opus 9.5', health: 'healthy' },
  { model: 'model-sol-x', display_name: 'GPT 6.2 Sol', health: 'healthy' },
]);

test("the stated words name no Fable — refused model_not_in_owner_words, nothing written", async () => {
  const deps = storeWith(OWNER_WORDS_CATALOG);
  await assert.rejects(
    () => setStaffing({ role: 'em', harness: HARNESS, model: 'model-fable-x', effort: null, said: STATED_WORDS }, deps),
    (error) => {
      assert.ok(error instanceof ProgramError, 'must be a ProgramError');
      assert.equal(error.code, 'model_not_in_owner_words');
      assert.equal(error.role, 'em');
      assert.equal(error.harness, HARNESS);
      assert.equal(error.model, 'model-fable-x', 'the refused pick rides the refusal by its canonical wire id');
      assert.equal(error.said, STATED_WORDS, 'the said words ride the refusal verbatim');
      return true;
    },
  );
  assert.equal(deps.writes.length, 0, 'a refused pick never reaches settings');
});

test('"Opus 9.5 (Recommended)" names the Opus row — accepted', async () => {
  const deps = storeWith(OWNER_WORDS_CATALOG);
  const { entry } = await setStaffing({ role: 'em', harness: HARNESS, model: 'model-opus-x', said: 'Opus 9.5 (Recommended)' }, deps);
  assert.equal(entry.model, 'model-opus-x');
});

test('"use sol 6.2 with high effort" names the "GPT 6.2 Sol" row (any-order window)', async () => {
  const deps = storeWith(OWNER_WORDS_CATALOG);
  const { entry } = await setStaffing({ role: 'em', harness: HARNESS, model: 'model-sol-x', said: 'use sol 6.2 with high effort' }, deps);
  assert.equal(entry.model, 'model-sol-x');
});

test("a `said` that IS the exact model id is accepted; an empty `said` is refused", async () => {
  const deps = storeWith(OWNER_WORDS_CATALOG);
  const { entry } = await setStaffing({ role: 'em', harness: HARNESS, model: 'model-opus-x', said: 'model-opus-x' }, deps);
  assert.equal(entry.model, 'model-opus-x');
  await assert.rejects(
    () => setStaffing({ role: 'em', harness: HARNESS, model: 'model-opus-x', said: '' }, deps),
    (error) => error.code === 'model_not_in_owner_words',
  );
  await assert.rejects(
    () => setStaffing({ role: 'em', harness: HARNESS, model: 'model-opus-x' }, deps),
    (error) => error.code === 'model_not_in_owner_words',
    "an absent `said` (default '') names nothing",
  );
});

test("ownerWordsName is pure and compares only the option row's own fields", () => {
  assert.equal(ownerWordsName(STATED_WORDS, { model: 'model-fable-x', displayName: 'Fable 9.9' }), false);
  assert.equal(ownerWordsName('use opus 9.5 (recommended)', { model: 'model-opus-x', displayName: 'Opus 9.5' }), true);
  assert.equal(ownerWordsName('use sol 6.2 with high effort', { model: 'model-sol-x', displayName: 'GPT 6.2 Sol' }), true);
  assert.equal(ownerWordsName('model-opus-x', { model: 'model-opus-x' }), true);
  assert.equal(ownerWordsName('', { model: 'model-opus-x', displayName: 'Opus 9.5' }), false);
  // A one-token display name matches ONLY through the model-id rule.
  assert.equal(ownerWordsName('use opus', { model: 'model-opus-x', displayName: 'Opus' }), false);
  assert.equal(ownerWordsName('use opus', { model: 'opus' }), true);
  // An identity id is compared by its last '/' segment too.
  assert.equal(ownerWordsName('switch to gpt 6.1 sol', { model: 'us.openai.gpt-6.1-sol', identityId: 'openai/gpt-6.1-sol' }), true);
});

// --- the per-lane stated model --

// A lane create that names a phrase ("Opus Fixture 5.5") is honoured through the
// ONLY door that names a model — `setStaffing`, the single writer of the GLOBAL `staffing_defaults` row —
// so one lane's model must not leak into every other lane. The two halves of the fix:
//
//   Lane create with `model` and no `owner_said` → 400 `owner_said_required`.
//   With both, the lane runs the named model and `staffing_defaults` is unchanged.
//   The single-writer scan test passes (only lib/program/staffing.js writes the row).
//
// Tier: unit — an in-memory SQLite handle over the real program store, an injected workspace classifier
// (a `folder` lane, so no worktree and no git), an injected launch spy (never a session) and a
// `setSetting` spy. No port, no child process, no `process.env` write.

const EM_SESSION = 'sess-em';
const AT = '2026-11-20T00:00:00.000Z';
// Invented model ids and an invented folder — no real vendor, model, host or user appears in this file.
// The owner names a PHRASE ("registry model id or phrase"), and the lane runs the
// catalog's canonical wire id + route — so the fixture proves the resolution, not just the pass-through.
const STATED_PHRASE = 'Opus Fixture 5.5';
const STATED_MODEL = 'model-opus-fixture';
const STATED_ROUTE = 'route-fixture-a';
const STATED_SAID = 'create new lane with Opus Fixture 5.5 to do it';
const UNKNOWN_MODEL = 'model-does-not-exist';
const LANE_FOLDER = '/tmp/ctm-lane-fixture-folder';
// The TL staffing default the fixture box holds. This proves it is NOT what a stated lane runs — and is
// left byte-identical by the create.
const STATED_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-default', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});
// The catalog CTM's `listModelOptions` serves for claude-code on this fixture box — the SAME seam
// `setStaffing` resolves against. `STATED_PHRASE` is a display name, so resolving it
// is what turns the owner's words into the launchable `model` + `route`.
const LANE_CATALOG = Object.freeze({
  'claude-code': Object.freeze([
    { model: 'model-tl-default', display_name: 'Fixture TL Default', health: 'healthy' },
    { model: STATED_MODEL, route: STATED_ROUTE, display_name: STATED_PHRASE, identity_id: 'fixture/opus-fixture', health: 'healthy' },
  ]),
});

/** A machine row shaped as lib/program/placement.js reads it (folder lanes filter on nothing else). */
function laneMachine() {
  return {
    id: '', healthy: true, harnesses: { 'claude-code': { installed: true, authed: true } }, repos: [],
    sample: { load1: 0.1, cores: 8, memUsedBytes: 1024 ** 3, memTotalBytes: 8 * 1024 ** 3, tasks: { running: 0 } },
  };
}

/** One program (EM = `sess-em`) over the real store; every write is spied. */
async function laneWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-lane-model', title: 'prog-lane-model', emCtmSessionId: EM_SESSION,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: AT });

  const setSettingCalls = [];
  let staffing = STATED_STAFFING;
  const staffingDeps = {
    getSetting: (key, def) => (key === STAFFING_SETTING_KEY ? staffing : def),
    setSetting: (key, value) => { setSettingCalls.push({ key, value }); if (key === STAFFING_SETTING_KEY) staffing = value; },
    // The stated path RESOLVES the owner's phrase through the catalog — the same seam
    // `setStaffing` resolves against — so the lane carries the canonical wire id + route, not the words.
    listModelOptions: (harness) => LANE_CATALOG[harness] || [],
  };
  const launched = [];
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps,
    now: () => new Date(AT),
    machines: [laneMachine()],
    // A `folder` lane: no worktree, no git, no marker — the workspace kind is not what this file tests.
    classifyLaneWorkspace: async () => ({ kind: 'folder', path: LANE_FOLDER }),
    launch: async (request) => { launched.push(request); return { ok: true, ctm_session_id: 'sess-lane-new' }; },
  };
  // The same two surfaces, packaged as the door's `dbModule` (lib/api/programs#configure).
  const dbModule = {
    db,
    store,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: staffingDeps.getSetting,
    setSetting: staffingDeps.setSetting,
    flushWal: () => {},
  };
  return { db, store, dbModule, programId, deps, launched, setSettingCalls, staffing: () => staffing };
}

function laneArgsFor(programId, overrides = {}) {
  return {
    program_id: programId,
    caller_session_id: EM_SESSION,
    slug: 'lane-stated',
    lane_class: 'implementation',
    why_session: 'multi_wp',
    scope_md: 'Land the fixtured piece.',
    source_md: 'source bytes',
    ...overrides,
  };
}

test('a per-lane model without the owner\'s own words is refused owner_said_required — 400, nothing written', async () => {
  const w = await laneWorld();
  const before = JSON.stringify(w.staffing());
  await assert.rejects(
    () => createLane(laneArgsFor(w.programId, { model: STATED_MODEL }), w.deps),
    (error) => {
      assert.ok(error instanceof ProgramError, 'a typed refusal, never a bare Error');
      assert.equal(error.code, REFUSAL_CODES.OWNER_SAID_REQUIRED);
      assert.equal(error.code, 'owner_said_required', 'the refusal is named exactly');
      assert.equal(error.field, 'owner_said');
      return true;
    },
  );
  assert.equal(laneRefusalStatus('owner_said_required'), 400, 'the door answers 400');
  assert.deepEqual(listLanes(w.db, w.programId), [], 'a refused create writes no lane row');
  assert.equal(w.launched.length, 0, 'a refused create launches nothing');
  assert.deepEqual(w.setSettingCalls, [], 'a refused create writes no setting');
  assert.equal(JSON.stringify(w.staffing()), before, 'staffing_defaults is untouched by a refusal');
});

// The WIRE-level half: the door the EM actually calls answers 400 with the code the tool
// relays (the pass-through line that puts `model`/`owner_said`/`needs` in front of the validator).
function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function laneJsonReq(payload, sessionId) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', authorization: 'Bearer the-token', 'x-ctm-session-id': sessionId };
  return req;
}

/** The runtime bearer the program doors require, set and restored around one call (never at module load). */
async function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

test('POST /api/programs/:id/lanes with model and no owner_said answers 400 owner_said_required', async () => {
  const w = await laneWorld();
  programsApi.configure({
    dbModule: w.dbModule,
    machines: [laneMachine()],
    listModelOptions: async () => ([{ model: 'model-tl-default', health: 'healthy' }]),
    createSession: async (message) => ({ id: message.id }),
    // A CTM-owned folder root, so a request that carries no repo_root classifies as a `folder` lane and
    // the door reaches step 4 (the model choice) — the invalid_model case below needs that.
    laneFolderRoot: '/tmp/ctm-lane-fixture-root',
    now: () => new Date(AT),
  });
  const { handlePostLaneCreate } = programsApi._handlers();
  const payload = {
    slug: 'lane-stated', lane_class: 'implementation', why_session: 'multi_wp', scope_md: 'Land the fixtured piece.',
    model: STATED_PHRASE,
  };

  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostLaneCreate(
    laneJsonReq(payload, EM_SESSION), res, w.programId,
  ));
  assert.equal(res.status, 400, 'a malformed request is the caller\'s 400, not a server fault');
  assert.equal(JSON.parse(res.body).code, 'owner_said_required');
  assert.deepEqual(listLanes(w.db, w.programId), [], 'a refused create writes no lane row');

  const withNeeds = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostLaneCreate(
    laneJsonReq({ ...payload, model: undefined, needs: ['web_research', 'made_up_need'] }, EM_SESSION), withNeeds, w.programId,
  ));
  assert.equal(withNeeds.status, 400);
  assert.equal(JSON.parse(withNeeds.body).code, 'needs_invalid');
  assert.deepEqual(listLanes(w.db, w.programId), []);

  // A model the catalog does not serve is `invalid_model` (400) — the door maps the
  // resolver's own refusal, never a 500 (the catalog here is the one `configure` served above).
  const unknown = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostLaneCreate(
    laneJsonReq({ ...payload, model: UNKNOWN_MODEL, owner_said: 'the owner named it' }, EM_SESSION), unknown, w.programId,
  ));
  assert.equal(unknown.status, 400, 'an unknown model is the caller\'s 400');
  assert.equal(JSON.parse(unknown.body).code, 'invalid_model');
  assert.deepEqual(listLanes(w.db, w.programId), []);
});

test('a need outside the closed set is refused needs_invalid — 400 — never silently dropped', async () => {
  const w = await laneWorld();
  await assert.rejects(
    () => createLane(laneArgsFor(w.programId, { needs: ['web_research', 'unlimited_budget'] }), w.deps),
    (error) => {
      assert.ok(error instanceof ProgramError);
      assert.equal(error.code, REFUSAL_CODES.NEEDS_INVALID);
      assert.equal(error.code, 'needs_invalid');
      return true;
    },
  );
  assert.equal(laneRefusalStatus('needs_invalid'), 400, 'the door answers 400');
  assert.deepEqual(listLanes(w.db, w.programId), []);
  // The closed set, exactly as it is defined.
  assert.deepEqual(NEEDS, ['web_research', 'long_context', 'multi_repo']);
  assert.deepEqual(parseNeeds([]), [], 'an empty declaration is ordinary, not an error');
  assert.deepEqual(parseNeeds(['multi_repo', 'multi_repo']), ['multi_repo'], 'a repeated need is deduped');
  assert.throws(() => parseLaneCreateArgs({ model: 'm' }), (error) => error.code === 'owner_said_required');
  assert.deepEqual(parseLaneCreateArgs({ owner_said: 'words with no model' }), { model: '', ownerSaid: 'words with no model', needs: [] },
    'words with no model name nothing to run — a no-op, not an error');
});

test('the owner\'s PHRASE resolves to the catalog\'s canonical model+route, and staffing_defaults is byte-identical', async () => {
  const w = await laneWorld();
  const before = JSON.stringify(w.staffing());
  const result = await createLane(
    laneArgsFor(w.programId, { model: STATED_PHRASE, owner_said: STATED_SAID, needs: ['long_context', 'web_research'] }),
    w.deps,
  );

  // "registry model id or phrase": the owner's words are RESOLVED — the lane carries the catalog's
  // canonical wire id + route, never the phrase itself.
  assert.notEqual(result.model_choice.model, STATED_PHRASE, 'the stored model is the resolved wire id, not the words');
  assert.equal(result.model_choice.model, STATED_MODEL);
  assert.equal(result.model_choice.route, STATED_ROUTE, 'the resolved route rides the choice (the launch needs it)');
  assert.equal(result.model_choice.source, 'stated', 'a stated, ticket-scoped choice');
  assert.equal(result.model_choice.reason, 'owner_stated');
  assert.equal(result.model_choice.tier, 'default');
  assert.equal(result.model_choice.effort, null, 'the stated choice names a model only — no effort is invented');
  assert.equal(result.model_choice.owner_said, STATED_SAID, "the owner's own words ride the choice verbatim");
  assert.deepEqual(result.model_choice.needs_declared, ['long_context', 'web_research'], 'the declared needs ride the lane');
  assert.notEqual(result.model_choice.model, STATED_STAFFING.tl['claude-code'].model, 'never the TL default it did not ask for');

  // …and the row CTM wrote carries that same choice (it is the LANE's, not a return value).
  const row = getLane(w.db, result.ticket_id);
  assert.equal(row.modelChoice.model, STATED_MODEL);
  assert.equal(row.modelChoice.route, STATED_ROUTE);
  assert.equal(row.modelChoice.source, 'stated');

  // The launch really received the RESOLVED model+route (the lane RUNS it, not the phrase).
  assert.equal(w.launched.length, 1);
  assert.equal(w.launched[0].model, STATED_MODEL);
  assert.equal(w.launched[0].route, STATED_ROUTE);
  assert.equal(w.launched[0].harness, 'claude-code');

  assert.deepEqual(w.setSettingCalls, [], 'the stated path writes no setting at all');
  assert.equal(JSON.stringify(w.staffing()), before, 'staffing_defaults is byte-identical (the single-writer rule)');
});

test('a model the catalog does not serve is refused invalid_model — no row, nothing launched, staffing untouched', async () => {
  const w = await laneWorld();
  const before = JSON.stringify(w.staffing());
  await assert.rejects(
    () => createLane(laneArgsFor(w.programId, { model: UNKNOWN_MODEL, owner_said: 'the owner named it' }), w.deps),
    (error) => {
      assert.ok(error instanceof ProgramError, 'a typed refusal, never a bare Error');
      assert.equal(error.code, 'invalid_model', 'the SAME refusal `setStaffing` raises for an unknown id');
      assert.equal(error.model, UNKNOWN_MODEL);
      assert.equal(error.harness, 'claude-code');
      assert.ok(Array.isArray(error.options), 'the refusal still carries the offered options');
      return true;
    },
  );
  assert.equal(laneRefusalStatus('invalid_model'), 400, 'the door answers 400');
  assert.deepEqual(listLanes(w.db, w.programId), [], 'an unknown model writes no lane row');
  assert.equal(w.launched.length, 0, 'nothing is launched');
  assert.deepEqual(w.setSettingCalls, [], 'no setting is written');
  assert.equal(JSON.stringify(w.staffing()), before, 'staffing_defaults is untouched');
});

test('resolveModelOption is the ONE resolver — a phrase, and the refusal shape setStaffing throws', async () => {
  const deps = makeStore();
  // (a) a wire id, (b) an identity id, (c) a display-name phrase — each resolves to the catalog option.
  assert.deepEqual(await resolveModelOption('claude-code', { model: 'claude-opus-5-5' }, deps), { model: 'claude-opus-5-5', health: 'healthy' });
  const byPhrase = await resolveModelOption('claude-code', { model: STATED_PHRASE }, { listModelOptions: (h) => LANE_CATALOG[h] || [] });
  assert.equal(byPhrase.model, STATED_MODEL, 'a display-name phrase resolves to the canonical wire id');
  assert.equal(byPhrase.route, STATED_ROUTE, '…and the catalog\'s route');
  // The refusal is the SAME `invalid_model` shape `setStaffing` raises (options/total/hint, + role when given).
  await assert.rejects(
    () => resolveModelOption('claude-code', { model: 'nope', role: 'tl' }, deps),
    (error) => {
      assert.ok(error instanceof ProgramError);
      assert.equal(error.code, 'invalid_model');
      assert.equal(error.role, 'tl', 'the caller\'s extra context rides the refusal verbatim');
      assert.equal(error.harness, 'claude-code');
      assert.equal(error.model, 'nope');
      assert.equal(error.total, 3, 'the uncapped healthy catalog size');
      assert.equal(error.hint, ALL_OPTIONS_HINT);
      assert.ok(Array.isArray(error.options) && error.options.length <= MAX_OPTIONS);
      return true;
    },
  );
});

// --- one rule / one home — a native Anthropic lead is never routed (lib/native-lead-model.js) ----
//
// A routed native-Anthropic TL lead can be stored by the write, and every escalation to that TL default
// then fails synchronously at the switch (`lead_route_invalid`), leaving the lane on an unreachable
// target. The two writers disagreed about ONE rule. The shared predicate now backs both: the write door
// refuses an explicit route for a native lead, and the read path resolves an already-stored routed native
// entry as native.

test('setStaffing refuses an explicit route for a native Claude lead (id and alias) and writes nothing', async () => {
  for (const model of ['claude-opus-5-5', 'opus']) {
    const deps = makeStore();
    await assert.rejects(
      () => setStaffing({ role: 'tl', harness: HARNESS, model, route: 'portkey-int-example-anthropic', said: `use ${model}` }, deps),
      (error) => {
        assert.ok(error instanceof ProgramError, 'a typed refusal, never a bare Error');
        assert.equal(error.code, 'route_native_model', 'its own code, not the generic invalid_model');
        assert.equal(error.harness, HARNESS);
        assert.equal(error.route, 'portkey-int-example-anthropic');
        assert.match(error.message, /natively/i);
        assert.match(error.message, /without a route/i, 'the message says what to do instead');
        return true;
      },
    );
    assert.deepEqual(deps.writes, [], 'nothing is written on the refusal');
    assert.equal(deps.getSetting(STAFFING_SETTING_KEY, null), null, 'and no settings row exists');
  }
});

test('the same Claude model with NO route is stored exactly as today', async () => {
  const deps = makeStore();
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: 'claude-opus-5-5', effort: 'high', said: 'use claude-opus-5-5 for leads' }, deps);
  assert.deepEqual(entry, { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: 'claude-opus-5-5', effort: 'high', route: null, source: 'staffing',
  });
});

test('a non-native model with an explicit route is still stored and round-trips verbatim', async () => {
  const deps = makeStore();
  const { entry } = await setStaffing({
    role: 'tl', harness: HARNESS, model: '@portkey/deepseek-v4p1-flash',
    route: 'portkey-int-example-dev-modal', said: 'use @portkey/deepseek-v4p1-flash',
  }, deps);
  assert.deepEqual(entry, { model: '@portkey/deepseek-v4p1-flash', effort: null, route: 'portkey-int-example-dev-modal' });
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: '@portkey/deepseek-v4p1-flash', effort: null, route: 'portkey-int-example-dev-modal', source: 'staffing',
  }, 'a routed non-native entry keeps its route for the launch');
});

test('a display-name phrase for a native model with NO route stores route null, never the catalog route', async () => {
  // The catalog's Claude row carries the provider route (as production's does). The owner names only the
  // display phrase — no route — so the stored row must NOT read as routed: a routed native row strands the
  // lane, and the owner's words named no route, so dropping it overrides nothing (one rule/one home).
  const deps = {
    ...makeStore(),
    listModelOptions: (harness) => (harness === HARNESS
      ? [{ model: 'claude-opus-5-5', route: 'r-anthropic', display_name: 'Claude Opus 5.5', identity_id: 'anthropic/claude-opus-5-5', health: 'healthy' }]
      : []),
  };
  const { entry } = await setStaffing({ role: 'tl', harness: HARNESS, model: 'Claude Opus 5.5', said: 'use Claude Opus 5.5' }, deps);
  assert.deepEqual(entry, { model: 'claude-opus-5-5', effort: null }, 'the resolved native wire id, with NO route key');
  assert.equal(deps.getSetting(STAFFING_SETTING_KEY).tl[HARNESS].route, undefined, 'the stored row never reads as routed');
  assert.deepEqual(await resolveStaffing('tl', HARNESS, deps), {
    model: 'claude-opus-5-5', effort: null, route: null, source: 'staffing',
  });
});

test('an already-stored routed native TL entry resolves as native (route null) with a one-time warning', async () => {
  // A settings row an older CTM wrote (before the write door refused it): the switch can only launch a
  // native pick on the native rows, so the route must not be handed to it.
  const deps = makeStore({
    [STAFFING_SETTING_KEY]: {
      v: 1, em: {}, tl: { 'claude-code': { model: 'claude-opus-5-5', effort: 'high', route: 'portkey-int-example-anthropic' } },
      placement: { prefer_not: [] }, set_by: [],
    },
  });
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  let first;
  let second;
  try {
    first = await resolveStaffing('tl', HARNESS, deps);
    second = await resolveStaffing('tl', HARNESS, deps);
  } finally {
    console.warn = realWarn;
  }
  assert.deepEqual(first, { model: 'claude-opus-5-5', effort: 'high', route: null, source: 'staffing' },
    'the switch is handed a NATIVE pick (route null), never the impossible route');
  assert.deepEqual(second, first, 'and it keeps resolving native');
  assert.equal(warnings.length, 1, 'the warning is emitted ONCE per stored pair, not on every resolve');
  assert.match(warnings[0], /route/, 'the warning names the dropped route');
});

test('the shared predicate still answers the runtime\'s cases (the refactor is behaviour-identical)', () => {
  // The switch asks `isNativeLeadModel(agent, id)` for a Claude alias or a `claude-` id.
  assert.equal(isNativeLeadModel('claude', 'opus'), true, 'an alias runs natively');
  assert.equal(isNativeLeadModel('claude', 'sonnet'), true);
  assert.equal(isNativeLeadModel('claude', 'claude-opus-5-5'), true, 'a claude- id runs natively');
  assert.equal(isNativeLeadModel('claude', 'claude-sonnet-5'), true, 'the runtime test\'s own id');
  assert.equal(isNativeLeadModel('claude', 'claude-opus-5-5[1m]'), true, 'the [1m] decoration is stripped first');
  assert.equal(isNativeLeadModel('claude', '  CLAUDE-Sonnet-5-5  '), true, 'trimmed and case-folded');
  assert.equal(isNativeLeadModel('claude', 'gpt-6.1-sol'), false, 'a non-Claude id is not native');
  assert.equal(isNativeLeadModel('claude', 'openai/gpt-6.1-sol'), false);
  assert.equal(isNativeLeadModel('claude', ''), false);
  assert.equal(isNativeLeadModel('codex', 'claude-opus-5-5'), false, 'only the claude agent has the static rule');
});

// The write matcher: `setSetting(` whose first argument is the staffing key, however it is spelled or
// wrapped. Deliberately narrow — a `getSetting` read, a policy list entry or a comment is not a writer.
const STAFFING_WRITE_RE = /setSetting\s*\([\s\S]{0,40}?(?:STAFFING_SETTING_KEY|['"]staffing_defaults['"])/;

test('staffing_defaults has exactly ONE writer in source — lib/program/staffing.js', () => {
  const root = path.join(__dirname, '..');
  const offenders = [];
  let scanned = 0;
  for (const file of sourceFilesUnder(root)) {
    scanned += 1;
    if (STAFFING_WRITE_RE.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(root, file));
  }
  // Anti-vacuity: the scan really walked the tree, and the matcher really matches a WRITE and not a READ.
  assert.ok(scanned > 100, `the scan walked ${scanned} source files, so an empty result is not an empty walk`);
  assert.deepEqual(offenders.sort(), [path.join('lib', 'program', 'staffing.js')]);
  assert.equal(STAFFING_SETTING_KEY, 'staffing_defaults');
  assert.ok(STAFFING_WRITE_RE.test('  await setSetting(STAFFING_SETTING_KEY, staffing);'), 'the one real writer matches');
  assert.ok(STAFFING_WRITE_RE.test("setSetting('staffing_defaults', row)"), 'a literal key write matches');
  assert.ok(!STAFFING_WRITE_RE.test("const row = getSetting('staffing_defaults', null);"), 'a READ never matches');
});

// The write matcher: `setSetting(` whose first argument is the staffing key, however it is spelled or

/**
 * Every JS source file the scan covers: `lib/`, `bin/` and the top-level `*.js` entries — the production
 * tree, which is where a writer could ever be. Test files and tooling under `tests/` are not part of it
 * (they drive the writers instead of being one), and dependency/build directories are skipped.
 */
function sourceFilesUnder(root) {
  const SKIP = new Set(['node_modules', '.git', '.output', 'coverage', 'dist', 'build', 'vendor']);
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP.has(entry.name)) walk(full); continue; }
      if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
  };
  walk(path.join(root, 'lib'));
  walk(path.join(root, binDirName(root)));
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) out.push(path.join(root, entry.name));
  }
  return out;
}

