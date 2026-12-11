'use strict';

// The measurement
// half of the per-session mirror byte budget. Runs as its OWN process, one case per spawn,
// and prints a single JSON line on stdout.
//
// Why a separate process rather than three cases in one test process: measured, running the
// cases in sequence contaminates them badly. A 'background' case leaves ~9 MB of frame-
// serialisation garbage that gc() does not return to the OS, and the NEXT case's "live"
// reading inherits it (observed: 1.55 MB standalone vs 10.6 MB when it followed another
// case). A byte budget measured that way would be measuring the previous test.
//
// WHAT IS MEASURED, precisely: `retainedBytes` = (heapUsed + external with the filled mirror
// alive) - (heapUsed + external after the mirror is destroyed), each taken after repeated
// forced gc(). That is the memory the mirror was holding and gives back -- NOT the process
// high-water mark. This is deliberate: the high-water number is dominated by transient
// serialisation garbage (see above) that has nothing to do with mirror sizing, and would make
// the gate measure allocator behaviour instead of the variable under test.
//
// The local callback inspector collector completes six non-nestable collections before
// each reading. No network inspector, heap snapshot, minimum selection or delay is used.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Session } = require('node:inspector');

// Realistic agent output: long, SGR-coloured, and mixed-width. Wide CJK matters -- xterm
// stores a wide glyph plus a zero-width continuation cell, so a pure-ASCII corpus would
// under-exercise the cell accounting the model check below is about to assert on.
const LINE = `${'a'.repeat(70)} \x1b[31mERR\x1b[0m 你好世界 ✳ ok`;

function collectGarbage(session, method = 'HeapProfiler.collectGarbage') {
  return new Promise((resolve, reject) => {
    session.post(method, error => { if (error) reject(error); else resolve(); });
  });
}

function writeCleanupDiagnostic(message) {
  process.stderr.write(message);
}

function reportSecondaryCleanup(error, reporter) {
  let detail;
  try { detail = String(error?.message ?? error); }
  catch { detail = 'unprintable cleanup error'; /* report the fact even if formatting fails */ }
  try { reporter(`mirror-budget-probe secondary cleanup failure: ${detail}\n`); }
  catch { /* expected: a diagnostic reporter failure cannot replace the primary failure */ }
}

function createCollector(session = new Session(), reporter = writeCleanupDiagnostic) {
  try { session.connect(); }
  catch (error) {
    try { session.disconnect(); }
    catch (cleanupError) { reportSecondaryCleanup(cleanupError, reporter); }
    throw error;
  }
  return { session, collect: () => collectGarbage(session), close: () => session.disconnect() };
}

async function withCollector(collector, run, reporter = writeCleanupDiagnostic) {
  let failed = false;
  try { return await run(); }
  catch (error) { failed = true; throw error; }
  finally {
    try { await collector.close(); }
    catch (error) {
      if (!failed) throw error;
      reportSecondaryCleanup(error, reporter);
    }
  }
}

async function settle(collector, readMemory = () => process.memoryUsage()) {
  for (let i = 0; i < 6; i += 1) await collector.collect();
  const { heapUsed, external, arrayBuffers, rss } = readMemory();
  if (![heapUsed, external, arrayBuffers, rss].every(Number.isFinite)) throw new Error('Mirror memory measurement is unavailable');
  return { heapUsed, external, arrayBuffers, rss };
}

function archiveQuiescence(archive) {
  const report = archive.report();
  const state = {
    pendingRows: report.pendingRows, pendingBytes: report.pendingBytes,
    inFlightBytes: report.inFlightBytes, droppedRows: report.droppedRows,
    reservedBytes: report.writerBacklog?.reservedBytes,
    workingBytes: report.archiveBudget?.reservedBytes,
    activeJobs: report.archiveBudget?.activeJobs, queuedJobs: report.archiveBudget?.queuedJobs,
  };
  if (!Object.values(state).every(value => value === 0)) throw new Error('Mirror archive is not fully drained');
  return state;
}

async function drainArchive(service, sessionId) {
  const archive = service._getScrollbackArchive();
  await service.getOrCreate(sessionId).captureHandle.ready;
  await archive.flush(sessionId);
  const cursor = service.getOrCreate(sessionId).captureHandle.getArchiveCursor();
  if (!Number.isSafeInteger(cursor.nextAbsRow) || cursor.nextAbsRow <= 0) throw new Error('Mirror capture readiness is unavailable');
  const persisted = await archive.read(sessionId, { fromRow: cursor.nextAbsRow - 1, count: 1 });
  if (persisted.complete !== true || !Array.isArray(persisted.gaps) || persisted.gaps.length !== 0
    || persisted.rows.length !== 1 || persisted.rows[0].r !== cursor.nextAbsRow - 1) {
    throw new Error('Mirror captured rows did not persist');
  }
  return { ...archiveQuiescence(archive), nextAbsRow: cursor.nextAbsRow,
    rawTrimTotal: cursor.rawTrimTotal, persistedLastRow: persisted.rows[0].r };
}

function observeArchiveErrors(archive) {
  let failed = false;
  let failure;
  function rememberFailure(error) {
    if (failed) return;
    failed = true;
    failure = error;
  }
  for (const method of ['bounds', 'flush']) {
    const original = archive[method];
    archive[method] = async (...args) => {
      try { return await original.apply(archive, args); }
      catch (error) { rememberFailure(error); throw error; }
    };
  }
  const append = archive.append;
  archive.append = (...args) => {
    try { return append.apply(archive, args); }
    catch (error) { rememberFailure(error); throw error; }
  };
  return () => { if (failed) throw failure; };
}

function mirrorObservation(service, sessionId, finalNumber) {
  const entry = service.getOrCreate(sessionId);
  const normal = entry.term.buffer.normal;
  let finalRowParsed = false;
  for (let index = 0; index < normal.length; index += 1) {
    if (normal.getLine(index)?.translateToString(true).startsWith(`${finalNumber} `)) finalRowParsed = true;
  }
  const report = service.getMirrorsReport().find(item => item.sessionId === sessionId);
  if (!report || !finalRowParsed || normal.length !== entry.term.options.scrollback + entry.term.rows) {
    throw new Error('Mirror feed did not completely populate the expected buffer');
  }
  return { scrollbackRows: report.scrollbackRows, bufferLength: report.bufferLength,
    estBytes: report.estBytes, actualVisibility: report.visibility, finalRowParsed };
}

async function main(config = JSON.parse(process.argv[2] || '{}')) {
  const collector = createCollector();
  return withCollector(collector, async () => {
    const svc = require('../../lib/headless-term-service');
    const { createScrollbackArchive } = require('../../lib/scrollback-archive-store');
    const visibility = String(config.visibility || 'visible');
    const lines = Number(config.lines) || 12000;
    const cols = Number(config.cols) || 120;
    const rows = Number(config.rows) || 30;
    const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mirror-budget-'));
    let archive;
    let binding;
    return withCollector({ close: async () => {
      await withCollector({ close: () => fs.rmSync(archiveDir, { recursive: true, force: true }) }, async () => {
        await withCollector({ close: () => archive?.flush() }, async () => binding?.close());
      });
    } }, async () => {
      archive = createScrollbackArchive({ dir: archiveDir, flushMs: 0 });
      const assertArchiveHealthy = observeArchiveErrors(archive);
      svc._setScrollbackArchiveForTests(archive);
      let transportFailures = 0;
      binding = svc.bindHeadlessTerminalService({ postMessage: message => {
        if (message.type === 'write-stall' || message.type === 'worker-error') transportFailures += 1;
      } });
      const initialErrors = binding.getStats().errors.total;
      const assertServiceHealthy = () => {
        assertArchiveHealthy();
        const stats = binding.getStats();
        if (transportFailures || stats.errors.total !== initialErrors || stats.writeStallSessions !== 0) {
          throw new Error('Mirror service reported a feed or persistence error');
        }
      };
      const sessionId = `mirror-budget-${visibility}-${process.pid}`;
      const cpuStart = process.cpuUsage();
      const wallStart = process.hrtime.bigint();
      const before = await settle(collector);
      await svc.handleMessage({ type: 'create', sessionId, cols, rows });
      // The real viewing message preserves the foreground versus no-viewer paths.
      await svc.handleMessage({
        type: 'set-viewing', sessionId,
        viewers: visibility === 'visible' ? [{ clientId: 'probe', socketGeneration: 1 }] : [],
      });
      // Test-helper-only negative: the public setter owns actual retained capacity.
      if (config.retainedRows !== undefined) svc.getOrCreate(sessionId).term.options.scrollback = config.retainedRows;

      const CHUNK = 500;
      for (let i = 0; i < lines; i += CHUNK) {
        const batch = [];
        for (let j = 0; j < CHUNK && i + j < lines; j += 1) batch.push(`${i + j} ${LINE}`);
        await svc.handleMessage({ type: 'feed', sessionId, data: `${batch.join('\r\n')}\r\n` });
      }
      // Match the production capture-ready/store-flush barrier but surface flush failure
      // directly; the production archive-flushed ACK intentionally catches that failure.
      const quiescence = await drainArchive(svc, sessionId);
      assertServiceHealthy();
      const mirror = mirrorObservation(svc, sessionId, lines - 1);
      const live = await settle(collector);
      await svc.handleMessage({ type: 'destroy', sessionId });
      assertServiceHealthy();
      const freedQuiescence = archiveQuiescence(archive);
      const freed = await settle(collector);
      const cpu = process.cpuUsage(cpuStart);
      return {
        visibility, lines, cols, termRows: rows,
        scrollbackRows: mirror.scrollbackRows, bufferLength: mirror.bufferLength, estBytes: mirror.estBytes,
        actualVisibility: mirror.actualVisibility, finalRowParsed: mirror.finalRowParsed,
        liveBytes: live.heapUsed + live.external - before.heapUsed - before.external,
        retainedBytes: live.heapUsed + live.external - freed.heapUsed - freed.external,
        before, live, freed, quiescence, freedQuiescence, freedTerminals: binding.getStats().terminals,
        cpuSeconds: (cpu.user + cpu.system) / 1e6,
        wallSeconds: Number(process.hrtime.bigint() - wallStart) / 1e9,
      };
    });
  });
}

module.exports = { settle, drainArchive, main, createCollector, collectGarbage, withCollector, observeArchiveErrors };

if (require.main === module) main().then(result => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}).catch(error => {
  process.stderr.write(`mirror-budget-probe failed: ${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
