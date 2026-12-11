'use strict';
const S = require('../state');
const ptableColumns = require('../parts/01-table-columns');
const readLedger = require('../parts/02-read-ledger');
// CURRENT_PARSER_VERSION is declared once, in parts/02-read-ledger.js (its freshness comparison
// reads it). The composed logical source is one script, so a second top-level declaration here is a
// redeclaration error; the entry re-exports the part's constant instead.



// Read model over <dataDir>/usage.db plus the CORE-db scope/catalog reads that feed it.
// PURE: it takes an open CORE read
// handle and an open READONLY usage.db handle and runs bounded SELECTs -- no fs, no connection
// lifecycle, no writes. It is loaded only inside the read-pool worker
// (workers/read-pool-worker.js), the same way store.js is loaded only inside the writer worker.
//
// Entry points:
//   resolveScope(coreDb, ctmSessionId)          -- CTM id -> the PROVIDER session ids whose
//                                                 ledger rows belong to it (the ledger's
//                                                 session_id is the provider session id: the
//                                                 Claude root transcript uuid, the Codex
//                                                 root thread id, or -- for dsh -- the CTM
//                                                 session id itself, which is what its usage
//                                                 file is NAMED), plus the durable
//                                                 source/mapping coverage of that scope.
//   sourceHints(scope)                         -- the internal (path-bearing) work hints the
//                                                 runtime feeds to the writer. Never public.
//   readSourceCatalog(coreDb, {after, limit})  -- one keyset page of every supported source,
//                                                 independent of any session's terminal state.
//   readLedgerSession(ledgerDb, scope)         -- coverage + totals + rollup + prompts + agents
//                                                 + reported, from ONE read transaction.
//   readLedgerCalls(ledgerDb, ids, ..)         -- one keyset page of raw calls, newest first.
//
// Every session-id list is bound as ONE json array through `json_each(@ids)`; no SQL is
// ever built from caller input (ids are bound values, never interpolated). The only
// interpolated values are module constants (row/byte caps) and clamped integers.
//
// Scope rules, mirroring the retired legacy ingester's loadUnits():
//   * a CTM session's own provider sessions are the `agent_sessions` rows with an
//     EMPTY parent_agent_session_id whose `ctm_session_id` equals the CTM id, OR whose
//     `agent_session_id` equals it while a `ctm_sessions` row carries that id
//     (`LEFT JOIN ctm_sessions c ON c.id = a.agent_session_id`) -- role 'self';
//   * the CTM sessions in `worker_sessions WHERE parent_ctm_session_id = <ctm id>`
//     recurse the same mapping with role 'delegated' (depth <= 4, cycle-safe);
//   * dsh: the ledger's session_id IS the CTM session id (the usage file is named by it);
//     lib/usage-ledger/dsh-read.js owns that mapping.
//
// Durable membership: a worker's UI lifecycle never changes what it COST. A hidden,
// completed or resumed worker keeps every provider root mapping it ever had, so the
// accounting scope walks `worker_sessions` unfiltered by `hidden_at`. A CTM session with no
// provider mapping is reported as MISSING COVERAGE (`missing_mappings`), never as zero usage.
//
// The read model is deliberately honest about what it does NOT prove: `coverage.complete`
// only ever describes the SOURCES this scope expects (and is false for the 0/0 case), and
// `coverage.unverified` names the claims a source count cannot make (hidden SDK requests are
// not proven observed just because every known transcript was consumed).

// The reply stays bounded even for a session with a long delegation tree.

// A delegation chain deeper than this is not walked further.

// Native (subagent/child-thread) sources known through agent_sessions. Bounded like the roots.

// Rollup rows of all scoped sessions, <= 5,000 (the read-pool op allows 10,000
// rows so the one-row truncation probe stays inside a single reply). DISPLAY ONLY -- session
// totals are aggregated separately and are never capped by this.

// The most recent prompts of the scoped sessions.

// Every exact source UUID alias a prompt record carried, bounded per prompt so one
// pathological re-delivered prompt cannot dominate the page. Truncation is explicit.

// The read pool's declared output bound for this op is 8 MiB (lib/read-pool-op-registry.js), and
// the old page had no byte bound at all: 2,000 prompts x a stored 64 KiB of text is 128 MiB, which
// would have been materialized here and then rejected by the transport as a 503. The page therefore
// carries a bounded OVERVIEW: a short text prefix per prompt, charged against one page budget, with
// the full stored text left to a detail read (`detail_available`).

S.PROMPT_OVERVIEW_TEXT_BYTES = 2 * 1024 * 1024;
// How many prompts one prefix fetch carries (a bounded batch, never one query per prompt).

// Every other detailed list is bounded too, so no single table can push the page over the bound:
// at most 8,000 alias rows are materialized (~0.6 MiB of 64-character digests) even though the
// page may hold 2,000 prompts that each carry up to 32 of them.








{ const __split_t = require('../../dsh-read'); S.dshScopeEntry = __split_t.dshScopeEntry; S.dshCatalogSource = __split_t.dshCatalogSource; }

// The parser version the live ingest lane stamps (lib/usage-ledger/ingest.js PARSER_VERSION).
// read.js keeps its own copy so the read model stays loadable without the transcript parsers;
// a checkpoint stamped with any other version was written by an older READING of the record,
// so its source is stale until the re-read lands. tests/usage-ledger-read.test.js pins the two
// constants equal, so a parser bump cannot drift silently out of this comparison.
// The dsh provider's usage files are a new reading.


// usage_calls columns the public Call carries -- everything except source_file_id and
// line_offset (file-storage detail, not part of the read model).
S.CALL_COLUMNS = 'call_key, provider, session_id, agent_id, prompt_id, ts, model, '
  + 'input, output, cache_read, cache_write_5m, cache_write_1h, reasoning, '
  + 'output_final, basis, cost_micros, price_version';
// Response identity columns. Absent on a ledger written before the v3 migration, which
// reads as explicit "unavailable" metadata instead of a nonexistent-column throw.
S.CALL_IDENTITY_COLUMNS = ['request_id', 'identity_conflict'];
// agent_sessions source/context columns. Presence is checked PER COLUMN (never as one all-or-nothing
// set): `jsonl_path` is what makes a row a source, while a missing optional metric column must read
// as an UNKNOWN metric rather than erasing a path the core db does know.

S.AGENT_METRIC_COLUMNS = ['file_size', 'modified_at', 'compact_bak_size'];
S.AGENT_TOKEN_COLUMNS = ['tokens_ctx', 'tokens_window', 'tokens_exact', 'tokens_updated_at'];
S.PROMPT_METADATA_COLUMNS = ['provider_message_digest', 'kind', 'text', 'text_truncated'];
S.USAGE_FILE_COLUMNS = 'source_path, provider, session_id, agent_id, read_offset, size_seen, '
  + 'mtime_ms, parser_version, status, updated_at, skipped_lines';

// Claims a set of expected/discovered source paths cannot support on its own. Named rather
// than implied so no consumer can read "every transcript is current" as "every request was
// observed".
S.UNVERIFIED_CLAIMS = ['hidden_sdk_requests'];

S.__module.exports = {
  resolveScope: ptableColumns.resolveScope,
  scopeFingerprint: readLedger.scopeFingerprint,
  sourceHints: ptableColumns.sourceHints,
  readSourceCatalog: ptableColumns.readSourceCatalog,
  readLedgerSession: readLedger.readLedgerSession,
  readLedgerCalls: readLedger.readLedgerCalls,
  runLedgerReadOperation: readLedger.runLedgerReadOperation,
  CURRENT_PARSER_VERSION: readLedger.CURRENT_PARSER_VERSION,
};