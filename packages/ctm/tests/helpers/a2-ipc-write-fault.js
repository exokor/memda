'use strict';

// A2: test-only preload for a REAL
// workers/session-host-pool-process.js child. Its sibling is tests/helpers/hang-threadpool.js --
// same load-through-NODE_OPTIONS pattern, same "no exports, requiring it IS the contract" shape.
//
// Why it exists: the repro needs the SAME input payload (same sessionId, same inputSeq) written by
// TWO different incarnations of one pooled session to have DIFFERENT, deterministic fates --
// the destroyed incarnation's write must really land (outcome 'written') and the recreated
// incarnation's write must really fail. Only then is a 'written' input-ack observed at the
// recreated adapter provably NOT from the recreated incarnation's own write. The fault is applied
// at the one place the real byte-write happens: lib/pty-input-writer.js's `writeSync`
// (its default is `require('fs').writeSync`, looked up when the writer is constructed, so patching
// `fs.writeSync` here -- before any writer exists -- routes every pooled keystroke through this).
//
// Scope, deliberately narrow (never a global fs fault):
//   - only when CTM_PROCESS_ROLE is the pool's own role (a manager forks the pool with
//     `{...process.env, CTM_PROCESS_ROLE: 'ctm-session-host-pool'}`), and
//   - only when the caller supplied a non-empty CTM_TEST_A2_IPC_MARKER, and
//   - only for a write whose BYTES equal that marker exactly.
// Every other write (logs, mirrors, control frames, any other session) goes to the real fs
// untouched; the first marker write passes through, the second throws EIO. A partial write is not a
// match (the slice no longer equals the marker), which is recorded in the stderr trace rather than
// silently changing the fault's arity.

const fs = require('fs');
const path = require('path');

const _selfPath = path.resolve(__filename);

// A host handoff successor is spawned with `env: process.env` (lib/host-handoff.js), so an
// inherited `--require <this file>` token would arm the successor's writer too; strip only our own
// token, keep every other NODE_OPTIONS entry (same rule as tests/helpers/hang-threadpool.js).
function _stripSelfFromNodeOptions(raw) {
  const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const inline = /^(?:--require|-r)=(.+)$/.exec(token);
    if (inline) {
      if (path.resolve(inline[1]) === _selfPath) continue;
    } else if ((token === '--require' || token === '-r') && path.resolve(String(tokens[i + 1] || '')) === _selfPath) {
      i += 1;
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

const _nodeOptionsRemainder = _stripSelfFromNodeOptions(process.env.NODE_OPTIONS);
if (_nodeOptionsRemainder) process.env.NODE_OPTIONS = _nodeOptionsRemainder;
else delete process.env.NODE_OPTIONS;

const _armed = process.env.CTM_PROCESS_ROLE === 'ctm-session-host-pool';
const _marker = _armed && process.env.CTM_TEST_A2_IPC_MARKER
  ? Buffer.from(process.env.CTM_TEST_A2_IPC_MARKER, 'utf8')
  : null;

// Diagnostics only (never a filter): does this fd look like a PTY master? Recorded so the evidence
// says whether the matched write really was PTY input. Any failure here is reported, not thrown.
function _fdKind(fd) {
  try {
    return typeof fs.fstatSync === 'function' && fs.fstatSync(fd).isCharacterDevice() ? 'chardev' : 'other';
  } catch {
    return 'unavailable';
  }
}

if (_marker && _marker.length > 0) {
  const _realWriteSync = fs.writeSync;
  let _markerWrites = 0;

  fs.writeSync = function a2FaultWriteSync() {
    const args = Array.prototype.slice.call(arguments);
    const buffer = args[1];
    if (_marker && Buffer.isBuffer(buffer)) {
      const start = Number.isInteger(args[2]) ? args[2] : 0;
      const end = Number.isInteger(args[3]) ? start + args[3] : buffer.length;
      const slice = buffer.subarray(start, end);
      if (slice.length === _marker.length && slice.equals(_marker)) {
        _markerWrites += 1;
        if (_markerWrites === 2) {
          const err = new Error('A2 test fault: EIO on the second write of the marker payload');
          err.code = 'EIO';
          err.errno = -5;
          err.syscall = 'write';
          console.error(`[a2-ipc-write-fault] marker-write #${_markerWrites} fd=${args[0]} bytes=${slice.length} kind=${_fdKind(args[0])} -> EIO`);
          throw err;
        }
        console.error(`[a2-ipc-write-fault] marker-write #${_markerWrites} fd=${args[0]} bytes=${slice.length} kind=${_fdKind(args[0])} -> pass`);
      }
    }
    return _realWriteSync.apply(fs, args);
  };
}
