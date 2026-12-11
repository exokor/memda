'use strict';
const S = require('../state');
const makeOpencode = require('../parts/01-make-opencode');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');


// @test-inputs: ../../../public/js/model-search.js ../../../public/js/model-picker.js ../../../public/js/memda-session.js ../../../public/js/session-model-picker-delegate-rows.js ../../../public/js/session-model-picker.js ../../../public/js/private-model-lifetime.js ../../../public/js/private-state-scope.js ../../../public/js/root-private-state-runtime.js ../../../public/js/core/session-commands.js ../../../public/js/core/session-selectors.js ../../../public/js/core/01-util.js ../../../public/js/app/models-tab.js ../../../public/index.html ../../../public/js/terminal/runtime-03.js ../../../public/m/model-sheet.js ../../../public/m/app.js ../../../public/m/index.html ../../../public/js/index/
// @test-inputs: ../../../public/css/memda-session.css ../../../public/m/app.css


{ const __split_t = require('node:test'); S.before = __split_t.before; S.after = __split_t.after; }

{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }
S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.codingSessionModelPresentation = require('../../../public/js/coding-session-model-presentation');
S.PrivateModelLifetime = require('../../../public/js/private-model-lifetime');

{ const __split_t = require('../../../lib/memda-session-model-catalog'); S.canonicalModelId = __split_t.canonicalModelId; S.canonicalProviderType = __split_t.canonicalProviderType; }

test('canonicalModelId normalizes compact Z.AI GLM decimal aliases', () => {
  assert.equal(S.canonicalProviderType('glm-5p2', 'zai'), 'zai');
  assert.equal(S.canonicalModelId('glm-5p2', 'zai'), 'glm-5.2');
  assert.equal(S.canonicalModelId('zai:glm-5p2', ''), 'glm-5.2');
  assert.equal(S.canonicalModelId('GLM 5p2', 'zai'), 'glm-5.2');
  assert.equal(S.canonicalModelId('@zhipu/glm-5p2', 'zhipu'), 'glm-5.2');
  assert.equal(S.canonicalModelId('@zhipu/glm-5p1', ''), 'glm-5.1');
});

// The CTM copy of the wire normaliser must stay equal to the Memda original.
S.ctmWire = require('../../../lib/memda-session-model-catalog');
S.memdaWire = require('@memda/agent/llm/model-catalog');
S.goldenRows = require('@memda/agent/data/model-identity.golden.json').records;

S.HAND_WIRE_FORMS = [
  ['@zhipu/glm-5.1', ''],
  ['GLM 5p2', 'zai'],
  ['glm-5p2', 'zai'],
  ['zai:glm-5p2', ''],
  ['claude-opus-4-7@default', ''],
  ['@anthropic/claude-opus-4-7@default', ''],
  ['claude-haiku-4-5@20251001', ''],
  ['us.anthropic.claude-3-5-haiku-20241022-v1:0', 'bedrock'],
  ['gpt-4o-mini-2024-07-18', 'openai'],
  ['~typesafe/jev-latest', 'openrouter'],
  ['', ''],
  [undefined, ''],
];

test('CTM wire normaliser equals the Memda original over the golden rows and hand list', () => {
  for (const fn of ['canonicalModelId', 'canonicalProviderType', 'stripSessionModelAlias']) {
    assert.equal(typeof S.ctmWire[fn], 'function');
    assert.equal(typeof S.memdaWire[fn], 'function');
  }
  const rows = S.goldenRows.map((r) => [r.model_id, r.provider_type]).concat(S.HAND_WIRE_FORMS);
  const diffs = makeOpencode.wireMismatches(S.ctmWire, S.memdaWire, rows);
  assert.deepEqual(diffs, [], `first ${diffs.length} differing ids:\n${JSON.stringify(diffs, null, 2)}`);
});

test('the wire parity comparison reports a mismatch against an altered CTM function', () => {
  const altered = {
    ...S.ctmWire,
    canonicalModelId: (id, p) => String(S.ctmWire.canonicalModelId(id, p)).toUpperCase(),
  };
  const diffs = makeOpencode.wireMismatches(altered, S.memdaWire, S.HAND_WIRE_FORMS);
  assert.ok(diffs.length > 0);
  assert.equal(diffs[0].fn, 'canonicalModelId');
});

// (desktop): the session picker lists tools_unverified models as selectable, finds a
// Fireworks-hosted route by its maker, and shows the hidden-count line.



{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }

S.DEEPSEEK_ROW = {
  model_id: 'deepseek-v4-pro',
  display_name: 'DeepSeek V4 Pro',
  provider_type: 'deepseek',
  selectable: true,
  routes: [
    { model_id: 'accounts/fireworks/models/deepseek-v4-pro', provider_name: 'Fireworks (Portkey)', connection_kind: 'portkey' },
  ],
  route_count: 1,
};

test('desktop: searching "deepseek" or "fireworks" finds the gateway-hosted model', () => {
  const [item] = makeOpencode.desktopPicker().normalizeMemdaModels([S.DEEPSEEK_ROW]);
  const hay = `${item.label} ${item.modelId} ${item.providerLabel} ${item.searchText}`.toLowerCase();
  assert.ok(hay.includes('deepseek'));
  assert.ok(hay.includes('fireworks (portkey)'));
});

test('desktop: a tools_unverified model is selectable and carries its label; other reasons stay blocked', () => {
  const picker = makeOpencode.desktopPicker();
  const rows = picker.normalizeMemdaModels([
    { ...S.DEEPSEEK_ROW, coding_capable: false, coding_reason: 'tools_unverified', selectable: true },
    { model_id: 'blocked-model', display_name: 'Blocked', provider_type: 'openai', coding_capable: false, coding_reason: 'permanently blocked', selectable: true },
  ]);
  assert.equal(rows.length, 2);
  const unverified = rows.find((r) => r.modelId === 'deepseek-v4-pro');
  const blocked = rows.find((r) => r.modelId === 'blocked-model');
  assert.equal(picker.modelBlocksSelection(unverified), false);
  assert.equal(picker.modelCodingTagText(unverified), 'tools unverified');
  assert.equal(picker.modelBlocksSelection(blocked), true);
  assert.equal(picker.modelCodingTagText(blocked), 'permanently blocked');
});

test('desktop: the count line reads from counts and drops the hidden part at zero', () => {
  const { modelCatalogCountLine } = makeOpencode.desktopPicker();
  assert.equal(modelCatalogCountLine({ models: 3, hidden_non_chat: 2 }, 9), '3 models · 2 non-chat hidden');
  assert.equal(modelCatalogCountLine({ models: 3, hidden_non_chat: 0 }, 9), '3 models');
});

// ===================================================================
// The shared
// CtmModelPicker component (public/js/model-picker.js) and the Memda picker that now
// runs on it. A small fake DOM stands in for the browser (the repo carries no jsdom);
// the component only needs elements, attributes, listeners and focus, so the shim covers
// exactly that. Timers are a manual queue so the 60 ms search debounce needs no real wait.
// ===================================================================
{ const __split_t = require('../../helpers/load-memda-session-dependencies'); S.loadMemdaSessionDependencies = __split_t.loadMemdaSessionDependencies; }

S.PUBLIC_JS = path.join(S.__dirname, '..', 'public', 'js');
S.SEARCH_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'model-search.js'), 'utf8'); S.PICKER_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'model-picker.js'), 'utf8');
S.MEMDA_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'memda-session.js'), 'utf8');

S.settle = () => new Promise((resolve) => setImmediate(resolve));

S.popoverOf = (env) => env.dom.doc.body.children.find((c) => c.classList.contains('ctm-model-picker'));
S.searchOf = (pop) => pop.byRole('combobox')[0];
S.activeOf = (pop) => pop.all().find((n) => n.id === S.searchOf(pop).getAttribute('aria-activedescendant'));

test('combobox/listbox/option ARIA: focus stays on the search input and groups are named', async () => {
  const env = makeOpencode.makeEnv();
  const { anchor } = makeOpencode.openSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  const list = pop.byRole('listbox')[0];
  assert.equal(env.dom.doc.activeElement, search);
  assert.equal(search.getAttribute('aria-expanded'), 'true');
  assert.equal(search.getAttribute('aria-controls'), list.id);
  assert.ok(list.id);
  const groups = pop.byRole('group');
  assert.equal(groups.length, 2);
  for (const g of groups) {
    const header = pop.all().find((n) => n.id === g.getAttribute('aria-labelledby'));
    assert.ok(header, 'group is named by its header');
    assert.match(header.textContent, /Alpha|Beta/);
  }
  const options = pop.byRole('option');
  assert.equal(options.length, 4);
  assert.deepEqual(options.map((o) => o.getAttribute('aria-selected')), ['true', 'false', 'false', 'false']);
  assert.equal(options[1].getAttribute('aria-disabled'), 'true');
  assert.equal(search.getAttribute('aria-activedescendant'), options[0].id);
  assert.match(pop.byClass('memda-model-source-note')[0].textContent, /3 models/);
  assert.equal(pop.byRole('tablist').length, 0, 'a single tab shows no tab strip');
  assert.notEqual(env.dom.doc.activeElement, anchor);
});

test('ArrowDown/ArrowUp/Home/End move aria-activedescendant, skip disabled rows and wrap', async () => {
  const env = makeOpencode.makeEnv();
  makeOpencode.openSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  const labels = () => S.activeOf(pop).textContent;
  assert.match(labels(), /Alpha one/);
  makeOpencode.key(env.dom, search, 'ArrowDown');
  assert.match(labels(), /Beta three/, 'the disabled row is skipped');
  makeOpencode.key(env.dom, search, 'ArrowDown');
  assert.match(labels(), /Beta four/);
  makeOpencode.key(env.dom, search, 'ArrowDown');
  assert.match(labels(), /Alpha one/, 'wraps to the top');
  makeOpencode.key(env.dom, search, 'ArrowUp');
  assert.match(labels(), /Beta four/, 'wraps to the bottom');
  makeOpencode.key(env.dom, search, 'Home');
  assert.match(labels(), /Alpha one/);
  makeOpencode.key(env.dom, search, 'End');
  assert.match(labels(), /Beta four/);
  assert.equal(env.dom.doc.activeElement, search, 'DOM focus never leaves the combobox');
  assert.match(pop.byClass('memda-model-config')[0].textContent, /detail:Beta four/, 'moving the active option updates the detail pane');
});

test('Enter applies the active row, closes, and returns focus to the anchor', async () => {
  const env = makeOpencode.makeEnv();
  const { anchor, applied, closes } = makeOpencode.openSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  makeOpencode.key(env.dom, search, 'ArrowDown');
  const ev = makeOpencode.key(env.dom, search, 'Enter');
  assert.equal(ev.defaultPrevented, true);
  await S.settle();
  assert.deepEqual(applied, [['c', 'session']]);
  assert.equal(S.popoverOf(env), undefined, 'picker is removed after a successful apply');
  assert.equal(env.dom.doc.activeElement, anchor);
  assert.deepEqual(closes, ['applied']);
  assert.equal(env.Picker.isOpen(), false);
});

test('Ctrl/Meta+Enter runs the session+default action only when the tab has one', async () => {
  const env = makeOpencode.makeEnv();
  const first = makeOpencode.openSample(env);
  await S.settle();
  makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Enter', { ctrlKey: true });
  await S.settle();
  assert.deepEqual(first.applied, [['a', 'session+default']]);

  const plain = makeOpencode.openSample(env, { tab: { actions: [{ id: 'session', label: 'Apply', primary: true }] } });
  await S.settle();
  makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Enter', { metaKey: true });
  await S.settle();
  assert.deepEqual(plain.applied, [], 'no session+default action, nothing runs');
  assert.ok(S.popoverOf(env), 'and the picker stays open');
});

test('Escape closes and returns focus to the anchor; so does Cancel and an outside mousedown', async () => {
  const env = makeOpencode.makeEnv();
  let s = makeOpencode.openSample(env);
  await S.settle();
  const esc = makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.dom.doc.activeElement, s.anchor);
  assert.deepEqual(s.closes, ['escape']);
  assert.equal(env.dom.docListeners.length, 0, 'document listeners are removed on close');

  s = makeOpencode.openSample(env);
  await S.settle();
  S.popoverOf(env).byClass('memda-model-cancel').find((b) => b.textContent === 'Cancel').listeners.find((l) => l.type === 'click').fn();
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.dom.doc.activeElement, s.anchor);

  s = makeOpencode.openSample(env);
  await S.settle();
  const elsewhere = env.dom.doc.createElement('div');
  env.dom.doc.body.appendChild(elsewhere);
  env.dom.dispatch(elsewhere, 'mousedown');
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.dom.doc.activeElement, s.anchor);
  assert.deepEqual(s.closes, ['outside']);
});

test('onApply failure keeps the picker open with an inline alert and no leftover pending state', async () => {
  const env = makeOpencode.makeEnv();
  const outcomes = [
    () => Promise.resolve({ ok: false, message: 'Server said no' }),
    () => Promise.reject(new Error('socket closed')),
    () => Promise.resolve({ ok: true }),
  ];
  let calls = 0;
  const { closes } = makeOpencode.openSample(env, { tab: { onApply: () => outcomes[calls++]() } });
  await S.settle();
  const pop = S.popoverOf(env);
  const alertBox = pop.byRole('alert')[0];
  assert.equal(alertBox.hidden, true);
  const applyBtn = () => pop.byClass('memda-model-apply')[0];
  applyBtn().listeners.find((l) => l.type === 'click').fn();
  assert.equal(applyBtn().disabled, true, 'buttons are disabled while the apply is pending');
  await S.settle();
  assert.equal(S.popoverOf(env), pop, 'still open');
  assert.equal(alertBox.hidden, false);
  assert.equal(alertBox.textContent, 'Server said no');
  assert.equal(applyBtn().disabled, false, 'buttons come back');
  assert.deepEqual(closes, []);

  applyBtn().listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.equal(alertBox.textContent, 'socket closed', 'a rejection is surfaced the same way');
  assert.equal(S.popoverOf(env), pop);

  applyBtn().listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.equal(S.popoverOf(env), undefined, 'a later success closes it');
  assert.deepEqual(closes, ['applied']);
});

test('search is debounced by 60 ms and filters on the row search text; browse-only groups hide while searching', async () => {
  const env = makeOpencode.makeEnv();
  const rows = makeOpencode.sampleRows();
  rows.groups.unshift({ id: 'top', label: 'Top', browseOnly: true, rows: [{ key: 'top', label: 'Top pick', badges: [], data: {} }] });
  rows.groups[2].rows[1].search = 'special-needle';
  makeOpencode.openSample(env, { tab: { loadRows: () => Promise.resolve(rows) } });
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  assert.equal(pop.byRole('option').length, 5);
  search.value = 'needle';
  env.dom.dispatch(search, 'input');
  assert.equal(pop.byRole('option').length, 5, 'not filtered before the debounce fires');
  assert.deepEqual(env.timers.delays(), [60]);
  search.value = 'special-needle';
  env.dom.dispatch(search, 'input');
  assert.equal(env.timers.pending(), 1, 'a second keystroke replaces the pending timer');
  env.timers.flush();
  const options = pop.byRole('option');
  assert.deepEqual(options.map((o) => o.textContent.replace(/\s+/g, ' ').trim()), ['Beta four']);
  assert.equal(pop.byRole('group').length, 1, 'browse-only group is hidden while searching');
  assert.equal(search.getAttribute('aria-activedescendant'), options[0].id);
  search.value = 'zzz';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  assert.match(pop.byClass('memda-model-list')[0].textContent, /No matches/);
  assert.equal(search.getAttribute('aria-activedescendant'), null);
});

test('mouse click makes a row the draft; Apply commits it', async () => {
  const env = makeOpencode.makeEnv();
  const { applied } = makeOpencode.openSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  pop.byRole('option')[3].listeners.find((l) => l.type === 'click').fn();
  assert.deepEqual(applied, [], 'clicking does not apply');
  assert.equal(pop.byRole('option')[3].getAttribute('aria-selected'), 'true');
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.deepEqual(applied, [['d', 'session']]);
});

test('desktop: badge.action renders a button.memda-model-tag[data-badge-action]; a badge without action stays a span', async () => {
  const env = makeOpencode.makeEnv();
  makeOpencode.openRouteSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const rowA = pop.byRole('option').find((o) => o.textContent.includes('Alpha one'));
  const actionBtn = rowA.byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(actionBtn, 'the actionable badge is a [data-badge-action="routes"] node');
  assert.equal(actionBtn.tagName, 'BUTTON');
  assert.ok(actionBtn.classList.contains('memda-model-tag'));
  assert.equal(actionBtn.getAttribute('data-badge-action'), 'routes');
  assert.equal(actionBtn.title, 'Choose a route');
  // A badge without an action stays a plain span (and keeps no data-badge-action).
  const rowB = pop.byRole('option').find((o) => o.textContent.includes('Alpha two'));
  const quiet = rowB.byClass('memda-model-tag').find((t) => t.textContent === 'quiet');
  assert.equal(quiet.tagName, 'SPAN');
  assert.equal(quiet.getAttribute('data-badge-action'), null);
  assert.equal(rowB.all().some((n) => n.getAttribute('data-badge-action')), false);
});

test('desktop: clicking the badge button selects the row once, calls onBadgeAction once, and Enter on it never applies', async () => {
  const env = makeOpencode.makeEnv();
  const s = makeOpencode.openRouteSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const rowA = () => pop.byRole('option').find((o) => o.textContent.includes('Alpha one'));
  const badgeBtn = () => rowA().byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  // A real dispatch walks the bubble path (badge -> row -> group -> body -> document):
  // the badge's stopPropagation must stop the walk BEFORE the row's own click handler,
  // so onSelect fires exactly once (twice if the stop were missing).
  env.dom.dispatch(badgeBtn(), 'click');
  assert.equal(rowA().getAttribute('aria-selected'), 'true', 'the row becomes the draft');
  assert.deepEqual(s.selected, ['a'], 'onSelect ran exactly once for the badge click');
  assert.equal(s.badgeCalls.length, 1, 'onBadgeAction ran exactly once');
  assert.equal(s.badgeCalls[0].rowKey, 'a');
  assert.equal(s.badgeCalls[0].action, 'routes');
  for (const fn of ['redetail', 'rerender', 'selectKey']) assert.equal(typeof s.badgeCalls[0].ctl[fn], 'function', `ctl.${fn}`);
  assert.deepEqual(s.applied, [], 'no apply ran');
  // Enter with focus on the badge button is the button's native click, not the
  // picker's "Enter applies the primary action" rule: onSearchKeydown is bound to the
  // search input only, onDocKey only intercepts Escape.
  makeOpencode.key(env.dom, badgeBtn(), 'Enter');
  assert.deepEqual(s.applied, [], 'Enter on the badge button runs no action');
  assert.equal(s.badgeCalls.length, 1);
  assert.equal(S.popoverOf(env), pop, 'the picker stays open');
});

test('desktop: a disabled row\'s badge never selects and never calls onBadgeAction', async () => {
  const env = makeOpencode.makeEnv();
  const s = makeOpencode.openRouteSample(env);
  await S.settle();
  // Beta three carries an actionable badge but is disabled: the badge click is a no-op.
  s.rows.groups[1].rows[0].badges.push({ text: '1 route', tone: 'route', action: 'routes' });
  s.rows.groups[1].rows[0].disabled = { reason: 'not coding capable' };
  s.bannerCalls[s.bannerCalls.length - 1].rerender();
  const pop = S.popoverOf(env);
  const rowC = pop.byRole('option').find((o) => o.textContent.includes('Beta three'));
  const disabledBadge = rowC.byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(disabledBadge, 'the disabled row renders its actionable badge as a button too');
  disabledBadge.listeners.find((l) => l.type === 'click').fn({ stopPropagation() {} });
  assert.deepEqual(s.selected, [], 'a disabled row\'s badge selects nothing');
  assert.equal(s.badgeCalls.length, 0, 'and calls no onBadgeAction');
  assert.equal(rowC.getAttribute('aria-selected'), 'false');
  assert.equal(rowC.getAttribute('aria-disabled'), 'true');
});

test('desktop: the banner mounts between search and panes, refreshes on rerender, and selectKey selects and scrolls', async () => {
  const env = makeOpencode.makeEnv();
  const scrolls = makeOpencode.trackScrolls(env);
  const s = makeOpencode.openRouteSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const banner = pop.byClass('memda-model-banner')[0];
  assert.ok(banner, 'the .memda-model-banner node exists');
  const kids = pop.children.map((c) => c.className);
  const comboboxIndex = kids.indexOf('memda-model-search');
  const bannerIndex = kids.indexOf('memda-model-banner');
  const panesIndex = kids.indexOf('memda-model-panes');
  assert.ok(comboboxIndex >= 0 && bannerIndex > comboboxIndex && panesIndex > bannerIndex,
    'the banner sits after the search input and before the panes');
  assert.equal(banner.hidden, false, 'a returned node is mounted, not hidden');
  assert.equal(banner.textContent, 'banner:pick a route');
  assert.ok(s.bannerCalls.length >= 1, 'banner(ctl) was called');
  assert.equal(typeof s.bannerCalls[0].selectKey, 'function', 'banner ctl has selectKey');
  // Returning null leaves the banner hidden and empty.
  const env2 = makeOpencode.makeEnv();
  const s2 = makeOpencode.openRouteSample(env2, { banner: () => null });
  await S.settle();
  const pop2 = S.popoverOf(env2);
  const banner2 = pop2.byClass('memda-model-banner')[0];
  assert.equal(banner2.hidden, true, 'a null banner is hidden');
  assert.equal(banner2.children.length, 0, 'and mounts nothing');
  // ctl.rerender() re-reads the banner slot.
  const before = s.bannerCalls.length;
  s.badgeCalls; // (no-op read)
  s.bannerCalls[0].rerender();
  assert.ok(s.bannerCalls.length > before, 'ctl.rerender() re-invokes tab.banner');
  assert.equal(pop.byClass('memda-model-banner')[0].textContent, 'banner:pick a route', 'the banner is re-mounted');
  // selectKey('<key of row 3>') selects that row on the desktop and scrolls its element.
  const options = () => pop.byRole('option');
  const rowC = options().find((o) => o.textContent.includes('Beta three'));
  assert.equal(rowC.getAttribute('aria-selected'), 'false');
  const cKey = s.rows.groups[1].rows[0].key; // 'c', the third row
  scrolls.length = 0;
  s.bannerCalls[s.bannerCalls.length - 1].selectKey(cKey);
  const nowC = options().find((o) => o.textContent.includes('Beta three'));
  assert.equal(nowC.getAttribute('aria-selected'), 'true', 'selectKey made row 3 the draft');
  assert.equal(options().filter((o) => o.getAttribute('aria-selected') === 'true').length, 1);
  assert.ok(scrolls.some((c) => c.el.textContent.includes('Beta three')), 'scrollIntoView ran on the row element');
  assert.ok(scrolls.length >= 1 && scrolls.every((c) => c.arg && c.arg.block === 'nearest'), 'every scroll is nearest-block');
  // A search filter that hides the row is cleared first.
  const search = S.searchOf(pop);
  search.value = 'alpha';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  assert.equal(pop.byRole('option').length, 2, 'the filter hides the Beta rows');
  s.bannerCalls[s.bannerCalls.length - 1].selectKey('d');
  assert.equal(search.value, '', 'the search filter was cleared to reveal the row');
  const nowD = pop.byRole('option').find((o) => o.textContent.includes('Beta four'));
  assert.equal(nowD.getAttribute('aria-selected'), 'true');
  // An unknown key is a no-op.
  const selectedBefore = pop.byRole('option').filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent);
  s.bannerCalls[s.bannerCalls.length - 1].selectKey('no-such-key');
  assert.deepEqual(pop.byRole('option').filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent), selectedBefore);
  assert.equal(pop.byRole('option').length, 4, 'and the list is unchanged');
});

test('desktop: row.ariaCurrent sets aria-current on that row only; aria-selected is untouched', async () => {
  const env = makeOpencode.makeEnv();
  makeOpencode.openRouteSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const options = pop.byRole('option');
  const currents = options.filter((o) => o.getAttribute('aria-current') === 'true');
  assert.equal(currents.length, 1, 'exactly one row is aria-current');
  assert.ok(currents[0].textContent.includes('Alpha one'), 'the tab marks Alpha one as in use');
  for (const o of options.filter((o) => o !== currents[0])) assert.equal(o.getAttribute('aria-current'), null);
  assert.deepEqual(options.map((o) => o.getAttribute('aria-selected')), ['true', 'false', 'false', 'false'], 'aria-selected is unaffected');
});

test('desktop: tone route renders the route class; the four CSS rules exist', async () => {
  const env = makeOpencode.makeEnv();
  makeOpencode.openRouteSample(env);
  await S.settle();
  const pop = S.popoverOf(env);
  const rowD = pop.byRole('option').find((o) => o.textContent.includes('Beta four'));
  const toneBadge = rowD.byClass('memda-model-tag').find((t) => t.textContent === 'x');
  assert.ok(toneBadge.classList.contains('route'), 'a {tone:"route"} badge carries the route class');
  assert.equal(toneBadge.tagName, 'SPAN', 'a tone-only badge stays a span');
  const routeActionBadge = pop.byRole('option').find((o) => o.textContent.includes('Alpha one'))
    .byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(routeActionBadge.classList.contains('route'), 'the actionable badge carries the route tone too');
  const css = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'css', 'memda-session.css'), 'utf8');
  for (const sel of ['.memda-model-tag.route', 'button.memda-model-tag', '.memda-model-banner', 'button.memda-model-tag:focus-visible',
    '.memda-model-tag.has-suffix', '.memda-model-tag-label', '.memda-model-tag-suffix']) {
    assert.ok(css.includes(sel), `${sel} exists in memda-session.css`);
  }
  const phoneCss = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'm', 'app.css'), 'utf8');
  for (const sel of ['.model-sheet-tag.compact', '.model-sheet-tag.route', 'button.model-sheet-tag', '.model-sheet-banner',
    '.model-sheet-tag.has-suffix', '.model-sheet-tag-label', '.model-sheet-tag-suffix']) {
    assert.ok(phoneCss.includes(sel), `${sel} exists in m/app.css`);
  }
  assert.ok(phoneCss.includes('.memda-model-banner') === false, 'the phone does not import the desktop banner class');
  // The count box never shrinks and the label is the only part that ellipsizes — both surfaces.
  const ruleBody = (text, sel) => {
    const at = text.indexOf(sel);
    assert.ok(at >= 0, `${sel} exists`);
    return text.slice(at, text.indexOf('}', at) + 1);
  };
  for (const [text, suffixSel, labelSel] of [
    [css, '.memda-model-tag-suffix', '.memda-model-tag-label'],
    [phoneCss, '.model-sheet-tag-suffix', '.model-sheet-tag-label'],
  ]) {
    assert.ok(ruleBody(text, suffixSel).includes('flex: 0 0 auto'), `${suffixSel} is flex:0 0 auto (never shrinks)`);
    assert.ok(ruleBody(text, labelSel).includes('text-overflow: ellipsis'), `${labelSel} is the one that ellipsizes`);
  }
});

// A badge with a suffix is drawn as two boxes — a label (the only part that may be
// ellipsized) and a non-shrinking suffix — and its accessible name comes from badge.ariaLabel.
// A badge with an empty/absent suffix is byte-identical to the single-text badge of today.
test('desktop: a badge with a suffix renders label + suffix children, has-suffix and aria-label', async () => {
  const env = makeOpencode.makeEnv();
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  const rows = {
    footer: '1 model',
    groups: [{ id: 'g1', label: 'Alpha', rows: [{
      key: 'a', label: 'Alpha one', data: { n: 1 }, badges: [
        { text: 'Portkey · team-modal', suffix: '▾ 2', ariaLabel: 'Portkey · team-modal — 2 routes', tone: 'route', action: 'routes', title: 'portkey-team-modal' },
        { text: 'plain', suffix: '', ariaLabel: '', tone: 'maker' },
      ],
    }] }],
  };
  const tab = {
    id: 'one', label: 'One',
    loadRows: () => Promise.resolve(rows),
    detail: () => env.dom.doc.createElement('div'),
    actions: [{ id: 'session', label: 'Apply', primary: true }],
    onApply: () => Promise.resolve({ ok: true }),
    onBadgeAction: () => {},
  };
  env.Picker.open({ anchor, title: 'Pick a model', tabs: [tab], initialTab: 'one' });
  await S.settle();
  const rowA = S.popoverOf(env).byRole('option').find((o) => o.textContent.includes('Alpha one'));
  const chip = rowA.byClass('memda-model-tag').find((t) => t.getAttribute('data-badge-action') === 'routes');
  assert.ok(chip, 'the suffix badge is still the actionable button');
  assert.equal(chip.tagName, 'BUTTON');
  assert.equal(chip.className, 'memda-model-tag route has-suffix');
  assert.equal(chip.children.length, 2, 'exactly two children: the label box and the suffix box');
  assert.equal(chip.children[0].className, 'memda-model-tag-label');
  assert.equal(chip.children[0].textContent, 'Portkey · team-modal', 'the label box holds badge.text');
  assert.equal(chip.children[1].className, 'memda-model-tag-suffix');
  assert.equal(chip.children[1].textContent, '▾ 2', 'the suffix box holds badge.suffix');
  assert.equal(chip.getAttribute('aria-label'), 'Portkey · team-modal — 2 routes');
  assert.equal(chip.title, 'portkey-team-modal', 'title handling is unchanged');
  // An empty suffix (and empty ariaLabel) keeps today's single-text span: no has-suffix, no children, no aria-label.
  const plain = rowA.byClass('memda-model-tag').find((t) => t.textContent === 'plain');
  assert.equal(plain.tagName, 'SPAN');
  assert.equal(plain.className, 'memda-model-tag');
  assert.equal(plain.children.length, 0, 'one text, no child boxes');
  assert.equal(plain.getAttribute('aria-label'), null);
  assert.equal(plain.getAttribute('data-badge-action'), null);
});

test('tabs: tablist semantics, ArrowRight switches and lazily loads the second tab', async () => {
  const env = makeOpencode.makeEnv();
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  let secondLoads = 0;
  const applied = [];
  const mk = (id, label, rowsFn, extra = {}) => Object.assign({
    id, label, loadRows: rowsFn, detail: () => env.dom.doc.createElement('div'),
    actions: [{ id: 'session', label: 'Apply', primary: true }],
    onApply: (row) => { applied.push([id, row && row.key]); return Promise.resolve({ ok: true }); },
  }, extra);
  env.Picker.open({
    anchor, title: 'Models', initialTab: 'lead',
    tabs: [
      mk('lead', 'Lead · Opus', () => Promise.resolve(makeOpencode.sampleRows())),
      mk('delegate', 'Delegate · Sonnet', () => { secondLoads += 1; return Promise.resolve({ footer: 'delegate footer', groups: [{ id: 'd', label: 'Native', rows: [{ key: 'n1', label: 'Sonnet 5', badges: [], data: {}, current: true }] }] }); }),
    ],
  });
  await S.settle();
  const pop = S.popoverOf(env);
  const tablist = pop.byRole('tablist')[0];
  assert.ok(tablist);
  const tabs = pop.byRole('tab');
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['true', 'false']);
  assert.deepEqual(tabs.map((t) => t.tabIndex), [0, -1]);
  assert.equal(secondLoads, 0, 'the inactive tab is not loaded until selected');
  makeOpencode.key(env.dom, tablist, 'ArrowRight');
  await S.settle();
  const after = pop.byRole('tab');
  assert.deepEqual(after.map((t) => t.getAttribute('aria-selected')), ['false', 'true']);
  assert.equal(secondLoads, 1);
  assert.equal(env.dom.doc.activeElement, after[1], 'focus follows the selected tab on the tab strip');
  assert.match(pop.byClass('memda-model-source-note')[0].textContent, /delegate footer/);
  assert.equal(pop.byRole('option').length, 1);
  makeOpencode.key(env.dom, tablist, 'ArrowRight');
  assert.equal(pop.byRole('tab')[0].getAttribute('aria-selected'), 'true', 'wraps around');
  makeOpencode.key(env.dom, tablist, 'ArrowLeft');
  await S.settle();
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.deepEqual(applied, [['delegate', 'n1']], 'Apply runs the active tab\'s onApply with its own selection');
});

test('a failed load shows the error with Retry that refreshes and reloads', async () => {
  const env = makeOpencode.makeEnv();
  let loads = 0;
  let refreshes = 0;
  makeOpencode.openSample(env, { tab: {
    loadRows: () => { loads += 1; return Promise.resolve(loads === 1 ? { groups: [], footer: 'down', error: { title: 'Could not load model catalog', detail: 'HTTP 500' } } : makeOpencode.sampleRows()); },
    refresh: () => { refreshes += 1; },
  } });
  await S.settle();
  const pop = S.popoverOf(env);
  assert.match(pop.byClass('memda-model-list')[0].textContent, /Could not load model catalog.*HTTP 500/);
  pop.byClass('memda-model-list')[0].all().find((n) => n.textContent === 'Retry').listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.equal(refreshes, 1);
  assert.equal(pop.byRole('option').length, 4);
});

S.KIMI_CONTROL = {
  mode: 'binary', default_value: null, default_label: 'Model default', native_default: 'on',
  coding_default_value: 'on', coding_default_label: 'Coding default (On)', override_supported: true,
  values: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }],
};

S.rowText = (n) => n.textContent.replace(/\s+/g, ' ').trim();

test('Memda picker: same sections, rows and badges, now on the component', async () => {
  const env = makeOpencode.makeMemdaEnv();
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  const pop = S.popoverOf(env);
  assert.ok(pop.classList.contains('memda-model-popover'), 'keeps the legacy class names render specs select on');
  assert.equal(pop.byRole('tablist').length, 0);
  const titles = pop.byClass('memda-model-section-title').map((n) => n.textContent);
  // Claude and Kimi models are all recommended, so their maker groups are empty while browsing.
  assert.deepEqual(titles, ['Auto routing', 'Recommended', 'Z.ai']);
  const autoRows = pop.byClass('memda-smart-routing-row');
  assert.equal(autoRows.length, 4);
  assert.match(S.rowText(autoRows[0]), /Models in this session.*Auto.*Current/);
  assert.match(S.rowText(autoRows[1]), /Agents in this session.*Auto.*Soon/);
  assert.match(S.rowText(autoRows[2]), /Models plus agents.*Soon/);
  assert.match(S.rowText(autoRows[3]), /Manager of active sessions.*Manager/);
  const options = pop.byRole('option');
  const sonnetRows = options.filter((o) => /Claude Sonnet 4\.6/.test(o.textContent));
  assert.equal(sonnetRows.length, 1, 'a recommended model is not repeated under its maker while browsing');
  assert.match(S.rowText(sonnetRows[0]), /Claude.*Coding.*Portkey.*3 routes.*Live/);
  assert.equal(pop.byClass('memda-model-source-note')[0].textContent, '4 models · 6 configured routes · 1 live');
  assert.ok(pop.byClass('memda-model-legacy-toggle').some((b) => b.textContent === 'Refresh'));
  // A model the catalog marks not coding-capable is rendered but disabled, with its reason.
  const blocked = options.find((o) => /GLM Blocked/.test(o.textContent));
  assert.equal(blocked.getAttribute('aria-disabled'), 'true');
  assert.equal(blocked.title, 'blocked_for_coding');
  assert.ok(blocked.classList.contains('blocked'));
  assert.match(S.rowText(blocked), /Z\.ai.*blocked_for_coding/);
});

test('Memda picker: searching lists every match (including recommended ones) and hides Auto routing', async () => {
  const env = makeOpencode.makeMemdaEnv();
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  search.value = 'claude';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  assert.deepEqual(pop.byClass('memda-model-section-title').map((n) => n.textContent), ['Claude']);
  assert.equal(pop.byRole('option').length, 2, 'Sonnet (also recommended) and Haiku');
  assert.equal(pop.byClass('memda-smart-routing-row').length, 0);
  search.value = 'nope-nothing';
  env.dom.dispatch(search, 'input');
  env.timers.flush();
  assert.match(pop.byClass('memda-model-list')[0].textContent, /No matching models/);
});

test('Apply sends the same model-change payload for a model pick and for an auto pick', async () => {
  const env = makeOpencode.makeMemdaEnv();
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  let pop = S.popoverOf(env);
  // Model pick: Kimi, effort chip "On" -> payload with the effort and pinned model.
  pop.byRole('option').find((o) => /Kimi K2\.6/.test(o.textContent)).listeners.find((l) => l.type === 'click').fn();
  assert.match(pop.byClass('memda-model-config-title')[0].textContent, /Kimi K2\.6/);
  const chips = pop.byClass('memda-model-effort-choice');
  assert.deepEqual(chips.map((c) => c.textContent), ['Off', 'On · coding default']);
  assert.ok(chips[1].classList.contains('selected'));
  chips[0].listeners.find((l) => l.type === 'click').fn();
  assert.ok(pop.byClass('memda-model-effort-choice')[0].classList.contains('selected'));
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.equal(S.popoverOf(env), pop, 'Apply waits for the server verdict');
  assert.ok(!env.sessions.get('s1').memdaState.selectedModel, 'and changes nothing locally before it');
  const requestId = env.sent[0].client_request_id;
  assert.match(requestId, /^mc-/);
  env.reply(true);
  await S.settle();
  assert.equal(S.popoverOf(env), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(env.sent)), [{
    type: 'model-change', client_request_id: requestId, id: 's1', agent_type: 'memda', model_id: 'kimi-k2.6', model_provider: 'moonshot',
    model_registry_id: '', model_provider_id: '', model_route_mode: 'policy', scope: 'session', pinned: true,
    reasoning_effort: 'off',
  }]);
  const ws = env.sessions.get('s1').memdaState;
  assert.equal(ws.selectedModel, 'kimi-k2.6');
  assert.equal(ws.selectedReasoningEffort, 'off');

  // Auto pick: Manager of active sessions, target Codex.
  env.sent.length = 0;
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  pop = S.popoverOf(env);
  pop.byClass('memda-smart-routing-row').find((r) => /Manager of active sessions/.test(r.textContent)).listeners.find((l) => l.type === 'click').fn();
  const filterButtons = pop.byClass('memda-smart-routing-agent-btn');
  assert.deepEqual(filterButtons.map((b) => b.textContent), ['Any', 'Codex', 'Claude', 'Memda']);
  filterButtons[1].onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(pop.byClass('memda-smart-routing-agent-btn').find((b) => b.classList.contains('selected')).textContent, 'Codex');
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  const autoRequestId = env.sent[0].client_request_id;
  assert.notEqual(autoRequestId, requestId, 'every Apply gets a fresh request id');
  env.reply(true);
  await S.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(env.sent)), [{
    type: 'model-change', client_request_id: autoRequestId, id: 's1', agent_type: 'memda', model_id: '', model_provider: '', model_registry_id: '',
    model_provider_id: '', model_route_mode: 'auto', scope: 'session', pinned: false, reasoning_effort: null,
    smartRouting: { enabled: true, mode: 'manager', routeMode: 'manager', agentType: 'codex', source: 'model-picker' },
  }]);
  const after = env.sessions.get('s1');
  assert.equal(after.memdaState.selectedModel, '');
  assert.equal(after.memdaState.smartRoutingMode, 'manager');
  assert.equal(after.meta.smart_routing_agent_filter, 'codex');
});

test('Memda picker: ArrowDown + Enter applies the active row (keyboard path sends the same payload)', async () => {
  const env = makeOpencode.makeMemdaEnv({ model_id: 'claude-sonnet-4-6', model_provider: 'anthropic' });
  env.sessions.get('s1').meta.model_id = 'claude-sonnet-4-6';
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  const pop = S.popoverOf(env);
  const search = S.searchOf(pop);
  makeOpencode.key(env.dom, search, 'Home');
  assert.match(S.activeOf(pop).textContent, /Models in this session/);
  makeOpencode.key(env.dom, search, 'ArrowDown');
  assert.match(S.activeOf(pop).textContent, /Agents in this session/);
  makeOpencode.key(env.dom, search, 'Enter');
  await S.settle();
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].smartRouting.mode, 'agents');
  env.reply(true);
  await S.settle();
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.dom.doc.activeElement, env.anchor);
});

test('a failed send (socket closed) leaves ws/meta untouched and the picker open with an inline error', async () => {
  const env = makeOpencode.makeMemdaEnv();
  env.socket.readyState = 3;
  const pop = await makeOpencode.applyKimi(env);
  assert.equal(S.popoverOf(env), pop, 'picker stays open');
  assert.match(pop.byRole('alert')[0].textContent, /not connected/i);
  assert.equal(pop.byRole('alert')[0].hidden, false);
  makeOpencode.assertNothingApplied(env);
  assert.equal(env.sent.length, 0);
});

test('a server refusal (model-change-result ok:false) keeps the picker open with the server message and nothing applied', async () => {
  const env = makeOpencode.makeMemdaEnv();
  const pop = await makeOpencode.applyKimi(env);
  assert.equal(pop.byClass('memda-model-apply')[0].disabled, true, 'buttons are disabled while waiting');
  env.reply(false, 'Could not save: disk full');
  await S.settle();
  assert.equal(S.popoverOf(env), pop);
  assert.equal(pop.byRole('alert')[0].textContent, 'Could not save: disk full');
  assert.equal(pop.byClass('memda-model-apply')[0].disabled, false);
  makeOpencode.assertNothingApplied(env);
  // The user can retry: a second Apply is a new request that the server accepts.
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  assert.equal(env.sent.length, 2);
  assert.notEqual(env.sent[1].client_request_id, env.sent[0].client_request_id);
  env.reply(true);
  await S.settle();
  assert.equal(S.popoverOf(env), undefined);
  assert.equal(env.sessions.get('s1').memdaState.selectedModel, 'kimi-k2.6');
});

test('no verdict within 10 s reports "did not confirm" and applies nothing; a late or foreign verdict is ignored', async () => {
  const env = makeOpencode.makeMemdaEnv();
  const pop = await makeOpencode.applyKimi(env);
  const frame = env.sent[0];
  env.Memda.handleModelChangeResult({ type: 'model-change-result', id: 's1', client_request_id: 'someone-else', ok: true });
  await S.settle();
  assert.equal(S.popoverOf(env), pop, 'a verdict for another request does nothing');
  env.timers.flush();
  await S.settle();
  assert.equal(pop.byRole('alert')[0].textContent, 'Memda did not confirm the change. Try again.');
  makeOpencode.assertNothingApplied(env);
  env.Memda.handleModelChangeResult({ type: 'model-change-result', id: 's1', client_request_id: frame.client_request_id, ok: true });
  await S.settle();
  makeOpencode.assertNothingApplied(env);
  assert.equal(S.popoverOf(env), pop, 'a late verdict cannot apply a change the user was told failed');
});

test('Memda picker: a new open replaces the previous popover and the composer sees it as Escape-dismissible', async () => {
  const env = makeOpencode.makeMemdaEnv();
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  assert.equal(env.Picker.isOpen(), true);
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  assert.equal(env.dom.doc.body.children.filter((c) => c.classList.contains('ctm-model-picker')).length, 1);
  makeOpencode.key(env.dom, S.searchOf(S.popoverOf(env)), 'Escape');
  assert.equal(env.Picker.isOpen(), false);
});

// ===================================================================
// (lead-and-delegate-model-picker-ux):
// the Claude / Codex session chip (createSessionModelControl) and its two picker tabs
// (public/js/session-model-picker.js). Same fake DOM as above; the page globals the module reads
// (state, fetch, toast, ...) are sandbox fakes, while createSessionModelControl, the Memda/shell
// exclusion (_sessionSupportsModelPicker) and the worker-servability rule are the REAL source text.
// ===================================================================
S.DELEGATE_ROWS_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'session-model-picker-delegate-rows.js'), 'utf8');
S.SESSION_PICKER_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'session-model-picker.js'), 'utf8');
S.PRIVATE_MODEL_LIFETIME_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'private-model-lifetime.js'), 'utf8');
S.SESSION_COMMANDS_SOURCE = fs.readFileSync(path.join(S.PUBLIC_JS, 'core', 'session-commands.js'), 'utf8');
S.INDEX_HTML_SOURCE = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
S.MODELS_TAB_CAPTURE_PROMISE = require('../../../bin/frontend-source').captureFrontendProgram(path.join(S.PUBLIC_JS, 'app', 'models-tab.js'));
S.sessionPickerApi = require('../../../public/js/session-model-picker');
{ const __split_t = require('../../../lib/lead-model-options'); S.createLeadModelOptions = __split_t.createLeadModelOptions; }
S.sharedModelRootAccess = null;
S.sharedModelRootRuntime = null;

S.CLAUDE_OPTIONS = {
  ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
  // The CLI's own default and the session's stored gateway route (both server fields).
  cli_default: { value: 'opus', source: 'claude-settings' },
  lead_route: null,
  // The settled conditional-Apply preconditions the server publishes WITH the rows. A Lead
  // Apply may only carry the snapshot THIS view read: these are the server's own facts (the session
  // slot and agent of this fixture), never a tuple synthesized from local model_id / model_state /
  // a generic terminal counter.
  expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'thread-a', processGeneration: 0 },
  intent_revision: 0,
  intent: null,
  action_state: 'ready',
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
    { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
  ],
};
S.CODEX_OPTIONS = {
  ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 5,
  cli_default: { value: 'gpt-5.6-terra', source: 'codex-config' },
  lead_route: null,
  // This fixture's own session/agent tuple — a distinct session gets its own explicit tuple.
  expected_owner: { ctmSessionId: 'c1', agentType: 'codex', providerSessionId: 'codex-thread-a', processGeneration: 0 },
  intent_revision: 0,
  intent: null,
  action_state: 'ready',
  rows: [
    { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', sublabel: 'fast', is_default: true },
    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', kind: 'model', sublabel: 'deep' },
  ],
};
S.VENDOR_PREFS = {
  effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
  ladder: [
    { rung: 'session', value: null },
    { rung: 'default', value: null },
    { rung: 'vendor', value: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '' } },
  ],
};
S.GLM_ROUTED = { lane: 'routed', model: 'glm-5-3', route_id: 'p-portkey', identity_id: 'id-glm', display: 'GLM 5.3' };
S.SESSION_GLM_PREFS = {
  effective: { ...S.GLM_ROUTED, source: 'session' },
  ladder: [
    { rung: 'session', value: { ...S.GLM_ROUTED } },
    { rung: 'default', value: { lane: 'native', model: 'haiku', route_id: '', identity_id: '', display: '' } },
    { rung: 'vendor', value: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '' } },
  ],
};
S.WORKER_CATALOG = {
  providers: [
    { id: 'p-portkey', routable: true, upstream_apis: ['anthropic-messages', 'openai-chat'] },
    { id: 'p-oai', routable: true, upstream_apis: ['openai-responses'] },
    { id: 'p-dead', routable: false, unroutable_reason: 'native_wire_only', upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    { catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai', identity_id: 'id-glm', route_count: 10, route_provider_id: 'p-portkey', route_connection_kind: 'portkey', routes: [{ provider_id: 'p-portkey', model_id: 'glm-5-3', connection_kind: 'portkey' }] },
    { catalog_id: 'moonshot|kimi-k2', model_id: 'kimi-k2', display_name: 'Kimi K2', provider_type: 'moonshot', provider_name: 'Kimi', route_count: 1, routes: [{ provider_id: 'p-portkey', model_id: 'kimi-k2', connection_kind: 'portkey' }] },
    { catalog_id: 'openai|gpt-5.6-terra', model_id: 'gpt-5.6-terra', display_name: 'GPT-5.6 Terra', provider_type: 'openai', provider_name: 'OpenAI', route_count: 1, routes: [{ provider_id: 'p-oai', model_id: 'gpt-5.6-terra', connection_kind: 'direct' }] },
    { catalog_id: 'anthropic|claude-x', model_id: 'claude-x', display_name: 'Claude X', provider_type: 'anthropic', provider_name: 'Claude', route_count: 1, routes: [{ provider_id: 'p-dead', model_id: 'claude-x' }] },
    { catalog_id: 'zai|no-code', model_id: 'no-code', display_name: 'No code', provider_type: 'zai', provider_name: 'Z.ai', coding_capable: false, coding_reason: 'no_tools', routes: [{ provider_id: 'p-portkey', model_id: 'no-code' }] },
  ],
};
S.before(async () => {
  const capture = await S.MODELS_TAB_CAPTURE_PROMISE;
  const sb = { localStorage: { getItem: () => null } };
  require('../../../bin/frontend-source').runFrontendProgram(capture, sb);
  S.servableAgentsFn = sb._delegatedWorkerServableAgents;
});
// The incident fixture — one identity, two routes (a Portkey alias with a key
// and a direct default without one), so the route chip opens the pane and a pick changes route_id.
S.ROUTE_CATALOG = {
  providers: [
    { id: 'portkey-team-modal', routable: true, upstream_apis: ['anthropic-messages'] },
    { id: 'zai-default', routable: true, upstream_apis: ['anthropic-messages'] },
  ],
  items: [
    { catalog_id: 'zai|glm-5-3-inc', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_type: 'zai', provider_name: 'Z.ai', identity_id: 'zai/glm-5.3', route_count: 2, routes: [
      { provider_id: 'portkey-team-modal', model_id: 'glm-5-3', connection_kind: 'portkey', has_key: true },
      { provider_id: 'zai-default', model_id: 'glm-5-3', connection_kind: 'direct', has_key: false },
    ] },
    { catalog_id: 'zai|glm-5-1-fp8', model_id: 'glm-5-1-fp8', display_name: 'GLM 5.1 FP8', provider_type: 'zai', provider_name: 'Z.ai', identity_id: 'zai/glm-5.1-fp8', route_count: 1, routes: [{ provider_id: 'zai-default', model_id: 'glm-5-1-fp8', connection_kind: 'direct' }] },
  ],
};
