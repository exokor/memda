#!/usr/bin/env node
'use strict';
// Replay a captured PTY-byte fixture for rendering tests.
//
// Usage (invoked via createSession in a Playwright spec):
//   node replay-fixture.js <fixture-path> [--mode=instant|timed] [--keep-alive-ms=N]
//
// Modes:
//   instant (default) — write all bytes synchronously, then idle.
//   timed             — load <fixture-path>.timing.json (array of
//                       {offset, delayMs}) and write each chunk after the
//                       recorded delay. Used for budget-race tests.
//
// Markers: emits ===FIXTURE_START=== before any fixture bytes, and
// ===FIXTURE_DONE=== after the last byte, so tests can wait deterministically
// using the same waitForTerminalOutput() helper they already use.
//
// Path resolution: <fixture-path> may be absolute, or relative to the
// fixtures dir at tests/rendering/fixtures/. We try both.

const fs = require('fs');
const path = require('path');

function resolveFixture(arg) {
  if (path.isAbsolute(arg) && fs.existsSync(arg)) return arg;
  if (fs.existsSync(arg)) return path.resolve(arg);
  // Try relative to the fixtures dir (parent of helpers/mock-programs/)
  const fixturesDir = path.resolve(__dirname, '..', '..', 'fixtures');
  const candidate = path.join(fixturesDir, arg);
  if (fs.existsSync(candidate)) return candidate;
  console.error(`replay-fixture: not found: ${arg} (tried ${candidate})`);
  process.exit(2);
}

function parseFlag(name, def) {
  for (const a of process.argv.slice(2)) {
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
    if (a === `--${name}`) return true;
  }
  return def;
}

const fixtureArg = process.argv[2];
if (!fixtureArg || fixtureArg.startsWith('--')) {
  console.error('usage: replay-fixture.js <fixture-path> [--mode=instant|timed] [--keep-alive-ms=N]');
  process.exit(2);
}

const fixturePath = resolveFixture(fixtureArg);
const bytes = fs.readFileSync(fixturePath);
const mode = parseFlag('mode', 'instant');
const keepAliveMs = parseInt(parseFlag('keep-alive-ms', '5000'), 10);

// Marker before any fixture bytes — flushed explicitly.
process.stdout.write('===FIXTURE_START===\n');

function done() {
  // Reset before marker: SGR reset + CR + 2 LF land us at col 0 of a
  // clean line. Without this, the fixture's last cursor position can
  // overwrite or clip "===FIXTURE_DONE===" so waitForTerminalOutput
  // never matches it.
  process.stdout.write('\x1b[0m\r\n\r\n===FIXTURE_DONE===\r\n');
  // Stay alive briefly so tests can attach + assert without race.
  // Tests usually call sendInput('\r') or close the tab to terminate.
  setTimeout(() => process.exit(0), keepAliveMs);
}

if (mode === 'instant') {
  process.stdout.write(bytes, () => done());
} else if (mode === 'timed') {
  const timingPath = fixturePath + '.timing.json';
  if (!fs.existsSync(timingPath)) {
    console.error(`replay-fixture: timed mode requires ${timingPath}`);
    process.exit(2);
  }
  const timing = JSON.parse(fs.readFileSync(timingPath, 'utf8'));
  let i = 0;
  function step() {
    if (i >= timing.length) return done();
    const { offset, length, delayMs } = timing[i++];
    setTimeout(() => {
      process.stdout.write(bytes.subarray(offset, offset + length), step);
    }, Math.max(0, delayMs || 0));
  }
  step();
} else {
  console.error(`replay-fixture: unknown mode: ${mode}`);
  process.exit(2);
}

// Safety auto-exit so a hung test doesn't pin a worker. Respect longer
// keep-alive values used by real-click tab-switch stress tests.
setTimeout(() => { try { process.exit(0); } catch {} }, Math.max(30000, keepAliveMs + 5000));
