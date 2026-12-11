//@provides: groupByProgram, programGroupKeyOf, programGroupLabel, PROGRAM_GROUP_ROLE_EM, PROGRAM_GROUP_ROLE_TL, programLaneCounts, programRowDisplayStatus, PROGRAM_ROW_STATUS_TEXT, PROGRAM_ATTENTION_RANK, PROGRAM_ATTENTION_TEXT, memberAttention, programAttentionRollup, lanePill
// Program grouping, ONE rule for the desktop sidebar, Recent sessions and the phone home.
//
// Programs add exactly ONE level ABOVE the existing worker tree: the EM session row is the
// group header, a TL row nests under it, and a TL's workers/native subagents nest under the TL by
// the UNCHANGED worker-tree rule (public/js/core/worker-tree.js `groupWorkerRows`). This module never
// re-derives that rule and never reorders a worker relative to its lead.
//
// Membership comes from the row itself: every session payload row carries
// `program: {id, label, role: 'em'|'tl', ticketId} | null`. A worker row is a member through
// its lead, so a row with no `program` of its own INHERITS its parent row's program (walking
// `parentId` within the list, bounded); that is how "workers are members through
// worker_sessions.parent_ctm_session_id" reaches the client.
//
// No cost appears anywhere: this module has no money/token/spend notion at
// all, and its labels are built from the program label only (the EM session's title).
//
// No DOM, no module state. Dual browser/node (worker-tree.js pattern): browser globals, plus
// module.exports for tests.

const PROGRAM_GROUP_ROLE_EM = 'em';
const PROGRAM_GROUP_ROLE_TL = 'tl';

// The grouping rule lives in worker-tree.js; resolve it the way both runtimes can (global in the
// browser, require in node) instead of duplicating it here.
function _groupWorkerRows() {
  if (typeof groupWorkerRows === 'function') return groupWorkerRows;
  if (typeof require === 'function') {
    try { return require('./worker-tree.js').groupWorkerRows; } catch { return null; }
  }
  return null;
}

// A row's own session id, across the payload shapes the three screens use.
function _rowId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.id != null ? row.id : (row.sessionId != null ? row.sessionId : row.ctmSessionId);
  return String(raw == null ? '' : raw).trim();
}

// The lead a worker/native row nests under, across the payload shapes.
function _rowParentId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.parentId != null ? row.parentId
    : (row.parentAgentSessionId != null ? row.parentAgentSessionId : row.parent_agent_session_id);
  return String(raw == null ? '' : raw).trim();
}

function _rowRole(row) {
  // The role lives on the MEMBERSHIP payload value (`program.role`), not on the session's
  // agentRole ('worker'/'native'/'') — an EM row is an ordinary session.
  const program = row && typeof row === 'object' ? row.program : null;
  const role = program && typeof program === 'object' ? program.role : '';
  return String(role || (row && (row.agentRole || row.agent_role)) || '').trim();
}

/** The `{id, label, role, ticketId}` payload value of one row, or null. */
function programGroupKeyOf(row) {
  const program = row && typeof row === 'object' ? row.program : null;
  if (!program || typeof program !== 'object') return '';
  const id = program.id != null ? program.id : program.programId;
  return String(id == null ? '' : id).trim();
}

/** The group's display text: the program label (the EM session's title), never a cost. */
function programGroupLabel(program) {
  const p = program && typeof program === 'object' ? program : {};
  return String(p.label || p.id || 'program');
}

/**
 * Program grouping. `rows` is a flat, ordered list of session rows; each may carry
 * `program: {id, label, role, ticketId}` and the worker-tree fields (`id`, `agentRole`, `parentId`,
 * `terminal`, `failed`). Order is the caller's (it is never re-sorted here).
 *
 * @returns {{programs: Array<{program:{id,label}, em: object|null, lanes: Array<{tl: object|null, workers: object[]}>}>,
 *            rest: object[]}}
 *   `programs` is in first-appearance order. `em` is the program's EM row (null when the EM session
 *   is not in the list — a TL still groups under its program). Each `lanes` entry is one TL row plus
 *   the workers/native subagents nested under it by the UNCHANGED worker-tree rule; a program whose
 *   workers have no visible TL gets one trailing `{tl: null, workers}` lane so no row is dropped.
 *   `rest` is every row with no program, in its ORIGINAL order.
 */
function groupByProgram(rows, opts) {
  const options = opts || {};
  const groupWorkerRows = typeof options.groupWorkerRows === 'function' ? options.groupWorkerRows : _groupWorkerRows();
  const list = Array.isArray(rows) ? rows.slice() : Array.from(rows || []);
  const idOf = typeof options.idOf === 'function' ? options.idOf : _rowId;
  const parentOf = typeof options.parentOf === 'function' ? options.parentOf : _rowParentId;
  const roleOf = typeof options.roleOf === 'function' ? options.roleOf : _rowRole;
  // A screen whose rows are wrappers (the phone's `{id, card, ...}`) names the program itself.
  const programOf = typeof options.programOf === 'function' ? options.programOf : (row) => (row && row.program) || null;

  const byId = new Map();
  for (const row of list) {
    const id = idOf(row);
    if (id && !byId.has(id)) byId.set(id, row);
  }

  // Effective program: the row's own, else the nearest parent row's (bounded walk, so a cycle in a
  // hand-written list can never spin).
  const effective = new Map();
  const ownProgram = (row) => {
    const value = programOf(row);
    return value && typeof value === 'object' ? value : null;
  };
  const programForRow = (row) => {
    if (!row || typeof row !== 'object') return null;
    if (effective.has(row)) return effective.get(row);
    let own = ownProgram(row);
    if (!own) {
      let cursor = row;
      for (let depth = 0; depth < 8; depth += 1) {
        const parent = byId.get(parentOf(cursor));
        if (!parent || effective.has(parent)) { own = parent ? effective.get(parent) : null; break; }
        const parentOwn = ownProgram(parent);
        if (parentOwn) { own = parentOwn; break; }
        cursor = parent;
      }
    }
    effective.set(row, own || null);
    return own || null;
  };

  const groupRowsById = new Map();
  const order = [];
  const rest = [];
  for (const row of list) {
    const program = programForRow(row);
    const key = program ? String(program.id == null ? '' : program.id).trim() : '';
    if (!program || !key) { rest.push(row); continue; }
    if (!groupRowsById.has(key)) { groupRowsById.set(key, { program: { id: key, label: programGroupLabel(program) }, rows: [] }); order.push(key); }
    groupRowsById.get(key).rows.push(row);
  }

  const programs = [];
  for (const key of order) {
    const group = groupRowsById.get(key);
    const visibleIds = new Set();
    for (const row of group.rows) { const id = idOf(row); if (id) visibleIds.add(id); }
    const grouped = groupWorkerRows ? groupWorkerRows(group.rows, visibleIds) : { nestedByParent: new Map(), leadless: [], plain: group.rows };
    const plain = grouped.plain || [];
    let em = null;
    const tls = [];
    for (const row of plain) {
      const effectiveProgram = programForRow(row);
      const role = roleOf(row) || String((effectiveProgram && effectiveProgram.role) || '').trim();
      if (!em && role === PROGRAM_GROUP_ROLE_EM) { em = row; continue; }
      tls.push(row); // role 'tl', or a member row that names no role -- never dropped
    }
    const lanes = tls.map((tl) => ({ tl, workers: grouped.nestedByParent.get(idOf(tl)) || [] }));
    const leadless = grouped.leadless || [];
    if (leadless.length) lanes.push({ tl: null, workers: leadless });
    programs.push({ program: group.program, em, lanes });
  }

  return { programs, rest };
}

// --- The program row's status ---
//
// An EM row whose lanes were running showed "N lanes · M running" in its chip
// and "Idle" in its status cell — two different SUBJECTS (the program's lanes vs the EM session alone).
// These two functions are the one rule the chip and the status cell now share, so they cannot disagree.

/**
 * The running/waiting tally over a program's TL lane rows. Moved verbatim from
 * active-session-tree.js (_programItem); the tree calls this so the chip and the row status read one
 * object. Ended lanes are INCLUDED (the chip counts every listed lane, and the status must agree).
 * @param {Array<{id:string, session:object}>} laneRows  every listed TL lane row
 * @param {(id:string, session:object) => string} bucketOf  returns 'running' | 'waiting' | other
 * @returns {{running:number, waiting:number}}
 */
function programLaneCounts(laneRows, bucketOf) {
  const rows = Array.isArray(laneRows) ? laneRows : Array.from(laneRows || []);
  const bucketOfFn = typeof bucketOf === 'function' ? bucketOf : null;
  let running = 0;
  let waiting = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const bucket = bucketOfFn ? String(bucketOfFn(row.id, row.session) || '') : '';
    if (bucket === 'running') running += 1;
    else if (bucket === 'waiting') waiting += 1;
  }
  return { running, waiting };
}

/** The labels, frozen so a renderer can compare against the same bytes the rule emits. */
const PROGRAM_ROW_STATUS_TEXT = Object.freeze({
  grants: 'To approve',
  waitingOne: 'Lane needs you', waitingMany: 'Lanes need you',
  runningOne: 'Lane running', runningMany: 'Lanes running',
});

// Coerce a count the way containerChipHtml does, so the rule and the chip read the same number.
function _programCount(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

/**
 * The status an EM row DISPLAYS. Pure; never throws. The EM session's own state is kept unless it
 * is PLAIN IDLE (`cls === 'idle' && text === 'Idle'`); every other own state (Stale, Exited, Stalled,
 * Unknown, Resuming, Sending…, Looping, a bg/liveness badge) returns null so the row renders `own`
 * unchanged. When plain Idle, the chip's own order decides: grants ("To approve") -> lane waiting
 * ("Lane(s) need you") -> lane running ("Lane(s) running") -> null.
 * @param {{cls:string, text:string}|null} own   the EM session's own status (getSessionStatus shape)
 * @param {{lanes?:number, running?:number, waiting?:number, grants?:number}|null} counts  the program
 *        root's counts (the object the chip reads)
 * @returns {null | {cls:'running'|'waiting', bucket:'running'|'waiting', text:string, title:string,
 *                   source:'program-lanes'}}   null = render `own` unchanged
 */
function programRowDisplayStatus(own, counts) {
  const st = own && typeof own === 'object' ? own : null;
  if (!st || st.cls !== 'idle' || st.text !== 'Idle') return null;
  const c = counts && typeof counts === 'object' ? counts : {};
  const running = _programCount(c.running);
  const waiting = _programCount(c.waiting);
  const grants = _programCount(c.grants);
  // An ended lane whose session still runs counts as running, so `lanes` can be the smaller number;
  // the title never says "3 of 2".
  const lanes = Math.max(_programCount(c.lanes), running + waiting);
  if (grants > 0) {
    return {
      cls: 'waiting', bucket: 'waiting',
      text: PROGRAM_ROW_STATUS_TEXT.grants,
      title: 'Main session idle · ' + grants + ' grant' + (grants === 1 ? '' : 's') + ' waiting for you',
      source: 'program-lanes',
    };
  }
  if (waiting > 0) {
    return {
      cls: 'waiting', bucket: 'waiting',
      text: waiting === 1 ? PROGRAM_ROW_STATUS_TEXT.waitingOne : PROGRAM_ROW_STATUS_TEXT.waitingMany,
      title: 'Main session idle · ' + waiting + ' of ' + lanes + ' lanes need you',
      source: 'program-lanes',
    };
  }
  if (running > 0) {
    return {
      cls: 'running', bucket: 'running',
      text: running === 1 ? PROGRAM_ROW_STATUS_TEXT.runningOne : PROGRAM_ROW_STATUS_TEXT.runningMany,
      title: 'Main session idle · ' + running + ' of ' + lanes + ' lanes running',
      source: 'program-lanes',
    };
  }
  return null;
}

// --- The attention vocabulary ---
//
// A collapsed program head showed nothing unless the EM's own pill read
// exactly `Idle`, so an EM that was itself waiting hid a READY lane; a lane whose latest report was
// READY looked like any other idle row; and an ended lane looked like any other row too. One frozen
// vocabulary, one worst-of rollup and one lane pill fix all three. `programRowDisplayStatus` above is
// UNTOUCHED — the EM row's own chip still comes from it.

/** The state precedence (`needs_you › blocked › ready › running › idle › ended`), worst-of first. */
const PROGRAM_ATTENTION_RANK = Object.freeze({ needs_you: 5, blocked: 4, ready: 3, running: 2, idle: 1, ended: 0 });

/** The frozen words. Rollup counts use the lowercase form; a lane pill uses its capitalized form. */
const PROGRAM_ATTENTION_TEXT = Object.freeze({
  needs_you: 'needs you', blocked: 'blocked', ready: 'ready', running: 'running',
  pill: Object.freeze({ ready: 'Ready', blocked: 'Blocked', ended: 'Ended' }),
});

/** The membership value of a card, read from the card itself or its `meta` (both phone shapes). */
function _attentionProgram(card) {
  if (!card || typeof card !== 'object') return null;
  const program = card.program || (card.meta && card.meta.program) || null;
  return program && typeof program === 'object' ? program : null;
}

/**
 * ONE member card's attention state. `bucket` is the caller's phone bucket reader's answer
 * (`'running' | 'needs_you' | 'recent' | 'inactive'`). Pure; never throws.
 * @returns {'needs_you'|'blocked'|'ready'|'running'|'idle'|'ended'}
 */
function memberAttention(card, bucket) {
  const program = _attentionProgram(card);
  if (program && program.ended === true) return 'ended';
  if (String(bucket || '') === 'needs_you') return 'needs_you';
  const report = program ? program.report : null;
  const isLane = String((program && program.role) || '').trim().toLowerCase() === 'tl';
  if (isLane && (report === 'blocked' || report === 'failed')) return 'blocked';
  if (String(bucket || '') === 'running') return 'running';
  if (isLane && report === 'ready') return 'ready';
  return 'idle';
}

/**
 * The collapsed head's one summary, from EVERY member state. `null` when nothing ranks above idle
 * (today's bytes: no chip). Otherwise `{state, cls, counts, text, title}` — `text` lists the non-zero
 * counts in rank order (`'1 needs you · 1 ready · 1 running'`); idle and ended are never counted or
 * listed. Never throws.
 */
function programAttentionRollup(states) {
  const list = Array.isArray(states) ? states : [];
  const counts = { needs_you: 0, blocked: 0, ready: 0, running: 0 };
  let worst = 'idle';
  for (const state of list) {
    const key = String(state || '');
    if (Object.prototype.hasOwnProperty.call(counts, key)) counts[key] += 1;
    if ((PROGRAM_ATTENTION_RANK[key] || 0) > PROGRAM_ATTENTION_RANK[worst]) worst = key;
  }
  if (PROGRAM_ATTENTION_RANK[worst] <= PROGRAM_ATTENTION_RANK.idle) return null;
  const order = ['needs_you', 'blocked', 'ready', 'running'];
  const text = order.filter((key) => counts[key] > 0)
    .map((key) => counts[key] + ' ' + PROGRAM_ATTENTION_TEXT[key]).join(' · ');
  const cls = worst === 'needs_you' || worst === 'blocked' ? 'waiting' : worst;
  return { state: worst, cls, counts, text, title: 'Program: ' + text };
}

/**
 * The pill a TL LANE row draws in place of nothing — `Ended` for an ended lane, else `Ready` /
 * `Blocked` when the lane's own verdict is plain Idle (`{cls:'idle', text:'Idle'}`, the same test
 * `programRowDisplayStatus` uses) and its latest report says so. Any other own state (Running, Needs
 * You, Stalled, …) returns null, so the row keeps its own chip. `ownPill` is the caller's
 * `verdictPillForCard(card)`. A non-TL card, or a card with no membership stamp, is null. Never throws.
 * @returns {null | {cls:string, text:string}}
 */
function lanePill(card, ownPill) {
  const program = _attentionProgram(card);
  if (!program || String(program.role || '').trim().toLowerCase() !== 'tl') return null;
  if (program.ended === true) return { cls: 'exited', text: PROGRAM_ATTENTION_TEXT.pill.ended };
  const own = ownPill && typeof ownPill === 'object' ? ownPill : null;
  if (!own || own.cls !== 'idle' || own.text !== 'Idle') return null;
  if (program.report === 'ready') return { cls: 'ready', text: PROGRAM_ATTENTION_TEXT.pill.ready };
  if (program.report === 'blocked' || program.report === 'failed') return { cls: 'waiting', text: PROGRAM_ATTENTION_TEXT.pill.blocked };
  return null;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    groupByProgram, programGroupKeyOf, programGroupLabel,
    PROGRAM_GROUP_ROLE_EM, PROGRAM_GROUP_ROLE_TL,
    programLaneCounts, programRowDisplayStatus, PROGRAM_ROW_STATUS_TEXT,
    PROGRAM_ATTENTION_RANK, PROGRAM_ATTENTION_TEXT, memberAttention, programAttentionRollup, lanePill,
  };
}
