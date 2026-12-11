// @test-inputs: ../public/js/machines-name-edit.js ../public/js/app/machines-page.js ../public/m/machines.js ../public/js/machines-card-html.js ../public/index.html ../public/m/index.html

'use strict';

// The machine-rename lane — the ONE name-box commit seam both Machines pages route through.
// This file is the seam's own unit half — the page-level wiring (a real render, a real POST) lives in
// tests/machines-page.test/init/01.js (desktop) and tests/phone-machines.test.js (phone).
//
//   A change/blur from a DETACHED input (isConnected === false) → no commit, and a change
//  dispatched INSIDE the panel-write window (PaintBegin/End) → no commit (measured:
//          the removal `change` fires while `isConnected` is still true, so the paint window is the guard
//          that actually sees it); a box with no layout box (display:none) → no commit
//   The change route settles ONE microtask later, so the phone's `#more-content` rewrite — which
//          more.js performs outside any page-side paint window — cannot post the box it replaced
//   Changed text → commit the trimmed name; '' clears (today's meaning)
//   Escape → the box goes back to its seed, aria-invalid drops, blur
//   Trimmed value === the seed → no commit
//   capture/apply carry the focused, dirty box across a repaint; the seed stays the server value
//  The six refusal codes → their plain sentences, {name} filled
//
// The module under test is the SHIPPED one (public/js/machines-name-edit.js), required directly: it is
// a flat classic script whose guarded `module.exports` is exactly what a browser realm's globals are.

const test = require('node:test');
const assert = require('node:assert/strict');

const N = require('../public/js/machines-name-edit.js');

// (note on machinesErrorText): no visible string may carry a raw snake_case code.
const RAW_CODE = /\b[a-z]+(_[a-z0-9]+)+\b/;

// ── a hand-built input (the seam only ever asks for these members) ─────────────────────────────────
function makeInput(attrs, value) {
  const attributes = Object.assign({}, attrs || {});
  const el = {
    value: value === undefined ? '' : value,
    isConnected: true,
    focused: false,
    focusOpts: null,
    blurs: 0,
    selection: null,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    setAttribute(name, v) { attributes[name] = String(v); },
    removeAttribute(name) { delete attributes[name]; },
    focus(opts) { el.focused = true; el.focusOpts = opts === undefined ? null : opts; },
    blur() { el.blurs += 1; el.focused = false; },
    setSelectionRange(start, end, dir) {
      if (el.selectionThrows) throw new Error('Detached: no selection to restore');
      el.selection = [start, end, dir];
    },
  };
  return el;
}

// A root whose querySelectorAll answers with the given nodes (the harness's own DOM stub is not needed
// here: the seam reads exactly one member off `root`).
const rootOf = (...nodes) => ({ querySelectorAll: (sel) => (String(sel) === 'input[data-machine-id]' ? nodes : []), contains: () => true });

// Run `fn` with a global `document` whose activeElement is `el` (the seam reads document.activeElement).
function withActive(el, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prev = globalThis.document;
  globalThis.document = { activeElement: el };
  try { return fn(); } finally {
    if (had) globalThis.document = prev; else delete globalThis.document;
  }
}

// ── A detached input never commits ────────────────────────────────────────────────────
test('a change/blur from a detached input is refused, whatever the text', () => {
  const detached = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'half-typed (');
  detached.isConnected = false;
  for (const eventType of ['change', 'blur']) {
    assert.deepEqual(N.machinesNameEditDecision(detached, eventType), { commit: false, name: '', reason: 'detached' });
  }
  // A missing input is the same verdict (the seam is never asked to guess a value).
  assert.deepEqual(N.machinesNameEditDecision(null, 'change'), { commit: false, name: '', reason: 'detached' });
  assert.deepEqual(N.machinesNameEditDecision(undefined, 'blur'), { commit: false, name: '', reason: 'detached' });
});

// ── The panel-write window is the guard that sees the removal `change` ──────────────────────
test('a change asked inside the PaintBegin/PaintEnd window is refused (the node is still connected)', () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'half-typed (');
  assert.equal(input.isConnected, true, 'the removal change fires while the node is still connected');
  assert.equal(N.machinesNameEditPaintBegin(), true);
  try {
    assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: false, name: 'half-typed (', reason: 'repaint' });
    assert.deepEqual(N.machinesNameEditDecision(input, 'blur'), { commit: false, name: 'half-typed (', reason: 'repaint' });
    // Enter inside the window is refused the same way (nothing is committed mid-repaint).
    assert.equal(N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, input, () => { throw new Error('must not commit mid-repaint'); }), false);
  } finally {
    assert.equal(N.machinesNameEditPaintEnd(), true);
  }
  // Outside the window the same box commits as usual.
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: true, name: 'half-typed (', reason: 'ok' });
});

// ── A box that no longer RENDERS never commits (the phone hides the More tab first) ─────────
test('a change from a box with no layout box (display:none) is refused', () => {
  const hidden = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'half-typed (');
  hidden.getClientRects = () => [];
  assert.deepEqual(N.machinesNameEditDecision(hidden, 'change'), { commit: false, name: 'half-typed (', reason: 'hidden' });
  assert.deepEqual(N.machinesNameEditDecision(hidden, 'blur'), { commit: false, name: 'half-typed (', reason: 'hidden' });
  // A rendered box (one layout box) is judged as before.
  hidden.getClientRects = () => [{ width: 10 }];
  assert.equal(N.machinesNameEditDecision(hidden, 'change').commit, true);
});

// ── The change route settles ONE microtask later (the phone's #more-content rewrite) ──
test('the change route refuses a box the write in flight removed (still connected at the event)', async () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'half-typed (');
  const sent = [];
  assert.equal(input.isConnected, true, 'the removal change fires while the node is still connected');
  const accepted = N.machinesNameEditChange(input, 'change', (name) => sent.push(name));
  assert.equal(accepted, true, 'the commit is accepted for the deferred settle');
  assert.deepEqual(sent, [], 'and nothing has been sent yet — the write is still in flight');
  input.isConnected = false;               // one microtask later the repaint has thrown the box away
  await Promise.resolve();
  assert.deepEqual(sent, [], 'so the half-typed name is never posted');
});

test('a real blur (the box survives the task) posts once, deferred', async () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, '  box-renamed  ');
  const sent = [];
  assert.equal(N.machinesNameEditChange(input, 'blur', (name) => sent.push(name)), true);
  assert.deepEqual(sent, [], 'deferred by one microtask');
  await Promise.resolve();
  assert.deepEqual(sent, ['box-renamed'], 'then the trimmed name is committed exactly once');
  // The synchronous nets still decide first: unchanged, detached, hidden and mid-repaint are all no-ops.
  const clean = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(N.machinesNameEditChange(clean, 'change', () => sent.push('x')), false, 'unchanged → no commit');
  assert.equal(N.machinesNameEditChange(null, 'change', () => sent.push('x')), false, 'no box → no commit');
  const detached = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'dirty');
  detached.isConnected = false;
  assert.equal(N.machinesNameEditChange(detached, 'blur', () => sent.push('x')), false, 'a detached box → no commit');
  const noSend = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'dirty');
  assert.equal(N.machinesNameEditChange(noSend, 'change', null), false, 'no sender available → nothing accepted');
});

test('the change route falls back to machinesPageRename through data-machine-id', async () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-renamed');
  const previous = globalThis.machinesPageRename;
  const calls = [];
  globalThis.machinesPageRename = (id, name, node) => { calls.push([id, name, node]); return 'posted'; };
  try {
    assert.equal(N.machinesNameEditChange(input, 'change'), true);
    await Promise.resolve();
    assert.deepEqual(calls, [['box-1', 'box-renamed', input]]);
  } finally {
    if (previous === undefined) delete globalThis.machinesPageRename; else globalThis.machinesPageRename = previous;
  }
});

// ── Unchanged is silent, a real edit commits the trimmed name ─────────────
test('an unchanged box (or one that differs only in whitespace) never commits', () => {
  const input = makeInput({ 'data-name-seed': 'Box A (lab)' }, 'Box A (lab)');
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: false, name: 'Box A (lab)', reason: 'unchanged' });
  input.value = '  Box A (lab)  ';
  assert.equal(N.machinesNameEditDecision(input, 'blur').commit, false, 'the trim happens before the compare');
});

test('changed text commits, trimmed; an empty value is a real clear (today\'s meaning)', () => {
  const input = makeInput({ 'data-name-seed': 'box-a' }, '  box-renamed  ');
  assert.deepEqual(N.machinesNameEditDecision(input, 'enter'), { commit: true, name: 'box-renamed', reason: 'ok' });
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: true, name: 'box-renamed', reason: 'ok' });
  input.value = '';
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: true, name: '', reason: 'empty-ok' }, 'clearing the name is an override, not a refusal');
});

// ── one-edit-one-commit: Enter's trailing native `change` is not a second write ────────────────
test('the native change Chromium fires after an Enter keydown commits nothing (one edit, one POST)', () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-renamed');
  const commits = [];
  assert.equal(N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, input, (name) => commits.push(name)), 1);
  assert.deepEqual(commits, ['box-renamed']);
  // The browser then dispatches `change` for the very same edit; the page routes it through the same seam.
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: false, name: 'box-renamed', reason: 'unchanged' });
  // The seed is UNTOUCHED: it keeps the server value, so the box is still "dirty" for a carried repaint.
  assert.equal(input.getAttribute('data-name-seed'), 'box-a');
  // A genuinely NEW edit still commits.
  input.value = 'box-renamed-2';
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: true, name: 'box-renamed-2', reason: 'ok' });
  // ...and clearing the box after a committed rename is a real clear, not a suppressed no-op.
  input.value = '';
  assert.deepEqual(N.machinesNameEditDecision(input, 'change'), { commit: true, name: '', reason: 'empty-ok' });
});

// ── Escape restores the seed and blurs ────────────────────────────────────────────────
test('cancel restores the seed value, drops aria-invalid and blurs', () => {
  const input = makeInput({ 'data-name-seed': 'box-a' }, 'dirty');
  input.setAttribute('aria-invalid', 'true');
  assert.equal(N.machinesNameEditCancel(input), true);
  assert.equal(input.value, 'box-a');
  assert.equal(input.getAttribute('aria-invalid'), null);
  assert.equal(input.blurs, 1);
  assert.equal(N.machinesNameEditCancel(null), false, 'nothing to cancel');
});

// ── seed: the box opens on the server's plain name ────────────────────────────────────────────
test('the seed is data-name-seed, and an absent one reads as empty', () => {
  assert.equal(N.machinesNameEditSeed(makeInput({ 'data-name-seed': 'box-a' }, '')), 'box-a');
  assert.equal(N.machinesNameEditSeed(makeInput({}, '')), '');
  assert.equal(N.machinesNameEditSeed(null), '');
});

// ── The render-carry pair ─────────────────────────────────────────────────────────────
test('capture remembers the focused, edited box; apply restores value, focus and selection', () => {
  const live = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-ren');
  live.selectionStart = 3;
  live.selectionEnd = 3;
  live.selectionDirection = 'forward';
  const carried = withActive(live, () => N.machinesNameEditCapture(rootOf(live)));
  assert.deepEqual(carried, { machineId: 'box-1', value: 'box-ren', start: 3, end: 3, dir: 'forward', invalid: false });

  const fresh = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(N.machinesNameEditApply(rootOf(makeInput({ 'data-machine-id': 'other' }, ''), fresh), carried), true);
  assert.equal(fresh.value, 'box-ren');
  assert.equal(fresh.focused, true);
  assert.deepEqual(fresh.focusOpts, { preventScroll: true });
  assert.deepEqual(fresh.selection, [3, 3, 'forward']);
  // The seed the repaint wrote is untouched: the edit is still "dirty" afterward.
  assert.equal(fresh.getAttribute('data-name-seed'), 'box-a');
});

test('capture is silent for an unchanged box, a box with no id, and a box outside the root', () => {
  const unchanged = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(withActive(unchanged, () => N.machinesNameEditCapture(rootOf(unchanged))), null);
  const noId = makeInput({ 'data-name-seed': 'box-a' }, 'dirty');
  assert.equal(withActive(noId, () => N.machinesNameEditCapture(rootOf(noId))), null);
  const outside = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'dirty');
  const root = { querySelectorAll: () => [], contains: () => false };
  assert.equal(withActive(outside, () => N.machinesNameEditCapture(root)), null);
  assert.equal(withActive(null, () => N.machinesNameEditCapture(root)), null, 'no focused element');
});

test('apply is a no-op when nothing was carried or the id is gone from the new markup', () => {
  assert.equal(N.machinesNameEditApply(rootOf(), null), false);
  assert.equal(N.machinesNameEditApply(rootOf(), { machineId: 'box-1', value: 'x' }), false, 'no match in the new DOM');
  assert.equal(N.machinesNameEditApply(null, { machineId: 'box-1', value: 'x' }), false);
  assert.equal(N.machinesNameEditApply({}, { machineId: 'box-1', value: 'x' }), false, 'a root with no querySelectorAll');
});

// ── The draft recorder — the phone's More page blurs the box before render() can look ───────
function makeScope() {
  const listeners = {};
  return {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    emit(type, event) { (listeners[type] || []).slice().forEach((fn) => fn(event)); },
  };
}

test('the draft recorder hands the carry a box the More page blurred first', async () => {
  const scope = makeScope();
  assert.equal(N.machinesNameEditBindDraft(scope), true);
  assert.equal(N.machinesNameEditBindDraft(scope), false, 'bound once per scope');
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  input.closest = (sel) => (sel === '[data-machine-rename]' ? input : null);
  scope.emit('input', { target: input });            // not dirty yet: nothing to remember
  assert.equal(withActive(null, () => N.machinesNameEditCapture({ querySelectorAll: () => [] })), null);
  input.value = 'box-half';
  input.selectionStart = 4; input.selectionEnd = 4; input.selectionDirection = 'forward';
  scope.emit('input', { target: input });
  scope.emit('focusout', { target: input });         // the write's removal blur …
  input.isConnected = false;                         // … and one microtask later the box is gone
  const carried = withActive(null, () => N.machinesNameEditCapture({ querySelectorAll: () => [] }));
  assert.deepEqual(carried, { machineId: 'box-1', value: 'box-half', start: 4, end: 4, dir: 'forward', invalid: false }, 'the draft stands in for the blurred box');
  await Promise.resolve();                           // the removal blur keeps `focused` — the user is still here
  const fresh = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(N.machinesNameEditApply(rootOf(fresh), carried), true);
  assert.equal(fresh.value, 'box-half', 'the rebuilt box is painted from the draft');
  assert.equal(fresh.focused, true, 'and the rebuild takes the focus back');
  assert.deepEqual(fresh.selection, [4, 4, 'forward'], 'caret and all');
  assert.equal(withActive(null, () => N.machinesNameEditCapture({ querySelectorAll: () => [] })), null, 'carried once, then spent');
});

test('the carry keeps a refusal mark, and a clean box is not marked by an earlier refusal', () => {
  // A refused write leaves the box `aria-invalid="true"`; the refusal's own state change repaints the panel,
  // so the rebuilt box must carry the mark with the text or the refusal stops being announced.
  const refused = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-refused');
  refused.setAttribute('aria-invalid', 'true');
  const carried = withActive(refused, () => N.machinesNameEditCapture(rootOf(refused)));
  assert.equal(carried.invalid, true, 'the refusal mark is part of the carry');

  const fresh = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(N.machinesNameEditApply(rootOf(fresh), carried), true);
  assert.equal(fresh.value, 'box-refused');
  assert.equal(fresh.getAttribute('aria-invalid'), 'true');

  // The reverse: an unmarked dirty box rebuilds unmarked even onto markup that had the mark.
  const clean = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-dirty');
  const cleanCarry = withActive(clean, () => N.machinesNameEditCapture(rootOf(clean)));
  assert.equal(cleanCarry.invalid, false);
  const marked = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  marked.setAttribute('aria-invalid', 'true');
  assert.equal(N.machinesNameEditApply(rootOf(marked), cleanCarry), true);
  assert.equal(marked.getAttribute('aria-invalid'), null, 'a fresh edit does not inherit a stale refusal mark');
});

test('a real blur (the box survives the task) is not carried, and a dirty box outside the scope is not', async () => {
  const scope = makeScope();
  N.machinesNameEditBindDraft(scope);
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'dirty');
  input.closest = () => input;
  scope.emit('input', { target: input });
  scope.emit('focusout', { target: input });
  await Promise.resolve();                           // still connected: the user left the box
  assert.equal(withActive(null, () => N.machinesNameEditCapture({ querySelectorAll: () => [] })), null, 'a real blur is not carried');
  // A target that is not a name box at all is ignored (the delegated recorder sees every input on the page).
  const other = makeInput({ 'data-machine-id': 'x' }, 'zz');
  other.closest = () => null;
  scope.emit('input', { target: other });
  assert.equal(withActive(null, () => N.machinesNameEditCapture({ querySelectorAll: () => [] })), null);
});

// ── The six refusal sentences, {name} filled
test('the six remote-write refusals each read as their sentence', () => {
  const cases = [
    ['machine_unreachable', "box-a isn't reachable right now, so its name wasn't changed."],
    ['machine_unknown', "This machine is no longer in the list, so its name wasn't changed. Refresh the page."],
    ['peer_credential_missing', "This computer has no access key for box-a, so it can't change box-a's settings."],
    ['machine_tls_pin_missing', "This computer can't verify box-a's secure address yet, so its name wasn't changed."],
    ['machine_forward_loop', 'The rename went in a loop between machines and was stopped. Nothing was changed.'],
    ['owner_auth_required', 'Only the owner can rename box-a.'],
  ];
  for (const [code, sentence] of cases) {
    assert.equal(N.machinesNameEditErrorText(code, 'box-a'), sentence, code);
    assert.doesNotMatch(N.machinesNameEditErrorText(code, 'box-a'), RAW_CODE, `${code} never renders as a raw code`);
  }
});

test('an unknown or absent code reads as empty (the caller falls back)', () => {
  assert.equal(N.machinesNameEditErrorText('display_name_too_long', 'box-a'), '', 'the generic map owns this one');
  assert.equal(N.machinesNameEditErrorText('something_else', 'box-a'), '');
  assert.equal(N.machinesNameEditErrorText('', 'box-a'), '');
  assert.equal(N.machinesNameEditErrorText(null, 'box-a'), '');
  assert.equal(N.machinesNameEditErrorText(undefined, 'box-a'), '');
});

// ── Enter / Escape key handling ─────────────────────────────────────────────────────────────────────
test('Enter commits through commitFn; Escape cancels; every other key is left alone', () => {
  const committed = [];
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-renamed');
  let prevented = 0;
  const enter = { key: 'Enter', preventDefault() { prevented += 1; } };
  assert.equal(N.machinesNameEditKeydown(enter, input, (name, node) => { committed.push([name, node]); return 'sent'; }), 'sent');
  assert.deepEqual(committed, [['box-renamed', input]]);
  assert.equal(prevented, 1);

  let escapePrevented = 0;
  assert.equal(N.machinesNameEditKeydown({ key: 'Escape', preventDefault() { escapePrevented += 1; } }, input), true);
  assert.equal(input.value, 'box-a', 'Escape put the seed back');
  assert.equal(escapePrevented, 1);

  assert.equal(N.machinesNameEditKeydown({ key: 'a' }, input, () => committed.push('nope')), false);
  assert.equal(N.machinesNameEditKeydown(null, input, () => committed.push('nope')), false);
});

test('Enter on an unchanged box commits nothing, and a bare Enter falls back to machinesPageRename', () => {
  const unchanged = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-a');
  const calls = [];
  assert.equal(N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, unchanged, (n) => calls.push(n)), false);
  assert.deepEqual(calls, [], 'no commitFn call for an unchanged box');

  const previous = globalThis.machinesPageRename;
  globalThis.machinesPageRename = (id, name, node) => { calls.push([id, name, node]); return 'posted'; };
  try {
    const dirty = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'box-renamed');
    assert.equal(N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, dirty), 'posted');
    assert.deepEqual(calls, [['box-1', 'box-renamed', dirty]]);
  } finally {
    if (previous === undefined) delete globalThis.machinesPageRename; else globalThis.machinesPageRename = previous;
  }
});

// ── A REFUSED Enter must stay retryable (the write that did not land) ──────────────────
test('a refused Enter drops the double-POST marker, so the next Enter commits again', async () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'nope');
  const calls = [];
  let settle;
  const commit = (name, node) => { calls.push([name, node]); return new Promise((res) => { settle = res; }); };
  const enter = () => N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, input, commit);

  enter();
  assert.deepEqual(calls.map((c) => c[0]), ['nope']);

  // The native `change` Chromium fires right after the keydown, while the write is still in flight: absorbed.
  assert.equal(N.machinesNameEditChange(input, 'change', commit), false, 'the trailing change is a no-op');
  assert.deepEqual(calls.map((c) => c[0]), ['nope'], 'no second POST while the write is in flight');

  settle(false);                                              // …the page reports the refusal
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(input.__machinesNameSent, undefined, 'a refused commit does not keep suppressing the box');

  enter();
  assert.deepEqual(calls.map((c) => c[0]), ['nope', 'nope'], 'a second Enter on the same text commits again — never a silent no-op');
  settle(true);                                               // …this one lands
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(input.__machinesNameSent, 'nope', 'a landed commit keeps absorbing the trailing change');
  assert.equal(N.machinesNameEditChange(input, 'change', commit), false);
  assert.deepEqual(calls.map((c) => c[0]), ['nope', 'nope'], 'still exactly one POST per landed edit');
});

test('a REJECTED commit drops the marker too, and the rejection still reaches the caller', async () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'nope');
  const calls = [];
  const commit = (name) => { calls.push(name); return Promise.reject(new Error('transport fault')); };
  const enter = () => N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, input, commit);

  let threw = null;
  await enter().then(() => {}, (error) => { threw = error; });
  assert.match(String(threw && threw.message), /transport fault/, 'the page still sees its own rejection');
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(input.__machinesNameSent, undefined, 'and the box is retryable');

  await enter().then(() => {}, () => {});
  assert.deepEqual(calls, ['nope', 'nope']);
});

test('a SYNCHRONOUS commit result (no thenable) keeps the marker — the page-returned value is untouched', () => {
  const input = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'nope');
  assert.equal(N.machinesNameEditKeydown({ key: 'Enter', preventDefault() {} }, input, () => 'posted'), 'posted');
  assert.equal(input.__machinesNameSent, 'nope');
});

// ── probes: unlisted shapes the seam must survive (no page exercises them, but a caller could) ──────
test('probe: a non-string value, a plain object and a throwing selection are all handled', () => {
  // A caller that set `value` numerically (a programmatic write) still gets a trimmed string.
  const numeric = makeInput({ 'data-name-seed': 'box-a' }, 0);
  assert.deepEqual(N.machinesNameEditDecision(numeric, 'change'), { commit: true, name: '0', reason: 'ok' });

  // An input-like object with no getAttribute/isConnected at all reads as an unchanged empty box.
  assert.deepEqual(N.machinesNameEditDecision({ value: '' }, 'change'), { commit: false, name: '', reason: 'unchanged' });

  // apply: a restore that throws (a detached node in a real browser) is swallowed; focus still lands.
  const target = makeInput({ 'data-machine-id': 'box-1' }, 'box-a');
  target.selectionThrows = true;
  assert.equal(N.machinesNameEditApply(rootOf(target), { machineId: 'box-1', value: 'dirty', start: 1, end: 2, dir: 'forward' }), true);
  assert.equal(target.value, 'dirty');
  assert.equal(target.focused, true);
  assert.equal(target.selection, null, 'no selection was restored, and nothing threw');

  // A code that arrives with a trailing detail (`code: reason`) still matches its key.
  assert.equal(N.machinesNameEditErrorText('owner_auth_required: not the owner', 'box-a'), 'Only the owner can rename box-a.');
  // An empty name fills the placeholder with nothing, never the word "undefined".
  assert.equal(N.machinesNameEditErrorText('machine_unreachable'), " isn't reachable right now, so its name wasn't changed.");
});

test('probe: capture tolerates a root with no contains(), and apply skips a null selection', () => {
  const live = makeInput({ 'data-name-seed': 'box-a', 'data-machine-id': 'box-1' }, 'dirty');
  assert.deepEqual(withActive(live, () => N.machinesNameEditCapture({ querySelectorAll: () => [] })),
    { machineId: 'box-1', value: 'dirty', start: null, end: null, dir: 'none', invalid: false }, 'a root without contains() still captures');

  const target = makeInput({ 'data-machine-id': 'box-1' }, 'box-a');
  assert.equal(N.machinesNameEditApply(rootOf(target), { machineId: 'box-1', value: 'dirty', start: null, end: null, dir: 'none' }), true);
  assert.equal(target.selection, null, 'nothing to select, nothing attempted');
});

test('probe: the module exports exactly the seam surface (no page-local helper leaked)', () => {
  assert.deepEqual(Object.keys(N).sort(), [
    'machinesNameEditApply', 'machinesNameEditBindDraft', 'machinesNameEditCancel',
    'machinesNameEditCapture', 'machinesNameEditChange', 'machinesNameEditDecision',
    'machinesNameEditErrorText', 'machinesNameEditKeydown', 'machinesNameEditPaintBegin',
    'machinesNameEditPaintEnd', 'machinesNameEditSeed',
  ]);
});
