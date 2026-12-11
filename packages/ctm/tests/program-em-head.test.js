'use strict';

// the EM-less program head's reason text and its Resume control, proved against the tree module's
// pure renderer. This block was moved verbatim out of tests/program-groups.test.js (which sits at its
// file-size cap); the requires/helpers below are COPIED from that file's top, never exported from it.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const tree = require('../public/js/core/active-session-tree.js');
const resume = require('../public/js/core/program-em-resume.js');

const meta = (fields) => ({ meta: fields || {} });
const pair = (id, fields) => [id, meta(fields)];
const member = (programId, role, fields) => Object.assign({ program: { id: programId, label: programId + ' label', role: role } }, fields || {});
const deps = (over) => Object.assign({
  bucketOf: (id, s) => s.meta.bucket || 'idle',
  compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
  comparePinned: (a, b) => (a[1].meta.pinOrder || 0) - (b[1].meta.pinOrder || 0),
  isPinned: (s) => s.meta.pinned === true,
}, over || {});

// --- The EM-less head's reason text and its Resume control ---------------------------------
// The predicate itself is proved where it lives (tests/program-close-dialog.test.js): it
// reads the page's own session list, which this pure module never sees. Here it arrives through
// `helpers.programEmStateOf` -- exactly the `pendingGrantErrorOf` seam -- or stands in as the page
// global `programEmStateFor`, the two ways the page can hand it over.
const ESC = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const absentOn = (machine) => () => ({ absent: true, machine: machine });
const grantHelpers = { escHtml: ESC, pendingGrantErrorOf: () => '' };
// The head, captured verbatim before this change: a program chip plus its close control, with
// nothing between them. It is the pin for every state in which the EM is not proven absent.
const R6_HEAD = `<button type="button" class="program-lanes-chip" data-program-id="prg-1" aria-expanded="false" aria-controls="program-lanes-prg-1" onclick="toggleProgramLanes('prg-1', event)" onkeydown="_programChipKeydown(event, 'prg-1')"><span class="program-lanes-arrow" aria-hidden="true">▸</span>2 lanes · <span class="program-lanes-waiting">1 approval waiting</span> · <span class="program-lanes-waiting">1 needs you</span> · 1 running</button><button type="button" class="program-close-btn" data-program-close="prg-1" title="Close this program" aria-label="Close this program">&times;</button>`;

test('an absent EM puts the reason and Resume BETWEEN the chip and the ×', () => {
  const root = { programId: 'prg-1', em: null, counts: { lanes: 2, running: 1, waiting: 0, grants: 0 } };
  const html = tree.programLanesChipHtml(root, false, { escHtml: ESC, programEmStateOf: absentOn('box-a') });

  assert.strictEqual(html,
    `<button type="button" class="program-lanes-chip" data-program-id="prg-1" aria-expanded="false" aria-controls="program-lanes-prg-1" onclick="toggleProgramLanes('prg-1', event)" onkeydown="_programChipKeydown(event, 'prg-1')"><span class="program-lanes-arrow" aria-hidden="true">▸</span>2 lanes · 1 running</button>`
    + `<span class="program-em-missing" title="The program's main session is closed; its lanes keep running. Resume brings it back as the same session.">main session not running</span>`
    + `<button type="button" class="program-resume-btn" data-program-resume="prg-1" data-program-machine="box-a">Resume</button>`
    + `<button type="button" class="program-close-btn" data-program-close="prg-1" title="Close this program" aria-label="Close this program">&times;</button>`,
    'chip, reason, Resume, × -- in that order');

  // A local program names no machine: the attribute is present and empty, so the click posts no
  // `?machine=`.
  const local = tree.programLanesChipHtml(root, false, { escHtml: ESC, programEmStateOf: absentOn('') });
  assert.ok(local.includes('data-program-resume="prg-1" data-program-machine=""'), 'local program: ' + local);
});

test('every dynamic value of the reason block goes through escHtml', () => {
  const root = { programId: 'prg"<&1', em: null, counts: { lanes: 1, running: 0, waiting: 0 } };
  const html = tree.programLanesChipHtml(root, false, { escHtml: ESC, programEmStateOf: absentOn('box"<&a') });

  assert.ok(html.includes('data-program-resume="prg&quot;&lt;&amp;1"'), 'the program id is escaped: ' + html);
  assert.ok(html.includes('data-program-machine="box&quot;&lt;&amp;a"'), 'the machine is escaped');
  assert.ok(!html.includes('prg"<&1'), 'the raw id never reaches the markup');
  assert.ok(!html.includes('box"<&a'), 'the raw machine never reaches the markup');
  assert.ok(html.includes('>main session not running</span>'), 'the reason text is the fixed literal');
});

test('with no resolver, or a predicate that says the EM is there, the head is unchanged', () => {
  const root = { programId: 'prg-1', em: null, counts: { lanes: 2, running: 1, waiting: 1, grants: 1 } };
  assert.strictEqual(tree.programLanesChipHtml(root, false, grantHelpers), R6_HEAD, 'no resolver at all');
  for (const answer of [() => ({ absent: false, machine: '' }), () => null, () => undefined, () => ({})]) {
    assert.strictEqual(tree.programLanesChipHtml(root, false, Object.assign({}, grantHelpers, { programEmStateOf: answer })),
      R6_HEAD, 'the predicate did not prove absence');
  }

  // A program WITH an EM keeps the EM row's own × as its only chrome, whatever the predicate says.
  const emRoot = { programId: 'prg-1', em: ['sess-em', {}], counts: { lanes: 1, running: 0, waiting: 0 } };
  assert.strictEqual(tree.programLanesChipHtml(emRoot, false, Object.assign({}, grantHelpers, { programEmStateOf: absentOn('box-a') })),
    `<button type="button" class="program-lanes-chip" data-program-id="prg-1" aria-expanded="false" aria-controls="program-lanes-prg-1" onclick="toggleProgramLanes('prg-1', event)" onkeydown="_programChipKeydown(event, 'prg-1')"><span class="program-lanes-arrow" aria-hidden="true">▸</span>1 lane</button>`);
});

test('the page global moves the head, and never an EM row\'s chip or a user-group chip', () => {
  // The page hands the predicate over as the global the UI module publishes (active-session-tree-ui.js
  // `window.programEmStateFor`). With it absent -- the state every other node test runs in -- the
  // head is the unchanged one.
  const emLess = tree.buildActiveSessionTree([
    pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
    pair('t2', member('p1', 'tl', { bucket: 'running', order: 2 })),
  ], deps());
  const flattenChips = (out, extra) => tree.flattenActiveSessionTree(out, Object.assign({
    rowHtml: (id, s, ctx) => ctx.chipHtml || '',
    syntheticHeadHtml: (root, ctx) => ctx.chipHtml || '',
    escHtml: ESC,
    jsArg: ESC,
  }, extra || {}));
  const silent = flattenChips(emLess);
  assert.ok(!silent[0].html.includes('program-em-missing'), 'no reason text without a resolver');

  globalThis.programEmStateFor = absentOn('box-a');
  let speaking;
  try {
    speaking = flattenChips(emLess);
  } finally { delete globalThis.programEmStateFor; }
  assert.match(speaking[0].html, /program-em-missing/);
  assert.match(speaking[0].html, /data-program-resume="p1" data-program-machine="box-a"/);

  // An EM row and a user-group head never grow the chrome: the EM row is the program's own row
  // (`r.em` set), and a group chip is built with `emClose: false`.
  const withEm = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', { bucket: 'running', order: 0 })),
    pair('t1', member('p1', 'tl', { bucket: 'running', order: 1 })),
  ], deps());
  const groupTree = { sections: [{ kind: 'bucket', key: 'running', count: 1, roots: [{ kind: 'user-group', groupId: 'g1', counts: { sessions: 1, running: 1, waiting: 0 } }] }] };
  globalThis.programEmStateFor = absentOn('box-a');
  let emRow;
  let groupHead;
  try {
    emRow = flattenChips(withEm);
    // A group is collapsed by default; this case is about the EM chrome, so the group is opened.
    groupHead = flattenChips(groupTree, { groupHeadHtml: (r, ctx) => ctx.chipHtml, groupExpandedMap: { g1: true } });
  } finally { delete globalThis.programEmStateFor; }
  assert.ok(!emRow.some((u) => u.html.includes('program-em-missing') || u.html.includes('data-program-resume')),
    'a program WITH an EM draws neither');
  assert.strictEqual(groupHead.map((u) => u.html).join('|'),
    `<button type="button" class="program-lanes-chip group-chip" data-group-id="g1" aria-expanded="true" aria-controls="group-members-g1" onclick="toggleGroupExpanded('g1', event)" onkeydown="_groupChipKeydown(event, 'g1')"><span class="program-lanes-arrow" aria-hidden="true">▾</span>1 session · 1 running</button>`,
    'the group chip is untouched');
});

// --- The EM-less head is a DOOR — programEmIdFor / openProgramEm ---------------------
// The module publishes its API through
// `module.exports` for this file; the `window.*` half is what public/index.html's inline
// `onclick`/`programEmIdFor` call. Every fixture here is SYNTHETIC (invented ids only: p1, em-1,
// t1, box-a) — no real session, capture or transcript.

test('programEmIdFor returns a row\'s program.emSessionId, from pairs or bare rows', () => {
  const pairRow = ['t1', { meta: { program: { id: 'p1', role: 'tl', emSessionId: 'em-1' } } }];
  const bareMeta = [{ meta: { program: { id: 'p1', role: 'tl', emSessionId: 'em-2' } } }];
  const bareTop = [{ program: { id: 'p1', role: 'tl', emSessionId: 'em-3' } }];

  assert.strictEqual(resume.programEmIdFor('p1', pairRow), 'em-1');
  assert.strictEqual(resume.programEmIdFor('p1', bareMeta), 'em-2');
  assert.strictEqual(resume.programEmIdFor('p1', bareTop), 'em-3');
});

test('the FIRST non-empty emSessionId wins; no match / no stamp / bad input is \'\'', () => {
  const rows = [
    ['t1', { meta: { program: { id: 'p1', role: 'tl', emSessionId: '   ' } } }],
    ['t2', { meta: { program: { id: 'p1', role: 'tl', emSessionId: 'em-9' } } }],
  ];
  assert.strictEqual(resume.programEmIdFor('p1', rows), 'em-9', 'a blank stamp is skipped, not returned');

  assert.strictEqual(resume.programEmIdFor('p1', [['x', { meta: {} }]]), '', 'no program stamp');
  assert.strictEqual(resume.programEmIdFor('p1', [['y', { meta: { program: { id: 'other', emSessionId: 'em-z' } } }]]), '', 'another program');
  assert.strictEqual(resume.programEmIdFor('', rows), '');
  assert.strictEqual(resume.programEmIdFor('p1', null), '');
  assert.strictEqual(resume.programEmIdFor('p1', undefined), '');
  assert.doesNotThrow(() => resume.programEmIdFor('p1', [null, 7, ['z']]));
});

test('emId in the map -> sessionItemClick(emId, event) once and \'opened\'', () => {
  const event = { kind: 'click' };
  const clicks = [];
  const sessions = new Map([['em-b', {}]]);
  const entries = [['em-b', { meta: { program: { id: 'p-b', role: 'em', emSessionId: 'em-b' } } }]];
  const result = resume.openProgramEm('p-b', event, {
    sessions: sessions,
    entries: entries,
    click: (id, ev) => clicks.push([id, ev]),
    request: () => { throw new Error('present id must not request a list'); },
    subscribe: () => { throw new Error('present id must not subscribe'); },
  });
  assert.strictEqual(result, 'opened');
  assert.deepStrictEqual(clicks, [['em-b', event]], 'the click ran once, with the event');
});

test('an unknown program id never opens and never requests -> \'none\'', () => {
  const result = resume.openProgramEm('p-missing', {}, {
    sessions: new Map(),
    entries: [['t1', { meta: { program: { id: 'p-other', emSessionId: 'em-1' } } }]],
    click: () => { throw new Error('no click without an id'); },
    request: () => { throw new Error('no request without an id'); },
  });
  assert.strictEqual(result, 'none');
  assert.strictEqual(resume.openProgramEm('', {}, {}), 'none');
});

// The smallest fake timer hub: openProgramEm only ever calls setInterval/clearInterval (through the
// injected `subscribe`) and setTimeout/clearTimeout (its own 10 s deadline).
function fakeTimers() {
  const timeouts = new Map();
  const intervals = new Map();
  let seq = 0;
  return {
    timeouts, intervals,
    setTimeout: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timeouts.delete(id); },
    setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    fireTimeouts: () => { for (const [id, t] of Array.from(timeouts)) { timeouts.delete(id); t.fn(); } },
  };
}

test('absent emId asks for ONE list, then a frame opens it (within the deadline)', () => {
  const requests = [];
  const clicks = [];
  const sessions = new Map(); // the EM row is NOT in the map yet
  const entries = [['t1', { meta: { program: { id: 'p-c1', role: 'tl', emSessionId: 'em-c1' } } }]];
  let check = null;
  let unsubscribed = false;
  const timers = fakeTimers();

  const result = resume.openProgramEm('p-c1', {}, {
    sessions: sessions,
    entries: entries,
    click: (id, ev) => clicks.push([id, ev]),
    request: (id) => requests.push(id),
    subscribe: (fn) => { check = fn; return () => { unsubscribed = true; }; },
    timers: timers,
  });

  assert.strictEqual(result, 'requested');
  assert.deepStrictEqual(requests, ['em-c1'], 'exactly one list request, naming the id it waits for');
  assert.strictEqual(typeof check, 'function', 'frames are watched');
  assert.strictEqual(clicks.length, 0, 'nothing opens before the frame arrives');
  assert.strictEqual(timers.timeouts.size, 1, 'one 10 s deadline is armed');

  // The arriving frame carries the id -> the check opens it and disarms.
  sessions.set('em-c1', {});
  assert.strictEqual(check(), true, 'the watcher saw the frame');
  assert.deepStrictEqual(clicks.map((c) => c[0]), ['em-c1']);
  assert.strictEqual(unsubscribed, true, 'the watcher is released');
  assert.strictEqual(timers.timeouts.size, 0, 'the deadline is cleared');
});

test('no frame -> no open, no second request; the deadline releases the program', () => {
  const requests = [];
  const clicks = [];
  const sessions = new Map();
  const entries = [['t1', { meta: { program: { id: 'p-c2', role: 'tl', emSessionId: 'em-c2' } } }]];
  const timers = fakeTimers();
  const deps = {
    sessions: sessions,
    entries: entries,
    click: (id) => clicks.push(id),
    request: (id) => requests.push(id),
    subscribe: () => () => {},
    timers: timers,
  };

  assert.strictEqual(resume.openProgramEm('p-c2', {}, deps), 'requested');
  // A second click while the first open is pending: still one request (single flight).
  assert.strictEqual(resume.openProgramEm('p-c2', {}, deps), 'requested');
  assert.deepStrictEqual(requests, ['em-c2'], 'the pending open is never asked for twice');

  timers.fireTimeouts(); // the 10 s deadline passes with no frame
  assert.strictEqual(clicks.length, 0, 'nothing opened');

  // The pending open is released: a fresh click starts a NEW request.
  assert.strictEqual(resume.openProgramEm('p-c2', {}, deps), 'requested');
  assert.deepStrictEqual(requests, ['em-c2', 'em-c2'], 'released, so a new open may ask again');
  timers.fireTimeouts();
});

test('public/index.html renders the door with role/tabindex, the em id and the onclick', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('role="button" tabindex="0" title="Open main session"'), 'the door is a keyboard-reachable button');
  assert.ok(html.includes('data-program-em-id="${escHtml(emId)}"'), 'the em id rides an escaped data attribute');
  assert.ok(html.includes('onclick="openProgramEm(\'${activeSessionJsArg(root.programId)}\', event)"'), 'the program id rides the escaped onclick');
  // Both interpolations go through the page's escapers; the raw forms never appear.
  assert.ok(!html.includes('data-program-em-id="${emId}"'), 'the em id is escaped, never raw');
  assert.ok(!html.includes('onclick="openProgramEm(\'${root.programId}\', event)"'), 'the program id is escaped, never raw');
  // The door is only emitted when an id is known (`emId ?` ... `: ''`).
  assert.match(html, /const door = emId \? ` role="button"/, 'no id, no door');
});

test('a click bubbling from a head control (lanes chip) never opens the EM', () => {
  // The inline onclick sits on `.session-item.program-head`, which CONTAINS the lanes chip and the close
  // ×. A click on one of those bubbles up to the head; the guard must make the door ignore it.
  const clicks = [];
  const requests = [];
  const target = { closest: (selector) => (String(selector).includes('program-lanes-chip') ? {} : null) };
  const result = resume.openProgramEm('p-bub', { target: target }, {
    sessions: new Map([['em-bub', {}]]), // the EM IS in the map -- without the guard this would open
    entries: [['em-bub', { meta: { program: { id: 'p-bub', role: 'em', emSessionId: 'em-bub' } } }]],
    click: (id) => clicks.push(id),
    request: (id) => requests.push(id),
  });
  assert.strictEqual(result, 'none', 'the control owns the click, not the door');
  assert.deepStrictEqual(clicks, [], 'no session was opened');
  assert.deepStrictEqual(requests, [], 'no list was requested');

  // A click on the head ITSELF (target not inside a control) still opens.
  const plainTarget = { closest: () => null };
  const opened = resume.openProgramEm('p-bub2', { target: plainTarget }, {
    sessions: new Map([['em-bub2', {}]]),
    entries: [['em-bub2', { meta: { program: { id: 'p-bub2', role: 'em', emSessionId: 'em-bub2' } } }]],
    click: (id) => clicks.push(id),
    request: () => {},
  });
  assert.strictEqual(opened, 'opened');
});
