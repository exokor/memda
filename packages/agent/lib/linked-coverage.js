'use strict';

// The shared coverage envelope every linked-source read tool reports alongside its
// result. Node built-ins only — this module is required by mcp-server.js (net-zero,
// file-size frozen) and by the read-tool burn-down.
//
// The contract:
//   One envelope: { anchor, shape, fetched, complete, gaps } on every reader.
//   Complete === (gaps.length === 0) — a short page, an empty result, or an
//        unavailable source never implies completeness on its own.
//   Every gap carries a fixed code, a one-line detail, and — when more can be
//        fetched — next: { tool, args } the agent can call verbatim; a gap no tool
//        can close has next: null.
//   The same gaps are mirrored into content[] text lines so a client that drops
//        structuredContent still sees them (coverageNoticeLines / toolResultContent).
//
// The tool partition below: LINKED_SOURCE_READ_TOOLS are the
// readers (they will carry coverage once adopted), NON_READER_TOOLS is every
// other MCP tool (writers, delegation/worker/landing, status, hub exec/browser).
// COVERAGE_PENDING is the subset of readers that has not adopted the envelope yet;
// Starts with all of them pending. tests/linked-coverage-contract.test.js pins
// the partition against mcp-contract.js's MCP_TOOLS.

const GAP_CODES = Object.freeze([
  'more_before', // older items exist before the fetched range
  'more_after', // newer items exist after the fetched range
  'more_replies', // thread/children not (fully) fetched
  'more_results', // ranked/search results beyond the page
  'truncated_bytes', // an item or page was cut for size
  'names_unresolved', // ids returned without display names
  'source_unavailable', // a backing source failed or is unreachable
  'permission_denied', // scope/plan/ACL prevents reading
  'home_unavailable', // answered from this box's local replica because the population home was unreachable
  'machine_not_searched', // a pool member was skipped / timed out / unreachable, so it was never asked
  // The two codes a partial source block can name in its OWN coverage,
  // surfaced verbatim by lib/linked-coverage-derive.js#failedSourceGaps instead of masking them as
  // `home_unavailable`. `member_unavailable` is a fan-out leg that did not answer
  // (lib/population-fanout.js#memberCoverage); `home_read_late` is the local brain answering because
  // the read-through missed its budget (lib/mcp-server/parts/memory-local-first.js#markLocalAnswerLate).
  'member_unavailable', // a pool member did not answer a federated read; the fan-out names it
  'home_read_late', // the local brain answered because the read-through missed its budget
]);

const SHAPES = Object.freeze(['single', 'window', 'thread', 'page', 'ranked', 'composite']);

const GAP_CODE_SET = new Set(GAP_CODES);
const SHAPE_SET = new Set(SHAPES);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function cloneAnchor(anchor) {
  if (!isPlainObject(anchor)) {
    throw new TypeError('buildCoverage: anchor must be an object');
  }
  if (typeof anchor.kind !== 'string' || typeof anchor.id !== 'string') {
    throw new TypeError('buildCoverage: anchor.kind and anchor.id must be strings');
  }
  const out = { kind: anchor.kind, id: anchor.id };
  if (anchor.url !== undefined) {
    if (typeof anchor.url !== 'string') {
      throw new TypeError('buildCoverage: anchor.url must be a string when present');
    }
    out.url = anchor.url;
  }
  return out;
}

function cloneFetched(fetched) {
  if (!isPlainObject(fetched) || typeof fetched.count !== 'number' || Number.isNaN(fetched.count)) {
    throw new TypeError('buildCoverage: fetched must be an object with a numeric count');
  }
  const out = { count: fetched.count };
  for (const key of ['first', 'last']) {
    if (fetched[key] === undefined) continue;
    if (typeof fetched[key] !== 'string') {
      throw new TypeError(`buildCoverage: fetched.${key} must be a string when present`);
    }
    out[key] = fetched[key];
  }
  return out;
}

function cloneGapNext(next, code) {
  if (next === null || next === undefined) return null;
  if (!isPlainObject(next)
    || typeof next.tool !== 'string'
    || !isPlainObject(next.args)) {
    throw new TypeError(`buildCoverage: gap next needs a string tool and an object args (code: ${String(code)})`);
  }
  return { tool: next.tool, args: { ...next.args } };
}

function cloneGap(gap) {
  if (!isPlainObject(gap)) {
    throw new TypeError('buildCoverage: every gap must be an object');
  }
  const { code, detail, next } = gap;
  if (typeof detail !== 'string') {
    throw new TypeError(`buildCoverage: gap detail must be a string (code: ${String(code)})`);
  }
  if (!GAP_CODE_SET.has(code)) {
    throw new TypeError(`buildCoverage: unknown gap code: ${String(code)}`);
  }
  return { code, detail, next: cloneGapNext(next, code) };
}

/**
 * Build the coverage envelope. `complete` is earned: it is true only when no gap
 * remains. Every returned object is fresh — inputs are never aliased.
 *
 * @param {object} p
 * @param {{kind: string, id: string, url?: string}} p.anchor e.g. { kind: 'slack_message', id: '<channel>:<ts>' }
 * @param {'single'|'window'|'thread'|'page'|'ranked'|'composite'} p.shape
 * @param {{count: number, first?: string, last?: string}} p.fetched
 * @param {Array<{code: string, detail: string, next: ({tool: string, args: object}|null)}>} [p.gaps]
 * @returns {{anchor: object, shape: string, fetched: object, complete: boolean, gaps: Array<object>}}
 * @throws {TypeError} on an unknown shape, an unknown gap code, a non-string detail, or a
 *   malformed `next` (all programming errors, caught by tests)
 */
function buildCoverage({ anchor, shape, fetched, gaps = [] } = {}) {
  if (!SHAPE_SET.has(shape)) {
    throw new TypeError(`buildCoverage: unknown shape: ${String(shape)}`);
  }
  if (!Array.isArray(gaps)) {
    throw new TypeError('buildCoverage: gaps must be an array');
  }
  const nextAnchor = cloneAnchor(anchor);
  const nextFetched = cloneFetched(fetched);
  const nextGaps = gaps.map(cloneGap);
  return {
    anchor: nextAnchor,
    shape,
    fetched: nextFetched,
    complete: nextGaps.length === 0,
    gaps: nextGaps,
  };
}

/**
 * Text mirror: the content[] lines for a coverage envelope. Empty when the result is
 * complete or carries no coverage at all.
 *
 * @param {object|null|undefined} coverage
 * @param {{max?: number}} [options] max gap lines before the "+N more" summary (default 3)
 * @returns {string[]}
 */
function coverageNoticeLines(coverage, { max = 3 } = {}) {
  const gaps = coverage && Array.isArray(coverage.gaps) ? coverage.gaps : [];
  if (gaps.length === 0) return [];
  const numericMax = Number(max);
  const cap = Number.isFinite(numericMax) ? Math.max(0, Math.floor(numericMax)) : 3;
  const lines = gaps.slice(0, cap).map((gap) => {
    const head = `Context incomplete: ${gap.code} — ${gap.detail}`;
    return gap.next
      ? `${head} (next: ${gap.next.tool} ${JSON.stringify(gap.next.args)})`
      : `${head} (no tool can fetch this)`;
  });
  if (gaps.length > cap) {
    lines.push(`+${gaps.length - cap} more gap(s) in coverage.gaps`);
  }
  return lines;
}

/**
 * The single call site mcp-server.js's tools/call uses (net-zero line count): notice
 * items first, then today's JSON item, then the caller's extra content. A result
 * without coverage produces byte-identical content to the earlier expression.
 *
 * @param {*} result
 * @param {Array<object>} [extraContent] e.g. buildToolResourceLinks(toolName, result)
 * @returns {Array<object>} MCP content items
 */
function toolResultContent(result, extraContent) {
  const notices = coverageNoticeLines(result && result.coverage)
    .map((text) => ({ type: 'text', text }));
  const extra = Array.isArray(extraContent) ? extraContent.slice() : [];
  return notices.concat([{ type: 'text', text: JSON.stringify(result) }], extra);
}

/**
 * A reader's success outputSchema with the envelope's `coverage` property added.
 * mcp-contract.js calls this for every adopted reader name (its own file-size baseline leaves no
 * room for one property per tool entry). `schema` must be a plain object schema — every adopted
 * reader uses one; a `oneOf` union would need its success branch widened instead.
 *
 * The same schema also declares `coverage_notice` (optional) — a strict schema
 * with `additionalProperties: false` would otherwise reject the notice field.
 *
 * @param {object|undefined} schema the tool's current outputSchema (may be absent)
 * @returns {object} the same schema, plus `coverage` and `coverage_notice`
 */
function withCoverageSchema(schema) {
  const base = isPlainObject(schema) ? schema : { type: 'object', additionalProperties: true };
  return {
    ...base,
    properties: { ...(base.properties || {}), coverage: COVERAGE_SCHEMA, coverage_notice: COVERAGE_NOTICE_SCHEMA },
  };
}

// The in-result notice field, a plain string. Declared by every reader's
// success outputSchema (a strict schema would reject the unknown key), never required — a
// complete read carries no notice.
const COVERAGE_NOTICE_SCHEMA = Object.freeze({ type: 'string' });

const COVERAGE_SCHEMA = deepFreeze({
  type: 'object',
  additionalProperties: false,
  required: ['anchor', 'shape', 'fetched', 'complete', 'gaps'],
  properties: {
    anchor: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'id'],
      properties: {
        kind: { type: 'string' },
        id: { type: 'string' },
        url: { type: 'string' },
      },
    },
    shape: { type: 'string', enum: SHAPES },
    fetched: {
      type: 'object',
      additionalProperties: false,
      required: ['count'],
      properties: {
        count: { type: 'number' },
        first: { type: 'string' },
        last: { type: 'string' },
      },
    },
    complete: { type: 'boolean' },
    gaps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'detail', 'next'],
        properties: {
          code: { type: 'string', enum: GAP_CODES },
          detail: { type: 'string' },
          next: {
            oneOf: [
              { type: 'null' },
              {
                type: 'object',
                additionalProperties: false,
                required: ['tool', 'args'],
                properties: {
                  tool: { type: 'string' },
                  args: { type: 'object' },
                },
              },
            ],
          },
        },
      },
    },
  },
});

// Readers are the tools that read a linked/external source (Slack, iMessage,
// CTM sessions, memory/knowledge, diary, hub files) and can return less than exists.
const LINKED_SOURCE_READ_TOOLS = Object.freeze([
  'memda_slack_read_permalink',
  'memda_slack_read_thread',
  'memda_slack_search',
  'memda_imessage_search',
  'memda_imessage_read_chat',
  'memda_imessage_list_chats',
  'memda_get_session',
  'memda_search_sessions',
  'memda_context_pack',
  'hub_session_read',
  'hub_read_file',
  'hub_list',
  'search_memories',
  'knowledge_query',
  'knowledge_timeline',
  'entity_search',
  'entity_graph',
  'list_people',
  'memda_diary_read',
  'memda_lookup_context',
  'memda_context_hint',
  'memda_ctm_context',
  // The two scoped readers (lib/agent-memory-tools.js): recall is a
  // bounded ranked page (limit + prompt budget) and the explicit read returns ONE note, so both can
  // report less than exists — the envelope is derived from their own result in
  // lib/linked-coverage-derive.js (mcp-contract.js adds the schema, mcp-server.js the dispatch hook).
  'memda_memory_recall',
  'memda_memory_read',
  // The two read-only GitHub readers:
  // lib/github-mcp-tools.js declares them. A read/search answers for ONE resource or ONE query and
  // can return less than exists, so lib/linked-coverage-derive.js derives their envelope from their
  // own result (mcp-contract.js declares the schema, mcp-server.js is the one dispatch hook).
  // `memda_github_accounts` is deliberately NOT here: it is local configuration/status metadata
  // (see NON_READER_TOOLS).
  'memda_github_read',
  'memda_github_search',
]);

// Everything else in MCP_TOOLS: writers, delegation/worker/landing orchestration, status
// and health tools, and the hub exec/browser surface (see the contract test and the
// per-name classification).
const NON_READER_TOOLS = Object.freeze([
  'memda_route_query',
  'memda_user_profile',
  'memda_writing_pack',
  'memda_writing_record',
  // The deterministic check returns a verdict about the draft it was handed, never a
  // page fetched from a linked source, so it carries no coverage envelope.
  'memda_writing_check',
  // The writing-rule tool writes/reads the owner's own rules in the local brain; it
  // fetches no linked source, so it carries no coverage envelope.
  'memda_writing_rule',
  // The routing-rule tool writes/reads the owner's own routing rules in
  // the local brain; it fetches no linked source, so it carries no coverage envelope.
  'memda_routing_rule',
  // The claim tool reads and writes the owner's own claims in
  // the local brain; it fetches no linked source, so it carries no coverage envelope.
  'memda_claim_state',
  // The fact tool reads/writes the local running-fact store and its
  // registered resolvers' own sources; it fetches no LINKED source, so it carries no coverage envelope.
  'memda_fact',
  'memda_postflight_check',
  'remember',
  'ask_memda',
  'brain_stats',
  'memda_memory_status',
  'memda_live_capabilities',
  'memda_ctm_remote_access_status',
  'get_brief',
  'memda_list_sources',
  'memda_diary_write',
  'memda_reconnect',
  'memda_list_worker_routes',
  'memda_delegate_implementation',
  'memda_worker_status',
  'memda_worker_wait',
  'memda_resume_worker',
  'memda_stop_worker',
  'memda_landing_status',
  'memda_landing_submit',
  'memda_landing_wait',
  'memda_landing_conflicts',
  // The owner-merge door writes CTM's landing ledger, not a linked source.
  'memda_landing_owner_merge',
  // Owner-grant tools read/write CTM's grant row, not a linked source.
  'memda_program_grant_request', 'memda_program_grant_check', 'memda_program_grant_consume', 'memda_program_grant_revoke',
  // The program doors read/write CTM's program store, not a linked source.
  'memda_program_start', 'memda_program_board', 'memda_program_lane_create', 'memda_program_staffing_set',
  'memda_program_report', 'memda_program_lane_message', 'memda_program_lane_answer', 'memda_program_lane_approval', 'memda_program_lane_denial', 'memda_program_lane_hub_access', 'memda_program_lane_key', 'memda_program_lane_end', 'memda_program_lane_resume', 'memda_program_ruling_add',
  'memda_program_ruling_revoke', 'memda_program_adopt', 'memda_program_lane_model',
  // The EM-only follow-up door reads/writes
  // CTM's own program_followups record, not a linked source.
  'memda_program_followup',
  // The EM-only lane-trial door
  // reads/writes CTM's own trial store, not a linked source.
  'memda_program_trial',
  // The checkpoint door writes CTM's own checkpoint_reviews row, not a linked source.
  'memda_checkpoint_review',
  // The lane suggestion writes CTM's own program row, not a linked source.
  'memda_program_lane_suggestion',
  // The publication-hold door
  // reads/writes CTM's own program hold row, not a linked source.
  'memda_program_publication_hold',
  // Ending a program writes CTM's own
  // program store, not a linked source.
  'memda_program_end',
  // The batch doors read/write CTM's program store, not a linked source.
  'memda_program_handin', 'memda_program_batch_close', 'memda_program_batch_status',
  // The watch doors and session asks read/write CTM's program/ask store, not a linked source.
  // The read-only usage-limit report reads
  // CTM's usage-limit episode store + program board, not a linked source.
  'memda_program_usage_limit',
  'memda_program_watch', 'memda_program_unwatch',
  'memda_session_ask', 'memda_session_reply', 'memda_session_asks', 'memda_session_ask_wait',
  'hub_exec',
  // `hub_machine_state` is read-only but returns a FIXED snapshot (heads, divergence, build) from the
  // hub surface — there is no page, window or cursor that can be cut short, so there is no gap for
  // the envelope to carry and no `next` call to offer. It sits beside `hub_exec` /
  // `hub_mcp_list_tools` for the same reason `hub_mcp_list_tools` (also a read) does.
  'hub_machine_state',
  // Copying a file to another machine
  // writes on that machine and returns a landed path, not a fetchable source page.
  'hub_put_file',
  'hub_mcp_list_tools',
  'hub_mcp_call',
  // `memda_memory_record` is a WRITER (remember/correct/forget). It
  // reads its evidence from the note's stored sources, never a linked source of its own, and it
  // returns no fetchable page — so it is not a reader and carries no envelope.
  'memda_memory_record',
  // `memda_github_accounts` lists THIS machine's already
  // connected accounts and their last OBSERVED API state from local configuration — metadata and
  // status, not a linked-source page, so no coverage envelope applies. Its two neighbours
  // `github_read` / `github_search` ARE readers (LINKED_SOURCE_READ_TOOLS).
  'memda_github_accounts',
  // The three owner-question doors read and write CTM's own
  // owner_questions store, not a linked source, and return CTM's own question rows — so no
  // coverage envelope applies. `memda_owner_ask_status` is on the list too: it reads
  // CTM's own ask ledger and returns that row, never a
  // fetchable source page.
  'memda_owner_question_open', 'memda_owner_question_close', 'memda_owner_questions',
  'memda_owner_ask_status',
  // `memda_owner_presence` reads
  // CTM's own presence view — a FIXED snapshot of surface ids/kinds/ages plus the machines registry
  // partition (the same reason `hub_machine_state` sits here). There is no page, window or cursor
  // that can be cut short and no linked-source page behind it; it carries its OWN tool-local
  // coverage gaps (`machine_stale` / `machine_never_heard`, built in lib/owner-presence-mcp-tools.js)
  // and never the linked-source envelope, so it is not a reader.
  'memda_owner_presence',
  // `memda_pool_replicas` reads
  // CTM's `GET /api/pool/replicas` — one FIXED snapshot of the box-DB replica ledger (freshness + last
  // pass per db), the same fixed-snapshot shape as `memda_owner_presence` above. There is no page,
  // window or cursor to cut short (its one frame is the whole answer), so it is not a linked-source
  // reader and never carries the envelope.
  'memda_pool_replicas',
  // The two MCP Gmail
  // read tools. They are classified here (NOT in LINKED_SOURCE_READ_TOOLS) because they do NOT yet
  // declare the linked-source coverage envelope: adopting it needs a lib/linked-coverage-derive.js
  // derivation plus the mcp-contract.js schema wiring, which this change does not own. The
  // partition is exact, so the alternative — leaving them unclassified — fails
  // tests/linked-coverage-contract.test.js. A follow-up that adopts the envelope must move these two
  // names into LINKED_SOURCE_READ_TOOLS.
  'memda_mail_search',
  'memda_mail_read',
]);

// Readers that have not adopted the envelope yet. The list shrinks as readers adopt it; the
// contract test fails if a reader leaves COVERAGE_PENDING without gaining
// coverage in its success outputSchema. The two Slack permalink/thread readers
// (lib/slack-context.js) report coverage; so does memda_slack_search (lib/slack-search.js),
// with scope-cached routing to assistant.search.context / search.messages. Every
// remaining reader except `entity_graph` derives its envelope in lib/linked-coverage-derive.js
// (mcp-contract.js declares `coverage` for the same names).
//
// `entity_graph` is no longer pending. brain.js:3468 `getEntityGraph`
// still returns only `{ nodes, edges }`, but lib/entity-graph-frontier.js `withFrontier` adds the
// `depth` marker plus `frontier_count` (an edge endpoint outside `nodes` whose entity exists — the
// BFS was cut off) and `dangling_count` (its entity row is gone), so the result now distinguishes
// "the graph ended" from "the BFS stopped at the depth cap" and lib/linked-coverage-derive.js
// derives its envelope. The list is kept (empty) as the contract test's adoption ratchet.
// Keeps it empty: `memda_github_read` / `memda_github_search`
// adopt the envelope on the day they are declared (lib/linked-coverage-derive.js derives it, and
// `memda_github_accounts` is a non-reader).
const COVERAGE_PENDING = Object.freeze([
]);

module.exports = {
  GAP_CODES,
  buildCoverage,
  coverageNoticeLines,
  toolResultContent,
  withCoverageSchema,
  COVERAGE_SCHEMA,
  COVERAGE_NOTICE_SCHEMA,
  LINKED_SOURCE_READ_TOOLS,
  NON_READER_TOOLS,
  COVERAGE_PENDING,
};
