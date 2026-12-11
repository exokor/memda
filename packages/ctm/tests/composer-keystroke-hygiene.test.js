'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const PEPrivatePreferences = require('../public/js/pe-private-preferences');
const PEPrivateContentLifetime = require('../public/js/pe-private-content-lifetime');

const root = path.join(__dirname, '..');
const indexSource = readDashboardClientSource(path.join(__dirname, '..'));
const rawIndexSource = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const promptsSource = fs.readFileSync(path.join(root, 'public', 'js', 'prompts.js'), 'utf8');
// The coalescing primitive prompts.js schedules its markdown render through (real source, not a stub).
const frameSlotSource = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'frame-slot.js'), 'utf8');
const contentLifetimeSource = fs.readFileSync(path.join(root, 'public', 'js', 'pe-private-content-lifetime.js'), 'utf8');
const preferencesSource = fs.readFileSync(path.join(root, 'public', 'js', 'pe-private-preferences.js'), 'utf8');
const memdaSource = fs.readFileSync(path.join(root, 'public', 'js', 'memda-session.js'), 'utf8');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function sourceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `missing start marker ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `missing end marker ${endNeedle}`);
  return source.slice(start, end);
}

function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const frames = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { at: now + Number(delay || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(fn) {
      const id = nextId++;
      frames.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    tick(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    flushFrames() {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(fn => fn(now));
    },
    timerCount() {
      return timers.size;
    },
  };
}

function classList() {
  const values = new Set();
  return {
    add(...names) { names.forEach(name => values.add(name)); },
    remove(...names) { names.forEach(name => values.delete(name)); },
    toggle(name, force) {
      if (force === undefined) force = !values.has(name);
      if (force) values.add(name);
      else values.delete(name);
      return force;
    },
    contains(name) { return values.has(name); },
  };
}

function flushPromises() {
  return new Promise(resolve => setImmediate(resolve));
}

function createPromptModuleHarness(fetchImpl) {
  const clock = createClock();
  const pickerItems = [];
  const windowListeners = new Map();
  let inputRectReads = 0;
  let pickerHeightReads = 0;
  let pickerRectReads = 0;
  const body = {
    appendChild(el) {
      el.parentElement = body;
      return el;
    },
  };
  const picker = {
    style: {},
    dataset: {},
    parentElement: null,
    get offsetHeight() {
      pickerHeightReads++;
      return 80;
    },
    getBoundingClientRect() {
      pickerRectReads++;
      return { top: Number.parseFloat(this.style.top) || 0 };
    },
  };
  const list = {
    style: {},
    children: pickerItems,
    appendChild(el) { pickerItems.push(el); },
    set textContent(value) {
      if (value === '') pickerItems.length = 0;
    },
  };
  const document = {
    body,
    activeElement: null,
    addEventListener() {},
    getElementById(id) {
      if (id === 'slash-picker') return picker;
      if (id === 'slash-picker-list') return list;
      return null;
    },
    querySelectorAll(selector) {
      return selector === '#slash-picker-list .slash-picker-item' ? pickerItems : [];
    },
    createElement() {
      return {
        className: '',
        classList: classList(),
        dataset: {},
        style: {},
        children: [],
        appendChild(el) { this.children.push(el); },
      };
    },
  };
  const reliabilityContext = { AbortController, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout };
  reliabilityContext.window = reliabilityContext;
  vm.runInNewContext(`${fs.readFileSync(path.join(root, 'public', 'js', 'net-reliability.js'), 'utf8')}\nglobalThis.__reliability = CTMNetReliability;`, reliabilityContext);
  const context = {
    AbortController,
    Event,
    Node: { TEXT_NODE: 3 },
    URLSearchParams,
    console,
    document,
    fetch: fetchImpl,
    getCookie: () => '',
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    window: {
      innerWidth: 1024,
      innerHeight: 768,
      getSelection: () => null,
      addEventListener(type, callback) {
        const callbacks = windowListeners.get(type) || [];
        callbacks.push(callback);
        windowListeners.set(type, callbacks);
      },
      PromptEditorModes: null,
      PEPrivatePreferences,
      PEPrivateContentLifetime,
      CTMNetReliability: reliabilityContext.__reliability,
      CTMRootPrivateAccess: null,
      fetch: fetchImpl,
    },
    API: () => Promise.resolve(null),
    peState: { editorMode: 'rich', mdSub: 'split', expandedGroups: new Set(), collapsedLifecycle: new Set() },
    applyEditorMode() {}, scheduleAutoSave() {}, flushMdRender() {}, richEditorHtml() { return ''; },
    htmlToMarkdown: value => value, markdownToHtml: value => value, getMdRenderedText: () => '',
    promptRequest: async () => [], renderPromptList() {}, showPromptActionError() {}, renderDomainNav() {}, renderFolderTree() {},
    invalidateSearchCache() {}, applyZoom() {}, setEditorFont() {}, _timeAgo: () => '', escHtml: value => String(value),
    loadPrompts: async () => {}, shouldPreserveActivePromptEditor: () => false,
    _flushMdRender() {}, cleanPastedHtml: value => value, showView() {},
  };
  context.globalThis = context;
  vm.runInNewContext(`${promptsSource}\nglobalThis.__PE = PE;`, context, {
    filename: 'public/js/prompts.js',
  });
  const input = {
    tagName: 'TEXTAREA',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    dataset: {
      skillAgent: 'codex',
      skillCwd: '/repo/a',
      skillMode: 'queue',
      skillPickerOwner: 'queue',
    },
    isContentEditable: false,
    getBoundingClientRect() {
      inputRectReads++;
      return { x: 10, y: 100, left: 10, right: 210, top: 100, bottom: 130 };
    },
    dispatchEvent() {},
    focus() { document.activeElement = input; },
  };
  function type(value) {
    input.value = value;
    input.selectionStart = input.selectionEnd = value.length;
    context.__PE.checkSlashTriggerAtCursor(input);
  }
  return {
    PE: context.__PE,
    input,
    picker,
    pickerItems,
    clock,
    type,
    dispatchWindow(type) {
      for (const callback of windowListeners.get(type) || []) callback();
    },
    geometryReads: () => ({ inputRectReads, pickerHeightReads, pickerRectReads }),
  };
}

test('removes only permanently-disabled Codex enhancement predicates', () => {
  const source = functionSource(indexSource, '_forwardTerminalInput');
  for (const deadName of [
    'codexInputEnhancementsActive',
    'codexInputShouldPrimeVisibleDraft',
    'codexNativeComposerDraftBefore',
    'codexNativePendingCompletion',
    'codexNativeComposerWillOwnInput',
    'codexProviderCompletionInput',
    'codexNativeSemanticPreviewShown',
    '_ctmCodexNativePendingEchoOverlayEnabled',
    '_codexNativeComposerMaybeWriteSemanticPreview',
    '_ctmLocalEchoScheduleCodexNativePending',
    '_scheduleCodexNativeBulkInputSuffixRepair',
  ]) {
    assert.doesNotMatch(source, new RegExp(`\\b${deadName}\\b`), `${deadName} feeds only the disabled enhancement`);
  }
  for (const liveName of [
    '_terminalInputDraftPreview',
    '_codexComposerBracketedPastePayload',
    '_scheduleInputSettleRecheck',
    'terminalRenderController',
    '_scheduleInputFollowMaintenance',
    '_sendTerminalInputThroughResumeGate',
  ]) {
    assert.match(source, new RegExp(liveName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  const tabCleanup = sourceBetween(
    source,
    'const codexComposerMutatesDraftText',
    'const codexNativeComposerBulkInput'
  );
  assert.match(
    tabCleanup,
    /if \(s && isCodexSession && !codexComposerMutatesDraftText && String\(data \|\| ''\)\.includes\('\\t'\)\) \{\s*_codexNativeComposerCancelSemanticPreview\(s, 'completion-control-input'\);\s*\}/
  );
  const runTabCleanup = new Function(
    's',
    'isCodexSession',
    'data',
    '_codexComposerInputMutatesDraftText',
    '_codexNativeComposerCancelSemanticPreview',
    `${tabCleanup}\nreturn codexComposerMutatesDraftText;`
  );
  const session = {};
  const cancellations = [];
  const cancel = (target, reason) => cancellations.push({ target, reason });
  runTabCleanup(session, true, '\t', () => false, cancel);
  runTabCleanup(session, true, 'x\t', () => true, cancel);
  runTabCleanup(session, false, '\t', () => false, cancel);
  assert.deepEqual(cancellations, [
    { target: session, reason: 'completion-control-input' },
  ], 'only a live non-mutating Codex Tab cancels semantic preview');
});

test('debounces slash autocomplete, enforces a one-character query, and caches by context', async () => {
  const requests = [];
  const harness = createPromptModuleHarness((url, opts = {}) => {
    requests.push({ url, opts });
    return Promise.resolve({
      json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 1, source: 'skill' }]),
    });
  });

  harness.type('/c');
  harness.type('/');
  harness.clock.tick(1000);
  assert.equal(requests.length, 0, 'empty queries clear pending work immediately without a request');

  for (const value of ['/c', '/ct', '/ctm', '/ctm-', '/ctm-d', '/ctm-de', '/ctm-dev']) {
    harness.type(value);
  }
  harness.clock.tick(149);
  assert.equal(requests.length, 0);
  harness.clock.tick(1);
  assert.equal(requests.length, 1, 'a typing burst produces one latest-only request');
  await flushPromises();
  assert.match(requests[0].url, /q=ctm-dev/);
  assert.match(requests[0].url, /agent=codex/);
  assert.match(requests[0].url, /cwd=%2Frepo%2Fa/);
  assert.match(requests[0].url, /mode=queue/);

  harness.type('/ctm-dev');
  harness.clock.tick(150);
  await flushPromises();
  assert.equal(requests.length, 1, 'accepted results are cached for the same path/context');

  harness.input.dataset.skillCwd = '/repo/b';
  harness.type('/ctm-dev');
  harness.clock.tick(150);
  assert.equal(requests.length, 2, 'cwd is part of the cache key');
  await flushPromises();

  harness.input.dataset.skillAgent = 'claude';
  harness.type('/ctm-dev');
  harness.clock.tick(150);
  assert.equal(requests.length, 3, 'agent is part of the cache key');
  await flushPromises();

  harness.input.dataset.skillMode = 'review';
  harness.type('/ctm-dev');
  harness.clock.tick(150);
  assert.equal(requests.length, 4, 'mode is part of the cache key');
});

test('aborts stale fetches, flushes pending keyboard navigation, and measures accepted geometry once', async () => {
  const requests = [];
  const pending = [];
  const harness = createPromptModuleHarness((url, opts = {}) => {
    requests.push({ url, opts });
    return new Promise(resolve => pending.push(resolve));
  });

  harness.type('/c');
  harness.clock.tick(150);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].opts.signal.aborted, false);

  harness.type('/ct');
  assert.equal(requests[0].opts.signal.aborted, true, 'new input aborts the prior in-flight fetch');
  const event = { key: 'ArrowDown', prevented: false, preventDefault() { this.prevented = true; } };
  assert.equal(harness.PE.onSlashPickerKeydown(event), true, 'navigation flushes and owns a pending picker');
  assert.equal(event.prevented, true);
  assert.equal(requests.length, 2, 'keyboard navigation flushes without waiting 150ms');

  pending[1]({ json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0, source: 'skill' }]) });
  await flushPromises();
  assert.deepEqual(harness.geometryReads(), {
    inputRectReads: 1,
    pickerHeightReads: 0,
    pickerRectReads: 0,
  });

  harness.PE.hideSlashPicker();
  for (const property of ['minWidth', 'maxWidth', 'maxHeight', 'transform']) {
    assert.equal(harness.picker.style[property] || '', '', `${property} cannot leak to another picker owner`);
  }
});

test('only plain Enter flushes or selects for queue and Memda picker owners', async () => {
  for (const owner of ['queue', 'memda']) {
    const harness = createPromptModuleHarness(() => Promise.resolve({
      json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0, source: 'skill' }]),
    }));
    harness.input.dataset.skillPickerOwner = owner;
    harness.input.dataset.skillAgent = owner === 'memda' ? 'memda' : 'codex';
    harness.type('/ct');

    for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey']) {
      const event = {
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        prevented: false,
        preventDefault() { this.prevented = true; },
      };
      event[modifier] = true;
      assert.equal(harness.PE.onSlashPickerKeydown(event), false, `${owner} ${modifier}+Enter reaches its composer handler while pending`);
      assert.equal(event.prevented, false);
    }

    const flushEvent = {
      key: 'Enter',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      prevented: false,
      preventDefault() { this.prevented = true; },
    };
    assert.equal(harness.PE.onSlashPickerKeydown(flushEvent), true);
    assert.equal(flushEvent.prevented, true, `${owner} plain Enter flushes the pending picker`);
    await flushPromises();

    for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey']) {
      const event = {
        key: 'Enter',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        prevented: false,
        preventDefault() { this.prevented = true; },
      };
      event[modifier] = true;
      assert.equal(harness.PE.onSlashPickerKeydown(event), false, `${owner} ${modifier}+Enter reaches its composer handler while visible`);
      assert.equal(event.prevented, false);
    }

    const selectEvent = {
      key: 'Enter',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      prevented: false,
      preventDefault() { this.prevented = true; },
    };
    assert.equal(harness.PE.onSlashPickerKeydown(selectEvent), true);
    assert.equal(harness.input.value, '/ctm-dev ', `${owner} plain Enter selects the visible result`);
  }

  assert.match(
    indexSource,
    /PE\.onSlashPickerKeydown\(event\)\)return;qpInlineKeydown\(event\)/,
    'queue delegates unowned Enter chords to its submission handler'
  );
  assert.match(
    memdaSource,
    /pe\.onSlashPickerKeydown\(e\)\) \{\s*return;\s*\}[\s\S]*e\.key === 'Enter' && !e\.shiftKey/,
    'Memda delegates unowned Enter chords to send/newline handling'
  );
});

test('caches one anchor per open target and invalidates it on viewport movement, close, and target change', async () => {
  const harness = createPromptModuleHarness(() => Promise.resolve({
    json: () => Promise.resolve([{ name: 'ctm-dev', frequency: 0, source: 'skill' }]),
  }));

  harness.type('/c');
  harness.clock.tick(150);
  await flushPromises();
  harness.type('/ct');
  harness.clock.tick(150);
  await flushPromises();
  harness.type('/c');
  await flushPromises();
  assert.equal(harness.geometryReads().inputRectReads, 1, 'query renders and cache hits reuse the open anchor');

  harness.dispatchWindow('scroll');
  harness.type('/ctm');
  harness.clock.tick(150);
  await flushPromises();
  assert.equal(harness.geometryReads().inputRectReads, 2, 'viewport movement invalidates the anchor');

  harness.PE.hideSlashPicker();
  harness.type('/c');
  await flushPromises();
  assert.equal(harness.geometryReads().inputRectReads, 3, 'closing starts a fresh anchor lifetime');

  let secondTargetReads = 0;
  const secondTarget = {
    ...harness.input,
    dataset: { ...harness.input.dataset, skillPickerOwner: 'memda' },
    value: '/c',
    selectionStart: 2,
    selectionEnd: 2,
    getBoundingClientRect() {
      secondTargetReads++;
      return { x: 30, y: 200, left: 30, right: 230, top: 200, bottom: 230 };
    },
  };
  harness.PE.checkSlashTriggerAtCursor(secondTarget);
  await flushPromises();
  assert.equal(secondTargetReads, 1, 'changing targets measures the new anchor exactly once');
});

test('queue autogrow performs one scrollHeight read per changed input and reuses CSS bounds', () => {
  const block = sourceBetween(
    rawIndexSource,
    'const _autoGrowTextareaStates',
    'let _qpAcTimeout'
  );
  const observers = [];
  const clock = createClock();
  let computedReads = 0;
  let fontCallback = null;
  class ResizeObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {}
  }
  const factory = new Function(
    'ResizeObserver',
    'getComputedStyle',
    'document',
    'requestAnimationFrame',
    `${block}\nreturn { autoGrowTextarea };`
  );
  const api = factory(
    ResizeObserver,
    () => {
      computedReads++;
      return {
        minHeight: '24px',
        maxHeight: '200px',
        fontSize: '10px',
        paddingLeft: '0px',
        paddingRight: '0px',
      };
    },
    { fonts: { addEventListener(type, callback) { if (type === 'loadingdone') fontCallback = callback; } } },
    clock.requestAnimationFrame
  );
  let scrollReads = 0;
  let scrollHeight = 40;
  const el = {
    value: 'a',
    style: { height: '', overflow: '', maxHeight: '' },
    get scrollHeight() {
      scrollReads++;
      return scrollHeight;
    },
  };

  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 1);
  assert.equal(computedReads, 1);
  assert.equal(el.style.height, '40px');

  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 1, 'unchanged stable input reuses its measurement');

  observers[0].callback([
    { target: el, contentRect: { width: 60 } },
    { target: el, contentRect: { width: 60 } },
  ]);
  clock.flushFrames();
  assert.equal(scrollReads, 1, 'initial observation establishes a width baseline without remeasurement');

  for (const value of ['ab', 'abc', 'abcd', 'abcde', 'abcdef']) {
    el.value = value;
    api.autoGrowTextarea(el);
  }
  assert.equal(scrollReads, 1, 'same-row append characters reuse the measured height');

  el.value = 'abcdefg';
  scrollHeight = 54;
  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 2, 'crossing the width-derived soft-wrap boundary measures once');
  assert.equal(computedReads, 1, 'CSS bounds stay cached');
  assert.equal(el.style.height, '54px');

  el.value = 'abcdefg h';
  scrollHeight = 68;
  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 3, 'word-boundary edits stay on the correctness-first measurement path');

  el.value = 'abcdefg\nx';
  scrollHeight = 76;
  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 4, 'an explicit newline always remeasures');

  el.style.height = '120px';
  api.autoGrowTextarea(el);
  assert.equal(scrollReads, 5, 'manual height changes invalidate the row projection');

  observers[0].callback([
    { target: el, contentRect: { width: 50 } },
    { target: el, contentRect: { width: 48 } },
  ]);
  observers[0].callback([{ target: el, contentRect: { width: 46 } }]);
  assert.equal(scrollReads, 5, 'multi-entry resize delivery schedules rather than measuring inline');
  clock.flushFrames();
  assert.equal(scrollReads, 6, 'all pending width invalidations coalesce to one scrollHeight read');

  fontCallback();
  fontCallback();
  clock.flushFrames();
  assert.equal(scrollReads, 7, 'font invalidations also share one scheduled resize');
});

test('Memda autogrow bounds work and preserves manual height with one scroll read', () => {
  const block = sourceBetween(
    memdaSource,
    'var _composerLayoutStates',
    'var _composerPreviewSchedules'
  );
  const observers = [];
  const clock = createClock();
  let computedReads = 0;
  let fontCallback = null;
  class ResizeObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {}
  }
  const ws = { composerHeightPx: 120 };
  const handle = { setAttribute() {} };
  const root = {
    id: 'memda-session-s1',
    querySelector(selector) {
      return selector === '.memda-composer-resize' ? handle : null;
    },
  };
  const document = {
    getElementById: () => root,
    fonts: {
      addEventListener(type, callback) {
        if (type === 'loadingdone') fontCallback = callback;
      },
    },
  };
  // The composer-layout block schedules through core/frame-slot.js, so this
  // harness evaluates the real primitive against its own fake clock instead of a stand-in.
  const frameSlotPrimitive = new Function(
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${frameSlotSource}\nreturn { requestOwnerFrame, cancelOwnerFrame };`
  )(clock.requestAnimationFrame, clock.cancelAnimationFrame);
  const factory = new Function(
    'ResizeObserver',
    'window',
    'document',
    'getState',
    'COMPOSER_HEIGHT_MIN_PX',
    'COMPOSER_HEIGHT_MAX_PX',
    'COMPOSER_HEIGHT_DEFAULT_PX',
    'requestAnimationFrame',
    'requestOwnerFrame',
    // wrapped resizeComposerTextarea in the composer-resize apply-span; the
    // extracted block references the file-scope helper, so give it a no-op twin here
    // (this harness measures scroll reads, not spans).
    `function _ctmApplySpanMeasure(source, bytes, fn) { return fn(); }\n${block}\nreturn { resizeComposerTextarea };`
  );
  const api = factory(
    ResizeObserver,
    {
      getComputedStyle() {
        computedReads++;
        return {
          minHeight: '44px',
          maxHeight: '260px',
          fontSize: '10px',
          paddingLeft: '0px',
          paddingRight: '0px',
        };
      },
    },
    document,
    () => ws,
    44,
    360,
    88,
    clock.requestAnimationFrame,
    frameSlotPrimitive.requestOwnerFrame
  );
  let scrollReads = 0;
  let measured = 80;
  const textarea = {
    value: 'draft',
    style: {},
    classList: classList(),
    closest: () => root,
    get scrollHeight() {
      scrollReads++;
      return measured;
    },
  };

  api.resizeComposerTextarea(textarea);
  assert.equal(scrollReads, 1);
  assert.equal(computedReads, 1);
  assert.equal(textarea.style.height, '120px', 'manual height remains a lower bound');

  observers[0].callback([
    { target: textarea, contentRect: { width: 60 } },
    { target: root, contentRect: { height: 200 } },
    { target: textarea, contentRect: { width: 60 } },
  ]);
  assert.equal(scrollReads, 1, 'first observer delivery schedules rather than measuring inline');
  clock.flushFrames();
  assert.equal(scrollReads, 2, 'the first true root bound clamps in exactly one scheduled measurement');
  assert.equal(textarea.style.height, '96px', 'manual fallback height is clamped to 48% of the root');
  clock.flushFrames();
  assert.equal(scrollReads, 2, 'first-root clamp is not scheduled twice');

  textarea.value = 'draftx';
  api.resizeComposerTextarea(textarea);
  assert.equal(scrollReads, 2, 'Memda same-row appends reuse measured geometry');

  textarea.value = 'draftxy';
  measured = 180;
  api.resizeComposerTextarea(textarea);
  assert.equal(scrollReads, 3, 'Memda measures once when a long word crosses wrap capacity');

  textarea.style.height = '140px';
  api.resizeComposerTextarea(textarea);
  assert.equal(scrollReads, 4, 'Memda manual height changes invalidate cached rows');

  observers[0].callback([
    { target: textarea, contentRect: { width: 390 } },
    { target: root, contentRect: { height: 640 } },
  ]);
  observers[0].callback([{ target: root, contentRect: { height: 620 } }]);
  assert.equal(scrollReads, 4, 'textarea and root entries never resize inline');
  clock.flushFrames();
  assert.equal(scrollReads, 5, 'textarea and root changes coalesce into one scrollHeight read');

  fontCallback();
  fontCallback();
  clock.flushFrames();
  assert.equal(scrollReads, 6, 'Memda font invalidations share one scheduled resize');
});

function createMarkdownHarness() {
  const block = sourceBetween(
    promptsSource,
    'function updateWordCount',
    '// ============================================================\n// Slash-Command Picker'
  );
  const clock = createClock();
  let parseCount = 0;
  let sanitizeCount = 0;
  let saveCount = 0;
  let richText = 'Review {{file}} now';
  let richTextReads = 0;
  let varWrites = 0;
  const elements = new Map();
  function element(id, value = '') {
    const el = {
      id,
      value,
      style: {},
      classList: classList(),
      scrollTop: 0,
      scrollLeft: 0,
      _innerHTML: '',
      textContent: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(next) {
        this._innerHTML = next;
        if (id === 'pe-var-bar') varWrites++;
      },
    };
    elements.set(id, el);
    return el;
  }
  const editor = element('pe-editor');
  Object.defineProperty(editor, 'innerText', {
    get() {
      richTextReads++;
      return richText;
    },
  });
  const mdInput = element('pe-md-input', '');
  element('pe-md-pre');
  element('pe-md-preview');
  element('pe-status-words');
  element('pe-token-meter');
  element('pe-var-bar');
  for (const id of [
    'pe-md', 'pe-rich-tools', 'pe-submode-switch', 'pe-overflow-rich',
    'pe-mode-rich', 'pe-mode-md', 'pe-md-edit', 'pe-sub-edit',
    'pe-sub-preview', 'pe-sub-split',
  ]) element(id);
  const document = {
    activeElement: null,
    getElementById: id => elements.get(id) || null,
  };
  const peState = { editorMode: 'markdown', mdSub: 'split' };
  const preferenceModule = PEPrivatePreferences.createPePrivatePreferences({
    state: peState,
    getAccess: () => null,
    document,
    applyEditorMode() {},
    scheduleAutoSave: () => { saveCount++; },
    flushMdRender: () => apiFlush(),
    richEditorHtml: () => editor.innerHTML,
    htmlToMarkdown: value => value,
    markdownToHtml: value => value,
    getMdRenderedText: () => mdInput.value,
  });
  function apiFlush() { return typeof flushMarkdown === 'function' ? flushMarkdown() : null; }
  let flushMarkdown = null;
  const window = {
    PromptEditorModes: {
      estimateTokens: text => Math.ceil(text.length / 4),
      extractTemplateVars: text => [...text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map(match => match[1]),
      highlightMarkdownSource: text => `highlight:${text}`,
      decorateVarChips: html => html,
      stripVarChips: html => html,
    },
  };
  // public/js/core/frame-slot.js evaluated against this harness's fake clock, so the markdown path
  // exercises the real coalescing primitive rather than a stand-in.
  const frameSlotPrimitive = new Function(
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${frameSlotSource}\nreturn { requestOwnerFrame, cancelOwnerFrame };`
  )(clock.requestAnimationFrame, clock.cancelAnimationFrame);
  const factory = new Function(
    'document',
    'window',
    'peState',
    'marked',
    'DOMPurify',
    'escHtml',
    'scheduleAutoSave',
    'hideBubbleToolbar',
    'localStorage',
    'setTimeout',
    'clearTimeout',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'requestOwnerFrame',
    'cancelOwnerFrame',
    'preferences',
    `const _pePreferences = preferences;\n${block}\nreturn { onMdInput, updateWordCount, renderVarBar, _flushMdRender, setEditorMode };`
  );
  const api = factory(
    document,
    window,
    peState,
    { parse(text) { parseCount++; return `<p>${text}</p>`; } },
    { sanitize(html) { sanitizeCount++; return `safe:${html}`; } },
    text => text,
    () => { saveCount++; },
    () => {},
    { setItem() {} },
    clock.setTimeout,
    clock.clearTimeout,
    clock.requestAnimationFrame,
    clock.cancelAnimationFrame,
    frameSlotPrimitive.requestOwnerFrame,
    frameSlotPrimitive.cancelOwnerFrame,
    preferenceModule
  );
  flushMarkdown = api._flushMdRender;
  return {
    api,
    clock,
    elements,
    mdInput,
    peState,
    setRichText(value) { richText = value; },
    counts: () => ({ parseCount, sanitizeCount, saveCount, richTextReads, varWrites }),
  };
}

test('markdown work is latest-only after 150ms+rAF and parse/sanitize is reused', () => {
  const harness = createMarkdownHarness();
  harness.mdInput.value = '# first';
  harness.api.onMdInput();
  harness.mdInput.value = '# latest';
  harness.api.onMdInput();

  assert.equal(harness.counts().saveCount, 2, 'draft save scheduling remains immediate');
  assert.equal(harness.elements.get('pe-status-words').textContent, '2 words', 'counters update immediately');
  assert.equal(harness.counts().parseCount, 0, 'full markdown work is deferred');

  harness.clock.tick(149);
  harness.clock.flushFrames();
  assert.equal(harness.counts().parseCount, 0);
  harness.clock.tick(1);
  assert.equal(harness.counts().parseCount, 0, 'timer only queues an animation frame');
  harness.clock.flushFrames();

  assert.equal(harness.counts().parseCount, 1);
  assert.equal(harness.counts().sanitizeCount, 1);
  assert.equal(harness.elements.get('pe-md-pre').innerHTML, 'highlight:# latest\n');
  assert.equal(harness.elements.get('pe-md-preview').innerHTML, 'safe:<p># latest</p>');
  assert.equal(harness.elements.get('pe-editor').innerHTML, 'safe:<p># latest</p>');
});

test('switch/close paths flush pending markdown work once and cancel deferred callbacks', () => {
  const harness = createMarkdownHarness();
  harness.mdInput.value = 'pending **draft**';
  harness.api.onMdInput();
  assert.equal(harness.api._flushMdRender(), 'safe:<p>pending **draft**</p>');
  assert.equal(harness.counts().parseCount, 1);
  harness.clock.tick(1000);
  harness.clock.flushFrames();
  assert.equal(harness.counts().parseCount, 1, 'flushed work cannot run again later');

  assert.match(promptsSource, /flushMarkdown:\s*\(\)\s*=>\s*_flushMdRender\(\)/);
  assert.match(functionSource(contentLifetimeSource, 'openEditorPrompt'), /callEditorAction\(context, 'flushMarkdown'\)/);
  assert.match(functionSource(promptsSource, 'showView'), /view !== 'editor'[\s\S]*_flushMdRender\(\)/);
  assert.match(promptsSource, /flushMdRender:\s*_flushMdRender/);
  assert.match(functionSource(preferencesSource, 'setEditorMode'), /state\.editorMode === 'markdown'\s*\?\s*options\.flushMdRender\(\)/);
});

test('markdown-to-rich switch reuses the pending parsed and sanitized HTML', () => {
  const harness = createMarkdownHarness();
  harness.mdInput.value = 'pending **draft**';
  harness.api.onMdInput();

  harness.api.setEditorMode('rich');

  assert.equal(harness.counts().parseCount, 1);
  assert.equal(harness.counts().sanitizeCount, 1);
  assert.equal(harness.elements.get('pe-editor').innerHTML, 'safe:<p>pending **draft**</p>');
  harness.clock.tick(1000);
  harness.clock.flushFrames();
  assert.equal(harness.counts().parseCount, 1, 'cancelled debounce cannot parse after the mode switch');
});

test('rich editor takes one innerText snapshot and gates var-bar rebuilds by signature', () => {
  const harness = createMarkdownHarness();
  harness.peState.editorMode = 'rich';
  harness.api.updateWordCount();
  const first = harness.counts();
  assert.equal(first.richTextReads, 1);
  assert.equal(first.varWrites, 1);

  harness.setRichText('Please review {{file}} later');
  harness.api.updateWordCount();
  const second = harness.counts();
  assert.equal(second.richTextReads, 2, 'one snapshot per update');
  assert.equal(second.varWrites, 1, 'same variable signature does not rebuild the bar');

  harness.setRichText('Please review {{file}} on {{branch}}');
  harness.api.updateWordCount();
  assert.equal(harness.counts().varWrites, 2, 'changed variables rebuild once');
});

test('Memda input preview is latest-only while explicit toggle renders immediately', () => {
  const block = sourceBetween(
    memdaSource,
    'var _composerPreviewSchedules',
    'function snapshotComposerTextarea'
  );
  const clock = createClock();
  let markdownRenders = 0;
  let copyPasses = 0;
  const ws = { composerPreviewOpen: true };
  const textarea = { value: 'first' };
  const preview = { hidden: true, classList: classList(), innerHTML: '' };
  const button = { classList: classList(), setAttribute() {} };
  const root = {
    querySelector(selector) {
      if (selector === '.memda-md-preview') return preview;
      if (selector === '.memda-input') return textarea;
      if (selector.includes('preview')) return button;
      return null;
    },
  };
  const factory = new Function(
    'getState',
    'document',
    'renderMarkdown',
    'addCopyButtonsToBlocks',
    'setTimeout',
    'clearTimeout',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${block}\nreturn { syncComposerPreview };`
  );
  const api = factory(
    () => ws,
    { getElementById: () => root },
    text => { markdownRenders++; return `md:${text}`; },
    () => { copyPasses++; },
    clock.setTimeout,
    clock.clearTimeout,
    clock.requestAnimationFrame,
    clock.cancelAnimationFrame
  );

  api.syncComposerPreview('s1', { inputDriven: true });
  textarea.value = 'latest';
  api.syncComposerPreview('s1', { inputDriven: true });
  clock.tick(150);
  assert.equal(markdownRenders, 0);
  clock.flushFrames();
  assert.equal(markdownRenders, 1);
  assert.equal(copyPasses, 1);
  assert.equal(preview.innerHTML, 'md:latest');

  textarea.value = 'explicit';
  api.syncComposerPreview('s1');
  assert.equal(markdownRenders, 2, 'explicit preview toggle is synchronous');
  assert.equal(preview.innerHTML, 'md:explicit');
});

test('drops duplicate keyup value snapshots but preserves lightweight caret history', () => {
  assert.doesNotMatch(
    memdaSource,
    /addEventListener\('keyup',\s*function\(\)\s*\{\s*rememberComposerTextarea/
  );
  assert.match(memdaSource, /function rememberComposerSelection\(/);
  assert.match(memdaSource, /addEventListener\('click',\s*function\(\)\s*\{\s*rememberComposerSelection/);
  assert.match(memdaSource, /addEventListener\('select',\s*function\(\)\s*\{\s*rememberComposerSelection/);
  const selectionSource = functionSource(memdaSource, 'rememberComposerSelection');
  assert.doesNotMatch(selectionSource, /textarea\.value/);
  assert.match(selectionSource, /selectionStart/);
  assert.match(selectionSource, /selectionEnd/);
});

test('local search schedules are independent, 150ms, flushable, and clearing stays immediate', () => {
  const helper = functionSource(indexSource, '_createLocalSearchSchedule');
  const clock = createClock();
  const factory = new Function(
    'setTimeout',
    'clearTimeout',
    `${helper}\nreturn _createLocalSearchSchedule;`
  );
  const createSchedule = factory(clock.setTimeout, clock.clearTimeout);
  const calls = [];
  const review = createSchedule(() => calls.push('review'), 150);
  const recent = createSchedule(() => calls.push('recent'), 150);
  review.schedule();
  recent.schedule();
  clock.tick(149);
  assert.deepEqual(calls, []);
  review.flush();
  assert.deepEqual(calls, ['review']);
  clock.tick(1);
  assert.deepEqual(calls, ['review', 'recent'], 'flushing review cannot cancel recent');

  const standupBlock = sourceBetween(rawIndexSource, 'function standupSetSearchQuery', 'function standupHighlightText');
  assert.match(standupBlock, /_standupLocalSearchSchedule\.schedule\(\)/);
  assert.match(standupBlock, /_standupLocalSearchSchedule\.cancel\(\)[\s\S]*standupRerender\(\)/);
  assert.match(standupBlock, /event\.key === 'Enter'[\s\S]*_standupLocalSearchSchedule\.flush\(\)/);

  const reviewBlock = sourceBetween(rawIndexSource, 'function closeReviewSearch', '// Ctrl/Cmd+F opens review search');
  assert.match(reviewBlock, /_reviewLocalSearchSchedule\.schedule\(\)/);
  assert.match(reviewBlock, /_reviewLocalSearchSchedule\.cancel\(\)/);
  assert.match(reviewBlock, /e\.key === 'Enter'[\s\S]*_reviewLocalSearchSchedule\.flush\(\)/);

  const recentBlock = functionSource(indexSource, 'clearSearchInput') + sourceBetween(
    rawIndexSource,
    "document.getElementById('recent-search').addEventListener('input'",
    '// Cmd+K / Ctrl+K',
  );
  assert.match(recentBlock, /_recentLocalSearchSchedule\.schedule\(\)/);
  assert.match(recentBlock, /_recentLocalSearchSchedule\.cancel\(\)/);
  assert.doesNotMatch(recentBlock, /renderSessionList\(true\)/, 'search path must not bypass list scheduling');
});

// RAF burndown:
// _scheduleComposerLayoutResize is FIRST-CALL-WINS — it skips while a frame is pending — unlike the
// latest-wins sites, so it keeps its own pending probe (the primitive's slot) and hands the frame
// itself to core/frame-slot.js. The harness deliberately injects neither requestAnimationFrame nor
// cancelAnimationFrame: the real primitive is the only way to arm a frame here, so a leftover
// hand-rolled call would throw ReferenceError instead of silently passing.
test('composer layout resize arms one frame per burst through frame-slot, first call wins', () => {
  const schedulerSource = functionSource(memdaSource, '_scheduleComposerLayoutResize');
  assert.match(schedulerSource, /requestOwnerFrame\(metrics, 'resizeFrame'/, 'schedules through the frame-slot primitive');
  assert.doesNotMatch(schedulerSource, /requestAnimationFrame\(/, 'the hand-rolled frame pair is gone');

  const clock = createClock();
  let rafCalls = 0;
  const frameSlot = new Function(
    'requestAnimationFrame',
    'cancelAnimationFrame',
    `${frameSlotSource}\nreturn { requestOwnerFrame, cancelOwnerFrame };`
  )(
    fn => { rafCalls++; return clock.requestAnimationFrame(fn); },
    clock.cancelAnimationFrame
  );
  const resized = [];
  const schedule = new Function(
    'requestOwnerFrame',
    'resizeComposerTextarea',
    `${schedulerSource}\nreturn _scheduleComposerLayoutResize;`
  )(frameSlot.requestOwnerFrame, textarea => { resized.push(textarea); });

  const metrics = { invalidated: true, resizeFrame: null };
  const first = { name: 'first' };
  const second = { name: 'second' };
  for (let i = 0; i < 25; i++) schedule(i === 0 ? first : second, metrics);
  assert.equal(rafCalls, 1, 'a 25-call burst arms exactly one frame');
  assert.deepEqual(resized, [], 'nothing runs before the frame is flushed');

  clock.flushFrames();
  assert.deepEqual(resized, [first], 'the armed frame runs once, with the first call\'s arguments');
  assert.equal(metrics.resizeFrame, 0, 'the primitive clears the slot before the callback runs');

  schedule(second, metrics);
  assert.equal(rafCalls, 2, 'the next burst re-arms after the frame ran');
  clock.flushFrames();
  assert.deepEqual(resized, [first, second]);

  metrics.invalidated = false;
  schedule(first, metrics);
  clock.flushFrames();
  assert.equal(resized.length, 2, 'a frame whose state is no longer invalidated does not resize');
  assert.equal(rafCalls, 3);
});

// One declaration, one writer, no heals. All public/ + lib/ JS source, not just the dashboard
// inliner's subset, so a stray literal in an un-inlined file (state-sync-client.js,
// memda-session.js, a runtime module not matched by the inliner's script-src regex, ...)
// still fails the check.
function _allSourceFiles(rootDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(rootDir);
  return files;
}

test('exactly one type: \'view\' in public/, zero legacy visibility messages in public/+lib/', () => {
  const publicFiles = _allSourceFiles(path.join(root, 'public'));
  let viewCount = 0;
  for (const file of publicFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const matches = src.match(/type:\s*'view'/g);
    if (matches) viewCount += matches.length;
  }
  // index.html itself is not walked by _allSourceFiles (it is not a .js file) -- check it too.
  const viewInIndex = (rawIndexSource.match(/type:\s*'view'/g) || []).length;
  assert.equal(viewCount + viewInIndex, 1, 'exactly one type: \'view\' sender in public/');

  const forbidden = [
    /type:\s*'set-visible'/,
    /type:\s*'client-visibility'/,
    /type:\s*'subscribe'/,
    /type:\s*'unsubscribe'/,
  ];
  const libFiles = _allSourceFiles(path.join(root, 'lib'));
  for (const file of [...publicFiles, ...libFiles, path.join(root, 'server.js')]) {
    const src = fs.readFileSync(file, 'utf8');
    for (const re of forbidden) {
      assert.doesNotMatch(src, re, `${re} must not occur in ${path.relative(root, file)}`);
    }
  }
  assert.doesNotMatch(rawIndexSource, /type:\s*'set-visible'/);
  assert.doesNotMatch(rawIndexSource, /type:\s*'client-visibility'/);
  assert.doesNotMatch(rawIndexSource, /type:\s*'subscribe'/);
  assert.doesNotMatch(rawIndexSource, /type:\s*'unsubscribe'/);
});

// addendum: the heal loops deleted
// must never resurface as `_requestStateSyncKeyframe(` callers, and the forbidden-
// identifier closed set (fail on any occurrence outside tests/ and docs/) stays empty.
test('addendum: the reason strings of every deleted keyframe heal are gone from public/ code (comments excluded)', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const publicFiles = _allSourceFiles(path.join(root, 'public'));
  const deletedHealReasons = [
    'nack-recover', 'delivery-degraded', 'capacity-retry', 'projection-advanced',
    'state-sync-gap-ttl', 'prompt-latest-unmapped', 'raw-terminal-projection-unavailable',
    'presentation-output-stall', 'liveness-watchdog',
  ];
  for (const file of [...publicFiles, path.join(root, 'public', 'index.html')]) {
    const masked = stripComments(fs.readFileSync(file, 'utf8'));
    for (const reason of deletedHealReasons) {
      assert.doesNotMatch(
        masked,
        new RegExp(`['"]${reason}['"]`),
        `deleted heal reason '${reason}' must not occur (as live code) in ${path.relative(root, file)}`,
      );
    }
  }
});

// The full forbidden-identifier set also bans generic names (activeSessionId
// clientVisibility, ...) that this change does not own and that collide with unrelated legitimate
// code (e.g. away-wake-client.js's wire field `activeSessionId`) -- out of scope for a test
// to police repo-wide. This pins the subset this suite is actually responsible for
// bootstrapOwnsProjection/deferSubscriptionUntilL0 residue, and the background-tier
// identifiers the heal-loop deletions must not have resurrected. `_afterWarmSessionSelectionPaint`
// itself is a legitimate, still-live function (the deletion asks only for its subscription
// remnants -- verified absent -- not its own deletion), so it is intentionally not in this list.
test('addendum: the tracked forbidden identifiers occur nowhere in public/ or lib/', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const forbidden = [
    'bootstrapOwnsProjection', 'deferSubscriptionUntilL0',
    '_stateSyncBackgroundSessions', 'STATE_SYNC_BG_MS', 'STATE_SYNC_HOT_BG_MS',
    'pendingKeyframeRequests', 'DROPPED_HIDDEN',
    // Fix the switch-catchup ladder, the force-next-keyframe flag, the
    // protocol-resync keyframe helper, and the two dead exports.
    '_trySwitchKeyframeInPlace', '_switchCatchupLadderEnabled', '_stateSyncForceNextKeyframe',
    '_requestProtocolResync', 'createCapacityRetryController', 'watchdogEscalationDecision',
  ];
  const publicFiles = _allSourceFiles(path.join(root, 'public'));
  const libFiles = _allSourceFiles(path.join(root, 'lib'));
  const files = [...publicFiles, ...libFiles, path.join(root, 'public', 'index.html'), path.join(root, 'server.js')];
  for (const file of files) {
    const masked = stripComments(fs.readFileSync(file, 'utf8'));
    for (const identifier of forbidden) {
      assert.equal(
        masked.includes(identifier),
        false,
        `forbidden identifier '${identifier}' must not occur (as live code) in ${path.relative(root, file)}`,
      );
    }
  }
});

// Addendum: every remaining `_requestStateSyncKeyframe(`
// CALL SITE (not its own definition in runtime-16.js) pinned exactly, {file, context substring}.
// A new caller -- or a resurrected deleted one -- fails this test. The retained state-driven
// requests are named here; the delivery-contract lint is meant to
// enforce this set repo-wide, this test enforces it for this suite's own files meanwhile.
//
// `_resumeStateSyncAuthoritativeRecovery`'s (runtime-16.js) visibility-return retry
// of an authoritative-recovery token is deleted -- it was the one caller not covered by
// the earlier ruling. Its terminal-grid-changed branch survives but routes through the
// ALREADY-pinned runtime-06.js:149 site (`_requestStateSyncAuthoritativeRecovery`), not a call
// of its own, so the set below has no separate entry for it.
//
// The terminal-write-timeout keyframe request (runtime-15.js's applyTimeout
// wiring) is restored -- A/B on tui-redraw.spec.js proved it is a real recovery (the client
// abandoned writes of generation N and needs the authoritative viewport back), not an
// inference heal, so the deleted caller is replaced by a retained one. Set grows to 9 sites.
//
// _releaseTerminalBootstrapReservation (index.html) asks for ONE keyframe when it
// releases a reservation that refused frames -- "I refused frames during my own
// reservation" is a client-known fact (the worker still holds that frame in flight), not an
// inference. Set grows to 10 sites.
test('addendum: _requestStateSyncKeyframe( call sites are exactly the state-driven set', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const EXPECTED = [
    { file: 'public/js/terminal/runtime-06.js', context: 'claimVisible: true, requestToken' },
    { file: 'public/js/terminal/runtime-13.js', context: "reason, priority: true" },
    { file: 'public/js/terminal/runtime-15.js', context: '(id, opts) => _requestStateSyncKeyframe(id, opts)' }, // terminal-write-timeout
    { file: 'public/js/terminal/runtime-16.js', context: 'msg.id);' }, // dims-reassert settle timer
    { file: 'public/js/terminal/runtime-16.js', context: 'msg.id);' }, // dims-reassert post-resize
    { file: 'public/index.html', context: "reason: 'reservation-released'" }, // release after refusing frames
    { file: 'public/index.html', context: "reason: 'visible-session-attach'" },
    { file: 'public/index.html', context: '(msg.id, { reason })' }, // applyFrame's deps.requestKeyframe
    { file: 'public/index.html', context: 'msg.id);' }, // secondary-push-refused
    { file: 'public/index.html', context: 'msg.id);' }, // frame-owned-keyframe
  ];
  const CALL_RE = /_requestStateSyncKeyframe\(/g;
  const byFile = new Map();
  for (const { file } of EXPECTED) byFile.set(file, (byFile.get(file) || 0) + 1);

  for (const [relFile, expectedCount] of byFile) {
    const abs = path.join(root, relFile);
    const masked = stripComments(fs.readFileSync(abs, 'utf8'));
    let count = 0;
    let m;
    const re = new RegExp(CALL_RE);
    while ((m = re.exec(masked))) {
      const before = masked.slice(Math.max(0, m.index - 9), m.index);
      if (/function\s*$/.test(before)) continue; // skip the definition itself
      count += 1;
    }
    assert.equal(count, expectedCount,
      `${relFile}: expected exactly ${expectedCount} _requestStateSyncKeyframe( call site(s), found ${count}`);
  }
  // No other file in public/ may call it at all.
  const allFiles = _allSourceFiles(path.join(root, 'public'));
  for (const file of allFiles) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (byFile.has(rel)) continue;
    const masked = stripComments(fs.readFileSync(file, 'utf8'));
    assert.doesNotMatch(masked, /_requestStateSyncKeyframe\(/,
      `unexpected _requestStateSyncKeyframe( caller in ${rel}`);
  }
});

// The STATE sites (restoreRequestCallers.state) still request exactly once per fact -- only
// the HEAL sites were converted to report-only; STATE is untouched. The actual "exactly once
// per fact" runtime behavior for the two facts named below (dims change: _applyPendingStreamResize
// / _fitTerminalPreservingViewport; snapshot width mismatch: onSnapshot) is already covered,
// unchanged, by tests/geometry-output-quiet-refit.test.js, tests/stream-resize-policy.test.js,
// tests/hot-session-geometry-correction.test.js, and tests/rendering/scenarios/dimension-mismatch.spec.js
// -- this test extends the EXISTING call-site pin (mirroring "_requestStateSyncKeyframe(
// call sites are exactly the state-driven set" above) to prove the STATE set itself is still
// exactly the 6 functions / 8 call sites the delivery-contract lint pins, so a future change
// cannot silently grow a STATE site into a re-firing loop without this test catching the count.
test('restoreRequestCallers.state call sites are exactly the pinned state set (dims-change, snapshot-width-mismatch, ...)', () => {
  const delivery = require('../bin/delivery-contract-lint');
  const config = delivery.loadConfig(path.join(root, 'lint', 'delivery-contract.config.json'));
  const statePins = config.restoreRequestCallers.state;
  assert.equal(config.healMustBeEmpty, true, 'flips healMustBeEmpty to true');
  assert.deepEqual(config.restoreRequestCallers.heal, [], 'empties restoreRequestCallers.heal');
  assert.equal(statePins.length, 6, 'the STATE list stays exactly 6 pinned functions');
  assert.equal(statePins.reduce((n, p) => n + p.count, 0), 8, 'the STATE list stays exactly 8 call sites');
  const names = statePins.map((p) => p.fn);
  assert.ok(names.includes('_applyPendingStreamResize'), 'dims-change fact');
  assert.ok(names.includes('onSnapshot'), 'snapshot width-mismatch fact');
  assert.ok(names.includes('_fitTerminalPreservingViewport'), 'pane-narrowed/rows-changed fact');

  // Drive the REAL lint (the same funnel-shape classifier the commit gate runs) against the
  // real tree so "exactly once per fact" is enforced by the same logic that counts computed
  // vs. literal 'reflow'/'reconcile' type arguments -- not a re-derived regex here.
  const sources = delivery.collectSources();
  const cache = delivery.warmMaskCache(sources);
  const result = delivery.analyze(sources, config, cache);
  assert.equal(result.ok, true, `the pinned state set must match the real tree: ${result.violations.join('; ')}`);
});

// The fingerprint self-check interval is REPORT-ONLY -- it may record the
// reconcile probe and run the (report-only) liveness watchdog, but it may not reconcile, reflow
// request a keyframe, run the stale-width redraw detector, or arm the settle re-check.
test('_startFingerprintSelfCheck is report-only (no reconcile/reflow/keyframe from the timer)', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const html = stripComments(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'));
  const start = html.indexOf('function _startFingerprintSelfCheck() {');
  assert.notEqual(start, -1, '_startFingerprintSelfCheck must exist');
  let depth = 0;
  let end = -1;
  for (let i = html.indexOf('{', start); i < html.length; i += 1) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const body = html.slice(start, end);
  for (const forbidden of ['_maybeReconcile(', '_sendTerminalRestoreRequest(', '_requestStateSyncKeyframe(',
    '_requestStateSyncAuthoritativeRecovery(', '_maybeRecoverClaudeStaleWidthRender(', '_scheduleSettleRecheck(',
    'stalledBehind']) {
    assert.equal(body.includes(forbidden), false, `self-check timer must not contain ${forbidden}`);
  }
  assert.match(body, /_recordTerminalReconcileProbe\(s, id, \{ reason: 'selfcheck', verdict, action: 'report-only'/);
});

// `retry: true` on a _requestStateSyncKeyframe( call is the
// signature of the deleted visibility-return authoritative-recovery retry -- a resurrection
// would be a new call site carrying this exact option, not just the bare string (which occurs
// legitimately elsewhere in public/ -- file-resolution-client.js's click retry,
// models-tab.js's panel retry -- so a blanket string ban would false-positive on those).
test('addendum: no _requestStateSyncKeyframe( call carries the deleted retry: true option', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const publicFiles = _allSourceFiles(path.join(root, 'public'));
  for (const file of [...publicFiles, path.join(root, 'public', 'index.html')]) {
    const masked = stripComments(fs.readFileSync(file, 'utf8'));
    let idx = masked.indexOf('_requestStateSyncKeyframe(');
    while (idx !== -1) {
      // Bound the scan to this one call's argument list (next 200 chars is ample for every
      // real call site's options object; avoids matching an unrelated later call).
      const callSlice = masked.slice(idx, idx + 200);
      const closeParen = callSlice.indexOf(');');
      const call = closeParen >= 0 ? callSlice.slice(0, closeParen) : callSlice;
      assert.doesNotMatch(call, /retry:\s*true/,
        `_requestStateSyncKeyframe( call in ${path.relative(root, file)} must not carry retry: true`);
      idx = masked.indexOf('_requestStateSyncKeyframe(', idx + 1);
    }
  }
});

test('_declareView is synchronous: no try/requestAnimationFrame/setTimeout in its body', () => {
  // functionSource()'s brace-matcher only tracks string/template quotes, not `//` comments --
  // a stray quote character inside a comment anywhere in the (large) rest of the file can walk
  // it off the end. _declareView is short and its own body has no quote characters, so a plain
  // line-scanning extractor (stop at the first top-level closing brace) is exact and immune to
  // that class of bug.
  const start = rawIndexSource.indexOf('function _declareView(reason) {');
  assert.notEqual(start, -1, '_declareView must exist');
  const braceStart = rawIndexSource.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < rawIndexSource.length; i++) {
    if (rawIndexSource[i] === '{') depth++;
    else if (rawIndexSource[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.notEqual(end, -1, 'unterminated _declareView');
  const body = rawIndexSource.slice(start, end);
  assert.doesNotMatch(body, /\btry\s*\{/);
  assert.doesNotMatch(body, /requestAnimationFrame/);
  assert.doesNotMatch(body, /setTimeout/);
});
