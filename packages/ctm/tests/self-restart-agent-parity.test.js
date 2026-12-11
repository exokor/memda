'use strict';

// THE PICK PARITY, REWRITTEN — plus the CONTRAST that keeps the old fixture alive.
//
// The debugger session is opened INSIDE lib/queue-session-policy.js `runAutomaticRoot`, so it IS an
// automatic queue root — and the automatic-root rule governs it exactly as it governs the fleet
// resolver: its model is the QUEUE POLICY FOR ITS AGENT, never the owner's stored delegate pick.
//
// The OLD check ("the pick equals memda_delegate_implementation's resolution") is WRONG BY DESIGN and
// is gone. A stored `default:claude` routed pick resolves to a route an automatic queue root REFUSES
// outright (lib/queue-session-policy.js:204 `queue_model_unproven`), which is how the old pick failed
// on a live dev instance — the session create rolled back and the route closed.
//
// This file now folds the SAME agent through BOTH resolvers and requires ONE answer:
//
//   fleet    lib/fleet-resolver-effects.js    `resolvePick({agent:'claude'})`   (the reference)
//   self     lib/self-restart-agent-effects.js `resolvePick()`                   (the debugger)
//
// and it compares `{model, source, argv}`: model === lib/queue-session-policy.js `nativeModel('claude')`
// (the ONE module that owns the policy models — asserted against, never re-spelled here), source
// `queue_policy`, argv `['--model', <model>]`. No model id literal is written in this file.
//
// The old stored-pref FIXTURE is not deleted — it becomes the CONTRAST: a stored routed pick
// and an empty store still resolve through Memda's REAL delegate fold, and the debugger must launch
// the policy model instead of either. That coverage is why the two Memda specifiers below are still
// reached (dynamically) from here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The two Memda modules are reached through the TREE'S OWN resolver, never a spelled directory:
// the tools -> memda-oss export moves `packages/agent/` to `packages/agent/`, so a literal specifier would go
// stale there (tools/layout-literal-lint.js fails a test file that spells this repository's layout, and
// `require('../../agent...')` is exactly such a literal). `packages/shared/repo-root.js` `resolveAgentDir`
// probes `<root>/memda` then `<root>/packages/agent` and returns the ABSOLUTE directory that carries
// the manifest, so the two specifiers are computed -- declared in `tests/dynamic-requires.json`
// (kind `resolves`) for tools/dynamic-require-lint.js.
//
// The root is handed in as `path.join(__dirname, '..', '..')` rather than read from a REPO_ROOT
// constant, and it is the join's OWN base rather than a variable the export cannot re-derive: in tools
// that walk is the repository root, and in memda-oss the CTM package sits one level deeper, so the
// export rewrites the walk to `'..', '..', '..'` and it is the root again. Joining AGENT_DIR onto any
// shorter base would resolve `packages/packages/agent` in memda-oss (the export left the mixed
// `path.join(__dirname, '..', '..', AGENT_DIR, ...)` alone, so its two-level base met a repo-root-
// relative `packages/agent`).
const { resolveAgentDir } = require('@memda/shared/repo-root');
const AGENT_DIR = resolveAgentDir(__dirname, { root: path.join(__dirname, '..', '..', '..') });
const { resolveDelegateArgs } = require(path.join(AGENT_DIR, 'llm', 'worker-delegate-args'));
const { VENDOR_DEFAULT } = require(path.join(AGENT_DIR, 'llm', 'delegate-vendor-default'));

const { createResolverEffects } = require('../lib/fleet-resolver-effects');
const { createSelfRestartAgentEffects, debuggerNames, AGENT } = require('../lib/self-restart-agent-effects');
// The ONE owner of the policy model literals: read it, never re-type it.
const { nativeModel } = require('../lib/queue-session-policy');

/** The reference: the fleet resolver's queue-policy resolution, with no server deps at all. */
async function fleetPick(agent) {
  return createResolverEffects({}).resolvePick({ agent });
}

/** A debugger brief that is a safe positional operand (`lib/agent-capabilities.js launchPromptArgv`). */
const BRIEF = 'You are the CTM self-restart debugger. Investigate the incident.\n';

// --- resolvePick is the queue policy model, and nothing else --------------------------------------

test('the debugger pick equals the fleet resolver pick — model, source, argv', async () => {
  const policyModel = nativeModel(AGENT);
  const self = await createSelfRestartAgentEffects({}).resolvePick();
  const fleet = await fleetPick(AGENT);

  assert.equal(self.agent, AGENT);
  assert.equal(self.lane, 'native');
  assert.equal(self.routeId, '', 'an automatic root carries no route');
  assert.equal(self.model, policyModel, 'the model is the queue policy model lib/queue-session-policy.js owns');
  assert.equal(self.source, 'queue_policy', 'the source names the queue policy');
  assert.deepStrictEqual(self.argv, ['--model', policyModel]);

  assert.deepStrictEqual(
    { model: self.model, source: self.source, argv: self.argv },
    { model: fleet.model, source: fleet.source, argv: fleet.argv },
    'the debugger resolves EXACTLY like the fleet resolver',
  );
});

test('the debugger never reads the delegate pick — the resolver is not even reachable', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'self-restart-agent-effects.js'), 'utf8');
  assert.ok(!/require\(\s*['"][^'"]*subagent-pick['"]\s*\)/.test(source),
    'the debugger effects never require the delegate-pick resolver (lib/session-create/subagent-pick.js)');
  assert.ok(!/require\(\s*['"][^'"]*delegate-vendor-default['"]\s*\)/.test(source),
    'the debugger effects hold no vendor-default literal');

  // A seam that would throw if the resolution reached a Memda/mirror read: the policy resolution
  // never touches one, so it answers without a server, a mirror or a Memda call.
  const effects = createSelfRestartAgentEffects({
    mirror: { read: () => { throw new Error('the delegate mirror must never be read'); } },
    memdaClient: { requestJson: async () => { throw new Error('Memda must never be read'); } },
  });
  const pick = await effects.resolvePick();
  assert.equal(pick.source, 'queue_policy');
  assert.equal(pick.model, nativeModel(AGENT));
});

// --- CONTRAST: the old stored-pref fixture still folds through Memda, and is IGNORED -------------

/** The stored rungs the fixture feeds Memda's REAL fold (the old parity cases). */
const ROUTED_PREF = { lane: 'routed', model: 'm-x', route_id: 'r-y' };

/**
 * The listing Memda validates a ROUTED pick against: one route that serves claude and carries the
 * pref's own model, so the exact-id pass-through is what answers (no resolver, no health gate).
 */
const LISTING = Object.freeze({
  default: { route: 'r-y', model: 'm-x', agents: ['claude'] },
  routes: [{ route: 'r-y', model: 'm-x', models: ['m-x'], agents: ['claude'] }],
});

/** The stored rows as `readLeadDelegatePrefs` hands them to resolveDelegateArgs. */
function prefsOf(pref) {
  return { session: null, default: pref, agent: 'claude' };
}

test('a stored routed delegate pick is NOT what the debugger launches', async () => {
  // Memda's real delegate fold still answers the stored routed pick — that answer is unchanged.
  const memda = resolveDelegateArgs({ agent: 'claude' }, LISTING, [], null, prefsOf(ROUTED_PREF));
  assert.equal(memda.ok, true);
  assert.equal(memda.lane, 'routed');
  assert.equal(memda.route, 'r-y');
  assert.equal(memda.model, 'm-x');

  // The debugger is an automatic queue root: it launches the policy model, NOT the routed pick.
  const self = await createSelfRestartAgentEffects({}).resolvePick();
  assert.equal(self.routeId, '', 'the stored route is dropped — an automatic root refuses `_launchLeadRoute`');
  assert.notEqual(self.model, 'm-x');
  assert.equal(self.model, nativeModel(AGENT));
});

test('with nothing stored the debugger ignores Memda\'s vendor rung too', async () => {
  const memda = resolveDelegateArgs({ agent: 'claude' }, LISTING, [], null, prefsOf(null));
  assert.equal(memda.ok, true);
  assert.equal(memda.model, VENDOR_DEFAULT.claude.model, 'Memda names its own bottom rung (sonnet)');

  const self = await createSelfRestartAgentEffects({}).resolvePick();
  assert.equal(self.model, nativeModel(AGENT), 'the debugger launches the policy model, never the vendor rung');
  assert.notEqual(self.model, VENDOR_DEFAULT.claude.model);
});

// --- The createSession launch passes the REAL queue-session-policy admission ---------------------

test('createSession with the queue-policy pick passes the real prepareLaunch + protectSpawn', async () => {
  // Drive the REAL lib/queue-session-policy.js, the way tests/lead-switch-history-mode.test.js does:
  // an automatic root, then prepareAttempt → prepareLaunch → protectSpawn on the create message
  // createSession actually handed in, INSIDE createSession's own runAutomaticRoot scope.
  const queuePolicy = require('../lib/queue-session-policy');
  const policyModel = nativeModel(AGENT);
  const sessionId = 'sess-self-restart-1';
  const created = [];
  let protectedLaunch = null;
  const effects = createSelfRestartAgentEffects({
    handleCreatePrepared: async (ws, message) => {
      created.push({ ws, message });
      // The real admission the provider process runs: an automatic root must prove its policy model.
      const receipt = await queuePolicy.prepareAttempt({ sessionId: message.id, generation: 1, attempt: {} });
      const state = {
        id: message.id, cmd: message.cmd, args: message.args, cwd: message.cwd,
        createAgentType: message.agentType, msg: message, preparedLaunchPlan: { generation: 1 }, env: {},
      };
      await queuePolicy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => true });
      protectedLaunch = queuePolicy.protectSpawn(receipt, { cmd: message.cmd, args: state.args, env: {}, cwd: message.cwd });
    },
    getSession: (id) => (id === sessionId ? { id } : null),
    randomUUID: () => sessionId,
  });

  const pick = await effects.resolvePick();
  const out = await effects.createSession({ cwd: '/wt/fix-self-restart-x-a1', agent: AGENT, title: 't', prompt: BRIEF, pick });

  assert.deepStrictEqual(out, { sessionId, lane: 'native', model: policyModel, routeId: '' });
  assert.equal(created.length, 1, 'exactly one prepared create');
  const message = created[0].message;
  assert.equal(created[0].ws, null, 'the same `handleCreatePrepared(null, …)` the fleet resolver uses');
  assert.deepStrictEqual(message.args, ['--model', policyModel, BRIEF], 'the policy `--model` argv plus the brief, LAST');
  assert.equal(message.model_id, policyModel, 'metadata and argv agree');
  assert.equal(Object.hasOwn(message, '_launchLeadRoute'), false,
    'an automatic queue root never carries `_launchLeadRoute` (lib/queue-session-policy.js:204)');

  // The real admission returned the same argv (no rewrite, no refusal) — the launch is policy-clean.
  assert.deepStrictEqual(protectedLaunch.args, message.args);
});

// --- The debugger session names come from the key and attempt, never a model -------------

test('the debugger session names come from the key and attempt, never from a model', () => {
  const names = debuggerNames({ key: 'testbox:fd_exhausted', attempt: 3 });
  assert.equal(names.worktreeName, `fix-self-restart-${names.hash16}-a3`);
  assert.equal(names.branchName, `fix/self-restart-${names.hash16}-a3`);
  assert.match(names.hash16, /^[0-9a-f]{16}$/);
});

test('a grep of the three new lib files finds no model id literal', () => {
  const files = ['lib/self-restart-agent.js', 'lib/self-restart-agent-effects.js', 'lib/self-restart-agent-brief.js'];
  const LITERAL = /sonnet|opus|haiku|deepseek|gpt|claude-/i;
  for (const rel of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const hits = source.split('\n')
      .map((text, index) => ({ line: index + 1, text }))
      .filter((row) => LITERAL.test(row.text));
    assert.deepStrictEqual(hits, [], `${rel} names no model id`);
  }
});
