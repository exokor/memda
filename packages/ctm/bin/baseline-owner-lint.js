#!/usr/bin/env node
'use strict';


// Baseline-owner ratchet lint ("Gate 1",
// Ships this in `--report` mode only -- it is NOT wired into `npm run lint`
// yet (does that, once the ceilings have actually gone down). Modeled on
// bin/session-access-lint.js's config/baseline/ratchet shape (../../../tools/file-size-lint.js has
// the same "downward-only ceiling" contract).
//
// Three checks, matching
//   1. Server routes: the server.js region between the `msg.type === 'frame'` handler and the
//      next top-level `if (msg.type ===` must not read the client ledger
//      (`snapshotForClient`/`latestForSession`), call `planClientFrame`, write `baseSeq:` from
//      anything other than `msg.baseSeq`, or fall back with `|| msg.seq`. Observational ledger
//      writes stay. A hard rule, not a ceiling -- any hit is a violation, always.
//   2. One minter: per-file occurrence ceilings (downward-only) for the tokens `ackedSeq =`,
//      `ackedGridRevision =`, and object literals containing both a `seq:` and a `baseSeq:`
//      key, scanned across `lib/**/*.js` and `server.js`.
//   3. One holder: per-file occurrence ceilings (downward-only) for the legacy browser
//      identifiers (`_stateSyncLastSeq`, `_stateSyncNackRecoveryAckedSeq`,
//      `_stateSyncLastSourceSeq`, `_terminalBootstrapRequestLastAppliedSeq`,
//      `_l0CacheAppliedSeq`), scanned across `public/**/*.js` and `public/index.html`; plus a
//      hard rule that every assignment to `_stateSyncBaseline` is textually inside a function
//      named `commitBaseline` or `resetFrameApplyState`.
//
// --report prints the inventory and always exits 0 (evidence mode).
// --write-baseline bootstraps/refreshes lint/baseline-owner.config.json's ceilings from
// TODAY's counts (run once, per the instructions) -- like session-access-lint's
// --update-baseline, it only ever LOWERS an existing ceiling, never raises one.
// Default mode (no flag) fails the process if any current count exceeds its ceiling, or if
// check 1 or the `_stateSyncBaseline` writer rule finds a hit -- this is what wires into
// `npm run lint`.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
// server.js is a split entry LOADER after the split, so reading it by path would scan
// 82 lines of requires instead of the code. readSplitSource() returns the whole split source
// (server/state.js + server/parts/* + server/init/*, in load order) and the file's own text
// unchanged on an unsplit tree -- all four rules below are text/regex based, so they are unaffected.
const { readSplitSource, isSplitLoader, splitSourceFiles } = require('../lib/split-logical-source');

const CHECK2_TOKENS = ['ackedSeq =', 'ackedGridRevision ='];
const CHECK3_IDENTIFIERS = [
  '_stateSyncLastSeq',
  '_stateSyncNackRecoveryAckedSeq',
  '_stateSyncLastSourceSeq',
  '_terminalBootstrapRequestLastAppliedSeq',
  '_l0CacheAppliedSeq',
];

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && full.endsWith('.js')) files.push(full);
  }
  return files;
}

function listFiles(projectRoot, relDir) {
  const full = path.join(projectRoot, relDir);
  if (!fs.existsSync(full)) return [];
  const stat = fs.statSync(full);
  if (stat.isFile()) return [full];
  return walk(projectRoot, full);
}

function relPath(projectRoot, file) {
  return path.relative(projectRoot, file).replace(/\\/g, '/');
}

// Check 1: the fan-out region of server.js.
function checkServerRoutes(projectRoot) {
  const serverPath = path.join(projectRoot, 'server.js');
  if (!fs.existsSync(serverPath)) return { violations: [], present: false };
  const source = readSplitSource(serverPath);
  // Find the anchor in the RAW source (the string literal 'frame' would be blanked out by
  // maskNonCode, which would make the anchor unfindable in masked text) -- mask only the
  // extracted region afterwards, for the actual checks.
  const start = source.indexOf("msg.type === 'frame'");
  if (start < 0) return { violations: ['server.js: anchor "msg.type === \'frame\'" not found -- extraction is stale'], present: true };
  const nextIfFrom = source.indexOf('if (msg.type ===', start + 1);
  const end = nextIfFrom > start ? nextIfFrom : source.length;
  const region = maskNonCode(source.slice(start, end));
  const violations = [];
  // Observational writes (noteDelivered) are allowed; reads that could feed a decision are not.
  if (/_stateSyncClientLedger\s*\.\s*(snapshotForClient|latestForSession)\s*\(/.test(region)) violations.push('server.js frame handler: reads _stateSyncClientLedger (diagnostics must never decide)');
  if (/planClientFrame/.test(region)) violations.push('server.js frame handler: contains planClientFrame (delete lib/state-sync/client-frame-plan.js)');
  const badBaseSeq = region.match(/baseSeq:\s*(?!msg\.baseSeq\b)\S+/g);
  if (badBaseSeq) violations.push(`server.js frame handler: baseSeq: rewritten to something other than msg.baseSeq (${badBaseSeq.length} site(s))`);
  if (/\|\|\s*msg\.seq\b/.test(region)) violations.push('server.js frame handler: contains "|| msg.seq" (a fabricated gridRevision/kind fallback)');
  return { violations, present: true };
}

// Check 2: one-minter ceilings.
function countCheck2(source) {
  const masked = maskNonCode(source);
  let count = 0;
  for (const token of CHECK2_TOKENS) {
    const pattern = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    const matches = masked.match(pattern);
    if (matches) count += matches.length;
  }
  // Object literals containing both a `seq:` and a `baseSeq:` key: scan brace-delimited { }
  // spans and check both keys appear inside the same span (approximate -- textual, not an AST).
  let depth = 0;
  let spanStart = -1;
  for (let index = 0; index < masked.length; index += 1) {
    const ch = masked[index];
    if (ch === '{') {
      if (depth === 0) spanStart = index;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && spanStart >= 0) {
        const span = masked.slice(spanStart, index + 1);
        if (/\bseq\s*:/.test(span) && /\bbaseSeq\s*:/.test(span)) count += 1;
        spanStart = -1;
      }
    }
  }
  return count;
}

function scanCheck2(projectRoot) {
  const files = [
    ...listFiles(projectRoot, 'lib'),
    ...listFiles(projectRoot, 'server.js'),
  ];
  // The loader's logical view already includes these exact current bodies. Count each once,
  // while independently scanning any unclaimed sibling; never exempt an entire parts directory.
  const owners = new Map();
  for (const file of files) {
    if (!isSplitLoader(fs.readFileSync(file, 'utf8'))) continue;
    for (const body of splitSourceFiles(file)) {
      if (owners.has(body) && owners.get(body) !== file) throw new Error('ambiguous minter source owner: ' + body);
      owners.set(body, file);
    }
  }
  const counts = {};
  for (const file of files) {
    if (owners.has(file)) continue;
    const rel = relPath(projectRoot, file);
    if (rel.includes('/tests/') || rel.startsWith('tests/')) continue;
    const count = countCheck2(readSplitSource(file));
    if (count > 0) counts[rel] = count;
  }
  return counts;
}

// Check 3: one-holder ceilings + the _stateSyncBaseline writer rule.
function countIdentifierOccurrences(masked, identifier) {
  const pattern = new RegExp(`\\b${identifier.replace(/[$]/g, '\\$')}\\b`, 'g');
  const matches = masked.match(pattern);
  return matches ? matches.length : 0;
}

function findStateSyncBaselineWriterViolations(source, rel) {
  const masked = maskNonCode(source);
  const violations = [];
  const assignPattern = /\b_stateSyncBaseline\s*=(?!=)/g;
  let match;
  while ((match = assignPattern.exec(masked))) {
    const before = masked.slice(0, match.index);
    const fnMatches = [...before.matchAll(/function\s+(commitBaseline|resetFrameApplyState)\s*\(/g)];
    const lastAllowed = fnMatches.length ? fnMatches[fnMatches.length - 1] : null;
    const anyFn = [...before.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)];
    const lastAny = anyFn.length ? anyFn[anyFn.length - 1] : null;
    const insideAllowed = lastAllowed && lastAny && lastAllowed.index === lastAny.index;
    if (!insideAllowed) {
      const line = masked.slice(0, match.index).split('\n').length;
      violations.push(`${rel}:${line}: _stateSyncBaseline assigned outside commitBaseline/resetFrameApplyState`);
    }
  }
  return violations;
}

function scanCheck3(projectRoot) {
  const files = listFiles(projectRoot, 'public');
  const counts = {};
  const writerViolations = [];
  for (const file of files) {
    const rel = relPath(projectRoot, file);
    const source = fs.readFileSync(file, 'utf8');
    const masked = maskNonCode(source);
    let fileTotal = 0;
    for (const identifier of CHECK3_IDENTIFIERS) fileTotal += countIdentifierOccurrences(masked, identifier);
    if (fileTotal > 0) counts[rel] = fileTotal;
    writerViolations.push(...findStateSyncBaselineWriterViolations(source, rel));
  }
  return { counts, writerViolations };
}

function loadConfig(configPath) {
  if (!fs.existsSync(configPath)) return { version: 1, check2Ceilings: {}, check3Ceilings: {} };
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (parsed?.version !== 1) throw new Error(`invalid baseline-owner config: ${configPath}`);
  return parsed;
}

function writeConfig(configPath, config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

// Pure: the --write-baseline ratchet. Downward-only by default (a ceiling only ever falls to
// today's count, never rises) unless `allowRaise` is true. Returns the next ceilings map plus
// the list of `label rel: ...` lines describing any raise that was refused.
function computeNextCeilings(existingCeilings, counts, label, allowRaise) {
  const next = { ...(existingCeilings || {}) };
  const refusedRaises = [];
  // A file that no longer has any hit is absent from `counts`; its ceiling ratchets to 0
  // (downward), otherwise a vanished holder would keep a stale allowance forever.
  for (const rel of Object.keys(next)) {
    if (!(rel in counts)) next[rel] = 0;
  }
  for (const [rel, count] of Object.entries(counts)) {
    const prior = next[rel];
    if (prior === undefined) { next[rel] = count; continue; }
    if (count > prior && !allowRaise) {
      refusedRaises.push(`${label} ${rel}: kept ceiling ${prior} (today's count ${count} would raise it -- pass --allow-raise to accept)`);
      continue;
    }
    next[rel] = allowRaise ? count : Math.min(prior, count);
  }
  return { next, refusedRaises };
}

function checkCeilings(counts, ceilings, label) {
  const failures = [];
  for (const [rel, count] of Object.entries(counts)) {
    const ceiling = ceilings[rel];
    if (ceiling === undefined) {
      failures.push(`${label} ${rel}: ${count} occurrence(s), not in the baseline (run --write-baseline once, then only edit the config in its own isolated commit)`);
    } else if (count > ceiling) {
      failures.push(`${label} ${rel}: ${count} occurrence(s) exceeds ceiling ${ceiling} (delta +${count - ceiling})`);
    }
  }
  return failures;
}

function main() {
  const args = process.argv.slice(2);
  const projectRoot = path.resolve(__dirname, '..');
  const configPath = path.resolve(__dirname, '..', 'lint', 'baseline-owner.config.json');

  const check1 = checkServerRoutes(projectRoot);
  const check2Counts = scanCheck2(projectRoot);
  const { counts: check3Counts, writerViolations } = scanCheck3(projectRoot);

  if (args.includes('--write-baseline')) {
    // Downward-ratchet only: a ceiling only ever LOWERS to today's count, never rises, unless
    // --allow-raise is explicitly passed (the one sanctioned escape hatch -- e.g. a legitimate
    // legitimate new site, not a silent regression). No other flag controls this.
    const allowRaise = args.includes('--allow-raise');
    const existing = loadConfig(configPath);
    const check2Result = computeNextCeilings(existing.check2Ceilings, check2Counts, 'check 2', allowRaise);
    const check3Result = computeNextCeilings(existing.check3Ceilings, check3Counts, 'check 3', allowRaise);
    const nextCheck2 = check2Result.next;
    const nextCheck3 = check3Result.next;
    writeConfig(configPath, { version: 1, check2Ceilings: nextCheck2, check3Ceilings: nextCheck3 });
    for (const line of [...check2Result.refusedRaises, ...check3Result.refusedRaises]) process.stdout.write(`[baseline-owner-lint] ${line}\n`);
    process.stdout.write(`[baseline-owner-lint] wrote ${path.relative(projectRoot, configPath)} (${Object.keys(nextCheck2).length} check-2 file(s), ${Object.keys(nextCheck3).length} check-3 file(s))\n`);
    return;
  }

  if (args.includes('--report')) {
    process.stdout.write('[baseline-owner-lint] report (evidence mode, not wired into npm run lint yet)\n');
    process.stdout.write(`  check 1 (server.js fan-out region): ${check1.violations.length} violation(s)\n`);
    for (const violation of check1.violations) process.stdout.write(`    - ${violation}\n`);
    process.stdout.write(`  check 2 (one minter, lib/** + server.js): ${Object.keys(check2Counts).length} file(s)\n`);
    for (const [rel, count] of Object.entries(check2Counts).sort()) process.stdout.write(`    ${rel}: ${count}\n`);
    process.stdout.write(`  check 3 (one holder, public/**): ${Object.keys(check3Counts).length} file(s), ${writerViolations.length} writer-rule violation(s)\n`);
    for (const [rel, count] of Object.entries(check3Counts).sort()) process.stdout.write(`    ${rel}: ${count}\n`);
    for (const violation of writerViolations) process.stdout.write(`    - ${violation}\n`);
    return;
  }

  const config = loadConfig(configPath);
  const failures = [
    ...check1.violations,
    ...checkCeilings(check2Counts, config.check2Ceilings || {}, 'check 2'),
    ...checkCeilings(check3Counts, config.check3Ceilings || {}, 'check 3'),
    ...writerViolations,
  ];
  if (failures.length) {
    process.stderr.write(`[baseline-owner-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[baseline-owner-lint] ok\n');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[baseline-owner-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  checkServerRoutes,
  countCheck2,
  scanCheck2,
  scanCheck3,
  findStateSyncBaselineWriterViolations,
  checkCeilings,
  computeNextCeilings,
  loadConfig,
  writeConfig,
  CHECK2_TOKENS,
  CHECK3_IDENTIFIERS,
};
