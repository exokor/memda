'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const PasteClassify = require('../public/js/terminal-paste-classify');

const html = readDashboardClientSource(path.join(__dirname, '..'));

test('bracketed multiline paste never classifies as submit input', () => {
  const multiline = '\x1b[200~a\rb\r\nc\x1b[201~';
  assert.equal(PasteClassify.containsSubmitNewline(multiline), false);
  assert.equal(PasteClassify.stripBracketedPaste(multiline), '');
});

test('bare Enter and paste followed by Enter still classify as submit input', () => {
  assert.equal(PasteClassify.containsSubmitNewline('\r'), true);
  assert.equal(PasteClassify.containsSubmitNewline('\n'), true);
  assert.equal(PasteClassify.containsSubmitNewline('\x1b[200~x\x1b[201~\r'), true);
});

test('unterminated and single-line bracketed paste are conservative', () => {
  assert.equal(PasteClassify.containsSubmitNewline('\x1b[200~a\r'), false);
  assert.equal(PasteClassify.containsSubmitNewline('\x1b[200~single line\x1b[201~'), false);
});

test('editing classification excludes bracketed paste but includes prompt edits', () => {
  assert.equal(PasteClassify.containsNonPasteEditing('\x1b[200~line one\nline two\x1b[201~'), false);
  assert.equal(PasteClassify.containsNonPasteEditing('\x1b[200~text\x1b[201~\r'), false);
  assert.equal(PasteClassify.containsNonPasteEditing('\x15'), true, 'Ctrl+U edits the composer');
  assert.equal(PasteClassify.containsNonPasteEditing('\x17'), true, 'Ctrl+W edits the composer');
  assert.equal(PasteClassify.containsNonPasteEditing('\x7f'), true, 'Backspace edits the composer');
  assert.equal(PasteClassify.containsNonPasteEditing('replacement text'), true);
});

test('both terminal predicates delegate newline truth and preserve control endings', () => {
  const submitStart = html.indexOf('function _terminalInputSubmitsComposer(s, data)');
  const submitEnd = html.indexOf('function _terminalInputEndsDraft(data)', submitStart);
  const draftEnd = html.indexOf('function _clearCodexNativeComposerState', submitEnd);
  const submitBody = html.slice(submitStart, submitEnd);
  const draftBody = html.slice(submitEnd, draftEnd);
  assert.match(submitBody, /TerminalPasteClassify\.containsSubmitNewline\(data\)/);
  assert.match(draftBody, /TerminalPasteClassify\.containsSubmitNewline\(data\)/);
  assert.match(draftBody, /stripBracketedPaste\(data\)/);
  for (const control of ['\\x03', '\\x04', '\\x15']) assert.ok(draftBody.includes(control), control);
});

test('the classifier loads before terminal image orchestration', () => {
  const classifier = html.search(/<script src="js\/terminal-paste-classify\.js(\?v=[^"]*)?"><\/script>/);
  const orchestration = html.search(/<script src="js\/terminal-image-orchestration\.js(\?v=[^"]*)?"><\/script>/);
  assert.ok(classifier >= 0 && classifier < orchestration);
});

test('paste boundary tracker: a bracketed paste split across two chunks never leaks its newlines as submit', () => {
  const tracker = PasteClassify.createPasteBoundaryTracker();
  const first = tracker.observe('\x1b[200~line1\n');
  assert.equal(first.submitNewline, false);
  assert.equal(first.insidePaste, true);
  const second = tracker.observe('line2\n\x1b[201~');
  assert.equal(second.submitNewline, false);
  assert.equal(second.insidePaste, false);
  const third = tracker.observe('\r');
  assert.equal(third.submitNewline, true);
});

test('paste boundary tracker: a stale open span (past PASTE_OPEN_MAX_MS) resets and stops swallowing newlines', () => {
  let clock = 1000;
  const tracker = PasteClassify.createPasteBoundaryTracker({ now: () => clock });
  const opened = tracker.observe('\x1b[200~abc');
  assert.equal(opened.insidePaste, true);
  clock += PasteClassify.PASTE_OPEN_MAX_MS + 1;
  const after = tracker.observe('\n');
  assert.equal(after.submitNewline, true);
  assert.equal(tracker.isOpen(), false);
});

test('paste boundary tracker: a single-chunk wrapped paste with newlines matches containsSubmitNewline', () => {
  const tracker = PasteClassify.createPasteBoundaryTracker();
  const payload = '\x1b[200~a\rb\r\nc\x1b[201~';
  const result = tracker.observe(payload);
  assert.equal(result.submitNewline, false);
  assert.equal(result.submitNewline, PasteClassify.containsSubmitNewline(payload));
});

test('paste boundary tracker: a bare newline outside any paste still submits', () => {
  const tracker = PasteClassify.createPasteBoundaryTracker();
  const result = tracker.observe('a\rb');
  assert.equal(result.submitNewline, true);
});

test('paste boundary tracker: reset() clears an open span', () => {
  const tracker = PasteClassify.createPasteBoundaryTracker();
  tracker.observe('\x1b[200~abc');
  assert.equal(tracker.isOpen(), true);
  tracker.reset();
  assert.equal(tracker.isOpen(), false);
  const after = tracker.observe('\n');
  assert.equal(after.submitNewline, true);
});
