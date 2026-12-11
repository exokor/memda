'use strict';

// The inherit-lead rule: a DeepSeek Harness
// (dsh) session is a first-class DELEGATING LEAD. The facts this file pins, end to end through the
// real modules the MCP tool uses:
//
//   1. the delegate ladder is keyed by the LEAD's own agent, so a parent lookup that answers
//      native_subagent_launch.agent === 'dsh' reads `default:dsh` (never `default:claude`);
//   2. a stored `default:dsh` ROUTED pick resolves to that route/model and launches an ordinary
//      routed claude/codex worker;
//   3. a NATIVE pick (session row or default row) for a dsh lead is refused with the existing
//      `native_delegate_harness_mismatch` code and its own reason -- never a Claude sub-agent model
//      and never a silent fallback to another lane;
//   4. an EMPTY ladder for a dsh lead is the `inherit-lead` bottom rung: it resolves to the
//      lead's OWN live routed pair (the projected native_subagent_launch.route_id/model_id) and
//      launches an ordinary routed worker with source 'inherit_lead'. It is never
//      VENDOR_DEFAULT.claude's {native, sonnet}, which fact 3 refuses for every dsh lead, and it is
//      never a bypass of route validation -- the pair goes through the same routed resolution a
//      stored pick does;
//   5. that pair being unreadable is the same `native_delegate_harness_mismatch` code with reason
//      `lead_route_unknown`: no model is substituted;
//   6. a Claude, Codex and OpenCode lead is byte-for-byte what it was before dsh existed.
//
// STILL OUTSIDE THIS MODULE'S SCOPE, and reported with the change: CTM must PROJECT the pair onto
// the lead's `native_subagent_launch` (`route_id`/`model_id`) for a dsh session, from the live route
// the session was created with (packages/ctm/lib/api/sessions/parts/01-functions.js,
// projectNativeSubagentLaunch). Until it does, an empty dsh ladder answers fact 5's refusal -- so the
// tests below supply the projection in exactly the shape CTM is required to send, and the refusal
// path is asserted against every shape a CTM without it can answer.

const test = require('node:test');
const assert = require('node:assert/strict');

const { readLeadDelegatePrefs, resolveInheritLead } = require('../llm/delegate-lead-prefs');
const { resolveDelegateArgs, delegateArgsError } = require('../llm/worker-delegate-args');
const {
  nativeLaunchConstraints, checkNativeDelegateSelection, nativeSelectionRefusalError,
} = require('../llm/native-delegate-selection');
const store = require('../brain/delegate-model-prefs-store');
const { foldDelegateLadder } = require('../llm/delegate-vendor-default');
const { decideRouteRecord } = require('../llm/delegate-router');

// Every ok:true resolution also carries `chosen`
// and `route_decision`. The champion is the FOLDED ladder pair -- the same fold the resolver runs --
// so the expectation is derived from production rather than restated by hand.
function decided(prefs, agent, expected) {
  const ladderAgent = prefs && (prefs.agent === 'codex' || prefs.agent === 'claude' || prefs.agent === 'opencode' || prefs.agent === 'dsh') ? prefs.agent : agent;
  const effective = foldDelegateLadder(prefs, ladderAgent).effective;
  // The dsh bottom rung is a LOOKUP, not a pair -- the pair it resolves to is the champion
  // too, exactly as resolveDelegateArgs records it (the lead's own pair is the pick that won).
  const inherited = effective.lane === 'inherit-lead' ? resolveInheritLead({ leadSession: prefs && prefs.nativeSubagentLaunch }) : null;
  const champion = inherited && inherited.ok
    ? { route: inherited.route_id, model: inherited.model }
    : { route: effective.route_id || null, model: effective.model || null };
  const decision = decideRouteRecord({
    champion,
    chosen: { route: expected.route, model: expected.model, reason: '' },
    explicit: expected.source === 'explicit',
    routeReason: '',
  });
  return { ...expected, chosen: { reason: decision.chosen_reason }, route_decision: decision };
}

// The ladder's row store, stubbed: readLeadDelegatePrefs only ever calls
// store.getDelegatePref(db, scopeKey) -> db.prepare(...).get(scopeKey), and the record of WHICH
// scope keys were read is itself an assertion here (`default:dsh` vs `default:claude`).
function stubPrefsDb(rows = {}) {
  const read = [];
  return {
    read,
    prepare() {
      return {
        get(scopeKey) {
          read.push(scopeKey);
          return Object.prototype.hasOwnProperty.call(rows, scopeKey) ? rows[scopeKey] : undefined;
        },
      };
    },
  };
}

function prefRow(scopeKey, lane, model, routeId = '') {
  return {
    scope_key: scopeKey, lane, model, route_id: routeId, identity_id: '', display: model,
    effort: '', updated_at: '2026-10-30T00:00:00.000Z',
  };
}

// The one shape CTM's own parent lookup answers with (lib/api/sessions.js handleDelegateParent).
const lookupAnswering = (agent, launch) => async () => ({
  parent_ctm_session_id: 'ctm-lead-1',
  parent_resolution: 'resolved',
  native_subagent_launch: launch === undefined ? { state: 'unknown', agent } : launch,
});

// The route table every fixture resolves against (the shape buildWorkerRoutesResult returns).
const LISTING = {
  default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
  routes: [
    { route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'], agents: ['claude'] },
    { route: 'zai-default', model: 'glm-5.2', models: ['glm-5.2'], agents: ['claude', 'codex'], type: 'zai' },
  ],
};

// The dsh LEAD's own live routed pair, as CTM must project it onto
// native_subagent_launch (`route_id`/`model_id`) for a dsh session. The alias is the same route id
// space Memda's listing uses and the model is the deployment it runs, so the pair is a plain rung.
const DSH_LEAD_PAIR = { route_id: 'zai-default', model_id: 'glm-5.2' };
// A live dsh lead with an applied native pin AND its routed pair. (The pin is what the mismatch guard refuses; the
// pair is what an empty ladder inherits -- the two never both apply, they are separate facts.)
const dshNativeLaunch = { state: 'known', agent: 'dsh', kind: 'native', model: 'sonnet', effort: null, ...DSH_LEAD_PAIR };
// The same lead with no native pin: the shape an ordinary dsh lead projects, and the one an empty
// ladder resolves from.
const dshUnpinnedLaunch = { state: 'unknown', agent: 'dsh', ...DSH_LEAD_PAIR };

async function leadPrefs({ rows = {}, agent = 'claude', launch = dshUnpinnedLaunch, agentOfLookup = 'dsh', taskClass } = {}) {
  const db = stubPrefsDb(rows);
  const prefs = await readLeadDelegatePrefs({
    db, agent, parentAgentSessionId: 'thread-1', lookupParent: lookupAnswering(agentOfLookup, launch), taskClass,
  });
  return { prefs, db };
}

test('A parent lookup answering agent dsh keys the lead dsh and reads default:dsh', async () => {
  assert.ok(store.AGENTS.includes('dsh'), 'dsh is a lead agent in the ONE agent list');
  assert.equal(store.isValidScopeKey('default:dsh'), true);

  const { prefs, db } = await leadPrefs({ rows: { 'default:claude': prefRow('default:claude', 'native', 'claude-own') } });
  assert.equal(prefs.agent, 'dsh');
  assert.equal(prefs.parentResolution, 'resolved');
  assert.equal(prefs.ctmSessionId, 'ctm-lead-1');
  assert.deepEqual(prefs.nativeSubagentLaunch, dshUnpinnedLaunch, 'the dsh harness and its own routed pair are projected through the shared sanitizer');
  assert.equal(prefs.default, null, 'nothing is stored under default:dsh');
  assert.ok(db.read.includes('default:dsh'), 'the ladder read default:dsh');
  assert.equal(db.read.includes('default:claude'), false, 'and never substituted default:claude for it');
});

test('With no lookup to answer for, the historical derivation stays exactly as it was', async () => {
  // No parent id / no lookup at all -- the caller's worker harness is the only signal.
  for (const [agent, expected] of [['claude', 'claude'], ['codex', 'codex'], [undefined, 'claude']]) {
    const prefs = await readLeadDelegatePrefs({ db: stubPrefsDb({}), agent });
    assert.equal(prefs.agent, expected, `agent=${agent}`);
    assert.equal(prefs.nativeSubagentLaunch, null, 'no lookup ran, so no launch evidence is claimed');
  }
  // A lookup that answered WITHOUT a projected agent (an older CTM, or a lead that is not live)
  // leaves the derivation in place rather than inventing an agent.
  const { prefs } = await leadPrefs({ launch: { state: 'unknown' }, agentOfLookup: undefined });
  assert.equal(prefs.agent, 'claude');
});

test('A stored default:dsh routed pick resolves to that route/model and launches a routed worker', async () => {
  const { prefs } = await leadPrefs({ rows: { 'default:dsh': prefRow('default:dsh', 'routed', 'glm-5.2', 'zai-default') } });
  assert.equal(prefs.default.lane, 'routed');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, prefs),
    decided(prefs, 'claude', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // The worker HARNESS is the caller's, not the lead's: the same dsh pick runs a codex worker too.
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, LISTING, undefined, undefined, prefs),
    decided(prefs, 'codex', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // A dsh SESSION row outranks the default, as for every other lead.
  const withSession = await leadPrefs({
    rows: {
      'default:dsh': prefRow('default:dsh', 'routed', 'glm-5.2', 'zai-default'),
      'session:ctm-lead-1': prefRow('session:ctm-lead-1', 'routed', 'claude-sonnet-5', 'anthropic-oauth'),
    },
  });
  assert.equal(resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, withSession.prefs).source, 'session');
});

test('A native pick for a dsh lead is refused with native_delegate_harness_mismatch', async () => {
  // Both native rungs: the lead's own SESSION row, and its stored DEFAULT row.
  for (const [label, rows] of [
    ['session', { 'session:ctm-lead-1': prefRow('session:ctm-lead-1', 'native', 'sonnet') }],
    ['default', { 'default:dsh': prefRow('default:dsh', 'native', 'sonnet') }],
  ]) {
    const { prefs } = await leadPrefs({ rows, launch: dshNativeLaunch });
    const resolved = resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, prefs);
    assert.equal(resolved.lane, 'native', label);
    assert.equal(resolved.model, 'sonnet', label);
    const selection = checkNativeDelegateSelection({
      launch: prefs.nativeSubagentLaunch, resolved, agent: 'claude', effort: '',
    });
    assert.equal(selection.ok, false, `${label}: a dsh lead is never answered with a native pick`);
    assert.equal(selection.refusal.error, 'native_delegate_harness_mismatch', label);
    assert.equal(selection.refusal.reason, 'lead_routed_only', label);
    assert.equal(selection.refusal.configured_agent, 'dsh', label);
    assert.match(selection.refusal.next_step, /routed workers only/, label);
    assert.deepEqual(selection.constraints, dshNativeLaunch, `${label}: the refusal claims nothing about the pin`);
    // The thrown shape the MCP layer renders carries the same code, and nothing was substituted.
    const error = nativeSelectionRefusalError(selection.refusal);
    assert.equal(error.code, 'native_delegate_harness_mismatch', label);
    assert.equal(JSON.parse(error.message).requested_model, undefined, label);
  }

  // The VENDOR rung is NO LONGER a third way a native answer arrives for a dsh lead: an
  // empty ladder resolves to the lead's own routed pair instead, so no dsh lead is
  // ever left holding VENDOR_DEFAULT.claude's {native, sonnet}. Asserted here so a regression to the
  // old rung shows up next to the refusal it used to produce.
  const { prefs } = await leadPrefs({ rows: {} });
  const vendorResolved = resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, prefs);
  assert.equal(vendorResolved.lane, 'routed', 'the dsh vendor rung is a routed pair now, not a native answer');
  assert.equal(vendorResolved.source, 'inherit_lead');
  assert.equal(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, prefs).model,
    DSH_LEAD_PAIR.model_id, 'and the pair is the LEAD\'s own, never a vendor literal');
});

test('A Claude, Codex and OpenCode lead behaves byte-for-byte as before dsh existed', async () => {
  const claudeLaunch = { state: 'known', agent: 'claude', kind: 'native', model: 'claude-own', effort: null };
  const codexLaunch = { state: 'known', agent: 'codex', kind: 'native', model: 'gpt-5.6-terra', effort: 'high' };
  const opencodeLaunch = { state: 'known', agent: 'opencode', kind: 'native', model: 'glm-5.2', effort: null };

  // Claude: keyed claude, its own default read, a matching native pick passes.
  const claude = await leadPrefs({ rows: { 'default:claude': prefRow('default:claude', 'native', 'claude-own') }, launch: claudeLaunch, agentOfLookup: 'claude' });
  assert.equal(claude.prefs.agent, 'claude');
  assert.ok(claude.db.read.includes('default:claude'));
  assert.equal(claude.db.read.includes('default:dsh'), false, 'a claude lead never reads the dsh rung');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, claude.prefs),
    decided(claude.prefs, 'claude', { ok: true, lane: 'native', model: 'claude-own', source: 'default' }));
  assert.deepEqual(
    checkNativeDelegateSelection({ launch: claude.prefs.nativeSubagentLaunch, resolved: { model: 'claude-own', source: 'default' }, agent: 'claude', effort: '' }),
    { ok: true, constraints: claudeLaunch });

  // Codex: keyed codex, its role effort still refuses a differing requested one.
  const codex = await leadPrefs({ rows: { 'default:codex': prefRow('default:codex', 'native', 'gpt-5.6-terra') }, launch: codexLaunch, agentOfLookup: 'codex' });
  assert.equal(codex.prefs.agent, 'codex');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, LISTING, undefined, undefined, codex.prefs),
    decided(codex.prefs, 'codex', { ok: true, lane: 'native', model: 'gpt-5.6-terra', source: 'default' }));
  assert.equal(
    checkNativeDelegateSelection({ launch: codex.prefs.nativeSubagentLaunch, resolved: { model: 'gpt-5.6-terra', source: 'default' }, agent: 'codex', effort: 'low' }).refusal.reason,
    'effort_pinned', 'the Codex effort rule is untouched');

  // OpenCode: keyed opencode, and its native pin conflict is still the model_pinned relaunch
  // refusal -- NOT the dsh refusal (opencode CAN run its own native helper).
  const opencode = await leadPrefs({ rows: { 'default:opencode': prefRow('default:opencode', 'routed', 'glm-5.2', 'zai-default') }, launch: opencodeLaunch, agentOfLookup: 'opencode' });
  assert.equal(opencode.prefs.agent, 'opencode');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, opencode.prefs),
    decided(opencode.prefs, 'claude', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  assert.deepEqual(
    checkNativeDelegateSelection({ launch: opencodeLaunch, resolved: { model: 'glm-5.2', source: 'vendor' }, agent: 'claude', effort: '' }),
    { ok: true, constraints: opencodeLaunch }, 'a matching native pick still resolves for an opencode lead');
  assert.equal(
    checkNativeDelegateSelection({ launch: opencodeLaunch, resolved: { model: 'model-b', source: 'session' }, agent: 'claude', effort: '' }).refusal.reason,
    'model_pinned');
  // An opencode VENDOR rung is still `inherit` (its own subagents follow the primary agent).
  const opencodeVendor = await leadPrefs({ launch: opencodeLaunch, agentOfLookup: 'opencode' });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, opencodeVendor.prefs),
    decided(opencodeVendor.prefs, 'claude', { ok: true, lane: 'native', model: 'inherit', source: 'vendor' }));

  // The sanitizer reports every one of these harnesses through the same whitelist.
  for (const launch of [claudeLaunch, codexLaunch, opencodeLaunch, dshNativeLaunch, dshUnpinnedLaunch]) {
    assert.deepEqual(nativeLaunchConstraints(launch), launch);
  }
});

// The empty ladder is the case the old fold got wrong: it folded to VENDOR_DEFAULT.claude, an answer
// refuses for every dsh lead, so a dsh lead with nothing stored could not delegate at all.
test('nothing stored resolves to the lead\'s OWN routed pair, a stored pick still wins', async () => {
  // ── lead dsh, nothing stored ──────────────────────────────────────────────────────────────────
  const nothing = await leadPrefs({ rows: {}, launch: dshUnpinnedLaunch });
  const fold = foldDelegateLadder(nothing.prefs, 'dsh');
  assert.equal(fold.effective.lane, 'inherit-lead', 'the dsh bottom rung names the lead\'s own pair');
  assert.equal(fold.effective.source, 'vendor', 'and it is still the BOTTOM rung of the same ladder');
  assert.deepEqual(fold.ladder.map((rung) => rung.rung), ['session', 'default', 'vendor'], 'no new rung was added');
  // The resolved worker is an ordinary ROUTED claude/codex worker on the lead's own pair -- the
  // worker HARNESS stays the caller's, exactly as for a stored pick.
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(
      resolveDelegateArgs({ agent }, LISTING, undefined, undefined, nothing.prefs),
      decided(nothing.prefs, agent, { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'inherit_lead' }),
      `agent=${agent}`);
  }
  // The pair is VALIDATED by the ordinary routed path -- inherit-lead is not a bypass. A lead whose
  // route is gone from the live feed is refused with the routed path's own code, and the rung is
  // still named as the source.
  const stale = await leadPrefs({ rows: {}, launch: { state: 'unknown', agent: 'dsh', route_id: 'retired-route', model_id: 'glm-5.2' } });
  const staleResolved = resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, stale.prefs);
  assert.equal(staleResolved.ok, false);
  assert.equal(staleResolved.code, 'delegate_pref_unresolvable');
  assert.equal(staleResolved.cause, 'route_unavailable');
  assert.equal(staleResolved.source, 'inherit_lead');
  assert.equal(staleResolved.pref.route_id, 'retired-route', 'the lead\'s own route is the one reported');
  // ...and a route that exists but serves another harness is refused by the same path, not silently
  // served: inherit-lead never upgrades a pair past the worker harness's own eligibility.
  const otherHarness = await leadPrefs({ rows: {}, launch: { state: 'unknown', agent: 'dsh', route_id: 'anthropic-oauth', model_id: 'claude-sonnet-5' } });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, otherHarness.prefs),
    decided(otherHarness.prefs, 'claude', { ok: true, lane: 'routed', route: 'anthropic-oauth', model: 'claude-sonnet-5', source: 'inherit_lead' }));

  // ── lead dsh, a stored ROUTED pick still outranks it ──────────────────────────────────
  const storedRouted = await leadPrefs({ rows: { 'default:dsh': prefRow('default:dsh', 'routed', 'claude-sonnet-5', 'anthropic-oauth') } });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, storedRouted.prefs),
    decided(storedRouted.prefs, 'claude', { ok: true, lane: 'routed', route: 'anthropic-oauth', model: 'claude-sonnet-5', source: 'default' }));
  const storedSession = await leadPrefs({
    rows: {
      'default:dsh': prefRow('default:dsh', 'routed', 'claude-sonnet-5', 'anthropic-oauth'),
      'session:ctm-lead-1': prefRow('session:ctm-lead-1', 'routed', 'glm-5.2', 'zai-default'),
    },
  });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, storedSession.prefs),
    decided(storedSession.prefs, 'claude', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'session' }),
    'a session pick outranks default:dsh, exactly as for every other lead');

  // ── lead claude, the same four rows (byte-identical) ─────────────────────────────────────────
  const claudeLaunch = { state: 'known', agent: 'claude', kind: 'native', model: 'claude-own', effort: null };
  const claudeNothing = await leadPrefs({ rows: {}, launch: claudeLaunch, agentOfLookup: 'claude' });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, claudeNothing.prefs),
    decided(claudeNothing.prefs, 'claude', { ok: true, lane: 'native', model: 'sonnet', source: 'vendor' }),
    'a claude lead with nothing stored is untouched: the vendor rung is still native sonnet');
  const claudeStored = await leadPrefs({ rows: { 'default:claude': prefRow('default:claude', 'routed', 'glm-5.2', 'zai-default') }, launch: claudeLaunch, agentOfLookup: 'claude' });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, claudeStored.prefs),
    decided(claudeStored.prefs, 'claude', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // A dsh pair projected by a MIS-keyed lookup cannot leak into a claude lead's fold: the pair is
  // read only by the dsh rung, and the claude lead's own launch carries none.
  assert.equal(foldDelegateLadder(claudeNothing.prefs, 'claude').effective.lane, 'native');
  assert.equal(foldDelegateLadder(claudeNothing.prefs, 'claude').effective.model, 'sonnet');
});

test('an unreadable lead route refuses native_delegate_harness_mismatch / lead_route_unknown', async () => {
  for (const [label, launch] of [
    ['harness only (no pair projected)', { state: 'unknown', agent: 'dsh' }],
    ['a native pin but no pair', { state: 'known', agent: 'dsh', kind: 'native', model: 'sonnet', effort: null }],
    ['a route with no model', { state: 'unknown', agent: 'dsh', route_id: 'zai-default' }],
    ['a model with no route', { state: 'unknown', agent: 'dsh', model_id: 'glm-5.2' }],
    ['a blank route', { state: 'unknown', agent: 'dsh', route_id: '   ', model_id: 'glm-5.2' }],
    ['a malformed route (not a bounded token)', { state: 'unknown', agent: 'dsh', route_id: 'r'.repeat(201), model_id: 'glm-5.2' }],
    ['a malformed model', { state: 'unknown', agent: 'dsh', route_id: 'zai-default', model_id: 'm'.repeat(201) }],
  ]) {
    // The sanitizer is the boundary the refusal is decided on: it drops what it cannot show.
    const { prefs } = await leadPrefs({ rows: {}, launch });
    const refused = resolveDelegateArgs({ agent: 'claude' }, LISTING, undefined, undefined, prefs);
    assert.equal(refused.ok, false, label);
    assert.equal(refused.code, 'native_delegate_harness_mismatch', label);
    assert.equal(refused.error, undefined, 'one code spelling on this path: `code`');
    assert.equal(refused.reason, 'lead_route_unknown', label);
    assert.equal(refused.configured_agent, 'dsh', label);
    assert.match(refused.next_step, /routed workers only/, label);
    // NOTHING was substituted: no route, no model, no vendor rung.
    assert.equal('route' in refused, false, label);
    assert.equal('model' in refused, false, label);
    assert.equal('route_id' in refused, false, label);
    assert.equal(JSON.stringify(refused).includes('sonnet'), false, `${label}: VENDOR_DEFAULT.claude is never borrowed`);
    assert.equal(JSON.stringify(refused).includes('glm-5.2'), false, `${label}: the unreadable pair is not echoed`);
    // The MCP layer renders exactly this code and sentence, with no model in the body.
    const body = JSON.parse(delegateArgsError(refused.code, refused).message);
    assert.equal(body.error, 'native_delegate_harness_mismatch', label);
    assert.equal(body.reason, 'lead_route_unknown', label);
    assert.equal(body.configured_agent, 'dsh', label);
    assert.match(body.detail, /routed workers only/, label);
    assert.equal(body.model, undefined, label);
    assert.equal(JSON.stringify(body).includes('glm-5.2'), false, label);
  }

  // A NAMED route/model in the call never reaches the rung at all: an explicit pair is the caller's
  // own choice and is unaffected by an unreadable lead projection.
  const { prefs } = await leadPrefs({ rows: {}, launch: { state: 'unknown', agent: 'dsh' } });
  assert.deepEqual(
    resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2', agent: 'claude' }, LISTING, undefined, undefined, prefs),
    decided(prefs, 'claude', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'explicit' }));
});

test('Whitelist: the dsh pair rides the SAME bounded-token whitelist as every other field', async () => {
  // Only a dsh lead carries the pair; another harness's route_id/model_id is dropped, not echoed.
  assert.deepEqual(
    nativeLaunchConstraints({ state: 'unknown', agent: 'claude', route_id: 'zai-default', model_id: 'glm-5.2' }),
    { state: 'unknown', agent: 'claude' });
  // A value that is not a bounded token is dropped by the same rule as a pin value (no echo), while
  // the harness and the other field survive.
  assert.deepEqual(
    nativeLaunchConstraints({ state: 'unknown', agent: 'dsh', route_id: 'r'.repeat(201), model_id: 'glm-5.2' }),
    { state: 'unknown', agent: 'dsh', model_id: 'glm-5.2' });
  assert.deepEqual(
    nativeLaunchConstraints({ state: 'unknown', agent: 'dsh', route_id: 'zai\u0000default', model_id: 'glm-5.2' }),
    { state: 'unknown', agent: 'dsh', model_id: 'glm-5.2' });
  // An unrecognized agent never carries the pair: the fields are only ever reported for a harness
  // this module knows, so nothing can be read out of a session it did not classify.
  assert.deepEqual(
    nativeLaunchConstraints({ state: 'unknown', agent: 'gemini', route_id: 'zai-default', model_id: 'glm-5.2' }),
    { state: 'unknown' });
  // The rung's own contract: a dsh harness WITHOUT the pair is the refusal, and the pair alone
  // (no harness) is never a pair either.
  assert.equal(resolveInheritLead({ leadSession: { state: 'unknown', agent: 'dsh' } }).ok, false);
  assert.equal(resolveInheritLead({ leadSession: { route_id: 'zai-default', model_id: 'glm-5.2' } }).ok, false);
  assert.equal(resolveInheritLead({}).ok, false);
  assert.equal(resolveInheritLead().ok, false);
  assert.deepEqual(
    resolveInheritLead({ leadSession: dshUnpinnedLaunch }),
    { ok: true, lane: 'routed', route_id: 'zai-default', model: 'glm-5.2', source: 'inherit_lead' });
  // A claude/codex/opencode launch can never answer the rung, whatever it carries.
  for (const agent of ['claude', 'codex', 'opencode']) {
    assert.equal(resolveInheritLead({ leadSession: { agent, route_id: 'zai-default', model_id: 'glm-5.2' } }).ok, false, agent);
  }
});

// ── End to end through the REAL MCP dispatch ────────────────────────────────
//
// The layer above resolveDelegateArgs is mcp-server/parts/02-build-degraded.js's
// runDelegateImplementation: it decides whether to FETCH the route listing at all, from the folded
// lane (`const routed = Boolean(args.route || args.model) || <lane> === 'routed'`). An empty dsh
// ladder folds to `inherit-lead`, so before this fix that gate was FALSE: no listing was
// fetched, and the inherited pair was then refused by the routed path as
// `delegate_pref_unresolvable` / `route_unavailable` (what an empty listing produced). This test drives the whole dispatch with module stubs seeded through
// `require.cache` (nothing opens a socket, no CTM is contacted) and asserts the two facts the gate
// owns: the listing WAS fetched, and the launch body carries the LEAD's own pair.
//
// It lives here (rather than in a test file for 02-build-degraded) because no test file for that
// part is in this task's owned set: this is the closest reachable layer.
test('Dispatch: an empty dsh ladder fetches the listing and launches on the LEAD\'s own pair', async () => {
  const Database = require('better-sqlite3');
  const BRAIN_PATH = require.resolve('../brain');
  const CTM_PATH = require.resolve('../memory/ctm-context-client');
  const BRAIN_WRITE_PATH = require.resolve('../loops/brain-write');
  const HUB_BRIDGE_PATH = require.resolve('../memory/hub-bridge-client');
  const MCP_SERVER_PATH = require.resolve('../mcp-server');
  const LEAD_CTM_SESSION_ID = 'ctm-lead-dsh';
  const ROUTE = 'zai-default';
  const MODEL = 'glm-5.2';

  const savedCache = new Map();
  const stub = (path, exports) => {
    savedCache.set(path, require.cache[path]);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  };
  // The same in-memory prefs handle the delegate path reads: EMPTY -- this lead has nothing stored,
  // which is the whole point, and the dsh default is never written by this test.
  const prefsDb = new Database(':memory:');
  require('../brain/model-identity-migration').ensureModelIdentitySchema(prefsDb);
  const bodies = [];
  let listCalls = 0;
  try {
    stub(BRAIN_PATH, { getDb: () => prefsDb, isDbOpen: () => true, getKv: () => null, logWrite: () => {} });
    stub(CTM_PATH, {
      // The live route feed the gate decides to fetch (or not).
      listWorkerRoutes: async () => {
        listCalls += 1;
        return {
          providers: [{ id: ROUTE, name: 'zai default', upstream_apis: ['anthropic-messages'], has_credential: true, enabled: true }],
          registryModels: [{ provider_id: ROUTE, model_id: MODEL, enabled: true }],
        };
      },
      // The parent lookup: a LIVE dsh lead whose projection carries its own routed pair.
      delegateParent: async () => ({
        parent_ctm_session_id: LEAD_CTM_SESSION_ID,
        parent_resolution: 'resolved',
        native_subagent_launch: { state: 'unknown', agent: 'dsh', route_id: ROUTE, model_id: MODEL },
      }),
      delegateAdmission: async () => null,
      modelAvailability: async () => null,
      delegateWorker: async (body) => {
        bodies.push(body);
        return {
          ctm_session_id: 'w-dsh-1', delegation_invocation_id: 'inv-dsh-1',
          route: body.route, model: body.model, agent: body.agent, harness: body.harness,
          worker_profile: body.worker_profile, rendered_brief_path: '/repo/.memda/brief.md', task: body.task,
        };
      },
      resumeWorker: async () => ({ ok: true }),
    });
    stub(BRAIN_WRITE_PATH, { brainWrite: async () => ({ ok: true }) });
    stub(HUB_BRIDGE_PATH, { hideTools: async () => new Set(), boxContext: async () => null, callHubBridge: async () => null });

    const mcp = require('../mcp-server');
    const out = await mcp.handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      // NO route/model named: the ladder decides, and the ladder is empty. The caller identity is
      // the proxy-injected parent id, which is what makes the CTM parent lookup run at all.
      params: { name: 'memda_delegate_implementation', arguments: { brief_path: '/repo/.memda/brief.md', cwd: '/repo', agent: 'claude', parent_agent_session_id: 'thread-1' } },
    }, {});

    assert.equal(out.response.result.isError, undefined, JSON.stringify(out.response.result));
    // The `inherit-lead` fold must fetch the listing (the pre-fix gate skipped it and the
    // pair was then refused as delegate_pref_unresolvable / route_unavailable).
    assert.equal(listCalls, 1, 'an inherit-lead fold fetches the route listing exactly like a stored routed pick');
    assert.equal(bodies.length, 1, 'exactly one CTM launch');
    assert.equal(bodies[0].route, ROUTE, 'the launch runs on the LEAD\'s own route');
    assert.equal(bodies[0].model, MODEL, 'and the LEAD\'s own model');
    assert.notEqual(bodies[0].route, 'anthropic-oauth', 'never the built-in default the empty ladder would otherwise report');
    assert.equal(out.response.result.structuredContent.route, ROUTE);
    assert.equal(out.response.result.structuredContent.model, MODEL);
    assert.equal(out.response.result.structuredContent.lane, 'routed');
    assert.equal(out.response.result.structuredContent.source, 'inherit_lead', 'the answer is attributed to the rung that produced it');
  } finally {
    for (const [path, cached] of savedCache) {
      if (cached) require.cache[path] = cached; else delete require.cache[path];
    }
    delete require.cache[MCP_SERVER_PATH];
    try { prefsDb.close(); } catch { /* expected: the in-memory handle may already be closed */ }
  }
});

// ── The per-TASK-CLASS delegate default (keyed by class)
// ────────────────────────────────────────────────────────────────────────────────────
//
// The stored pick gains a CLASS dimension, so one lead can say "codex for `review` delegated work,
// claude for `implement`". The ladder becomes
//
//   session:<id>:<class> > default:<agent>:<class> > session:<id> > default:<agent> > vendor
//
// The class comes from the MCP schema's 8-value enum (mcp-contract/init/02.js `task.class`) and its
// ONE list lives in llm/task-card.js (TASK_CLASSES, re-exported by the store). The class rows are
// OPT-IN by being written: with none stored the fold -- and its `ladder` array -- is byte-for-byte
// what it was before this change, which is why `effective.source` keeps the pinned session|default|vendor set
// and a class-scoped winner says so in `task_class` instead (worker-delegate-args.js reads
// `source === 'default'`; the picker filters `rung === 'session'`).
//
// A route that serves codex on a pair NO stored row names, so an explicit call is distinguishable.
const F1_LISTING = {
  default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
  routes: [
    { route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'], agents: ['claude'] },
    { route: 'zai-default', model: 'glm-5.2', models: ['glm-5.2'], agents: ['claude', 'codex'] },
    { route: 'openai-oauth', model: 'gpt-5.6-terra', models: ['gpt-5.6-terra'], agents: ['codex'] },
  ],
};

test('the scope-key grammar admits the class segment and never reinterprets an unknown token', () => {
  for (const key of ['default:codex', 'default:codex:review', 'default:dsh:measure', 'session:sess-1', 'session:sess-1:test-fix']) {
    assert.equal(store.isValidScopeKey(key), true, key);
  }
  // `bogus` is NOT a class, so it is not a scope key -- never silently reinterpreted as one, and
  // four segments is not the grammar either.
  for (const key of ['default:codex:bogus', 'default:codex:review:x', 'default:gemini:review', 'session:sess-1:bogus', 'session:', 'default:', 'global', '', null, undefined, 7]) {
    assert.equal(store.isValidScopeKey(key), false, String(key));
  }
  // The enum is the ONE list (llm/task-card.js), re-exported rather than retyped a third time.
  assert.deepEqual([...store.TASK_CLASSES], ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
});

test('default:<agent>:<class> wins for its class; another class falls to default:<agent>', async () => {
  const rows = {
    'default:codex': prefRow('default:codex', 'native', 'gpt-5.6-terra'),
    'default:codex:review': prefRow('default:codex:review', 'routed', 'glm-5.2', 'zai-default'),
  };
  const launch = { state: 'unknown', agent: 'codex' };
  const review = await leadPrefs({ rows, agent: 'codex', launch, agentOfLookup: 'codex', taskClass: 'review' });
  assert.equal(review.prefs.agent, 'codex');
  assert.equal(review.prefs.defaultClass.scope_key, 'default:codex:review', 'the class row is the one read');
  assert.equal(review.prefs.default.scope_key, 'default:codex', 'and the bare agent default is still read beside it');
  assert.ok(review.db.read.includes('default:codex:review'), 'the ladder read the class-scoped key');
  assert.deepEqual(
    foldDelegateLadder(review.prefs, 'codex').effective,
    { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', identity_id: '', display: 'glm-5.2', effort: '', source: 'default', task_class: 'review' },
    'the class rung wins, and names BOTH its rung (source) and its class (task_class)');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, F1_LISTING, undefined, undefined, review.prefs),
    decided(review.prefs, 'codex', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));

  // The SAME rows, a different class: the class rung is not read at all and the agent default answers.
  const implement = await leadPrefs({ rows, agent: 'codex', launch, agentOfLookup: 'codex', taskClass: 'implement' });
  assert.equal(implement.prefs.defaultClass, null, 'nothing is stored under default:codex:implement');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, F1_LISTING, undefined, undefined, implement.prefs),
    decided(implement.prefs, 'codex', { ok: true, lane: 'native', model: 'gpt-5.6-terra', source: 'default' }));
  assert.equal('task_class' in foldDelegateLadder(implement.prefs, 'codex').effective, false,
    'a bare rung never claims a class');
});

test('session:<id>:<class> outranks default:<agent>:<class>, and default:<class> outranks the bare session row', async () => {
  const launch = { state: 'unknown', agent: 'claude' };
  const classRows = {
    'session:ctm-lead-1': prefRow('session:ctm-lead-1', 'native', 'session-bare'),
    'session:ctm-lead-1:review': prefRow('session:ctm-lead-1:review', 'native', 'session-class'),
    'default:claude': prefRow('default:claude', 'native', 'default-bare'),
    'default:claude:review': prefRow('default:claude:review', 'native', 'default-class'),
  };
  const prefsFor = async (rows) => (await leadPrefs({ rows, agent: 'claude', launch, agentOfLookup: 'claude', taskClass: 'review' })).prefs;

  // The class-scoped session row is the champion (rung order: session:class first).
  assert.equal((await prefsFor(classRows)).sessionClass.scope_key, 'session:ctm-lead-1:review');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, F1_LISTING, undefined, undefined, await prefsFor(classRows)),
    decided(await prefsFor(classRows), 'claude', { ok: true, lane: 'native', model: 'session-class', source: 'session' }));

  // Drop it: default:claude:review wins -- ABOVE the bare session row, which is the class ladder's
  // own order (the class default is more specific than the un-classed session pick).
  const noSessionClass = { ...classRows };
  delete noSessionClass['session:ctm-lead-1:review'];
  const defaultClassWins = await prefsFor(noSessionClass);
  assert.equal(defaultClassWins.session.model, 'session-bare', 'the bare session row is present and still loses');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, F1_LISTING, undefined, undefined, defaultClassWins),
    decided(defaultClassWins, 'claude', { ok: true, lane: 'native', model: 'default-class', source: 'default' }));

  // No class rows at all: the bare session row, then the bare agent default, then the vendor rung.
  const bare = await prefsFor({ 'session:ctm-lead-1': classRows['session:ctm-lead-1'], 'default:claude': classRows['default:claude'] });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, F1_LISTING, undefined, undefined, bare),
    decided(bare, 'claude', { ok: true, lane: 'native', model: 'session-bare', source: 'session' }));
  const agentDefaultOnly = await prefsFor({ 'default:claude': classRows['default:claude'] });
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, F1_LISTING, undefined, undefined, agentDefaultOnly),
    decided(agentDefaultOnly, 'claude', { ok: true, lane: 'native', model: 'default-bare', source: 'default' }));
  const nothing = await prefsFor({});
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'claude' }, F1_LISTING, undefined, undefined, nothing),
    decided(nothing, 'claude', { ok: true, lane: 'native', model: 'sonnet', source: 'vendor' }));
});

test('with no class row stored -- or no class in the call -- every resolution is the pre-class one', async () => {
  const launch = { state: 'unknown', agent: 'codex' };
  const rows = { 'default:codex': prefRow('default:codex', 'routed', 'glm-5.2', 'zai-default') };

  // (a) a call WITH a class but no class row: the ladder is exactly the old three rungs.
  const withClass = await leadPrefs({ rows, agent: 'codex', launch, agentOfLookup: 'codex', taskClass: 'census' });
  const withClassFold = foldDelegateLadder(withClass.prefs, 'codex');
  assert.deepEqual(withClassFold.ladder.map((rung) => rung.rung), ['session', 'default', 'vendor'], 'no class rung is listed when none exists');
  assert.equal('task_class' in withClassFold.effective, false);
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex' }, F1_LISTING, undefined, undefined, withClass.prefs),
    decided(withClass.prefs, 'codex', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));

  // (b) a call with NO class: no class key is even read, and the fold matches the pre-class call shape
  // exactly (the regression proof: the same ladder object, computed both ways).
  const noClass = await leadPrefs({ rows, agent: 'codex', launch, agentOfLookup: 'codex' });
  assert.equal(noClass.prefs.sessionClass, null);
  assert.equal(noClass.prefs.defaultClass, null);
  assert.equal(noClass.db.read.some((key) => key.split(':').length === 3), false, 'no class-scoped key is read');
  const foldedByFold = foldDelegateLadder(
    { session: noClass.prefs.session, default: noClass.prefs.default }, 'codex',
  );
  assert.deepEqual(foldDelegateLadder(noClass.prefs, 'codex'), foldedByFold, 'the pre-class two-argument fold is reproduced byte-for-byte');

  // (c) the store's own entry point agrees, and ignores a class outside the enum rather than
  // reinterpreting it as a scope key.
  const storeDb = stubPrefsDb(rows);
  const viaStore = store.effectiveDelegatePref(storeDb, { ctmSessionId: 'ctm-lead-1', agent: 'codex' });
  assert.deepEqual(viaStore, foldedByFold);
  assert.deepEqual(store.effectiveDelegatePref(storeDb, { ctmSessionId: 'ctm-lead-1', agent: 'codex', taskClass: 'bogus' }), foldedByFold);
  assert.equal(storeDb.read.some((key) => key.includes('bogus')), false, 'an unknown class token is never used as a key');
});

test('an explicit per-call route/model still wins over every stored class row', async () => {
  const rows = {
    'default:codex': prefRow('default:codex', 'native', 'gpt-5.6-terra'),
    'default:codex:review': prefRow('default:codex:review', 'routed', 'glm-5.2', 'zai-default'),
    'session:ctm-lead-1:review': prefRow('session:ctm-lead-1:review', 'routed', 'glm-5.2', 'zai-default'),
  };
  const { prefs } = await leadPrefs({ rows, agent: 'codex', launch: { state: 'unknown', agent: 'codex' }, agentOfLookup: 'codex', taskClass: 'review' });
  // The class session rung is the champion (what the lead stored), but the CALLER's pair is what
  // launches: nothing is stored on openai-oauth, and the class rung never serves this call.
  assert.equal(prefs.sessionClass.scope_key, 'session:ctm-lead-1:review');
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex', route: 'openai-oauth', model: 'gpt-5.6-terra' }, F1_LISTING, undefined, undefined, prefs),
    decided(prefs, 'codex', { ok: true, lane: 'routed', route: 'openai-oauth', model: 'gpt-5.6-terra', source: 'explicit' }));
  // Even a call that names the class row's OWN pair is 'explicit' -- the stored rung is not consulted
  // for the launch, only recorded as the champion.
  assert.deepEqual(
    resolveDelegateArgs({ agent: 'codex', route: 'zai-default', model: 'glm-5.2' }, F1_LISTING, undefined, undefined, prefs),
    decided(prefs, 'codex', { ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'explicit' }));
});

// ── The class default, end to end through the REAL MCP dispatch ───────────────────────────────────────────────
//
// The layer above readLeadDelegatePrefs is mcp-server/parts/02-build-degraded.js's
// runDelegateImplementation: it is the ONE place that threads `args.task.class` into the prefs read.
// This drives the whole dispatch over a REAL brain-shaped DB (in-memory, the same
// ensureModelIdentitySchema shape the brain ships) with module stubs seeded through `require.cache`,
// so the row that decides the launch is read by the production store, not by a fixture.
//
// The class-scoped row used here is a SESSION row, because that is the class key the shipped
// `delegate_model_prefs` CHECK constraint admits (`scope_key LIKE 'session:_%'`); a
// `default:<agent>:<class>` row is rejected by that same CHECK, which is reported with this change
// (widening it is a migration, outside this task's owned files).
test('Dispatch: the call\'s own task.class reaches the store and decides the launched pair', async () => {
  const Database = require('better-sqlite3');
  const BRAIN_PATH = require.resolve('../brain');
  const CTM_PATH = require.resolve('../memory/ctm-context-client');
  const BRAIN_WRITE_PATH = require.resolve('../loops/brain-write');
  const HUB_BRIDGE_PATH = require.resolve('../memory/hub-bridge-client');
  const MCP_SERVER_PATH = require.resolve('../mcp-server');
  const LEAD_CTM_SESSION_ID = 'ctm-lead-f1';
  const CLASS_ROUTE = 'zai-default';
  const CLASS_MODEL = 'glm-5.2';
  const BARE_ROUTE = 'openai-oauth';
  const BARE_MODEL = 'gpt-5.6-terra';

  const savedCache = new Map();
  const stub = (path, exports) => {
    savedCache.set(path, require.cache[path]);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  };
  const prefsDb = new Database(':memory:');
  require('../brain/model-identity-migration').ensureModelIdentitySchema(prefsDb);
  const insertRow = prefsDb.prepare('INSERT INTO delegate_model_prefs (scope_key, lane, model, route_id, display, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  insertRow.run(`session:${LEAD_CTM_SESSION_ID}`, 'routed', BARE_MODEL, BARE_ROUTE, BARE_MODEL, '2026-11-20T00:00:00.000Z');
  insertRow.run(`session:${LEAD_CTM_SESSION_ID}:review`, 'routed', CLASS_MODEL, CLASS_ROUTE, CLASS_MODEL, '2026-11-20T00:00:00.000Z');
  const bodies = [];
  const call = (task) => require('../mcp-server').handleMcpMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'memda_delegate_implementation',
      arguments: { brief_path: '/repo/.memda/brief.md', cwd: '/repo', agent: 'claude', parent_agent_session_id: 'thread-1', task },
    },
  }, {});
  try {
    stub(BRAIN_PATH, { getDb: () => prefsDb, isDbOpen: () => true, getKv: () => null, logWrite: () => {} });
    stub(CTM_PATH, {
      listWorkerRoutes: async () => ({
        providers: [
          { id: CLASS_ROUTE, name: 'zai default', upstream_apis: ['anthropic-messages'], has_credential: true, enabled: true },
          { id: BARE_ROUTE, name: 'openai', upstream_apis: ['anthropic-messages'], has_credential: true, enabled: true },
        ],
        registryModels: [
          { provider_id: CLASS_ROUTE, model_id: CLASS_MODEL, enabled: true },
          { provider_id: BARE_ROUTE, model_id: BARE_MODEL, enabled: true },
        ],
      }),
      delegateParent: async () => ({
        parent_ctm_session_id: LEAD_CTM_SESSION_ID,
        parent_resolution: 'resolved',
        native_subagent_launch: { state: 'unknown', agent: 'claude' },
      }),
      delegateAdmission: async () => null,
      modelAvailability: async () => null,
      delegateWorker: async (body) => {
        bodies.push(body);
        return {
          ctm_session_id: `w-f1-${bodies.length}`, delegation_invocation_id: `inv-f1-${bodies.length}`,
          route: body.route, model: body.model, agent: body.agent, harness: body.harness,
          worker_profile: body.worker_profile, rendered_brief_path: '/repo/.memda/brief.md', task: body.task,
        };
      },
      resumeWorker: async () => ({ ok: true }),
    });
    stub(BRAIN_WRITE_PATH, { brainWrite: async () => ({ ok: true }) });
    stub(HUB_BRIDGE_PATH, { hideTools: async () => new Set(), boxContext: async () => null, callHubBridge: async () => null });
    require('../mcp-server');

    // task.class 'review': the class-scoped session row is the champion the launch runs on.
    const review = await call({ class: 'review' });
    assert.equal(review.response.result.isError, undefined, JSON.stringify(review.response.result));
    assert.equal(bodies.length, 1, 'exactly one CTM launch');
    assert.equal(bodies[0].route, CLASS_ROUTE, 'the call carried task.class=review, so the class row served it');
    assert.equal(bodies[0].model, CLASS_MODEL);
    assert.equal(review.response.result.structuredContent.source, 'session');

    // task.class 'implement': no row is stored for that class, so the BARE session row answers --
    // the same launch a call with no class at all would make.
    const implement = await call({ class: 'implement' });
    assert.equal(implement.response.result.isError, undefined, JSON.stringify(implement.response.result));
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].route, BARE_ROUTE, 'no class row for `implement`, so the un-classed session pick answers');
    assert.equal(bodies[1].model, BARE_MODEL);
    assert.equal(bodies[1].task.class, 'implement', 'and the validated card still rides the launch');
  } finally {
    for (const [path, cached] of savedCache) {
      if (cached) require.cache[path] = cached; else delete require.cache[path];
    }
    delete require.cache[MCP_SERVER_PATH];
    try { prefsDb.close(); } catch { /* expected: the in-memory handle may already be closed */ }
  }
});
