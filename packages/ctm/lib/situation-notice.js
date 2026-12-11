'use strict';

// The live "Situation"
// notice. CTM already holds every fact an agent needs before it names a machine — which machine
// coordinates, what the phone alias points at, each member's health and since-when, the machine the
// owner last used — but nothing carries it to the model unasked. This module composes ONE small,
// as-of-stamped text from CTM's systems of record and hands it to the Claude hook notice array
// (lib/api/ingress.js#workerNoticeBody). It is NOT memory: it never passes through the planner, has no
// holdout arm, and stores no durable note. A fact that changes (the coordinator moves) simply renders
// differently next time.
//
// Presence not recall · systems of record only · stamped (an unreadable source renders
// `unknown`) · first/changed/compacted delivery, watermark on `finish` only · the digest covers
// state, never time · the connect-time header is untouched here · ≤700 chars, fail-open. No env
// flag: the notice is additive text that fails open, so it carries no kill switch.
//
// LEAF over injected readers: composeSituation()/createSituationNotices() take plain functions so the
// tests inject a world with no network and no DB. productionDeps() is the ONE place the real readers
// are named, each lazy-required at call time (so a process that never serves a hook loads nothing).

const crypto = require('node:crypto');

// Every
// machine NAME the notice shows comes from the ONE label policy. `statusListRows` drops stale rows
// from a status list (and counts them); `ownerNameOf` labels a row/meta block without ever
// returning an instance id. The ids stay in the reader's own fields — never in this text.
const { statusListRows, ANOTHER, THIS } = require('@memda/shared/machine-owner-label');
const { ownerNameOf } = require('./machine-owner-label');
// The ONE reach rule —
// a member a live hub control link reaches is "up" for the notice, whatever its row's `health` (so it
// never reads `never seen`). The helper lazily requires lib/hub-bridge-box.js, so this module still
// loads nothing on a process that never serves a hook, and it reads only the in-process link map (no
// network, no DB) — the composer otherwise stays pure over its injected readers.
const { isReachableMember } = require('./live-member-reach');
// The ONE machine-id continuity walk, so a machine that re-minted its id is listed
// ONCE in "Other machines" under its live id, never as a second, unreachable row. A leaf (requires only
// lib/env-flags + the instance-id grammar), so the module still loads nothing heavy on a hook-less process.
const { canonicalMachineId } = require('./machine-identity-continuity');

const MAX_CHARS = 700;
const MAX_OTHER_MACHINES = 6;

// HOT PATH. `noticeFor` runs on EVERY PostToolUse of EVERY session, and the
// production `machines` reader is `machine-registry.listMachines({db})` — the full /api/machines read
// (row mapping, placeholder drop, `appendLinkOnlyMachines`, `uniqueMachineLabels`). There is exactly
// ONE world per process, so the COMPOSED result is memoised here for this long and shared across every
// session: a digest change is then observed within 5 s, which is fine because registry health only
// moves on probe sweeps (a much slower cadence), never on a per-prompt timescale. The `as of` stamp
// stays the COMPOSE time, so a memo hit inside the window renders the same stamp as the compose it reused.
const COMPOSE_TTL_MS = 5000;

// ── small coercers ────────────────────────────────────────────────────────────────────────────────

function _text(value, max = 200) {
  if (value === null || value === undefined) return '';
  return String(value).trim().slice(0, max);
}
function _num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The id as the ONE continuity walk resolves it — a machine's PROVEN earlier id maps
 * to its current id; an id with no alias (and every id before the mirror is loaded) is itself. Never
 * throws: a mirror fault leaves the raw id standing rather than hiding or mis-naming a machine.
 */
function _canonicalId(value) {
  const id = value === null || value === undefined ? '' : String(value).trim();
  if (!id) return id;
  try {
    return canonicalMachineId(id) || id;
  } catch {
    // expected: a continuity-mirror fault must not drop or mis-name a machine — the raw id stands
    return id;
  }
}

/**
 * Fold each machine row's PROVEN earlier id into its current id, keeping ONE row per
 * machine — the row that CARRIES the current id wins over a folded earlier-id row. An id with no alias
 * is itself, so the list is exactly the reader's own when no alias is recorded.
 */
function _foldMachines(machines) {
  const out = [];
  const at = new Map(); // canonical id -> index in `out`
  for (const m of machines) {
    const rawId = _text(m.instanceId, 160);
    const id = _canonicalId(rawId);
    const existing = at.get(id);
    if (existing === undefined) {
      at.set(id, out.length);
      out.push(rawId === id ? m : { ...m, instanceId: id });
    } else if (rawId === id) {
      out[existing] = m;
    }
  }
  return out;
}

/**
 * The registry's OWN health values mapped onto the buckets the digest and the text use. The machine
 * registry writes `reachable` / `unreachable` / `unknown` / `restarting` / `unhealthy`
 * (lib/machine-registry-reach.js:268, lib/machine-registry/parts/01-probe-agent.js:673); `up` / `down`
 * are accepted as aliases so an injected reader may speak either spelling. Anything else is `unknown`,
 * never guessed as healthy.
 *
 * A planned restart and a
 * degraded verdict are their OWN buckets. Collapsing either into `unknown` leaves an EM unable to
 * tell a planned restart (registry `restarting`) from a loss.
 */
function healthBucket(health) {
  const h = _text(health, 40).toLowerCase();
  if (h === 'reachable' || h === 'up') return 'up';
  if (h === 'unreachable' || h === 'down') return 'unreachable';
  if (h === 'restarting') return 'restarting';
  if (h === 'unhealthy') return 'degraded';
  return 'unknown';
}

// The notice's effective bucket for a row. A machine a live hub control
// link reaches is `up` whatever its `machines` row says — so a connected member whose row is
// `unreachable`/`unknown` (or whose probe has not landed yet, `last_seen_at` 0) never draws `never seen`
// or `unreachable since`. The digest uses the same effective bucket, so the notice is re-sent when a link
// appears or drops (that IS a state change), and never churns on the raw row health.
function _bucket(machine) {
  if (machine && typeof machine === 'object' && isReachableMember(machine)) return 'up';
  return healthBucket(machine && machine.health);
}

// The clock stamp required: `HH:MMZ` when the observation is on the render's UTC day, else
// `MM-DD HH:MMZ`.
function _pad(n) { return String(n).padStart(2, '0'); }
function _clock(ms) {
  const d = new Date(_num(ms));
  return `${_pad(d.getUTCHours())}:${_pad(d.getUTCMinutes())}Z`;
}
function _since(ms, nowMs) {
  const d = new Date(_num(ms));
  const n = new Date(_num(nowMs));
  const sameDay = d.getUTCFullYear() === n.getUTCFullYear() && d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate();
  const time = _clock(ms);
  return sameDay ? time : `${_pad(d.getUTCMonth() + 1)}-${_pad(d.getUTCDate())} ${time}`;
}

// The `(rebooted|restarted HH:MMZ)` suffix for an `up` machine whose
// lib/machine-incarnation-watch.js `recentRestart` is still inside its 1 h window. `''` for anything
// else (no event, an unknown cause, a missing stamp) so the caller renders a plain `up`.
function _restartSuffix(recentRestart) {
  if (!recentRestart || typeof recentRestart !== 'object') return '';
  const cause = _text(recentRestart.cause, 40);
  const at = _num(recentRestart.at);
  if (!at) return '';
  if (cause === 'host-reboot') return `rebooted ${_clock(at)}`;
  if (cause === 'process-restart') return `restarted ${_clock(at)}`;
  return '';
}

// The digest covers STATE. A recent-restart suffix is state that appears and later lapses, so it
// is part of the key — the notice is delivered when it FIRST appears and the next compose after the
// window expires; it is stable per event, so it never changes minute to minute.
function _restartKey(recentRestart) {
  const suffix = _restartSuffix(recentRestart);
  return suffix ? `${_text(recentRestart.cause, 40)}@${_num(recentRestart.at)}` : '';
}

// One other-machine clause. `up` carries no timestamp; an unreachable/unknown machine carries
// `since <last_seen>`; a machine that never answered is `never seen` (never silently omitted).
//
// `restarting` gets its own words and is stamped with the HOLD's `at`
// (`restartingSinceMs`, the planned-restart announcement), not `lastSeenAtMs` — the announcement is the
// observation that matters, and a machine held before its first reply has neither stamp at all.
// `unhealthy` reads `degraded` so an agent can tell it from a loss.
function _machineClause(machine, nowMs) {
  // The label comes from the ONE policy — the row's `ownerLabel` (or a
  // name field it spells), never `instanceId`, and never a `(id)` suffix.
  const name = ownerNameOf(machine, { fallback: ANOTHER });
  // A row whose probe saw a DIFFERENT instance id answer
  // has MOVED — it reads `<name> changed identity`, never the id. The stored detail is `identity_changed`
  // (lib/machine-registry/parts/01-probe-agent.js), while a row written straight from the probe's
  // `machine_identity_mismatch` code carries that spelling; accept both so either write path names the
  // move. Checked before the bucket branches because that health is `unreachable` (no
  // new health value). The successor id stays in the row's machine-readable field (`observedInstanceId`)
  // and is NEVER printed here.
  const movedTo = _text(machine.observedInstanceId, 160);
  const detail = _text(machine.healthDetail, 120);
  if ((detail === 'identity_changed' || detail === 'machine_identity_mismatch') && movedTo) {
    return `${name} changed identity`;
  }
  const bucket = _bucket(machine);
  if (bucket === 'up') {
    // An `up` machine that just came back from a reboot/unannounced restart reads
    // `up (rebooted HH:MMZ)` / `up (restarted HH:MMZ)` for RECENT_RESTART_NOTE_MS; the default `up`
    // is unchanged and an old reader that omits `recentRestart` renders exactly as before.
    const suffix = _restartSuffix(machine.recentRestart);
    return suffix ? `${name} up (${suffix})` : `${name} up`;
  }
  const seen = _num(machine.lastSeenAtMs);
  if (bucket === 'restarting') {
    const since = _num(machine.restartingSinceMs) || seen;
    return since > 0
      ? `${name} restarting since ${_since(since, nowMs)} (planned CTM restart)`
      : `${name} restarting (planned CTM restart)`;
  }
  if (seen <= 0) return `${name} never seen`;
  if (bucket === 'unreachable') return `${name} unreachable since ${_since(seen, nowMs)}`;
  if (bucket === 'degraded') return `${name} degraded since ${_since(seen, nowMs)}`;
  return `${name} unknown since ${_since(seen, nowMs)}`;
}

// Above MAX_OTHER_MACHINES, HEALTHY ones collapse first — keep the rows an agent must know about,
// drop the `up` rows into `+N more`. The survivor list keeps the reader's own order.
//
// `restarting` and `degraded` are non-`up` buckets, so they rank with the unreachable and
// unknown rows here (kept before `up`), and the hard-bound loop below (which drops `up` first)
// keeps them too.
function _collapseOtherMachines(others) {
  if (others.length <= MAX_OTHER_MACHINES) return { list: others, more: 0 };
  const nonUp = others.filter((m) => _bucket(m) !== 'up');
  const up = others.filter((m) => _bucket(m) === 'up');
  const keep = new Set([...nonUp, ...up].slice(0, MAX_OTHER_MACHINES).map((m) => _text(m.instanceId, 160) || _text(m.displayName, 120)));
  const list = others.filter((m) => keep.has(_text(m.instanceId, 160) || _text(m.displayName, 120)));
  return { list, more: others.length - list.length };
}

// Per-source read: a throwing reader is NOT fatal. `ok:false` makes the source render `unknown`
// on its own line rather than the notice being silently dropped.
function _read(source, fallback) {
  try {
    return { ok: true, value: typeof source === 'function' ? source() : fallback };
  } catch {
    // HANDLE: fail-open per line — the line renders `unknown`; the notice is still composed
    // and the hook still answers. Reason codes for a fault live in the caller's `renderErrors` count.
    return { ok: false, value: fallback };
  }
}

// ── the composer ──────────────────────────────────────────────────────────────────────────────────

/**
 * Compose the notice (pure over the injected readers; no I/O, no clock of its own).
 * @param {object} deps
 * @param {() => ({instanceId:string, displayName:string})} [deps.self]
 * @param {() => string[]} [deps.coordinatorIds]
 * @param {() => ({host:string, targetId?:string}|null)} [deps.phoneAlias] the coordinator alias host
 * @param {() => Array<{instanceId:string, displayName:string, health:string, lastSeenAtMs:number, restartingSinceMs?:number, recentRestart?:{cause:string, at:number}|null}>} [deps.machines]
 *   `restartingSinceMs` is the planned-restart hold's `at`: the `restarting` clause is stamped
 *   with it and falls back to `lastSeenAtMs`. Optional — an injected reader that omits it renders the
 *   fallback, exactly as before.
 *   `recentRestart` is `{cause, at}` for a machine that just rebooted/restarted: an `up` machine
 *   renders `up (rebooted|restarted HH:MMZ)`. Optional — omitted or null renders a plain `up`.
 * @param {() => ({machineId:string, machineName:string, kind?:string, atMs:number}|null)} [deps.ownerActive]
 * @param {() => number} [deps.now=Date.now]
 * @returns {{text:string, digest:string, state:object} | null} null: no pool member besides self and
 *   no configured alias
 */
function composeSituation(deps = {}) {
  const nowMs = _num(typeof deps.now === 'function' ? deps.now() : Date.now()) || Date.now();

  const selfR = _read(deps.self, () => ({ instanceId: '', displayName: '' }));
  const coR = _read(deps.coordinatorIds, () => []);
  const aliasR = _read(deps.phoneAlias, () => null);
  const machinesR = _read(deps.machines, () => []);
  const ownerR = _read(deps.ownerActive, () => null);

  const selfRawId = selfR.ok ? _text(selfR.value && selfR.value.instanceId, 160) : '';
  // This machine's own id is folded through the ONE continuity walk, so a reader's
  // retired self-id still compares equal to the live id drawn on its own row.
  const selfId = _canonicalId(selfRawId);
  // This machine's own name goes through the same ladder — its own display name,
  // else the generic word `this machine`; never its instance id. A reader that FAILED still reads
  // `unknown`, unchanged.
  const selfLabel = selfR.ok ? ownerNameOf(selfR.value, { fallback: THIS }) : 'unknown';

  const coordIds = coR.ok && Array.isArray(coR.value) ? coR.value.map((id) => _text(id, 160)).filter(Boolean) : [];
  const coordinatorId = coordIds[0] || '';

  const rawMachines = machinesR.ok && Array.isArray(machinesR.value) ? machinesR.value.filter((m) => m && typeof m === 'object') : [];
  // Fold a machine's proven earlier id into its current id, so "Other machines" lists
  // each machine once, under the live id.
  const machines = _foldMachines(rawMachines);
  const nameById = new Map();
  const seenIds = new Set();
  for (const m of machines) {
    const id = _text(m.instanceId, 160);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    nameById.set(id, ownerNameOf(m, { fallback: ANOTHER }));
  }
  // An id the readers do not name reads as the generic `another machine`, never the
  // id itself. The id is folded through the continuity walk first, so a reference to a
  // machine's retired id resolves to its live row (and its label).
  const nameFor = (id) => {
    const cid = _canonicalId(id);
    return cid === selfId ? selfLabel : (nameById.get(cid) || ANOTHER);
  };

  const aliasHost = aliasR.ok ? _text(aliasR.value && aliasR.value.host, 255) : '';
  const aliasTargetId = (aliasR.ok ? _text(aliasR.value && aliasR.value.targetId, 160) : '') || coordinatorId;
  const coordinatorLabel = coordinatorId === selfId ? selfLabel : nameFor(coordinatorId);

  const others = machines.filter((m) => _text(m.instanceId, 160) !== selfId);

  // The gate. A reader that FAILED fails OPEN (we cannot prove there is no pool, so we still speak);
  // only a successful read that shows nobody else AND no alias yields no notice.
  const hasOthers = machinesR.ok ? others.length > 0 : true;
  const hasAlias = !aliasR.ok || !!aliasHost;
  if (!hasOthers && !hasAlias) return null;

  const pre = [`Situation (live from CTM on ${selfLabel}, as of ${_clock(nowMs)}; re-sent when it changes; prefer it over older notes):`];
  pre.push(selfR.ok && coordinatorId === selfId
    ? `- This machine: ${selfLabel}, the coordinator.`
    : (coordinatorId ? `- This machine: ${selfLabel}; ${coordinatorLabel} coordinates.` : `- This machine: ${selfLabel}.`));
  if (!aliasR.ok) pre.push('- Phone URL unknown.');
  else if (aliasHost) pre.push(`- Phone URL ${aliasHost} -> ${aliasTargetId ? nameFor(aliasTargetId) : 'unknown'} (it follows the coordinator; the name is not a machine).`);

  const post = [];
  if (!ownerR.ok) post.push('- Owner last active: unknown.');
  else if (ownerR.value && _text(ownerR.value.machineId, 160)) {
    const kind = _text(ownerR.value.kind, 40);
    const ownerMachineId = _text(ownerR.value.machineId, 160);
    // "Owner last active via <machine>" — the label goes through the helper (the
    // presence block's own name, else the injected rows, else `another machine`); never an id.
    const ownerLabel = ownerNameOf(
      { machineName: _text(ownerR.value.machineName, 120), machineId: ownerMachineId },
      { fallback: nameFor(ownerMachineId) },
    );
    post.push(`- Owner last active via ${ownerLabel}${kind ? ` (${kind})` : ''}.`);
  }
  post.push('Name a machine to the owner only from this; detail: memda_owner_presence, hub_machine_state.');

  const build = (list, more, hiddenOld) => {
    const lines = [...pre];
    if (list === null) lines.push('- Other machines: unknown.');
    else if (list.length || more || hiddenOld) {
      const parts = list.map((m) => _machineClause(m, nowMs));
      if (more > 0) parts.push(`+${more} more`);
      // Stale rows are dropped from the status list and replaced by their count.
      if (hiddenOld > 0) parts.push(`${hiddenOld} old ${hiddenOld === 1 ? 'entry' : 'entries'} hidden`);
      lines.push(`- Other machines: ${parts.join('; ')}.`);
    }
    lines.push(...post);
    return lines.join('\n');
  };

  let list = machinesR.ok ? others : null;
  let more = 0;
  let hiddenOld = 0;
  if (Array.isArray(list)) {
    // Drop rows the label policy marked `old` and count them.
    const statusList = statusListRows(list);
    list = statusList.rows;
    hiddenOld = statusList.hiddenOld;
  }
  if (Array.isArray(list) && list.length > MAX_OTHER_MACHINES) {
    const collapsed = _collapseOtherMachines(list);
    list = collapsed.list;
    more = collapsed.more;
  }
  let text = build(list, more, hiddenOld);
  // Hard bound: if the lines still exceed the budget (very long names), drop machines — up first —
  // into `+N more` until it fits, then clamp as the last resort.
  while (text.length > MAX_CHARS && Array.isArray(list) && list.length > 0) {
    const upIndex = list.findIndex((m) => _bucket(m) === 'up');
    const dropIndex = upIndex >= 0 ? upIndex : list.length - 1;
    list = list.slice(0, dropIndex).concat(list.slice(dropIndex + 1));
    more += 1;
    text = build(list, more, hiddenOld);
  }
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS);

  // The digest is STATE, not time — no timestamps, no owner active/idle. Canonical JSON is built
  // by literal key order, so the same state always hashes the same.
  const state = {
    self: selfId,
    coordinatorId,
    alias: { host: aliasHost, targetId: aliasTargetId },
    machines: machines
      .map((m) => ({ id: _text(m.instanceId, 160), healthBucket: _bucket(m), restart: _restartKey(m.recentRestart) }))
      .sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0))),
    ownerMachineId: ownerR.ok && ownerR.value ? _text(ownerR.value.machineId, 160) : '',
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex');
  return { text, digest, state };
}

// ── the delivery decision ───────────────────────────────────────────────────────────────────

/**
 * @param {object} input
 * @param {string} input.event the hook event ('UserPromptSubmit' delivers on first too; any other
 *   route — PostToolUse — delivers only on changed/compacted)
 * @param {string} input.digest
 * @param {{digest:string, deliveredAtMs:number}|null} input.watermark
 * @param {number} [input.compactedAtMs]
 * @returns {{reason: 'first'|'changed'|'compacted'|null}}
 */
function situationDecision({ event, digest, watermark, compactedAtMs } = {}) {
  const isPrompt = _text(event, 40) === 'UserPromptSubmit';
  if (!watermark || !_text(watermark.digest, 200)) return { reason: isPrompt ? 'first' : null };
  if (watermark.digest !== digest) return { reason: 'changed' };
  const at = _num(compactedAtMs);
  if (at > 0 && at > _num(watermark.deliveredAtMs)) return { reason: 'compacted' };
  return { reason: null };
}

// ── the per-process delivery state ────────────────────────────────────────────────────────────────

/**
 * One notices instance over a reader set (the tests' seam). Production builds the ONE process instance
 * through noticesFor() below.
 * @param {object} deps the composeSituation readers
 */
function createSituationNotices(deps = {}) {
  const watermarks = new Map(); // sessionId -> {digest, deliveredAtMs}
  const compactions = new Map(); // sessionId -> latest compact-boundary atMs
  const deliveries = { first: 0, changed: 0, compacted: 0 };
  let lastDigest = '';
  let renderErrors = 0;
  // The one-world-per-process memo (see COMPOSE_TTL_MS): shared across every session served by this
  // instance, so N sessions on one hook tick pay for ONE `listMachines()` read, not N.
  let memo = null; // { atMs, composed } | null

  function _nowMs() {
    return _num(typeof deps.now === 'function' ? deps.now() : Date.now()) || Date.now();
  }

  // Compose through the TTL memo. Only here — `composeSituation` stays pure, so a caller that wants
  // the live world can still ask for it directly.
  function _composed() {
    const at = _nowMs();
    if (memo && at >= memo.atMs && at - memo.atMs < COMPOSE_TTL_MS) return memo.composed;
    const composed = composeSituation(deps);
    memo = { atMs: at, composed };
    return composed;
  }

  function noticeFor(sessionId, event, res) {
    const sid = _text(sessionId, 200);
    if (!sid) return null;
    let composed;
    try {
      composed = _composed();
    } catch (error) {
      // REPORT: a composer fault yields NO notice and one reason-coded line — the hook never fails
      // The count is the metric this hook watches (renderErrors = 0).
      renderErrors += 1;
      console.error('[situation] compose failed (reason=compose_threw):', (error && error.message) || error);
      return null;
    }
    if (!composed) return null;
    const decision = situationDecision({ event, digest: composed.digest, watermark: watermarks.get(sid) || null, compactedAtMs: compactions.get(sid) });
    if (!decision.reason) return null;
    const reason = decision.reason;
    // The watermark moves on `finish` ONLY — a response that closes or errors first re-sends next
    // hook (the programRulingNotice discipline).
    const commit = () => {
      watermarks.set(sid, { digest: composed.digest, deliveredAtMs: _nowMs() });
      deliveries[reason] += 1;
      lastDigest = composed.digest;
    };
    if (res && typeof res.once === 'function') res.once('finish', commit);
    else commit();
    return { receipt_id: null, text: composed.text };
  }

  /** Wired to lib/runtime-context-truth.js#onCompactBoundary: a compact boundary re-arms the session. */
  function noteCompaction(sessionId, atMs) {
    const sid = _text(sessionId, 200);
    if (!sid) return;
    compactions.set(sid, _num(atMs) || Date.now());
  }

  function stats() {
    return { sessions: watermarks.size, deliveries: { ...deliveries }, lastDigest, renderErrors };
  }

  function _resetForTest() {
    watermarks.clear();
    compactions.clear();
    deliveries.first = 0;
    deliveries.changed = 0;
    deliveries.compacted = 0;
    lastDigest = '';
    renderErrors = 0;
    memo = null;
  }

  return { noticeFor, noteCompaction, stats, _resetForTest };
}

// ── the production instance ───────────────────────────────────────────────────────────────────────

// The process singleton is built lazily, on the first hook, from the ingress dbModule (the same
// lifecycle the rulings/ride surfaces use). Tests inject their own instance through
// lib/api/ingress.js#configure({ situationNotices }) and never touch this one.
let _singleton = null;
let _singletonDb = undefined;
let _compactSubscribed = false;

/**
 * The planned-restart hold's `at` for one machine, or 0. Lazy-required (this
 * module must load nothing on a process that never serves a hook) and fault-tolerant: holdFor is a
 * plain Map read, but a fault here must render the machine WITHOUT a restart stamp, never throw the
 * whole notice away.
 */
function _holdAt(instanceId) {
  try {
    const hold = require('./machine-planned-restart').holdFor(instanceId);
    return (hold && _num(hold.at)) || 0;
  } catch {
    // HANDLE: fail-open per machine — an unreadable hold yields 0 and the clause falls back to
    // lastSeenAtMs (or omits the `since` entirely); the notice is still composed.
    return 0;
  }
}

/**
 * The recent-restart read for one machine, or null. Lazy-required and
 * fault-tolerant like `_holdAt`: an unreadable store renders the machine WITHOUT the suffix (`up`),
 * never throws the whole notice away.
 */
function _recentRestart(instanceId) {
  try {
    return require('./machine-incarnation-watch').recentRestart(instanceId, Date.now()) || null;
  } catch {
    // HANDLE: fail-open per machine — no suffix, the machine still renders.
    return null;
  }
}

/**
 * The production readers — the systems of record, nothing else. Each is lazy so a process that never
 * serves a hook loads none of them, and every reader tolerates an unready source by throwing, which
 * composeSituation renders as `unknown`.
 */
function productionDeps(dbModule) {
  return {
    self: () => {
      const identity = require('./hub-bridge').selfIdentity();
      return { instanceId: identity.instanceId, displayName: identity.displayName };
    },
    coordinatorIds: () => {
      const configuration = require('./population-configuration').currentPopulationConfiguration();
      const ids = configuration && configuration.assignment && configuration.assignment.coordinatorIds;
      return Array.isArray(ids) ? ids : [];
    },
    phoneAlias: () => {
      const status = require('./phone-origin-follow').activePhoneOriginStatus();
      const host = status && typeof status.hostname === 'string' ? status.hostname : '';
      return host ? { host } : null; // no configured alias -> the caller omits the line
    },
    machines: () => {
      const listed = require('./machine-registry').listMachines({ db: dbModule }) || {};
      return (listed.machines || []).map((m) => ({
        instanceId: m.instanceId,
        // The ONE planned-restart store — held here so the
        // `restarting` clause is stamped with the announcement, not the probe's last-seen.
        restartingSinceMs: _holdAt(m.instanceId),
        // The recent reboot/restart, so an `up` machine reads `up (rebooted …)`.
        recentRestart: _recentRestart(m.instanceId),
        displayName: m.displayName, health: m.health, lastSeenAtMs: m.lastSeenAt,
        // The label policy's role, so the "Other machines" status list can
        // drop a stale row and count it. It is set in `listMachines()`; a reader that omits it keeps
        // every row (the field is optional — `statusListRows` treats a missing role as kept).
        labelRole: m.labelRole,
        // The identity-change reason and the id that answered, read off the
        // view's `peer` block (the same key `recordMachineProbe` json_patches in) so `_machineClause`
        // can render `<name> changed identity`. The id itself rides the row's data, never the clause.
        healthDetail: m.healthDetail, observedInstanceId: m.peer && m.peer.observedInstanceId,
      }));
    },
    ownerActive: () => {
      const presence = require('./owner-presence-runtime').view();
      const active = presence && presence.active;
      if (!active) return null;
      const machine = active.machine || {};
      return { machineId: machine.instanceId || '', machineName: machine.displayName || '', kind: (active.surface && active.surface.kind) || '', atMs: presence.at };
    },
    now: () => Date.now(),
  };
}

// One process-wide compact-boundary listener, installed once and reading the CURRENT singleton so a
// reconfigure (a new dbModule) never leaks a second listener.
function _subscribeCompaction() {
  if (_compactSubscribed) return;
  _compactSubscribed = true;
  try {
    require('./runtime-context-truth').onCompactBoundary(({ ctmSessionId, at }) => {
      if (_singleton) _singleton.noteCompaction(ctmSessionId, at);
    });
  } catch {
    // expected: no compact-boundary wiring in this tree — the notice still rides first/changed delivery
  }
}

/**
 * The notices instance the hook path should use: an injected one when the ingress deps carry it (the
 * tests' seam), else the ONE production instance for this dbModule.
 */
function noticesFor(ingressDeps) {
  if (ingressDeps && ingressDeps.situationNotices) return ingressDeps.situationNotices;
  const dbModule = ingressDeps && ingressDeps.dbModule;
  if (!_singleton || _singletonDb !== dbModule) {
    _singleton = createSituationNotices(productionDeps(dbModule));
    _singletonDb = dbModule;
    _subscribeCompaction();
  }
  return _singleton;
}

function _resetForTest() {
  _singleton = null;
  _singletonDb = undefined;
}

module.exports = {
  composeSituation,
  situationDecision,
  createSituationNotices,
  noticesFor,
  productionDeps,
  _resetForTest,
  MAX_CHARS,
  MAX_OTHER_MACHINES,
  COMPOSE_TTL_MS,
};
