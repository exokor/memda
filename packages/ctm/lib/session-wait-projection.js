'use strict';
// Session wait projection: the one `wait` record every client (desktop standup,
// phone status, session list) reads for a waiting session. Output keys:
// kind, label, at, liveConfirmed, source, actionable, and `approval` —
// the forwarded approval facts (surface/requestId/groupKey/description/command/
// reason/reasonCode/requester/expiresAt) plus the attention `kind` and the
// server-computed `respond` capability {approve, deny}, null unless
// kind === 'approval'. Pure: the only require is the pure attention-state module.
const { approvalRespondCapabilities } = require('./approval-attention-state');
const WAIT_KINDS = Object.freeze(['approval', 'choice', 'input', 'interrupted']);
const APPROVAL_REASON_RE = /\bapproval\b|\bpermission\b/i;
const CHOICE_REASONS = new Set(['choice', 'plan', 'question']);
const ATTENTION_KINDS_WITH_LABEL = new Set(['hook_park', 'pending_review', 'recovered', 'delivery_blocked']);
const LABEL_MAX = 160;

// The reason string is the ONLY input: never look for approval words in a message or label.
function waitKindFromReason(reason, opts = {}) {
  const r = String(reason || '').trim().toLowerCase();
  if (r === 'interrupted' || (opts && opts.restoreInterrupted === true)) return 'interrupted';
  if (r === 'approval' || APPROVAL_REASON_RE.test(r)) return 'approval';
  if (CHOICE_REASONS.has(r)) return 'choice';
  return 'input';
}

function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s) return null;
  const n = Number(s);
  if (Number.isFinite(n)) return n;
  const p = Date.parse(s);
  return Number.isNaN(p) ? null : p;
}

function waitProjection(fields) {
  if (!fields || fields.waitingForInput !== true) return null;
  const kind = waitKindFromReason(fields.waitingReason, { restoreInterrupted: !!fields.restoreInterrupted });
  const aa = fields.approvalAttention;
  const state = aa && typeof aa === 'object' ? aa.state : null;
  const st = state && typeof state === 'object' ? state : null;
  let label;
  let source;
  if (kind === 'approval' && st && ATTENTION_KINDS_WITH_LABEL.has(st.kind) && String(st.label || '').trim()) {
    label = String(st.label).trim();
    source = 'attention';
  } else if (String(fields.waitingMessage || '').trim()) {
    label = String(fields.waitingMessage).trim();
    source = 'message';
  } else {
    label = '';
    source = 'reason';
  }
  label = label.replace(/\s+/g, ' ').slice(0, LABEL_MAX);
  const liveConfirmed = fields.waitingLiveConfirmed === true ? true : fields.waitingLiveConfirmed === false ? false : null;
  let actionable = null;
  if (kind === 'approval' && st && st.actionable === true && String(st.requestId || '').trim()) {
    actionable = {
      requestId: String(st.requestId).trim(),
      actions: Array.isArray(st.actions) ? st.actions.map(String) : [],
    };
  }
  return {
    kind,
    label,
    at: toMs(fields.waitingForInputAt),
    liveConfirmed,
    source,
    actionable,
    // The approval facts forwarded off the
    // attention state — null unless kind === 'approval' and a state exists.
    // `actionable` keeps its own rule (hook parks stay null: actionable:false).
    // `kind` (the attention kind) and `respond` ({approve, deny}, from
    // approvalRespondCapabilities — the same predicate the phone resolver uses)
    // are what clients render the Approve/Deny buttons from.
    approval: (kind === 'approval' && st) ? {
      surface: String(st.actionSurface || ''),      // 'pending' | 'recovery'
      requestId: String(st.requestId || ''),
      groupKey: String(st.groupKey || ''),
      description: String(st.description || ''),
      command: String(st.command || ''),
      reason: String(st.reason || ''),
      reasonCode: String(st.reasonCode || ''),
      requester: String(st.requester || ''),
      expiresAt: Number.isFinite(st.expiresAt) ? st.expiresAt : null,
      kind: String(st.kind || ''),                // 'pending_review' | 'hook_park' | 'recovered' | 'delivery_blocked'
      respond: approvalRespondCapabilities(st),   // {approve, deny}
    } : null,
  };
}

function standupActionForWait(wait) {
  if (!wait) return { actionKind: 'needs_input', recommendation: 'The session appears to need user input before it can continue.' };
  switch (wait.kind) {
    case 'approval':
      return { actionKind: 'approval_needed', recommendation: wait.label ? `Approval needed: ${wait.label}` : 'An approval is waiting in the terminal.' };
    case 'choice':
      return { actionKind: 'choice_needed', recommendation: wait.label || 'A question is waiting in the terminal.' };
    case 'interrupted':
      return { actionKind: 'needs_input', recommendation: `${wait.label || 'Interrupted by a CTM restart'} — send a message to continue.` };
    default:
      return { actionKind: 'needs_input', recommendation: 'Ready for your next message.' };
  }
}

module.exports = { WAIT_KINDS, waitKindFromReason, waitProjection, standupActionForWait };
