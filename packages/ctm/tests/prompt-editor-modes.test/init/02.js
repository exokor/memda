'use strict';
const S = require('../state');
const createPrompt = require('../parts/01-create-prompt');
const assert = require('node:assert');



S.describe('Prompt Editor open/save ownership causal RED', () => {
  S.it('does not publish a held A open into a genuine same-instance B owner', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-open-owner-A', 301);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: 21, saveRevision: 0, savedRevision: 0, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: [], starred: false,
      editorMode: 'rich', onHashUpdate() {},
    });
    const held = createPrompt.createHeldNativeJsonResponse({
      id: 41, title: 'A stale prompt', content: 'A stale body', content_html: '<p>A stale body</p>',
      tags: '["A"]', starred: false, context_type: 'general', lifecycle_status: 'draft', child_count: 0,
    });
    const requests = [];
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async (path, options) => {
      requests.push({ path, options });
      if (path === '/prompts/21') return createPrompt.jsonResponse({
        id: 21, title: 'Current A prompt', content: 'Current A body', content_html: '<p>Current A body</p>',
        tags: '["current"]', starred: true, context_type: 'general', lifecycle_status: 'draft', child_count: 0,
      });
      if (path === '/prompts/41') return held.response;
      throw new Error(`unexpected fixture prompt path: ${path}`);
    });
    const leaseA = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseA && fixture.window.CTMRootPrivateAccess.capture() === leaseA);
    let pendingA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA;
    });

    await harness.context.openPrompt(21);
    assert.deepEqual(harness.helperRequests.map(request => request.path), ['/prompts/21'],
      'the actual lifetime helper owns the native response/body read');
    assert.deepEqual(harness.directRequests, [], 'open does not bypass the captured-owner request path');
    assert.equal(state.currentPromptId, 21, 'the unchanged current owner opens and publishes its prompt');
    assert.equal(harness.nodes['pe-prompt-title-input'].value, 'Current A prompt');
    assert.equal(harness.nodes['pe-editor'].innerHTML, '<p>Current A body</p>');
    assert.equal(harness.effects.renders, 1);

    pendingA = harness.context.openPrompt(41);
    await held.bodyStarted;
    assert.equal(requests.at(-1).path, '/prompts/41');
    assert.equal(harness.helperRequests.at(-1).path, '/prompts/41',
      'the held native body is read through the captured-owner helper request');

    fixture.runtime.invalidate();
    fixture.setIdentity('editor-open-owner-B', 302);
    const leaseB = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseB && leaseB !== leaseA);
    Object.assign(state, {
      currentPromptId: 82, saveRevision: 17, savedRevision: 11, saveInFlight: true,
      saveTimeout: 9101, saveRetryTimer: 9102, tags: ['B tag'], starred: true,
    });
    state.onHashUpdate = () => { harness.effects.hashes += 1; };
    harness.nodes['pe-meta-bar'].style.display = 'B-meta';
    harness.nodes['pe-editor-toolbar'].style.display = 'B-toolbar';
    harness.nodes['pe-editor-wrapper'].style.display = 'B-wrapper';
    harness.nodes['pe-editor-empty'].style.display = 'none';
    harness.nodes['pe-prompt-title-input'].value = 'B title';
    harness.nodes['pe-prompt-context-type'].value = 'B context';
    harness.nodes['pe-lifecycle-select'].value = 'published';
    harness.nodes['pe-editor'].innerHTML = '<p>B editor</p>';
    harness.nodes['pe-star-btn'].innerHTML = 'B star';
    harness.nodes['pe-md-input'].value = 'B markdown';
    const bTags = state.tags;
    const domSnapshot = Object.fromEntries(Object.entries(harness.nodes).map(([id, node]) => [id, {
      value: node.value, innerHTML: node.innerHTML, display: node.style?.display,
      color: node.style?.color,
    }]));
    const effectSnapshot = {
      views: harness.effects.views.slice(), flushes: harness.effects.flushes, tags: harness.effects.tags,
      renders: harness.effects.renders, hashes: harness.effects.hashes,
      saved: harness.effects.saved.map(args => args.slice()), errors: harness.effects.errors.slice(),
    };
    const clearedBeforeRelease = harness.clearedTimers.slice();

    held.release();
    await pendingA;

    assert.equal(state.currentPromptId, 82, 'A cannot replace B currentPromptId');
    assert.equal(state.saveRevision, 17);
    assert.equal(state.savedRevision, 11);
    assert.equal(state.saveInFlight, true);
    assert.equal(state.saveTimeout, 9101);
    assert.equal(state.saveRetryTimer, 9102);
    assert.equal(state.tags, bTags);
    assert.deepEqual(state.tags, ['B tag']);
    assert.equal(state.starred, true);
    assert.deepEqual(Object.fromEntries(Object.entries(harness.nodes).map(([id, node]) => [id, {
      value: node.value, innerHTML: node.innerHTML, display: node.style?.display,
      color: node.style?.color,
    }])), domSnapshot);
    assert.deepEqual({
      views: harness.effects.views.slice(), flushes: harness.effects.flushes, tags: harness.effects.tags,
      renders: harness.effects.renders, hashes: harness.effects.hashes,
      saved: harness.effects.saved.map(args => args.slice()), errors: harness.effects.errors.slice(),
    }, effectSnapshot,
      'A cannot repaint B or invoke B-owned editor callbacks');
    assert.deepEqual(harness.clearedTimers, clearedBeforeRelease, 'A cannot clear B save timers');
  });

  S.it('does not dispatch openPrompt after raw Root auth changes without re-preparing', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-open-raw-owner-A', 311);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, { currentPromptId: 7, saveRevision: 1, savedRevision: 1, tags: ['keep'] });
    const requests = [];
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async (path, options) => {
      requests.push({ path, options });
      return createPrompt.jsonResponse({ id: 91, title: 'stale', content: 'stale', child_count: 0 });
    });
    const leaseA = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseA && fixture.window.CTMRootPrivateAccess.isCurrent(leaseA));
    t.after(() => fixture.runtime.invalidate());

    fixture.setIdentity('editor-open-raw-owner-B', 312);
    assert.equal(fixture.window.CTMRootPrivateAccess.capture(), leaseA,
      'the genuine A lease remains installed; only the raw authenticated identity changes');
    assert.equal(fixture.window.CTMRootPrivateAccess.isCurrent(leaseA), true);
    await harness.context.openPrompt(91);

    assert.deepEqual(requests, [], 'an unverified raw-auth replacement must not issue a prompt GET');
    assert.deepEqual(harness.helperRequests, []);
    assert.deepEqual(harness.directRequests, []);
    assert.equal(state.currentPromptId, 7);
    assert.deepEqual(state.tags, ['keep']);
    assert.equal(harness.nodes['pe-prompt-title-input'].value, '');
    assert.deepEqual(harness.effects.views, []);
  });

  S.it('clears a retired owned editor view and preserves the next genuine owner view', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-view-owner-A', 315);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: null, saveRevision: 0, savedRevision: 0, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: [], starred: false,
      editorMode: 'rich', onHashUpdate() {},
    });
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async path => createPrompt.jsonResponse({
      id: Number(path.split('/').pop()), title: `Owner ${path.split('/').pop()} title`,
      content: `Owner ${path.split('/').pop()} body`, content_html: `<p>Owner ${path.split('/').pop()} body</p>`,
      tags: '["owner-tag"]', starred: true, context_type: 'general', lifecycle_status: 'draft', child_count: 0,
    }));
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    t.after(() => fixture.runtime.invalidate());

    await harness.context.openPrompt(71);
    assert.equal(state.currentPromptId, 71);
    assert.equal(harness.nodes['pe-prompt-title-input'].value, 'Owner 71 title');
    assert.equal(harness.nodes['pe-editor'].innerHTML, '<p>Owner 71 body</p>');

    fixture.runtime.invalidate();
    assert.equal(state.currentPromptId, null, 'retirement clears the installed A editor entity');
    assert.deepEqual(state.tags, []);
    assert.equal(harness.nodes['pe-prompt-title-input'].value, '');
    assert.equal(harness.nodes['pe-editor'].innerHTML, '');
    assert.equal(harness.nodes['pe-md-input'].value, '');

    fixture.setIdentity('editor-view-owner-B', 316);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    await harness.context.openPrompt(82);
    assert.equal(state.currentPromptId, 82);
    assert.equal(harness.nodes['pe-prompt-title-input'].value, 'Owner 82 title');
    assert.equal(harness.nodes['pe-editor'].innerHTML, '<p>Owner 82 body</p>');
    assert.deepEqual(state.tags, ['owner-tag']);
  });

  S.it('preserves the reusable tag input and clears its A value before B renders tags', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-tag-owner-A', 317);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: null, saveRevision: 0, savedRevision: 0, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: [], starred: false,
      editorMode: 'rich', onHashUpdate() {},
    });
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async path => {
      const id = Number(path.split('/').pop());
      return createPrompt.jsonResponse({
        id, title: `Owner ${id}`, content: `Owner ${id} body`, content_html: `<p>Owner ${id} body</p>`,
        tags: JSON.stringify(id === 71 ? ['A private tag'] : ['B visible tag']),
        starred: false, context_type: 'general', lifecycle_status: 'draft', child_count: 0,
      });
    }, { actualRenderTags: true });
    const tagContainer = {
      id: 'pe-tags-input', children: [],
      appendChild(child) {
        if (!child) throw new TypeError('tag input node is unavailable');
        if (child.parentNode) child.parentNode.removeChild(child);
        this.children.push(child);
        child.parentNode = this;
        return child;
      },
      contains(child) { return this.children.includes(child); },
      replaceChildren(...children) {
        for (const child of children) {
          if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
        }
        for (const child of this.children) {
          if (!children.includes(child)) child.parentNode = null;
        }
        this.children = [...children];
        for (const child of this.children) child.parentNode = this;
      },
      removeChild(child) {
        this.children = this.children.filter(candidate => candidate !== child);
        child.parentNode = null;
        return child;
      },
    };
    let containerHtml = '';
    Object.defineProperty(tagContainer, 'innerHTML', {
      get: () => containerHtml,
      set(value) {
        containerHtml = String(value);
        for (const child of this.children) child.parentNode = null;
        this.children = [];
      },
    });
    const inputBinding = () => 'tag-input-binding';
    const tagInput = { id: 'pe-tag-input', value: 'A private draft', onkeydown: inputBinding, parentNode: null };
    tagContainer.appendChild(tagInput);
    harness.nodes['pe-tags-input'] = tagContainer;
    harness.nodes['pe-tag-input'] = tagInput;
    const getById = harness.context.document.getElementById;
    harness.context.document.getElementById = id => id === 'pe-tag-input'
      ? (tagInput.parentNode === tagContainer ? tagInput : null)
      : getById(id);
    harness.context.document.createElement = tagName => ({ tagName, className: '', innerHTML: '', parentNode: null });
    const leaseA = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseA);
    t.after(() => fixture.runtime.invalidate());

    await harness.context.openPrompt(71);
    const aChipCount = tagContainer.children.filter(child => child !== tagInput).length;
    assert.equal(aChipCount, 1, 'the actual renderer creates A tag chips');
    assert.equal(tagInput.parentNode, tagContainer);

    fixture.runtime.invalidate();
    const retirement = {
      inputRetained: tagContainer.children.includes(tagInput),
      inputValueCleared: tagInput.value === '',
      inputBindingRetained: tagInput.onkeydown === inputBinding,
      privateChipsRemoved: tagContainer.children.filter(child => child !== tagInput).length === 0,
    };
    fixture.setIdentity('editor-tag-owner-B', 318);
    await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    let bOpenSucceeded = false;
    try {
      await harness.context.openPrompt(82);
      bOpenSucceeded = true;
    } catch (_) {}
    const bChipCount = tagContainer.children.filter(child => child !== tagInput).length;

    assert.deepEqual({ ...retirement, bOpenSucceeded, bInputReused: tagInput.parentNode === tagContainer,
      bTagPublished: JSON.stringify(state.tags) === '["B visible tag"]', bChipRendered: bChipCount === 1 }, {
      inputRetained: true, inputValueCleared: true, inputBindingRetained: true, privateChipsRemoved: true,
      bOpenSucceeded: true, bInputReused: true, bTagPublished: true, bChipRendered: true,
    }, 'A retirement clears private tag state and keeps the reusable input available to B');
  });

  S.it('does not let a held A save finalize same-ID B editor state or timers', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-save-owner-A', 321);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: 41, saveRevision: 5, savedRevision: 4, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: ['A tag'], starred: false,
      editorMode: 'rich', onPromptSaved: (...args) => harness.effects.saved.push(args),
    });
    const held = createPrompt.createHeldNativeJsonResponse({ ok: true });
    const requests = [];
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async (path, options) => {
      requests.push({ path, options });
      return held.response;
    });
    harness.nodes['pe-editor'].innerText = 'A editor text';
    harness.nodes['pe-prompt-title-input'].value = 'A title';
    harness.nodes['pe-prompt-context-type'].value = 'general';
    const leaseA = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseA && fixture.window.CTMRootPrivateAccess.capture() === leaseA);
    await createPrompt.installSeededEditorView(harness, 41);
    let pendingA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA;
    });

    pendingA = harness.context.saveCurrentPrompt();
    await held.bodyStarted;
    assert.deepEqual(harness.helperRequests.map(request => [request.path, request.options.method]), [
      ['/prompts/41', 'PUT'],
    ], 'the actual lifetime helper owns the native save response/body read');
    assert.deepEqual(harness.directRequests, [], 'save does not bypass the captured-owner request path');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/prompts/41');
    assert.equal(requests[0].options.method, 'PUT');
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      title: 'A title', content: 'A editor text', content_html: '<p>fixture editor html</p>',
      context_type: 'general', tags: ['A tag'], starred: false,
    });

    fixture.runtime.invalidate();
    fixture.setIdentity('editor-save-owner-B', 322);
    const leaseB = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseB && leaseB !== leaseA);
    Object.assign(state, {
      currentPromptId: 42, saveRevision: 6, savedRevision: 2, saveInFlight: true,
      saveTimeout: null, saveRetryTimer: 9202, tags: ['B tag'], starred: true,
    });
    harness.nodes['pe-editor'].innerText = 'B editor text';
    harness.nodes['pe-editor'].innerHTML = '<p>B editor</p>';
    harness.nodes['pe-prompt-title-input'].value = 'B title';
    harness.nodes['pe-prompt-context-type'].value = 'B context';
    harness.nodes['pe-status-saved'].textContent = 'B saving...';
    const bState = {
      currentPromptId: state.currentPromptId, saveRevision: state.saveRevision,
      savedRevision: state.savedRevision, saveInFlight: state.saveInFlight,
      saveTimeout: state.saveTimeout, saveRetryTimer: state.saveRetryTimer,
      tags: state.tags, starred: state.starred,
    };
    const bTags = state.tags;
    const bEditorHtml = harness.nodes['pe-editor'].innerHTML;
    const bStatus = harness.nodes['pe-status-saved'].textContent;
    const clearsBeforeRelease = harness.clearedTimers.slice();
    const timerCountBeforeRelease = harness.timers.size;

    held.release();
    await pendingA;

    assert.deepEqual({
      currentPromptId: state.currentPromptId, saveRevision: state.saveRevision,
      savedRevision: state.savedRevision, saveInFlight: state.saveInFlight,
      saveTimeout: state.saveTimeout, saveRetryTimer: state.saveRetryTimer,
      tags: state.tags, starred: state.starred,
    }, bState);
    assert.equal(state.tags, bTags);
    assert.equal(harness.nodes['pe-editor'].innerHTML, bEditorHtml);
    assert.equal(harness.nodes['pe-status-saved'].textContent, bStatus);
    assert.deepEqual(harness.effects.saved, [], 'A cannot invoke B’s save completion callback');
    assert.deepEqual(harness.clearedTimers, clearsBeforeRelease, 'A cannot clear B retry state');
    assert.equal(harness.timers.size, timerCountBeforeRelease, 'A cannot schedule a B follow-up save');
  });

  S.it('does not dispatch saveCurrentPrompt after raw Root auth changes without re-preparing', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-save-raw-owner-A', 331);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: 51, saveRevision: 3, savedRevision: 2, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: ['keep'], starred: false, editorMode: 'rich',
    });
    const requests = [];
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async (path, options) => {
      requests.push({ path, options });
      return createPrompt.jsonResponse({ ok: true });
    });
    harness.nodes['pe-editor'].innerText = 'current private editor';
    harness.nodes['pe-editor'].innerHTML = '<p>current private editor</p>';
    const leaseA = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(leaseA && fixture.window.CTMRootPrivateAccess.isCurrent(leaseA));
    await createPrompt.installSeededEditorView(harness, 51);
    t.after(() => fixture.runtime.invalidate());

    fixture.setIdentity('editor-save-raw-owner-B', 332);
    assert.equal(fixture.window.CTMRootPrivateAccess.capture(), leaseA,
      'the genuine A lease remains installed; only raw authenticated identity changes');
    assert.equal(fixture.window.CTMRootPrivateAccess.isCurrent(leaseA), true);
    await harness.context.saveCurrentPrompt();

    assert.deepEqual(requests, [], 'an unverified raw-auth replacement must not issue a prompt PUT');
    assert.deepEqual(harness.helperRequests, []);
    assert.deepEqual(harness.directRequests, []);
    assert.equal(state.currentPromptId, null, 'verified Root retirement clears the owned A editor identity');
    assert.deepEqual(state.tags, [], 'retirement clears A private tags with its still-installed view');
    assert.equal(state.saveRevision, 0);
    assert.equal(state.savedRevision, 0);
    assert.equal(state.saveInFlight, false);
    assert.equal(state.saveOperation, null);
    assert.equal(harness.nodes['pe-prompt-title-input'].value, '');
    assert.equal(harness.nodes['pe-editor'].innerHTML, '');
    assert.equal(harness.nodes['pe-status-saved'].textContent, '');
    assert.deepEqual(harness.effects.saved, []);
  });

  S.it('preserves current save success and retry behavior', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('editor-save-current-owner', 341);
    const state = createPrompt.createPreferenceTestState();
    Object.assign(state, {
      currentPromptId: 61, saveRevision: 4, savedRevision: 3, saveInFlight: false,
      saveTimeout: null, saveRetryTimer: null, tags: ['current'], starred: true,
      editorMode: 'rich', onPromptSaved: (...args) => harness.effects.saved.push(args),
    });
    const requests = [];
    let failNext = false;
    const harness = createPrompt.createPromptEditorActionHarness(fixture, state, async (path, options) => {
      requests.push({ path, options });
      if (failNext) {
        failNext = false;
        throw new Error('fixture save failure');
      }
      return createPrompt.jsonResponse({ ok: true });
    });
    harness.nodes['pe-editor'].innerText = 'current editor text';
    harness.nodes['pe-prompt-title-input'].value = 'Current prompt';
    harness.nodes['pe-prompt-context-type'].value = 'work';
    const lease = await fixture.runtime.prepare();
    fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
    assert.ok(lease && fixture.window.CTMRootPrivateAccess.capture() === lease);
    await createPrompt.installSeededEditorView(harness, 61);
    t.after(() => fixture.runtime.invalidate());

    await harness.context.saveCurrentPrompt();
    assert.deepEqual(harness.helperRequests.map(request => request.path), ['/prompts/61']);
    assert.deepEqual(harness.directRequests, []);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/prompts/61');
    assert.equal(requests[0].options.method, 'PUT');
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      title: 'Current prompt', content: 'current editor text', content_html: '<p>fixture editor html</p>',
      context_type: 'work', tags: ['current'], starred: true,
    });
    assert.equal(state.savedRevision, 4);
    assert.equal(state.saveInFlight, false);
    assert.equal(harness.effects.saved.length, 1);
    assert.deepEqual(harness.effects.saved[0], [61, 'Current prompt', 'current editor text']);
    assert.match(harness.nodes['pe-status-saved'].textContent, /^Saved /);

    state.saveRevision = 5;
    state.savedRevision = 4;
    state.saveRetryTimer = null;
    failNext = true;
    await harness.context.saveCurrentPrompt();
    const retryId = state.saveRetryTimer;
    const retryTimer = harness.timers.get(retryId);
    assert.ok(retryTimer);
    assert.equal(retryTimer.delay, 3000, 'the existing current-owner retry delay stays three seconds');
    assert.equal(state.saveInFlight, false);
    assert.equal(harness.nodes['pe-status-saved'].textContent, 'Save failed — will retry');
    retryTimer.callback();
    await S.waitFor(() => state.savedRevision === 5 && state.saveInFlight === false, {
      intervalMs: 10, label: 'current Prompt Editor save retry completes',
    });
    assert.equal(requests.length, 3, 'the controlled current-owner failure is followed by exactly one retry');
    assert.equal(state.saveRetryTimer, null);
    assert.equal(state.savedRevision, 5);
  });
});

S.describe('extractTemplateVars', () => {
  S.it('extracts unique {{var}} names in order', () => {
    assert.deepStrictEqual(
      S.extractTemplateVars('Review {{file}} on {{branch}}, again {{file}}'),
      ['file', 'branch']
    );
  });
  S.it('tolerates inner whitespace', () => {
    assert.deepStrictEqual(S.extractTemplateVars('a {{ name }} b'), ['name']);
  });
  S.it('returns [] when none', () => {
    assert.deepStrictEqual(S.extractTemplateVars('no vars here'), []);
  });
});

S.describe('highlightMarkdownSource — escape-safe token highlighting', () => {
  S.it('escapes html', () => {
    assert.strictEqual(S.highlightMarkdownSource('<b>x</b>'), '&lt;b&gt;x&lt;/b&gt;');
  });
  S.it('wraps headings', () => {
    assert.strictEqual(S.highlightMarkdownSource('# Title'), '<span class="md-h"># Title</span>');
  });
  S.it('wraps {{variables}}', () => {
    assert.strictEqual(
      S.highlightMarkdownSource('Use {{file}} here'),
      'Use <span class="md-var">{{file}}</span> here'
    );
  });
  S.it('wraps inline code spans (backticks included)', () => {
    assert.strictEqual(
      S.highlightMarkdownSource('run `npm test` now'),
      'run <span class="md-code">`npm test`</span> now'
    );
  });
  S.it('wraps dynamic context tokens (@file and !`cmd`)', () => {
    assert.strictEqual(S.highlightMarkdownSource('see @CLAUDE.md'), 'see <span class="md-ctx">@CLAUDE.md</span>');
  });
  S.it('keeps newlines and plain text intact', () => {
    assert.strictEqual(S.highlightMarkdownSource('a\nb'), 'a\nb');
  });
});

S.describe('escapeHtml', () => {
  S.it('escapes the dangerous five', () => {
    assert.strictEqual(S.escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });
});

// ---- #19: inline {{variable}} chips in the rich editor ----
S.describe('decorateVarChips / stripVarChips', () => {
  S.it('wraps {{var}} occurrences in a contenteditable=false chip span', () => {
    const out = S.decorateVarChips('<p>Review {{file}} now</p>');
    assert.ok(out.includes('class="pe-var-inline"'), out);
    assert.ok(out.includes('contenteditable="false"'), out);
    assert.ok(out.includes('{{file}}'), out);
  });
  S.it('does not touch text inside HTML tags/attributes', () => {
    // a brace-y attribute must not be rewritten
    const html = '<p data-x="{{notavar}}">{{real}}</p>';
    const out = S.decorateVarChips(html);
    assert.ok(out.includes('data-x="{{notavar}}"'), 'attribute untouched: ' + out);
    assert.ok(out.includes('class="pe-var-inline" contenteditable="false">{{real}}</span>'), out);
  });
  S.it('strip is the inverse of decorate (round-trips the source HTML)', () => {
    const html = '<p>Use {{file}} on {{branch}} — done</p>';
    assert.strictEqual(S.stripVarChips(S.decorateVarChips(html)), html);
  });
  S.it('decorate is idempotent (re-decorating does not double-wrap)', () => {
    const html = '<p>{{x}}</p>';
    const once = S.decorateVarChips(html);
    assert.strictEqual(S.decorateVarChips(once), once);
  });
  S.it('strip on chip-free html is a no-op', () => {
    const html = '<p>plain text, no vars</p>';
    assert.strictEqual(S.stripVarChips(html), html);
  });
  S.it('handles multiple vars and ignores {{ }} with spaces-only', () => {
    const out = S.decorateVarChips('{{a}} and {{b.c-d}}');
    assert.strictEqual((out.match(/pe-var-inline/g) || []).length, 2);
  });
});