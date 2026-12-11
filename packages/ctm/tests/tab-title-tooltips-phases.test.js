'use strict';

// `updateTabTitleTooltips` (public/index.html) was rewritten into write/read/write phases so ONE run
// forces at most two synchronous layouts instead of one per tab (a single coalesced
// wake frame paid one forced layout per tab).
// This file proves OUTPUT PARITY against the pre-rewrite body over six tab shapes and pins the
// layout-read count that is the point of the rewrite.
//
// The production function is sliced out of the client source and COMPILED (top-level
// `new Function(...)`), then CALLED against a fake DOM — it is a behaviour test, not a source lint.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const newSource = extractFunctionSource(html, 'updateTabTitleTooltips', { kind: 'function' }).text;

// The pre-rewrite body, copied verbatim from `git show HEAD:packages/ctm/public/index.html`
// (public/index.html:26264). Kept here as the parity baseline, never edited.
const OLD_SOURCE = `function updateTabTitleTooltips() {
  const labels = document.querySelectorAll('#tabbar-scroll .tab .tab-label');
  labels.forEach(label => {
    if (label.querySelector('input')) return;
    const tab = label.closest('.tab');
    if (tab) tab.classList.remove('tab-title-clipped');
    const fullTitle = (label.dataset.fullTitle || label.textContent || '').trim();
    if (!fullTitle) {
      label.removeAttribute('title');
      label.removeAttribute('aria-label');
      return;
    }
    let isClipped = label.scrollWidth > label.clientWidth + 1;
    if (isClipped && tab && tab.querySelector(':scope > .branch-badge')) {
      tab.classList.add('tab-title-clipped');
      isClipped = label.scrollWidth > label.clientWidth + 1;
    }
    if (isClipped) {
      label.title = fullTitle;
      label.setAttribute('aria-label', fullTitle);
    } else {
      label.removeAttribute('title');
      label.removeAttribute('aria-label');
    }
  });
}`;

const loadNew = new Function('document', `${newSource}
return updateTabTitleTooltips;`);
const loadOld = new Function('document', `${OLD_SOURCE}
return updateTabTitleTooltips;`);

// --- fake DOM -----------------------------------------------------------------------------------
// Layout model (the forced-layout accounting): every classList write dirties the tree, and the
// first geometry read after a write is a forced synchronous layout. Reads that follow a read are
// free, and attribute writes never dirty layout (`title`/`aria-label` are paint-only). That is
// exactly the cost the real browser pays: one layout per write→read interleave, one per phase.

function buildDom(shapes) {
  const meter = { writes: 0, lastReadAt: 0, reads: 0, forcedLayouts: 0 };
  const dirty = () => { meter.writes += 1; };
  const read = () => {
    meter.reads += 1;
    if (meter.lastReadAt !== meter.writes) {
      meter.forcedLayouts += 1;
      meter.lastReadAt = meter.writes;
    }
  };
  const labels = shapes.map((shape) => {
    const attrs = new Map();
    const classes = new Set(shape.initialClipped ? ['tab-title-clipped'] : []);
    if (shape.initialTitle) attrs.set('title', shape.initialTitle);
    if (shape.initialAriaLabel) attrs.set('aria-label', shape.initialAriaLabel);
    // The tab's chip children. `badge` is the historical spelling (a branch badge); `chips` lists any
    // of them explicitly, because the tab now also carries a machine chip and a lifecycle chip.
    const chips = new Set(shape.chips || (shape.badge ? ['branch-badge'] : []));
    const input = shape.input ? { tagName: 'INPUT' } : null;
    const classList = {
      add(name) { classes.add(name); dirty(); },
      remove(name) { classes.delete(name); dirty(); },
      contains(name) { return classes.has(name); },
    };
    const tab = {
      classList,
      // The clip pass asks for its chip children as a selector LIST
      // (`:scope > .branch-badge, :scope > .machine-chip, :scope > .session-lifecycle-chip`), so each
      // part of the list must be matched — a strict single-selector equality would silently make every
      // chip tab look chipless and turn the parity test below into a vacuous pass.
      querySelector(selector) {
        for (const part of String(selector).split(',')) {
          const match = /^:scope > \.([\w-]+)$/.exec(part.trim());
          if (match && chips.has(match[1])) return { className: match[1] };
        }
        return null;
      },
    };
    return {
      dataset: { fullTitle: shape.fullTitle },
      textContent: shape.text,
      classList,
      get scrollWidth() {
        read();
        return classes.has('tab-title-clipped') && shape.scrollWidthWhenClipped !== undefined
          ? shape.scrollWidthWhenClipped : shape.scrollWidth;
      },
      get clientWidth() { read(); return shape.clientWidth; },
      get title() { return attrs.get('title') || ''; },
      set title(value) { attrs.set('title', String(value)); },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      querySelector(selector) { return selector === 'input' ? input : null; },
      closest(selector) { return selector === '.tab' ? tab : null; },
      readClasses() { return [...classes]; },
    };
  });
  return { meter, labels, document: { querySelectorAll: () => labels } };
}

function runNew(shapes) {
  const dom = buildDom(shapes);
  loadNew(dom.document)();
  return dom;
}

function runOld(shapes) {
  const dom = buildDom(shapes);
  loadOld(dom.document)();
  return dom;
}

function snapshot(dom) {
  return dom.labels.map((label) => ({
    title: label.title,
    titleAttribute: label.getAttribute('title'),
    ariaLabel: label.getAttribute('aria-label'),
    clipped: label.readClasses().includes('tab-title-clipped'),
  }));
}

// The six tab shapes. `initialTitle`/`initialAriaLabel`/`initialClipped` are sentinels: a
// shape that must be left untouched (or must have stale attributes removed) starts dirty.
const SHAPES = [
  {
    name: 'clipped, no badge',
    fullTitle: 'storm session 001 — a label far wider than the tab',
    text: 'storm session 001 — a label far wider than the tab',
    scrollWidth: 400, clientWidth: 120, badge: false,
    expected: { title: 'storm session 001 — a label far wider than the tab', ariaLabel: 'storm session 001 — a label far wider than the tab', clipped: false },
  },
  {
    name: 'clipped, badge, still clipped after the class',
    fullTitle: 'storm session 002 — a label far wider than the tab',
    text: 'storm session 002 — a label far wider than the tab',
    scrollWidth: 400, clientWidth: 120, badge: true,
    expected: { title: 'storm session 002 — a label far wider than the tab', ariaLabel: 'storm session 002 — a label far wider than the tab', clipped: true },
  },
  {
    name: 'clipped, badge, unclipped after the class hides the badge',
    fullTitle: 'storm session 003 — a label that fits once the badge is hidden',
    text: 'storm session 003 — a label that fits once the badge is hidden',
    scrollWidth: 260, clientWidth: 120, badge: true, scrollWidthWhenClipped: 120,
    expected: { title: '', ariaLabel: null, clipped: true },
  },
  {
    name: 'unclipped',
    fullTitle: 'short',
    text: 'short',
    scrollWidth: 100, clientWidth: 120, badge: false,
    expected: { title: '', ariaLabel: null, clipped: false },
  },
  {
    name: 'editing — the label holds an input, so it is untouched',
    fullTitle: 'editing session',
    text: 'editing session',
    scrollWidth: 400, clientWidth: 120, badge: false, input: true,
    initialTitle: 'kept by the editor', initialAriaLabel: 'kept by the editor', initialClipped: true,
    expected: { title: 'kept by the editor', ariaLabel: 'kept by the editor', clipped: true },
  },
  {
    name: 'empty title — attributes and class removed',
    fullTitle: '',
    text: '',
    scrollWidth: 0, clientWidth: 0, badge: false,
    initialTitle: 'stale', initialAriaLabel: 'stale', initialClipped: true,
    expected: { title: '', ariaLabel: null, clipped: false },
  },
];

test('the phased body produces the pre-rewrite result for all six tab shapes', () => {
  const newSnap = snapshot(runNew(SHAPES));
  const oldSnap = snapshot(runOld(SHAPES));
  assert.deepEqual(newSnap, oldSnap, 'the phased body must match the pre-rewrite body exactly');
  const expected = SHAPES.map((shape) => ({
    title: shape.expected.title, titleAttribute: shape.expected.title || null,
    ariaLabel: shape.expected.ariaLabel, clipped: shape.expected.clipped,
  }));
  assert.deepEqual(newSnap, expected, `per-shape outcomes: ${JSON.stringify(
    Object.fromEntries(SHAPES.map((shape, index) => [shape.name, newSnap[index]])))}`);
});

test('the phased body forces <= 2 layouts for 75 tabs where the pre-rewrite body forces >= 75', () => {
  const shapes = Array.from({ length: 75 }, (unused, index) => ({
    name: `tab ${index}`,
    fullTitle: `storm session ${String(index + 1).padStart(3, '0')}`,
    text: `storm session ${String(index + 1).padStart(3, '0')}`,
    scrollWidth: 400,
    clientWidth: 120,
    badge: index % 3 === 0,
  }));
  const newDom = runNew(shapes);
  const oldDom = runOld(shapes);
  const newForced = newDom.meter.forcedLayouts;
  const oldForced = oldDom.meter.forcedLayouts;
  console.log(`[tab-title-tooltips] 75 tabs: phased body forcedLayouts=${newForced} writes=${newDom.meter.writes}`
    + ` reads=${newDom.meter.reads}; pre-rewrite body forcedLayouts=${oldForced}`
    + ` writes=${oldDom.meter.writes} reads=${oldDom.meter.reads}`);
  assert.ok(newForced <= 2, `phased body forced ${newForced} layouts for 75 tabs (expected <= 2)`);
  assert.ok(newForced >= 1, 'a clipped tab set must still force at least one layout');
  assert.ok(oldForced >= 75, `pre-rewrite body forced ${oldForced} layouts for 75 tabs (expected >= 75)`);
  assert.deepEqual(snapshot(newDom), snapshot(oldDom), 'the 75-tab run must also match the old body');
});

// ── the clip pass's chip selector ───────────────────────────
// The clip pass marks a clipped tab when it has ANY of `.branch-badge`, `.machine-chip` or
// `.session-lifecycle-chip` as a direct child. The widening is the whole fix — the class is what makes a
// clipped INACTIVE tab's chips yield to its title — so a later edit that narrows the selector back to the
// branch badge silently restores the bug on a narrow tab.

test('the clip pass marks a clipped tab whose chips are a machine chip and/or a lifecycle chip', () => {
  const chipShapes = [
    ['machine chip only', ['machine-chip']],
    ['lifecycle chip only', ['session-lifecycle-chip']],
    ['branch badge only', ['branch-badge']],
    ['branch + machine + lifecycle', ['branch-badge', 'machine-chip', 'session-lifecycle-chip']],
  ].map(([name, chips]) => ({
    name,
    chips,
    fullTitle: 'storm session 010 — a label far wider than the tab',
    text: 'storm session 010 — a label far wider than the tab',
    scrollWidth: 400,
    clientWidth: 120,
  }));
  const snap = snapshot(runNew(chipShapes));
  assert.deepEqual(snap.map((entry) => entry.clipped), chipShapes.map(() => true),
    `every chip shape is marked clipped: ${JSON.stringify(snap)}`);
  assert.deepEqual(snap.map((entry) => entry.title), chipShapes.map((shape) => shape.fullTitle),
    'and gets its full-title tooltip');

  // The class still gates on `clipped` AND a chip: a chipless clipped tab stays unmarked.
  const bare = runNew([{
    name: 'no chips',
    fullTitle: 'storm session 011 — a label far wider than the tab',
    text: 'storm session 011 — a label far wider than the tab',
    scrollWidth: 400,
    clientWidth: 120,
  }]);
  assert.equal(snapshot(bare)[0].clipped, false, 'a chipless clipped tab is not marked');
});

test('source guard: the phase-3 selector names .branch-badge, .machine-chip and .session-lifecycle-chip', () => {
  const phase3 = newSource.split('\n').find((line) => line.includes('const badged ='));
  assert.ok(phase3, 'the clip pass still has a phase-3 `badged` filter');
  assert.match(phase3, /querySelector\(/, `phase 3 still asks the tab for its chips: ${phase3.trim()}`);
  for (const cls of ['.branch-badge', '.machine-chip', '.session-lifecycle-chip']) {
    assert.ok(phase3.includes(cls),
      `the phase-3 selector must name ${cls} (narrowing it restores the crushed-title bug): ${phase3.trim()}`);
  }
});

// ── revert guards in the commit gate ──────────
// SOURCE-SHAPE guards for the sidebar row chip priority and the warm selection's
// tab-strip projection. The geometry itself is measured in a real browser by
// tests/rendering/scenarios/session-machine-chip.spec.js and session-tab-status.spec.js.
const fs = require('node:fs');
const APP_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');

// The declaration blocks whose selector LIST contains exactly `selector` (comments stripped first).
function declarationsForSelector(source, selector) {
  const css = String(source).replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = rule.exec(css)) !== null) {
    if (match[1].split(',').map((part) => part.trim()).includes(selector)) blocks.push(match[2]);
  }
  return blocks;
}

function assertRowChipPriorityCss(source) {
  const git = declarationsForSelector(source, '.session-item .worktree-attn-badge').join('\n');
  assert.match(git, /flex-shrink:\s*0\s*;/, 'the sidebar git chip (✎ files / ↑ commits) never shrinks');
  assert.match(git, /max-width:\s*112px\s*;/, 'the sidebar git chip is capped at 112px (48px clipped ↑landed)');
  const machine = declarationsForSelector(source, '.session-item .machine-chip').join('\n');
  assert.match(machine, /flex-shrink:\s*100\s*;/, 'the sidebar machine chip yields first');
  assert.doesNotMatch(machine, /min-width:/, 'no min-width floor on the machine chip');
  const mem = declarationsForSelector(source, '.session-item .session-mem-chip').join('\n');
  assert.match(mem, /flex-shrink:\s*100\s*;/, 'the sidebar memory chip yields with the machine chip');
  assert.doesNotMatch(String(source).replace(/\/\*[\s\S]*?\*\//g, ''), /:has\(\.machine-chip\)/,
    'the earlier `:has(.machine-chip)` scale-ups (the old priority) must not come back');
  assert.ok(!declarationsForSelector(source, '.tab.tab-title-clipped > .machine-chip').some((b) => /display:\s*none\b/.test(b)),
    'no rule may hide the machine chip on a clipped tab');
}

test('app.css keeps the row chip priority — git chip never shrinks, machine + memory chips yield first', () => {
  assertRowChipPriorityCss(APP_CSS);
});

test('meta: the guard rejects the pre-change rules (app.css:8899-8905) and a shrinkable git chip', () => {
  const preChange = '.session-item .machine-chip { flex-shrink: 1; max-width: 96px; }\n'
    + '.session-item:has(.machine-chip) .label, .session-item:has(.machine-chip) .worktree-attn-badge { flex-shrink: 5; }\n'
    + '.session-item:has(.machine-chip) .branch-badge { flex-shrink: 100; }';
  assert.throws(() => assertRowChipPriorityCss(preChange));
  const gitRule = '.session-item .worktree-attn-badge { flex-shrink: 0; max-width: 112px; }';
  assert.ok(APP_CSS.includes(gitRule), 'the git-chip rule is spelled as this meta-test expects');
  assert.throws(() => assertRowChipPriorityCss(APP_CSS.replace(gitRule, '.session-item .worktree-attn-badge { max-width: 112px; }')),
    /never shrinks/);
});

test('a warm selection projects the tab strip by id and asks it to scroll the tab into view', () => {
  const warm = extractFunctionSource(html, '_selectWarmSession', { kind: 'function' }).text;
  assert.match(warm, /_projectTabStripSelection\(id\)/, 'the warm path hands the strip to _projectTabStripSelection');
  assert.doesNotMatch(warm, /tabs\[idx\]/, 'the tabOrder-index toggle (off by one: Overview is a tab too) is gone');
  const project = extractFunctionSource(html, '_projectTabStripSelection', { kind: 'function' }).text;
  assert.match(project, /document\.querySelectorAll\('#tabbar \.tab'\)/, 'every strip tab, incl. legacy panel tabs without an id');
  assert.match(project, /dataset\.sessionId === id/, 'the tab that OWNS the id is marked');
  assert.match(project, /scheduleTabNavigationRefresh\(\)/, 'selection is a layout event: the strip scrolls the tab into view');
});
