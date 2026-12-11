'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const SESSION_ID = 's1';



test('a failed same-owner refresh keeps the accepted gateway rows unchanged and retries only in a new view', async () => {
  // The stale-if-error seam at the public row/footer level: the accepted gateway rows survive a
  // failed refresh IDENTICALLY (same row keys — never an emptied, relabelled or freshly-verified group),
  // the footer never claims a walk is pending, the current view burns its one attempt, and only a new
  // view retries. No new UI phrase is invented here: the dedicated "stale" qualifier has no public
  // seam yet (root/controller pick the wording), so this pins the observable retained-snapshot contract.
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), () => Promise.reject(new Error('memda down')), makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS],
  });
  const lead = S.leadTabOf(env);
  assert.deepEqual(S.routedGroupIds(await lead.loadRows()), [], 'the first read has no gateway group yet');
  await S.settleTurns();
  const accepted = await lead.loadRows();
  const acceptedKeys = S.rootArray(accepted.groups.find((g) => g.id === 'routed:deepseek').rows).map((r) => r.key);
  assert.equal(accepted.footer, '4 native · 1 via gateway');
  assert.equal(env.catalogWalks(), 1);

  env.Session.invalidateCatalog();
  const failed = await lead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2, 'the refresh walked once');
  assert.deepEqual(S.rootArray(failed.groups.find((g) => g.id === 'routed:deepseek').rows).map((r) => r.key), acceptedKeys,
    'the very rows that were accepted are still offered');
  assert.equal(failed.footer, '4 native · 1 via gateway', 'the footer still counts the retained catalog');
  assert.doesNotMatch(String(failed.footer), /loading gateway models/,
    'a retained catalog is never presented as a pending walk');
  assert.equal((await lead.loadRows()).footer, '4 native · 1 via gateway', 'and this view never re-walks');
  assert.equal(env.catalogWalks(), 2, 'its one attempt is burned');

  const freshView = S.leadTabOf(env);
  const reopened = await freshView.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 3, 'a genuinely new view retries once');
  assert.ok(reopened, 'the new view resolves');
  assert.deepEqual(S.routedGroupIds(await freshView.loadRows()), ['routed:deepseek'], 'and paints the gateway rows again');
});

test('an invalidated failed-view mark does not suppress the next generation\u2019s walk in the same view', async () => {
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => Promise.reject(new Error('memda down')), makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS],
  });
  const lead = S.leadTabOf(env);
  assert.match((await lead.loadRows()).footer, /loading gateway models/);
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1);
  assert.equal((await lead.loadRows()).footer, '4 native · gateway models unavailable (memda down)');
  assert.equal(env.catalogWalks(), 1, 'one view burns one attempt; its own reload never re-walks');

  // The failed-view mark belonged to the OLD generation/operation, so the new one may try in this view.
  env.Session.invalidateCatalog();
  const reloaded = await lead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2, 'the new generation walks in the same view');
  assert.deepEqual(S.routedGroupIds(await lead.loadRows()), ['routed:deepseek'], 'and its catalog is applied');
  assert.equal(reloaded.groups.length > 0, true);
});

test('publishing a new provider thread on the same session slot retires the old view\u2019s accepted reads', async () => {
  const session = S.knownOwnerSession(S.ownerTuple());
  const heldA = makeOpencode.deferredReply();
  const heldWalkA = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    sessions: [session],
    walks: [() => heldWalkA.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => heldA.promise, S.CHANGED_DEFAULT_OPTIONS],
  });
  const firstLead = S.leadTabOf(env);
  const firstLoad = firstLead.loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 1, 'the first view reads its own native snapshot');
  // The real Lead tab reaches the shared catalog only after the native options answer is accepted;
  // these cases must not require speculative parallel reads.
  heldA.ok(S.CLAUDE_OPTIONS);
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1, 'the routed walk starts once the native snapshot is accepted');
  heldWalkA.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));
  await S.settleTurns();
  assert.equal(S.defaultRowValue(await firstLoad), 'opus');

  // The same CTM id and agent on a DIFFERENT provider thread: a different physical owner, so the
  // replaced owner's caches, rows and in-flight reads cannot serve the new one.
  const nextOwner = S.ownerTuple({ providerSessionId: 'thread-b', processGeneration: 1 });
  Object.assign(session, { model_owner: nextOwner, model_observation_health: S.observationHealthOf(nextOwner) });
  const secondLead = S.leadTabOf(env);
  const second = await secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the new provider thread reads its own native snapshot');
  assert.equal(env.catalogWalks(), 2, 'and walks its own catalog rather than reusing the old owner\u2019s rows');
  assert.equal(S.defaultRowValue(second), 'sonnet', 'the new owner sees the changed configured default');
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'never the replaced owner\u2019s gateway rows');
  assert.deepEqual(S.writesIn(env), []);
});

test('legacy and explicit-unknown observation owners still read private model details and write nothing', async () => {
  // A legacy payload (no typed authority at all) and an explicit-unknown owner are both READ-ONLY
  // contexts: the picker still renders their rows. Nothing here may flip them into a blanket pause —
  // The Apply precondition is a separate mutation boundary.
  for (const session of [S.plainSession(), S.unknownOwnerSession()]) {
    const env = makeOpencode.makeCatalogStubEnv({
      sessions: [session],
      walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
      options: [S.CLAUDE_OPTIONS],
    });
    const control = env.createControl(SESSION_ID);
    env.dom.doc.body.appendChild(control);
    const pop = await S.openSessionPicker(env, control);
    assert.ok(pop, 'the picker opens for an unknown/legacy observation owner');
    assert.deepEqual(S.popoverRowLabels(pop).slice(0, 4), ['Opus', 'Sonnet', 'Haiku', 'Opus 5']);
    assert.equal(pop.byClass('memda-model-config').length > 0, true, 'the detail pane renders');
    assert.doesNotMatch(pop.textContent, /Private model access is paused/);
  }
});

test('the same session slot on a new provider thread retires the old context, view and cache', () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const context = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(context, 'the known owner captures a context');
  const view = fixture.life.createView(context);
  const cache = fixture.life.cache(context, 'catalog');
  assert.ok(cache, 'the owner context carries its own caches');
  cache.accepted = 'A';
  let disposedWith = null;
  assert.equal(fixture.life.registerDisposer(context, (reason) => { disposedWith = reason; }), true);

  fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-b' })));
  const next = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(next, 'the new provider thread captures its own context');
  assert.notEqual(next, context, 'a different provider thread is a different owner');
  assert.equal(fixture.life.current(context), false, 'the replaced thread is not current');
  assert.equal(fixture.life.viewCurrent(view), false, 'the replaced thread\u2019s view is retired with it');
  assert.equal(fixture.life.cache(context, 'catalog'), null, 'its caches are unusable');
  assert.equal(disposedWith, 'replaced', 'the replaced owner\u2019s disposers ran exactly once');
  assert.equal(fixture.life.active().length, 1, 'never two live contexts for one slot');
});

test('process generation 0 is a valid owner and a generation change is a different owner', () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-a', processGeneration: 0 })) });
  const generation0 = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(generation0, 'generation 0 is a real, known owner');
  assert.equal(fixture.life.current(generation0), true);

  fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-a', processGeneration: 1 })));
  const generation1 = fixture.life.capture(SESSION_ID, 'claude');
  assert.notEqual(generation1, generation0, 'a replaced provider process is a different owner');
  assert.equal(fixture.life.current(generation0), false);
  assert.equal(fixture.life.active().length, 1);

  // Repeated same-slot replacements never accumulate contexts or leave an old one revivable.
  for (let generation = 2; generation <= 4; generation += 1) {
    fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-a', processGeneration: generation })));
    fixture.life.capture(SESSION_ID, 'claude');
  }
  assert.equal(fixture.life.active().length, 1);
  assert.equal(fixture.life.current(generation1), false);
});

test('an explicit null, a malformed tuple and a foreign-agent tuple each retire the known owner', () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const known = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(fixture.life.current(known), true);

  // (a) A present, explicit null: the producer cannot establish an owner. The old KNOWN owner is gone,
  // while the unknown context itself stays usable for private read-only details.
  fixture.setSession(S.unknownOwnerSession());
  const unknown = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(unknown, 'an explicit-unknown owner still captures a read-only context');
  assert.equal(fixture.life.current(known), false, 'an explicit null cannot preserve the old known owner');

  // (b) A malformed tuple (no process generation) is an unknown owner too, never a secret match.
  fixture.setSession(S.knownOwnerSession(S.ownerTuple()));
  const known2 = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(fixture.life.current(known2), true);
  const malformed = S.ownerTuple();
  delete malformed.processGeneration;
  fixture.setSession(S.plainSession({ model_owner: malformed, model_observation_health: S.observationHealthOf(S.ownerTuple()) }));
  const afterMalformed = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(afterMalformed);
  assert.equal(fixture.life.current(known2), false, 'a malformed tuple cannot preserve the old known owner');

  // (c) A tuple whose agent contradicts the session slot is not this owner.
  fixture.setSession(S.knownOwnerSession(S.ownerTuple()));
  const known3 = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(fixture.life.current(known3), true);
  fixture.setSession(S.plainSession({
    model_owner: S.ownerTuple({ agentType: 'codex' }), model_observation_health: S.observationHealthOf(S.ownerTuple({ agentType: 'codex' })),
  }));
  const afterForeign = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(afterForeign);
  assert.equal(fixture.life.current(known3), false, 'a foreign-agent tuple cannot preserve this slot\u2019s known owner');
  assert.equal(fixture.life.active().length, 1);
});

test('legacy-omitted, explicit-unknown and known owners are three distinct descriptors', () => {
  assert.equal(S.codingSessionModelPresentation.modelAuthority(S.plainSession()), null, 'legacy-omitted carries no descriptor at all');
  const unknown = S.codingSessionModelPresentation.modelAuthority(S.unknownOwnerSession());
  assert.ok(unknown, 'explicit-unknown is a PRESENT descriptor');
  assert.equal(unknown.owner, null, 'with no owner');
  const known = S.codingSessionModelPresentation.modelAuthority(S.knownOwnerSession(S.ownerTuple()));
  assert.ok(known && known.owner, 'the known owner is the presenter\u2019s own four-tuple');
  assert.deepEqual(known.owner, S.ownerTuple(), 'copied, detached and exact');
  assert.equal(known.current, true, 'the fixture health is a current observation');

  // A legacy context is its own descriptor: installing a known owner later retires it rather than
  // silently upgrading the legacy context into known ownership.
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.plainSession() });
  const legacy = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(fixture.life.current(legacy), true);
  fixture.setSession(S.knownOwnerSession(S.ownerTuple()));
  const knownContext = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(fixture.life.current(legacy), false, 'legacy-omitted never quietly becomes the known owner');
  assert.equal(fixture.life.current(knownContext), true);
  assert.equal(fixture.life.active().length, 1);
});

test('a late response from a replaced owner cannot run, request or verify', async () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const replaced = fixture.life.capture(SESSION_ID, 'claude');
  fixture.setRequestReply(() => Promise.resolve({ ok: true, status: 200, body: { rows: [1] } }));
  fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-b' })));
  const current = fixture.life.capture(SESSION_ID, 'claude');
  assert.notEqual(current, replaced);

  const lateRequest = await fixture.life.request(replaced, 'GET', '/api/sessions/s1/lead-model/options');
  assert.equal(lateRequest.privatePaused, true, 'a replaced owner\u2019s late read is paused');
  assert.equal(fixture.calls.requests, 0, 'it never reaches the transport');
  const lateRun = await fixture.life.run(replaced, () => { fixture.calls.runs += 1; return Promise.resolve({ items: [] }); });
  assert.equal(lateRun.privatePaused, true, 'and its late catalog walk is paused');
  assert.equal(fixture.calls.runs, 0);
  assert.equal(await fixture.life.verify(replaced), false);

  // The current owner still reads normally (the retirement is ownership, not a blanket pause).
  const live = await fixture.life.request(current, 'GET', '/api/sessions/s1/lead-model/options');
  assert.equal(live.ok, true);
  assert.equal(fixture.calls.requests, 1);
});

test('a tuple naming another CTM session cannot preserve this slot\u2019s owner', async () => {
  // The settled presenter already refuses an owner whose ctmSessionId contradicts the surface it
  // arrived on, so such a tuple can only ever be an explicit unknown — and an unknown never preserves
  // a known owner.
  const foreignTuple = S.ownerTuple({ ctmSessionId: 's2' });
  const foreignSession = S.plainSession({ model_owner: foreignTuple, model_observation_health: S.observationHealthOf(foreignTuple) });
  const foreignDescriptor = S.codingSessionModelPresentation.modelAuthority(foreignSession);
  assert.ok(foreignDescriptor, 'the descriptor is PRESENT (an explicit unknown), never legacy-omitted');
  assert.equal(foreignDescriptor.owner, null,
    'a foreign-CTM-session tuple resolves to no owner');
  assert.equal(S.codingSessionModelPresentation.modelAuthority(S.knownOwnerSession(S.ownerTuple())).owner.ctmSessionId, SESSION_ID,
    'while the slot\u2019s own tuple keeps its session id');

  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const known = fixture.life.capture(SESSION_ID, 'claude');
  const view = fixture.life.createView(known);
  assert.equal(fixture.life.current(known), true);

  fixture.setSession(foreignSession);
  const afterForeignSession = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(afterForeignSession, 'the slot still captures a read-only context for the unknown owner');
  assert.notEqual(afterForeignSession, known, 'a foreign-CTM-session tuple is not the same owner');
  assert.equal(fixture.life.current(known), false, 'it cannot preserve the known owner');
  assert.equal(fixture.life.viewCurrent(view), false, 'nor its view');
  assert.equal(await fixture.life.verify(known), false, 'nor a fresh verification');
  assert.equal(fixture.life.active().length, 1, 'and it never accumulates contexts');
});

test('an operation that settles after its owner changed is suppressed, never applied', async () => {
  // Every segment enters the transport under a KNOWN owner A, changes the descriptor while the read is
  // held, and only then releases A's unabortable result. The fixture never listens to the abort signal,
  // so a paused result can only come from the ownership check itself (aborting is optional cleanup,
  // never the correctness proof).
  async function heldReadRace(nextSession) {
    const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
    const ownerA = fixture.life.capture(SESSION_ID, 'claude');
    const gate = makeOpencode.deferredReply();
    fixture.setRequestReply(() => gate.promise);
    const pendingRead = fixture.life.request(ownerA, 'GET', '/api/sessions/s1/lead-model/options');
    await S.settleTurns();
    assert.equal(fixture.calls.requests, 1, 'the read really entered the transport under owner A');
    assert.equal(gate.settled, false, 'and is still in flight');
    fixture.setSession(nextSession);
    const ownerB = fixture.life.capture(SESSION_ID, 'claude');
    assert.notEqual(ownerB, ownerA, 'the changed descriptor is a different owner');
    gate.ok({ rows: [{ value: 'claude-opus-5' }] });   // A\u2019s late settlement arrives now
    const settled = await pendingRead;
    return { fixture, ownerA, ownerB, settled };
  }

  // (a) known A -> known B on a new provider thread.
  const newThread = await heldReadRace(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-b' })));
  assert.equal(newThread.settled.privatePaused, true, 'a settlement after the replacement is suppressed, never returned');
  assert.equal(newThread.settled.ok, false, 'and is not handed back as a success');
  assert.equal(newThread.fixture.life.cache(newThread.ownerA, 'leadOptions'), null,
    'and the replaced owner installs no cache for it');

  // (b) known A -> a generation-only replacement on the SAME provider thread.
  const newGeneration = await heldReadRace(S.knownOwnerSession(S.ownerTuple({ processGeneration: 1 })));
  assert.equal(newGeneration.settled.privatePaused, true, 'a provider-process replacement suppresses it too');

  // (c) known A -> an explicit null (the producer cannot establish an owner) -> known again.
  const explicitNull = await heldReadRace(S.unknownOwnerSession());
  assert.equal(explicitNull.settled.privatePaused, true, 'an explicit null suppresses the old settlement');
  assert.ok(explicitNull.ownerB, 'while the unknown descriptor keeps its own read-only context');
  explicitNull.fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-c' })));
  const knownAgain = explicitNull.fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(explicitNull.fixture.life.current(explicitNull.ownerB), false,
    'a later known owner retires the unknown context instead of reviving the old operation');
  assert.equal(explicitNull.fixture.life.current(explicitNull.ownerA), false);
  assert.equal(explicitNull.fixture.life.active().length, 1);
  assert.ok(knownAgain);

  // (d) The same race through the catalog-walk path, whose settlement runs the operation verifier: a
  // walk that resolves with a catalog, a null (no client) or a private-paused answer installs nothing
  // for the replaced owner. The walk promise resolves from the work callback, unreachable by an abort.
  async function heldWalkRace(settleWith) {
    const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
    const ownerA = fixture.life.capture(SESSION_ID, 'claude');
    const gate = makeOpencode.deferredReply();
    let preflight = null;
    const pendingWalk = fixture.life.run(ownerA, (operation) => {
      preflight = operation.verifyCurrent();
      return gate.promise;
    });
    await S.settleTurns();
    assert.equal(await preflight, true, 'the walk started with a genuine proof under owner A');
    fixture.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-b' })));
    fixture.life.capture(SESSION_ID, 'claude');
    gate.resolve(settleWith);                          // A\u2019s late settlement
    const settled = await pendingWalk;
    return { fixture, ownerA, settled };
  }

  const lateCatalog = await heldWalkRace({ items: [{ catalog_id: 'zai|glm-5-3' }], first: { providers: [] } });
  assert.equal(lateCatalog.settled.privatePaused, true, 'a late walk settlement is suppressed');
  assert.equal(lateCatalog.settled.items, undefined, 'and its catalog is never handed back');
  assert.equal(lateCatalog.fixture.life.cache(lateCatalog.ownerA, 'catalog'), null, 'nor installed as a cache');
  const lateNull = await heldWalkRace(null);
  assert.equal(lateNull.settled.privatePaused, true, 'an old null settlement is inert too');
  const latePaused = await heldWalkRace({ ok: false, status: 0, body: { code: 'private_state_paused' }, privatePaused: true });
  assert.equal(latePaused.settled.privatePaused, true, 'and an old private-paused settlement stays paused');
  assert.equal(latePaused.fixture.life.cache(latePaused.ownerA, 'catalog'), null, 'with nothing installed for the old owner');
});

test('a health-only partial or restored update keeps the same owner; an absent row keeps the captured owner', () => {
  const owner = S.ownerTuple();
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(owner) });
  const context = fixture.life.capture(SESSION_ID, 'claude');
  const view = fixture.life.createView(context);
  const cache = fixture.life.cache(context, 'leadOptions');
  cache.accepted = 'opus';

  // Health is an observation about the SAME owner (never `health.current`): partial, then restored.
  fixture.setSession(S.plainSession({ model_owner: owner, model_observation_health: S.observationHealthOf(owner, 'partial', 'scan_partial') }));
  const afterPartial = fixture.life.capture(SESSION_ID, 'claude');
  assert.equal(afterPartial, context, 'a partial health update is not a new owner');
  assert.equal(fixture.life.current(context), true);
  assert.equal(fixture.life.viewCurrent(view), true, 'its view and paint survive');
  assert.equal(fixture.life.cache(context, 'leadOptions').accepted, 'opus', 'and so does the accepted snapshot');

  fixture.setSession(S.plainSession({ model_owner: owner, model_observation_health: S.observationHealthOf(owner, 'restored', 'restored') }));
  assert.equal(fixture.life.capture(SESSION_ID, 'claude'), context, 'a restored health update is not a new owner either');
  assert.equal(fixture.life.current(context), true);

  // The existing contract: a temporarily missing session row retains the captured owner.
  fixture.dropSession(SESSION_ID);
  assert.equal(fixture.life.current(context), true, 'a temporary missing row keeps the captured owner');
  assert.equal(fixture.life.viewCurrent(view), true);

  // A genuine private lease revocation still retires it.
  fixture.revokeLease();
  assert.equal(fixture.life.current(context), false, 'a revoked lease retires the context');
  assert.equal(fixture.life.viewCurrent(view), false);
});

test('opening, switching tabs, refreshing, closing and reopening a warm picker writes nothing', async () => {
  const env = makeOpencode.makeCatalogStubEnv({ walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)], options: [S.CLAUDE_OPTIONS] });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);
  const pop = await S.openSessionPicker(env, control);
  env.dom.dispatch(pop.byRole('tab')[1], 'click');
  await S.settleTurns();
  const delegatePop = S.popoverOf(env);
  S.clickNode(S.popoverRefreshOf(delegatePop));
  await S.settleTurns(5);
  env.dom.dispatch(S.popoverOf(env).byRole('tab')[0], 'click');
  await S.settleTurns();
  makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Escape');
  await S.settleTurns();
  assert.equal(S.popoverOf(env), undefined, 'the popover closed');
  const reopened = await S.openSessionPicker(env, control);
  assert.ok(reopened, 'the warm picker reopens');
  assert.deepEqual(S.popoverRowLabels(reopened).slice(0, 4), ['Opus', 'Sonnet', 'Haiku', 'Opus 5'],
    'a recreated warm popover paints the accepted snapshot');
  assert.deepEqual(S.writesIn(env), [], 'no tab switch, Refresh, close or reopen posts a model change or a delegate preference');
});

// ===================================================================
// The production-read corrections: the six bugs found by reading the production
// code, pinned here as focused REAL-MODULE regressions — the real private-model-lifetime module, the
// real picker buildTabs/loadRows/Refresh/invalidateCatalog path and the real generic popover. Nothing in
// these cases manufactures cache state, coerces a VM-realm array through production code, or hardcodes a
// phrase not yet settled (the 'Cached' badge below is the chosen wording).
// ===================================================================

test('a bare legacy session whose agent is swapped cannot keep the old agent\u2019s context', () => {
  // A legacy payload carries no typed authority, so the ONLY owner signal is the session slot itself:
  // the row's actual agent must be re-read on every ownership check (never assumed from the capture).
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.plainSession({ agentType: 'claude' }) });
  const claude = fixture.life.capture(SESSION_ID, 'claude');
  assert.ok(claude, 'the legacy Claude row captures a context');
  const view = fixture.life.createView(claude);
  const cache = fixture.life.cache(claude, 'leadOptions');
  cache.accepted = 'opus';
  assert.equal(fixture.life.current(claude), true);

  fixture.setSession(S.plainSession({ agentType: 'codex' }));   // the same slot now runs another agent
  assert.equal(fixture.life.current(claude), false, 'the row\u2019s actual agent is re-checked, not assumed');
  assert.equal(fixture.life.viewCurrent(view), false, 'its view is retired with it');
  assert.equal(fixture.life.cache(claude, 'leadOptions'), null, 'and its caches are unusable');
  const codex = fixture.life.capture(SESSION_ID, 'codex');
  assert.ok(codex, 'the Codex caller gets its own context');
  assert.notEqual(codex, claude, 'never the retired Claude context');
  assert.equal(fixture.life.current(codex), true);
  assert.equal(fixture.life.active().length, 1, 'one context per slot');

  // The existing contract still holds: a genuinely absent row keeps the captured descriptor…
  fixture.dropSession(SESSION_ID);
  assert.equal(fixture.life.current(codex), true, 'a temporary missing row keeps the captured owner');
  // …while a swap back is a replacement again.
  fixture.setSession(S.plainSession({ agentType: 'claude' }));
  assert.equal(fixture.life.current(codex), false, 'a swap back is a replacement too');
});

test('a disposed view\u2019s pending native read never gates the next view', async () => {
  const heldNative = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({ walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)], options: [() => heldNative.promise, S.CLAUDE_OPTIONS] });
  const first = env.Session.buildTabs(SESSION_ID, 'claude');
  const firstLoad = first.tabs.find((t) => t.id === 'lead').loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 1, 'the first view started its own native read');
  assert.equal(env.catalogWalks(), 0, 'and no walk while its native reply is still held');

  // The user closes that popover while the read is in flight: the view is disposed.
  env.Session.disposeTabs(first, 'replaced');
  // The disposed caller is never awaited here: the contract is that nothing gates on it, not that it
  // stays pending. Its own promise is inert either way and never rejects. Crucially, the held reply is
  // still UNRELEASED: a never-settling read owned by a dead view must not gate the next view.
  firstLoad.catch(() => {});

  // The next view must run its OWN read instead of joining the disposed view's pending operation.
  const second = env.Session.buildTabs(SESSION_ID, 'claude');
  const secondLead = second.tabs.find((t) => t.id === 'lead');
  const rows = await secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2, 'the new view reads the native options for itself');
  assert.equal(S.defaultRowValue(rows), 'opus', 'and paints its own accepted snapshot');
  assert.equal(env.catalogWalks(), 1, 'its walk starts once its own native snapshot is accepted');
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'and its own catalog is applied');

  // Only now does the disposed view's answer arrive — and it stays inert.
  heldNative.ok(S.CLAUDE_OPTIONS);
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1, 'the disposed view\u2019s late answer starts no walk of its own');
  assert.equal(S.defaultRowValue(await secondLead.loadRows()), 'opus', 'and never repaints the live view');
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'whose catalog is unchanged');
});

test('a disposed view\u2019s pending catalog walk never gates the next view', async () => {
  const heldWalk = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => heldWalk.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS],
  });
  env.Session.invalidateCatalog();
  const first = env.Session.buildTabs(SESSION_ID, 'claude');
  const firstLoad = first.tabs.find((t) => t.id === 'lead').loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1, 'the first view started its own walk');

  env.Session.disposeTabs(first, 'replaced');          // the popover closes with that walk still held
  firstLoad.catch(() => {});

  const second = env.Session.buildTabs(SESSION_ID, 'claude');
  const secondLead = second.tabs.find((t) => t.id === 'lead');
  const rows = await secondLead.loadRows();
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 2, 'the new view starts its own walk instead of joining the disposed one');
  heldWalk.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));   // the disposed view\u2019s late answer is ignored
  await S.settleTurns();
  assert.equal(S.defaultRowValue(rows), 'opus', 'the new view kept its own native snapshot');
  assert.deepEqual(S.routedGroupIds(await secondLead.loadRows()), ['routed:deepseek'], 'and its own catalog, never the disposed view\u2019s');
});

test('a superseded read settlement is inert \u2014 no warm old paint and no reload', async () => {
  const heldSuperseded = makeOpencode.deferredReply();
  const thirdAnswer = { ...S.CLAUDE_OPTIONS, cli_default: { value: 'haiku', source: 'claude-settings' } };
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldSuperseded.promise, thirdAnswer],
  });
  assert.equal(S.defaultRowValue(await S.leadTabOf(env).loadRows()), 'opus', 'a warm accepted snapshot exists for this owner');
  await S.settleTurns();

  env.Session.invalidateCatalog();
  const supersededLead = S.leadTabOf(env);
  const supersededLoad = supersededLead.loadRows();    // read 2, held
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 2);
  env.Session.invalidateCatalog();                     // that read is superseded before it settles
  heldSuperseded.ok(S.CHANGED_DEFAULT_OPTIONS);      // its late answer arrives anyway
  const superseded = await supersededLoad;
  await S.settleTurns(6);
  assert.equal(env.nativeOptionsReads(), 2, 'an ignored settlement never re-reads');
  assert.equal(S.defaultRowValue(superseded), null, 'and never falls back to the warm old-generation snapshot');
  assert.deepEqual(S.rootArray(superseded.groups), [], 'so the superseded view paints no rows');

  // The current generation still reads its own fresh snapshot (no inherited staleness).
  assert.equal(S.defaultRowValue(await S.leadTabOf(env).loadRows()), 'haiku', 'the current generation reads the newest snapshot');
  await S.settleTurns();
  assert.equal(env.nativeOptionsReads(), 3);
  assert.deepEqual(S.writesIn(env), []);
});

test('a cold native failure is bounded \u2014 one read per view and generation, no GET loop', async () => {
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => Promise.reject(new Error('options down'))],
  });
  const lead = S.leadTabOf(env);
  const failed = await lead.loadRows();
  await S.settleTurns(6);
  assert.equal(env.nativeOptionsReads(), 1, 'a cold failure issues exactly one native read');
  assert.ok(failed.error, 'and surfaces the typed error rather than a silent empty success');
  assert.equal(env.catalogWalks(), 0, 'a failed native read never starts a catalog walk');

  await lead.loadRows();
  await S.settleTurns(6);
  assert.equal(env.nativeOptionsReads(), 1, 'the same view never loops on its failed read');

  const next = S.leadTabOf(env);
  assert.ok(await next.loadRows());
  await S.settleTurns(6);
  assert.equal(env.nativeOptionsReads(), 2, 'a genuinely new view may retry exactly once');
});

test('the Cached badge marks retained stale native rows only, and clears on acceptance', async () => {
  const heldNext = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNext.promise],
  });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);
  const first = await S.openSessionPicker(env, control);
  const footerText = first.byClass('memda-model-source-note')[0].textContent;
  assert.equal(env.catalogWalks(), 1);
  assert.equal(S.optionTagTexts(first, 'Haiku').includes('Cached'), false, 'an accepted native snapshot carries no Cached badge');
  assert.equal(S.optionTagTexts(first, 'DeepSeek V4.1 Flash').includes('Cached'), false, 'nor does its current catalog');
  makeOpencode.key(env.dom, S.searchOf(first), 'Escape');
  await S.settleTurns();

  // A new view re-reads the native snapshot: while that read is held, the retained native rows are the
  // stale ones and must say so, while the still-current routed catalog must not.
  const second = await S.openSessionPicker(env, control);
  assert.equal(env.nativeOptionsReads(), 2);
  assert.equal(S.optionTagTexts(second, 'Haiku').includes('Cached'), true, 'the retained native row is marked Cached');
  const cachedTag = S.popoverOptionNode(second, 'Haiku').byClass('memda-model-tag').find((t) => t.textContent === 'Cached');
  assert.equal(cachedTag.title, 'Refresh to verify these model options', 'with the settled badge wording');
  assert.equal(S.optionTagTexts(second, 'DeepSeek V4.1 Flash').includes('Cached'), false,
    'an independently current routed catalog is never marked stale');
  // The stale qualifier marks the stale READ's rows, never an independent current model observation.
  assert.equal(S.rootArray(S.tagTextsOfRowWithTag(second, 'Current')).includes('Cached'), false,
    'the row carrying Current is never badged Cached');
  assert.equal(second.byClass('memda-model-source-note')[0].textContent, footerText, 'the footer text is unchanged while stale');

  heldNext.ok(S.CHANGED_DEFAULT_OPTIONS);
  await S.settleTurns();
  const settled = S.popoverOf(env);
  assert.equal(S.optionTagTexts(settled, 'Sonnet').includes('Cached'), false, 'the accepted new value clears the badge');
  assert.equal(settled.byClass('memda-model-source-note')[0].textContent, footerText, 'and the footer text is still unchanged');
  assert.equal(env.nativeOptionsReads(), 2, 'acceptance issued no extra read');
  assert.deepEqual(S.writesIn(env), []);
});

test('the Cached badge marks retained stale routed rows only, and clears on acceptance', async () => {
  const heldWalk = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), () => heldWalk.promise],
    options: [S.CLAUDE_OPTIONS],
  });
  const control = env.createControl(SESSION_ID);
  env.dom.doc.body.appendChild(control);
  const first = await S.openSessionPicker(env, control);
  const footerText = first.byClass('memda-model-source-note')[0].textContent;
  assert.equal(S.optionTagTexts(first, 'DeepSeek V4.1 Flash').includes('Cached'), false);
  makeOpencode.key(env.dom, S.searchOf(first), 'Escape');
  await S.settleTurns();

  // The catalog is invalidated: the new view re-reads native options (accepted, unbadged) and holds its
  // walk, so the RETAINED routed rows are the stale ones.
  env.Session.invalidateCatalog();
  const second = await S.openSessionPicker(env, control);
  assert.equal(env.catalogWalks(), 2, 'the invalidated view walks');
  assert.equal(S.optionTagTexts(second, 'DeepSeek V4.1 Flash').includes('Cached'), true, 'the retained routed row is marked Cached');
  assert.equal(S.optionTagTexts(second, 'Haiku').includes('Cached'), false, 'the accepted native snapshot is not');
  assert.equal(S.rootArray(S.tagTextsOfRowWithTag(second, 'Current')).includes('Cached'), false,
    'the row carrying Current is never badged Cached');
  assert.equal(second.byClass('memda-model-source-note')[0].textContent, footerText, 'the footer text is unchanged while stale');

  heldWalk.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));
  await S.settleTurns();
  const settled = S.popoverOf(env);
  assert.equal(S.optionTagTexts(settled, 'GLM 5.3').includes('Cached'), false, 'the accepted new catalog clears the badge');
  assert.equal(settled.byClass('memda-model-source-note')[0].textContent, footerText, 'and the footer text is still unchanged');
  assert.equal(env.catalogWalks(), 2, 'acceptance issued no extra walk');
  assert.deepEqual(S.writesIn(env), []);
});

// ===================================================================
// The final source review, including the late addendum: owner replacement is irreversible, the read coordinator's accepted receipt
// must carry its own `isCurrent()` closure, a disposed view is never "fresh", and the Delegate aggregate
// may not fall back to warm data after a superseded refresh. All cases drive the REAL
// private-model-lifetime module and the REAL picker path — no consumer emulation, no private-cache
// inspection, no test helper standing in for a module API.
// ===================================================================

test('an observed owner replacement never revives the old context, even if the original owner returns', () => {
  const ownerA = S.ownerTuple();
  const ownerB = S.ownerTuple({ providerSessionId: 'thread-b', processGeneration: 1 });
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(ownerA) });
  const contextA = fixture.life.capture(SESSION_ID, 'claude');
  const viewA = fixture.life.createView(contextA);
  const cacheA = fixture.life.cache(contextA, 'leadOptions');
  cacheA.accepted = 'A';
  let disposedWith = null;
  fixture.life.registerDisposer(contextA, (reason) => { disposedWith = reason; });
  assert.equal(fixture.life.current(contextA), true);

  // The same slot is OBSERVED on owner B: the old context is not current any more…
  fixture.setSession(S.knownOwnerSession(ownerB));
  assert.equal(fixture.life.current(contextA), false, 'the replaced owner is not current once B is observed');
  assert.equal(fixture.life.viewCurrent(viewA), false, 'its view is retired with it');
  assert.equal(fixture.life.cache(contextA, 'leadOptions'), null, 'and its cache is unusable');
  // …and restoring owner A BEFORE any capture of B cannot revive it: the replacement is irreversible,
  // unlike a genuinely absent row. (Capturing B first would already retire A in the current code and
  // hide the bug this case exists to pin.)
  fixture.setSession(S.knownOwnerSession(ownerA));
  assert.equal(fixture.life.current(contextA), false, 'a restored owner A never revives the retired context');
  assert.equal(fixture.life.viewCurrent(viewA), false, 'nor its view');
  assert.equal(fixture.life.cache(contextA, 'leadOptions'), null, 'nor its cache');
  const contextA2 = fixture.life.capture(SESSION_ID, 'claude');
  assert.notEqual(contextA2, contextA, 'the restored owner gets a NEW context, never the retired one');
  assert.equal(fixture.life.current(contextA2), true, 'the new context is current');
  assert.equal(fixture.life.active().length, 1, 'one live context per slot');
  assert.equal(disposedWith, 'replaced', 'the replaced context\u2019s disposers ran exactly once');

  // Independent control: a fixture that really is on owner B captures a live, current context of its own.
  const otherSlot = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(ownerB) });
  const contextB = otherSlot.life.capture(SESSION_ID, 'claude');
  assert.ok(contextB, 'a genuine owner-B row captures its own context');
  assert.equal(otherSlot.life.current(contextB), true, 'and that context is current on its own row');
  assert.equal(otherSlot.life.active().length, 1);
});

test('an accepted read receipt carries an isCurrent() closure that follows its own legitimacy', async () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const context = fixture.life.capture(SESSION_ID, 'claude');
  const view = fixture.life.createView(context);
  const viewToken = fixture.life.viewToken(view);
  const readSpec = (start) => ({ name: 'leadOptions', view, viewToken, shared: false, start });
  // The final contract: BOTH the outer reads.read result AND the settled read.pending receipt carry
  // their own isCurrent(), tied to their own captured operation/view/generation/revision/context.
  const readOnce = async () => {
    const read = fixture.life.reads.read(context, readSpec(() => Promise.resolve({ value: { rows: [1] } })));
    assert.equal(typeof read.isCurrent, 'function', 'the outer read result exposes isCurrent()');
    const settled = await read.pending;
    assert.equal(typeof settled.isCurrent, 'function', 'the settled pending receipt exposes its own isCurrent()');
    return { read, settled };
  };

  // (a) accepted -> both objects current.
  const accepted = await readOnce();
  assert.equal(accepted.read.isCurrent(), true, 'true once its own snapshot has been accepted');
  assert.equal(accepted.settled.isCurrent(), true, 'and the settled receipt agrees');

  // (b) a global invalidation (the exported facade) ends both.
  fixture.life.reads.bump();
  const afterGlobalBump = await readOnce();
  assert.equal(afterGlobalBump.read.isCurrent(), true, 'the new generation\u2019s accepted snapshot is current');
  assert.equal(afterGlobalBump.settled.isCurrent(), true);
  assert.equal(accepted.read.isCurrent(), false, 'the superseded generation\u2019s read result is not');
  assert.equal(accepted.settled.isCurrent(), false, 'nor its settled receipt');

  // (c) a context-scoped refresh ends only that owner\u2019s currency.
  // Reuse the accepted generation's receipt: another read here is a cache hit with no pending promise.
  const afterScopedBump = afterGlobalBump;
  fixture.life.reads.bump(context);
  assert.equal(afterScopedBump.read.isCurrent(), false, 'an explicit Refresh retires the read result');
  assert.equal(afterScopedBump.settled.isCurrent(), false, 'and its settled receipt');

  // (d) disposing the view ends it too.
  const afterDispose = await readOnce();
  fixture.life.disposeView(view, 'closed');
  assert.equal(afterDispose.read.isCurrent(), false, 'a closed view can never be current again');
  assert.equal(afterDispose.settled.isCurrent(), false);
});

test('a receipt is not current after its source owner drifts or a later operation replaces it', async () => {
  // (a) source-owner drift, on its own fixture.
  const drifted = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const driftContext = drifted.life.capture(SESSION_ID, 'claude');
  const driftView = drifted.life.createView(driftContext);
  const driftRead = drifted.life.reads.read(driftContext, {
    name: 'leadOptions', view: driftView, viewToken: drifted.life.viewToken(driftView), shared: false,
    start: () => Promise.resolve({ value: { rows: [1] } }),
  });
  const driftSettled = await driftRead.pending;
  assert.equal(driftRead.isCurrent(), true);
  assert.equal(driftSettled.isCurrent(), true);
  drifted.setSession(S.knownOwnerSession(S.ownerTuple({ providerSessionId: 'thread-b' })));
  assert.equal(driftRead.isCurrent(), false, 'a drifted source owner retires the read result');
  assert.equal(driftSettled.isCurrent(), false, 'and its settled receipt');

  // (b) a later operation replaces it even before that operation settles. This uses an INDEPENDENT fresh
  // fixture: a drifted/invalid context is never a valid subject for this assertion.
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const context = fixture.life.capture(SESSION_ID, 'claude');
  const firstView = fixture.life.createView(context);
  const firstRead = fixture.life.reads.read(context, {
    name: 'leadOptions', view: firstView, viewToken: fixture.life.viewToken(firstView), shared: false,
    start: () => Promise.resolve({ value: { rows: [2] } }),
  });
  const firstSettled = await firstRead.pending;
  assert.equal(firstRead.isCurrent(), true);
  assert.equal(firstSettled.isCurrent(), true);

  // A non-shared read of the SAME physical owner in ANOTHER live view, with its transport held.
  const heldB = makeOpencode.deferredReply();
  const secondView = fixture.life.createView(context);
  const secondRead = fixture.life.reads.read(context, {
    name: 'leadOptions', view: secondView, viewToken: fixture.life.viewToken(secondView), shared: false,
    start: () => heldB.promise,
  });
  assert.equal(typeof secondRead.isCurrent, 'function');
  assert.equal(heldB.settled, false, 'B is genuinely still in flight');
  assert.equal(firstRead.isCurrent(), false, 'a later operation replaces the earlier read result before B settles');
  assert.equal(firstSettled.isCurrent(), false, 'and its settled receipt');

  heldB.resolve({ value: { rows: [3] } });   // a coordinator result is { value }, never an HTTP body
  const secondSettled = await secondRead.pending;
  assert.equal(secondRead.isCurrent(), true, 'the successor is current once its own snapshot is accepted');
  assert.equal(secondSettled.isCurrent(), true, 'and so is its settled receipt');
  assert.equal(firstRead.isCurrent(), false, 'the superseded receipt stays retired');
});

test('reads.fresh is false for a disposed view and true only for its own live accepted snapshot', async () => {
  const fixture = makeOpencode.makeLifetimeFixture({ session: S.knownOwnerSession(S.ownerTuple()) });
  const context = fixture.life.capture(SESSION_ID, 'claude');
  const view = fixture.life.createView(context);
  const other = fixture.life.createView(context);
  const read = fixture.life.reads.read(context, {
    name: 'catalog', view, viewToken: fixture.life.viewToken(view), shared: false,
    start: () => Promise.resolve({ value: { items: [] } }),
  });
  await S.settleTurns();
  assert.ok(read);
  assert.equal(fixture.life.reads.fresh(context, 'catalog', view), true, 'its own live accepted snapshot is fresh');
  assert.equal(fixture.life.reads.fresh(context, 'catalog', other), false, 'another view\u2019s snapshot is not fresh for this view');
  fixture.life.disposeView(view, 'closed');
  assert.equal(fixture.life.reads.fresh(context, 'catalog', view), false, 'a disposed view is never fresh');
});

test('the Cached badge never lands on a Delegate prefs row, while stale option rows are badged', async () => {
  const heldNative = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNative.promise],
    prefs: [S.VENDOR_PREFS],   // vendor pref: native Sonnet, so that row is the saved-pick fact
  });
  const tabs = env.Session.buildTabs(SESSION_ID, 'claude');
  const delegate = tabs.tabs.find((t) => t.id === 'delegate');
  // The renderer's OWN view controller: with it, the Delegate tab keeps its warm native/catalog paint
  // while its refresh is in flight and uses the reload seam instead of blocking on its own read.
  const reloads = [];
  const ctl = { reload: () => reloads.push(reloads.length + 1) };
  const first = await delegate.loadRows(ctl);
  await S.settleTurns();
  const sameAsLeadRow = (built) => S.rowsOf(built).find((r) => r.data && r.data.lane === 'inherit');
  assert.ok(sameAsLeadRow(first), 'the Delegate native group leads with Same as lead');
  assert.equal(S.rowsOf(first).some(S.hasCachedBadge), false, 'an accepted Delegate snapshot carries no Cached badge');

  env.Session.invalidateCatalog();
  let resolved = false;
  const refreshedLoad = delegate.loadRows(ctl).then((rows) => { resolved = true; return rows; });
  refreshedLoad.catch(() => {});   // never an unhandled rejection if an assertion below fails first
  await S.settleTurns(6);
  try {
    assert.equal(resolved, true,
      'with the renderer ctl the warm Delegate paint resolves while its own refresh is still held');
    const second = await refreshedLoad;
    await S.settleTurns();
    assert.equal(heldNative.settled, false, 'and its refresh genuinely never settled');
    assert.ok(S.rowsOf(second).some(S.hasCachedBadge), 'the retained stale native option rows are badged');
    const nativeOptionRow = S.rowsOf(second).find((r) => r.data && r.data.lane === 'native' && !r.current);
    assert.ok(nativeOptionRow, 'a stale native option row exists');
    assert.equal(S.hasCachedBadge(nativeOptionRow), true, 'and it carries the settled Cached badge');
    // The independent facts are never qualified: Same as lead and every current/pref-selected row.
    assert.equal(S.hasCachedBadge(sameAsLeadRow(second)), false, 'Same as lead is never badged Cached');
    assert.equal(S.rowsOf(second).filter((r) => r.current).every((r) => !S.hasCachedBadge(r)), true,
      'no current/pref-selected row is badged Cached');

    heldNative.ok(S.CHANGED_DEFAULT_OPTIONS);       // released only now
    await S.settleTurns(6);
    const settledLoad = await delegate.loadRows(ctl);
    await S.settleTurns();
    assert.equal(S.rowsOf(settledLoad).some(S.hasCachedBadge), false, 'the accepted new value clears the badge');
    assert.equal(env.nativeOptionsReads(), 2, 'acceptance issued no extra native read');
    assert.deepEqual(S.writesIn(env), []);
  } finally {
    heldNative.ok(S.CLAUDE_OPTIONS);                    // never strand the held reply when the RED assertion fails
  }
});

test('a superseded Delegate refresh returns inert rows and never updates its warm options or prefs', async () => {
  const heldNative = makeOpencode.deferredReply();
  const heldWalk = makeOpencode.deferredReply();
  const prefsB = {
    effective: { lane: 'native', model: 'haiku', source: 'vendor' },
    ladder: [{ rung: 'session', value: null }, { rung: 'default', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'haiku' } }],
  };
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), () => heldWalk.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNative.promise, S.CHANGED_DEFAULT_OPTIONS],
    prefs: [S.VENDOR_PREFS, prefsB],
  });
  const tabs = env.Session.buildTabs(SESSION_ID, 'claude');
  const delegate = tabs.tabs.find((t) => t.id === 'delegate');
  try {
    // A warm accepted Delegate snapshot for this view (its own native options + private prefs).
    const warm = await delegate.loadRows();
    await S.settleTurns();
    assert.equal(S.rowsOf(warm).filter((r) => r.current).map((r) => r.label).includes('Sonnet'), true,
      'the vendor pref selects Sonnet in the warm snapshot');

    // A refresh starts and is genuinely HELD on both reads (an entered signal, never inferred).
    env.Session.invalidateCatalog();
    const supersededLoad = delegate.loadRows();
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 2, 'the refresh entered its own native read');
    assert.equal(env.catalogWalks(), 2, 'and its own walk');
    assert.equal(heldNative.settled, false, 'the native reply is still in flight');
    assert.equal(heldWalk.settled, false, 'and so is the walk');

    // Both are superseded before they settle, then the current generation is answered plainly.
    env.Session.invalidateCatalog();
    const successor = await delegate.loadRows();
    await S.settleTurns();
    assert.equal(S.rowsOf(successor).filter((r) => r.current).map((r) => r.label).includes('Haiku'), true,
      'the successor paints the CURRENT private prefs (Haiku)');

    // The superseded operation settles late: inert rows, never the warm snapshot it captured.
    heldNative.ok(S.CLAUDE_OPTIONS);
    heldWalk.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));
    const superseded = await supersededLoad;
    await S.settleTurns(6);
    assert.deepEqual(S.rootArray(superseded.groups), [], 'a superseded Delegate refresh paints no rows');
    assert.equal(S.defaultRowValue(superseded), null, 'and never falls back to its warm native options');
    assert.equal(env.nativeOptionsReads(), 3, 'and it never re-reads');
    // The live view still shows the current generation's prefs and catalog, untouched by the late operation.
    const after = await delegate.loadRows();
    await S.settleTurns();
    assert.equal(S.rowsOf(after).filter((r) => r.current).map((r) => r.label).includes('Haiku'), true,
      'the live view keeps the current private prefs');
    assert.deepEqual(S.routedGroupIds(after), ['routed:deepseek'], 'and never adopts the superseded walk\u2019s catalog');
    assert.equal(env.nativeOptionsReads(), 3, 'no extra read from the late settlement');
    assert.deepEqual(S.writesIn(env), [], 'and zero model/delegate writes');
  } finally {
    heldNative.ok(S.CLAUDE_OPTIONS);       // release every gate even when an assertion above fails
    heldWalk.resolve(makeOpencode.catalogWalk(S.LEAD_CATALOG));
  }
});

test('a genuine current native failure with an available catalog still renders the private Delegate prefs', async () => {
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [() => Promise.reject(new Error('options down'))],
    prefs: [S.VENDOR_PREFS],
  });
  const tabs = env.Session.buildTabs(SESSION_ID, 'claude');
  const delegate = tabs.tabs.find((t) => t.id === 'delegate');
  const built = await delegate.loadRows();
  await S.settleTurns(6);
  assert.equal(env.delegatePrefReads(), 1, 'the private delegate prefs were still read');
  assert.equal(env.nativeOptionsReads(), 1, 'exactly one native attempt, no loop');
  assert.ok(S.rowsOf(built).length > 0, 'the Delegate tab still renders rows from its own private reads');
  assert.deepEqual(S.routedGroupIds(built), ['routed:deepseek'], 'the available catalog is served');
  const pausedRow = JSON.stringify(built);
  assert.equal(pausedRow.includes('Private model access is paused'), false, 'a genuine current failure is not a private pause');
  assert.deepEqual(S.writesIn(env), []);
});

test('an inert older Delegate load cannot clear the successor banner selection', async () => {
  const heldNative = makeOpencode.deferredReply();
  const heldWalk = makeOpencode.deferredReply();
  const pick = { lane: 'routed', model: 'deepseek-v4p1-flash', route_id: 'p-ds',
    identity_id: 'deepseek/v4p1-flash', display: 'DeepSeek V4.1 Flash' };
  const prefs = { effective: { ...pick, source: 'session' },
    ladder: [{ rung: 'session', value: pick }, { rung: 'default', value: null },
      { rung: 'vendor', value: S.VENDOR_PREFS.effective }] };
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG), () => heldWalk.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNative.promise, S.CHANGED_DEFAULT_OPTIONS],
    prefs: [S.VENDOR_PREFS, prefs],
  });
  const delegate = env.Session.buildTabs(SESSION_ID, 'claude').tabs.find((tab) => tab.id === 'delegate');
  try {
    await delegate.loadRows();
    env.Session.invalidateCatalog();
    const oldLoad = delegate.loadRows();
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 2);
    assert.equal(env.catalogWalks(), 2);
    assert.equal(heldNative.settled, false);
    assert.equal(heldWalk.settled, false);
    env.Session.invalidateCatalog();
    const successor = await delegate.loadRows();
    const current = S.rowsOf(successor).find((row) => row.current && row.data.lane === 'routed');
    assert.ok(current, 'the successful successor has a real selected routed row');
    const selected = [];
    const selectBanner = () => {
      const banner = delegate.banner({ selectKey: (key) => selected.push(key) });
      S.clickNode(banner.byClass('ctm-delegate-strip-link')[0]);
    };
    selectBanner();
    assert.deepEqual(selected, [current.key], 'positive control: the real banner resolves the routed row');
    heldNative.ok(S.CLAUDE_OPTIONS);
    heldWalk.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));
    const ignored = await oldLoad;
    await S.settleTurns(6);
    assert.deepEqual(S.rootArray(ignored.groups), []);
    selectBanner();
    assert.deepEqual(selected, [current.key, current.key],
      'the late inert completion preserves the successor lookup without a repair reload');
    assert.equal(env.nativeOptionsReads(), 3);
    assert.deepEqual(S.writesIn(env), []);
  } finally {
    heldNative.ok(S.CLAUDE_OPTIONS);
    heldWalk.resolve(makeOpencode.catalogWalk(S.LEAD_CATALOG));
  }
});