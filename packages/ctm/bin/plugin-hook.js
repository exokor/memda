#!/usr/bin/env node
'use strict';
// The generic BEFORE-EDIT (PreToolUse) dispatcher. It
// replaces the hard-coded `repo-scope` guard: instead of core knowing any ownership rule, it reads
// each configured plugin's static `memda.hooks.preToolUse` declaration and requires only that one
// module, calling its `decide(payload, ctx)`. Core ships no contribution itself, so with no plugin
// this bin prints nothing.
//
// Both provider payloads arrive on stdin as one JSON object and are judged by ONE implementation:
//   * Claude — `bin/claude-hook.js <PORT> plugin-pre-tool-use` reads stdin and calls runPreToolUse().
//   * Codex  — this bin run directly through the CTM shim: `node plugin-hook.js [PORT] PreToolUse`.
//
// Output contract (both providers read `permissionDecision` from PreToolUse stdout), unchanged from
// the guard it replaces:
//   * a contribution returns `{ decision: 'deny', reason }`     -> EXACTLY one deny line + '\n';
//     the first deny in config order wins.
//   * anything else — a missing module, a throw, a non-object return, a Promise, a malformed or
//     oversized payload, or no contributions — prints NOTHING and exits 0. Fail open: tooling never
//     blocks coding.

// A hostile or merely huge tool input is not worth parsing: past this the bin stays silent (fail
// open) rather than spend the provider's whole hook budget. Matches the sibling bridges' bound.
const MAX_STDIN_CHARS = 7200000;

// The core-dir fallback is read through the ONE flag module (tools/flag-lint.js): `process.env.*`
// then lives in lib/env-flags.js, never at this call site. Same helper shape the sibling
// bin/claude-hook.js uses. Empty/unset still resolves to null below (a contribution with no core
// dir falls back to its own walk).
const { strFlag: flagString } = require('../lib/env-flags');

/** The PreToolUse deny wire, byte-identical in shape to the guard it replaces. */
function denyLine(reason) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: String(reason),
    },
  });
}

/** The plugin host, or null when this install ships none (a runtime-only layout) — fail open. */
function loadHost() {
  try {
    return require('@memda/shared/plugin-host');
  } catch {
    return null; // expected: no packages/shared at runtime -> the dispatcher is inert
  }
}

/** The CTM data dir (the ctx a contribution reads the workspace from), or undefined if unavailable. */
function safeDataDir() {
  try {
    return require('../lib/data-dir').getDataDir();
  } catch {
    return undefined; // expected: a layout without the helper still lets a contribution run
  }
}

/**
 * Run every contribution over one RAW PreToolUse payload. `deps` is fully injectable for tests.
 *
 * @param {string} raw                 the PreToolUse JSON text read from stdin
 * @param {{ provider?: string, contributions?: Array, dataDir?: string, coreDir?: string,
 *           requireFn?: Function }} [deps]
 */
function runPreToolUse(raw, { provider = 'claude', contributions, dataDir, coreDir, requireFn } = {}) {
  const text = typeof raw === 'string' ? raw : '';
  if (text.length > MAX_STDIN_CHARS) return; // a hostile/huge payload is not worth parsing — fail open
  let payload;
  try { payload = JSON.parse(text); }
  catch { return; /* expected: a malformed payload is ignored — fail open */ }

  let host = null;
  let list = contributions;
  if (!list) {
    host = loadHost();
    if (!host) return; // expected: no plugin host -> silent allow
    try { list = host.listHookContributions(); }
    catch { return; /* expected: a broken config contributes no hooks — fail open */ }
  }
  if (!Array.isArray(list) || list.length === 0) return;

  // Give out-of-tree contributed modules the way back to core, exactly as the load path does before
  // requiring a plugin's main module.
  if (host && typeof host.ensureCoreDirExported === 'function') {
    try { host.ensureCoreDirExported(); }
    catch { /* expected: worst case the module's own core-dir walk reports it */ }
  }
  const resolveModule = typeof requireFn === 'function' ? requireFn : require;
  const seenWarnings = new Set();
  const warn = (line) => {
    const message = String(line);
    if (seenWarnings.has(message)) return; // one deduped stderr line per distinct message
    seenWarnings.add(message);
    process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
  };
  const ctx = {
    provider,
    dataDir: dataDir !== undefined ? dataDir : safeDataDir(),
    coreDir: coreDir !== undefined ? coreDir : (flagString('MEMDA_CORE_DIR', '') || null),
    warn,
  };

  for (const contribution of list) {
    if (!contribution || typeof contribution.module !== 'string') continue;
    let mod;
    try { mod = resolveModule(contribution.module); }
    catch { continue; /* expected: a missing contributed module is "no opinion" */ }
    if (!mod || typeof mod.decide !== 'function') continue;
    let result;
    try { result = mod.decide(payload, ctx); }
    catch { continue; /* expected: a throwing contribution is "no opinion", never a block */ }
    if (result && typeof result.then === 'function') continue; // a Promise is "no opinion" (sync contract)
    if (result && result.decision === 'deny' && typeof result.reason === 'string') {
      process.stdout.write(`${denyLine(result.reason)}\n`);
      return; // the first deny in config order wins
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const event = args[args.length - 1];
  if (event !== 'PreToolUse') return; // this bin only serves the PreToolUse event
  let raw = '';
  let oversized = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (oversized) return;
    if (raw.length + chunk.length > MAX_STDIN_CHARS) { oversized = true; raw = ''; return; }
    raw += chunk;
  });
  process.stdin.on('end', () => {
    if (oversized) return;
    runPreToolUse(raw, { provider: 'codex' });
  });
  process.stdin.resume();
}

if (require.main === module) main();

module.exports = { main, runPreToolUse, denyLine };
