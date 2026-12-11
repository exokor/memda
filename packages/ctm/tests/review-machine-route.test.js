'use strict';

// The client review-routing chokepoint and the AST
// lint that enforces it. Two halves: ReviewTarget's pure behavior under a stub window, and
// the lint's accept/reject rules (a fixture raw literal fails; a stale pendingPhone fails;
// the real tree passes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ReviewTarget = require('../public/js/review-target');
const lint = require('../bin/review-machine-route-lint');

const PROJECT_ROOT = lint.PROJECT_ROOT;

function withWindow(stub, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prev = globalThis.window;
  globalThis.window = stub;
  try { return fn(); } finally {
    if (had) globalThis.window = prev; else delete globalThis.window;
  }
}

function makeTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-machine-route-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

// --- ReviewTarget ------------------------------------------------------------

test('ReviewTarget.forSession returns the box id for a mirror session', () => {
  const sessions = new Map([['s-box', { meta: { machine: 'box-1' } }]]);
  withWindow({ _ctmState: { sessions } }, () => {
    assert.equal(ReviewTarget.forSession('s-box'), 'box-1');
  });
});

test('ReviewTarget.forSession is empty for a hub-local or unknown session', () => {
  const sessions = new Map([['s-local', { meta: {} }]]);
  withWindow({ _ctmState: { sessions } }, () => {
    assert.equal(ReviewTarget.forSession('s-local'), '');
    assert.equal(ReviewTarget.forSession('missing'), '');
    assert.equal(ReviewTarget.forSession(''), '');
  });
});

test('ReviewTarget.forSession prefers the shared sessionMachineFacts helper when present', () => {
  const sessions = new Map([['s1', { meta: { machine: 'ignored' } }]]);
  withWindow({
    _ctmState: { sessions },
    sessionMachineFacts: (row) => ({ machine: 'from-facts:' + (row.meta.machine || '') }),
  }, () => {
    assert.equal(ReviewTarget.forSession('s1'), 'from-facts:ignored');
  });
});

test('ReviewTarget.url appends machine= with the right separator and never twice', () => {
  assert.equal(ReviewTarget.url('/reviews/x', 'box-1'), '/reviews/x?machine=box-1');
  assert.equal(ReviewTarget.url('/reviews/x?a=1', 'box-1'), '/reviews/x?a=1&machine=box-1');
  assert.equal(ReviewTarget.url('/reviews/x?a=1', ''), '/reviews/x?a=1');
  assert.equal(ReviewTarget.url('/reviews/x', null), '/reviews/x');
  assert.equal(ReviewTarget.url('/reviews/x?machine=box-0', 'box-1'), '/reviews/x?machine=box-0');
  assert.equal(ReviewTarget.url('/reviews/x?machine=box-0', 'box-1'), '/reviews/x?machine=box-0');
  assert.equal(ReviewTarget.url('/reviews/x', 'a b/c'), '/reviews/x?machine=a%20b%2Fc');
});

test('ReviewTarget.apiPath places machine before the token', () => {
  assert.equal(
    ReviewTarget.apiPath('/reviews/x', 'box-1', 'tok'),
    '/api/reviews/x?machine=box-1&token=tok'
  );
  assert.equal(ReviewTarget.apiPath('/reviews/x?a=1', '', 'tok'), '/api/reviews/x?a=1&token=tok');
});

test('ReviewTarget.current reads the open review machine from window.crState', () => {
  withWindow({ crState: { machine: 'box-9' } }, () => {
    assert.equal(ReviewTarget.current(), 'box-9');
  });
  withWindow({ crState: {} }, () => {
    assert.equal(ReviewTarget.current(), '');
  });
  assert.equal(ReviewTarget.current(), '');
});

// --- The Review page follows the Computer selection ----------------------

test('ReviewTarget.filterMachine reads the global Computers filter, hub-local when there is none', () => {
  withWindow({ ctmActiveComputerFilter: () => 'box-1' }, () => {
    assert.equal(ReviewTarget.filterMachine(), 'box-1');
  });
  // null (All computers) and '' (Local) both mean THIS hub page.
  withWindow({ ctmActiveComputerFilter: () => null }, () => {
    assert.equal(ReviewTarget.filterMachine(), '');
  });
  withWindow({ ctmActiveComputerFilter: () => '' }, () => {
    assert.equal(ReviewTarget.filterMachine(), '');
  });
  withWindow({}, () => {
    assert.equal(ReviewTarget.filterMachine(), '');
  });
  assert.equal(ReviewTarget.filterMachine(), '');
});

test('ReviewTarget.filterComputerName names the filter computer the way the Computers chip does', () => {
  const sessions = new Map([['s1', { meta: { machine: 'box-1' } }]]);
  withWindow({
    ctmActiveComputerFilter: () => 'box-1',
    _ctmState: { sessions },
    activeComputerGroupLabels: (rows) => new Map(rows.map((r) => [r.meta.machine, 'Box One'])),
  }, () => {
    assert.equal(ReviewTarget.filterComputerName(), 'Box One');
  });
  // No label builder (an older shell): the raw instance id, never an empty string for a real machine.
  withWindow({ ctmActiveComputerFilter: () => 'box-1', _ctmState: { sessions } }, () => {
    assert.equal(ReviewTarget.filterComputerName(), 'box-1');
  });
  withWindow({ ctmActiveComputerFilter: () => null }, () => {
    assert.equal(ReviewTarget.filterComputerName(), '');
  });
});

test('ReviewTarget.unavailableText names the computer and never says "recent sessions"', () => {
  assert.equal(ReviewTarget.unavailableText(200, '', 'Box One'), '');
  assert.equal(ReviewTarget.unavailableText(404, '', 'Box One'), 'Box One is no longer paired.');
  assert.equal(ReviewTarget.unavailableText(503, 'machine_unknown', 'Box One'), 'Box One is no longer paired.');
  assert.equal(
    ReviewTarget.unavailableText(503, 'machine_unreachable', 'Box One'),
    "Box One is unreachable — its review projects can't be listed right now."
  );
  assert.equal(
    ReviewTarget.unavailableText(0, '', 'Box One'),
    "Box One is unreachable — its review projects can't be listed right now."
  );
  assert.match(ReviewTarget.unavailableText(502, '', ''), /^This computer is unreachable/);
  assert.doesNotMatch(ReviewTarget.unavailableText(502, '', 'Box One'), /recent sessions/);
});

test('ReviewTarget.projectListErrorText keeps the hub copy and names a failed box', () => {
  const denied = Object.assign(new Error('<denied>'), { status: 503, data: { code: 'machine_unreachable' } });
  assert.equal(ReviewTarget.projectListErrorText(denied, '', ''), 'Failed to load projects: <denied>');
  assert.equal(
    ReviewTarget.projectListErrorText(denied, 'box-1', 'Box One'),
    "Box One is unreachable — its review projects can't be listed right now."
  );
  // A box with no label on hand falls back to its instance id rather than losing the name.
  assert.equal(
    ReviewTarget.projectListErrorText(denied, 'box-1', ''),
    "box-1 is unreachable — its review projects can't be listed right now."
  );
  assert.equal(
    ReviewTarget.projectListErrorText(Object.assign(new Error('gone'), { status: 404 }), 'box-1', 'Box One'),
    'Box One is no longer paired.'
  );
});

test('ReviewTarget.hubComputerHtml badges a box-selected hub and stays empty for the hub itself', () => {
  assert.equal(ReviewTarget.hubComputerHtml(''), '');
  assert.equal(ReviewTarget.hubComputerHtml(null), '');
  withWindow({
    ctmActiveComputerFilter: () => 'box-1',
    _ctmState: { sessions: new Map() },
    activeComputerGroupLabels: () => new Map([['box-1', 'Box "One" & co']]),
  }, () => {
    const html = ReviewTarget.hubComputerHtml('box-1');
    assert.match(html, /data-machine="box-1"/);
    assert.match(html, /Box &quot;One&quot; &amp; co/);
  });
});

test('ReviewTarget.machineChoices lists every registry row, disabling the ones that are not reachable', () => {
  const rows = [
    { instanceId: 'box-up', displayName: 'Box Up', health: 'reachable' },
    { instanceId: 'box-down', displayName: 'Box Down', health: 'unreachable' },
    { instanceId: 'box-unknown', url: 'http://box-unknown:3456', health: 'unknown' },
    { instanceId: 'box-sick', displayName: 'Box Sick', health: 'unhealthy' },
    { instanceId: 'box-old' },
    { displayName: 'no id' },
  ];
  const choices = ReviewTarget.machineChoices(rows);
  assert.deepEqual(choices.map((c) => c.id), ['box-up', 'box-down', 'box-unknown', 'box-sick', 'box-old']);
  assert.deepEqual(choices.map((c) => c.disabled), [false, true, true, true, false]);
  // A row with no health verdict is not known to be down: it stays selectable (the unavailable
  // text covers the case where it turns out to be), and the name falls back to the url.
  assert.equal(choices[2].name, 'http://box-unknown:3456');
  assert.match(choices[1].reason, /unreachable/);
  assert.match(choices[2].reason, /health unknown/);
  assert.match(choices[3].reason, /unhealthy/);
  assert.deepEqual(ReviewTarget.machineChoices(null), []);
  assert.deepEqual(ReviewTarget.machineChoices([]), []);
});

test('lint config has converted every phone review site (pendingPhone is empty)', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'lint/review-machine-route.config.json'), 'utf8'));
  assert.deepEqual(cfg.pendingPhone, []);
});

// --- Lint ---------------------------------------------------------------------

test('lint passes on the converted tree', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'lint/review-machine-route.config.json'), 'utf8'));
  const { violations, files } = lint.runLint(PROJECT_ROOT, cfg);
  assert.ok(files.length > 0, 'expected the lint to walk client files');
  assert.deepEqual(violations, []);
});

test('lint fails on a raw fetch("/api/reviews/document?x") literal', () => {
  const root = makeTree({ 'public/js/fixture.js': "fetch('/api/reviews/document?x');\n" });
  try {
    const { violations } = lint.runLint(root, { localOnly: [], pendingPhone: [] });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].line, 1);
    assert.match(violations[0].reason, /raw review URL/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lint accepts a literal passed to api() and to ReviewTarget.url()', () => {
  const root = makeTree({
    'public/js/ok-api.js': "const a = api('/reviews/ok');\n",
    'public/js/ok-rt.js': "const b = ReviewTarget.url('/api/reviews/x?y=1', m);\n",
    'public/js/ok-builder.js': "const c = CTMFileResolutionClient.buildRawTextUrl(p, f, s, m);\n",
  });
  try {
    const { violations } = lint.runLint(root, { localOnly: [], pendingPhone: [] });
    assert.deepEqual(violations, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lint fails on a stale pendingPhone entry', () => {
  const root = makeTree({ 'public/js/empty.js': 'const x = 1;\n' });
  try {
    const cfg = { localOnly: [], pendingPhone: [{ file: 'public/js/empty.js', line: 4242 }] };
    const { violations } = lint.runLint(root, cfg);
    assert.equal(violations.length, 1);
    assert.match(violations[0].reason, /stale pendingPhone entry/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lint honors a live pendingPhone entry', () => {
  const root = makeTree({ 'public/js/pending.js': "fetch('/api/reviews/document?x');\n" });
  try {
    const cfg = { localOnly: [], pendingPhone: [{ file: 'public/js/pending.js', line: 1 }] };
    const { violations } = lint.runLint(root, cfg);
    assert.deepEqual(violations, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('lint: in reviews.js a review literal used outside api()/ReviewTarget.url() is a violation (e.g. an href)', () => {
  const src = "function f(){ const a = document.createElement('a'); a.href = '/api/reviews/file-raw?project=x'; return a; }";
  const { violations } = lint.lintSource('public/js/reviews.js', src, { localOnly: [], pathBuilders: [], pendingPhone: [] });
  assert.equal(violations.length, 1);
  assert.match(violations[0].reason, /outside api\(\)\/ReviewTarget\.url\(\)/);
});

test('lint: a declared path builder keeps its literal, but every call must be the first argument of api()', () => {
  const cfg = { localOnly: [], pathBuilders: ['buildX'], pendingPhone: [] };
  const builder = "function buildX(o){ return '/reviews/source?' + o; }";
  assert.deepEqual(lint.lintSource('public/js/reviews.js', builder + " async function g(){ return api(buildX('a')); }", cfg).violations, []);
  const misuse = lint.lintSource('public/js/review-pane.js', "function h(){ return fetch(buildX('a')); }", cfg).violations;
  assert.equal(misuse.length, 1);
  assert.match(misuse[0].reason, /path builder result must be the first argument of api\(\)/);
});
