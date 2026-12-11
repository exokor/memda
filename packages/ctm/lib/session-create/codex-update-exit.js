'use strict';

// Codex's in-TUI updater runs the package manager and then returns Ok(()) — so the process exits 0
// WITHOUT re-exec after printing "🎉 Update ran successfully! Please restart Codex."
// (upstream codex-rs/cli/src/main.rs:870). CTM's restart gate only restarts on an abnormal exit or a
// failed resume, so that session used to stay dead. This leaf decides the ONE narrow case CTM
// resumes: an "updater exit", where BOTH facts hold —
//   * the binary identity `(realpath, mtimeMs, size)` at exit differs from the one recorded at
//     spawn (an external `npm i -g` followed by a user `/quit` also changes identity, so this
//     alone is not enough), AND
//   * the process-lifetime output tail carries the vendor success line (echoed text would satisfy
//     this one alone, so it is not enough either).
//
// Reason precedence is FIXED here and asserted by tests/codex-resume-exit-classify.test.js:
//   not_codex > disabled_by_env > intentional > abnormal_exit > no_success_line > binary_unchanged
// Anything that survives all six checks is `updated: true`.
//
// Leaf on purpose (lib cycle count is held at 0): it requires ./codex-cli-version-cache,
// ../exit-verdict and ../codex-no-daemon-arg, never anything from server/.

const { codexBinaryIdentity } = require('../codex-cli-version-cache');
// The ONE abnormal-exit verdict (lib/exit-verdict.js) — the same predicate the restart gate itself
// consults, so "exit 0 with no signal" cannot drift between the two sites.
const { isAbnormalExit } = require('../exit-verdict');
const { flagsFor, isCodexCommand } = require('../codex-no-daemon-arg');

// The vendor's own success line, printed by the in-TUI updater immediately before it exits 0.
const CODEX_UPDATE_SUCCESS_RE = /Update ran successfully! Please restart Codex\./;

// Default ON; only an explicit falsy value ('0'/'false'/'no'/'off') disables it, via the shared
// parser (lib/codex-no-daemon-arg.js#flagsFor -> lib/env-flags.js) so CTM_CODEX_RESUME_AFTER_UPDATE
// reads exactly like every other Codex flag.
const RESUME_AFTER_UPDATE_ENV = 'CTM_CODEX_RESUME_AFTER_UPDATE';

// The process-lifetime tail a Codex session keeps for the updater-exit test.
const EXIT_TAIL_MAX_CHARS = 4096;

// CSI (color/cursor) and OSC (title) decoration, stripped before the line test so a TUI that wraps
// its own success line in color still classifies.
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(text) {
  return text.replace(CSI_RE, '').replace(OSC_RE, '');
}

// The basename check, shared with the `--no-daemon` arg step rather than copied: two owners of
// "is this the Codex CLI?" would be one too many.
function isCodexCmd(cmd) {
  return isCodexCommand(cmd);
}

// Pure classifier over an output tail. Returns { code: 'codex_self_updated', line } or null; a
// non-string or empty input is null (absence of evidence is never a match).
function classifyCodexUpdateExit(tail) {
  if (typeof tail !== 'string' || tail === '') return null;
  const clean = stripAnsi(tail);
  const match = CODEX_UPDATE_SUCCESS_RE.exec(clean);
  if (!match) return null;
  const start = clean.lastIndexOf('\n', match.index) + 1;
  const end = clean.indexOf('\n', match.index);
  const line = clean.slice(start, end === -1 ? clean.length : end).replace(/\r$/, '').trim();
  return { code: 'codex_self_updated', line };
}

// Called once, from the create path's per-session runtime setup, before any PTY byte can arrive.
// For a Codex cmd it records the spawn-time binary identity (an opaque (realpath, mtimeMs, size)
// string — cacheKeyFor never rejects) and opens an empty output tail for this process lifetime.
function noteCodexSpawn(session) {
  if (!session || !isCodexCmd(session.cmd)) return;
  session._codexSpawnIdentity = codexBinaryIdentity(session.cmd);
  session._exitTailOutput = '';
}

// Called on every raw PTY chunk. A no-op for a session whose spawn identity was never recorded
// (every non-Codex session), so the tail is bounded to Codex processes only.
function noteCodexOutput(session, text) {
  if (!session || !session._codexSpawnIdentity) return;
  session._exitTailOutput = (String(session._exitTailOutput || '') + String(text == null ? '' : text)).slice(-EXIT_TAIL_MAX_CHARS);
}

// The two-fact updater-exit test. Reasons, in the fixed precedence the module header documents:
// not_codex > disabled_by_env > intentional > abnormal_exit > no_success_line > binary_unchanged.
// `env` is injectable so a test can drive the flag without touching process.env.
async function detectCodexUpdateExit(session, { exitCode = null, signal = null, env = process.env } = {}) {
  if (!session || !isCodexCmd(session.cmd)) return { updated: false, reason: 'not_codex' };
  if (!flagsFor(env).boolFlag(RESUME_AFTER_UPDATE_ENV, true)) return { updated: false, reason: 'disabled_by_env' };
  if (session._intentionalKill) return { updated: false, reason: 'intentional' };
  if (isAbnormalExit({ exitCode, signal })) return { updated: false, reason: 'abnormal_exit' };
  const classified = classifyCodexUpdateExit(session._exitTailOutput);
  if (!classified) return { updated: false, reason: 'no_success_line' };
  // Fact two: the identity recorded at spawn (a stat, no spawn) vs the identity now. A session that
  // never recorded one cannot prove a replacement, so it is "unchanged" rather than an update.
  const fromIdentity = session._codexSpawnIdentity ? await session._codexSpawnIdentity : null;
  const toIdentity = await codexBinaryIdentity(session.cmd);
  if (fromIdentity == null || fromIdentity === toIdentity) return { updated: false, reason: 'binary_unchanged' };
  return { updated: true, reason: classified.code, line: classified.line, fromIdentity, toIdentity };
}

// The ONE diagnostic and the ONE log line an updater exit produces, split out of the caller's
// exit handler (whose own-line budget sits exactly at its ratchet) because it is pure reporting. A
// no-op unless the detector said `updated`, so a caller can call it unconditionally. The log line
// states the outcome, because "resuming the same thread" would otherwise be a lie whenever the
// budget, a resume block or session policy suppressed the restart.
function reportCodexUpdateExit(runtime, result, resumed) {
  if (!runtime || !result || result.updated !== true) return;
  runtime.recordSessionDiagnostic(runtime.id, 'codex-updated-exit', {
    fromVersion: runtime.session?._codexVersion || '', resumed, line: result.line,
  });
  const id8 = String(runtime.id || '').slice(0, 8);
  if (resumed) console.log(`  Codex in ${id8} updated itself — resuming the same thread`);
  else console.log(`  Codex in ${id8} updated itself — not resumed (restart budget, block or policy)`);
}

module.exports = {
  CODEX_UPDATE_SUCCESS_RE,
  RESUME_AFTER_UPDATE_ENV,
  classifyCodexUpdateExit,
  isCodexCmd,
  noteCodexSpawn,
  noteCodexOutput,
  detectCodexUpdateExit,
  reportCodexUpdateExit,
};
