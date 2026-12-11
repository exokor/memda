'use strict';
// @test-inputs: ../../../public/js/prompts.js
const S = require('../state');
const createPrompt = require('../parts/01-create-prompt');
const assert = require('node:assert');
const fs = require('node:fs');
const pathModule = require('node:path');



S.describe('Prompt Editor private preference lifetime', () => {
  S.it('does not publish A preference fields after storage reentrantly prepares genuine owner B', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixtureA = createPrompt.createPreferenceRuntimeFixture('owner-A', 21);
    const fixtureB = createPrompt.createPreferenceRuntimeFixture('owner-B', 22);
    await fixtureA.runtime.prepare();
    await fixtureB.runtime.prepare();
    const accessA = fixtureA.runtime.createAccessFacade();
    const accessB = fixtureB.runtime.createAccessFacade();
    const storeA = fixtureA.runtime.storageFor(fixtureA.runtime.capture());
    const storeB = fixtureB.runtime.storageFor(fixtureB.runtime.capture());
    storeA.setItem('pe_editor_mode', 'markdown');
    storeA.setItem('pe_md_sub', 'preview');
    storeA.setItem('pe_collapsed_lifecycle', '["A-only"]');
    storeA.setItem('pe_domain_nav_expanded', '0');
    storeA.setItem('pe_expanded_groups', '[21]');
    storeA.setItem('ctmPromptNewSessionProvider', 'claude');
    storeB.setItem('pe_editor_mode', 'rich');
    storeB.setItem('pe_md_sub', 'edit');
    storeB.setItem('pe_collapsed_lifecycle', '["B-only"]');
    storeB.setItem('pe_domain_nav_expanded', '1');
    storeB.setItem('pe_expanded_groups', '[22]');
    storeB.setItem('ctmPromptNewSessionProvider', 'codex');
    fixtureA.window.CTMRootPrivateAccess = accessA;
    const state = createPrompt.createPreferenceTestState();
    const context = createPrompt.installPePreferenceClosures(source, fixtureA, state, []);
    const originalGetItem = fixtureA.storage.getItem.bind(fixtureA.storage);
    let switched = false;
    let ownerB = null;
    fixtureA.storage.getItem = key => {
      const value = originalGetItem(key);
      if (!switched && key.includes('pe_collapsed_lifecycle')) {
        switched = true;
        fixtureA.runtime.invalidate();
        fixtureA.window.CTMRootPrivateAccess = accessB;
        ownerB = context.ensurePePreferenceOwner();
      }
      return value;
    };

    assert.equal(context.ensurePePreferenceOwner(), null, 'retired A returns no preference owner');
    assert.ok(ownerB, 'the reentrant B preparation captures its genuine current facade and lease');
    assert.equal(state.editorMode, 'rich');
    assert.equal(state.mdSub, 'edit');
    assert.equal(state.newSessionProvider, 'codex');
    assert.deepEqual([...state.collapsedLifecycle], ['B-only'], 'A cannot publish its staged Set over B');
    assert.equal(state.domainNavExpanded, true);
    assert.deepEqual([...state.expandedGroups], [22]);
    fixtureB.runtime.invalidate();
  });

  S.it('does not continue an A mode control when preference preparation returns stale after reentrant B setup', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixtureA = createPrompt.createPreferenceRuntimeFixture('owner-A', 23);
    const fixtureB = createPrompt.createPreferenceRuntimeFixture('owner-B', 24);
    await fixtureA.runtime.prepare();
    await fixtureB.runtime.prepare();
    const accessA = fixtureA.runtime.createAccessFacade();
    const accessB = fixtureB.runtime.createAccessFacade();
    const storeA = fixtureA.runtime.storageFor(fixtureA.runtime.capture());
    const storeB = fixtureB.runtime.storageFor(fixtureB.runtime.capture());
    storeA.setItem('pe_editor_mode', 'rich');
    storeA.setItem('pe_collapsed_lifecycle', '["A-only"]');
    storeB.setItem('pe_editor_mode', 'rich');
    storeB.setItem('pe_md_sub', 'edit');
    storeB.setItem('pe_collapsed_lifecycle', '["B-only"]');
    storeB.setItem('pe_domain_nav_expanded', '1');
    storeB.setItem('pe_expanded_groups', '[24]');
    storeB.setItem('ctmPromptNewSessionProvider', 'codex');
    fixtureA.window.CTMRootPrivateAccess = accessA;
    const state = createPrompt.createPreferenceTestState();
    const context = createPrompt.installPePreferenceClosures(source, fixtureA, state, ['setEditorMode']);
    const originalGetItem = fixtureA.storage.getItem.bind(fixtureA.storage);
    let switched = false;
    fixtureA.storage.getItem = key => {
      const value = originalGetItem(key);
      if (!switched && key.includes('pe_collapsed_lifecycle')) {
        switched = true;
        fixtureA.runtime.invalidate();
        fixtureA.window.CTMRootPrivateAccess = accessB;
        assert.ok(context.ensurePePreferenceOwner());
      }
      return value;
    };

    context.setEditorMode('markdown');
    assert.equal(state.editorMode, 'rich', 'the stale A click cannot change B editor mode');
    assert.equal(state.mdSub, 'edit');
    assert.equal(state.newSessionProvider, 'codex');
    assert.deepEqual([...state.collapsedLifecycle], ['B-only']);
    assert.equal(state.domainNavExpanded, true);
    assert.deepEqual([...state.expandedGroups], [24]);
    fixtureB.runtime.invalidate();
  });

  S.it('loads and writes the captured owner preference scope and ignores legacy globals', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');

    const rawKeys = ['pe_editor_mode', 'pe_md_sub', 'pe_collapsed_lifecycle', 'pe_domain_nav_expanded',
      'pe_expanded_groups', 'ctmPromptNewSessionProvider'];
    const legacyValues = new Map([
      ['pe_editor_mode', 'markdown'], ['pe_md_sub', 'preview'],
      ['pe_collapsed_lifecycle', '[41]'], ['pe_domain_nav_expanded', '1'],
      ['pe_expanded_groups', '[41]'], ['ctmPromptNewSessionProvider', 'codex'],
    ]);
    const values = new Map(legacyValues);
    const rawAccess = [];
    const storage = {
      getItem: key => { if (rawKeys.includes(key)) rawAccess.push(['get', key]); return values.has(key) ? values.get(key) : null; },
      setItem: (key, value) => { if (rawKeys.includes(key)) rawAccess.push(['set', key]); values.set(key, String(value)); },
      removeItem: key => { if (rawKeys.includes(key)) rawAccess.push(['remove', key]); values.delete(key); },
    };
    let ownerId = 'owner-A';
    const location = { origin: 'https://pe-preferences.example.test' };
    // The private scope reads auth + manifest in ONE atomic request.
    const fetch = async url => url === '/api/auth/identity'
      ? { ok: true, json: async () => ({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: ownerId, ownerGeneration: ownerId === 'owner-A' ? 1 : 2,
      }, manifest: { ok: true, instanceId: 'pe-preferences-instance', identity: { instanceId: 'pe-preferences-instance' } } }) }
      : { ok: true, json: async () => ({ ok: true, instanceId: 'pe-preferences-instance', identity: { instanceId: 'pe-preferences-instance' } }) };
    const win = { location, crypto: S.webcrypto, localStorage: storage };
    const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
      window: win,
      desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => fetch, isMutationBlocked: () => false },
      scopeApi: S.PrivateStateScope,
    });
    await runtime.prepare();
    win.CTMRootPrivateAccess = runtime.createAccessFacade();
    const state = { editorMode: 'rich', mdSub: 'split', newSessionProvider: 'claude',
      collapsedLifecycle: new Set(), domainNavExpanded: false, expandedGroups: new Set(), childrenCache: {} };
    const context = createPrompt.installPePreferenceClosures(source, { window: win }, state,
      ['setEditorMode', 'setMdSub', 'toggleLifecycleSection', 'toggleDomainNavExpanded',
        'saveNewSessionProvider', 'restoreNewSessionProvider', 'toggleGroup'], {
        document: { getElementById: () => null },
        renderPromptList() {}, renderDomainNav() {}, promptRequest: async () => [],
      });
    context.ensureOwner = context.ensurePePreferenceOwner;
    context.setMode = context.setEditorMode;
    context.setSub = context.setMdSub;
    context.toggleLifecycle = context.toggleLifecycleSection;
    context.toggleDomain = context.toggleDomainNavExpanded;
    context.saveProvider = context.saveNewSessionProvider;
    context.toggleGroup = context.toggleGroup;
    const ownerA = context.ensureOwner();
    assert.ok(ownerA);
    assert.equal(state.editorMode, 'rich', 'legacy editor mode is ignored for owner A');
    assert.equal(state.mdSub, 'split');
    assert.deepEqual([...state.collapsedLifecycle], []);
    assert.equal(state.domainNavExpanded, false);
    assert.deepEqual([...state.expandedGroups], []);
    assert.equal(state.newSessionProvider, 'claude');

    context.setMode('markdown');
    context.setSub('preview');
    context.toggleLifecycle('active');
    context.toggleDomain();
    context.saveProvider('claude');
    assert.equal(ownerA.read('pe_editor_mode'), 'markdown');
    assert.equal(ownerA.read('pe_md_sub'), 'preview');
    assert.equal(ownerA.read('pe_collapsed_lifecycle'), '["active"]');
    assert.equal(ownerA.read('pe_domain_nav_expanded'), '1');
    assert.equal(ownerA.read('ctmPromptNewSessionProvider'), 'claude');
    const keyA = runtime.key('pe_editor_mode', runtime.capture());
    assert.equal(values.get(keyA), 'markdown');
    assert.deepEqual(rawAccess, [], 'the six legacy raw key families receive no reads, writes, or deletes');
    for (const [key, value] of legacyValues) assert.equal(values.get(key), value, `${key} remains untouched`);

    let releaseChildren;
    let enteredChildren;
    const childrenEntered = new Promise(resolve => { enteredChildren = resolve; });
    context.promptRequest = () => { enteredChildren(); return new Promise(resolve => { releaseChildren = resolve; }); };
    const pendingAGroup = context.toggleGroup(41);
    await childrenEntered;
    runtime.invalidate();
    assert.equal(state.editorMode, 'rich', 'retiring A clears its in-memory editor preference');
    assert.equal(state.mdSub, 'split');
    assert.deepEqual([...state.collapsedLifecycle], []);
    assert.equal(state.domainNavExpanded, false);
    assert.deepEqual([...state.expandedGroups], []);
    assert.equal(state.newSessionProvider, 'claude');
    ownerId = 'owner-B';
    await runtime.prepare();
    win.CTMRootPrivateAccess = runtime.createAccessFacade();
    const ownerB = context.ensureOwner();
    assert.ok(ownerB);
    assert.notEqual(keyA, runtime.key('pe_editor_mode', runtime.capture()), 'the genuine runtime scopes A and B separately');
    assert.equal(state.editorMode, 'rich', 'B uses its own default rather than A or global preference values');
    assert.equal(state.mdSub, 'split');
    assert.deepEqual([...state.collapsedLifecycle], []);
    assert.equal(state.domainNavExpanded, false);
    assert.deepEqual([...state.expandedGroups], []);
    assert.equal(state.newSessionProvider, 'claude');
    releaseChildren([{ id: 4101, parent_id: 41 }]);
    await pendingAGroup;
    assert.deepEqual([...state.expandedGroups], [], 'a delayed A group response cannot mutate B state');
    context.promptRequest = async () => [];

    context.setMode('markdown');
    context.setSub('edit');
    context.toggleLifecycle('draft');
    context.toggleDomain();
    context.saveProvider('codex');
    await context.toggleGroup(99);
    assert.equal(ownerB.read('pe_editor_mode'), 'markdown');
    assert.equal(ownerB.read('pe_md_sub'), 'edit');
    assert.equal(ownerB.read('pe_collapsed_lifecycle'), '["draft"]');
    assert.equal(ownerB.read('pe_domain_nav_expanded'), '1');
    assert.equal(ownerB.read('pe_expanded_groups'), '[99]');
    assert.equal(ownerB.read('ctmPromptNewSessionProvider'), 'codex');
    assert.deepEqual(rawAccess, [], 'current preference controls also stay off raw storage');

    runtime.invalidate();
    await runtime.prepare();
    win.CTMRootPrivateAccess = runtime.createAccessFacade();
    const ownerBAgain = context.ensureOwner();
    assert.ok(ownerBAgain);
    assert.equal(state.editorMode, 'markdown');
    assert.equal(state.mdSub, 'edit');
    assert.deepEqual([...state.collapsedLifecycle], ['draft']);
    assert.equal(state.domainNavExpanded, true);
    assert.deepEqual([...state.expandedGroups], [99]);
    assert.equal(state.newSessionProvider, 'codex');
    assert.deepEqual(rawAccess, []);
    runtime.invalidate();
  });

  S.it('retires an old preference owner when the genuine current facade is replaced', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixtureA = createPrompt.createPreferenceRuntimeFixture('owner-A', 31);
    const fixtureB = createPrompt.createPreferenceRuntimeFixture('owner-B', 32);
    await fixtureA.runtime.prepare();
    await fixtureB.runtime.prepare();
    fixtureA.window.CTMRootPrivateAccess = fixtureA.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const context = createPrompt.installPePreferenceClosures(source, fixtureA, state, []);
    const ownerA = context.ensurePePreferenceOwner();
    const leaseA = fixtureA.runtime.capture();
    assert.equal(ownerA.write('pe_editor_mode', 'markdown'), true);
    const keyA = fixtureA.runtime.key('pe_editor_mode', leaseA);
    assert.equal(fixtureA.values.get(keyA), 'markdown');

    fixtureA.window.CTMRootPrivateAccess = fixtureB.runtime.createAccessFacade();
    assert.equal(fixtureA.runtime.isCurrent(leaseA), true, 'runtime A still considers its original lease current');
    assert.equal(ownerA.isCurrent(), false, 'the captured facade is no longer the facade installed on window');
    assert.equal(ownerA.write('pe_editor_mode', 'rich'), false, 'A cannot write after facade replacement');
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    assert.notEqual(ownerA, ownerB);
    assert.equal(state.editorMode, 'rich', 'facade replacement clears A memory before B preparation');
    assert.equal(fixtureA.values.get(keyA), 'markdown', 'the retired actor cannot overwrite its earlier value');
    assert.equal(fixtureB.runtime.storageFor(fixtureB.runtime.capture()).getItem('pe_editor_mode'), null);
    fixtureA.runtime.invalidate();
    fixtureB.runtime.invalidate();
  });

  S.it('does not apply held deep-search group expansion after its owner retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 41);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    let release;
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    let scheduledSearch;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['_deepSearchDebounced', '_deepSearch'], {
      API: path => path,
      fetch: () => { entered(); return new Promise(resolve => { release = resolve; }); },
      setTimeout: callback => { scheduledSearch = callback; return 0; },
      clearTimeout() {},
    }, 'let _allPromptsForSearch = null; let _searchSeq = 0; let _deepSearchTimer = null;');
    const ownerA = context.ensurePePreferenceOwner();
    assert.ok(ownerA);
    context._deepSearchDebounced('needle');
    const pending = scheduledSearch();
    await requestEntered;
    fixture.runtime.invalidate();
    fixture.setIdentity('owner-B', 42);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    release({ json: async () => [{ id: 4201, parent_id: 42, content: 'needle' }] });
    await pending;
    assert.deepEqual([...state.expandedGroups], [], 'A search response does not expand B groups');
    fixture.runtime.invalidate();
  });

  S.it('does not apply a held duplicate response group ID after its owner retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 51);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState([{ id: 7, child_count: 2 }]);
    let release;
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['duplicatePrompt'], {
      API: path => path,
      fetch: () => { entered(); return new Promise(resolve => { release = resolve; }); },
    });
    assert.ok(context.ensurePePreferenceOwner());
    const pending = context.duplicatePrompt(7);
    await requestEntered;
    fixture.runtime.invalidate();
    fixture.setIdentity('owner-B', 52);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    release({ json: async () => ({ id: 5201 }) });
    await pending;
    assert.deepEqual([...state.expandedGroups], [], 'A duplicate response does not add its group ID to B');
    fixture.runtime.invalidate();
  });

  S.it('does not apply a held drag-group response group ID after its owner retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 61);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState([{ id: 99, child_count: 2 }]);
    const targetItem = { dataset: { id: '99' }, classList: { contains: () => false } };
    const target = { closest: selector => selector === '.prompt-item' ? targetItem : null };
    let release;
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['onDragMouseUp'], {
      document: {
        getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
        removeEventListener() {}, elementFromPoint: () => target,
      },
      promptRequest: () => { entered(); return new Promise(resolve => { release = resolve; }); },
      loadPrompts: async () => {},
    }, 'let dragState = { id: 7, isDragging: true, isChild: false, parentId: null, ghost: null };');
    assert.ok(context.ensurePePreferenceOwner());
    const pending = context.onDragMouseUp({ clientX: 1, clientY: 1 });
    await requestEntered;
    fixture.runtime.invalidate();
    fixture.setIdentity('owner-B', 62);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    release({});
    await pending;
    assert.deepEqual([...state.expandedGroups], [], 'A drag response does not expand B groups');
    fixture.runtime.invalidate();
  });

  S.it('does not apply a held child-creation group ID after its owner retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 71);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState([{ id: 77, starred: false }]);
    let release;
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['createChildPrompt'], {
      promptRequest: () => { entered(); return new Promise(resolve => { release = resolve; }); },
      loadPrompts: async () => {}, openPrompt: async () => {},
    });
    assert.ok(context.ensurePePreferenceOwner());
    const pending = context.createChildPrompt(77);
    await requestEntered;
    fixture.runtime.invalidate();
    fixture.setIdentity('owner-B', 72);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    release({ id: 7201 });
    await pending;
    assert.deepEqual([...state.expandedGroups], [], 'A child-creation response does not expand B groups');
    fixture.runtime.invalidate();
  });

  S.it('does not delete B group state when A child refresh fails after retirement', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 81);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    let rejectChildren;
    let enteredChildren;
    const childrenEntered = new Promise(resolve => { enteredChildren = resolve; });
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      _invalidateSearchCache() {},
      fetchFn: url => {
        if (url === '/prompts') return Promise.resolve(createPrompt.jsonResponse([{ id: 41, child_count: 2 }]));
        enteredChildren();
        return new Promise((_resolve, reject) => { rejectChildren = reject; });
      },
    }, 'let _openPromptSeq = 0; let _cursorNavActive = false;');
    const ownerA = context.ensurePePreferenceOwner();
    state.expandedGroups.add(41);
    ownerA.write('pe_expanded_groups', '[41]');
    const pendingA = context.loadPrompts();
    await childrenEntered;

    fixture.runtime.invalidate();
    fixture.setIdentity('owner-B', 82);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const ownerB = context.ensurePePreferenceOwner();
    assert.ok(ownerB);
    state.expandedGroups.add(41);
    state.childrenCache[41] = [{ id: 4101, title: 'B child' }];
    ownerB.write('pe_expanded_groups', '[41]');
    const bGroupSet = state.expandedGroups;
    const bCache = state.childrenCache[41];

    rejectChildren(new Error('A child refresh failed'));
    await pendingA;
    assert.equal(state.expandedGroups, bGroupSet);
    assert.deepEqual([...state.expandedGroups], [41], 'A failure cannot delete B’s same-ID group');
    assert.equal(state.childrenCache[41], bCache, 'A failure cannot delete B’s same-ID child cache');
    assert.equal(ownerB.read('pe_expanded_groups'), '[41]');
    fixture.runtime.invalidate();
  });

  S.it('does not reconcile B group IDs against a held A prompt-list response', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 91);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const heldResponse = createPrompt.createHeldNativeJsonResponse([{ id: 41, title: 'A stale row', child_count: 0 }]);
    const editorElements = Object.fromEntries([
      'pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty',
    ].map(id => [id, { style: { display: 'unset' } }]));
    let searchHashInvalidations = 0;
    let promptRenders = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      document: { getElementById: id => editorElements[id] || null },
      _invalidateSearchCache() { searchHashInvalidations += 1; },
      renderPromptList() { promptRenders += 1; },
      fetchFn: url => {
        assert.equal(url, '/prompts');
        return Promise.resolve(heldResponse.response);
      },
    });
    const ownerA = context.ensurePePreferenceOwner();
    state.expandedGroups.add(41);
    ownerA.write('pe_expanded_groups', '[41]');
    let pendingA;
    try {
      pendingA = context.loadPrompts();
      await heldResponse.bodyStarted;

      fixture.runtime.invalidate();
      fixture.setIdentity('owner-B', 92);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      const ownerB = context.ensurePePreferenceOwner();
      assert.ok(ownerB);
      const bPrompts = [{ id: 92, title: 'B current prompt' }];
      state.prompts = bPrompts;
      state.currentFolderId = 92;
      state.currentPromptId = 92;
      state.expandedGroups.add(41);
      const bChildren = [{ id: 4102, title: 'B child' }];
      state.childrenCache[41] = bChildren;
      ownerB.write('pe_expanded_groups', '[41]');
      const bGroupSet = state.expandedGroups;
      const bChildrenCache = state.childrenCache;
      const bSearchCache = { owner: 'B', version: 7 };
      state.promptSearchCache = bSearchCache;
      const bEditorStyles = Object.fromEntries(Object.entries(editorElements)
        .map(([id, element]) => [id, element.style.display]));
      for (const id of ['pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper']) {
        editorElements[id].style.display = 'block';
      }
      editorElements['pe-editor-empty'].style.display = 'none';
      const renderBaseline = promptRenders;
      const hashBaseline = searchHashInvalidations;

      heldResponse.release();
      await pendingA;

      assert.equal(state.expandedGroups, bGroupSet);
      assert.deepEqual([...state.expandedGroups], [41], 'A missing-group result cannot prune B’s same-ID group');
      assert.equal(state.childrenCache, bChildrenCache);
      assert.equal(state.childrenCache[41], bChildren, 'A cannot replace B’s child cache');
      assert.equal(ownerB.read('pe_expanded_groups'), '[41]');
      assert.equal(state.prompts, bPrompts, 'A’s rows cannot replace B’s prompt array');
      assert.deepEqual(state.prompts, [{ id: 92, title: 'B current prompt' }]);
      assert.equal(state.currentPromptId, 92, 'A cannot clear B’s current editor selection');
      assert.equal(state.currentFolderId, 92);
      assert.deepEqual(Object.fromEntries(Object.entries(editorElements)
        .map(([id, element]) => [id, element.style.display])), {
        ...bEditorStyles,
        'pe-meta-bar': 'block', 'pe-editor-toolbar': 'block',
        'pe-editor-wrapper': 'block', 'pe-editor-empty': 'none',
      }, 'A cannot change B editor visibility');
      assert.equal(promptRenders, renderBaseline, 'A cannot render over B');
      assert.equal(searchHashInvalidations, hashBaseline, 'A cannot invalidate B search/hash state');
      assert.equal(state.promptSearchCache, bSearchCache, 'A cannot replace B search cache state');
    } finally {
      heldResponse.release();
      if (pendingA) await pendingA;
      fixture.runtime.invalidate();
    }
  });

  S.it('prunes a current owner missing group from its in-memory preference state', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 101);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const currentRows = [{ id: 4103, title: 'Current prompt', child_count: 0 }];
    state.currentPromptId = 4103;
    const editorElements = Object.fromEntries([
      'pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty',
    ].map(id => [id, { style: { display: id === 'pe-editor-empty' ? 'none' : 'block' } }]));
    let promptRenders = 0;
    let searchHashInvalidations = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      document: { getElementById: id => editorElements[id] || null },
      _invalidateSearchCache() { searchHashInvalidations += 1; },
      renderPromptList() { promptRenders += 1; },
      fetchFn: async url => {
        assert.equal(url, '/prompts');
        return createPrompt.jsonResponse(currentRows);
      },
    });
    const owner = context.ensurePePreferenceOwner();
    state.expandedGroups.add(41);
    state.childrenCache[41] = [{ id: 4103, title: 'Old child' }];
    owner.write('pe_expanded_groups', '[41]');
    await context.loadPrompts();
    assert.deepEqual([...state.expandedGroups], []);
    assert.equal(Object.hasOwn(state.childrenCache, 41), false);
    assert.equal(state.currentPromptId, 4103, 'a still-present current prompt remains selected');
    assert.deepEqual(state.prompts, currentRows);
    assert.equal(promptRenders, 1, 'the current owner renders the loaded list');
    assert.equal(searchHashInvalidations, 1, 'the current owner invalidates the search hash once');
    assert.deepEqual(Object.fromEntries(Object.entries(editorElements)
      .map(([id, element]) => [id, element.style.display])), {
      'pe-meta-bar': 'block', 'pe-editor-toolbar': 'block',
      'pe-editor-wrapper': 'block', 'pe-editor-empty': 'none',
    }, 'the current owner preserves normal visible-editor behavior');
    fixture.runtime.invalidate();
  });

  S.it('does not publish a held A folder response over B same-ID folders', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 111);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const heldResponse = createPrompt.createHeldNativeJsonResponse([{ id: 41, name: 'A stale folder' }]);
    let folderRenders = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      renderFolderTree() { folderRenders += 1; },
      fetchFn: url => {
        assert.equal(url, '/folders');
        return Promise.resolve(heldResponse.response);
      },
    });
    let pendingA;
    try {
      pendingA = context.loadFolders();
      await heldResponse.bodyStarted;

      fixture.runtime.invalidate();
      fixture.setIdentity('owner-B', 112);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      assert.ok(context.ensurePePreferenceOwner());
      const bFolders = [{ id: 41, name: 'B current folder' }];
      state.folders = bFolders;
      const renderBaseline = folderRenders;

      heldResponse.release();
      await pendingA;

      assert.equal(state.folders, bFolders, 'A cannot replace B’s folders reference');
      assert.deepEqual(state.folders, [{ id: 41, name: 'B current folder' }],
        'same numeric folder IDs do not make A’s response current for B');
      assert.equal(folderRenders, renderBaseline, 'A cannot render folders over B');
    } finally {
      heldResponse.release();
      if (pendingA) await pendingA;
      fixture.runtime.invalidate();
    }
  });

  S.it('publishes folders for the unchanged current owner', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 121);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const folders = [{ id: 7, name: 'Current folder' }];
    let folderRenders = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      renderFolderTree() { folderRenders += 1; },
      fetchFn: async url => {
        assert.equal(url, '/folders');
        return createPrompt.jsonResponse(folders);
      },
    });
    try {
      assert.ok(context.ensurePePreferenceOwner());
      await context.loadFolders();
      assert.deepEqual(state.folders, folders);
      assert.deepEqual(state.folders, [{ id: 7, name: 'Current folder' }]);
      assert.equal(folderRenders, 1);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('fails closed without a prepared Root owner instead of publishing an empty load', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 125);
    const state = createPrompt.createPreferenceTestState();
    const originalFolders = [{ id: 8, name: 'Visible folder' }];
    state.folders = originalFolders;
    let requests = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      fetchFn: async () => { requests += 1; return createPrompt.jsonResponse([]); },
    });
    await assert.rejects(context.loadFolders(), error => error.code === 'private_scope_unavailable');
    assert.equal(requests, 0);
    assert.equal(state.folders, originalFolders);
  });

  S.it('does not publish malformed folder or prompt payloads', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 126);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const originalFolders = [{ id: 9, name: 'Keep folder' }];
    const originalPrompts = [{ id: 10, title: 'Keep prompt' }];
    state.folders = originalFolders;
    state.prompts = originalPrompts;
    let folderRenders = 0;
    let promptRenders = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders', 'loadPrompts'], {
      fetchFn: async url => createPrompt.jsonResponse(url === '/folders' ? { folders: [] } : { prompts: [] }),
      renderFolderTree() { folderRenders += 1; },
      renderPromptList() { promptRenders += 1; },
      _invalidateSearchCache() {},
    });
    try {
      assert.ok(context.ensurePePreferenceOwner());
      await assert.rejects(context.loadFolders(), /Folder list is temporarily unavailable/);
      await assert.rejects(context.loadPrompts(), /Prompt list is temporarily unavailable/);
      assert.equal(state.folders, originalFolders);
      assert.equal(state.prompts, originalPrompts);
      assert.equal(folderRenders, 0);
      assert.equal(promptRenders, 0);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps original-owner child continuation on the captured cache while current', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 127);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const promptRows = [{ id: 41, title: 'Current group', child_count: 1 }];
    const childRows = [{ id: 4101, parent_id: 41, title: 'Current child' }];
    let rendered = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      fetchFn: async url => createPrompt.jsonResponse(url === '/prompts' ? promptRows : childRows),
      _invalidateSearchCache() {},
      renderPromptList() { rendered += 1; },
    });
    try {
      const owner = context.ensurePePreferenceOwner();
      assert.ok(owner);
      state.expandedGroups.add(41);
      owner.write('pe_expanded_groups', '[41]');
      await context.loadPrompts();
      assert.deepEqual(state.prompts, promptRows);
      assert.deepEqual(state.childrenCache[41], childRows);
      assert.deepEqual([...state.expandedGroups], [41]);
      assert.equal(rendered, 1);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('does not retry or retain a pending GET delay after its owner retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 128);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const timers = new Map();
    let nextTimerId = 0;
    let delayStarted;
    const started = new Promise(resolve => { delayStarted = resolve; });
    let attempts = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      fetchFn: async () => { attempts += 1; return createPrompt.jsonResponse({ error: 'busy' }, 503); },
      lifetimeSetTimeout: callback => {
        const timerId = ++nextTimerId;
        timers.set(timerId, callback);
        delayStarted();
        return timerId;
      },
      lifetimeClearTimeout: timerId => timers.delete(timerId),
    });
    let pending;
    try {
      assert.ok(context.ensurePePreferenceOwner());
      pending = context.loadFolders();
      await started;
      fixture.runtime.invalidate();
      await pending;
      assert.equal(attempts, 1, 'a retirement during retry delay does not replay the GET');
      assert.equal(timers.size, 0, "the owner's pending delay is canceled and released");
    } finally {
      fixture.runtime.invalidate();
      if (pending) await pending;
    }
  });

  S.it('settles all owned retry delays when timer cleanup throws', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 1281);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const timers = new Map();
    let nextTimerId = 0;
    let resolveDelaysReady;
    const delaysReady = new Promise(resolve => { resolveDelaysReady = resolve; });
    let clearFailures = 1;
    let settled = 0;
    const cleanupPhases = [];
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders', 'loadPrompts'], {
      noAbortController: true,
      fetchFn: async () => createPrompt.jsonResponse({ error: 'busy' }, 503),
      _invalidateSearchCache() {},
      reportCleanupFailure: phase => cleanupPhases.push(phase),
      lifetimeSetTimeout: callback => {
        const timerId = ++nextTimerId;
        timers.set(timerId, callback);
        if (timers.size === 2) resolveDelaysReady();
        return timerId;
      },
      lifetimeClearTimeout: timerId => {
        if (clearFailures > 0) {
          clearFailures -= 1;
          throw new Error('controlled clear failure');
        }
        timers.delete(timerId);
      },
    });
    let foldersPending;
    let promptsPending;
    try {
      assert.ok(context.ensurePePreferenceOwner());
      foldersPending = context.loadFolders().then(() => { settled += 1; }, () => { settled += 1; });
      promptsPending = context.loadPrompts().then(() => { settled += 1; }, () => { settled += 1; });
      await delaysReady;
      fixture.runtime.invalidate();
      await S.waitFor(() => settled === 2, {
        intervalMs: 10, label: 'all owner retry delays settle after cleanup failure',
      });
      assert.equal(settled, 2,
        'a timer cleanup exception cannot skip rejection of the current and remaining owner delays');
      assert.deepEqual(cleanupPhases, ['timer_clear_failed'],
        'cleanup reports one bounded fixed phase without owner or request data');
    } finally {
      timers.clear();
      fixture.runtime.invalidate();
      // These promises settle under the expected cleanup contract. On the old
      // path they remain pending, but the fixture owns no live timer handles.
      if (settled === 2) await Promise.all([foldersPending, promptsPending]);
    }
  });

  S.it('continues a current GET retry when natural timer cleanup callbacks throw', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 1282);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const timers = new Map();
    let nextTimerId = 0;
    let resolveDelayStarted;
    const delayStarted = new Promise(resolve => { resolveDelayStarted = resolve; });
    let attempts = 0;
    const cleanupPhases = [];
    class RemoveListenerFailureController extends AbortController {
      constructor() {
        super();
        this.signal.removeEventListener = () => { throw new Error('controlled listener removal failure'); };
      }
    }
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      abortController: RemoveListenerFailureController,
      fetchFn: async () => {
        attempts += 1;
        return attempts === 1
          ? createPrompt.jsonResponse({ error: 'busy' }, 503)
          : createPrompt.jsonResponse([{ id: 17, name: 'Recovered folder' }]);
      },
      reportCleanupFailure: phase => cleanupPhases.push(phase),
      lifetimeSetTimeout: callback => {
        const timerId = ++nextTimerId;
        timers.set(timerId, callback);
        resolveDelayStarted();
        return timerId;
      },
      lifetimeClearTimeout: () => { throw new Error('controlled timer removal failure'); },
    });
    let pending;
    let settled = false;
    try {
      assert.ok(context.ensurePePreferenceOwner());
      pending = context.loadFolders();
      pending.then(() => { settled = true; }, () => { settled = true; });
      await delayStarted;
      const timerCallback = timers.values().next().value;
      let callbackThrew = false;
      try { timerCallback(); }
      catch (_) { callbackThrew = true; }
      assert.equal(callbackThrew, false,
        'natural timer cleanup faults must not escape or strand the retry promise');
      await S.waitFor(() => attempts === 2 && settled, {
        intervalMs: 10, label: 'current GET retry completes after timer cleanup faults',
      });
      assert.equal(attempts, 2, 'the existing retry policy performs its one required retry');
      assert.deepEqual(state.folders, [{ id: 17, name: 'Recovered folder' }]);
      assert.deepEqual(cleanupPhases, ['timer_clear_failed', 'abort_listener_remove_failed']);
    } finally {
      timers.clear();
      fixture.runtime.invalidate();
      if (settled && pending) await pending;
    }
  });

  S.it('fences held response bodies even when AbortController is unavailable', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 129);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const response = createPrompt.createHeldNativeJsonResponse([{ id: 41, name: 'A stale folder' }]);
    const bFolders = [{ id: 41, name: 'B current folder' }];
    let renders = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      noAbortController: true,
      fetchFn: async () => response.response,
      renderFolderTree() { renders += 1; },
    });
    let pendingA;
    try {
      pendingA = context.loadFolders();
      await response.bodyStarted;
      fixture.runtime.invalidate();
      fixture.setIdentity('owner-B', 130);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      state.folders = bFolders;
      response.release();
      await pendingA;
      assert.equal(state.folders, bFolders);
      assert.equal(renders, 0);
    } finally {
      response.release();
      if (pendingA) await pendingA;
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps only the newest same-owner prompt-list load when responses finish out of order', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 131);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const olderResponse = createPrompt.createHeldNativeJsonResponse([{ id: 1, title: 'Older rows' }]);
    const newerRows = [{ id: 2, title: 'Newer rows' }];
    let requestCount = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      _invalidateSearchCache() {},
      fetchFn: url => {
        assert.equal(url, '/prompts');
        requestCount += 1;
        if (requestCount === 1) return Promise.resolve(olderResponse.response);
        return Promise.resolve(createPrompt.jsonResponse(newerRows));
      },
    });
    let olderLoad;
    try {
      assert.ok(context.ensurePePreferenceOwner());
      olderLoad = context.loadPrompts();
      await olderResponse.bodyStarted;
      await context.loadPrompts();
      assert.deepEqual(state.prompts, newerRows);

      olderResponse.release();
      await olderLoad;
      assert.deepEqual(state.prompts, newerRows,
        'an older response for the same owner cannot replace the newer completed load');
    } finally {
      olderResponse.release();
      if (olderLoad) await olderLoad;
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps only the newest same-owner folder load when responses finish out of order', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 141);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const olderResponse = createPrompt.createHeldNativeJsonResponse([{ id: 1, name: 'Older folder' }]);
    const newerFolders = [{ id: 2, name: 'Newer folder' }];
    let requestCount = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      renderFolderTree() {},
      fetchFn: url => {
        assert.equal(url, '/folders');
        requestCount += 1;
        if (requestCount === 1) return Promise.resolve(olderResponse.response);
        return Promise.resolve(createPrompt.jsonResponse(newerFolders));
      },
    });
    let olderLoad;
    try {
      assert.ok(context.ensurePePreferenceOwner());
      olderLoad = context.loadFolders();
      await olderResponse.bodyStarted;
      await context.loadFolders();
      assert.deepEqual(state.folders, newerFolders);

      olderResponse.release();
      await olderLoad;
      assert.deepEqual(state.folders, newerFolders,
        'an older response for the same owner cannot replace the newer completed load');
    } finally {
      olderResponse.release();
      if (olderLoad) await olderLoad;
      fixture.runtime.invalidate();
    }
  });

  S.it('does not start a folder load after auth identity changes without re-preparing the owner', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 151);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const existingFolders = [{ id: 15, name: 'A current folder' }];
    state.folders = existingFolders;
    let folderReads = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadFolders'], {
      renderFolderTree() {},
      fetchFn: async url => {
        assert.equal(url, '/folders');
        folderReads += 1;
        return createPrompt.jsonResponse([{ id: 16, name: 'B response folder' }]);
      },
    });
    try {
      const preparedOwner = context.ensurePePreferenceOwner();
      assert.ok(preparedOwner);
      fixture.setIdentity('owner-B', 152);
      assert.equal(context.ensurePePreferenceOwner(), preparedOwner,
        'backend identity changes are not mistaken for a re-prepared private-state lease');
      assert.equal(preparedOwner.isCurrent(), true,
        'the already-prepared lease remains the only current owner until runtime re-preparation');
      await context.loadFolders();
      assert.equal(folderReads, 0,
        'the content loader must not issue a request using an owner whose auth identity has changed');
      assert.equal(state.folders, existingFolders,
        'a denied stale-owner load leaves the previously visible folder rows untouched');
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('does not read prompt query fields after raw auth changes before fresh verification', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('owner-A', 153);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    let queryFieldReads = 0;
    let requests = 0;
    let hashInvalidations = 0;
    const queryFields = Object.fromEntries(['pe-prompt-search', 'pe-lifecycle-filter'].map(id => [id, {
      get value() { queryFieldReads += 1; return 'private query value'; },
    }]));
    const context = createPrompt.installPePreferenceClosures(source, fixture, state, ['loadPrompts'], {
      document: {
        getElementById: id => queryFields[id] || null,
      },
      fetchFn: async () => { requests += 1; return createPrompt.jsonResponse([]); },
      _invalidateSearchCache() { hashInvalidations += 1; },
    });
    try {
      fixture.setIdentity('owner-B', 154);
      await context.loadPrompts();
      assert.equal(queryFieldReads, 0,
        'search and lifecycle values must not be observed before original-owner fresh verification');
      assert.equal(requests, 0, 'an invalid original owner cannot send the captured filter query');
      assert.equal(hashInvalidations, 0, 'denial occurs before search/hash state effects');
    } finally {
      fixture.runtime.invalidate();
    }
  });
});