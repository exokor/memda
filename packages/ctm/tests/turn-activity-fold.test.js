'use strict';
// Everything after the first non-owner note inside ONE owner
// turn folds into one collapsed "Session activity" strip; the newest needs-owner note and the turn's
// latest reply stay outside it, and a turn with no such note renders byte-identically.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// The renderer's own globals, exactly as tests/message-renderer-turns.test.js sets them up: the string
// renderers escape through a page global, and message-renderer.js needs a document at require time.
if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const { installDocument, makeElement, parseHtmlFragment } = require('./helpers/mr-dom-shim');
installDocument();

// This module's predicate is its ONLY classifier, and both are browser globals at runtime
// (public/index.html loads message-origin.js immediately before turn-activity-fold.js).
const MessageOrigin = require('../public/js/core/message-origin.js');
Object.assign(globalThis, MessageOrigin);
const TurnActivityFold = require('../public/js/core/turn-activity-fold.js');
globalThis.TurnActivityFold = TurnActivityFold;

delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');

const { foldTurnActivity, activityHeaderText, renderActivityStripHtml, createActivityStripEl,
  bindTurnActivity, revealActivityForEl } = TurnActivityFold;

const at = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-11-15T10:00:00.000Z');

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────────

function responseRecord(text, msgIdx, extra) {
  return Object.assign({
    role: 'assistant', kind: 'assistant_final', text, msgIdx,
    createdAtMs: T0 + (msgIdx || 0) * 1000, timestamp: at(T0 + (msgIdx || 0) * 1000),
  }, extra);
}

function ctxEntry(record) { return { type: 'context', record }; }
function respEntry(record) { return { type: 'responses', record }; }

/** The shim's innerHTML setter does not build children, so mount real nodes from the HTML string. */
function mount(parent, html) {
  for (const node of parseHtmlFragment(html)) parent.appendChild(node);
  return parent;
}

/** A peer note, shaped the way the ingest classifier stores it. */
function peerNote(text, extra) {
  return Object.assign({
    role: 'user', kind: 'context_note', provenance: 'peer', text,
    createdAtMs: T0, timestamp: at(T0),
  }, extra);
}

const CROSS_SESSION = (name) => `<cross-session-message from="uds:/tmp/x.sock" from-name="${name}">hello</cross-session-message>`;

// ──────────────────────────────────────────────────────────────────────────────────────────

test('the tail folds into one strip; the last response stays out with latestReply', () => {
  const a1 = respEntry(responseRecord('a1', 1));
  const p1 = ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 }));
  const a2 = respEntry(responseRecord('a2', 3));
  const a3 = respEntry(responseRecord('a3', 4));
  const t1 = ctxEntry({ role: 'user', kind: 'context_note', provenance: 'task_notification', text: '<task-notification/>', msgIdx: 5, createdAtMs: T0 + 5000, timestamp: at(T0 + 5000) });
  const a4 = respEntry(responseRecord('a4', 6, { final: true }));
  const entries = [a1, p1, a2, a3, t1, a4];

  const out = foldTurnActivity(entries, { enabled: true });

  assert.equal(out.length, 3);
  assert.equal(out[0], a1, 'the pre-tail entry is the same object');
  assert.equal(out[1].type, 'activity');
  assert.equal(out[1].key, 'act:p1', 'the key is the first tail record stableKey');
  assert.deepEqual(out[1].members, [p1, a2, a3, t1]);
  assert.equal(out[1].header.messages, 2, 'peer + task notification');
  assert.equal(out[1].header.replies, 2, 'a2 + a3');
  assert.deepEqual(out[1].header.senders, [{ name: 'example-peer', count: 1 }, { name: 'tasks', count: 1 }]);
  assert.equal(out[1].header.needsOwner, 0);
  assert.equal(out[1].header.fromMs, T0);
  assert.equal(out[1].header.toMs, T0 + 5000);
  assert.deepEqual(out[2], { type: 'responses', record: a4.record, latestReply: true });
  assert.equal(a4.latestReply, undefined, 'the record is never mutated');
  assert.equal(entries.length, 6, 'the input array is never mutated');
  assert.equal(p1.latestReply, undefined);
});

test('the header text is the expected sentence', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
    respEntry(responseRecord('a2', 3)),
  ];
  const activity = foldTurnActivity(entries, { enabled: true })[1];
  // "Session activity · N messages · M replies · <senders> · <time range>".
  const text = activityHeaderText(activity);
  assert.equal(text.startsWith('Session activity · 1 message · 0 replies · example-peer 1 · '), true, text);
  assert.equal(text.endsWith('AM') || text.endsWith('PM') || text.includes('–'), true, `the range is missing: ${text}`);
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('no non-owner context entry means the SAME array reference comes back', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    { type: 'reasoning', record: { kind: 'assistant_reasoning', text: 'thinking', msgIdx: 2 } },
    ctxEntry({ kind: 'context_note', provenance: 'local_command', text: '<command-name>/test</command-name>', msgIdx: 3 }),
    ctxEntry({ kind: 'context_note', provenance: 'skill_load', text: 'skill body', msgIdx: 4 }),
    ctxEntry({ kind: 'context_note', provenance: 'human', text: 'a second owner row', msgIdx: 5 }),
    { type: 'notices', record: { kind: 'notice', text: 'stopped', msgIdx: 6 } },
    respEntry(responseRecord('a2', 7)),
  ];
  assert.equal(foldTurnActivity(entries, { enabled: true }), entries);
  assert.equal(foldTurnActivity(entries, { enabled: false }), entries);
  assert.equal(foldTurnActivity([], { enabled: true }).length, 0);
  // A member list handed back by the fold is never folded again (the renderers' own recursion).
  const folded = foldTurnActivity([respEntry(responseRecord('a1', 1)), ctxEntry(peerNote('hi', { stableKey: 'p', msgIdx: 2 }))], { enabled: true });
  const activity = folded[1];
  assert.equal(foldTurnActivity(activity.members, { enabled: true }), activity.members);
  assert.equal(Object.keys(activity.members).length, activity.members.length, 'the member mark is non-enumerable');
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('only the NEWEST needs-owner note breaks out; the header counts them all', () => {
  const older = ctxEntry(peerNote('Waiting on the owner (1, oldest: q1) — reply when you can', { stableKey: 'n1', msgIdx: 2 }));
  const newer = ctxEntry(peerNote('Waiting on the owner (1, oldest: q2) — reply when you can', { stableKey: 'n2', msgIdx: 4 }));
  const entries = [
    respEntry(responseRecord('a1', 1)),
    older,
    respEntry(responseRecord('a2', 3)),
    newer,
    respEntry(responseRecord('a3', 5)),
  ];

  const out = foldTurnActivity(entries, { enabled: true });
  const activity = out[1];
  assert.equal(activity.header.needsOwner, 2, 'both notes are counted');
  assert.equal(activity.members.includes(older), true, 'the older needs-owner note stays a member');
  assert.equal(activity.members.includes(newer), false, 'the newer one is not a member');
  assert.equal(out[2], newer, 'the newer needs-owner note is emitted right after the strip');
  assert.equal(out[3].latestReply, true);
  assert.equal(out[3].record, entries[4].record);
  assert.equal(activityHeaderText(activity).includes('2 needs you'), true);
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('senders aggregate and sort by count, and the header names them', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p2', msgIdx: 3 })),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p3', msgIdx: 4 })),
    ctxEntry({ kind: 'context_note', provenance: 'task_notification', text: '<task-notification/>', msgIdx: 5 }),
  ];

  const activity = foldTurnActivity(entries, { enabled: true })[1];
  assert.deepEqual(activity.header.senders, [{ name: 'example-peer', count: 3 }, { name: 'tasks', count: 1 }]);
  assert.equal(activityHeaderText(activity).includes('example-peer 3'), true);
  assert.equal(activityHeaderText(activity).includes('tasks 1'), true);
});

test('more than three senders are summarised as +k', () => {
  const entries = [respEntry(responseRecord('a1', 1))];
  for (let i = 0; i < 5; i += 1) entries.push(ctxEntry(peerNote(CROSS_SESSION('sender-' + i), { stableKey: 'p' + i, msgIdx: 10 + i })));
  const activity = foldTurnActivity(entries, { enabled: true })[1];
  assert.equal(activity.header.senders.length, 5);
  assert.equal(activityHeaderText(activity).includes('sender-2 1 +2'), true);
});

// ── The Owner view / Everything pill is gone from the shared module ─────────────────────
// These replace the two storage cases, which pinned the retired `ctm.convo.view` switch.

test('the module exports none of the retired view-switch names', () => {
  for (const name of ['convoViewMode', 'setConvoViewMode', 'applyConvoViewMode', 'ownerViewEnabled']) {
    assert.equal(name in TurnActivityFold, false, `${name} must be gone from the shared module`);
  }
});

test('foldTurnActivity(entries) with no options still folds (the fold is always on)', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
    respEntry(responseRecord('a2', 3)),
  ];
  const out = foldTurnActivity(entries);
  assert.equal(out.filter((e) => e.type === 'activity').length, 1, 'a default-args fold still folds');
  assert.equal(foldTurnActivity(entries, { enabled: false }), entries, 'the explicit opt-out is unchanged');
});

test('foldTurnActivity never reads localStorage (no stored view state is consulted)', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let reads = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: { getItem() { reads += 1; return null; }, setItem() { reads += 1; } },
  });
  try {
    foldTurnActivity([respEntry(responseRecord('a1', 1)), ctxEntry(peerNote(CROSS_SESSION('peer'), { stableKey: 'p', msgIdx: 2 }))]);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
  assert.equal(reads, 0, 'the fold no longer consults stored view state');
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('5,000 entries (767 folded notes) fold fast and lose nothing', () => {
  const entries = [];
  for (let i = 0; i < 5000; i += 1) {
    if (i < 10 || i % 6 !== 0) {
      entries.push(respEntry(responseRecord('r' + i, i)));
      continue;
    }
    entries.push(ctxEntry(i % 12 === 0 && i > 10
      ? peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p' + i, msgIdx: i })
      : { role: 'user', kind: 'context_note', provenance: 'task_notification', text: '<task-notification/>', msgIdx: i }));
  }
  const noteCount = entries.filter((e) => e.type === 'context').length;

  const startedAt = process.hrtime.bigint();
  const out = foldTurnActivity(entries, { enabled: true });
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  /* timing-keep: the 5,000-entry fold is measured against a 50 ms budget */
  assert.ok(elapsedMs < 50, `fold took ${elapsedMs.toFixed(2)} ms`);
  assert.equal(noteCount >= 700, true, `only ${noteCount} notes in the fixture`);

  const activity = out.filter((e) => e.type === 'activity');
  assert.equal(activity.length, 1, 'the whole tail is ONE strip');
  const seen = [];
  for (const entry of out) {
    if (entry.type === 'activity') continue;
    seen.push(entry.record);
  }
  for (const member of activity[0].members) seen.push(member.record);
  assert.equal(seen.length, entries.length, 'nothing is lost or duplicated');
  assert.equal(new Set(seen).size, entries.length, 'every record identity appears exactly once');
});

// ──────────────────────────────────────────────────────────────────────────────────────────

test('the real renderer emits exactly one strip and the latest-reply label', () => {
  const turn = {
    key: 'turn:t-acg',
    type: 'turn',
    _order: [
      respEntry(responseRecord('a1', 1)),
      ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
      respEntry(responseRecord('a2', 3)),
      ctxEntry({ role: 'user', kind: 'context_note', provenance: 'task_notification', text: '<task-notification/>', msgIdx: 4 }),
      respEntry(responseRecord('a4', 5, { final: true })),
    ],
  };

  const html = MR._renderTurnBodyHtml(turn);
  const strips = html.match(/class="turn-activity"/g) || [];
  assert.equal(strips.length, 1, 'exactly one strip');
  assert.equal(html.includes('class="turn-activity-latest-label">Latest reply<'), true);
  assert.equal(html.includes('data-activity-key="act:p1"'), true);
  assert.equal(html.includes('turn-activity-members'), true);
  assert.equal(html.includes('example-peer 1'), true);

  // The members really do render through the renderer's own walker: the strip ships a members
  // container holding the folded peer note's own card.
  const strip = parseHtmlFragment(html).find((node) => String(node.className).split(/\s+/).includes('turn-activity'));
  assert.ok(strip, 'the strip is a top-level node of the turn body');
  const members = strip.children.find((c) => String(c.className).includes('turn-activity-members'));
  assert.ok(members, 'the strip ships a members container');
  assert.equal(members.children.length > 0, true, 'the members render through the renderer walker');
});

test('a tail-less turn renders byte-identically with the fold loaded and removed', () => {
  const turn = () => ({
    key: 'turn:t-notail',
    type: 'turn',
    _order: [
      respEntry(responseRecord('a1', 1)),
      ctxEntry({ role: 'user', kind: 'context_note', provenance: 'local_command', text: '<command-name>/review</command-name>', msgIdx: 2 }),
      respEntry(responseRecord('a2', 3, { final: true })),
    ],
  });

  const withFold = MR._renderTurnBodyHtml(turn());
  const saved = globalThis.TurnActivityFold;
  try {
    delete globalThis.TurnActivityFold;
    assert.equal(MR._renderTurnBodyHtml(turn()), withFold, 'no tail ⇒ byte-identical to the pre-change output');
  } finally {
    globalThis.TurnActivityFold = saved;
  }
  assert.equal(withFold.includes('turn-activity'), false, 'a tail-less turn has no strip');
});

test('the DOM path builds one strip element and the latest-reply label', () => {
  const turn = {
    key: 'turn:t-dom',
    type: 'turn',
    _order: [
      respEntry(responseRecord('a1', 1)),
      ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
      respEntry(responseRecord('a4', 3, { final: true })),
    ],
  };
  const body = makeElement('div');
  const count = MR._populateConversationTurnBody(body, turn);

  const strip = body.children.find((c) => String(c.className).split(/\s+/).includes('turn-activity'));
  assert.ok(strip, 'one strip element');
  assert.equal(strip.dataset.activityKey, 'act:p1');
  assert.equal(body.children.some((c) => String(c.className).includes('turn-activity-latest-label')), true, 'Latest reply label present');
  assert.equal(count >= 2, true);
});

// ── strip render + bind + reveal ───────────────────────────────────────────────────────────────────

test('the strip renders collapsed, and an expanded key re-opens it without a re-render', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
    respEntry(responseRecord('a2', 3)),
  ];
  const activity = foldTurnActivity(entries, { enabled: true })[1];
  const member = (members) => members.map((e) => `<div class="member">${e.record.text}</div>`).join('');

  const html = renderActivityStripHtml(activity, member);
  assert.equal(html.includes('data-activity-key="act:p1"'), true);
  assert.equal(html.includes('class="turn-activity"'), true);
  assert.equal(html.includes('aria-expanded="false"'), true);
  assert.equal(html.includes('class="turn-activity-members"><div class="member">'), true);

  const container = mount(makeElement('div'), html);
  bindTurnActivity(container);
  const strip = container.children[0];
  const header = strip.children[0];
  assert.equal(header.dataset.activityToggle, 'act:p1');

  // The DOM header says the SAME words in the SAME order as the pure text form — the
  // ` · ` separators are real, and the parts are `title · counts · senders · range`.
  assert.equal(
    parseHtmlFragment(html)[0].children[0].textContent,
    activityHeaderText(activity) + '▶',
    'the rendered header equals activityHeaderText plus the chevron',
  );
  assert.equal(html.includes('<span class="turn-activity-counts"> · 1 message · 0 replies</span>'), true, 'counts are separated by ·');
  assert.equal(html.includes('<span class="turn-activity-senders"> · example-peer 1</span>'), true, 'senders too');
  assert.equal(/<span class="turn-activity-range"> · [^<]+<\/span>/.test(html), true, 'and the range, which stays right-aligned');

  // The shim does not bubble, so the delegated handler is reached by dispatching on the container
  // with the clicked node as the target — exactly what a real browser event does.
  const click = (target, root) => (root || container).dispatchEvent({ type: 'click', target, stopPropagation() {} });

  click(header);
  assert.equal(strip.classList.contains('expanded'), true, 'a click expands the strip');
  assert.equal(header.getAttribute('aria-expanded'), 'true');
  click(header);
  assert.equal(strip.classList.contains('expanded'), false, 'and collapses it again');

  // The remembered state must survive a re-render (fresh nodes).
  click(header);
  const fresh = mount(makeElement('div'), renderActivityStripHtml(activity, member));
  bindTurnActivity(fresh);
  assert.equal(fresh.children[0].classList.contains('expanded'), true, 'a re-render keeps the strip open');
  click(fresh.children[0].children[0], fresh);
});

test('revealActivityForEl expands the strip around a folded entry', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p9', msgIdx: 2, id: 'row:p9' })),
    respEntry(responseRecord('a2', 3)),
  ];
  const activity = foldTurnActivity(entries, { enabled: true })[1];
  const strip = createActivityStripEl(activity, () => {});
  const container = makeElement('div');
  container.appendChild(strip);

  assert.equal(revealActivityForEl(makeElement('div'), container), false, 'a node outside any strip is not revealed');
  assert.equal(revealActivityForEl(strip.children[1], container), true, 'a node inside the collapsed strip expands it');
  assert.equal(strip.classList.contains('expanded'), true);
  assert.equal(revealActivityForEl(strip.children[1], container), false, 'already open ⇒ nothing to reveal');
});

test('bindTurnActivity mounts no view toggle — neither in a Conv chrome nor above a bare phone box', () => {
  // Desktop Conv chrome row: the pill was the chrome's first child.
  const convRoot = parseHtmlFragment('<section class="conversation-view"><div class="conversation-turn-list"></div></section>')[0];
  const turnList = convRoot.children[0];
  const chrome = makeElement('div');
  chrome.className = 'conversation-chrome';
  convRoot.appendChild(chrome);
  convRoot._ctmConversationChrome = chrome;

  bindTurnActivity(turnList);
  bindTurnActivity(turnList);
  assert.equal(chrome.children.length, 0, 'no toggle is inserted into the chrome row');

  // Phone: no chrome at all — the pill used to be inserted directly above the list.
  const panel = makeElement('div');
  const box = makeElement('section');
  box.className = 'detail-messages';
  panel.appendChild(box);

  bindTurnActivity(box);
  bindTurnActivity(box);
  assert.equal(panel.children.length, 1, 'nothing is inserted beside #detail-messages');
  assert.equal(panel.children[0], box);
});

test('the per-turn "Session activity" header opens the fold and reveals the same members', () => {
  const entries = [
    respEntry(responseRecord('a1', 1)),
    ctxEntry(peerNote(CROSS_SESSION('example-peer'), { stableKey: 'p1', msgIdx: 2 })),
    respEntry(responseRecord('a2', 3)),
  ];
  const activity = foldTurnActivity(entries)[1];
  const member = (members) => members.map((e) => `<div class="member">${e.record.text}</div>`).join('');

  const container = mount(makeElement('div'), renderActivityStripHtml(activity, member));
  bindTurnActivity(container);
  const strip = container.children[0];
  const header = strip.children[0];
  assert.equal(String(header.className).includes('turn-activity-header'), true, 'the header is the Session activity button');
  const members = strip.children.find((c) => String(c.className).includes('turn-activity-members'));
  assert.ok(members, 'the strip ships its members container');
  assert.equal(members.children.length, activity.members.length, 'opening the fold reveals the same members');
  assert.equal(strip.classList.contains('expanded'), false, 'collapsed until its own header is tapped');

  const click = (target, root) => (root || container).dispatchEvent({ type: 'click', target, stopPropagation() {} });
  click(header);
  assert.equal(strip.classList.contains('expanded'), true, 'the strip header is the only reveal');
  assert.equal(header.getAttribute('aria-expanded'), 'true');

  const fresh = mount(makeElement('div'), renderActivityStripHtml(activity, member));
  bindTurnActivity(fresh);
  assert.equal(fresh.children[0].classList.contains('expanded'), true, 'a re-render keeps the strip open');
});
