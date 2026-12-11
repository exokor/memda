'use strict';

// Gate: CTM must never draw a typed
// character before the terminal's own output contains it, for any agent and page. Three surfaces
// were removed to make that true -- (A) the adaptive echo engine
// (`public/js/state-sync-predictor.js` plus its glue), (B) the Codex/zerolag overlay
// (`_ctmLocalEcho*`, `_ctmCodexNative*PendingEcho*`, the jsdelivr `xterm-zerolag-input` import) and
// (C) the retired predictive echo in `state-sync-client/parts/03-alt-screen.js` plus the
// `local-echo-rollup` diagnostics event.
//
// This is the retirement gate: none of those identifiers may reappear anywhere the browser runs,
// and the diagnostics handler may not re-grow the rollup event. It is a *named-token* scan, not a
// behavioural one -- the behavioural half lives in the render specs (a typed character must come
// from the PTY) -- so it is deliberately strict: the allow-list is empty.
//
// A masked scan, not a raw grep: the tokens below were mentioned in prose comments and in CSS
// selector names while the feature existed, and a raw grep would have counted those. The one
// canonical masker is `../../tools/source-slice.js -> tools/lib/lint-mask.js`, the same tokenizer the lints
// use; offsets are preserved, so an index in the masked text maps to the same index in the source.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { maskStringsAndComments: maskNonCode } = require('./helpers/source-slice');
// The module under test for the local-echo-rollup assertion below (H-5: a scan of production text
// is only a test when the file also exercises the code it read).
const { createClientDiagHandler } = require('../lib/client-diag-handler');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIAG_HANDLER = path.join(ROOT, 'lib', 'client-diag-handler.js');

// Every identifier the three removed surfaces used. Kept as one list so a reader can see the whole
// contract in one place (the case variants are separate on purpose: `localEcho` and `LocalEcho` are
// different spellings of the same retired concept, and a case-insensitive match would also catch
// unrelated words like `LocalEchoes`).
const RETIRED_TOKENS = Object.freeze([
  'localEcho',
  'LocalEcho',
  'zerolag',
  'Zerolag',
  'predictEcho',
  'PendingEcho',
  'StateSyncPredictor',
  'xterm-zerolag-input',
  'ctm:localEchoDisabled',
]);

// Retired by name. Deliberately empty -- see the header: a token that reappears is a
// finding, not an exemption request.
const ALLOWED_PATHS = Object.freeze([]);

const SCANNED_EXTENSIONS = new Set(['.js', '.html', '.css']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && SCANNED_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

// Masked scan: comments and string/template literals are blanked out, so a prose mention is not a
// hit and a real identifier always is.
function scanMasked(file) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const findings = [];
  for (const token of RETIRED_TOKENS) {
    const re = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    let match;
    while ((match = re.exec(masked)) !== null) {
      findings.push({
        file: path.relative(ROOT, file),
        line: lineOf(source, match.index),
        token,
      });
      if (match.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  return findings;
}

test('public/** has no predictive/local-echo identifier (masked scan, empty allow-list)', () => {
  assert.deepEqual([...ALLOWED_PATHS], [], 'this gate carries no allow-list');
  const files = walk(PUBLIC_DIR);
  assert.ok(files.length > 100, `expected to scan the whole public tree, walked ${files.length} files`);

  const findings = files.flatMap(scanMasked).filter((f) => !ALLOWED_PATHS.includes(f.file));
  assert.deepEqual(findings, [], `retired echo identifiers found:\n${JSON.stringify(findings, null, 2)}`);
});

// The masked scan above cannot see an identifier hidden by a masking false-negative (an unbalanced
// quote in HTML text can swallow a whole region). This second, unmasked pass is the backstop: it
// also flags a *mention*, which is what "empty allow-list" means for a retirement gate.
test('public/** has no predictive/local-echo mention at all (raw backstop)', () => {
  const files = walk(PUBLIC_DIR);
  const findings = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const token of RETIRED_TOKENS) {
        if (line.includes(token)) findings.push({ file: path.relative(ROOT, file), line: index + 1, token });
      }
    });
  }
  assert.deepEqual(findings, [], `retired echo mentions found:\n${JSON.stringify(findings, null, 2)}`);
});

test('the predictive-echo module and its specs are gone', () => {
  for (const rel of [
    'public/js/state-sync-predictor.js',
    'tests/state-sync-predictor.test.js',
    'tests/local-echo-zerolag-sync.test.js',
    'tests/rendering/scenarios/local-echo-adaptive.spec.js',
    'tests/rendering/scenarios/codex-local-echo.spec.js',
    'tests/rendering/scenarios/state-sync-predict.spec.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must stay deleted`);
  }
});

test('the client diagnostics handler no longer special-cases a local-echo-rollup event', () => {
  // Behavioural half: drive the real handler under test (H-5 -- a test that only asserts on source
  // text is what the hygiene lint forbids). The change deleted the dedicated `local-echo-rollup`
  // branch (its `sanitizeLocalEchoRollup` and `LOCAL_ECHO_ROLLUP_SKIP_REASONS`); "an old page still
  // sending the event falls into the generic unknown-event path (verify by reading the default
  // branch; add a test)". So the retired event still records -- but only under the GENERIC
  // `client-<event>` name, and with none of the rollup vocabulary the deleted sanitizer emitted.
  assert.equal(typeof createClientDiagHandler, 'function', 'lib/client-diag-handler.js must still export its factory');

  const recorded = [];
  const handle = createClientDiagHandler({
    getSession: () => ({}),
    isSubscribed: () => true,
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
  });
  const ws = { clientId: 'c1', socketGeneration: 1 };
  const rollup = {
    id: 's1',
    event: 'local-echo-rollup',
    details: { shown: 3, cleared: 2, skipped: { 'no-prompt-row': 1 } },
  };
  handle(ws, rollup);
  handle(ws, { ...rollup, id: 'global' });
  assert.deepEqual(recorded.map((row) => row.event), ['client-local-echo-rollup', 'client-local-echo-rollup'],
    'a retired local-echo-rollup event must reach only the generic unknown-event path');
  // The deleted sanitizer's signature fields must not come back through the generic passthrough.
  const ROLLUP_ONLY_FIELDS = [
    'skip', 'predictable', 'drawn', 'confirmed', 'wrong', 'expired', 'withdrawn',
    'ktpClientP50Ms', 'ktpClientP95Ms', 'firstVisibleP50Ms', 'firstVisibleP95Ms',
    'rendererLoaded', 'rendererAttached',
  ];
  for (const row of recorded) {
    for (const field of ROLLUP_ONLY_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(row.details || {}, field), false,
        `the deleted local-echo rollup sanitizer must not reappear (field ${field})`);
    }
  }

  // ...and it is genuinely unrecognised rather than swallowed by the session gate: a live event on
  // the same handler still records, so the assertions above are about the event, not the harness.
  recorded.length = 0;
  handle(ws, { id: 's1', event: 'apply-span', details: { source: 'frame', ms: 4, bytes: 12 } });
  assert.equal(recorded.length, 1, 'the handler still records a live diagnostics event');

  // Source half: the event name and its sanitizer are gone from the module, comments included.
  const source = fs.readFileSync(DIAG_HANDLER, 'utf8');
  assert.equal(source.includes('local-echo-rollup'), false, 'local-echo-rollup returned to lib/client-diag-handler.js');
  const masked = maskNonCode(source);
  assert.equal(masked.includes('LOCAL_ECHO'), false, 'local-echo-rollup support returned to lib/client-diag-handler.js');
});
