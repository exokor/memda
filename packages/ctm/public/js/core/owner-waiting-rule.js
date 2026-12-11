//@provides: ownerWaitingVerdict, ownerWaitingRows
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
// owner-waiting-rule.js — the ONE rule that decides whether a waiting session is the OWNER's work,
// and if so what the owner must do and why. Every owner "waiting" / "needs you" count and every row
// goes through it (the desktop pill + sidebar header, the phone tile / pill / card list, and the
// server's waiting-input push), so the surfaces cannot disagree and no program lane's or delegated
// worker's wait is ever reported to the owner as their own.
//
// Pure: no DOM, no timers, no module state. Dual browser/node — top-level classic-<script> globals
// (`ownerWaitingVerdict` / `ownerWaitingRows`, and `window.CtmOwnerWaitingRule`), plus
// `module.exports` for the tests and the node callers (public/m/owner-asks.js, lib/idle-notify.js).
//
// Whose action — a needs-you row is the owner's when:
//   1. it is NOT a program TL lane (`program.role === 'tl'`) and NOT a delegated worker
//      (`worker === true`, or `agentRole` / `agent_role === 'worker'` — the field
//      public/js/core/worker-tree.js reads: `if (!row || role !== 'worker')`, where
//      `role = card.agentRole || card.agent_role`). A lane's waits belong to its EM, a worker's to
//      its lead: `{owner:false, routeTo:'em'|'lead'}`.
//   2. EXCEPT — safety net — a lane the program has ALREADY routed to the owner
//      (`program.approval.tier === 'owner'` or `program.question.state === 'escalated'`) counts, with
//      the lane-chip action, so an owner-tier item is never lost if its card failed to render.
//   3. every other session (the owner's own sessions, EM sessions, non-program sessions): owner:true.
// Say the action: the fixed priority table below turns the wait's kind into one `action` (an
// imperative) and one `why`; the old bare waiting sentence is gone everywhere.
'use strict';

const OWNER_WAITING_ANY_ELSE_ACTION = "Open it: CTM can't tell what it needs";
const OWNER_WAITING_APPROVAL_MAX = 80;

function _owrText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _owrTrim(value) {
  return _owrText(value).trim();
}

/** A row, or the `{id}` a bare id string stands for. Never throws. */
function _owrRow(row) {
  if (typeof row === 'string') return { id: row };
  return row && typeof row === 'object' ? row : { id: '' };
}

function _owrObject(value) {
  return value && typeof value === 'object' ? value : {};
}

/** A reason with its `waiting:` wire prefix removed (the ledger spells it `waiting:<kind>`). */
function _owrStripWaiting(reason) {
  const text = _owrTrim(reason);
  return text.indexOf('waiting:') === 0 ? text.slice('waiting:'.length) : text;
}

/** The wait's kind: the raw reason first (`waitingReason`, then the status reason `waiting:<kind>`),
 *  the projection's `wait.kind` last. The projection folds kinds together
 *  (lib/session-wait-projection.js#waitKindFromReason: `dialog`/`notice` -> 'input', `plan` -> 'choice'),
 *  so reading it first would tell the owner to "reply" to a blocking dialog. Lower-case, '' when none. */
function _owrKind(row) {
  const waitingReason = _owrStripWaiting(row.waitingReason);
  if (waitingReason) return waitingReason.toLowerCase();
  const statusReason = row.statusReason !== undefined && row.statusReason !== null ? row.statusReason : row.reason;
  const fromStatus = _owrStripWaiting(statusReason);
  if (fromStatus) return fromStatus.toLowerCase();
  return _owrTrim(_owrObject(row.wait).kind).toLowerCase();
}

/** The raw reason as the row spelled it (`waitingReason` first, then the status reason), for the
 *  "anything else" line. '' when the row carried none. */
function _owrRawReason(row) {
  const waitingReason = _owrTrim(row.waitingReason);
  if (waitingReason) return waitingReason;
  const statusReason = row.statusReason !== undefined && row.statusReason !== null ? row.statusReason : row.reason;
  return _owrTrim(statusReason);
}

/** The approval target: description, else command, else the wait label, else a generic phrase;
 *  truncated to 80 chars so a long command never floods the row. */
function _owrApprovalTarget(row) {
  const wait = _owrObject(row.wait);
  const approval = _owrObject(wait.approval);
  const target = _owrTrim(approval.description) || _owrTrim(approval.command) || _owrTrim(wait.label) || 'a tool request';
  return target.length > OWNER_WAITING_APPROVAL_MAX ? target.slice(0, OWNER_WAITING_APPROVAL_MAX) : target;
}

/** The priority table for an owner-counted row: `{action, why}`. */
function _owrActionFor(row) {
  const kind = _owrKind(row);
  switch (kind) {
    case 'approval':
    case 'permission':
      return { action: 'Approve or deny: ' + _owrApprovalTarget(row), why: 'a tool needs your permission' };
    case 'plan':
      return { action: 'Approve or reject its plan', why: 'it stopped at plan review' };
    case 'choice':
      return { action: 'Pick an option in its terminal menu', why: 'a menu is open in its terminal' };
    case 'dialog':
      return { action: 'Answer the dialog in its terminal', why: 'a dialog is blocking it' };
    case 'notice':
      return { action: 'Acknowledge the notice in its terminal', why: 'a notice is blocking it' };
    case 'stalled':
      return { action: 'Check it: no recent output', why: 'it may be stuck' };
    case 'interrupted':
      return { action: 'Resume it: its turn was interrupted', why: 'a restart or stop cut its turn short' };
    case 'input':
    case 'idle':
      return { action: 'Reply: it is waiting for your next prompt', why: 'its turn ended' };
    default:
      return { action: OWNER_WAITING_ANY_ELSE_ACTION, why: 'reason: ' + (_owrRawReason(row) || 'unknown') };
  }
}

/** True for a delegated-worker row: the explicit flag, or the role field worker-tree.js reads. */
function _owrIsWorker(row) {
  if (row.worker === true) return true;
  const meta = _owrObject(row.meta);
  const role = _owrTrim(row.agentRole) || _owrTrim(row.agent_role) || _owrTrim(meta.agentRole) || _owrTrim(meta.agent_role);
  return role.toLowerCase() === 'worker';
}

/**
 * The program annotation on a row, however the caller kept it: `program` top-level (the desktop payload
 * row, and the row map public/js/core/owner-asks-inbox.js builds), else the phone app.js card's
 * `meta.program` (its programOf reader accepts either). `{}` when the row names none — so a caller that
 * never had the field reads as a non-program row (owner work), the pre-rule line.
 */
function _owrProgram(row) {
  const own = _owrObject(row.program);
  if (_owrTrim(own.role)) return own;
  return _owrObject(_owrObject(row.meta).program);
}

/**
 * The verdict for ONE row. Accepts a row object or a bare id string (a bare id carries no facts, so it
 * reads as owner work with the "anything else" action — old callers keep counting).
 * @param {{id?:string, program?:object, wait?:object, waitingReason?:string, statusReason?:string,
 *          reason?:string, worker?:boolean, agentRole?:string}} row
 * @returns {{owner:boolean, routeTo:'owner'|'em'|'lead', action:string, why:string, kind:string}}
 */
function ownerWaitingVerdict(row) {
  const r = _owrRow(row);
  const program = _owrProgram(r);
  const role = _owrTrim(program.role).toLowerCase();
  const isLane = role === 'tl';
  const isWorker = _owrIsWorker(r);
  const kind = _owrKind(r);

  if (isLane) {
    const approvalTier = _owrTrim(_owrObject(program.approval).tier).toLowerCase();
    const questionState = _owrTrim(_owrObject(program.question).state).toLowerCase();
    // The program already routed this lane item to the owner — count it with the lane-chip action.
    if (approvalTier === 'owner' || questionState === 'escalated') {
      const label = _owrTrim(program.label) || _owrTrim(program.id) || 'unknown';
      const why = 'escalated to you by program ' + label;
      if (approvalTier === 'owner') return { owner: true, routeTo: 'owner', action: "Approve or deny the lane's request", why: why, kind: 'lane_approval' };
      return { owner: true, routeTo: 'owner', action: "Answer the lane's escalated question", why: why, kind: 'lane_question' };
    }
    return { owner: false, routeTo: 'em', action: '', why: '', kind: kind };
  }
  if (isWorker) return { owner: false, routeTo: 'lead', action: '', why: '', kind: kind };

  const action = _owrActionFor(r);
  return { owner: true, routeTo: 'owner', action: action.action, why: action.why, kind: kind };
}

/**
 * The rows of `rows` that are owner work, in caller order, each a shallow copy carrying its `.verdict`.
 * Accepts id strings as well as row objects. Pure; never throws; `[]` for a non-array.
 * @param {Array<object|string>} rows
 * @returns {Array<object>}
 */
function ownerWaitingRows(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    const verdict = ownerWaitingVerdict(row);
    if (!verdict.owner) continue;
    const base = row && typeof row === 'object' ? row : { id: _owrText(row) };
    out.push(Object.assign({}, base, { verdict: verdict }));
  }
  return out;
}

if (typeof globalThis !== 'undefined') {
  globalThis.CtmOwnerWaitingRule = { ownerWaitingVerdict: ownerWaitingVerdict, ownerWaitingRows: ownerWaitingRows };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ownerWaitingVerdict: ownerWaitingVerdict,
    ownerWaitingRows: ownerWaitingRows,
    OWNER_WAITING_ANY_ELSE_ACTION: OWNER_WAITING_ANY_ELSE_ACTION,
    OWNER_WAITING_APPROVAL_MAX: OWNER_WAITING_APPROVAL_MAX,
  };
}
