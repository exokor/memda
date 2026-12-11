'use strict';
const { sessionToBenchmark } = require('./benchmark-generator');
const { brainWrite } = require('../../loops/brain-write');
const { appendGeneratedCases, loadCodingAgentCatalog } = require('./catalog-store');

// mineAndGenerate takes `brain` via a caller-supplied
// parameter (its own unit tests pass a lightweight mock) — route through
// brainWrite only when the caller's `brain` IS the real singleton.
const _realBrain = require('../../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

const MAX_PER_WEEK_DEFAULT = 5;
const MIN_SIGNIFICANCE = 0.7;

/**
 * Load the IDs already occupied by the MERGED coding-agent catalog: the
 * reviewed public seeds plus this machine's generated private additions.
 *
 * A malformed generated catalog propagates as a typed private-store error
 * instead of being read as "nothing mined yet" — that would re-generate cases
 * that already exist and then append duplicates beside them.
 *
 * @param {{dataDir?: string, catalogPath?: string}} [options]
 * @returns {Set<string>}
 */
function loadExistingIds(options = {}) {
  const ids = new Set();
  for (const b of loadCodingAgentCatalog(options)) ids.add(b.id);
  return ids;
}

/**
 * Count how many benchmarks were generated in the current week (Mon-Sun).
 * Checks created_at timestamps of recently converted sessions.
 * @param {object} brain
 * @returns {number}
 */
function countGeneratedThisWeek(brain) {
  const now = new Date();
  // Get Monday 00:00 of the current week
  const day = now.getDay();
  const diffToMonday = day === 0 ? 6 : day - 1;
  const monday = new Date(now);
  monday.setDate(now.getDate() - diffToMonday);
  monday.setHours(0, 0, 0, 0);
  const weekStart = monday.toISOString();

  // Query sessions that were already converted (benchmark_generated = 1)
  // and created this week. This is approximate — we use created_at as proxy
  // since we don't track "converted_at" separately.
  const sessions = brain.getCodingSessions({ minSignificance: MIN_SIGNIFICANCE, limit: 200 });
  return sessions.filter(s => s.benchmark_generated && s.created_at >= weekStart).length;
}

/**
 * Pick a balanced subset of candidates across classified_type categories.
 * Distributes evenly, cycling through types until budget is exhausted.
 * @param {Array} candidates - session objects
 * @param {number} budget - max to pick
 * @returns {Array}
 */
function pickBalanced(candidates, budget) {
  if (candidates.length <= budget) return candidates;

  // Group by classified_type
  const groups = {};
  for (const c of candidates) {
    const type = c.classified_type || 'unknown';
    if (!groups[type]) groups[type] = [];
    groups[type].push(c);
  }

  const picked = [];
  const types = Object.keys(groups);
  let round = 0;

  while (picked.length < budget) {
    let addedAny = false;
    for (const type of types) {
      if (picked.length >= budget) break;
      if (round < groups[type].length) {
        picked.push(groups[type][round]);
        addedAny = true;
      }
    }
    if (!addedAny) break;
    round++;
  }

  return picked;
}

/**
 * Mine high-significance coding sessions and generate benchmarks.
 *
 * @param {object} brain - Brain module instance
 * @param {object} opts
 * @param {boolean} opts.dryRun - If true, don't write files or mark sessions
 * @param {number} opts.maxPerWeek - Weekly cap (default 5)
 * @param {string} [opts.dataDir] - Test seam: private store data-directory root
 * @param {string} [opts.catalogPath] - Test seam: explicit private catalog file
 * @returns {{ candidates: Array, generated: Array, skipped: Array }}
 */
async function mineAndGenerate(brain, { dryRun = false, maxPerWeek = MAX_PER_WEEK_DEFAULT, dataDir, catalogPath } = {}) {
  // 1. Check weekly budget
  const usedThisWeek = countGeneratedThisWeek(brain);
  const remaining = Math.max(0, maxPerWeek - usedThisWeek);

  if (remaining === 0) {
    return { candidates: [], generated: [], skipped: [], reason: 'weekly cap reached' };
  }

  // 2. Get high-significance unconverted sessions
  const sessions = brain.getCodingSessions({ minSignificance: MIN_SIGNIFICANCE, limit: 100 });
  const unconverted = sessions.filter(s => !s.benchmark_generated);

  if (unconverted.length === 0) {
    return { candidates: [], generated: [], skipped: [], reason: 'no unconverted sessions' };
  }

  // 3. Group by classified_type, pick balanced subset
  const candidates = pickBalanced(unconverted, remaining);

  // 4. Generate benchmarks
  const existingIds = loadExistingIds({ dataDir, catalogPath });
  const generated = [];
  const skipped = [];

  for (const session of candidates) {
    const benchmark = sessionToBenchmark(session, existingIds);
    if (benchmark) {
      generated.push(benchmark);
      existingIds.add(benchmark.id);
    } else {
      skipped.push({ id: session.id, reason: 'duplicate' });
    }
  }

  // 5. Persist if not dry-run
  if (!dryRun && generated.length > 0) {
    // Append the generated cases to THIS MACHINE's generated private store only
    // The reviewed public seed is never a write target, so
    // harvested user sessions can never reach a shipped catalog. Marking runs
    // only after the append succeeded, so an unpersisted case is never marked
    // converted.
    appendGeneratedCases('coding-agent', generated, { dataDir, catalogPath });

    // Mark sessions as converted
    for (const session of candidates) {
      // Only mark if benchmark was actually generated (not skipped)
      if (generated.some(b => b.sourceSessionId === session.session_id)) {
        await _write(brain, 'markBenchmarkGenerated', session.id);
      }
    }
  }

  return { candidates, generated, skipped };
}

/**
 * CLI entry point (mode: node runtime/evaluation/session-miner.js [--dry-run] [--max N]).
 * Extracted verbatim from the old eval/session-miner.js main block; `--max`
 * still defaults to the module's own MAX_PER_WEEK_DEFAULT (5), never a new value.
 */
function runCli() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const maxPerWeek = (() => {
    const idx = args.indexOf('--max');
    return idx >= 0 && args[idx + 1] ? parseInt(args[idx + 1], 10) : MAX_PER_WEEK_DEFAULT;
  })();

  (async () => {
    // Initialize brain
    let brain;
    try {
      brain = require('../../brain');
      brain.ensureDb();
    } catch (err) {
      console.error('Failed to initialize brain:', err.message);
      process.exit(1);
    }

    console.log(`Session Miner ${dryRun ? '(DRY RUN)' : ''}`);
    console.log(`  Max per week: ${maxPerWeek}`);
    console.log('');

    const result = await mineAndGenerate(brain, { dryRun, maxPerWeek });

    if (result.reason) {
      console.log(`Skipped: ${result.reason}`);
      return;
    }

    console.log(`Candidates: ${result.candidates.length}`);
    console.log(`Generated:  ${result.generated.length}`);
    console.log(`Skipped:    ${result.skipped.length}`);

    if (result.generated.length > 0) {
      console.log('\nGenerated benchmarks:');
      for (const b of result.generated) {
        console.log(`  - ${b.id} [${b.classifiedType}] ${b.difficulty} (${b.complexityIndicator} files)`);
        if (b.expectedDiff) console.log(`    has golden diff: ${b.expectedDiff.length} chars`);
      }
    }

    if (result.skipped.length > 0) {
      console.log('\nSkipped:');
      for (const s of result.skipped) {
        console.log(`  - ${s.id}: ${s.reason}`);
      }
    }
  })().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

if (require.main === module) runCli();

module.exports = { runCli, mineAndGenerate };
