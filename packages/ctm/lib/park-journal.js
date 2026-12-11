'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');
const { appendLifecycleLine } = require('./lifecycle-journal');

const FOLLOWUP_DELAY_MS = 60_000;

function parkJournalPath(env = process.env) {
  // A test that imports this module and forgets to
  // override the path silently writes into the user's REAL ~/.memda/logs journal --
  // CTM_PARK_JOURNAL_PATH is the escape hatch bin/run-test-suite.js sets for every child
  // test process so that failure mode is closed by default, not opt-in per test.
  const override = String(env.CTM_PARK_JOURNAL_PATH || '').trim();
  if (override) return override;
  const home = String(env.HOME || os.homedir());
  return path.join(home, '.memda', 'logs', 'ctm-park-journal.jsonl');
}

function hostMemorySnapshot(snapshot = {}, runtime = {}) {
  const host = snapshot.host || {};
  const signals = snapshot.signals || {};
  const totalBytes = Math.max(0, Number(host.memoryTotalBytes) || 0);
  const usedBytes = Math.max(0, Number(host.memoryUsedBytes) || 0);
  return {
    pressureLevel: String(runtime.pressureLevel || snapshot.pressure || 'normal'),
    swapPct: Number.isFinite(Number(signals.swapPct))
      ? Number(signals.swapPct)
      : (Number(host.swapUsedFrac) || 0),
    freeMB: Math.max(0, totalBytes - usedBytes) / (1024 * 1024),
    liveCount: Math.max(0, Number(runtime.liveCount) || 0),
    liveRssMB: Math.max(0, Number(runtime.liveRssMB) || 0),
  };
}

function appendParkRecord(record, options = {}) {
  const normalized = {
    ...record,
    at: record?.at || new Date().toISOString(),
  };
  // `journalPath` is the canonical override name; `filePath` stays supported since it
  // already ships as the convention every existing caller/test in this file uses.
  return appendLifecycleLine(
    options.journalPath || options.filePath || parkJournalPath(options.env),
    normalized,
    options.fsModule ? { fsModule: options.fsModule } : undefined,
  );
}

function createParkAttemptRecorder(options = {}) {
  let written = false;
  const append = options.append || appendParkRecord;
  return (record) => {
    if (options.enabled === false || written) return false;
    written = true;
    append(record);
    return true;
  };
}

function readLastParkFollowup(options = {}) {
  const fsModule = options.fsModule || fs;
  const filePath = options.filePath || parkJournalPath(options.env);
  const tailBytes = Math.max(1024, Number(options.tailBytes) || 256 * 1024);
  const candidates = [];
  for (const candidatePath of [`${filePath}.1`, filePath]) {
    let fd;
    try {
      fd = fsModule.openSync(candidatePath, 'r');
      const size = Math.max(0, Number(fsModule.fstatSync(fd).size) || 0);
      if (size === 0) continue;
      const readSize = Math.min(size, tailBytes);
      const buffer = Buffer.alloc(readSize);
      fsModule.readSync(fd, buffer, 0, readSize, size - readSize);
      const lines = buffer.toString('utf8').split('\n').filter(Boolean);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const record = JSON.parse(lines[index]);
          if (record?.event === 'park-followup' && !record.error) {
            candidates.push(record);
            break;
          }
        } catch {
          continue;
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') options.onReadError?.(error, candidatePath);
    } finally {
      if (fd != null) {
        try { fsModule.closeSync(fd); } catch (error) { options.onReadError?.(error, candidatePath); }
      }
    }
  }
  return candidates.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))[0] || null;
}

function armParkFollowup(options = {}) {
  const setTimer = options.setTimeoutFn || setTimeout;
  const timer = setTimer(async () => {
    try {
      const snapshot = await options.sampleHost();
      const host = hostMemorySnapshot(snapshot, options.runtime?.() || {});
      const before = options.beforeHost || {};
      const record = {
        event: 'park-followup',
        id: options.id,
        reason: options.reason,
        host,
        deltaSwapPct: host.swapPct - (Number(before.swapPct) || 0),
        deltaFreeMB: host.freeMB - (Number(before.freeMB) || 0),
      };
      appendParkRecord(record, options);
      options.onFollowup?.(record);
    } catch (error) {
      appendParkRecord({
        event: 'park-followup',
        id: options.id,
        reason: options.reason,
        error: String(error?.message || error).slice(0, 240),
      }, options);
    }
  }, Math.max(0, Number(options.delayMs) || FOLLOWUP_DELAY_MS));
  timer?.unref?.();
  return timer;
}

module.exports = {
  FOLLOWUP_DELAY_MS,
  appendParkRecord,
  armParkFollowup,
  createParkAttemptRecorder,
  hostMemorySnapshot,
  parkJournalPath,
  readLastParkFollowup,
};
