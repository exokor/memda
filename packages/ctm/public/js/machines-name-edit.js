// public/js/machines-name-edit.js — the ONE commit seam for a machine's name box.
//
// A machine rename
// commits on exactly two USER actions: Enter (keydown) or a change/blur of a box STILL ON THE PAGE. Chromium fires
// `change` on a focused input the 60 s Machines repaint just REMOVED, so a half-typed name used to be
// POSTed to /api/machine-self. MEASURED on chromium 1217, that write blur fires the `change` while the
// node is STILL `isConnected`, so this seam refuses it with THREE independent nets, because the removal is
// performed by three different writers:
//   * the paint window each page brackets its own panel write with (machinesNameEditPaintBegin/End);
//   * `input.isConnected === false` for a box already out of the tree;
//   * `machinesNameEditChange` — the change/blur route — which settles ONE MICROTASK later, by which time
//     the write that was in flight has thrown the old box away (the phone's more.js owns #more-content and
//     rewrites it wholesale before the card render, so no page-side paint window can enclose that write;
//     the phone's sign-in code box already distinguishes the two blurs exactly this way).
// A box that no longer RENDERS (display:none on the box or an ancestor) is refused too: the phone hides
// the More tab before it rewrites the card, and a box the user can no longer see is not a box they left.
// It also refuses an unchanged box; the two Machines pages route their own handlers through it, so neither
// page carries the rule.
//
// ONE edit is ONE commit. Chromium also fires a native `change` right after an Enter `keydown`, and
// both events reach this seam through the page's own handlers; `machinesNameEditSent` remembers the name an
// Enter already dispatched so the trailing `change` cannot POST it twice — and only for as long as the
// write may still land: a commit the page reports as refused drops the marker, so the owner can press Enter
// again instead of hitting a silent no-op. It deliberately does NOT touch `data-name-seed`, which keeps
// as the server value.
//
// It is a flat classic script, exactly like public/js/machines-search.js and public/js/machines-card-html.js:
// top-level `function` declarations (browser globals), no strict mode, `module.exports` guarded for Node.
//
// `machinesNameEditCapture`/`Apply` are the render-carry pair — the same contract as
// machinesSearchCapture/Apply in public/js/app/machines-search.js: read the live input BEFORE the
// innerHTML write, restore value/focus/selection onto the new input with the same `data-machine-id`
// AFTER it. The seed stays the server value, so a carried edit is still "dirty" afterward.

/** The server value the input opened with (`data-name-seed`), or '' for a box that carries none. */
function machinesNameEditSeed(input) {
  if (!input || typeof input.getAttribute !== 'function') return '';
  var seed = input.getAttribute('data-name-seed');
  return seed == null ? '' : String(seed);
}

// MEASURED on chromium 1217: Chromium fires `change` (then `blur`) on a focused dirty input WHILE
// `panel.innerHTML = …` replaces it, and at that instant `input.isConnected` is STILL true — the node is
// blurred before it is detached. So `isConnected === false` alone cannot see the repaint, and a half-typed
// name is committed by the page's own `onchange`. Both pages bracket their panel write with PaintBegin /
// PaintEnd; any commit asked for inside that window is the repaint's, never the user's.
var _machinesNameEditPainting = false;
function machinesNameEditPaintBegin() { _machinesNameEditPainting = true; return true; }
function machinesNameEditPaintEnd() { _machinesNameEditPainting = false; return true; }

/**
 * The name this element has ALREADY been committed with for the edit now in flight — set by
 * `machinesNameEditKeydown` when Enter dispatches the commit, null when nothing was sent yet.
 *
 * Why it exists: Chromium fires a native `change` immediately AFTER the `keydown` for Enter (measured on
 * current Chromium), and the page's own `onchange` / delegated `change` listener routes that event
 * straight back into this seam. Without this, one Enter would POST the same name twice. It is a property,
 * never `data-name-seed`, because keeps the seed the SERVER value (the box stays "dirty" after a
 * carried repaint); a successful commit must not be mistaken for the server having said the new name.
 */
function machinesNameEditSent(input) {
  if (!input || typeof input !== 'object' || input.__machinesNameSent === undefined) return null;
  return String(input.__machinesNameSent);
}

/**
 * The one decision both surfaces ask. `eventType` ('enter' | 'change' | 'blur') documents the caller;
 * the verdict is the same either way.
 * @returns {{commit: boolean, name: string, reason: 'detached'|'hidden'|'repaint'|'unchanged'|'empty-ok'|'ok'}}
 */
function machinesNameEditDecision(input, eventType) {
  if (!input || input.isConnected === false) return { commit: false, name: '', reason: 'detached' };
  var name = String(input.value == null ? '' : input.value).trim();
  // MEASURED on chromium 1217: leaving the phone's More tab HIDES the view, and the box is blurred with
  // `isConnected` still true and no write in flight at all — the node stays in the tree, it just stops
  // being rendered. A box with no layout box is not the box the user was editing.
  if (typeof input.getClientRects === 'function') {
    var rects = input.getClientRects();
    if (!rects || rects.length === 0) return { commit: false, name: name, reason: 'hidden' };
  }
  if (_machinesNameEditPainting) return { commit: false, name: name, reason: 'repaint' };
  if (name === machinesNameEditSeed(input)) return { commit: false, name: name, reason: 'unchanged' };
  var sent = machinesNameEditSent(input);
  if (sent !== null && name === sent) return { commit: false, name: name, reason: 'unchanged' };
  return { commit: true, name: name, reason: name ? 'ok' : 'empty-ok' };
}

/** Escape: put the box back to its seed, drop the refusal mark and blur WITHOUT committing. */
function machinesNameEditCancel(input) {
  if (!input) return false;
  if (input.value !== undefined) input.value = machinesNameEditSeed(input);
  if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-invalid');
  if (typeof input.blur === 'function') input.blur();
  return true;
}

/** The 6-key carry for `input`, or null when the box holds nothing to carry (unchanged / no id). */
function machinesNameEditDraftOf(input) {
  if (!input || typeof input.getAttribute !== 'function') return null;
  var id = String(input.getAttribute('data-machine-id') || '');
  if (!id) return null;
  var value = String(input.value == null ? '' : input.value);
  if (value === machinesNameEditSeed(input)) return null;
  // a refused write marks the box `aria-invalid`, and the refusal's own state change repaints
  // the panel ~2 s later (MEASURED on chromium 1217) — the rebuilt box must carry the mark with the text,
  // or a refusal stops being announced the moment the list refreshes.
  var draft = { machineId: id, value: value, start: null, end: null, dir: 'none', invalid: input.getAttribute('aria-invalid') === 'true' };
  if (typeof input.selectionStart === 'number') {
    draft.start = input.selectionStart;
    draft.end = input.selectionEnd;
    draft.dir = input.selectionDirection || 'none';
  }
  return draft;
}

// phone: more.js OWNS #more-content and rewrites it wholesale BEFORE app.js calls render, so by
// the time `machinesNameEditCapture` looks, the box has already been blurred and `document.activeElement`
// is <body> — the live input is not there to be read. The seam therefore ALSO remembers the edited box,
// exactly as public/m/machines.js remembers a sign-in code draft in its own state. `input`/`focusin`
// record it; the write's own `focusout` decides one microtask later whether the blur was the removal (the
// box is gone — keep the focus, the rebuild takes it back) or a real one (leave the box alone).
var _machinesNameDraft = null;   // { draft: <6-key carry>, focused: boolean } | null

/** Bind the draft recorder to one page scope (the phone card). Idempotent per scope. */
function machinesNameEditBindDraft(scope, selector) {
  if (!scope || typeof scope.addEventListener !== 'function' || scope.__machinesNameDraftBound === true) return false;
  scope.__machinesNameDraftBound = true;
  var boxSel = selector || '[data-machine-rename]';
  function boxOf(event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    return target.closest(boxSel);
  }
  function remember(input, focused) {
    var draft = machinesNameEditDraftOf(input);
    _machinesNameDraft = draft ? { draft: draft, focused: focused !== false } : null;
    return draft;
  }
  var onEdit = function (event) { remember(boxOf(event), true); };
  scope.addEventListener('input', onEdit);
  scope.addEventListener('focusin', onEdit);
  scope.addEventListener('focusout', function (event) {
    var input = boxOf(event);
    if (!input || !remember(input, true)) return;
    Promise.resolve().then(function () {
      // The box is gone, so this blur was the removal — `focused` stays true and the rebuild takes the
      // focus back (strictly `false`: a node without the property counts as connected, i.e. a real blur).
      if (input.isConnected === false) return;
      var current = _machinesNameDraft;
      if (current && current.draft.machineId === String(input.getAttribute('data-machine-id') || '')) current.focused = false;
    });
  });
  return true;
}

/**
 * Before a panel write: remember the FOCUSED, edited name box (its machine id, value and selection),
 * or null when nothing should be carried. The live input wins; when the phone's More page has already
 * blurred it, the draft `machinesNameEditBindDraft` recorded is the only record left.
 */
function machinesNameEditCapture(root) {
  var active = typeof document !== 'undefined' ? document.activeElement : null;
  if (active && typeof active.getAttribute === 'function' && active.getAttribute('data-name-seed') != null
    && !(root && typeof root.contains === 'function' && !root.contains(active))) {
    var carried = machinesNameEditDraftOf(active);
    _machinesNameDraft = carried ? { draft: carried, focused: true } : null;
    return carried;
  }
  if (_machinesNameDraft && _machinesNameDraft.focused === true) return _machinesNameDraft.draft;
  _machinesNameDraft = null;   // a draft the user really left is spent
  return null;
}

/** After a panel write: put `carried` back onto the name box with the same `data-machine-id`. */
function machinesNameEditApply(root, carried) {
  if (!carried || !root || typeof root.querySelectorAll !== 'function') return false;
  var id = String(carried.machineId || '');
  if (!id) return false;
  var nodes = root.querySelectorAll('input[data-machine-id]');
  var input = null;
  for (var i = 0; i < nodes.length; i += 1) {
    if (nodes[i] && typeof nodes[i].getAttribute === 'function' && String(nodes[i].getAttribute('data-machine-id') || '') === id) {
      input = nodes[i];
      break;
    }
  }
  if (!input) return false;
  input.value = carried.value;
  if (typeof input.setAttribute === 'function') {
    if (carried.invalid === true) input.setAttribute('aria-invalid', 'true');
    else if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-invalid');
  }
  if (typeof input.focus === 'function') input.focus({ preventScroll: true });
  if (carried.start != null && typeof input.setSelectionRange === 'function') {
    try { input.setSelectionRange(carried.start, carried.end, carried.dir); }
    catch (error) { /* expected: a detached/unsupported input has no selection to restore; focus alone is still correct */ }
  }
  _machinesNameDraft = null;   // carried once: the rebuilt box (and its own focusin) owns it from here
  return true;
}

// The remote-write refusal codes, in plain words. The phone used to print the raw code and
// the desktop the generic "Couldn't save"; both pages read this map FIRST, then fall back. {name} is the
// base name the box was showing. This map is deliberately here, not in machines-view-model.js: the
// rename refusal is the seam's own vocabulary, and machinesErrorText keeps its generic sentences.
var MACHINES_NAME_EDIT_ERROR_TEXT = Object.freeze({
  machine_unreachable: "{name} isn't reachable right now, so its name wasn't changed.",
  machine_unknown: 'This machine is no longer in the list, so its name wasn\'t changed. Refresh the page.',
  peer_credential_missing: "This computer has no access key for {name}, so it can't change {name}'s settings.",
  machine_tls_pin_missing: "This computer can't verify {name}'s secure address yet, so its name wasn't changed.",
  machine_forward_loop: 'The rename went in a loop between machines and was stopped. Nothing was changed.',
  owner_auth_required: 'Only the owner can rename {name}.',
});

/** The plain sentence for a rename refusal `code`, with `{name}` filled; '' for a code this map cannot word. */
function machinesNameEditErrorText(code, name) {
  var key = String(code == null ? '' : code).trim().split(/[:\s]/)[0];
  if (!Object.prototype.hasOwnProperty.call(MACHINES_NAME_EDIT_ERROR_TEXT, key)) return '';
  return MACHINES_NAME_EDIT_ERROR_TEXT[key].replace(/\{name\}/g, String(name == null ? '' : name));
}

/**
 * Enter commits (through `commitFn`, or the desktop page's own `machinesPageRename`); Escape restores
 * and blurs. Any other key is left alone.
 */
function machinesNameEditKeydown(event, input, commitFn) {
  if (!event || !input) return false;
  var key = event.key;
  if (key === 'Escape') { if (event.preventDefault) event.preventDefault(); machinesNameEditCancel(input); return true; }
  if (key !== 'Enter') return false;
  var decision = machinesNameEditDecision(input, 'enter');
  if (!decision.commit) return false;
  if (event.preventDefault) event.preventDefault();
  var id = typeof input.getAttribute === 'function' ? String(input.getAttribute('data-machine-id') || '') : '';
  var send = typeof commitFn === 'function'
    ? commitFn
    : (typeof machinesPageRename === 'function' ? function (name, node) { return machinesPageRename(id, name, node); } : null);
  if (!send) return false;
  var result = send(decision.name, input);
  // One edit, one commit: the native `change` Chromium fires right after this keydown must read as a
  // no-op, not a second POST. Mark AFTER dispatch, because `send` is the page's own machinesPageRename,
  // which asks this same seam again — marking first would suppress the very commit we are making.
  input.__machinesNameSent = decision.name;
  // …but a REFUSED commit must not swallow the retry. The marker exists only to absorb that trailing
  // change; the moment the page reports the write did NOT land (both pages' rename resolve `false` on a
  // refusal or a transport fault) it goes, so pressing Enter again on the same text is a commit, not a
  // silent 'unchanged' no-op that leaves the owner with no toast until a repaint replaces the box.
  if (result && typeof result.then === 'function') {
    result.then(function (ok) {
      if (ok === false) delete input.__machinesNameSent;
    }, function () {
      // HANDLE: the page's own commit already reported the fault (toast / status line); the seam only
      // drops its suppression marker so a retry is a commit again.
      delete input.__machinesNameSent;
      return false;
    });
  }
  return result;
}

/**
 * The change/blur route both surfaces use. The synchronous verdict is only the FIRST net: the phone's More
 * page rewrites `#more-content` wholesale (more.js owns that container, so no page-side paint window
 * encloses it) and the `change` fires DURING that write, with the box still `isConnected` — measured on
 * chromium 1217. One microtask later the write has finished and the box the repaint replaced is out of the
 * tree, so the commit is settled then; a real blur (the user taps elsewhere) leaves the box connected and
 * posts as before. Returns whether a commit was accepted for the deferred settle, never whether it posted.
 */
function machinesNameEditChange(input, eventType, commitFn) {
  if (!input) return false;
  var decision = machinesNameEditDecision(input, eventType || 'change');
  if (!decision.commit) return false;
  var name = decision.name;
  var id = typeof input.getAttribute === 'function' ? String(input.getAttribute('data-machine-id') || '') : '';
  var send = typeof commitFn === 'function'
    ? commitFn
    : (typeof machinesPageRename === 'function' ? function (n, node) { return machinesPageRename(id, n, node); } : null);
  if (!send) return false;
  Promise.resolve().then(function () {
    if (!input || input.isConnected === false) return;
    if (typeof input.getClientRects === 'function' && input.getClientRects().length === 0) return;
    send(name, input);
  });
  return true;
}

// The seam's own surface: the browser global for the classic-script pages, the module's exports under Node.
var MACHINES_NAME_EDIT = {
  machinesNameEditSeed: machinesNameEditSeed,
  machinesNameEditDecision: machinesNameEditDecision,
  machinesNameEditPaintBegin: machinesNameEditPaintBegin,
  machinesNameEditPaintEnd: machinesNameEditPaintEnd,
  machinesNameEditCancel: machinesNameEditCancel,
  machinesNameEditBindDraft: machinesNameEditBindDraft,
  machinesNameEditCapture: machinesNameEditCapture,
  machinesNameEditApply: machinesNameEditApply,
  machinesNameEditErrorText: machinesNameEditErrorText,
  machinesNameEditKeydown: machinesNameEditKeydown,
  machinesNameEditChange: machinesNameEditChange,
};

if (typeof module === 'object' && module.exports) module.exports = MACHINES_NAME_EDIT;
