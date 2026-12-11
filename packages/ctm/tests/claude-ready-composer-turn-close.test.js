'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const claude = require('../workers/state-detectors/claude-code');

// The idle-notify split moved checkIdleNotify (the `finished`-branch owner) and its four private helpers
// VERBATIM out of server.js into lib/idle-notify.js, where they read server.js bindings as
// `_deps.<name>`; append the module with that seam prefix stripped (the same convention as the
// other split modules) so the slices below still resolve against the moved bodies.
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');

const COMPACT_FINISHED_FRAME = [
  '/compact',
  '  ⎿  Compacted (ctrl+o to see full summary)',
  '  └ Read docs/example-guide/example-notes.md (40 lines)',
  '',
  '❯ ',
  '▶▶ auto mode on (shift+tab to cycle) · ← for agents',
].join('\n');

// The V2 spinner glyph class must carry the `·` frame — a live turn
// whose spinner line renders as "· Cerebrating… (37s)" — plus the other Claude Code frames that
// were missing from the class. A live turn line above the ready composer is "actively generating".
const V2_SPINNER_GLYPHS = ['·', '*', '✻', '✳', '✢', '✶', '✽', '✺', '✹', '✸', '✷'];
const V2_SPINNER_SUFFIXES = ['(37s)', '(12s · ↓ 1.2k tokens)', '(12s · esc to interrupt)', '(12s · thinking)'];

// The ready-composer screen shape: an assistant line, the live/passive status line directly above
// the composer, then the same composer row + idle footer the existing tests in this file use.
function composerFrame(statusLine) {
  return [
    '⏺ Running the gate now.',
    statusLine,
    '❯ ',
    '▶▶ auto mode on (shift+tab to cycle) · ← for agents',
  ].join('\n');
}

test('every V2 spinner glyph + busy suffix above the ready composer reads as actively generating', () => {
  assert.equal(claude.detectReadyComposer(composerFrame('· Cerebrating… (37s)')), false);
  for (const glyph of V2_SPINNER_GLYPHS) {
    for (const suffix of V2_SPINNER_SUFFIXES) {
      const frame = composerFrame(`${glyph} Cerebrating… ${suffix}`);
      assert.equal(
        claude.detectActivelyGenerating(frame), true,
        `detectActivelyGenerating should be true for ${JSON.stringify(`${glyph} Cerebrating… ${suffix}`)}`,
      );
      assert.equal(
        claude.detectTurnFinished(frame), false,
        `detectTurnFinished should be false for ${JSON.stringify(`${glyph} Cerebrating… ${suffix}`)}`,
      );
    }
  }
});

test('passive completion summaries above the ready composer stay turn-finished', () => {
  const passiveLines = [
    '· Worked for 12s',
    '✻ Worked for 6m 5s · done 2:29 PM',
    '⏺ Done. Tests passed (12s).',
  ];
  for (const line of passiveLines) {
    const frame = composerFrame(line);
    assert.equal(claude.detectActivelyGenerating(frame), false, `not generating: ${line}`);
    assert.equal(claude.detectTurnFinished(frame), true, `turn finished: ${line}`);
  }
});

function functionSlice(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  const paramsStart = source.indexOf('(', start);
  let parenDepth = 0;
  let paramsEnd = -1;
  for (let index = paramsStart; index < source.length; index += 1) {
    if (source[index] === '(') parenDepth += 1;
    else if (source[index] === ')' && --parenDepth === 0) {
      paramsEnd = index;
      break;
    }
  }
  assert.ok(paramsEnd >= 0, `unterminated parameter list for ${name}`);
  const open = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`unterminated function ${name}`);
}

test('Claude completed local-command frame satisfies the turn-finished provider contract', () => {
  assert.equal(typeof claude.detectTurnFinished, 'function');
  assert.equal(claude.detectReadyComposer(COMPACT_FINISHED_FRAME), true);
  assert.equal(claude.detectTurnFinished(COMPACT_FINISHED_FRAME), true);
  assert.equal(claude.detectActivelyGenerating(COMPACT_FINISHED_FRAME), false);
});

test('the server provider probe accepts the captured Claude frame as finished', () => {
  const sandbox = {
    getStateDetector: () => claude,
    _providerIdFromCmd: () => 'claude-code',
    recordSessionDiagnostic() {},
  };
  vm.runInNewContext(
    `${functionSlice(serverSource, '_providerTurnFinishedDetection')}\nthis.detect = _providerTurnFinishedDetection;`,
    sandbox,
  );

  assert.equal(sandbox.detect({ id: 'session-1', _providerId: 'claude-code' }, COMPACT_FINISHED_FRAME), true);
});

test('the existing finished decision closes an open turn and broadcasts idle', () => {
  const idleDetections = functionSlice(serverSource, '_idlePromptDetections');
  assert.match(idleDetections, /_providerTurnFinishedDetection\(session,/);
  assert.match(idleDetections, /reason: 'finished'/);

  const finishedBranchStart = serverSource.indexOf("if (reason === 'finished')");
  assert.ok(finishedBranchStart >= 0, 'missing finished decision branch');
  const finishedBranch = serverSource.slice(finishedBranchStart, serverSource.indexOf("if (!st.notified)", finishedBranchStart));
  assert.match(finishedBranch, /_markServerSessionTurnClosed\(session,/);
  assert.match(finishedBranch, /type: 'session\.status'.*working: false/s);
});
