'use strict';

// Integration test: agent.js reads the predecessor's last
// lifecycle-journal line at boot and logs "restarted because ..." for a
// non-clean predecessor, staying silent for a clean one. Also covers the
// daemon-role console timestamp prefix end-to-end (the fatal-startup path
// this test rides on is the same one agent-fatal-startup.test.js uses).
//
// Each case spawns the real agent.js as a subprocess against a throwaway
// HOME (os.homedir() reads HOME on POSIX) with an invalid MEMDA_DATA_DIR so
// it fails fast and deterministically right after the breadcrumb read —
// never the real ~/.memda, never a long-lived daemon left behind.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const AGENT_PATH = path.join(__dirname, '..', 'agent.js');

function runAgentFastFail({ home, extraEnv = {} }) {
  const invalidDataDir = path.join(home, 'not-a-directory');
  fs.writeFileSync(invalidDataDir, 'blocks database creation');
  return spawnSync(process.execPath, [AGENT_PATH], {
    cwd: path.dirname(AGENT_PATH),
    env: {
      ...process.env,
      HOME: home,
      CTM_PROCESS_ROLE: '',
      MEMDA_DATA_DIR: invalidDataDir,
      MEMDA_PORT: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function writeFixtureJournal(home, tag, record) {
  const dir = path.join(home, '.memda', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  // FINAL-REVIEW FIX realism: in every real supervised restart, the
  // supervisor appends its own `spawn` line AFTER the predecessor's terminal
  // record and BEFORE the daemon boots — so the journal the daemon actually
  // reads always ENDS with a spawn line. Reproduce that shape here so these
  // tests exercise the production path (reader must skip trailing
  // spawn/ready), not an idealized terminal-line-last file.
  const lines = [JSON.stringify(record), JSON.stringify({ event: 'spawn', pid: 99999, trigger: record.trigger || 'boot' })];
  fs.writeFileSync(path.join(dir, `memda-lifecycle-${tag}.jsonl`), `${lines.join('\n')}\n`);
}

test('a crash predecessor record produces a "restarted because ..." breadcrumb line, timestamp-prefixed', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restart-breadcrumb-crash-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // MEMDA_PORT=0 with no MEMDA_INSTANCE_TAG set -> heartbeatTag() = '0'
  // (see lib/process-liveness.js), matching what the supervisor would derive
  // for the same env — the tag this test's journal file must be named for.
  writeFixtureJournal(home, '0', {
    event: 'exit', pid: 31337, exit_code: 1, signal: null, trigger: 'crash', uptime_s: 42,
  });

  const result = runAgentFastFail({ home });
  assert.equal(result.status, 1, result.stderr);
  // The breadcrumb goes through console.log (stdout); the fatal-startup
  // error it's followed by goes through console.error (stderr).
  assert.match(
    result.stdout,
    /\[memda\] restarted because crash \(prev pid 31337, exit code 1, uptime 42s\)/
  );
  // daemon-role console output is ISO-timestamp + pid prefixed.
  assert.match(result.stdout, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[\d+\] \[memda\] restarted because/m);
});

test('a kill predecessor record (recovery/api_restart) also produces a breadcrumb', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restart-breadcrumb-kill-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  writeFixtureJournal(home, '0', {
    event: 'kill', pid: 42, trigger: 'recovery',
  });

  const result = runAgentFastFail({ home });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\[memda\] restarted because recovery \(prev pid 42,/);
});

test('a clean predecessor record (exit code 0, no signal) is silent — no breadcrumb line', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restart-breadcrumb-clean-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  writeFixtureJournal(home, '0', {
    event: 'exit', pid: 7, exit_code: 0, signal: null, trigger: 'exempt_restart', uptime_s: 5,
  });

  const result = runAgentFastFail({ home });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout, /restarted because/);
});

test('no journal file at all is silent — no breadcrumb line, no crash from the reader', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restart-breadcrumb-missing-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const result = runAgentFastFail({ home });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout, /restarted because/);
});
