// @test-inputs: ../lib/session-create/proxy-route-readiness.js ../lib/session-create/subagent-pick.js ../lib/session-create/lead-route-launch.js ../public/js/coding-session-model-presentation.js ../public/js/session-model-picker.js ../public/js/private-model-lifetime.js
'use strict';

// Two halves, both driven with INJECTED deps and no network:
//
//   A FAILED read of the route registry is `route_registry_unavailable`
//   (retryable, 503) -- never `route_unknown`, which stays reserved for "the registry answered and
//   has no such row". The new code deliberately stays OUT of UNSERVABLE_ROUTE_CODES, so a launch that
// hits it records `{kind:'none', reason:'read_failed'}` (the "Memda didn't answer at launch"
//   path) rather than an unservable pick, and lead-route-launch passes the unmapped code through.
//
//   The picker sentence for a `launch_apply_failed` launch, the row predicate
//   `subagentPickNotApplied` and its row-text helper `markDelegateNotApplied` -- both in the
//   presentation module, so the FROZEN picker only splices one call into an existing expression and
//   gains no lines -- and the ⚠ line the chip painter hands to the tooltip / accessible name.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createProxyRouteReadiness, DelegateError } = require('../lib/session-create/proxy-route-readiness');
const { resolveSubagentPick } = require('../lib/session-create/subagent-pick');
const leadRouteLaunch = require('../lib/session-create/lead-route-launch');
const codingSessionModelPresentation = require('../public/js/coding-session-model-presentation');

const PUBLIC_JS = path.join(__dirname, '..', 'public', 'js');

// ---------------------------------------------------------------------------
// The route registry
// ---------------------------------------------------------------------------

// A readiness whose getDeps() answers with the given listProviders behaviour. The bare
// anthropic-oauth alias short-circuits before listProviders, so every case here passes an explicit
// route + model (no per-route default model).
function readinessWith(listProviders) {
  return createProxyRouteReadiness({ getDeps: () => ({ listProviders, oauthProxySupervisor: {} }) });
}

function readFailure(code) {
  const err = new Error('ECONNREFUSED 127.0.0.1:3459');
  if (code) err.code = code;
  return err;
}

describe('a failed registry READ is route_registry_unavailable (503), not route_unknown', () => {
  test('a rejecting listProviders throws DelegateError route_registry_unavailable / 503', async () => {
    const readiness = readinessWith(() => Promise.reject(readFailure()));
    await assert.rejects(
      () => readiness.resolveRoute({ route: 'r1', model: 'deepseek-v4p1-flash', agent: 'claude' }),
      (err) => {
        assert.ok(err instanceof DelegateError, 'a DelegateError, so callers can map the code');
        assert.equal(err.code, 'route_registry_unavailable');
        assert.equal(err.status, 503, 'retryable: the registry may answer later');
        return true;
      },
    );
  });

  test('the message names the registry, the alias and the underlying failure', async () => {
    const readiness = readinessWith(() => Promise.reject(readFailure()));
    await assert.rejects(
      () => readiness.resolveRoute({ route: 'r1', model: 'm', agent: 'claude' }),
      (err) => {
        assert.equal(err.message, 'route registry unavailable while resolving "r1": ECONNREFUSED 127.0.0.1:3459');
        return true;
      },
    );
  });

  test('a synchronous throw (not a rejection) is classified the same way', async () => {
    const readiness = readinessWith(() => { throw readFailure(); });
    await assert.rejects(
      () => readiness.resolveRoute({ route: 'r1', model: 'm', agent: 'claude' }),
      (err) => { assert.equal(err.code, 'route_registry_unavailable'); assert.equal(err.status, 503); return true; },
    );
  });

  test('the built-in alias and model_required never reach the registry', async () => {
    let calls = 0;
    const readiness = readinessWith(() => { calls += 1; return Promise.reject(readFailure()); });
    const builtin = await readiness.resolveRoute({ agent: 'claude' });
    assert.equal(builtin.alias, 'anthropic-oauth');
    await assert.rejects(() => readiness.resolveRoute({ route: 'r1', agent: 'claude' }),
      (err) => { assert.equal(err.code, 'model_required'); return true; });
    assert.equal(calls, 0, 'both short-circuits happen before any listProviders I/O');
  });
});

describe('"the registry answered without the row" stays route_unknown', () => {
  test('an answered feed lacking the alias is route_unknown / 400 (unchanged)', async () => {
    const readiness = readinessWith(() => Promise.resolve([{ id: 'other', enabled: true }]));
    await assert.rejects(
      () => readiness.resolveRoute({ route: 'r1', model: 'm', agent: 'claude' }),
      (err) => {
        assert.equal(err.code, 'route_unknown');
        assert.equal(err.status, 400, 'a bad alias is the caller\'s fault, not a transient outage');
        return true;
      },
    );
  });
});

describe('the new code stays out of UNSERVABLE_ROUTE_CODES', () => {
  // The launch reads the ladder (a routed pick for a route the user saved) and then asks readiness.
  // Readiness here rejects exactly as lib/session-create/proxy-route-readiness.js does after.
  function routedClient() {
    return {
      requestJson: () => Promise.resolve({
        status: 200,
        json: { effective: { lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'r1', source: 'session' } },
      }),
    };
  }

  test('resolveSubagentPick records {kind:none, reason:read_failed} (not unservable)', async () => {
    const err = new DelegateError('route_registry_unavailable', 503, 'route registry unavailable while resolving "r1": boom');
    const pick = await resolveSubagentPick(
      { ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } },
      { memdaClient: routedClient(), readiness: { resolveRoute: () => Promise.reject(err) } },
    );
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.match(pick.detail, /route_registry_unavailable|registry unavailable/,
      'the detail keeps the code so the log says WHY the pick was dropped');
  });

  test('its plan is the byte-identical "no pick" baseline (no Codex deny argv, no env)', async () => {
    const err = new DelegateError('route_registry_unavailable', 503, 'route registry unavailable while resolving "r1": boom');
    const pick = await resolveSubagentPick(
      { ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } },
      { memdaClient: routedClient(), readiness: { resolveRoute: () => Promise.reject(err) } },
    );
    const { planSubagentLaunch } = require('../lib/session-create/subagent-pick');
    assert.deepEqual(planSubagentLaunch(pick, { agent: 'claude' }),
      { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' });
  });

  test('the SAME path with route_unknown is still unservable (the two are never conflated)', async () => {
    const err = new DelegateError('route_unknown', 400, 'unknown route alias: r1');
    const pick = await resolveSubagentPick(
      { ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'ctm-lead' } },
      { memdaClient: routedClient(), readiness: { resolveRoute: () => Promise.reject(err) } },
    );
    assert.equal(pick.kind, 'unservable');
    assert.equal(pick.reason, 'route_unknown');
  });
});

describe('lead-route-launch passes the new code through', () => {
  test('prepareLeadRoute reports reason route_registry_unavailable with the detail', async () => {
    const err = new DelegateError('route_registry_unavailable', 503, 'route registry unavailable while resolving "r1": boom');
    const result = await leadRouteLaunch.prepareLeadRoute(
      { sessionId: 's1', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 },
      { readiness: { resolveRoute: () => Promise.reject(err) } },
    );
    assert.deepEqual(result, { ok: false, reason: 'route_registry_unavailable', detail: err.message });
  });

  test('the four mapped codes keep their own names (no regression in the map)', async () => {
    for (const code of ['route_unknown', 'route_disabled', 'route_not_routable', 'route_not_servable']) {
      const err = new DelegateError(code, 400, code + ' detail');
      const result = await leadRouteLaunch.prepareLeadRoute(
        { sessionId: 's1', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 },
        { readiness: { resolveRoute: () => Promise.reject(err) } },
      );
      assert.equal(result.reason, code, code);
      assert.equal(result.detail, code + ' detail');
    }
  });
});

// ---------------------------------------------------------------------------
// The picker sentence + the row predicate (both PURE, host-free)
// ---------------------------------------------------------------------------

function presenter() {
  return codingSessionModelPresentation.createDelegationPresentation({
    sourceWords: (source) => ({ session: 'session pick', 'default': 'your default', vendor: 'vendor default' }[source] || ''),
    displayFor: (pick, labelFor) => pick.display || (labelFor || ((value) => value))(pick.model),
    effortOf: (pick) => (pick && pick.effort ? String(pick.effort) : ''),
    withEffort: (label, effort) => (effort ? label + ' · ' + effort : label),
    samePick: (a, b) => !!a && !!b && a.lane === b.lane && a.model === b.model,
    routeGone: () => false,
  });
}

describe('the launch_apply_failed sentence', () => {
  test('the exact sentence and pendingRelaunch for a routed stored pick', () => {
    const line = presenter().subagentLine(
      { kind: 'none', reason: 'launch_apply_failed' },
      { lane: 'routed', source: 'default', model: 'deepseek-v4p1-flash' },
      'claude',
    );
    assert.equal(line.text,
      'Native subagents: CLI default — the model proxy wasn’t reachable at launch · applies on next launch');
    assert.equal(line.pendingRelaunch, true, 'the unchanged formula already diverges none vs routed');
    assert.equal(line.pendingAction, 'Relaunch this session to update native defaults.');
    assert.equal(line.lane, 'routed', 'the SELECTION half still describes the saved pick');
  });

  test('native and inherit stored picks read the same sentence', () => {
    for (const lane of ['native', 'inherit']) {
      const line = presenter().subagentLine({ kind: 'none', reason: 'launch_apply_failed' },
        { lane, source: 'session', model: 'haiku' }, 'claude');
      assert.match(line.text, /^Native subagents: CLI default — the model proxy wasn’t reachable at launch/);
      assert.equal(line.pendingRelaunch, true, lane);
    }
  });

  test('the other reasons keep their own words: read_failed, vendor/none, and a plain none', () => {
    const p = presenter();
    assert.equal(p.subagentLine({ kind: 'none', reason: 'read_failed' }, { lane: 'routed', model: 'm', source: 'session' }, 'claude').text,
      'Native subagents: CLI default — Memda didn’t answer at launch · applies on next launch');
    assert.equal(p.subagentLine({ kind: 'none', reason: 'vendor' }, { lane: 'native', model: 'm', source: 'vendor' }, 'claude').text,
      'Native subagents: CLI default');
    assert.equal(p.subagentLine(null, null, 'claude').text, 'Native subagents: CLI default');
  });
});

describe('subagentPickNotApplied truth table', () => {
  test('true: a failed-apply launch against a real saved pick', () => {
    const p = presenter();
    for (const reason of ['launch_apply_failed', 'read_failed']) {
      for (const lane of ['routed', 'native', 'inherit']) {
        assert.equal(p.subagentPickNotApplied({ kind: 'none', reason }, { lane, source: 'session' }), true,
          reason + ' + ' + lane);
      }
    }
    // `source: 'default'` (Memda's own default rung) is a real saved pick too.
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'launch_apply_failed' },
      { lane: 'routed', source: 'default', model: 'deepseek-v4p1-flash' }), true);
  });

  test('false: a launch that APPLIED the pick, a vendor saved pick, or nothing saved', () => {
    const p = presenter();
    // The pick applied (routed/native/inherit/unservable) — nothing is missing.
    for (const kind of ['routed', 'native', 'inherit', 'unservable']) {
      assert.equal(p.subagentPickNotApplied({ kind, reason: 'launch_apply_failed' }, { lane: 'routed', source: 'session' }), false, kind);
    }
    // No saved pick at all (vendor default) or no entry loaded: nothing was asked for.
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'launch_apply_failed' }, { lane: 'native', source: 'vendor' }), false);
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'launch_apply_failed' }, null), false);
    assert.equal(p.subagentPickNotApplied(null, { lane: 'routed', source: 'session' }), false);
    assert.equal(p.subagentPickNotApplied(undefined, undefined), false);
    // `vendor` (no pick recorded) and an unknown reason are never "not applied".
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'vendor' }, { lane: 'routed', source: 'session' }), false);
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'not_lead' }, { lane: 'routed', source: 'session' }), false);
    // A malformed lane is not a lane.
    assert.equal(p.subagentPickNotApplied({ kind: 'none', reason: 'launch_apply_failed' }, { lane: 'bogus', source: 'session' }), false);
  });

  test('the predicate rides the presenter object the picker already holds', () => {
    const p = presenter();
    assert.equal(typeof p.markDelegateNotApplied, 'function', 'the spliced-in helper is exported beside subagentPickNotApplied');
    assert.equal(typeof p.subagentPickNotApplied, 'function');
    // The ceilinged picker gains NO export of its own: the logic lives in the presentation module, so
    // `public/js/session-model-picker.js` stays byte-for-byte at its frozen line count.
    assert.equal(require('../public/js/session-model-picker').subagentPickNotApplied, undefined);
  });
});

describe('markDelegateNotApplied truth table (summary, effective, projected)', () => {
  const sentence = ' Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it.';

  test('a diverging row is prefixed with ⚠ and gets the sentence appended exactly once', () => {
    const p = presenter();
    const out = p.markDelegateNotApplied(
      'Lead: Opus 5. Delegate: DeepSeek V4p1 Flash (session pick). Click to change.',
      { lane: 'routed', source: 'session' },
      { kind: 'none', reason: 'launch_apply_failed' },
    );
    assert.equal(out, '⚠ Lead: Opus 5. Delegate: DeepSeek V4p1 Flash (session pick). Click to change.' + sentence);
    assert.equal(out.split('Delegate pick not applied').length - 1, 1, 'appended once');
    // The ⚠ is a PREFIX only: the substring the picker's awaiting-turn rewrite searches for
    // ('Lead: <label>') is still there, so `summary.replace('Lead: ' + leadLabel, …)` keeps working.
    assert.equal(out.indexOf('Lead: '), 2);
    assert.equal(out.replace('Lead: Opus 5', 'Lead: Opus 5 (selected; verifying on next turn)'),
      '⚠ Lead: Opus 5 (selected; verifying on next turn). Delegate: DeepSeek V4p1 Flash (session pick). Click to change.' + sentence);
  });

  test('read_failed diverges the same way; a row that is not diverging comes back byte-identical', () => {
    const p = presenter();
    assert.equal(p.markDelegateNotApplied('S', { lane: 'native', source: 'session' }, { kind: 'none', reason: 'read_failed' }),
      '⚠ S' + sentence);
    assert.equal(p.markDelegateNotApplied('S', { lane: 'inherit', source: 'default' }, { kind: 'none', reason: 'launch_apply_failed' }),
      '⚠ S' + sentence);
    for (const [effective, projected] of [
      [{ lane: 'routed', source: 'vendor' }, { kind: 'none', reason: 'launch_apply_failed' }], // nothing was asked for
      [{ lane: 'routed', source: 'session' }, { kind: 'routed' }],                            // the pick applied
      [{ lane: 'routed', source: 'session' }, { kind: 'none', reason: 'vendor' }],            // no pick recorded
      [{ lane: 'bogus', source: 'session' }, { kind: 'none', reason: 'launch_apply_failed' }],
      [null, { kind: 'none', reason: 'launch_apply_failed' }],                                // no entry loaded
      [{ lane: 'routed', source: 'session' }, null],
    ]) assert.equal(p.markDelegateNotApplied('S', effective, projected), 'S', JSON.stringify([effective, projected]));
    assert.equal(p.markDelegateNotApplied('S'), 'S');
    assert.equal(p.markDelegateNotApplied(''), '');
  });
});

// ---------------------------------------------------------------------------
// The chip painter's ⚠ marker (the unit half — the browser check is the lead's)
// ---------------------------------------------------------------------------

function chipStub() {
  return {
    title: '',
    dataset: {},
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    getAttribute(name) { return this.attrs[name]; },
  };
}

describe('paintChipLabels carries a marked delegate line without disturbing it', () => {
  const picker = require('../public/js/session-model-picker');

  // The shape the presenter produces (markDelegateNotApplied splices the ⚠ and the sentence into
  // `summary`, which chipModel hands to the painter as both title and ariaLabel).
  const markedText = '⚠ Lead: Opus 5. Delegate: DeepSeek V4p1 Flash (session pick). Click to change.'
    + ' Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it.';
  const marked = { label: 'DeepSeek V4p1 Flash', effort: 'high', title: markedText, ariaLabel: markedText };

  test('the marked delegate line reaches the tooltip AND the accessible name unchanged', () => {
    const chip = chipStub();
    picker.paintChipLabels(chip, marked);
    assert.equal(chip.title.slice(0, 2), '⚠ ', chip.title);
    assert.match(chip.title, /Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it\.$/);
    assert.equal(chip.getAttribute('aria-label'), marked.ariaLabel);
  });

  test('the page\'s own lead line stays below ours, and a second paint is idempotent', () => {
    const chip = chipStub();
    chip.title = 'Opus 5 · 1.2M tokens';
    picker.paintChipLabels(chip, marked);
    assert.equal(chip.title, marked.title + '\nOpus 5 · 1.2M tokens');
    // A repaint of the same chip (syncChip runs on every repopulate) must not fold the ⚠ line into
    // the preserved base — the "our own paint" guard recognizes the ⚠ prefix too.
    picker.paintChipLabels(chip, marked);
    assert.equal(chip.title, marked.title + '\nOpus 5 · 1.2M tokens');
    assert.equal(chip.title.indexOf('⚠ '), 0, 'the prefix survives at position 0');
    assert.equal(chip.title.indexOf('Lead: '), 2, 'and it is still just a prefix');
  });

  test('an unmarked row paints exactly what it painted before', () => {
    const plain = { label: 'Sonnet', effort: '', title: 'Lead: Opus 5. Delegate: Sonnet (vendor default). Click to change.', ariaLabel: 'Lead: Opus 5. Delegate: Sonnet (vendor default). Click to change.' };
    const chip = chipStub();
    picker.paintChipLabels(chip, plain);
    assert.equal(chip.title, plain.title);
    assert.equal(chip.getAttribute('aria-label'), plain.ariaLabel);
    // …and a chip that carried a MARKER and then stops needing one is repainted without it (the page
    // rewrites chip.title from its own lead line before every repaint, as populateModelSwitcher does).
    const reused = chipStub();
    picker.paintChipLabels(reused, marked);
    assert.equal(reused.title.slice(0, 2), '⚠ ');
    reused.title = 'Opus 5';
    picker.paintChipLabels(reused, plain);
    assert.equal(reused.title, plain.title + '\nOpus 5');
    assert.equal(reused.title.indexOf('⚠'), -1, 'no marker is left behind on an applied row');
  });
});

// The chipModel half needs the page globals the module reads through host(); load the REAL sources
// (private-model-lifetime.js + session-model-picker.js) into one sandbox, exactly like the browser
// script order, so no page-fetching code path is stubbed away.
function loadPickerSandbox() {
  const sandbox = { AbortController, setTimeout, clearTimeout, console };
  sandbox.window = sandbox;
  sandbox.CTMCodingModelPresentation = codingSessionModelPresentation;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC_JS, 'private-model-lifetime.js'), 'utf8'), sandbox, { filename: 'private-model-lifetime.js' });
  vm.runInContext(fs.readFileSync(path.join(PUBLIC_JS, 'session-model-picker.js'), 'utf8'), sandbox, { filename: 'session-model-picker.js' });
  return sandbox;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the row view model carries the ⚠ line and the sentence', () => {
  test('a launch_apply_failed session with a loaded routed entry marks the row and appends the sentence', async () => {
    const sandbox = loadPickerSandbox();
    const lease = { id: 'test-lease' };
    sandbox.CTMRootPrivateAccess = {
      capture: () => lease, isCurrent: (c) => c === lease,
      verifyCurrent: async (c) => c === lease, registerDisposer: () => true,
    };
    const session = {
      id: 's1', agentType: 'claude',
      meta: { model_id: 'claude-opus-5', subagent_pick: { kind: 'none', reason: 'launch_apply_failed' } },
    };
    const reads = [];
    const Picker = sandbox.CtmSessionModelPicker;
    Picker.configureHost({
      state: { token: 'tok', _clientId: 'c1', activeTab: 's1', sessions: new Map([['s1', session]]) },
      session: (id) => (id === 's1' ? session : null),
      agentOf: () => 'claude',
      repopulate: () => {},
      isOnScreen: () => true,
      labelFor: (value) => value,
      fetchAllModelPages: () => Promise.resolve({ items: [] }),
      _delegatedWorkerServableAgents: () => ['claude', 'codex'],
      _clientAgentTypeForSession: (s) => (s && s.agentType) || 'shell',
      populateModelSwitcher: () => {},
      request: (method, url) => {
        reads.push(method + ' ' + url);
        if (String(url).indexOf('/api/models/delegate-prefs') === 0) {
          return Promise.resolve({
            ok: true, status: 200,
            body: { effective: { lane: 'routed', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4p1 Flash', source: 'session', effort: 'high' }, ladder: [] },
          });
        }
        return Promise.resolve({ ok: false, status: 404, body: {} });
      },
    });
    Picker.chipModel('s1');
    for (let i = 0; i < 30 && Picker.chipModel('s1').delegate.label === '…'; i += 1) await settle();
    const model = Picker.chipModel('s1');
    assert.equal(model.delegate.label, 'DeepSeek V4p1 Flash', 'the already-loaded entry is what the row reads');
    assert.equal(model.delegate.title.indexOf('⚠ Lead: '), 0, model.delegate.title);
    assert.equal(model.delegate.ariaLabel.indexOf('⚠ Lead: '), 0, model.delegate.ariaLabel);
    assert.match(model.delegate.title, /Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it\.$/);
    assert.equal(model.delegate.title, model.delegate.ariaLabel, 'one summary feeds both the tooltip and the accessible name');
    assert.equal(reads.filter((r) => r.indexOf('delegate-prefs') !== -1).length, 1, 'never a second fetch per row');
    // …and the painter hands that same line to the chip, idempotently.
    const chip = chipStub();
    sandbox.CtmSessionModelPicker.paintChipLabels(chip, model.delegate);
    assert.equal(chip.title, model.delegate.title);
    sandbox.CtmSessionModelPicker.paintChipLabels(chip, model.delegate);
    assert.equal(chip.title, model.delegate.title, 'a repaint does not fold the ⚠ line into itself');
    assert.equal(chip.title.indexOf('⚠ '), 0);
  });

  // The awaiting-turn rewrite runs on the ⚠-PREFIXED summary (`summary.replace('Lead: ' + label, …)`):
  // the marker must stay at position 0 and the sentence must stay at the end.
  test('an awaiting-turn row keeps the ⚠ prefix AND its (selected; verifying on next turn) rewrite', async () => {
    const sandbox = loadPickerSandbox();
    const lease = { id: 'test-lease-awaiting' };
    sandbox.CTMRootPrivateAccess = {
      capture: () => lease, isCurrent: (c) => c === lease,
      verifyCurrent: async (c) => c === lease, registerDisposer: () => true,
    };
    const session = {
      id: 's1', agentType: 'claude',
      meta: { model_id: 'claude-opus-5', subagent_pick: { kind: 'none', reason: 'launch_apply_failed' } },
    };
    const Picker = sandbox.CtmSessionModelPicker;
    Picker.configureHost({
      state: { token: 'tok', _clientId: 'c1', activeTab: 's1', sessions: new Map([['s1', session]]) },
      session: (id) => (id === 's1' ? session : null),
      agentOf: () => 'claude',
      repopulate: () => {},
      isOnScreen: () => true,
      labelFor: (value) => value,
      fetchAllModelPages: () => Promise.resolve({ items: [] }),
      _delegatedWorkerServableAgents: () => ['claude', 'codex'],
      _clientAgentTypeForSession: (s) => (s && s.agentType) || 'shell',
      populateModelSwitcher: () => {},
      request: (method, url) => {
        const u = String(url);
        if (u.indexOf('/api/models/delegate-prefs') === 0) {
          return Promise.resolve({
            ok: true, status: 200,
            body: { effective: { lane: 'routed', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4p1 Flash', source: 'session', effort: 'high' }, ladder: [] },
          });
        }
        if (u.indexOf('/api/sessions/s1/lead-model/request') === 0) {
          // phase 'awaiting_turn' => state 'awaiting_turn' (presentLeadModelCompat): the branch that
          // rewrites the summary in place.
          return Promise.resolve({ ok: true, status: 200, body: { request: { state: 'awaiting_turn', model_id: 'claude-opus-5' } } });
        }
        return Promise.resolve({ ok: false, status: 404, body: {} });
      },
    });
    Picker.chipModel('s1');
    for (let i = 0; i < 40; i += 1) {
      const m = Picker.chipModel('s1');
      if (m.delegate.label !== '…' && m.delegate.title.indexOf('verifying on next turn') !== -1) break;
      await settle();
    }
    const model = Picker.chipModel('s1');
    assert.equal(model.lead.state, 'awaiting_turn', 'the fixture really is in the awaiting-turn state');
    assert.equal(model.delegate.title.indexOf('⚠ Lead: '), 0, model.delegate.title);
    assert.match(model.delegate.title, /\(selected; verifying on next turn\)/);
    assert.match(model.delegate.title, /Delegate pick not applied at launch — subagents use the CLI default; relaunch this session to apply it\.$/);
  });

  test('no entry loaded (a parked/never-read row) shows nothing: no marker, no sentence', async () => {
    const sandbox = loadPickerSandbox();
    const lease = { id: 'test-lease-2' };
    sandbox.CTMRootPrivateAccess = {
      capture: () => lease, isCurrent: (c) => c === lease,
      verifyCurrent: async (c) => c === lease, registerDisposer: () => true,
    };
    const session = {
      id: 's1', agentType: 'claude',
      meta: { model_id: 'claude-opus-5', subagent_pick: { kind: 'none', reason: 'launch_apply_failed' } },
    };
    const Picker = sandbox.CtmSessionModelPicker;
    Picker.configureHost({
      state: { token: 'tok', _clientId: 'c1', activeTab: 'parked', sessions: new Map([['s1', session]]) },
      session: (id) => (id === 's1' ? session : null),
      agentOf: () => 'claude',
      repopulate: () => {},
      isOnScreen: () => false,
      labelFor: (value) => value,
      fetchAllModelPages: () => Promise.resolve({ items: [] }),
      _delegatedWorkerServableAgents: () => ['claude', 'codex'],
      _clientAgentTypeForSession: (s) => (s && s.agentType) || 'shell',
      populateModelSwitcher: () => {},
      request: () => { throw new Error('a parked row must not read'); },
    });
    const model = Picker.chipModel('s1');
    assert.equal(model.delegate.label, '…', 'still reading');
    assert.doesNotMatch(model.delegate.title, /Delegate pick not applied/);
    assert.equal(model.delegate.title.indexOf('⚠'), -1);
  });
});

// EM814 v4 (owner scope revision): the queue/TL model rule is scoped to the TL session itself. A
// queue TL's SUBAGENT pick is an ordinary pick -- the same native/routed/session/default/vendor
// behaviour every other lead gets -- so a queue parent can never coerce a child's model and can
// never confer queue authority. The provenance read is now absent from this path entirely.
describe('queue TL: a subagent pick is an ordinary pick, never queue-coerced', () => {
  const origin = {
    ctm_session_id: 'queue-lead', root_ctm_session_id: 'queue-lead',
    parent_ctm_session_id: '', birth_generation: 1, owner_instance_id: 'fixture-owner',
    source_kind: 'automatic', evidence_sha256: '1'.repeat(64),
  };
  function depsFor(effective, { queued = true, calls = null } = {}) {
    return {
      memdaClient: { requestJson: async () => ({ status: 200, json: { effective } }) },
      queuePolicy: { originForSession: async () => {
        if (calls) calls.originReads += 1;
        return queued ? origin : null;
      } },
      readiness: { resolveRoute: async () => ({
        alias: effective.route_id, model: effective.model, baseUrl: '',
        deployment: {
          version: 1, providerId: effective.route_id, routeId: effective.route_id,
          wireModelId: effective.model, identityId: 'deepseek/deepseek-v4p1-flash',
          factsRevision: '2'.repeat(64), sourceKey: 'fixture',
          protocol: 'anthropic-messages', contextTokens: null, inputTokens: null,
          maxOutputTokens: null, limitsSource: 'unknown', observedAt: '2026-11-11T00:00:00Z',
          inputModalities: ['text'], toolCalling: true, reasoningLevels: [],
        },
      }) },
    };
  }
  test('a queue TL global native Sonnet preference is kept, not replaced by the queue Opus pin', async () => {
    const effective = { source: 'default', lane: 'native', model: 'claude-sonnet-5' };
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'queue-lead', agent: 'claude' }, depsFor(effective),
    );
    assert.equal(pick.kind, 'native');
    assert.equal(pick.model, 'claude-sonnet-5');
    assert.equal(pick.source, 'default');
    assert.equal(Object.hasOwn(pick, 'policyReason'), false, 'no queue-policy provenance is minted');
    assert.equal(effective.source, 'default', 'the stored preference is not mutated');
  });
  test('a queue TL global routed pick resolves through the ordinary routed path', async () => {
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'queue-lead', agent: 'claude' },
      depsFor({ source: 'default', lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'global-route' }),
    );
    assert.equal(pick.kind, 'routed');
    assert.equal(pick.model, 'deepseek-v4p1-flash');
    assert.equal(pick.routeId, 'global-route');
    assert.equal(pick.source, 'default');
  });
  test('a queue TL explicit per-session Sonnet pick is kept as-is', async () => {
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'queue-lead', agent: 'claude' },
      depsFor({ source: 'session', lane: 'native', model: 'claude-sonnet-5' }),
    );
    assert.equal(pick.kind, 'native');
    assert.equal(pick.model, 'claude-sonnet-5');
    assert.equal(pick.source, 'session');
  });
  test('ordinary parent keeps its global native Sonnet preference', async () => {
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'owner-lead', agent: 'claude' },
      depsFor({ source: 'default', lane: 'native', model: 'claude-sonnet-5' }, { queued: false }),
    );
    assert.equal(pick.kind, 'native');
    assert.equal(pick.model, 'claude-sonnet-5');
    assert.equal(pick.source, 'default');
  });
  test('a queue TL vendor rung is still the ordinary vendor no-pick', async () => {
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'queue-lead', agent: 'claude' },
      depsFor({ source: 'vendor', lane: 'inherit' }),
    );
    assert.deepEqual(pick, { kind: 'none', reason: 'vendor' });
  });
  test('the queue provenance store is not consulted at all on the pick path', async () => {
    const calls = { originReads: 0 };
    const pick = await resolveSubagentPick(
      { ctmSessionId: 'queue-lead', agent: 'claude' },
      depsFor({ source: 'default', lane: 'native', model: 'claude-sonnet-5' }, { calls }),
    );
    assert.equal(pick.model, 'claude-sonnet-5');
    assert.equal(calls.originReads, 0, 'no queue-origin read can gate or rewrite a subagent pick');
  });
});
