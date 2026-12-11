//@provides: CtmPhoneComposerImages
//
// The phone composer's inline image placeholders. The phone editor (#detail-input) is a
// contenteditable that is flattened to plain text on every input, so an inline image is just the
// literal token '[Image #N]' in that text: no markup, no zero-width characters. This module is the
// thin phone glue that owns the pieces the shared token grammar does not: the per-draft numbering
// counter, inserting a token at the caret in plain-text coordinates, the atomic Backspace/Delete,
// the bounded detached-image pool, the chip order, and the Send-time expansion of every bound token
// into the path-carrying form the server already reads ('[Image #N: "<path>"]').
//
// The grammar itself (label form, insertion spacing, atomic-delete ranges, reconcile/rebind,
// path-token escaping) lives in public/js/composer-image-tokens.js; this file never keeps a second
// copy of it. Loaded by public/m/index.html before app.js (as window.CtmPhoneComposerImages) and
// exported for the node tests.

(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(root, require('../js/composer-image-tokens.js'));
  } else {
    root.CtmPhoneComposerImages = factory(root, root.CtmComposerImageTokens);
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function (root, Tokens) {
  'use strict';

  // One polite live region per composer, for a screen reader. app.js owns the element; this module
  // only writes to it, and silently does nothing when the region (or a DOM at all) is absent.
  var LIVE_REGION_ID = 'composer-attachments-live';

  // The per-draft state: the numbering counter, the detached pool and the caret saved while the
  // editor was last focused. All three reset together when the composer is cleared after a send.
  var state = { counter: 0, pool: [], savedCaret: null };

  function isContentEditable(editor) {
    return !!editor && (editor.isContentEditable === true || editor.contentEditable === 'true');
  }

  function readText(editor) {
    if (!editor) return '';
    if (isContentEditable(editor)) return String(editor.textContent == null ? '' : editor.textContent);
    if (typeof editor.value === 'string') return editor.value;
    return String(editor.textContent == null ? '' : editor.textContent);
  }

  // The caret in plain-text coordinates: the same Range-to-string measure app.js's own
  // getComposerSelection uses, so a paste, a Backspace and a Send all agree on one offset.
  function readCaret(editor) {
    var doc = root.document;
    var selection = typeof root.getSelection === 'function' ? root.getSelection() : null;
    if (!doc || !selection || !selection.rangeCount) return null;
    var range = selection.getRangeAt(0);
    if (!range || !editor || (typeof editor.contains === 'function' && !editor.contains(range.startContainer))) return null;
    var length = readText(editor).length;
    var clamp = function (value) { return Math.max(0, Math.min(length, value)); };
    var startRange = doc.createRange();
    startRange.selectNodeContents(editor);
    startRange.setEnd(range.startContainer, range.startOffset);
    var endRange = doc.createRange();
    endRange.selectNodeContents(editor);
    endRange.setEnd(range.endContainer, range.endOffset);
    return { start: clamp(startRange.toString().length), end: clamp(endRange.toString().length) };
  }

  function writeEditor(editor, value, caret) {
    if (!editor) return;
    var text = String(value == null ? '' : value);
    if (isContentEditable(editor)) editor.textContent = text;
    else editor.value = text;
    var doc = root.document;
    var selection = typeof root.getSelection === 'function' ? root.getSelection() : null;
    if (!doc || !selection) return;
    var range = doc.createRange();
    var offset = Math.max(0, Math.min(text.length, Number(caret) || 0));
    if (!text.length) {
      range.setStart(editor, 0);
      range.setEnd(editor, 0);
    } else {
      var node = editor.firstChild || (typeof editor.appendChild === 'function' ? editor.appendChild(doc.createTextNode('')) : null);
      if (!node) return;
      range.setStart(node, offset);
      range.setEnd(node, offset);
    }
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // Fires the ordinary input event so app.js's ONE input listener runs the shared reconcile path,
  // exactly as if the browser had edited the text.
  function dispatchInput(editor, inputType) {
    if (!editor || typeof editor.dispatchEvent !== 'function' || typeof root.Event !== 'function') return;
    var event;
    try {
      event = typeof root.InputEvent === 'function'
        ? new root.InputEvent('input', { bubbles: true, inputType: inputType })
        : new root.Event('input', { bubbles: true });
    } catch (err) { /* expected: an engine may reject the InputEvent options; fall back to a plain Event */
      event = new root.Event('input', { bubbles: true });
    }
    editor.dispatchEvent(event);
  }

  function announce(message) {
    var doc = root.document;
    if (!doc || !message || typeof doc.getElementById !== 'function') return;
    var region = doc.getElementById(LIVE_REGION_ID);
    if (region) region.textContent = message;
  }

  function revokePreview(item) {
    var url = item && item.previewUrl;
    var api = root.URL;
    if (!url || !api || typeof api.revokeObjectURL !== 'function') return;
    try { api.revokeObjectURL(url); } catch (err) { /* expected: the object URL may already be revoked */ }
  }

  function maxOrdinalInText(text) {
    var tokens = Tokens.scanTokens(text);
    var max = 0;
    for (var i = 0; i < tokens.length; i++) if (tokens[i].ordinal > max) max = tokens[i].ordinal;
    return max;
  }

  // One new number per image, monotonic per draft: never lower than the counter, never at or below
  // the highest ordinal already written into the text, so a deleted number is not reused and gaps
  // (#1, #3) are allowed.
  function allocateLabels(count, text) {
    var base = Math.max(state.counter, maxOrdinalInText(String(text == null ? '' : text)));
    var labels = [];
    for (var i = 0; i < Number(count); i++) { base += 1; labels.push(Tokens.formatLabel(base)); }
    state.counter = base;
    return labels;
  }

  // Insert one token per label at the caret, replacing the selection. `labels` may be a count (the
  // module allocates fresh labels) or an array of already-allocated label strings. `caret` is an
  // optional explicit plain-text offset; without it the live selection is read, then the caret saved
  // while the editor was last focused, then the end of the text.
  function insertAtCaret(editor, labels, caret) {
    if (!editor) return [];
    var text = readText(editor);
    var list = typeof labels === 'number' ? allocateLabels(labels, text) : (labels || []).slice();
    var selection = typeof caret === 'number' ? { start: caret, end: caret } : readCaret(editor);
    if (!selection) {
      var saved = state.savedCaret == null ? text.length : state.savedCaret;
      var at = Math.max(0, Math.min(text.length, saved));
      selection = { start: at, end: at };
    }
    var result = Tokens.insertTokens(text, selection.start, selection.end, list);
    writeEditor(editor, result.text, result.caret);
    state.savedCaret = result.caret;
    if (result.text !== text || list.length) state.counter = Math.max(state.counter, maxOrdinalInText(result.text));
    if (list.length) announce(list.join(' and ') + ' attached');
    return list;
  }

  // Only a caret the editor actually held is remembered; a selectionchange that moved the
  // selection out of the composer (a blur, a tap on the picker) leaves the last good caret in place.
  function saveCaret(editor, caret) {
    if (typeof caret === 'number') { state.savedCaret = caret; return; }
    var selection = readCaret(editor);
    if (selection) state.savedCaret = selection.start;
  }

  function sameItems(a, b) {
    if (!Array.isArray(a) || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // Reconcile the bound set and the detached pool against the live text on every input. `items` is
  // app.js's own composerAttachments array (mutated in place when the bound set changes) and
  // `onChange` is called once, only then, so the caller re-renders the chips.
  function onInput(event, items, onChange) {
    var editor = event && (event.currentTarget || event.target);
    var text = readText(editor);
    var inputType = String((event && event.inputType) || '');
    var result = Tokens.reconcile(text, items || [], state.pool, inputType);
    state.pool = result.pool;
    for (var i = 0; i < result.evicted.length; i++) revokePreview(result.evicted[i]);
    if (Array.isArray(items) && !sameItems(items, result.items)) {
      items.length = 0;
      for (var j = 0; j < result.items.length; j++) items.push(result.items[j]);
      if (typeof onChange === 'function') onChange();
    }
    if (result.detached.length) announce(result.detached.map(function (item) { return item.label; }).join(' and ') + ' removed');
    if (result.rebound.length) announce(result.rebound.map(function (item) { return item.label; }).join(' and ') + ' restored');
    return result.items;
  }

  // Atomic Backspace/Delete: with a collapsed caret at or inside a token, remove the whole token and
  // let the ordinary input listener reconcile. Returns true when it handled the key.
  function onKeyDown(event) {
    if (!event || (event.key !== 'Backspace' && event.key !== 'Delete')) return false;
    var editor = event.currentTarget || event.target;
    if (!editor) return false;
    var selection = readCaret(editor);
    if (!selection || selection.start !== selection.end) return false;
    var text = readText(editor);
    var range = Tokens.atomicDeleteRange(text, selection.start, event.key);
    if (!range) return false;
    writeEditor(editor, text.slice(0, range.start) + text.slice(range.end), range.start);
    state.savedCaret = range.start;
    event.preventDefault();
    dispatchInput(editor, 'deleteContentBackward');
    return true;
  }

  // The chip's remove button deletes every occurrence of its label from the text, then lets the
  // ordinary reconcile path detach the item into the pool.
  function removeLabel(editor, label) {
    if (!editor || !label) return;
    var text = readText(editor);
    var caret = state.savedCaret == null ? text.length : state.savedCaret;
    var result = Tokens.removeLabel(text, label, caret);
    writeEditor(editor, result.text, result.caret);
    state.savedCaret = result.caret;
    dispatchInput(editor, 'deleteContentBackward');
  }

  // The order chips render in: bound items by the first occurrence of their label, and anything
  // without a label (a plain file attachment, or an image whose chip still shows while it detaches)
  // kept after them in its original order. Never drops an item.
  function orderChips(text, items) {
    var list = Array.isArray(items) ? items : [];
    var first = {};
    var tokens = Tokens.scanTokens(String(text == null ? '' : text));
    for (var i = 0; i < tokens.length; i++) if (first[tokens[i].label] === undefined) first[tokens[i].label] = tokens[i].start;
    var ranked = [];
    var tail = [];
    for (var index = 0; index < list.length; index++) {
      var item = list[index];
      var pos = item && item.label ? first[item.label] : undefined;
      if (pos === undefined) tail.push({ item: item, index: index });
      else ranked.push({ item: item, pos: pos, index: index });
    }
    ranked.sort(function (a, b) { return a.pos - b.pos || a.index - b.index; });
    var out = [];
    for (i = 0; i < ranked.length; i++) out.push(ranked[i].item);
    for (i = 0; i < tail.length; i++) out.push(tail[i].item);
    return out;
  }

  // The next prompt fragment for an image on a token-free send, kept byte-for-byte in step with the
  // phone's own wording so an image-only send reads the same as before.
  function attachmentPrompt(items) {
    var list = Array.isArray(items) ? items : [];
    if (!list.length) return '';
    var allImages = list.every(function (item) { return item && item.kind === 'image'; });
    if (list.length === 1) return allImages ? 'Please use the attached image.' : 'Please use the attached file.';
    return allImages ? 'Please use the attached images.' : 'Please use the attached files.';
  }

  function refOf(item) {
    return String((item && (item.path || item.url || item.filename || item.originalName)) || '');
  }

  // The phone marks an upload 'queued' while it runs, 'ready' when it is done and 'failed' when it
  // broke; Send is gated on every attachment being 'ready'. A record with no status at all counts as
  // ready here (the phone always writes one).
  function isReady(item) {
    return !item.status || item.status === 'ready';
  }

  function stripLabels(text, labels) {
    var source = String(text == null ? '' : text);
    var tokens = Tokens.scanTokens(source);
    var out = '';
    var pos = 0;
    for (var i = 0; i < tokens.length; i++) {
      if (!labels[tokens[i].label]) continue;
      out += source.slice(pos, tokens[i].start);
      pos = tokens[i].end;
    }
    return out + source.slice(pos);
  }

  // The Send-time body. Every occurrence of a bound '[Image #N]' is expanded in place to
  // '[Image #N: "<ref>"]', and when the text with all bound tokens removed is blank the attachment
  // prompt is prepended, so an image-only send keeps its sentence.
  //
  // An attachment that is not an image carries no inline token — nothing places one in the text — so
  // its path is appended after a blank line instead, one '[File #k: "<ref>"]' per ready file, in the
  // order they were attached (k counted over the files alone, the same grammar and escaping the
  // phone's own reference builder uses). Images are never appended: an image whose label is not in
  // the text is detached, and a detached image is not sent.
  function outboundText(text, items) {
    var list = Array.isArray(items) ? items : [];
    var bound = [];
    var labels = {};
    var files = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item) continue;
      if (item.kind !== 'image') {
        if (isReady(item)) files.push(item);
        continue;
      }
      if (!item.label) continue;
      labels[item.label] = true;
      bound.push({ label: item.label, ref: refOf(item) });
    }
    var body = String(Tokens.expandPathTokens(text, bound)).trim();
    if (!String(stripLabels(text, labels)).trim()) body = (attachmentPrompt(list) + '\n\n' + body).trim();
    if (!files.length) return body;
    var refs = [];
    for (var k = 0; k < files.length; k++) refs.push(Tokens.pathToken('[File #' + (k + 1) + ']', refOf(files[k])));
    return (body ? body + '\n\n' : '') + refs.join('\n');
  }

  function reset() {
    state.counter = 0;
    state.pool.length = 0;
    state.savedCaret = null;
  }

  return {
    insertAtCaret: insertAtCaret,
    onInput: onInput,
    onKeyDown: onKeyDown,
    saveCaret: saveCaret,
    outboundText: outboundText,
    orderChips: orderChips,
    removeLabel: removeLabel,
    reset: reset,
    __state: state,
  };
});
