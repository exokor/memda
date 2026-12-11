'use strict';
// For the model-sync owner wire contract:
// The point is consumer-driven: the REAL producer (snapshot()) feeds the REAL consumer
// (resolveAgentModelsRead -> read-pool-model-collector) and the REAL applier, so the two sides can
// no longer be green against their own idea of the owner shape.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  OWNER_CORE_KEYS, OWNER_ROUTE_KEYS, OWNER_AGENT_TYPES, buildOwner, ownerRejection, validOwner,
} = require('../lib/coding-session-model-owner');
const { createCodingSessionModelRuntime, createDurableModelResultApplier } = require('../lib/coding-session-model-runtime');
const { resolveAgentModelsRead } = require('../lib/coding-agent-models-read-op');
const { collectNativeModelObservations } = require('../workers/read-pool-model-collector');
const { turnObservationFrom } = require('../lib/lead-model-observer');

const ROUTE_OWNERSHIP = Object.freeze({ profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64), routeId: 'route-x' });

let tmpDir;
let claudeHome;
let claudeConfig;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-contract-'));
  claudeHome = path.join(tmpDir, 'claude-home');
  claudeConfig = path.join(claudeHome, '.claude');
  fs.mkdirSync(path.join(claudeConfig, 'projects', 'repo'), { recursive: true });
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function claudeSession(id, extra = {}) {
  return { id, cmd: 'claude', _claudeSessionId: id, _modelProcessGeneration: 1, ...extra };
}

// Same fixture shape as tests-integration/opencode-session-model.test.js:194-204.
function writeClaudeTranscript(id, modelId) {
  const record = { type: 'attachment', timestamp: '2026-01-01T00:00:00Z', attachment: { type: 'model', identity: { modelId } } };
  const file = path.join(claudeConfig, 'projects', 'repo', `${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

function makeApplier() {
  const state = { applied: 0, diagnostics: [] };
  const apply = createDurableModelResultApplier({
    modelStateRuntime: { applyResult: async () => { state.applied += 1; return {}; } },
    isCurrent: () => true,
    isOwnerCurrent: () => true,
    refreshSignature: () => 'sig',
    reportDiagnostic: (...args) => state.diagnostics.push(args),
    cacheCompleted: () => {},
    persistTitleBatch: async () => ({}),
    normalizeTitle: (title) => title,
    broadcastSessionList: () => {},
  });
  return { apply, state };
}

describe('owner wire contract: real snapshot -> real read op -> real applier', () => {
  for (const [label, routeOwnership] of [['without route ownership', null], ['with route ownership', ROUTE_OWNERSHIP]]) {
    test(`a Claude session ${label} resolves a model and is applied with no mismatch diagnostic`, async () => {
      const id = `claude-owner-${routeOwnership ? 'routed' : 'plain'}`;
      const session = claudeSession(id, routeOwnership ? { _leadRouteTokenOwnership: { ...routeOwnership } } : {});
      const jsonlPath = writeClaudeTranscript(id, 'claude-opus-5');
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, dbModule: {}, broadcast: () => {} });

      const snap = runtime.snapshot(session, 'claude');
      assert.ok(snap, 'snapshot() built an owner');
      assert.deepEqual(snap, {
        ctmSessionId: id, agentType: 'claude', providerSessionId: id, processGeneration: 1,
        profileFingerprint: routeOwnership ? routeOwnership.profileFingerprint : null,
        factsRevision: routeOwnership ? routeOwnership.factsRevision : null,
        routeId: routeOwnership ? routeOwnership.routeId : null,
      });

      const result = resolveAgentModelsRead({ items: [{
        id, agentType: 'claude', owner: snap, claudeJsonlPath: jsonlPath,
        providerSessionId: snap.providerSessionId, processGeneration: snap.processGeneration,
        providerEnv: { HOME: claudeHome, CLAUDE_CONFIG_DIR: claudeConfig },
      }] })[0];

      assert.deepEqual(result.owner, snap, 'the worker echoes the 7-key owner, route keys included');
      assert.equal(result.reason, null, `unexpected reason ${JSON.stringify(result)}`);
      assert.equal(result.ownerRejection, undefined, 'no rejection is reported for a valid owner');
      assert.equal(result.observations.find((fact) => fact.kind === 'resolved')?.value, 'claude-opus-5');

      const { apply, state } = makeApplier();
      await apply([{ session, sessionKey: id, agentType: 'claude', ownerSnapshot: snap, result }], 7);
      assert.equal(state.applied, 1, 'the durable applier applied the worker result');
      assert.deepEqual(state.diagnostics.filter((args) => args[0] === 'resolver-owner-mismatch'), []);
    });
  }
});

describe('ownerRejection table', () => {
  const base = { ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'prov-1', processGeneration: 3 };
  const routed = { ...base, profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64), routeId: 'route-x' };

  const rejected = [
    ['null owner', null, 'claude', 'not_object'],
    ['array owner', [base], 'claude', 'not_object'],
    ['string owner', 'ctm-1', 'claude', 'not_object'],
    ['undeclared key', { ...base, extra: 1 }, 'claude', 'unknown_key:extra'],
    ['missing ctmSessionId', { agentType: base.agentType, providerSessionId: base.providerSessionId, processGeneration: base.processGeneration }, 'claude', 'missing_key:ctmSessionId'],
    ['missing agentType', { ctmSessionId: base.ctmSessionId, providerSessionId: base.providerSessionId, processGeneration: base.processGeneration }, 'claude', 'missing_key:agentType'],
    ['missing providerSessionId', { ctmSessionId: base.ctmSessionId, agentType: base.agentType, processGeneration: base.processGeneration }, 'claude', 'missing_key:providerSessionId'],
    ['missing processGeneration', { ctmSessionId: base.ctmSessionId, agentType: base.agentType, providerSessionId: base.providerSessionId }, 'claude', 'missing_key:processGeneration'],
    ['generation -1', { ...base, processGeneration: -1 }, 'claude', 'bad_value:processGeneration'],
    ['generation 1.5', { ...base, processGeneration: 1.5 }, 'claude', 'bad_value:processGeneration'],
    ['generation "1"', { ...base, processGeneration: '1' }, 'claude', 'bad_value:processGeneration'],
    ['whitespace-padded id', { ...base, ctmSessionId: ' ctm-1 ' }, 'claude', 'bad_value:ctmSessionId'],
    ['empty id', { ...base, ctmSessionId: '' }, 'claude', 'bad_value:ctmSessionId'],
    ['>256-byte id', { ...base, ctmSessionId: 'x'.repeat(257) }, 'claude', 'bad_value:ctmSessionId'],
    ['unknown agentType value', { ...base, agentType: 'nope' }, 'nope', 'bad_value:agentType'],
    ['route value is a number', { ...routed, routeId: 5 }, 'claude', 'bad_value:routeId'],
    ['route value is a padded string', { ...routed, factsRevision: ' b ' }, 'claude', 'bad_value:factsRevision'],
    ['agent mismatch', base, 'codex', 'agent_type_mismatch'],
  ];

  for (const [label, owner, expectedAgentType, reason] of rejected) {
    test(`rejects ${label} with ${reason}`, () => {
      assert.equal(ownerRejection(owner, expectedAgentType), reason);
      assert.equal(validOwner(owner, expectedAgentType), false);
    });
  }

  const accepted = [
    ['4 core keys', base],
    ['7 keys with null routes', { ...base, profileFingerprint: null, factsRevision: null, routeId: null }],
    ['7 keys with string routes', routed],
    ['256-byte id', { ...base, ctmSessionId: 'x'.repeat(256) }],
    ['64-byte route fingerprint', { ...base, profileFingerprint: 'a'.repeat(64) }],
  ];

  for (const [label, owner] of accepted) {
    test(`accepts ${label}`, () => {
      assert.equal(ownerRejection(owner, 'claude'), null);
      assert.equal(validOwner(owner, 'claude'), true);
    });
  }

  test('buildOwner returns null for invalid core fields and the canonical 7-key shape otherwise', () => {
    assert.equal(buildOwner({ ctmSessionId: '', agentType: 'claude', providerSessionId: 'p', processGeneration: 1 }), null);
    assert.equal(buildOwner({ ctmSessionId: 'c', agentType: 'claude', providerSessionId: '', processGeneration: 1 }), null);
    assert.equal(buildOwner({ ctmSessionId: 'c', agentType: 'claude', providerSessionId: 'p', processGeneration: null }), null);
    assert.equal(buildOwner({ ctmSessionId: 'c', agentType: 'bogus', providerSessionId: 'p', processGeneration: 1 }), null);
    assert.equal(buildOwner({}), null);

    const built = buildOwner({ ctmSessionId: 'c', agentType: 'claude', providerSessionId: 'p', processGeneration: 0,
      profileFingerprint: '  ', factsRevision: 7, routeId: 'route-x' });
    assert.deepEqual(Object.keys(built), [...OWNER_CORE_KEYS, ...OWNER_ROUTE_KEYS]);
    assert.deepEqual(built, { ctmSessionId: 'c', agentType: 'claude', providerSessionId: 'p', processGeneration: 0,
      profileFingerprint: null, factsRevision: null, routeId: 'route-x' });
    assert.equal(ownerRejection(built, 'claude'), null);
  });

  test('the declaration is frozen and single', () => {
    for (const list of [OWNER_CORE_KEYS, OWNER_ROUTE_KEYS, OWNER_AGENT_TYPES]) assert.ok(Object.isFrozen(list));
    assert.deepEqual([...OWNER_CORE_KEYS], ['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration']);
    assert.deepEqual([...OWNER_ROUTE_KEYS], ['profileFingerprint', 'factsRevision', 'routeId']);
    assert.deepEqual([...OWNER_AGENT_TYPES], ['claude', 'codex', 'gemini', 'opencode', 'dsh']);
  });
});

describe('an undeclared owner key names its rejection all the way to the diagnostic', () => {
  test('read op reports ownerRejection and the applier carries both strings', async () => {
    const id = 'ctm-undeclared';
    const owner = { ctmSessionId: id, agentType: 'claude', providerSessionId: id, processGeneration: 1, extra: 1 };
    const result = resolveAgentModelsRead({ items: [{ id, agentType: 'claude', owner, claudeJsonlPath: '/no-such-transcript.jsonl' }] })[0];
    assert.equal(result.owner, null);
    assert.equal(result.reason, 'invalid_or_unbound_owner');
    assert.equal(result.ownerRejection, 'unknown_key:extra');
    assert.deepEqual(result.observations, []);

    const { apply, state } = makeApplier();
    const session = { id };
    await apply([{ session, sessionKey: id, agentType: 'claude', ownerSnapshot: owner, result }], 11);
    assert.equal(state.applied, 0);
    const mismatch = state.diagnostics.filter((args) => args[0] === 'resolver-owner-mismatch');
    assert.equal(mismatch.length, 1);
    assert.deepEqual(mismatch[0][1], { message: 'invalid_or_unbound_owner unknown_key:extra' });
    assert.deepEqual(mismatch[0][2], 11);
    assert.deepEqual(mismatch[0][3], { id });
  });
});

/*
 * The PRODUCTION Claude path carries the refused-turn fact.
 *
 * Taught the two decoder halves (lib/coding-session-model-adapters.js) to recognize a refused
 * first turn -- an assistant row with `isApiErrorMessage:true`, `message.model:"<synthetic>"` and
 * `apiErrorStatus:400`. On a live CTM session the observations never come from the whole-tail decoder;
 * they come from the INCREMENTAL scanner (workers/read-pool-model-collector -> lib/coding-session-model-scan.js).
 * These tests drive the REAL collector (and the real observer) over a temp transcript, so a green
 * adapter unit test can no longer stand in for a scanner that silently drops the fact.
 */
const FIXTURE_GOOD_1 = Object.freeze({ isSidechain: false, type: 'assistant', uuid: 'fixture-good-1',
  timestamp: '2026-10-26T03:00:00.000Z',
  message: { model: 'claude-opus-5-5', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'ok' }] },
  sessionId: 'fixture-thread' });
const FIXTURE_TURN_ERR_1 = Object.freeze({ isSidechain: false, type: 'assistant', uuid: 'fixture-turn-err-1',
  timestamp: '2026-10-26T03:10:27.858Z',
  message: { model: '<synthetic>', role: 'assistant', type: 'message',
    content: [{ type: 'text', text: 'API Error: 400 The request is invalid for this model.' }] },
  requestId: 'req_ctm_fixture', error: 'unknown', isApiErrorMessage: true, apiErrorStatus: 400,
  sessionId: 'fixture-thread' });
const FIXTURE_GOOD_2 = Object.freeze({ isSidechain: false, type: 'assistant', uuid: 'fixture-good-2',
  timestamp: '2026-10-26T03:20:00.000Z',
  message: { model: 'claude-opus-5-5', role: 'assistant', type: 'message', content: [{ type: 'text', text: 'ok again' }] },
  sessionId: 'fixture-thread' });

describe('the production Claude scan carries the refused-turn fact', () => {
  const THREAD = 'fixture-thread';
  let home;
  let projects;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-contract-'));
    projects = path.join(home, '.claude', 'projects', 'repo');
    fs.mkdirSync(projects, { recursive: true });
  });

  after(() => { fs.rmSync(home, { recursive: true, force: true }); });

  function writeTranscript(rows) {
    const file = path.join(projects, `${THREAD}.jsonl`);
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    return file;
  }

  function appendRows(file, rows) { fs.appendFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`); }

  // The same producer-consumer shape the block above uses: a real owner, a real transcript path,
  // and the real read-pool collector.
  function claudeItem(file, extra = {}) {
    const owner = { ctmSessionId: THREAD, agentType: 'claude', providerSessionId: THREAD, processGeneration: 1 };
    return { id: THREAD, agentType: 'claude', owner, claudeJsonlPath: file,
      providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
      providerEnv: { HOME: home }, ...extra };
  }

  function collect(item) { return collectNativeModelObservations([item], { homeDir: home })[0]; }
  function of(result, kind) { return result.observations.filter((row) => row.kind === kind); }

  test('the real collector emits one failed-turn with the provider status and the row uuid', () => {
    const file = writeTranscript([FIXTURE_GOOD_1, FIXTURE_TURN_ERR_1]);
    const result = collect(claudeItem(file));

    assert.equal(result.reason, null, `unexpected reason ${JSON.stringify(result)}`);
    const found = of(result, 'failed-turn');
    assert.equal(found.length, 1, `expected exactly one failed-turn, got ${JSON.stringify(result.observations)}`);
    const obs = found[0];
    assert.equal(obs.apiErrorStatus, 400);
    assert.equal(obs.outcome, 'failed');
    assert.equal(obs.value, '', 'a refusal names no model -- value is empty by design');
    assert.equal(obs.source, 'transcript:turn');
    assert.equal(obs.sourceRevision, 'fixture-turn-err-1');
    assert.equal(obs.observedAtMs, Date.parse(FIXTURE_TURN_ERR_1.timestamp));
    assert.equal(obs.providerId, null);
    assert.equal(obs.selectionKind, null);
    assert.equal(obs.effort, null);
    assert.deepEqual(
      { ctmSessionId: obs.ctmSessionId, agentType: obs.agentType, providerSessionId: obs.providerSessionId, processGeneration: obs.processGeneration },
      { ctmSessionId: THREAD, agentType: 'claude', providerSessionId: THREAD, processGeneration: 1 },
      'every owner field the item declared rides on the observation');
    // The good turn is still reported, unchanged.
    const turns = of(result, 'completed-turn');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].sourceRevision, 'fixture-good-1');
  });

  test('a good turn NEWER than the refusal clears it', () => {
    const file = writeTranscript([FIXTURE_GOOD_1, FIXTURE_TURN_ERR_1, FIXTURE_GOOD_2]);
    const result = collect(claudeItem(file));

    assert.deepEqual(of(result, 'failed-turn'), [], 'the newer good turn is the answer');
    const turns = of(result, 'completed-turn');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].sourceRevision, 'fixture-good-2');
    assert.equal(turns[0].observedAtMs, Date.parse(FIXTURE_GOOD_2.timestamp));
  });

  test('incremental: the append tick emits the refusal once and no later tick synthesizes it', () => {
    const file = writeTranscript([FIXTURE_GOOD_1]);
    const first = collect(claudeItem(file));
    assert.ok(first.modelScanCheckpoint, 'the first tick hands a checkpoint forward');
    assert.deepEqual(of(first, 'failed-turn'), []);

    appendRows(file, [FIXTURE_TURN_ERR_1]);
    const second = collect(claudeItem(file, { modelScanCheckpoint: first.modelScanCheckpoint }));
    const found = of(second, 'failed-turn');
    assert.equal(found.length, 1, `expected the append tick to emit the refusal, got ${JSON.stringify(second.observations)}`);
    assert.equal(found[0].apiErrorStatus, 400);
    assert.equal(found[0].sourceRevision, 'fixture-turn-err-1');

    // Observations come from candidates found THIS TICK. A tick that read no new bytes
    // must not resynthesize the refusal out of the checkpoint it was handed.
    assert.ok(second.modelScanCheckpoint, 'the append tick hands a checkpoint forward too');
    const third = collect(claudeItem(file, { modelScanCheckpoint: second.modelScanCheckpoint }));
    assert.deepEqual(of(third, 'failed-turn'), [], 'no new bytes -> no new failure candidate');
  });

  test('the observer turns that collector result into a failed Claude turn observation', () => {
    const file = writeTranscript([FIXTURE_GOOD_1, FIXTURE_TURN_ERR_1]);
    const item = claudeItem(file);
    const result = collect(item);

    const obs = turnObservationFrom(item, result);
    assert.ok(obs, `the observer returns a turn observation for ${JSON.stringify(result.observations)}`);
    assert.equal(obs.outcome, 'failed');
    assert.equal(obs.apiErrorStatus, 400);
    assert.equal(obs.turnId, 'fixture-turn-err-1');
    assert.equal(obs.source, 'transcript:turn');
    assert.equal(obs.model, '', 'the refusal names no model');
    assert.equal(obs.processGeneration, 1);
    assert.equal(obs.providerThreadId, THREAD);
  });

  /*
   * The refused-turn observation is OBSERVER evidence, never model state.
   *
   * The scanner page carries `kind:'failed-turn'`, which `lib/coding-session-model-state.js:49` refuses
   * (`rejected:'invalid'` for an unknown kind), and the runtime's observation loop turns a refusal into
   * three effects (lib/coding-session-model-runtime.js:963 `diagnostic('invalid-observation')`,
   * :332 `transientFailure('invalid_observation')`, :976 `scanAborted = true` -> scan progress refused).
   * The guard the lead applied as the loop's first statement is what keeps a refusal page inert. This
   * test drives the REAL runtime apply path with a REAL collector page, over an owner store stood up
   * with the REAL reducer, so it measures the production behaviour rather than a mock's.
   */
  describe('a failed-turn page is not model state', () => {
    const Module = require('node:module');
    const acorn = require('acorn');
    const { manifestFor, repoRoot: logicalRepoRoot } = require('../../../tools/logical-source.js');
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const { reduceModelObservation, validateModelState } = require('../lib/coding-session-model-state');

    const RUNTIME_PATH = require.resolve('../lib/coding-session-model-runtime');
    const REPO_ROOT = logicalRepoRoot();
    const GUARD = "if (observation?.kind === 'failed-turn') continue;";
    // The exact exported binding the throwaway copy is compiled for (never a guessed part filename,
    // and never a mention of the name inside a comment or a decoy expression).
    const RUNTIME_BINDING = 'createCodingSessionModelRuntime';

    /*
     * The binding proof, as ONE bounded AST reading of the candidate owner's own bytes: exactly one
     * Program-level function declaration of the factory AND exactly one Program-level
     * `exports.<binding> = <that same identifier>`. A file whose only mention of the name sits in a
     * comment, one that declares the function but exports something else, and one that exports it
     * twice all fail here.
     */
    function declaresAndExports(source, label) {
      const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
      const declarations = ast.body.filter((node) => node.type === 'FunctionDeclaration'
        && node.id && node.id.name === RUNTIME_BINDING);
      assert.equal(declarations.length, 1,
        `${label}: expected exactly one Program-level function ${RUNTIME_BINDING}, found ${declarations.length}`);
      const assignments = ast.body.filter((node) => node.type === 'ExpressionStatement'
        && node.expression.type === 'AssignmentExpression'
        && node.expression.left.type === 'MemberExpression' && node.expression.left.computed === false
        && node.expression.left.object.type === 'Identifier' && node.expression.left.object.name === 'exports'
        && node.expression.left.property.type === 'Identifier' && node.expression.left.property.name === RUNTIME_BINDING);
      assert.equal(assignments.length, 1,
        `${label}: expected exactly one Program-level \`exports.${RUNTIME_BINDING} = ${RUNTIME_BINDING};\`, found ${assignments.length}`);
      assert.equal(assignments[0].expression.operator, '=');
      assert.equal(assignments[0].expression.right.type, 'Identifier');
      assert.equal(assignments[0].expression.right.name, RUNTIME_BINDING);
    }

    /*
     * The split turned lib/coding-session-model-runtime.js into a thin loader: the factory body --
     * and the loop guard this negative case removes -- now live in the physical file the split
     * manifest attributes `createCodingSessionModelRuntime` to. The attribution is validated here
     * exactly (the manifest's own entry, the name's unique membership in its file list, canonical
     * posix spelling, and containment under the entry's canonical family stem
     * `<entry>.js` -> `<entry>/`), then the file itself must PROVE the binding in its AST. That keeps
     * the red proof on the real owner: a rename, a traversal, an unowned/duplicate member or a
     * comment-only mention cannot pass.
     */
    function ownerFromManifest(repoRoot, entryPath, manifest) {
      const entryRelPath = path.relative(repoRoot, entryPath).split(path.sep).join('/');
      assert.ok(manifest, `no split manifest declares ${entryRelPath} — the split and this test must agree`);
      assert.equal(manifest.entry, entryRelPath, `${entryRelPath}: the manifest must declare itself as its entry`);
      assert.equal(path.resolve(repoRoot, manifest.entry), entryPath, `${entryRelPath}: the manifest entry is the file this describe requires`);
      const named = (manifest.names || {})[RUNTIME_BINDING];
      assert.equal(typeof named, 'string', `the manifest attributes ${RUNTIME_BINDING} to no file`);
      assert.equal(path.posix.isAbsolute(named), false, `${named} must be repository-relative`);
      assert.equal(path.posix.normalize(named), named, `${named} is not a canonical posix path`);
      assert.equal(named.includes('\\'), false, `${named} must not contain a backslash`);
      assert.equal(manifest.files.filter((file) => file === named).length, 1,
        `${named} must be declared exactly once by ${entryRelPath}'s manifest`);
      const familyStem = `${entryRelPath.endsWith('.js') ? entryRelPath.slice(0, -3) : entryRelPath}/`;
      assert.ok(named.startsWith(familyStem), `${named} is outside the ${familyStem} family`);
      assert.ok(named.slice(familyStem.length).split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
        `${named} is not a canonical family member path`);
      const ownerPath = path.resolve(repoRoot, named);
      declaresAndExports(fs.readFileSync(ownerPath, 'utf8'), named);
      return ownerPath;
    }

    function runtimeOwnerPath() {
      const entryRelPath = path.relative(REPO_ROOT, RUNTIME_PATH).split(path.sep).join('/');
      return ownerFromManifest(REPO_ROOT, RUNTIME_PATH, manifestFor(entryRelPath, { root: REPO_ROOT }));
    }

    function claudeSession() {
      return { id: THREAD, cmd: 'claude', _claudeSessionId: THREAD, _modelProcessGeneration: 1, model_state: null };
    }

    function emptyState() {
      return { ctmSessionId: THREAD, agentType: 'claude', providerSessionId: THREAD, processGeneration: 1,
        revision: 0, selection: null, resolved: null, lastCompletedTurn: null };
    }

    /*
     * The durable owner store as main runs it: bind answers the empty ledger, and every offered
     * observation goes through the REAL `reduceModelObservation`, so a kind it refuses is refused here
     * too -- exactly the path that used to record a per-tick diagnostic and refuse the scan checkpoint.
     */
    function makeStore() {
      const store = { state: null, persisted: [], ops: [] };
      store.requestOwner = async (op, payload) => {
        store.ops.push(op);
        if (op === 'bindCodingSessionModelState') {
          if (!store.state) store.state = emptyState();
          return { changed: false, revision: store.state.revision, state: store.state };
        }
        if (op === 'persistCodingSessionModelObservation') {
          const { expectedRevision, observation } = payload;
          if (expectedRevision !== store.state.revision) return { changed: false, reason: 'stale', revision: store.state.revision, state: store.state };
          const reduced = reduceModelObservation(store.state, observation);
          if (!reduced.changed) {
            return { changed: false, ...(reduced.rejected ? { reason: reduced.rejected } : {}), revision: store.state.revision, state: store.state };
          }
          store.state = reduced.state;
          store.persisted.push(observation);
          return { changed: true, revision: store.state.revision, state: store.state };
        }
        throw new Error(`unexpected owner op ${op}`);
      };
      return store;
    }

    function buildRuntime(requestOwner) {
      const session = claudeSession();
      const diagnostics = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session, requestOwner,
        reportDiagnostic: (entry) => diagnostics.push(entry), broadcast: () => {},
      });
      return { runtime, session, diagnostics };
    }

    function refusalPage() {
      const file = writeTranscript([FIXTURE_GOOD_1, FIXTURE_TURN_ERR_1]);
      const page = collect(claudeItem(file));
      // The page really is a scanner page carrying both facts -- otherwise this test proves nothing.
      assert.ok(page.modelScanCheckpoint, 'the collector page offers a checkpoint');
      assert.equal(page.modelScanInputRevision, null, 'a first tick starts from no acknowledged revision');
      assert.deepEqual(page.observations.map((o) => o.kind).sort(), ['completed-turn', 'failed-turn'],
        `expected a scanner page with both facts, got ${JSON.stringify(page.observations.map((o) => o.kind))}`);
      return page;
    }

    test('the runtime records no refusal, acknowledges the page and still persists the completed turn', async () => {
      const store = makeStore();
      const { runtime, session, diagnostics } = buildRuntime(store.requestOwner);
      const page = refusalPage();

      const outcome = await runtime.applyResult(session, page);

      // (1) no `invalid-observation` diagnostic (and no other diagnostic from the refusal).
      assert.deepEqual(diagnostics.map((d) => d?.reason).filter((reason) => reason === 'invalid-observation'), [],
        `the refused-turn observation reached the reducer: ${JSON.stringify(diagnostics)}`);
      assert.equal(outcome?.invalidObservation, false, 'the page is not classified as an invalid observation');
      assert.notEqual(outcome?.failure, 'invalid_observation', `unexpected failure ${JSON.stringify(outcome)}`);

      // (3) the page's checkpoint is acknowledged (this is what :976/scanOutcome controls).
      assert.notEqual(outcome?.scanProgressAccepted, false, `the page must not be refused: ${JSON.stringify(outcome)}`);
      assert.equal(outcome?.scanProgressAccepted, true, `scan progress must be accepted: ${JSON.stringify(outcome)}`);

      // (4) the completed turn is still durable state, and it is the ONLY fact persisted.
      assert.deepEqual(store.persisted.map((o) => o.kind), ['completed-turn'],
        'only the completed turn may become model state');
      assert.equal(store.state.lastCompletedTurn.value, 'claude-opus-5-5');
      assert.equal(store.state.lastCompletedTurn.sourceRevision, 'fixture-good-1');
      assert.equal(store.state.revision, 1);

      // (2) production's post-store collector handoff publishes health -- never `invalid_observation`.
      assert.equal(validateModelState(store.state), true);
      runtime.observeCollectorResult(session, page, outcome, { checkpointStored: true, currentness: () => true });
      const health = runtime.publicFields(session).model_observation_health;
      assert.ok(health, 'a health record is published for the owner');
      assert.notEqual(health.reason, 'invalid_observation', `published health ${JSON.stringify(health)}`);
      assert.equal(health.status === 'unavailable' && health.reason === 'invalid_observation', false,
        `published health ${JSON.stringify(health)}`);
    });

    /*
     * Red proof, in-process, with NO edit to the real module: the same source is recompiled with the
     * guard statement deleted and loaded under its own Module instance (the technique
     * tests-integration/row-serializer-perf-equivalence.test.js already uses). The `assert.notEqual`
     * makes a silently non-matching patch impossible.
     */
    test('removing the loop guard brings the refusal back (red proof)', async () => {
      const ownerPath = runtimeOwnerPath();
      const source = fs.readFileSync(ownerPath, 'utf8');
      assert.ok(source.includes(GUARD), `the guard must exist at ${ownerPath}; found no "${GUARD}"`);
      const guardSites = source.split(GUARD);
      assert.equal(guardSites.length, 2, `the guard is one statement in ${ownerPath}; found ${guardSites.length - 1}`);
      const patched = guardSites.join('');
      assert.notEqual(patched, source, 'the throwaway copy must actually drop the guard statement');
      assert.equal(patched.includes(GUARD), false);
      // Removing the one guard statement is the copy's ONLY difference from the owner's own bytes.
      assert.equal(`${guardSites[0]}${GUARD}${guardSites[1]}`, source, 'the copy reproduces the owner byte for byte apart from the guard');

      // The copy is a Module of the REAL owner file, under its real filename, so its own relative
      // requires (`../state`, `./01-safe-generation`) resolve exactly as production's do.
      const copy = new Module(ownerPath, null);
      copy.filename = ownerPath;
      copy.paths = Module._nodeModulePaths(path.dirname(ownerPath));
      copy._compile(patched, ownerPath);
      const brokenRuntime = copy.exports.createCodingSessionModelRuntime;
      assert.notEqual(brokenRuntime, createCodingSessionModelRuntime, 'the copy is a distinct implementation');

      const store = makeStore();
      const session = claudeSession();
      const diagnostics = [];
      const runtime = brokenRuntime({
        getSession: () => session, requestOwner: store.requestOwner,
        reportDiagnostic: (entry) => diagnostics.push(entry), broadcast: () => {},
      });

      const outcome = await runtime.applyResult(session, refusalPage());

      assert.equal(diagnostics.some((d) => d?.reason === 'invalid-observation'), true,
        `without the guard the refusal must be recorded: ${JSON.stringify(diagnostics)}`);
      assert.equal(outcome?.failure, 'invalid_observation', JSON.stringify(outcome));
      assert.equal(outcome?.invalidObservation, true);
      assert.notEqual(outcome?.scanProgressAccepted, true, 'a refused observation may not acknowledge the page');
      // The completed turn is still persisted -- the refusal poisons the page, it does not eat the fact.
      assert.deepEqual(store.persisted.map((o) => o.kind), ['completed-turn']);
    });
  });
});

/*
 * A LIVE OpenCode 1.x tab that has not received its first prompt genuinely has no canonical owner:
 * OpenCode creates its provider session (and therefore CTM's owner tuple) only on the first prompt.
 * That ONE case publishes its own health reason, worded "waiting for the first prompt"; every other
 * null-owner case — another agent, a parked/deferred OpenCode tab, an OpenCode tab with no process,
 * or a KNOWN owner with no health record — keeps `owner_unavailable`.
 */
describe('a live never-prompted OpenCode tab publishes its own health reason', () => {
  const { HEALTH_REASONS } = require('../lib/coding-session-model-public');
  const codingModelPresentation = require('../public/js/coding-session-model-presentation');

  // `publicFields` only asks WHETHER a running process is attached; the adapter's own shape is
  // irrelevant to the classification, so a minimal stand-in is the honest fixture.
  const RUNNING_PROCESS = { pid: 4242 };

  function opencodeSession(extra = {}) {
    return { id: 'oc-presession', cmd: 'opencode', _modelProcessGeneration: 1, ...extra };
  }

  function fieldsOf(session) {
    const runtime = createCodingSessionModelRuntime({ getSession: () => session, dbModule: {}, broadcast: () => {} });
    const fields = runtime.publicFields(session);
    assert.ok(fields, 'a native session always publishes an authority envelope');
    return fields;
  }

  function healthOf(session) { return fieldsOf(session).model_observation_health; }

  test('a live, unprompted OpenCode tab publishes reason opencode_presession', () => {
    assert.deepEqual(healthOf(opencodeSession({ ptyProcess: RUNNING_PROCESS })), {
      status: 'unavailable', reason: 'opencode_presession', owner: null, lastSuccessRevision: null,
    });
  });

  test('the server allowlist carries it and the shared presenter words it', () => {
    assert.ok(HEALTH_REASONS.includes('opencode_presession'), 'the server allowlist carries the reason');

    const session = opencodeSession({ ptyProcess: RUNNING_PROCESS });
    const fields = fieldsOf(session);
    // The client is driven with the SERVER's OWN published fields. An unknown reason is rejected by the
    // client normalizer as `invalid_observation`, so the reason surviving this path proves BOTH
    // allowlists carry it -- and then proves the rendered words.
    const presentation = codingModelPresentation.presentLeadModel({}, null, null, { ...fields, id: session.id });
    assert.equal(presentation.healthReason, 'opencode_presession', JSON.stringify(presentation));
    const notes = codingModelPresentation.authorityDetailNotes(presentation);
    assert.equal(notes[0], 'Health: unavailable · waiting for the first prompt');
    assert.ok(notes[0].endsWith('· waiting for the first prompt'), notes[0]);
  });

  test('the presession tab shows its LAUNCH model as selected, verifying on the first prompt', () => {
    const session = opencodeSession({ ptyProcess: RUNNING_PROCESS });
    const subject = { ...fieldsOf(session), id: session.id };
    const presentation = codingModelPresentation.presentLeadModel({}, null, 'example-vendor/example-model', subject);
    assert.equal(presentation.state, 'selected-awaiting-turn');
    assert.equal(presentation.modelId, 'example-vendor/example-model');
    assert.equal(presentation.source, 'ctm:launch');
    assert.equal(presentation.healthReason, 'opencode_presession', 'the health note still says why it is unconfirmed');
    // No launch model, or a plain owner_unavailable tab, stays the honest unknown.
    assert.equal(codingModelPresentation.presentLeadModel({}, null, null, subject).state, 'unknown');
    const claude = { id: 'c-1', cmd: 'claude', ptyProcess: RUNNING_PROCESS };
    assert.equal(codingModelPresentation.presentLeadModel({}, null, 'opus', { ...fieldsOf(claude), id: 'c-1' }).state, 'unknown');
  });

  test('every other null-owner case still reads owner_unavailable', () => {
    const cases = {
      'a live Claude tab': { id: 'c-1', cmd: 'claude', ptyProcess: RUNNING_PROCESS },
      'a live Codex tab': { id: 'x-1', cmd: 'codex', ptyProcess: RUNNING_PROCESS },
      'a live Gemini tab': { id: 'g-1', cmd: 'gemini', ptyProcess: RUNNING_PROCESS },
      'a parked/deferred OpenCode tab': opencodeSession({ ptyProcess: RUNNING_PROCESS, _restoreDeferred: true }),
      'an OpenCode tab with no process': opencodeSession(),
    };
    for (const [label, session] of Object.entries(cases)) {
      assert.deepEqual(healthOf(session), {
        status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null,
      }, `${label} must keep owner_unavailable`);
    }
  });

  test('a KNOWN owner with no health record is unchanged', () => {
    const health = healthOf(opencodeSession({ sessionToken: 'ses_1', ptyProcess: RUNNING_PROCESS }));
    assert.equal(health.status, 'unavailable');
    assert.equal(health.reason, 'owner_unavailable');
    assert.deepEqual(health.owner, {
      ctmSessionId: 'oc-presession', agentType: 'opencode', providerSessionId: 'ses_1', processGeneration: 1,
    }, 'the known owner rides the published health');
  });
});

describe('the owner key list is declared once', () => {
  function listJsFiles(root) {
    const out = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') out.push(...listJsFiles(full)); }
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  }

  test('no file under lib/ or workers/ spells the sorted 4-key owner string', () => {
    const literal = ['agentType', 'ctmSessionId', 'processGeneration', 'providerSessionId'].join(',');
    const roots = [path.join(__dirname, '..', 'lib'), path.join(__dirname, '..', 'workers')];
    const offenders = [];
    for (const root of roots) {
      for (const file of listJsFiles(root)) {
        if (fs.readFileSync(file, 'utf8').includes(literal)) offenders.push(path.relative(path.join(__dirname, '..'), file));
      }
    }
    assert.deepEqual(offenders, []);
  });
});

// ---------------------------------------------------------------------------
// Two conventions that must not drift quietly:
//   * the request-zone opt-out allow-list — a test file that boots a fixture server with the
//     assertion switched off must be listed in tests/helpers/server-fixture.js, so an opt-out
//     is always a reviewed edit rather than a local escape hatch;
//   * the shape and time-boxing of tests/request-zone-baseline.json — exactly 8 keys per row, and
//     an expired row fails (the same rule tests/quarantine.json uses).
// Folded into THIS file, not a new tests/*.test.js one: the tests-tier file-count lint sits at
// exactly its ceiling (2488/2488, lint/test-file-count-baseline.json), and this file already hosts
// a repo-source convention scan.
// ---------------------------------------------------------------------------

const {
  REQUEST_GUARD_ASSERT_OPT_OUT, loadRequestZoneBaseline, normalizeGuardTuple, guardTupleKey,
  resolveRequestGuardAssertMode,
} = require('./helpers/server-fixture');
const { validateRows, emitRows } = require('./helpers/request-zone-baseline-prune');
const {
  createGuardedTestDb, PINNED_ENV_KEYS, CENSUS_MODULE_PATH,
} = require('./helpers/guarded-db');

const REQUEST_ZONE_PROJECT_ROOT = path.join(__dirname, '..');
// Assembled from parts so THIS file is never its own hit when the real tree is scanned.
const OPT_OUT_NEEDLE = new RegExp(['requestGuardAssert', '\\s*:\\s*', 'false'].join(''));

function listRequestZoneTestFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...listRequestZoneTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

function scanRequestGuardOptOut(root, optOut = REQUEST_GUARD_ASSERT_OPT_OUT) {
  const allowed = new Set(optOut);
  const offences = [];
  for (const dir of ['tests', 'tests-integration', 'tests-e2e', 'tests-slow']) {
    for (const file of listRequestZoneTestFiles(path.join(root, dir))) {
      const relative = path.relative(root, file);
      if (!OPT_OUT_NEEDLE.test(fs.readFileSync(file, 'utf8'))) continue;
      if (!allowed.has(relative)) offences.push(relative);
    }
  }
  return offences.sort();
}

describe('the request-zone opt-out is allow-listed, never ad hoc', () => {
  test('no test file opts out of the request-zone assertion unless it is listed', () => {
    assert.deepEqual(scanRequestGuardOptOut(REQUEST_ZONE_PROJECT_ROOT), [],
      'a file that opts out of the request-zone assertion must be added to REQUEST_GUARD_ASSERT_OPT_OUT in tests/helpers/server-fixture.js');
  });

  test('a planted unlisted opt-out is reported (RED), and clears once removed (GREEN)', () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-request-zone-optout-'));
    try {
      fs.mkdirSync(path.join(tree, 'tests'), { recursive: true });
      // RED: an unlisted file carrying the literal is reported.
      fs.writeFileSync(path.join(tree, 'tests', 'planted.test.js'), `startServer({ ${'requestGuardAssert'}: false });\n`);
      assert.deepEqual(scanRequestGuardOptOut(tree), ['tests/planted.test.js']);
      // Listing the file is the only way to silence it.
      assert.deepEqual(scanRequestGuardOptOut(tree, ['tests/planted.test.js']), []);
      // GREEN: remove the planted file and the tree is clean again.
      fs.rmSync(path.join(tree, 'tests', 'planted.test.js'));
      assert.deepEqual(scanRequestGuardOptOut(tree), []);
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });
});

describe('the request-zone baseline is schema-valid and time-boxed', () => {
  function goodRow(extra = {}) {
    return {
      method: 'GET',
      pathname: '/api/example',
      op: 'get',
      sql: 'SELECT 1',
      owner: 'wp-3',
      evidence: 'fixture',
      created: '2026-01-01',
      expires: '2026-12-31',
      ...extra,
    };
  }

  test('the committed baseline validates and holds no expired row', () => {
    const rows = loadRequestZoneBaseline(path.join(REQUEST_ZONE_PROJECT_ROOT, 'tests', 'request-zone-baseline.json'));
    const { expired } = validateRows(rows);
    assert.deepEqual(expired.map((row) => row.expires), [],
      'an expired baseline row stops covering and must be removed or renewed');
  });

  test('a missing / unparseable / non-array baseline FAILS LOUD, and [] is valid', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-request-zone-baseline-'));
    try {
      assert.throws(() => loadRequestZoneBaseline(path.join(dir, 'absent.json')), /missing/);
      const broken = path.join(dir, 'broken.json');
      fs.writeFileSync(broken, '{not json');
      assert.throws(() => loadRequestZoneBaseline(broken), /not valid JSON/);
      const object = path.join(dir, 'object.json');
      fs.writeFileSync(object, '{"rows":[]}');
      assert.throws(() => loadRequestZoneBaseline(object), /must be a JSON array/);
      assert.deepEqual(loadRequestZoneBaseline([]), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('exactly 8 keys, non-empty strings, YYYY-MM-DD dates; expiry is UTC-inclusive', () => {
    // `validateRows` defaults `now` to the wall clock; `goodRow()`'s expires is a literal, so pin the
    // clock (the same instant the expiry cases below use) rather than let the calendar age the row out.
    const now = new Date('2026-06-15T12:00:00Z');
    assert.deepEqual(validateRows([goodRow()], { now }).expired, []);
    assert.throws(() => validateRows([goodRow({ extra: 'x' })]), /exactly these keys/);
    assert.throws(() => validateRows([goodRow({ owner: '' })]), /non-empty string/);
    assert.throws(() => validateRows([goodRow({ expires: '2026/12/31' })]), /YYYY-MM-DD/);
    assert.throws(() => validateRows([goodRow({ created: '2026-13-99' })]), /not a real date/);
    // Inclusive: the expires DAY itself is still covered; the next UTC day is expired.
    assert.deepEqual(validateRows([goodRow({ expires: '2026-06-15' })], { now }).expired, []);
    assert.equal(validateRows([goodRow({ expires: '2026-06-14' })], { now }).expired.length, 1);
  });
});

// ---------------------------------------------------------------------------
// The opaque-id rule itself. `tests-e2e/session-groups-flow.test.js` mints a fresh session-group id
// per run (`POST /api/session-groups/grp_<16hex>/members`), so a `\b`-anchored hex rule left the
// pathname unnormalized: every run produced a different guard-tuple key, and no fixed baseline row
// could ever name it -- the file would red at teardown on every run whatever the baseline held.
// `_` (and `-`) is a separator, not a word character, so the hex rule anchors on `[0-9a-z]`.
// ---------------------------------------------------------------------------
describe('opaque-id normalization: run-generated ids collapse, stable routes do not', () => {
  test('a `grp_<16hex>` pathname segment normalizes to `grp_:id`', () => {
    const normalized = normalizeGuardTuple({
      method: 'POST',
      pathname: '/api/session-groups/grp_d29586b09e77ffe0/members',
      op: 'get',
      sql: 'SELECT value FROM settings WHERE key = ?',
    });
    assert.equal(normalized.pathname, '/api/session-groups/grp_:id/members');
  });

  test('two different run-generated group ids produce the SAME guardTupleKey', () => {
    const a = {
      method: 'POST',
      pathname: '/api/session-groups/grp_d29586b09e77ffe0/members',
      op: 'get',
      sql: 'SELECT value FROM settings WHERE key = ?',
    };
    const b = {
      method: 'POST',
      pathname: '/api/session-groups/grp_b237a76406021e23/members',
      op: 'get',
      sql: 'SELECT value FROM settings WHERE key = ?',
    };
    assert.notEqual(a.pathname, b.pathname, 'the two raw ids must really differ for this to be a test');
    assert.equal(guardTupleKey(a), guardTupleKey(b));
  });

  test('a stable route with no run-varying segment is left exactly as it is', () => {
    const normalized = normalizeGuardTuple({
      method: 'GET',
      pathname: '/api/phone/admin-health',
      op: 'all',
      sql: 'SELECT * FROM ctm_push_subs ORDER BY created_at DESC',
    });
    assert.equal(normalized.pathname, '/api/phone/admin-health');
    assert.equal(normalized.sql, 'SELECT * FROM ctm_push_subs ORDER BY created_at DESC');
  });

  test('a `-`-separated opaque id collapses too, but a hex run inside a longer token does not', () => {
    assert.equal(
      normalizeGuardTuple({ pathname: '/api/things/thing-0a1b2c3d4e5f6789/detail' }).pathname,
      '/api/things/thing-:id/detail',
    );
    // NOT carved out of the middle of an alphanumeric token: `x` is in `[0-9a-z]`, so the lookbehind
    // refuses to start a hex run there. (`0a1b2c3d4e5f6789` alone is exactly 16, but every start
    // after the `x` is shorter than 16, so the HEX rule never fires here.) The hex run is all
    // LETTERS on purpose: the pre-existing `\d{4,}` digit-run rule would otherwise rewrite the
    // trailing digits and this case would be pinning that rule instead of the hex rule.
    assert.equal(
      normalizeGuardTuple({ pathname: '/api/things/xabcdefabcdefabcd' }).pathname,
      '/api/things/xabcdefabcdefabcd',
    );
  });
});

// ---------------------------------------------------------------------------
// The guarded in-process DB helper (tests/helpers/guarded-db.js), the committed baseline GENERATOR
// (tests/helpers/request-zone-baseline-prune.js `--emit`) and the env knob. Folded here, not
// into a new tests/*.test.js file: the tests-tier file-count lint sits at exactly its ceiling.
// ---------------------------------------------------------------------------
describe('the guarded in-process DB helper', () => {
  const SETTINGS_SQL = 'SELECT value FROM settings WHERE key = ?';

  function snapshotEnv() {
    const saved = {};
    for (const key of PINNED_ENV_KEYS) saved[key] = process.env[key];
    return saved;
  }

  function assertEnvRestored(saved) {
    for (const key of PINNED_ENV_KEYS) {
      assert.equal(process.env[key], saved[key], `env ${key} must be restored to its prior value`);
    }
  }

  test('mode "off" is refused with a clear message', () => {
    assert.throws(() => createGuardedTestDb({ mode: 'off' }), /mode "off" is not supported/);
  });

  test('throw mode: a guarded read throws CTM_MAIN_DB_REQUEST_FORBIDDEN and records exactly one tuple', async () => {
    const before = snapshotEnv();
    const priorCache = require.cache[CENSUS_MODULE_PATH];
    const handle = createGuardedTestDb({ mode: 'throw' });
    assert.deepEqual(handle.tuples(), [], 'the creation probe is cleared before a consumer reads tuples()');
    try {
      let threw = null;
      try {
        handle.inRequestZone(() => handle.dbModule.getSetting('x'));
      } catch (error) {
        threw = error;
      }
      assert.ok(threw, 'a guarded read must throw in throw mode');
      assert.equal(threw.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN', threw && threw.message);
      const tuples = handle.tuples();
      assert.equal(tuples.length, 1, JSON.stringify(tuples));
      assert.deepEqual(
        { method: tuples[0].method, pathname: tuples[0].pathname, op: tuples[0].op, sql: tuples[0].sql },
        { method: 'TEST', pathname: '/test', op: 'get', sql: SETTINGS_SQL },
      );
    } finally {
      await handle.close();
    }
    assertEnvRestored(before);
    assert.equal(require.cache[CENSUS_MODULE_PATH], priorCache, 'close() restores the require-cache entry');
    assert.equal(fs.existsSync(handle.tempDir), false, 'close() removes the temp dir');
  });

  test('observe mode: the same read is recorded without throwing; outside the zone nothing is recorded', async () => {
    const handle = createGuardedTestDb({ mode: 'observe' });
    try {
      assert.deepEqual(handle.tuples(), []);
      // Outside the zone: the read runs, is not a violation, and records nothing.
      assert.equal(handle.dbModule.getSetting('x'), undefined);
      assert.deepEqual(handle.tuples(), [], 'a read outside inRequestZone() is not recorded');
      // Inside the zone: no throw, exactly one tuple.
      handle.inRequestZone(() => handle.dbModule.getSetting('x'));
      const tuples = handle.tuples();
      assert.equal(tuples.length, 1, JSON.stringify(tuples));
      assert.equal(tuples[0].op, 'get');
      assert.equal(tuples[0].sql, SETTINGS_SQL);
    } finally {
      await handle.close();
    }
  });

  test('close() restores every pinned env key -- including one that was unset -- and the require cache', async () => {
    const unsetKey = 'CTM_MAIN_DB_REQUEST_MODE';
    const original = process.env[unsetKey];
    delete process.env[unsetKey];
    try {
      const before = snapshotEnv();
      assert.equal(before[unsetKey], undefined, 'this case needs the key unset going in');
      // Load the census FIRST, so a prior instance is cached. Without this the cache is empty going in,
      // and the old "just delete the entry" close() would pass this case too (the restore path is the point).
      require('../lib/main-db-census');
      const priorCache = require.cache[CENSUS_MODULE_PATH];
      assert.ok(priorCache, 'this case needs a prior census instance in require.cache');
      const handle = createGuardedTestDb({ mode: 'observe' });
      assert.notStrictEqual(require.cache[CENSUS_MODULE_PATH], priorCache, 'the helper loads its own fresh census instance');
      await handle.close();
      assertEnvRestored(before);
      assert.equal(process.env[unsetKey], undefined, 'a key that was unset must be deleted again, not set to "undefined"');
      assert.strictEqual(require.cache[CENSUS_MODULE_PATH], priorCache, 'close() puts the PRIOR census instance back');
    } finally {
      if (original === undefined) delete process.env[unsetKey];
      else process.env[unsetKey] = original;
    }
  });

  test('close() flushes the census persist timer BEFORE it removes the temp dir', async () => {
    const handle = createGuardedTestDb({ mode: 'observe' });
    // While the handle is live, require.cache holds the helper's own fresh census instance, and the helper
    // calls `census.flushRequestGuardPersistence()` through that same exports object. Spy on it to prove
    // the ORDER causally, with no sleep: the pending persist timer (which would mkdir the captured path
    // back into existence) is cancelled while the dir still exists, and only then is the dir removed.
    const censusExports = require.cache[CENSUS_MODULE_PATH].exports;
    const realFlush = censusExports.flushRequestGuardPersistence;
    const flushCalls = [];
    censusExports.flushRequestGuardPersistence = function spyFlush(...args) {
      flushCalls.push({ dirExisted: fs.existsSync(handle.tempDir) });
      return realFlush.apply(this, args);
    };
    try {
      handle.inRequestZone(() => handle.dbModule.getSetting('x')); // arms the census persist timer
      const dir = handle.tempDir;
      assert.equal(fs.existsSync(dir), true, 'the temp dir exists while the handle is live');
      await handle.close();
      assert.equal(flushCalls.length, 1, 'close() flushes the census persistence exactly once');
      assert.equal(flushCalls[0].dirExisted, true, 'the flush runs BEFORE the temp dir is removed');
      assert.equal(fs.existsSync(dir), false, 'close() removes the temp dir after the flush settles');
    } finally {
      censusExports.flushRequestGuardPersistence = realFlush;
    }
  });
});

describe('the committed baseline generator (--emit)', () => {
  test('two grp_<hex> tuples emit exactly one row, normalized to grp_:id', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-emit-'));
    const file = path.join(dir, 'collect.jsonl');
    const tupleLine = (record) => JSON.stringify({ kind: 'tuple', ...record });
    fs.writeFileSync(file, [
      tupleLine({ file: 'tests/two.test.js', method: 'POST', pathname: '/api/session-groups/grp_b237a76406021e23/members', op: 'get', sql: 'SELECT value FROM settings WHERE key = ?' }),
      tupleLine({ file: 'tests/one.test.js', method: 'POST', pathname: '/api/session-groups/grp_d29586b09e77ffe0/members', op: 'get', sql: 'SELECT value FROM settings WHERE key = ?' }),
      // Not a tuple record: ignored.
      JSON.stringify({ kind: 'child', file: 'tests/one.test.js', enabled: true }),
    ].join('\n') + '\n');
    try {
      const emitNow = new Date('2026-11-25T12:00:00Z');
      const rows = emitRows(file, { now: emitNow });
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.deepEqual(Object.keys(rows[0]).sort(),
        ['created', 'evidence', 'expires', 'method', 'op', 'owner', 'pathname', 'sql']);
      assert.equal(rows[0].pathname, '/api/session-groups/grp_:id/members');
      assert.equal(rows[0].owner, 'wp-3');
      assert.equal(rows[0].created, '2026-11-25');
      assert.equal(rows[0].expires, '2027-02-23', 'expires is created + 90 days');
      assert.equal(rows[0].evidence, 'collect 2026-11-25 (tests/one.test.js, tests/two.test.js)');
      assert.deepEqual(validateRows(rows, { now: emitNow }).expired, [], 'an emitted row is schema-valid and unexpired');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the request-zone assertion env knob is never silent', () => {
  test('collect without an output file resolves an error; with one it is clean', () => {
    const bare = resolveRequestGuardAssertMode({ env: { CTM_TEST_REQUEST_GUARD_ASSERT: 'collect' } });
    assert.equal(bare.mode, 'collect');
    assert.match(bare.error, /CTM_TEST_REQUEST_GUARD_BASELINE_OUT/);

    const withOut = resolveRequestGuardAssertMode({
      env: { CTM_TEST_REQUEST_GUARD_ASSERT: 'collect', CTM_TEST_REQUEST_GUARD_BASELINE_OUT: '/tmp/x.jsonl' },
    });
    assert.equal(withOut.error, null);
    assert.equal(withOut.outFile, '/tmp/x.jsonl');
  });

  test('the resolver names the source of a non-assert mode', () => {
    assert.deepEqual(
      { mode: resolveRequestGuardAssertMode({ env: {} }).mode, source: resolveRequestGuardAssertMode({ env: {} }).source },
      { mode: 'assert', source: null },
    );
    assert.equal(
      resolveRequestGuardAssertMode({ env: { CTM_TEST_REQUEST_GUARD_ASSERT: 'off' } }).source,
      'CTM_TEST_REQUEST_GUARD_ASSERT=off',
    );
    assert.equal(
      resolveRequestGuardAssertMode({ env: { CTM_TEST_REQUEST_GUARD_ASSERT: '0' } }).mode, 'off',
    );
    // Assembled from parts so THIS assertion is never the opt-out scanner's own hit.
    assert.equal(
      resolveRequestGuardAssertMode({ env: {}, explicit: false }).source,
      ['requestGuardAssert', ': false'].join(''),
    );
  });
});

