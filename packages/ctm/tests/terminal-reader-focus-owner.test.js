'use strict';

// While the history reader is open it owns the session's keyboard. The one shared focus helper
// focusTerminalIfSafe redirects a focus request to the reader's own element instead of the live xterm
// textarea underneath, so PgUp/Home/arrows stay in the reader. The refusal rules run FIRST and
// opts.force does NOT bypass the reader. A source scan stops a new direct term.focus()
// from bypassing the helper.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime03Path = path.join(root, 'public', 'js', 'terminal', 'runtime-03.js');
const runtime03 = fs.readFileSync(runtime03Path, 'utf8');

const names = ['_historyReaderClaimsFocus', 'focusTerminalIfSafe'];
const slicedSource = names
  .map((name) => extractFunctionSource(runtime03, name, { kind: 'function', sourcePath: runtime03Path }).text)
  .join('\n\n');

/**
 * The vm world around the two sliced functions. `state.sessions` is a Map of one session whose
 * `term.focus` is a spy; the reader controller's `el.focus` is a spy that also moves
 * `document.activeElement`, exactly as a real element focus would.
 */
function makeHarness(cfg = {}) {
  const log = { readerFocus: [], termFocus: 0, skillHide: [], refusals: [] };
  const sessions = new Map();
  sessions.set('s1', { _id: 's1', term: { focus() { log.termFocus += 1; } } });

  const doc = { activeElement: cfg.activeElement || null };
  const controller = {};
  if (cfg.controllerEl !== 'missing') {
    controller.el = { focus(opts) { log.readerFocus.push(opts); doc.activeElement = controller.el; } };
  }
  const world = { readerActive: cfg.readerActive === true };
  const hv = cfg.noViewport ? undefined : {
    isActive: () => world.readerActive,
    get: () => (cfg.getNull ? null : controller),
  };

  const context = {
    Number, String, Math, Object, Array, Set, Map,
    document: doc,
    window: hv === undefined ? {} : { TerminalHistoryViewport: hv },
    state: { sessions },
    _resumeStateForSession: () => ({ promptInputEnabled: true }),
    _terminalInputOwnershipForSession: () => ({ rawTerminalInputEnabled: true }),
    shouldPreserveUserFocus: () => cfg.preserveUserFocus === true,
    _ctmOverlayOwnsEscape: () => cfg.overlayOwnsEscape === true,
    _reportActivationFocusRefusal: (sessionId, ctxName, reason) => { log.refusals.push({ sessionId, ctxName, reason }); },
    _clientAgentTypeForSession: () => cfg.agentType || 'claude',
    _terminalSkillHide: (sessionId, opts) => { log.skillHide.push({ sessionId, opts }); },
  };
  vm.createContext(context);
  vm.runInContext(slicedSource, context);

  return {
    context, log, doc, world,
    call: (sessionId, opts) => vm.runInContext('focusTerminalIfSafe', context)(sessionId, opts),
    claims: (sessionId) => vm.runInContext('_historyReaderClaimsFocus', context)(sessionId),
  };
}

test('reader active -- focusTerminalIfSafe lands on the reader element, never the live xterm, force or not', () => {
  for (const opts of [undefined, { force: true }]) {
    const h = makeHarness({ readerActive: true });
    assert.equal(h.call('s1', opts), true, `returns true so the caller knows the session got the keyboard (opts=${JSON.stringify(opts)})`);
    assert.equal(h.log.readerFocus.length, 1, 'the reader element was focused exactly once');
    assert.equal(h.log.readerFocus[0].preventScroll, true, 'with preventScroll so nothing scrolls under the reader');
    assert.equal(h.log.termFocus, 0, 'the live xterm textarea was never focused');
    assert.deepEqual(h.log.skillHide, [], 'no codex skill-hide side effect ran');
  }
});

test('the refusal rules run first -- an open popup / typed-into input wins over the reader, with the beacon still sent', () => {
  for (const cfg of [{ preserveUserFocus: true }, { overlayOwnsEscape: true }]) {
    const h = makeHarness({ readerActive: true, ...cfg });
    assert.equal(h.call('s1', { activationContext: 'test-activation' }), false, 'a refusal is reported as false');
    assert.deepEqual(h.log.readerFocus, [], 'nothing is focused on the refusal path');
    assert.equal(h.log.termFocus, 0, 'the live terminal is never focused either');
    assert.equal(h.log.refusals.length, 1, 'the activation-focus-refused beacon still fires when a context is given');
    assert.equal(h.log.refusals[0].sessionId, 's1');
    assert.equal(h.log.refusals[0].ctxName, 'test-activation');
    assert.equal(h.log.refusals[0].reason, cfg.preserveUserFocus ? 'preserve-user-focus' : 'overlay-owns-escape');
  }
  // force bypasses the refusal rules but, with the reader active, still must not reach the live terminal.
  const h = makeHarness({ readerActive: true, preserveUserFocus: true });
  assert.equal(h.call('s1', { force: true }), true);
  assert.equal(h.log.termFocus, 0, 'force never puts focus under an open reader');
  assert.equal(h.log.readerFocus.length, 1, 'force routes the focus request to the reader element');
  assert.equal(h.log.readerFocus[0].preventScroll, true);
});

test('reader inactive is byte-for-byte the old behaviour; the helper is safe on every degenerate shape', () => {
  const h = makeHarness({ readerActive: false });
  assert.equal(h.call('s1'), true);
  assert.equal(h.log.termFocus, 1, 'the live terminal takes focus exactly as before');
  assert.deepEqual(h.log.readerFocus, []);
  assert.equal(h.claims('s1'), false, 'inactive reader does not claim focus');

  assert.equal(makeHarness({ noViewport: true }).claims('s1'), false, 'no window.TerminalHistoryViewport -> false');
  assert.equal(makeHarness({ readerActive: false }).claims('s1'), false, 'isActive false -> false');
  assert.equal(makeHarness({ readerActive: true }).claims(''), false, 'empty sessionId -> false');

  const nullController = makeHarness({ readerActive: true, getNull: true });
  assert.equal(nullController.claims('s1'), true, 'active but get(id) is null still claims focus (and does not throw)');
  assert.equal(nullController.call('s1'), true, 'a null controller still refuses to focus the live terminal underneath');
  assert.equal(nullController.log.termFocus, 0);

  const noEl = makeHarness({ readerActive: true, controllerEl: 'missing' });
  assert.equal(noEl.claims('s1'), true, 'active but el is missing still claims focus');
  assert.equal(noEl.log.termFocus, 0, 'and the live terminal is still not focused');
});

test('meta: a 50+50 refocus storm under an open reader never touches the live terminal, and releases the moment the reader exits', () => {
  const h = makeHarness({ readerActive: true });
  for (let i = 0; i < 50; i += 1) {
    assert.equal(h.call('s1'), true);
    assert.equal(h.call('s1', { force: true }), true);
  }
  assert.equal(h.log.termFocus, 0, '0 live term.focus() calls across 100 interleaved requests while the reader is open');
  assert.equal(h.log.skillHide.length, 0);

  h.world.readerActive = false; // reader exited
  h.log.readerFocus.length = 0;
  assert.equal(h.call('s1'), true);
  assert.equal(h.log.termFocus, 1, 'the first request after exit focuses the live terminal exactly once');
  assert.deepEqual(h.log.readerFocus, [], 'and no longer targets the reader');
});

// ---- The source scan -------------------------------------------------------------
//
// Every `term.focus()` / `term?.focus()` call under public/ (excluding public/js/vendor/) must be
// one of: (a) an allowlisted exit-path function, keyed by file + enclosing function name (never a
// line number); (b) inside focusTerminalIfSafe; or (c) on a line that also calls
// _historyReaderClaimsFocus(. A new direct term.focus() that bypasses the helper fails this test.

const FOCUS_CALL_RE = /\bterm\s*\??\.\s*focus\s*\(/;
const EXIT_PATH_ALLOWLIST = [
  { file: 'public/js/terminal-history-viewport.js', fn: 'returnToLiveSeam' },
  { file: 'public/js/history-app-seam.js', fn: 'exitToApp' },
  { file: 'public/js/history-app-seam.js', fn: 'exitContinuous' },
  { file: 'public/js/history-seam-rejoin.js', fn: 'abandonSeamRebase' }, // moved out of history-app-seam.js (file-size ceiling)
  { file: 'public/js/history-app-seam.js', fn: 'failEntry' },
];

/** The nearest enclosing function header above `lineIdx` (0-based), from the masked source. A line
 * heuristic is deliberate: the four exit paths and focusTerminalIfSafe are the only sites that need
 * a name, and each is a plain header a few lines above its call. */
function enclosingFunction(lines, lineIdx) {
  for (let i = lineIdx; i >= 0; i -= 1) {
    const line = lines[i];
    let m = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    if (m) return m[1];
    m = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/.exec(line);
    if (m) return m[1];
    m = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?[A-Za-z_$][\w$]*\s*=>/.exec(line);
    if (m) return m[1];
    m = /^(?!\s*(?:if|for|while|switch|catch|return|else)\b)\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

function sourceFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full === path.join(root, 'public', 'js', 'vendor')) continue;
        walk(full);
      } else if (entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
  };
  walk(path.join(root, 'public', 'js'));
  out.push(path.join(root, 'public', 'index.html'));
  out.push(path.join(root, 'public', 'm', 'app.js'));
  return out;
}

/** Every focus-call hit, each carrying what allowed it (or nothing, when it is a real bypass). */
function scanFocusCalls() {
  const hits = [];
  for (const file of sourceFiles()) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    const masked = maskStringsAndComments(raw);
    const lines = masked.split('\n');
    const rel = path.relative(root, file).split(path.sep).join('/');
    lines.forEach((line, i) => {
      if (!FOCUS_CALL_RE.test(line)) return;
      const fn = enclosingFunction(lines, i);
      let allowedBy = null;
      if (line.includes('_historyReaderClaimsFocus(')) allowedBy = 'guarded';
      else if (rel === 'public/js/terminal/runtime-03.js' && fn === 'focusTerminalIfSafe') allowedBy = 'helper';
      else if (EXIT_PATH_ALLOWLIST.some((row) => row.file === rel && row.fn === fn)) allowedBy = 'exit-path';
      hits.push({ file: rel, line: i + 1, fn, allowedBy });
    });
  }
  return hits;
}

test('no term.focus() call on a live xterm bypasses the reader guard -- exactly the 8 known sites', () => {
  const hits = scanFocusCalls();
  const bypasses = hits.filter((h) => !h.allowedBy);
  assert.deepEqual(bypasses, [], `unguarded term.focus() call(s): ${JSON.stringify(bypasses)}`);

  // The allowed set equals exactly: the 5 exit paths, focusTerminalIfSafe, and the 2 guarded
  // index.html sites. Keyed by file + enclosing function (never a line number).
  const seen = hits.map((h) => `${h.file} :: ${h.allowedBy === 'guarded' ? '(guarded inline)' : h.fn}`).sort();
  assert.deepEqual(seen, [
    'public/index.html :: (guarded inline)',
    'public/index.html :: (guarded inline)',
    'public/js/history-app-seam.js :: exitContinuous',
    'public/js/history-app-seam.js :: exitToApp',
    'public/js/history-app-seam.js :: failEntry',
    'public/js/history-seam-rejoin.js :: abandonSeamRebase',
    'public/js/terminal-history-viewport.js :: returnToLiveSeam',
    'public/js/terminal/runtime-03.js :: focusTerminalIfSafe',
  ].sort());
  assert.equal(hits.length, 8, 'the whitelist has exactly 8 sites; adding a 9th must be a deliberate edit here');
});
