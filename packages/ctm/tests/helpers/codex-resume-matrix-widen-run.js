'use strict';

// Widen driver: extends the original 3-tier matrix (codex-resume-matrix-run.js) to a wider
// fixture matrix of codex sessions. It widens the original
// 2-session split.
//
//   CODEX_RESUME_SCRATCH=<scratch> node tests/helpers/codex-resume-matrix-widen-run.js > widen-results.json
//
// Same safety contract as codex-resume-matrix-run.js: codexHome is a scratch dir populated by
// copying rollouts OUT of ~/.codex (never written to), auth.json copied in, config.toml pins
// check_for_update_on_startup=false + tui.resume_cwd="current" + trusted project so no dialog
// needs a keystroke this script never sends.
const path = require('node:path');
const fs = require('node:fs');
const { runCodexResumeProbe } = require('./codex-resume-probe');

const SCRATCH = process.env.CODEX_RESUME_SCRATCH;
if (!SCRATCH) {
  console.error('CODEX_RESUME_SCRATCH must be set to a writable scratch directory.');
  process.exit(2);
}
const CODEX_HOME = process.env.CODEX_HOME || path.join(SCRATCH, 'codex-home');
const CWD = path.join(SCRATCH, 'cwd');
const REPEATS = process.env.CODEX_RESUME_REPEATS ? Number(process.env.CODEX_RESUME_REPEATS) : 2;
const ONLY = process.env.CODEX_RESUME_ONLY ? process.env.CODEX_RESUME_ONLY.split(',') : null;

// ctmLogId -> { sessionId (provider_resume_id), rolloutRel } (synthetic fixture ids).
const MATRIX = [
  { ctmLogId: 'c0de0031', sessionId: '5e550000-5e55-7000-8000-00000000a001', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-01-5e550000-5e55-7000-8000-00000000a001.jsonl', hardTimeoutMs: 180000 },
  { ctmLogId: 'c0de0032', sessionId: '5e550000-5e55-7000-8000-00000000a002', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-02-5e550000-5e55-7000-8000-00000000a002.jsonl', hardTimeoutMs: 300000 },
  { ctmLogId: 'c0de0033', sessionId: '5e550000-5e55-7000-8000-00000000a003', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-03-5e550000-5e55-7000-8000-00000000a003.jsonl', hardTimeoutMs: 180000 },
  { ctmLogId: 'c0de0034', sessionId: '5e550000-5e55-7000-8000-00000000a004', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-04-5e550000-5e55-7000-8000-00000000a004.jsonl', hardTimeoutMs: 240000 },
  { ctmLogId: 'c0de0035', sessionId: '5e550000-5e55-7000-8000-00000000a005', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-05-5e550000-5e55-7000-8000-00000000a005.jsonl', hardTimeoutMs: 300000 },
  { ctmLogId: 'c0de0036', sessionId: '5e550000-5e55-7000-8000-00000000a006', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-06-5e550000-5e55-7000-8000-00000000a006.jsonl', hardTimeoutMs: 420000 },
  { ctmLogId: 'c0de0037', sessionId: '5e550000-5e55-7000-8000-00000000a007', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-07-5e550000-5e55-7000-8000-00000000a007.jsonl', hardTimeoutMs: 420000 },
  { ctmLogId: 'c0de0038', sessionId: '5e550000-5e55-7000-8000-00000000a008', rolloutRel: 'sessions/2026/01/01/rollout-2026-01-01T00-00-08-5e550000-5e55-7000-8000-00000000a008.jsonl', hardTimeoutMs: 420000 },
];

// See codex-resume-matrix-run.js for why streaming reads are required past ~2GB.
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
    if (lastByte !== 0x0a) lineCount += 1;
  } finally {
    fs.closeSync(fd);
  }
  return { sizeBytes: size, lineCount, firstLineType: historyMode };
}

async function main() {
  const results = [];
  const matrix = ONLY ? MATRIX.filter((e) => ONLY.includes(e.ctmLogId)) : MATRIX;
  for (const entry of matrix) {
    const rolloutAbs = path.join(CODEX_HOME, entry.rolloutRel);
    const stats = fileStats(rolloutAbs);
    for (let run = 1; run <= REPEATS; run += 1) {
      process.stderr.write(`[codex-resume-widen] ${entry.ctmLogId} run ${run}/${REPEATS} (${entry.sessionId}) sizeMB=${(stats.sizeBytes / 1048576).toFixed(1)} lines=${stats.lineCount}...\n`);
      const t0 = Date.now();
      // eslint-disable-next-line no-await-in-loop
      const result = await runCodexResumeProbe({
        sessionId: entry.sessionId,
        codexHome: CODEX_HOME,
        cwd: CWD,
        hardTimeoutMs: entry.hardTimeoutMs,
      });
      const wallMs = Date.now() - t0;
      const row = {
        ctmLogId: entry.ctmLogId,
        sessionId: entry.sessionId,
        run,
        sizeMB: Math.round((stats.sizeBytes / 1048576) * 10) / 10,
        lineCount: stats.lineCount,
        firstLineType: stats.firstLineType,
        firstByteMs: Math.round(result.firstByteMs),
        composerMs: result.composerMs > 0 ? Math.round(result.composerMs) : result.composerMs,
        longestSilentGapMs: Math.round(result.longestSilentGapMs),
        wallMs,
        totalBytes: result.totalBytes,
        aliveAtEnd: result.aliveAtEnd,
        exitCode: result.exitCode ?? null,
        timedOut: result.timedOut ?? false,
        anyWaitingPrompt: result.anyWaitingPrompt,
        composerEvidenceReason: result.composerEvidence?.reason || null,
        tailSample: result.tailPlainText.slice(-600),
      };
      process.stderr.write(`[codex-resume-widen]   -> firstByteMs=${row.firstByteMs} composerMs=${row.composerMs} longestSilentGapMs=${row.longestSilentGapMs} wallMs=${row.wallMs} bytes=${row.totalBytes}\n`);
      results.push(row);
      fs.writeFileSync(path.join(SCRATCH, 'widen-results-partial.json'), JSON.stringify(results, null, 2));
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error('[codex-resume-widen] FATAL', err);
  process.exit(1);
});
