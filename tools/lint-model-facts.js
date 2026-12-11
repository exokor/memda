#!/usr/bin/env node
'use strict';

// Makes the refactor's two invariants a commit-time gate instead of a
// promise. Same CLI/config shape as the repo's other ratchet lints (tools/silent-catch-lint.js,
// tools/env-mutation-lint.js, tools/dangling-global-lint.js): exit 1 with one `file:line: reason`
// per violation, `--report` prints the allowlists + a clean inventory and always exits 0.
//
//   node tools/lint-model-facts.js            # exit 1 on any violation
//   node tools/lint-model-facts.js --report   # print inventory, exit 0
//
// Test override (mirrors CTM_SILENT_CATCH_LINT_ROOT / DANGLING_GLOBAL_LINT_ROOT): set
// LINT_MODEL_FACTS_ROOT to scan a fixture tree instead of the real repo root.
//
// -----------------------------------------------------------------------------------------
// (no literal windows) -- three sub-checks:
//
//   (a) BANNED IDENTIFIERS. `DEFAULT_CONTEXT_WINDOW`, `KNOWN_MODEL_CONTEXT_WINDOWS`,
//       `ctxWindowForModel`, `_effectiveCtxWindow` are the retired static-window symbol
//       names the refactor deleted. These are distinctive enough (zero legitimate collisions
//       anywhere else in either tree) that this check runs at FULL WIDTH: every non-test
//       *.js file under packages/agent/ and under packages/ctm/{lib,server.js,workers}.
//
//   (b) BARE NUMERIC LITERAL. `200000`/`1000000` (and their `_`-separated spellings) are
//       NOT scanned at that same full width -- a literal width scan was tried first and
//       produces dozens of unrelated false positives across both trees (byte/row retention
//       caps, buffer limits, timestamp ordinal multipliers, cost-in-microdollars rounding,
//       an unrelated `crypto.randomInt(100000, 1000000)`, etc. -- none of them a
//       context-window regression). The literal ban is scoped instead to the model-facts /
//       model-registry resolver's own curated file list (G2_LITERAL_SCAN_FILES below),
//       since a reintroduced hardcoded window can only matter on that code path (the resolver
//       check below is the one that widened to full-width -- it does not need the literal-shaped
//       scope, since its match is the decision-identifier READ, not a bare number). The two
//       allowlisted homes (G2_LITERAL_ALLOWLIST_FILES) are exempt unconditionally.
//
//   (c) CATALOG KEYS. `maxContextTokens:`/`costPer1mInput:`/`costPer1mOutput:` are banned
//       as object keys inside `SUPPORTED_MODEL_CATALOG` in packages/agent/llm/supported-models.js
//       specifically (the bundled catalog literal these were stripped from).
//
// (resolver monopoly) -- FULL WIDTH (a curated 7-file universe was tried first and a new
// bypass resolver in any other file passed silently). The scan walks every non-test *.js file
// under packages/agent/ (same
// exclusions as the full-width walk: tests*/docs/node_modules), outside
// packages/agent/lib/usage.js, packages/agent/lib/model-facts.js and packages/agent/lib/model-facts-core.js (all
// three fully exempt -- they ARE the resolver).
//
// A READ is:
//   - a property-access `<expr>.max_context_tokens` / `.maxContextTokens` /
//     `.context_window` (including optional chaining, `<expr>?.identifier`);
//   - an object-destructuring binding `{ ...max_context_tokens... } = <expr>` /
//     `{ ...maxContextTokens... }` / `{ ...context_window... }` (including a renamed
//     binding, `{ context_window: contextWindow } = row`) -- found via brace-matching:
//     any `{...}` block whose matched closing brace is followed by a bare `=` (not `==`)
//     is treated as a destructuring target, and any decision identifier appearing anywhere
//     inside that block (including nested) counts as a read of it.
// A READ is NOT: an object-literal key (`max_context_tokens: value` where the enclosing
// `{...}` is a VALUE, not an assignment target -- i.e. its closing brace is not followed by
// `=`), a SQL/DDL/column name inside a string or template literal (maskNonCode strips these
// before matching), an assignment where the property access is the LHS (`x.max_context_tokens
// = ...`), or a comment.
//
// Allowlist is explicit, at file or per-named-function granularity (never by line range):
//   - EXEMPT (whole file, unconditionally): lib/usage.js, lib/model-facts.js,
//     lib/model-facts-core.js -- these are the resolver itself.
//   - PASS-THROUGH (whole file allowed): lib/model-registry-public-row.js,
//     llm/coding-availability.js -- both are
//     projection helpers whose entire job is passing a resolved value through.
//   - WHOLE-FILE, one-time backfill (G4_WHOLE_FILE_BACKFILL_FILES): brain/migrations.js --
//     migration 64/66's model_registry -> model_facts backfill and the seed loader read
//     max_context_tokens/context_window to POPULATE the table, never to make a runtime
//     decision; the migration bodies are numbered object-literal keys (`64: (d) => {}`),
//     not named functions, so a per-function entry isn't expressible (the documented
//     "else whole-file" fallback).
//   - FUNCTION-SCOPED (only named functions allowed; every other read in the file is a
//     violation): llm/supported-models.js, brain/models.js, http/model-admin.js,
//     llm/model-catalog/parts/03-manifest-models.js (moved projection helper),
//     packages/shared/storage/pg-backend.js, coding-orchestrator.js, context/compactor.js,
//     plugins/model-catalog.js, brain/conversation.js, coding/loop/create-run.js -- see
//     G4_FUNCTION_SCOPED_FILES below for the exact function list and each one's reason.
//     Found via a brace-matching scan (findFunctionRanges below, same heuristic class as
//     tools/dangling-global-lint.js's own documented "simplest sound version" -- nearest
//     enclosing named `function NAME(...) {}` / `const NAME = (...) => {}` / object-method
//     shorthand `NAME(...) {}` whose brace-matched body contains the read; innermost match
//     wins on overlap).
//
// pg-backend.js and brain/migrations.js were the two real gaps the curated-universe version
// of this lint left uncovered (found later, reported, and only fixed afterwards):
// pg-backend.js's upsertModelRegistryEntry/upsertModelFacts are the Postgres backend's own
// mirror of brain/models.js's same-named functions (writes only, reads the caller's
// input/row to bind into SQL); migrations.js's backfill is described above. Every other
// full-width hit the scan reports (coding-orchestrator.js, context/compactor.js,
// plugins/model-catalog.js, brain/conversation.js, coding/loop/create-run.js,
// pg-backend.js's appendRunAttempt/forkConversationSession/parseRuntimeMetricPayload) is a
// false positive of an entirely different concept -- a session/conversation-turn "how full
// is this turn's context window" value, or a caller-supplied override being fed INTO the one
// resolver -- that happens to share an identifier name with the model-facts registry
// columns; each is allowlisted by function name with its own reason, never by dropping the
// file from the scan.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { projectDirs } = require('./lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCAN_ROOT = process.env.LINT_MODEL_FACTS_ROOT
  ? path.resolve(process.env.LINT_MODEL_FACTS_ROOT)
  : REPO_ROOT;

// ---------------------------------------------------------------------------------------
// Banned identifiers, full width.
const G2_BANNED_IDENTIFIERS = [
  'DEFAULT_CONTEXT_WINDOW',
  'KNOWN_MODEL_CONTEXT_WINDOWS',
  'ctxWindowForModel',
  '_effectiveCtxWindow',
];

// The project directories come from the layout table (tools/lib-repo-layout.js): the agent
// directory and the ctm directory here, `packages/agent` / `packages/ctm` in the export. A bare
// directory literal here would be renamed by the export to a directory that does not exist, and the
// full-width scan would then cover zero files.
const PROJECT_DIRS = projectDirs(REPO_ROOT);
const AGENT_DIR = PROJECT_DIRS['memda'];
const CTM_DIR = PROJECT_DIRS.ctm;

// A tree that does not carry a project (a gate fixture that models only part of the repository)
// contributes no root for it: the table answers `undefined`, and a root built from that would be
// `undefined/lib` or a path.join TypeError, where the old literal simply named a missing directory.
const G2_FULL_WIDTH_ROOTS = [
  ...(AGENT_DIR ? [AGENT_DIR] : []),
  ...(CTM_DIR ? [`${CTM_DIR}/lib`, `${CTM_DIR}/server.js`, `${CTM_DIR}/workers`] : []),
];

// ---------------------------------------------------------------------------------------
// The model-facts / model-registry capacity subsystem's own file list.
// This is the literal allowlist the lint requires as "a literal array at the top of the
// script" for -- see the header comment above for why the scan is narrowed to this set
// rather than every file under packages/agent.
// model-facts-core.js dropped (a later minor fix): it carries no
// 200000/1000000/200_000/1_000_000 literal, so listing it here was inert either way -- it
// is also not in G2_LITERAL_SCAN_FILES below, so it was never actually scanned.
const G2_LITERAL_ALLOWLIST_FILES = [
  'packages/agent/lib/model-facts.js',
  'packages/ctm/lib/session-token-usage.js',
  // The canonical CTX_WINDOW_TIERS literal moved here from
  // session-token-usage.js so the program lane-outcome
  // ledger can read the tier bound without loading the transcript scanners and
  // model tables behind the token-usage summary. It is the same window-constant
  // home session-token-usage.js was, so it keeps the same whole-file
  // exemption.
  'packages/ctm/lib/ctx-window-tiers.js',
  // FLOOR_CONTEXT_WINDOW's canonical literal moved here (from
  // model-facts.js) so a leaf caller can get the floor constant without a
  // module-graph cycle -- this file is already the resolver's own
  // zero-deps core, so it gets the same whole-file exemption.
  'packages/agent/lib/model-facts-core.js',
];

// Files subject to the bare-numeric-literal ban -- the allowlist files above are
// excluded even if listed here by mistake (checked first).
const G2_LITERAL_SCAN_FILES = [
  'packages/agent/lib/usage.js',
  'packages/agent/lib/model-registry-public-row.js',
  'packages/agent/llm/model-catalog/parts/03-manifest-models.js',
  'packages/agent/llm/coding-availability.js',
  'packages/agent/llm/supported-models.js',
  'packages/agent/brain/models.js',
  'packages/agent/http/model-admin.js',
];

const G2_NUMERIC_LITERAL_RE = /\b(200[_]?000|1[_]?000[_]?000)\b/g;

// A curated-file scan still needs a narrow escape hatch: brain/models.js's
// _compactUsageTokens is a cosmetic "1_200_000 -> 1.2M" number-label formatter (mirrors
// packages/ctm/lib/session-token-usage.js's own compact-label helper right next to
// its allowlisted _CTX_WINDOW_TIERS) -- it divides by 1_000_000 for display, which has
// nothing to do with model capacity. Found live; excluded by function name
// (never by line range) rather than dropping the whole file out of the scan.
//
// Widened to full-width (G2_FULL_WIDTH_ROOTS) turned
// up ~30 more files with a bare 200000/1000000-shaped literal, each disposed by function
// name below (never by dropping the file, never by line range) after inspecting the
// surrounding code -- every one is a byte/row/count/timeout cap, a cost-in-microdollars or
// sort-key-ordinal arithmetic divisor, a cosmetic k/M label formatter, or a distinct
// memory/eval token-budget concept, none a model-context-window decision. The sentinel
// '(module-level)' marks a literal that lives in a top-level const, not inside any named
// function (enclosingFunctionName returns null there) -- see scanNumericLiteral below.
const G2_LITERAL_SAFE_FUNCTIONS = {
  'packages/agent/brain/models.js': ['_compactUsageTokens'],
  // count/byte/row caps on caller-supplied client telemetry, none context-window-shaped.
  'packages/ctm/lib/client-error-rollup.js': ['normalizeClientErrorRollup'],
  'packages/ctm/lib/client-health-ingest.js': [
    'sanitizeClientHealthLifecycleEnvelope', 'sanitizeClientMemoryTerminal', 'sanitizeClientHealthEnvelope',
  ],
  // fmtTokens/_formatTokensCompact: cosmetic "1000000 -> 1.0M" display-label formatter,
  // same pattern as brain/models.js's already-allowlisted _compactUsageTokens.
  'packages/ctm/lib/codex-history-terminal-renderer/parts/01-functions.js': ['fmtTokens'],
  'packages/ctm/server.js': ['_formatTokensCompact'],
  'packages/ctm/lib/error-sink-runtime-rollup.js': ['createErrorSinkRuntimeEvent', 'record'],
  // provider image ordinal bound (media-store), pairing-code random range (mobile-auth),
  // GPS accuracy-in-meters clamp (location-awareness) -- unrelated domains sharing the
  // 1000000-shaped magnitude by coincidence.
  'packages/ctm/lib/media-draft-owner.js': ['completeDraftDeliveryUnlocked'],
  // The extracted legacy completion validates the same provider-image ordinal, not a model window.
  'packages/ctm/lib/terminal-draft-legacy-completion.js': ['_completeTerminalDraftImageDelivery'],
  'packages/ctm/lib/mobile-auth-store.js': ['createPairingRequest'],
  'packages/agent/location-awareness.js': ['normalizeLocationInput'],
  // sort-key ordinal arithmetic (rank rows with a data tier ABOVE rows without, via a
  // 1e6/1e9-scale additive term) -- not a context-window read.
  'packages/ctm/lib/row-cursor-registry.js': ['resolveSources'],
  'packages/ctm/lib/session-row-source-resolver.js': ['resolveCanonicalRowSources'],
  'packages/agent/brain/conversation.js': ['_appendConversationTurn', '_appendRunAttempt'],
  // (packages/agent/shared/storage/pg-backend.js's identical entry was removed with the packages/agent/shared/
  // duplicate itself — the surviving packages/shared/storage/pg-backend.js lives
  // outside packages/agent/ and this scan's G4_FULL_WIDTH_ROOTS is memda/-only, so it was never scanned.)
  // caller-text length caps (200000 chars, distinct from a token/context window).
  'packages/ctm/lib/runtime-contract.js': ['normalizeInputEnvelope'],
  'packages/ctm/lib/runtime-history-builder.js': ['_newMessage'],
  'packages/ctm/lib/runtime-input-recorder.js': ['_shouldAppendUserInput', 'recordRuntimeInputAccepted'],
  // SQL LIMIT / scoring-weight / file-byte-size / row-count caps, all unrelated concepts.
  'packages/ctm/lib/session-search-query.js': ['queryMessageFtsRows'],
  'packages/ctm/lib/setup-provider-config.js': ['setupProviderInstanceScore'],
  'packages/agent/chat/code-review-context.js': ['readUntrackedPreviews'],
  'packages/agent/coding/action-memory-store.js': ['migrateActionMemoryArtifactRepoKeys'],
  'packages/agent/tools/local-tools.js': ['pdfReadPages'],
  // model_usage_ledger row-count retention cap (a DB housekeeping limit, not a context
  // window) and the retention step table that passes it to ttl().
  'packages/agent/brain.js': ['pruneModelUsageLedger'],
  'packages/agent/brain/retention-steps.js': ['createRetentionSteps'],
  // memory/ctm-session-context.js's token_budget is a distinct "how much of a memory pack
  // to inject" knob (default 12000, 200000 is a sanity ceiling on caller input) -- never
  // resolved from or fed back into the model_facts registry.
  'packages/agent/memory/ctm-session-context.js': ['normalizeTokenBudget'],
  // pool/queue depth + timeout config (connection pool sizing, pending-request caps).
  // (packages/agent/shared/storage/direct-shadow.js, shadow-executor.js, mode.js's identical entries
  // were removed with the packages/agent/shared/ duplicates themselves — see
  // the pg-backend.js note above.)
  // eval/benchmark cost accounting: dividing raw token counts by 1_000_000 to get a
  // dollar-per-token rate, and a benchmark cost/time budget check -- cost math, not window.
  'packages/agent/eval/eval-orchestrator.js': ['run', '_runAdapterSuite', '_checkBudget'],
  'packages/agent/eval/head-to-head.js': ['estimateProviderCost', 'buildLeaderboard'],
  // Identical cost-accounting scopes after the public runtime relocation.
  'packages/agent/runtime/evaluation/eval-orchestrator.js': ['run', '_runAdapterSuite', '_checkBudget'],
  'packages/agent/runtime/evaluation/head-to-head.js': ['estimateProviderCost', 'buildLeaderboard'],
  // module-level constants, not inside any named function (enclosingFunctionName is null):
  // generated feature-flag defaults, an archive/index row-count safety cap, and a
  // byte-implausibility threshold -- none a model context window.
  'packages/ctm/lib/feature-manifest.js': ['(module-level)'],
  'packages/ctm/lib/projection-source-hwm.js': ['(module-level)'],
  // COMPACT_WINDOW_MIN/MAX: the bounds on the auto-compact window a session policy may set (Claude
  // Code's own accepted 100000..1000000 range), never a context window read from model_facts.
  'packages/ctm/lib/lead-session-policy.js': ['(module-level)'],
  // WORKER_CONTEXT_POLICY.claude.autoCompactWindow: the auto-compact window CTM pins on delegated
  // Claude workers (CLAUDE_CODE_AUTO_COMPACT_WINDOW) -- a launch
  // policy setting in the same family as COMPACT_WINDOW_MIN/MAX above, never a window read from model_facts.
  'packages/ctm/lib/worker-context-policy.js': ['(module-level)'],
  // stop-compaction: MIN_CONTEXT_TOKENS is the 200k context threshold above which an
  // idle coordinator or lead-lane session is worth compacting -- a value fixed in this module, never
  // a model window read from model_facts. Same module-level-constant shape as
  // lead-session-policy.js's COMPACT_WINDOW_MIN/MAX.
  'packages/ctm/lib/stop-compact.js': ['(module-level)'],
  // MAX_DOC_BYTES, the per-document text cap in bytes, not a model window.
  'packages/agent/memory/drive-docs.js': ['(module-level)'],
  // MAX_PAYLOAD, the agent doc-write payload cap in chars (the table's CHECK), not a model window.
  'packages/ctm/lib/agent-doc-writes.js': ['(module-level)'],
  'packages/ctm/lib/scrollback-archive-store.js': ['(module-level)'],
  'packages/ctm/lib/session-prompt-index.js': ['(module-level)'],
  // REMEASURE_ROW_THRESHOLD: the 1,000,000-row bar the mixed-build design sets before the brain
  // window may open -- a row count, not a model window.
  'packages/ctm/lib/brand-window-readiness.js': ['(module-level)'],
  // fastPathFrom: rounds the fast-path share to six decimal places -- a precision divisor, not a model window.
  'packages/ctm/lib/landing/queue-read-models.js': ['fastPathFrom'],
  // Split-section relocations (tools/split-section.js @a4 sections): each literal moved
  // verbatim out of the allowlisted entry above, so it keeps that entry's disposition.
  // 5-list-chat-message-parts.js <- brain.js pruneModelUsageLedger (model_usage_ledger row cap).
  'packages/agent/brain/core/5-list-chat-message-parts.js': ['pruneModelUsageLedger'],
  // 3-browser-screenshot.js <- tools/local-tools.js pdfReadPages (caller-text length cap).
  'packages/agent/tools/local-tools/3-browser-screenshot.js': ['pdfReadPages'],
  // features-a.js <- feature-manifest.js's generated feature-flag default table.
  'packages/ctm/lib/feature-manifest/features-a.js': ['a4Section'],
  // newCompareCode: the same 6-digit pairing/compare-code range as mobile-auth-store.js's
  // createPairingRequest above -- a compare code, not a model context window.
  'packages/ctm/lib/machine-pairing-join-outbound.js': ['newCompareCode'],
  // S.round6: rounds a USD spend to six decimal places -- a precision divisor, not a model window.
  'packages/agent/bin/memory-judge-blind-check/init/01.js': ['(module-level)'],
};

// Exact declaration exceptions for structural record-count caps. Keep these
// span-scoped: the same files remain fully scanned for model-window literals.
const G2_EXACT_RECORD_CAP_DECLARATIONS = {
  'packages/ctm/lib/codex-native-history-prefix.js': { name: 'MAX_RECORDS', value: '200_000' },
  'packages/ctm/lib/history-transition-read-op.js': { name: 'MAX_RECORDS', value: '200_000' },
  // A re-seat THRESHOLD on a lane's replayed cache_read, not a model
  // window; the value is fixed here, so it is one exact declaration. The constant kept its value and
  // became COMPACT_INEFFECTIVE_TOKENS when the module re-seat was removed -- the declaration
  // this entry spans is the renamed one.
  'packages/ctm/lib/program/park.js': { name: 'COMPACT_INEFFECTIVE_TOKENS', value: '200000' },
  // The carried-context ceiling past which a warm reviewer is retired for a fresh
  // one (a cost break-even on re-read context, not a model window); the value is fixed here.
  'packages/ctm/lib/lane-review/constants.js': { name: 'REVIEWER_CONTEXT_MAX', value: '200000' },
};

// Catalog keys banned inside SUPPORTED_MODEL_CATALOG.
const G2_CATALOG_FILE = 'packages/agent/llm/supported-models.js';
const G2_CATALOG_BANNED_KEYS = ['maxContextTokens', 'costPer1mInput', 'costPer1mOutput'];

// ---------------------------------------------------------------------------------------
// Resolver monopoly.
const G4_RESOLVER_FILES = [
  'packages/agent/lib/usage.js',
  'packages/agent/lib/model-facts.js',
  'packages/agent/lib/model-facts-core.js',
];

const G4_PASSTHROUGH_WHOLE_FILES = [
  'packages/agent/lib/model-registry-public-row.js',
  'packages/agent/llm/coding-availability.js',
];

// Whole-file allowed, but NOT a "projection helper" -- a one-time historical migration/seed
// backfill that reads model_registry/seed rows only to POPULATE model_facts, never to make a
// runtime decision. Migration bodies are numbered object-literal keys (`64: (d) => {}`), not
// named functions, so a per-function entry isn't expressible; see the header comment.
const G4_WHOLE_FILE_BACKFILL_FILES = [
  'packages/agent/brain/migrations.js',
];

// file -> array of function names allowed to contain a decision-identifier read.
const G4_FUNCTION_SCOPED_FILES = {
  // Projection helper moved from llm/model-catalog.js: passes resolved values through.
  'packages/agent/llm/model-catalog/parts/03-manifest-models.js': ['normalizeCatalogModel'],
  'packages/agent/llm/supported-models.js': ['filterToSupportedModels'],
  // upsertModelFacts destructures context_window from the caller's row only to bind it
  // into the model_facts INSERT/ON CONFLICT UPDATE (a write, never a decision) -- same
  // pattern as upsertModelRegistryEntry below and its PG mirror in pg-backend.js.
  'packages/agent/brain/models.js': ['upsertModelRegistryEntry', 'getModelFactsBootCensusRouteCounts', 'upsertModelFacts'],
  'packages/agent/http/model-admin.js': [
    '_usageRuntimeSnapshot',
    '_usageAgentSummaryFromRows',
    '_usageAgentSummaryFromCtmDb',
    'handleModelAdminApi',
  ],
  // pricingRow is the per-row pricing mapper of the paged pricing route; it
  // resolves cost through
  // resolveModelFacts first and reads the raw row's max_context_tokens /
  // max_output_tokens only to echo them in the pricing row.
  'packages/agent/http/model-registry-list.js': ['pricingRow'],
  // PG mirror of brain/models.js's same-named functions (a gap closed later): writes
  // only, reading the caller's input/row to bind into the equivalent SQL statement --
  // never a decision. appendRunAttempt/forkConversationSession/parseRuntimeMetricPayload
  // are a DIFFERENT domain entirely (conversation_context_snapshots /
  // ctm_runtime_turns session-turn token tracking) that coincidentally shares the
  // `context_window` identifier name with the model_facts registry column.
  // (packages/agent/shared/storage/pg-backend.js's identical entry was removed with the packages/agent/shared/
  // duplicate itself — see the G2_LITERAL_SAFE_FUNCTIONS note above.)
  // resolveCodingContextWindow reads opts.maxContextTokens only to pass it THROUGH as the
  // `contextWindow` input to resolveCompactionWindow (the one resolver, lib/usage.js) --
  // it is the resolver's own caller-supplied-override plumbing, not a bypass read of a
  // registry row.
  'packages/agent/coding-orchestrator.js': ['resolveCodingContextWindow'],
  // The split-file section that now holds resolveCodingContextWindow (tools/split-section.js
  // moved it out of coding-orchestrator.js); same function, same pass-through.
  'packages/agent/coding-orchestrator/2-provider-supports-tool-calls.js': ['resolveCodingContextWindow'],
  // Same pattern as resolveCodingContextWindow: opts.context_window/contextWindow is fed
  // through into resolveCompactionWindow, never read off a registry row directly.
  'packages/agent/context/compactor.js': ['resolveContextWindowWithSource'],
  // item.context_window here is a provider-manifest catalog entry field (manifest.json's
  // modelCatalog), not a model_facts/model_registry row -- a different concept sharing the
  // identifier name.
  'packages/agent/plugins/model-catalog.js': ['buildModelCatalog'],
  // _appendRunAttempt/forkConversationSession destructure context_window from a
  // conversation_context_snapshots row/args -- the session-turn token-tracking domain,
  // not the model_facts registry.
  'packages/agent/brain/conversation.js': ['_appendRunAttempt', 'forkConversationSession'],
  // emitUsageSnapshot feeds opts.contextWindow/modelContextWindow/maxContextTokens through
  // to usageUtil.resolveContextCapacity (the resolver) as a caller-supplied override, same
  // pass-through pattern as resolveCodingContextWindow above.
  'packages/agent/coding/loop/create-run.js': ['emitUsageSnapshot'],
  // Split-section relocation of the coding-orchestrator.js entry above: the same
  // resolveCodingContextWindow pass-through of a caller-supplied context window.
  'packages/agent/coding-orchestrator/2-provider-supports-tool-calls.js': ['resolveCodingContextWindow'],
};

const G4_DECISION_IDENTIFIERS = ['max_context_tokens', 'maxContextTokens', 'context_window'];

const TEST_DIR_RE = /(^|\/)(tests|tests-integration|tests-e2e|tests-slow)(\/|$)/;

function toRel(file) {
  return path.relative(SCAN_ROOT, file).replace(/\\/g, '/');
}

function isTestPath(rel) {
  return TEST_DIR_RE.test(rel) || /\.test\.js$/.test(rel);
}

function isExcludedPath(rel) {
  if (isTestPath(rel)) return true;
  if (/^packages\/agent\/docs\//.test(rel) || /^packages\/ctm\/docs\//.test(rel)) return true;
  if (/^packages\/ctm\/public\//.test(rel)) return true;
  if (/\/node_modules\//.test(rel) || rel.startsWith('node_modules/')) return true;
  return false;
}

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

function collectFilesUnder(roots) {
  const files = [];
  for (const root of roots) {
    const full = path.join(SCAN_ROOT, root);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      for (const f of walk(full)) files.push(f);
    } else if (stat.isFile()) {
      files.push(full);
    }
  }
  const seen = new Set();
  const out = [];
  for (const f of files) {
    const rel = toRel(f);
    if (isExcludedPath(rel)) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(f);
  }
  return out;
}

function collectFullWidthFiles() {
  return collectFilesUnder(G2_FULL_WIDTH_ROOTS);
}

// Full-width over every non-test *.js file under packages/agent/ -- see the
// header comment for why this replaced the old curated 7-file universe.
const G4_FULL_WIDTH_ROOTS = AGENT_DIR ? [AGENT_DIR] : [];

function collectG4FullWidthFiles() {
  return collectFilesUnder(G4_FULL_WIDTH_ROOTS);
}

function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid] <= index) low = mid;
    else high = mid;
  }
  return low + 1;
}

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === openChar) depth += 1;
    else if (source[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------------------
// Banned identifiers, full width.
function scanBannedIdentifiers(file) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const violations = [];
  for (const identifier of G2_BANNED_IDENTIFIERS) {
    const re = new RegExp(`\\b${identifier}\\b`, 'g');
    let match;
    while ((match = re.exec(masked))) {
      violations.push({ line: lineNumber(starts, match.index), reason: `banned identifier '${identifier}' (retired static-window symbol, G-2a)` });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------------------
// Bare numeric literal, scoped to the model-facts subsystem file list.
function scanNumericLiteral(file, rel) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const violations = [];
  const exactDecl = G2_EXACT_RECORD_CAP_DECLARATIONS[rel];
  const allowedSpans = [];
  if (exactDecl) {
    const decl = new RegExp(`\\bconst\\s+${exactDecl.name}\\s*=\\s*${exactDecl.value}\\b`);
    const declaration = decl.exec(masked);
    if (declaration) {
      const literalOffset = declaration.index + declaration[0].lastIndexOf(exactDecl.value);
      allowedSpans.push([literalOffset, literalOffset + exactDecl.value.length]);
    }
  }
  const safeFunctions = G2_LITERAL_SAFE_FUNCTIONS[rel];
  const ranges = safeFunctions ? findFunctionRanges(masked) : null;
  let match;
  G2_NUMERIC_LITERAL_RE.lastIndex = 0;
  while ((match = G2_NUMERIC_LITERAL_RE.exec(masked))) {
    if (allowedSpans.some(([start, end]) => match.index >= start && match.index < end)) continue;
    if (safeFunctions) {
      const fnName = enclosingFunctionName(ranges, match.index);
      if (fnName && safeFunctions.includes(fnName)) continue;
      if (!fnName && safeFunctions.includes('(module-level)')) continue;
    }
    violations.push({ line: lineNumber(starts, match.index), reason: `bare numeric literal '${match[0]}' outside the allowlisted window-constant files (G-2b, file ${rel})` });
  }
  return violations;
}

// ---------------------------------------------------------------------------------------
// Catalog keys inside SUPPORTED_MODEL_CATALOG.
function scanCatalogKeys(file) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const violations = [];
  const declRe = /\bSUPPORTED_MODEL_CATALOG\s*=\s*Object\.freeze\s*\(\s*\{/;
  const declMatch = declRe.exec(masked);
  if (!declMatch) return violations;
  const openBrace = masked.indexOf('{', declMatch.index);
  const closeBrace = matchingDelimiter(masked, openBrace, '{', '}');
  if (closeBrace < 0) return violations;
  const block = masked.slice(openBrace, closeBrace + 1);
  for (const key of G2_CATALOG_BANNED_KEYS) {
    const keyRe = new RegExp(`\\b${key}\\s*:`, 'g');
    let match;
    while ((match = keyRe.exec(block))) {
      violations.push({ line: lineNumber(starts, openBrace + match.index), reason: `banned key '${key}:' inside SUPPORTED_MODEL_CATALOG (G-2c)` });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------------------
// named-function ranges (heuristic brace scan -- see header comment). Recognizes
// `function NAME(...) {}`, `const/let/var NAME = (...) => {}`, and object-method shorthand
// `NAME(...) {}` / `async NAME(...) {}` at the start of a line (e.g. pg-backend.js's
// HANDLERS object) -- the last form is line-anchored (`^`) so a control-flow keyword
// followed by `(...)  {` (`if (x) {`, `for (...) {}`) can look like a match; those are
// filtered out by name via METHOD_SHORTHAND_EXCLUDED_NAMES below.
const METHOD_SHORTHAND_EXCLUDED_NAMES = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'do', 'else', 'function', 'return', 'with',
  'try', 'new', 'typeof', 'delete', 'void', 'yield', 'await', 'case', 'default',
  'instanceof', 'in', 'of', 'throw', 'const', 'let', 'var', 'class', 'super', 'finally',
]);

function findFunctionRanges(masked) {
  const ranges = [];
  const declRe = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  const arrowRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(/g;
  const methodRe = /^[ \t]*(?:async\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/gm;
  let match;
  while ((match = declRe.exec(masked))) {
    const parenOpen = masked.indexOf('(', match.index);
    const parenClose = matchingDelimiter(masked, parenOpen, '(', ')');
    if (parenClose < 0) continue;
    let cursor = parenClose + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked[cursor] !== '{') continue;
    const bodyEnd = matchingDelimiter(masked, cursor, '{', '}');
    if (bodyEnd < 0) continue;
    ranges.push({ name: match[1], start: match.index, end: bodyEnd });
  }
  while ((match = arrowRe.exec(masked))) {
    const parenOpen = masked.indexOf('(', match.index + match[0].length - 1);
    if (parenOpen < 0) continue;
    const parenClose = matchingDelimiter(masked, parenOpen, '(', ')');
    if (parenClose < 0) continue;
    let cursor = parenClose + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked.slice(cursor, cursor + 2) !== '=>') continue;
    cursor += 2;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked[cursor] !== '{') continue;
    const bodyEnd = matchingDelimiter(masked, cursor, '{', '}');
    if (bodyEnd < 0) continue;
    ranges.push({ name: match[1], start: match.index, end: bodyEnd });
  }
  while ((match = methodRe.exec(masked))) {
    if (METHOD_SHORTHAND_EXCLUDED_NAMES.has(match[1])) continue;
    const nameIndex = match.index + match[0].lastIndexOf(match[1]);
    const parenOpen = masked.indexOf('(', nameIndex);
    if (parenOpen < 0) continue;
    const parenClose = matchingDelimiter(masked, parenOpen, '(', ')');
    if (parenClose < 0) continue;
    let cursor = parenClose + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked[cursor] !== '{') continue;
    // Reject an arrow (`NAME(...) => {}` is not valid method-shorthand syntax, so this
    // guards nothing today, but keeps the intent explicit) and reject when the "method"
    // is actually followed by `:` (an object property `key(...): value`-shaped false
    // read is not JS syntax either; defensive only).
    const bodyEnd = matchingDelimiter(masked, cursor, '{', '}');
    if (bodyEnd < 0) continue;
    ranges.push({ name: match[1], start: nameIndex, end: bodyEnd });
  }
  return ranges;
}

function enclosingFunctionName(ranges, offset) {
  let best = null;
  for (const range of ranges) {
    if (offset >= range.start && offset <= range.end) {
      if (!best || (range.end - range.start) < (best.end - best.start)) best = range;
    }
  }
  return best ? best.name : null;
}

// True when the property-access match ending at `endIndex` (the index right after the
// identifier) is the LHS of a plain assignment (`x.max_context_tokens = ...`) -- a WRITE,
// never a read. A single `=` not followed by another `=` (comparison) or `>` (arrow) is a
// plain assignment. Anything else -- including compound-assignment operators (`+=`, `||=`,
// `??=`, ...), which read the current value before combining it -- is NOT a write, and the
// hit stays a read.
function isAssignmentLhs(masked, endIndex) {
  let cursor = endIndex;
  while (/\s/.test(masked[cursor] || '')) cursor += 1;
  if (masked[cursor] !== '=') return false;
  const next = masked[cursor + 1];
  return next !== '=' && next !== '>';
}

// Returns [{index, identifier, kind: 'property'}] for every `<expr>.identifier` /
// `<expr>?.identifier` property-access read of a decision identifier (never a
// `identifier:` object-literal key, which is a WRITE, not a read from a registry row, and
// never the LHS of a plain assignment, `x.identifier = value`, which is also a WRITE).
function findDecisionReads(masked) {
  const hits = [];
  for (const identifier of G4_DECISION_IDENTIFIERS) {
    const re = new RegExp(`[\\w$]\\??\\.${identifier}\\b`, 'g');
    let match;
    while ((match = re.exec(masked))) {
      const dotIndex = match.index + match[0].indexOf(identifier);
      if (isAssignmentLhs(masked, dotIndex + identifier.length)) continue;
      hits.push({ index: dotIndex, identifier, kind: 'property' });
    }
  }
  return hits;
}

// Returns [{index, identifier, kind: 'destructure'}] for every object-destructuring READ
// of a decision identifier -- `{ ...max_context_tokens... } = <expr>` (including a
// renamed binding, `{ context_window: contextWindow } = row`). Found by brace-matching:
// any `{...}` block whose matched closing brace is followed (skipping whitespace) by a bare
// `=` (not `==`) is a destructuring-assignment target, and any decision identifier anywhere
// inside that block (including nested) counts as a read of it. An object-LITERAL `{ key:
// value }` is never flagged here because it is the VALUE side of an assignment/argument --
// its closing brace is followed by `,`, `;`, `)`, etc., never a bare `=`.
function findDestructuringReads(masked) {
  const hits = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== '{') continue;
    const close = matchingDelimiter(masked, i, '{', '}');
    if (close < 0) continue;
    let cursor = close + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (masked[cursor] !== '=' || masked[cursor + 1] === '=') continue;
    const block = masked.slice(i + 1, close);
    for (const identifier of G4_DECISION_IDENTIFIERS) {
      const re = new RegExp(`\\b${identifier}\\b`, 'g');
      let match;
      while ((match = re.exec(block))) {
        hits.push({ index: i + 1 + match.index, identifier, kind: 'destructure' });
      }
    }
  }
  return hits;
}

function dedupeHits(hits) {
  const seen = new Set();
  const out = [];
  for (const hit of hits) {
    const key = `${hit.index}:${hit.identifier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function scanResolverMonopoly(file, rel) {
  if (G4_RESOLVER_FILES.includes(rel)) return []; // the resolver itself, fully exempt

  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const violations = [];
  const hits = dedupeHits([...findDecisionReads(masked), ...findDestructuringReads(masked)]);
  if (!hits.length) return violations;

  if (G4_PASSTHROUGH_WHOLE_FILES.includes(rel) || G4_WHOLE_FILE_BACKFILL_FILES.includes(rel)) {
    return violations; // whole-file allowed
  }

  const allowedFunctions = G4_FUNCTION_SCOPED_FILES[rel];
  const ranges = findFunctionRanges(masked);
  for (const hit of hits) {
    const fnName = enclosingFunctionName(ranges, hit.index);
    if (allowedFunctions && fnName && allowedFunctions.includes(fnName)) continue;
    const where = fnName ? `function '${fnName}'` : 'module scope';
    const readForm = hit.kind === 'destructure' ? `{${hit.identifier}}` : `.${hit.identifier}`;
    violations.push({
      line: lineNumber(starts, hit.index),
      reason: `resolver-monopoly violation (G-4): reads '${readForm}' from ${where}, not an allowed location in ${rel}`,
    });
  }
  return violations;
}

// ---------------------------------------------------------------------------------------
function run() {
  const args = process.argv.slice(2);
  const reportOnly = args.includes('--report');

  const violations = [];

  for (const file of collectFullWidthFiles()) {
    for (const v of scanBannedIdentifiers(file)) {
      violations.push({ file: toRel(file), ...v });
    }
  }

  // The literal scan is now full-width over the same
  // roots/exclusions as the identifier scan (collectFullWidthFiles/G2_FULL_WIDTH_ROOTS) --
  // no longer a curated 7-file universe. G2_LITERAL_ALLOWLIST_FILES stays
  // the whole-file exemption; G2_LITERAL_SAFE_FUNCTIONS gained per-function
  // entries (one line-comment reason each) for every other full-width file
  // that carries a real (non-window) 200000/1000000-shaped literal.
  for (const file of collectFullWidthFiles()) {
    const rel = toRel(file);
    if (G2_LITERAL_ALLOWLIST_FILES.includes(rel)) continue;
    for (const v of scanNumericLiteral(file, rel)) {
      violations.push({ file: rel, ...v });
    }
  }

  {
    const full = path.join(SCAN_ROOT, G2_CATALOG_FILE);
    if (fs.existsSync(full)) {
      for (const v of scanCatalogKeys(full)) {
        violations.push({ file: G2_CATALOG_FILE, ...v });
      }
    }
  }

  const g4Universe = collectG4FullWidthFiles();
  for (const file of g4Universe) {
    const rel = toRel(file);
    for (const v of scanResolverMonopoly(file, rel)) {
      violations.push({ file: rel, ...v });
    }
  }

  violations.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));

  if (reportOnly) {
    console.log('[lint-model-facts] G-2 full-width roots:', G2_FULL_WIDTH_ROOTS.join(', '));
    console.log('[lint-model-facts] G-2 banned identifiers:', G2_BANNED_IDENTIFIERS.join(', '));
    console.log('[lint-model-facts] G-2 literal allowlist (unconditional):', G2_LITERAL_ALLOWLIST_FILES.join(', '));
    console.log('[lint-model-facts] G-2b literal scan is full-width over G2_FULL_WIDTH_ROOTS; universe size:', collectFullWidthFiles().length, 'files');
    console.log('[lint-model-facts] G-2 catalog file/keys:', `${G2_CATALOG_FILE} -> ${G2_CATALOG_BANNED_KEYS.join(', ')}`);
    console.log('[lint-model-facts] G-4 full-width roots:', G4_FULL_WIDTH_ROOTS.join(', '), `(${g4Universe.length} files scanned)`);
    console.log('[lint-model-facts] G-4 resolver files (exempt):', G4_RESOLVER_FILES.join(', '));
    console.log('[lint-model-facts] G-4 pass-through whole-file:', G4_PASSTHROUGH_WHOLE_FILES.join(', '));
    console.log('[lint-model-facts] G-4 whole-file backfill (exempt):', G4_WHOLE_FILE_BACKFILL_FILES.join(', '));
    console.log('[lint-model-facts] G-4 function-scoped files:');
    for (const [file, fns] of Object.entries(G4_FUNCTION_SCOPED_FILES)) {
      console.log(`    ${file}: ${fns.join(', ')}`);
    }
    if (violations.length === 0) {
      console.log('[lint-model-facts] 0 violations on the current tree');
    } else {
      console.log(`[lint-model-facts] ${violations.length} violation(s):`);
      for (const v of violations) console.log(`  ${v.file}:${v.line}: ${v.reason}`);
    }
    return 0;
  }

  if (violations.length === 0) return 0;
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: ${v.reason}`);
  }
  return 1;
}

if (require.main === module) {
  process.exit(run());
}

module.exports = {
  run,
  G2_BANNED_IDENTIFIERS,
  G2_LITERAL_ALLOWLIST_FILES,
  G2_LITERAL_SCAN_FILES,
  G2_LITERAL_SAFE_FUNCTIONS,
  G2_EXACT_RECORD_CAP_DECLARATIONS,
  G4_RESOLVER_FILES,
  G4_PASSTHROUGH_WHOLE_FILES,
  G4_FUNCTION_SCOPED_FILES,
  findFunctionRanges,
  enclosingFunctionName,
  maskNonCode,
};
