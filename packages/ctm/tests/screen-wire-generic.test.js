'use strict';

// The pure `screen` wire —
// `lib/terminal-screen-wire.js` — plus the enforcement scan over the two new modules.
//
// Link extraction (OSC 8 union text, de-duplication, both hard-wrap join rules, scheme filter, cap)
// `interactive` verdicts, both with stubbed predicates and against the real fixture
// the `screen.prompt` option-block detector (style-differing and gutter-differing rows)
// the detector must NOT fire on a real ready screen (coloured rules/composer)
// a run of exactly 2 rows never qualifies (a wrapped composer echo collides with a 2-row menu)
// a gutter marker counts (rule a) only when it is styled differently from its own row text
//        no command name, provider name or fixture screen phrase appears as a literal
//        wire budget: a 50x200 viewport frame stays under 24 KB

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const CTM_DIR = path.join(__dirname, '..');
// Loads the worker service so its `S` wiring (`fingerprintRows`, which `viewportFingerprint` reads)
// is in place before `readScreen` is called against the fixture below.
require('../lib/headless-term-service');
const { buildScreenWire, buildInteractive, screenValidator, MAX_LINKS, MAX_LINK_URL_LENGTH } = require('../lib/terminal-screen-wire');
const { detectScreenPrompt } = require('../lib/screen-prompt');

// ── the scan ────────────────────────────────────────────────────────────────────────────────
// The rule: "it fails if their source contains a string literal matching <command regex>, a provider name,
// or a literal screen phrase from the fixture." The scan therefore reads STRING LITERALS (and
// template chunks), not raw source: a comment or an identifier is not a string literal, and the
// modules' own prose legitimately talks about providers and composers.
const COMMAND_LITERAL_RE = /\/(login|status|model|usage|logout|config)\b/;
const PROVIDER_LITERAL_RE = /\b(claude|codex|gemini|opencode|cursor)\b/i;
const FIXTURE_PHRASES = [
  'esc to close',
  'select login method',
  'select model',
  'paste code here if prompted',
  "browser didn't open",
  'for shortcuts',
  'enter to confirm',
  'login successful',
  'invalid code',
  'set model to',
  'anthropic console',
  'third-party platform',
  'status dialog dismissed',
];

function collectLiterals(node, out) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectLiterals(child, out);
    return out;
  }
  if (typeof node.type !== 'string') return out;
  if (node.type === 'Literal' && typeof node.value === 'string') out.push(node.value);
  if (node.type === 'Literal' && node.regex && typeof node.regex.pattern === 'string') out.push(node.regex.pattern);
  if (node.type === 'TemplateElement' && node.value) out.push(String(node.value.cooked ?? node.value.raw ?? ''));
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    collectLiterals(node[key], out);
  }
  return out;
}

const SCANNED_MODULES = [
  'lib/terminal-screen-wire.js',
  'lib/headless-term-service/parts/screen-read.js',
  // The option-block detector joins the scan — its whole rule is "exactly
  // one row differs", so it can no more name a command, a provider or a fixture phrase than the
  // viewport read can.
  'lib/screen-prompt.js',
  // The screen-input vocabulary and its two envelope handlers join the scan —
  // a key NAME from a closed table, and text that is DATA, so neither may encode a command name, a
  // provider name or a fixture screen phrase.
  'lib/screen-keys.js',
  'lib/api/remote-screen-input.js',
  // The phone's decision model and its ONE renderer join the scan — every phone
  // decision (which option answered what, what a Close tap sends, when Interrupt is offered) is
  // structural, so neither client file may name a command, a provider or a fixture screen phrase.
  'public/js/core/phone-prompt.js',
  'public/m/prompt-card.js',
  // The phone's prompt-CARD screen renderer joins the scan.
  // It is a pure view over the `screen` field the server already decided, so it may no more name a
  // command, a provider or a fixture screen phrase than the wire it renders.
  'public/m/prompt-card-screen.js',
  // The card's remaining split files join the scan beside its parent. An earlier change moved the
  // slash-send TRIGGER out (`prompt-card-triggers.js`) and the geometry BORROW out
  // (`prompt-card-geometry.js`); both are structural — a trigger reads the frame's own verdict and the
  // borrow only moves column counts — so neither may name a command, a provider or a fixture screen
  // phrase, exactly like `prompt-card.js` and `prompt-card-screen.js` above.
  'public/m/prompt-card-triggers.js',
  'public/m/prompt-card-geometry.js',
];

test('no literal names a command, a provider or a fixture screen phrase', () => {
  for (const rel of SCANNED_MODULES) {
    const file = path.join(CTM_DIR, rel);
    const source = fs.readFileSync(file, 'utf8');
    const literals = collectLiterals(acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }), []);
    assert.ok(literals.length > 0, `${rel}: the scan must actually see literals`);
    for (const literal of literals) {
      const lower = literal.toLowerCase();
      assert.doesNotMatch(literal, COMMAND_LITERAL_RE, `${rel}: literal ${JSON.stringify(literal)} names a command`);
      assert.doesNotMatch(literal, PROVIDER_LITERAL_RE, `${rel}: literal ${JSON.stringify(literal)} names a provider`);
      for (const phrase of FIXTURE_PHRASES) {
        assert.equal(
          lower.includes(phrase), false,
          `${rel}: literal ${JSON.stringify(literal)} is a fixture screen phrase (${phrase})`,
        );
      }
    }
  }
});

// ── interactive verdicts, stubbed predicates ──────────────────────────────────
const DRAWN_OK = { id: 'stub-drawn', detectComposerDrawn: (text) => text.includes('READY'), detectWaitingInput: () => null };
const READY_COMPOSER_ONLY = { id: 'stub-ready', detectReadyComposer: (text) => text.includes('READY') };
const THROWING = { id: 'stub-throws', detectComposerDrawn: () => { throw new Error('detector exploded'); } };
const NO_PREDICATE = { id: 'stub-none' };

test('interactive: a drawn composer is inactive, an absent one is active', () => {
  assert.deepEqual(
    buildInteractive('READY', { detector: DRAWN_OK, agentRequiresReadyPrompt: true }),
    { active: false, reason: null, screenClass: 'ready' },
  );
  assert.deepEqual(
    buildInteractive('a menu', { detector: DRAWN_OK, agentRequiresReadyPrompt: true }),
    { active: true, reason: 'composer_absent', screenClass: 'screen' },
  );
});

test('interactive: a blocking prompt is named when the detector reports one on the viewport text', () => {
  const detector = { id: 'stub-blocking', detectComposerDrawn: () => false, detectWaitingInput: () => ({ reason: 'choice' }) };
  assert.deepEqual(
    buildInteractive('a menu', { detector, agentRequiresReadyPrompt: true }),
    { active: true, reason: 'blocking_prompt', screenClass: 'prompt' },
  );
});

test('interactive: a fallback predicate is used when the provider publishes no drawn-read', () => {
  assert.deepEqual(
    buildInteractive('READY', { detector: READY_COMPOSER_ONLY, agentRequiresReadyPrompt: true }),
    { active: false, reason: null, screenClass: 'ready' },
  );
});

test('interactive: unknown is reported when the agent needs no ready prompt, or nothing can answer', () => {
  assert.deepEqual(
    buildInteractive('READY', { detector: DRAWN_OK, agentRequiresReadyPrompt: false }),
    { active: null, reason: 'unknown', screenClass: 'unknown' },
  );
  assert.deepEqual(
    buildInteractive('READY', { detector: NO_PREDICATE, agentRequiresReadyPrompt: true }),
    { active: null, reason: 'unknown', screenClass: 'unknown' },
  );
  assert.deepEqual(
    buildInteractive('READY', { detector: null, agentRequiresReadyPrompt: true }),
    { active: null, reason: 'unknown', screenClass: 'unknown' },
  );
});

// The two new classes. A working turn (a drawn-composer predicate that is false
// because the provider is generating) is NOT interactive, and a detector with no generating
// predicate falls back to the coarser `screen` rather than guessing `working`.
test('Order: generating outranks a drawn composer; a blocking prompt outranks generating', () => {
  const generating = {
    id: 'stub-generating',
    detectComposerDrawn: () => false,
    detectActivelyGenerating: () => true,
    detectWaitingInput: () => null,
  };
  assert.deepEqual(
    buildInteractive('· Noodling… (3s · ↓ 0.1k tokens)', { detector: generating, agentRequiresReadyPrompt: true }),
    { active: false, reason: 'working', screenClass: 'working' },
  );
  // Step 3 outranks step 1: a provider that reports BOTH a drawn composer and a generating turn
  // is `working` (the ready branch requires `!generating`), so a churning in-flight screen can never
  // be read as ready just because its composer glyph is painted.
  const both = { id: 'stub-both', detectComposerDrawn: () => true, detectActivelyGenerating: () => true };
  assert.deepEqual(
    buildInteractive('❯', { detector: both, agentRequiresReadyPrompt: true }),
    { active: false, reason: 'working', screenClass: 'working' },
  );
  // A blocking prompt still outranks a running spinner (a permission prompt appears mid-turn).
  const promptMidTurn = {
    id: 'stub-prompt-mid-turn',
    detectComposerDrawn: () => false,
    detectActivelyGenerating: () => true,
    detectWaitingInput: () => ({ reason: 'approval' }),
  };
  assert.deepEqual(
    buildInteractive('a menu', { detector: promptMidTurn, agentRequiresReadyPrompt: true }),
    { active: true, reason: 'blocking_prompt', screenClass: 'prompt' },
  );
  // A detector that publishes no generating predicate cannot answer "is a turn running", so the class
  // is the coarser `screen`, never a guess at `working`.
  const noGenerating = { id: 'stub-no-generating', detectComposerDrawn: () => false };
  assert.deepEqual(
    buildInteractive('a panel', { detector: noGenerating, agentRequiresReadyPrompt: true }),
    { active: true, reason: 'composer_absent', screenClass: 'screen' },
  );
});

// A working screen assembled from SYNTHETIC values — a spinner row, an update-check diagnostic and
// an idle footer, all invented here (never a capture). The provider's own predicates must call it
// `working`, and the tail frame must carry no top-level `interactive` key (so the banner cannot be
// raised), with no option block.
test('the working screen classifies `working` with no tail banner key', async () => {
  const rule = '─'.repeat(74);
  const rows = [
    '· Rummaging… (12s · ↓ 2.632k tokens · thought for 34s)',
    '  ⎿  Tip: Size a workflow in your prompt: …',
    '                              ✘ Sample update check failed · run the example tool to fetch a newer build now',
    rule,
    '❯',
    rule,
    '  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉ 5 · esc to interrupt · 7 feedback drafts',
  ];
  const detector = stateDetectors.getStateDetector('claude');
  const options = { detector, agentRequiresReadyPrompt: true };
  const verdict = buildInteractive(rows.join('\n'), options);
  assert.deepEqual(verdict, { active: false, reason: 'working', screenClass: 'working' });
  // No top-level `interactive` key: the bug was a working frame SHIPPING the banner bit.
  const extras = tailPayload.buildTailExtras({
    text: rows.join('\n'),
    rows: rows.map((text) => ({ text, wrapped: false })),
    providerId: 'claude',
    interactive: verdict,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(extras, 'interactive'), false,
    'a working-turn frame carries no `interactive` key');
  // And no menu: detectScreenPrompt is null on this screen, so the card had nothing to draw.
  const screen = await promptScreen('working-screen', rows.join('\r\n'), { cols: 80, rows: 24 });
  assert.equal(detectScreenPrompt(screen.lines, screen.cols, screen.cursor), null, 'no option block on the working screen');
  assert.equal(buildScreenWire(screen, options).prompt, null);
});

test('interactive: a throwing detector is unknown and reports one diagnostic, never a guess', () => {
  const seen = [];
  const verdict = buildInteractive('anything', {
    detector: THROWING,
    agentRequiresReadyPrompt: true,
    sessionId: 'sess-throw',
    reportDiagnostic: (id, event, data) => seen.push({ id, event, data }),
  });
  assert.deepEqual(verdict, { active: null, reason: 'unknown', screenClass: 'unknown' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'sess-throw');
  assert.equal(seen[0].event, 'screen-wire-composer-detection-error');
  assert.match(String(seen[0].data.error), /detector exploded/);
});

// ── links ──────────────────────────────────────────────────────────────────────────────
function snapshotOf(lineRuns, extra = {}) {
  return {
    cols: 80, rows: lineRuns.length, buffer: 'normal',
    cursor: { x: 0, y: 0, visible: true },
    modes: { bracketedPaste: false, appCursor: false },
    lines: lineRuns, wrapped: lineRuns.map(() => false), oscLinks: [], fingerprint: 'fp',
    ...extra,
  };
}

test('a text URL is reported once, at its viewport position, and the raw ring is not shipped', () => {
  const url = 'https://example.invalid/path';
  const snapshot = snapshotOf([[['see ', 0, null, null], [url, 0, null, null]]], { oscLinks: [] });
  const wire = buildScreenWire(snapshot);
  assert.deepEqual(wire.links, [{ url, row: 0, col: 4, source: 'text' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(wire, 'oscLinks'), false);
});

test('an OSC 8 target wins over the same URL found as text, and non-http targets are dropped', () => {
  const url = 'https://example.invalid/path';
  const snapshot = snapshotOf([[['x ', 0, null, null], [url, 0, null, null]]], {
    oscLinks: [{ uri: url, row: 0 }, { uri: 'mailto:nobody@example.invalid', row: 0 }],
  });
  const wire = buildScreenWire(snapshot);
  assert.deepEqual(wire.links, [{ url, row: 0, col: 2, source: 'osc8' }]);
});

test('rows are joined when the terminal wrapped them', () => {
  const url = 'https://example.invalid/hardwrapped';
  const first = url.slice(0, 10);
  const second = url.slice(10);
  const snapshot = snapshotOf([[['', 0, null, null]], [[first, 0, null, null]], [[second, 0, null, null]]], {
    wrapped: [false, false, true],
    cols: 200,
  });
  const wire = buildScreenWire(snapshot);
  assert.deepEqual(wire.links, [{ url, row: 1, col: 0, source: 'text' }]);
});

test('rows are joined when the URL ends exactly at the last column and continues unspaced', () => {
  const cols = 20;
  const url = 'https://example.invalid/long-enough-to-wrap';
  const first = url.slice(0, cols);
  const second = url.slice(cols);
  assert.ok(second.length > 0);
  const snapshot = snapshotOf([[[first, 0, null, null]], [[second, 0, null, null]]], {
    cols, wrapped: [false, false],
  });
  const wire = buildScreenWire(snapshot);
  assert.deepEqual(wire.links, [{ url, row: 0, col: 0, source: 'text' }]);
});

test('links: at most MAX_LINKS are shipped, ordered by viewport position', () => {
  const lineRuns = [];
  for (let i = 0; i < 12; i += 1) lineRuns.push([['https://e.invalid/' + i, 0, null, null]]);
  const wire = buildScreenWire(snapshotOf(lineRuns));
  assert.equal(wire.links.length, MAX_LINKS);
  assert.deepEqual(wire.links.map((l) => l.row), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('a destination longer than MAX_LINK_URL_LENGTH is dropped, one exactly at the cap is kept', () => {
  const prefix = 'https://e.invalid/';
  const atCap = prefix + 'a'.repeat(MAX_LINK_URL_LENGTH - prefix.length);
  const overCap = prefix + 'a'.repeat(MAX_LINK_URL_LENGTH - prefix.length + 1);
  assert.equal(atCap.length, MAX_LINK_URL_LENGTH);
  assert.equal(overCap.length, MAX_LINK_URL_LENGTH + 1);
  // A viewport wide enough that no row is filled to its last column, so the three destinations stay
  // three separate logical lines — the hard-wrap join would otherwise merge them into one token.
  const wire = buildScreenWire(snapshotOf([
    [[overCap, 0, null, null]],
    [[atCap, 0, null, null]],
    [[prefix + 'short', 0, null, null]],
  ], { cols: MAX_LINK_URL_LENGTH + 8 }));
  assert.deepEqual(wire.links.map((l) => l.url), [atCap, prefix + 'short'],
    'the over-long destination is dropped whole — never truncated, which would point somewhere never drawn');
});

test('buildScreenWire is null-safe and keeps every snapshot field it was given', () => {
  assert.equal(buildScreenWire(null), null);
  const wire = buildScreenWire(snapshotOf([[['hi', 0, null, null]]]));
  assert.deepEqual(Object.keys(wire).sort(), ['buffer', 'cols', 'cursor', 'fingerprint', 'interactive', 'lines', 'links', 'modes', 'prompt', 'rows', 'validator', 'wrapped']);
});

// ── Against the fixture's captured screen bytes ─────────────────────────────────────
// The fixture replaces its composer region with each widget (the way a real TUI dialog does), so the
// verdict must follow the provider's own predicate over the drawn viewport — no per-command branch.
//
// The fixture is a real TUI, but a spec that SPAWNS it is an integration file by classification
// (`../../tools/classify-test-tier.js`: any spawn/child_process), and this is a unit-tier spec. So the
// fixture's own bytes are captured once, per state, into
// `tests/fixtures/slash-command-agent/screens.json` (its `_regenerate` field has the procedure) and
// replayed here into the production mirror — `getOrCreate`, which is also where the OSC 8 ring
// handler lives. Each captured value is the cumulative stdout prefix for that state, so a FRESH
// mirror fed that prefix reproduces the live screen exactly: behind a pipe the fixture sizes itself
// from `process.stdout.columns || 80`, so the bytes do not depend on the mirror width used to replay.
const svc = require('../lib/headless-term-service');
const { readScreen } = require('../lib/headless-term-service/parts/screen-read');
const stateDetectors = require('../workers/state-detectors');

const SCREENS = JSON.parse(fs.readFileSync(
  path.join(CTM_DIR, 'tests', 'fixtures', 'slash-command-agent', 'screens.json'), 'utf8'));
const OSC8_OPEN_RE = /\x1b\]8;;[^\x1b\x07]*(?:\x07|\x1b\\)/g;

let replaySeq = 0;
// `term.write` is asynchronous — awaiting its callback IS the synchronisation (no timer; TM-1).
async function replayState(state, { cols = 80, stripOsc8 = false } = {}) {
  assert.ok(SCREENS.states[state], `screens.json carries no state ${JSON.stringify(state)}`);
  const bytes = Buffer.from(SCREENS.states[state], 'base64').toString('utf8');
  replaySeq += 1;
  const entry = svc.getOrCreate(`screen-wire-replay-${replaySeq}`, cols, 24);
  await new Promise((resolve) => entry.term.write(stripOsc8 ? bytes.replace(OSC8_OPEN_RE, '') : bytes, resolve));
  return readScreen(entry);
}

function interactiveOf(screen, providerId) {
  const viewportText = screen.lines.map((runs) => runs.map((run) => run[0]).join('')).join('\n');
  return buildInteractive(viewportText, {
    detector: stateDetectors.getStateDetector(providerId),
    agentRequiresReadyPrompt: true,
  });
}

test('the fixture\'s dialogs read as interactive and its ready composer does not', async () => {
  assert.deepEqual(interactiveOf(await replayState('ready'), 'claude'), { active: false, reason: null, screenClass: 'ready' }, 'ready composer');
  assert.equal(interactiveOf(await replayState('status'), 'claude').active, true, '/status panel');
  assert.deepEqual(interactiveOf(await replayState('ready-after-dialog'), 'claude'), { active: false, reason: null, screenClass: 'ready' },
    'back at the ready composer');
  assert.equal(interactiveOf(await replayState('login-menu'), 'claude').active, true, '/login method menu');
  assert.equal(interactiveOf(await replayState('login-code'), 'claude').active, true, '/login code prompt');
  assert.equal(interactiveOf(await replayState('model'), 'claude').active, true, '/model picker');
});

// Every fixture state classified through the WIRE (buildInteractive + the option-block
// detector), pinned by name so the report can quote the table. The `working` state is the fixture's own
// in-flight screen (README "working" row); a menu drawn UNDER a spinner line is `prompt` (a
// permission prompt can appear inside a running turn), and a plain shell stays `unknown`.
test('the fixture states classify as ready/status/working, and a menu under a spinner is prompt', async () => {
  const options = { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true };
  const classes = new Map();
  for (const state of ['ready', 'status', 'model', 'login-menu', 'working']) {
    const screen = await replayState(state);
    classes.set(state, buildScreenWire(screen, options).interactive);
  }
  assert.deepEqual(classes.get('ready'), { active: false, reason: null, screenClass: 'ready' }, 'the ready composer');
  assert.deepEqual(classes.get('working'), { active: false, reason: 'working', screenClass: 'working' },
    'the in-flight turn — the bug screen, now NOT a banner');
  assert.equal(classes.get('status').screenClass, 'screen', '/status panel');
  assert.equal(classes.get('model').screenClass, 'prompt', 'the /model picker is a menu');
  assert.equal(classes.get('login-menu').screenClass, 'prompt', 'the /login method menu is a menu');
  assert.equal(classes.get('login-menu').reason, 'blocking_prompt', 'the detector named a blocking prompt');
  assert.equal(classes.get('model').reason, 'menu', 'the option block is the reason when the detector named none');

  // A menu-SHAPED run drawn UNDER a spinner does NOT
  // upgrade a working turn. The generic detector's "exactly one row differs" read is exactly the shape a
  // wrapped assistant reply draws (a coloured `●` bullet row plus hang-indented continuation rows), so
  // the incident's one reply paragraph was shipped as three option rows; the phone's Close then wrote an
  // Esc and interrupted the turn. A `working` class therefore keeps `prompt` null: only the provider's
  // own `detectWaitingInput`, asked BEFORE `working` (buildInteractive step 2), may name a mid-turn prompt.
  const underSpinner = snapshotOf([
    [['· Noodling… (3s · ↓ 0.1k tokens)', 0, null, null]],
    [['  one', 0, null, null]],
    [['  two', 0, null, null]],
    [['  three', 16, null, null]],
  ], { cols: 40 });
  const spinnerDetector = {
    id: 'stub-spinner',
    detectComposerDrawn: () => false,
    detectActivelyGenerating: () => true,
    detectWaitingInput: () => null,
  };
  const wire = buildScreenWire(underSpinner, { detector: spinnerDetector, agentRequiresReadyPrompt: true });
  assert.equal(wire.prompt, null, 'a working turn is never upgraded to a menu, whatever the detector sees');
  assert.deepEqual(wire.interactive, { active: false, reason: 'working', screenClass: 'working' });
  assert.equal(wire.validator, 'working', 'the working class is its own validator, with no block folded in');

  // The counterpart: the SAME screen and the SAME spinner, but the provider's own detector DOES name a
  // mid-turn prompt — `detectWaitingInput` is asked before `generating` (step 2), so it wins and the
  // class is `prompt` with reason `blocking_prompt`.
  const midTurnDetector = { ...spinnerDetector, id: 'stub-spinner-mid-turn', detectWaitingInput: () => ({ reason: 'approval' }) };
  const midTurnWire = buildScreenWire(underSpinner, { detector: midTurnDetector, agentRequiresReadyPrompt: true });
  assert.deepEqual(midTurnWire.interactive, { active: true, reason: 'blocking_prompt', screenClass: 'prompt' });
  // The weak validator: the class alone for a non-prompt screen, and the prompt rows plus the
  // highlight for a menu. It is stable across the churn OUTSIDE the block, which is the whole point.
  assert.match(midTurnWire.validator, /^prompt:/, 'a menu validator folds in the block, never just the class');
  assert.equal(midTurnWire.validator, screenValidator('prompt', midTurnWire.prompt));
  assert.equal(screenValidator('working', null), 'working', 'a non-prompt screen is its class alone');
  assert.equal(screenValidator('ready', null), 'ready');
  assert.equal(screenValidator('screen', null), 'screen');

  // `unknown` must keep a STRONG validator, because no predicate is published
  // and the bare class string would be a constant — the tap guard would be OFF on exactly the sessions
  // the previous viewport fingerprint protected. It folds the fingerprint back in; with no fingerprint
  // it degrades to the bare class rather than fabricating one.
  assert.equal(screenValidator('unknown', null, 'fp-abc'), 'unknown:fp-abc');
  assert.equal(screenValidator(null, null, 'fp-abc'), 'unknown:fp-abc', 'a missing class is `unknown`');
  assert.equal(screenValidator('unknown', null), 'unknown', 'no fingerprint → the bare class, never a fabricated one');
  assert.equal(screenValidator('unknown', null, ''), 'unknown');

  // The wire reads the fingerprint off the snapshot it was handed, so the `unknown` class is guarded by
  // the viewport on the seam that actually ships it — and fingerprint churn moves the validator.
  const shell = { id: 'stub-shell', detectComposerDrawn: null, detectActivelyGenerating: null, detectWaitingInput: null };
  const shellOptions = { detector: shell, agentRequiresReadyPrompt: false };
  const steady = buildScreenWire(snapshotOf([[['$ ls', 0, null, null]]], { fingerprint: 'fp-A' }), shellOptions);
  assert.equal(steady.interactive.screenClass, 'unknown');
  assert.equal(steady.validator, 'unknown:fp-A');
  const churned = buildScreenWire(snapshotOf([[['$ ls', 0, null, null]]], { fingerprint: 'fp-B' }), shellOptions);
  assert.notEqual(churned.validator, steady.validator, 'a moved viewport moves the unknown validator');
});

// ── a working turn is never upgraded to a menu ──
// A wrapped reply paragraph drawn over a live spinner: the phone's "Terminal screen" sheet drew ONE
// assistant reply paragraph as three bordered option rows, first selected. The reply's first row opens
// with the assistant bullet (`● `), which the generic detector reads as a selection GUTTER (rule a)
// over two hang-indented continuation rows — a false option block. These two cases pin a SYNTHETIC
// screen (invented values, never a capture) against the REAL claude detector.
const INCIDENT_BULLET_FG = 153;
const INCIDENT_RULE = '─'.repeat(74);
const INCIDENT_FOOTER = '  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now · ⧉ 5 · esc to interrupt · 7 feedback drafts';
// The three reply rows, synthetic: a coloured `● ` gutter cell on the first row, two continuation rows.
function incidentReplyRows() {
  return [
    [['● ', 0, INCIDENT_BULLET_FG, null], ['An example paragraph opens on this row and then runs on over a wider viewport area', 0, null, null]],
    [['  and continues onto a second row with no incident or failure wording', 0, null, null]],
    [['  and it stops right here.', 0, null, null]],
  ];
}

test('a wrapped reply under a live spinner stays `working` — never upgraded to a menu', () => {
  // A synthetic live turn: the reply rows, a spinner row (the claude detector's generating shape), then
  // the composer between its rules and the idle footer.
  const screen = snapshotOf([
    ...incidentReplyRows(),
    [['· Rummaging… (12s · ↓ 2.632k tokens · thought for 34s)', 0, null, null]],
    [[INCIDENT_RULE, 0, null, null]],
    [['❯', 0, null, null]],
    [[INCIDENT_RULE, 0, null, null]],
    [[INCIDENT_FOOTER, 0, null, null]],
  ]);
  const options = { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true };
  const wire = buildScreenWire(screen, options);
  assert.deepEqual(wire.interactive, { active: false, reason: 'working', screenClass: 'working' }, 'the running turn');
  assert.equal(wire.prompt, null, 'a working turn is never upgraded to a menu');
  assert.equal(wire.validator, 'working', 'the class alone');
  // The detector ALONE still sees the reply as a block — the gate, not the detector, is what clears it.
  assert.ok(detectScreenPrompt(screen.lines, screen.cols, screen.cursor),
    'the reply rows are exactly the detector\'s "one row differs" shape');
});

test('the idle screen is `ready` with no prompt — no footer or update-check line is a screen', () => {
  const screen = snapshotOf([
    ...incidentReplyRows(),
    [['✻ Sifted for 14s · done 11:41 PM', 0, null, null]],
    [[' '.repeat(30) + '✗ Sample update check failed · run the example tool to fetch a newer build now', 0, 196, null]],
    [[INCIDENT_RULE, 0, null, null]],
    [['❯ ', 0, null, null]],
    [[INCIDENT_RULE, 0, null, null]],
    // The synthetic idle footer.
    [['  ⏵⏵ auto mode on (shift+tab to cycle) · sample status: ready now', 0, null, null]],
  ]);
  const options = { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true };
  const wire = buildScreenWire(screen, options);
  assert.deepEqual(wire.interactive, { active: false, reason: null, screenClass: 'ready' }, 'the idle composer');
  assert.equal(wire.prompt, null, 'a ready screen carries no prompt (rule 1)');
});

test('the fixture\'s /login URL is one link — OSC 8 when the terminal carries it, text otherwise', async () => {
  const options = { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true };

  const osc8Screen = await replayState('login-code', { cols: 200 });
  const osc8Links = buildScreenWire(osc8Screen, options).links.filter((l) => l.url.startsWith('https://'));
  assert.equal(osc8Links.length, 1, 'the dialogue shows one destination');
  assert.equal(osc8Links[0].source, 'osc8');
  assert.match(osc8Links[0].url, /^https:\/\/login\.example\.invalid\/oauth\/authorize\?/);

  const textScreen = await replayState('login-code', { cols: 200, stripOsc8: true });
  const textLinks = buildScreenWire(textScreen, options).links.filter((l) => l.url.startsWith('https://'));
  assert.equal(textLinks.length, 1, 'with OSC 8 stripped the visible text still yields the same one link');
  assert.equal(textLinks[0].source, 'text');
  // The fixture mints a fresh `state=` per run — in one capture there is no token to compare, so pin
  // the stable shape the client depends on: the visible text must still BE the whole URL.
  assert.match(textLinks[0].url, /^https:\/\/login\.example\.invalid\/oauth\/authorize\?code=true&client_id=fake&response_type=code&state=[0-9a-f]{40}&scope=user%3Ainference\+org%3Aread\+offline_access$/);
  assert.equal(textLinks[0].url, osc8Links[0].url, 'the drawn text and the OSC 8 target are the same destination');
});

test('a plain shell session is unknown, never a guess', () => {
  assert.deepEqual(
    buildInteractive('$ ls\nfoo bar\n$ ', {
      detector: stateDetectors.getStateDetector('shell'),
      agentRequiresReadyPrompt: false,
    }),
    { active: null, reason: 'unknown', screenClass: 'unknown' },
  );
});

// ── the phone banner bit ────────────────────────────────────────────────────
// The phone banner's ONE bit. `_flushTerminalTail` computes it from the tail text it ALREADY holds --
// the SAME `buildInteractive` the styled-screen path calls, with the SAME options -- so the plain
// frame ships it with NO headless screen read. These cases prove three things: the tail text is a
// correct input (its verdict equals the screen path's on every fixture screen), the key is present
// ONLY when active (a ready-composer frame stays byte-identical), and a socket that never sent
// `screen: true` causes no headless read at all.
const S = require('../server/state');
const tailPayload = require('../lib/terminal-tail-payload');
const tailModule = require('../server/parts/28-terminal-tail');
const wsOutbound = require('../server/parts/01-ws-outbound');
const getHeadless = require('../server/parts/08-get-headless');
const { waitFor } = require('../../../tools/wait-for');

const TAIL_FRAME_KEYS = ['type', 'id', 'seq', 'text', 'rows', 'choice', 'composer', 'timestamp', 'reason'];

/** The rows the tail path would normalise: one `{text, wrapped}` row per viewport line. */
function tailRowsOf(screen) {
  return screen.lines.map((runs) => ({ text: runs.map((run) => run[0]).join(''), wrapped: false }));
}

test('the tail-text verdict equals the screen-path verdict on every fixture screen', async () => {
  S.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
  S._stripAnsiMemo = new Map();
  S.stripTerminalReplies = (value) => String(value == null ? '' : value);
  const options = { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true };
  const states = ['ready', 'status', 'login-menu', 'login-code', 'model', 'ready-after-dialog'];
  const verdicts = new Map();
  for (const state of states) {
    const screen = await replayState(state);
    const screenVerdict = buildInteractive(
      screen.lines.map((runs) => runs.map((run) => run[0]).join('')).join('\n'),
      options,
    );
    const norm = tailModule._normalizeTerminalTailRows(tailRowsOf(screen));
    const tailVerdict = buildInteractive(norm.text, options);
    assert.deepEqual(tailVerdict, screenVerdict,
      `${state}: the tail text and the viewport disagree — the banner would be built on a wrong input`);
    const extras = tailPayload.buildTailExtras({ text: norm.text, rows: norm.rows, providerId: 'claude', interactive: tailVerdict });
    if (screenVerdict.active === true) {
      assert.deepEqual(extras.interactive, { active: true, reason: screenVerdict.reason, screenClass: screenVerdict.screenClass }, `${state}: the frame carries the bit`);
    } else {
      assert.equal(Object.prototype.hasOwnProperty.call(extras, 'interactive'), false,
        `${state}: an inactive screen must ship no \`interactive\` key`);
    }
    verdicts.set(state, { tailVerdict, hasKey: Object.prototype.hasOwnProperty.call(extras, 'interactive') });
  }
  // Pin the four states by name so a regression names the exact screen.
  assert.equal(verdicts.get('status').tailVerdict.active, true, '/status is interactive');
  assert.equal(verdicts.get('login-menu').tailVerdict.active, true, '/login is interactive');
  assert.equal(verdicts.get('model').tailVerdict.active, true, '/model is interactive');
  assert.equal(verdicts.get('ready').tailVerdict.active, false, 'the ready composer is NOT interactive');
  assert.equal(verdicts.get('ready').hasKey, false, 'and its frame carries no `interactive` key');
});

test('buildTailExtras ships `interactive` only when active — the choice.form rule', () => {
  const rows = [{ text: 'a line', wrapped: false, dim: false }];
  const keyed = (extras) => Object.prototype.hasOwnProperty.call(extras, 'interactive');
  assert.equal(keyed(tailPayload.buildTailExtras({ text: 'a line', rows })), false, 'omitted -> no key');
  assert.equal(keyed(tailPayload.buildTailExtras({ text: 'a line', rows, interactive: null })), false, 'null -> no key');
  assert.equal(keyed(tailPayload.buildTailExtras({ text: 'a line', rows, interactive: { active: false, reason: null, screenClass: 'ready' } })), false,
    'a drawn composer -> no key (byte-identical frame)');
  assert.equal(keyed(tailPayload.buildTailExtras({ text: 'a line', rows, interactive: { active: null, reason: 'unknown', screenClass: 'unknown' } })), false,
    'unknown -> no key');
  // A WORKING turn is `active:false`, so it also ships no key — the frame that used to raise
  // the banner now cannot, and (unlike before) a later plain frame is not needed to lower it.
  assert.equal(keyed(tailPayload.buildTailExtras({ text: 'a line', rows, interactive: { active: false, reason: 'working', screenClass: 'working' } })), false,
    'a working turn -> no key');
  assert.deepEqual(
    tailPayload.buildTailExtras({ text: 'a line', rows, interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' } }).interactive,
    { active: true, reason: 'blocking_prompt', screenClass: 'prompt' },
  );
  assert.deepEqual(
    tailPayload.buildTailExtras({ text: 'a line', rows, interactive: { active: true, reason: null } }).interactive,
    { active: true, reason: null, screenClass: null },
    'an active frame with no class defaults the field to null (every live caller always sets it)',
  );
});

/**
 * A minimal tail harness (the same shape tests/queue-autosend-truth.test.js uses): S wired with the
 * payload builder and the headless seams stubbed, so `_subscribeTerminalTail` runs against real
 * production code with nothing spawned.
 */
function tailHarness({ session, rows }) {
  S.sessions = new Map();
  S._terminalTailSubscribers = new Map();
  S._terminalTailState = new Map();
  S._terminalTailScreenSockets = undefined;
  S.getStateDetector = stateDetectors.getStateDetector;
  // The ready-prompt membership rule reads `S.normalizeAgentType`; wire the real shape so a claude
  // session genuinely computes the bit (rather than degrading to `unknown` for want of a helper).
  S.normalizeAgentType = (value) => String(value || '');
  S.buildTailExtras = tailPayload.buildTailExtras;
  S.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
  S.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
  S.ADMISSION_RESULTS = { SENT: 'sent', DROPPED: 'dropped' };
  S.approvalHook = { questionFormFor: () => null };
  S._stripAnsiMemo = new Map();
  S.stripTerminalReplies = (value) => String(value == null ? '' : value);
  S.sessions.set('sess-opt', session);

  const frames = [];
  let screenReads = 0;
  wsOutbound._wsSend = (ws, payload) => { frames.push({ ws, payload }); return S.ADMISSION_RESULTS.SENT; };
  getHeadless._getHeadlessRows = async () => rows;
  getHeadless._getHeadlessText = async () => rows.map((row) => row.text).join('\n');
  getHeadless._getHeadlessScreen = async () => { screenReads += 1; return null; };
  return { frames, screenReads: () => screenReads, socket: () => ({ readyState: 1, bufferedAmount: 0 }) };
}

test('a socket that never opted into `screen` costs no headless read, and its frame is byte-identical', async () => {
  // The fixture's own ready-composer viewport, exactly as the tail path would normalise it.
  const readyRows = tailRowsOf(await replayState('ready')).map((row) => ({ ...row, dim: false }));
  const harness = tailHarness({ session: { cmd: 'claude', type: 'pty', _providerId: 'claude' }, rows: readyRows });
  const ws = harness.socket();
  tailModule._subscribeTerminalTail(ws, 'sess-opt');
  await waitFor(() => harness.frames.length >= 2, { label: 'the init state frame and the flush frame' });

  assert.equal(harness.screenReads(), 0, 'no headless screen read for a socket that never sent screen: true');
  for (const { payload } of harness.frames) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'screen'), false, 'no `screen` field');
    // The ready-composer rows carry the fixture's own idle footer, so the verdict is `active:false`:
    // the frame is today's, key for key -- no `interactive` key either.
    assert.deepEqual(Object.keys(payload).slice().sort(), TAIL_FRAME_KEYS.slice().sort(),
      'a ready-composer frame is byte-identical to the earlier one');
  }
  // Prove the no-key outcome is a REAL `active:false`, not an `unknown` for want of a detector.
  const normalisedText = tailModule._normalizeTerminalTailRows(readyRows).text;
  assert.deepEqual(
    buildInteractive(normalisedText, { detector: stateDetectors.getStateDetector('claude'), agentRequiresReadyPrompt: true }),
    { active: false, reason: null, screenClass: 'ready' },
    'the ready composer is computed (and is not interactive)',
  );
});

test('an interactive tail ships the bit with no read; an opted-in socket still pays exactly one read', async () => {
  // The fixture's /status panel text, normalised exactly as _flushTerminalTail would: interactive.
  const statusRows = tailRowsOf(await replayState('status')).map((row) => ({ ...row, dim: false }));
  const plain = tailHarness({ session: { cmd: 'claude', type: 'pty', _providerId: 'claude' }, rows: statusRows });
  const plainWs = plain.socket();
  tailModule._subscribeTerminalTail(plainWs, 'sess-opt');
  await waitFor(() => plain.frames.length >= 2, { label: 'the plain socket\'s frames' });
  assert.equal(plain.screenReads(), 0, 'the plain socket still costs no headless read');
  const flush = plain.frames.map((f) => f.payload).find((payload) => payload.text.includes('Version'));
  assert.ok(flush, 'the flush frame carries the panel text');
  assert.deepEqual(flush.interactive, { active: true, reason: 'composer_absent', screenClass: 'screen' }, 'the one bit rides the plain frame');
  assert.equal('screen' in flush, false, 'and no screen field is shipped to it');

  // Contrast: an opted-in socket DOES pay the headless read (the pre-existing opt-in path, unchanged).
  const opted = tailHarness({ session: { cmd: 'claude', type: 'pty', _providerId: 'claude' }, rows: statusRows });
  const optedWs = opted.socket();
  tailModule._subscribeTerminalTail(optedWs, 'sess-opt', { screen: true });
  await waitFor(() => opted.screenReads() >= 1, { label: 'the opted-in socket\'s screen read' });
  assert.ok(opted.screenReads() >= 1, 'screen: true is what pays for the headless read');
});

// ── the wire budget ──────────────────────────────────────────────────────────────────
test('a 50x200 viewport frame stays under 24 KB', () => {
  const rows = 50;
  const cols = 200;
  const lines = [];
  const wrapped = [];
  for (let r = 0; r < rows; r += 1) {
    lines.push([['x'.repeat(cols), r % 2 ? 1 : 0, null, null]]);
    wrapped.push(false);
  }
  const snapshot = snapshotOf(lines, { cols, wrapped, fingerprint: 'f'.repeat(64) });
  const frame = {
    type: 'terminal-tail', id: 'sess', seq: 12, text: 'x'.repeat(200),
    rows: [], choice: null, composer: null, timestamp: 1764200000000, reason: 'output',
  };
  const bytes = JSON.stringify({ ...frame, screen: buildScreenWire(snapshot) }).length;
  assert.ok(bytes < 24576, `frame is ${bytes} bytes, over the 24 KB budget`);
});

// ── the generic option-block detector ─────────────────────────────────
// The screens below are written into a real @xterm/headless mirror with escape sequences -- never by
// running a real CLI -- then read back with readScreen, so the detector runs over exactly the runs
// the frame would carry. Every assertion is structural: no test here depends on a command name, a
// provider name or a glyph identity, and the detector itself matches none.
async function promptScreen(id, bytes, { cols = 80, rows = 24 } = {}) {
  const entry = svc.getOrCreate(id, cols, rows);
  await new Promise((resolve) => entry.term.write(bytes, resolve));
  return readScreen(entry);
}

const SEL_GLYPH = '›';   // the leading marker cell a TUI draws in a selection gutter

test('a full-row inverse+bold selected row yields the block with the right selectedRow', async () => {
  // 8 option rows, the selected one (index 3) full-row inverse+bold including its leading gutter
  // glyph; every other row plain with a dim description. This is the Codex shape (see the README).
  const plain = (n, name, note) => `  ${n}. ${name}`.padEnd(34) + `\x1b[2m${note}\x1b[0m`;
  const bytes = [
    plain(1, 'Model One', 'fast'),
    plain(2, 'Model Two', 'balanced'),
    plain(3, 'Model Three', 'capable'),
    `\x1b[7m\x1b[1m${SEL_GLYPH} 4. Model Four (current)\x1b[0m`,
    plain(5, 'Model Five', 'newest'),
    plain(6, 'Model Six', 'reasoning'),
    plain(7, 'Model Seven', 'light'),
    plain(8, 'Model Eight', 'small'),
  ].join('\r\n');

  const screen = await promptScreen('prompt-codex', bytes);
  const prompt = detectScreenPrompt(screen.lines, screen.cols, screen.cursor);
  assert.ok(prompt, 'the block must be found');
  assert.equal(prompt.rows.length, 8, 'all eight option rows are in the block');
  assert.equal(prompt.selectedRow, 3, 'the inverse+bold row is the selected one');
  assert.deepEqual(prompt.block, { top: 0, bottom: 7 });
  assert.deepEqual(prompt.rows.map((r) => r.selected), [false, false, false, true, false, false, false, false]);
  assert.match(prompt.rows[3].text, /current/);
});

test('a lone gutter glyph on the selected row yields the block with the right selectedRow', async () => {
  // 5 rows, a glyph in a gutter column on the selected row (index 2) only, coloured fg 153, and NO
  // inverse anywhere. This is the Claude Code shape (see the README); rule (a) catches it because the
  // gutter glyph's style differs from the first body cell's style.
  const bytes = [
    '  1. Model One'.padEnd(30) + '\x1b[2mmost capable\x1b[0m',
    '  2. Model Two'.padEnd(30) + '\x1b[2mbalanced\x1b[0m',
    `\x1b[38;5;153m❯\x1b[0m 3. Model Three`.padEnd(30) + '\x1b[2mnewest\x1b[0m',
    '  4. Model Four'.padEnd(30) + '\x1b[2mfastest\x1b[0m',
    '  5. Model Five'.padEnd(30) + '\x1b[2mprevious\x1b[0m',
  ].join('\r\n');

  const screen = await promptScreen('prompt-claude', bytes);
  const prompt = detectScreenPrompt(screen.lines, screen.cols, screen.cursor);
  assert.ok(prompt, 'the block must be found');
  assert.equal(prompt.rows.length, 5);
  assert.equal(prompt.selectedRow, 2);
  assert.deepEqual(prompt.block, { top: 0, bottom: 4 });
  assert.deepEqual(prompt.rows.map((r) => r.selected), [false, false, true, false, false]);
});

test('a plain paragraph of equal-indent rows yields null, and two differing rows yields null', async () => {
  const para = [
    'Every good boy deserves fudge tonight',
    'Nothing here differs from its siblings at all',
    'Equal indent rows with no marker anywhere',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-para', para)).lines), null,
    'no row differs, so there is no option block');

  const twoDiff = [
    'Every good boy deserves fudge tonight',
    '\x1b[1mNothing here is bold and differs\x1b[0m',
    'Equal indent rows with no marker anywhere',
    '\x1b[3mSomething here is italic and differs\x1b[0m',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-two-diff', twoDiff)).lines), null,
    'two differing rows is ambiguous, so there is no option block');
});

test('a two-row run never qualifies, whatever the gutter', async () => {
  // A run of EXACTLY 2 rows is never a menu. With two rows each style is unique by
  // construction, so a whole-row style difference carries no information; the only remaining signal --
  // a lone gutter marker on one row -- is structurally IDENTICAL to a wrapped composer echo (`❯ <prompt>`
  // plus its continuation line), which real Claude Code draws on every ready screen. A false positive
  // there would turn a tap meant for the phone's own key bar into a click on a real menu row, so the safe
  // direction is a false negative: a two-option prompt is already served by the key bar and by the
  // numbered-choice card (lib/terminal-choice.js).

  // A lone gutter marker on the FIRST row (also coloured), plain row 2: null.
  const gutterFirst = [
    `\x1b[38;5;153m${SEL_GLYPH}\x1b[0m 1. Yes`,
    '  2. No',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-2row-first', gutterFirst)).lines), null,
    'a two-row run with a gutter on one row is not a block');

  // The mirror image: the gutter marker on the SECOND row only, with no colour anywhere: null too.
  const gutterSecond = [
    '  1. Yes',
    `${SEL_GLYPH} 2. No`,
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-2row-second', gutterSecond)).lines), null,
    'a two-row run is never a block, whichever row carries the gutter');

  // Two rows that differ only in style, neither with a gutter: no information, so null.
  const styleOnly = [
    '  1. Yes',
    '\x1b[1m  2. No\x1b[0m',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-2row-style', styleOnly)).lines), null,
    'two rows differing only in style is not a menu');

  // Both rows carry a gutter marker: not exactly one, so null.
  const bothGutter = [
    `${SEL_GLYPH} 1. Yes`,
    `${SEL_GLYPH} 2. No`,
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-2row-both', bothGutter)).lines), null,
    'two gutter rows is ambiguous, so there is no option block');
});

test('two qualifying blocks on one screen is ambiguous and returns null', async () => {
  // Ambiguity is null. The cursor no longer disambiguates — a screen with two
  // candidate menus is not a menu, because a false positive is the dangerous direction.
  const bytes = [
    '  alpha',
    '  beta',
    '\x1b[7m  gamma\x1b[0m',
    '',
    '  delta',
    '  epsilon',
    '\x1b[7m  zeta\x1b[0m',
  ].join('\r\n');
  const screen = await promptScreen('prompt-ambiguous', bytes, { cols: 40, rows: 8 });
  assert.equal(detectScreenPrompt(screen.lines, 40, screen.cursor), null,
    'two qualifying blocks is ambiguous, whichever row the cursor is on');
});

// ── the detector must not fire on a real ready screen ─────────────
test('a coloured rule / composer / rule run is not a menu', async () => {
  // The exact shape: two full-width rules coloured fg 244 with the ready composer between them
  // (real Claude Code draws its rules fg 244 — evidence in the README). The rules and the lone `❯` are
  // all separators, so rule 2 breaks the run and there is no block.
  const rule = '\x1b[38;5;244m' + '─'.repeat(30) + '\x1b[0m';
  const bytes = [rule, '\x1b[0m❯ ', rule].join('\r\n');
  const screen = await promptScreen('prompt-f1-rules', bytes, { cols: 30, rows: 6 });
  assert.equal(detectScreenPrompt(screen.lines, screen.cols, screen.cursor), null,
    'a rule/composer/rule run is broken by the separator rows');
});

test('the measured Claude Code /model geometry yields the block and the right row', async () => {
  // evidence in the README: the selected row is `fg153 ❯` in the gutter column, then `fg246 "2. "`,
  // then `fg114` text; the sibling rows have their `fg246 "3. "` at the same column with the gutter
  // column blank. Detection is by the gutter marker (rule a), not by any glyph identity.
  const bytes = [
    '    \x1b[38;5;246m1. \x1b[38;5;114mHaiku 4.5\x1b[0m',
    '  \x1b[38;5;153m❯\x1b[0m \x1b[38;5;246m2. \x1b[38;5;114mOpus 4.1 ✔\x1b[0m',
    '    \x1b[38;5;246m3. \x1b[38;5;114mSonnet 4.5\x1b[0m',
    '    \x1b[38;5;246m4. \x1b[38;5;114mHaiku 4\x1b[0m',
  ].join('\r\n');
  const screen = await promptScreen('prompt-claude-geom', bytes);
  const prompt = detectScreenPrompt(screen.lines, screen.cols, screen.cursor);
  assert.ok(prompt, 'the /model list is an option block');
  assert.deepEqual(prompt.rows.map((r) => r.row), [0, 1, 2, 3]);
  assert.equal(prompt.selectedRow, 1, 'the gutter-marked row is the selected one');
  assert.deepEqual(prompt.rows.map((r) => r.selected), [false, true, false, false]);
});

test('a Codex full-row inverse+bold selection with dim descriptions yields the block', async () => {
  const plain = (n, name, note) => `  ${n}. ${name}`.padEnd(30) + `\x1b[2m${note}\x1b[0m`;
  const bytes = [
    plain(1, 'Model One', 'fast'),
    plain(2, 'Model Two', 'balanced'),
    `\x1b[7m\x1b[1m› 3. Model Three (current)\x1b[0m`,
    plain(4, 'Model Four', 'newest'),
  ].join('\r\n');
  const screen = await promptScreen('prompt-codex-geom', bytes);
  const prompt = detectScreenPrompt(screen.lines, screen.cols, screen.cursor);
  assert.ok(prompt, 'the inverse+bold row is a whole-row difference (rule b), and it also has a gutter');
  assert.equal(prompt.selectedRow, 2);
  assert.deepEqual(prompt.rows.map((r) => r.selected), [false, false, true, false]);
});

test('negatives: partial differences, rules, and gated ready screens are all null', async () => {
  // A key/value panel with ONE coloured value: the styled row mixes styles, so it is only a partial
  // difference and does not qualify; the siblings share the default signature.
  const panel = [
    'Version:   \x1b[38;5;153m2.1.999\x1b[0m',
    'Model:     Opus',
    'Account:   someone@example.invalid',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-neg-panel', panel)).lines), null,
    'a coloured value after a plain label is not a selection');

  // One bold WORD inside an otherwise plain row.
  const boldWord = [
    'one \x1b[1mtwo\x1b[0m three four',
    'alpha beta gamma delta',
    'delta epsilon zeta eta',
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-neg-boldword', boldWord)).lines), null,
    'one bold word inside a row is not a selection');

  // A rule / text / rule run: the rules break the run and only a lone row is left.
  const ruled = [
    '─'.repeat(24),
    '  some transcript line',
    '─'.repeat(24),
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-neg-ruled', ruled)).lines), null,
    'a rule above and below a lone row is not a menu');

  // Three equal-indent rows with one fully bold row: the detector alone WOULD call it a block, but the
  // composer gate (rule 1) suppresses it while the provider's ready composer is drawn.
  const lines = [[['  plain one', 0, null, null]], [['  plain two', 0, null, null]], [['  bold row', 1, null, null]]];
  const drawn = { detectComposerDrawn: () => true };
  assert.ok(detectScreenPrompt(lines, 80), 'the detector alone sees a whole-row style difference');
  assert.equal(buildScreenWire(snapshotOf(lines), { detector: drawn, agentRequiresReadyPrompt: true }).prompt, null,
    'but the wire suppresses it while the ready composer is on screen');
});


test('buildScreenWire carries the detected prompt, null when the screen draws none', () => {
  const plain = buildScreenWire(snapshotOf([[['hi', 0, null, null]]]));
  assert.equal(plain.prompt, null);

  const menu = buildScreenWire(snapshotOf([
    [['  one', 0, null, null]],
    [['  two', 0, null, null]],
    [['  three', 16, null, null]],
  ]));
  assert.equal(menu.prompt.selectedRow, 2);
  assert.deepEqual(menu.prompt.block, { top: 0, bottom: 2 });
  assert.deepEqual(menu.prompt.rows.map((r) => r.selected), [false, false, true]);
});

// ── the option-block detector against the fixture's captured screens (see the README) ─────────────────────────────────────
function promptOf(screen) {
  return detectScreenPrompt(screen.lines, screen.cols, screen.cursor);
}

test('the fixture /model (inverse) and /login (glyph) screens yield blocks; the panel does not', async () => {
  const model = promptOf(await replayState('model'));
  assert.ok(model, 'the /model list is an option block');
  assert.deepEqual(model.rows.map((r) => r.row), [18, 19, 20, 21]);
  assert.equal(model.selectedRow, 19, 'the inverse row is the selected one');
  assert.deepEqual(model.rows.map((r) => r.selected), [false, true, false, false]);

  const login = promptOf(await replayState('login-menu'));
  assert.ok(login, 'the /login method menu is an option block');
  assert.deepEqual(login.rows.map((r) => r.row), [21, 22, 23]);
  assert.equal(login.selectedRow, 21, 'the row carrying the gutter glyph is the selected one');
  assert.deepEqual(login.rows.map((r) => r.selected), [true, false, false]);

  assert.equal(promptOf(await replayState('status')), null, 'a boxed panel has no single differing row');
  assert.equal(promptOf(await replayState('ready')), null, 'the ready composer has no single differing row');
});

test('the fixture screens report no mouse tracking (the phone must not click on them)', async () => {
  for (const state of Object.keys(SCREENS.states)) {
    const screen = await replayState(state);
    assert.deepEqual(screen.modes.mouse, { tracking: 'none', encoding: 'x10' },
      `${state}: the fixture never enables terminal mouse reporting`);
  }
});

// ── the fixture ready screen and the real captures ───────────────
test('the fixture ready rules are coloured fg 244, so its ready test is meaningful', async () => {
  const screen = await replayState('ready');
  const ruleRuns = [];
  for (const runs of screen.lines) {
    for (const run of runs) if (run[0].includes('─')) ruleRuns.push(run);
  }
  assert.ok(ruleRuns.length >= 2, 'the composer has a rule above and below it');
  for (const run of ruleRuns) {
    assert.equal(run[2], 244, 'the fixture rules carry the same fg 244 the real capture draws');
  }
  assert.equal(promptOf(screen), null, 'and the coloured rule/composer/rule run is still not a menu');
});

test('a gutter marker drawn in the same style as its row text is not a selection', async () => {
  // Rule (a) refinement: a marker cell that shares the style of the FIRST BODY CELL of its own row is a
  // prompt/bullet glyph, not a selection gutter, so it does not make the row the selected one. This is
  // the shape the later rule was added for (and the shape `basic#9` turned out NOT to have).
  const sameStyle = [
    '  1. Yes',
    '  2. No',
    '❯ 3. Maybe',                       // gutter glyph `❯` in the SAME (default) style as the text
  ].join('\r\n');
  assert.equal(detectScreenPrompt((await promptScreen('prompt-gutter-flat', sameStyle)).lines), null,
    'a gutter drawn like its text does not qualify (rule a)');

  // Contrast: the SAME three rows with the gutter glyph coloured distinctly (fg 153) DO qualify -- only
  // the gutter cell's style differs, the characters are identical.
  const coloured = [
    '  1. Yes',
    '  2. No',
    '\x1b[38;5;153m❯\x1b[0m 3. Maybe',
  ].join('\r\n');
  const prompt = detectScreenPrompt((await promptScreen('prompt-gutter-fg153', coloured)).lines);
  assert.ok(prompt, 'a distinctly coloured gutter glyph does qualify');
  assert.equal(prompt.selectedRow, 2);
  assert.deepEqual(prompt.rows.map((r) => r.selected), [false, false, true]);
});

test('the fixture /login gutter glyph is coloured fg 153, so rule (a) still detects it', async () => {
  const screen = await replayState('login-menu');
  const gutterRuns = [];
  for (const runs of screen.lines) {
    for (const run of runs) if (run[0].includes('❯')) gutterRuns.push(run);
  }
  assert.equal(gutterRuns.length, 1, 'the selected /login row carries exactly one gutter glyph');
  assert.equal(gutterRuns[0][2], 153, 'the /login gutter glyph is drawn fg 153, as real Claude does');
  const login = promptOf(screen);
  assert.ok(login, 'the /login menu is still an option block');
  assert.equal(login.selectedRow, 21, 'and the gutter row is still the selected one');
});

