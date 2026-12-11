'use strict';
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
function createSchemaEnsuresModule({ conversationProjectionV2, ensureModelFactsSeeded, ensureUsageSchema }) {
  return [
    { label: 'conversation-projection-v2', run: (d) => conversationProjectionV2.ensureConversationProjectionV2(d) },
    { label: 'prompt-purge-schema', run: (d) => require('../conversation/prompt-purge').ensurePromptPurgeSchema(d) },
    { label: 'model-facts-seed', run: (d) => ensureModelFactsSeeded(d) },
    { label: 'usage-accounting-schema', run: (d) => ensureUsageSchema(d) },
    { label: 'usage-reporting-schema', run: (d) => ensureUsageReportingSchema(d) },
    // The `system-slack-inbound` job migration 94 seeds. A brand-new
    // database runs `baseline + stamp` and never replays a migration body
    // (packages/shared/db-migration-runner.js apply({isFresh:true})), so the seed has to
    // ride this list — the one vehicle both the fresh and the upgrade path run.
    // Required lazily, inside run(), exactly like prompt-purge above.
    { label: 'slack-inbound-job-seed', run: (d) => require('./migrations').ensureSlackInboundJobSeed(d) },
    // Migration 112's two additive columns — `jobs.placement` (the job's own
    // input-locality declaration; NULL = pre-declaration row) and `slack_cursors.gaps_json` (the
    // lane's unread-range record; NULL = pre-upgrade row, what the one-time sent-lane repair keys
    // on). A brand-new database runs `baseline + stamp` and never replays a migration body, so the
    // same DDL function rides this list through the module that owns it, exactly like the entries
    // above. Ordering is load-bearing: the `gws-workspace-job-seed` entry below writes
    // `jobs.placement`, so this ALTER must run first. Idempotent (sqlite_master + PRAGMA column
    // probes), so re-running on every boot changes nothing. Lazy require inside run().
    { label: 'task-routing-schema', run: (d) => require('./task-routing-schema').ensureTaskRoutingSchema(d) },
    // The `system-gws-workspace` job seed — Google Workspace sync on the
    // jobs engine, replacing the deleted legacy interval dispatcher. Same vehicle and
    // the same reasoning as the entry above (a brand-new database runs
    // `baseline + stamp` and never replays a migration body), and it is the ONLY
    // path that reaches a brain which already ran migration 94: it also hands a
    // legacy `skills` row left auto-disabled by the deleted breaker back to the jobs
    // breaker, once. Idempotent (INSERT OR IGNORE + an existing-row early return + a
    // null-guarded UPDATE), so re-running on every boot changes nothing once the row
    // exists. Required lazily, inside run(), exactly like the entries above.
    { label: 'gws-workspace-job-seed', run: (d) => require('./migrations').ensureGwsWorkspaceJobSeed(d) },
    // The chat thread backfill (the Home row plus one row per conversation
    // that already has messages). Same reasoning as the seed above — a brand-new
    // database runs `baseline + stamp` and never replays a migration body, so the
    // Home row would be missing on a fresh install if this lived only in
    // MIGRATIONS[95]. Idempotent (INSERT OR IGNORE), so re-running on every boot
    // changes nothing. Required lazily, inside run(), exactly like the two above.
    { label: 'chat-thread-backfill', run: (d) => require('./chat-thread-store').backfillChatThreads(d) },
    // The helper-rules record + the `helper_rules.lead_burst_usd`
    // seed, which MIGRATIONS[100] owns for an existing brain. Same reasoning as the two above —
    // a brand-new database runs `baseline + stamp` and never replays a migration body, and
    // brain/schema.js's createTables() is frozen (lint/file-size.config.json frozenFunctions), so
    // this list is the one vehicle both paths run for the new tables. Idempotent
    // (IF NOT EXISTS / INSERT OR IGNORE), so re-running on every boot changes nothing.
    { label: 'helper-rules-schema', run: (d) => require('./helper-rules-schema').ensureHelperRulesSchema(d) },
    // Lead-cost routing: migration 101's additive columns — `worker_id`,
    // `facts_json`, `label_version`, their index and the `helper_rules.relabelled_to` watermark.
    // Runs immediately after the entry above for the same reason (a fresh database is
    // `baseline + stamp` and never replays a migration body), and the ordering is load-bearing:
    // the ALTERs need the table migration 100's text just created. Idempotent.
    { label: 'helper-rules-schema-v2', run: (d) => require('./helper-rules-schema').ensureHelperRulesSchemaV2(d) },
    // The v3 additions — the delegate row's route/model/
    // agent/profile/task columns, their stats index, `delegate_route_decisions` and the
    // `helper_rules.grader_model_alt` seed. Runs immediately after v2 for the same reason (a fresh
    // database is `baseline + stamp` and never replays a migration body) and the ordering is
    // load-bearing: the ALTERs need the table v1's text and v2's columns just created. Idempotent.
    { label: 'helper-rules-schema-v3', run: (d) => require('./helper-rules-schema').ensureHelperRulesSchemaV3(d) },
    // The v4 additions — the
    // delegate row's `verdict_json` column and the `helper_rules.pv_version` seed. Runs immediately
    // after v3 for the same reason (a fresh database is `baseline + stamp` and never replays a
    // migration body) and the ordering is load-bearing: the ALTER needs the table v1's text just
    // created. Idempotent.
    { label: 'helper-rules-schema-v4', run: (d) => require('./helper-rules-schema').ensureHelperRulesSchemaV4(d) },
    // Migration 57 owns this heal for the ladder, but a
    // migration body runs only once — a CTM v2 purge that drops
    // conversation_context_snapshots.messages_json AFTER 57 already ran was never
    // repaired, and every run-attempt write (_appendRunAttempt) then threw "table
    // conversation_context_snapshots has no column named messages_json". Running
    // the same body on every boot closes that hole. Idempotent (column probe), so
    // re-running on every boot changes nothing. Same lazy-require reasoning as the
    // entries above.
    { label: 'context-snapshot-messages-json', run: (d) => require('./migrations').ensureContextSnapshotMessagesJson(d) },
    // The
    // content-addressed store's two tables + hash index. Migrations own no number for this yet
    // (ships dark), and a brand-new database runs `baseline + stamp` and never replays a
    // migration body — so this list is the one vehicle both the fresh and the upgrade path run.
    // Idempotent (one sqlite_master probe, then CREATE ... IF NOT EXISTS). Lazy require inside
    // run(), exactly like the entries above.
    { label: 'embedding-keys-schema', run: (d) => require('../embeddings/vector-store').ensureEmbeddingKeysSchema(d) },
    // The
    // capture trigger that makes a locally computed vector ADDRESSABLE in the v2 feed — one clock
    // row per `embedding_keys` insert whose origin is this box, exactly like the twelve triggers
    // brain/brain-sync-v2-schema.js builds for the replicated tables (that file's DDL is owned by
    // brain/schema.js's boot path, and this table is created by the entry directly above, so the
    // trigger rides this list instead). Ordering is load-bearing: the CREATE TRIGGER needs
    // embedding_keys, so it must stay after `embedding-keys-schema`. Idempotent by inspection (one
    // sqlite_master probe, then DROP/CREATE IF EXISTS), so re-running on every boot changes
    // nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'embedding-keys-capture', run: (d) => require('../embeddings/vector-sync').ensureEmbeddingKeysCapture(d) },
    // The
    // local-only `embedding_waits` table — "this box first saw this (entity, model) waiting at
    // T" — which decides when a row another machine originated may be computed here after the
    // origin grace window. Same reasoning as the entry above (a fresh database is
    // `baseline + stamp` and never replays a migration body), and it is never replicated.
    // Idempotent (one sqlite_master probe, then CREATE ... IF NOT EXISTS). Lazy require inside
    // run(), exactly like the entries above.
    { label: 'embedding-waits-schema', run: (d) => require('../embeddings/backfill-embed-v2').ensureEmbedWaitSchema(d) },
    // Migration 108's `mcp_tool_outcomes` semantic bucket, which shares its DDL function with
    // the ladder step through brain/mcp-usage-schema.js. Same reasoning as the entries above —
    // a brand-new database runs `baseline + stamp` and never replays a migration body, so this
    // list is the one vehicle both the fresh and the upgrade path run. Idempotent
    // (CREATE TABLE IF NOT EXISTS), so re-running on every boot changes nothing. Lazy require
    // inside run(), exactly like the entries above.
    { label: 'mcp-tool-outcomes-schema', run: (d) => require('./mcp-usage-schema').ensureMcpToolOutcomesSchema(d) },
    // Migration 111's `memory_read_member_outcomes` durable per-member ledger, which shares its
    // DDL function with the ladder step through the same brain/mcp-usage-schema.js module the entry
    // above uses. Same reasoning as the entries above — a brand-new database runs `baseline + stamp`
    // and never replays a migration body, so this list is the one vehicle both the fresh and the
    // upgrade path run. Idempotent (CREATE TABLE IF NOT EXISTS), so re-running changes nothing.
    // Lazy require inside run(), exactly like the entries above.
    { label: 'memory-read-member-outcomes-schema', run: (d) => require('./mcp-usage-schema').ensureMemoryReadMemberOutcomesSchema(d) },
    // Migration 116's `memory_note_exposure` per-note exposure ledger, the THIRD DDL function of the
    // same brain/mcp-usage-schema.js module the two entries above use. Same reasoning as the entries
    // above — a brand-new database runs `baseline + stamp` and never replays a migration body, so this
    // list is the one vehicle both the fresh and the upgrade path run. The table is deliberately
    // machine-local (no replication / brain-sync list names it). Idempotent (CREATE TABLE IF NOT
    // EXISTS), so re-running changes nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'memory-note-exposure-schema', run: (d) => require('./mcp-usage-schema').ensureMemoryNoteExposureSchema(d) },
    // Migration 115's `memory_judgments` verdict ledger, the FOURTH DDL function of the same
    // brain/mcp-usage-schema.js module the entries above use. Same reasoning as the entries above —
    // a brand-new database runs `baseline + stamp` and never replays a migration body, so this list
    // is the one vehicle both the fresh and the upgrade path run. Machine-local (no replication /
    // brain-sync list names it). Idempotent (CREATE TABLE IF NOT EXISTS), so re-running changes
    // nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'memory-judgments-schema', run: (d) => require('./mcp-usage-schema').ensureMemoryJudgmentsSchema(d) },
    // Migration 121's two turn-level need columns (`needed_first`, `pool_source`) on
    // `memory_judgments`, the FIFTH DDL function of the same brain/mcp-usage-schema.js module the
    // entry directly above uses. Same reasoning as the entries above — a brand-new database runs
    // `baseline + stamp` and never replays a migration body, so this list is the one vehicle both the
    // fresh and the upgrade path run. Ordering is load-bearing: the ALTERs need the table the entry
    // directly above creates, so this one must stay AFTER it. Idempotent (PRAGMA column probes), so
    // re-running on every boot changes nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'memory-judgments-turn-columns', run: (d) => require('./mcp-usage-schema').ensureMemoryJudgmentsTurnColumns(d) },
    // Migration 122's `judge_method` column on `memory_judgments` (which of the two judges —
    // 'single' or 'agentic' — produced a stored verdict; NULL = a legacy single-call row), the SIXTH
    // DDL function of the same brain/mcp-usage-schema.js module the entries above use. Same reasoning
    // as the entries above — a brand-new database runs `baseline + stamp` and never replays a migration
    // body, so this list is the one vehicle both the fresh and the upgrade path run. Ordering is
    // load-bearing: the ALTER needs the table `memory-judgments-schema` above creates, so this one must
    // stay AFTER it. Idempotent (PRAGMA column probe), so re-running on every boot changes nothing.
    // Lazy require inside run(), exactly like the entries above.
    { label: 'memory-judgments-judge-method', run: (d) => require('./mcp-usage-schema').ensureMemoryJudgmentsJudgeMethodColumn(d) },
    // Migration 109 widened `connections.kind` to admit github.
    // Same reasoning as the entry above — a brand-new database runs `baseline + stamp` and never
    // replays a migration body, so this list is the one vehicle both the fresh and the upgrade
    // path run. Idempotent by inspection of the live CHECK vocabulary (the fresh baseline already
    // carries 'github', so this is a no-op there), and the four→five rebuild is one transaction.
    // Lazy require inside run(), exactly like the entries above.
    { label: 'github-connection-schema', run: (d) => require('./github-connection-schema').ensureGithubConnectionSchema(d) },
    // Migration 110's projection provenance columns and the non-unique `knowledge_agent_assertion`
    // index, which share their DDL function with the ladder step through
    // brain/agent-memory-integrity-schema.js. Same reasoning as the entries above — a brand-new
    // database runs `baseline + stamp` and never replays a migration body, so this list is the one
    // vehicle both the fresh and the upgrade path run. Ordering is load-bearing: it must stay AFTER
    // `conversation-projection-v2` above, whose ensure creates the table the ALTERs target.
    // Idempotent (PRAGMA column probes + CREATE INDEX IF NOT EXISTS), so re-running changes nothing.
    { label: 'agent-memory-integrity-schema', run: (d) => require('./agent-memory-integrity-schema').ensureAgentMemoryIntegritySchema(d) },
    // Migration 114's two `model_defaults` stored-choice columns (`identity_id`, `route_mode`
    // DEFAULT 'pinned') plus the identity back-fill from model_identity_map, which share their DDL
    // function with the ladder step through brain/model-defaults-choice-schema.js. Same reasoning as
    // the entries above — a brand-new database runs `baseline + stamp` and never replays a migration
    // body, so this list is the one vehicle both the fresh and the upgrade path run. The ALTERs are
    // PRAGMA-guarded and the back-fill only fills a NULL, so re-running on every boot changes
    // nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'model-defaults-choice-schema', run: (d) => require('./model-defaults-choice-schema').ensureModelDefaultsChoiceSchema(d) },
    // Migration 118's `model_defaults.follows_task` marker plus the
    // back-fill that turns today's blank coding row (or a missing one) into a follower of chat. It
    // shares its DDL function with the ladder step through brain/model-defaults-choice-schema.js,
    // exactly like the entry above — a brand-new database runs `baseline + stamp` and never replays a
    // migration body, so this list is the one vehicle both the fresh and the upgrade path run.
    // Ordering is load-bearing: the back-fill copies `identity_id`/`route_mode`, which the entry
    // directly above adds, so this one must stay AFTER it. Idempotent (PRAGMA column probe + a
    // guarded INSERT + an UPDATE that only touches a row blank on all three value columns), so
    // re-running on every boot changes nothing. Lazy require inside run(), exactly like the entries
    // above.
    { label: 'model-defaults-follow-schema', run: (d) => require('./model-defaults-choice-schema').ensureModelDefaultsFollowSchema(d) },
    // Migration 120's three
    // recall indexes (ix_knowledge_agent_scope, ix_knowledge_type, ix_knowledge_mf_source_id), which
    // share their DDL function with the ladder step through brain/knowledge-recall-index-schema.js.
    // Same reasoning as the entries above — a brand-new database runs `baseline + stamp` and never
    // replays a migration body, so this list is the one vehicle both the fresh and the upgrade path
    // run. Additive and idempotent (CREATE INDEX IF NOT EXISTS), so re-running on every boot changes
    // nothing. Lazy require inside run(), exactly like the entries above.
    { label: 'knowledge-recall-index-schema', run: (d) => require('./knowledge-recall-index-schema').ensureKnowledgeRecallIndexes(d) },
    { label: 'helper-rules-schema-v5', run: (d) => require('./helper-rules-schema').ensureHelperRulesSchemaV5(d) }, // Migration 123 widens `delegate_route_decisions.source`'s CHECK to admit 'rule' by rebuilding the table from the module's own DDL text; must stay AFTER the `helper-rules-schema-v3` entry above (the rebuild needs the table it creates); idempotent (one sqlite_master probe of the live CHECK vocabulary)
  ];
}
module.exports = { brainSchemaEnsures: createSchemaEnsuresModule };
