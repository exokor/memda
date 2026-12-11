'use strict';

/**
 * test:perf:imports — Item C of testing deep-dive.
 *
 * Times each test file's import-only phase. A slow import (e.g. a
 * test that requires brain.js, which initializes the full SQLite
 * schema; or a test that requires chat.js, which pulls in 200 deps)
 * dominates suite runtime even if the test itself is fast.
 *
 * Run: node packages/agent/tests/run-perf-imports.js
 *
 * Reports: top 20 slowest imports, plus aggregate stats. Sorted
 * descending. ≥500ms is flagged "SLOW", ≥1500ms is "VERY SLOW".
 *
 * Strategy: spawn `node -e "console.time('i'); require('./test'); console.timeEnd('i')"`
 * per test file, capture the timing. Hermetic env (tmp HOME + scrubbed
 * keys) matches the standard test runner.
 *
 * Mirrors OpenClaw's `pnpm test:perf:imports`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SLOW_MS = 500;
const VERY_SLOW_MS = 1500;
const TOP_N = 20;

function listAllTestFiles() {
  const out = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.test.js')) out.push(full);
    }
  }
  walk(path.join(ROOT, 'tests'));
  walk(path.join(ROOT, 'test'));
  return out;
}

function timeImport(testFile) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-perf-home-'));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-perf-data-'));
  const env = {
    ...process.env,
    HOME: tmpHome,
    MEMDA_DATA_DIR: tmpData,
    MEMDA_NOTIFICATIONS: '0',
  };
  // Scrub LLM API keys (matches run-hermetic.js)
  for (const k of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY',
    'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_REFRESH_TOKEN',
  ]) {
    delete env[k];
  }
  const start = Date.now();
  const r = spawnSync(
    process.execPath,
    ['-e', `try { require(${JSON.stringify(testFile)}); } catch (e) { /* tolerate import-time errors */ }`],
    { env, encoding: 'utf8', timeout: 30000 }
  );
  const elapsed = Date.now() - start;
  // Cleanup tmp dirs
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  return { ms: elapsed, status: r.status, signal: r.signal };
}

function main() {
  const files = listAllTestFiles();
  process.stdout.write(`[run-perf-imports] Timing ${files.length} test files...\n\n`);

  const results = [];
  let n = 0;
  for (const file of files) {
    n++;
    const result = timeImport(file);
    results.push({ file: path.relative(ROOT, file), ...result });
    if (n % 10 === 0) {
      process.stdout.write(`  ... ${n}/${files.length}\n`);
    }
  }

  // Sort by ms descending
  results.sort((a, b) => b.ms - a.ms);

  process.stdout.write('\n=== Top ' + TOP_N + ' slowest imports ===\n');
  for (const r of results.slice(0, TOP_N)) {
    const tag = r.ms >= VERY_SLOW_MS ? '🔴 VERY SLOW' :
                r.ms >= SLOW_MS ? '🟡 SLOW     ' :
                '✓          ';
    process.stdout.write(`${tag}  ${String(r.ms).padStart(5)}ms  ${r.file}\n`);
  }

  const total = results.reduce((s, r) => s + r.ms, 0);
  const slow = results.filter((r) => r.ms >= SLOW_MS).length;
  const verySlow = results.filter((r) => r.ms >= VERY_SLOW_MS).length;
  const median = results[Math.floor(results.length / 2)]?.ms || 0;
  const p95 = results[Math.floor(results.length * 0.05)]?.ms || 0;

  process.stdout.write(`\n=== Stats ===\n`);
  process.stdout.write(`Total: ${total}ms across ${results.length} files\n`);
  process.stdout.write(`Median: ${median}ms\n`);
  process.stdout.write(`p95: ${p95}ms\n`);
  process.stdout.write(`Slow (≥${SLOW_MS}ms): ${slow}\n`);
  process.stdout.write(`Very slow (≥${VERY_SLOW_MS}ms): ${verySlow}\n`);

  // Exit non-zero if there are very-slow imports — useful for CI gating
  if (process.env.MEMDA_PERF_FAIL_ON_VERY_SLOW === '1' && verySlow > 0) {
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { listAllTestFiles, timeImport };
