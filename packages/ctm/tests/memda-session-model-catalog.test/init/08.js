'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const SESSION_ID = 's1';
const OPENCODE_FRESH_FOOTER = 'Restarts OpenCode on the new model. Nothing has been sent yet, so nothing is lost.';
const OPENCODE_RESUME_FOOTER = 'Restarts OpenCode on the new model and continues this conversation.';
const OPENCODE_UNKNOWN_FOOTER = 'CTM could not read this OpenCode version, so switching is off.';
const OPENCODE_SESSION_ACTION = 'Use for this session';



test('an ignored settlement never asks its view to reload, while an owned accepted one does once', async () => {
  const heldSuperseded = makeOpencode.deferredReply();
  const heldOwned = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [() => heldSuperseded.promise, makeOpencode.catalogWalk(S.LEAD_CATALOG), () => heldOwned.promise],
    options: [S.CLAUDE_OPTIONS],
  });
  // The REAL tab is handed the view controller the renderer would pass, so the notification contract is
  // observed at the picker's own seam instead of a copied production function.
  const reloads = [];
  const ctl = { reload: () => reloads.push(reloads.length + 1) };
  const supersededLead = S.leadTabOf(env);
  const supersededLoad = supersededLead.loadRows(ctl);
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 1, 'the view started its own walk');
  const beforeIgnoredWalk = reloads.length; // the accepted native read may already have notified

  env.Session.invalidateCatalog();                     // that walk is superseded before it settles
  heldSuperseded.resolve(makeOpencode.catalogWalk(S.SECOND_CATALOG));
  await supersededLoad;
  await S.settleTurns(6);
  assert.equal(reloads.length, beforeIgnoredWalk, 'an ignored settlement never reloads its view');
  // The superseded walk resolved with the Z.ai catalog; the current generation walks for itself and
  // takes its own (DeepSeek) answer, which proves the ignored result was never adopted.
  await supersededLead.loadRows();
  await S.settleTurns();
  assert.deepEqual(S.routedGroupIds(await supersededLead.loadRows()), ['routed:deepseek'],
    'a later read of the current generation walks for its own answer');
  assert.equal(env.catalogWalks(), 2);

  env.Session.invalidateCatalog();                     // this current generation now starts a walk too
  const ownedLead = S.leadTabOf(env);
  const ownedLoad = ownedLead.loadRows(ctl);
  await S.settleTurns();
  assert.equal(env.catalogWalks(), 3, 'the owned view walks while its rows are pending');
  await ownedLoad;
  await S.settleTurns(6);
  const beforeOwnedWalk = reloads.length;
  heldOwned.resolve(makeOpencode.catalogWalk(S.LEAD_CATALOG));
  await S.settleTurns(6);
  assert.equal(reloads.length, beforeOwnedWalk + 1, 'an owned accepted walk notifies its view exactly once');
});

// ===================================================================
// The settled read must notify the ACTIVE ROLE.
//
// The read coordinator coalesces ONE notification per read OPERATION, but the renderers hand a
// DIFFERENT ctl object to each tab's loadRows on every load (desktop: `ctlFor(tab)` per `load`;
// phone: `ctlFor(tab, sheet)`, whose `reload` is inert unless that tab is the selected one). Lead and
// Delegate share the picker's ONE lifetime view of the owner, so a warm Lead read that starts an
// operation and is then joined by the Delegate role must not let the Lead's ctl claim the operation's
// only notification: the ACTIVE role is the one that has to re-render, or it keeps painting the
// retained (Cached) rows it already had. These cases drive the REAL picker seam with one ctl per role,
// so "who was notified" is observed instead of emulated — no copied notification coordinator and no
// private cache read.
// ===================================================================
S.tabsOf = (env) => env.Session.buildTabs(SESSION_ID, 'claude').tabs;
// One renderer controller per ROLE, shaped like the renderers' own ctlFor(tab): `reload()` re-runs that
// tab's own loadRows with a FRESH ctl object (exactly what both renderers do on a reload) and records
// the rows that repaint produced. The cap turns any re-notify loop into a visible reload count instead
// of a hung test.
S.roleCtl = (tab, limit = 4) => {
  const ctl = {
    reloads: 0,
    paints: [],
    reload: function reload() {
      ctl.reloads += 1;
      if (ctl.reloads > limit) return;
      ctl.paints.push(Promise.resolve(tab.loadRows({ reload })));
    },
  };
  return ctl;
};
// The Delegate native group's model values in paint order (the '' row is 'Same as lead'). The CLI-default
// row moves to position 1, so a CHANGED configured default is visible here without reading a private field.
S.delegateNativeModels = (built) => S.rowsOf(built)
  .filter((r) => r.data && r.data.lane === 'native').map((r) => r.data.model);

test('a Lead read held across a role switch notifies the active Delegate once and hands it the fresh native rows', async () => {
  const heldNative = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNative.promise],
  });
  try {
    // The owner already has an accepted native snapshot and one completed (shared) catalog walk.
    await S.leadTabOf(env).loadRows();
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 1, 'the first view read the native options once');
    assert.equal(env.catalogWalks(), 1, 'and walked the catalog once');

    // A genuinely NEW view of the SAME owner: its Lead read is held open, and the completed same-owner
    // catalog is reused, so no unrelated walk notification is in play while the role handoff happens.
    const tabs = S.tabsOf(env);
    const lead = tabs.find((t) => t.id === 'lead');
    const delegate = tabs.find((t) => t.id === 'delegate');
    const leadCtl = S.roleCtl(lead);
    const delegateCtl = S.roleCtl(delegate);
    const leadPaint = await lead.loadRows(leadCtl);
    await S.settleTurns();
    assert.equal(env.nativeOptionsReads(), 2, 'the new view starts its own native read');
    assert.equal(heldNative.settled, false, 'and that read is genuinely still in flight');
    assert.equal(env.catalogWalks(), 1, 'the completed same-owner walk is reused, never re-walked for a new view');
    assert.equal(leadCtl.reloads, 0, 'nothing has settled yet');
    assert.ok(S.rowsOf(leadPaint).length > 0, 'the retained snapshot paints at once');
    assert.equal(S.rowsOf(leadPaint).some(S.hasCachedBadge), true, 'and is visibly the retained snapshot');

    // The role switch: the Delegate joins the SAME pending native read in the SAME view, with its OWN
    // renderer ctl. Its retained snapshot paints immediately; only the settlement can refresh it.
    const delegatePaint = await delegate.loadRows(delegateCtl);
    await S.settleTurns();
    assert.equal(env.nativeOptionsReads(), 2, 'the Delegate joins the pending read instead of issuing a duplicate GET');
    assert.equal(env.catalogWalks(), 1, 'and adds no walk of its own');
    assert.equal(heldNative.settled, false, 'the shared native read is still held');
    assert.equal(delegateCtl.reloads, 0, 'and has notified nobody yet');
    assert.deepEqual(S.delegateNativeModels(delegatePaint), ['opus', 'sonnet', 'haiku'],
      'the retained native snapshot paints immediately (the first configured default)');
    assert.equal(S.rowsOf(delegatePaint).some(S.hasCachedBadge), true, 'and is visibly the retained (Cached) snapshot');

    // The held read settles with the CHANGED configured default: the ACTIVE Delegate is the role that has
    // to be notified, and its own repaint is what consumes the fresh native rows.
    heldNative.ok(S.CHANGED_DEFAULT_OPTIONS);
    await S.settleTurns(8);
    await Promise.all(delegateCtl.paints);
    assert.equal(delegateCtl.reloads, 1, 'the active Delegate role is notified exactly once');
    assert.ok(leadCtl.reloads <= 1, 'a legitimate inactive-Lead notification may occur, but never more than once');
    const repainted = await delegateCtl.paints[0];
    assert.deepEqual(S.delegateNativeModels(repainted), ['sonnet', 'opus', 'haiku'],
      'the repaint consumed the FRESH native options (the changed configured default)');
    assert.equal(S.rowsOf(repainted).some(S.hasCachedBadge), false, 'and is no longer a retained snapshot');
    assert.equal(env.nativeOptionsReads(), 2, 'the notified repaint issues no extra native GET');
    assert.equal(env.catalogWalks(), 1, 'nor a walk');
    assert.deepEqual(S.writesIn(env), [], 'and writes nothing');
  } finally {
    heldNative.ok(S.CLAUDE_OPTIONS);   // never strand the held reply if an assertion above fails
  }
});

test('two renderer controllers on the same role and view coalesce to one reload', async () => {
  const heldNative = makeOpencode.deferredReply();
  const env = makeOpencode.makeCatalogStubEnv({
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.CLAUDE_OPTIONS, () => heldNative.promise],
  });
  try {
    await S.leadTabOf(env).loadRows();
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 1);
    assert.equal(env.catalogWalks(), 1);
    const delegate = S.tabsOf(env).find((t) => t.id === 'delegate');
    const firstCtl = S.roleCtl(delegate);
    const secondCtl = S.roleCtl(delegate);
    const firstPaint = await delegate.loadRows(firstCtl);
    await S.settleTurns();
    assert.equal(env.nativeOptionsReads(), 2, 'the Delegate role starts its view\u2019s native read');
    assert.equal(heldNative.settled, false, 'and it is genuinely still in flight');
    assert.equal(S.rowsOf(firstPaint).some(S.hasCachedBadge), true, 'the retained snapshot paints while the read is held');

    // A second reader of the SAME role and view (a re-render, a retry) joins the same pending read with
    // its OWN ctl object — object identity is never the coalescing key, so this must not add a reload.
    const secondPaint = await delegate.loadRows(secondCtl);
    await S.settleTurns();
    assert.equal(env.nativeOptionsReads(), 2, 'the second read joins the pending GET');
    assert.equal(firstCtl.reloads + secondCtl.reloads, 0, 'neither controller is notified while the read is held');
    assert.equal(S.rowsOf(secondPaint).some(S.hasCachedBadge), true);

    heldNative.ok(S.CHANGED_DEFAULT_OPTIONS);
    await S.settleTurns(8);
    assert.equal(firstCtl.reloads + secondCtl.reloads, 1,
      'one role and view coalesces to exactly ONE reload, whichever ctl object joined the operation');
    assert.equal(env.nativeOptionsReads(), 2, 'and the coalesced reload issues no extra native GET');
    assert.equal(env.catalogWalks(), 1, 'nor a walk');
    assert.deepEqual(S.writesIn(env), [], 'and writes nothing');
  } finally {
    heldNative.ok(S.CLAUDE_OPTIONS);   // never strand the held reply if an assertion above fails
  }
});

// ===================================================================
// The client half (the settled conditional protocol): a Lead Apply
// submits the EXACT options snapshot THIS view read — its detached four-field `expected_owner` plus
// `expected_intent_revision` — never a newer recomputed owner, never a value synthesized from local
// model_id / model_state / a generic counter, and never the response's target/predicted owner. A
// missing, malformed or `owner_not_ready` snapshot disables the Lead Apply (a direct `onApply` writes
// nothing too), a retained snapshot is not applicable until this view accepts its own read, and a typed
// 409 clears the snapshot, refetches only this owner's options through the renderer's own reload and
// never retries by itself. Everything is observed at the real picker/lifetime seam.
// ===================================================================
S.INTENT_OWNER = Object.freeze({ ...S.CLAUDE_OPTIONS.expected_owner });
// A full, validated intent document for a revision >= 1 (the server's own consistency rule: revision 0
// is the `{revision: 0, intent: null}` pair, a later revision carries its nine-field document).
S.intentBody = (revision, over = {}) => ({
  revision, selection: 'sonnet', selectionKind: 'alias', routeId: null, effort: 'high',
  authority: 'ctm-action', evidenceId: 'initial:1:' + 'a'.repeat(64),
  userActionId: '9f0c2b7a-0000-4000-8000-000000000001', changedAtMs: 1760000000000, ...over,
});
S.intentOptions = (over = {}) => ({ ...S.CLAUDE_OPTIONS, intent_revision: 0, intent: null, action_state: 'ready', ...over });
// The EXACT approved public body (mirrors the server's own ACTION_KEYS whitelist): anything else would
// be a private context/lease/approval leak or an unapproved authority field.
S.ALLOWED_KEYS = Object.freeze(['client_request_id', 'effort', 'expected_intent_revision', 'expected_owner', 'model_id', 'route_id', 'scope']);
S.unapprovedKeys = (body) => Object.keys(body).filter((key) => !S.ALLOWED_KEYS.includes(key));
S.intentSession = (over = {}) => S.claudeSession({
  model_owner: { ...S.INTENT_OWNER },
  model_observation_health: S.observationHealthOf({ ...S.INTENT_OWNER }),
  ...over,
});
S.applyActionOf = (tab, id = 'session') => tab.actions.find((action) => action.id === id);
S.applyDisabledOf = (tab, row, id = 'session') => {
  const action = S.applyActionOf(tab, id);
  return typeof action.disabled === 'function' ? !!action.disabled(row) : !!action.disabled;
};
S.rowNamed = (built, label) => S.rowsOf(built).find((row) => row.label === label);
// The renderer's own path: `detail(row)` pins this tab's view target, then the tab's own Apply runs.
S.directApply = (tab, row, actionId = 'session') => { tab.detail(row, null); return tab.onApply(row, actionId); };

test('pure error formatting has no private runtime dependency', () => {
  const module = { exports: {} };
  vm.runInNewContext(S.SESSION_PICKER_SOURCE, { module, CTMCodingModelPresentation: S.codingSessionModelPresentation });
  const format = module.exports.leadErrorMessage;
  assert.equal(format(503, {}), 'HTTP 503');
  assert.equal(format(400, { message: 'A plain message.' }), 'A plain message.');
  assert.equal(format(400, { error: 'A plain error.' }), 'A plain error.');
  assert.match(format(0, { code: 'model_action_snapshot_stale' }), /refresh.*review/i);
});

test('malformed Unicode owner text cannot pass the 256-byte bound through surrogate undercounting', async () => {
  for (const [thread, allowed] of [['\ud800你'.repeat(43), false], ['你'.repeat(85) + 'x', true]]) {
    assert.equal(Buffer.byteLength(thread, 'utf8') > 256, !allowed, 'the fixture tests the real UTF-8 boundary');
    const env = makeOpencode.intentEnv({ session: S.claudeSession(), options: S.intentOptions({ expected_owner: { ...S.INTENT_OWNER, providerSessionId: thread } }) });
    const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
    const built = await lead.loadRows();
    assert.equal(S.applyDisabledOf(lead, S.rowNamed(built, 'Sonnet')), !allowed);
    assert.deepEqual(env.posts, []);
  }
});

test('a late conflict cannot erase newer accepted options in the SAME live view', async () => {
  const held = makeOpencode.deferredReply();
  const env = makeOpencode.intentEnv({
    optionsReply: (read) => ({ body: read === 1 ? S.intentOptions() : S.intentOptions({ intent_revision: 2, intent: S.intentBody(2) }) }),
    postReply: (request) => env.posts.length === 1 ? held.promise : ({ body: { ok: true, request: { id: 'r-new', state: 'queued', model_id: request.body.model_id } } }),
  });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const ctl = S.roleCtl(lead);
  const first = await lead.loadRows(ctl);
  await S.settleTurns(6);
  const applying = S.directApply(lead, S.rowNamed(first, 'Sonnet'));
  applying.catch(() => {});
  try {
    await S.settleTurns(6);
    assert.equal(env.posts.length, 1, 'A really dispatched before the newer read');
    lead.refresh();
    const newer = await lead.loadRows(ctl);
    await S.settleTurns(6);
    const row = S.rowNamed(newer, 'Sonnet');
    assert.equal(S.applyDisabledOf(lead, row), false, 'B is accepted and applicable in the SAME view');
    const reads = env.optionReads();
    const reloads = ctl.reloads;
    held.ok({ ok: false, code: 'model_revision_changed', intent_revision: 2, intent: S.intentBody(2) }, 409);
    await applying;
    await S.settleTurns(6);
    assert.equal(env.optionReads(), reads, 'late A cannot refetch B');
    assert.equal(ctl.reloads, reloads, 'late A cannot reload B');
    assert.equal(S.applyDisabledOf(lead, row), false, 'late A cannot clear B action authority');
    assert.equal(env.posts.length, 1, 'nothing automatically retries');
    await S.directApply(lead, row);
    assert.equal(env.posts.length, 2, 'the later explicit B action dispatches once');
    assert.equal(env.posts[1].expected_intent_revision, 2);
  } finally { held.ok({ ok: false, code: 'model_revision_changed' }, 409); }
});

test('a ready typed-known snapshot posts its own four-field expected_owner and intent revision', async () => {
  const session = S.intentSession();
  assert.deepEqual(S.codingSessionModelPresentation.modelAuthority(session).owner, { ...S.INTENT_OWNER },
    'fixture: this row carries a typed KNOWN owner');
  const env = makeOpencode.intentEnv({ session });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const pop = await S.openSessionPicker(env, control);
  makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown');   // the current row is selected on open; Down picks Sonnet
  assert.equal(S.applyBtn(pop).disabled, false, 'a ready snapshot with a real change enables Apply');
  S.clickNode(S.applyBtn(pop));
  await S.settleTurns(6);
  assert.equal(env.posts.length, 1, 'exactly one Lead apply');
  const body = env.posts[0];
  assert.deepEqual(body.expected_owner, { ...S.INTENT_OWNER }, 'the detached four-field owner this view read');
  assert.equal(Number.isSafeInteger(body.expected_intent_revision) && body.expected_intent_revision >= 0, true, 'a safe revision');
  assert.equal(body.expected_intent_revision, 0);
  assert.equal(body.scope, 'session', 'the existing target fields are preserved');
  assert.equal(body.model_id, 'sonnet');
  assert.match(body.client_request_id, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
  assert.ok(body.client_request_id.length <= 128, 'a bounded client request id');
  assert.deepEqual(S.unapprovedKeys(body), [], 'no private context, lease, approval or unapproved field is sent');
});

test('a legacy session shape uses the fresh server tuple its options read published', async () => {
  const legacy = S.claudeSession();
  assert.equal(S.codingSessionModelPresentation.modelAuthority(legacy), null, 'fixture: no typed authority at all');
  // A tuple nothing local could produce: a distinctive provider thread and a non-zero process
  // generation. It may be used BECAUSE the payload is legacy — the server still runs the owner CAS.
  const serverOwner = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'legacy-thread', processGeneration: 7 };
  const env = makeOpencode.intentEnv({ session: legacy, options: S.intentOptions({ expected_owner: { ...serverOwner }, intent_revision: 0 }) });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const built = await lead.loadRows();
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  assert.ok(row, 'the legacy Lead tab renders its rows');
  await S.directApply(lead, row);
  await S.settleTurns(6);
  assert.equal(env.posts.length, 1, 'a legacy row still applies through the server-validated tuple');
  assert.deepEqual(env.posts[0].expected_owner, { ...serverOwner }, 'the server tuple is used as published');
  assert.equal(env.posts[0].expected_intent_revision, 0);
  assert.deepEqual(S.unapprovedKeys(env.posts[0]), []);
});

test('a present typed unknown or foreign local owner stays read-only even when the server says ready', async () => {
  const foreign = S.claudeSession({
    model_owner: { ...S.INTENT_OWNER, ctmSessionId: 's-other' },
    model_observation_health: S.observationHealthOf({ ...S.INTENT_OWNER, ctmSessionId: 's-other' }),
  });
  for (const [label, session] of [['explicit unknown', S.unknownOwnerSession()], ['foreign tuple', foreign]]) {
    const authority = S.codingSessionModelPresentation.modelAuthority(session);
    assert.ok(authority, label + ': the fixture row carries typed authority');
    assert.equal(authority.owner, null, label + ': and no usable owner');
    // The server payload claims it is ready with a well-formed tuple for this session and agent: the
    // LOCAL typed authority still governs, and it cannot borrow the legacy latitude.
    const env = makeOpencode.intentEnv({ session, options: S.intentOptions() });
    const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
    const built = await lead.loadRows();
    await S.settleTurns(6);
    const row = S.rowNamed(built, 'Sonnet');
    assert.equal(S.applyDisabledOf(lead, row), true, label + ': the Lead Apply is disabled');
    const control = env.createControl('s1');
    env.dom.doc.body.appendChild(control);
    const pop = await S.openSessionPicker(env, control);
    makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown');
    assert.equal(S.applyBtn(pop).disabled, true, label + ': the renderer shows the same disabled state');
    S.clickNode(S.applyBtn(pop));
    await S.settleTurns(4);
    const direct = await S.directApply(lead, row);
    await S.settleTurns(4);
    assert.deepEqual(env.posts, [], label + ': neither the button nor a direct onApply writes');
    assert.equal(direct.ok, false, label + ': a direct invocation is refused');
  }
});

test('missing or not-ready preconditions disable the Lead Apply while Refresh and the Delegate setter stay usable', async () => {
  const withoutKey = (optionName) => { const options = S.intentOptions(); delete options[optionName]; return options; };
  const variants = [
    ['owner_not_ready', S.intentOptions({ expected_owner: null, action_state: 'owner_not_ready' })],
    ['missing owner', withoutKey('expected_owner')],
    ['missing revision', withoutKey('intent_revision')],
    ['missing intent', withoutKey('intent')],
    ['undefined intent', S.intentOptions({ intent: undefined })],
    ['malformed owner tuple', S.intentOptions({ expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'short' } })],
    ['foreign owner tuple', S.intentOptions({ expected_owner: { ...S.INTENT_OWNER, ctmSessionId: 's-other' } })],
    ['negative revision', S.intentOptions({ intent_revision: -1 })],
    ['fractional revision', S.intentOptions({ intent_revision: 1.5 })],
    ['revision without its intent', S.intentOptions({ intent_revision: 2, intent: null })],
  ];
  for (const [label, options] of variants) {
    const env = makeOpencode.intentEnv({ session: S.intentSession(), options });
    const control = env.createControl('s1');
    env.dom.doc.body.appendChild(control);
    const pop = await S.openSessionPicker(env, control);
    makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown');
    assert.equal(S.applyBtn(pop).disabled, true, label + ': the Lead Apply is disabled');
    S.clickNode(S.applyBtn(pop));
    await S.settleTurns(4);
    assert.deepEqual(env.posts, [], label + ': clicking the disabled Apply writes nothing');
    // The same view still reads and re-reads its own options, and the Delegate preference setter still
    // writes under the same private lease: a Lead precondition is not a blanket mutation lock.
    S.clickNode(S.popoverRefreshOf(pop));
    await S.settleTurns(8);
    assert.equal(env.optionReads() >= 2, true, label + ': Refresh re-reads this owner\u2019s options');
    S.clickNode(S.roleTab(pop, 'Delegate'));
    await S.settleTurns(8);
    S.clickNode(pop.byRole('option')[1]);
    await S.settleTurns(4);
    S.clickNode(S.applyBtn(pop));
    await S.settleTurns(6);
    assert.equal(env.puts.length, 1, label + ': the Delegate preference setter still writes');
    assert.deepEqual(env.posts, [], label + ': and no Lead POST ever appears');
  }
});

test('a retained snapshot is not applicable until this view accepts its own, then applies that revision', async () => {
  const held = makeOpencode.deferredReply();
  const freshRevision = 3;
  const posts = [];
  const env = makeOpencode.makeCatalogStubEnv({
    sessions: [S.intentSession()],
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.intentOptions(), () => held.promise],
    postReply: (f) => { posts.push(f.body); return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'claude', model_id: f.body.model_id || '', scope: f.body.scope, state: 'queued' } } }; },
  });
  try {
    await S.leadTabOf(env).loadRows();
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 1, 'the first view accepted a ready snapshot');

    const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
    const retained = await lead.loadRows(S.roleCtl(lead));
    await S.settleTurns(6);
    assert.equal(env.nativeOptionsReads(), 2, 'the new view reads its own options');
    assert.equal(held.settled, false, 'and that read is genuinely still in flight');
    assert.equal(S.rowsOf(retained).some(S.hasCachedBadge), true, 'the retained snapshot paints visibly stale');
    const retainedRow = S.rowNamed(retained, 'Sonnet');
    assert.equal(S.applyDisabledOf(lead, retainedRow), true, 'a retained snapshot cannot be applied');
    const refused = await S.directApply(lead, retainedRow);
    await S.settleTurns(6);
    assert.deepEqual(posts, [], 'and a direct invocation writes nothing');
    assert.equal(refused.ok, false);

    held.ok(S.intentOptions({ intent_revision: freshRevision, intent: S.intentBody(freshRevision) }));
    await S.settleTurns(8);
    assert.deepEqual(posts, [], 'acceptance never applies by itself');
    const accepted = await lead.loadRows(S.roleCtl(lead));
    await S.settleTurns(6);
    assert.equal(S.rowsOf(accepted).some(S.hasCachedBadge), false, 'the accepted snapshot is this view\u2019s own');
    await S.directApply(lead, S.rowNamed(accepted, 'Sonnet'));
    await S.settleTurns(6);
    assert.equal(posts.length, 1, 'the explicit apply is the first write');
    assert.equal(posts[0].expected_intent_revision, freshRevision, 'with the revision THIS view read');
    assert.deepEqual(posts[0].expected_owner, { ...S.INTENT_OWNER }, 'and its own owner tuple');
    assert.deepEqual(S.unapprovedKeys(posts[0]), []);
  } finally {
    held.ok(S.intentOptions());   // release every gate even when an assertion above fails
  }
});

test('an invalidation during the awaited private verification makes the captured snapshot unusable', async () => {
  // The GENUINE private access facade with ONE deliberate delay: the real verifier still runs, so this
  // is a held verification of the actual lease, never a forged trusted marker.
  const real = S.sharedModelRootAccess;
  let holding = null;
  let heldCount = 0;
  const holdingAccess = {
    capture: () => real.capture(),
    isCurrent: (lease) => real.isCurrent(lease),
    registerDisposer: (lease, dispose) => real.registerDisposer(lease, dispose),
    verifyCurrent: (lease) => {
      if (holding && heldCount === 0) { heldCount += 1; return holding.promise.then(() => real.verifyCurrent(lease)); }
      return real.verifyCurrent(lease);
    },
  };
  const env = makeOpencode.intentEnv({ session: S.intentSession(), privateAccess: holdingAccess });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const built = await lead.loadRows();
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  assert.ok(row);
  assert.equal(S.applyDisabledOf(lead, row), false, 'control: the accepted ready snapshot is applicable');
  try {
    holding = makeOpencode.deferredReply();
    const applying = S.directApply(lead, row);
    await S.settleTurns(6);
    assert.equal(holding.settled, false, 'the apply is genuinely parked on the private verification');
    // The owner tuple never moves here: the invalidation alone must retire the captured snapshot. The
    // exported facade is the explicit invalidation stimulus (facade coverage, not a live WS event).
    env.Session.invalidateCatalog();
    holding.resolve(true);
    const result = await applying;
    await S.settleTurns(8);
    assert.deepEqual(env.posts, [], 'the superseded snapshot is never POSTed');
    assert.equal(result.ok, false, 'and the apply reports a refusal');
  } finally {
    if (holding) holding.resolve(true);
  }
});

test('a typed conflict clears the snapshot, refetches only this owner and never retries by itself', async () => {
  for (const code of ['model_owner_changed', 'model_revision_changed', 'model_effort_changed']) {
    const heldRefetch = makeOpencode.deferredReply();
    const freshBody = { ...S.intentOptions({ intent_revision: 4, intent: S.intentBody(4) }) };
    const env = makeOpencode.intentEnv({
      session: S.intentSession(),
      optionsReply: (read) => (read === 1 ? { body: { ...S.intentOptions() } } : heldRefetch.promise.then(() => ({ body: { ...freshBody } }))),
      postReply: () => ({
        status: 409,
        body: {
          ok: false, code, intent_revision: 4, intent: S.intentBody(4),
          // The response's own SOURCE/TARGET facts are never the next request's precondition.
          source_owner: { ...S.INTENT_OWNER },
          target_owner: { ...S.INTENT_OWNER, providerSessionId: 'target-thread', processGeneration: 9 },
        },
      }),
    });
    const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
    const ctl = S.roleCtl(lead);
    const built = await lead.loadRows(ctl);
    await S.settleTurns(6);
    const row = S.rowNamed(built, 'Sonnet');
    try {
      const conflicted = await S.directApply(lead, row);
      await S.settleTurns(8);
      assert.equal(env.posts.length, 1, code + ': exactly one POST');
      assert.equal(conflicted.ok, false, code + ': the conflict is reported');
      assert.match(String(conflicted.message || ''), /refresh|review/i, code + ': the guidance names refreshing or reviewing');
      assert.equal(env.optionReads(), 2, code + ': the view refetches this owner\u2019s options exactly once');
      assert.ok(ctl.reloads >= 1, code + ': through the renderer\u2019s own reload');
      assert.equal(heldRefetch.settled, false, code + ': the refetch is genuinely still held');
      assert.equal(S.applyDisabledOf(lead, row), true, code + ': the cleared snapshot cannot be applied');
      await S.settleTurns(6);
      assert.equal(env.posts.length, 1, code + ': and nothing retried by itself');

      // The fresh rows arrive (revision 4): the next apply is an explicit one and carries the NEW
      // revision with the SOURCE tuple — never the conflict's target owner.
      heldRefetch.resolve(true);
      await S.settleTurns(8);
      const refreshed = await lead.loadRows(ctl);
      const refreshedRow = S.rowNamed(refreshed, 'Sonnet');
      assert.ok(refreshedRow, code + ': the refetched snapshot renders');
      assert.equal(S.applyDisabledOf(lead, refreshedRow), false, code + ': the fresh snapshot is applicable again');
      await S.directApply(lead, refreshedRow);
      await S.settleTurns(6);
      assert.equal(env.posts.length, 2, code + ': only the second explicit apply writes again');
      assert.equal(env.posts[1].expected_intent_revision, 4);
      assert.deepEqual(env.posts[1].expected_owner, { ...S.INTENT_OWNER }, code + ': the source tuple, never the target');
      assert.deepEqual(S.unapprovedKeys(env.posts[1]), []);
      assert.deepEqual(env.puts, []);
    } finally {
      heldRefetch.resolve(true);   // release every gate even when an assertion above fails
    }
  }
});

test('the conflict guidance is visible in the open picker and nothing retries', async () => {
  const heldRefetch = makeOpencode.deferredReply();
  const env = makeOpencode.intentEnv({
    session: S.intentSession(),
    optionsReply: (read) => (read === 1 ? { body: { ...S.intentOptions() } } : heldRefetch.promise.then(() => ({ body: { ...S.intentOptions({ intent_revision: 4, intent: S.intentBody(4) }) } }))),
    postReply: () => ({ status: 409, body: { ok: false, code: 'model_revision_changed', intent_revision: 4, intent: S.intentBody(4) } }),
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const pop = await S.openSessionPicker(env, control);
  try {
    makeOpencode.key(env.dom, S.searchOf(pop), 'ArrowDown');
    S.clickNode(S.applyBtn(pop));
    await S.settleTurns(8);
    assert.equal(env.posts.length, 1, 'one POST, never an automatic retry');
    assert.ok(S.popoverOf(env), 'the picker stays open so the person can review');
    const alert = pop.byRole('alert')[0];
    assert.ok(alert, 'the conflict guidance is rendered inline');
    assert.match(alert.textContent, /refresh|review/i);
    assert.doesNotMatch(alert.textContent, /Could not apply this change/);
    await S.settleTurns(6);
    assert.equal(env.posts.length, 1, 'still no retry');
  } finally {
    heldRefetch.resolve(true);
  }
});

test('a late typed conflict from a disposed view cannot touch its successor', async () => {
  const heldPost = makeOpencode.deferredReply();
  const posts = [];
  const env = makeOpencode.intentEnv({
    session: S.intentSession(),
    optionsReply: (read) => ({ body: { ...(read === 1 ? S.intentOptions() : S.intentOptions({ intent_revision: 1, intent: S.intentBody(1) })) } }),
    postReply: (f) => { posts.push(f.body); return heldPost.promise; },
  });
  const control = env.createControl('s1');
  env.dom.doc.body.appendChild(control);
  const first = await S.openSessionPicker(env, control);
  makeOpencode.key(env.dom, S.searchOf(first), 'ArrowDown');
  S.clickNode(S.applyBtn(first));
  await S.settleTurns(6);
  assert.equal(posts.length, 1, 'the first view issued its apply');
  assert.equal(heldPost.settled, false, 'and the answer is still in flight');
  makeOpencode.key(env.dom, S.searchOf(first), 'Escape');
  await S.settleTurns(6);
  assert.equal(S.popoverOf(env), undefined, 'the first view is disposed by the real renderer');

  const successor = await S.openSessionPicker(env, control);
  await S.settleTurns(6);
  const readsBefore = env.optionReads();
  heldPost.ok({ ok: false, code: 'model_revision_changed', intent_revision: 1, intent: S.intentBody(1) }, 409);
  await S.settleTurns(10);
  assert.equal(env.optionReads(), readsBefore, 'a disposed view\u2019s late conflict never refetches the successor');
  assert.equal(posts.length, 1, 'and never retries');
  assert.ok(S.popoverOf(env), 'the successor picker is untouched');
  assert.deepEqual(S.popoverRowLabels(successor).slice(0, 4), ['Opus', 'Sonnet', 'Haiku', 'Opus 5'], 'its rows are intact');
});

test('the accepted snapshot is detached, so mutating the reply object cannot change what is submitted', async () => {
  const replyOwner = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'detach-thread', processGeneration: 0 };
  const reply = S.intentOptions({ expected_owner: replyOwner, intent_revision: 0, intent: null });
  const env = makeOpencode.intentEnv({ session: S.intentSession({ model_owner: { ...replyOwner }, model_observation_health: S.observationHealthOf({ ...replyOwner }) }), options: reply });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const built = await lead.loadRows();
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  assert.ok(row);
  // The response body is handed over as the transport produced it, so the nested owner object is the
  // fixture's own reference (a top-level scalar is already isolated by the shallow copy, which makes
  // the nested tuple the real probe). Mutating it after acceptance must not change the submission.
  replyOwner.processGeneration = 99;
  reply.intent_revision = 99;
  await S.directApply(lead, row);
  await S.settleTurns(6);
  assert.equal(env.posts.length, 1);
  assert.deepEqual(env.posts[0].expected_owner,
    { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'detach-thread', processGeneration: 0 },
    'the accepted tuple is this view\u2019s own detached copy');
  assert.equal(env.posts[0].expected_intent_revision, 0, 'and its revision is never re-read from a mutated fixture');
  assert.deepEqual(S.unapprovedKeys(env.posts[0]), []);
});

test('a snapshot invalidated inside life.request\u2019s OWN verification is never POSTed', async () => {
  // onApply's own verification is call 1; the SECOND genuine verification is the one life.request runs
  // immediately before the physical send. Holding THAT one is the canonical boundary:
  // the owner tuple and the private lease never move, only the reviewed snapshot is retired.
  const holding = makeOpencode.holdingAccessEnv(2);
  const env = makeOpencode.intentEnv({ session: S.intentSession(), privateAccess: holding.access });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const built = await lead.loadRows();
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  assert.equal(S.applyDisabledOf(lead, row), false, 'control: the accepted ready snapshot is applicable');
  try {
    holding.state.calls = 0;
    holding.state.hold = makeOpencode.deferredReply();
    const applying = S.directApply(lead, row);
    await S.settleTurns(6);
    assert.equal(holding.state.held, 1, 'the send is genuinely parked on life.request\u2019s OWN verification');
    assert.deepEqual(env.posts, [], 'nothing reached the wire while that park is held');
    env.Session.invalidateCatalog();
    holding.state.hold.resolve(true);
    const result = await applying;
    await S.settleTurns(8);
    assert.deepEqual(env.posts, [], 'the snapshot retired inside the transport verification is never POSTed');
    assert.equal(result.ok, false, 'and the apply reports its refusal');
    assert.match(String(result.message || ''), /refresh|review/i, 'with review/refresh guidance');
  } finally {
    if (holding.state.hold) holding.state.hold.resolve(true);
  }
});

test('the same transport park without an invalidation sends exactly one detached POST', async () => {
  const holding = makeOpencode.holdingAccessEnv(2);
  const env = makeOpencode.intentEnv({ session: S.intentSession(), privateAccess: holding.access });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const built = await lead.loadRows();
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  try {
    holding.state.calls = 0;
    holding.state.hold = makeOpencode.deferredReply();
    const applying = S.directApply(lead, row);
    await S.settleTurns(6);
    assert.equal(holding.state.held, 1, 'the same ordering parks the send on the transport verification');
    holding.state.hold.resolve(true);
    const result = await applying;
    await S.settleTurns(8);
    assert.equal(result.ok, true, 'the unchanged snapshot completes');
    assert.equal(env.posts.length, 1, 'exactly one physical POST');
    assert.deepEqual(env.posts[0].expected_owner, { ...S.INTENT_OWNER }, 'the detached four-field owner');
    assert.equal(env.posts[0].expected_intent_revision, 0, 'and its revision zero');
    assert.deepEqual(S.unapprovedKeys(env.posts[0]), []);
  } finally {
    if (holding.state.hold) holding.state.hold.resolve(true);
  }
});

test('a typed conflict refetches only this owner\u2019s options and never re-walks the routed catalog', async () => {
  const heldRefetch = makeOpencode.deferredReply();
  const posts = [];
  const env = makeOpencode.makeCatalogStubEnv({
    sessions: [S.intentSession()],
    walks: [makeOpencode.catalogWalk(S.LEAD_CATALOG)],
    options: [S.intentOptions(), () => heldRefetch.promise],
    postReply: (f) => {
      posts.push(f.body);
      return {
        status: 409,
        body: {
          ok: false, code: 'model_revision_changed', intent_revision: 4, intent: S.intentBody(4),
          source_owner: { ...S.INTENT_OWNER },
        },
      };
    },
  });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const ctl = S.roleCtl(lead);
  const built = await lead.loadRows(ctl);
  await S.settleTurns(8);
  const walksBefore = env.catalogWalks();
  const readsBefore = env.nativeOptionsReads();
  assert.ok(walksBefore >= 1, 'fixture: the shared catalog walk ran');
  try {
    const conflicted = await S.directApply(lead, S.rowNamed(built, 'Sonnet'));
    await S.settleTurns(8);
    assert.equal(posts.length, 1, 'exactly one POST, never an automatic retry');
    assert.equal(conflicted.ok, false);
    assert.match(String(conflicted.message || ''), /refresh|review/i);
    assert.equal(env.nativeOptionsReads(), readsBefore + 1, 'exactly one owning-options refetch');
    assert.equal(env.catalogWalks(), walksBefore, 'the routed catalog read is untouched \u2014 a genuinely options-only invalidation');
    assert.ok(ctl.reloads >= 1, 'through the renderer\u2019s own reload');
    assert.equal(heldRefetch.settled, false, 'the refetch is genuinely still held');
    assert.equal(S.applyDisabledOf(lead, S.rowNamed(built, 'Sonnet')), true, 'the cleared snapshot cannot be applied');
    await S.settleTurns(6);
    assert.equal(posts.length, 1, 'and nothing retried by itself');
    heldRefetch.ok(S.intentOptions({ intent_revision: 4, intent: S.intentBody(4) }));
    await S.settleTurns(8);
    const refreshed = await lead.loadRows(ctl);
    const refreshedRow = S.rowNamed(refreshed, 'Sonnet');
    assert.equal(S.applyDisabledOf(lead, refreshedRow), false, 'the newly accepted snapshot is applicable');
    await S.directApply(lead, refreshedRow);
    await S.settleTurns(6);
    assert.equal(posts.length, 2, 'only the second, explicit apply writes again');
    assert.equal(posts[1].expected_intent_revision, 4, 'with the revision THIS view read');
    assert.deepEqual(posts[1].expected_owner, { ...S.INTENT_OWNER }, 'and its own source tuple');
  } finally {
    heldRefetch.resolve(true);
  }
});

test('the intent pair is judged by SHAPE, so a cross-realm plain record with its own revision is accepted', async () => {
  // `vm.runInNewContext` builds its objects on ANOTHER realm's Object.prototype — exactly what a worker
  // reply or a VM fixture looks like — and a genuine null-prototype record (`Object.create(null)`) is the
  // other real JSON shape. A `prototype === Object.prototype` test would reject the former, so the
  // snapshot check must judge the JSON shape instead while still refusing an inherited, mismatched or
  // custom-prototyped one — including a custom prototype that is itself null-rooted.
  const otherRealm = (value) => vm.runInNewContext('(' + JSON.stringify(value) + ')');
  const nullProto = (value) => Object.assign(Object.create(null), value);
  const cases = [
    ['cross-realm plain intent with its own revision', S.intentOptions({ intent_revision: 2, intent: otherRealm(S.intentBody(2)) }), true, 2],
    ['cross-realm plain owner tuple with the revision-zero pair', S.intentOptions({ expected_owner: otherRealm({ ...S.INTENT_OWNER }) }), true, 0],
    ['genuine null-prototype intent with its own revision', S.intentOptions({ intent_revision: 2, intent: nullProto(S.intentBody(2)) }), true, 2],
    ['genuine null-prototype owner tuple with the revision-zero pair', S.intentOptions({ expected_owner: nullProto({ ...S.INTENT_OWNER }) }), true, 0],
    ['a positive revision with no intent document', S.intentOptions({ intent_revision: 2, intent: null }), false, null],
    ['an intent whose own revision disagrees with the envelope', S.intentOptions({ intent_revision: 2, intent: S.intentBody(3) }), false, null],
    ['an intent carrying only an INHERITED revision', S.intentOptions({ intent_revision: 2, intent: Object.create(S.intentBody(2)) }), false, null],
    ['a non-plain intent record', S.intentOptions({ intent_revision: 2, intent: new Date() }), false, null],
    ['an own-revision intent with a custom null-rooted prototype', S.intentOptions({ intent_revision: 2,
      intent: Object.assign(Object.create(Object.create(null)), S.intentBody(2)) }), false, null],
    ['an own-key owner with a custom null-rooted prototype', S.intentOptions({
      expected_owner: Object.assign(Object.create(Object.create(null)), S.INTENT_OWNER) }), false, null],
  ];
  for (const [label, options, applicable, revision] of cases) {
    const env = makeOpencode.intentEnv({ session: S.intentSession(), options });
    const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
    const built = await lead.loadRows();
    await S.settleTurns(6);
    const row = S.rowNamed(built, 'Sonnet');
    lead.detail(row, null);
    assert.equal(S.applyDisabledOf(lead, row), !applicable, label + ': the Lead Apply availability');
    const refused = await S.directApply(lead, row);
    await S.settleTurns(6);
    assert.equal(env.posts.length, applicable ? 1 : 0, label + ': a write only for the exact pair');
    if (applicable) assert.equal(env.posts[0].expected_intent_revision, revision, label + ': the envelope revision is submitted');
    else assert.equal(refused.ok, false, label + ': a direct invocation is refused');
  }
});

test('a typed-looking conflict body on a non-409 status never invalidates the reviewed snapshot', async () => {
  // Only an ACTUAL 409 is a conditional conflict: a failure whose body merely repeats a conflict code
  // keeps the ordinary HTTP error path and must not clear the snapshot, refetch options or reload.
  const env = makeOpencode.intentEnv({
    session: S.intentSession(),
    postReply: () => ({ status: 500, body: { ok: false, code: 'model_revision_changed' } }),
  });
  const lead = S.tabsOf(env).find((tab) => tab.id === 'lead');
  const ctl = S.roleCtl(lead);
  const built = await lead.loadRows(ctl);
  await S.settleTurns(6);
  const row = S.rowNamed(built, 'Sonnet');
  const reads = env.optionReads();
  const reloads = ctl.reloads;
  const refused = await S.directApply(lead, row);
  await S.settleTurns(8);
  assert.equal(env.posts.length, 1, 'exactly one POST, never an automatic retry');
  assert.equal(refused.ok, false, 'the failure is reported');
  assert.equal(refused.message, 'HTTP 500', 'the ordinary HTTP fallback, never the conflict guidance');
  assert.equal(env.optionReads(), reads, 'a non-409 body never refetches this owner\u2019s options');
  assert.equal(ctl.reloads, reloads, 'and never reloads the tab');
  assert.equal(S.applyDisabledOf(lead, row), false, 'the reviewed snapshot is still applicable');
  await S.settleTurns(6);
  assert.equal(env.posts.length, 1, 'still nothing retried');
});

// ===================================================================
// An OpenCode tab opens the REAL Lead tab — and a real Delegate tab beside it — driven
// by the `opencode` verdict the server publishes with the options body, in three modes plus the
// unreadable-catalog case. Every case drives the shipped buildTabs / loadRows / onApply and the REAL
// renderers (public/js/model-picker.js and public/m/model-sheet.js), never a test-local re-implementation.
// ===================================================================





S.opencodeSession = (over = {}) => ({
  id: 's1', agentType: 'opencode', cwd: '/Users/example-me/proj',
  meta: { model_id: 'moonshotai/kimi-k2' }, ...over,
});
// The CLI's own rows: `value` is `provider/model`, `provider` is the maker badge
// `variants` are read-only text and `efforts` is empty — an OpenCode 1.x TUI takes no variant.
S.OPENCODE_ROWS = [
  { value: 'moonshotai/kimi-k2', label: 'Kimi K2', kind: 'model', provider: 'moonshotai', status: 'ok',
    variants: ['low', 'high'], efforts: { values: [], model_default: null } },
  { value: 'zai/glm-5.3', label: 'GLM 5.3', kind: 'model', provider: 'zai', status: 'ok',
    variants: [], efforts: { values: [], model_default: null } },
];
S.badgeTextsOf = (row) => S.rootArray(row && row.badges).map((b) => b.text);
// The MAKER tag of a built OpenCode row: the maker tone, never the unrelated 'Current'/'Selected' tag.
S.makerTagsOf = (row) => S.rootArray(row && row.badges).filter((b) => b.tone === 'maker').map((b) => b.text);

test('fresh_relaunch opens the real Lead tab (rows clickable, one session action) and Apply POSTs the five-field launch_model body', async () => {
  const env = makeOpencode.makeOpencodeEnv();
  const { built, tab } = makeOpencode.opencodeLeadTab(env);
  assert.equal(built.heading, 'Which model do you want to set?', 'the shared role heading (OpenCode now offers both roles)');
  assert.deepEqual(S.rootArray(built.tabs).map((t) => t.id), ['lead', 'delegate'], 'the Lead tab and its Delegate tab');
  const ctl = S.stubCtl();
  let loaded = await tab.loadRows(ctl);
  // The OpenCode tab reads the SAME shared catalog as a Claude/Codex lead, so its routed
  // groups land with that walk; the app's own ctl repaints then, so a test re-reads after settling.
  await S.settle();
  await S.settle();
  if (S.routedGroupIds(loaded).length === 0) loaded = await tab.loadRows(ctl);
  const rows = S.nativeRowsOf(loaded);
  assert.equal(rows.length, 2, 'the CLI catalog rows are rendered (alongside the gateway groups)');
  assert.equal(rows.every((r) => !r.disabled), true, 'every row is clickable');
  assert.equal(loaded.footer, OPENCODE_FRESH_FOOTER, 'the footer is the fresh-relaunch sentence, exactly');
  // The routed groups are exactly a Claude lead's over the same catalog (today: none at all).
  const claudeLead = S.sessionPickerApi.buildLeadRows({ ...S.CLAUDE_OPTIONS }, '', null, null,
    { catalog: S.WORKER_CATALOG, servableAgents: S.servableAgentsFn, labelFor: (v) => v });
  assert.deepEqual(S.routedGroupIds(loaded), S.routedGroupIds(claudeLead),
    'the OpenCode Lead shows the SAME routed groups as a Claude Lead');
  assert.deepEqual(S.routedGroupIds(loaded), ['routed:moonshot', 'routed:zai'], 'the claude-servable routes, in the shared maker order');
  assert.deepEqual(S.rootArray(tab.actions).map((a) => a.id), ['session'], 'ONE action: no default-scope control for OpenCode');
  assert.equal(tab.actions[0].label, 'Use for this session');
  assert.equal(tab.actions[0].disabled(rows[0]), false, 'a never-prompted v1 tab can switch');
  // Apply. `action_state: 'owner_not_ready'` / `expected_owner: null` must not block it.
  const result = await tab.onApply(rows[0], 'session');
  assert.equal(result.ok, true, 'the unready owner tuple does not block an OpenCode launch request');
  assert.equal(env.posts.length, 1, 'exactly one POST');
  const body = env.posts[0];
  assert.deepEqual(Object.keys(body).sort(),
    ['client_request_id', 'expected_process_generation', 'model_id', 'request_kind', 'scope'],
    'exactly the five fields the launch contract names, and no owner/revision tuple');
  assert.equal(body.scope, 'session');
  assert.equal(body.model_id, 'moonshotai/kimi-k2');
  assert.equal(body.request_kind, 'launch_model');
  assert.match(body.client_request_id, /^lm-/);
  assert.equal(body.expected_process_generation, '7', 'the process generation is echoed as a string');
  assert.deepEqual(env.fetchLog.filter((f) => f.method === 'POST').map((f) => f.path),
    ['/api/sessions/s1/lead-model'], 'the launch route, once');
  assert.deepEqual(env.repopulated, ['s1'], 'the chip is repopulated, like every other lead switch');
});

test('an OpenCode observation keeps the bare model id and its provider apart; the matching catalog row is still Current', async () => {
  const env = makeOpencode.makeOpencodeEnv({ session: S.opencodeSession({ meta: { model_id: 'glm-5.3', model_provider: 'zai', model_source: 'opencode:message' } }) });
  const { tab } = makeOpencode.opencodeLeadTab(env);
  const rows = S.nativeRowsOf(await tab.loadRows(S.stubCtl()));
  assert.deepEqual(rows.filter((r) => r.current).map((r) => r.data.value), ['zai/glm-5.3'],
    'glm-5.3 + provider zai is the zai/glm-5.3 row, and only that row');
});

test('resume_relaunch enables rows, shows the resume footer and the "Use for this session" label, and POSTs', async () => {
  const env = makeOpencode.makeOpencodeEnv({ options: makeOpencode.opencodeOptions({ mode: 'resume_relaunch' }) });
  const { tab } = makeOpencode.opencodeLeadTab(env);
  const loaded = await tab.loadRows(S.stubCtl());
  const rows = S.nativeRowsOf(loaded);
  assert.equal(loaded.footer, OPENCODE_RESUME_FOOTER, 'the footer is the resume sentence, exactly');
  assert.equal(rows.length, 2);
  assert.equal(rows.every((r) => !r.disabled), true, 'a prompted v1 tab can switch too');
  assert.equal(tab.actions.length, 1);
  assert.equal(tab.actions[0].id, 'session');
  assert.equal(tab.actions[0].label, OPENCODE_SESSION_ACTION, 'the shared default label');
  assert.equal(tab.actions[0].disabled(rows[0]), false);
  const result = await tab.onApply(rows[1], 'session');
  assert.equal(result.ok, true);
  assert.equal(env.posts.length, 1, 'exactly one launch_model POST');
  assert.equal(env.posts[0].model_id, 'zai/glm-5.3', "the picked row's value is the model");
  assert.equal(env.posts[0].request_kind, 'launch_model');
  assert.deepEqual(env.fetchLog.filter((f) => f.method === 'POST').map((f) => f.path),
    ['/api/sessions/s1/lead-model'], 'the launch route, once');
  assert.equal(env.posts[0].expected_process_generation, '7', 'the process generation is echoed as a string');
});

test('a v2 resume_relaunch body enables rows and shows the resume footer, exactly like v1', async () => {
  const env = makeOpencode.makeOpencodeEnv({ options: makeOpencode.opencodeOptions({ mode: 'resume_relaunch', line: 'v2' }) });
  const { tab } = makeOpencode.opencodeLeadTab(env);
  const loaded = await tab.loadRows(S.stubCtl());
  const rows = S.nativeRowsOf(loaded);
  assert.equal(loaded.footer, OPENCODE_RESUME_FOOTER, 'the footer is the resume sentence, exactly');
  assert.equal(rows.length, 2);
  assert.equal(rows.every((r) => !r.disabled), true, 'a prompted v2 tab can switch too');
  assert.equal(tab.actions.length, 1);
  assert.equal(tab.actions[0].id, 'session');
  assert.equal(tab.actions[0].label, OPENCODE_SESSION_ACTION, 'the shared default label');
  assert.equal(tab.actions[0].disabled(rows[0]), false);
  const result = await tab.onApply(rows[1], 'session');
  assert.equal(result.ok, true);
  assert.equal(env.posts.length, 1, 'exactly one launch_model POST');
  assert.equal(env.posts[0].model_id, 'zai/glm-5.3', "the picked row's value is the model");
  assert.equal(env.posts[0].request_kind, 'launch_model');
  assert.deepEqual(env.fetchLog.filter((f) => f.method === 'POST').map((f) => f.path),
    ['/api/sessions/s1/lead-model'], 'the launch route, once');
});

test('read_only disables every row and states the reason in the footer (version unknown)', async () => {
  const cases = [
    [{ mode: 'read_only', reason: 'opencode_version_unknown', line: null }, OPENCODE_UNKNOWN_FOOTER],
    [{ mode: 'read_only', reason: '', line: null }, OPENCODE_UNKNOWN_FOOTER],
  ];
  for (const [opts, footer] of cases) {
    const env = makeOpencode.makeOpencodeEnv({ options: makeOpencode.opencodeOptions(opts) });
    const { tab } = makeOpencode.opencodeLeadTab(env);
    const loaded = await tab.loadRows(S.stubCtl());
    const rows = S.nativeRowsOf(loaded);
    assert.equal(loaded.footer, footer, `${opts.reason || '(no reason)'}: the footer states the reason`);
    assert.ok(rows.length > 0, `${opts.reason}: the rows are still shown, so the tab is not empty`);
    assert.equal(rows.every((r) => r.disabled && r.disabled.reason === footer), true,
      `${opts.reason}: every row is unselectable and states the same reason`);
    assert.equal(tab.actions[0].disabled(rows[0]), true, `${opts.reason}: the switch action is disabled too`);
    const direct = await tab.onApply(rows[0], 'session');
    assert.equal(direct.ok, false, `${opts.reason}: a direct apply is refused`);
    assert.deepEqual(env.posts, [], `${opts.reason}: nothing is sent`);
  }
  // A body with no `opencode` block at all is the CONSERVATIVE verdict: reading nothing is never
  // proof of a capability.
  const bare = makeOpencode.makeOpencodeEnv({ options: makeOpencode.opencodeOptions({ over: { opencode: undefined } }) });
  const bareTab = makeOpencode.opencodeLeadTab(bare).tab;
  const bareLoaded = await bareTab.loadRows(S.stubCtl());
  assert.equal(bareLoaded.footer, OPENCODE_UNKNOWN_FOOTER);
  assert.equal(S.nativeRowsOf(bareLoaded).every((r) => !!r.disabled), true);
});