'use strict';
const S = require('../state');
const pfakeSupervisor = require('../parts/01-fake-supervisor');
const assert = require('node:assert/strict');



// Unit contracts for the CTM-side pick table plus the native-Claude-lead proxy registration. Every
// dependency is injected -- no real proxy, no network, no Memda, no port, no timers.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.beforeEach = __split_t.beforeEach; }


S.pickTable = require('../../../lib/session-create/subagent-pick-table');
S.nativeLeadEndpoint = require('../../../lib/native-lead-endpoint');
{ const __split_t = require('../../../lib/session-create/lead-route-launch'); S.prepareLeadWorkerProxy = __split_t.prepareLeadWorkerProxy; S.adoptLeadRouteForSession = __split_t.adoptLeadRouteForSession; S.adoptStagedLeadRouteForSession = __split_t.adoptStagedLeadRouteForSession; S.revokeLeadRouteForSession = __split_t.revokeLeadRouteForSession; S.revokeLeadRouteForSessionAsync = __split_t.revokeLeadRouteForSessionAsync; S.actualLeadRouteOwner = __split_t.actualLeadRouteOwner; S.currentHostedLeadOwnerValidator = __split_t.currentHostedLeadOwnerValidator; S.finalizeHostedAdoption = __split_t.finalizeHostedAdoption; S.runCleanupForCapturedHostedSession = __split_t.runCleanupForCapturedHostedSession; S.SUBAGENT_PICK_ROUTE_ID = __split_t.SUBAGENT_PICK_ROUTE_ID; S.getLeadTokenOwnership = __split_t.getLeadTokenOwnership; S.leadRouteInternals = __split_t._internals; }

// A DETERMINISTIC, process-unique token sequence. `seq` used to reset in every fakeSupervisor instance,
// so every case minted the SAME token — and a real private lifetime association (which is keyed by the
// exact token) then refused the second, different owner as `lifetime_token_rebound`, which the launch
// correctly reports as a failed preparation. Uniqueness is per process and never cleared, so no
// concurrent suite can collide either (no global map/registry is touched, and no port is involved).
S.FAKE_TOKEN_SEQUENCE = 0;

// The native carrier's fixed public endpoint. Tests inject the REAL grammar the client
// validates (`buildNativeLeadBaseUrl`) rather than a made-up URL, so an endpoint-shape mistake fails
// here instead of in production.
S.NATIVE_ENDPOINT = S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3460 });

S.ENTRY_R1 = { ctmSessionId: 's1', processGeneration: 1, harness: 'claude-code', revision: 1,
  alias: 'r1', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) };

S.describe('subagent pick table', () => {
  // Every case here pins PUBLISH BEHAVIOUR -- exactly what a noteLaunch/forget/refreshLive
  // pushes to the proxy. The boot fence (below) holds a pre-first-pass publish, so a case that calls
  // noteLaunch/forget before any pass would see no push at all. Each case therefore starts POST-boot: mark
  // the process-lifetime fence satisfied right after the per-case reset, and publish() behaves exactly as it
  // does once the first refresh pass has completed in production. The fence itself is pinned by the
  // 'boot fence: a pre-first-pass publish is held, not dropped' block below, which does NOT
  // use this seam.
  S.beforeEach(() => { S.pickTable._internals.reset(); S.pickTable._internals.satisfyBootFence(); });

  S.it('noteLaunch routed pushes exactly one entry and ensures the alias', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: fr.readiness });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.deepEqual(fs.calls.pushed, [[S.ENTRY_R1]]);
    assert.deepEqual(fr.calls.pushed, ['r1'], 'pushRoutesIfNeeded is called with the pick alias');
    assert.equal(S.pickTable._internals.entries.size, 1);
  });

  S.it('noteLaunch native after routed removes the entry and pushes an empty table', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    S.pickTable.configure({ supervisor: fs.supervisor });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed());
    assert.equal(fs.calls.pushed[fs.calls.pushed.length - 1].length, 1);
    await pfakeSupervisor.noteLaunch('s1', { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' });

    assert.deepEqual(fs.calls.pushed[fs.calls.pushed.length - 1], [], 'the stale entry is removed and the table re-pushed');
    assert.equal(S.pickTable._internals.entries.size, 0);
  });

  S.it('forget removes the entry and pushes', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    S.pickTable.configure({ supervisor: fs.supervisor });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed());
    await S.pickTable.forget('s1', pfakeSupervisor.owner('s1'));

    assert.deepEqual(fs.calls.pushed[fs.calls.pushed.length - 1], []);
    assert.equal(S.pickTable._internals.entries.size, 0);
    assert.equal(S.pickTable._internals.launchKinds.has('s1'), false);
  });

  S.it('refreshLive route change (r1 to r2) updates the table, pushes r2 once, no relaunch diagnostic', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const recorded = [];
    S.pickTable.configure({
      supervisor: fs.supervisor,
      readiness: fr.readiness,
    listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: async () => pfakeSupervisor.routed('glm', 'r2'),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    fr.calls.pushed.length = 0;
    await S.pickTable.refreshLive();

    assert.deepEqual(Array.from(S.pickTable._internals.entries.values()), [{ ctmSessionId: 's1', processGeneration: 1,
      harness: 'claude-code', revision: 2, alias: 'r2', model: 'glm', effort: undefined, metadataRevision: 'a'.repeat(64) }]);
    assert.deepEqual(fr.calls.pushed, ['r2'], 'the new alias is pushed exactly once');
    assert.deepEqual(recorded, [], 'a same-class change is not a pending relaunch');
  });

  S.it('refreshLive class change (routed to native) removes the entry and reports exactly once across two refreshes', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const recorded = [];
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed());
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();

    assert.equal(S.pickTable._internals.entries.size, 0, 'the routed entry is gone');
    // The diagnostic now carries the observed model too, and the APPLIED effort
    // of the observed pick -- null for this Claude native pick, whose env path applies none.
    assert.deepEqual(recorded, [{ id: 's1', ev: 'subagent-pick-pending-relaunch', d: { from: 'routed', to: 'native', model: 'haiku', effort: null } }]);
  });

  S.it('refreshLive read failure keeps the previous entry and records nothing', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const recorded = [];
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: async () => ({ kind: 'none', reason: 'read_failed', detail: 'timeout' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed());
    await S.pickTable.refreshLive();

    assert.deepEqual(Array.from(S.pickTable._internals.entries.values()), [S.ENTRY_R1], 'a transient read failure never flaps the entry away');
    assert.deepEqual(recorded, []);
    assert.deepEqual(fs.calls.pushed[fs.calls.pushed.length - 1], [S.ENTRY_R1]);
  });

  S.it('single-flight: 5 concurrent refreshes resolve each session at most twice (one pass + one trailing pass)', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let calls = 0;
    let release = null;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: () => {
        calls += 1;
        if (calls === 1) return new Promise((resolve) => { release = () => resolve(pfakeSupervisor.routed()); });
        return Promise.resolve(pfakeSupervisor.routed());
      },
    });

    const all = [S.pickTable.refreshLive(), S.pickTable.refreshLive(), S.pickTable.refreshLive(), S.pickTable.refreshLive(), S.pickTable.refreshLive()];
    // The first pass is parked on the resolver; the other four must coalesce onto it.
    assert.equal(typeof release, 'function', 'the first pass reached the resolver synchronously');
    release();
    await Promise.all(all);

    assert.ok(calls <= 2, 'resolver invoked ' + calls + ' times, expected at most 2');
  });

  S.it('noteLaunch with no entry never touches the proxy (no push, no route push)', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: fr.readiness });

    await pfakeSupervisor.noteLaunch('s9', { kind: 'none', reason: 'vendor' });
    await pfakeSupervisor.noteLaunch('s9', { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' });

    assert.deepEqual(fs.calls.pushed, [], 'no entry to publish -> zero admin pushes');
    assert.deepEqual(fr.calls.pushed, [], 'zero route pushes');
    assert.equal(S.pickTable._internals.launchKinds.get('s9')?.kind, 'native', 'the launch class is still recorded');
  });

  S.it('a repeated identical routed noteLaunch pushes only the first time', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    S.pickTable.configure({ supervisor: fs.supervisor, readiness: fr.readiness });

    await pfakeSupervisor.noteLaunch('s10', pfakeSupervisor.routed('deepseek-x', 'r1'));
    await pfakeSupervisor.noteLaunch('s10', pfakeSupervisor.routed('deepseek-x', 'r1'));
    await pfakeSupervisor.noteLaunch('s10', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.equal(fs.calls.pushed.length, 1, 'an unchanged entry is not re-pushed');
    assert.equal(fr.calls.pushed.length, 1);
    // A real change still pushes.
    await pfakeSupervisor.noteLaunch('s10', pfakeSupervisor.routed('glm', 'r2'));
    assert.equal(fs.calls.pushed.length, 2);
    assert.deepEqual(fs.calls.pushed[1], [{ ctmSessionId: 's10', processGeneration: 1, harness: 'claude-code',
      revision: 2, alias: 'r2', model: 'glm', effort: undefined, metadataRevision: 'a'.repeat(64) }]);
  });

  S.it('clear then reselect advances the lifetime revision', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    S.pickTable.configure({ supervisor: fs.supervisor });
    await pfakeSupervisor.noteLaunch('s11', pfakeSupervisor.routed('deepseek-x', 'r1'));
    await pfakeSupervisor.noteLaunch('s11', { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' });
    await pfakeSupervisor.noteLaunch('s11', pfakeSupervisor.routed('deepseek-x', 'r1'));
    assert.deepEqual(fs.calls.pushed.at(-1), [{ ctmSessionId: 's11', processGeneration: 1,
      harness: 'claude-code', revision: 2, alias: 'r1', model: 'deepseek-x', effort: undefined,
      metadataRevision: 'a'.repeat(64) }]);
  });

  S.it('a stale owner forget cannot remove the replacement generation', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const deletions = [];
    S.pickTable.configure({ supervisor: fs.supervisor, mirror: { deleteOwnedLaunch: async (input) => { deletions.push(input); } } });
    await pfakeSupervisor.noteLaunch('s12', pfakeSupervisor.routed('deepseek-x', 'r1'), 1);
    await pfakeSupervisor.noteLaunch('s12', pfakeSupervisor.routed('glm', 'r2'), 2);
    await S.pickTable.forget('s12', pfakeSupervisor.owner('s12', 1));
    assert.equal(S.pickTable._internals.entries.get('s12')?.processGeneration, 2);
    assert.equal(S.pickTable._internals.entries.get('s12')?.alias, 'r2');
    assert.deepEqual(deletions, [{ ctmSessionId: 's12', processGeneration: 1, harness: 'claude-code',
      providerThreadId: pfakeSupervisor.owner('s12', 1).providerThreadId, deleteSessionMirror: false }], 'the store CAS is exact and never deletes preference intent');
  });

  S.it('threadless native Codex owner is remembered but cannot publish routed authority', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    S.pickTable.configure({ supervisor: fs.supervisor });
    const codexOwner = pfakeSupervisor.owner('codex-threadless', 5, 'codex-cli', null);
    await S.pickTable.noteLaunch('codex-threadless', { kind: 'native', model: 'gpt-6-luna' }, codexOwner);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('codex-threadless'), { kind: 'native', model: 'gpt-6-luna', effort: null, ...codexOwner });
    await S.pickTable.noteLaunch('codex-threadless', pfakeSupervisor.routed(), codexOwner);
    assert.equal(S.pickTable._internals.entries.has('codex-threadless'), false, 'null thread never acquires scoped routed authority');
  });

  S.it('a resolver result cannot overwrite a newer noteLaunch for the same owner', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let current = pfakeSupervisor.live('s13', 'claude', null, 1);
    let finishResolve;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [current],
      resolveSubagentPick: () => new Promise((resolve) => { finishResolve = resolve; }),
    });
    await pfakeSupervisor.noteLaunch('s13', pfakeSupervisor.routed('deepseek-x', 'r1'), 1);
    const refreshing = S.pickTable.refreshLive();
    await pfakeSupervisor.noteLaunch('s13', pfakeSupervisor.routed('glm', 'r2'), 1);
    finishResolve(pfakeSupervisor.routed('stale-model', 'stale-route'));
    await refreshing;
    assert.equal(S.pickTable._internals.entries.get('s13')?.processGeneration, 1);
    assert.equal(S.pickTable._internals.entries.get('s13')?.alias, 'r2');
  });

  S.it('refresh preserves a pre-install noteLaunch absent from the live registry and forget clears launch failure', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let release;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('existing')],
      resolveSubagentPick: () => new Promise((resolve) => { release = () => resolve(pfakeSupervisor.routed()); }),
    });
    await pfakeSupervisor.noteLaunch('existing', pfakeSupervisor.routed());
    const refreshing = S.pickTable.refreshLive();
    await pfakeSupervisor.noteLaunch('pending-install', pfakeSupervisor.routed('glm', 'r2'));
    release();
    await refreshing;
    assert.equal(S.pickTable._internals.entries.get('pending-install')?.alias, 'r2',
      'a refresh cannot remove the first-request pick before the created PTY appears in the registry');
    await S.pickTable.forget('pending-install', pfakeSupervisor.owner('pending-install'));
    assert.equal(S.pickTable._internals.entries.has('pending-install'), false,
      'the explicit launch-failure cleanup removes the pending row');
  });

  // refreshLive re-resolves
  // EVERY live lead -- claude AND codex -- and passes each entry's own leadRoute projection through.
  // A codex lead with a route publishes its routed entry; one with no route resolves to `unservable`
  // and contributes no entry.
  S.it('refreshLive resolves codex leads too, passing their leadRoute through', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const seen = [];
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [
        pfakeSupervisor.live('c1', 'codex', { route_id: 'r1', model: 'm' }),
        pfakeSupervisor.live('cl1', 'claude', null),
      ],
      resolveSubagentPick: async (arg) => { seen.push({ id: arg.ctmSessionId, agent: arg.agent, leadRoute: arg.leadRoute }); return pfakeSupervisor.routed(); },
    });

    await S.pickTable.refreshLive();

    assert.deepEqual(seen, [
      { id: 'c1', agent: 'codex', leadRoute: { route_id: 'r1', model: 'm' } },
      { id: 'cl1', agent: 'claude', leadRoute: null },
    ], 'every live lead is resolved with its own agent + leadRoute');
    assert.deepEqual(Array.from(S.pickTable._internals.entries.keys()).sort(), ['c1', 'cl1'], 'both leads publish a routed entry');
  });

  S.it('a codex lead with leadRoute null resolves unservable and publishes no entry', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const seen = [];
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('c1', 'codex', null)],
      resolveSubagentPick: async (arg) => {
        seen.push({ id: arg.ctmSessionId, agent: arg.agent, leadRoute: arg.leadRoute });
        return { kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session' };
      },
    });

    await S.pickTable.refreshLive();

    assert.deepEqual(seen, [{ id: 'c1', agent: 'codex', leadRoute: null }], 'the codex lead is resolved with leadRoute null');
    assert.equal(S.pickTable._internals.entries.size, 0, 'an unservable pick publishes no entry');
    assert.deepEqual(fs.calls.pushed[fs.calls.pushed.length - 1], [], 'the empty table was pushed');
  });

  // ── publish() sends the cleared marks with the table ────────────────────────────
  //
  // `cleared` is what still authorises the proxy's last-lead-model fallback: a session this process
  // was launched ROUTED but that holds no entry now (its pick changed class mid-session). Everything else
  // with no entry is refused by the proxy, so a wrong mark here either reopens the silent-opus leak or
  // refuses a helper CTM meant to serve.
  function capturePushes(fs) {
    const pushes = [];
    return {
      pushes,
      supervisor: { ...fs.supervisor, pushLeadWorkerPicks: async (picks, options) => {
        pushes.push({ picks: picks.map((pick) => ({ ...pick })), options });
        return fs.supervisor.pushLeadWorkerPicks(picks);
      } },
    };
  }

  S.it('a routed launch with an entry never marks its session cleared', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const cap = capturePushes(fs);
    S.pickTable.configure({ supervisor: cap.supervisor });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.equal(cap.pushes.length, 1, 'exactly one push');
    assert.deepEqual(cap.pushes[0].picks, [S.ENTRY_R1]);
    assert.deepEqual(cap.pushes[0].options, { cleared: [] }, 'a session with an entry is never in cleared');
  });

  S.it('a routed-launched session that lost its entry is sent as cleared', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const cap = capturePushes(fs);
    S.pickTable.configure({
      supervisor: cap.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      // The pick changed AWAY from routed mid-session: the entry goes, the launch identity stays routed.
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
      recordDiagnostic: () => {},
    });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    await S.pickTable.refreshLive();

    assert.equal(S.pickTable._internals.entries.size, 0, 'the routed entry is gone');
    const last = cap.pushes[cap.pushes.length - 1];
    assert.deepEqual(last.picks, [], 'the table is empty');
    assert.deepEqual(last.options, { cleared: ['s1'] }, 'and the session is sent as cleared');
  });

  S.it('a routed session that merely LACKS an entry (no refresh resolved it) is not cleared', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const cap = capturePushes(fs);
    S.pickTable.configure({ supervisor: cap.supervisor });
    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    // A lost entry (e.g. a new CTM process before its first refresh) is not a pick change.
    S.pickTable._internals.entries.delete('s1');
    await pfakeSupervisor.noteLaunch('s2', pfakeSupervisor.routed('deepseek-x', 'r1'));
    assert.deepEqual(cap.pushes[cap.pushes.length - 1].options, { cleared: [] }, 'only a resolved class change clears');
  });

  S.it('a session launched NON-routed is never marked cleared', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const cap = capturePushes(fs);
    S.pickTable.configure({ supervisor: cap.supervisor });

    await pfakeSupervisor.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'));
    await pfakeSupervisor.noteLaunch('s1', { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' });

    const last = cap.pushes[cap.pushes.length - 1];
    assert.deepEqual(last.options, { cleared: [] },
      'a native relaunch re-seats the launch identity, so its session is not a cleared one');
  });
});

// ---------------------------------------------------------------------------------------------
//   a publish() from a launch / exit / mutation path during the BOOT WINDOW -- before this process's
//   first _runPass() -- is HELD, not dropped, and released as ONE combined push right after the pass.
//
//   GUARANTEED: no pick-table push happens before the first pass has finished; the holds are
//   released as exactly one push carrying the pass's entries plus the held launch/exit/mutation entries.
//   NOT GUARANTEED (not met, not measured): that the released table is complete. A first pass
//   that returns early (no resolver, or a listLiveLeadSessions failure), or that runs before adoption
//   re-seated every live lead, releases a partial table that can drop live leads from the proxy.
//   The dev-instance count across a restart has not been measured.
// ---------------------------------------------------------------------------------------------
S.describe('boot fence: a pre-first-pass publish is held, not dropped', () => {
  S.beforeEach(() => { S.pickTable._internals.reset(); });

  // A supervisor recorder that appends every push to a caller-owned ORDER LOG. The fence's own release
  // is now the launch's first pass, so "`pushed` is empty right after `await noteLaunch(...)`" would
  // be a race -- the property is pinned by ORDER instead: the resolve(s) happen, then exactly one push.
  function orderedSupervisor(fs, log) {
    return { ...fs.supervisor, pushLeadWorkerPicks: async (picks, options) => {
      log.push('push');
      return fs.supervisor.pushLeadWorkerPicks(picks, options);
    } };
  }

  S.it('a launch publish before the first pass is HELD: the launch-started pass resolves every lead, then one combined push', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const log = [];
    S.pickTable.configure({
      supervisor: orderedSupervisor(fs, log),
      listLiveLeadSessions: () => [pfakeSupervisor.live('boot-lead'), pfakeSupervisor.live('peer-lead')],
      resolveSubagentPick: async () => { log.push('resolve'); return pfakeSupervisor.routed('deepseek-x', 'r1'); },
    });

    // No external refreshLive(): arming the fence starts this process's first pass and the caller awaits
    // it, so the HELD launch publish is never pushed on its own -- only the single COMBINED push lands.
    await pfakeSupervisor.noteLaunch('boot-lead', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.deepEqual(log, ['resolve', 'resolve', 'push'],
      'both live leads are resolved BEFORE the single push -- ordered, never raced');
    assert.equal(fs.calls.pushed.length, 1, 'exactly one push, after the first pass');
    assert.deepEqual(fs.calls.pushed[0].map((entry) => entry.ctmSessionId), ['boot-lead', 'peer-lead'],
      'the single combined push carries the launch entry AND the pass entry');
    assert.deepEqual(fs.calls.pushed[0], [
      { ctmSessionId: 'boot-lead', processGeneration: 1, harness: 'claude-code', revision: 1,
        alias: 'r1', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) },
      { ctmSessionId: 'peer-lead', processGeneration: 1, harness: 'claude-code', revision: 1,
        alias: 'r1', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) },
    ]);
  });

  S.it('EXTERNAL, no pass in flight: the launch ALONE releases the fence -- no refreshLive, no adoption, no pref change', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let resolves = 0;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('boot-lead'), pfakeSupervisor.live('peer-lead')],
      resolveSubagentPick: async () => { resolves += 1; return pfakeSupervisor.routed('deepseek-x', 'r1'); },
    });

    // EXTERNAL caller with NO pass in flight: the held branch starts this process's first pass and awaits
    // it, so the pushed-before-return contract holds -- the push has landed by the time this await
    // returns. The regression this pins: a boot with Memda stopped or its supervisor disabled is skipped
    // by bootStart() (server/parts/60-run-boot.js:117), and nothing here adopts a session or changes a
    // pref, so without the launch starting its own pass the held push would never be released at all.
    await pfakeSupervisor.noteLaunch('boot-lead', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.equal(fs.calls.pushed.length, 1, 'the launch alone unblocked the table -- the push landed by the time await returned');
    assert.equal(resolves, 2, 'exactly ONE pass ran, resolving each live lead once (no rerun spin)');

    // The fence is now satisfied: a later launch publishes straight through, exactly as it did pre-fence.
    await pfakeSupervisor.noteLaunch('peer-lead', pfakeSupervisor.routed('glm', 'r2'));
    assert.equal(fs.calls.pushed.length, 2, 'post-boot publishes are no longer held');
  });

  S.it('EXTERNAL: a forget during the boot window is HELD by the pass in flight, not rerun', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let releaseResolve = null;
    let resolves = 0;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('boot-lead')],
      resolveSubagentPick: () => { resolves += 1; return new Promise((resolve) => { releaseResolve = () => resolve(pfakeSupervisor.routed('deepseek-x', 'r1')); }); },
    });

    // The launch arms the fence and starts the first pass, parked on the resolver -- so the fence is shut
    // and a pass is genuinely in flight when the forget below publishes.
    const launched = pfakeSupervisor.noteLaunch('boot-lead', pfakeSupervisor.routed('deepseek-x', 'r1'));
    assert.equal(typeof releaseResolve, 'function', 'the launch-started first pass reached the resolver');

    // EXTERNAL caller with a pass ALREADY in flight: the held branch awaits that pass (its release push
    // carries the forget) and must NOT call refreshLive(), which would set _pendingRerun and run a SECOND
    // pass. So the forget promise stays pending while the pass is parked.
    let forgetSettled = false;
    const forgotten = S.pickTable.forget('boot-lead', pfakeSupervisor.owner('boot-lead')).then(() => { forgetSettled = true; });
    assert.deepEqual(fs.calls.pushed, [], 'the forget publish is HELD while the first pass is in flight');
    assert.equal(forgetSettled, false, 'the forget promise has NOT settled -- it awaits the in-flight pass');
    assert.equal(resolves, 1, 'the forget did not start a rerun -- the one live lead was resolved exactly once');

    releaseResolve();
    await launched;
    await forgotten;

    assert.equal(resolves, 1, 'still one pass: release did not rerun the pass either');
    assert.equal(fs.calls.pushed.length, 1, 'exactly one push, released after the pass');
    assert.deepEqual(fs.calls.pushed[0], [], 'the released push carries the forget -- the entry is gone');
    assert.equal(S.pickTable._internals.entries.has('boot-lead'), false);
  });

  S.it('INTERNAL: the pass\'s own publish neither waits on the pass nor reruns it', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let resolves = 0;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('boot-lead')],
      resolveSubagentPick: async () => { resolves += 1; return pfakeSupervisor.routed('deepseek-x', 'r1'); },
    });

    // The first pass runs while the fence is shut, so `_runPass`'s publish takes the INTERNAL variant. If
    // that variant awaited `_inFlight` it would await the pass it is inside (this await would never
    // settle); if it called refreshLive() it would set `_pendingRerun` and run the pass twice. Exactly one
    // pass and one push is the property.
    await S.pickTable.refreshLive();

    assert.equal(resolves, 1, 'exactly one pass: the internal publish neither deadlocked nor reran the pass');
    assert.equal(fs.calls.pushed.length, 1, 'exactly one push, released by the fence');
    assert.deepEqual(fs.calls.pushed[0].map((entry) => entry.ctmSessionId), ['boot-lead']);
  });

  S.it('EXTERNAL during an in-flight EXTERNAL refresh: the awaited promise settles after the single combined push, with no rerun', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let releaseResolve = null;
    let resolves = 0;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('boot-lead')],
      resolveSubagentPick: () => { resolves += 1; return new Promise((resolve) => { releaseResolve = () => resolve(pfakeSupervisor.routed('deepseek-x', 'r1')); }); },
    });

    // An EXTERNAL refreshLive() starts the first pass (fence shut) and parks on the resolver.
    const refreshing = S.pickTable.refreshLive();
    assert.equal(typeof releaseResolve, 'function', 'the external first pass reached the resolver');

    // A DIFFERENT external caller (a launch) arrives mid-pass. It must not set _pendingRerun -- it awaits
    // the in-flight pass, whose release push carries its entry.
    let launchSettled = false;
    const launched = pfakeSupervisor.noteLaunch('late-lead', pfakeSupervisor.routed('glm', 'r2')).then(() => { launchSettled = true; });
    assert.equal(launchSettled, false, 'the launch promise has NOT settled -- it awaits the in-flight pass');
    assert.equal(resolves, 1, 'the launch did not start a rerun -- the pass resolved lead one exactly once');

    releaseResolve();
    await refreshing;
    await launched;

    assert.equal(resolves, 1, 'still one pass: neither caller reran it');
    assert.equal(fs.calls.pushed.length, 1, 'exactly one combined push, released after the pass');
    assert.deepEqual(fs.calls.pushed[0].map((entry) => entry.ctmSessionId).sort(), ['boot-lead', 'late-lead'],
      'the single push carries the pass entry AND the late launch entry');
  });

  S.it('an early-returning first pass with no resolver still releases the held publish', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    // No `resolveSubagentPick`: `_runPass` returns immediately, so the ONLY release is the fence's own
    // `finally` -- the held launch push must still land, never be withheld for the life of the process.
    S.pickTable.configure({ supervisor: fs.supervisor });

    await pfakeSupervisor.noteLaunch('boot-lead', pfakeSupervisor.routed('deepseek-x', 'r1'));

    assert.equal(fs.calls.pushed.length, 1, 'the held launch publish lands even though the pass returned early');
    assert.deepEqual(fs.calls.pushed[0], [
      { ctmSessionId: 'boot-lead', processGeneration: 1, harness: 'claude-code', revision: 1,
        alias: 'r1', model: 'deepseek-x', effort: undefined, metadataRevision: 'a'.repeat(64) },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
//   * EVERY class change is reported once (not only the ones with a routed side) and a
//     native -> native MODEL change is a class change of its own.
//   * Adoption projects the persisted launch row and seeds the launch class from it, so the
//     very next refresh compares against what the surviving process was launched with.
//   * The meta-test covers the single-flight refresh under 50 concurrent callers and a flapping resolver.
// ---------------------------------------------------------------------------------------------
S.describe('launch truth + adoption', () => {
  S.beforeEach(() => { S.pickTable._internals.reset(); });

  S.it('every class change and a native->native model change is reported exactly once', async () => {
    const cases = [
      {
        label: 'none -> native',
        launch: { kind: 'none', reason: 'vendor' },
        observed: { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' },
        expected: { from: 'none', to: 'native', model: 'haiku', effort: null },
      },
      {
        label: 'native(haiku) -> native(opus), same class, different model',
        launch: { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' },
        observed: { kind: 'native', agent: 'claude', model: 'opus', effort: '', source: 'session' },
        expected: { from: 'native', to: 'native', model: 'opus', effort: null },
      },
      {
        label: 'routed -> none',
        launch: pfakeSupervisor.routed(),
        observed: { kind: 'none', reason: 'vendor' },
        expected: { from: 'routed', to: 'none', model: '', effort: null },
      },
    ];
    for (const c of cases) {
      S.pickTable._internals.reset();
      const recorded = [];
      S.pickTable.configure({
        supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
        listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
        resolveSubagentPick: async () => c.observed,
        recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
      });

      await S.pickTable.noteLaunch('s1', c.launch, pfakeSupervisor.owner('s1'));
      await S.pickTable.refreshLive();
      await S.pickTable.refreshLive();

      assert.deepEqual(recorded, [{ id: 's1', ev: 'subagent-pick-pending-relaunch', d: c.expected }], c.label + ': reported exactly once across two refreshes');
    }
  });

  S.it('a session with no recorded launch kind is silent (nothing to compare)', async () => {
    const recorded = [];
    S.pickTable.configure({
      listLiveLeadSessions: () => [pfakeSupervisor.live('never-launched-here')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    await S.pickTable.refreshLive();

    assert.deepEqual(recorded, [], 'a lead with no launch seed never produces a spurious pending-relaunch');
  });

  // -------------------------------------------------------------------------------------------
  // The
  // launch identity keeps the APPLIED native effort, an effort-only change is its own pending
  // relaunch, and a repeat of the same desired state is not re-reported.
  // -------------------------------------------------------------------------------------------
  function effortFixture(observed) {
    const codexOwner = pfakeSupervisor.owner('eff', 3, 'codex-cli', 'thread-eff');
    const recorded = [];
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('eff', 'codex', null, 3, 'thread-eff')],
      resolveSubagentPick: async () => observed,
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    return { codexOwner, recorded };
  }

  S.it('a native Codex effort change is pending once, then silent, then a new change is pending again', async () => {
    const { codexOwner, recorded } = effortFixture({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' });
    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'low', source: 'session' }, codexOwner);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('eff'),
      { kind: 'native', model: 'gpt-6-luna', effort: 'low', ...codexOwner }, 'the configured launch identity keeps the APPLIED effort');

    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [{ id: 'eff', ev: 'subagent-pick-pending-relaunch',
      d: { from: 'native', to: 'native', model: 'gpt-6-luna', effort: 'high' } }],
    'an effort-only change is reported exactly once and never re-notified');
    assert.deepEqual(S.pickTable._internals.launchKinds.get('eff'),
      { kind: 'native', model: 'gpt-6-luna', effort: 'low', ...codexOwner },
      'the configured launch identity is NOT advanced to the desired pick by the notification');

    // The SAME desired state is still not a change; a DIFFERENT one is a new pending relaunch.
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('eff', 'codex', null, 3, 'thread-eff')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'xhigh', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded.map((row) => row.d.effort), ['high', 'xhigh'], 'a new desired effort is reported exactly once more');
  });

  S.it('a native Codex observation matching owner/model/effort is never pending', async () => {
    const { codexOwner, recorded } = effortFixture({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' });
    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' }, codexOwner);
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [], 'same owner/model/effort needs no relaunch');

    // '' is the separate KNOWN 'no role effort override' claim (not a model-default promise): a
    // launch that named no effort still matches an observation that names none.
    S.pickTable._internals.reset();
    const second = effortFixture({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' });
    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' }, second.codexOwner);
    await S.pickTable.refreshLive();
    assert.deepEqual(second.recorded, [], 'the known no-override marker matches itself, exactly');
  });

  S.it('a Claude native effort change is never pending (the path applies no effort)', async () => {
    const recorded = [];
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('cl-eff', 'claude')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: 'high', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.noteLaunch('cl-eff', { kind: 'native', agent: 'claude', model: 'haiku', effort: 'low', source: 'session' }, pfakeSupervisor.owner('cl-eff'));
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [], 'the Claude native environment injects a model only, so no effort relaunch is claimed');
    assert.equal(S.pickTable._internals.launchKinds.get('cl-eff').effort, null, 'the Claude launch identity records no applied effort');
  });

  S.it('a legacy NULL launch effort is never claimed equal to a saved effort', async () => {
    const context = pfakeSupervisor.owner('old-eff', 6, 'codex-cli', 'thread-old-eff');
    const recorded = [];
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('old-eff', 'codex', null, 6, 'thread-old-eff')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    // An adopted pre-v50 row: the applied effort is unknown (NULL), so a saved 'high' cannot be
    // silently treated as already applied.
    const adopted = S.pickTable.adoptPersistedLaunch('old-eff', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'old-eff', agent: 'codex', kind: 'native', model: 'gpt-6-luna', source: 'session',
        origin: 'memda', effort: null, process_generation: 6, harness: 'codex-cli', provider_thread_id: context.providerThreadId }) },
      ownerContext: context, isCurrentOwner: () => true, recordDiagnostic: () => {},
    });
    assert.equal(adopted.projection.effort, null);
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [{ id: 'old-eff', ev: 'subagent-pick-pending-relaunch',
      d: { from: 'native', to: 'native', model: 'gpt-6-luna', effort: 'high' } }],
    'unknown launch effort vs a saved value is reported once, never assumed equal');

    // An UNKNOWN (NULL) applied effort is not equal to '' either: '' is the known "no role effort
    // override" claim, so a saved '' over an unknown launch is still one real pending change. Only
    // null vs null is "nothing claimed", and '' vs '' is "the same known no-override".
    S.pickTable._internals.reset();
    const second = [];
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('old-eff-2', 'codex', null, 6, 'thread-old-eff')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' }),
      recordDiagnostic: (id, ev, d) => second.push({ id: id, ev: ev, d: d }),
    });
    assert.equal(S.pickTable.noteAdopted('old-eff-2', 'native', 'gpt-6-luna', pfakeSupervisor.owner('old-eff-2', 6, 'codex-cli', 'thread-old-eff'), null), true);
    await S.pickTable.refreshLive();
    assert.deepEqual(second.map((row) => row.d.effort), [''], 'a known no-override over an UNKNOWN applied effort is still a real pending change');
  });

  S.it('a malformed or inapplicable stored effort never claims a native-role override', () => {
    S.pickTable.configure({});
    const cases = [
      { id: 'row-bad-token', agent: 'codex', kind: 'native', effort: 'NOT A TOKEN' },
      { id: 'row-uppercase', agent: 'codex', kind: 'native', effort: 'High' },
      { id: 'row-oversize', agent: 'codex', kind: 'native', effort: 'x'.repeat(200) },
      { id: 'row-object', agent: 'codex', kind: 'native', effort: { evil: true } },
      { id: 'row-number', agent: 'codex', kind: 'native', effort: 7 },
      { id: 'row-claude', agent: 'claude', kind: 'native', effort: 'high' },
      { id: 'row-routed-claude', agent: 'claude', kind: 'routed', effort: 'high' },
      { id: 'row-unservable', agent: 'codex', kind: 'unservable', effort: 'high' },
      { id: 'row-historical', agent: 'codex', kind: 'native', effort: null },
    ];
    for (const c of cases) {
      const context = pfakeSupervisor.owner(c.id, 9, 'codex-cli', 'thread-' + c.id);
      const adopted = S.pickTable.adoptPersistedLaunch(c.id, {
        mirror: { getLaunch: () => ({ ctmSessionId: c.id, agent: c.agent, kind: c.kind, model: 'gpt-6-luna',
          source: 'session', origin: 'memda', effort: c.effort, process_generation: 9, harness: 'codex-cli',
          provider_thread_id: context.providerThreadId }) },
        ownerContext: context, isCurrentOwner: () => true,
      });
      assert.equal(adopted.projection.effort, null,
        `${c.id}: a malformed or inapplicable stored effort reads as UNKNOWN, never as a known override`);
      assert.equal(S.pickTable._internals.launchKinds.get(c.id).effort, null,
        `${c.id}: the seeded launch identity claims no role effort either`);
    }
    // The valid, applicable counterpart IS a claim (same shape: only the stored value differs).
    const good = pfakeSupervisor.owner('row-good', 9, 'codex-cli', 'thread-row-good');
    const ok = S.pickTable.adoptPersistedLaunch('row-good', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'row-good', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
        source: 'session', origin: 'memda', effort: 'high', process_generation: 9, harness: 'codex-cli',
        provider_thread_id: good.providerThreadId }) },
      ownerContext: good, isCurrentOwner: () => true,
    });
    assert.equal(ok.projection.effort, 'high');
    assert.equal(S.pickTable._internals.launchKinds.get('row-good').effort, 'high');
  });

  S.it('a stale owner cannot write launch identity, notices or entries', async () => {
    const { codexOwner, recorded } = effortFixture({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' });
    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'low', source: 'session' }, codexOwner);
    await S.pickTable.refreshLive();
    const notices = new Map(S.pickTable._internals.pendingNotices);
    const identity = { ...S.pickTable._internals.launchKinds.get('eff') };

    // A refresh whose listing is captured under the OLD owner must not advance notices or identity.
    S.pickTable.configure({
      listLiveLeadSessions: () => [pfakeSupervisor.live('eff', 'codex', null, 2, 'thread-eff')],
      resolveSubagentPick: async () => ({ kind: 'none', reason: 'vendor' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.refreshLive();
    assert.deepEqual(S.pickTable._internals.pendingNotices, notices, 'the notice memo is untouched by a stale owner');
    assert.deepEqual(S.pickTable._internals.launchKinds.get('eff'), identity, 'the launch identity is untouched by a stale owner');
    assert.equal(recorded.length, 1, 'no extra pending relaunch was reported');

    // A stale forget cannot clear the current owner's launch identity or notice memo either.
    await S.pickTable.forget('eff', pfakeSupervisor.owner('eff', 2, 'codex-cli', 'thread-eff'));
    assert.deepEqual(S.pickTable._internals.pendingNotices, notices);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('eff'), identity);
    await S.pickTable.forget('eff', codexOwner);
    assert.equal(S.pickTable._internals.pendingNotices.has('eff'), false, 'the exact owner forget clears the memo');
    assert.equal(S.pickTable._internals.launchKinds.has('eff'), false);
  });

  S.it('a return to the configured identity spends the notice, so the next change notifies again', async () => {
    const cxOwner = pfakeSupervisor.owner('rtc', 3, 'codex-cli', 'thread-rtc');
    const recorded = [];
    const codexNative = (effort) => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort, source: 'session' });
    const observe = (pick) => S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('rtc', 'codex', null, 3, 'thread-rtc')],
      resolveSubagentPick: async () => pick,
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    observe(codexNative('high'));   // desired B
    await S.pickTable.noteLaunch('rtc', codexNative('low'), cxOwner);   // configured A
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded.map((row) => row.d.effort), ['high'], 'B differs from the configured A: reported once');
    assert.equal(S.pickTable._internals.pendingNotices.has('rtc'), true);

    // Back to A: nothing is pending, and the earlier notice is SPENT (not merely silent).
    observe(codexNative('low'));
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded.map((row) => row.d.effort), ['high'], 'an observation that matches the launch is never pending');
    assert.equal(S.pickTable._internals.pendingNotices.has('rtc'), false, 'matching the configured identity clears the notice');

    // B again: now that the notice was spent, returning to B is a REAL transition and is reported again.
    observe(codexNative('high'));
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded.map((row) => row.d.effort), ['high', 'high'],
      'A -> B -> A -> B notifies on each real transition, exactly once each');
  });

  S.it('a routed Codex effort change needs a relaunch while its model re-target does not', async () => {
    const cxOwner = pfakeSupervisor.owner('r-eff', 2, 'codex-cli', 'thread-r-eff');
    const recorded = [];
    const routedCodex = (over) => ({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', routeId: 'r1', alias: 'r1',
      effort: 'low', source: 'session', metadataRevision: 'a'.repeat(64), ...over });
    const observe = (pick) => S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('r-eff', 'codex', null, 2, 'thread-r-eff')],
      resolveSubagentPick: async () => pick,
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });

    observe(routedCodex({}));
    await S.pickTable.noteLaunch('r-eff', routedCodex({}), cxOwner);
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [], 'the same routed target with the same role effort is not pending');

    // A routed model/alias change lands on the next request, not on a relaunch.
    observe(routedCodex({ model: 'glm-5', alias: 'r2' }));
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [], 'a routed re-target applies live and needs no relaunch');
    assert.equal(S.pickTable._internals.entries.get('r-eff').alias, 'r2', 'the live entry was re-targeted');

    // An effort change cannot apply live: the native-child role file is immutable, so it is pending once.
    observe(routedCodex({ model: 'glm-5', alias: 'r2', effort: 'high' }));
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [{ id: 'r-eff', ev: 'subagent-pick-pending-relaunch',
      d: { from: 'routed', to: 'routed', model: 'glm-5', effort: 'high' } }],
    'a routed role-effort change is reported exactly once');
  });

  S.it('a stale or same-generation conflicting launch is refused before any mutation', async () => {
    const cxOwner = pfakeSupervisor.owner('own', 5, 'codex-cli', 'thread-own-5');
    const codexNative = (effort) => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort, source: 'session' });
    S.pickTable.configure({ supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) } });
    assert.equal(await S.pickTable.noteLaunch('own', codexNative('low'), cxOwner), true);
    const identity = { ...S.pickTable._internals.launchKinds.get('own') };
    const notices = new Map(S.pickTable._internals.pendingNotices);
    const owners = new Map(S.pickTable._internals.owners);
    const epoch = S.pickTable._internals.mutationEpochs.get('own');

    const stderrChunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
    try {
      assert.equal(await S.pickTable.noteLaunch('own', codexNative('high'), pfakeSupervisor.owner('own', 4, 'codex-cli', 'thread-own-4')), false,
        'an older process generation is stale');
      assert.equal(await S.pickTable.noteLaunch('own', codexNative('high'), pfakeSupervisor.owner('own', 5, 'codex-cli', 'thread-other')), false,
        'the same generation must be the same provider thread');
      assert.equal(await S.pickTable.noteLaunch('own', codexNative('high'), pfakeSupervisor.owner('own', 5, 'claude-code', 'thread-own-5')), false,
        'the same generation must be the same harness');
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.ok(stderrChunks.some((line) => line.includes('DELEGATE_LAUNCH_STALE_GENERATION')), 'the stale refusal is REPORTed');
    assert.ok(stderrChunks.some((line) => line.includes('DELEGATE_LAUNCH_OWNER_CONFLICT')), 'the conflict refusal is REPORTed');
    assert.deepEqual(S.pickTable._internals.launchKinds.get('own'), identity, 'a refused launch writes no identity');
    assert.deepEqual(S.pickTable._internals.pendingNotices, notices, 'a refused launch writes no notice');
    assert.deepEqual(S.pickTable._internals.owners, owners, 'a refused launch does not move the owner');
    assert.equal(S.pickTable._internals.mutationEpochs.get('own'), epoch, 'a refused launch does not bump the mutation epoch');

    // Monotonic, not an equality lock: the NEXT lifetime replaces the owner.
    assert.equal(await S.pickTable.noteLaunch('own', codexNative('high'), pfakeSupervisor.owner('own', 6, 'codex-cli', 'thread-own-6')), true);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('own'),
      { kind: 'native', model: 'gpt-6-luna', effort: 'high', processGeneration: 6, harness: 'codex-cli', providerThreadId: 'thread-own-6' });
    assert.ok(S.pickTable._internals.mutationEpochs.get('own') > epoch);
  });

  S.it('noteAdopted refuses a stale or same-generation conflicting owner', () => {
    const cxOwner = pfakeSupervisor.owner('adopt-own', 7, 'codex-cli', 'thread-adopt-own');
    S.pickTable.configure({});
    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', cxOwner, 'low'), true);
    const identity = { ...S.pickTable._internals.launchKinds.get('adopt-own') };
    const epoch = S.pickTable._internals.mutationEpochs.get('adopt-own');

    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', pfakeSupervisor.owner('adopt-own', 6, 'codex-cli', 'thread-x'), 'high'), false);
    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', pfakeSupervisor.owner('adopt-own', 7, 'codex-cli', 'thread-other'), 'high'), false);
    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', pfakeSupervisor.owner('adopt-own', 7, 'claude-code', 'thread-adopt-own'), 'high'), false);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('adopt-own'), identity, 'a refused adoption seeds nothing');
    assert.equal(S.pickTable._internals.mutationEpochs.get('adopt-own'), epoch, 'a refused adoption does not bump the epoch');

    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', cxOwner, 'low'), true, 'the same owner re-seeds');
    assert.equal(S.pickTable.noteAdopted('adopt-own', 'native', 'gpt-6-luna', pfakeSupervisor.owner('adopt-own', 8, 'codex-cli', 'thread-8'), 'high'), true,
      'a newer generation replaces it');
    assert.equal(S.pickTable._internals.launchKinds.get('adopt-own').effort, 'high');
  });

  S.it('an invalid owner never bumps the epoch or cancels a live refresh', async () => {
    const cxOwner = pfakeSupervisor.owner('inv', 3, 'codex-cli', 'thread-inv');
    const codexNative = (effort) => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort, source: 'session' });
    const recorded = [];
    let release = null;
    let markStarted = null;
    const started = new Promise((resolve) => { markStarted = resolve; });
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('inv', 'codex', null, 3, 'thread-inv')],
      resolveSubagentPick: () => new Promise((resolve) => { release = () => resolve(codexNative('high')); markStarted(); }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    assert.equal(await S.pickTable.noteLaunch('inv', codexNative('low'), cxOwner), true);
    const epoch = S.pickTable._internals.mutationEpochs.get('inv');

    const refreshing = S.pickTable.refreshLive();
    await started;
    // An owner context with no providerThreadId is not a qualified launch owner at all, and neither
    // is a non-object: both are refused BEFORE any mutation, so the captured pass stays valid.
    assert.equal(await S.pickTable.noteLaunch('inv', { kind: 'none', reason: 'vendor' },
      { processGeneration: 3, harness: 'codex-cli' }), false);
    assert.equal(await S.pickTable.noteLaunch('inv', { kind: 'none', reason: 'vendor' }, 'not-an-owner'), false);
    assert.equal(S.pickTable._internals.mutationEpochs.get('inv'), epoch, 'an invalid owner never bumps the mutation epoch');
    release();
    await refreshing;
    assert.deepEqual(recorded, [{ id: 'inv', ev: 'subagent-pick-pending-relaunch',
      d: { from: 'native', to: 'native', model: 'gpt-6-luna', effort: 'high' } }],
    'the captured pass still landed: the refusals did not cancel the live refresh');

    // The SAME owner is still a legal launch, and it is what advances the epoch.
    assert.equal(await S.pickTable.noteLaunch('inv', codexNative('low'), cxOwner), true);
    assert.equal(S.pickTable._internals.mutationEpochs.get('inv'), epoch + 1);
  });

  S.it('an adopted row seeds the applied effort, so only a real difference is pending', async () => {
    const context = pfakeSupervisor.owner('adopt-eff', 5, 'codex-cli', 'thread-adopt-eff');
    const recorded = [];
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('adopt-eff', 'codex', null, 5, 'thread-adopt-eff')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    const adopted = S.pickTable.adoptPersistedLaunch('adopt-eff', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'adopt-eff', agent: 'codex', kind: 'native', model: 'gpt-6-luna', source: 'session',
        origin: 'memda', effort: 'high', process_generation: 5, harness: 'codex-cli', provider_thread_id: context.providerThreadId }) },
      ownerContext: context, isCurrentOwner: () => true, recordDiagnostic: () => {},
    });
    assert.deepEqual(adopted.projection,
      { kind: 'native', model: 'gpt-6-luna', effort: 'high', source: 'session', origin: 'memda', native_subagents: null });
    assert.deepEqual(S.pickTable._internals.launchKinds.get('adopt-eff'),
      { kind: 'native', model: 'gpt-6-luna', effort: 'high', ...context }, 'the adopted effort is the launch identity');
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [], 'a restored process that already applied this effort is not asked to relaunch');

    // The effort-only change to that SAME adopted identity is pending exactly once.
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('adopt-eff', 'codex', null, 5, 'thread-adopt-eff')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'low', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(recorded, [{ id: 'adopt-eff', ev: 'subagent-pick-pending-relaunch',
      d: { from: 'native', to: 'native', model: 'gpt-6-luna', effort: 'low' } }]);
  });

  S.it('a new generation resets the notice memo so its own change is reported', async () => {
    const { codexOwner, recorded } = effortFixture({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' });
    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'low', source: 'session' }, codexOwner);
    await S.pickTable.refreshLive();
    assert.equal(recorded.length, 1);
    assert.equal(S.pickTable._internals.pendingNotices.get('eff').processGeneration, 3);

    await S.pickTable.noteLaunch('eff', { kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'low', source: 'session' },
      pfakeSupervisor.owner('eff', 4, 'codex-cli', 'thread-eff-2'));
    assert.equal(S.pickTable._internals.pendingNotices.has('eff'), false, 'a launch spends the previous notice');
    S.pickTable.configure({
      supervisor: { pushLeadWorkerPicks: async () => ({ ok: true }) },
      listLiveLeadSessions: () => [pfakeSupervisor.live('eff', 'codex', null, 4, 'thread-eff-2')],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session' }),
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.equal(recorded.length, 2, 'the replacement generation reports its own effort change once');
    assert.equal(S.pickTable._internals.pendingNotices.get('eff').processGeneration, 4);
  });

  S.it('adoptPersistedLaunch projects the row, seeds the class, and publishes nothing', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const recorded = [];
    S.pickTable.configure({ supervisor: fs.supervisor });
    const progress = [];
    fs.supervisor.pushLeadWorkerPicks = async (picks) => { progress.push(picks.map((p) => Object.assign({}, p))); return { ok: true }; };
    const ownerContext = pfakeSupervisor.owner('s1');
    const row = { ctmSessionId: 's1', kind: 'routed', model: 'deepseek-x', source: 'session', origin: 'memda', reason: '', routeId: 'r1',
      process_generation: ownerContext.processGeneration, harness: ownerContext.harness, provider_thread_id: ownerContext.providerThreadId };
    const mirror = { getLaunch: () => row };

    const out = S.pickTable.adoptPersistedLaunch('s1', { mirror, ownerContext, isCurrentOwner: () => true,
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev, d }) });

    assert.deepEqual(out.projection, { kind: 'routed', model: 'deepseek-x', effort: null, source: 'session', origin: 'memda', native_subagents: null });
    assert.deepEqual(recorded, [{ id: 's1', ev: 'subagent-pick-adopted', d: { kind: 'routed', model: 'deepseek-x', source: 'session' } }]);
    assert.deepEqual(S.pickTable._internals.launchKinds.get('s1'), { kind: 'routed', model: 'deepseek-x', effort: null, ...ownerContext }, 'the launch class/model/effort seed is owner-scoped');
    assert.deepEqual(progress, [], 'adoption seeds in memory and never touches the proxy (the adoption refresh republishes)');

    // The seed is what makes the NEXT observed class change reportable against the launched kind.
    const nextRecorded = [];
    S.pickTable.configure({
      supervisor: fs.supervisor, listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: async () => ({ kind: 'none', reason: 'vendor' }),
      recordDiagnostic: (id, ev, d) => nextRecorded.push({ id: id, ev: ev, d: d }),
    });
    await S.pickTable.refreshLive();
    await S.pickTable.refreshLive();
    assert.deepEqual(nextRecorded, [{ id: 's1', ev: 'subagent-pick-pending-relaunch', d: { from: 'routed', to: 'none', model: '', effort: null } }],
      'the seeded launch class turns the first observed change into one relaunch diagnostic');
    assert.equal(S.pickTable._internals.entries.size, 0, 'a none pick publishes no entry');
  });

  S.it('persisted launch owner mismatch is not projected or seeded; legacy rows project without authority', () => {
    const context = pfakeSupervisor.owner('stale-adopt', 8);
    const mismatch = S.pickTable.adoptPersistedLaunch('stale-adopt', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'stale-adopt', kind: 'native', model: 'opus', source: 'session', origin: 'memda',
        process_generation: 7, harness: context.harness, provider_thread_id: context.providerThreadId }) },
      ownerContext: context, isCurrentOwner: () => true,
    });
    assert.equal(mismatch.projection, null);
    assert.equal(S.pickTable._internals.launchKinds.has('stale-adopt'), false);

    const legacy = S.pickTable.adoptPersistedLaunch('legacy-adopt', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'legacy-adopt', kind: 'native', model: 'haiku', source: 'default', origin: 'mirror',
        process_generation: null, harness: null, provider_thread_id: null }) },
      ownerContext: pfakeSupervisor.owner('legacy-adopt', 12, 'codex-cli', null), isCurrentOwner: () => true,
    });
    assert.deepEqual(legacy.projection, { kind: 'native', model: 'haiku', effort: null, source: 'default', origin: 'mirror', native_subagents: null },
      'an old row without the v50 column projects unknown effort, never a saved preference');
    assert.equal(S.pickTable._internals.launchKinds.has('legacy-adopt'), false, 'legacy history does not seed scoped launch authority');
  });

  S.it('recipe-less live host projects legacy launch history with null owner context only', () => {
    const legacy = S.pickTable.adoptPersistedLaunch('legacy-null-owner', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'legacy-null-owner', kind: 'native', model: 'haiku', source: 'default',
        origin: 'mirror', process_generation: null, harness: null, provider_thread_id: null }) },
      ownerContext: null, isCurrentOwner: () => true,
    });
    assert.deepEqual(legacy, { projection: { kind: 'native', model: 'haiku', effort: null, source: 'default', origin: 'mirror', native_subagents: null } });
    assert.equal(S.pickTable._internals.launchKinds.has('legacy-null-owner'), false,
      'a recipe-less live host can display legacy history without seeding authority');

    const invalid = S.pickTable.adoptPersistedLaunch('legacy-invalid-owner', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'legacy-invalid-owner', kind: 'none', model: '', source: '', origin: '',
        reason: 'vendor', process_generation: null, harness: null, provider_thread_id: null }) },
      ownerContext: 'invalid', isCurrentOwner: () => true,
    });
    assert.deepEqual(invalid, { projection: null }, 'non-object owner context is safely treated as unqualified legacy history');
  });

  S.it('adoption seeding invalidates a resolver pass captured before the synchronous adoption', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const context = pfakeSupervisor.owner('adopt-refresh-race', 4);
    let finishResolve;
    let startedResolve;
    const resolveStarted = new Promise((resolve) => { startedResolve = resolve; });
    const diagnostics = [];
    S.pickTable.configure({ supervisor: fs.supervisor, listLiveLeadSessions: () => [pfakeSupervisor.live('adopt-refresh-race', 'claude', null, 4)],
      resolveSubagentPick: () => new Promise((resolve) => { finishResolve = resolve; startedResolve(); }),
      recordDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }) });
    const refresh = S.pickTable.refreshLive();
    await resolveStarted;
    const adopted = S.pickTable.adoptPersistedLaunch('adopt-refresh-race', {
      mirror: { getLaunch: () => ({ ctmSessionId: 'adopt-refresh-race', kind: 'routed', model: 'deepseek-x', source: 'session',
        origin: 'memda', process_generation: 4, harness: 'claude-code', provider_thread_id: context.providerThreadId }) },
      ownerContext: context, isCurrentOwner: () => true,
    });
    assert.equal(adopted.projection.kind, 'routed');
    finishResolve({ kind: 'native', agent: 'claude', model: 'haiku', source: 'session' });
    await refresh;
    assert.deepEqual(S.pickTable._internals.launchKinds.get('adopt-refresh-race'), { kind: 'routed', model: 'deepseek-x', effort: null, ...context });
    assert.deepEqual(diagnostics, [], 'the pre-adoption observation cannot overwrite the captured launch truth');
  });

  S.it('a null, missing or throwing getLaunch is a clean null projection that seeds and records nothing', async () => {
    const recorded = [];
    const noRow = S.pickTable.adoptPersistedLaunch('s1', { mirror: { getLaunch: () => null }, ownerContext: pfakeSupervisor.owner('s1'),
      isCurrentOwner: () => true, recordDiagnostic: (id, ev, d) => recorded.push({ id, ev, d }) });
    assert.deepEqual(noRow, { projection: null });
    assert.equal(S.pickTable._internals.launchKinds.has('s1'), false, 'no row -> no seeded class');
    assert.deepEqual(recorded, []);

    const noMirror = S.pickTable.adoptPersistedLaunch('s2', { ownerContext: pfakeSupervisor.owner('s2'), isCurrentOwner: () => true,
      recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev, d }) });
    assert.deepEqual(noMirror, { projection: null });
    assert.equal(S.pickTable._internals.launchKinds.has('s2'), false);
    assert.deepEqual(recorded, []);

    const stderrChunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
    try {
      const broken = S.pickTable.adoptPersistedLaunch('s3', { mirror: { getLaunch: () => { throw new Error('mirror gone'); } },
        ownerContext: pfakeSupervisor.owner('s3'), isCurrentOwner: () => true, recordDiagnostic: (id, ev, d) => recorded.push({ id: id, ev, d }) });
      assert.deepEqual(broken, { projection: { kind: 'none', reason: 'read_failed' } }, 'a broken mirror remains distinct from an absent row');
      assert.equal(S.pickTable._internals.launchKinds.has('s3'), false);
      assert.deepEqual(recorded, [{ id: 's3', ev: 'subagent-pick-launch-read-failed', d: { reason: 'mirror_unavailable' } }]);
      assert.ok(stderrChunks.some((line) => line.includes('[subagent-pick-table] getLaunch failed session=s3')), 'the failure is REPORTed on stderr');
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  S.it('a none/read_failed row projects {kind:none, reason:read_failed} and a vendor none row projects null', async () => {
    const readFailed = S.pickTable.adoptPersistedLaunch('s1', { mirror: { getLaunch: () => ({ ctmSessionId: 's1', kind: 'none', model: '', source: '', origin: '', reason: 'read_failed', routeId: '',
      process_generation: 1, harness: 'claude-code', provider_thread_id: pfakeSupervisor.owner('s1').providerThreadId }) }, ownerContext: pfakeSupervisor.owner('s1'), isCurrentOwner: () => true });
    assert.deepEqual(readFailed.projection, { kind: 'none', reason: 'read_failed' }, 'a pick lost to a failed read is distinguishable from no pick at all');
    assert.equal(S.pickTable._internals.launchKinds.get('s1')?.kind, 'none');

    const vendorNone = S.pickTable.adoptPersistedLaunch('s2', { mirror: { getLaunch: () => ({ ctmSessionId: 's2', kind: 'none', model: '', source: '', origin: '', reason: 'vendor', routeId: '',
      process_generation: 1, harness: 'claude-code', provider_thread_id: pfakeSupervisor.owner('s2').providerThreadId }) }, ownerContext: pfakeSupervisor.owner('s2'), isCurrentOwner: () => true });
    assert.equal(vendorNone.projection, null, 'a resolved none is a bare null');
    assert.equal(S.pickTable._internals.launchKinds.get('s2')?.kind, 'none', 'the class is still seeded: the row exists');
  });

  // The refresh must survive a caller storm with a flapping Memda read and a mutation landing
  // mid-pass -- no throw escapes, the table ends on the last ok result, and single-flight keeps the
  // resolver passes at a worst case of one pass + one trailing pass, far under the N+1 bound.
  S.it('meta 50 concurrent refreshes with a flapping resolver and a mid-run launch never throw or flap the table', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    let calls = 0;
    let release = null;
    let okPasses = 0;
    let readFailedPasses = 0;
    S.pickTable.configure({
      supervisor: fs.supervisor,
      listLiveLeadSessions: () => [pfakeSupervisor.live('s1')],
      resolveSubagentPick: () => {
        calls += 1;
        const n = calls;
        if (n === 1) {
          readFailedPasses += 1;
          return new Promise((resolve) => { release = () => resolve({ kind: 'none', reason: 'read_failed', detail: 'stale pass' }); });
        }
        if (n === 2) {
          okPasses += 1;
          const value = pfakeSupervisor.routed('glm', 'r2');
          return Promise.resolve(value);
        }
        readFailedPasses += 1;
        return Promise.resolve({ kind: 'none', reason: 'read_failed', detail: 'alternating timeout' });
      },
    });

    const all = [];
    for (let i = 0; i < 50; i += 1) all.push(S.pickTable.refreshLive());
    assert.equal(typeof release, 'function', 'the first pass reached the resolver synchronously');
    // A mutation that lands while the first pass is parked. The fence is shut and a pass is in flight, so
    // this EXTERNAL publish awaits that pass (its release push carries the entry) rather than resolving
    // early -- start it WITHOUT awaiting, since nothing can release the pass until release() below.
    const launched = S.pickTable.noteLaunch('s1', pfakeSupervisor.routed('deepseek-x', 'r1'), pfakeSupervisor.owner('s1'));
    release();
    await Promise.all(all);
    await launched;

    assert.equal(S.pickTable._internals.entries.size, 1, 'exactly one live entry survived the storm');
    assert.deepEqual(Array.from(S.pickTable._internals.entries.values()),
      [{ ctmSessionId: 's1', processGeneration: 1, harness: 'claude-code', revision: 2, alias: 'r2', model: 'glm',
        effort: undefined, metadataRevision: 'a'.repeat(64) }],
      'the table ends on the last ok result, not on the transient read failure');
    assert.ok(okPasses >= 1 && readFailedPasses >= 1, 'the resolver really did flap (ok=' + okPasses + ', read_failed=' + readFailedPasses + ')');
    assert.ok(calls <= 2, 'single-flight: ' + calls + ' resolver passes for 50 concurrent callers (doc bound N+1 = 51)');
    assert.equal(readFailedPasses >= 1 && S.pickTable._internals.entries.size, 1, 'a read_failed pass never flaps the entry away');
  });
});