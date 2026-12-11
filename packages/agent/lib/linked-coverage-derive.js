'use strict';

// The burn-down half of the coverage envelope. The readers that did not adopt it build their
// result inline in mcp-server.js (file-size frozen) or in lib/imessage-read.js, so this module
// DERIVES the envelope from facts already IN the result plus the effective limit the handler
// applied — no handler is edited, and no reader that has no honest basis for a gap is touched.
//
// attachDerivedCoverage(toolName, args, result) is the single call site (mcp-server.js `tools/call`,
// net-zero). It returns `result` itself — same object, same fields — whenever it has nothing honest
// to say:
//   - the tool has no derivation here (writers, status tools, the already-adopted Slack readers, and
//     the readers left in COVERAGE_PENDING because their result shape hides the limit),
//   - the result is not a plain object (an array, a string, null),
//   - the result is an error/refusal shape (`error` present),
//   - the result is a non-reader (a writer/status tool that happens to carry a `coverage`).
// A reader whose result already carries `coverage` (the Slack readers) keeps that envelope and gains
// only the notice when it has gaps. Otherwise it returns a SHALLOW COPY of `result` with
// `coverage` added. It never renames, removes or rewrites an existing field (the anti-goal:
// the envelope is additive); the notice is prepended, never a re-order of another key.
//
// `memda_memory_recall` / `memda_memory_read` are derived
// here too — a bounded ranked page and one stored note, both from lib/agent-memory-tools.js's result.
//
// DERIVED_TOOL_NAMES is the module's declared surface: exactly the readers this module reports for,
// which a unit test pins against LINKED_SOURCE_READ_TOOLS \ COVERAGE_PENDING. (mcp-contract.js
// derives the same set from those two lists — it must not require this module: the contract's
// zero-side-effect import test allowlists each file the contract's require graph reads, and a new
// file there would need an edit to a test this change does not own.)
//
// The notice text
// also rides INSIDE the result as its first key, `coverage_notice`. Claude Code 2.1.318 hands
// the model only `structuredContent` and drops `content[]`, Codex only `content[]`; a key in the
// result reaches both. This is the single place that adds it — for derived coverage and for the
// readers that build their own (the Slack readers, which this module otherwise returns untouched).

const crypto = require('node:crypto');

const { buildCoverage, coverageNoticeLines, LINKED_SOURCE_READ_TOOLS, GAP_CODES } = require('./linked-coverage');
// The ONE pure label policy —
// a fleet gap names its machine through this, never by its id.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

// The closed gap vocabulary as a set: `ownCoverageGaps` surfaces a partial block's own coverage gaps
// only when the envelope will accept their code. Built once, never mutated.
const GAP_CODE_SET = new Set(GAP_CODES);

// The Slack readers (and any other reader that adopted the envelope itself) are not in DERIVATIONS,
// so "is this a reader?" cannot be answered by the derivation table alone.
const READER_TOOL_NAMES = new Set(LINKED_SOURCE_READ_TOOLS);

// ---------------------------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** mcp-server.js:1956 `clampLimit(value, fallback, max)` — Number(value || fallback), pinned to [1, max]. */
function clampMcpLimit(value, fallback, max) {
  const n = Number(value || fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

/** lib/imessage-read.js:27 `clampLimit(n, def, max)` — a positive number or the default, pinned to max. */
function clampIMessageLimit(value, fallback, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
}

/** packages/ctm/lib/hub-bridge-ops.js:73 `clampInt(value, fallback, min, max)`. */
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function list(value) {
  return Array.isArray(value) ? value : null;
}

/** The one "the page came back full" gap: a bigger `limit` is the call that reads past it. */
function limitGap({ tool, args, count, limit, max, code = 'more_results', noun = 'results' }) {
  if (count < limit) return [];
  const nextLimit = Math.min(max, limit * 2);
  return [{
    code,
    detail: `returned the limit (${limit}); more ${noun} may exist`,
    next: limit >= max ? null : { tool, args: { ...args, limit: nextLimit } },
  }];
}

/** The "follow the cursor" gap for a reader that already pages (has_more / next_cursor). */
function cursorGap({ tool, args, code, detail, cursor }) {
  return { code, detail, next: cursor ? { tool, args: { ...args, cursor } } : null };
}

/**
 * The partial block's OWN coverage gaps, renamed to the leg, or `[]` when it names no cause of its
 * own. A federated read (`memda_lookup_context`'s
 * memory leg on a pool box) already carries a `coverage` object naming every member that did not
 * answer (`member_unavailable`); the local-first late path names `home_read_late`. Those details are
 * the truth and must replace the generic `home_unavailable`, which is false whenever the home itself
 * answered. Only codes the closed envelope vocabulary accepts are surfaced — a block whose own gap
 * code is unknown to `GAP_CODES` is treated as naming no cause (the caller falls back to
 * `home_unavailable`) rather than throwing the whole tool call away.
 */
function ownCoverageGaps(block, name) {
  const coverage = block.coverage;
  if (!isPlainObject(coverage) || !Array.isArray(coverage.gaps) || coverage.gaps.length === 0) return [];
  const gaps = [];
  for (const gap of coverage.gaps) {
    if (!isPlainObject(gap) || typeof gap.detail !== 'string' || !GAP_CODE_SET.has(gap.code)) continue;
    gaps.push({ code: gap.code, detail: `source "${name}": ${gap.detail}`, next: safeGapNext(gap.next) });
  }
  return gaps;
}

/**
 * A `next` the envelope will accept (`buildCoverage#cloneGapNext`): null/undefined stay null and a
 * well-formed `{tool: string, args: object}` is copied — anything else drops to null. A foreign
 * block's malformed `next` can therefore never make `buildCoverage` throw and turn a partial lookup
 * into a rejected call (the block's own producers only ever emit `next: null`).
 */
function safeGapNext(next) {
  if (next === null || next === undefined) return null;
  if (!isPlainObject(next) || typeof next.tool !== 'string' || !isPlainObject(next.args)) return null;
  return { tool: next.tool, args: { ...next.args } };
}

/**
 * One `source_unavailable` gap per backing source whose own status block says it did not answer.
 * A block is judged only on an explicit `ok === false`; a block that never
 * reports `ok` (e.g. `memda_lookup_context`'s `knowledge`) is not a failed source.
 *
 * A block that DID answer but answered from THIS
 * box's local replica (`partial === true`, or `readThrough.partial === true`) is NOT the pool's
 * answer, and the partial marker rides either the block itself (the memories/entities legs) or its
 * `readThrough` provenance, so both are read.
 *
 * A partial block that carries its OWN
 * `coverage.gaps` names the true cause (a missing fan-out member as `member_unavailable`, or a late
 * local answer as `home_read_late`), so THOSE gaps are surfaced instead. `home_unavailable` — "the
 * home was unreachable" — is emitted only for a partial block that names no cause of its own (the
 * single-home refusal), which keeps the old behaviour for a genuinely unreachable home.
 */
function failedSourceGaps(sources, extra = {}) {
  const gaps = [];
  if (!isPlainObject(sources)) return gaps;
  for (const [name, block] of Object.entries(sources)) {
    if (name === 'profile' || name === 'landing' || name === 'mode') continue;
    if (!isPlainObject(block)) continue;
    if (block.ok === false) {
      if (block.searched === false) continue; // not searched is not a failure
      const reason = String(block.reason || block.error || '').trim();
      gaps.push({
        code: 'source_unavailable',
        detail: reason ? `source "${name}" is unavailable: ${reason}` : `source "${name}" is unavailable`,
        next: null,
      });
      continue;
    }
    if (block.partial === true || (isPlainObject(block.readThrough) && block.readThrough.partial === true)) {
      const own = ownCoverageGaps(block, name);
      if (own.length > 0) {
        gaps.push(...own);
        continue;
      }
      gaps.push({
        code: 'home_unavailable',
        detail: `source "${name}" was answered from the local replica; the home was unreachable`,
        next: null,
      });
    }
  }
  return gaps;
}

/**
 * The owner-facing name of one fleet-status entry — its `ownerLabel` (the
 * server ships labels), then the name fields an older CTM spells, then the shared ladder over the
 * entry's own id. The bare id is never the answer; `machine_id`/`machineId`/`machine` are read only as
 * input to the ladder, so `ctm-<host>-<port>` renders its host.
 *
 * A fleet-status entry is a REFERENCE to a machine by id, so a name the ladder cannot derive
 * reads "another machine" (ANOTHER) — "Unnamed machine" (UNNAMED) is a Machines-page row's word.
 */
function _fleetMachineName(entry) {
  for (const key of ['ownerLabel', 'machine_name', 'machineName']) {
    const name = typeof entry[key] === 'string' ? entry[key].trim() : '';
    if (name && !looksLikeMachineId(name)) return name;
  }
  const id = [entry.machine_id, entry.machineId, entry.machine]
    .find((value) => typeof value === 'string' && value) || '';
  if (!id) return '';
  const named = baseOwnerName({ instanceId: id });
  return named === UNNAMED ? ANOTHER : named;
}

/**
 * One `machine_not_searched` gap per pool member whose own status block did not report `ok`.
 * A member that was skipped, went stale, timed out, was unreachable
 * or errored was never asked, so `complete:true` would claim an answer the fleet never gave. The
 * fleet envelope (packages/ctm/lib/fleet-session-lists.js — `FLEET_STATUSES`) stamps each
 * entry `{machine_id, machine_name, status, count}`, so every status but `ok` is a gap. A label is
 * taken only from the entry's own fields, never invented.
 */
function machineNotSearchedGaps(machines) {
  const gaps = [];
  if (!Array.isArray(machines)) return gaps;
  for (const entry of machines) {
    if (!isPlainObject(entry)) continue;
    const status = typeof entry.status === 'string' ? entry.status : '';
    if (!status || status === 'ok') continue;
    const name = _fleetMachineName(entry);
    gaps.push({
      code: 'machine_not_searched',
      detail: `machine "${name || 'unknown'}" was not searched (status: ${status})`,
      next: null,
    });
  }
  return gaps;
}

// ---------------------------------------------------------------------------------------------
// per-tool derivations. Every default/max below cites the clamp the handler itself applies, so
// the derived limit is the limit the reader actually used (never invent a gap).
// ---------------------------------------------------------------------------------------------

const TOOL = Object.freeze({
  IMESSAGE_SEARCH: 'memda_imessage_search',
  IMESSAGE_READ_CHAT: 'memda_imessage_read_chat',
  IMESSAGE_LIST_CHATS: 'memda_imessage_list_chats',
  GET_SESSION: 'memda_get_session',
  SEARCH_SESSIONS: 'memda_search_sessions',
  CONTEXT_PACK: 'memda_context_pack',
  HUB_SESSION_READ: 'hub_session_read',
  HUB_READ_FILE: 'hub_read_file',
  HUB_LIST: 'hub_list',
  SEARCH_MEMORIES: 'search_memories',
  KNOWLEDGE_QUERY: 'knowledge_query',
  KNOWLEDGE_TIMELINE: 'knowledge_timeline',
  ENTITY_SEARCH: 'entity_search',
  ENTITY_GRAPH: 'entity_graph',
  LIST_PEOPLE: 'list_people',
  DIARY_READ: 'memda_diary_read',
  LOOKUP_CONTEXT: 'memda_lookup_context',
  CONTEXT_HINT: 'memda_context_hint',
  CTM_CONTEXT: 'memda_ctm_context',
  MEMORY_RECALL: 'memda_memory_recall',
  MEMORY_READ: 'memda_memory_read',
  GITHUB_READ: 'memda_github_read',
  GITHUB_SEARCH: 'memda_github_search',
});

/** lib/imessage-read.js:114 — `clampLimit(limit, 20, 100)`, then `.slice(0, lim)` over the rows. */
function deriveIMessageSearch(result, args) {
  const messages = list(result.messages);
  if (!messages) return null;
  const limit = clampIMessageLimit(args.limit, 20, 100);
  return buildCoverage({
    anchor: { kind: TOOL.IMESSAGE_SEARCH, id: String(args.query || result.query || '') },
    shape: 'ranked',
    fetched: { count: messages.length },
    gaps: limitGap({ tool: TOOL.IMESSAGE_SEARCH, args, count: messages.length, limit, max: 100, noun: 'messages' }),
  });
}

/** lib/imessage-read.js:185 — `clampLimit(limit, 50, 200)`; rows are oldest-first, LIMIT lim+1. */
function deriveIMessageReadChat(result, args) {
  const messages = list(result.messages);
  if (!messages) return null;
  const limit = clampIMessageLimit(args.limit, 50, 200);
  const cursor = typeof result.next_cursor === 'string' && result.next_cursor ? result.next_cursor : null;
  const gaps = cursor
    ? [cursorGap({
      tool: TOOL.IMESSAGE_READ_CHAT,
      args,
      code: 'more_after',
      detail: `the page is the oldest ${messages.length}; newer messages exist after it`,
      cursor,
    })]
    : limitGap({ tool: TOOL.IMESSAGE_READ_CHAT, args, count: messages.length, limit, max: 200, noun: 'messages' });
  return buildCoverage({
    anchor: { kind: TOOL.IMESSAGE_READ_CHAT, id: String(result.chat || args.chat || '') },
    shape: 'page',
    fetched: { count: messages.length },
    gaps,
  });
}

/** lib/imessage-read.js:215 — `clampLimit(limit, 50, 200)` over the grouped chat list. */
function deriveIMessageListChats(result, args) {
  const chats = list(result.chats);
  if (!chats) return null;
  const limit = clampIMessageLimit(args.limit, 50, 200);
  return buildCoverage({
    anchor: { kind: TOOL.IMESSAGE_LIST_CHATS, id: String(args.query || '') },
    shape: 'page',
    fetched: { count: chats.length },
    gaps: limitGap({ tool: TOOL.IMESSAGE_LIST_CHATS, args, count: chats.length, limit, max: 200, noun: 'chats' }),
  });
}

/**
 * mcp-server.js:997 `memda_get_session` / memory/session-context-page.js:613 and
 * memory/ctm-session-context.js:436 — the page envelope already reports `has_more`, `next_cursor`,
 * `truncated_reason` and (CTM path only) `range.direction`; this asks for no behaviour change,
 * only the shared envelope derived from those fields.
 */
function deriveGetSession(result, args) {
  const messages = list(result.messages) || list(result.records);
  // The row array alone is the honest basis. A session page that names NO
  // cursor/truncation field is a complete read of one session — the gaps below are then empty and
  // `coverage.complete` is true, which is what lets the observer classify it `ok`/`empty` instead of
  // `unknown`. Before this, that shape returned null, so a whole-page answer carried no envelope and
  // every such call was recorded `unknown`. The paging fields still decide the gaps
  // exactly as before when they are present.
  if (!messages) return null;
  const cursor = typeof result.next_cursor === 'string' && result.next_cursor ? result.next_cursor : null;
  const older = result.range && result.range.direction === 'older';
  const gaps = [];
  if (result.has_more === true) {
    gaps.push(cursorGap({
      tool: TOOL.GET_SESSION,
      args,
      code: older ? 'more_before' : 'more_after',
      detail: older ? 'older messages exist before this page' : 'newer messages exist after this page',
      cursor,
    }));
  }
  if (result.truncated_reason) {
    gaps.push(cursorGap({
      tool: TOOL.GET_SESSION,
      args,
      code: 'truncated_bytes',
      detail: `the page was cut short (${String(result.truncated_reason)})`,
      cursor,
    }));
  }
  return buildCoverage({
    anchor: { kind: TOOL.GET_SESSION, id: String(args.ref || args.session_id || args.source_id || result.session_id || '') },
    shape: 'page',
    fetched: { count: messages.length },
    gaps,
  });
}

/**
 * mcp-server.js:933 — `clampLimit(args.limit, 10, 50)`; every leg's status is in `sources`, and the
 * fleet's per-member status map is in `machines`. A full page is a `more_results` gap, a
 * failed leg a `source_unavailable` gap, and every member that did not answer a
 * `machine_not_searched` gap — so `complete:true` requires every member to have been asked.
 */
function deriveSearchSessions(result, args) {
  const results = list(result.results);
  if (!results) return null;
  const limit = clampMcpLimit(args.limit, 10, 50);
  const gaps = [
    ...limitGap({ tool: TOOL.SEARCH_SESSIONS, args, count: results.length, limit, max: 50, noun: 'sessions' }),
    ...failedSourceGaps(result.sources),
    ...machineNotSearchedGaps(result.machines),
  ];
  return buildCoverage({
    anchor: { kind: TOOL.SEARCH_SESSIONS, id: String(args.query || '') },
    shape: 'ranked',
    fetched: { count: results.length },
    gaps,
  });
}

/**
 * mcp-server.js:1050 `memda_context_pack` / memory/ctm-session-context.js:629 — the pack reports
 * `ok` per read and `transfer.truncated` for its token-budget trim; it carries no cursor, so the
 * only honest gaps are an unavailable read and a size cut.
 */
function deriveContextPack(result, args) {
  if (!isPlainObject(result) || !list(result.messages)) return null;
  const gaps = [];
  if (result.ok === false) {
    gaps.push({
      code: 'source_unavailable',
      detail: `the context pack could not be read: ${String(result.reason || result.error || 'unknown reason')}`,
      next: null,
    });
  }
  if (result.transfer && result.transfer.truncated) {
    gaps.push({
      code: 'truncated_bytes',
      detail: 'the pack was trimmed to its token budget',
      next: isPlainObject(result.transfer) && result.transfer.token_budget
        ? { tool: TOOL.CONTEXT_PACK, args: { ...args, token_budget: Math.ceil(Number(result.transfer.token_budget) * 2) } }
        : null,
    });
  }
  return buildCoverage({
    anchor: { kind: TOOL.CONTEXT_PACK, id: String(args.task || args.query || '') },
    shape: 'page',
    fetched: { count: (list(result.messages) || []).length },
    gaps,
  });
}

/**
 * memory/hub-bridge-client.js:295 (op session.read) — packages/ctm/lib/hub-bridge-ops.js:290
 * keeps at most `max_messages` (default 40, max 200) of the newest messages and reports
 * `truncated` when it dropped any.
 */
function deriveHubSessionRead(result, args) {
  const inner = isPlainObject(result) && isPlainObject(result.result) ? result.result : null;
  if (!inner || !list(inner.messages)) return null;
  const limit = clampInt(args.max_messages, 40, 1, 200);
  return buildCoverage({
    anchor: { kind: TOOL.HUB_SESSION_READ, id: String(args.ref || '') },
    shape: 'page',
    fetched: { count: inner.messages.length },
    gaps: inner.truncated
      ? [{
        code: 'more_results',
        detail: `the hub returned its message budget (max_messages ${limit}); older messages were dropped`,
        next: limit >= 200 ? null : { tool: TOOL.HUB_SESSION_READ, args: { ...args, max_messages: Math.min(200, limit * 2) } },
      }]
      : [],
  });
}

/**
 * memory/hub-bridge-client.js:300 (op fs.read) — hub-bridge-ops.js:420 returns
 * `{path, lines, total_lines, truncated}`; `truncated` is true both for the 1 MiB file cap and for
 * a window that ends before the last line. `offset` continues the window.
 */
function deriveHubReadFile(result, args) {
  const inner = isPlainObject(result) && isPlainObject(result.result) ? result.result : null;
  const lines = inner && list(inner.lines);
  if (!lines) return null;
  const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const total = Number.isFinite(Number(inner.total_lines)) ? Number(inner.total_lines) : offset + lines.length;
  const read = offset + lines.length;
  return buildCoverage({
    anchor: { kind: TOOL.HUB_READ_FILE, id: String(inner.path || args.path || '') },
    shape: 'window',
    fetched: { count: lines.length },
    gaps: inner.truncated || read < total
      ? [{
        code: 'truncated_bytes',
        detail: `lines ${offset}-${read - 1} of ${total} were returned`,
        next: read < total ? { tool: TOOL.HUB_READ_FILE, args: { ...args, offset: read } } : null,
      }]
      : [],
  });
}

/**
 * memory/hub-bridge-client.js:305 (op fs.list) — hub-bridge-ops.js:470 stops at 2000 entries and
 * reports `truncated`. The op has no offset/limit, so no call can read past the cap: next is null
 * and the gap says so (a narrower `glob` is the caller's own choice, not a continuation).
 */
function deriveHubList(result, args) {
  const inner = isPlainObject(result) && isPlainObject(result.result) ? result.result : null;
  const entries = inner && list(inner.entries);
  if (!entries) return null;
  return buildCoverage({
    anchor: { kind: TOOL.HUB_LIST, id: String(inner.path || args.path || '') },
    shape: 'page',
    fetched: { count: entries.length },
    gaps: inner.truncated
      ? [{ code: 'more_results', detail: 'the directory has more than 2000 entries; the hub returned the first 2000', next: null }]
      : [],
  });
}

/** mcp-server.js:466 — `const limit = args.limit || 20;` (no max); `source` is the search status. */
function deriveSearchMemories(result, args) {
  const results = list(result.results);
  if (!results) return null;
  const limit = Number(args.limit) || 20;
  const gaps = [
    ...limitGap({ tool: TOOL.SEARCH_MEMORIES, args, count: results.length, limit, max: Number.MAX_SAFE_INTEGER, noun: 'memories' }),
  ];
  if (isPlainObject(result.source) && result.source.ok === false) {
    gaps.push({
      code: 'source_unavailable',
      detail: `source "${String(result.source.source || 'memda-memory')}" is unavailable: ${String(result.source.reason || result.source.error || '')}`.trim(),
      next: null,
    });
  }
  return buildCoverage({
    anchor: { kind: TOOL.SEARCH_MEMORIES, id: String(args.query || '') },
    shape: 'ranked',
    fetched: { count: results.length },
    gaps,
  });
}

/** mcp-server.js:622 — `Math.min(100, Math.max(1, Number(args.limit) || 20))`. */
function deriveKnowledgeQuery(result, args) {
  const entries = list(result.entries);
  if (!entries) return null;
  const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
  return buildCoverage({
    anchor: { kind: TOOL.KNOWLEDGE_QUERY, id: String(args.subject || args.query || '') },
    shape: 'ranked',
    fetched: { count: entries.length },
    gaps: limitGap({ tool: TOOL.KNOWLEDGE_QUERY, args, count: entries.length, limit, max: 100, noun: 'facts' }),
  });
}

/** brain.js:2521 — `Math.min(500, Math.max(1, Number(limit) || 100))`, newest first. */
function deriveKnowledgeTimeline(result, args) {
  const timeline = list(result.timeline);
  if (!timeline) return null;
  const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
  return buildCoverage({
    anchor: { kind: TOOL.KNOWLEDGE_TIMELINE, id: String(args.subject || result.subject || '') },
    shape: 'page',
    fetched: { count: timeline.length },
    gaps: limitGap({ tool: TOOL.KNOWLEDGE_TIMELINE, args, count: timeline.length, limit, max: 500, noun: 'facts' }),
  });
}

/**
 * mcp-server.js:590 — an explicit `name` resolves ONE entity (exact, else fuzzy), so the served
 * count says nothing about the limit; only the unfiltered `listEntities` branch (`brain.js:3314`,
 * `args.limit || 20`) can be at the limit. With a `name` this derivation reports no gap rather than
 * guess.
 */
function deriveEntitySearch(result, args) {
  const entities = list(result.entities);
  if (!entities) return null;
  const limit = Number(args.limit) || 20;
  return buildCoverage({
    anchor: { kind: TOOL.ENTITY_SEARCH, id: String(args.name || '') },
    shape: 'ranked',
    fetched: { count: entities.length },
    gaps: args.name ? [] : limitGap({ tool: TOOL.ENTITY_SEARCH, args, count: entities.length, limit, max: Number.MAX_SAFE_INTEGER, noun: 'entities' }),
  });
}

/**
 * mcp-server.js:610 — the `entity_graph` handler walks `brain.getEntityGraph(entity.id, depth)` with
 * `depth = Math.min(args.depth || 2, 4)` and reports `frontier_count` / `dangling_count` from
 * lib/entity-graph-frontier.js. A non-zero frontier is the depth cap hiding entities: `more_results`
 * with the depth+1 walk as the next call, or next: null at the maximum depth 4.
 * `dangling_count` is data integrity, never a gap — it is reported as the field the result carries.
 */
function deriveEntityGraph(result, args) {
  const nodes = list(result.nodes);
  if (!nodes) return null;
  const depth = Number.isFinite(Number(result.depth)) ? Number(result.depth) : 2;
  const frontier = Number(result.frontier_count) || 0;
  const gaps = frontier > 0
    ? [{
      code: 'more_results',
      detail: depth >= 4
        ? `${frontier} entities lie beyond the maximum depth 4`
        : `${frontier} entities lie beyond depth ${depth}`,
      next: depth >= 4 ? null : { tool: TOOL.ENTITY_GRAPH, args: { ...args, depth: depth + 1 } },
    }]
    : [];
  return buildCoverage({
    anchor: { kind: TOOL.ENTITY_GRAPH, id: String(args.entity_name || '') },
    shape: 'composite',
    fetched: { count: nodes.length },
    gaps,
  });
}

/** mcp-server.js:530 — `brain.listPeople({ limit: args.limit || 50 })`; brain.js:3326 has no max. */
function deriveListPeople(result, args) {
  const people = list(result.people);
  if (!people) return null;
  const limit = Number(args.limit) || 50;
  return buildCoverage({
    anchor: { kind: TOOL.LIST_PEOPLE, id: String(args.relationship || '') },
    shape: 'page',
    fetched: { count: people.length },
    gaps: limitGap({ tool: TOOL.LIST_PEOPLE, args, count: people.length, limit, max: Number.MAX_SAFE_INTEGER, noun: 'people' }),
  });
}

/**
 * mcp-server.js:2577 — `clampLimit(args.limit, 20, 100)` over `brain.listMemories` (newest first),
 * so a full page means OLDER entries exist (:2583 `.slice(0, limit)`); `more_before` names them.
 */
function deriveDiaryRead(result, args) {
  const entries = list(result.entries);
  if (!entries) return null;
  const limit = clampMcpLimit(args.limit, 20, 100);
  return buildCoverage({
    anchor: { kind: TOOL.DIARY_READ, id: String(args.agent || args.session_id || '') },
    shape: 'page',
    fetched: { count: entries.length },
    gaps: limitGap({
      tool: TOOL.DIARY_READ, args, count: entries.length, limit, max: 100, code: 'more_before', noun: 'diary entries (older ones)',
    }),
  });
}

/** mcp-server.js:1232 `lookupMemdaContext` — one `sources` block per leg (memories, ctm_*, entities). */
function deriveLookupContext(result, args) {
  if (!isPlainObject(result) || !isPlainObject(result.sources)) return null;
  return buildCoverage({
    anchor: { kind: TOOL.LOOKUP_CONTEXT, id: String(args.query || result.query || '') },
    shape: 'composite',
    fetched: { count: (list(result.memory_results) || []).length },
    gaps: failedSourceGaps(result.sources),
  });
}

/**
 * mcp-server.js:1761 `buildContextHint` — `sources.lookup` is the same per-leg block map as
 * `memda_lookup_context`, plus the optional `sources.landing` probe (mcp-server.js:1802).
 */
function deriveContextHint(result, args) {
  if (!isPlainObject(result) || !isPlainObject(result.sources)) return null;
  const gaps = failedSourceGaps(result.sources.lookup);
  if (isPlainObject(result.sources.landing) && result.sources.landing.ok === false) {
    gaps.push({
      code: 'source_unavailable',
      detail: `source "landing" is unavailable: ${String(result.sources.landing.error || '').trim() || 'CTM did not answer'}`,
      next: null,
    });
  }
  return buildCoverage({
    anchor: { kind: TOOL.CONTEXT_HINT, id: String(args.query || '') },
    shape: 'composite',
    fetched: { count: (list(result.recommended_tools) || []).length },
    gaps,
  });
}

/** memory/ctm-operational-context.js:155 — `sources.remote_access` / `sources.ctm_sessions`. */
function deriveCtmContext(result, args) {
  if (!isPlainObject(result) || !isPlainObject(result.sources)) return null;
  return buildCoverage({
    anchor: { kind: TOOL.CTM_CONTEXT, id: String(args.query || result.query || '') },
    shape: 'composite',
    fetched: { count: (list(result.session_results) || []).length },
    gaps: failedSourceGaps(result.sources),
  });
}

// ---------------------------------------------------------------------------------------------
// The two scoped readers (lib/agent-memory-tools.js). Both envelopes
// come from the result's own fields plus the bounds the tool itself applied — MAX_LIMIT 10 and
// MAX_BUDGET 8000 are the supported maxima, so a gap's `next` never promises a call the tool would
// clamp away. A refusal/degradation is its own gap: an unverified caller identity is a permission
// refusal, an unresolvable scope or store is an unavailable source, and neither carries
// any memory content (the gap adds a fixed code and a one-line detail — never a note field, a
// quote or a stored source id; the anchor names only what the caller itself asked for).
// ---------------------------------------------------------------------------------------------

const MEMORY_DEFAULT_LIMIT = 5; // lib/agent-memory-tools.js:129 DEFAULT_LIMIT
const MEMORY_MAX_LIMIT = 10; // lib/agent-memory-tools.js:128 MAX_LIMIT
const MEMORY_DEFAULT_BUDGET = 1800; // lib/agent-memory-tools.js:127 DEFAULT_BUDGET
const MEMORY_MAX_BUDGET = 8000; // lib/agent-memory-tools.js:126 MAX_BUDGET

/** lib/agent-memory-tools.js:238 `_resolveLimit` — a nonpositive/malformed value falls back to 5, then [1, 10]. */
function clampMemoryLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return MEMORY_DEFAULT_LIMIT;
  return Math.min(MEMORY_MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/** lib/agent-memory-tools.js:230 `_resolveBudget` — undefined takes 1800; a finite value is clamped down to 8000. */
function clampMemoryBudget(value) {
  if (value === undefined) return MEMORY_DEFAULT_BUDGET;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(MEMORY_MAX_BUDGET, Math.floor(value));
}

// An `invalid_*` refusal is the caller's own malformed argument, and `not_found` is an id that is
// simply not there: neither is a permission or an availability failure, and the fixed gap
// vocabulary can name no rescue call for either — so the derivation makes no coverage claim at all
// rather than a fabricated one, and the result's own status/reason stays the signal.
const MEMORY_NO_CLAIM_REASONS = new Set(['invalid_query', 'invalid_budget', 'invalid_id', 'invalid_context', 'not_found']);

/** The one content-free failure gap shared by both memory readers. */
function memoryFailureGap(status, reason, what) {
  if (MEMORY_NO_CLAIM_REASONS.has(reason)) return null;
  const code = status === 'degraded' || reason === 'scope_unavailable' ? 'source_unavailable' : 'permission_denied';
  const why = reason || (code === 'source_unavailable' ? 'scope_unavailable' : 'caller_unresolved');
  const detail = code === 'source_unavailable'
    ? `${what} could not be read (${why}); no memory content was returned`
    : `the caller identity was not accepted for ${what} (${why}); no memory content was returned`;
  return { code, detail, next: null };
}

/** The refusal reason the tool reported, else the first store diagnostic code (both are internal codes). */
function memoryFailureReason(result) {
  if (typeof result.reason === 'string' && result.reason) return result.reason;
  const diagnostics = list(result.diagnostics) || [];
  const first = diagnostics.find((entry) => isPlainObject(entry) && typeof entry.code === 'string');
  return first ? first.code : '';
}

/**
 * The first SELECTED note the brief did not render, read off the result's own fields only: a `notes`
 * entry whose `id` is a non-empty string that is absent from the rendered `included_ids`. Returns ''
 * when the result reports no `included_ids` array (then nothing can be claimed to have been left
 * out) or when no note carries a usable id — never a value inferred from `omitted_count` alone, and
 * never an id the caller did not receive.
 */
function unrenderedMemoryNoteId(result, notes) {
  if (!Array.isArray(result.included_ids)) return '';
  const rendered = new Set(result.included_ids.filter((id) => typeof id === 'string' && id));
  for (const note of notes) {
    if (!isPlainObject(note)) continue;
    const id = note.id;
    if (typeof id === 'string' && id && !rendered.has(id)) return id;
  }
  return '';
}

/**
 * lib/agent-memory-tools.js:252 `executeRecall` — a bounded ranked page. The storage scan considers
 * at most `limit` candidates (default 5, max 10) and the briefing renders at most `budget`
 * characters (default 1800, max 8000), leaving `omitted_count` selected notes out of
 * `prompt_context`. Either bound is a gap — a full candidate page never says the corpus is
 * exhausted, and a bounded brief never says those notes do not exist — and no next call ever claims
 * more than the tool supports.
 *
 * The result carries every selected note projection (`notes`, each with its `id`) BESIDE the ids the
 * brief actually rendered (`included_ids`), so an unrendered note is identifiable by id as `notes`
 * minus `included_ids` (when nothing was delivered the tool reports `included_ids: []`, so all of
 * them are). Below the maximum budget the next call is the smallest supported widening; AT the
 * maximum there is no wider recall to ask for, so the next call is the exact `memda_memory_read` of
 * the first such id — and `null` when no selected note carries a usable id. Nothing is ever inferred:
 * an id comes only from a note the result itself returned, never from `omitted_count` alone.
 */
function deriveMemoryRecall(result, args) {
  const status = typeof result.status === 'string' ? result.status : '';
  const anchor = { kind: TOOL.MEMORY_RECALL, id: String(args.query || '') };
  if (status === 'refused' || status === 'degraded') {
    const gap = memoryFailureGap(status, memoryFailureReason(result), 'the scoped recall');
    return gap ? buildCoverage({ anchor, shape: 'ranked', fetched: { count: 0 }, gaps: [gap] }) : null;
  }
  const notes = list(result.notes);
  if (!notes || (status !== 'ok' && status !== 'empty')) return null;
  const limit = clampMemoryLimit(args.limit);
  const gaps = limitGap({ tool: TOOL.MEMORY_RECALL, args, count: notes.length, limit, max: MEMORY_MAX_LIMIT, noun: 'matching notes' });
  const omitted = Number(result.omitted_count) || 0;
  if (omitted > 0) {
    const budget = clampMemoryBudget(args.budget) ?? MEMORY_DEFAULT_BUDGET;
    const atCap = budget >= MEMORY_MAX_BUDGET;
    // Below the maximum the next step is the smallest supported widening: twice the budget the tool
    // used, or — from an explicit 0, which renders nothing at all — the tool's own declared default.
    // At the maximum there is no wider call to ask for, so the next step is the exact read of a note
    // the brief left out, named only when the result itself returned that id (notes minus
    // included_ids). No identifiable id — a malformed or missing one — means next stays null.
    const nextBudget = budget > 0 ? Math.min(MEMORY_MAX_BUDGET, budget * 2) : MEMORY_DEFAULT_BUDGET;
    const unrenderedId = atCap ? unrenderedMemoryNoteId(result, notes) : '';
    const next = atCap
      ? (unrenderedId ? { tool: TOOL.MEMORY_READ, args: { id: unrenderedId } } : null)
      : { tool: TOOL.MEMORY_RECALL, args: { ...args, budget: nextBudget } };
    gaps.push({
      code: 'more_results',
      detail: `${omitted} recalled note(s) were not rendered into prompt_context within the ${budget}-character budget`,
      next,
    });
  }
  return buildCoverage({ anchor, shape: 'ranked', fetched: { count: notes.length }, gaps });
}

/**
 * lib/agent-memory-tools.js:283 `executeRead` — ONE stored note. A found note is complete for that
 * note's id alone: the reader fetched the stored note (body, evidence references, revision), NOT the
 * source transcripts its evidence cites, so the envelope claims nothing about those and the result
 * itself carries the `evidence` array. A scope refusal or an unavailable scope is the one gap a read
 * reports; a `not_found` id and a malformed argument carry no claim (MEMORY_NO_CLAIM_REASONS).
 */
function deriveMemoryRead(result, args) {
  const status = typeof result.status === 'string' ? result.status : '';
  const anchor = { kind: TOOL.MEMORY_READ, id: String(result.id || args.id || '') };
  if (status === 'refused' || status === 'degraded') {
    const gap = memoryFailureGap(status, memoryFailureReason(result), 'the note read');
    return gap ? buildCoverage({ anchor, shape: 'single', fetched: { count: 0 }, gaps: [gap] }) : null;
  }
  if (status !== 'ok' || result.found !== true) return null;
  return buildCoverage({ anchor, shape: 'single', fetched: { count: 1 }, gaps: [] });
}

// ---------------------------------------------------------------------------------------------
// The two read-only GitHub readers: lib/github-mcp-tools.js declares the first, and
// github/tools.js answers `{ ok, resource|kind, owner, repo, number, path, ref, data, ... }`. The
// envelope is derived from THAT answer plus the caller's own arguments alone: no account lookup, no
// credential, no child process and no network. This module cannot reach GitHub, and it never
// rewrites, re-orders or omits a single field of the data GitHub returned.
//
// Every anchor below is scoped to the EXACT requested item or search — never "the repository" —
// and names github.com only: no credential, no raw error text and no local filesystem path.
// ---------------------------------------------------------------------------------------------

const GITHUB_RESOURCES = Object.freeze(['repo', 'file', 'issue', 'pull_request', 'checks']);
const GITHUB_SEARCH_KINDS = Object.freeze(['repositories', 'issues', 'pull_requests', 'code']);
const GITHUB_HOST = 'github.com';
const GITHUB_MAX_LIMIT = 100;
const GITHUB_DEFAULT_LIMIT = 20;

/** One typed fact of the result, falling back to the caller's own argument (never an identity). */
function githubFact(result, args, key) {
  const value = result[key];
  return value === undefined || value === null ? args[key] : value;
}

/** A bounded, control-free copy of ONE caller-supplied string, for an anchor id. */
function githubText(value, max) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value.trim()) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) continue;
    out += ch;
    if (out.length >= max) break;
  }
  return out;
}

/** github/tools.js `_clampLimit` — 20 when absent, pinned to [1, 100] when present. */
function clampGithubLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return GITHUB_DEFAULT_LIMIT;
  return Math.min(GITHUB_MAX_LIMIT, Math.max(1, Math.trunc(value)));
}

/**
 * A gap nothing this tool can call closes: the response simply does not carry the fact that would
 * decide completeness, so the envelope records that instead of claiming the read was whole.
 */
function githubUnknownGap(code, detail) {
  return { code, detail, next: null };
}

// The internal caller-identity field the trusted proxy injects (llm/worker-mcp-routing.js
// GITHUB_CALLER_TOOLS). It is never part of a continuation's arguments: the next call carries its
// own identity, and this module has no business echoing one.
const GITHUB_IDENTITY_FIELD = 'parent_agent_session_id';

/** The caller's own typed arguments for a continuation, minus the internal identity field. */
function githubContinuationArgs(args, limit) {
  const { [GITHUB_IDENTITY_FIELD]: _identity, ...rest } = args;
  return { ...rest, limit };
}

/**
 * The next call for a gap a WIDER page can close: the same tool, the same caller-supplied
 * arguments, and `limit = min(100, 2 * current)`. GitHub itself pages, but THESE tools expose no
 * page parameter, so a bigger `per_page` is the only continuation they have — nothing is invented.
 */
function githubLimitGap({ tool, args, limit, detail }) {
  return {
    code: 'more_results',
    detail,
    next: limit >= GITHUB_MAX_LIMIT ? null : { tool, args: githubContinuationArgs(args, Math.min(GITHUB_MAX_LIMIT, limit * 2)) },
  };
}

/** The anchor of ONE read: the exact requested item, never the repository or the ref's history. */
function githubReadAnchor(result, args) {
  const owner = githubText(githubFact(result, args, 'owner'), 100);
  const repo = githubText(githubFact(result, args, 'repo'), 100);
  const base = `${GITHUB_HOST}/${owner}/${repo}`;
  const resource = githubText(githubFact(result, args, 'resource'), 40);
  const ref = githubText(githubFact(result, args, 'ref'), 255);
  if (resource === 'file') {
    return { kind: TOOL.GITHUB_READ, id: `${base}/${githubText(githubFact(result, args, 'path'), 4096)}${ref ? `@${ref}` : ''}` };
  }
  if (resource === 'checks') return { kind: TOOL.GITHUB_READ, id: `${base}@${ref}` };
  const number = githubFact(result, args, 'number');
  if (resource === 'issue' || resource === 'pull_request') {
    return { kind: TOOL.GITHUB_READ, id: Number.isInteger(number) && number > 0 ? `${base}#${number}` : base };
  }
  return { kind: TOOL.GITHUB_READ, id: base };
}

/**
 * The anchor of ONE search: the FIXED tool and the search kind, plus a digest of the query. The
 * query itself is never copied — it is the caller's text, already user-provided, and the anchor
 * needs only to identify the search, not to repeat it.
 */
function githubSearchAnchor(result, args) {
  const kind = githubText(githubFact(result, args, 'kind'), 40);
  const query = typeof result.query === 'string' ? result.query : (typeof args.query === 'string' ? args.query : '');
  const digest = crypto.createHash('sha256').update(query).digest('hex').slice(0, 16);
  return { kind: TOOL.GITHUB_SEARCH, id: `${GITHUB_HOST}/search/${kind}/${digest}` };
}

/** resource=repo: the metadata of ONE repository — a single item, so nothing is left unread. */
function githubRepoFacts(data) {
  if (!isPlainObject(data)) {
    return { shape: 'single', count: 0, gaps: [githubUnknownGap('more_results', 'the repository response could not be verified for completeness')] };
  }
  return { shape: 'single', count: 1, gaps: [] };
}

/**
 * resource=issue|pull_request: ONE item. Its own comments (and a pull request's review comments)
 * are children of that item which this tool has no call for, so a positive count is `more_replies`
 * with next: null — never an invented comment tool or resource.
 */
function githubItemFacts(data) {
  if (!isPlainObject(data)) {
    return { shape: 'single', count: 0, gaps: [githubUnknownGap('more_results', 'the item response could not be verified for completeness')] };
  }
  const comments = data.comments;
  if (!Number.isInteger(comments) || comments < 0) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('more_results', 'the item reported no comment count, so completeness is unknown')] };
  }
  const reviews = data.review_comments;
  if (reviews !== undefined && (!Number.isInteger(reviews) || reviews < 0)) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('more_results', 'the item reported no review-comment count, so completeness is unknown')] };
  }
  const hasReviews = Number.isInteger(reviews) && reviews > 0;
  if (comments === 0 && !hasReviews) return { shape: 'single', count: 1, gaps: [] };
  return {
    shape: 'single',
    count: 1,
    gaps: [githubUnknownGap('more_replies', hasReviews
      ? `the item carries ${comments} comment(s) and ${reviews} review comment(s), which this tool reads no call for`
      : `the item carries ${comments} comment(s), which this tool reads no call for`)],
  };
}

/** Strip ONLY the legal base64 whitespace: GitHub wraps `content` at 60 columns with "\n". */
function githubBase64Normalize(content) {
  let out = '';
  for (const ch of content) {
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === ' ') continue;
    out += ch;
  }
  return out;
}

/**
 * The decoded bytes of CANONICAL base64, or null when `text` is not canonical base64.
 * `Buffer.from(..., 'base64')` silently drops every character it does not recognize and accepts
 * non-canonical padding, so a byte count alone proves nothing: the text must be a 4-character
 * multiple that round-trips back to exactly itself.
 */
function githubBase64Bytes(text) {
  if (text.length % 4 !== 0) return null;
  const decoded = Buffer.from(text, 'base64');
  return decoded.toString('base64') === text ? decoded : null;
}

/**
 * resource=file: the contents entry of ONE path. GitHub answers a FILE as one base64 entry and a
 * DIRECTORY as an array of its immediate entries, which is a partial view by construction (a
 * listing is not recursive and GitHub caps it). An entry is proven whole only when its inline
 * content IS canonical base64 that decodes to EXACTLY its declared size, or when the declared size
 * is exactly 0 — an absent `content` beside a positive size is the API's own "too large to inline"
 * answer, never an empty file, and an explicit `truncated: true` outranks every one of those proofs.
 */
function githubFileFacts(data) {
  if (Array.isArray(data)) {
    return {
      shape: 'page',
      count: data.length,
      gaps: [githubUnknownGap('more_results', 'the path is a directory: the listing is not recursive and GitHub caps it, so entries below it were not read')],
    };
  }
  if (!isPlainObject(data)) {
    return { shape: 'single', count: 0, gaps: [githubUnknownGap('truncated_bytes', 'the file response carried no verifiable entry, so its completeness is unknown')] };
  }
  const size = Number.isInteger(data.size) && data.size >= 0 ? data.size : null;
  // An explicit truncation outranks every other proof, including a declared size of 0.
  if (data.truncated === true) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('truncated_bytes', 'the entry reports itself truncated')] };
  }
  const inline = data.encoding === 'base64' && typeof data.content === 'string';
  if (!inline) {
    // GitHub omits the inline content above its size limit (encoding "none"); only a declared
    // size of 0 proves the missing content IS the whole file.
    return size === 0
      ? { shape: 'single', count: 1, gaps: [] }
      : { shape: 'single', count: 1, gaps: [githubUnknownGap('truncated_bytes', 'the entry carries no inline content, so the file was not read in full')] };
  }
  if (size === null) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('truncated_bytes', 'the entry declares no size, so its inline content cannot be proven complete')] };
  }
  const decoded = githubBase64Bytes(githubBase64Normalize(data.content));
  if (!decoded) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('truncated_bytes', 'the inline content is not canonical base64, so the file was not read in full')] };
  }
  // EXACTLY the declared size: fewer bytes is truncation, more is contradictory metadata — neither
  // proves the entry whole.
  if (decoded.length !== size) {
    return { shape: 'single', count: 1, gaps: [githubUnknownGap('truncated_bytes', `the inline content decodes to ${decoded.length} of ${size} bytes`)] };
  }
  return { shape: 'single', count: 1, gaps: [] };
}

/**
 * resource=checks: the runs of ONE commit ref. GitHub's own `total_count` is the only completeness
 * fact — a page shorter than the requested limit proves nothing — and a run page is widened by
 * `per_page`, which is the `limit` this tool already takes.
 */
function githubChecksFacts(data, { args, limit }) {
  const runs = isPlainObject(data) ? list(data.check_runs) : null;
  if (!runs) {
    return { shape: 'page', count: 0, gaps: [githubUnknownGap('more_results', 'the response carried no check-run array, so completeness is unknown')] };
  }
  const total = data.total_count;
  if (!Number.isInteger(total) || total < 0) {
    return { shape: 'page', count: runs.length, gaps: [githubUnknownGap('more_results', 'the response reported no total_count, so completeness is unknown')] };
  }
  if (total > runs.length) {
    return {
      shape: 'page',
      count: runs.length,
      gaps: [githubLimitGap({ tool: TOOL.GITHUB_READ, args, limit, detail: `${runs.length} of ${total} check run(s) were returned` })],
    };
  }
  // A total_count BELOW the array it came with is contradictory metadata, not a completeness fact:
  // no wider page and no narrower range is invented for it.
  if (total < runs.length) {
    return { shape: 'page', count: runs.length, gaps: [githubUnknownGap('more_results', 'the response reported a total_count below the check runs it returned, so completeness is unknown')] };
  }
  return { shape: 'page', count: runs.length, gaps: [] };
}

/**
 * `memda_github_search`: the items GitHub returned for ONE query. A short or empty page is NEVER
 * proof on its own: completeness needs a valid `total_count` AND `incomplete_results === false`. A
 * response that reports neither says so (fixed detail, next: null) instead of claiming the search
 * finished, and `incomplete_results: true` may need a narrower query this tool cannot invent.
 */
function githubSearchFacts(data, { args, limit }) {
  const items = isPlainObject(data) ? list(data.items) : null;
  if (!items) {
    return { shape: 'ranked', count: 0, gaps: [githubUnknownGap('more_results', 'the search response carried no items array, so completeness is unknown')] };
  }
  const gaps = [];
  const total = data.total_count;
  if (Number.isInteger(total) && total >= 0) {
    if (total > items.length) {
      gaps.push(githubLimitGap({ tool: TOOL.GITHUB_SEARCH, args, limit, detail: `${items.length} of ${total} match(es) were returned` }));
    } else if (total < items.length) {
      // Contradictory metadata (a total below what was returned) proves nothing either way.
      gaps.push(githubUnknownGap('more_results', 'the response reported a total_count below the items it returned, so completeness is unknown'));
    }
  } else {
    gaps.push(githubUnknownGap('more_results', 'the search response reported no total_count, so completeness is unknown'));
  }
  if (data.incomplete_results === true) {
    gaps.push(githubUnknownGap('more_results', 'GitHub reported incomplete_results: the search did not finish over every match'));
  } else if (data.incomplete_results !== false) {
    gaps.push(githubUnknownGap('more_results', 'the search response reported no incomplete_results flag, so completeness is unknown'));
  }
  return { shape: 'ranked', count: items.length, gaps };
}

/** `memda_github_read` — one resource, one item (or one listing/run page), one envelope. */
function deriveGithubRead(result, args) {
  if (result.ok !== true) return null;
  const resource = githubFact(result, args, 'resource');
  if (!GITHUB_RESOURCES.includes(resource)) return null; // an unknown resource: no claim at all
  const limit = clampGithubLimit(args.limit);
  const facts = resource === 'repo' ? githubRepoFacts(result.data)
    : resource === 'file' ? githubFileFacts(result.data)
      : resource === 'checks' ? githubChecksFacts(result.data, { args, limit })
        : githubItemFacts(result.data);
  return buildCoverage({
    anchor: githubReadAnchor(result, args),
    shape: facts.shape,
    fetched: { count: facts.count },
    gaps: facts.gaps,
  });
}

/** `memda_github_search` — one query's page, ranked. */
function deriveGithubSearch(result, args) {
  if (result.ok !== true) return null;
  const kind = githubFact(result, args, 'kind');
  if (!GITHUB_SEARCH_KINDS.includes(kind)) return null; // an unknown kind: no claim at all
  const facts = githubSearchFacts(result.data, { args, limit: clampGithubLimit(args.limit) });
  return buildCoverage({
    anchor: githubSearchAnchor(result, args),
    shape: facts.shape,
    fetched: { count: facts.count },
    gaps: facts.gaps,
  });
}

// ---------------------------------------------------------------------------------------------
// the one call site
// ---------------------------------------------------------------------------------------------

const DERIVATIONS = Object.freeze({
  [TOOL.IMESSAGE_SEARCH]: deriveIMessageSearch,
  [TOOL.IMESSAGE_READ_CHAT]: deriveIMessageReadChat,
  [TOOL.IMESSAGE_LIST_CHATS]: deriveIMessageListChats,
  [TOOL.GET_SESSION]: deriveGetSession,
  [TOOL.SEARCH_SESSIONS]: deriveSearchSessions,
  [TOOL.CONTEXT_PACK]: deriveContextPack,
  [TOOL.HUB_SESSION_READ]: deriveHubSessionRead,
  [TOOL.HUB_READ_FILE]: deriveHubReadFile,
  [TOOL.HUB_LIST]: deriveHubList,
  [TOOL.SEARCH_MEMORIES]: deriveSearchMemories,
  [TOOL.KNOWLEDGE_QUERY]: deriveKnowledgeQuery,
  [TOOL.KNOWLEDGE_TIMELINE]: deriveKnowledgeTimeline,
  [TOOL.ENTITY_SEARCH]: deriveEntitySearch,
  [TOOL.ENTITY_GRAPH]: deriveEntityGraph,
  [TOOL.LIST_PEOPLE]: deriveListPeople,
  [TOOL.DIARY_READ]: deriveDiaryRead,
  [TOOL.LOOKUP_CONTEXT]: deriveLookupContext,
  [TOOL.CONTEXT_HINT]: deriveContextHint,
  [TOOL.CTM_CONTEXT]: deriveCtmContext,
  [TOOL.MEMORY_RECALL]: deriveMemoryRecall,
  [TOOL.MEMORY_READ]: deriveMemoryRead,
  [TOOL.GITHUB_READ]: deriveGithubRead,
  [TOOL.GITHUB_SEARCH]: deriveGithubSearch,
});

const DERIVED_TOOL_NAMES = Object.freeze(Object.keys(DERIVATIONS));

/**
 * When the coverage carries gaps, the notice text becomes the result's FIRST key
 * (`coverage_notice`), so a client that reads only `structuredContent` (Claude Code 2.1.318)
 * still sees it. Complete coverage, or a result without an object envelope, is returned unchanged
 * (the same reference). An existing `coverage_notice` is replaced in place, never duplicated, and
 * no other field moves.
 *
 * @param {object} result a plain object
 * @param {*} coverage the result's `coverage` envelope (derived here or built by the reader)
 * @returns {object} `result`, or a shallow copy with `coverage_notice` first
 */
function withCoverageNotice(result, coverage) {
  const gaps = isPlainObject(coverage) && Array.isArray(coverage.gaps) ? coverage.gaps : [];
  if (gaps.length === 0) return result;
  const notice = coverageNoticeLines(coverage).join('\n');
  if (!notice) return result;
  const { coverage_notice: _replaced, ...rest } = result;
  return { coverage_notice: notice, ...rest };
}

/**
 * Add the coverage envelope to a reader's result, derived from what the result already says,
 * and the notice inside that result when the envelope carries gaps. Returns `result` itself
 * (never a copy) when there is no honest derivation — see the file header.
 *
 * @param {string} toolName
 * @param {object} args the tool call's arguments
 * @param {*} result whatever the tool returned
 * @returns {*} the same result, or a shallow copy carrying `coverage` (and, with gaps, `coverage_notice`)
 */
function attachDerivedCoverage(toolName, args, result) {
  if (!isPlainObject(result)) return result;
  if (result.error !== undefined) return result;
  if (result.coverage !== undefined) {
    // a reader that built its own envelope (the Slack readers): the notice is added, nothing else
    return READER_TOOL_NAMES.has(toolName) ? withCoverageNotice(result, result.coverage) : result;
  }
  const derive = DERIVATIONS[toolName];
  if (typeof derive !== 'function') return result;
  const coverage = derive(result, isPlainObject(args) ? args : {});
  return coverage ? withCoverageNotice({ ...result, coverage }, coverage) : result;
}

module.exports = {
  attachDerivedCoverage,
  DERIVED_TOOL_NAMES,
};
