#!/usr/bin/env node
// codex-rollout-ordinal-repair.js
//
// Repairs a Codex rollout .jsonl whose "ordinal" field regresses or
// duplicates partway through the file. This is the on-disk root cause of the
// paginated-history projection freezing forever (see
// docs/runbooks/codex-thread-projection-repair.md for the operational
// procedure and docs/runbooks/codex-projection-wedge-issue-draft.md for the
// upstream bug report).
//
// ABSOLUTE RULE: this script never writes to ~/.codex or ~/.codex-local. It
// only ever operates on the file path given on the command line, and only
// under --apply (default is dry run). Tests exercise it exclusively against
// fixture files in a tmpdir.
//
// Usage:
//   node bin/codex-rollout-ordinal-repair.js <rollout.jsonl>                 # dry run (default)
//   node bin/codex-rollout-ordinal-repair.js <rollout.jsonl> --apply \
//       --backup <path>                                                     # apply (requires env gate too)
//
// --apply requires BOTH:
//   1. --backup <path>: a byte-verified (sha256) copy is written first.
//   2. env CODEX_REPAIR_I_HAVE_STOPPED_CODEX=1: explicit operator attestation
//      that all codex processes touching this thread have been stopped.
//
// Exit codes:
//   0  dry run: plan printed (PLAN-ONLY), or apply succeeded and verified.
//   1  refused apply (missing --backup / missing env gate / backup mismatch).
//   2  file changed between scan start and plan end (race guard).
//   3  unexpected error (bad args, unreadable file, etc).

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

// Locate the numeric token belonging to the JSON object's one top-level
// `ordinal` property. A regex cannot distinguish that property from escaped
// `\"ordinal\":999` text inside a payload, and it also misses valid JSON
// whitespace around the colon. Parsing establishes semantic validity; this
// small lexical pass supplies exact byte offsets so apply can preserve every
// non-ordinal byte instead of re-serializing the line.
function findTopLevelOrdinalToken(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object'
      || !Object.prototype.hasOwnProperty.call(parsed, 'ordinal')
      || !Number.isSafeInteger(parsed.ordinal)) return null;

  let depth = 0;
  const matches = [];
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      i += 1;
      let escaped = false;
      while (i < text.length) {
        const current = text[i];
        i += 1;
        if (escaped) { escaped = false; continue; }
        if (current === '\\') { escaped = true; continue; }
        if (current === '"') break;
      }
      if (i > text.length || text[i - 1] !== '"') return null;
      if (depth !== 1) continue;

      let key;
      try { key = JSON.parse(text.slice(start, i)); } catch { return null; }
      let valueStart = i;
      while (/\s/.test(text[valueStart] || '')) valueStart += 1;
      if (text[valueStart] !== ':' || key !== 'ordinal') continue;
      valueStart += 1;
      while (/\s/.test(text[valueStart] || '')) valueStart += 1;
      const numberMatch = /^-?\d+/.exec(text.slice(valueStart));
      if (!numberMatch) return null;
      const valueEnd = valueStart + numberMatch[0].length;
      if (!/[\s,}]/.test(text[valueEnd] || '')) return null;
      const value = Number(numberMatch[0]);
      if (!Number.isSafeInteger(value)) return null;
      matches.push({ value, start: valueStart, end: valueEnd });
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    i += 1;
  }

  // Duplicate top-level keys are legal to JSON.parse but unsafe to repair:
  // choosing either occurrence could change semantics unexpectedly.
  if (matches.length !== 1 || matches[0].value !== parsed.ordinal) return null;
  return matches[0];
}

// Consume a JSONL file without retaining the whole rollout. `onLine` receives
// one bounded line buffer at a time plus whether its original LF was present.
async function forEachJsonlLine(filePath, onLine, onChunk = null) {
  let segments = [];
  let lineNo = 0;
  let hasTrailingNewline = false;

  for await (const chunk of fs.createReadStream(filePath)) {
    if (onChunk) onChunk(chunk);
    let start = 0;
    let newline = chunk.indexOf(0x0a, start);
    while (newline !== -1) {
      const tail = chunk.subarray(start, newline);
      const line = segments.length ? Buffer.concat([...segments, tail]) : tail;
      segments = [];
      lineNo += 1;
      onLine(line, lineNo, true);
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
      hasTrailingNewline = start === chunk.length;
    }
    if (start < chunk.length) {
      segments.push(chunk.subarray(start));
      hasTrailingNewline = false;
    }
  }

  if (segments.length) {
    lineNo += 1;
    onLine(segments.length === 1 ? segments[0] : Buffer.concat(segments), lineNo, false);
  }
  return { lineCount: lineNo, hasTrailingNewline };
}

// Scans the file line by line. Returns:
//   lineCount, byteSize, sha256, lines: [{ lineNo, ordinal|null }]
//   unparsable: count of lines with no "ordinal":N token (never modified)
async function scanFile(filePath) {
  const hash = crypto.createHash('sha256');
  const lines = [];
  let unparsable = 0;
  const result = await forEachJsonlLine(filePath, (line, lineNo) => {
    const text = line.toString('utf8');
    const token = findTopLevelOrdinalToken(text);
    if (!token) {
      unparsable++;
      lines.push({ lineNo, ordinal: null });
      return;
    }
    lines.push({ lineNo, ordinal: token.value });
  }, (chunk) => hash.update(chunk));
  return {
    lineCount: result.lineCount,
    byteSize: fs.statSync(filePath).size,
    sha256: hash.digest('hex'),
    lines,
    unparsable,
    hasTrailingNewline: result.hasTrailingNewline,
  };
}

// Builds the minimal repair plan.
//   - Walk lines in order, tracking runningMax of ordinals emitted so far
//     (post-repair, i.e. the value each line ENDS UP with).
//   - A line with ordinal === null (unparsable) is skipped/never renumbered
//     and does not participate in runningMax.
//   - A line whose ordinal <= runningMax is offending: assign runningMax + 1.
//   - A line whose ordinal > runningMax is left alone UNLESS a downstream
//     value would now collide with what became of an earlier renumber; since
//     we always assign strictly increasing values continuing from
//     runningMax, that's automatically handled by comparing against the
//     evolving runningMax rather than the original ordinal — any line whose
//     original ordinal is <= runningMax after a prior renumber cascades too.
function buildPlan(scan) {
  let runningMax = -Infinity;
  const changes = []; // { lineNo, oldOrdinal, newOrdinal }
  for (const line of scan.lines) {
    if (line.ordinal === null) continue; // unparsable: never touched
    if (line.ordinal <= runningMax) {
      const newOrdinal = runningMax + 1;
      changes.push({ lineNo: line.lineNo, oldOrdinal: line.ordinal, newOrdinal });
      runningMax = newOrdinal;
    } else {
      runningMax = line.ordinal;
    }
  }
  // First change in file order is the "primary" offender (first regression);
  // everything after it in `changes` is cascade caused by closing the gap.
  const primary = changes.length ? changes[0] : null;
  const cascade = changes.length ? changes.slice(1) : [];
  return { changes, primary, cascadeCount: cascade.length };
}

function statSignature(filePath) {
  const st = fs.statSync(filePath);
  return `${st.size}:${st.mtimeMs}`;
}

function printPlan(filePath, scan, plan) {
  const lines = [];
  lines.push(`file: ${filePath}`);
  lines.push(`size: ${scan.byteSize} bytes`);
  lines.push(`lines: ${scan.lineCount}`);
  lines.push(`unparsable lines (never modified): ${scan.unparsable}`);
  lines.push(`sha256: ${scan.sha256}`);
  if (plan.changes.length === 0) {
    lines.push('no ordinal regressions/duplicates found — file is already monotonic.');
  } else {
    lines.push(`offending lines: ${plan.changes.length}`);
    for (const c of plan.changes) {
      lines.push(`  line ${c.lineNo}: ordinal ${c.oldOrdinal} -> ${c.newOrdinal}`);
    }
    lines.push(`cascade: ${plan.cascadeCount} downstream line(s) renumbered to stay clear of the repaired ordinal(s)`);
  }
  lines.push('PLAN-ONLY (dry run — pass --apply with --backup and CODEX_REPAIR_I_HAVE_STOPPED_CODEX=1 to write changes)');
  process.stdout.write(lines.join('\n') + '\n');
}

// Applies the plan by targeted string splice (never re-serializes JSON), so
// every non-ordinal byte on each touched line is preserved exactly.
async function applyPlan(filePath, scan, plan, expectedIdentity) {
  const byLineNo = new Map(plan.changes.map((c) => [c.lineNo, c]));
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.repair-tmp-${process.pid}`);
  let fd = null;

  function writeAll(buffer) {
    let offset = 0;
    while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset);
  }

  try {
    fd = fs.openSync(tmpPath, 'wx');
    await forEachJsonlLine(filePath, (line, lineNo, hadNewline) => {
      const change = byLineNo.get(lineNo);
      if (!change) {
        writeAll(line);
      } else {
        const text = line.toString('utf8');
        const token = findTopLevelOrdinalToken(text);
        if (!token || token.value !== change.oldOrdinal) {
          throw new Error(`line ${lineNo} ordinal changed while applying`);
        }
        const startByte = Buffer.byteLength(text.slice(0, token.start), 'utf8');
        const endByte = Buffer.byteLength(text.slice(0, token.end), 'utf8');
        writeAll(line.subarray(0, startByte));
        writeAll(Buffer.from(String(change.newOrdinal), 'utf8'));
        writeAll(line.subarray(endByte));
      }
      if (hadNewline) writeAll(Buffer.from('\n'));
    });
    fs.closeSync(fd);
    fd = null;
    if (process.env.CODEX_REPAIR_TEST_PRE_RENAME_RACE_HOOK === '1') {
      fs.appendFileSync(filePath, '\n');
    }
    if (statSignature(filePath) !== expectedIdentity.signature
        || await sha256File(filePath) !== expectedIdentity.sha256) return false;
    fs.renameSync(tmpPath, filePath); // atomic rename on same filesystem
    return true;
  } finally {
    if (fd !== null) fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

function parseArgs(argv) {
  const args = { file: null, apply: false, backup: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--backup') { args.backup = argv[++i]; }
    else if (!args.file) args.file = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!args.file) throw new Error('usage: codex-rollout-ordinal-repair.js <rollout.jsonl> [--apply] [--backup <path>]');
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(3);
    return;
  }

  const filePath = path.resolve(args.file);
  if (!fs.existsSync(filePath)) {
    process.stderr.write(`error: file not found: ${filePath}\n`);
    process.exit(3);
    return;
  }

  const sigBefore = statSignature(filePath);
  const scan = await scanFile(filePath);

  // Test-only hook: simulate a concurrent writer mutating the file between
  // the scan pass and the plan being finalized. Production code paths never
  // set this env var; it exists purely so tests/codex-ordinal-repair-dryrun
  // .test.js can exercise the race guard deterministically.
  if (process.env.CODEX_REPAIR_TEST_RACE_HOOK === '1') {
    fs.appendFileSync(filePath, '\n');
  }

  const plan = buildPlan(scan);

  const sigAfter = statSignature(filePath);
  if (sigAfter !== sigBefore) {
    process.stdout.write(`file changed between scan start and plan end (${sigBefore} -> ${sigAfter}) — refusing to trust this plan; this is a race with a concurrent writer. Re-run once the file is quiescent.\n`);
    process.exit(2);
    return;
  }

  if (!args.apply) {
    printPlan(filePath, scan, plan);
    process.exit(0);
    return;
  }

  // --apply path: gated on both a verified backup and the explicit env attestation.
  if (!args.backup) {
    process.stderr.write('error: --apply requires --backup <path> (a byte-verified copy written and checked before any change).\n');
    process.exit(1);
    return;
  }
  if (process.env.CODEX_REPAIR_I_HAVE_STOPPED_CODEX !== '1') {
    process.stderr.write('error: --apply requires env CODEX_REPAIR_I_HAVE_STOPPED_CODEX=1 — explicit operator attestation that all codex processes for this thread are stopped. See docs/runbooks/codex-thread-projection-repair.md.\n');
    process.exit(1);
    return;
  }

  // The dry-run/plan guard above is not enough for --apply: argument checks and
  // operator interaction leave another window in which a writer could advance
  // the rollout. Re-check both metadata and content before copying or writing.
  if (process.env.CODEX_REPAIR_TEST_APPLY_RACE_HOOK === '1') {
    fs.appendFileSync(filePath, '\n');
  }
  const applySignature = statSignature(filePath);
  const applyHash = await sha256File(filePath);
  if (applySignature !== sigAfter || applyHash !== scan.sha256) {
    process.stderr.write('error: file changed after planning but before apply — refusing to race a concurrent writer. Re-run once the file is quiescent.\n');
    process.exit(2);
    return;
  }

  // Write + byte-verify the backup BEFORE touching the original.
  const backupPath = path.resolve(args.backup);
  try {
    fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    process.stderr.write(`error: backup path already exists: ${backupPath} — refusing to overwrite it.\n`);
    process.exit(1);
    return;
  }
  const origHash = await sha256File(filePath);
  const backupHash = await sha256File(backupPath);
  if (origHash !== backupHash) {
    process.stderr.write(`error: backup verification failed (sha256 mismatch: original ${origHash} vs backup ${backupHash}) — refusing to apply.\n`);
    process.exit(1);
    return;
  }
  process.stdout.write(`backup written and byte-verified: ${backupPath} (sha256 ${backupHash})\n`);

  if (plan.changes.length === 0) {
    process.stdout.write('no ordinal regressions/duplicates found — nothing to apply.\n');
    process.exit(0);
    return;
  }

  const applied = await applyPlan(filePath, scan, plan, {
    signature: applySignature,
    sha256: scan.sha256,
  });
  if (!applied) {
    process.stderr.write('error: file changed during apply before atomic replacement — original left untouched; refusing to race a concurrent writer.\n');
    process.exit(2);
    return;
  }

  // Post-apply verification: rescan must show zero regressions.
  const rescan = await scanFile(filePath);
  const rescanPlan = buildPlan(rescan);
  process.stdout.write(`applied ${plan.changes.length} ordinal renumber(s) (${plan.cascadeCount} cascade).\n`);
  process.stdout.write(`verification rescan: ${rescanPlan.changes.length} regression(s)/duplicate(s) remaining.\n`);
  if (rescanPlan.changes.length !== 0) {
    process.stderr.write('error: post-apply verification FAILED — file still has ordinal regressions after repair.\n');
    process.exit(3);
    return;
  }
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(3);
  });
}

module.exports = { scanFile, buildPlan };
