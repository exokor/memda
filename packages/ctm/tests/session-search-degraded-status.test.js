'use strict';
// When the search response envelope carries `degraded.ftsCorpus`
// !== 'ok', the sidebar search-count row shows a status note explaining that
// body search is unavailable (title/path matches only) without discarding the
// server rows (that's showSearchDegradedFallback's job, for the "no usable
// response at all" case — a different code path from this one). When
// `degraded` is absent/ok, no note renders.
//
// public/index.html has no module boundary, so updateSearchCount /
// updateSearchDegradedNote are lifted verbatim (via the shared
// extractFunctionSource slicer) and run against a minimal document stub —
// same approach as tests/claude-stale-width-detector.test.js.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const detectorSource = [
  extractFunctionSource(html, 'updateSearchCount', { kind: 'function' }).text,
  extractFunctionSource(html, 'updateSearchDegradedNote', { kind: 'function' }).text,
].join('\n');

function makeStubElement(id, byId) {
  return {
    id: id || '',
    className: '',
    title: '',
    textContent: '',
    style: { display: '' },
    parentElement: null,
    children: [],
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    insertAdjacentElement(pos, el) {
      assert.strictEqual(pos, 'afterend');
      const parent = this.parentElement;
      el.parentElement = parent;
      parent.children.splice(parent.children.indexOf(this) + 1, 0, el);
      return el;
    },
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
      if (this.id) byId.delete(this.id);
    },
  };
}

function makeDocumentStub() {
  const byId = new Map();
  const searchWrap = makeStubElement('search-wrap', byId);
  const searchInput = makeStubElement('recent-search', byId);
  const searchRow = makeStubElement('search-row', byId);
  searchRow.className = 'search-row';
  searchRow.appendChild(searchWrap);
  const searchContainer = makeStubElement('search-container', byId);
  searchContainer.appendChild(searchRow);
  searchWrap.appendChild(searchInput);
  searchInput.closest = (sel) => {
    const cls = sel.replace(/^\./, '');
    for (let el = searchInput.parentElement; el; el = el.parentElement) {
      if (el.className === cls) return el;
    }
    return null;
  };
  byId.set('recent-search', searchInput);
  return {
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) {
      void tag;
      const el = makeStubElement('', byId);
      // Track by id once assigned — production code sets .id before appending.
      return new Proxy(el, {
        set(target, prop, value) {
          target[prop] = value;
          if (prop === 'id' && value) byId.set(value, target);
          return true;
        },
      });
    },
  };
}

function loadFunctions() {
  const document = makeDocumentStub();
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
  const fns = new Function('document', detectorSource + '\nreturn { updateSearchCount, updateSearchDegradedNote };')(document);
  return { fns, document };
}

test('degraded.ftsCorpus !== "ok" renders the search-degraded-note element', () => {
  const { fns, document } = loadFunctions();
  fns.updateSearchCount(5, { ftsCorpus: 'output-too-large', message: 'FTS corpus too large' });
  const note = document.getElementById('search-degraded-note');
  assert.ok(note, 'search-degraded-note element must be created');
  assert.strictEqual(note.className, 'search-degraded-note');
  assert.match(note.textContent, /Body search unavailable/);
  assert.strictEqual(note.title, 'FTS corpus too large');
  // Layout: the note must NOT live inside the input wrapper (flex sibling of the
  // input); it lands right after the .search-row.
  const input = document.getElementById('recent-search');
  const wrap = input.parentElement;
  const row = input.closest('.search-row');
  assert.ok(!wrap.children.some((c) => c.id === 'search-degraded-note'), 'note must not be a child of the input wrapper');
  assert.strictEqual(note.parentElement.id, 'search-container');
  assert.strictEqual(row.parentElement.children[row.parentElement.children.indexOf(row) + 1].id, 'search-degraded-note');
});

test('degraded.ftsCorpus === "ok" renders no note', () => {
  const { fns, document } = loadFunctions();
  fns.updateSearchCount(5, { ftsCorpus: 'ok' });
  assert.strictEqual(document.getElementById('search-degraded-note'), null);
});

test('absent degraded renders no note', () => {
  const { fns, document } = loadFunctions();
  fns.updateSearchCount(5);
  assert.strictEqual(document.getElementById('search-degraded-note'), null);
});

test('a previously-shown note is removed once the corpus recovers', () => {
  const { fns, document } = loadFunctions();
  fns.updateSearchCount(5, { ftsCorpus: 'timeout', message: 'timed out' });
  assert.ok(document.getElementById('search-degraded-note'));
  fns.updateSearchCount(5, { ftsCorpus: 'ok' });
  assert.strictEqual(document.getElementById('search-degraded-note'), null);
});
