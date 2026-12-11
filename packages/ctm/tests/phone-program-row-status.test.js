'use strict';
// The PHONE half of the program-row status rule.
//
// The bug: an EM card whose lanes were running read "Idle" (its own status), while the
// program's lanes were running. The lanes rule (public/js/core/program-groups.js) is now overlaid on
// the phone:
//   * `program-group-render.js#stampProgramRowDisplay(cards, {bucketOf, ownOf, programOf})` writes
//     `card.programDisplay` from the program's lane counts (`null` when not derived, and `null` on every
//     non-EM card too). It NEVER writes `card.bucket` (the status-verdict lint's phone-lane-assign rule).
//   * `program-group-render.js#programDisplayBucket(card, fallback)` maps the derived bucket back to a
//     phone bucket (`running` -> `running`, `waiting` -> `needs_you`) and otherwise returns the fallback
//     (`cardBucket`, unchanged).
//   * the collapsed program head (`_phoneProgramRows`) carries the derived pill after its row count.
//   * the session row (`public/m/session-row.js`) draws the derived pill and the derived rail.
//
// Tests (a), (c) and (d) fail on the base commit: the render module exports neither function and the
// session row ignores the derived fields. (b) also fails, for the same missing exports.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renderer = require('../public/js/core/program-group-render');
const { createSessionRow } = require('../public/m/session-row');

/** The app's own escaper, reduced to the contract these modules route every value through. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── The lanes-running fixture: one EM card (own status idle) with four TL lanes, two of them running. ─
const PROGRAM = { id: 'prog_i1', label: 'program lane', role: 'em' };

function emCard(extra = {}) {
  return Object.assign({ id: 'em_i1', title: 'EM session', status: 'idle', bucket: 'recent', program: PROGRAM }, extra);
}

function laneCard(id, bucket, extra = {}) {
  return Object.assign({ id, title: `Lane ${id}`, bucket, program: { id: PROGRAM.id, label: PROGRAM.label, role: 'tl' } }, extra);
}

/** The phone's own readers, as stubs (a card's `bucket` is the phone bucket; `ownOf` is a status pill). */
const bucketOf = (card) => card.bucket;
function ownOf(card) {
  const status = String(card.status || '').toLowerCase();
  if (status === 'idle') return { cls: 'idle', text: 'Idle' };
  if (status === 'running') return { cls: 'running', text: 'Running' };
  if (status === 'waiting_input' || status === 'needs_you') return { cls: 'waiting', text: 'Needs you' };
  if (status === 'exited') return { cls: 'exited', text: 'Exited' };
  return null;
}

/** The four-lane program: EM (idle) + 2 running lanes + 1 recent + 1 inactive. */
function i1Cards() {
  return [emCard(), laneCard('l1', 'running'), laneCard('l2', 'running'), laneCard('l3', 'recent'), laneCard('l4', 'inactive')];
}

// ── the stamp ─────────────────────────────────────────────────────────────────────────────────────
test('stampProgramRowDisplay derives "Lanes running" for the idle EM, touches nothing else', () => {
  const cards = i1Cards();
  const before = cards.map((card) => ({ ...card }));
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });

  const em = cards[0];
  assert.equal(em.programDisplay.text, 'Lanes running', 'the EM card shows the lanes, not its own Idle');
  assert.equal(em.programDisplay.cls, 'running');
  assert.equal(em.programDisplay.bucket, 'running');
  assert.equal(em.programDisplay.source, 'program-lanes');

  // card.bucket and every other own field are untouched -- only programDisplay was written.
  cards.forEach((card, index) => {
    const { programDisplay, ...rest } = card;
    assert.deepEqual(rest, before[index], `${card.id}: only programDisplay may be written`);
  });
  assert.equal(em.bucket, 'recent', 'cardBucket(emCard) is unchanged');
  for (const lane of cards.slice(1)) {
    assert.equal(lane.programDisplay, null, 'a lane card is never given a derived status');
  }
});

// ── the display bucket ───────────────────────────────────────────────────────────────────────────
test('programDisplayBucket maps running->running, waiting->needs_you, else the fallback', () => {
  assert.equal(renderer.programDisplayBucket({ programDisplay: { bucket: 'running' } }, 'recent'), 'running');
  assert.equal(renderer.programDisplayBucket({ programDisplay: { bucket: 'waiting' } }, 'recent'), 'needs_you');
  assert.equal(renderer.programDisplayBucket({ bucket: 'needs_you' }, 'needs_you'), 'needs_you',
    'a lane with no derived status keeps the fallback bucket');

  // An EM whose OWN status is Running is not overridden: programDisplay stays null and its own bucket wins.
  const em = emCard({ status: 'running', bucket: 'running' });
  const cards = [em, laneCard('l1', 'running')];
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });
  assert.equal(em.programDisplay, null, 'own Running wins');
  assert.equal(renderer.programDisplayBucket(em, em.bucket), 'running');

  // A derived WAITING status never touches card.bucket, so a bucket-based dismiss predicate
  // (`statusManuallyDismissibleCard` reads cardBucket(card) === 'needs_you') stays false.
  const idleEm = emCard();
  const waiting = [idleEm, laneCard('l1', 'needs_you')];
  renderer.stampProgramRowDisplay(waiting, { bucketOf, ownOf });
  assert.equal(idleEm.programDisplay.text, 'Lane needs you');
  assert.equal(idleEm.programDisplay.bucket, 'waiting');
  assert.equal(renderer.programDisplayBucket(idleEm, idleEm.bucket), 'needs_you');
  assert.equal(idleEm.bucket, 'recent', 'the derived waiting status does not make the card dismissible');
});

// ── the collapsed program head ──────────────────────────────────────────────────────────────────
test('the collapsed program head carries the derived rollup pill', () => {
  const cards = i1Cards();
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });
  const rows = renderer.phoneProgramRowsHtml(cards, {
    itemHtml: (card) => `[row ${card.id}]`, escHtml: esc, allCards: cards, bucket: 'running',
  });
  const head = rows.find((row) => row.includes('class="phone-program"'));
  assert.ok(head, 'the program head is drawn');
  // The head counts the worst-of rollup over EVERY member (the EM's own bucket included), not the
  // EM card's derived pill -- so this program (EM recent, two running lanes,
  // one recent, one inactive) reads "2 running" where it used to read "Lanes running".
  assert.match(head, /<span class="state-chip verdict running program-rollup phone-program-status" title="Program: 2 running">2 running<\/span>/);
  assert.match(head, /phone-program-count">5</, 'the row count is unchanged');
});

// ── the session row ─────────────────────────────────────────────────────────────────────────────
test('the session row draws the derived pill + running rail for the EM, the plain pill for a lane', () => {
  const cards = i1Cards();
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });

  const row = createSessionRow({
    state: { activeSession: null },
    cardBucket: bucketOf,
    cardDisplayBucket: (card) => renderer.programDisplayBucket(card, bucketOf(card)),
    verdictChipForCard: (card) => `<span class="state-chip verdict ${esc(card.bucket)}">own-${esc(card.id)}</span>`,
    projectLeaf: () => '',
    relativeAgeText: () => '',
    esc,
    RAIL_FOR_BUCKET: { running: 'running', needs_you: 'needs_user', recent: 'continue_later', inactive: 'exited' },
    pinButton: () => '',
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '',
  });

  const emHtml = row(cards[0], {});
  assert.match(emHtml, /program-rollup/, 'the EM card carries the derived chip');
  assert.match(emHtml, />Lanes running</);
  assert.match(emHtml, /<span class="rail running"><\/span>/, 'the rail follows the derived bucket');

  const laneHtml = row(cards[4], {});
  assert.doesNotMatch(laneHtml, /program-rollup/, 'a lane card keeps its own pill');
  assert.match(laneHtml, />own-l4</);
});

// ── The Needs-You row
// prints the owner question CTM already writes onto the card (`card.goal`, lib/owner-question-standup.js
// :79), so the phone stops showing a bare pill the owner cannot act on. Every other bucket, and a
// needs_you card with no goal, renders exactly as before. ────────────────────────────────────────────
function phoneRowDeps() {
  return {
    state: { activeSession: null },
    cardBucket: (card) => card.bucket,
    verdictChipForCard: () => '<span class="state-chip">Needs You</span>',
    projectLeaf: () => '',
    relativeAgeText: () => '',
    esc,
    RAIL_FOR_BUCKET: { running: 'running', needs_you: 'needs_user', recent: 'continue_later', inactive: 'exited' },
    pinButton: () => '',
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '',
  };
}

test('a needs_you row renders the card goal escaped, in a .session-goal line', () => {
  const row = createSessionRow(phoneRowDeps());
  const html = row({ id: 's1', title: 'EM session', bucket: 'needs_you', goal: 'Waiting on you: pick <b>& keep going' }, {});
  assert.match(html, /<span class="session-goal">Waiting on you: pick &lt;b&gt;&amp; keep going<\/span>/,
    'the question line is present and HTML-escaped');
});

test('a needs_you row with no goal draws no .session-goal line', () => {
  const row = createSessionRow(phoneRowDeps());
  const html = row({ id: 's2', title: 'EM session', bucket: 'needs_you' }, {});
  assert.doesNotMatch(html, /session-goal/, 'no goal means no extra line');
});

test('a running row is byte-identical with and without a goal', () => {
  const row = createSessionRow(phoneRowDeps());
  const base = row({ id: 's3', title: 'Lane', bucket: 'running' }, {});
  const withGoal = row({ id: 's3', title: 'Lane', bucket: 'running', goal: 'a goal' }, {});
  assert.doesNotMatch(withGoal, /session-goal/, 'only a needs_you card prints the goal');
  assert.equal(withGoal, base, 'a non-needs_you bucket ignores card.goal');
});

// The module path is pinned so a rename surfaces here rather than in the file-size freeze.
test('the phone row renderer is public/js/core/program-group-render.js', () => {
  assert.equal(path.basename(require.resolve('../public/js/core/program-group-render')), 'program-group-render.js');
});

// The app.js half is browser-only, so pin the two call sites by source: the stamp runs over the WHOLE
// list before the Home split, the split reads the DERIVED bucket, and the row gets `cardDisplayBucket`
// (`card.bucket` / `cardBucket` are untouched -- the status-verdict `phone-lane-assign` lint).
test('app.js stamps the list, splits by the derived bucket, and feeds the row rail', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  assert.ok(app.includes('stampProgramRowDisplay(original, { bucketOf: cardBucket, ownOf: verdictPillForCard })'),
    'the Home list is stamped before the split');
  assert.ok(app.includes("byBucket[(typeof programDisplayBucket === 'function' ? programDisplayBucket(card, cardBucket(card)) : cardBucket(card))].push(card)"),
    'the Home split uses the derived bucket, cardBucket as the fallback');
  assert.ok(app.includes('stampProgramRowDisplay(boxSessions, { bucketOf: cardBucket, ownOf: verdictPillForCard })'),
    'the Agents tab list is stamped too');
  assert.ok(app.includes('cardDisplayBucket: (card) => (typeof programDisplayBucket'),
    'the session-row deps carry cardDisplayBucket (the rail)');
});

// ── The program head rollup and the lane report pill:
// the collapsed head summarizes EVERY member of the program (the EM included) whatever the EM's own pill
// says, and a TL lane row says Ready / Blocked / Ended from its latest report. The bucket
// reader is the render module's own (`options.bucketOf`, else `row.bucket`) — the same reader the
// user-group head counts with, so no app.js wiring is needed. ────────────────────────────────────────

/** The collapsed program head of `cards`, rendered through the module's own phone rows. */
function headOf(cards, opts = {}) {
  const rows = renderer.phoneProgramRowsHtml(cards, Object.assign({
    itemHtml: (card) => `[row ${card.id}]`, escHtml: esc, allCards: cards, bucket: 'running',
  }, opts));
  return rows.find((row) => row.includes('class="phone-program"')) || '';
}

test('an EM that is Needs You with one ready lane and one running lane names all three (the reported shape)', () => {
  const cards = [
    emCard({ bucket: 'needs_you', status: 'waiting_input' }),
    laneCard('ready', 'recent', { program: { id: PROGRAM.id, label: PROGRAM.label, role: 'tl', report: 'ready' } }),
    laneCard('run', 'running'),
  ];
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });
  // The fixture's premise: the EM's OWN pill is Needs You, which is exactly when the old head
  // rendered nothing at all.
  assert.equal(ownOf(cards[0]).text, 'Needs you');
  assert.equal(cards[0].programDisplay, null, 'the EM is not plain Idle, so the lanes rule derives nothing for it');
  assert.match(headOf(cards),
    /<span class="state-chip verdict waiting program-rollup phone-program-status" title="Program: 1 needs you · 1 ready · 1 running">1 needs you · 1 ready · 1 running<\/span>/);
});

test('worst-of is needs_you › blocked › ready › running, and an all-idle program draws no chip', () => {
  const readyLane = () => laneCard('ready', 'recent', { program: { id: PROGRAM.id, label: PROGRAM.label, role: 'tl', report: 'ready' } });
  const blockedLane = () => laneCard('blocked', 'inactive', { program: { id: PROGRAM.id, label: PROGRAM.label, role: 'tl', report: 'blocked' } });
  // needs_you outranks both a blocked lane and a ready one...
  const needsYou = [emCard({ bucket: 'needs_you' }), blockedLane(), readyLane()];
  assert.match(headOf(needsYou), />1 needs you · 1 blocked · 1 ready</, 'needs_you wins, the rest are counted in rank order');
  assert.match(headOf(needsYou), /class="state-chip verdict waiting program-rollup phone-program-status"/);
  // ... and blocked outranks ready.
  assert.match(headOf([emCard(), blockedLane(), readyLane()]), />1 blocked · 1 ready</);
  const readyOnly = [emCard(), readyLane()];
  assert.match(headOf(readyOnly), /class="state-chip verdict ready program-rollup phone-program-status"/, 'ready outranks the idle EM');
  // An all-idle program: no chip at all, byte for byte what the head drew before.
  const idle = [emCard(), laneCard('l1', 'recent'), laneCard('l2', 'inactive')];
  renderer.stampProgramRowDisplay(idle, { bucketOf, ownOf });
  const head = headOf(idle);
  assert.ok(!head.includes('phone-program-status'), 'an all-idle program draws no summary chip');
  assert.ok(!head.includes('program-rollup'));
});

test('a lane row says Ready / Blocked from its report, Ended for a closed lane, and keeps its own chip otherwise', () => {
  const row = createSessionRow(Object.assign(phoneRowDeps(), {
    lanePill: require('../public/js/core/program-groups.js').lanePill,
    verdictPillForCard: ownOf,
    verdictChipForCard: (card) => `<span class="state-chip verdict ${esc(card.bucket)}">${esc(ownOf(card).text)}</span>`,
  }));
  const idleLane = (extra) => Object.assign({ id: 'l', title: 'Lane', bucket: 'recent', status: 'idle', program: { id: 'p1', label: 'oss', role: 'tl' } }, extra);
  assert.match(row(idleLane({ program: { id: 'p1', label: 'oss', role: 'tl', report: 'ready' } }), {}),
    /<span class="state-chip verdict ready lane-attention">Ready<\/span>/);
  assert.match(row(idleLane({ program: { id: 'p1', label: 'oss', role: 'tl', report: 'blocked' } }), {}),
    /<span class="state-chip verdict waiting lane-attention">Blocked<\/span>/);
  assert.match(row(idleLane({ program: { id: 'p1', label: 'oss', role: 'tl', ended: true } }), {}),
    /<span class="state-chip verdict exited lane-attention">Ended<\/span>/);
  // A RUNNING lane keeps its own Running chip (the report never overrides a live state)...
  const running = row({ id: 'l', title: 'Lane', bucket: 'running', status: 'running', program: { id: 'p1', label: 'oss', role: 'tl', report: 'ready' } }, {});
  assert.doesNotMatch(running, /lane-attention/);
  assert.match(running, /<span class="state-chip verdict running">Running<\/span>/);
  // ... and a lane whose own pill is anything but plain Idle is untouched too.
  assert.doesNotMatch(row(idleLane({ status: 'waiting_input', program: { id: 'p1', label: 'oss', role: 'tl', report: 'ready' } }), {}), /lane-attention/);
  // An EM card (or a card with no program stamp) never grows the pill either.
  assert.doesNotMatch(row({ id: 'em', title: 'EM', bucket: 'recent', status: 'idle', program: { id: 'p1', label: 'oss', role: 'em', report: 'ready' } }, {}), /lane-attention/);
});

// ── The lane report pill on the REAL phone─────────────────────────────────────────────────────────
// The deps app.js builds (public/m/app.js:2570) carry `verdictChipForCard` but NOT
// `verdictPillForCard`, and the page loads public/js/core/program-groups.js + public/js/session-phase.js
// as CLASSIC scripts, so `lanePill` and `SessionPhase` are globals. This test reproduces exactly that
// shape -- no `verdictPillForCard`, no `lanePill` dep, the two page globals installed -- so a lane row
// that shows no Ready pill on the phone fails here. (The suite's own fixtures above pass
// `verdictPillForCard` by hand, which is what hid the defect.)
test('on the real phone, app.js\'s own row deps (no verdictPillForCard) still say Ready for a ready idle lane', () => {
  const groups = require('../public/js/core/program-groups.js');
  const previousLanePill = Object.prototype.hasOwnProperty.call(globalThis, 'lanePill') ? globalThis.lanePill : undefined;
  const previousPhase = Object.prototype.hasOwnProperty.call(globalThis, 'SessionPhase') ? globalThis.SessionPhase : undefined;
  const readyIdleLane = () => ({
    id: 'lane-ready', title: 'Lane ready', status: 'idle', bucket: 'recent',
    program: { id: 'p1', label: 'oss', role: 'tl', report: 'ready' },
  });
  try {
    // Exactly the two globals the phone's page load leaves behind: an unknown caller's deps are NOT
    // enough -- the row must reach the page's own globals, as it does in the browser.
    globalThis.lanePill = groups.lanePill;
    globalThis.SessionPhase = require('../public/js/session-phase.js');

    // app.js:2570's dep set, verbatim (no verdictPillForCard; no lanePill dep).
    const phoneDeps = {
      state: { activeSession: null },
      cardBucket: (card) => card.bucket,
      cardDisplayBucket: (card) => renderer.programDisplayBucket(card, card.bucket),
      verdictChipForCard: () => '<span class="state-chip verdict idle">Idle</span>',
      projectLeaf: () => '',
      relativeAgeText: () => '',
      esc,
      RAIL_FOR_BUCKET: { running: 'running', needs_you: 'needs_user', recent: 'continue_later', inactive: 'exited' },
      cardModelChip: () => '',
      phoneMachineChip: () => '',
      sessionDiffMark: () => '',
      sessionLandingMark: () => '',
      renderHomeSearchMatch: () => '',
      wakeScopeHint: () => '',
      pinButton: () => '',
    };
    const row = createSessionRow(phoneDeps);
    assert.ok(!('verdictPillForCard' in phoneDeps), 'the regression premise: app.js passes no verdictPillForCard');
    assert.match(row(readyIdleLane(), {}), /<span class="state-chip verdict ready lane-attention">Ready<\/span>/,
      'a ready idle lane says Ready on the phone, not its own Idle chip');
    assert.match(row(Object.assign(readyIdleLane(), { program: { id: 'p1', label: 'oss', role: 'tl', report: 'blocked' } }), {}),
      /<span class="state-chip verdict waiting lane-attention">Blocked<\/span>/);

    // A blocked/running/waiting lane and an EM row are untouched, exactly as with an injected reader.
    assert.doesNotMatch(row(Object.assign(readyIdleLane(), { status: 'running', bucket: 'running' }), {}), /lane-attention/);
    assert.doesNotMatch(row(Object.assign(readyIdleLane(), { status: 'waiting_input', bucket: 'needs_you' }), {}), /lane-attention/);
    assert.doesNotMatch(row(Object.assign(readyIdleLane(), { program: { id: 'p1', label: 'oss', role: 'em', report: 'ready' } }), {}), /lane-attention/);
    // No report -> no pill (the report is the only thing that can lift an idle lane).
    assert.doesNotMatch(row(Object.assign(readyIdleLane(), { program: { id: 'p1', label: 'oss', role: 'tl' } }), {}), /lane-attention/);

    // The read uses app.js's own connection clock (`state.lastStatusFrameAt`, app.js:4401): a frame older
    // than session-phase.js's 15 s staleness window is not the "plain Idle" the report pill lifts, so the row keeps
    // whatever chip the phone's own `verdictChipForCard` draws for it -- never a Ready pill over a stale one.
    const staleRow = createSessionRow(Object.assign({}, phoneDeps, { state: { activeSession: null, lastStatusFrameAt: Date.now() - 60_000 } }));
    assert.doesNotMatch(staleRow(readyIdleLane(), {}), /lane-attention/, 'a stale frame never draws the report pill');

    // A realm that never loaded session-phase.js falls back to the plain Idle pill (still Ready-able),
    // and a realm with no program-groups.js global draws no lane pill at all -- today's bytes.
    delete globalThis.SessionPhase;
    assert.match(row(readyIdleLane(), {}), /<span class="state-chip verdict ready lane-attention">Ready<\/span>/,
      'the no-SessionPhase fallback still reads a plain idle lane');
    delete globalThis.lanePill;
    assert.match(row(readyIdleLane(), {}), /<span class="state-chip verdict idle">Idle<\/span>/,
      'no page global, no lane pill: the row keeps its own chip');
  } finally {
    if (previousLanePill === undefined) delete globalThis.lanePill; else globalThis.lanePill = previousLanePill;
    if (previousPhase === undefined) delete globalThis.SessionPhase; else globalThis.SessionPhase = previousPhase;
  }
});

test('a caller whose cards carry no bucket and no report keeps today\'s read', () => {
  // The old caller: no bucket on any member card, no lane report (a server that predates the lane report), so
  // nothing ranks above idle and the head falls back to the EM card's own derived rollup, byte for byte.
  const display = { cls: 'running', text: 'Lanes running', title: 'Main session idle · 1 of 2 lanes running', bucket: 'running', source: 'program-lanes' };
  const cards = [emCard({ bucket: undefined, programDisplay: display }), laneCard('l1', undefined)];
  const head = headOf(cards);
  assert.match(head, /<span class="state-chip verdict running program-rollup phone-program-status" title="Main session idle · 1 of 2 lanes running">Lanes running<\/span>/);
  assert.doesNotMatch(head, /Program: /, 'no rollup counts leak into an old caller\'s head');
});

test('the EM row\'s own derived pill is unchanged by the new head rule', () => {
  const cards = i1Cards();
  renderer.stampProgramRowDisplay(cards, { bucketOf, ownOf });
  // The lanes rule is untouched: the EM still derives "Lanes running" from its lanes, and the row still
  // draws exactly that object -- the rollup only ever decides the GROUP HEAD.
  const rule = require('../public/js/core/program-groups.js');
  assert.deepEqual(cards[0].programDisplay, rule.programRowDisplayStatus({ cls: 'idle', text: 'Idle' }, { lanes: 4, running: 2, waiting: 0, grants: 0 }));
  assert.equal(cards[0].programDisplay.text, 'Lanes running');
});

// ── A Needs-You row with no owner-question goal names the session's OLDEST owner ask of any kind, read off
// the owner-ask module's ALREADY-FETCHED set (no request of its own). ────────────────────────────────

/** The real owner-ask module, installed over a request double -- the same wiring app.js performs. */
async function installOwnerAsks(asks) {
  const phoneAsks = require('../public/m/owner-asks.js');
  const payload = { at: 1_700_000_000_000, machines: [], asks: asks };
  phoneAsks.install({ request: async () => payload, container: () => null, document: null });
  await phoneAsks.refresh();
  return phoneAsks;
}

function askFor(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: 'box-1', machineName: 'box-one', sessionId: 's-me',
    sessionLabel: 'lane', title: 'Bash: git push origin main', detail: '', createdAt: 1_700_000_000_000,
    expiresAt: null, actions: ['allow', 'deny', 'open'], ref: {},
  }, overrides || {});
}

test('a needs_you card with no goal shows "<Kind>: <title>" in .session-goal', async () => {
  const phoneAsks = await installOwnerAsks([askFor({ sessionId: 's-me', kind: 'approval', title: 'Bash: git push' })]);
  const previous = globalThis.CtmPhoneOwnerAsks;
  globalThis.CtmPhoneOwnerAsks = phoneAsks;
  try {
    const row = createSessionRow(phoneRowDeps());
    const html = row({ id: 's-me', title: 'EM session', bucket: 'needs_you' }, {});
    assert.match(html, /<span class="session-goal">Approval: Bash: git push<\/span>/, 'the row names the need');
  } finally {
    if (previous === undefined) delete globalThis.CtmPhoneOwnerAsks; else globalThis.CtmPhoneOwnerAsks = previous;
  }
});

test('a card with a goal keeps the goal, and a non-needs_you card is byte-identical', async () => {
  const phoneAsks = await installOwnerAsks([askFor({ sessionId: 's-me' })]);
  const previous = globalThis.CtmPhoneOwnerAsks;
  globalThis.CtmPhoneOwnerAsks = phoneAsks;
  try {
    const row = createSessionRow(phoneRowDeps());
    const withGoal = row({ id: 's-me', title: 'EM session', bucket: 'needs_you', goal: 'Waiting on you: pick one' }, {});
    assert.match(withGoal, /<span class="session-goal">Waiting on you: pick one<\/span>/, 'the owner-question goal still wins');
    assert.doesNotMatch(withGoal, /Approval: /);
    const lane = { id: 's-me', title: 'Lane', bucket: 'running' };
    const running = row(lane, {});
    assert.doesNotMatch(running, /session-goal/, 'only a needs_you card reads the asks');
    // The same non-needs_you row, rendered with the owner-ask module OFF the page, is byte-identical.
    delete globalThis.CtmPhoneOwnerAsks;
    try {
      assert.equal(running, row(lane, {}), 'a non-needs_you row never reads the asks, so its bytes do not move');
    } finally {
      globalThis.CtmPhoneOwnerAsks = phoneAsks;
    }
  } finally {
    if (previous === undefined) delete globalThis.CtmPhoneOwnerAsks; else globalThis.CtmPhoneOwnerAsks = previous;
  }
});

test('the OLDEST ask by createdAt wins, and an unknown kind still names the need', async () => {
  const phoneAsks = await installOwnerAsks([
    askFor({ id: 'approval:new', machine: 'box-1', kind: 'approval', title: 'Newer ask', createdAt: 1_700_000_900_000, sessionId: 's-me' }),
    askFor({ id: 'question:old', machine: 'box-2', kind: 'question', title: 'Oldest ask', createdAt: 1_600_000_000_000, sessionId: 's-me' }),
    askFor({ id: 'choice:mid', machine: 'box-3', kind: 'choice', title: 'Middle ask', createdAt: 1_650_000_000_000, sessionId: 's-me' }),
    askFor({ id: 'grant:other', machine: 'box-4', kind: 'grant', title: 'Another session', createdAt: 1_500_000_000_000, sessionId: 's-other' }),
  ]);
  assert.deepEqual(phoneAsks.oldestAskForSession('s-me'), { kind: 'question', title: 'Oldest ask' });
  assert.deepEqual(phoneAsks.oldestAskForSession('s-other'), { kind: 'grant', title: 'Another session' });
  assert.equal(phoneAsks.oldestAskForSession('nobody'), null, 'a session with no ask names nothing');
  assert.equal(phoneAsks.oldestAskForSession(''), null);
  const previous = globalThis.CtmPhoneOwnerAsks;
  globalThis.CtmPhoneOwnerAsks = phoneAsks;
  try {
    const row = createSessionRow(phoneRowDeps());
    // s-me holds THREE asks, so the row's single needs-you line
    // names the count too ("Question: Oldest ask · 3 asks") — the phone row, the section header above it and
    // the pill all read the same ask unit (public/m/session-row.js#goalText). The named ask is still the oldest.
    assert.match(row({ id: 's-me', title: 'EM session', bucket: 'needs_you' }, {}),
      /<span class="session-goal">Question: Oldest ask · 3 asks<\/span>/);
  } finally {
    if (previous === undefined) delete globalThis.CtmPhoneOwnerAsks; else globalThis.CtmPhoneOwnerAsks = previous;
  }
});

test('with no owner-ask module on the page, a needs_you row renders exactly as before', () => {
  const row = createSessionRow(phoneRowDeps());
  const bare = row({ id: 's-none', title: 'EM session', bucket: 'needs_you' }, {});
  assert.doesNotMatch(bare, /session-goal/);
  assert.match(bare, /<span class="state-chip">Needs You<\/span>/, 'the own pill is all the row draws');
});

// ── The phone home model ─────
// The phone Status page's ONE model: `phoneSessionKind` + `buildPhoneHomeModel`.
// Its kinds, the live-snapshot fixture, the count filter and purity are checked here, plus the count
// invariant meta-test over 500 randomized cards.
const { phoneSessionKind, buildPhoneHomeModel } = require('../public/js/core/phone-home-model.js');
const SessionHomeBuckets = require('../public/js/session-home-buckets.js');

const HOME_NOW = Date.parse('2026-11-30T07:00:00Z');
const HOME_SECTIONS = ['needs_you', 'yours', 'programs', 'automation', 'inactive'];

/** The `now`-relative reads session-home-buckets.js#bucketId makes (session-home-buckets.js:32-48). */
function bucketStamp(bucket) {
  if (bucket === 'running') return { status: 'running' };
  if (bucket === 'needs_you') return { status: 'waiting_input' };
  if (bucket === 'recent') return { status: 'idle', lastActivity: HOME_NOW - 90 * 60 * 1000 };
  return { status: 'exited' };
}

/** The model's own default bucket reader, restated so the meta-test can check the count invariant by hand. */
function homeBucketOf(card) {
  return renderer.programDisplayBucket(card, SessionHomeBuckets.bucketForRow(card, HOME_NOW).bucket);
}

function homeCard(id, bucket, extra = {}) {
  return Object.assign({ id, title: `Card ${id}` }, bucketStamp(bucket), { bucket }, extra);
}

function homeLane(id, program, bucket, extra = {}) {
  return homeCard(id, bucket, Object.assign({ program: { id: program.id, label: program.label, role: 'tl' } }, extra));
}

const P_QUEUE = { id: 'p-queue', label: 'example-program', role: 'em' };
const P_SAUX = { id: 'p-saux', label: 'alpha-ux', role: 'em' };
const P_ORPHAN = { id: 'p-orphan', label: 'orphan program', role: 'em' };
const MERGE_QUEUE = { kind: 'merge_queue', key: 'merge_queue:repo', label: 'Merge queue · main' };

/** The live-snapshot shape: 2 EMs, 12 running lanes over 3 programs, 2 fixers, workers, inactive. */
function liveFixture() {
  return [
    homeCard('em-queue', 'running', { program: P_QUEUE }),
    homeCard('own-writing', 'running'),
    ...[1, 2, 3, 4, 5].map((n) => homeLane(`lq${n}`, P_QUEUE, 'running')),
    homeCard('em-saux', 'needs_you', { program: P_SAUX }),
    ...[1, 2, 3, 4].map((n) => homeLane(`ls${n}`, P_SAUX, 'running')),
    ...[1, 2, 3].map((n) => homeLane(`lo${n}`, P_ORPHAN, 'running')),
    homeCard('fixer-1', 'running', { parentService: MERGE_QUEUE }),
    homeCard('fixer-2', 'running', { parentService: MERGE_QUEUE }),
    homeCard('w1', 'running', { agentRole: 'worker', parentAgentSessionId: 'lq1' }),
    homeCard('w2', 'running', { agentRole: 'worker', parentAgentSessionId: 'lq1' }),
    homeCard('w3', 'running', { agentRole: 'worker', parentAgentSessionId: 'lq2' }),
    homeCard('own-recent', 'recent'),
    homeLane('lq-recent', P_QUEUE, 'recent'),
    homeLane('lo-inactive', P_ORPHAN, 'inactive'),
    homeCard('w-inactive', 'inactive', { agentRole: 'worker', parentAgentSessionId: 'lq1' }),
    homeCard('fixer-old', 'inactive', { parentService: MERGE_QUEUE }),
    homeCard('own-old', 'inactive'),
  ];
}

function section(model, key) {
  return model.sections.find((entry) => entry.key === key);
}

/** Every ModelRow a section draws, the nested EM lanes / program lanes / service kids included. */
function allRows(model) {
  const rows = [];
  for (const sec of model.sections) {
    for (const row of sec.rows) {
      rows.push(row);
      for (const lane of row.lanes || []) rows.push(lane);
      if (row.service) for (const kid of row.service.rows) rows.push(kid);
    }
  }
  return rows;
}

function rowsInBucket(model, bucket) {
  return allRows(model).filter((row) => row.bucket === bucket);
}

/** The model without its per-call `countOf` closure, so two runs can be compared deeply. */
function comparable(model, sampleCard) {
  return {
    sections: model.sections,
    counts: model.counts,
    finishedAutomation: model.finishedAutomation,
    countOfSample: model.countOf(sampleCard),
  };
}

function sumSectionCounts(model) {
  return model.sections
    .filter((sec) => sec.key !== 'inactive')
    .reduce((n, sec) => n + sec.count, 0);
}

/** The count invariant's other half: pinned cards are counted but never placed, so they are added back by hand. */
function pinnedCounted(cards, pinnedIds, filter) {
  let n = 0;
  for (const card of cards) {
    if (!pinnedIds.has(card.id)) continue;
    const kind = phoneSessionKind(card);
    if (kind !== 'own' && kind !== 'lane' && kind !== 'service') continue;
    const bucket = homeBucketOf(card);
    if (bucket !== 'running' && bucket !== 'needs_you' && bucket !== 'recent') continue;
    if (filter && bucket !== filter) continue;
    n += 1;
  }
  return n;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 500 cards with a random kind / bucket / program / pin, seeded so a failure is reproducible. */
function randomFixture(count, seed) {
  const rand = mulberry32(seed);
  const pick = (list) => list[Math.min(list.length - 1, Math.floor(rand() * list.length))];
  const buckets = ['running', 'needs_you', 'recent', 'inactive'];
  const programs = ['pg1', 'pg2', 'pg3'];
  const cards = [];
  const pinnedIds = new Set();
  for (let i = 0; i < count; i += 1) {
    const id = `r${i}`;
    const card = homeCard(id, pick(buckets));
    const roll = Math.floor(rand() * 12);
    if (roll <= 4) {
      if (rand() < 0.45) card.program = { id: pick(programs), label: `program ${id}`, role: 'em' };
    } else if (roll <= 8) {
      const program = { id: pick(programs), label: `program ${id}`, role: 'tl' };
      if (rand() < 0.3) card.meta = { program }; else card.program = program;
    } else if (roll <= 10) {
      card.parentService = { kind: 'merge_queue', key: pick(['merge_queue:repo', 'fleet_sync:repo']), label: 'Merge queue · main' };
      if (rand() < 0.2) card.oneoff = true;
    } else {
      card.agentRole = 'worker';
      card.parentAgentSessionId = `r${Math.floor(rand() * count)}`;
    }
    if (rand() < 0.2) pinnedIds.add(id);
    cards.push(card);
  }
  return { cards, pinnedIds };
}

test.describe('phone-home-model', () => {
  // ── the four kinds, plus the EM that is the owner's own ────────────────────────────────────
  test('phoneSessionKind reads the four card shapes and calls an EM own', () => {
    assert.equal(phoneSessionKind(homeCard('w', 'running', { agentRole: 'worker' })), 'worker');
    assert.equal(phoneSessionKind(homeCard('w2', 'running', { parentAgentSessionId: 'lane-1' })), 'worker',
      'a parentAgentSessionId stamp alone makes it a delegated worker');
    assert.equal(phoneSessionKind(homeCard('l', 'running', { program: { id: 'p1', label: 'oss', role: 'tl' } })), 'lane');
    assert.equal(phoneSessionKind(homeCard('l2', 'running', { meta: { program: { id: 'p1', label: 'oss', role: 'tl' } } })), 'lane',
      'meta.program carries the stamp too');
    assert.equal(phoneSessionKind(homeCard('s', 'running', { parentService: MERGE_QUEUE })), 'service');
    assert.equal(phoneSessionKind(homeCard('s2', 'running', { oneoff: true })), 'service');
    assert.equal(phoneSessionKind(homeCard('o', 'running')), 'own');
    assert.equal(phoneSessionKind(homeCard('em', 'running', { program: { id: 'p1', label: 'oss', role: 'em' } })), 'own',
      'an EM is the owner\'s own session');
    assert.equal(phoneSessionKind(homeCard('em2', 'running', { program: { label: 'no id', role: 'em' } })), 'own',
      'an EM with no program id is still own -- and never a lane');
    // First match wins, and a title/model/branch never decides.
    assert.equal(phoneSessionKind(homeCard('x', 'running', { agentRole: 'worker', program: { id: 'p1', role: 'em' } })), 'worker');
    assert.equal(phoneSessionKind({ title: 'the owner', model: 'opus' }), 'own');
    assert.equal(phoneSessionKind(null), 'own');
  });

  // ── the live-snapshot fixture ────────────────────────────────────────────────────────────────────
  test('the live-snapshot fixture counts 16 running rows and never lifts a lane/worker/service to the top', () => {
    const cards = liveFixture();
    const model = buildPhoneHomeModel(cards, { now: HOME_NOW });

    assert.deepEqual(model.sections.map((sec) => sec.key), HOME_SECTIONS, 'the section order is fixed');
    assert.equal(model.counts.running, 16, '1 own + 1 running EM + 12 lanes + 2 fixers (workers excluded)');
    assert.equal(model.counts.needs_you, 1, 'the alpha-ux EM');
    assert.equal(model.counts.recent, 2, 'the own recent card and the program\'s recent lane');
    assert.equal(rowsInBucket(model, 'running').length, 16, 'counts.running == the running rows');
    assert.equal(rowsInBucket(model, 'needs_you').length, 1);

    for (const key of ['needs_you', 'yours']) {
      for (const row of section(model, key).rows) {
        assert.equal(row.kind, 'own', `no lane/worker/service row is a top-level row of ${key}`);
      }
    }

    const needsYou = section(model, 'needs_you');
    const saux = needsYou.rows.find((row) => row.card.id === 'em-saux');
    assert.ok(saux, 'the alpha-ux EM sorts with the owner\'s own rows');
    assert.deepEqual(saux.fold, { lanes: 4, running: 4, needs_you: 0 }, 'the fold line over its running lanes');

    const yours = section(model, 'yours');
    const queue = yours.rows.find((row) => row.card.id === 'em-queue');
    assert.ok(queue, 'the running EM is an own row in "yours"');
    assert.equal(queue.lanes.length, 6);
    assert.deepEqual(queue.fold, { lanes: 6, running: 5, needs_you: 0 });
    assert.deepEqual(yours.rows.map((row) => row.card.id), ['em-queue', 'own-writing', 'own-recent'],
      'running own rows first, then the recent ones');

    const programs = section(model, 'programs');
    assert.deepEqual(programs.rows.map((row) => row.program), [{ id: 'p-orphan', label: 'orphan program' }],
      'the EM-less program gets its own folded head');
    assert.equal(programs.rows[0].lanes.length, 3);
    assert.deepEqual(programs.rows[0].fold, { lanes: 3, running: 3, needs_you: 0 });

    const automation = section(model, 'automation');
    assert.equal(automation.rows.length, 1);
    assert.equal(automation.rows[0].service.key, 'merge_queue:repo');
    assert.equal(automation.rows[0].service.label, 'Merge queue · main');
    assert.equal(automation.rows[0].service.rows.length, 2, 'both fixers ride one service head');
    assert.equal(automation.count, 2);

    assert.equal(section(model, 'inactive').count, 1, 'the one own inactive row');
    assert.deepEqual(section(model, 'inactive').rows.map((row) => row.card.id), ['own-old']);
    assert.equal(model.finishedAutomation, 3, 'inactive lane + worker + service');

    // The count invariant, read both ways.
    assert.equal(sumSectionCounts(model), model.counts.running + model.counts.needs_you + model.counts.recent);
    assert.equal(sumSectionCounts(model), 19);
    // The predicate the box chips will call.
    assert.equal(model.countOf(cards.find((card) => card.id === 'lq1')), true);
    assert.equal(model.countOf(cards.find((card) => card.id === 'w1')), false, 'a worker is never counted');
    assert.equal(model.countOf(cards.find((card) => card.id === 'lo-inactive')), false);
  });

  // ── a count filter narrows rows, never the layout ─────────────────────────────────────────────────
  test('countFilter "running" keeps all five sections in order and dims the needs_you EM', () => {
    const cards = liveFixture();
    const plain = buildPhoneHomeModel(cards, { now: HOME_NOW });
    const model = buildPhoneHomeModel(cards, { now: HOME_NOW, countFilter: 'running' });

    assert.deepEqual(model.sections.map((sec) => sec.key), HOME_SECTIONS, 'the keys and their order never change');
    assert.deepEqual(model.counts, plain.counts, 'counts are unchanged by the filter');
    assert.deepEqual(model.counts, { running: 16, needs_you: 1, recent: 2 });

    const saux = section(model, 'needs_you').rows.find((row) => row.card.id === 'em-saux');
    assert.ok(saux, 'an EM stays while one of its lanes matches');
    assert.equal(saux.dimmed, true);
    assert.deepEqual(saux.lanes.map((lane) => lane.card.id), ['ls1', 'ls2', 'ls3', 'ls4'], 'only the matching lanes stay');

    const yours = section(model, 'yours');
    assert.deepEqual(yours.rows.map((row) => row.card.id), ['em-queue', 'own-writing']);
    assert.equal(yours.rows[0].dimmed, undefined, 'an EM whose own row matches is not dimmed');
    assert.deepEqual(yours.rows[0].lanes.map((lane) => lane.card.id), ['lq1', 'lq2', 'lq3', 'lq4', 'lq5']);
    assert.equal(yours.rows[0].fold.lanes, 5, 'the fold counts the rows the filter kept');

    assert.deepEqual(section(model, 'programs').rows[0].lanes.map((lane) => lane.card.id), ['lo1', 'lo2', 'lo3']);
    assert.equal(section(model, 'automation').count, 2);
    assert.deepEqual(section(model, 'inactive'), { key: 'inactive', count: 0, rows: [] },
      'a running filter never matches an inactive row');

    // The filtered invariant: the section counts are exactly counts.running.
    assert.equal(sumSectionCounts(model), model.counts.running);
    assert.equal(sumSectionCounts(model), 16);
    // A dimmed EM row stays for its matching lanes and is not counted; every other row matches.
    for (const row of allRows(model)) { if (row.card && !row.dimmed) assert.equal(row.bucket, 'running'); } // heads carry no card
  });

  // ── purity ───────────────────────────────────────────────────────────────────────────────────────
  test('same input twice is deep-equal, and the input is never mutated', () => {
    const cards = liveFixture();
    const before = JSON.stringify(cards);
    const first = buildPhoneHomeModel(cards, { now: HOME_NOW });
    const second = buildPhoneHomeModel(cards, { now: HOME_NOW });
    assert.deepEqual(comparable(first, cards[0]), comparable(second, cards[0]));
    assert.equal(JSON.stringify(cards), before, 'the cards are untouched');

    const filtered = buildPhoneHomeModel(cards, { now: HOME_NOW, countFilter: 'needs_you' });
    assert.deepEqual(comparable(filtered, cards[0]), comparable(buildPhoneHomeModel(cards, { now: HOME_NOW, countFilter: 'needs_you' }), cards[0]));
    assert.equal(JSON.stringify(cards), before);
  });

  // ── The edge shapes the fixtures above do not reach ──────────────────────────────────────────────
  test('an EM that is not on screen (inactive) leaves its lanes to the Programs section', () => {
    const cards = [
      homeCard('em-off', 'inactive', { program: P_QUEUE }),
      homeLane('l-on', P_QUEUE, 'running'),
    ];
    const model = buildPhoneHomeModel(cards, { now: HOME_NOW });
    assert.deepEqual(section(model, 'programs').rows[0].lanes.map((row) => row.card.id), ['l-on']);
    assert.deepEqual(section(model, 'inactive').rows.map((row) => row.card.id), ['em-off']);
    assert.equal(model.counts.running, 1, 'the running lane is still counted exactly once');
    assert.equal(sumSectionCounts(model), 1);
  });

  test('a pinned EM never places its lanes itself; a pinned lane is counted and never placed', () => {
    const cards = [
      homeCard('em-pin', 'running', { program: P_SAUX }),
      homeLane('l-free', P_SAUX, 'running'),
      homeLane('l-pin', P_SAUX, 'running'),
      homeCard('own-pin', 'running'),
    ];
    const model = buildPhoneHomeModel(cards, { now: HOME_NOW, pinnedIds: new Set(['em-pin', 'l-pin', 'own-pin']) });
    assert.deepEqual(section(model, 'programs').rows[0].lanes.map((row) => row.card.id), ['l-free']);
    assert.deepEqual(section(model, 'yours').rows, [], 'pinned rows are not drawn');
    assert.deepEqual(section(model, 'needs_you').rows, []);
    assert.equal(model.counts.running, 4, 'pinned cards are still counted');
    assert.equal(sumSectionCounts(model) + pinnedCounted(cards, new Set(['em-pin', 'l-pin', 'own-pin']), ''), 4);
  });

  test('a duplicate EM for one program does not double-count its lanes', () => {
    const cards = [
      homeCard('em-a', 'running', { program: P_QUEUE }),
      homeCard('em-b', 'running', { program: P_QUEUE }),
      homeLane('l1', P_QUEUE, 'running'),
      homeLane('l2', P_QUEUE, 'running'),
    ];
    const model = buildPhoneHomeModel(cards, { now: HOME_NOW });
    assert.equal(model.counts.running, 4, 'two EM rows + two lanes');
    assert.equal(sumSectionCounts(model), 4);
    assert.deepEqual(section(model, 'yours').rows.map((row) => row.card.id), ['em-a', 'em-b']);
    assert.equal(section(model, 'yours').rows[0].lanes.length, 2, 'the first EM owns them');
    assert.equal(section(model, 'yours').rows[1].lanes.length, 0);
  });

  test('bad input never throws: it answers the empty model', () => {
    for (const bad of [null, undefined, 'nope', 42, {}]) {
      const model = buildPhoneHomeModel(bad, { now: HOME_NOW });
      assert.deepEqual(model.sections.map((sec) => sec.key), HOME_SECTIONS);
      assert.deepEqual(model.counts, { running: 0, needs_you: 0, recent: 0 });
      assert.equal(model.finishedAutomation, 0);
      assert.deepEqual(model.sections.map((sec) => sec.count), [0, 0, 0, 0, 0]);
    }
    const hostile = homeCard('h', 'running');
    Object.defineProperty(hostile, 'program', { get() { throw new Error('boom'); } });
    const model = buildPhoneHomeModel([hostile], { now: HOME_NOW });
    assert.deepEqual(model.sections.map((sec) => sec.key), HOME_SECTIONS, 'a getter that throws still yields a model');
    // An unknown countFilter is not a filter at all.
    const cards = liveFixture();
    assert.deepEqual(buildPhoneHomeModel(cards, { now: HOME_NOW, countFilter: 'nonsense' }).counts,
      buildPhoneHomeModel(cards, { now: HOME_NOW }).counts);
    assert.deepEqual(buildPhoneHomeModel(cards, { now: HOME_NOW, countFilter: 'nonsense' }).sections,
      buildPhoneHomeModel(cards, { now: HOME_NOW }).sections);
  });

  // ── The count invariant over randomized cards (the meta-test) ────────────────────────────────────
  test('the count invariant holds over 500 random cards for every countFilter value', () => {
    const { cards, pinnedIds } = randomFixture(500, 0x51ce5eed);
    // Pinned rows are counted but never placed, so the model must be built WITH the pin set before
    // the pinned rows can be added back by hand -- otherwise they are both placed and counted, twice.
    const plain = buildPhoneHomeModel(cards, { now: HOME_NOW, pinnedIds });
    const total = plain.counts.running + plain.counts.needs_you + plain.counts.recent;
    assert.equal(sumSectionCounts(plain) + pinnedCounted(cards, pinnedIds, ''), total,
      'chips == the four openable sections + the pinned rows they stand for');
    for (const filter of ['running', 'needs_you', 'recent']) {
      const model = buildPhoneHomeModel(cards, { now: HOME_NOW, pinnedIds, countFilter: filter });
      assert.deepEqual(model.sections.map((sec) => sec.key), HOME_SECTIONS, `${filter}: the layout is constant`);
      assert.deepEqual(model.counts, plain.counts, `${filter}: counts do not move`);
      assert.equal(sumSectionCounts(model) + pinnedCounted(cards, pinnedIds, filter), model.counts[filter],
        `${filter}: the filtered sections hold exactly that bucket's rows`);
      for (const row of allRows(model)) {
        if (row.card && !row.dimmed) assert.equal(row.bucket, filter, `${filter}: no stray bucket survives`); // heads; a dimmed EM
      }
    }
    // …and the same fixture with no pin at all (the plain unfiltered invariant).
    const noPins = buildPhoneHomeModel(cards, { now: HOME_NOW, pinnedIds: new Set() });
    assert.equal(sumSectionCounts(noPins), noPins.counts.running + noPins.counts.needs_you + noPins.counts.recent);
  });
});
