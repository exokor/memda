'use strict';

// @test-inputs: ../public/js/core/program-groups.js ../public/js/core/active-session-tree.js ../public/js/core/active-session-groups.js ../public/index.html

// The row-status rule, its wiring and the rendered row.
//
// The bug: EM rows showed a lanes chip that said lanes were running
// ("4 lanes · 2 running") while the status cell on the same row read "Idle" — the chip reads the
// program's lanes, the status cell read only the EM session's own verdict. The fix adds the ONE rule
// (`programRowDisplayStatus`) and moves the chip's tally into it (`programLaneCounts`), then wires the
// EM row's status cell, dot and 3 s refresh to it in public/index.html. These tests pin the rule, the
// chip/rule agreement over generated trees and the rendered web row.
//
// Tier: unit. The tree is a pure module; `entries` are the renderer's `[id, session]` pairs with the
// session's data under `.meta`, exactly the wire payload carries it. The web-row tests slice the frozen
// `_activeSessionRowHtml` / `refreshSessionStatusTags` source out of public/index.html (the technique
// tests/active-session-groups.test.js already uses at :323 and :1283) and run them under a small vm.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const programGroups = require('../public/js/core/program-groups.js');
const tree = require('../public/js/core/active-session-tree.js');

const rule = programGroups.programRowDisplayStatus;
const laneCounts = programGroups.programLaneCounts;
const TEXT = programGroups.PROGRAM_ROW_STATUS_TEXT;

// ────────────────────────────────────────────────────────────────────────────────────────────────
// The table, the plain-Idle exclusions and the coercion
// ────────────────────────────────────────────────────────────────────────────────────────────────

const IDLE = { cls: 'idle', text: 'Idle' };

test('grants > 0 wins -- "To approve" / waiting, with the grant-count title', () => {
  const shown = rule(IDLE, { lanes: 4, running: 2, waiting: 0, grants: 1 });
  assert.deepStrictEqual(shown, {
    cls: 'waiting', bucket: 'waiting', text: 'To approve',
    title: 'Main session idle · 1 grant waiting for you', source: 'program-lanes',
  });
  assert.strictEqual(rule(IDLE, { lanes: 4, running: 2, grants: 3 }).title, 'Main session idle · 3 grants waiting for you');
  // grants outranks a waiting lane and a running lane (the chip's own order)
  assert.strictEqual(rule(IDLE, { lanes: 4, running: 1, waiting: 1, grants: 2 }).text, 'To approve');
});

test('waiting lanes -- "Lane needs you" (1) / "Lanes need you" (>1), W of L title', () => {
  assert.deepStrictEqual(rule(IDLE, { lanes: 4, running: 0, waiting: 1 }), {
    cls: 'waiting', bucket: 'waiting', text: 'Lane needs you',
    title: 'Main session idle · 1 of 4 lanes need you', source: 'program-lanes',
  });
  assert.strictEqual(rule(IDLE, { lanes: 5, waiting: 3 }).text, 'Lanes need you');
  assert.strictEqual(rule(IDLE, { lanes: 5, waiting: 3 }).title, 'Main session idle · 3 of 5 lanes need you');
  // waiting outranks running
  assert.strictEqual(rule(IDLE, { lanes: 4, running: 3, waiting: 1 }).text, 'Lane needs you');
});

test('running lanes -- "Lane running" (1) / "Lanes running" (>1), R of L title', () => {
  assert.deepStrictEqual(rule(IDLE, { lanes: 4, running: 2, waiting: 0 }), {
    cls: 'running', bucket: 'running', text: 'Lanes running',
    title: 'Main session idle · 2 of 4 lanes running', source: 'program-lanes',
  });
  assert.strictEqual(rule(IDLE, { lanes: 1, running: 1 }).text, 'Lane running');
  assert.strictEqual(rule(IDLE, { lanes: 1, running: 1 }).title, 'Main session idle · 1 of 1 lanes running');
});

test('a title never says "N of M" with M < N (an ended lane still running)', () => {
  // lanes counts OPEN lanes; an ended-but-still-listed running lane is not open, so running can exceed
  // lanes. The title uses Math.max(lanes, running + waiting) so it can never read "3 of 2".
  const shown = rule(IDLE, { lanes: 2, running: 3, waiting: 0 });
  assert.strictEqual(shown.title, 'Main session idle · 3 of 3 lanes running');
  const shown2 = rule(IDLE, { lanes: 1, running: 0, waiting: 2 });
  assert.strictEqual(shown2.title, 'Main session idle · 2 of 2 lanes need you');
});

test('no lanes running / waiting / grants -> null (render own Idle unchanged)', () => {
  assert.strictEqual(rule(IDLE, { lanes: 4, running: 0, waiting: 0 }), null);
  assert.strictEqual(rule(IDLE, { lanes: 4 }), null);
  assert.strictEqual(rule(IDLE, {}), null);
  assert.strictEqual(rule(IDLE, null), null);
});

test('every excluded own state returns null -- only PLAIN Idle (cls idle + text Idle) aggregates', () => {
  const excluded = [
    { cls: 'stale', text: 'Stale' },
    { cls: 'exited', text: 'Exited' },
    { cls: 'waiting', text: 'Stalled' },        // stalled renders cls waiting, text Stalled
    { cls: 'idle', text: 'Unknown' },           // unknown keeps cls idle but a distinct text
    { cls: 'resuming', text: 'Resuming' },
    { cls: 'running', text: 'Running' },
    { cls: 'waiting', text: 'Needs You' },
    { cls: 'idle', text: 'Sending…' },     // the optimistic send pill
    { cls: 'idle', text: 'bg agent' },          // a background-work badge text
    { cls: 'idle', text: 'Looping 12s' },       // the looping badge
  ];
  const counts = { lanes: 9, running: 9, waiting: 9, grants: 9 };
  for (const own of excluded) {
    assert.strictEqual(rule(own, counts), null, `own ${own.cls}/${own.text} must NOT aggregate`);
  }
});

test('never throws on null / {} / non-numeric inputs', () => {
  assert.doesNotThrow(() => rule(null, null));
  assert.strictEqual(rule(null, { running: 2 }), null);
  assert.strictEqual(rule({}, { running: 2 }), null);
  assert.strictEqual(rule(undefined, undefined), null);
  assert.strictEqual(rule(IDLE, undefined), null);
  // non-numeric counts coerce to 0, exactly as containerChipHtml reads them
  assert.strictEqual(rule(IDLE, { lanes: 'x', running: 'y', waiting: 'z', grants: 'w' }), null);
  assert.strictEqual(rule(IDLE, { running: '3' }).text, 'Lanes running');
  assert.strictEqual(rule(IDLE, { running: 2.9 }).text, 'Lanes running');
  assert.strictEqual(rule(IDLE, { running: -5 }), null);
  assert.strictEqual(rule(IDLE, { grants: '2' }).text, 'To approve');
});

test('PROGRAM_ROW_STATUS_TEXT is frozen and carries the five labels', () => {
  assert.ok(Object.isFrozen(TEXT));
  assert.deepStrictEqual({ ...TEXT }, {
    grants: 'To approve',
    waitingOne: 'Lane needs you', waitingMany: 'Lanes need you',
    runningOne: 'Lane running', runningMany: 'Lanes running',
  });
});

// ────────────────────────────────────────────────────────────────────────────────────────────────
// `programLaneCounts` equals the loop it replaced, on the tree fixtures
// ────────────────────────────────────────────────────────────────────────────────────────────────

const pair = (id, fields) => [id, { id, meta: fields || {} }];
const member = (programId, role, fields) => Object.assign({ program: { id: programId, label: programId + ' label', role: role } }, fields || {});
const deps = (over) => Object.assign({
  bucketOf: (id, s) => s.meta.bucket || 'idle',
  compareRows: (a, b) => (a[1].meta.order || 0) - (b[1].meta.order || 0),
  isPinned: (s) => s.meta.pinned === true,
}, over || {});
const programRoot = (out) => out.sections.flatMap((section) => section.roots).find((root) => root.kind === 'program');

test('programLaneCounts reproduces the old running/waiting loop byte for byte', () => {
  const out = tree.buildActiveSessionTree([
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: { id: 'p1', role: 'tl' }, bucket: 'running', order: 1 }),
    pair('t2', { program: { id: 'p1', role: 'tl' }, bucket: 'running', order: 2 }),
    pair('t3', { program: { id: 'p1', role: 'tl' }, bucket: 'waiting', order: 3 }),
    pair('t4', { program: { id: 'p1', role: 'tl', ended: true }, bucket: 'idle', order: 4 }),
  ], deps());
  const root = programRoot(out);
  // the tree's own counts are the function's output
  assert.deepStrictEqual(root.counts, { lanes: 3, running: 2, waiting: 1 });

  // an independent re-implementation of the OLD loop over the same rows
  const laneRows = [];
  for (const lane of root.lanes) if (lane.tl) laneRows.push(lane.tl);
  let running = 0, waiting = 0;
  for (const tl of laneRows) {
    const bucket = deps().bucketOf(tl.id, tl.session);
    if (bucket === 'running') running += 1;
    else if (bucket === 'waiting') waiting += 1;
  }
  assert.deepStrictEqual(laneCounts(laneRows, (id, s) => deps().bucketOf(id, s)), { running, waiting });
});

test('programLaneCounts ignores non-matching buckets and tolerates junk rows', () => {
  const rows = [
    { id: 'a', session: { meta: { bucket: 'running' } } },
    { id: 'b', session: { meta: { bucket: 'waiting' } } },
    { id: 'c', session: { meta: { bucket: 'resuming' } } },
    { id: 'd', session: { meta: { bucket: 'exited' } } },
  ];
  const bucketOf = (id, s) => s.meta.bucket;
  assert.deepStrictEqual(laneCounts(rows, bucketOf), { running: 1, waiting: 1 });
  assert.deepStrictEqual(laneCounts([], bucketOf), { running: 0, waiting: 0 });
  assert.deepStrictEqual(laneCounts(null, bucketOf), { running: 0, waiting: 0 });
  assert.deepStrictEqual(laneCounts([null, undefined, 5], bucketOf), { running: 0, waiting: 0 });
  // no bucketOf -> nothing counts, never throws
  assert.deepStrictEqual(laneCounts(rows, null), { running: 0, waiting: 0 });
});

// ────────────────────────────────────────────────────────────────────────────────────────────────
// The chip/rule agreement meta-test over generated trees
// ────────────────────────────────────────────────────────────────────────────────────────────────

const EM_OWN = {
  'idle': { cls: 'idle', text: 'Idle' },
  'running': { cls: 'running', text: 'Running' },
  'waiting': { cls: 'waiting', text: 'Needs You' },
  'exited': { cls: 'exited', text: 'Exited' },
  'stale': { cls: 'stale', text: 'Stale' },
};
const LANE_BUCKETS = ['running', 'waiting', 'idle', 'resuming'];

// Parse the numbers the chip's own text renders, so the agreement is asserted against the CHIP TEXT,
// not only against the counts object the two read.
function chipCountsFromText(html) {
  const text = html.replace(/<[^>]*>/g, '').replace(/[▸▾]/g, '');
  const out = { lanes: 0, running: 0, waiting: 0, grants: 0 };
  const m = text.match(/(\d+)\s+lanes?/);
  if (m) out.lanes = Number(m[1]);
  const g = text.match(/(\d+)\s+approvals? waiting/);
  if (g) out.grants = Number(g[1]);
  const w = text.match(/(\d+)\s+needs you/);
  if (w) out.waiting = Number(w[1]);
  const r = text.match(/(\d+)\s+running/);
  if (r) out.running = Number(r[1]);
  return out;
}

// Every combination: EM own x 0..3 lanes x each lane's bucket x grants 0/1 (about 850 leaves).
function* combinations() {
  const laneCountOptions = [0, 1, 2, 3];
  for (const ownKey of Object.keys(EM_OWN)) {
    for (const n of laneCountOptions) {
      // 4^n lane-bucket tuples
      const tuples = [[]];
      for (let i = 0; i < n; i += 1) {
        const next = [];
        for (const t of tuples) for (const b of LANE_BUCKETS) next.push(t.concat([b]));
        tuples.length = 0;
        tuples.push(...next);
      }
      for (const tuple of tuples) {
        for (const grants of [0, 1]) yield { ownKey, tuple, grants };
      }
    }
  }
}

test('the chip and the row status agree over every generated combination', () => {
  let checked = 0;
  let derived = 0;
  for (const { ownKey, tuple, grants } of combinations()) {
    const entries = [pair('em', member('p1', 'em', { order: 0 }))];
    tuple.forEach((bucket, i) => {
      entries.push(pair('t' + i, { program: { id: 'p1', label: 'p1 label', role: 'tl' }, bucket, order: i + 1 }));
    });
    const out = tree.buildActiveSessionTree(entries, deps({ pendingGrantsOf: () => grants }));
    const root = programRoot(out);
    assert.ok(root, 'the program formed one root');
    const chip = chipCountsFromText(tree.programLanesChipHtml(root, false, {}));
    // The chip and the counts object read one source; the text must state the same numbers.
    assert.strictEqual(chip.running, root.counts.running, 'chip running == counts.running');
    assert.strictEqual(chip.waiting, root.counts.waiting, 'chip waiting == counts.waiting');
    if (grants > 0) assert.strictEqual(chip.grants, root.counts.grants, 'chip grants == counts.grants');

    const own = EM_OWN[ownKey];
    const shown = rule(own, root.counts);
    checked += 1;
    if (own.cls !== 'idle' || own.text !== 'Idle') {
      assert.strictEqual(shown, null, `${ownKey}: a non-plain-Idle EM never aggregates`);
      continue;
    }
    // Plain Idle: the derived text must MATCH the chip's own numbers, never read "Idle".
    const wantCls = root.counts.grants > 0 || root.counts.waiting > 0
      ? 'waiting'
      : (root.counts.running > 0 ? 'running' : null);
    if (wantCls === null) {
      assert.strictEqual(shown, null, 'no lane work -> own Idle');
      continue;
    }
    derived += 1;
    assert.ok(shown, 'a plain-Idle EM with lane work derives a status');
    assert.strictEqual(shown.cls, wantCls, 'derived bucket follows grants > waiting > running');
    assert.notStrictEqual(shown.text, 'Idle');
    if (chip.grants > 0) assert.strictEqual(shown.text, TEXT.grants);
    else if (chip.waiting > 0) assert.strictEqual(shown.text, chip.waiting === 1 ? TEXT.waitingOne : TEXT.waitingMany);
    else if (chip.running > 0) assert.strictEqual(shown.text, chip.running === 1 ? TEXT.runningOne : TEXT.runningMany);
  }
  assert.ok(checked > 800, `expected the WHOLE combination space, got only ${checked}`);
  assert.ok(derived > 100, `expected a healthy number of derived rows, got ${derived}`);
});

// ────────────────────────────────────────────────────────────────────────────────────────────────
// The rendered web row
// ────────────────────────────────────────────────────────────────────────────────────────────────

const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start > -1, `expected function ${name} in public/index.html`);
  const end = src.indexOf('\nfunction ', start + 1);
  assert.ok(end > start, `expected the closing of function ${name}`);
  return src.slice(start, end);
}

const escHtml = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The standard fixture: one EM (plain Idle) + 4 lanes, 2 running. `machine`/`machineName` are the hub's
// stamp on a box row; set `box: true` to relay them the way the hub view does.
function i1Entries({ box = false } = {}) {
  const lane = (id, bucket, order) => {
    const meta = { program: { id: 'p1', label: 'example-program', role: 'tl' }, bucket, order };
    if (box) { meta.machine = 'box-1'; meta.machineName = 'box-1'; }
    return pair(id, meta);
  };
  const emMeta = { program: { id: 'p1', label: 'example-program', role: 'em' }, order: 0 };
  if (box) { emMeta.machine = 'box-1'; emMeta.machineName = 'box-1'; }
  return [
    pair('em', emMeta),
    lane('t1', 'running', 1),
    lane('t2', 'running', 2),
    lane('t3', 'idle', 3),
    lane('t4', 'idle', 4),
  ];
}

// A vm sandbox with the globals _activeSessionRowHtml / refreshSessionStatusTags read, plus the REAL
// programRowDisplayStatus (the rule under test) and a real memo Map. `statusById` decides what
// getSessionStatus returns per id; everything the row template calls that this change does not touch is
// a passthrough stub.
function makeSandbox({ statusById, outputAtMs = () => Date.now(), sort = 'by_activity' } = {}) {
  const sandbox = {
    ACTIVE_TREE_MAX_INDENT_DEPTH: tree.ACTIVE_TREE_MAX_INDENT_DEPTH,
    programRowDisplayStatus: rule,
    programLaneCounts: laneCounts,
    _programRowCountsByEmId: new Map(),
    _sessionStatusRowIndex: new Map(),
    state: { activeTab: null, sessions: new Map() },
    currentActiveSort: sort,
    escHtml,
    statusTagClasses: (st) => 'status-tag ' + st.cls,
    getSessionStatus: (s) => statusById[(s && s.meta && s.meta.__id) || (s && s.id)] || { cls: 'idle', text: 'Idle' },
    activeSessionAgentOutputAtMs: outputAtMs,
    activeSessionDisplayLabel: () => 'example-program',
    _clientAgentTypeForSession: () => 'claude',
    AGENT_LABELS: { claude: 'Claude' },
    _isWorkerSession: () => false,
    providerIconSvg: () => '<svg class="ic"></svg>',
    activeSessionJsArg: (v) => String(v),
    sessionLifecycleView: (s) => ({ pinned: !!(s && s.meta && s.meta.pinned) }),
    activeSessionBranchBadge: () => '', machineChipHtml: () => '', activeSessionForkBadge: () => '',
    worktreeAttentionBadge: () => '', sessionOwnerChipHtml: () => '', sessionLifecycleChipHtml: () => '',
    sessionMemoryChipHtml: () => '', highlightActiveLabel: (l) => escHtml(l), relabelProgramRowHtml: (html) => html,
    _syncStreamTooltipStatus: () => {},
    _indexedSessionStatusNode: () => null,
    _indexedSessionStatusNodes: () => [],
    refreshSessionTabStatusClasses: () => false,
    scheduleStatusSensitiveSessionListRender: () => { sandbox.__renders = (sandbox.__renders || 0) + 1; },
    _activeHeaderCountEntries: null,
    syncActiveHeaderCounts: () => {},
    document: { getElementById: () => ({ querySelector: () => null }) },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    sliceFunction(INDEX_SOURCE, '_activeSessionRowHtml') + '\n' + sliceFunction(INDEX_SOURCE, 'refreshSessionStatusTags'),
    sandbox, { filename: 'index.html#row' },
  );
  vm.runInContext('this.rowHtml = _activeSessionRowHtml; this.refresh = refreshSessionStatusTags;', sandbox);
  return sandbox;
}

// Render the EM row exactly the way the page does: build the tree, flatten it with the real row
// template as the row builder (so ctx.programRoot + chipHtml are the page's own).
function renderEmRow(sandbox, entries) {
  const sessions = new Map(entries.map(([id, s]) => [id, Object.assign({ id }, s)]));
  sandbox.state.sessions = sessions;
  const out = tree.buildActiveSessionTree(entries, deps({ pendingGrantsOf: () => 0 }));
  const units = tree.flattenActiveSessionTree(out, {
    rowHtml: (id, s, ctx) => sandbox.rowHtml(id, s, ctx),
    escHtml, expandedMap: {}, groupExpandedMap: {}, filtering: false, activeId: null,
  });
  const unit = units.find((u) => u.key === 'sess:em');
  assert.ok(unit, 'the EM row rendered');
  return { html: unit.html, root: programRoot(out) };
}

// Pull the ONE status-tag span out of a row: its class list, attributes and text.
function parseStatusTag(html) {
  const m = html.match(/<span class="(status-tag[^"]*)"([^>]*)>([^<]*)<\/span>/);
  assert.ok(m, 'the row carries a status-tag span');
  const attrs = m[2] || '';
  const title = (attrs.match(/title="([^"]*)"/) || [])[1] || '';
  const rowStatus = (attrs.match(/data-row-status="([^"]*)"/) || [])[1] || '';
  return { classes: m[1].split(/\s+/).filter(Boolean), text: m[3], title, rowStatus, raw: m[0] };
}

test('the EM row reads "Lanes running" with running/program-rollup, running class, own bucket kept', () => {
  const sandbox = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } });
  const { html } = renderEmRow(sandbox, i1Entries());
  const tag = parseStatusTag(html);
  assert.strictEqual(tag.text, 'Lanes running');
  assert.ok(tag.classes.includes('running'), `classes: ${tag.classes.join(' ')}`);
  assert.ok(tag.classes.includes('program-rollup'), 'carries the program-rollup marker');
  assert.strictEqual(tag.rowStatus, 'program-lanes');
  assert.match(tag.title, /2 of 4 lanes running/);
  // ...and no bare Idle anywhere on the row's status cell
  assert.doesNotMatch(tag.raw, /\bIdle\b/);
  // the row keeps its OWN bucket attribute and adds the display one
  assert.match(html, /class="session-group[^"]*" data-session-id="em" data-status-bucket="idle" data-display-bucket="running"/);
  assert.match(html, /class="session-item [^"]*running[^"]*" data-session-id="em"[^>]*data-status-bucket="idle" data-display-bucket="running"/);
  // the chip on the same row states the same numbers
  assert.match(html, /4 lanes · 2 running/);
});

test('the hub view of the same fixture (box rows) renders the identical derived status', () => {
  const sandbox = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } });
  const local = renderEmRow(sandbox, i1Entries());
  const boxed = renderEmRow(makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } }), i1Entries({ box: true }));
  const a = parseStatusTag(local.html), b = parseStatusTag(boxed.html);
  assert.deepStrictEqual(b, a, 'a row carrying machine/machineName renders the same derived status');
  assert.match(boxed.html, /4 lanes · 2 running/);
  // The box row must carry the SAME derived status as the local row, not merely agree with another row.
  assert.strictEqual(b.text, 'Lanes running', 'the hub/box view derives the same label as the local view');
  assert.ok(b.classes.includes('running') && b.classes.includes('program-rollup'), 'box row keeps the derived classes');
  assert.match(boxed.html, /data-status-bucket="idle"/);
});

test('a plain-Idle EM with NO lane work keeps its own Idle tag (no derived status)', () => {
  const sandbox = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } });
  const entries = [pair('em', member('p1', 'em', { order: 0 })), pair('t1', { program: { id: 'p1', role: 'tl' }, bucket: 'idle', order: 1 })];
  const { html } = renderEmRow(sandbox, entries);
  const tag = parseStatusTag(html);
  assert.strictEqual(tag.text, 'Idle');
  assert.ok(!tag.classes.includes('program-rollup'));
  assert.strictEqual(tag.rowStatus, '');
  assert.match(html, /data-display-bucket="idle"/);
});

test('a derived status ignores the 24 h isStale rule (tag stays, no stale class)', () => {
  // 25 h without agent output -> isStale true; without the fix the tag would be hidden entirely.
  const sandbox = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } }, outputAtMs: () => 0 });
  const { html } = renderEmRow(sandbox, i1Entries());
  const tag = parseStatusTag(html);
  assert.strictEqual(tag.text, 'Lanes running');
  assert.doesNotMatch(html, /session-item [^"]*\bstale\b/);
});

test('an EM whose OWN status is Running keeps "Running" (no rollup, no derived label)', () => {
  const sandbox = makeSandbox({ statusById: { em: { cls: 'running', text: 'Running' } } });
  const { html } = renderEmRow(sandbox, i1Entries());
  const tag = parseStatusTag(html);
  assert.strictEqual(tag.text, 'Running');
  assert.ok(tag.classes.includes('running'));
  assert.ok(!tag.classes.includes('program-rollup'), 'an own-active EM never shows the derived marker');
  assert.strictEqual(tag.rowStatus, '');
  assert.doesNotMatch(html, /session-attention-dismiss/);
});

test('an EM whose OWN status is Needs You keeps its label and shows Dismiss; a DERIVED waiting never does', () => {
  // own Needs You -> own label + Dismiss
  const ownWait = makeSandbox({ statusById: { em: { cls: 'waiting', text: 'Needs You' } } });
  const ownHtml = renderEmRow(ownWait, i1Entries()).html;
  assert.strictEqual(parseStatusTag(ownHtml).text, 'Needs You');
  assert.match(ownHtml, /session-attention-dismiss/);

  // own Idle but a lane WAITS -> derived "Lane needs you", and NO Dismiss
  const entries = [
    pair('em', member('p1', 'em', { order: 0 })),
    pair('t1', { program: { id: 'p1', role: 'tl' }, bucket: 'waiting', order: 1 }),
    pair('t2', { program: { id: 'p1', role: 'tl' }, bucket: 'running', order: 2 }),
  ];
  const derived = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } });
  const derivedHtml = renderEmRow(derived, entries).html;
  const tag = parseStatusTag(derivedHtml);
  assert.strictEqual(tag.text, 'Lane needs you');
  assert.ok(tag.classes.includes('waiting'));
  assert.strictEqual(tag.rowStatus, 'program-lanes');
  assert.doesNotMatch(derivedHtml, /session-attention-dismiss/, 'a derived waiting offers no Dismiss');
  assert.match(derivedHtml, /data-status-bucket="idle" data-display-bucket="waiting"/);
});

test('the 3 s refresh leaves the derived tag untouched and schedules NO list render', () => {
  const sandbox = makeSandbox({ statusById: { em: { cls: 'idle', text: 'Idle' } } });
  const { html } = renderEmRow(sandbox, i1Entries());
  const tag = parseStatusTag(html);

  // Build a fake .status-tag element from the RENDERED tag, so the refresh runs against exactly the
  // classes/text the render wrote.
  const classSet = new Set(tag.classes);
  const fakeTag = {
    textContent: tag.text, title: tag.title, dataset: {},
    get className() { return [...classSet].join(' '); },
    set className(v) { classSet.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c)); },
    classList: {
      contains: (c) => classSet.has(c),
      toggle: (c, on) => { if (on) classSet.add(c); else classSet.delete(c); },
      add: (c) => classSet.add(c), remove: (c) => classSet.delete(c),
    },
  };
  const itemClasses = new Set(['session-item', 'running']);
  const fakeEl = {
    dataset: { sessionId: 'em' },
    // The sweep reads the row's OWN status tag with `.status-tag:not([data-owner-ask-count])`
    // (the open-ask count chip shares the class). This fixture carries NO ask chip, so match the selector's
    // `.status-tag` prefix — the double must model the same element the page's own selector resolves to.
    querySelector: (sel) => (String(sel).startsWith('.status-tag') ? fakeTag : null),
    classList: { toggle: (c, on) => { if (on) itemClasses.add(c); else itemClasses.delete(c); }, contains: (c) => itemClasses.has(c) },
    closest: () => null,
  };
  sandbox._indexedSessionStatusNode = () => fakeEl;
  sandbox._indexedSessionStatusNodes = () => [fakeEl];

  // the memo the render filled, and the session the refresh reads
  assert.ok(sandbox._programRowCountsByEmId.get('em'), 'the render filled the per-render memo');

  const before = { cls: fakeTag.className, text: fakeTag.textContent, title: fakeTag.title };
  const changed = sandbox.refresh({ sessionId: 'em' });
  assert.strictEqual(changed, false, 'no class/text change -> the tick reports no change');
  assert.strictEqual(fakeTag.className, before.cls, 'the tag classes are unchanged');
  assert.strictEqual(fakeTag.textContent, before.text, 'the tag text is unchanged');
  assert.strictEqual(sandbox.__renders || 0, 0, 'no list render was scheduled (no render loop)');
});

// The in-place patch branch (sort modes other than By activity patch the tag instead of
// re-rendering): when the EM's own state flips from Needs You to plain Idle while its lanes run, the
// tag becomes the DERIVED "Lanes running" (program-rollup class, data-row-status) and the row's
// `data-status-bucket` stays the session's OWN status -- only `data-display-bucket` follows the display.
test('an in-place class flip to a derived status keeps data-status-bucket = own, display bucket = derived', () => {
  const statusById = { em: { cls: 'waiting', text: 'Needs You' } };
  const sandbox = makeSandbox({ statusById, sort: 'tab_order' });
  const { html } = renderEmRow(sandbox, i1Entries());
  const tag = parseStatusTag(html);
  assert.equal(tag.text, 'Needs You', 'own Needs You renders its own label');
  const classSet = new Set(tag.classes);
  const fakeTag = {
    textContent: tag.text, title: tag.title, dataset: {},
    get className() { return [...classSet].join(' '); },
    set className(v) { classSet.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c)); },
    classList: { contains: (c) => classSet.has(c) },
  };
  const itemClasses = new Set(['session-item']);
  const group = { dataset: { statusBucket: 'waiting' } };
  const fakeEl = {
    dataset: { sessionId: 'em', statusBucket: 'waiting' },
    // The sweep reads the row's OWN status tag with `.status-tag:not([data-owner-ask-count])`
    // (the open-ask count chip shares the class). This fixture carries NO ask chip, so match the selector's
    // `.status-tag` prefix — the double must model the same element the page's own selector resolves to.
    querySelector: (sel) => (String(sel).startsWith('.status-tag') ? fakeTag : null),
    classList: { toggle: (c, on) => { if (on) itemClasses.add(c); else itemClasses.delete(c); }, contains: (c) => itemClasses.has(c) },
    closest: () => group,
  };
  sandbox._indexedSessionStatusNode = () => fakeEl;
  statusById.em = { cls: 'idle', text: 'Idle' };
  sandbox.refresh({ sessionId: 'em' });
  assert.equal(fakeTag.textContent, 'Lanes running');
  assert.ok(classSet.has('running') && classSet.has('program-rollup'), 'derived tag carries running + program-rollup');
  assert.equal(fakeTag.dataset.rowStatus, 'program-lanes');
  assert.ok(itemClasses.has('running'), 'the dot follows the displayed class');
  assert.equal(fakeEl.dataset.statusBucket, 'idle', 'data-status-bucket stays the OWN status');
  assert.equal(fakeEl.dataset.displayBucket, 'running');
  assert.equal(group.dataset.statusBucket, 'idle');
  assert.equal(group.dataset.displayBucket, 'running');
});

// A row that holds an open ASK draws an ask-count chip
// (`<span class="status-tag waiting" data-owner-ask-count="1">N asks</span>`) BEFORE its own status tag
// so the 3 s sweep must resolve the status tag via `.status-tag:not([data-owner-ask-count])` and leave the
// chip's count alone. Mirrors the real row order (`...${ownerQuestionChip}${statusTag}...`); a regression
// back to `.status-tag` patches the chip instead, and this test then fails on both assertions.
test('the sweep patches the row status tag, never the open-ask chip that precedes it', () => {
  const statusById = { em: { cls: 'waiting', text: 'Needs You' } };
  const sandbox = makeSandbox({ statusById, sort: 'tab_order' });
  renderEmRow(sandbox, i1Entries()); // fills _programRowCountsByEmId('em') with 2 running lanes
  assert.ok(sandbox._programRowCountsByEmId.get('em'), 'the render filled the per-render memo');

  // The two `.status-tag` spans the row can carry, in DOM order (chip first, status tag second).
  const askChip = { textContent: '2 asks', dataset: { ownerAskCount: '1' }, classList: { contains: () => false } };
  const tagClasses = new Set(['status-tag', 'waiting']);
  const statusTag = {
    textContent: 'Needs You', title: '', dataset: {},
    get className() { return [...tagClasses].join(' '); },
    set className(v) { tagClasses.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => tagClasses.add(c)); },
    classList: { contains: (c) => tagClasses.has(c) },
  };
  const itemClasses = new Set(['session-item']);
  const group = { dataset: {} };
  const fakeEl = {
    dataset: { sessionId: 'em', statusBucket: 'waiting' },
    // Model the CSS: `.status-tag` matches both spans; `:not([data-owner-ask-count])` matches the tag only.
    querySelector: (sel) => {
      const s = String(sel);
      if (s.startsWith('.status-tag:not(')) return statusTag;
      if (s.startsWith('.status-tag')) return askChip;
      return null;
    },
    classList: { toggle: (c, on) => { if (on) itemClasses.add(c); else itemClasses.delete(c); }, contains: (c) => itemClasses.has(c) },
    closest: () => group,
  };
  sandbox._indexedSessionStatusNode = () => fakeEl;
  statusById.em = { cls: 'idle', text: 'Idle' };
  sandbox.refresh({ sessionId: 'em' });
  assert.equal(statusTag.textContent, 'Lanes running', 'the row status tag takes the derived label');
  assert.ok(tagClasses.has('running') && tagClasses.has('program-rollup'), 'derived classes land on the status tag');
  assert.equal(statusTag.dataset.rowStatus, 'program-lanes');
  assert.equal(askChip.textContent, '2 asks', 'the ask-count chip is never patched');
  assert.equal(askChip.dataset.ownerAskCount, '1', 'the ask chip keeps its marker');
});

// The header pills are unchanged for the standard fixture. Pill 2 means "running
// SESSIONS": each running lane is already counted there as a TL, so counting the idle EM too would
// double-count one unit of work. A pin, not a pre-fix failure (it is green on base too).
test('header pills for an idle EM with running lanes count the lanes only', () => {
  const groupsPath = path.join(ROOT, 'public', 'js', 'core', 'active-session-groups.js');
  const ctx = { escHtml: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') };
  vm.createContext(ctx);
  const groups = vm.runInContext(`${fs.readFileSync(groupsPath, 'utf8')}\n;({ activeHeaderCountsModel, activeHeaderCountsHtml })`, ctx, { filename: 'active-session-groups.js' });
  const entry = (id, role, cls) => [id, { meta: { cls, program: { role } } }];
  const entries = [entry('em', 'em', 'idle'), entry('t1', 'tl', 'running'), entry('t2', 'tl', 'running'), entry('t3', 'tl', 'idle'), entry('t4', 'tl', 'idle')];
  const model = groups.activeHeaderCountsModel(entries, { statusOf: (s) => ({ cls: s.meta.cls }), isWorker: () => false });
  assert.equal(model.top.total, 5, 'every non-worker row counts toward the session total');
  assert.deepEqual({ ...model.sessions }, { total: 2, em: 0, tl: 2, other: 0 }, 'pill 2 counts the 2 running lanes only');
  assert.equal(model.agents.total, 0);
  const html = groups.activeHeaderCountsHtml(model, { escHtml: ctx.escHtml });
  assert.match(html, /class="active-count active-count-sessions"[^>]*>2<\/span>/);
});
