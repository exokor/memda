'use strict';

const fs = require('node:fs');

const READ_CHUNK_BYTES = 65536;
const MAX_PARTIAL_BYTES = 8192;
const MAX_EVENT_CHARS = 240;
const PROGRESS_INTERVAL_MS = 2000;
const STOP_POLL_INTERVAL_MS = 100;
const MAX_CHUNKS_PER_DRAIN = 4;

function createLogCursor({ logFile, fsImpl = fs }) {
  let offset = 0;
  let partial = Buffer.alloc(0);
  let dropping = false;
  let identity = null;
  const reset = () => { offset = 0; partial = Buffer.alloc(0); dropping = false; };
  const append = (chunk, onLine) => {
    let content = partial.length ? Buffer.concat([partial, chunk]) : chunk;
    partial = Buffer.alloc(0);
    let start = 0;
    for (;;) {
      const newline = content.indexOf(10, start);
      if (newline < 0) break;
      const record = content.subarray(start, newline);
      start = newline + 1;
      if (!dropping && record.length <= MAX_PARTIAL_BYTES) {
        const line = record.toString('utf8');
        onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
      dropping = false;
    }
    const tail = content.subarray(start);
    if (dropping || tail.length > MAX_PARTIAL_BYTES) { dropping = true; return; }
    partial = Buffer.from(tail);
  };
  return {
    drain({ onLine }) {
      let stat;
      try { stat = fsImpl.statSync(logFile); } catch { return; }
      const nextIdentity = `${stat.dev}:${stat.ino}`;
      if (identity !== null && (identity !== nextIdentity || stat.size < offset)) reset();
      identity = nextIdentity;
      let fd;
      try { fd = fsImpl.openSync(logFile, 'r'); } catch { return; }
      try {
        let chunks = 0;
        while (offset < stat.size && chunks < MAX_CHUNKS_PER_DRAIN) {
          const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, stat.size - offset));
          const read = fsImpl.readSync(fd, chunk, 0, chunk.length, offset);
          if (!read) break;
          offset += read;
          append(chunk.subarray(0, read), onLine);
          chunks += 1;
        }
      } catch { /* expected: observation is diagnostic only */ }
      finally { try { fsImpl.closeSync(fd); } catch { /* expected */ } }
    },
    bytes() { try { return fsImpl.statSync(logFile).size; } catch { return null; } },
  };
}

function displayEvent(line) {
  if (!/^\[(?:browser-selection|browser-release|test-runner|test-broker|test-suite|run-hermetic|test-slots)\]/.test(line)) return null;
  return line.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_EVENT_CHARS) || null;
}

function validRc(file, fsImpl) {
  try { const value = fsImpl.readFileSync(file, 'utf8').trim(); return /^(?:0|[1-9]\d*)$/.test(value) && Number(value) <= 255 ? Number(value) : null; } catch { return null; }
}

function observeGroup({ group, phases, gateTmp, out = process.stdout, intervalMs = PROGRESS_INTERVAL_MS, now = Date.now, fsImpl = fs }) {
  const startedAt = now();
  const entries = phases.map((phase) => ({ ...phase, cursor: createLogCursor({ logFile: phase.logFile, fsImpl }), event: null }));
  let stopped = false;
  const sample = () => {
    if (stopped) return;
    const elapsed = Math.max(0, Math.floor((now() - startedAt) / 1000));
    for (const entry of entries) {
      if (entry.complete) continue;
      entry.cursor.drain({ onLine(line) { entry.event = displayEvent(line) || entry.event; } });
      const bytes = entry.cursor.bytes();
      const rc = validRc(entry.rcFile, fsImpl);
      const fields = [`[test-gate] progress group=${group}`, `phase=${entry.name}`, `state=${rc === null ? 'running' : 'finished'}`];
      if (rc !== null) fields.push(`rc=${rc}`);
      fields.push(`elapsed=${elapsed}s`, `bytes=${bytes === null ? 'UNKNOWN' : bytes}`, `log=${entry.logFile}`);
      if (entry.event) fields.push(`event=${JSON.stringify(entry.event)}`);
      out.write(`${fields.join(' ')}\n`);
      if (rc !== null) entry.complete = true;
    }
  };
  const timer = setInterval(sample, intervalMs);
  return { sample, stop() { if (stopped) return; stopped = true; clearInterval(timer); } };
}

function parseArgs(argv, fsImpl = fs) {
  let group = null, gateTmp = null, stopFile = null; const phases = [], seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!['--group', '--gate-tmp', '--stop-file', '--phase'].includes(flag) || index + 1 >= argv.length || seen.has(flag) && flag !== '--phase') return null;
    const value = argv[++index]; seen.add(flag);
    if (flag === '--group') group = value;
    else if (flag === '--gate-tmp') gateTmp = value;
    else if (flag === '--stop-file') stopFile = value;
    else phases.push(value);
  }
  if (!group || !gateTmp || !phases.length || new Set(phases).size !== phases.length) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(group) || phases.some(name => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) || !require('node:path').isAbsolute(gateTmp)) return null;
  try { gateTmp = fsImpl.realpathSync(gateTmp); if (!fsImpl.statSync(gateTmp).isDirectory()) return null; } catch { return null; }
  if (stopFile) {
    const stopPath = require('node:path');
    try { if (!stopPath.isAbsolute(stopFile) || fsImpl.realpathSync(stopPath.dirname(stopFile)) !== gateTmp || stopPath.basename(stopFile) !== `${group}.progress.stop`) return null; } catch { return null; }
  }
  return { group, gateTmp, stopFile, phases: phases.map(name => ({ name, logFile: `${gateTmp}/${name}.log`, rcFile: `${gateTmp}/${name}.rc` })) };
}

function watchStopFile({ stopFile, fsImpl = fs, onStop, onWarning = () => {}, intervalMs = STOP_POLL_INTERVAL_MS,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval }) {
  if (!stopFile) return { stop() {} };
  const stopPath = require('node:path');
  const base = stopPath.basename(stopFile);
  let stopped = false, watcher = null, pollTimer = null;
  const warned = new Set();
  const warnOnce = (code, duringStop = false) => {
    if (stopped && !duringStop || warned.has(code)) return;
    warned.add(code);
    onWarning(code);
  };
  const close = () => {
    if (pollTimer !== null) clearIntervalImpl(pollTimer);
    try { watcher?.close(); } catch (error) {
      if (!['ERR_FS_WATCHER_CLOSED', 'ERR_INVALID_STATE'].includes(error?.code)) warnOnce('watch-close-failed', true);
    }
  };
  const finish = () => {
    if (stopped) return;
    stopped = true;
    close();
    onStop();
  };
  const check = () => {
    if (stopped) return;
    try {
      const stat = fsImpl.lstatSync(stopFile);
      if (stat.isFile() && !stat.isSymbolicLink()) finish();
    } catch (error) {
      if (error?.code !== 'ENOENT') warnOnce('stop-file-inspection-failed');
    }
  };
  try {
    watcher = fsImpl.watch(stopPath.dirname(stopFile), (_event, filename) => {
      if (!filename || String(filename) === base) check();
    });
    watcher.on('error', () => warnOnce('watch-event-error'));
  } catch { warnOnce('watch-setup-failed'); }
  // Watch events can be lost without an error, so polling always remains active.
  pollTimer = setIntervalImpl(check, intervalMs);
  check();
  return { stop() { if (stopped) return; stopped = true; close(); } };
}

if (require.main === module) {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { process.stderr.write('usage: test-gate-progress.js --group ID --gate-tmp PATH --phase NAME [... --phase NAME]\n'); process.exitCode = 2; }
  else if (process.platform !== 'win32' && process.ppid <= 1) {
    process.exitCode = 0;
  }
  else {
    const observer = observeGroup(options);
    let stopped = false, stopChannel = null, orphanTimer = null;
    const parentPid = process.ppid;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      observer.stop();
      if (orphanTimer !== null) clearInterval(orphanTimer);
      stopChannel?.stop();
      // Let the current stop callback finish its cleanup before closing preload handles.
      setImmediate(() => process.exit(0));
    };
    // The handler is installed BEFORE the first sample line: a parent may SIGTERM as soon as it
    // reads `state=running`, and a signal that lands before process.on('SIGTERM') takes the
    // default action (killed, exit code null) instead of this clean exit 0.
    process.on('SIGTERM', finish);
    observer.sample();
    orphanTimer = setInterval(() => { if (process.ppid !== parentPid) finish(); }, PROGRESS_INTERVAL_MS);
    stopChannel = watchStopFile({ stopFile: options.stopFile, onStop: finish,
      onWarning(code) { process.stderr.write(`[test-gate] warning: progress stop channel degraded code=${code}\n`); } });
  }
}

module.exports = { READ_CHUNK_BYTES, MAX_PARTIAL_BYTES, MAX_EVENT_CHARS, PROGRESS_INTERVAL_MS, STOP_POLL_INTERVAL_MS, MAX_CHUNKS_PER_DRAIN, createLogCursor, observeGroup, displayEvent, parseArgs, watchStopFile };
