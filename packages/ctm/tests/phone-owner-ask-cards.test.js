'use strict';

// @test-inputs: ../public/m/owner-asks.js ../public/m/app.js ../public/m/index.html ../public/m/app.css ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-permission-card.js ../lib/owner-asks.js

// The phone's owner-ask
// items are CARDS.
//
// The phone renders the CORE module's inbox markup (shared with the desktop) but must also carry the
// rules to draw it: the phone stylesheet needs a `.owner-ask-*` rule for every class the core module
// emits, or each item falls back to browser-default HTML (one run-together line, plain buttons). A
// markup class the phone has no rule for is exactly that failure, so the coverage test
// ties the two together: every `owner-ask-*` class the core module (and the phone host) actually emits
// must have a rule scoped under `.owner-ask-phone` in public/m/app.css. It is a unit test on strings —
// no browser, no port (jsdom is not a dependency; the doubles below expose only what the module touches).
//
// The other two halves here are the phone-only behaviour the fix adds: tapping a card's title/prose
// detail expands it (state keyed by `data-owner-ask-item`, surviving a re-render) and never for a
// COMMAND, which is contained by height with its own scroll instead of being clipped; and the
// producer's clip says it clipped.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const phone = require('../public/m/owner-asks.js');
const core = require('../public/js/core/owner-asks-inbox.js');
const ownerAsks = require('../lib/owner-asks.js');
const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');

const APP_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.css'), 'utf8');

const BOX = 'box-a1';
const STALE = 'box-stale';

// ---------------------------------------------------------------------------------------------
// The coverage guard
// ---------------------------------------------------------------------------------------------

/** Every selector prelude in a stylesheet (comments stripped). `@media (…)` preludes come out too. */
function selectorPreludes(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const out = [];
  const re = /([^{}]+)\{/g;
  let match = re.exec(clean);
  while (match) {
    out.push(match[1].trim());
    match = re.exec(clean);
  }
  return out;
}

/**
 * Does `css` carry a rule that targets `.cls` under the `.owner-ask-phone` scope? The scope test is a
 * `(?![\w-])` boundary, so `.owner-ask-phone-list` is not mistaken for `.owner-ask-phone`, and a
 * compound such as `.owner-ask-detail.owner-ask-detail-code` still counts for `owner-ask-detail-code`.
 */
function hasPhoneRule(css, cls) {
  const escaped = cls.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  const scoped = new RegExp('\\.owner-ask-phone(?![\\w-])');
  const target = new RegExp('\\.' + escaped + '(?![\\w-])');
  return selectorPreludes(css).some((prelude) => prelude.split(',').some((part) => {
    const one = part.trim();
    return scoped.test(one) && target.test(one);
  }));
}

/** Every `owner-ask-*` class in one HTML string. */
function classesIn(html) {
  const out = new Set();
  for (const match of String(html).matchAll(/class="([^"]*)"/g)) {
    for (const name of match[1].split(/\s+/)) if (name.startsWith('owner-ask-')) out.add(name);
  }
  return out;
}

/** The kinds lib/owner-asks.js produces — the ones the stylesheet hands a colour of their own. */
const PRODUCER_KINDS = ['approval', 'grant', 'question', 'access', 'choice', 'phone_pairing'];

/**
 * A KIND CHIP for a name no producer declares. An EXTERNAL item brings its own kind, and the stylesheet
 * answers it with the neutral base `.owner-ask-kind` chip rather than inventing a colour per name — so
 * these, and only these, may have no rule of their own. A structural class never gets this exemption.
 */
function isUnknownKindChip(name) {
  const match = /^owner-ask-kind-(.+)$/.exec(name);
  return !!match && !PRODUCER_KINDS.includes(match[1]);
}

function ask(overrides) {
  return Object.assign({
    id: 'approval:a1', kind: 'approval', machine: BOX, machineName: 'box-a1', sessionId: 'demo-lane',
    sessionLabel: 'demo-lane', title: 'Approve a write', detail: 'git push origin main',
    createdAt: 1_700_000_000_000, expiresAt: null, actions: ['allow', 'deny', 'open'], ref: { approvalId: 'a1' },
  }, overrides || {});
}

/** One item of every kind the core module renders, plus an external item, a stale machine's group, and
 *  a QUEUED row on that stale machine — the markup the phone must style just as much. */
function everyKindPayload() {
  return {
    at: 1_700_000_000_000,
    machines: [
      { machine: BOX, machineName: 'box-a1', stale: false, derived: false, bootId: 'b0', seq: 1 },
      {
        machine: STALE, machineName: 'box-stale', stale: true, derived: false, bootId: 'b1', seq: 2,
        queued: [{ id: 'approval:s1', decision: 'allow', ttlSec: 28800, always: false, queuedAt: 1_700_000_000_000, expiresAt: 1_700_000_900_000 }],
      },
    ],
    asks: [
      ask({ id: 'approval:a1', kind: 'approval', machine: BOX }),
      ask({ id: 'grant:g1', kind: 'grant', machine: BOX, actions: ['open'] }),
      ask({ id: 'question:q1', kind: 'question', machine: BOX, actions: ['open'], detail: '' }),
      // The same kind WITH a context and an answer-form hint — the two nodes the question
      // card draws between the ask and the reply row (the fixture above has neither, so it would not
      // exercise the classes the phone must style).
      ask({
        id: 'question:q2', kind: 'question', machine: BOX, actions: ['open'],
        title: 'Deploy the four feature-off runs?', detail: 'The four runs differ only in feature flags.',
        howToAnswer: 'Say yes or no', ref: { questionId: 'q2' },
      }),
      ask({
        id: 'access:p1', kind: 'access', machine: BOX, sessionId: '', sessionLabel: '',
        ref: { pendingId: 'p1', tier: 'exec', callerMachine: BOX, callerSessionId: 'cs-1', openSessionId: 'cs-1' },
      }),
      ask({
        id: 'choice:c1', kind: 'choice', machine: BOX, actions: ['choose', 'open'],
        choice: { title: 'Pick one', fingerprint: 'fp-1', options: [{ value: '1', label: 'First' }] },
      }),
      ask({ id: 'pairing:pp1', kind: 'phone_pairing', machine: BOX, actions: ['open'] }),
      // A row the hub is holding for an unreachable machine: the queued row + its Cancel.
      ask({ id: 'approval:s1', kind: 'approval', machine: STALE, machineName: 'box-stale' }),
      // An EXTERNAL item (registerExternalAsks): its own buttons, one of them primary.
      ask({
        id: 'review:r1', kind: 'review', machine: STALE, machineName: 'box-stale', external: true,
        actions: [{ key: 'open', label: 'Open the review', primary: true }],
      }),
    ],
  };
}

test('every owner-ask-* class the inbox emits has a rule under .owner-ask-phone in public/m/app.css', () => {
  const payload = everyKindPayload();
  // The fixture carries a queued row, so its markup is covered by the same guard.
  assert.match(core.renderOwnerAskInbox(payload, {}), /data-owner-ask-queued="1"/);
  // The "waiting for you"
  // SESSION card (ownerAskSessionCardHtml) is a NEW card shape the core appends for a needs-you session
  // `ownerAskUnit` counted that no ask item showed. Render one so its classes are covered too — without
  // a fixture it would slip past this guard and render as browser-default HTML on the phone (the bug).
  const withSessionCard = core.renderOwnerAskInbox(payload, { needsYouSessions: [{ id: 'sess-uncovered', title: 'lane 7', machineName: 'box-beta' }] });
  assert.match(withSessionCard, /data-owner-ask-session="sess-uncovered"/, 'the fixture drew the session card');
  const emitted = new Set([
    ...classesIn(core.renderOwnerAskInbox(payload, {})),            // the core markup the phone renders
    ...classesIn(core.renderOwnerAskInbox({ asks: [], machines: [] }, {})), // the empty state
    ...classesIn(withSessionCard),                                  // the "waiting for you" session card
    ...classesIn(phone.renderOwnerAskHost(payload, { expanded: true, notice: 'Already answered' }).html),
  ]);
  assert.ok(emitted.size >= 15, `the fixture rendered ${emitted.size} owner-ask-* classes`);
  // The five producer kinds all reached the render, plus the external item's own class.
  for (const name of ['owner-ask-item', 'owner-ask-meta', 'owner-ask-kind', 'owner-ask-title',
    'owner-ask-detail', 'owner-ask-detail-code', 'owner-ask-session', 'owner-ask-age', 'owner-ask-actions',
    'owner-ask-action', 'owner-ask-action-primary', 'owner-ask-machine', 'owner-ask-machine-name',
    'owner-ask-machine-state', 'owner-ask-stale', 'owner-ask-inbox-list', 'owner-ask-empty',
    'owner-ask-pill', 'owner-ask-phone', 'owner-ask-phone-list', 'owner-ask-notice',
    // The question card's own two nodes.
    'owner-ask-hint', 'owner-ask-context',
    // The session card's own two nodes.
    'owner-ask-card', 'owner-ask-session-card']) {
    assert.ok(emitted.has(name), `the fixture exercises ${name}`);
  }
  for (const kind of PRODUCER_KINDS) {
    assert.ok(emitted.has('owner-ask-kind-' + kind), `the fixture exercises the ${kind} kind chip`);
  }
  const missing = [...emitted].filter((name) => !hasPhoneRule(APP_CSS, name) && !isUnknownKindChip(name)).sort();
  assert.deepEqual(missing, [],
    'every class the core module emits needs a phone rule, or the phone silently falls back to browser defaults');
});

test('the coverage check is not vacuous — an unknown class is reported missing', () => {
  assert.equal(hasPhoneRule(APP_CSS, 'owner-ask-not-a-real-class'), false,
    'a class with no rule must be reported, or the guard above proves nothing');
  assert.equal(hasPhoneRule(APP_CSS, 'owner-ask-item'), true);
  // The scope boundary: `.owner-ask-phone-list` is not the `.owner-ask-phone` scope.
  assert.equal(hasPhoneRule('.owner-ask-phone-list { display:block; }', 'owner-ask-item'), false);
  assert.equal(hasPhoneRule('.owner-ask-phone .owner-ask-item { display:block; }', 'owner-ask-item'), true);
});

// ---------------------------------------------------------------------------------------------
// A machine's QUIET permission line is never a phone card
// ---------------------------------------------------------------------------------------------

test('a machine entry carrying permissionNotes renders no phone card and no line', () => {
  const note = {
    machine: BOX, rowId: 'fda',
    text: 'Messages history and network-drive sessions are not read on this Mac (no Full Disk Access)',
  };
  const payload = {
    at: 1_700_000_000_000,
    machines: [{ machine: BOX, machineName: 'box-a1', stale: false, derived: false, bootId: 'b0', seq: 1, permissionNotes: [note] }],
    asks: [],
  };
  const html = core.renderOwnerAskInbox(payload, {});
  assert.doesNotMatch(html, /mac-permission-note/, 'the line is a DESKTOP Machine-card line');
  assert.doesNotMatch(html, /Full Disk Access/, 'and its text never reaches the owner-ask list');
  assert.doesNotMatch(html, /data-owner-ask-permission/, 'nor does it become an ask');
  // The phone host renders the SAME core markup: also clean, also no throw.
  const host = phone.renderOwnerAskHost(payload, { expanded: true });
  assert.equal(typeof host.html, 'string');
  assert.doesNotMatch(host.html, /Full Disk Access/);
  assert.doesNotMatch(host.html, /mac-permission-note/);
  assert.doesNotMatch(host.html, /data-owner-ask-permission/);
  // An ASK for that machine still renders normally — the note never suppresses a real ask.
  const withAsk = { ...payload, asks: [ask({ id: 'permission:fda:fp1', kind: 'permission', machine: BOX, actions: ['open', 'check'] })] };
  assert.match(core.renderOwnerAskInbox(withAsk, {}), /data-owner-ask-kind="permission"/);
});

// ---------------------------------------------------------------------------------------------
// The inline box is gone
// ---------------------------------------------------------------------------------------------

test('the phone list wrapper carries no inline style box and no nested scroller', () => {
  const view = phone.renderOwnerAskHost(everyKindPayload(), { expanded: true });
  assert.match(view.html, /class="owner-ask-phone-list" data-owner-ask-phone-list/);
  assert.doesNotMatch(view.html, /data-owner-ask-phone-list[^>]*style=/,
    'the box that produced the one border (and the max-height:60vh thumb-trap) is gone');
  assert.doesNotMatch(view.html, /max-height/);
  // The wrapper itself (and its `hidden`) is still what the pill toggles.
  const collapsed = phone.renderOwnerAskHost(everyKindPayload(), {});
  assert.match(collapsed.html, /data-owner-ask-phone-list[^>]* hidden/);
});

// ---------------------------------------------------------------------------------------------
// Expand on tap, keyed by data-owner-ask-item, surviving a re-render
// ---------------------------------------------------------------------------------------------

function fakeClassList(classes) {
  return {
    _classes: classes.slice(),
    contains(name) { return this._classes.includes(name); },
    add(name) { if (!this._classes.includes(name)) this._classes.push(name); },
    remove(name) { this._classes = this._classes.filter((one) => one !== name); },
  };
}

/** A host double whose `querySelectorAll` parses the HTML it was given, with REAL DOM node identity: the
 *  same markup hands back the same nodes, and a re-render (new markup) hands back new ones — which is
 *  why only a rule applied after the write survives a re-render. */
function fakeHost() {
  let cached = [];
  let cachedFor = null;
  const host = {
    innerHTML: '', hidden: true, listeners: [],
    addEventListener(type, fn) { host.listeners.push({ type, fn }); },
    querySelectorAll(selector) {
      if (selector !== '[data-owner-ask-item]') return [];
      if (cachedFor !== host.innerHTML) {
        cachedFor = host.innerHTML;
        cached = Array.from(host.innerHTML.matchAll(/data-owner-ask-item="([^"]*)"/g)).map((match) => ({
          key: match[1], classList: fakeClassList(['owner-ask-item']),
          getAttribute(name) { return name === 'data-owner-ask-item' ? match[1] : null; },
          parentNode: null,
        }));
      }
      return cached;
    },
    fire(type, event) { for (const listener of host.listeners) if (listener.type === type) listener.fn(event); },
  };
  return host;
}

/** A prose node inside `item` (`.owner-ask-title` / `.owner-ask-detail[-code]`), plus its ancestors. */
function proseNode(classes, item) {
  const node = {
    className: classes.join(' '), classList: fakeClassList(classes), parentNode: item || null,
    attrs: {},
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
  };
  return node;
}

function clickOn(node) {
  return { target: node, preventDefault() {}, defaultPrevented: true };
}

function mergedOf(asks) {
  return { at: 1_700_000_000_000, machines: [{ machine: BOX, machineName: 'box-a1', stale: false, derived: false, bootId: 'b0', seq: 1 }], asks: asks };
}

test('tapping a card\'s title expands it, tapping again collapses it — and a re-render keeps it open', async () => {
  const host = fakeHost();
  let payload = mergedOf([ask({ id: 'approval:a1', title: 'A very long title', detail: 'prose detail' })]);
  const view = phone.createOwnerAskView({ request: async () => payload, container: () => host });
  await view.refresh();
  const KEY = BOX + '/approval:a1';
  assert.ok(host.innerHTML.includes('data-owner-ask-item="' + KEY + '"'), 'the item is on screen');
  assert.equal(host.querySelectorAll('[data-owner-ask-item]')[0].classList.contains('owner-ask-expanded'), false);

  const item = { attrs: { 'data-owner-ask-item': KEY }, parentNode: null, classList: fakeClassList([]), getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; } };
  const title = proseNode(['owner-ask-title'], item);

  const opened = await view.handleClick(clickOn(title));
  assert.deepEqual(opened, { action: 'expand', key: KEY, expanded: true });
  assert.equal(host.querySelectorAll('[data-owner-ask-item]')[0].classList.contains('owner-ask-expanded'), true,
    'the item carries the class the phone stylesheet clamps against');

  const closed = await view.handleClick(clickOn(title));
  assert.deepEqual(closed, { action: 'expand', key: KEY, expanded: false });
  assert.equal(host.querySelectorAll('[data-owner-ask-item]')[0].classList.contains('owner-ask-expanded'), false);

  // Open it again, then let a NEW payload arrive: the HTML is rewritten and the card is still open.
  await view.handleClick(clickOn(title));
  const beforeLen = host.innerHTML.length;
  payload = mergedOf([
    ask({ id: 'approval:a1', title: 'A very long title', detail: 'prose detail' }),
    ask({ id: 'approval:a2', title: 'A second approval', detail: 'other' }),
  ]);
  await view.refresh();
  assert.notEqual(host.innerHTML.length, beforeLen, 'the re-read really rewrote the list');
  const open = host.querySelectorAll('[data-owner-ask-item]').filter((one) => one.classList.contains('owner-ask-expanded'));
  assert.deepEqual(open.map((one) => one.key), [KEY], 'the expand state is keyed by data-owner-ask-item, not by node identity');
});

test('a COMMAND is not a toggle target, and a button inside the card keeps its own action', async () => {
  const host = fakeHost();
  const posts = [];
  const view = phone.createOwnerAskView({
    request: async (requestPath, options) => {
      if (requestPath === phone.DECIDE_PATH) { posts.push(options.body); return { ok: true, state: 'resolved', decision: options.body.decision }; }
      return mergedOf([ask({ id: 'approval:a1', title: 'Approve', detail: 'npm publish --access public' })]);
    },
    container: () => host,
  });
  await view.refresh();
  const item = { attrs: { 'data-owner-ask-item': BOX + '/approval:a1' }, parentNode: null, classList: fakeClassList([]), getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; } };
  const command = proseNode(['owner-ask-detail', 'owner-ask-detail-code'], item);

  const tapped = await view.handleClick(clickOn(command));
  assert.deepEqual(tapped, { action: 'none' },
    'a command is contained by height with its own scroll — there is nothing to reveal, and its scroll keeps the touch');
  assert.equal(host.querySelectorAll('[data-owner-ask-item]')[0].classList.contains('owner-ask-expanded'), false);
  assert.equal(command.defaultPrevented, undefined, 'nothing was swallowed');

  // The buttons are unaffected: a decision still reaches the decide route and drops the item.
  const allow = { attrs: { 'data-owner-ask-decision': 'allow', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'approval:a1' }, disabled: false, parentNode: null, getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; } };
  const decided = await view.handleClick(clickOn(allow));
  assert.equal(decided.action, 'decide');
  assert.deepEqual(posts, [{ machine: BOX, id: 'approval:a1', decision: 'allow' }]);
});

// ---------------------------------------------------------------------------------------------
// A clipped field says it was clipped. This stays
// for the kinds that STILL cap at TITLE_MAX (160) — a question's title is the ask now and is never cut.
// ---------------------------------------------------------------------------------------------

/** One APPROVAL ask per `label`, through the producer's own adapter (TITLE_MAX = 160, unchanged). */
function approvalTitles(label) {
  return ownerAsks.approvalAsks({
    machine: BOX, machineName: 'box-a1', sessions: [{ id: 'demo-lane' }],
    attentionFrame: () => ({
      seq: 1,
      state: { kind: 'pending_review', state: 'waiting', requestId: 'shadow:1', actionable: false, decisionRowId: 42, label },
    }),
  }).items.map((item) => item.title);
}

/** Every item one question row produces, through the producer's own adapter (QUESTION_TITLE_MAX = 300). */
function questionItems(row) {
  return ownerAsks.questionAsks({
    sessions: [{ id: 'sess-1', label: 'demo-lane' }],
    ownerQuestions: { openSummary: () => [Object.assign({ id: 'q1', asked_at_ms: 1_700_000_000_000 }, row || {})] },
    machine: BOX, machineName: 'box-a1',
  }).items;
}

test('a title the producer really cuts ends with "…" INSIDE the cap; one that fits is untouched', () => {
  const long = 'connects to (box-b.relay.example.test — I be a sentence the user never gets to finish'.repeat(8);
  const [cut] = approvalTitles(long);
  assert.equal(cut.length, 160, 'the field still fits TITLE_MAX — the ellipsis is spent inside it');
  assert.ok(cut.endsWith('…'), 'the owner can see it was clipped');
  assert.ok(!cut.slice(0, -1).includes('…'), 'exactly one marker, and only at the end');
  assert.ok(cut.startsWith('connects to (box-b.relay.example.test — I be a sentence'), 'the text itself is unchanged otherwise');

  const short = 'Deploy to production?';
  assert.deepEqual(approvalTitles(short), [short], 'a value that fits carries no marker at all');

  // Exactly at the cap is not a clip: no marker, byte-for-byte.
  const exact = 'E'.repeat(160);
  assert.deepEqual(approvalTitles(exact), [exact]);
  // One past the cap is: 159 characters of the original, then the marker.
  const over = 'F'.repeat(161);
  const [clipped] = approvalTitles(over);
  assert.equal(clipped, 'F'.repeat(159) + '…');
});

test('whitespace still collapses first, so the cap counts the collapsed length', () => {
  const padded = '  line one\n\tline two  ' + 'g'.repeat(200);
  const [title] = approvalTitles(padded);
  assert.equal(title.length, 160);
  assert.ok(title.startsWith('line one line two g'), 'runs of whitespace collapse to one space before the cap');
  assert.ok(title.endsWith('…'));
});

test('a question title is the ask (never cut) and the full question is the detail', () => {
  const askText = 'Which of the four feature-off runs do you want me to re-run first?';
  const question = 'The situation and the trade-offs. '.repeat(22).trim(); // 690-ish chars, well under 1000
  const [item] = questionItems({ ask: askText, how_to_answer: 'Say A or B', question });
  assert.equal(item.title, askText, 'the title IS the ask — TITLE_MAX 160 would have cut this');
  assert.ok(!item.title.endsWith('…'), 'a store-accepted ask is never clipped');
  assert.equal(item.detail, question, 'the whole context rides detail, behind Details');
  assert.equal(item.howToAnswer, 'Say A or B', 'the hint names the answer form');

  // The store's own ceiling for an ask is 200; 200 still fits QUESTION_TITLE_MAX (300) whole.
  const maxAsk = 'Q'.repeat(199) + '?';
  const [atMax] = questionItems({ ask: maxAsk, how_to_answer: 'Say A or B', question: 'ctx' });
  assert.equal(atMax.title, maxAsk);
  assert.ok(!atMax.title.endsWith('…'), 'a store-accepted ask is never clipped, at the ceiling too');

  // A legacy row (no ask, the earlier shape): the title falls back to how_to_answer and there is no
  // hint line — the headline already IS the answer form, so a hint would repeat it.
  const [legacy] = questionItems({ how_to_answer: 'Say A or B', question });
  assert.equal(legacy.title, 'Say A or B');
  assert.equal(legacy.howToAnswer, '');
});

test('the phone lifts the 3-line clamp for a question title — its ask is never cut, its context scrolls in Details', () => {
  const scoped = ruleBodies(APP_CSS, '.owner-ask-phone .owner-ask-item[data-owner-ask-kind="question"] .owner-ask-title');
  assert.ok(scoped.length > 0, 'a question title has its own rule (or the 3-line clamp would cut the ask)');
  const decl = scoped.join(';');
  assert.match(decl, /line-clamp:\s*none/, 'the prose clamp is off for a question title: ' + decl);
  assert.match(decl, /overflow:\s*visible/, 'and nothing is hidden: ' + decl);
  // The Details BODY is likewise never clamped (the full question must be readable in the disclosure).
  const body = ruleBodies(APP_CSS, '.owner-ask-phone .owner-ask-context .owner-ask-detail');
  assert.ok(body.length > 0, 'the disclosure body has its own rule');
  assert.match(body.join(';'), /line-clamp:\s*none/, 'the disclosure body is never clamped');
  // Non-vacuous AND scoped: the generic title rule keeps the clamp for every other kind (the producer's clip).
  const generic = ruleBodies(APP_CSS, '.owner-ask-phone .owner-ask-title').join(';');
  assert.match(generic, /line-clamp:\s*3/, 'the other kinds still clamp at 3 lines');
});

// ---------------------------------------------------------------------------------------------
// Allow/Deny on a classifier escalation
// ---------------------------------------------------------------------------------------------

test('the phone renders Allow/Deny for a classifier-escalated pending_review, straight from `actions`', () => {
  // The phone host renders the CORE module's markup, and the core turns the producer's `actions` into
  // buttons generically (`_askActions` keeps allow/deny/choose/open) — so an item that NOW offers
  // allow/deny shows them on the phone with no phone-side change. Read-only verification, pinned.
  const items = ownerAsks.approvalAsks({
    machine: BOX, machineName: 'box-a1', sessions: [{ id: 'demo-lane' }],
    attentionFrame: () => ({
      seq: 1,
      state: { kind: 'pending_review', state: 'waiting', requestId: 'shadow:1', actionable: false, decisionRowId: 42, label: 'Review a classifier escalation' },
    }),
  }).items;
  assert.deepEqual(items[0].actions, ['allow', 'deny', 'open'], 'the producer offers Allow/Deny');
  const payload = {
    at: 1_700_000_000_000,
    machines: [{ machine: BOX, machineName: 'box-a1', stale: false, derived: false, bootId: 'b0', seq: 1, reach: 'live' }],
    asks: items,
  };
  const view = phone.renderOwnerAskHost(payload, { expanded: true });
  assert.match(view.html, /data-owner-ask-item="box-a1\/approval:shadow:1"/);
  assert.match(view.html, /data-owner-ask-decision="allow"/, 'the phone shows Allow');
  assert.match(view.html, /data-owner-ask-decision="deny"/, 'the phone shows Deny');

  // A pending_review with NO decisionRowId stays open-only — no Allow/Deny on the phone either.
  const openOnly = ownerAsks.approvalAsks({
    machine: BOX, machineName: 'box-a1', sessions: [{ id: 'demo-lane' }],
    attentionFrame: () => ({ seq: 1, state: { kind: 'pending_review', state: 'waiting', requestId: 'shadow:2', actionable: false, label: 'Escalation with no row id' } }),
  }).items;
  assert.deepEqual(openOnly[0].actions, ['open']);
  const openView = phone.renderOwnerAskHost({ ...payload, asks: openOnly }, { expanded: true });
  assert.doesNotMatch(openView.html, /data-owner-ask-decision="allow"/, 'no resolver id ⇒ no Allow button');
});

// ---------------------------------------------------------------------------------------------
// The phone report — the answer FIELD and the ONE reason line
// ---------------------------------------------------------------------------------------------
//
// A question card's free-text answer field must render as a real control — border, label and
// placeholder — and keep the prose class OFF the reply row, so the tap that focuses it never flips the
// card's clamp instead. The inert-Send explanation is the row's own reason line and appears ONCE: the
// core controller's toast is not also spliced in as a card notice above the chip row.
//
// The cells a unit test can hold: the CORE module supplies the placeholder + the field hook; the PHONE
// stylesheet supplies the input look keyed on that hook (and the desktop popover its own); the PHONE
// dispatcher stops treating the reply row as prose; and an inert-control explanation is NOT turned into a
// card notice while every other notice still is. The browser-level truth — the box, the computed colour,
// the focus — belongs to a browser test, not here.

const { makeElement, parseHtmlFragment } = require('./helpers/mr-dom-shim');

const REPLY_KEY = BOX + '/question:q1';

/** A question ask with the reply action — the shape a converted EM question reaches the phone as. */
function replyAsk(overrides) {
  return ask(Object.assign({
    id: 'question:q1', kind: 'question', sessionId: 'sess-1', sessionLabel: 'lane 1',
    title: 'Which arm?', detail: 'Run which arm of the comparison?',
    actions: ['reply', 'open'], ref: { questionId: 'q1' },
  }, overrides || {}));
}

/** `mr-dom-shim` answers `.class` and searches in popped order; production asks for ATTRIBUTES and wants
 *  the FIRST match in document order. This makes the parsed tree behave like a browser's. */
function shimSelectorMatcher(selector) {
  const attr = /^\[([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?\]$/.exec(String(selector || ''));
  if (attr) {
    return (node) => {
      const value = typeof node.getAttribute === 'function' ? node.getAttribute(attr[1]) : null;
      return value !== null && value !== undefined && (attr[2] === undefined || value === attr[2]);
    };
  }
  const cls = /^\.([A-Za-z0-9_-]+)$/.exec(String(selector || ''));
  if (cls) return (node) => String(node.className || '').split(/\s+/).includes(cls[1]);
  return () => false;
}

/** `mr-dom-shim` nodes lack `removeAttribute` and document-order queries, both of which the reply row
 *  uses (`_oacSyncReplyDraft` clears `aria-disabled` with `removeAttribute`; `_oacReplyEmptyLine` asks for
 *  the FIRST reason line). A browser has both, so this overlay completes the double: a locally-touched
 *  attribute wins over the parsed one, `null` meaning "removed". */
function shimBindDom(root) {
  const walk = (node) => {
    if (typeof node.getAttribute === 'function') {
      const parsedGet = node.getAttribute;
      const local = Object.create(null);
      node.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(local, name) ? local[name] : parsedGet.call(node, name));
      node.setAttribute = (name, value) => { local[name] = String(value); };
      node.removeAttribute = (name) => { local[name] = null; };
    }
    node.closest = (selector) => {
      const match = shimSelectorMatcher(selector);
      for (let at = node; at; at = at.parentNode) if (match(at)) return at;
      return null;
    };
    node.querySelectorAll = (selector) => {
      const match = shimSelectorMatcher(selector);
      const out = [];
      const visit = (one) => { for (const child of one.children || []) { if (match(child)) out.push(child); visit(child); } };
      visit(node);
      return out;
    };
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    for (const child of node.children || []) walk(child);
  };
  walk(root);
}

/** A host whose `innerHTML` really parses: the module writes markup and the click below lands on the node
 *  that markup produced, never on a hand-built stub. */
function domHost() {
  const node = makeElement('div');
  node.hidden = true;
  let raw = '';
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,
    get() { return raw; },
    set(value) {
      raw = String(value == null ? '' : value);
      node.children.length = 0;
      for (const child of parseHtmlFragment(raw)) { child.parentNode = node; node.children.push(child); }
      shimBindDom(node);
    },
  });
  return node;
}

/** A document double: the page-level `input` listener the reply FIELD rides on, and the visibility hook. */
function phoneDoc() {
  const listeners = [];
  return {
    hidden: false, visibilityState: 'visible', listeners,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    getElementById: () => null,
    fire(type, event) { for (const listener of listeners) if (listener.type === type) listener.fn(event); },
  };
}

/** Install the phone view the way app.js does — ONE authenticated request path — and OPEN the list (the
 *  pill's own tap) so the question card, and the reply row inside it, is really in the host. The read is
 *  answered with the merged payload; a `/queue-send` path answers the delivered verdict. */
async function mountReplyCard(overrides) {
  const host = domHost();
  const doc = phoneDoc();
  const posts = [];
  const request = async (requestPath, options) => {
    if (String(requestPath).indexOf('/queue-send') !== -1) {
      posts.push({ path: requestPath, options: options });
      return { ok: true, txnId: options && options.body && options.body.txnId, delivered: true, deliveredAt: 1, duplicate: false };
    }
    return mergedOf([replyAsk(overrides)]);
  };
  const view = phone.install({ request: request, container: () => host, document: doc });
  await view.refresh();
  const pill = host.querySelector('[data-owner-ask-pill]');
  assert.ok(pill, 'the phone drew the pill');
  await view.handleClick(clickOn(pill));
  assert.match(host.innerHTML, new RegExp('data-owner-ask-item="' + REPLY_KEY.replace(/\//g, '\\/') + '"'), 'the list is open on the question');
  return { host, doc, posts, view };
}

const countOf = (html, needle) => String(html).split(needle).length - 1;

/** The declaration block of every rule whose prelude contains `needle` (comments stripped). */
function ruleBodies(css, needle) {
  const clean = String(css).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m = re.exec(clean);
  while (m) {
    if (m[1].includes(needle)) out.push(m[2]);
    m = re.exec(clean);
  }
  return out;
}

/** The value of one declaration inside a rule body ('' when absent). */
function declValue(body, prop) {
  const m = new RegExp('(?:^|;)\\s*' + prop + '\\s*:\\s*([^;]+)').exec(String(body || ''));
  return m ? m[1].trim() : '';
}

test('a question card is ask → answer controls → Details → field → Send, and no chrome lines', () => {
  const html = core.renderOwnerAskInbox(mergedOf([replyAsk()]), {});
  // The field: a text input that says what it is for. A missing placeholder was the unreadable black bar.
  assert.match(html, /<input type="text" class="owner-ask-detail" data-owner-ask-reply-input="box-a1\/question:q1"/);
  assert.match(html, /placeholder="[^"]+"/, 'an empty field must say what it is for');
  assert.match(html, /aria-label="Your answer"/);
  // The row keeps its own hook: the phone styles the field through it, and the dispatcher tells the row
  // apart from prose with it.
  assert.match(html, /<div class="owner-ask-detail" data-owner-ask-reply="box-a1\/question:q1">/);

  // The two chrome lines are gone — no "type an answer first", no "Sends your answer
  // into …". Send is already `aria-disabled` on an empty draft, and its label now names the destination.
  assert.equal(countOf(html, 'type an answer first'), 0, 'the empty-draft line is removed');
  assert.doesNotMatch(html, /Sends your answer into/, 'the reply hint line is removed');
  assert.doesNotMatch(html, /data-owner-ask-reply-hint="1"/, 'and its hook is not emitted either');
  // The Send button names the destination.
  assert.match(html, /data-owner-ask-reply-send="box-a1\/question:q1"[^>]*>Send to lane 1</, 'Send names the session');
  assert.match(html, />Send to lane 1</);
  assert.equal(countOf(html, 'Send to session'), 0, 'the old label is gone');

  // The card reads top-down: chips → ask → answer controls → Details → field → Send.
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('class="owner-ask-meta"') < at('class="owner-ask-title"'), 'chips first');
  assert.ok(at('class="owner-ask-title"') < at('data-owner-ask-context="1"'), 'then the ask, then the Details disclosure');
  assert.ok(at('data-owner-ask-context="1"') < at('data-owner-ask-reply-input='), 'Details, then the field');
  assert.ok(at('data-owner-ask-reply-input=') < at('data-owner-ask-reply-send='), 'the field, then Send');
  // The full question is behind the disclosure; the ask itself is the visible title.
  assert.match(html, /<details class="owner-ask-context" data-owner-ask-context="1"><summary>Details<\/summary>/);
  assert.match(html, /data-owner-ask-detail="1">Run which arm of the comparison\?</);
  assert.ok(at('Run which arm of the comparison?') > at('data-owner-ask-context="1"'), 'the context is inside Details');
});

test('the phone stylesheet makes the field read as an INPUT in dark theme (and it is not vacuous)', () => {
  const bodies = ruleBodies(APP_CSS, '[data-owner-ask-reply-input]');
  assert.ok(bodies.length > 0, 'public/m/app.css has a rule for the field hook — without one it is UA chrome (the black bar)');
  const scoped = ruleBodies(APP_CSS, '.owner-ask-phone .owner-ask-detail[data-owner-ask-reply-input]');
  assert.ok(scoped.length > 0, 'the field rule is scoped under .owner-ask-phone, the phone card scope');
  const decl = scoped.join(';');
  assert.match(declValue(decl, 'border'), /solid/, 'a visible border is what tells the owner it is a field');
  assert.ok(declValue(decl, 'background').length > 0, 'a background contrasting with the card');
  assert.ok(declValue(decl, 'color').length > 0, 'a text colour, so the answer is readable');
  assert.ok(parseFloat(declValue(decl, 'min-height')) >= 40, 'min-height ≥ 40px: ' + declValue(decl, 'min-height'));
  assert.ok(parseFloat(declValue(decl, 'font-size')) >= 16, 'font-size ≥ 16px stops iOS zoom-on-focus: ' + declValue(decl, 'font-size'));
  assert.equal(declValue(decl, 'width'), '100%', 'full width');
  // The prose look the field used to inherit (a clamp) must be neutralized on the control.
  assert.match(decl, /line-clamp:\s*none/, 'the prose clamp is off: ' + decl);
  // The placeholder is visible, not the UA dim-on-dark default.
  const placeholder = ruleBodies(APP_CSS, '[data-owner-ask-reply-input]::placeholder');
  assert.ok(placeholder.length > 0, 'a ::placeholder rule exists');
  assert.equal(declValue(placeholder.join(';'), 'opacity'), '1', 'placeholder fully opaque');

  // Non-vacuous: a selector the sheet does not carry finds nothing.
  assert.deepEqual(ruleBodies(APP_CSS, '[data-owner-ask-not-a-real-hook]'), []);
});

test('the DESKTOP popover styles the same field (it shares .owner-ask-detail, so it needed a rule too)', () => {
  const style = require('../public/js/core/owner-asks-inbox-style.js').OWNER_ASK_STYLE;
  const bodies = ruleBodies(style, '.owner-ask-detail[data-owner-ask-reply-input]');
  assert.ok(bodies.length > 0, 'the desktop popover carries a rule for the field hook');
  const decl = bodies.join(';');
  assert.ok(declValue(decl, 'border').length > 0, 'a border');
  assert.ok(declValue(decl, 'background').length > 0, 'a background');
  assert.equal(declValue(decl, 'width'), '100%');
  assert.ok(ruleBodies(style, '[data-owner-ask-reply-input]::placeholder').length > 0, 'and a placeholder rule');
});

test('a tap on the FIELD is the row\'s, not the prose toggle — the card does not expand and nothing posts', async () => {
  const { host, posts, view } = await mountReplyCard();
  const field = host.querySelector('[data-owner-ask-reply-input="' + REPLY_KEY + '"]');
  assert.ok(field, 'the field is on the card');
  const item = () => host.querySelector('[data-owner-ask-item="' + REPLY_KEY + '"]');
  assert.equal(item().classList.contains('owner-ask-expanded'), false, 'the card starts collapsed');

  const tapped = await view.handleClick(clickOn(field));
  assert.deepEqual(tapped, { action: 'none' }, 'the reply row consumed the tap');
  assert.equal(item().classList.contains('owner-ask-expanded'), false, 'tapping the field never flips the prose clamp');
  assert.equal(posts.length, 0, 'and it sends nothing');

  // No preventDefault on the row's own tap: the platform keeps its focus behaviour, which is exactly how
  // the field gets focused on a real phone.
  let prevented = 0;
  const event = { target: field, preventDefault() { prevented += 1; } };
  assert.deepEqual(await view.handleClick(event), { action: 'none' });
  assert.equal(prevented, 0, 'nothing was swallowed');

  // The prose toggle still works on the card's own prose (the guard is scoped to the reply row).
  const title = host.querySelector('.owner-ask-title');
  assert.ok(title, 'the title is on the card');
  const opened = await view.handleClick(clickOn(title));
  assert.deepEqual(opened, { action: 'expand', key: REPLY_KEY, expanded: true });
  assert.equal(item().classList.contains('owner-ask-expanded'), true, 'prose still expands');
});

test('an empty draft shows no explanation line — Send is simply inert, and nothing is added above the chips', async () => {
  const { host, posts, view } = await mountReplyCard();
  const send = host.querySelectorAll('[data-owner-ask-reply-send="' + REPLY_KEY + '"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0];
  assert.ok(send, 'the Send button is the reply-send control with no dialog option');
  assert.equal(send.getAttribute('aria-disabled'), 'true', 'an empty field\'s Send is inert from the first paint');
  assert.equal(countOf(host.innerHTML, 'type an answer first'), 0, 'no explanation line was ever drawn');

  const outcome = await view.handleClick(clickOn(send));
  assert.deepEqual(outcome, { action: 'reply' }, 'still the reply controller\'s event');
  assert.equal(posts.length, 0, 'nothing was posted');
  assert.equal(countOf(host.innerHTML, 'type an answer first'), 0, 'and none is added on the tap either');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-notice/, 'no bordered notice box above the chip row');
  assert.doesNotMatch(host.innerHTML, /data-owner-ask-reason="1"/, 'no reason line on the row at all');
});

test('the inert-explanations filter is narrow — every OTHER notice still lands on the card', async () => {
  const { host, view } = await mountReplyCard();
  // A decision outcome is not an inert-control explanation: it must still be drawn (the owner must be told).
  view.notice(REPLY_KEY, 'Allowed demo-lane to push', 'info');
  assert.match(host.innerHTML, new RegExp('data-owner-ask-notice[^>]*>Allowed demo-lane to push<'), 'a genuine notice still renders');
  // The host-level fallback (a notice whose card has left) is untouched too.
  view.notice(null, 'Already answered', 'info');
  assert.match(host.innerHTML, /Already answered/);
});

test('typing clears the empty-draft aria-disabled IN PLACE; clearing the field sets it again — no line ever appears', async () => {
  const { host, doc } = await mountReplyCard();
  const field = host.querySelector('[data-owner-ask-reply-input="' + REPLY_KEY + '"]');
  const send = host.querySelectorAll('[data-owner-ask-reply-send="' + REPLY_KEY + '"]')
    .filter((node) => node.getAttribute('data-owner-ask-reply-option') === null)[0];
  assert.equal(send.getAttribute('aria-disabled'), 'true', 'the empty field starts inert');
  assert.equal(countOf(host.innerHTML, 'type an answer first'), 0, 'and carries no line');

  // Type: the flag is lifted in place, without a re-render (a re-render would drop the field's focus).
  field.value = 'Run the paired arm';
  doc.fire('input', { target: field });
  assert.equal(host.querySelector('[data-owner-ask-reply-input="' + REPLY_KEY + '"]'), field, 'the field survived: no re-render');
  assert.equal(send.getAttribute('aria-disabled'), null, 'typing clears the empty-field aria-disabled in place');
  assert.equal(countOf(host.innerHTML, 'type an answer first'), 0, 'still no line while there is text');

  // Clear it: Send is inert again, and no explanation line is inserted anywhere on the row.
  field.value = '';
  doc.fire('input', { target: field });
  assert.equal(send.getAttribute('aria-disabled'), 'true', 'the empty field disables Send again');
  const item = host.querySelector('[data-owner-ask-item="' + REPLY_KEY + '"]');
  assert.equal(item.querySelectorAll('[data-owner-ask-reason="1"]').length, 0, 'no reason line is re-inserted');
  assert.equal(countOf(host.innerHTML, 'type an answer first'), 0);
});

// ---------------------------------------------------------------------------------------------
// The phone host still renders through the core module (a regression guard for the markup change)
// ---------------------------------------------------------------------------------------------

test('the host markup is still the core module\'s, plus the phone wrapper and the notice line', () => {
  const view = phone.renderOwnerAskHost(everyKindPayload(), { expanded: true, notice: 'Allowed demo-lane to push' });
  assert.match(view.html, /<div class="owner-ask-phone" data-owner-ask-phone>/);
  assert.match(view.html, /data-owner-ask-notice[^>]*role="status"/);
  assert.match(view.html, /data-owner-ask-machine-head="box-a1"/);
  assert.match(view.html, /data-owner-ask-item="box-a1\/approval:a1"/);
  // Nothing waiting but a notice still renders the notice — the phone's only say about an answer.
  const noticeOnly = phone.renderOwnerAskHost({ asks: [], machines: [] }, { notice: 'Already answered' });
  assert.equal(noticeOnly.hidden, false);
  assert.match(noticeOnly.html, /Already answered/);
});

// ---------------------------------------------------------------------------------------------
// The ask-first shape,
// through the PRODUCER and the SHARED renderer the phone and the desktop popover both draw.
// ---------------------------------------------------------------------------------------------

// The fixture is a 690-character question whose ask is last, so its first "?" sits well past the old
// 160-char title cut.
const Q_980_HEAD = 'Status sample: the nightly migration ran at 02:10 UTC, ahead of the canary window, '
  + 'so the new schema is already live and the planned rollback rehearsal no longer has a clean '
  + 'slot. The remaining checks are running now. ';
const Q_980_TAIL = 'For the two pending checks, which do you want? (A) Run them on a separate staging host '
  + 'with DRY_RUN=1 (about $1.20 more). (B) Skip the dry runs in this sample and revisit the '
  + 'rehearsal only if you later approve the full run.';
const Q_980 = Q_980_HEAD + 'x'.repeat(690 - Q_980_HEAD.length - Q_980_TAIL.length) + Q_980_TAIL;
const ASK_980 = 'For the two pending checks, which do you want?';
const HOW_980 = 'say "A" or "B"';
const OPTS_980 = ['A: separate staging host', 'B: skip the dry runs'];

/** One row through the producer, then through the SHARED renderer the phone host draws. */
function renderQuestionRow(row) {
  const { items } = ownerAsks.questionAsks({
    sessions: [{ id: 'sess-1', label: 'token' }],
    ownerQuestions: { openSummary: () => [Object.assign({ id: 'oq_sample00a1b2c3d4', asked_at_ms: 1_700_000_000_000 }, row)] },
    machine: BOX, machineName: 'box-a1',
  });
  return { items, html: core.renderOwnerAskInbox(mergedOf(items), { now: 1_700_000_000_000 }) };
}

test('the sample row renders its ask whole ABOVE Details, and its full 690 chars inside', () => {
  assert.equal(Q_980.length, 690, 'fixture: the question is 690 characters');
  assert.ok(Q_980.indexOf('?') > 160, 'the ask is past the 160-char title cut');
  const { items, html } = renderQuestionRow({ ask: ASK_980, how_to_answer: HOW_980, question: Q_980, options: OPTS_980 });
  assert.equal(items[0].title, ASK_980, 'the title IS the ask — untouched');
  assert.equal(items[0].detail, Q_980, 'the detail is the full question — untouched');
  assert.equal(items[0].howToAnswer, HOW_980);
  // Visible, in order: ask → option buttons → the closed Details → the field.
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('class="owner-ask-title"') < at(ASK_980), 'the ask is the headline');
  assert.ok(at(ASK_980) < at('data-owner-ask-reply-options="1"'), 'the ask is OUTSIDE Details, above its buttons');
  assert.ok(at('data-owner-ask-reply-options="1"') < at('data-owner-ask-context="1"'), 'then the disclosure');
  assert.ok(at('data-owner-ask-context="1"') < at('data-owner-ask-reply-input='), 'then the field');
  assert.match(html, /<details class="owner-ask-context" data-owner-ask-context="1"><summary>Details<\/summary>/,
    'the disclosure starts CLOSED — no `open` attribute');
  assert.ok(at('data-owner-ask-context="1"') < at(Q_980_TAIL), 'the whole question is inside Details');
  assert.doesNotMatch(html, /…<\/div>/, 'nothing is ellipsized');
});

test('the same row as a LEGACY row (no ask) shows how_to_answer as the headline and no hint line', () => {
  const { items, html } = renderQuestionRow({ how_to_answer: HOW_980, question: Q_980 });
  assert.equal(items[0].title, HOW_980, 'the headline falls back to how_to_answer');
  assert.equal(items[0].howToAnswer, '', 'no hint line — the headline already IS the answer form');
  assert.equal(countOf(html, 'data-owner-ask-hint="1"'), 0);
  assert.ok(html.indexOf('say &quot;A&quot; or &quot;B&quot;') < html.indexOf('data-owner-ask-context="1"'),
    'the fallback headline is outside Details too');
  assert.ok(html.indexOf(Q_980_TAIL) > html.indexOf('data-owner-ask-context="1"'), 'and the context is inside it');
});

test('without options the card shows the how_to_answer hint line, still above Details', () => {
  const { html } = renderQuestionRow({ ask: ASK_980, how_to_answer: HOW_980, question: Q_980 });
  assert.match(html, /<div class="owner-ask-hint" data-owner-ask-hint="1">say &quot;A&quot; or &quot;B&quot;<\/div>/);
  assert.equal(countOf(html, 'data-owner-ask-reply-options="1"'), 0, 'no options: no button row');
  assert.ok(html.indexOf(ASK_980) < html.indexOf('data-owner-ask-hint="1"'), 'the ask comes first');
  assert.ok(html.indexOf('data-owner-ask-hint="1"') < html.indexOf('data-owner-ask-context="1"'), 'the hint before Details');
});

test('meta-test: EVERY store-accepted question shape shows its ask (or how_to_answer) whole, outside Details', () => {
  const rows = [];
  for (const len of [20, 160, 161, 690, 1000]) {
    const question = 'Q'.repeat(len - 1) + '?';   // 20..1000, whitespace-collapsed, no newline
    rows.push({ row: { ask: ASK_980, how_to_answer: HOW_980, question }, head: ASK_980, options: false });
    rows.push({ row: { ask: ASK_980, how_to_answer: HOW_980, question, options: OPTS_980 }, head: ASK_980, options: true });
    rows.push({ row: { how_to_answer: HOW_980, question }, head: HOW_980, options: false });   // legacy
  }
  for (const { row, head, options } of rows) {
    const { items, html } = renderQuestionRow(row);
    const label = `len ${row.question.length}, ask ${row.ask ? 'yes' : 'no'}, options ${options ? 'yes' : 'no'}`;
    assert.equal(items.length, 1, label);
    assert.equal(items[0].title, head, label + ': the headline is the ask (or how_to_answer)');
    assert.ok(!items[0].title.endsWith('…') && !items[0].detail.endsWith('…'), label + ': never cut');
    const detailsAt = html.indexOf('data-owner-ask-context="1"');
    assert.ok(detailsAt > 0, label + ': the context has a disclosure');
    assert.ok(html.indexOf(escapeHtml(head)) > -1 && html.indexOf(escapeHtml(head)) < detailsAt,
      label + ': the headline is visible OUTSIDE Details');
    assert.ok(html.indexOf(row.question) > detailsAt, label + ': the whole question is INSIDE Details');
    if (options) assert.ok(html.indexOf('data-owner-ask-reply-options="1"') < detailsAt, label + ': buttons above Details');
  }
});

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------------------------
// On /m/ Status a `permission` card must render its full action row (its Allow/Deny controls, not
// only Dismiss), which public/m/index.html provides by loading the module that renders that row —
// public/js/core/owner-asks-permission-card.js. These three cells pin the fix: the phone shell loads
// the module (in order, on the phone asset epoch); the phone's card path renders its buttons; and a
// click travels the phone's ONE authenticated decide path (`request`), never a bare `fetch`.
// ---------------------------------------------------------------------------------------------

const PHONE_SHELL_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
const PERMISSION_MODULE_REL = path.join('..', 'public', 'js', 'core', 'owner-asks-permission-card.js');

/** The permission item lib/owner-asks-permission.js emits, as it reaches the phone. */
function permissionAsk(overrides) {
  return ask(Object.assign({
    id: 'permission:fda:9d2f0c14', kind: 'permission', machine: BOX, machineName: 'box-a1',
    sessionId: '', sessionLabel: '',
    title: 'Turn on Full Disk Access for Memda on box-a1',
    detail: 'A person must switch it on in System Settings on box-a1, or a device-management profile can grant it.',
    actions: ['open', 'check', 'dismiss'],
    ref: { rowId: 'fda', status: 'denied', fingerprint: '9d2f0c14', paneUrls: [] },
  }, overrides || {}));
}

test('the phone shell loads the permission-card module before owner-asks-cards.js, on the phone asset epoch', () => {
  const tags = [...PHONE_SHELL_HTML.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  const permissionAt = tags.findIndex((src) => src.indexOf('/js/core/owner-asks-permission-card.js') === 0);
  const cardsAt = tags.findIndex((src) => src.indexOf('/js/core/owner-asks-cards.js') === 0);
  assert.ok(permissionAt >= 0, 'public/m/index.html loads the permission-card module');
  assert.ok(cardsAt >= 0, 'public/m/index.html loads owner-asks-cards.js');
  assert.ok(permissionAt < cardsAt, 'the module loads BEFORE the card renderer that resolves its names at eval time');
  assert.equal(tags[permissionAt], '/js/core/owner-asks-permission-card.js?v=__CTM_MOBILE_ASSET__',
    'and rides the same phone cache key its neighbours do');
  // The renderer resolves those names global-first (`_oacPermission`), so the classic <script> load
  // must really expose them: evaluate the module the way the browser does — no `module`, no `require`.
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, PERMISSION_MODULE_REL), 'utf8'), sandbox);
  assert.equal(typeof sandbox.permissionAskActionsHtml, 'function', 'permissionAskActionsHtml is a page global');
  assert.equal(typeof sandbox.permissionAskNoteHtml, 'function', 'permissionAskNoteHtml is a page global');
});

test('a permission item rendered through the phone card path shows Open on <machine>, Check again and Dismiss', () => {
  const html = phone.renderOwnerAskHost(mergedOf([permissionAsk()]), { expanded: true }).html;
  assert.match(html, /data-owner-ask-kind="permission"/);
  assert.match(html, /data-owner-ask-permission="open"[^>]*>Open on box-a1</);
  assert.match(html, /data-owner-ask-permission="check"[^>]*>Check again</);
  assert.match(html, /data-owner-ask-permission-note="1"/);
  assert.equal(countOf(html, 'data-owner-ask-hide="1"'), 1, 'exactly one Dismiss');
  assert.doesNotMatch(html, /data-owner-ask-decision="allow"/, 'a permission card is never answered by Allow');
  assert.doesNotMatch(html, /data-owner-ask-decision="open"/, 'nor by the generic go-to-session open leg');
  // The phone holds no machine row url, so the module offers no Screen Share link here.
  assert.equal(typeof globalThis.machinesPageRowUrl, 'undefined');
  assert.equal(countOf(html, 'data-owner-ask-permission="screen"'), 0);
  // The two buttons dress in classes the phone stylesheet really styles, so the fix is not unstyled HTML.
  assert.match(html, /class="owner-ask-action owner-ask-action-primary" data-owner-ask-permission="open"/);
  assert.ok(hasPhoneRule(APP_CSS, 'owner-ask-action'));
  assert.ok(hasPhoneRule(APP_CSS, 'owner-ask-action-primary'));
});

test('a phone "Open on" click posts through the phone\'s authenticated decide path, and "Check again" writes the answer', async () => {
  const doc = phoneDoc();
  const host = domHost();
  const calls = [];
  const request = async (requestPath, options) => {
    if (requestPath === phone.DECIDE_PATH) {
      const body = options && options.body;
      calls.push({ path: requestPath, method: options && options.method, authScope: options && options.authScope, body: body });
      return body && body.decision === 'check'
        ? { ok: true, state: 'granted', status: 'granted' }
        : { ok: true, state: 'opened', opened: ['fda'], machine: BOX };
    }
    return mergedOf([permissionAsk()]);
  };
  const priorDocument = globalThis.document;
  const priorBound = globalThis.__ctmOwnerAskPermissionBound;
  try {
    // The module binds its ONE capture-phase click listener to `document` at eval time; load it fresh
    // with a document double, exactly as the phone shell's <script> tag does.
    delete require.cache[require.resolve('../public/js/core/owner-asks-permission-card.js')];
    globalThis.document = doc;
    require('../public/js/core/owner-asks-permission-card.js');
    const view = phone.install({ request: request, container: () => host, document: doc });
    await view.refresh();
    await view.handleClick(clickOn(host.querySelector('[data-owner-ask-pill]')));
    const open = host.querySelector('[data-owner-ask-permission="open"]');
    const check = host.querySelector('[data-owner-ask-permission="check"]');
    assert.ok(open && check, 'the phone card really rendered both decision buttons');
    assert.equal(typeof globalThis.CTM_OWNER_ASK_PERMISSION_DEPS.fetchImpl, 'function',
      'install() published the phone\'s authenticated fetch on the module\'s page seam');
    doc.fire('click', clickOn(open));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, phone.DECIDE_PATH);
    assert.equal(calls[0].authScope, 'action', 'the decide rode the phone\'s authenticated request path');
    assert.deepEqual(calls[0].body, { machine: BOX, id: 'permission:fda:9d2f0c14', decision: 'open' });
    doc.fire('click', clickOn(check));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, { machine: BOX, id: 'permission:fda:9d2f0c14', decision: 'check' });
    assert.equal(host.querySelector('[data-owner-ask-permission-note]').textContent, 'Granted',
      'a granted answer lands on the phone card the same way it does on the desktop');
  } finally {
    if (priorDocument === undefined) delete globalThis.document; else globalThis.document = priorDocument;
    if (priorBound === undefined) delete globalThis.__ctmOwnerAskPermissionBound; else globalThis.__ctmOwnerAskPermissionBound = priorBound;
    delete globalThis.CTM_OWNER_ASK_PERMISSION_DEPS;
    delete require.cache[require.resolve('../public/js/core/owner-asks-permission-card.js')];
  }
});

// ---------------------------------------------------------------------------------------------
// The app.js needs-you
// push must REPAINT the module. app.js computes the Asks TILE synchronously and pushes the needs-you
// session rows (CtmPhoneOwnerAsks.noteNeedsYouSessions), but the module's pill + list are drawn by its
// own render(), which last ran when /api/owner-asks resolved — before that push. A cold load could show
// tile 2, pill 1 and one card until some later render reconciled them. noteNeedsYouSessions now
// repaints every live view when the pushed set CHANGES (never on an unchanged push, never a timer).
// ---------------------------------------------------------------------------------------------

test('a changed noteNeedsYouSessions push repaints the pill and the cards, with no other call', async () => {
  const host = fakeHost();
  const SESSION = 'sess-uncovered';
  // One ask item covering NO session (sessionId ''), so the pushed needs-you session is the count's other
  // half: 1 ask item + 1 uncovered session = 2 asks and 2 cards.
  const payload = mergedOf([ask({ id: 'permission:fda:1', kind: 'permission', machine: BOX, sessionId: '', actions: ['open'] })]);
  let reads = 0;
  const request = async () => { reads += 1; return payload; };
  const view = phone.createOwnerAskView({ request, container: () => host });
  await view.refresh();
  assert.match(host.innerHTML, />1 ask</, 'before the push the module holds only its one ask item');
  assert.equal(countOf(host.innerHTML, 'data-owner-ask-card="1"'), 1);
  const readsAfterRefresh = reads;
  phone.noteNeedsYouSessions([{ id: SESSION, title: 'sample: a session title' }]);
  assert.equal(reads, readsAfterRefresh, 'the repaint makes no request — no refresh, no polling');
  assert.match(host.innerHTML, />2 asks</, 'the pill follows the push to the same unit as the tile');
  assert.equal(countOf(host.innerHTML, 'data-owner-ask-card="1"'), 2, 'the uncovered session draws its "waiting for you" card');
  assert.match(host.innerHTML, /data-owner-ask-session="sess-uncovered"/);
  // An UNCHANGED push repaints nothing: sentinel markup stays put (no churn).
  host.innerHTML = 'sentinel';
  phone.noteNeedsYouSessions([{ id: SESSION, title: 'sample: a session title' }]);
  assert.equal(host.innerHTML, 'sentinel', 'a re-push of the same set repaints nothing');
});

test('under the Asks count filter the flat section header reads view.askNeedsYou, not the row count', () => {
  // public/m/app.js is line-frozen: the fix rides the existing `return rows.length ? section(...)` line,
  // so pin the exact expression — the pressed Asks section header must name the SAME ask unit as the tile.
  assert.match(APP_SOURCE, /section\(view\.countFilter, view\.countFilter === 'needs_you' && view\.askNeedsYou != null \? Object\.assign\(rows, \{ cardCount: view\.askNeedsYou \}\) : rows\)/,
    'homeCountSectionsHtml names the ask unit for needs_you, exactly as the default view\'s bucketSection does');
});

// ---------------------------------------------------------------------------------------------
// The OTHER direction — the delayed cold load: the Asks TILE is computed from THIS module's
// merged payload (`needsYouAskTotal`), so a late /api/owner-asks read must re-render the home view too.
// app.js now hands the module its own `renderStatus` as `repaint`; the module runs it only when the
// merged set actually changed — never on an unchanged read, and never as a thrown read failure.
// ---------------------------------------------------------------------------------------------

test('a changed read re-runs app.js\'s repaint (the tile), an unchanged read does not, and a throwing repaint is not a failed read', async () => {
  phone.noteNeedsYouSessions([]); // the noted needs-you set is module state (shared by every view); start from none
  const one = mergedOf([ask({ id: 'permission:fda:1', kind: 'permission', machine: BOX, sessionId: '', actions: ['open'] })]);
  const two = mergedOf([
    ask({ id: 'permission:fda:1', kind: 'permission', machine: BOX, sessionId: '', actions: ['open'] }),
    ask({ id: 'permission:fda:2', kind: 'permission', machine: BOX, sessionId: '', actions: ['open'] }),
  ]);
  let payload = one;
  let repaints = 0;
  const view = phone.createOwnerAskView({ request: async () => payload, container: () => fakeHost(), repaint: () => { repaints += 1; } });
  await view.refresh();
  assert.equal(repaints, 1, 'an empty -> 1-ask read moved the merged set, so the tile is re-rendered');
  await view.refresh();
  assert.equal(repaints, 1, 'a read that changed nothing repaints the tile nothing (no churn)');
  payload = two;
  await view.refresh();
  assert.equal(repaints, 2, 'a 1 -> 2-ask read re-renders the tile');

  const host = fakeHost();
  const throwing = phone.createOwnerAskView({ request: async () => two, container: () => host, repaint: () => { throw new Error('render bug'); } });
  const rendered = await throwing.refresh();
  assert.ok(rendered, 'a throwing repaint is REPORTed, never surfaced as a failed read');
  assert.match(host.innerHTML, />2 asks</, 'and the pill/cards still landed');
});
