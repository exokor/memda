'use strict';

/*
 * The dsh (DeepSeek
 * Harness) session joins the session-model OWNER store, so later steps (live switch, client chip) have
 * state to read.
 *
 * Covered here:
 *   (a) a create whose `configOptions` name model X writes exactly ONE owner row
 *       (`agent_type:'dsh'`, `provider_session_id:` the ACP id, model X in both fact slots);
 *   (b) a `config_option_update` to model Y re-binds the SAME owner and moves the row to Y;
 *   (c) a restore (`session/resume`) binds the row again for the SAME ACP session id;
 *   (d) `modelIdFromConfigOptions` reads the PLAIN model id out of the ACP `model` config option's
 *       JSON-pair `currentValue` (an earlier cosmetic bug: an own-key route stored the JSON pair);
 *   (e) the public projection: a bound dsh owner projects a real owner tuple and is never
 *       `owner_unavailable`, while a LIVE dsh session whose owner row is not bound yet publishes
 *       `dsh_presession` — never `owner_unavailable` — and that reason is on the server allow-list.
 *
 * (a)-(c) run against the REAL store (`dbModule.bindCodingSessionModelState` /
 * `persistCodingSessionModelObservation`) on a cloned task-manager.db, through the real
 * `createDshSession`/`restoreDshSession` entry points. The dsh child is a fake: the golden
 * fixture supplies `session/new`'s result, and no process is ever spawned.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('../tests/helpers/temp-db');
const dbModule = require('../db');
const dshSession = require('../lib/session-create/dsh-session');
const structuredSession = require('../lib/session-create/structured-session');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { HEALTH_REASONS } = require('../lib/coding-session-model-public');
const { OWNER_AGENT_TYPES } = require('../lib/coding-session-model-owner');
const { normalizeAgentType, detectAgentType } = require('../lib/agent-capabilities');

const FIXTURE_PATH = path.join(__dirname, '../tests/fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');

// The recorded golden exchange's own session/new result (dsh 0.2.1-rc.2); the real binary is never spawned.
function goldenResults() {
  const records = fs.readFileSync(FIXTURE_PATH, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const resultFor = (id) => records
    .find((record) => record.dir === 'agent->client' && record.msg && record.msg.id === id && !record.msg.method)
    .msg.result;
  return { initialize: resultFor(1), newSession: resultFor(2) };
}

const GOLDEN = goldenResults();
const GOLDEN_MODEL = 'deepseek-v4p1-flash';
// The routed path (patch + proxy token) is covered by tests/dsh-session.test.js; these cases are
// about the OWNER ROW, so every create takes the explicit own-key opt-out and touches no proxy.
const OWN_KEY_ALIAS = 'dsh-own-key';
const ACP_ID = 'acp-owner-1';

// The bridge's own `configOptions` shape: the model option's `currentValue` is the JSON PAIR the ACP
// picker round-trips (`["<group>","<model>"]`), and the effort option is a plain string when present.
function configOptionsFor(model, effort = null) {
  const pair = JSON.stringify(['anthropic', model]);
  const options = [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: pair,
    options: [{ group: 'anthropic', name: 'anthropic', options: [{ value: pair, name: model }] }],
  }];
  if (effort) {
    options.push({ id: 'reasoning_effort', name: 'Reasoning effort', category: 'reasoning_effort', type: 'select', currentValue: effort, options: [] });
  }
  return options;
}

describe('modelIdFromConfigOptions reads the plain model id', () => {
  test('the fixture JSON-pair currentValue yields the plain model id', () => {
    const options = GOLDEN.newSession.configOptions;
    assert.equal(options[0].currentValue, '["anthropic","deepseek-v4p1-flash"]');
    assert.equal(dshSession.modelIdFromConfigOptions(options), GOLDEN_MODEL);
  });

  test('a plain (non-JSON) currentValue is returned unchanged', () => {
    assert.equal(dshSession.modelIdFromConfigOptions([
      { id: 'model', category: 'model', currentValue: GOLDEN_MODEL },
    ]), GOLDEN_MODEL);
  });

  test('no model option / no array / an empty value reads as null', () => {
    assert.equal(dshSession.modelIdFromConfigOptions([{ id: 'mode', category: 'mode', currentValue: 'plan' }]), null);
    assert.equal(dshSession.modelIdFromConfigOptions([]), null);
    assert.equal(dshSession.modelIdFromConfigOptions(null), null);
    assert.equal(dshSession.modelIdFromConfigOptions([{ id: 'model', currentValue: '' }]), null);
  });

  test('a malformed or short JSON pair falls back to the raw value rather than throwing', () => {
    assert.equal(dshSession.modelIdFromConfigOptions([{ id: 'model', currentValue: '["anthropic"]' }]), '["anthropic"]');
    assert.equal(dshSession.modelIdFromConfigOptions([{ id: 'model', currentValue: '["anthropic",' }]), '["anthropic",');
  });
});

/*
 * The health classification mirrors the OpenCode rule: `publicFields` only asks WHETHER a running
 * child is attached — for dsh that is the ACP child (`_acpProcess`), never a `ptyProcess`, so the
 * OpenCode process test can never fire for it. `_modelProcessGeneration` is unset until the owner row is
 * bound, which is exactly the "live but not yet bound" case this reason names.
 */
describe('a live unbound dsh session publishes its own health reason', () => {
  const LIVE_CHILD = Object.freeze({ acpSessionId: 'acp-1' });

  // The session row lib/session-create/dsh-session.js builds: cmd 'dsh', the ACP child, the ACP id.
  function dshSessionRow(extra = {}) {
    return {
      id: 'd-1', type: 'dsh', transport: 'acp', agentType: 'dsh', cmd: 'dsh',
      agentSessionId: 'acp-1', _acpProcess: LIVE_CHILD, ...extra,
    };
  }

  function healthOf(session) {
    const runtime = createCodingSessionModelRuntime({ getSession: () => session, dbModule: {}, broadcast: () => {} });
    const fields = runtime.publicFields(session);
    assert.ok(fields, 'a native dsh session always publishes an authority envelope');
    return fields.model_observation_health;
  }

  test('a live dsh session before binding publishes dsh_presession, not owner_unavailable', () => {
    assert.deepEqual(healthOf(dshSessionRow()), {
      status: 'unavailable', reason: 'dsh_presession', owner: null, lastSuccessRevision: null,
    });
  });

  test('the server allow-list carries the reason and the ONE owner declaration carries dsh', () => {
    assert.ok(HEALTH_REASONS.includes('dsh_presession'), 'the server allow-list carries the reason');
    assert.ok(OWNER_AGENT_TYPES.includes('dsh'), 'the ONE owner declaration carries dsh');
  });

  test('a dsh session with no ACP child, or a parked/deferred one, keeps owner_unavailable', () => {
    const cases = {
      'no ACP child': dshSessionRow({ _acpProcess: null }),
      'a deferred placeholder': dshSessionRow({ _restoreDeferred: true }),
    };
    for (const [label, session] of Object.entries(cases)) {
      assert.deepEqual(healthOf(session), {
        status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null,
      }, `${label} must keep owner_unavailable`);
    }
  });

  test('the presession word is reserved for the UNBOUND owner: a bound dsh owner is never labelled presession', () => {
    const health = healthOf(dshSessionRow({ _modelProcessGeneration: 1 }));
    assert.notEqual(health.reason, 'dsh_presession');
    assert.deepEqual(health.owner, {
      ctmSessionId: 'd-1', agentType: 'dsh', providerSessionId: 'acp-1', processGeneration: 1,
    });
  });
});

// ============================================================================================
// Cases (a)/(b)/(c)/(e) — the durable owner ROW, through the real create/restore entry points
// ============================================================================================

const _harnessDirs = [];
test.after(() => {
  for (const dir of _harnessDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(times = 6) { for (let i = 0; i < times; i += 1) await tick(); }

function ownerRow(ctmSessionId) {
  return dbModule.dbFor('coding_session_model_state')
    .prepare('SELECT * FROM coding_session_model_state WHERE ctm_session_id = ?').get(ctmSessionId);
}
function ownerRowCount(ctmSessionId) {
  return dbModule.dbFor('coding_session_model_state')
    .prepare('SELECT COUNT(*) AS n FROM coding_session_model_state WHERE ctm_session_id = ?').get(ctmSessionId).n;
}

// The runtime under test, wired to the REAL store through the SAME owner ops the db-owner worker
// dispatches (workers/db-owner-worker.js:1294-1297) — no worker thread, no fake store.
function makeRuntime(sessions) {
  return createCodingSessionModelRuntime({
    getSession: (sessionKey) => sessions.get(sessionKey),
    requestOwner: async (op, payload) => {
      if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
      if (op === 'persistCodingSessionModelObservation') return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
      throw new Error(`unexpected owner op in this harness: ${op}`);
    },
    broadcast: () => {},
    reportDiagnostic: () => {},
  });
}

function createHarness() {
  const calls = { started: [], sessions: [], setups: [], linked: [], startupTasks: [], broadcasts: 0, generations: [] };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-owner-'));
  _harnessDirs.push(dataDir);
  const sessions = new Map();
  const dshRuntime = {
    result: { ok: true, acpSessionId: ACP_ID, configOptions: GOLDEN.newSession.configOptions, agentInfo: {} },
    async start(args) { calls.started.push(args); return this.result; },
    get() { return { pid: 777 }; },
    isRunning: () => false,
  };
  const deps = {
    dshRuntime,
    modelStateRuntime: makeRuntime(sessions),
    // The durable generation allocator (lib/coding-session-generation-runtime.js) is exercised on its
    // own; here it only has to be monotonic, which is the contract the owner store fences rebinds with.
    codingSessionGenerationRuntime: {
      async allocateGeneration({ sessionId }) {
        calls.generations.push(sessionId);
        return { generation: calls.generations.length };
      },
    },
    getDataDir: () => dataDir,
    linkSession: (id, acpId, jsonlPath) => calls.linked.push({ id, acpId, jsonlPath }),
    buildLaunchEnv: () => ({}),
    normalizeAgentType,
    detectAgentType,
    now: () => 1700000000000,
    setSessionAttentionFields: () => {},
    setSession: (id, session) => { sessions.set(id, session); calls.sessions.push({ id, session }); },
    setupQueueForSession: (id) => calls.setups.push(id),
    telemetry: { track: () => {} },
    detachOwnerMutation: (_label, fn) => fn(),
    // The REAL index writer: the owner store's `bind` requires this very `agent_sessions` row.
    dbModule,
    hostname: 'test-host',
    sendCreated: () => {},
    broadcastSessionList: () => { calls.broadcasts += 1; },
    logError: () => {},
    wsSend: () => {},
    addStartupTaskWithRetry: (label, args) => calls.startupTasks.push({ label, args }),
  };
  dshSession.configure(() => deps);
  structuredSession.configure(() => deps);
  return { deps, calls, sessions, dshRuntime, dataDir };
}

function createState(id) {
  return {
    agentType: 'dsh',
    cwd: '/tmp/dsh-owner',
    id,
    launchParams: { cmd: 'dsh', title: 'DeepSeek Harness: /tmp/dsh-owner' },
    msg: { cmd: 'dsh', routeAlias: OWN_KEY_ALIAS },
    ws: null,
  };
}

describe('the dsh session binds the durable model owner', () => {
  test('a create with configOptions model X writes ONE owner row (agent_type dsh, model X)', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      assert.equal(await dshSession.createDshSession(createState('dsh-a')), true);

      assert.equal(ownerRowCount('dsh-a'), 1, 'exactly ONE owner row');
      const row = ownerRow('dsh-a');
      assert.equal(row.agent_type, 'dsh');
      assert.equal(row.provider_session_id, ACP_ID, 'the ACP session id is the provider thread id');
      assert.equal(row.process_generation, 1, 'the durable allocator supplied the generation');
      assert.deepEqual(h.calls.generations, ['dsh-a']);
      const selection = JSON.parse(row.selection_json);
      const resolved = JSON.parse(row.resolved_json);
      assert.equal(selection.value, GOLDEN_MODEL);
      assert.equal(resolved.value, GOLDEN_MODEL);
      assert.equal(selection.selectionKind, 'concrete');
      assert.equal(selection.source, 'dsh:config-option');
      assert.equal(resolved.source, 'dsh:config-option');
      assert.equal(row.completed_turn_json, null, 'no turn has settled yet');
      assert.ok(row.revision >= 2, 'both fact slots were written on the first bind');

      // The session row itself still carries the PLAIN id (an earlier cosmetic fix), not the JSON pair.
      assert.equal(h.sessions.get('dsh-a').model_id, GOLDEN_MODEL);
    }, { dbModule });
  });

  test('a config_option_update to model Y re-binds the row and the revision increments', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-b'));
      const before = ownerRow('dsh-b');
      assert.equal(JSON.parse(before.resolved_json).value, GOLDEN_MODEL);

      // Exactly what lib/acp/dsh-session-runtime.js hands the create/restore observer on a
      // `config_option_update` notification: the session id and the bridge's whole new option list.
      assert.equal(typeof h.calls.started[0].onConfigOptions, 'function');
      h.calls.started[0].onConfigOptions('dsh-b', configOptionsFor('deepseek-v4p1-pro', 'high'));
      await settle();

      const after = ownerRow('dsh-b');
      assert.equal(ownerRowCount('dsh-b'), 1, 'a switch never adds a second owner row');
      assert.equal(after.provider_session_id, ACP_ID, 'the owner tuple is unchanged');
      assert.equal(after.process_generation, 1);
      assert.equal(JSON.parse(after.resolved_json).value, 'deepseek-v4p1-pro');
      assert.equal(JSON.parse(after.selection_json).value, 'deepseek-v4p1-pro');
      assert.equal(JSON.parse(after.resolved_json).effort, 'high');
      assert.ok(after.revision > before.revision, `revision must move (${before.revision} -> ${after.revision})`);
    }, { dbModule });
  });

  test('a restore binds the row again for the same ACP session id', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-c'));
      const session = h.sessions.get('dsh-c');
      const before = ownerRow('dsh-c');

      // The restore record: the same ACP id is resumed, so the owner tuple survives the reboot.
      session._restoreTask = { type: 'dsh', args: [OWN_KEY_ALIAS], model_id: GOLDEN_MODEL, chat_session_id: ACP_ID, cwd: '/tmp/dsh-owner' };
      h.dshRuntime.result = { ok: true, acpSessionId: ACP_ID, configOptions: configOptionsFor('deepseek-v4p1-pro'), agentInfo: {} };
      assert.equal(await dshSession.restoreDshSession(session), true);

      const after = ownerRow('dsh-c');
      assert.equal(ownerRowCount('dsh-c'), 1, 'a restore re-binds the SAME row');
      assert.equal(after.provider_session_id, ACP_ID);
      assert.equal(after.process_generation, 2, 'the resumed child is a new process lifetime');
      assert.equal(JSON.parse(after.resolved_json).value, 'deepseek-v4p1-pro');
      assert.ok(after.revision > before.revision);
      assert.equal(session.model_id, 'deepseek-v4p1-pro');
    }, { dbModule });
  });

  test('a BOUND dsh owner projects its tuple and never owner_unavailable', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-e'));
      const session = h.sessions.get('dsh-e');

      const fields = h.deps.modelStateRuntime.publicFields(session);
      assert.deepEqual(fields.model_owner, {
        ctmSessionId: 'dsh-e', agentType: 'dsh', providerSessionId: ACP_ID, processGeneration: 1,
      });
      assert.notEqual(fields.model_observation_health.reason, 'owner_unavailable');
      assert.notEqual(fields.model_observation_health.reason, 'dsh_presession');
      assert.ok(HEALTH_REASONS.includes(fields.model_observation_health.reason));
      assert.equal(session.model_state.resolved.value, GOLDEN_MODEL);
    }, { dbModule });
  });

  test('a create whose configOptions carry no model still binds the owner (no fact, no invention)', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      h.dshRuntime.result = { ok: true, acpSessionId: ACP_ID, configOptions: [{ id: 'mode', currentValue: 'plan' }], agentInfo: {} };
      await dshSession.createDshSession(createState('dsh-null'));

      const row = ownerRow('dsh-null');
      assert.ok(row, 'the OWNER is bound even with nothing observed');
      assert.equal(row.agent_type, 'dsh');
      assert.equal(row.selection_json, null);
      assert.equal(row.resolved_json, null);
      assert.equal(row.revision, 0);
    }, { dbModule });
  });

  test('no generation, no runtime or no model-state seam: the create still succeeds, unbound', async () => {
    await tempDb.withClonedDb(async () => {
      // A harness whose durable reservation FAILS must not fail the create — the session simply stays
      // in the `dsh_presession` state instead of binding a made-up generation.
      const noGeneration = createHarness();
      noGeneration.deps.codingSessionGenerationRuntime = { allocateGeneration: async () => { throw new Error('reservation unavailable'); } };
      assert.equal(await dshSession.createDshSession(createState('dsh-nogen')), true);
      assert.equal(ownerRow('dsh-nogen'), undefined, 'no generation means no owner to bind');
      assert.equal(noGeneration.sessions.get('dsh-nogen')._modelProcessGeneration, undefined);

      // ...and neither may a missing runtime seam.
      const noRuntime = createHarness();
      delete noRuntime.deps.modelStateRuntime;
      assert.equal(await dshSession.createDshSession(createState('dsh-noruntime')), true);
      assert.equal(ownerRow('dsh-noruntime'), undefined);
      assert.equal(noRuntime.sessions.get('dsh-noruntime').model_id, GOLDEN_MODEL, 'the row still carries the plain model id');
    }, { dbModule });
  });
});

// ============================================================================================
// A SETTLED turn writes exactly ONE `completed-turn` observation (source `dsh:turn`)
// ============================================================================================

describe('a settled turn writes ONE dsh:turn completed-turn observation', () => {
  test('the completed-turn slot carries the turn model, its effort and source dsh:turn', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-turn'));
      const session = h.sessions.get('dsh-turn');
      const before = ownerRow('dsh-turn');
      assert.equal(before.completed_turn_json, null, 'no turn has settled yet');

      // Exactly what lib/acp/dsh-prompt-lane.js's settle path hands the observer on completion: the
      // session and the bridge's configOptions at that moment (a switch during the turn moved them).
      await dshSession.observeDshCompletedTurn(session, configOptionsFor('deepseek-v4p1-pro', 'high'));

      const after = ownerRow('dsh-turn');
      assert.equal(ownerRowCount('dsh-turn'), 1, 'a settled turn never adds a second owner row');
      assert.equal(after.provider_session_id, ACP_ID, 'the owner tuple is unchanged');
      assert.equal(after.process_generation, 1);
      // The store writes a completed-turn observation into its OWN slot (`completed_turn_json`); only an
      // admission-valid `completed-turn` fact can land there, so the slot + source ARE the proof.
      assert.notEqual(after.completed_turn_json, null, 'the turn wrote its completed-turn slot');
      const settled = JSON.parse(after.completed_turn_json);
      assert.equal(settled.source, 'dsh:turn');
      assert.equal(settled.selectionKind, 'concrete');
      assert.equal(settled.value, 'deepseek-v4p1-pro', 'the value is the model the turn actually ran on');
      assert.equal(settled.effort, 'high');
      assert.equal(settled.providerId, 'dsh');
      // The turn evidence moved only the turn slot: the selection/resolved facts are untouched.
      assert.equal(JSON.parse(after.selection_json).value, GOLDEN_MODEL);
      assert.equal(JSON.parse(after.resolved_json).value, GOLDEN_MODEL);
      assert.ok(after.revision > before.revision, `the completed-turn write moves the revision (${before.revision} -> ${after.revision})`);
    }, { dbModule });
  });

  test('a turn with no model evidence writes nothing and is never fatal', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-turn-empty'));
      const session = h.sessions.get('dsh-turn-empty');
      const before = ownerRow('dsh-turn-empty');
      // No bridge model option AND no session fallback: inventing a value would be worse than silence.
      session.model_id = null;
      h.dshRuntime.get = () => ({ pid: 777, configOptions: [{ id: 'mode', currentValue: 'plan' }] });

      assert.equal(await dshSession.observeDshCompletedTurn(session, [{ id: 'mode', currentValue: 'plan' }]), false);
      const after = ownerRow('dsh-turn-empty');
      assert.equal(after.completed_turn_json, null, 'nothing was invented for an evidence-less turn');
      assert.equal(after.revision, before.revision, 'no evidence means no write at all');
    }, { dbModule });
  });

  test('a throwing runtime is swallowed: the observer returns false, never throws', async () => {
    await tempDb.withClonedDb(async () => {
      const h = createHarness();
      await dshSession.createDshSession(createState('dsh-turn-throw'));
      const session = h.sessions.get('dsh-turn-throw');
      h.deps.modelStateRuntime.applyResult = async () => { throw new Error('store exploded'); };
      assert.equal(await dshSession.observeDshCompletedTurn(session, configOptionsFor(GOLDEN_MODEL)), false);
    }, { dbModule });
  });
});
