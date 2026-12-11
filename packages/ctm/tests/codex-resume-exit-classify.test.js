'use strict';
// Codex resume-exit classification.
//
// The classifier is the ONLY place that decides whether a Codex exit-before-ready is a
// config-load failure (no restart can heal it) or something else (today's restart budget applies).
// It is pinned narrow on purpose: one Codex phrase, nothing wider.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CODEX_PROVIDER_MISSING_RE,
  classifyCodexResumeExit,
} = require('../lib/session-create/codex-resume-exit-classify');

test('the real Codex config-load failure line classifies to codex_provider_missing + provider', () => {
  const output = 'thread/resume failed: failed to load configuration: Model provider `ctm-lead` not found (code -32600)';
  const classified = classifyCodexResumeExit(output);
  assert.ok(classified, 'the phrase must classify');
  assert.equal(classified.code, 'codex_provider_missing');
  assert.equal(classified.provider, 'ctm-lead');
  // `detail` is the whole matched line — the provider id alone would drop the surrounding
  // "thread/resume failed: ..." context that tells the reader what was being attempted.
  assert.equal(classified.line, output);
});

test('the phrase is found anywhere in a multi-line attempt buffer, and detail is its own line', () => {
  const output = [
    'Reading prompt from stdin...',
    'codex resume 01234567-0000-7000-8000-000000000000',
    'thread/resume failed: failed to load configuration: Model provider `ctm-worker` not found (code -32600)',
    'exiting with code 1',
  ].join('\n');
  const classified = classifyCodexResumeExit(output);
  assert.ok(classified, 'the phrase must classify wherever it lands in the buffer');
  assert.equal(classified.code, 'codex_provider_missing');
  assert.equal(classified.provider, 'ctm-worker');
  assert.equal(
    classified.line,
    'thread/resume failed: failed to load configuration: Model provider `ctm-worker` not found (code -32600)',
    'detail is the matched LINE, not the whole buffer',
  );
});

test('a route-id provider (the fork-session shape) classifies the same way', () => {
  const classified = classifyCodexResumeExit(
    'thread/resume failed: failed to load configuration: Model provider `vendor-relay-x` not found (code -32600)',
  );
  assert.equal(classified.provider, 'vendor-relay-x');
  assert.equal(classified.code, 'codex_provider_missing');
});

test('unrelated Codex startup output does not classify', () => {
  const unrelated = [
    '',
    'spawn codex ENOENT',
    'Model provider not found',
    'Model provider `ctm-lead` is ready',
    'failed to load configuration: unknown field `model_provider`, expected one of `model`',
    'Error: thread/resume failed: rollout not found (code -32600)',
    'Stream error: request timed out',
  ];
  for (const output of unrelated) {
    assert.equal(classifyCodexResumeExit(output), null, `must stay null for: ${JSON.stringify(output)}`);
  }
});

test('a phrase without a usable provider id (missing backticks / empty / whitespace) is null', () => {
  assert.equal(
    classifyCodexResumeExit('failed to load configuration: Model provider ctm-lead not found (code -32600)'),
    null,
    'no backticks around the id -> null (never block a thread we cannot name)',
  );
  assert.equal(
    classifyCodexResumeExit('failed to load configuration: Model provider `` not found (code -32600)'),
    null,
    'empty provider id -> null',
  );
  assert.equal(
    classifyCodexResumeExit('failed to load configuration: Model provider `   ` not found (code -32600)'),
    null,
    'whitespace-only provider id -> null',
  );
  const trailing = classifyCodexResumeExit('Model provider `ctm-lead` not found (code -32600)');
  assert.equal(trailing.provider, 'ctm-lead', 'the id is the run between the FIRST pair of backticks');
});

test('non-string / empty input degrades to null instead of throwing', () => {
  for (const value of ['', null, undefined, 0, {}, [], Buffer.from('Model provider `ctm-lead` not found')]) {
    assert.equal(classifyCodexResumeExit(value), null, `must be null for ${String(value && value.constructor && value.constructor.name)}`);
  }
});

test('the exported regex is the pinned Codex phrase (drift fails here)', () => {
  assert.ok(CODEX_PROVIDER_MISSING_RE instanceof RegExp);
  assert.equal(CODEX_PROVIDER_MISSING_RE.source, 'Model provider `([^`]+)` not found');
  assert.equal(CODEX_PROVIDER_MISSING_RE.global, false, 'no /g: lastIndex must never leak between calls');
  const first = CODEX_PROVIDER_MISSING_RE.exec('Model provider `a` not found');
  const second = CODEX_PROVIDER_MISSING_RE.exec('Model provider `a` not found');
  assert.deepEqual(first && first[1], 'a');
  assert.deepEqual(second && second[1], 'a');
});

// =============================================================================================
// Codex in-session self-update.
//
// Codex's in-TUI updater exits 0 without re-exec after printing
// "🎉 Update ran successfully! Please restart Codex." (upstream codex-rs/cli/src/main.rs:870).
// CTM resumes that exit ONCE, but only when BOTH facts hold: the binary identity
// `(realpath, mtimeMs, size)` changed since spawn AND the vendor line is in the process-lifetime
// tail. Either fact alone stays exited — an external `npm i -g` plus a user `/quit` changes the
// identity, and echoed text satisfies the line test on its own.
// =============================================================================================

const {
  CODEX_UPDATE_SUCCESS_RE,
  RESUME_AFTER_UPDATE_ENV,
  classifyCodexUpdateExit,
  noteCodexSpawn,
  noteCodexOutput,
  detectCodexUpdateExit,
  reportCodexUpdateExit,
} = require('../lib/session-create/codex-update-exit');

test('the upstream success line classifies through the 🎉 prefix and ANSI color', () => {
  const decorated = '\x1b]0;codex\x07\x1b[1m\x1b[32m🎉 \x1b[0m\x1b[1mUpdate ran successfully! '
    + 'Please restart Codex.\x1b[0m';
  const classified = classifyCodexUpdateExit(decorated);
  assert.ok(classified, 'the vendor line must classify through its ANSI/OSC decoration');
  assert.equal(classified.code, 'codex_self_updated');
  assert.equal(
    classified.line,
    '🎉 Update ran successfully! Please restart Codex.',
    'line is the matched line with its decoration stripped',
  );
  assert.ok(CODEX_UPDATE_SUCCESS_RE instanceof RegExp);
  assert.equal(CODEX_UPDATE_SUCCESS_RE.global, false, 'no /g: lastIndex must never leak between calls');
});

test('the updater preamble alone, the empty string and non-strings are null', () => {
  assert.equal(
    classifyCodexUpdateExit('Updating Codex via `npm install -g @openai/codex`...'),
    null,
    'the preamble is not the success line',
  );
  assert.equal(classifyCodexUpdateExit(''), null, 'empty string -> null');
  assert.equal(classifyCodexUpdateExit(null), null, 'null -> null');
  assert.equal(classifyCodexUpdateExit(42), null, 'a number -> null');
  assert.equal(classifyCodexUpdateExit(undefined), null, 'undefined -> null');
});

test('the line is found anywhere in a multi-line tail, and `line` is its own line', () => {
  const tail = [
    'Updating Codex via `npm install -g @openai/codex`...',
    'changed 3 packages in 4s',
    '🎉 Update ran successfully! Please restart Codex.',
    '',
  ].join('\n');
  const classified = classifyCodexUpdateExit(tail);
  assert.equal(classified.line, '🎉 Update ran successfully! Please restart Codex.');
});

// A real, executable temp binary named `codex`, so codexBinaryIdentity stats a genuine file.
let tmpRoot;

function writeCodexBinary(body) {
  const file = path.join(tmpRoot, 'codex');
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// A session whose cmd is that temp file, with the spawn identity recorded the way noteCodexSpawn
// records it in production. Awaiting the spawn promise pins the identity to the CURRENT file
// contents, so a later rewrite is a real identity change.
async function spawnSession(body) {
  const session = { cmd: writeCodexBinary(body) };
  noteCodexSpawn(session);
  await session._codexSpawnIdentity;
  return session;
}

before(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-update-exit-')); });
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

test('a changed binary identity + the vendor line + exit 0 is an updater exit', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, '\x1b[32m🎉 \x1b[0mUpdate ran successfully! Please restart Codex.\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced by a longer body"\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: null, env: {} });
  assert.equal(verdict.updated, true);
  assert.equal(verdict.reason, 'codex_self_updated');
  assert.match(verdict.line, /Update ran successfully/);
  assert.notEqual(verdict.fromIdentity, verdict.toIdentity, 'the two identities differ');
});

test('the line with an unchanged binary identity stays exited (binary_unchanged)', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: null, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'binary_unchanged');
});

test('a changed binary identity with no success line stays exited (no_success_line)', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, 'Updating Codex via `npm install -g @openai/codex`...\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced"\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: null, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'no_success_line');
});

test('a non-zero exit code is abnormal_exit even with both other facts', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced"\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 1, signal: null, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'abnormal_exit');
});

test('a signal death is abnormal_exit even with exitCode 0', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced"\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: 15, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'abnormal_exit');
});

test('an intentional kill is not an updater exit', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  session._intentionalKill = true;
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced"\n');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: null, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'intentional');
});

test('CTM_CODEX_RESUME_AFTER_UPDATE=0 disables the resume (disabled_by_env)', async () => {
  const session = await spawnSession('#!/bin/sh\necho "codex-cli 0.166.0"\n');
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  writeCodexBinary('#!/bin/sh\necho "codex-cli 0.167.0 — replaced"\n');
  const verdict = await detectCodexUpdateExit(session, {
    exitCode: 0, signal: null, env: { [RESUME_AFTER_UPDATE_ENV]: '0' },
  });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'disabled_by_env');
});

test('a non-Codex cmd is never an updater exit (not_codex)', async () => {
  const session = { cmd: 'claude' };
  noteCodexSpawn(session);
  noteCodexOutput(session, '🎉 Update ran successfully! Please restart Codex.\n');
  assert.equal(session._codexSpawnIdentity, undefined, 'a non-Codex spawn records no identity');
  assert.equal(session._exitTailOutput, undefined, 'a non-Codex spawn opens no tail');
  const verdict = await detectCodexUpdateExit(session, { exitCode: 0, signal: null, env: {} });
  assert.equal(verdict.updated, false);
  assert.equal(verdict.reason, 'not_codex');
});

test('the process-lifetime tail keeps only the last 4096 chars', async () => {
  const session = { cmd: path.join(tmpRoot, 'codex') };
  noteCodexSpawn(session);
  await session._codexSpawnIdentity;
  noteCodexOutput(session, 'a'.repeat(10000));
  assert.equal(session._exitTailOutput.length, 4096);
  assert.equal(session._exitTailOutput, 'a'.repeat(4096));
  // …and the tail is what the classifier reads: the success line is gone once it scrolls off.
  assert.equal(classifyCodexUpdateExit(session._exitTailOutput), null);
});

// ReportCodexUpdateExit is the ONE place an updater exit is recorded. It was split out of the
// caller's exit handler (whose own-line budget sits exactly at its ratchet), so it is exercised here
// the diagnostic, the outcome-accurate log line, and the no-op path.
const UPDATED_RESULT = { updated: true, reason: 'codex_self_updated', line: '🎉 Update ran successfully! Please restart Codex.' };

function makeReportingRuntime(version = '0.166.0') {
  const diagnostics = [];
  return {
    diagnostics,
    runtime: {
      id: 'abcdef12-3456-7890-abcd-ef1234567890',
      session: { _codexVersion: version },
      recordSessionDiagnostic: (id, name, data) => { diagnostics.push({ id, name, data }); },
    },
  };
}

function captureConsole(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try { fn(); } finally { console.log = original; }
  return lines;
}

test('reportCodexUpdateExit records the diagnostic and the "resuming" line', () => {
  const { runtime, diagnostics } = makeReportingRuntime();
  const lines = captureConsole(() => reportCodexUpdateExit(runtime, UPDATED_RESULT, true));
  assert.deepEqual(diagnostics, [{
    id: runtime.id,
    name: 'codex-updated-exit',
    data: { fromVersion: '0.166.0', resumed: true, line: UPDATED_RESULT.line },
  }]);
  assert.deepEqual(lines, ['  Codex in abcdef12 updated itself — resuming the same thread']);
});

test('the log line says the exit was NOT resumed when the gate declined', () => {
  const { runtime, diagnostics } = makeReportingRuntime('');
  const lines = captureConsole(() => reportCodexUpdateExit(runtime, UPDATED_RESULT, false));
  assert.deepEqual(diagnostics[0].data, { fromVersion: '', resumed: false, line: UPDATED_RESULT.line });
  assert.deepEqual(lines, ['  Codex in abcdef12 updated itself — not resumed (restart budget, block or policy)']);
});

test('reportCodexUpdateExit is a no-op unless the detector said updated', () => {
  for (const result of [{ updated: false, reason: 'binary_unchanged' }, { updated: false, reason: 'no_success_line' }, null]) {
    const { runtime, diagnostics } = makeReportingRuntime();
    const lines = captureConsole(() => reportCodexUpdateExit(runtime, result, true));
    assert.deepEqual(diagnostics, [], `no diagnostic for ${JSON.stringify(result)}`);
    assert.deepEqual(lines, [], `no log line for ${JSON.stringify(result)}`);
  }
});
