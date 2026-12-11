'use strict';

// Read-only canonical Tasks projection. No lifecycle, writes, transcript reads or paid decisions.
const { createHash } = require('node:crypto');
const { resolveTasks, normalizePrompt, buildJudgeContexts, RULE_VERSION } = require('./task-grouping');
const LIMIT = 2000;
const TEXT_BUDGET = 2 * 1024 * 1024;
const GRAPH_LIMIT = 4000;
const hash = (value) => createHash('sha256').update(String(value)).digest('hex');
const qualified = (session, prompt) => JSON.stringify([session, prompt]);
const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
const digest = (value) => Buffer.isBuffer(value) ? value.toString('hex') : (value == null ? null : String(value));

function readCanonicalUsageTurns(coreDb, ctmSessionId, { limit = LIMIT } = {}) {
  const cap = Math.max(1, Math.min(LIMIT, Math.trunc(Number(limit)) || LIMIT));
  const tables = ['conversation_turn_index_v2', 'conversation_text_items_v2', 'conversation_item_placement_v2'];
  if (!tables.every((table) => columns(coreDb, table).size > 0)) {
    return { turns: [], canonical_available: false, truncated: false, revision: null };
  }
  const itemCols = columns(coreDb, tables[1]);
  const optional = (col) => itemCols.has(col) ? `i.${col}` : 'NULL';
  const rows = coreDb.prepare(`
    SELECT t.turn_id, t.kind, t.first_position_key AS position_key, t.started_at_ms AS ts,
           substr(i.text, 1, 2048) AS text, length(i.text) AS text_chars,
           ${optional('content_hash')} AS content_hash,
           ${optional('provider_message_digest')} AS provider_message_digest,
           ${optional('source_event_digest')} AS source_event_digest,
           t.updated_at_ms AS revision
      FROM conversation_turn_index_v2 t
      LEFT JOIN conversation_text_items_v2 i ON i.session_id=t.session_id AND i.stable_key=t.prompt_stable_key
      LEFT JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE t.session_id=@session AND (
       (t.kind='human' AND i.turn_id=t.turn_id AND i.kind='user_prompt' AND i.provenance='human' AND p.visible=1)
       OR (t.kind IN ('clear','compaction') AND EXISTS (
         SELECT 1 FROM conversation_text_items_v2 d
         JOIN conversation_item_placement_v2 v ON v.session_id=d.session_id AND v.stable_key=d.stable_key
         WHERE d.session_id=t.session_id AND d.turn_id=t.turn_id AND v.visible=1)))
     ORDER BY t.first_position_key DESC, t.turn_id DESC LIMIT @limit`).all({ session: ctmSessionId, limit: cap + 1 });
  const truncated = rows.length > cap;
  rows.length = Math.min(rows.length, cap);
  rows.reverse();
  let bytes = 0;
  let textTruncated = false;
  const turns = rows.map((row) => {
    const raw = row.text == null ? null : String(row.text);
    const keep = raw != null && bytes + Buffer.byteLength(raw) <= TEXT_BUDGET;
    if (keep) bytes += Buffer.byteLength(raw);
    const clipped = raw != null && (!keep || Number(row.text_chars) > 2048);
    textTruncated ||= clipped;
    return {
      turn_key: `canonical:${row.turn_id}`, canonical_turn_id: row.turn_id,
      provider_session_id: null, prompt_id: null,
      provider_message_digest: digest(row.provider_message_digest), source_event_digest: digest(row.source_event_digest),
      position_key: row.position_key, ts: row.ts, kind: row.kind,
      preview: raw == null ? '' : raw.slice(0, 240), text: keep ? raw : null,
      text_truncated: clipped, detail_available: Number(row.text_chars) > 0,
      identity_basis: 'canonical', source_refs: [],
      content_fingerprint: digest(row.content_hash),
    };
  });
  return { turns, canonical_available: true, truncated, text_truncated: textTruncated,
    revision: rows.reduce((n, row) => Math.max(n, Number(row.revision) || 0), 0) };
}

function fallbackKind(prompt) {
  const text = normalizePrompt(prompt.text ?? prompt.preview);
  if (prompt.kind === 'compaction' || prompt.kind === 'compact_boundary' || /^\/compact(?:\s|$)/.test(text)) return 'compaction';
  if (/^\/clear(?:\s|$)/.test(text)) return 'clear';
  return 'human';
}

function buildTaskSnapshot(coreDb, ctmSessionId, scope, ledger, { legacyDb = null } = {}) {
  const canonical = readCanonicalUsageTurns(coreDb, ctmSessionId);
  const turns = canonical.turns;
  const self = new Set((scope.provider_sessions || []).filter((s) => s.role === 'self').map((s) => s.session_id));
  const byDigest = new Map();
  const index = (type, value, turn) => {
    if (!value) return;
    const key = `${type}:${value}`;
    if (!byDigest.has(key)) byDigest.set(key, new Set());
    byDigest.get(key).add(turn);
  };
  for (const turn of turns) {
    index('provider', turn.provider_message_digest, turn);
    index('event', turn.source_event_digest, turn);
  }
  let ambiguous = 0;
  let pending = 0;
  // Native correlation: native turn id -> the set of CANONICAL human targets the ledger
  // prompt facts carrying that native turn id resolve to. A Codex child call states its
  // parent's NATIVE root turn id; it may be resolved through this index only when exactly one
  // canonical human owns that turn. Several human messages can share one native turn, and
  // charging such a call to an arbitrary one of them would invent an owner, so a multi-target
  // native id keeps its ambiguity explicit (see `native_prompt_ambiguous` below).
  const nativeTargets = new Map();
  // Uniqueness must FAIL CLOSED. A native turn whose membership is not fully proven
  // is poisoned -- one member that resolved to no canonical human, or whose alias list was
  // truncated, is enough, because an unseen member could be the very human that makes the id
  // ambiguous. (`nativeUniquenessUnprovable` below covers the page-level variants of the same
  // reasoning: a capped prompt page, truncated aliases or a capped canonical window can hide a
  // member that was never read at all.)
  const nativePoisoned = new Set();
  let bytes = turns.reduce((n, row) => n + Buffer.byteLength(row.text || ''), 0);
  // A prompt written before `usage_prompts.source_file_id` existed carries NO digest and
  // NO alias -- there is nothing to join on. Its `ts` is the transcript row's own `timestamp`, the
  // SAME value the canonical turn recorded as `started_at_ms`, so an EXACT-equality index is a proof
  // (never a window): the legacy prompt and the canonical human turn are the same transcript row.
  const canonicalHumanByTs = new Map();
  for (const turn of turns) {
    if (turn.position_key == null || turn.kind !== 'human') continue;
    const at = Number(turn.ts);
    if (!canonicalHumanByTs.has(at)) canonicalHumanByTs.set(at, []);
    canonicalHumanByTs.get(at).push(turn);
  }
  for (const prompt of ledger.prompts || []) {
    if (!self.has(prompt.session_id) || !['human', 'user_prompt', 'local_command', 'compact_boundary', 'compaction', 'command', null, undefined].includes(prompt.kind)) continue;
    if (prompt.kind === 'command' && fallbackKind(prompt) === 'human') continue;
    const targets = new Set();
    for (const value of new Set([prompt.provider_message_digest, ...(prompt.aliases || [])])) {
      for (const target of byDigest.get(`provider:${value}`) || []) targets.add(target);
    }
    for (const target of byDigest.get(`event:${prompt.source_event_digest}`) || []) targets.add(target);
    const incomplete = prompt.aliases_truncated === true || ledger.aliases_truncated === true;
    // Only a COMPLETE target set proves anything about a native turn: with truncated aliases
    // the set may be missing the very human that would make the correlation unique.
    if (prompt.native_turn_id) {
      const nativeKey = qualified(prompt.session_id, prompt.native_turn_id);
      if (!nativeTargets.has(nativeKey)) nativeTargets.set(nativeKey, new Set());
      for (const target of targets) nativeTargets.get(nativeKey).add(target.turn_key);
      if (incomplete || targets.size === 0) nativePoisoned.add(nativeKey);
    }
    const ref = { session_id: prompt.session_id, prompt_id: prompt.prompt_id };
    // A SOURCE-LESS prompt (no `source_file_id`) with no digest, no event digest and no
    // aliases has no identity evidence at all, so an EXACT-equal timestamp against a UNIQUE canonical
    // human turn is the only proof available: same transcript row, therefore same turn. Every other
    // shape is left untouched -- a prompt WITH a source file is never matched by time.
    if (targets.size === 0 && !incomplete && prompt.source_less === true
      && !prompt.provider_message_digest && !prompt.source_event_digest
      && (!prompt.aliases || prompt.aliases.length === 0)) {
      const sameStart = canonicalHumanByTs.get(Number(prompt.ts));
      if (sameStart && sameStart.length === 1) targets.add(sameStart[0]);
    }
    if (targets.size === 1 && !incomplete) {
      const turn = [...targets][0];
      if (!turn.source_refs.some((r) => qualified(r.session_id, r.prompt_id) === qualified(ref.session_id, ref.prompt_id))) turn.source_refs.push(ref);
      turn.provider_session_id ??= prompt.session_id;
      turn.prompt_id ??= prompt.prompt_id;
      continue;
    }
    // A canonical window cannot prove an unmatched source prompt is a new/latest turn:
    // its exact canonical target may be just outside the selected window. Keep that gap
    // explicit rather than manufacturing a fallback that can regroup the visible tasks.
    if (canonical.truncated && targets.size === 0) {
      pending += 1;
      continue;
    }
    const isAmbiguous = targets.size > 1;
    if (isAmbiguous) ambiguous += 1;
    else pending += 1;
    const raw = prompt.text == null ? null : String(prompt.text).slice(0, 2048);
    const keep = raw != null && bytes + Buffer.byteLength(raw) <= TEXT_BUDGET;
    if (keep) bytes += Buffer.byteLength(raw);
    turns.push({ turn_key: `source:${hash(qualified(prompt.session_id, prompt.prompt_id))}`,
      canonical_turn_id: null, provider_session_id: prompt.session_id, prompt_id: prompt.prompt_id,
      provider_message_digest: prompt.provider_message_digest ?? null, source_event_digest: prompt.source_event_digest ?? null,
      position_key: null, ts: prompt.ts, kind: fallbackKind(prompt), preview: String(prompt.preview || '').slice(0, 240),
      text: keep ? raw : null, text_truncated: !keep || prompt.overview_text_truncated === true,
      detail_available: prompt.detail_available === true, identity_basis: isAmbiguous ? 'ambiguous' : 'source_pending',
      source_refs: [ref], content_fingerprint: prompt.content_fingerprint ?? null,
    });
  }
  // Canonical positions remain authoritative among canonical rows. Fallback timestamps only order
  // unresolved display rows; they are never attribution evidence.
  const canonicalTurns = turns.filter((t) => t.position_key != null);
  const fallbackTurns = turns.filter((t) => t.position_key == null).sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0) || a.turn_key.localeCompare(b.turn_key));
  const ordered = [...canonicalTurns];
  for (const fallback of fallbackTurns) {
    const index = ordered.findIndex((t) => (Number(t.ts) || 0) > (Number(fallback.ts) || 0));
    if (index < 0) ordered.push(fallback); else ordered.splice(index, 0, fallback);
  }
  turns.splice(0, turns.length, ...ordered);
  const turnWindowTruncated = turns.length > LIMIT;
  const truncated = canonical.truncated || ledger.prompts_truncated === true || turnWindowTruncated;
  const selected = turnWindowTruncated ? turns.slice(-LIMIT) : turns;
  for (const [index, turn] of selected.entries()) turn.order_key = String(index).padStart(8, '0');
  const fingerprint = hash(JSON.stringify([RULE_VERSION, selected.map((t) => [t.turn_key, t.kind, t.position_key, t.ts, t.provider_message_digest, t.source_event_digest, t.content_fingerprint, t.identity_basis, t.source_refs.map((r) => [r.session_id, r.prompt_id]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]) ]));
  const legacyCols = legacyDb ? columns(legacyDb, 'usage_turn_tasks') : new Set();
  const migrationAvailable = ['session_id', 'turn_id', 'user_task_turn_id'].every((c) => legacyCols.has(c));
  const migrationCandidates = [];
  let migrationAmbiguous = 0;
  if (migrationAvailable) {
    const old = legacyDb.prepare(`SELECT turn_id, user_task_turn_id FROM usage_turn_tasks
      WHERE session_id=? ${legacyCols.has('owner') ? "AND owner='ctm'" : ''} AND user_task_turn_id IS NOT NULL ORDER BY position_key LIMIT ${LIMIT + 1}`).all(ctmSessionId);
    const canonicalIds = new Set(selected.map((t) => t.canonical_turn_id).filter(Boolean));
    const candidates = new Map();
    for (const row of old.slice(0, LIMIT)) if (canonicalIds.has(row.turn_id) && canonicalIds.has(row.user_task_turn_id)) {
      if (!candidates.has(row.turn_id)) candidates.set(row.turn_id, new Set());
      candidates.get(row.turn_id).add(row.user_task_turn_id);
    }
    for (const [turnId, heads] of candidates) {
      if (heads.size !== 1 || old.length > LIMIT) { migrationAmbiguous += 1; continue; }
      migrationCandidates.push({ turn_key: `canonical:${turnId}`, canonical_turn_id: turnId, user_head_turn_key: `canonical:${[...heads][0]}` });
    }
  }
  const canonicalGeneration = columns(coreDb, 'conversation_session_generation_v2').has('generation')
    ? coreDb.prepare('SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?').get(ctmSessionId)?.generation ?? null : null;
  return { ctm_session_id: ctmSessionId, ledger_revision: ledger.revision ?? null, canonical_generation: canonicalGeneration, turns: selected, complete: canonical.canonical_available && !scope.scope_truncated && !truncated && pending === 0 && ambiguous === 0,
    canonical_available: canonical.canonical_available, truncated, ambiguous_count: ambiguous, pending_count: pending,
    // The two window caps the projection's accounting reports SEPARATELY from `truncated` (which
    // stays the canonical-identity state). Plain booleans: this snapshot is persisted IPC, and no
    // ephemeral correlation map may ride it.
    canonical_window_truncated: canonical.truncated === true, turn_window_truncated: turnWindowTruncated,
    fingerprint, canonical_revision: canonical.revision, migration_unavailable: !migrationAvailable, migration_ambiguous_count: migrationAmbiguous, migration_candidates: migrationCandidates,
    // INTERNAL hand-off to projectTasks (readTaskProjection removes it): the projection is the
    // only consumer, so the snapshot's wire shape is unchanged.
    // `unprovable` is the page-level half: when the prompt page, the alias sets or the
    // canonical window were capped, a native turn's membership cannot be proven at all, so no
    // native id may be treated as unique.
    native_prompt_index: {
      targets: nativeTargets,
      poisoned: nativePoisoned,
      unprovable: canonical.truncated === true || ledger.prompts_truncated === true || ledger.aliases_truncated === true,
    } };
}

const METRICS = ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'cost_micros', 'unpriced_calls', 'output_lower_bound'];
// The buckets an EMPTY row cannot certify on its own: when the full session totals are unavailable or
// the rollup was capped, a zero here is the projection's own bookkeeping, not the ledger's evidence.
const ZERO_METRICS = ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'cost_micros', 'unpriced_calls'];
function emptyTotals() { return Object.fromEntries([...METRICS.map((k) => [k, 0]), ['first_ts', null], ['last_ts', null]]); }
// A rollup row is PRICED evidence when it carries a cost AND at least one of its calls is not
// unpriced. `addTotals` and the accounting's known-cost subtotal share this ONE predicate, so the
// summed value and the "did any priced call contribute?" flag can never disagree.
function isPricedRow(row) {
  return row.cost_micros != null && (Number(row.calls) || 0) > (Number(row.unpriced_calls) || 0);
}
function addTotals(total, row) {
  const previousCalls = total.calls;
  const previousCost = total.cost_micros;
  for (const key of METRICS) if (key !== 'cost_micros') total[key] += Number(row[key]) || 0;
  if (isPricedRow(row)) total.cost_micros = (previousCost ?? 0) + Number(row.cost_micros);
  else if (previousCalls === 0 && total.calls > 0) total.cost_micros = null;
  if (row.first_ts != null) total.first_ts = total.first_ts == null ? row.first_ts : Math.min(total.first_ts, row.first_ts);
  if (row.last_ts != null) total.last_ts = total.last_ts == null ? row.last_ts : Math.max(total.last_ts, row.last_ts);
}

// --- Truthful attribution accounting -------------------------------------------
// `linked` sums the human/user_prompt rows the Tasks and Prompts tables actually render, `unlinked`
// sums the explicit unlinked buckets (a /clear or /compact divider that owns calls, a delegated
// brief, a native turn that could not be proven), and `omitted` is whatever the SESSION total holds
// beyond both. Conservation is ASSERTED, never clamped: linked + unlinked + omitted === session,
// and a difference in either direction is an explicit incomplete reason.
const ATTRIBUTION_LIMIT = 32;
// Every incompleteness signal a projection can observe, paired with its public reason code. These
// are the diagnostic codes; the page translates them into user-facing language.
const ATTRIBUTION_FLAGS = [
  ['rollup_truncated', 'rollup_truncated'],
  ['prompts_truncated', 'prompt_page_truncated'],
  ['aliases_truncated', 'prompt_aliases_truncated'],
  ['canonical_window_truncated', 'canonical_window_truncated'],
  ['canonical_unavailable', 'canonical_unavailable'],
  ['turn_window_truncated', 'turn_window_truncated'],
  ['scope_truncated', 'scope_truncated'],
  ['agent_graph_truncated', 'agent_graph_truncated'],
  ['stored_relations_truncated', 'stored_relations_truncated'],
  ['prompt_facts_unavailable', 'prompt_facts_unavailable'],
  ['event_identity_unavailable', 'event_identity_unavailable'],
];

// Only a human/user_prompt turn is a row Tasks or Prompts shows. A divider (`/clear`, `/compact`)
// can own usage but is filtered out of the tables, so its calls must be counted in a visible
// unlinked bucket instead of being charged to a human or silently dropped.
function isPromptTurn(turn) { return turn.kind === 'human' || turn.kind === 'user_prompt'; }

// Per-row attribution state. A UNIQUE canonical source ref (or a source-admitted fallback row
// carrying its own facts) is linked; a canonical human with no proven source ref still awaits
// attribution, even when its displayed total is blank.
function attributionStatusOf(turn) {
  if (!isPromptTurn(turn)) return 'non_prompt';
  if (turn.identity_basis === 'source_pending') return 'source_linked';
  const refs = Array.isArray(turn.source_refs) ? turn.source_refs : [];
  return turn.identity_basis === 'canonical' && refs.length > 0 ? 'linked' : 'pending';
}

// A raw rollup row MEASURED a bucket only when it carries a finite NUMBER for it -- never a coerced
// boolean, empty string or numeric string. `cost_micros` is measured only when a PRICED call actually
// contributed; an all-unpriced row's null cost is unknown PRICING, which its own unpriced count
// reports.
function isMeasured(row, key) {
  if (key === 'cost_micros') return isPricedRow(row);
  const value = row[key];
  return typeof value === 'number' && Number.isFinite(value);
}

// `missing` collects the buckets at least one contributing row did NOT measure, so the projected sum
// is a LOWER BOUND; the caller tracks the measured buckets separately, so a bucket with a known part
// keeps that part instead of being reported as wholly unavailable.
function metricsMissingIn(row, missing) {
  for (const key of METRICS) {
    if (key === 'cost_micros') continue;
    if (!isMeasured(row, key)) missing.add(key);
  }
  if (row.cost_micros == null && (Number(row.calls) || 0) > (Number(row.unpriced_calls) || 0)) missing.add('cost_micros');
}

function unlinkedBucketFor(buckets, reason) {
  if (!buckets.has(reason)) buckets.set(reason, { reason, totals: emptyTotals(), models: new Map(), missing: new Set(), measured: new Set(), rows: 0 });
  return buckets.get(reason);
}

const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function attributionOf({ sessionTotals, turns, unlinked, flags, rows, priced, missing, measured }) {
  const linkedTotals = emptyTotals();
  const pendingTotals = emptyTotals();
  const unlinkedTotals = emptyTotals();
  // Metrics this projection cannot vouch for: a contributing row that never carried the field, AND
  // an authoritative session metric that is unknown while the projection has contributions. Both are
  // explicit `unavailable_metrics` entries -- never a bare numeric zero.
  const unavailable = new Set();
  let pendingTurns = 0;
  for (const turn of turns) {
    if (!isPromptTurn(turn)) continue;
    addTotals(linkedTotals, turn.totals);
    if (turn.attribution_status === 'pending') { addTotals(pendingTotals, turn.totals); pendingTurns += 1; }
    for (const key of turn.missing_metrics || []) unavailable.add(key);
  }
  for (const bucket of unlinked) {
    addTotals(unlinkedTotals, bucket.totals);
    for (const key of bucket.missing_metrics || []) unavailable.add(key);
  }
  // An ALL-UNPRICED session legitimately has no known cost, and its own unpriced count is the
  // evidence for that: unknown PRICING, not a missing token total. Every other authoritative metric
  // is required, and an unknown one is an explicit incompleteness reason.
  const sessionValue = (key) => (sessionTotals ? finiteOrNull(sessionTotals[key]) : null);
  const allCallsUnpriced = sessionTotals != null && sessionValue('calls') != null
    && sessionValue('unpriced_calls') != null && sessionValue('unpriced_calls') === sessionValue('calls');
  const metrics = {};
  const mismatched = [];
  for (const key of METRICS) {
    const session = sessionValue(key);
    // A projected sum that is missing a contributing metric is UNAVAILABLE, not zero: the known part
    // stays on the row/bucket it was measured on (and is named in `projected_partial`), rather than
    // being certified as an observed total here.
    const linked = missing.linked.has(key) ? null : finiteOrNull(linkedTotals[key]);
    const unlinkedValue = missing.unlinked.has(key) ? null : finiteOrNull(unlinkedTotals[key]);
    metrics[key] = { session, linked, unlinked: unlinkedValue,
      omitted: session == null || linked == null || unlinkedValue == null ? null : session - linked - unlinkedValue };
    if (key === 'calls') continue;
    if (session == null) {
      if (!(key === 'cost_micros' && allCallsUnpriced)) unavailable.add(key);
      continue;
    }
    if (linked == null || unlinkedValue == null) { unavailable.add(key); continue; }
    if (session !== linked + unlinkedValue) mismatched.push(key);
  }
  const reasons = [];
  const push = (code) => { if (!reasons.includes(code)) reasons.push(code); };
  if (metrics.calls.session == null) push('session_totals_unavailable');
  else if (metrics.calls.linked == null || metrics.calls.unlinked == null) unavailable.add('calls');
  else if (metrics.calls.omitted > 0) push('call_shortfall');
  else if (metrics.calls.omitted < 0) push('call_overcount');
  if (mismatched.includes('cost_micros')) push('cost_mismatch');
  if (mismatched.some((key) => key !== 'cost_micros')) push('metrics_mismatch');
  for (const [flag, code] of ATTRIBUTION_FLAGS) if (flags[flag] === true) push(code);
  if (unavailable.size > 0) push('metrics_unavailable');
  // The known cost subtotal tracks whether ANY PRICED call contributed. Only sides that actually
  // hold rows are considered, so an EMPTY side can never manufacture a zero next to an all-unpriced
  // one. All-unpriced nonempty usage stays null (its unpriced counts are the evidence); a known
  // priced zero-rate call is zero; mixed priced/unpriced keeps the real subtotal plus its unpriced
  // count. A zero subtotal for a scope with NO contributing call is claimed only when that empty
  // scope is actually PROVEN: complete query (uncapped rollup, untruncated scope) and authoritative
  // finite numeric zero totals for every accounting bucket. Otherwise the subtotal stays unknown.
  const costSides = [];
  if (rows.linked > 0) costSides.push({ priced: priced.linked === true, calls: Number(linkedTotals.calls) || 0, value: linkedTotals.cost_micros });
  if (rows.unlinked > 0) costSides.push({ priced: priced.unlinked === true, calls: Number(unlinkedTotals.calls) || 0, value: unlinkedTotals.cost_micros });
  const emptyScopeProven = flags.rollup_truncated !== true && flags.scope_truncated !== true
    && METRICS.every((key) => finiteOrNull(sessionTotals?.[key]) === 0);
  let knownCost;
  if (costSides.some((side) => side.priced)) knownCost = costSides.reduce((n, side) => n + (side.value == null ? 0 : side.value), 0);
  else if (costSides.every((side) => side.calls === 0) && emptyScopeProven) knownCost = 0;
  else knownCost = null;
  // Which side of the identity is only a BOUNDED SUBTOTAL (`missing`), and the part of it that IS
  // known (`measured`). A partial side whose known part was never measured reports null — an
  // initialized zero is not a contribution.
  const projectedKnown = { linked: {}, unlinked: {} };
  for (const key of missing.linked) projectedKnown.linked[key] = measured.linked.has(key) ? finiteOrNull(linkedTotals[key]) : null;
  for (const key of missing.unlinked) projectedKnown.unlinked[key] = measured.unlinked.has(key) ? finiteOrNull(unlinkedTotals[key]) : null;
  return {
    session_calls: metrics.calls.session,
    linked_calls: metrics.calls.linked,
    unlinked_calls: metrics.calls.unlinked,
    omitted_calls: metrics.calls.omitted,
    complete: reasons.length === 0,
    reasons: reasons.slice(0, ATTRIBUTION_LIMIT),
    // Calls held by a rendered prompt row whose SOURCE link is still unproven: their counts stay
    // visible on the row, and this is the count the page reports separately from `unlinked_calls`.
    pending_calls: Number(pendingTotals.calls) || 0,
    pending_turns: pendingTurns,
    known_cost_micros: knownCost,
    unpriced_calls: (Number(linkedTotals.unpriced_calls) || 0) + (Number(unlinkedTotals.unpriced_calls) || 0),
    metrics,
    // Which side of the identity is a bounded SUBTOTAL rather than an observed total. The measured
    // contributions themselves stay on every turn/bucket row (`missing_metrics`), so a caller never
    // has to reconstruct them from a sum that was deliberately not certified.
    projected_partial: { linked: [...missing.linked].sort().slice(0, ATTRIBUTION_LIMIT), unlinked: [...missing.unlinked].sort().slice(0, ATTRIBUTION_LIMIT) },
    // The KNOWN part of each partial side, in the metric's own unit (micro-dollars for cost_micros);
    // null where nothing was measured. Never a bare zero for an unmeasured side.
    projected_known: projectedKnown,
    mismatched_metrics: mismatched,
    unavailable_metrics: [...unavailable].sort().slice(0, ATTRIBUTION_LIMIT),
    sources: Object.fromEntries(ATTRIBUTION_FLAGS.map(([flag]) => [flag, flags[flag] === true])),
  };
}

function storedRelations(ledgerDb, snapshot) {
  const cols = columns(ledgerDb, 'usage_task_turns');
  if (!cols.has('ctm_session_id') || !cols.has('turn_key')) return { rows: [], migrationRows: [], pending: true };
  const allowed = ['turn_key', 'user_relation', 'judge_relation', 'judge_probability', 'judge_model', 'judge_fingerprint', 'content_fingerprint', 'source_refs_json','source_event_digest'];
  const select = allowed.map((name) => cols.has(name) ? name === 'source_refs_json' ? `substr(t.${name},1,262145) AS ${name}` : `t.${name}` : `NULL AS ${name}`).join(', ');
  const params = { session: snapshot.ctm_session_id, keys: JSON.stringify(snapshot.turns.map((turn) => turn.turn_key)) };
  // Exact admitted keys use the composite primary key. Archived history cannot evict a current
  // override/judgment from the bounded reply, while an exactly resurfacing identity retains intent.
  const rows = ledgerDb.prepare(`SELECT ${select} FROM usage_task_turns t WHERE t.ctm_session_id=@session
    AND t.turn_key IN(SELECT value FROM json_each(@keys)) ORDER BY t.turn_key LIMIT ${LIMIT + 1}`).all(params);
  const candidates = [];
  const hasRefIndex = columns(ledgerDb,'usage_task_source_refs').has('provider_session_id');
  if (hasRefIndex) candidates.push(`SELECT r.turn_key FROM json_each(@refs) j JOIN usage_task_source_refs r
    ON r.ctm_session_id=@session AND r.provider_session_id=json_extract(j.value,'$.session_id') AND r.prompt_id=json_extract(j.value,'$.prompt_id')`);
  if (cols.has('source_event_digest')) candidates.push(`SELECT e.turn_key FROM json_each(@events) j JOIN usage_task_turns e
    ON e.ctm_session_id=@session AND e.source_event_digest=j.value`);
  const migrationRows = candidates.length ? ledgerDb.prepare(`WITH candidate_keys AS (${candidates.join(' UNION ')})
    SELECT ${select} FROM candidate_keys k JOIN usage_task_turns t ON t.ctm_session_id=@session AND t.turn_key=k.turn_key
    WHERE t.turn_key NOT IN(SELECT value FROM json_each(@keys)) ORDER BY t.turn_key LIMIT ${LIMIT + 1}`).all({ ...params,
    refs: JSON.stringify(snapshot.turns.flatMap((turn)=>turn.source_refs)), events: JSON.stringify(snapshot.turns.map((turn)=>turn.source_event_digest).filter(Boolean)),
  }) : [];
  return { rows: rows.slice(0,LIMIT), migrationRows: migrationRows.slice(0,LIMIT),
    migrationUnavailable: !hasRefIndex && !cols.has('source_event_digest'),
    truncated: rows.length > LIMIT || migrationRows.length > LIMIT, pending: false };
}

// Query each graph relation once. Parent-tool edges must resolve through the source file's
// actual agent identity; conflicting edges and cycles stay unlinked.
function readAgentGraph(db, ids) {
  const params = { ids: JSON.stringify(ids) };
  if (!columns(db, 'usage_agents').size || !columns(db, 'usage_spawns').has('source_file_id')) return { agents: [], spawns: [], truncated: false };
  const agents = db.prepare(`SELECT session_id,agent_id,parent_tool_use_id FROM usage_agents WHERE session_id IN (SELECT value FROM json_each(@ids)) ORDER BY session_id,agent_id LIMIT ${GRAPH_LIMIT + 1}`).all(params);
  // A spawn row written BEFORE the `source_file_id` column existed still names the
  // prompt it ran under. The join is therefore a LEFT JOIN and the row survives on its prompt_id
  // alone: the parser sets `prompt_id` only when the spawning file IS the main thread
  // (claude-parse.js), so a sourceless row with a prompt_id is provably a MAIN-THREAD spawn, whose
  // parent agent is the empty (main) agent id. A sourceless row with NO prompt_id proves nothing and
  // is excluded here rather than resolved to an invented owner.
  const spawns = db.prepare(`SELECT s.session_id, s.tool_use_id, s.prompt_id,
      CASE WHEN f.file_id IS NOT NULL THEN f.agent_id
           WHEN s.source_file_id IS NULL AND s.prompt_id IS NOT NULL THEN ''
           ELSE NULL END AS parent_agent_id
    FROM usage_spawns s
    LEFT JOIN usage_files f ON f.file_id = s.source_file_id AND f.session_id = s.session_id
   WHERE s.session_id IN (SELECT value FROM json_each(@ids))
     AND (f.file_id IS NOT NULL OR (s.source_file_id IS NULL AND s.prompt_id IS NOT NULL))
   ORDER BY s.session_id, s.tool_use_id, s.source_file_id
   LIMIT ${GRAPH_LIMIT + 1}`).all(params);
  return { agents: agents.slice(0, GRAPH_LIMIT), spawns: spawns.slice(0, GRAPH_LIMIT), truncated: agents.length > GRAPH_LIMIT || spawns.length > GRAPH_LIMIT };
}

// The delegation edges a LEAD transcript recorded (usage_delegations), joined to the
// source file's own agent identity so a Claude subagent file resolves through its spawn chain.
//
// Both ends must be IN SCOPE: an edge found in a transcript outside the session is ignored,
// so a misparented worker keeps its named gap rather than acquiring a launch that never happened.
// One row past the cap is the truncation probe -- a CAPPED edge set can never prove the absence of
// an edge, so every delegated row says so instead of guessing from a partial view.
const DELEGATION_EDGE_LIMIT = 20000;
// MAX_PROXY_TIMEOUT_MS (packages/agent/bin/memda-mcp-stdio.js:37): the longest the proxy can hold a
// delegation CALL open, and therefore the widest gap there can ever be between a launch call and
// the worker record it created. The legacy recovery window is exactly this, so a launch can
// never be matched to a call older than the deadline that could have produced it.
const MAX_PROXY_TIMEOUT_MS = 900000;
// The worker-launch fallback window: the same physical bound as the launch-attempt lookup -- a worker record can never
// be newer than the launch call that created it by more than the proxy deadline.
const WORKER_LAUNCH_WINDOW_MS = MAX_PROXY_TIMEOUT_MS;
function readDelegationEdges(db, workerIds, sessionIds) {
  if (!columns(db, 'usage_delegations').size) return { edges: [], truncated: false };
  // The edge's agent is the agent its file's CALLS are stored under. A Codex root rollout's file
  // row keeps the raw thread id, which equals the session id, while its calls use the ledger's
  // main-agent id '' (codex-parse.js agentFor) -- so a root thread is read as ''.
  const rows = db.prepare(`SELECT d.session_id, d.call_id, d.prompt_id, d.worker_ctm_session_id, d.generation, d.ts,
      CASE WHEN f.provider = 'codex' AND lower(f.agent_id) = lower(d.session_id) THEN '' ELSE f.agent_id END AS agent_id
    FROM usage_delegations d JOIN usage_files f ON f.file_id = d.source_file_id
    WHERE d.worker_ctm_session_id IN (SELECT value FROM json_each(@workers))
      AND d.session_id IN (SELECT value FROM json_each(@sessions))
    ORDER BY d.worker_ctm_session_id, d.generation, d.session_id, d.call_id LIMIT ${DELEGATION_EDGE_LIMIT + 1}`)
    .all({ workers: JSON.stringify(workerIds), sessions: JSON.stringify(sessionIds) });
  return { edges: rows.slice(0, DELEGATION_EDGE_LIMIT), truncated: rows.length > DELEGATION_EDGE_LIMIT };
}

// The delegation ATTEMPTS a LEAD transcript recorded (usage_delegation_attempts): every
// `memda_delegate_implementation` / `memda_resume_worker` call the lead MADE, whatever its result
// said -- including the launch whose result a transport deadline destroyed and which
// therefore has no edge at all.
//
// The lookup is by the two keys the launch fallback resolves against, never by worker: the lead's own call id
// (exact, the recorded-call path) and the argument the call was made with (the legacy path, which still has
// to be bounded by time at the call site). Agent identity is resolved with the SAME CASE a
// delegation edge uses, so a recovered launch points at exactly the same target key an accepted one
// would. `sessionIds` must already be the scope's own provider sessions: an attempt made by a
// transcript outside the session can never own a row here.
const DELEGATION_ATTEMPT_LIMIT = 20000;
function readDelegationAttempts(db, sessionIds, callIds, argKeys) {
  if (!columns(db, 'usage_delegation_attempts').size) return { attempts: [], truncated: false };
  const strings = (values) => (Array.isArray(values) ? values.filter((v) => typeof v === 'string' && v !== '') : []);
  const calls = strings(callIds);
  const args = strings(argKeys);
  // No key to look up: an empty key set must not degenerate into "every attempt in scope".
  if (calls.length === 0 && args.length === 0) return { attempts: [], truncated: false };
  const rows = db.prepare(`SELECT a.session_id, a.call_id, a.prompt_id, a.tool, a.arg_key, a.ts,
      CASE WHEN f.provider = 'codex' AND lower(f.agent_id) = lower(a.session_id) THEN '' ELSE f.agent_id END AS agent_id
    FROM usage_delegation_attempts a JOIN usage_files f ON f.file_id = a.source_file_id
    WHERE a.session_id IN (SELECT value FROM json_each(@sessions))
      AND (a.call_id IN (SELECT value FROM json_each(@calls)) OR a.arg_key IN (SELECT value FROM json_each(@args)))
    ORDER BY a.session_id, a.call_id LIMIT ${DELEGATION_ATTEMPT_LIMIT + 1}`)
    .all({ sessions: JSON.stringify(sessionIds), calls: JSON.stringify(calls), args: JSON.stringify(args) });
  return { attempts: rows.slice(0, DELEGATION_ATTEMPT_LIMIT), truncated: rows.length > DELEGATION_ATTEMPT_LIMIT };
}

function projectTasks(ledgerDb, snapshot, scope, ledger, { grouping = 'heuristics', nativeIndex = null } = {}) {
  const preRedactionRules = resolveTasks(snapshot.turns, { grouping: 'heuristics' });
  const ruleByKey = new Map(preRedactionRules.map((turn) => [turn.turn_key, turn]));
  const redactions = require('./detail-read').readCanonicalRedactions(ledgerDb, snapshot.ctm_session_id, scope, snapshot.turns);
  for (const turn of snapshot.turns) {
    const redaction = redactions.get(turn.turn_key);
    if (!redaction) continue;
    turn.text = null; turn.preview = ''; turn.detail_available = false;
    turn.purged = redaction.purged; turn.redaction_unresolved = redaction.redaction_unresolved;
    turn.rule_relation = ruleByKey.get(turn.turn_key)?.rule_relation;
    turn.rule_source = ruleByKey.get(turn.turn_key)?.rule_source;
  }
  if (redactions.size) snapshot.fingerprint = hash(JSON.stringify([snapshot.fingerprint, [...redactions.entries()].sort((a,b)=>a[0].localeCompare(b[0]))]));
  const stored = storedRelations(ledgerDb, snapshot);
  const byKey = new Map(stored.rows.map((r) => [r.turn_key, r]));
  let archivedMigrationAmbiguous = 0;
  const eventTargets = new Map();
  for (const turn of snapshot.turns) if (turn.source_event_digest) eventTargets.set(turn.source_event_digest,(eventTargets.get(turn.source_event_digest)||0)+1);
  const persisted = snapshot.turns.map((turn) => {
    let prior = byKey.get(turn.turn_key);
    let basis = 'exact_key';
    if (!prior && !stored.truncated && turn.canonical_turn_id && turn.identity_basis === 'canonical') {
      const current = new Set(turn.source_refs.map((r) => qualified(r.session_id, r.prompt_id)));
      const matches = stored.migrationRows.filter((r) => {
        if (turn.source_event_digest && r.source_event_digest === turn.source_event_digest
          && eventTargets.get(turn.source_event_digest)===1) return true;
        let old;
        try { old = JSON.parse(r.source_refs_json || '[]'); } catch { return false; }
        return Array.isArray(old) && old.length > 0 && old.every((ref) => current.has(qualified(ref.session_id, ref.prompt_id)));
      });
      if (matches.length === 1) { prior = matches[0]; basis = 'exact_source_refs'; }
      else if (matches.length > 1) archivedMigrationAmbiguous += 1;
    }
    return prior ? { ...turn, user_relation: prior.user_relation, judge_relation: prior.judge_relation,
      judge_probability: prior.judge_probability, judge_model: prior.judge_model, judge_fingerprint: prior.judge_fingerprint,
      persistence_basis: basis, migrated_from_turn_key: basis === 'exact_source_refs' ? prior.turn_key : null } : turn;
  });
  const judgeContexts = buildJudgeContexts(persisted);
  for (let index = 0; index < persisted.length; index++) persisted[index].judge_context_fingerprint = judgeContexts[index].fingerprint;
  const resolved = resolveTasks(persisted, { grouping });
  const resolvedByKey = new Map(resolved.map((turn)=>[turn.turn_key,turn]));
  const refs = new Map();
  for (const turn of resolved) for (const ref of turn.source_refs) {
    const key = qualified(ref.session_id, ref.prompt_id);
    if (!refs.has(key)) refs.set(key, new Set());
    refs.get(key).add(turn.turn_key);
  }
  // A call's prompt id is EITHER a qualified source prompt (the event-derived prompt id of a
  // human event, or a legacy native id that IS the prompt id) or, for a Codex child, a NATIVE
  // turn id. The direct qualified ref wins; the native index is consulted only when there is
  // no direct ref, and its result is only usable when it names ONE canonical turn AND that
  // uniqueness is PROVEN.
  //
  // For a RAW native id, the native evidence is consulted BEFORE a legacy direct
  // ref. A legacy row can carry the raw native id as its prompt_id, which puts a single-member
  // direct ref in `refs` for a native turn that is NOW known to have several (or unresolved)
  // members -- the stale single-member view must not outrank the newer, complete evidence. An
  // EVENT-derived id (the public `codex-prompt:<64 hex>` wire format) is not a native id, so its
  // direct ref still wins unchanged.
  const CODEX_EVENT_PROMPT_ID = /^codex-prompt:[0-9a-f]{64}$/;
  const native = nativeIndex && nativeIndex.targets instanceof Map ? nativeIndex : null;
  const resolvePromptTargets = (sessionId, promptId) => {
    const key = qualified(sessionId, promptId);
    const direct = refs.get(qualified(sessionId, promptId));
    const bucket = native?.targets.get(key);
    const proven = bucket ? (!native.poisoned.has(key) && native.unprovable !== true) : false;
    // Raw native id WITH native evidence: that evidence decides, whatever a legacy ref says.
    if (bucket && !CODEX_EVENT_PROMPT_ID.test(String(promptId))) return { targets: bucket, native: true, proven };
    if (direct && direct.size > 0) return { targets: direct, native: false, proven: true };
    if (bucket) return { targets: bucket, native: true, proven };
    // No native evidence at all: the legacy exact-ref path is preserved (an unknown native id that
    // no prompt fact claims stays unresolved, exactly as before).
    return { targets: null, native: false, proven: false };
  };
  const unresolvedReason = (resolved) => {
    const { targets, native: fromNative, proven } = resolved;
    // A native turn that could not be proven unique is its own counted reason: never an arbitrary
    // first target, and never silently unlinked either.
    if (fromNative && !proven) {
      return targets && targets.size > 1 ? 'native_prompt_ambiguous' : 'native_prompt_unresolved';
    }
    if (!targets || targets.size === 0) return 'prompt_not_linked';
    // Several distinct humans: ambiguous -- all usage stays counted, none is charged arbitrarily.
    // Exactly one target the caller could not use (a native turn whose only member is not a
    // canonical turn) stays UNRESOLVED, which is the pre-existing label for that case.
    if (targets.size > 1) return fromNative ? 'native_prompt_ambiguous' : 'prompt_ambiguous';
    return fromNative ? 'native_spawn_unresolved' : 'prompt_not_linked';
  };
  const resolvedTurnKey = (resolved) => (resolved.targets?.size === 1 && (!resolved.native || resolved.proven)
    ? [...resolved.targets][0] : null);
  const roots = new Map((scope.provider_sessions || []).map((s) => [s.session_id, s.role]));
  const graph = readAgentGraph(ledgerDb, [...roots.keys()]);
  const agents = new Map();
  for (const row of graph.agents) {
    const key = qualified(row.session_id, row.agent_id);
    if (!agents.has(key)) agents.set(key, []);
    agents.get(key).push(row);
  }
  const spawns = new Map();
  for (const row of graph.spawns) {
    const key = qualified(row.session_id, row.tool_use_id);
    if (!spawns.has(key)) spawns.set(key, []);
    spawns.get(key).push(row);
  }
  // The lead-side launch edges. A worker's rollup row is owned by the LEAD prompt
  // that launched the generation the row falls in, resolved through the same `ownerFor` a lead row
  // uses -- so a worker inherits the lead's own ambiguity rules instead of getting its own.
  const delegation = readDelegationEdges(ledgerDb, (scope.workers || []).map((w) => w.ctm_session_id), [...roots.keys()]);
  const workerById = new Map((scope.workers || []).map((w) => [String(w.ctm_session_id), w]));
  const sessionById = new Map((scope.provider_sessions || []).map((s) => [s.session_id, s]));
  const edgeTargets = new Map();
  // ONE target-key rule for both a recorded edge and a recovered attempt: two launches of the SAME
  // worker+generation with the same (session, agent, prompt) are the same launch observed twice,
  // while different targets are genuinely ambiguous and stay that way.
  const addEdgeTarget = (key, row) => {
    if (!edgeTargets.has(key)) edgeTargets.set(key, new Map());
    const bucket = edgeTargets.get(key);
    const target = qualified(row.session_id, JSON.stringify([row.agent_id || '', row.prompt_id ?? null]));
    if (!bucket.has(target)) bucket.set(target, { session_id: row.session_id, agent_id: row.agent_id || '', prompt_id: row.prompt_id ?? null, ts: row.ts });
  };
  for (const row of delegation.edges) addEdgeTarget(`${row.worker_ctm_session_id}\u0000${row.generation}`, row);

  // A worker GENERATION with no accepted edge is recovered from the LAUNCH RECORD. The result
  // text is not evidence the delegation happened -- it is absent exactly when the launch matters --
  // so the resolution runs off core-db state (when the generation was created, and the lead's own
  // call id when one was recorded) joined to the attempt the lead's transcript wrote at the CALL.
  // In order: (a) the exact call id; (b) only for a row with no call id at all, the
  // exact argument key inside the proxy's own deadline window.
  //
  // 900000 ms is MAX_PROXY_TIMEOUT_MS (packages/agent/bin/memda-mcp-stdio.js:37): the longest deadline the
  // proxy can hold a launch open, so a launch record can never be older than its call by more than
  // this. Exactly one candidate resolves; several stay `delegation_edge_ambiguous`; none stays
  // missing. An ACCEPTED edge is never augmented -- the transcript PROVED that launch, and adding a
  // candidate could only make a proven launch look ambiguous.
  const launchFacts = [];
  for (const worker of scope.workers || []) {
    const workerId = String(worker.ctm_session_id);
    for (const launch of worker.launches || []) launchFacts.push({ ...launch, worker: workerId });
  }
  const attemptLookup = readDelegationAttempts(
    ledgerDb,
    [...roots.keys()],
    launchFacts.map((launch) => launch.caller_tool_use_id),
    launchFacts.map((launch) => launch.arg_key),
  );
  for (const launch of launchFacts) {
    const key = `${launch.worker}\u0000${launch.generation}`;
    if (edgeTargets.has(key)) continue;
    const tool = launch.generation === 1 ? 'delegate' : 'resume';
    if (launch.caller_tool_use_id) {
      for (const row of attemptLookup.attempts) {
        if (row.call_id === launch.caller_tool_use_id && row.tool === tool) addEdgeTarget(key, row);
      }
      continue;
    }
    // The legacy path. With no recorded argument key there is NO exact key to match, and letting two
    // absences compare equal would manufacture a launch out of two unknowns -- so it stays missing.
    if (launch.arg_key == null || launch.at_ms == null) continue;
    const from = launch.at_ms - MAX_PROXY_TIMEOUT_MS;
    for (const row of attemptLookup.attempts) {
      if (row.tool !== tool || row.arg_key !== launch.arg_key) continue;
      const ts = finiteOrNull(row.ts);
      if (ts !== null && ts >= from && ts <= launch.at_ms) addEdgeTarget(key, row);
    }
  }
  // The LAST resort for a worker generation the lead's transcript can no longer prove. When the
  // vendor REWROTE the lead file, neither the accepted edge nor the launch attempt
  // survives, and the calls fell into `delegation_edge_missing` even though CTM's OWN records say
  // when the worker was launched (its `created_at` / continuation receipts) and which lead turns
  // exist (the canonical turn index). The fallback charges the generation to the canonical turn that
  // was ACTIVE at the launch instant -- the greatest turn start not after it -- and only when no
  // OTHER canonical turn could have held the launch call: a turn starting inside the proxy deadline
  // window, or two launches of the same generation naming different turns, is AMBIGUOUS, not a
  // guess. It never touches a key the edges or launch fallback already filled, and it never runs for a NESTED
  // worker (whose launch was made by another worker, not by a lead turn) or on a canonical window
  // that is unavailable or capped -- a partial turn index cannot prove which turn was active.
  const fallbackUsable = snapshot.canonical_available === true && snapshot.canonical_window_truncated !== true;
  // (worker, generation) keys whose launch-time evidence named more than one possible turn. Kept
  // beside `edgeTargets` rather than inside it: no target was proven, so no bucket may exist.
  const launchAmbiguous = new Set();
  if (fallbackUsable) {
    const canonicalStarts = resolved
      .filter((turn) => turn.position_key != null && Number.isFinite(Number(turn.ts)))
      .map((turn) => ({ turn_key: turn.turn_key, ts: Number(turn.ts) }))
      .sort((a, b) => a.ts - b.ts);
    const scopedWorkers = canonicalStarts.length > 0 ? scope.workers || [] : [];
    for (const worker of scopedWorkers) {
      if (String(worker.parent_ctm_session_id || '') !== String(snapshot.ctm_session_id)) continue;
      const byGeneration = new Map();
      for (const launch of worker.launches || []) {
        const generation = Number(launch.generation);
        if (!Number.isInteger(generation) || generation < 1) continue;
        if (!byGeneration.has(generation)) byGeneration.set(generation, []);
        byGeneration.get(generation).push(launch);
      }
      for (const [generation, launches] of byGeneration) {
        const key = `${worker.ctm_session_id}\u0000${generation}`;
        const existing = edgeTargets.get(key);
        if (existing && existing.size > 0) continue;
        const ends = worker.generation_ends_ms;
        let pick = null;
        let ambiguous = false;
        let unresolved = false;
        for (const launch of launches) {
          // No instant on the launch record: nothing to compare against the turn index.
          const at = finiteOrNull(launch.at_ms);
          if (at === null) { unresolved = true; break; }
          // The turn active at the launch: the greatest canonical start not after it. A launch
          // before EVERY canonical turn has no active turn, so it stays a named gap.
          let start = null;
          for (const candidate of canonicalStarts) {
            if (candidate.ts > at) break;
            start = candidate;
          }
          if (start === null) { unresolved = true; break; }
          // A RESUME is only possible after the previous generation ended: the window opens at the
          // later of the proxy deadline and that boundary.
          let lo = at - WORKER_LAUNCH_WINDOW_MS;
          if (generation >= 2 && Array.isArray(ends) && Number.isFinite(ends[generation - 2])) {
            lo = Math.max(lo, ends[generation - 2]);
          }
          // A turn STARTED inside the window, so the launch call could equally have run under it.
          if (start.ts > lo) { ambiguous = true; continue; }
          if (pick && pick.turn_key !== start.turn_key) { ambiguous = true; continue; }
          pick = start;
        }
        if (unresolved) continue;
        if (ambiguous) { launchAmbiguous.add(key); continue; }
        if (!pick) continue;
        edgeTargets.set(key, new Map([['fallback', { session_id: null, agent_id: '', prompt_id: null, turn_key: pick.turn_key, ts: pick.ts }]]));
      }
    }
  }
  // The generation a worker row falls in, from the worker's OWN recorded boundaries. A row
  // past every recorded end belongs to the RUNNING generation (`worker.generation`); a row that
  // starts in one generation and ends in another is split, never silently charged to one of them.
  const generationOf = (worker, firstTs, lastTs) => {
    const first = finiteOrNull(firstTs);
    const last = finiteOrNull(lastTs);
    // A first-generation worker has no boundary to consult: with no timestamp at all its one
    // generation is still known (there is nothing else it could be).
    if (first === null && last === null) {
      return worker && worker.generation === 1 ? { generation: 1 } : { reason: 'delegation_generation_unknown' };
    }
    const ends = worker ? worker.generation_ends_ms : null;
    if (!Array.isArray(ends) || worker.generation == null) return { reason: 'delegation_generation_unknown' };
    const genAt = (ts) => {
      for (let index = 0; index < ends.length; index += 1) if (ts <= ends[index]) return index + 1;
      return worker.generation;
    };
    const atFirst = genAt(first === null ? last : first);
    const atLast = genAt(last === null ? first : last);
    if (atFirst !== atLast) return { reason: 'delegation_generation_split' };
    return { generation: atLast };
  };
  // The edge chain walks back to a self root through the SAME resolver: a worker's launch is owned
  // by whatever owns the lead prompt that launched it. The depth cap bounds a cycle.
  const ownerForDelegated = (row, depth = 0) => {
    if (depth > 4) return { reason: 'native_agent_cycle' };
    if (delegation.truncated) return { reason: 'turn_not_in_projection' };
    const ctm = sessionById.get(row.session_id)?.ctm_session_id;
    if (ctm == null || String(ctm) === '') return { reason: 'delegation_edge_missing' };
    const resolvedGeneration = generationOf(workerById.get(String(ctm)), row.first_ts, row.last_ts);
    if (resolvedGeneration.reason) return { reason: resolvedGeneration.reason };
    const edgeKey = `${ctm}\u0000${resolvedGeneration.generation}`;
    const bucket = edgeTargets.get(edgeKey);
    if (!bucket || bucket.size === 0) {
      // The launch-time evidence named MORE than one possible turn, so the gap is
      // ambiguity -- a different fact from "no launch record at all".
      if (launchAmbiguous.has(edgeKey)) return { reason: 'delegation_edge_ambiguous' };
      return { reason: 'delegation_edge_missing' };
    }
    if (bucket.size > 1) return { reason: 'delegation_edge_ambiguous' };
    const target = [...bucket.values()][0];
    // A fallback target names a canonical turn directly (it never came from a transcript, so it
    // has no session/agent/prompt); the caller labels a non-prompt turn `non_prompt_turn`.
    if (target.turn_key) return { turn: target.turn_key, prompt: null };
    const role = roots.get(target.session_id);
    if (role === 'delegated') {
      // A nested launch carries no timestamp of its own; the launching edge's own time is the
      // evidence for which generation of the PARENT worker made the call.
      return ownerForDelegated({ ...target, first_ts: target.ts, last_ts: target.ts }, depth + 1);
    }
    if (role !== 'self') return { reason: 'delegation_edge_missing' };
    return ownerFor({ session_id: target.session_id, agent_id: target.agent_id, prompt_id: target.prompt_id });
  };
  const ownerFor = (row) => {
    const role = roots.get(row.session_id);
    if (role !== 'self') {
      if (role === 'delegated') return ownerForDelegated(row);
      return { reason: 'delegation_edge_missing' };
    }
    let agent = row.agent_id || '';
    let prompt = row.prompt_id;
    const seen = new Set();
    while (agent) {
      if (seen.has(agent)) return { reason: 'native_agent_cycle' };
      seen.add(agent);
      const matches = agents.get(qualified(row.session_id, agent)) || [];
      if (matches.length !== 1 || !matches[0].parent_tool_use_id) {
        const provider = (scope.provider_sessions || []).find((s) => s.session_id === row.session_id)?.provider;
        const rootPrompt = resolvePromptTargets(row.session_id, row.prompt_id);
        // A Codex child's rollup row carries its parent's NATIVE root turn id as its
        // prompt_id, and SEVERAL humans can share that one native turn (the human steered mid-turn,
        // or answered the agent's question tool). The parser already binds the lead's OWN calls to
        // the most recent human admitted into the turn (`promptIdForCall`), so the child row is
        // resolved by the same rule by TIME: the human in effect when the child STARTED, i.e. the
        // greatest member turn timestamp not after `first_ts`. The choice is made only when it is
        // PROVEN and UNIQUE -- a poisoned or unprovable bucket, a start before every member, and a
        // tie on the greatest member timestamp all fall through to the existing unresolved reason
        // rather than inventing an owner. Units: `turn.ts` is `conversation_turn_index_v2.started_at_ms`
        // (min item `created_at_ms`, epoch ms) and `row.first_ts` is `min(usage_calls.ts)` (epoch ms).
        if (rootPrompt.native && rootPrompt.proven && rootPrompt.targets.size > 1) {
          const at = finiteOrNull(row.first_ts);
          let pick = null;
          let tied = false;
          if (at !== null) {
            for (const memberKey of rootPrompt.targets) {
              const ts = finiteOrNull(resolvedByKey.get(memberKey)?.ts);
              if (ts === null || ts > at) continue;
              if (pick === null || ts > pick.ts) { pick = { turn: memberKey, ts }; tied = false; }
              else if (ts === pick.ts) tied = true;
            }
          }
          if (pick && !tied) return { turn: pick.turn, prompt: row.prompt_id };
        }
        const targetKey = resolvedTurnKey(rootPrompt);
        const target = resolvedByKey.get(targetKey);
        if (provider === 'codex' && target?.canonical_turn_id && target.identity_basis === 'canonical') return { turn: targetKey, prompt: row.prompt_id };
        if (rootPrompt.native) return { reason: unresolvedReason(rootPrompt) };
        return { reason: 'native_spawn_unresolved' };
      }
      const edges = spawns.get(qualified(row.session_id, matches[0].parent_tool_use_id)) || [];
      const unique = new Map(edges.map((e) => [qualified(e.parent_agent_id, e.prompt_id), e]));
      // NO spawn row and SEVERAL spawn rows are different facts. `size === 0` proves the
      // parent link was never recorded; only `size > 1` is a genuine ambiguity. Folding them
      // together misnamed every missing row as a conflict.
      if (unique.size === 0) return { reason: 'native_spawn_missing' };
      if (unique.size !== 1) return { reason: 'native_spawn_ambiguous' };
      const edge = [...unique.values()][0];
      prompt = edge.prompt_id;
      agent = edge.parent_agent_id || '';
    }
    const resolvedPrompt = resolvePromptTargets(row.session_id, prompt);
    const turnKey = resolvedTurnKey(resolvedPrompt);
    return turnKey ? { turn: turnKey, prompt } : { reason: unresolvedReason(resolvedPrompt) };
  };
  // Enrich only source-file-proven immediate parents and recursively proved root spawn prompts.
  // The same owner resolver drives both Tasks attribution and the public agent hierarchy.
  for (const row of ledger.agents || []) {
    const matches = agents.get(qualified(row.session_id, row.agent_id)) || [];
    if (matches.length !== 1 || !matches[0].parent_tool_use_id) continue;
    const edges = spawns.get(qualified(row.session_id, matches[0].parent_tool_use_id)) || [];
    const unique = new Map(edges.map((e) => [qualified(e.parent_agent_id, e.prompt_id), e]));
    if (unique.size !== 1) continue;
    const owner = ownerFor({ session_id: row.session_id, agent_id: row.agent_id, prompt_id: row.spawn_prompt_id });
    if (!owner.turn) continue;
    row.parent_agent_id = [...unique.values()][0].parent_agent_id || null;
    row.spawn_prompt_id = owner.prompt;
  }
  const totals = new Map(resolved.map((t) => [t.turn_key, emptyTotals()]));
  const models = new Map(resolved.map((t) => [t.turn_key, new Map()]));
  const missingMetrics = new Map(resolved.map((t) => [t.turn_key, new Set()]));
  // Buckets for which at least one contributing row carried real numeric evidence, tracked per row so a
  // partially measured bucket keeps its known part (the "missing one metric" case never hides another).
  const measuredMetrics = new Map(resolved.map((t) => [t.turn_key, new Set()]));
  const contributedRows = new Map(resolved.map((t) => [t.turn_key, 0]));
  const unlinked = new Map();
  const rows = { linked: 0, unlinked: 0 };
  // Whether ANY rollup row on a side carried priced cost evidence. An empty side must never
  // manufacture a known-zero subtotal beside an all-unpriced one.
  const pricedRows = { linked: false, unlinked: false };
  for (const row of ledger.rollup || []) {
    const owner = ownerFor(row);
    // Usage an owner resolves to is ATTRIBUTED only when that owner is a row Tasks/Prompts render.
    // A divider turn (`/clear`, `/compact`) legitimately owns calls but is filtered out of the
    // tables, and a turn that fell outside the bounded projection window cannot carry them at all:
    // both stay in an explicit, visible unlinked bucket rather than being charged to a human or
    // dropped. Their counts/tokens/cost are retained there exactly once.
    const target = owner.turn ? resolvedByKey.get(owner.turn) : null;
    const reason = !owner.turn ? owner.reason : target ? (isPromptTurn(target) ? null : 'non_prompt_turn') : 'turn_not_in_projection';
    if (reason === null) {
      rows.linked += 1;
      contributedRows.set(target.turn_key, contributedRows.get(target.turn_key) + 1);
      addTotals(totals.get(target.turn_key), row);
      metricsMissingIn(row, missingMetrics.get(target.turn_key));
      for (const key of METRICS) if (isMeasured(row, key)) measuredMetrics.get(target.turn_key).add(key);
      if (isPricedRow(row)) pricedRows.linked = true;
      const map = models.get(target.turn_key);
      if (!map.has(row.model)) map.set(row.model, { model: row.model, ...emptyTotals() });
      addTotals(map.get(row.model), row);
      continue;
    }
    const bucket = unlinkedBucketFor(unlinked, reason);
    rows.unlinked += 1;
    bucket.rows += 1;
    addTotals(bucket.totals, row);
    metricsMissingIn(row, bucket.missing);
    for (const key of METRICS) if (isMeasured(row, key)) bucket.measured.add(key);
    if (isPricedRow(row)) pricedRows.unlinked = true;
    if (!bucket.models.has(row.model)) bucket.models.set(row.model, { model: row.model, ...emptyTotals() });
    addTotals(bucket.models.get(row.model), row);
  }
  // A zero from `emptyTotals` is the projection's bookkeeping, not the ledger's evidence. A row with
  // NO contributing row certifies a per-bucket zero only when the query is complete (uncapped rollup,
  // untruncated scope) AND the session reports an actual finite numeric total for that bucket; every
  // other bucket stays an explicit gap. Nothing here coerces a boolean, empty string or numeric
  // string into a measurement, and no initialized zero ever becomes evidence.
  const sessionTotals = ledger.totals != null && typeof ledger.totals === 'object' ? ledger.totals : null;
  const authoritative = (key) => sessionTotals != null && typeof sessionTotals[key] === 'number' && Number.isFinite(sessionTotals[key]);
  const scopeComplete = ledger.rollup_truncated !== true && scope.scope_truncated !== true;
  const certifyEmptyRow = (rowCount, measured, missing) => {
    if (rowCount > 0) return;
    for (const key of ZERO_METRICS) {
      if (scopeComplete && authoritative(key)) measured.add(key);
      else missing.add(key);
    }
  };
  for (const [turnKey, set] of missingMetrics) {
    const turn = resolvedByKey.get(turnKey);
    if (!turn || !isPromptTurn(turn)) continue;
    certifyEmptyRow(contributedRows.get(turnKey), measuredMetrics.get(turnKey), set);
  }
  for (const bucket of unlinked.values()) certifyEmptyRow(bucket.rows, bucket.measured, bucket.missing);
  const partial = ledger.rollup_truncated === true || graph.truncated || delegation.truncated || attemptLookup.truncated;
  const publicTurns = resolved.map(({ text, ...turn }) => ({ ...turn, totals: totals.get(turn.turn_key), models: [...models.get(turn.turn_key).values()], totals_partial: partial,
    attribution_status: attributionStatusOf(turn),
    ...(measuredMetrics.get(turn.turn_key).size > 0 ? { measured_metrics: [...measuredMetrics.get(turn.turn_key)].sort() } : {}),
    ...(missingMetrics.get(turn.turn_key).size > 0 ? { missing_metrics: [...missingMetrics.get(turn.turn_key)].sort() } : {}) }));
  const tasks = new Map();
  for (const turn of publicTurns) {
    if (!turn.task_key) continue;
    if (!tasks.has(turn.task_key)) tasks.set(turn.task_key, { task_key: turn.task_key, head_turn_key: turn.task_head_key,
      turn_keys: [], prompt_count: 0, nudge_count: 0, ts: turn.ts, preview: turn.preview, totals: emptyTotals(), models: new Map(), totals_partial: partial,
      attribution_status: 'linked', missing_metrics: [], measured_metrics: [] });
    const task = tasks.get(turn.task_key);
    task.turn_keys.push(turn.turn_key); task.prompt_count += 1;
    if (turn.rule_source === 'nudge' && turn.relation_source === 'rule') task.nudge_count += 1;
    addTotals(task.totals, turn.totals);
    // A task is only as complete as its members: ONE pending member makes the aggregate pending and
    // one partial member makes it a bounded subtotal, so a group never presents a member's gap as
    // measured zero. Member order is never used to pick a winner.
    if (turn.attribution_status === 'pending') task.attribution_status = 'pending';
    else if (task.attribution_status === 'linked' && turn.attribution_status === 'source_linked') task.attribution_status = 'source_linked';
    if (turn.totals_partial) task.totals_partial = true;
    for (const key of turn.missing_metrics || []) if (!task.missing_metrics.includes(key)) task.missing_metrics.push(key);
    // A task is only as measured as its members: the union keeps every bucket a member actually
    // measured, so one member's gap never hides another member's known contribution.
    for (const key of turn.measured_metrics || []) if (!task.measured_metrics.includes(key)) task.measured_metrics.push(key);
    for (const model of turn.models) {
      if (!task.models.has(model.model)) task.models.set(model.model, { model: model.model, ...emptyTotals() });
      addTotals(task.models.get(model.model), model);
    }
  }
  snapshot.turns = resolved;
  const sessionColumns = columns(ledgerDb, 'usage_task_sessions');
  const sessionRevision = sessionColumns.has('projection_revision')
    ? ledgerDb.prepare('SELECT projection_revision FROM usage_task_sessions WHERE ctm_session_id=?').get(snapshot.ctm_session_id)?.projection_revision ?? 0 : 0;
  const unlinkedBuckets = [...unlinked.values()].map((u) => ({ reason: u.reason, totals: u.totals, models: [...u.models.values()], totals_partial: partial,
    ...(u.measured.size > 0 ? { measured_metrics: [...u.measured].sort() } : {}),
    ...(u.missing.size > 0 ? { missing_metrics: [...u.missing].sort() } : {}) }));
  // The accounting identity is computed from the FULL session totals against the projected turn and
  // bucket sums -- never from a row-count cap. Its `complete` flag describes ARITHMETIC/PROVENANCE
  // completeness only; `complete` above stays the canonical-identity state.
  const availability = ledger.availability && typeof ledger.availability === 'object' ? ledger.availability : {};
  // The accounting's `missing` sets are the union over the rows that ACTUALLY contribute to each
  // side: a side whose sum is missing a bucket is a bounded subtotal, never an observed total.
  const missing = { linked: new Set(), unlinked: new Set() };
  for (const turn of publicTurns) if (isPromptTurn(turn)) for (const key of turn.missing_metrics || []) missing.linked.add(key);
  for (const bucket of unlinkedBuckets) for (const key of bucket.missing_metrics || []) missing.unlinked.add(key);
  // ...and `measured` is the union over the same rows, so a partially measured side keeps its known
  // part in `projected_known` instead of being reported as an unmeasured zero.
  const measured = { linked: new Set(), unlinked: new Set() };
  for (const turn of publicTurns) if (isPromptTurn(turn)) for (const key of turn.measured_metrics || []) measured.linked.add(key);
  for (const bucket of unlinkedBuckets) for (const key of bucket.measured_metrics || []) measured.unlinked.add(key);
  const attribution = attributionOf({
    sessionTotals: ledger.totals ?? null,
    turns: publicTurns,
    unlinked: unlinkedBuckets,
    rows,
    missing,
    measured,
    priced: pricedRows,
    flags: {
      rollup_truncated: ledger.rollup_truncated === true,
      prompts_truncated: ledger.prompts_truncated === true,
      aliases_truncated: ledger.aliases_truncated === true,
      canonical_window_truncated: snapshot.canonical_window_truncated === true,
      canonical_unavailable: snapshot.canonical_available !== true,
      turn_window_truncated: snapshot.turn_window_truncated === true,
      scope_truncated: scope.scope_truncated === true,
      agent_graph_truncated: graph.truncated === true,
      stored_relations_truncated: stored.truncated === true,
      prompt_facts_unavailable: availability.prompts === false,
      event_identity_unavailable: availability.source_event_digest === false,
    },
  });
  return { turns: publicTurns, tasks: [...tasks.values()].map(({ missing_metrics: missingKeys, measured_metrics: measuredKeys, ...task }) => ({ ...task, models: [...task.models.values()],
    ...(measuredKeys.length > 0 ? { measured_metrics: [...measuredKeys].sort() } : {}),
    ...(missingKeys.length > 0 ? { missing_metrics: [...missingKeys].sort() } : {}) })),
    unlinked: unlinkedBuckets, attribution,
    revision: sessionRevision, fingerprint: snapshot.fingerprint, complete: snapshot.complete && !partial && !stored.truncated,
    canonical_available: snapshot.canonical_available, truncated: snapshot.truncated || partial || stored.truncated === true,
    ambiguous_count: snapshot.ambiguous_count, pending_count: snapshot.pending_count,
    persistence_pending: stored.pending, persistence_truncated: stored.truncated === true, archived_migration_unavailable: stored.migrationUnavailable === true, archived_migration_ambiguous_count: archivedMigrationAmbiguous, migration_unavailable: snapshot.migration_unavailable };
}

function readTaskProjection(coreDb, ledgerDb, ctmSessionId, scope, ledger, options) {
  const snapshot = buildTaskSnapshot(coreDb, ctmSessionId, scope, ledger, options);
  // The native correlation index is an INTERNAL step between the two halves of the
  // projection: it is consumed here and never rides the snapshot's (persisted, IPC-bound)
  // shape.
  const nativeIndex = snapshot.native_prompt_index || null;
  delete snapshot.native_prompt_index;
  const projection = projectTasks(ledgerDb, snapshot, scope, ledger, { ...(options || {}), nativeIndex });
  return { task_snapshot: snapshot, task_projection: projection };
}

module.exports = { readCanonicalUsageTurns, buildTaskSnapshot, projectTasks, readTaskProjection, emptyTotals, addTotals };
