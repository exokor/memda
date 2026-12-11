'use strict';

// Codex resume probe: measure a BARE `codex resume <id>`
// outside CTM entirely, in a real PTY, against production rollout files copied into an
// isolated CODEX_HOME. This never touches ~/.codex — see codex-resume-matrix-run.js for the
// CODEX_HOME setup contract (auth.json copied in, config.toml pins
// check_for_update_on_startup=false and tui.resume_cwd="current" so neither the update
// modal nor the "which directory?" dialog can appear; a bare Enter is never sent).
//
// This extends tests/helpers/pty-control-harness.js (reuses scrubProviderEnvironment and
// commandAvailable) rather than re-implementing PTY plumbing. What it adds on top:
//   - per-chunk arrival timestamps, so the longest INTER-BYTE silent gap can be computed
//     (the harness only tracks lastByteAt, which can't reconstruct a gap histogram)
//   - live xterm-headless rendering + lib/resume-viewport-classifier (the SAME classifier
//     production CTM uses) so "composer is present" is judged by real composer chrome,
//     not a hand-rolled regex that might match the update modal or a spinner frame.
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const stripAnsi = require('strip-ansi');
const { scrubProviderEnvironment, commandAvailable } = require('./pty-control-harness');
const { classifyResumeViewport } = require('../../lib/resume-viewport-classifier');
// Login guard: the real `codex resume` PTY runs under
// the sandbox env, and the login tripwire kills it (and fails the run) if a login screen renders.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { attachToPty } = require('../../lib/login-tripwire');

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

function activeViewport(term) {
  const buffer = term.buffer.active;
  const first = Math.max(0, buffer.baseY);
  const lines = [];
  for (let row = first; row < first + term.rows; row += 1) {
    lines.push(buffer.getLine(row)?.translateToString(true) || '');
  }
  return lines.join('\n');
}

/**
 * Spawn `codex resume <sessionId>` in a real PTY and time it to first byte, to a
 * classifier-confirmed composer, and record the longest silent gap between bytes.
 *
 * @param {object} opts
 * @param {string} opts.sessionId - codex provider_resume_id (UUID) to resume.
 * @param {string} opts.codexHome - scratch CODEX_HOME (must contain auth.json + the rollout
 *   under sessions/YYYY/MM/DD/ + a config.toml with check_for_update_on_startup=false and
 *   tui.resume_cwd="current"). NEVER pass the real ~/.codex here.
 * @param {string} opts.cwd - working directory to launch codex from (must be marked
 *   trusted in the scratch config.toml's [projects."..."] table).
 * @param {number} [opts.cols]
 * @param {number} [opts.rows]
 * @param {number} [opts.hardTimeoutMs] - kill the child and return whatever we have if this
 *   elapses without the process exiting on its own. Size this generously: a cold resume can
 *   take a long time on a memory-heavy tier.
 * @param {number} [opts.postComposerQuietMs] - once the composer is confirmed ready, keep
 *   watching this long for any further bytes (covers "readable but still not truly done").
 * @param {number} [opts.classifyIntervalMs] - minimum spacing between viewport
 *   re-classification passes (classification is O(rows), cheap, but no need to do it on
 *   every single PTY chunk when chunks arrive in a tight burst).
 */
function runCodexResumeProbe({
  sessionId,
  codexHome,
  cwd,
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  hardTimeoutMs = 300000,
  postComposerQuietMs = 3000,
  classifyIntervalMs = 50,
} = {}) {
  const command = 'codex';
  if (!commandAvailable(command)) {
    return Promise.resolve({ skipped: true, reason: 'codex CLI not found on PATH' });
  }
  if (!codexHome) {
    return Promise.reject(new Error('runCodexResumeProbe requires an explicit codexHome (scratch CODEX_HOME) — refusing to default to ~/.codex'));
  }

  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const events = []; // { at, bytes } for every onData chunk, relative to startedAt
    let output = '';
    let firstByteAt = 0;
    let composerAt = 0;
    let composerEvidence = null;
    let lastClassifyAt = -Infinity;
    let anyWaitingPrompt = null; // captures a non-ready dialog if one ever appears, for the safety audit
    let finished = false;
    let postComposerTimer = null;
    let hardTimeoutTimer = null;

    const term = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });

    const child = pty.spawn(command, ['resume', sessionId], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: buildSandboxCliEnv({
        baseEnv: {
          ...scrubProviderEnvironment(process.env),
          CODEX_HOME: codexHome,
          HOME: process.env.HOME,
          TERM: 'xterm-256color',
        },
      }),
    });
    // A login screen here means the probe would otherwise measure a login flow, not a resume:
    // kill the PTY and resolve the run as a FAILURE (the result carries loginBlocked: <tripwire id>).
    attachToPty(child, { onTrip: (record) => finish({ loginBlocked: record.id }) });

    function finish(extra = {}) {
      if (finished) return;
      finished = true;
      if (postComposerTimer) clearTimeout(postComposerTimer);
      if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
      let alive = true;
      try { child.kill(); } catch { alive = false; }
      term.dispose();

      // Full gap list (not just the max) so a second, distinct stall — e.g. an MCP handshake
      // separate from the rollout-parse stall — can be localized rather than only detecting
      // "one big gap".
      const gaps = [];
      for (let i = 1; i < events.length; i += 1) {
        gaps.push({ gapMs: events[i].at - events[i - 1].at, startedAtMs: events[i - 1].at, endedAtMs: events[i].at });
      }
      const topGaps = gaps.slice().sort((a, b) => b.gapMs - a.gapMs).slice(0, 5);
      const longestSilentGapMs = topGaps[0]?.gapMs ?? -1;
      const longestGapAtMs = topGaps[0]?.startedAtMs ?? -1;

      // A tripped login screen is never a passing measurement: extra.loginBlocked (the tripwire id)
      // means codex was driven into a login picker, so no timing in this result describes a resume.
      resolve({
        skipped: false,
        sessionId,
        firstByteMs: firstByteAt || -1,
        composerMs: composerAt || -1,
        composerEvidence,
        longestSilentGapMs,
        longestGapStartedAtMs: longestGapAtMs,
        topGaps,
        totalBytes: Buffer.byteLength(output),
        eventCount: events.length,
        aliveAtEnd: alive,
        anyWaitingPrompt,
        tailPlainText: stripAnsi(output).slice(-4000),
        ...extra,
      });
    }

    hardTimeoutTimer = setTimeout(() => finish({ timedOut: true }), hardTimeoutMs);

    child.onData((chunk) => {
      const at = performance.now() - startedAt;
      if (!firstByteAt) firstByteAt = at;
      output += chunk;
      events.push({ at, bytes: Buffer.byteLength(chunk) });
      term.write(chunk);

      if (!composerAt && at - lastClassifyAt >= classifyIntervalMs) {
        lastClassifyAt = at;
        const viewportText = activeViewport(term);
        const result = classifyResumeViewport({ providerId: 'codex', viewportText });
        if (result.kind === 'waiting' && !anyWaitingPrompt) {
          anyWaitingPrompt = { at, reason: result.reason, sample: result.evidence?.sample?.slice(-500) || '' };
        }
        if (result.kind === 'ready') {
          composerAt = at;
          composerEvidence = {
            reason: result.reason,
            sample: result.evidence?.sample?.slice(-1500) || '',
          };
          postComposerTimer = setTimeout(() => finish(), postComposerQuietMs);
        }
      }
    });

    child.onExit(({ exitCode, signal }) => {
      finish({ exitCode, signal, exitedOnOwn: true });
    });
  });
}

module.exports = { runCodexResumeProbe, activeViewport };
