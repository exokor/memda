'use strict';

// The PURE
// half of the federated read — the operation vocabulary, the per-operation row extractors, the
// reciprocal-rank merge and the honest coverage.
//
// WHY THIS MODULE EXISTS. It is the dependency-free LEAF of the fan-out: `lib/population-readthrough.js`
// requires it, and nothing here requires that module back (a cycle is forbidden). Everything below is
// PURE — no clock, no network, no module state, no env read — so the merge is exercisable without a
// client, a CTM or a live population.
//
// WHAT STAYS UPSTREAM. The client, the `MEMDA_POOL_MEMORY_FANOUT` flag, the per-member status memory,
// and the mcp-server entry points all keep module state and therefore stay in
// lib/population-readthrough.js, which re-exports every name below unchanged.

// The ONE pure
// label policy (itself a require-free leaf). A coverage gap names its machine through this, never by id.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');
// ---- pool-wide memory and box debug ----------
//
// THE FEDERATED READ. No single brain holds the pool's union (a pool's members can hold very different
// row counts), so the FOUR list-shaped reads below answer local ∪ every OTHER enabled pool
// member: the local leg is this box's own read and each member leg is that member's OWN brain,
// fanned out by the local CTM (`scope:'members'`). Anything outside these four keeps today's
// home-XOR-local read-through — a single-document answer (profile, brief, diary, writing pack) has
// no merge rule, while a list merges cleanly by reciprocal rank.
const FANOUT_OPERATIONS = Object.freeze([
  'memory.search',
  'agent_memory.recall',
  'context.knowledge',
  'context.entities',
]);
const FANOUT_OPERATION_SET = new Set(FANOUT_OPERATIONS);
// The member leg's OWN deadline, strictly INSIDE this client's DEFAULT_DEADLINE_MS, so a
// downstream member can never outlive the upstream caller that is waiting for it.
const MEMBER_READ_DEADLINE_MS = 8000;
// Of the recall's whole-call budget (`RECALL_BUDGET_MS`), this much stays reserved for the
// local recall that answers once the fan-out has spent its share.
const FANOUT_RECALL_RESERVE_MS = 150;
// The status block remembers at most this many members' last outcomes.
const FANOUT_STATUS_MAX_MEMBERS = 16;

/**
 * The fan-out's ONE typed refusal: an operation outside the frozen vocabulary has no row extractor,
 * and a frozen list has no silent holes — it fails loudly rather than merging nothing. The
 * `name`/`code` contract is the one `PopulationReadError` (lib/population-readthrough.js) carries;
 * the class is declared HERE because that module requires this one, and requiring it back would be a
 * cycle.
 */
class FanoutExtractorError extends Error {
  constructor(operation) {
    super(`no member row extractor for operation: ${operation}`);
    this.name = 'PopulationReadError';
    this.code = 'fanout_extractor_missing';
  }
}

// ---- The MERGE and the COVERAGE ---------------------------------------------
//
// Both helpers below are PURE: no clock, no network, no module state. The merge is rank-only
// because member corpora differ in size and FTS statistics, so their scores are not comparable; the
// coverage reports one named gap per member that did not answer.

/**
 * The rows ONE leg contributed, per operation. A leg may carry them already
 * extracted (`rows`) or carry the member's raw `result`, whose shape is that operation's own.
 */
const MEMBER_ROW_EXTRACTORS = Object.freeze({
  'memory.search': (result) => (result && Array.isArray(result.results) ? result.results : []),
  'agent_memory.recall': (result) => (result && Array.isArray(result.notes) ? result.notes : []),
  'context.knowledge': (result) => (Array.isArray(result) ? result : (result && Array.isArray(result.facts) ? result.facts : [])),
  'context.entities': (result) => (result && Array.isArray(result.results) ? result.results : []),
});

/** The extractor for one operation — `fanout_extractor_missing` for anything else (a frozen list has
 * no silent holes: a missing operation fails loudly rather than merging nothing). */
function _memberRowExtractor(operation) {
  const extract = MEMBER_ROW_EXTRACTORS[operation];
  if (typeof extract !== 'function') {
    throw new FanoutExtractorError(operation);
  }
  return extract;
}

function _legRows(operation, leg) {
  if (leg && Array.isArray(leg.rows)) return leg.rows;
  return _memberRowExtractor(operation)(leg ? leg.result : null);
}

/** The dedupe key is the row id (proven stable across replicas); context entities fall back
 * to the name. A row with neither is kept but never deduped (`null`). */
function _rowKey(operation, row) {
  const candidates = operation === 'context.entities' ? [row.id, row.name] : [row.id];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    return String(candidate);
  }
  return null;
}

function _rowTime(row) {
  const raw = row && (row.timestamp === undefined || row.timestamp === null ? row.created_at : row.timestamp);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Merge the legs. `legs` is `[{instanceId, self, ok, rows|result}]` (self first is the
 * caller's choice; it changes nothing but `served_by` order). Each keyed row scores
 * `Σ 1/(60 + rank)` over the legs that returned it, rank 1-based WITHIN a leg; ties fall to
 * `timestamp`/`created_at` desc, then key asc. Every output row is a shallow copy plus
 * `served_by: [instanceId…]` in leg order. A leg with `ok === false` contributes nothing.
 */
function mergeMemberLegs(operation, legs, limit) {
  _memberRowExtractor(operation); // fail fast on an operation with no extractor (`fanout_extractor_missing`)
  const list = Array.isArray(legs) ? legs : [];
  const keyed = new Map();
  const keyless = [];
  for (const leg of list) {
    if (!leg || leg.ok === false) continue;
    const instanceId = leg.instanceId === undefined || leg.instanceId === null ? '' : String(leg.instanceId);
    const rows = _legRows(operation, leg);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const score = 1 / (60 + (index + 1));
      const key = _rowKey(operation, row);
      if (key === null) {
        keyless.push({ key: '', row, score, served_by: [instanceId] });
        continue;
      }
      const existing = keyed.get(key);
      if (existing) {
        existing.score += score;
        existing.served_by.push(instanceId);
      } else {
        keyed.set(key, { key, row, score, served_by: [instanceId] });
      }
    }
  }
  const merged = [...keyed.values(), ...keyless];
  merged.sort((a, b) => (b.score - a.score)
    || (_rowTime(b.row) - _rowTime(a.row))
    || (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
  const capped = Number.isFinite(limit) && limit >= 0 ? merged.slice(0, limit) : merged;
  return capped.map((entry) => ({ ...entry.row, served_by: [...entry.served_by] }));
}

// A gap names its cause, and
// when the refused leg carried a bounded `message` (the member's own reason text, already truncated to
// 160 by the CTM member read) the detail is `${name}: ${code} — ${message}`. The whole detail is
// capped at 160 chars too, so a long member name can never unbound it. The message is the member's own
// short reason (a validator's "… is not a bridge frame field"), never an echoed payload.
const GAP_DETAIL_MAX = 160;

/**
 * One fan-out member's owner-facing name — the CTM's `ownerLabel` first,
 * then the name the CTM reported (a value that is itself a machine id is skipped, because
 * ctm-side `population-member-read.js` still falls back to `row.instanceId`), then the shared ladder
 * over the member's id. Never an id.
 *
 * A member leg is a REFERENCE to a machine by id, so a name the ladder cannot derive reads
 * "another machine" (ANOTHER) — "Unnamed machine" (UNNAMED) belongs to a row on the Machines page.
 */
function _memberLabel(member, instanceId) {
  for (const candidate of [member.ownerLabel, member.name]) {
    const text = typeof candidate === 'string' ? candidate.trim() : '';
    if (text && !looksLikeMachineId(text)) return text;
  }
  const named = baseOwnerName({ instanceId });
  return named === UNNAMED ? ANOTHER : named;
}

function _gapDetail(name, code, message) {
  const text = message ? `${name}: ${code} — ${message}` : `${name}: ${code}`;
  return text.length > GAP_DETAIL_MAX ? text.slice(0, GAP_DETAIL_MAX) : text;
}

/**
 * The honest coverage of one fan-out. `members` carries the member legs (self is excluded:
 * this box is never its own member) and `gaps` names each one that did not answer. `complete` is true
 * only when EVERY member answered — a one-machine pool (zero members) is complete with no gaps.
 */
function memberCoverage(selfId, members) {
  const self = selfId === undefined || selfId === null ? '' : String(selfId);
  const list = Array.isArray(members) ? members : [];
  const rows = [];
  const gaps = [];
  for (const member of list) {
    if (!member || typeof member !== 'object') continue;
    const instanceId = member.instanceId === undefined || member.instanceId === null ? '' : String(member.instanceId);
    if (!instanceId || instanceId === self) continue;
    const name = _memberLabel(member, instanceId);
    const ok = member.ok === true;
    const code = ok ? '' : String(member.code || 'member_unavailable');
    rows.push({
      instanceId,
      name,
      ok,
      count: Number.isFinite(member.count) ? Number(member.count) : (Array.isArray(member.rows) ? member.rows.length : 0),
      code,
      ms: Number.isFinite(member.ms) ? Number(member.ms) : 0,
    });
    if (!ok) {
      const message = typeof member.message === 'string' ? member.message : '';
      gaps.push({ code: 'member_unavailable', detail: _gapDetail(name, code, message), next: null });
    }
  }
  return { complete: gaps.length === 0, members: rows, gaps };
}

/**
 * The legs of one fan-out: the LOCAL leg first (this box's own read), then one per member the CTM
 * reported. A member that did not answer contributes an `ok:false` leg, which the merge skips and the
 * coverage names.
 */
function _fanoutLegs(operation, fan, selfId, selfRows) {
  const extract = _memberRowExtractor(operation);
  const legs = [{ instanceId: selfId, name: selfId, self: true, ok: true, code: '', ms: 0, count: Array.isArray(selfRows) ? selfRows.length : 0, rows: Array.isArray(selfRows) ? selfRows : [] }];
  const members = fan && fan.ok === true && Array.isArray(fan.members) ? fan.members : [];
  for (const member of members) {
    if (!member || typeof member !== 'object') continue;
    const ok = member.ok === true;
    const rows = ok ? extract(member.result) : [];
    legs.push({
      instanceId: member.instanceId === undefined || member.instanceId === null ? '' : String(member.instanceId),
      name: typeof member.name === 'string' ? member.name : '',
      self: false,
      ok,
      code: ok ? '' : String(member.code || 'member_unavailable'),
      // Carry the refused member's bounded reason text through so the coverage gap can name it.
      message: ok ? '' : (typeof member.message === 'string' ? member.message : ''),
      ms: Number.isFinite(member.ms) ? Number(member.ms) : 0,
      count: rows.length,
      rows,
    });
  }
  return legs;
}

/** The coverage of one fan-out, including the case where the CTM refused the fan-out itself
 * — "every member is unavailable" is then the honest report, never a complete empty answer. */
function _fanoutCoverage(selfId, fan, legs) {
  if (fan && fan.ok === true) return memberCoverage(selfId, legs);
  const code = (fan && fan.code) || 'population_read_unavailable';
  return { complete: false, members: [], gaps: [{ code: 'member_unavailable', detail: `all members: ${code}`, next: null }] };
}

/** The `readThrough` provenance of a fan-out answer (both surfaces carry it). */
function _fanoutProvenance(operation, coverage) {
  return { operation, mode: 'fanout', ok: true, members: coverage.members };
}

module.exports = {
  FANOUT_OPERATIONS,
  FANOUT_OPERATION_SET,
  MEMBER_READ_DEADLINE_MS,
  FANOUT_RECALL_RESERVE_MS,
  FANOUT_STATUS_MAX_MEMBERS,
  MEMBER_ROW_EXTRACTORS,
  mergeMemberLegs,
  memberCoverage,
  _fanoutLegs,
  _fanoutCoverage,
  _fanoutProvenance,
};
