'use strict';

// Driver: runs the ≥3-size × ≥3-repeat resume matrix and prints a JSON results array to stdout.
// This is a one-off measurement script (not a `node --test` suite) — invoke directly:
//
//   CODEX_HOME=<scratch> node tests/helpers/codex-resume-matrix-run.js > results.json
//
// Safety contract (see codex-resume-probe.js header for the mechanism):
//   - codexHome must be a scratch dir, never ~/.codex.
//   - codexHome/config.toml must set check_for_update_on_startup=false and
//     tui.resume_cwd="current", and must mark the launch cwd as a trusted project —
//     otherwise codex blocks on a dialog this script does not answer (it sends no keys
//     at all; if a dialog appears un-neutralised, the run will time out, not misfire an
//     Enter into an "Update now" default).
const path = require('node:path');
const fs = require('node:fs');
const { runCodexResumeProbe } = require('./codex-resume-probe');

// CODEX_RESUME_SCRATCH is required rather than defaulted: an absolute default would be meaningless on any
// other machine or run and would silently write into (or read nothing from) a stale directory.
// Fail loudly instead.
const SCRATCH = process.env.CODEX_RESUME_SCRATCH;
if (!SCRATCH) {
  console.error('CODEX_RESUME_SCRATCH must be set to a writable scratch directory, e.g.\n'
    + '  CODEX_RESUME_SCRATCH=/tmp/codex-resume node tests/helpers/codex-resume-matrix-run.js\n'
    + 'It must contain codex-home/ (an isolated CODEX_HOME with auth.json, a config.toml that\n'
    + 'sets check_for_update_on_startup=false, and the rollout files copied OUT of ~/.codex).');
  process.exit(2);
}
const CODEX_HOME = process.env.CODEX_HOME || path.join(SCRATCH, 'codex-home');
const CWD = path.join(SCRATCH, 'cwd');

// Rollout fixtures, cross-referenced against `[resume] agent=codex` lines in the daemon log. The
// smallest tier is NOT a resumed top-level session: its rollout is a small subagent thread copied
// from the same sessions tree, so it is flagged as such.
const MATRIX = [
  {
    tier: 'small (fallback, not CTM-resumed)',
    ctmLogId: null,
    sessionId: '00000000-0000-4000-8000-000000000001',
    rolloutRel: 'sessions/2030/01/02/rollout-2030-01-02T19-42-18-00000000-0000-4000-8000-000000000001.jsonl',
    repeats: 3,
    hardTimeoutMs: 60000,
  },
  {
    tier: 'medium',
    ctmLogId: 'c0de0002',
    sessionId: '00000000-0000-4000-8000-000000000002',
    rolloutRel: 'sessions/2030/01/03/rollout-2030-01-03T20-23-50-00000000-0000-4000-8000-000000000002.jsonl',
    repeats: 3,
    hardTimeoutMs: 180000,
  },
  {
    tier: 'large',
    ctmLogId: 'c0de0003',
    sessionId: '00000000-0000-4000-8000-000000000003',
    rolloutRel: 'sessions/2030/01/04/rollout-2030-01-04T23-54-04-00000000-0000-4000-8000-000000000003.jsonl',
    repeats: 3,
    hardTimeoutMs: 420000,
  },
];

// A rollout can reach sizes past Node's max string length — readFileSync('utf8')
// throws ERR_STRING_TOO_LONG on the top tier. Read the first line from a small head buffer
// for history_mode, and count newlines by streaming fixed-size chunks so memory stays flat.
function fileStats(rolloutAbs) {
  const size = fs.statSync(rolloutAbs).size;

  const HEAD_BYTES = 1 << 20;
  const fd = fs.openSync(rolloutAbs, 'r');
  let historyMode = 'unknown';
  let lineCount = 0;
  try {
    const head = Buffer.allocUnsafe(Math.min(HEAD_BYTES, size));
    const headRead = fs.readSync(fd, head, 0, head.length, 0);
    const newlineAt = head.indexOf(0x0a);
    const firstLine = head.subarray(0, newlineAt === -1 ? headRead : newlineAt).toString('utf8');
    try {
      const meta = JSON.parse(firstLine);
      // ThreadHistoryMode defaults to Legacy (codex-rs protocol/src/protocol.rs:700-713,
      // :3165), and pre-feature rollouts omit the key entirely — so absent means legacy.
      historyMode = meta?.payload?.history_mode || 'legacy(no-marker)';
    } catch {
      historyMode = 'parse-error';
    }

    const CHUNK = 1 << 22;
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    let lastByte = 0x0a;
    for (;;) {
      const read = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (read <= 0) break;
      for (let i = 0; i < read; i += 1) {
        if (buf[i] === 0x0a) lineCount += 1;
      }
      lastByte = buf[read - 1];
      pos += read;
    }
    // Count a trailing unterminated line, matching `split('\n').filter(Boolean)`.
    if (lastByte !== 0x0a) lineCount += 1;
  } finally {
    fs.closeSync(fd);
  }

  return { sizeBytes: size, lineCount, firstLineType: historyMode };
}

async function main() {
  const results = [];
  for (const entry of MATRIX) {
    const rolloutAbs = path.join(CODEX_HOME, entry.rolloutRel);
    const stats = fileStats(rolloutAbs);
    for (let run = 1; run <= entry.repeats; run += 1) {
      process.stderr.write(`[codex-resume] ${entry.tier} run ${run}/${entry.repeats} (${entry.sessionId})...\n`);
      // eslint-disable-next-line no-await-in-loop
      const result = await runCodexResumeProbe({
        sessionId: entry.sessionId,
        codexHome: CODEX_HOME,
        cwd: CWD,
        hardTimeoutMs: entry.hardTimeoutMs,
      });
      const row = {
        tier: entry.tier,
        ctmLogId: entry.ctmLogId,
        sessionId: entry.sessionId,
        run,
        sizeMB: Math.round((stats.sizeBytes / 1048576) * 10) / 10,
        lineCount: stats.lineCount,
        firstLineType: stats.firstLineType,
        firstByteMs: Math.round(result.firstByteMs),
        composerMs: result.composerMs > 0 ? Math.round(result.composerMs) : result.composerMs,
        longestSilentGapMs: Math.round(result.longestSilentGapMs),
        totalBytes: result.totalBytes,
        aliveAtEnd: result.aliveAtEnd,
        exitCode: result.exitCode ?? null,
        anyWaitingPrompt: result.anyWaitingPrompt,
        composerEvidenceReason: result.composerEvidence?.reason || null,
        tailSample: result.tailPlainText.slice(-600),
      };
      process.stderr.write(`[codex-resume]   -> firstByteMs=${row.firstByteMs} composerMs=${row.composerMs} longestSilentGapMs=${row.longestSilentGapMs} bytes=${row.totalBytes}\n`);
      results.push(row);
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error('[codex-resume] FATAL', err);
  process.exit(1);
});
