'use strict';

// Zero-baseline static gate. Every
// scheduler worker job (packages/agent/lib/scheduler-worker-jobs.js) runs in a
// runtime worker that opens the brain read-only (lib/runtime-worker-env.js).
// A direct `brain.<write>(...)` (or an owner-passed `target.<write>(...)`)
// anywhere in the module a job actually executes throws SQLITE_READONLY.
// This test resolves that module set mechanically — parse
// scheduler-worker-jobs.js's own require() targets (level 1), then one level
// of THEIR require() targets (level 2, e.g. memory/conversation-subscriber.js ->
// memory/ctm-context-client.js) — and fails on any write-shaped call
// bound to the brain in that set. No baseline file, no per-violation
// allowlist: only the structural exclusions below (documented, not tunable
// per-finding) keep this from flagging code that is already safe by a
// DIFFERENT, already-reviewed construction.
//
// Unit tier: pure static source parsing, no DB, no brain, no worker.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(MEMDA_ROOT, 'lib', 'scheduler-worker-jobs.js');

// The five structural exclusions: the seam itself, its custom-write
// registry, the cross-process client, and the worker-thread entrypoints
// (which always run with the brain read-write already, by role).
const EXCLUDED_FILES = new Set([
  path.join(MEMDA_ROOT, 'brain.js'),
  path.join(MEMDA_ROOT, 'loops', 'brain-write.js'),
  path.join(MEMDA_ROOT, 'loops', 'brain-custom-writes.js'),
  path.join(MEMDA_ROOT, 'lib', 'parent-brain-owner-client.js'),
  // The shared chunked-write helper's raw-SQL checks would otherwise flag ITS OWN
  // `db.transaction(` implementation (lib/bounded-write.js's runChunkedWriteTransaction) —
  // that is the mechanism a custom write commits each chunk through, not a worker job
  // bypassing brainWrite. Same "seam itself" reasoning as the four exclusions above.
  path.join(MEMDA_ROOT, 'lib', 'bounded-write.js'),
]);
const EXCLUDED_DIR_PREFIXES = [path.join(MEMDA_ROOT, 'workers') + path.sep];

// Files whose direct `brain.<write>(...)` calls are the IMPLEMENTATION of an
// existing packages/agent/workers/brain-owner-worker.js CUSTOM_BRAIN_CALLS entry
// (pre-dating this gate) — the same "runs only inside an already-safe context"
// contract loops/brain-custom-writes.js has, just for a different write than
// commitThinkExtraction. Listed explicitly (not pattern-matched) so adding a
// NEW custom call later requires touching this file, not silently growing
// the exemption.
const CUSTOM_CALL_IMPLEMENTATION_FILES = new Set([
  path.join(MEMDA_ROOT, 'runtime', 'agent-run-shadow-evidence.js'), // agentRunShadowOperation
  path.join(MEMDA_ROOT, 'memory', 'conversation-projection-v2.js'), // applyConversationFeedPage / applyConversationSnapshotPage / finishConversationBootstrap (loops/brain-custom-writes.js, all CUSTOM_BRAIN_CALLS) and the brain owner's own handle (brain.js, migrations); loops/think.js only reads listUnextractedProjection from it
  // This blanket exclusion used to cover ONLY captureWorkflowFollowUpSignal, which
  // hid the file's OTHER ~19 raw-SQL writes from the gate entirely — the ones the live dev
  // instance actually hit via the since-removed 'workflow-routing-suggestions' job calling
  // seedTemplates/evaluateBandit/generateSuggestions/scanRecentReverts directly (not
  // through any custom call). Every raw write in the file is now itself a `_commitXxx`
  // custom-write body (same "runs only inside an already-safe context" contract as every
  // other entry here) reached via brainWrite/CUSTOM_BRAIN_CALLS — see workflow-service.js's
  // own header comment and loops/brain-custom-writes.js's for the callers.
  path.join(MEMDA_ROOT, 'routing', 'workflow-service.js'), // seedTemplates / putWorkflow / evaluateBandit / generateSuggestions / decideSuggestion / recordSignal / launch+decision writes (all _commitXxx)
  path.join(MEMDA_ROOT, 'routing', 'workflow-matcher.js'), // workflowLogMatch
  // activityLogAppend/activityLogMarkRead/activityLogPrune's
  // _commitXxx bodies live here now (moved out of loops/brain-custom-writes.js to avoid a
  // lib/ -> loops/ dependency-lint edge — see lib/activity-log.js's header comment) —
  // same "runs only inside an already-safe context" contract as every other entry here.
  path.join(MEMDA_ROOT, 'lib', 'activity-log.js'), // _commitActivityLogAppend / _commitActivityLogMarkRead / _commitActivityLogPrune
  // These two write to a DIFFERENT sqlite file than the worker's brain
  // connection — never `brain.getDb()` — so the read-only-brain concern this whole gate
  // exists for cannot apply. api-memda.js's feedback/telemetry helpers open their own
  // dedicated TELEMETRY_DB_PATH file (getTelemetryDb()) that this process always opens
  // read-write; coding/workspace-replay.js's transcript-append lock opens its own
  // per-transcript `<path>.append-lock.sqlite`, created and owned by that same code path.
  // Neither is "the implementation of a custom brain call" in the literal sense the other
  // entries here are, but the underlying reviewed guarantee (these raw writes can never
  // hit SQLITE_READONLY against the worker's brain handle) is the same shape.
  path.join(MEMDA_ROOT, 'api-memda.js'), // feedback/telemetry writes — own TELEMETRY_DB_PATH sqlite file, not the brain
  path.join(MEMDA_ROOT, 'coding', 'workspace-replay.js'), // transcript-append lock — own per-transcript sqlite lock file, not the brain
  path.join(MEMDA_ROOT, 'extraction', 'entity-normalizer.js'), // linkKnowledgeToEntities
  path.join(MEMDA_ROOT, 'http', 'model-admin-isolated.js'), // modelAdminRequest
  path.join(MEMDA_ROOT, 'llm', 'provider-error.js'), // recordProviderFailureAlert
  path.join(MEMDA_ROOT, 'llm', 'provider-health-state.js'), // recordProviderHealthStatus / reserveProviderModelCircuitProbe
  path.join(MEMDA_ROOT, 'routing', 'workflow-store-operations.js'), // workflowStoreOperation
]);

// Hub/router files: level-1 because a job case requires them for one or two
// named exports (api-memda.js for telemetry cleanup, coding-orchestrator.js
// for the agent-benchmark/weekly-eval-loop runner), but their OWN require()
// fan-out is the whole app's HTTP/coding surface, not job-specific business
// logic. Their own source is still scanned for direct writes (below); only
// the "one level of transitive requires FROM them" expansion is skipped.
const NO_EXPAND_FILES = new Set([
  path.join(MEMDA_ROOT, 'api-memda.js'),
  path.join(MEMDA_ROOT, 'coding-orchestrator.js'),
]);

// llm/routing-policy.js: reached at level 2 only via llm/provider-backpressure.js's
// lazy `require('./routing-policy')` inside hasUsableFallbackRoute(), which calls
// getPersistedRoutingPolicy({ brain }) -- a PURE read of the stored fallback list
// (no read path regenerates, reconciles or writes).
// The only `brain.<write>(...)` sites the gate would otherwise flag in this file
// (setKv/updateModelRoutingPolicy/setDefaultProviderSelection/replaceModelRoutingPolicyRoutes/
// seedModelRoutingPolicyRoutes) live inside applyDefaultRepair/buildRoutingPolicy(repairDefault)/
// setRoutingPolicySettings/seedFallbackRoutes/setFallbackRoutes/setFallbackPrimary -- none of which
// the worker-job path calls, and every fallback-list writer additionally refuses a read-only brain
// (a scheduler worker job's brain connection is always opened read-only by role). Belt-and-suspenders:
// hasUsableFallbackRoute AND _shouldSkipForProviderBackpressure (scheduler-worker-jobs.js) both wrap
// the call in try/catch, so even a hypothetical future regression here degrades to
// `skip: false`/`backpressure_check_failed`, not a crashed job. The owner-side writers run in
// workers/brain-owner-worker.js's dedicated 'setFallbackPrimary' op and its boot seed (always an RW
// brain by role).
// A Map, not a bare Set, so every entry carries its
// own one-line reachability proof — printed (not just commented) whenever the
// gate actually skips the file, so a passing run still shows its work instead
// of silently trusting a comment nobody re-reads. The `size === 1` assertion
// below means growing this category requires editing THIS file's source, not
// just adding an argument at a call site.
const PROVABLY_UNREACHABLE_WRITE_FILES = new Map([
  [path.join(MEMDA_ROOT, 'llm', 'routing-policy.js'),
    'reached only via llm/provider-backpressure.js\'s hasUsableFallbackRoute(), which calls '
    + 'getPersistedRoutingPolicy({ brain }), a pure read of the stored fallback list; every '
    + 'fallback-list writer in the file refuses a read-only brain, which a scheduler worker\'s '
    + 'connection always is. Also double-guarded by try/catch at both call sites.'],
]);

// embeddings.js used to sit in CUSTOM_CALL_IMPLEMENTATION_FILES wholesale,
// which hid `_ensureVecTableForModel`'s direct `CREATE VIRTUAL TABLE` (reached from
// autoSelectProvider() inside init() — the deferred:embeddings-init boot job on a
// read-only worker; a dev worker failed with SQLITE_READONLY until it was fixed). For files
// here, raw-SQL writes are allowed ONLY inside a top-level function whose name starts
// with `_commit` (owner-side by construction via _writeEmbeddingsCustom /
// CUSTOM_BRAIN_CALLS); any other raw write in the file is a finding.
const COMMIT_SCOPED_FILES = new Set([
  path.join(MEMDA_ROOT, 'embeddings.js'), // _commitEnsureEmbeddingSchema / _commitEmbeddingUpsertBatch / _commitDeleteEmbeddingsForModel / _commitDeleteEmbeddingsForEntity / _commitPruneOrphanBatch (+ their _commit* helpers)
  path.join(MEMDA_ROOT, 'embeddings', 'backfill-embed-v2.js'), // _commitEnsureEmbedWaitSchema / _commitCreateEmbedWaitTable / _commitEmbedWaitRecord / _commitEmbedWaitClear / _commitEmbeddingLegacyInt8Upsert, all reached via its _writeCustom (owner-routed, CUSTOM_BRAIN_CALLS embeddingCas*)
  path.join(MEMDA_ROOT, 'embeddings', 'cas-cutover.js'), // _commitRetireLegacyBatch, reached via its _writeCustom (owner-routed, CUSTOM_BRAIN_CALLS embeddingCasRetireLegacy); the file is a level-2 target because loops/backfill.js (a scheduler job module) requires it for the read-switch state
]);

// Top-level `function _commitXxx(` ... `}` (column-0 close) line ranges, 1-based inclusive.
function commitFunctionRanges(source) {
  const lines = source.split('\n');
  const ranges = [];
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    if (open === null) {
      if (/^(?:async\s+)?function\s+_commit[A-Za-z0-9_]*\s*\(/.test(lines[i])) open = i + 1;
    } else if (lines[i] === '}') {
      ranges.push([open, i + 1]);
      open = null;
    }
  }
  return ranges;
}

function isExcluded(file) {
  if (EXCLUDED_FILES.has(file)) return true;
  if (CUSTOM_CALL_IMPLEMENTATION_FILES.has(file)) return true;
  if (PROVABLY_UNREACHABLE_WRITE_FILES.has(file)) {
    console.warn(`[worker-job-direct-write-gate] skipping ${path.relative(MEMDA_ROOT, file)}: ${PROVABLY_UNREACHABLE_WRITE_FILES.get(file)}`);
    return true;
  }
  return EXCLUDED_DIR_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function resolveRequireTarget(fromFile, spec) {
  if (!spec.startsWith('.')) return null; // node_modules / builtins
  const base = path.dirname(fromFile);
  const resolved = path.resolve(base, spec);
  const candidates = [resolved, `${resolved}.js`, path.join(resolved, 'index.js')];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* expected: candidate path does not exist — try the next require-resolution shape (bare, .js, index.js) */ }
  }
  return null;
}

// Comments/strings masked with same-length whitespace so line numbers in
// reported findings still line up with the real file.
function maskStringsAndComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      let j = i;
      while (j < n && source[j] !== '\n') { out += ' '; j += 1; }
      i = j;
      continue;
    }
    if (ch === '/' && next === '*') {
      let j = i;
      while (j < n && !(source[j] === '*' && source[j + 1] === '/')) {
        out += source[j] === '\n' ? '\n' : ' ';
        j += 1;
      }
      out += '  ';
      i = j + 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      out += ' ';
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') { out += '  '; j += 2; continue; }
        out += source[j] === '\n' ? '\n' : ' ';
        j += 1;
      }
      out += ' ';
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractRequireSpecs(source) {
  const specs = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(source))) specs.push(m[1]);
  return specs;
}

function resolveJobModuleSet() {
  const entrySource = fs.readFileSync(ENTRY, 'utf8');
  const level1 = new Set();
  for (const spec of extractRequireSpecs(entrySource)) {
    const resolved = resolveRequireTarget(ENTRY, spec);
    if (resolved && resolved.startsWith(MEMDA_ROOT) && !isExcluded(resolved)) level1.add(resolved);
  }
  const level2 = new Set();
  for (const file of level1) {
    if (NO_EXPAND_FILES.has(file)) continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const spec of extractRequireSpecs(source)) {
      const resolved = resolveRequireTarget(file, spec);
      if (resolved && resolved.startsWith(MEMDA_ROOT) && !isExcluded(resolved)) level2.add(resolved);
    }
  }
  // The entry module itself is part of the set: its own `case '<job>':` bodies are where a
  // job calls `brain.<write>()` directly. It used to be scanned only through its require()
  // targets, so `brain.runBrainRetention()` in the 'brain-retention' case (a no-op that threw
  // SQLITE_READONLY inside every swallowed per-table catch for months) was never visible.
  return new Set([ENTRY, ...level1, ...level2]);
}

// Verb list per the inventory grep, plus a same-case-letter
// (or bare) suffix requirement so `target.startsWith(` / `x.replace(` never
// false-positive on unrelated String/Array methods that happen to share a
// verb prefix — a real brain.js export is always exactly the verb or
// verb+CamelCase (insertMemory, setKv, startTrainingRun, ...), never
// verb+lowercase (startsWith, replaceAll's inner call chains, etc).
// Gate hardening: earlier missed cases slipped past this gate because
// WRITE_VERBS had no archive/decay/link-via-custom-call/backfill/retention verb —
// extended as the gate was hardened. Kept as a verb list (not a
// baseline/allowlist): each addition below was checked against the resolved module
// set and any READ method it matched got a narrower pattern (see the exclusions
// this test file already carries), not an exception here.
const WRITE_VERBS = '(insert|update|upsert|set|mark|delete|record|save|supersede|answer|append|link|increment|clear|prune|retract|create|replace|add|remove|apply|promote|write|consolidat|refresh|start|finish|complete|archive|decay|backfill|runBrainRetention|runRetention|optimi[sz]e|reclaim|purge|sweep|rotate|reset|touch|bump|assign|attach|detach|merge|split|migrate|seed|store|persist|flush|enqueue|dequeue|ack|dismiss|resolve|snooze|schedule|cancel|retry)';
const WRITE_CALL_RE = new RegExp(`\\b(brain|target)\\.${WRITE_VERBS}([A-Z][A-Za-z0-9]*)?\\(`, 'g');
// Bracket dispatch (`brain['method'](` / `target['method'](`) is invisible to
// WRITE_CALL_RE above for TWO reasons: it's not a `.` access, AND
// maskStringsAndComments blanks the quoted method name itself (it can't tell "a
// string used as a property key" from "arbitrary string content") — so this check
// (below, in findDirectWrites) reads the RAW source for the quoted identifier, same
// as the `.prepare(`/`.exec(` checks already do for the same reason. Deliberate gate
// evasion by bracket dispatch: loops/backfill.js's `brain['setKv'](...)`
// sailed through undetected before this.
const BRACKET_WRITE_CALL_RE = new RegExp(`\\b(brain|target)\\[(['"])${WRITE_VERBS}([A-Z][A-Za-z0-9]*)?\\2\\]\\(`, 'g');

// Raw SQL is invisible to WRITE_CALL_RE above —
// `db.prepare('UPDATE …').run()`, `db.exec(…)`, `db.transaction(…)`, and
// `runChunkedWriteTransaction(…)` never touch `brain.<verb>(` or `target.<verb>(`, so a
// worker job that runs raw SQL against its read-only handle sailed through the gate while
// failing live with `write_forbidden` / `attempt to write a readonly database` (dedup,
// workflow-service/workflow-matcher, embeddings.init's DDL). These
// three checks are syntactic, on the same comment/string-masked source WRITE_CALL_RE scans:
//  - `.prepare(` whose first argument (template or quoted, trimmed, case-folded) starts
//    with a write-shaped SQL verb (INSERT/UPDATE/DELETE/REPLACE/CREATE/DROP/ALTER, or a
//    PRAGMA assignment) — a bare SELECT/PRAGMA-read `.prepare(` is not a write and is not
//    flagged.
//  - `.exec(` / `.transaction(` on ANY receiver — over-broad by identifier name on purpose
//    (a database handle is never named consistently enough to pattern-match safely), but
//    every resolved file in this module set is memda business logic, not a grab-bag of
//    unrelated `.exec`/`.transaction`-shaped APIs, and the existing file-level exclusions
//    below are exactly where a real false positive would need to be reasoned about.
//  - `runChunkedWriteTransaction(` — the bounded-write helper (lib/bounded-write.js) that
//    wraps N/chunkSize local `db.transaction()` calls; same reasoning as `.transaction(`.
const SQL_WRITE_VERB_RE = /^\s*(insert|update|delete|replace|create|drop|alter|pragma\s+\w+\s*=)/i;

// Line number for an absolute character offset into `source` (1-based, matching the rest
// of this file's `line: idx + 1` convention).
function lineAt(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === '\n') line += 1;
  return line;
}

function findDirectWrites(file) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskStringsAndComments(source);
  const findings = [];

  // `.prepare(` can open a SINGLE- or MULTI-line quoted/template SQL string — masking
  // blanks that string out, so this check reads the REAL (unmasked) source right after
  // `.prepare(` to see the actual SQL verb, rather than per-line like the checks below.
  // `.exec(`/`.transaction(`/`runChunkedWriteTransaction(` never need to look inside a
  // string, so they stay on the masked source (skips matches inside comments/strings).
  {
    const re = /\.prepare\(\s*(['"`])/g;
    let m;
    while ((m = re.exec(source))) {
      // Skip a `.prepare(` that only appears here because it's quoted inside a STRING or
      // written inside a // or /* */ COMMENT (e.g. this very file's own code-quoting
      // comments) — maskStringsAndComments blanks exactly those spans, so if the masked
      // text doesn't have `.prepare(` at this same offset, the raw match was inside one.
      if (!masked.startsWith('.prepare(', m.index)) continue;
      const quote = m[1];
      const bodyStart = m.index + m[0].length;
      const closeIdx = quote === '`'
        ? source.indexOf('`', bodyStart) // no interpolation-escaping needed: every SQL
          // template literal in this codebase is a plain string body, never ${} nested
          // backticks — a literal indexOf is exact and avoids re-implementing a JS
          // template-literal scanner here.
        : source.indexOf(quote, bodyStart);
      const body = source.slice(bodyStart, closeIdx >= 0 ? closeIdx : bodyStart + 200);
      if (SQL_WRITE_VERB_RE.test(body)) {
        findings.push({ line: lineAt(source, m.index), method: `prepare(${body.trim().slice(0, 40)}...)` });
      }
    }
  }

  // `.exec(` alone also matches RegExp.prototype.exec(text) — idiomatically called with a
  // variable/expression, never a literal SQL string. A real db.exec() call always takes a
  // raw-SQL string/template literal argument, so require the very next non-whitespace
  // character after `(` to open one — this is what separates `db.exec('BEGIN')` from
  // `SOME_RE.exec(text)` without needing to track identifier names at all. Checked against
  // the RAW source (like `.prepare(` above, not `masked`): masking blanks the opening quote
  // character itself, which is exactly the character this check needs to see.
  {
    const execRe = /\.exec\(\s*['"`]/g;
    let m;
    while ((m = execRe.exec(source))) {
      if (!masked.startsWith('.exec(', m.index)) continue; // same comment/string guard as .prepare( above
      findings.push({ line: lineAt(source, m.index), method: 'exec(...)' });
    }
  }

  // Bracket dispatch (`brain['method'](` / `target['method'](`) — checked against the
  // RAW source like `.prepare(`/`.exec(` above, for the same reason: masking blanks the
  // quoted method name itself. Guarded against the masked text at the SAME index still
  // starting with `brain[`/`target[` so a match inside a comment/string is skipped.
  {
    let m;
    while ((m = BRACKET_WRITE_CALL_RE.exec(source))) {
      if (!masked.startsWith(`${m[1]}[`, m.index)) continue;
      const method = `${m[3]}${m[4] || ''}`;
      findings.push({ line: lineAt(source, m.index), method });
    }
  }

  const maskedLines = masked.split('\n');
  maskedLines.forEach((line, idx) => {
    let m;
    const writeCallRe = new RegExp(WRITE_CALL_RE.source, 'g');
    while ((m = writeCallRe.exec(line))) {
      findings.push({ line: idx + 1, method: m[0].slice(m[0].indexOf('.') + 1, -1) });
    }
    const transactionRe = /\.transaction\(/g;
    while ((m = transactionRe.exec(line))) findings.push({ line: idx + 1, method: 'transaction(...)' });
    const chunkedRe = /\brunChunkedWriteTransaction\(/g;
    while ((m = chunkedRe.exec(line))) findings.push({ line: idx + 1, method: 'runChunkedWriteTransaction(...)' });
  });
  if (COMMIT_SCOPED_FILES.has(file)) {
    const ranges = commitFunctionRanges(source);
    const inCommit = (line) => ranges.some(([a, b]) => line >= a && line <= b);
    return findings.filter((f) => !inCommit(f.line)).sort((a, b) => a.line - b.line);
  }
  return findings.sort((a, b) => a.line - b.line);
}

describe('worker-job direct-write gate: zero direct brain writes in the scheduler job module set', () => {
  it('PROVABLY_UNREACHABLE_WRITE_FILES stays a single, explicit, reviewed exclusion', () => {
    // This category cannot grow silently — a second
    // entry means editing THIS assertion, which means editing this file's
    // source (not just adding an argument at some call site elsewhere).
    assert.equal(PROVABLY_UNREACHABLE_WRITE_FILES.size, 1,
      `PROVABLY_UNREACHABLE_WRITE_FILES grew to ${PROVABLY_UNREACHABLE_WRITE_FILES.size} entries — ` +
      'each one needs its own reachability proof reviewed, not just an entry added here');
  });

  it('every module a scheduler worker job requires (mechanically resolved, one level transitive) routes writes through brainWrite — zero findings', () => {
    const files = [...resolveJobModuleSet()].sort();
    assert.ok(files.length > 10, 'sanity: the resolved module set looks too small — check resolveJobModuleSet()');
    const report = [];
    for (const file of files) {
      for (const finding of findDirectWrites(file)) {
        report.push(`${path.relative(MEMDA_ROOT, file)}:${finding.line}: ${finding.method}`);
      }
    }
    assert.deepEqual(report, [], `direct brain writes found outside brainWrite:\n${report.join('\n')}`);
  });
});
