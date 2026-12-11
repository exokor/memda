// Dry-run + apply-gate + apply behavior for bin/codex-rollout-ordinal-repair.js
// (codex thread projection repair). The script repairs a Codex rollout
// .jsonl that has a duplicate/regressed "ordinal" field — the root cause of
// the frozen-forever paginated-history projection.
//
// Fixture: 30 lines, monotonic ordinals 0..29, EXCEPT line 12 (0-indexed line
// 11, ordinal slot) is rewritten to duplicate the ordinal of line 11 (its
// predecessor) — this is the exact "second writer landed late" shape seen on
// the live thread. We also engineer a near-collision a few lines later so the
// renumber of line 12 cascades forward.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'bin', 'codex-rollout-ordinal-repair.js');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Builds the 30-line fixture. Line indices below are 1-based file line numbers.
//   Lines 1..11:  ordinal 0..10 (monotonic)
//   Line 12:      ordinal 10  <-- DUPLICATE of line 11's ordinal (10) — the injected defect
//   Lines 13..30: ordinal 11..28 (monotonic, but now each collides with the
//                 correct post-repair sequence once line 12 is renumbered to 11,
//                 forcing every one of them to cascade +1)
function buildFixtureLines() {
  const lines = [];
  for (let i = 0; i <= 10; i++) {
    lines.push(JSON.stringify({ timestamp: `2026-08-10T00:00:${String(i).padStart(2, '0')}.000Z`, ordinal: i, type: 'event_msg', payload: { type: 'token_count', n: i } }));
  }
  // line 12 (index 11): duplicate ordinal of line 11 (which was ordinal 10)
  lines.push(JSON.stringify({ timestamp: '2026-08-10T00:00:11.000Z', ordinal: 10, type: 'event_msg', payload: { type: 'token_count', n: 11, note: 'late-writer duplicate' } }));
  // lines 13..30 (index 12..29): continue monotonic from 11..28 — each of
  // these will collide with the renumbered line 12 (which becomes 11) and
  // with each other in sequence, forcing a full cascade to the end of file.
  for (let i = 11; i <= 28; i++) {
    lines.push(JSON.stringify({ timestamp: `2026-08-10T00:00:${String(i + 1).padStart(2, '0')}.000Z`, ordinal: i, type: 'event_msg', payload: { type: 'token_count', n: i + 1 } }));
  }
  assert.strictEqual(lines.length, 30, 'fixture must be exactly 30 lines');
  return lines;
}

function writeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ordinal-repair-'));
  const file = path.join(dir, 'rollout.jsonl');
  const lines = buildFixtureLines();
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { dir, file, lines, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmp cleanup, dir may already be gone */ } } };
}

function run(args, opts) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', ...opts });
}

test('dry-run plan lists exactly the offending lines and the correct cascade', () => {
  const { file, cleanup } = writeFixture();
  try {
    const r = run([file]);
    assert.strictEqual(r.status, 0, `dry run should exit 0, got ${r.status}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /PLAN-ONLY/, 'prints PLAN-ONLY marker');
    // Offending line is file line 12 (1-based), old ordinal 10 -> new ordinal 11.
    assert.match(r.stdout, /\bline 12\b/, 'reports offending line number');
    assert.match(r.stdout, /10\s*(->|→)\s*11/, 'reports old->new ordinal for line 12');
    // Cascade: lines 13..30 (18 lines) each need +1 to stay clear of the renumbered line 12.
    assert.match(r.stdout, /cascade/i, 'mentions cascade');
    assert.match(r.stdout, /18/, 'cascade count of 18 downstream lines');
    // File size + line count + sha256 present.
    const buf = fs.readFileSync(file);
    assert.match(r.stdout, /30\b.*lines|lines.*30\b/i, 'reports line count 30');
    assert.match(r.stdout, new RegExp(sha256(buf)), 'reports stable sha256 of the file');
    assert.match(r.stdout, new RegExp(String(buf.length)), 'reports file size in bytes');
  } finally { cleanup(); }
});

test('changed-file race: exits non-zero if file mutates between scan and plan', () => {
  const { file, cleanup } = writeFixture();
  try {
    // CODEX_REPAIR_TEST_RACE_HOOK tells the script to touch the file's mtime
    // (and append a byte) right after the scan pass completes but before the
    // plan is finalized, simulating a concurrent writer. This is a test-only
    // hook — production runs never set it.
    const r = run([file], { env: { ...process.env, CODEX_REPAIR_TEST_RACE_HOOK: '1' } });
    assert.notStrictEqual(r.status, 0, 'must exit non-zero when file changed mid-scan');
    assert.match(r.stdout + r.stderr, /change|race|mutat/i, 'explains the race failure');
  } finally { cleanup(); }
});

test('apply-time race: refuses if the file changes after planning but before backup/apply', () => {
  const { file, cleanup } = writeFixture();
  try {
    const backup = file + '.bak';
    const r = run([file, '--apply', '--backup', backup], {
      env: {
        ...process.env,
        CODEX_REPAIR_I_HAVE_STOPPED_CODEX: '1',
        CODEX_REPAIR_TEST_APPLY_RACE_HOOK: '1',
      },
    });
    assert.strictEqual(r.status, 2, `apply-time mutation must exit 2, got ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stdout + r.stderr, /change|race|mutat/i, 'explains the apply-time race refusal');
  } finally { cleanup(); }
});

test('--apply refuses without --backup and without CODEX_REPAIR_I_HAVE_STOPPED_CODEX=1', () => {
  const { file, cleanup } = writeFixture();
  try {
    // Neither backup nor env.
    let r = run([file, '--apply']);
    assert.notStrictEqual(r.status, 0, 'refuses with neither backup nor env var');
    assert.match(r.stdout + r.stderr, /backup/i);

    // Backup given, but env var missing.
    const backup = file + '.bak';
    r = run([file, '--apply', '--backup', backup]);
    assert.notStrictEqual(r.status, 0, 'refuses without env var even with --backup');
    assert.match(r.stdout + r.stderr, /CODEX_REPAIR_I_HAVE_STOPPED_CODEX/);

    // Env var set, but no --backup.
    r = run([file, '--apply'], { env: { ...process.env, CODEX_REPAIR_I_HAVE_STOPPED_CODEX: '1' } });
    assert.notStrictEqual(r.status, 0, 'refuses without --backup even with env var');
    assert.match(r.stdout + r.stderr, /backup/i);

    // File must be untouched by all three refused attempts.
    const lines = buildFixtureLines();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), lines.join('\n') + '\n', 'refused apply must not modify the file');
  } finally { cleanup(); }
});

test('--apply with backup+env produces a monotonic file with non-ordinal bytes unchanged', () => {
  const { file, cleanup } = writeFixture();
  try {
    const backup = file + '.bak';
    const r = run([file, '--apply', '--backup', backup], { env: { ...process.env, CODEX_REPAIR_I_HAVE_STOPPED_CODEX: '1' } });
    assert.strictEqual(r.status, 0, `apply should succeed, got ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stdout, /verif/i, 'prints post-apply verification');
    assert.match(r.stdout, /0\s*(regression|dup)/i, 'post-apply rescan shows zero regressions');

    // Backup exists and matches the ORIGINAL fixture content exactly.
    assert.ok(fs.existsSync(backup), 'backup file was written');
    const origLines = buildFixtureLines();
    assert.strictEqual(fs.readFileSync(backup, 'utf8'), origLines.join('\n') + '\n', 'backup is byte-identical to original');

    // Repaired file: ordinals strictly monotonic increasing, one per line, 30 lines.
    const repaired = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(repaired.length, 30, 'still 30 lines after repair');
    let prevOrdinal = -1;
    const repairedOrdinals = [];
    for (const line of repaired) {
      const parsed = JSON.parse(line);
      assert.ok(parsed.ordinal > prevOrdinal, `ordinal ${parsed.ordinal} must exceed previous ${prevOrdinal}`);
      prevOrdinal = parsed.ordinal;
      repairedOrdinals.push(parsed.ordinal);
    }
    assert.deepStrictEqual(repairedOrdinals, Array.from({ length: 30 }, (_, i) => i), 'renumbered to a clean contiguous 0..29 sequence');

    // Every non-ordinal byte must be byte-identical to the original line, i.e.
    // only the "ordinal":N token changed — verify via targeted-splice check:
    // strip the ordinal token from both original and repaired lines and diff.
    const stripOrdinal = (s) => s.replace(/"ordinal":\d+/, '"ordinal":X');
    for (let i = 0; i < 30; i++) {
      assert.strictEqual(stripOrdinal(repaired[i]), stripOrdinal(origLines[i]), `line ${i + 1} non-ordinal bytes must be unchanged`);
    }
  } finally { cleanup(); }
});

test('repairs the top-level ordinal field without touching ordinal-like text or whitespace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ordinal-token-'));
  const file = path.join(dir, 'rollout.jsonl');
  const backup = file + '.bak';
  const original = [
    '{"ordinal" : 0,"payload":{"note":"baseline"}}',
    '{"payload":{"note":"embedded \\"ordinal\\":999 must stay text"},"ordinal" : 0}',
    '{"ordinal" : 1,"payload":{"note":"cascade"}}',
  ];
  fs.writeFileSync(file, original.join('\n') + '\n');
  try {
    const r = run([file, '--apply', '--backup', backup], {
      env: { ...process.env, CODEX_REPAIR_I_HAVE_STOPPED_CODEX: '1' },
    });
    assert.strictEqual(r.status, 0, `apply should succeed, got ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    const repaired = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    assert.deepStrictEqual(repaired.map((line) => JSON.parse(line).ordinal), [0, 1, 2]);
    assert.match(repaired[1], /embedded \\"ordinal\\":999 must stay text/, 'payload text is byte-preserved');
    assert.match(repaired[1], /"ordinal" : 1/, 'only the actual top-level ordinal value changes');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmp cleanup */ }
  }
});

test('scans and applies through streams instead of loading a production-sized rollout whole', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /readFileSync\(filePath/,
    'a multi-hundred-MB rollout must not be duplicated on the Node heap');
  assert.match(source, /createReadStream\(filePath/,
    'rollout scan/apply should consume bounded chunks');
});
