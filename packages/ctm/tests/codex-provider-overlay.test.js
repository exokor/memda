'use strict';

// Detector unit tests. Fixtures are representative screens: the transcript pager, the
// primed-Backtrack idle composer, a plain composer, a non-codex screen, and a half-drawn pager frame.
const assert = require('assert');
const test = require('node:test');
const {
  classifyCodexProviderOverlay,
  applyCodexProviderOverlay,
  createCodexProviderOverlayClassifier,
  lastRows,
  isCodexAgentType,
} = require('../lib/codex-provider-overlay');

// Row 0/3/52-54: the Codex transcript pager, all four markers present.
const PAGER_SCREEN = [
  '\x1b[2m/ T R A N S C R I P T / / / / / / / / / / / /\x1b[0m',
  '',
  '- Ran git status --short --branch',
  '  -> ## main...origin/main [ahead 11]',
  '',
  'j/k to scroll   pgup/pgdn to page   home/end to jump',
  'q to quit   esc/<- to edit prev   -> to edit next   enter to edit message',
].join('\r\n');

// Row 1: Codex idle, backtrack primed ("esc again to edit previous message").
const PRIMED_SCREEN = [
  '■ Conversation interrupted',
  '',
  '> count slowly from 1 to 200',
  '',
  '› Ask Codex to do anything',
  '  esc again to edit previous message',
].join('\r\n');

test('a codex pager screen with altScreen true classifies as codex-transcript-pager, not primed', () => {
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: true, screenText: PAGER_SCREEN }),
    { overlay: 'codex-transcript-pager', backtrack: '' },
  );
});

test('a codex primed footer in the last three rows -> backtrack primed, overlay empty off alt-screen', () => {
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: PRIMED_SCREEN }),
    { overlay: '', backtrack: 'primed' },
  );
  // Independent of altScreen -- primed on the NORMAL screen, and also true while an overlay is up.
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: true, screenText: PRIMED_SCREEN }),
    { overlay: 'alt-screen', backtrack: 'primed' },
  );
});

test('the footer removed (as after a typed key clears it) -> backtrack empty', () => {
  const cleared = PRIMED_SCREEN.replace(/\r?\n\s*esc again to edit previous message\s*$/, '');
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: cleared }),
    { overlay: '', backtrack: '' },
  );
});

test('a footer copy above the last three rows does not prime (bottom-most line is what counts)', () => {
  const screen = [
    'esc again to edit previous message',
    '■ Conversation interrupted',
    '',
    '› Ask Codex to do anything',
    'gpt-5.5 xhigh fast - ~/ws/example',
  ].join('\n');
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: screen }),
    { overlay: '', backtrack: '' },
  );
});

test('half-drawn frame: only ONE pager marker (q to quit) -> alt-screen, never the pager', () => {
  const halfDrawn = [
    '(drawing…)',
    'q to quit',
  ].join('\n');
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: true, screenText: halfDrawn }),
    { overlay: 'alt-screen', backtrack: '' },
  );
});

test('non-codex agent types never classify as the pager and never prime', () => {
  for (const agentType of ['claude', '', null, undefined, 'memda']) {
    assert.deepStrictEqual(
      classifyCodexProviderOverlay({ agentType, altScreen: true, screenText: PAGER_SCREEN }),
      { overlay: 'alt-screen', backtrack: '' },
      `agentType=${String(agentType)}`,
    );
    assert.deepStrictEqual(
      classifyCodexProviderOverlay({ agentType, altScreen: false, screenText: PRIMED_SCREEN }),
      { overlay: '', backtrack: '' },
      `agentType=${String(agentType)}`,
    );
  }
});

test('plain composer, no alt screen -> both facts empty', () => {
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: '› Ask Codex to do anything\n' }),
    { overlay: '', backtrack: '' },
  );
});

test('altScreen false gates the overlay even when pager text is on screen', () => {
  assert.deepStrictEqual(
    classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: PAGER_SCREEN }),
    { overlay: '', backtrack: '' },
  );
});

test('never throws on odd input; empty input yields both-empty', () => {
  assert.deepStrictEqual(classifyCodexProviderOverlay(), { overlay: '', backtrack: '' });
  assert.deepStrictEqual(classifyCodexProviderOverlay(null), { overlay: '', backtrack: '' });
  assert.deepStrictEqual(classifyCodexProviderOverlay({ agentType: 'codex', altScreen: true, screenText: null }), { overlay: 'alt-screen', backtrack: '' });
  assert.deepStrictEqual(classifyCodexProviderOverlay({ agentType: 'codex', altScreen: true, screenText: 12345 }), { overlay: 'alt-screen', backtrack: '' });
  assert.deepStrictEqual(classifyCodexProviderOverlay({ agentType: 'codex', altScreen: false, screenText: 'x'.repeat(200000) }), { overlay: '', backtrack: '' });
});

test('codex agent-type aliases are recognized; lastRows keeps the bottom rows only', () => {
  assert.strictEqual(isCodexAgentType('codex-cli'), true);
  assert.strictEqual(isCodexAgentType('CODEX_CLI_RS'), true);
  assert.strictEqual(isCodexAgentType('claude'), false);
  assert.strictEqual(lastRows('a\n\nb\nc\nd\n', 3), 'b\nc\nd');
  assert.strictEqual(lastRows(null, 3), '');
});

// --- applyCodexProviderOverlay: the pure fold onto session._tuiModes ---

test('applyCodexProviderOverlay sets overlay from modes.altScreen and reports changed', () => {
  const pager = applyCodexProviderOverlay(
    { altScreen: true, appMouse: false, mouseEnc: 'DEFAULT' },
    { agentType: 'codex', screenText: PAGER_SCREEN },
  );
  assert.deepStrictEqual(pager.modes, {
    altScreen: true, appMouse: false, mouseEnc: 'DEFAULT', overlay: 'codex-transcript-pager', backtrack: '',
  });
  assert.strictEqual(pager.changed, true);
  // idempotent: applying the same fact again is not a change (no re-broadcast)
  assert.strictEqual(applyCodexProviderOverlay(pager.modes, { agentType: 'codex', screenText: PAGER_SCREEN }).changed, false);
  // altScreen flipped false resets overlay to ''
  const reset = applyCodexProviderOverlay({ ...pager.modes, altScreen: false }, { agentType: 'codex', screenText: 'plain' });
  assert.strictEqual(reset.modes.overlay, '');
  assert.strictEqual(reset.changed, true);
});

test('applyCodexProviderOverlay carries the primed footer independently of altScreen', () => {
  const primed = applyCodexProviderOverlay(
    { altScreen: false, appMouse: false, mouseEnc: 'DEFAULT' },
    { agentType: 'codex', screenText: PRIMED_SCREEN },
  );
  assert.strictEqual(primed.modes.backtrack, 'primed');
  assert.strictEqual(primed.modes.overlay, '');
  assert.strictEqual(primed.changed, true);
});

// --- createCodexProviderOverlayClassifier: the debounced settle hook ---

function makeClassifier(overrides) {
  const timers = [];
  const calls = { reads: [], applied: [] };
  const api = createCodexProviderOverlayClassifier({
    debounceMs: 200,
    setTimer: (fn, ms) => { const t = { fn, ms, unref() { t.unrefed = true; } }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    readScreenText: (sessionId) => { calls.reads.push(sessionId); return { ok: true, text: PAGER_SCREEN }; },
    agentTypeFor: () => 'codex',
    isAlive: () => true,
    applyModes: (session, modes, changed) => { calls.applied.push({ id: session.id, modes, changed }); },
    ...(overrides || {}),
  });
  const flush = async () => {
    const pendingTimers = timers.splice(0, timers.length);
    for (const t of pendingTimers) if (!t.cleared) t.fn();
    for (let i = 0; i < 6; i += 1) await Promise.resolve(); // drain microtasks
  };
  return { api, timers, calls, flush };
}

test('classifier: non-codex sessions are never scheduled', () => {
  const { api, calls } = makeClassifier({ agentTypeFor: () => 'claude' });
  assert.strictEqual(api.schedule({ id: 's1', cmd: 'claude' }), false);
  assert.strictEqual(calls.reads.length, 0);
  assert.strictEqual(api.schedule(null), false);
  assert.strictEqual(api.schedule({}), false);
});

test('classifier: trailing debounce coalesces a burst into one mirror read, and the timer is unref-ed', async () => {
  const { api, timers, calls, flush } = makeClassifier();
  const session = { id: 's1', _tuiModes: { altScreen: true, appMouse: false, mouseEnc: 'DEFAULT' } };
  assert.strictEqual(api.schedule(session), true);
  assert.strictEqual(api.schedule(session), true);
  assert.strictEqual(api.schedule(session), true);
  assert.strictEqual(timers.length, 3);
  assert.strictEqual(timers[0].cleared, true);
  assert.strictEqual(timers[2].unrefed, true);
  await flush();
  assert.deepStrictEqual(calls.reads, ['s1']);
  assert.strictEqual(calls.applied.length, 1);
  assert.strictEqual(calls.applied[0].modes.overlay, 'codex-transcript-pager');
});

test('classifier: at most one in-flight read per session and an unmeasured read never clears the fact', async () => {
  let resolveRead;
  const { api, calls, flush } = makeClassifier({
    readScreenText: (sessionId) => { calls.reads.push(sessionId); return new Promise((res) => { resolveRead = res; }); },
  });
  api.schedule({ id: 's1' });
  await flush();              // read #1 is now in flight
  api.schedule({ id: 's1' });
  await flush();              // a tick while in flight is DEFERRED (dirty), never a parallel read
  assert.strictEqual(calls.reads.length, 1, 'still at most one read in flight per session');
  resolveRead({ ok: false, text: '' });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.strictEqual(calls.applied.length, 0, 'a blind read must not apply or clear the fact');
});

test('classifier: a tick landing during an in-flight read is deferred, not dropped (one trailing re-read wins)', async () => {
  // Esc primes the footer -> debounce -> read #1 starts (slow on
  // the mirror queue) -> a key clears the footer and Codex goes idle, so the next tick lands while read
  // #1 is still outstanding. The stale read must not be the last word: the deferred tick forces exactly
  // one more read, whose (new) screen is what gets committed.
  const PRIMED = PRIMED_SCREEN;
  const CLEARED = PRIMED_SCREEN.replace(/\r?\n\s*esc again to edit previous message\s*$/, '');
  const resolvers = [];
  const { api, calls, flush } = makeClassifier({
    readScreenText: (sessionId) => { calls.reads.push(sessionId); return new Promise((res) => { resolvers.push(res); }); },
  });
  const session = { id: 's1', agentType: 'codex', _tuiModes: { altScreen: false, appMouse: false, mouseEnc: 'DEFAULT' } };
  api.schedule(session);
  await flush();                       // tick 1 -> read #1 starts
  assert.strictEqual(calls.reads.length, 1);
  api.schedule(session);               // the composer redraws with the footer gone
  await flush();                       // tick 2 -> deferred (dirty); still only read #1
  assert.strictEqual(calls.reads.length, 1);
  assert.strictEqual(api._dirtyCount(), 1);
  resolvers[0]({ ok: true, text: PRIMED });   // stale read resolves with the OLD screen (footer present)
  await flush();                       // trailing re-run -> read #2 (NEW screen)
  assert.strictEqual(calls.reads.length, 2, 'exactly one trailing re-read');
  resolvers[1]({ ok: true, text: CLEARED });  // footer gone
  await flush();
  assert.strictEqual(calls.reads.length, 2, 'the loop stops once no tick lands during the read');
  assert.strictEqual(calls.applied[calls.applied.length - 1].modes.backtrack, '', 'committed fact reflects the NEW screen');
  assert.strictEqual(api._dirtyCount(), 0);
  assert.strictEqual(api._inFlightCount(), 0);
});

test('classifier: an unmeasured read ({ok:true, text:\'\'}) never clears an already-set fact', async () => {
  // The mirror worker answers `{type:'text', text:''}` for a
  // missing mirror entry and `_getHeadlessTextRead` resolves `{ok:true, text:''}` for it, so an
  // empty-but-ok read is NOT an observation: it must keep the last fact, not clear it.
  const { api, calls, flush } = makeClassifier({
    readScreenText: () => Promise.resolve({ ok: true, text: '' }),
    applyModes: (session, modes, changed) => { session._tuiModes = modes; calls.applied.push({ id: session.id, modes, changed }); },
  });
  const session = {
    id: 's1', agentType: 'codex',
    _tuiModes: { altScreen: true, appMouse: false, mouseEnc: 'DEFAULT', overlay: 'codex-transcript-pager', backtrack: 'primed' },
  };
  api.schedule(session);
  await flush();
  assert.strictEqual(calls.applied.length, 0, 'an empty-text read applies nothing');
  assert.strictEqual(session._tuiModes.overlay, 'codex-transcript-pager');
  assert.strictEqual(session._tuiModes.backtrack, 'primed');
});

test('classifier: a dead session is skipped; a throwing read never propagates', async () => {
  let alive = false;
  const { api, calls, flush } = makeClassifier({ isAlive: () => alive });
  api.schedule({ id: 's1' });
  await flush();
  assert.strictEqual(calls.reads.length, 0);

  let alive2 = true;
  const throwing = makeClassifier({ isAlive: () => alive2, readScreenText: () => { throw new Error('boom'); } });
  throwing.api.schedule({ id: 's1' });
  await throwing.flush(); // must not reject
  assert.strictEqual(throwing.calls.applied.length, 0);
  assert.strictEqual(throwing.api._inFlightCount(), 0);
});

test('classifier: no read/apply dependency is a safe no-op', () => {
  const api = createCodexProviderOverlayClassifier({});
  assert.strictEqual(api.schedule({ id: 's1', cmd: 'codex' }), false);
});
