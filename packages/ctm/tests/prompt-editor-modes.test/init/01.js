'use strict';
// @test-inputs: ../../../public/js/prompts.js
const S = require('../state');
const createPrompt = require('../parts/01-create-prompt');
const assert = require('node:assert');
const fs = require('node:fs');
const pathModule = require('node:path');



{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; }




{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }
S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.PEPrivatePreferences = require('../../../public/js/pe-private-preferences');
S.PEPrivateContentLifetime = require('../../../public/js/pe-private-content-lifetime');
{ const __split_t = require('../../../public/js/pe-private-backup-view'); S.createBackupView = __split_t.createBackupView; }
{ const __split_t = require('../../../bin/dashboard-client-source'); S.functionSpans = __split_t.functionSpans; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }

S.netReliabilityApi = undefined;

{ const __split_t = require('../../../public/js/prompt-editor-modes.js'); S.estimateTokens = __split_t.estimateTokens; S.extractTemplateVars = __split_t.extractTemplateVars; S.highlightMarkdownSource = __split_t.highlightMarkdownSource; S.escapeHtml = __split_t.escapeHtml; S.decorateVarChips = __split_t.decorateVarChips; S.stripVarChips = __split_t.stripVarChips; }

S.describe('estimateTokens', () => {
  S.it('is 0 for empty/whitespace', () => {
    assert.strictEqual(S.estimateTokens(''), 0);
    assert.strictEqual(S.estimateTokens('   '), 0);
  });
  S.it('approximates ~4 chars per token (ceil)', () => {
    assert.strictEqual(S.estimateTokens('abcd'), 1);
    assert.strictEqual(S.estimateTokens('abcde'), 2);
    assert.strictEqual(S.estimateTokens('a'.repeat(40)), 10);
  });
});

S.describe('Prompt Editor bootstrap child ownership', () => {
  S.it('does not let an A bootstrap child recapture B after the parent lease retires', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('same-pe-owner', 201);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const bFolders = [{ id: 201, name: 'B folders' }];
    state.folders = bFolders;
    let reads = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state,
      ['peBootstrapContext', 'loadFolders'], {
        fetchFn: async () => { reads += 1; return createPrompt.jsonResponse([{ id: 201, name: 'stale A folder' }]); },
      });
    const bootstrapA = context._peContentLifetime.captureBootstrapContext();
    assert.ok(bootstrapA);
    try {
      fixture.runtime.invalidate();
      fixture.setIdentity('same-pe-owner', 202);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      assert.ok(context.ensurePePreferenceOwner());

      await assert.rejects(context.loadFolders(bootstrapA), error => error.code === 'private_scope_invalidated');
      assert.equal(reads, 0, 'the child cannot recapture B and issue A-originated content work');
      assert.equal(state.folders, bFolders, 'B remains the current folder owner');
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('publishes current auxiliary reads and keeps startup settings hydration read-only', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('current-pe-owner', 211);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const nodes = {
      'pe-editor': { style: {} }, 'pe-zoom-select': { value: '' }, 'pe-font-select': { value: '' },
      'pe-status-prompts': { textContent: '', title: '' },
      'pe-status-patterns': { textContent: '', title: '' },
      'pe-status-harvest': { textContent: '', title: '' },
      'pe-pattern-suggestions': { innerHTML: '' },
    };
    const requests = [];
    const puts = [];
    let context;
    const setup = `let currentZoom = 100; const DEFAULT_FONT = "'Courier New', Courier, monospace";
      this.setTestCurrentZoom = value => { currentZoom = value; };
      this.getTestCurrentZoom = () => currentZoom;`;
    context = createPrompt.installPePreferenceClosures(source, fixture, state, [
      'peBootstrapContext', 'loadPromptEditorSettings', 'loadHarvestStats',
      'loadPatternSuggestions', 'loadDomainStatsAndMaybeAutoTag', 'loadPrompts', 'applyZoom', 'setEditorFont',
    ], {
      document: { getElementById: id => nodes[id] || null },
      fetch: async (url, init) => { puts.push({ url, init }); return { ok: true }; },
      fetchFn: async (url, init = {}) => {
        requests.push({ url, method: init.method || 'GET' });
        if (url === '/settings?prefix=ui_pe_') return createPrompt.jsonResponse({ ui_pe_editor_zoom: 125, ui_pe_editor_font: 'Fixture Mono' });
        if (url === '/harvest/stats') return createPrompt.jsonResponse({ promptCount: 8, patternCount: 3, lastScanAt: '2026-10-12T00:00:00Z' });
        if (url === '/prompts/pattern-suggestions') return createPrompt.jsonResponse({ suggestions: [{ id: 1, example_text: 'safe & useful', frequency: 2 }] });
        if (url === '/prompts/domain-stats') return createPrompt.jsonResponse({ domains: { general: 1 } });
        if (url === '/prompts/auto-tag') return createPrompt.jsonResponse({ ok: true });
        if (url === '/prompts') return createPrompt.jsonResponse([]);
        throw new Error(`unexpected bootstrap request ${url}`);
      },
      applySettingsZoom(value, targets) {
        context.setTestCurrentZoom(value);
        context.applyZoom({ persist: false, editorElement: targets.editor, zoomSelect: targets.zoom });
      },
      applySettingsFont(value, targets) {
        context.setEditorFont(value, { persist: false, editorElement: targets.editor, fontSelect: targets.font });
      },
      formatTimeAgo: () => '2m ago',
      escHtml: S.escapeHtml,
    }, setup);
    const bootstrapContext = context._peContentLifetime.captureBootstrapContext();
    try {
      assert.ok(bootstrapContext);
      await Promise.all([
        context.loadPromptEditorSettings(bootstrapContext),
        context.loadHarvestStats(bootstrapContext),
        context.loadPatternSuggestions(bootstrapContext),
        context.loadDomainStatsAndMaybeAutoTag(bootstrapContext),
      ]);

      assert.equal(context.getTestCurrentZoom(), 125);
      assert.equal(nodes['pe-editor'].style.zoom, 1.25);
      assert.equal(nodes['pe-zoom-select'].value, 125);
      assert.equal(nodes['pe-editor'].style.fontFamily, 'Fixture Mono');
      assert.equal(nodes['pe-font-select'].value, 'Fixture Mono');
      assert.deepEqual(puts, [], 'startup settings hydration must not issue settings PUTs');
      assert.equal(nodes['pe-status-prompts'].textContent, 'Prompts: 8');
      assert.equal(nodes['pe-status-patterns'].textContent, 'Patterns: 3');
      assert.equal(nodes['pe-status-harvest'].textContent, 'Last harvest: 2m ago');
      assert.match(nodes['pe-pattern-suggestions'].innerHTML, /safe &amp; useful/);
      assert.deepEqual(state.domainStats, { general: 1 });
      assert.equal(requests.filter(request => request.url === '/prompts/auto-tag' && request.method === 'POST').length, 1,
        'the unchanged general-only domain policy performs its one current-owner mutation');
      assert.equal(state.prompts.length, 0, 'the successful tag refresh retains the current bootstrap child');

      context.applyZoom();
      context.setEditorFont('User Selected Mono');
      assert.equal(puts.length, 2, 'ordinary user controls retain their default persisted behavior');
      assert.deepEqual(puts.map(({ init }) => JSON.parse(init.body)), [
        { ui_pe_editor_zoom: 125 }, { ui_pe_editor_font: 'User Selected Mono' },
      ]);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('does not apply A font hydration after the synchronous zoom callback retires A', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('settings-callback-owner', 216);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const nodes = {
      'pe-editor': { style: {} }, 'pe-zoom-select': { value: '' }, 'pe-font-select': { value: '' },
    };
    const puts = [];
    let context;
    let bPreparation;
    let fontApplications = 0;
    const setup = `let currentZoom = 100; const DEFAULT_FONT = "'Courier New', Courier, monospace";
      this.setTestCurrentZoom = value => { currentZoom = value; };
      this.getTestCurrentZoom = () => currentZoom;`;
    context = createPrompt.installPePreferenceClosures(source, fixture, state,
      ['peBootstrapContext', 'loadPromptEditorSettings', 'applyZoom', 'setEditorFont'], {
        setup,
        document: { getElementById: id => nodes[id] || null },
        fetch: async (url, init) => { puts.push({ url, init }); return { ok: true }; },
        fetchFn: async url => {
          assert.equal(url, '/settings?prefix=ui_pe_');
          return createPrompt.jsonResponse({ ui_pe_editor_zoom: 125, ui_pe_editor_font: 'A font' });
        },
        applySettingsZoom(value, targets) {
          context.setTestCurrentZoom(value);
          context.applyZoom({ persist: false, editorElement: targets.editor, zoomSelect: targets.zoom });
          fixture.runtime.invalidate();
          fixture.setIdentity('settings-callback-owner', 217);
          bPreparation = fixture.runtime.prepare();
          nodes['pe-editor'] = { style: {} };
          nodes['pe-zoom-select'] = { value: '' };
          nodes['pe-font-select'] = { value: '' };
        },
        applySettingsFont(value, targets) {
          fontApplications += 1;
          context.setEditorFont(value, { persist: false, editorElement: targets.editor, fontSelect: targets.font });
        },
      });
    const bootstrapA = context._peContentLifetime.captureBootstrapContext();
    try {
      assert.ok(bootstrapA);
      await context.loadPromptEditorSettings(bootstrapA);
      await bPreparation;
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      assert.ok(context.ensurePePreferenceOwner());

      assert.equal(fontApplications, 0, 'the zoom callback retirement is checked before A font publication');
      assert.deepEqual(nodes['pe-editor'].style, {}, 'no A settings are applied to B editor DOM');
      assert.equal(nodes['pe-zoom-select'].value, '', 'B zoom selection remains untouched');
      assert.equal(nodes['pe-font-select'].value, '', 'B font selection remains untouched');
      assert.deepEqual(puts, [], 'hydration continues to be read-only during owner handoff');
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('does not publish stale domain stats or dispatch auto-tag POST after A body retirement', async () => {
    const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
    const fixture = createPrompt.createPreferenceRuntimeFixture('same-domain-owner', 221);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const state = createPrompt.createPreferenceTestState();
    const bDomainStats = { bOnly: 4 };
    state.domainStats = bDomainStats;
    const held = createPrompt.createHeldNativeJsonResponse({ domains: { general: 1 } });
    let posts = 0;
    const context = createPrompt.installPePreferenceClosures(source, fixture, state,
      ['peBootstrapContext', 'loadDomainStatsAndMaybeAutoTag'], {
        fetchFn: async (url, init = {}) => {
          if (url === '/prompts/domain-stats') return held.response;
          if (url === '/prompts/auto-tag' && init.method === 'POST') { posts += 1; return createPrompt.jsonResponse({ ok: true }); }
          throw new Error(`unexpected bootstrap request ${url}`);
        },
      });
    const bootstrapA = context._peContentLifetime.captureBootstrapContext();
    let pendingA;
    try {
      pendingA = context.loadDomainStatsAndMaybeAutoTag(bootstrapA);
      await held.bodyStarted;
      fixture.runtime.invalidate();
      fixture.setIdentity('same-domain-owner', 222);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      assert.ok(context.ensurePePreferenceOwner());
      state.domainStats = bDomainStats;
      held.release();
      await pendingA;

      assert.equal(state.domainStats, bDomainStats, 'the retired domain response cannot replace B stats');
      assert.equal(posts, 0, 'A cannot dispatch the general-only auto-tag POST after losing its response lease');
    } finally {
      held.release();
      if (pendingA) await pendingA;
      fixture.runtime.invalidate();
    }
  });
});

S.describe('Prompt Editor destructive actions retain their owner', () => {
  S.it('keeps a held folder DELETE from clearing or reloading the replacement owner', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-A', 701);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'folder');
    fixture.handleFetch = async () => { entered(); await held; return createPrompt.jsonResponse({ ok: true }); };
    let pending;
    try {
      pending = harness.context.deleteFolderItem(42);
      await requestEntered;
      fixture.runtime.invalidate();
      fixture.setIdentity('delete-B', 702);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      harness.state.currentFolderId = 42;
      release();
      await pending;
      assert.equal(harness.state.currentFolderId, 42, 'A completion cannot clear B folder selection');
      assert.equal(harness.effects.renders.length, 0, 'A completion cannot reload B folders or prompts');
    } finally {
      release();
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps a held native linked-info JSON body from confirming or deleting for the replacement owner', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-prompt-A', 711);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const held = createPrompt.makeHeldNativeJson({ totalCount: 0, linked: [] });
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'prompt');
    fixture.handleFetch = async () => held.response;
    let pending;
    try {
      pending = harness.context.deletePromptItem(7);
      await held.jsonStarted;
      fixture.runtime.invalidate();
      fixture.setIdentity('delete-prompt-B', 712);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      const acceptedBeforeRelease = harness.requests.map(({ path, method }) => ({ path, method }));
      assert.equal(held.release(), true, 'the controlled native JSON body was released');
      await pending;
      assert.equal(harness.effects.confirms.length, 0, 'A linked-info completion cannot prompt B');
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), acceptedBeforeRelease,
        'no destructive request follows the held linked-info body');
      assert.deepEqual(harness.effects.promptsDeleted, [], 'B queue callback is untouched');
      assert.equal(harness.effects.hashes, 0, 'B editor/hash state is untouched');
    } finally {
      held.release();
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('stops bulk deletion after the first held cleanup when ownership changes', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-bulk-A', 721);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'bulk');
    harness.context.togglePromptSelect(7, true);
    fixture.handleFetch = async () => {
      entered();
      await held;
      return createPrompt.jsonResponse(null);
    };
    let pending;
    try {
      pending = harness.context.deleteSelected();
      await requestEntered;
      const acceptedBeforeOwnerChange = harness.requests.map(({ path, method }) => ({ path, method }));
      assert.deepEqual(acceptedBeforeOwnerChange, [
        { path: '/queue-linked-prompts/7', method: 'DELETE' },
      ], 'the held request is exactly the first linked cleanup');
      fixture.runtime.invalidate();
      fixture.setIdentity('delete-bulk-B', 722);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      release();
      await pending;
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), acceptedBeforeOwnerChange,
        'no later request follows the accepted cleanup');
      assert.deepEqual(harness.effects.promptsDeleted, [], 'B queue callback is untouched');
      assert.equal(harness.effects.toasts.length, 0, 'B receives no completion toast');
      assert.equal(harness.effects.renders.length, 0, 'B receives no selection cleanup or reload');
      assert.equal(harness.effects.hashes, 0, 'B editor/hash state is untouched');
    } finally {
      release();
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('does not finalize bulk deletion after same-owner selection changes during cleanup', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-bulk-selection', 725);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'bulk-selection');
    harness.context.togglePromptSelect(7, true);
    fixture.handleFetch = async (_path, options) => {
      if (options.method === 'DELETE' && !release.used) {
        release.used = true;
        entered();
        await held;
      }
      return createPrompt.jsonResponse(null);
    };
    let pending;
    try {
      pending = harness.context.deleteSelected();
      await requestEntered;
      const accepted = harness.requests.map(({ path, method }) => ({ path, method }));
      harness.context.togglePromptSelect(7, false);
      harness.context.togglePromptSelect(8, true);
      release();
      await pending;
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), accepted,
        'selection revision change stops subsequent requests');
      assert.deepEqual(harness.effects.promptsDeleted, [], 'old selection cannot invoke delete callbacks');
      assert.equal(harness.effects.toasts.length, 0, 'old selection cannot report completion');
      assert.equal(harness.effects.renders.length, 0, 'old selection cannot run finally cleanup or reload');
    } finally {
      release();
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('rechecks bulk selection after a held genuine Root verification and before dispatch', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-bulk-dispatch-check', 726);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'bulk-dispatch-check');
    harness.context.togglePromptSelect(7, true);
    let entered;
    const verificationEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const verificationHold = new Promise(resolve => { release = resolve; });
    let dispatched;
    const requestDispatched = new Promise(resolve => { dispatched = resolve; });
    fixture.handleFetch = async () => { dispatched(); return createPrompt.jsonResponse(null); };
    fixture.resetAuthVerificationCount();
    harness.effects.beforeConfirm = () => {
      // ONE identity read per prepare/verify replaced the old pair
      // (auth/me + manifest + auth/me), so the same "final Root verification" now
      // sits at half the counted index.
      const targetVerification = fixture.authVerificationCount() + 4;
      fixture.setAuthVerificationHook(async count => {
        if (count === targetVerification) {
          entered();
          await verificationHold;
        }
      });
    };
    let pending;
    try {
      pending = harness.context.deleteSelected();
      const heldPhase = await Promise.race([
        verificationEntered.then(() => 'verification'), requestDispatched.then(() => 'dispatch'),
      ]);
      assert.equal(heldPhase, 'verification', 'the hold lands in requestAction’s final Root verification');
      assert.deepEqual(harness.requests, [], 'no request is accepted before the held verification releases');
      harness.context.togglePromptSelect(7, false);
      harness.context.togglePromptSelect(8, true);
      release();
      await pending;
      assert.deepEqual(harness.requests, [], 'changed selection is caught before the destructive fetch dispatch');
      assert.deepEqual(harness.effects.promptsDeleted, []);
      assert.equal(harness.effects.toasts.length, 0);
      assert.equal(harness.effects.renders.length, 0);
    } finally {
      release();
      fixture.setAuthVerificationHook(null);
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('does not clear a same-owner editor opened while prompt deletion is held', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-prompt-editor-change', 727);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    let entered;
    const requestEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'prompt-editor-change');
    fixture.handleFetch = async (path, options) => {
      if (path === '/prompts/7' && (!options.method || options.method === 'GET')) return createPrompt.jsonResponse({
        id: 7, title: 'Original prompt', content: '', content_html: '<p>Original</p>', tags: '[]', child_count: 0,
      });
      if (path === '/prompts/82' && (!options.method || options.method === 'GET')) return createPrompt.jsonResponse({
        id: 82, title: 'New same-owner prompt', content: '', content_html: '<p>New</p>', tags: '[]', child_count: 0,
      });
      if (path === '/queue-linked-prompts/7' && (!options.method || options.method === 'GET')) return createPrompt.jsonResponse({ totalCount: 0, linked: [] });
      if (path === '/queue-linked-prompts/7' && options.method === 'DELETE') {
        entered();
        await held;
        return createPrompt.jsonResponse(null);
      }
      return createPrompt.jsonResponse(null);
    };
    let pending;
    try {
      await harness.context.openPrompt(7);
      pending = harness.context.deletePromptItem(7);
      await requestEntered;
      const opened = await harness.context.openPrompt(82);
      assert.equal(harness.state.currentPromptId, 82,
        `same-owner open result=${opened}; requests=${JSON.stringify(harness.requests.map(row => [row.path, row.method]))}; errors=${JSON.stringify(harness.effects.errors)}`);
      const bHashCount = harness.effects.hashes;
      release();
      await pending;
      assert.equal(harness.state.currentPromptId, 82, 'deletion continuation cannot clear the newly opened editor');
      assert.equal(harness.nodes['pe-prompt-title-input'].value, 'New same-owner prompt');
      assert.deepEqual(harness.requests.filter(row => row.method === 'DELETE').map(row => row.path),
        ['/queue-linked-prompts/7'], 'the original linked cleanup is accepted, but no prompt delete follows');
      assert.deepEqual(harness.effects.promptsDeleted, [], 'stale editor action cannot invoke the queue callback');
      assert.equal(harness.effects.hashes, bHashCount, 'stale editor action cannot update B hash state');
    } finally {
      release();
      if (pending) await pending;
      fixture.runtime.invalidate();
    }
  });

  S.it('allows each destructive action to settle for its still-current owner', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-positive', 731);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    for (const action of ['folder', 'prompt', 'bulk']) {
      const harness = createPrompt.createPromptDeleteCausalHarness(fixture, action);
      if (action === 'folder') {
        fixture.handleFetch = async () => createPrompt.jsonResponse({ ok: true });
        await harness.context.deleteFolderItem(42);
        assert.deepEqual(harness.effects.renders, ['folders', 'prompts']);
      } else if (action === 'prompt') {
        fixture.handleFetch = async () => createPrompt.jsonResponse({ totalCount: 0, linked: [] });
        await harness.context.deletePromptItem(7);
        assert.equal(harness.effects.confirms.length, 1);
        assert.deepEqual(harness.requests.filter(row => row.method === 'DELETE').map(row => row.path),
          ['/queue-linked-prompts/7', '/prompts/7']);
      } else {
        harness.context.togglePromptSelect(7, true);
        await harness.context.deleteSelected();
        assert.equal(harness.effects.promptsDeleted[0], 7);
        assert.equal(harness.effects.toasts.length, 1);
        assert.ok(harness.effects.renders.includes('prompts'));
      }
    }
    fixture.runtime.invalidate();
  });

  S.it('issues no action request when raw auth changes without runtime preparation', async () => {
    for (const action of ['folder', 'prompt', 'bulk']) {
      const fixture = createPrompt.createPreferenceRuntimeFixture(`delete-auth-${action}`, 741);
      await fixture.runtime.prepare();
      fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
      const harness = createPrompt.createPromptDeleteCausalHarness(fixture, `auth-${action}`);
      if (action === 'bulk') harness.context.togglePromptSelect(7, true);
      fixture.setIdentity(`delete-auth-${action}-replacement`, 742);
      try {
        if (action === 'folder') await harness.context.deleteFolderItem(42);
        else if (action === 'prompt') await harness.context.deletePromptItem(7);
        else await harness.context.deleteSelected();
        assert.deepEqual(harness.requests, [], `${action} action must verify raw auth before any request`);
        assert.deepEqual(harness.effects.confirms, [], `${action} action cannot confirm under a changed raw identity`);
        assert.deepEqual(harness.effects.toasts, [], `${action} action cannot report completion under a changed identity`);
      } finally {
        fixture.runtime.invalidate();
      }
    }
  });

  S.it('keeps current-owner DELETE errors observable', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-current-error', 751);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'current-error');
    fixture.handleFetch = async () => createPrompt.jsonResponse({ error: 'controlled failure' }, 500);
    try {
      await assert.rejects(harness.context.deleteFolderItem(42), /controlled failure/);
      assert.deepEqual(harness.effects.renders, [], 'failed DELETE cannot start success reloads');
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps current prompt DELETE failures authoritative after linked cleanup', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-prompt-current-error', 761);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'prompt-current-error');
    Object.assign(harness.nodes['pe-meta-bar'].style, { display: 'flex' });
    Object.assign(harness.nodes['pe-editor-toolbar'].style, { display: 'flex' });
    Object.assign(harness.nodes['pe-editor-wrapper'].style, { display: 'block' });
    harness.nodes['pe-prompt-title-input'].value = 'Current prompt title';
    harness.nodes['pe-editor'].innerHTML = '<p>Current prompt body</p>';
    fixture.handleFetch = async (path, options) => {
      if (path === '/queue-linked-prompts/7' && !options.method) return createPrompt.jsonResponse({ totalCount: 0, linked: [] });
      if (path === '/queue-linked-prompts/7' && options.method === 'DELETE') return new Response(null, { status: 204 });
      if (path === '/prompts/7' && options.method === 'DELETE') {
        return createPrompt.jsonResponse({ error: 'prompt delete rejected' }, 500);
      }
      return createPrompt.jsonResponse(null);
    };
    const beforeDom = {
      currentPromptId: harness.state.currentPromptId,
      title: harness.nodes['pe-prompt-title-input'].value,
      body: harness.nodes['pe-editor'].innerHTML,
      meta: harness.nodes['pe-meta-bar'].style.display,
      toolbar: harness.nodes['pe-editor-toolbar'].style.display,
      wrapper: harness.nodes['pe-editor-wrapper'].style.display,
    };
    try {
      await assert.rejects(harness.context.deletePromptItem(7), error =>
        error.status === 500 && error.serverMessage === 'prompt delete rejected');
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), [
        { path: '/queue-linked-prompts/7', method: 'GET' },
        { path: '/queue-linked-prompts/7', method: 'DELETE' },
        { path: '/prompts/7', method: 'DELETE' },
      ]);
      assert.deepEqual(harness.effects.promptsDeleted, [7], 'the existing pre-prompt-delete queue callback still runs once');
      assert.deepEqual({
        currentPromptId: harness.state.currentPromptId,
        title: harness.nodes['pe-prompt-title-input'].value,
        body: harness.nodes['pe-editor'].innerHTML,
        meta: harness.nodes['pe-meta-bar'].style.display,
        toolbar: harness.nodes['pe-editor-toolbar'].style.display,
        wrapper: harness.nodes['pe-editor-wrapper'].style.display,
      }, beforeDom, 'a failed prompt DELETE does not clear the current editor');
      assert.deepEqual(harness.effects.renders, [], 'a failed prompt DELETE does not run a success reload');
      assert.equal(harness.effects.hashes, 0);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('reports one failed and one successful current-owner bulk prompt DELETE as partial success', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-bulk-partial', 771);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'bulk-partial');
    harness.state.prompts = [{ id: 7, child_count: 0 }, { id: 8, child_count: 0 }];
    harness.context.togglePromptSelect(7, true);
    harness.context.togglePromptSelect(8, true);
    fixture.handleFetch = async (path, options) => {
      if (path === '/prompts/7' && options.method === 'DELETE') {
        return createPrompt.jsonResponse({ error: 'prompt seven rejected' }, 500);
      }
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      return createPrompt.jsonResponse(null);
    };
    try {
      await harness.context.deleteSelected();
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), [
        { path: '/queue-linked-prompts/7', method: 'DELETE' },
        { path: '/prompts/7', method: 'DELETE' },
        { path: '/queue-linked-prompts/8', method: 'DELETE' },
        { path: '/prompts/8', method: 'DELETE' },
      ], 'each selected target has one cleanup and one authoritative prompt attempt');
      assert.deepEqual(harness.effects.promptsDeleted, [8], 'only the accepted prompt delete invokes its callback');
      assert.deepEqual(harness.effects.toasts, [[
        'Deleted 1 of 2 prompts; 1 failed', { type: 'warning', key: 'prompts-bulk-delete-partial', rateLimitMs: 0 },
      ]]);
      assert.deepEqual(harness.effects.renders, ['list', 'prompts'], 'current partial completion exits and reloads once');
      assert.equal(harness.state.currentPromptId, null, 'existing partial-success editor finalization is preserved');
      assert.equal(harness.nodes['pe-bulk-bar'].style.display, 'none');
      assert.equal(harness.nodes['pe-select-all'].checked, false);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('keeps the original editor when every current-owner bulk prompt DELETE fails', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-bulk-all-fail', 781);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'bulk-all-fail');
    harness.context.togglePromptSelect(7, true);
    harness.nodes['pe-prompt-title-input'].value = 'Keep this editor';
    harness.nodes['pe-editor'].innerHTML = '<p>Keep this body</p>';
    harness.nodes['pe-meta-bar'].style.display = 'flex';
    harness.nodes['pe-editor-toolbar'].style.display = 'flex';
    harness.nodes['pe-editor-wrapper'].style.display = 'block';
    fixture.handleFetch = async (path, options) => {
      if (path === '/prompts/7' && options.method === 'DELETE') {
        return createPrompt.jsonResponse({ error: 'prompt seven rejected' }, 500);
      }
      return new Response(null, { status: 204 });
    };
    try {
      await harness.context.deleteSelected();
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), [
        { path: '/queue-linked-prompts/7', method: 'DELETE' },
        { path: '/prompts/7', method: 'DELETE' },
      ]);
      assert.deepEqual(harness.effects.promptsDeleted, []);
      assert.deepEqual(harness.effects.toasts, [[
        'Deleted 0 of 1 prompts; 1 failed', { type: 'warning', key: 'prompts-bulk-delete-partial', rateLimitMs: 0 },
      ]]);
      assert.deepEqual(harness.effects.renders, ['list', 'prompts'], 'failed bulk completion still exits and reloads once');
      assert.equal(harness.state.currentPromptId, 7);
      assert.equal(harness.nodes['pe-prompt-title-input'].value, 'Keep this editor');
      assert.equal(harness.nodes['pe-editor'].innerHTML, '<p>Keep this body</p>');
      assert.equal(harness.nodes['pe-meta-bar'].style.display, 'flex');
      assert.equal(harness.nodes['pe-editor-toolbar'].style.display, 'flex');
      assert.equal(harness.nodes['pe-editor-wrapper'].style.display, 'block');
      assert.equal(harness.nodes['pe-bulk-bar'].style.display, 'none');
      assert.equal(harness.effects.hashes, 0);
    } finally {
      fixture.runtime.invalidate();
    }
  });

  S.it('continues the authoritative prompt DELETE after current best-effort linked cleanup fails', async () => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('delete-linked-best-effort-error', 791);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    const harness = createPrompt.createPromptDeleteCausalHarness(fixture, 'linked-best-effort-error');
    fixture.handleFetch = async (path, options) => {
      if (path === '/queue-linked-prompts/7' && !options.method) return createPrompt.jsonResponse({ totalCount: 0, linked: [] });
      if (path === '/queue-linked-prompts/7' && options.method === 'DELETE') {
        return createPrompt.jsonResponse({ error: 'linked cleanup unavailable' }, 500);
      }
      if (path === '/prompts/7' && options.method === 'DELETE') return new Response(null, { status: 204 });
      return createPrompt.jsonResponse(null);
    };
    try {
      await harness.context.deletePromptItem(7);
      assert.deepEqual(harness.requests.map(({ path, method }) => ({ path, method })), [
        { path: '/queue-linked-prompts/7', method: 'GET' },
        { path: '/queue-linked-prompts/7', method: 'DELETE' },
        { path: '/prompts/7', method: 'DELETE' },
      ]);
      assert.deepEqual(harness.effects.promptsDeleted, [7]);
      assert.equal(harness.effects.confirms.length, 1);
      assert.deepEqual(harness.effects.renders, ['prompts']);
      assert.equal(harness.effects.toasts.length, 0);
    } finally {
      fixture.runtime.invalidate();
    }
  });
});