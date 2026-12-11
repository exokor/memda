'use strict';

// The model picker's "(N providers · fallback|loadbalance)"
// suffix for a model that has an enabled route group, and the Routing tab's
// route-groups delete wiring. Mirrors the loadProviderModelChoiceHelpers
// pattern in tests/models-portkey-ui.test.js.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
const modelsTabSource = readFrontendSource('js/app/models-tab.js'); // Static assertions only.
let modelsTabProgram;
let coreUtilProgram;
before(async () => {
  [modelsTabProgram, coreUtilProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-tab.js'),
    captureFrontendProgram('js/core/01-util.js'),
  ]);
});

function loadRouteGroupsTableHelpers() {
  const start = modelsTabSource.indexOf('// The Routing tab\'s route-groups table');
  const end = modelsTabSource.indexOf('function _routingWorkflowSelected', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const fetchCalls = [];
  const sanitizeCalls = [];
  const context = {
    localStorage: { getItem() { return null; } },
    document: {
      getElementById(id) {
        if (id !== 'models-route-groups') return null;
        return context._el;
      },
    },
    _modelsApiUrl(p) { return p; },
    fetch(url, options) {
      fetchCalls.push({ url, options });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    },
    // A real recording stub (not just an identity passthrough) — the
    // test asserts the call happened AND that the final HTML that reaches
    // the DOM is whatever DOMPurify returned, same convention as
    // model-scorecard-render.test.js / models-usage-tab-load.test.js.
    DOMPurify: {
      sanitize(value, opts) {
        sanitizeCalls.push({ html: value, opts: opts });
        return value;
      },
    },
  };
  context._el = {
    innerHTML: '',
    querySelectorAll() { return []; },
  };
  // Use the real escHtml and the complete Models program at their actual URLs.
  runFrontendProgram(coreUtilProgram, context);
  runFrontendProgram(modelsTabProgram, context);
  context._modelsApiUrl = (pathname) => pathname;
  context.setCache = (value) => { context._modelsRouteGroupsCache = value; };
  context._fetchCalls = fetchCalls;
  context._sanitizeCalls = sanitizeCalls;
  return context;
}

function makeGeneratedGroup(vendorType, modelId, targetIds, mode) {
  return {
    id: 'rg:' + vendorType + ':' + modelId,
    vendorType: vendorType,
    modelId: modelId,
    source: 'generated',
    enabled: true,
    strategy: { mode: mode || 'fallback' },
    targets: targetIds.map(function(id, i) { return { provider_row_id: id, slug: id + '-slug', weight: 1 }; }),
  };
}

test('_renderRouteGroups: empty cache shows an explanatory placeholder, never an error', () => {
  const ctx = loadRouteGroupsTableHelpers();
  ctx.setCache([]);
  ctx._renderRouteGroups();
  assert.match(ctx._el.innerHTML, /No route groups yet/);
});

test('_renderRouteGroups: renders one row per group with its strategy mode and target count', () => {
  const ctx = loadRouteGroupsTableHelpers();
  ctx.setCache([
    {
      id: 'rg:openai:gpt-5.6-sol',
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      source: 'generated',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'a', slug: 'openai-marketplace' }, { provider_row_id: 'b', slug: 'openai-marketpl-0970ea' }],
    },
  ]);
  ctx._renderRouteGroups();
  assert.match(ctx._el.innerHTML, /openai\/gpt-5\.6-sol/);
  assert.match(ctx._el.innerHTML, /fallback/);
  assert.match(ctx._el.innerHTML, /openai-marketplace/);
  assert.match(ctx._el.innerHTML, /data-route-group-delete="rg:openai:gpt-5\.6-sol"/);
});

test('_renderRouteGroups: a hostile slug is escaped, never rendered as a live tag', () => {
  const ctx = loadRouteGroupsTableHelpers();
  ctx.setCache([
    {
      id: 'rg:openai:gpt-5.6-sol',
      vendorType: 'openai',
      modelId: 'gpt-5.6-sol',
      source: 'user',
      strategy: { mode: 'fallback' },
      targets: [{ provider_row_id: 'a', slug: '<img onerror=alert(1)>' }],
    },
  ]);
  ctx._renderRouteGroups();
  assert.doesNotMatch(ctx._el.innerHTML, /<img/);
  assert.match(ctx._el.innerHTML, /&lt;img/);
});

// Generated route groups sharing (vendorType, strategy.mode,
// sorted target provider_row_ids) collapse into one family row in the
// Routing tab; a family of one, and every source:'user' group, still
// renders as an individual row exactly like before.

test('_routeGroupFamilies: 694 synthetic generated groups in 6 families + 3 user groups -> 6 families, 3 singles', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [];
  const familySizes = [200, 150, 120, 100, 80, 44]; // sums to 694
  familySizes.forEach(function(size, fi) {
    for (let i = 0; i < size; i++) {
      groups.push(makeGeneratedGroup('openai', 'model-f' + fi + '-' + i, ['row-' + fi + '-a', 'row-' + fi + '-b'], fi % 2 === 0 ? 'fallback' : 'loadbalance'));
    }
  });
  for (let i = 0; i < 3; i++) {
    groups.push({
      id: 'rg:user:' + i, vendorType: 'anthropic', modelId: 'user-model-' + i, source: 'user', enabled: true,
      strategy: { mode: 'fallback' }, targets: [{ provider_row_id: 'user-row-' + i, slug: 'user-row-' + i }],
    });
  }
  const partition = ctx._routeGroupFamilies(groups);
  assert.equal(partition.families.length, 6);
  assert.equal(partition.singles.length, 3);
  assert.equal(partition.families.reduce(function(sum, f) { return sum + f.groups.length; }, 0), 694);
});

test('_renderRouteGroups: a family row renders "<vendor> · N models · <mode>"; expanding shows N member rows; filter input only when N > 20', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [];
  for (let i = 0; i < 25; i++) {
    groups.push(makeGeneratedGroup('openai', 'model-' + i, ['row-a', 'row-b'], 'fallback'));
  }
  ctx.setCache(groups);
  ctx._renderRouteGroups();
  assert.match(ctx._el.innerHTML, /openai/);
  assert.match(ctx._el.innerHTML, /25 models/);
  assert.match(ctx._el.innerHTML, /fallback/);
  assert.match(ctx._el.innerHTML, /data-route-family-toggle="/);
  // Collapsed by default: no per-model member rows yet.
  assert.doesNotMatch(ctx._el.innerHTML, /model-0</);

  const key = ctx._routeGroupFamilies(groups).families[0].key;
  ctx._modelsRouteFamilyOpen.add(key);
  ctx._renderRouteGroups();
  for (let i = 0; i < 25; i++) {
    assert.match(ctx._el.innerHTML, new RegExp('openai/model-' + i + '<'));
  }
  // N (25) > 20 -> a filter input is present.
  assert.match(ctx._el.innerHTML, /data-route-family-filter="/);
});

test('_renderRouteGroups: a family with N <= 20 has no filter input', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [];
  for (let i = 0; i < 5; i++) {
    groups.push(makeGeneratedGroup('openai', 'model-' + i, ['row-a', 'row-b'], 'fallback'));
  }
  ctx.setCache(groups);
  const key = ctx._routeGroupFamilies(groups).families[0].key;
  ctx._modelsRouteFamilyOpen.add(key);
  ctx._renderRouteGroups();
  assert.doesNotMatch(ctx._el.innerHTML, /data-route-family-filter="/);
});

test('_routeGroupFamilies: a family of one is a single, not a family', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [makeGeneratedGroup('openai', 'lonely-model', ['row-a', 'row-b'], 'fallback')];
  const partition = ctx._routeGroupFamilies(groups);
  assert.equal(partition.families.length, 0);
  assert.equal(partition.singles.length, 1);
  assert.equal(partition.singles[0].modelId, 'lonely-model');
});

test('_routeGroupFamilies: a user group with targets identical to a generated family is still a single', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [
    makeGeneratedGroup('openai', 'model-a', ['row-a', 'row-b'], 'fallback'),
    makeGeneratedGroup('openai', 'model-b', ['row-a', 'row-b'], 'fallback'),
    {
      id: 'rg:user:model-c', vendorType: 'openai', modelId: 'model-c', source: 'user', enabled: true,
      strategy: { mode: 'fallback' }, targets: [{ provider_row_id: 'row-a' }, { provider_row_id: 'row-b' }],
    },
  ];
  const partition = ctx._routeGroupFamilies(groups);
  assert.equal(partition.families.length, 1);
  assert.equal(partition.families[0].groups.length, 2);
  assert.equal(partition.singles.length, 1);
  assert.equal(partition.singles[0].source, 'user');
});

test('_renderRouteGroups: passes the assembled HTML through DOMPurify.sanitize; a hostile slug in a family target is escaped', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [
    makeGeneratedGroup('openai', 'model-a', ['row-a', 'row-b'], 'fallback'),
    makeGeneratedGroup('openai', 'model-b', ['row-a', 'row-b'], 'fallback'),
  ];
  groups[0].targets[0].slug = '<img onerror=alert(1)>';
  ctx.setCache(groups);
  ctx._renderRouteGroups();
  assert.equal(ctx._sanitizeCalls.length, 1);
  // Not just "an array" — the sanitize call must actually keep the
  // attributes the rendered markup depends on (style for inline layout,
  // and the three data-* attrs the delete/toggle wiring reads back).
  var addAttr = ctx._sanitizeCalls[0].opts && ctx._sanitizeCalls[0].opts.ADD_ATTR;
  assert.ok(Array.isArray(addAttr));
  ['style', 'data-route-group-delete', 'data-route-family-toggle'].forEach(function(name) {
    assert.ok(addAttr.indexOf(name) !== -1, 'ADD_ATTR missing ' + name);
  });
  assert.doesNotMatch(ctx._el.innerHTML, /<img onerror/);
});

// The family filter's oninput built a querySelectorAll selector by
// string-concatenating the raw family key (vendorType|mode|JSON.stringify(ids))
// straight into '[data-route-family-member="' + key + '"]'. That key contains
// '"' and '[' / ']', which makes the selector malformed CSS — a real browser
// throws SyntaxError on the very first keystroke. This helper builds a small
// but faithful fake DOM: it parses the actual rendered markup into elements
// and implements querySelectorAll against a restricted (but real) attribute
// selector grammar, throwing on anything that doesn't fully match — exactly
// mirroring native querySelectorAll's SyntaxError on malformed selectors.
// The old stub `querySelectorAll() { return []; }` could never have caught
// this bug because it ignores the selector string entirely.
function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseFakeElements(html, tagNames) {
  const elements = [];
  const tagRe = new RegExp('<(' + tagNames.join('|') + ')\\b([^>]*)>', 'g');
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const tagName = m[1];
    const attrsStr = m[2];
    const attrs = {};
    let am;
    attrRe.lastIndex = 0;
    while ((am = attrRe.exec(attrsStr))) {
      attrs[am[1]] = decodeEntities(am[2]);
    }
    const dataset = {};
    Object.keys(attrs).forEach(function(name) {
      if (name.indexOf('data-') === 0) {
        const camel = name.slice(5).replace(/-([a-z])/g, function(_, c) { return c.toUpperCase(); });
        dataset[camel] = attrs[name];
      }
    });
    elements.push({ tagName: tagName, attrs: attrs, dataset: dataset, style: {}, onclick: null, oninput: null, value: '' });
  }
  return elements;
}

function makeFakeRouteGroupsEl() {
  const SELECTOR_RE = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/;
  let elements = [];
  return {
    get innerHTML() { return this._html || ''; },
    set innerHTML(v) {
      this._html = v;
      elements = parseFakeElements(v, ['tr', 'button', 'input', 'td', 'span']);
    },
    querySelectorAll(selector) {
      const match = SELECTOR_RE.exec(selector);
      if (!match) {
        throw new Error("SyntaxError: '" + selector + "' is not a valid selector");
      }
      const attrName = match[1];
      const wantValue = match[2];
      const matched = elements.filter(function(el) {
        if (!(attrName in el.attrs)) return false;
        if (wantValue === undefined) return true;
        return el.attrs[attrName] === wantValue;
      });
      matched.forEach = Array.prototype.forEach;
      return matched;
    },
  };
}

test('_renderRouteGroups: expanding a >20-model family and filtering never throws, and hides/shows member rows by name', () => {
  const ctx = loadRouteGroupsTableHelpers();
  ctx._el = makeFakeRouteGroupsEl();
  const groups = [];
  for (let i = 0; i < 25; i++) {
    groups.push(makeGeneratedGroup('openai', 'model-' + i, ['row-a', 'row-b'], 'fallback'));
  }
  ctx.setCache(groups);
  const key = ctx._routeGroupFamilies(groups).families[0].key;
  ctx._modelsRouteFamilyOpen.add(key);

  ctx._renderRouteGroups();

  const filterInput = ctx._el.querySelectorAll('[data-route-family-filter]')[0];
  assert.ok(filterInput, 'filter input should be present for a 25-model family');

  assert.doesNotThrow(function() {
    filterInput.value = 'model-3';
    filterInput.oninput();
  }, 'filtering must never throw on the family key selector');

  const memberRows = ctx._el.querySelectorAll('[data-name]').filter(function(el) {
    return el.tagName === 'tr' && 'name' in el.dataset;
  });
  assert.ok(memberRows.length >= 25, 'expected >= 25 member rows, got ' + memberRows.length);
  const visible = memberRows.filter(function(row) { return row.style.display !== 'none'; });
  const hidden = memberRows.filter(function(row) { return row.style.display === 'none'; });
  assert.ok(visible.length >= 1, 'model-3 rows (model-3, model-30..39 if present) should stay visible');
  assert.ok(hidden.length >= 1, 'non-matching rows should be hidden');
  visible.forEach(function(row) {
    assert.match(row.dataset.name, /model-3/);
  });
});

test('meta: 5,000 generated groups render with <= 60 top-level rows (elapsed time is diagnostic only)', () => {
  const ctx = loadRouteGroupsTableHelpers();
  const groups = [];
  for (let fi = 0; fi < 50; fi++) {
    for (let i = 0; i < 100; i++) {
      groups.push(makeGeneratedGroup('openai', 'model-f' + fi + '-' + i, ['row-' + fi + '-a', 'row-' + fi + '-b'], 'fallback'));
    }
  }
  assert.equal(groups.length, 5000);
  ctx.setCache(groups);
  const partition = ctx._routeGroupFamilies(groups);
  assert.ok(partition.families.length + partition.singles.length <= 60, 'top-level rows: ' + (partition.families.length + partition.singles.length));
  const started = Date.now();
  ctx._renderRouteGroups();
  const elapsed = Date.now() - started;
  console.log('[perf-diagnostic] renderRouteGroups elapsed=' + elapsed + 'ms');
});
