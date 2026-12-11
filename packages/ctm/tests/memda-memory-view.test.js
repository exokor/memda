'use strict';

// public/js/memda/views/memory.js
// — the native Memory view — driven through the real DOM shim and a fake ctx.api
// that records every call. No fetch, no globals: the view takes its transport from
// ctx and its DOM from createElement/textContent.
//
// Cases: the four-tab strip and its shell/local switching; the Knowledge facts and
// their verdicts (PUT /knowledge/:id); the Entities chips + depth-2 graph; the
// Timeline newest-first read with its Upcoming group and `before_ms` "Load older"
// cursor; the Conflicts old-vs-new rows, page select-all and the three bulk
// verdicts, including the "Resolved N, skipped M." receipt surviving the reload;
// hostile server strings staying inert text; the ctx.isCurrent()/
// unmount() stale-write guard; and the absence of every deleted legacy surface.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaMemoryView = require('../public/js/memda/views/memory.js');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fakeApi(handler) {
  const calls = [];
  const answer = (method, apiPath, body, opts) => {
    calls.push({ method, path: apiPath, body, opts });
    // A handler that throws is how a failing route is faked: the view must see a
    // rejected promise (the transport never throws synchronously).
    try { return Promise.resolve(handler ? handler(method, apiPath, body) : {}); } catch (error) { return Promise.reject(error); }
  };
  return {
    calls,
    get(apiPath, opts) { return answer('GET', apiPath, undefined, opts); },
    post(apiPath, body, opts) { return answer('POST', apiPath, body, opts); },
    put(apiPath, body, opts) { return answer('PUT', apiPath, body, opts); },
    patch(apiPath, body, opts) { return answer('PATCH', apiPath, body, opts); },
    del(apiPath, opts) { return answer('DELETE', apiPath, undefined, opts); },
  };
}

function makeCtx(api, params) {
  let current = true;
  const navigations = [];
  return {
    api,
    signal: undefined,
    surface: 'desktop',
    params: params || {},
    navigations,
    isCurrent() { return current; },
    navigate(id, options) { navigations.push({ id, options }); },
    refreshBadges() {},
    _setCurrent(value) { current = value; },
  };
}

function mount(api, params) {
  const ctx = makeCtx(api, params);
  const container = document.createElement('div');
  const handle = MemdaMemoryView.mount(container, ctx);
  return { container, ctx, handle };
}

// The shim's selector engine understands `.class` only, so anything that needs a
// tag name reads it off `children` (the shim stores tagName lower-cased).
function buttonsOf(node) {
  return (node.children || []).filter((child) => child.tagName === 'button');
}

function firstText(node) { return (node.children || [])[0].textContent; }

function tagChildren(node, tag) {
  return (node.children || []).filter((child) => child.tagName === tag);
}

function tabButtons(container) { return container.querySelectorAll('.md-memory-tab'); }

function panels(container) { return container.querySelectorAll('.md-memory-panel'); }

function conflictRows(container) { return container.querySelectorAll('.md-memory-conflict'); }

function descendants(node, out) {
  const list = out || [];
  for (const child of node.children || []) { list.push(child); descendants(child, list); }
  return list;
}

function knowledgeRow(overrides) {
  return Object.assign({
    id: 11,
    subject: 'Memda',
    predicate: 'prefers',
    object: 'dark mode',
    category: 'preference',
    status: 'active',
    confidence: 0.8,
    extraction_method: 'llm',
    times_confirmed: 3,
    first_seen: new Date(Date.now() - 5 * DAY).toISOString(),
    last_confirmed: new Date(Date.now() - 2 * DAY).toISOString(),
    evidence: [],
    source_memory_ids: '[]',
  }, overrides || {});
}

function memoryRow(overrides) {
  return Object.assign({
    id: 501,
    source: 'ctm',
    content: 'Shipped the memory surface',
    occurred_at_ms: Date.now() - 2 * DAY,
    timestamp: new Date(Date.now() - 2 * DAY).toISOString(),
  }, overrides || {});
}

function conflictRow(overrides) {
  return Object.assign({
    id: 900,
    question: 'Which editor does the owner use?',
    created_at: new Date(Date.now() - 3 * DAY).toISOString(),
    old: { id: 1, subject: 'owner', predicate: 'uses', object: 'vim', confidence: 0.6, status: 'active', created_at: new Date(Date.now() - 9 * DAY).toISOString() },
    new: { id: 2, subject: 'owner', predicate: 'uses', object: 'emacs', confidence: 0.9, status: 'active', created_at: new Date(Date.now() - 3 * DAY).toISOString() },
  }, overrides || {});
}

// ── the tab strip ────────────────────────────────────────────────────────────

test('Memory is a single screen with the four redesign tabs, in order', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [] };
    if (apiPath === '/status') return { stats: {} };
    return {};
  });
  const { container, ctx } = mount(api, { tab: 'knowledge' });
  await flush();

  assert.equal(MemdaMemoryView.id, 'memory');
  assert.equal(MemdaMemoryView.title, 'Memory');
  assert.deepEqual(MemdaMemoryView.tabs, ['knowledge', 'entities', 'timeline', 'conflicts']);
  assert.deepEqual(tabButtons(container).map((b) => b.textContent), ['Knowledge', 'Entities', 'Timeline', 'Conflicts']);
  // Only the opened tab may fetch: the other three read different tables.
  assert.deepEqual(api.calls.map((c) => c.path.split('?')[0]), ['/knowledge', '/status']);
  assert.equal(ctx.navigations.length, 0, 'mounting is not a navigation');
});

test('a tab click is shell navigation, so the shell can restore the tab', async () => {
  const api = fakeApi(() => ({}));
  const { container, ctx } = mount(api, { tab: 'knowledge' });
  await flush();

  tabButtons(container)[3].onclick();
  assert.deepEqual(ctx.navigations, [{ id: 'memory', options: { tab: 'conflicts' } }],
    'the shell owns the tab and the params');
  assert.deepEqual(tabButtons(container).map((b) => b.classList.contains('active')), [true, false, false, false],
    'a bare onclick does not swap panels — the shell re-mounts the tab it was told about');
});

test('with no shell navigator the view switches and loads locally', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [] };
    if (apiPath === '/status') return { stats: {} };
    if (apiPath.indexOf('/memory/conflicts') === 0) return { rows: [conflictRow()], total: 1 };
    return {};
  });
  const ctx = makeCtx(api, { tab: 'knowledge' });
  delete ctx.navigate;
  const container = document.createElement('div');
  MemdaMemoryView.mount(container, ctx);
  await flush();

  assert.equal(panels(container)[0].hidden, false, 'knowledge starts visible');
  assert.equal(panels(container)[3].hidden, true);

  tabButtons(container)[3].onclick();
  await flush();

  assert.equal(panels(container)[3].hidden, false, 'conflicts is now visible');
  assert.equal(panels(container)[0].hidden, true, 'knowledge is hidden');
  assert.equal(conflictRows(container).length, 1);
});

test('an unknown or absent tab falls back to Knowledge rather than an empty page', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [] };
    return {};
  });
  const { container, handle } = mount(api, { tab: 'not-a-tab' });
  await flush();
  assert.equal(handle.activeTab(), 'knowledge');
  assert.equal(panels(container)[0].hidden, false);
});

// ── Knowledge ────────────────────────────────────────────────────────────────

test('Knowledge renders the facts grouped by subject with their evidence', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) {
      return { data: [
        knowledgeRow({ id: 1, subject: 'Memda', predicate: 'runs on', object: 'the Box A box' }),
        knowledgeRow({
          id: 2,
          subject: 'owner',
          predicate: 'prefers',
          object: 'dark mode',
          evidence: [
            { source_channel: 'ctm', timestamp: new Date(Date.now() - MINUTE).toISOString(), snippet: 'asked for dark mode' },
            { source_channel: 'imessage', timestamp: new Date(Date.now() - 2 * DAY).toISOString(), snippet: 'again at night' },
          ],
        }),
      ] };
    }
    if (apiPath === '/status') return { stats: { knowledge_count: 42, memory_count: 7, pending_question_count: 3 } };
    return {};
  });
  const { container } = mount(api, { tab: 'knowledge' });
  await flush();

  const groups = container.querySelectorAll('.md-memory-group');
  assert.equal(groups.length, 2, 'one section per subject');
  assert.equal(firstText(groups[0]), 'Memda');
  const rows = container.querySelectorAll('.md-memory-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].querySelector('.md-memory-object').textContent, 'dark mode');
  assert.equal(rows[1].querySelector('.md-memory-tag').textContent, 'preference');
  const evidence = rows[1].querySelectorAll('.md-memory-evidence');
  assert.equal(evidence.length, 2, 'both linked memories are shown');
  assert.equal(evidence[0].querySelector('.md-memory-evidence-snippet').textContent, 'asked for dark mode');

  const statValues = container.querySelectorAll('.md-memory-stat-value').map((n) => n.textContent);
  assert.deepEqual(statValues, ['2', '42', '7', '3'], 'shown / knowledge / memories / conflicts');
  assert.equal(api.calls.filter((c) => c.path.indexOf('include_evidence=1') !== -1).length, 1,
    'the fact list asks for its evidence in the same read');
});

test('a fact with no evidence says so instead of rendering an empty box', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) {
      return { data: [
        knowledgeRow({ id: 3, source_memory_ids: '[9,10]', evidence: [] }),
        knowledgeRow({ id: 4, source_memory_ids: null, evidence: [] }),
      ] };
    }
    return {};
  });
  const { container } = mount(api, { tab: 'knowledge' });
  await flush();

  const evidence = container.querySelectorAll('.md-memory-evidence');
  assert.equal(evidence[0].textContent, 'Evidence unavailable for 2 linked memories.');
  assert.equal(evidence[1].textContent, 'No source memory linked.');
});

test('a fact verdict PUTs /knowledge/:id and reloads on success', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [knowledgeRow({ id: 11, status: 'active' })] };
    if (method === 'PUT' && apiPath === '/knowledge/11') return { data: { ok: true } };
    return {};
  });
  const { container } = mount(api, { tab: 'knowledge' });
  await flush();

  const actions = container.querySelectorAll('.md-memory-knowledge-actions')[0];
  const labels = buttonsOf(actions).map((b) => b.textContent);
  assert.deepEqual(labels, ['Confirm', 'Dispute', 'Retract'], 'an active fact offers no Restore');

  buttonsOf(actions)[1].onclick();
  await flush();

  const put = api.calls.filter((c) => c.method === 'PUT');
  assert.equal(put.length, 1, 'exactly one PUT');
  assert.equal(put[0].path, '/knowledge/11', 'the fact id is the path segment');
  assert.deepEqual(put[0].body, { status: 'disputed' }, 'Dispute sends only the status it means');
  assert.equal(api.calls.filter((c) => c.path.indexOf('/knowledge?') === 0).length, 2, 'the list reloads after the verdict');
});

test('a retracted fact offers Restore, and a failed verdict keeps the control usable', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [knowledgeRow({ id: 12, status: 'retracted', evidence: [] })] };
    if (method === 'PUT') throw new Error('brain is busy');
    return {};
  });
  const { container } = mount(api, { tab: 'knowledge' });
  await flush();

  const actions = container.querySelectorAll('.md-memory-knowledge-actions')[0];
  const labels = buttonsOf(actions).map((b) => b.textContent);
  assert.deepEqual(labels, ['Confirm', 'Dispute', 'Restore'], 'a retracted fact is restorable');
  assert.equal(buttonsOf(actions).filter((b) => b.textContent === 'Retract').length, 0);

  buttonsOf(actions)[0].onclick();
  await flush();
  assert.equal(buttonsOf(actions)[0].disabled, false, 'a failed write does not leave the button stuck');
  assert.equal(container.querySelectorAll('.md-memory-meta')[0].textContent, 'Could not update the fact: brain is busy');
});

test('a failed knowledge read shows the reason instead of a blank page', async () => {
  const api = fakeApi(() => { throw new Error('brain is unavailable'); });
  const { container } = mount(api, { tab: 'knowledge' });
  await flush();
  assert.equal(container.querySelectorAll('.md-memory-empty')[0].textContent, 'Failed to load knowledge: brain is unavailable');
});

// ── Entities ─────────────────────────────────────────────────────────────────

test('Entities groups the chips by type and fetches the depth-2 graph on click', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/entities?limit=') === 0) {
      return { data: [
        { id: 'e1', canonical_name: 'Memda', entity_type: 'project', aliases: '["memda","the assistant"]' },
        { id: 'e2', canonical_name: 'ctm', entity_type: 'project', aliases: 'not json' },
        { id: 'e3', canonical_name: 'Alice', entity_type: 'person', aliases: null },
      ] };
    }
    if (apiPath === '/people') return { data: [{ id: 'p1', name: 'Alice' }, { id: 'p2', name: 'Bob' }] };
    if (apiPath === '/personas') {
      return { data: [{ person_id: 'p1', tone: 'casual', persona_type: 'owner', sharing_rules: '{"shareable":["work"]}' }] };
    }
    if (apiPath === '/entities/e1/graph?depth=2') {
      return { data: { nodes: [{ id: 'e1', canonical_name: 'Memda', entity_type: 'project' }, { id: 'e2', canonical_name: 'ctm', entity_type: 'project' }], edges: [{ from: 'e1', to: 'e2', predicate: 'ships as' }] } };
    }
    return {};
  });
  const { container } = mount(api, { tab: 'entities' });
  await flush();

  const typeHeadings = container.querySelectorAll('.md-memory-entity-type').map((n) => n.textContent);
  assert.deepEqual(typeHeadings, ['person (1)', 'project (2)'], 'types are grouped and sorted');
  const chips = container.querySelectorAll('.md-memory-entity');
  const byName = chips.reduce((acc, c) => { acc[firstText(c)] = c; return acc; }, {});
  assert.equal(byName['Memda'].querySelector('.md-memory-entity-alias').textContent, ' aka memda, the assistant');
  assert.equal(byName['ctm'].querySelectorAll('.md-memory-entity-alias').length, 0, 'an unparseable aliases column renders nothing');

  byName['Memda'].onclick();
  await flush();
  assert.equal(api.calls.filter((c) => c.path === '/entities/e1/graph?depth=2').length, 1, 'the graph is fetched on demand');
  const nodeItems = tagChildren(container.querySelectorAll('.md-memory-graph-column')[0], 'ul')[0].children;
  assert.equal(nodeItems.length, 2, 'both graph nodes are listed');
  const edgeItems = tagChildren(container.querySelectorAll('.md-memory-graph-column')[1], 'ul')[0].children;
  assert.equal(edgeItems.length, 1, 'the relationship is listed');
  assert.equal(edgeItems[0].textContent, 'Memda ships as ctm');

  // People carry their persona, and a person with none says so.
  const cards = container.querySelectorAll('.md-memory-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].textContent.indexOf('Tone: casual') !== -1, true);
  assert.equal(cards[0].textContent.indexOf('Shares: work') !== -1, true);
  assert.equal(cards[1].querySelectorAll('.md-memory-card-meta')[0].textContent, 'No persona configured');
});

test('saving a persona POSTs /personas with the parsed rules', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/entities?limit=') === 0) return { data: [{ id: 'e1', canonical_name: 'Alice', entity_type: 'person' }] };
    if (apiPath === '/people') return { data: [{ id: 'p1', name: 'Alice' }] };
    if (apiPath === '/personas') return { data: [{ person_id: 'p1', tone: 'casual', persona_type: 'owner', sharing_rules: '{"shareable":["work"],"never_share":["private"]}' }] };
    if (method === 'POST' && apiPath === '/personas') return { data: { ok: true } };
    return {};
  });
  const { container } = mount(api, { tab: 'entities' });
  await flush();

  buttonsOf(container.querySelectorAll('.md-memory-card')[0])[0].onclick();
  const form = container.querySelectorAll('.md-memory-persona-form')[0];
  assert.equal(firstText(form), 'Edit persona for Alice');
  const fields = form.querySelectorAll('.md-memory-field-input');
  assert.equal(fields.length, 4, 'tone, type, shareable and never-share');
  // The stored persona is pre-selected: the tone is a <select> whose current
  // option is the one the owner is editing.
  assert.deepEqual(fields[0].children.map((o) => o.value), ['professional', 'casual', 'friendly', 'formal', 'brief']);
  assert.deepEqual(fields[0].children.filter((o) => o.selected).map((o) => o.value), ['casual']);
  assert.equal(fields[1].value, 'owner');
  assert.equal(fields[2].value, 'work');
  assert.equal(fields[3].value, 'private');

  // What a browser hands the save handler after the owner types: the control's
  // value. The comma list is split and trimmed.
  fields[0].value = 'formal';
  fields[2].value = 'work, hobbies';
  const save = buttonsOf(form.querySelector('.md-memory-card-actions'))[0];
  assert.equal(save.textContent, 'Save');
  save.onclick();
  await flush();

  const posted = api.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].body, {
    person_id: 'p1',
    tone: 'formal',
    persona_type: 'owner',
    sharing_rules: { shareable: ['work', 'hobbies'], never_share: ['private'] },
    boundaries: { never_share: ['private'] },
  });
});

test('a missing /people or /personas route does not blank the entity list', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/entities?limit=') === 0) return { data: [{ id: 'e1', canonical_name: 'Memda', entity_type: 'project' }] };
    if (apiPath === '/people' || apiPath === '/personas') throw new Error('not implemented');
    return {};
  });
  const { container } = mount(api, { tab: 'entities' });
  await flush();
  assert.equal(container.querySelectorAll('.md-memory-entity').length, 1, 'the chips survive a missing people route');
  assert.equal(container.querySelectorAll('.md-memory-empty').length >= 1, true);
});

// ── Timeline ───────────────────────────────────────────────────────────

test('Timeline shows Upcoming first, then newest-first, with a before_ms Load older', async () => {
  const nextBefore = Date.now() - 5 * DAY;
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/timeline?limit=100') {
      return {
        rows: [
          memoryRow({ id: 3, content: 'most recent', occurred_at_ms: Date.now() - MINUTE }),
          memoryRow({ id: 2, content: 'middle one', occurred_at_ms: nextBefore + 1000 }),
          memoryRow({ id: 1, content: 'oldest on page', occurred_at_ms: nextBefore }),
        ],
        upcoming: [
          memoryRow({ id: 9, content: 'a scheduled review', occurred_at_ms: Date.now() + 3 * DAY, source: 'calendar' }),
          memoryRow({ id: 8, content: 'further out', occurred_at_ms: Date.now() + 20 * DAY, source: 'calendar' }),
        ],
        next_before_ms: nextBefore,
      };
    }
    if (apiPath === '/memory/timeline?limit=100&before_ms=' + nextBefore) {
      return { rows: [memoryRow({ id: 0, content: 'page two', occurred_at_ms: nextBefore - DAY })], upcoming: [], next_before_ms: null };
    }
    return {};
  });
  const { container } = mount(api, { tab: 'timeline' });
  await flush();

  const upcoming = container.querySelectorAll('.md-memory-upcoming')[0];
  assert.equal(upcoming.hidden, false, 'Upcoming is shown when the server sends rows');
  assert.deepEqual(upcoming.querySelectorAll('.md-memory-timeline-item').map((n) => n.dataset.memoryId), [9, 8],
    'upcoming rows render in order');

  const lists = container.querySelectorAll('.md-memory-timeline-list');
  const items = lists[1].querySelectorAll('.md-memory-timeline-item');
  assert.deepEqual(items.map((n) => n.dataset.memoryId), [3, 2, 1], 'newest first, exactly as the server ordered them');
  assert.equal(items[0].querySelector('.md-memory-timeline-content').textContent, 'most recent');
  assert.equal(items[1].querySelector('.md-memory-timeline-badge').textContent, 'ctm');
  assert.equal(panels(container)[2].querySelectorAll('.md-memory-meta')[0].textContent, '3 memories shown.');

  const footer = container.querySelectorAll('.md-memory-load-more')[0];
  assert.equal(footer.hidden, false, 'a full page offers Load older');
  buttonsOf(footer)[0].onclick();
  await flush();

  const paged = api.calls.filter((c) => c.path.indexOf('before_ms=') !== -1);
  assert.equal(paged.length, 1, 'the cursor is sent once');
  assert.equal(paged[0].path, '/memory/timeline?limit=100&before_ms=' + nextBefore, 'the cursor is the server cursor');
  assert.equal(panels(container)[2].querySelectorAll('.md-memory-meta')[0].textContent, '4 memories shown.', 'the second page is appended, not replaced');
  assert.deepEqual(lists[1].querySelectorAll('.md-memory-timeline-item').map((n) => n.dataset.memoryId), [3, 2, 1, 0],
    'the already-read page survives Load older');
  assert.equal(footer.hidden, true, 'a null cursor ends the paging');
});

test('Timeline hides Upcoming and Load older when the server has neither', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/timeline?limit=100') return { rows: [], upcoming: [], next_before_ms: null };
    return {};
  });
  const { container } = mount(api, { tab: 'timeline' });
  await flush();

  assert.equal(container.querySelectorAll('.md-memory-upcoming')[0].hidden, true);
  assert.equal(container.querySelectorAll('.md-memory-load-more')[0].hidden, true);
  assert.equal(container.querySelectorAll('.md-memory-timeline-list')[1].textContent, 'No timeline entries yet.');
});

// ── Conflicts ──────────────────────────────────────────────────────

test('Conflicts shows old vs new side by side with per-row checkboxes', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ id: 900 }), conflictRow({ id: 901, new: null })], total: 4 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();

  const rows = conflictRows(container);
  assert.equal(rows.length, 2);
  const sides = rows[0].querySelectorAll('.md-memory-conflict-side');
  assert.equal(sides.length, 2, 'old and new are separate boxes');
  assert.equal(firstText(sides[0]), 'Existing');
  assert.equal(firstText(sides[1]), 'New');
  assert.equal(sides[0].querySelector('.md-memory-conflict-object').textContent, 'vim');
  assert.equal(sides[1].querySelector('.md-memory-conflict-object').textContent, 'emacs');
  // A new fact that has since been deleted is reported, not silently rendered empty.
  assert.equal(rows[1].querySelector('.md-memory-conflict-missing').textContent, 'not found (already resolved)');

  // Nothing is selected, so no verdict can fire.
  const bulk = container.querySelectorAll('.md-memory-bulk')[0];
  assert.deepEqual(buttonsOf(bulk).map((b) => b.textContent), ['Keep newer', 'Keep older', 'Dismiss']);
  assert.deepEqual(buttonsOf(bulk).map((b) => b.disabled), [true, true, true], 'the verdicts start disabled');
});

test('select-all + a bulk verdict POSTs the page ids and keeps the receipt through the reload', async () => {
  let listCall = 0;
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') {
      listCall += 1;
      return { rows: [conflictRow({ id: 900 }), conflictRow({ id: 901 })], total: 2 };
    }
    if (method === 'POST' && apiPath === '/memory/conflicts') return { resolved: 1, skipped: 1 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();

  const selectAll = container.querySelectorAll('.md-memory-select-all')[0];
  selectAll.checked = true;
  selectAll.onchange();
  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, '2 selected.');

  const bulk = container.querySelectorAll('.md-memory-bulk')[0];
  assert.deepEqual(buttonsOf(bulk).map((b) => b.disabled), [false, false, false], 'a selection arms every verdict');
  buttonsOf(bulk)[0].onclick();
  await flush();

  const posted = api.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1, 'exactly one bulk POST');
  assert.equal(posted[0].path, '/memory/conflicts');
  assert.deepEqual(posted[0].body, { ids: [900, 901], resolution: 'keep_newer' },
    'the page ids and the verb the button means — the UI never sends `all: true`');
  assert.equal(listCall, 2, 'the list reloads after the verdict');
  // The outcome is the user-visible receipt, so it must survive the reload
  // that the verdict triggers (a cleared selection must not erase it).
  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, 'Resolved 1, skipped 1.');
  assert.equal(selectAll.checked, false, 'the reload starts from a clean selection');
});

test('each bulk verdict sends its own resolution', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ id: 900 })], total: 1 };
    if (method === 'POST' && apiPath === '/memory/conflicts') return { resolved: 1, skipped: 0 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();

  const selectAll = container.querySelectorAll('.md-memory-select-all')[0];
  const bulk = container.querySelectorAll('.md-memory-bulk')[0];
  for (const [index, resolution] of [[1, 'keep_older'], [2, 'dismiss']]) {
    selectAll.checked = true;
    selectAll.onchange();
    buttonsOf(bulk)[index].onclick();
    await flush();
    const posted = api.calls.filter((c) => c.method === 'POST');
    assert.equal(posted[posted.length - 1].body.resolution, resolution);
  }
  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, 'Resolved 1, skipped 0.');
});

test('a bulk verdict with nothing selected never leaves the browser', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ id: 900 })], total: 1 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();
  // The buttons render disabled, but the handler is the contract: invoking it
  // anyway must not resolve every conflict on earth via `all: true`.
  buttonsOf(container.querySelectorAll('.md-memory-bulk')[0])[0].onclick();
  await flush();
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, 'Select at least one conflict first.');
});

test('a failed bulk verdict reports the error instead of a false receipt', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ id: 900 })], total: 1 };
    if (method === 'POST') throw new Error('brain is busy');
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();

  const selectAll = container.querySelectorAll('.md-memory-select-all')[0];
  selectAll.checked = true;
  selectAll.onchange();
  buttonsOf(container.querySelectorAll('.md-memory-bulk')[0])[0].onclick();
  await flush();

  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, 'Could not resolve: brain is busy');
});

test('an empty conflict list says so, and the page select-all is inert', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [], total: 0 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();
  assert.equal(container.querySelectorAll('.md-memory-conflict-list')[0].textContent, 'No conflicts. Memda has nothing to reconcile.');
  assert.equal(container.querySelectorAll('.md-memory-select-all')[0].disabled, true);
});

test('only the row checkbox that changed is read — a page of 100 does not assume all:true', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ id: 900 }), conflictRow({ id: 901 })], total: 9 };
    if (method === 'POST') return { resolved: 2, skipped: 0 };
    return {};
  });
  const { container } = mount(api, { tab: 'conflicts' });
  await flush();

  const selectAll = container.querySelectorAll('.md-memory-select-all')[0];
  selectAll.checked = true;
  selectAll.onchange();
  // The owner unticks one row: only the still-ticked ids may be sent, and the
  // page-level "all" stays off because the page is a window, not the whole set.
  const checkboxes = container.querySelectorAll('.md-memory-conflict-check');
  checkboxes[1].checked = false;
  checkboxes[1].onchange();
  assert.equal(container.querySelectorAll('.md-memory-conflict-status')[0].textContent, '1 selected.');
  buttonsOf(container.querySelectorAll('.md-memory-bulk')[0])[0].onclick();
  await flush();
  const posted = api.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posted[0].body, { ids: [900], resolution: 'keep_newer' });
});

// ── inert text, staleness, and the deleted legacy surfaces ───────────────────

test('server strings reach the DOM as text, never as markup', async () => {
  const HTML_ISH = '<img src=x onerror="boom()"> & <b>not bold</b>';
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [knowledgeRow({ object: HTML_ISH, subject: HTML_ISH })] };
    if (apiPath === '/memory/timeline?limit=100') return { rows: [memoryRow({ id: 1, content: HTML_ISH })], upcoming: [], next_before_ms: null };
    if (apiPath === '/memory/conflicts?limit=100') return { rows: [conflictRow({ question: HTML_ISH })], total: 1 };
    return {};
  });
  const knowledge = mount(api, { tab: 'knowledge' });
  await flush();
  const timeline = mount(api, { tab: 'timeline' });
  await flush();
  const conflicts = mount(api, { tab: 'conflicts' });
  await flush();

  for (const { container } of [knowledge, timeline, conflicts]) {
    assert.deepEqual(descendants(container).filter((n) => n.tagName === 'img'), [], 'no <img> was ever created');
    assert.deepEqual(descendants(container).filter((n) => n.tagName === 'b'), [], 'no <b> was ever created');
  }
  assert.equal(knowledge.container.querySelectorAll('.md-memory-object')[0].textContent, HTML_ISH);
  assert.equal(timeline.container.querySelectorAll('.md-memory-timeline-content')[0].textContent, HTML_ISH);
  assert.equal(conflicts.container.querySelectorAll('.md-memory-conflict-question')[0].textContent, HTML_ISH);
});

test('isCurrent() false and unmount() both drop in-flight writes', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath.indexOf('/knowledge?') === 0) return { data: [knowledgeRow()] };
    return {};
  });
  const ctx = makeCtx(api, { tab: 'knowledge' });
  const container = document.createElement('div');
  MemdaMemoryView.mount(container, ctx);
  ctx._setCurrent(false);
  await flush();
  assert.equal(container.querySelectorAll('.md-memory-row').length, 0, 'nothing renders once the view is stale');

  // unmount() bumps every sequence, so a page that resolves after teardown is
  // dropped even though the shell generation has not moved.
  let resolveTimeline = null;
  const deferredApi = {
    get(apiPath) {
      if (apiPath.indexOf('/memory/timeline') === 0) return new Promise((resolve) => { resolveTimeline = resolve; });
      return Promise.resolve({});
    },
    post() { return Promise.resolve({}); },
    put() { return Promise.resolve({}); },
  };
  const live = makeCtx(deferredApi, { tab: 'timeline' });
  const liveContainer = document.createElement('div');
  const handle = MemdaMemoryView.mount(liveContainer, live);
  handle.unmount();
  resolveTimeline({ rows: [memoryRow({ id: 77 })], upcoming: [], next_before_ms: null });
  await flush();
  assert.equal(liveContainer.querySelectorAll('.md-memory-timeline-item').length, 0, 'a page that lands after unmount is dropped');
});

test('the view is one surface — no legacy renderer, no offset paging, no global api', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda/views/memory.js'), 'utf8');
  // Comments in this file NAME the deleted renderers (to say where the code came
  // from), so the assertions run against the code with comments stripped.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  for (const forbidden of ['MD.renderBrain', 'MD.renderEntities', 'MD.renderTimeline', 'MD.renderQuestions',
    '/api/memda/timeline', '/api/memda/questions', 'showEntityGraph', 'renderPersonasSection']) {
    assert.equal(code.includes(forbidden), false, `memory.js must not carry the deleted legacy surface: ${forbidden}`);
  }
  // Paging is a cursor and a limit — the deleted /timeline paged with a
  // raw row offset into a TEXT timestamp column.
  assert.equal(code.includes('offset='), false, 'the memory routes take no offset');
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'MD.api', 'window.api']) {
    assert.equal(code.includes(forbidden), false, `memory.js must not reach the network itself: ${forbidden}`);
  }
  assert.equal(code.includes('surface ==='), false, 'no surface sniffing inside a mounted view');
  // The four legacy tabsView ids are gone: Memory is a native view now.
  assert.equal(/^MD\.\w+ = function\(/m.test(code), false, 'the view must not assign onto the legacy MD global');
});
