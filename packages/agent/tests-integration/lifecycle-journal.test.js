'use strict';

// Unit tests for the memda daemon's read-only side of the
// restart-breadcrumb journal. Path derivation is a pure function (same
// pattern as heartbeatFilePath in process-liveness.test.js — asserted as a
// string, never actually written to real ~/.memda); all real I/O in these
// tests goes through explicit tmpdir fixture files.
//
// The supervisor now passes the exact write
// path via MEMDA_LIFECYCLE_JOURNAL_PATH; the homedir+tag formula below is
// only a fallback for the (should-be-rare) case that env var is absent.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  lifecycleJournalPath,
  readLastLifecycleLine,
  isNonCleanPredecessor,
  describeRestartReason,
} = require('../lib/lifecycle-journal');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-lifecycle-journal-read-'));

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('lifecycle-journal (daemon read side)', () => {
  it('derives the path from the same tag formula as the heartbeat file (fallback, no env var)', () => {
    const p = lifecycleJournalPath({ MEMDA_INSTANCE_TAG: 'dev-4900' });
    assert.equal(p, path.join(os.homedir(), '.memda', 'logs', 'memda-lifecycle-dev-4900.jsonl'));
    assert.equal(
      lifecycleJournalPath({ MEMDA_PORT: '4901' }),
      path.join(os.homedir(), '.memda', 'logs', 'memda-lifecycle-4901.jsonl')
    );
    assert.equal(
      lifecycleJournalPath({}),
      path.join(os.homedir(), '.memda', 'logs', 'memda-lifecycle-primary.jsonl')
    );
  });

  // The supervisor now passes the EXACT path
  // it wrote/will write to via MEMDA_LIFECYCLE_JOURNAL_PATH (see
  // packages/ctm/lib/memda-supervisor.js spawnMemda()'s childEnv), so
  // write/read coherence is structural rather than "both sides derive the
  // same formula and hope it never drifts". The env var must win over the
  // homedir+tag derivation whenever it's present — including when it points
  // somewhere the tag-based formula would NOT have derived on its own (e.g.
  // a dev/test instance's own scratch data dir).
  it('MEMDA_LIFECYCLE_JOURNAL_PATH wins over the homedir+tag default when present', () => {
    const explicitPath = path.join(tmpDir, 'some', 'other', 'memda-lifecycle-dev-4900.jsonl');
    const p = lifecycleJournalPath({
      MEMDA_LIFECYCLE_JOURNAL_PATH: explicitPath,
      MEMDA_INSTANCE_TAG: 'dev-4900',
    });
    assert.equal(p, explicitPath);
    assert.notEqual(p, path.join(os.homedir(), '.memda', 'logs', 'memda-lifecycle-dev-4900.jsonl'));
  });

  it('MEMDA_LIFECYCLE_JOURNAL_PATH is ignored when empty/unset — falls back to the homedir+tag derivation', () => {
    assert.equal(
      lifecycleJournalPath({ MEMDA_LIFECYCLE_JOURNAL_PATH: '', MEMDA_INSTANCE_TAG: 'dev-4900' }),
      path.join(os.homedir(), '.memda', 'logs', 'memda-lifecycle-dev-4900.jsonl')
    );
  });

  it('readLastLifecycleLine returns the parsed last complete line of a fixture journal', () => {
    const filePath = path.join(tmpDir, 'fixture-basic.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'spawn', pid: 1 }),
      JSON.stringify({ event: 'ready', pid: 1 }),
      JSON.stringify({ event: 'exit', pid: 1, exit_code: 1, signal: null, trigger: 'crash' }),
    ].join('\n') + '\n');

    const last = readLastLifecycleLine(filePath);
    assert.deepEqual(last, { event: 'exit', pid: 1, exit_code: 1, signal: null, trigger: 'crash' });
  });

  it('readLastLifecycleLine returns null for a missing file', () => {
    assert.equal(readLastLifecycleLine(path.join(tmpDir, 'does-not-exist.jsonl')), null);
  });

  // This is the shape the REAL writer always leaves on disk
  // at daemon boot — the supervisor appends its own `spawn` line at respawn,
  // AFTER the predecessor's terminal line and BEFORE the child boots (see
  // memda-supervisor-lifecycle-journal.test.js, which asserts the file ends
  // `...kill\nspawn`). A naive last-line read returned that `spawn` record,
  // making the boot breadcrumb permanently silent in every supervised flow.
  it('readLastLifecycleLine skips the current launch\'s trailing spawn/ready lines and returns the predecessor\'s terminal event', () => {
    const filePath = path.join(tmpDir, 'fixture-real-writer.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'spawn', pid: 1, trigger: 'boot' }),
      JSON.stringify({ event: 'ready', pid: 1 }),
      JSON.stringify({ event: 'exit', pid: 1, exit_code: 1, signal: null, trigger: 'crash', uptime_s: 42 }),
      JSON.stringify({ event: 'spawn', pid: 2, trigger: 'crash' }), // OUR launch — written before we boot
    ].join('\n') + '\n');

    const last = readLastLifecycleLine(filePath);
    assert.equal(last.event, 'exit');
    assert.equal(last.pid, 1);
    assert.equal(isNonCleanPredecessor(last), true);
    assert.equal(
      describeRestartReason(last),
      'restarted because crash (prev pid 1, exit code 1, uptime 42s)'
    );
  });

  it('readLastLifecycleLine skips a trailing spawn AND ready pair (fast boot already logged ready)', () => {
    const filePath = path.join(tmpDir, 'fixture-spawn-ready.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'kill', pid: 7, trigger: 'recovery' }),
      JSON.stringify({ event: 'spawn', pid: 8, trigger: 'recovery' }),
      JSON.stringify({ event: 'ready', pid: 8 }),
    ].join('\n') + '\n');

    const last = readLastLifecycleLine(filePath);
    assert.equal(last.event, 'kill');
    assert.equal(isNonCleanPredecessor(last), true);
  });

  it('readLastLifecycleLine returns null when the tail holds only launch records (fresh journal, no predecessor)', () => {
    const filePath = path.join(tmpDir, 'fixture-fresh.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'spawn', pid: 1, trigger: 'boot' }),
      JSON.stringify({ event: 'ready', pid: 1 }),
    ].join('\n') + '\n');
    assert.equal(readLastLifecycleLine(filePath), null);
  });

  it('readLastLifecycleLine skips a corrupt/partial line while scanning backward', () => {
    const filePath = path.join(tmpDir, 'fixture-corrupt.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'exit', pid: 3, exit_code: 9, signal: null, trigger: 'exempt_restart' }),
      '{"event":"spawn","pid":4,"trigg', // partial write
    ].join('\n') + '\n');

    const last = readLastLifecycleLine(filePath);
    assert.equal(last.event, 'exit');
    assert.equal(last.exit_code, 9);
  });

  describe('isNonCleanPredecessor / describeRestartReason', () => {
    it('flags a kill event as non-clean (recovery/api_restart never gets a matching exit line)', () => {
      const record = { event: 'kill', pid: 999, trigger: 'recovery' };
      assert.equal(isNonCleanPredecessor(record), true);
      assert.equal(
        describeRestartReason(record),
        'restarted because recovery (prev pid 999, exit code unknown, uptime unknowns)'
      );
    });

    it('flags an exit with a nonzero code as non-clean', () => {
      const record = { event: 'exit', pid: 555, exit_code: 1, signal: null, trigger: 'crash', uptime_s: 42 };
      assert.equal(isNonCleanPredecessor(record), true);
      assert.equal(
        describeRestartReason(record),
        'restarted because crash (prev pid 555, exit code 1, uptime 42s)'
      );
    });

    it('flags an exit with a signal (even code 0) as non-clean', () => {
      const record = { event: 'exit', pid: 555, exit_code: 0, signal: 'SIGKILL', trigger: 'crash' };
      assert.equal(isNonCleanPredecessor(record), true);
    });

    it('treats a clean exit (code 0, no signal) as clean — no breadcrumb', () => {
      const record = { event: 'exit', pid: 555, exit_code: 0, signal: null, trigger: 'exempt_restart' };
      assert.equal(isNonCleanPredecessor(record), false);
      assert.equal(describeRestartReason(record), null);
    });

    it('treats api_stop/api_start/spawn/ready as clean — no breadcrumb', () => {
      for (const event of ['api_stop', 'api_start', 'spawn', 'ready']) {
        assert.equal(isNonCleanPredecessor({ event }), false, `event=${event}`);
        assert.equal(describeRestartReason({ event }), null, `event=${event}`);
      }
    });

    it('treats a missing/null predecessor as clean — no breadcrumb', () => {
      assert.equal(isNonCleanPredecessor(null), false);
      assert.equal(describeRestartReason(null), null);
    });
  });
});
