'use strict';

// Action policy — the ONE decision table between an
// outward action and the sender that performs it.
//
// Two things live here and nowhere else:
//
//   1. `CAPABILITY_FOR_TOOL` — the tool-name → capability mapping. A capability
//      is the unit of policy ("slack.post", "mail.reply", …); the tool name is
//      an implementation detail of tools/local-tools.js.
//   2. `targetForEnvelope(envelope, capability)` — the capability's TARGET
//      STRING, derived from `buildExternalActionEnvelope().target`. Policy rows
//      and approvals are both keyed by `(capability, target)`, so this function
//      is the single definition of "what is the target of this action"; two
//      callers disagreeing here would silently split one target into two rule
//      sets, which is exactly the bug class the redesign exists to remove.
//
// `evaluatePolicy` turns the stored rule set into ONE decision:
//   - collect the non-expired rules whose `target_pattern` matches the target
//     (exact, a `*` glob, or the bare `'*'`);
//   - ANY matching `deny` wins outright — the deny floor, so a broad deny can
//     never be widened by a narrower allow;
//   - otherwise rank by specificity exact(2) > glob(1) > `'*'`(0) and take the
//     top rank; an allow and an ask tied at the top rank resolve to ask (the
//     safe side of a disagreement);
//   - no matching rule at all → ask. Silence is never permission.
//
// The store is brain/policy-store.js — the only writer of `action_policies`, and
// the home of the capability/decision vocabularies (this module re-exports them).
//
// ---------------------------------------------------------------------------
// The local-tool primitives seam (SCC cut)
// ---------------------------------------------------------------------------
// The action door's senders perform the send by calling the primitives that live
// in tools/local-tools.js (sendMail / sendMailReply / createCalendarEvent /
// createReminder / sendNotification). A static require of tools/local-tools.js
// from a sender puts the door inside a require cycle:
//
//   brain.js → actions/approvals.js → actions/senders/index.js
//            → actions/senders/mail.js → tools/local-tools.js
//            → skills/skill-planner.js → loops/brain-write.js → brain.js
//
// tools/dependency-lint.js's cycle ceiling is 0 (lint/dependency-lint baseline), so
// that edge may exist in ONE direction only — the same fix lib/brain-events.js
// applies for llm/skills/tools reaching brain.js: a leaf registry the PROVIDER
// fills in and the CONSUMERS read from. tools/local-tools.js calls
// setLocalToolPrimitives(module.exports) once at the end of its module body;
// every sender reads the primitives from here. This module requires only
// brain/policy-store.js, so it stays a leaf and the cycle cannot form (a lazy
// require inside a sender function would not help — the lint is textual).
//
// Reading before registration throws loudly rather than returning undefined: a
// silent null would move the failure three files away from its cause.

let _primitives = null;

/** Called once by tools/local-tools.js (see the seam note above). */
function setLocalToolPrimitives(mod) {
  _primitives = mod;
}

function localToolPrimitives() {
  if (!_primitives) {
    throw new Error(
      'actions/policy: localToolPrimitives() read before tools/local-tools.js registered itself — '
      + 'a sender must never require the send primitives directly (see this module\'s header)'
    );
  }
  return _primitives;
}

const createPolicyStoreModule = require('../brain/policy-store');

const { CAPABILITIES, DECISIONS } = createPolicyStoreModule;

// `slack.reply` has no tool of its own today (inbound replies build
// their envelope from `slack_send_message`); it is still a policy capability,
// because "may I answer in this channel" is a different question from "may I
// post to it".
const CAPABILITY_FOR_TOOL = Object.freeze({
  slack_send_message: 'slack.post',
  mail_send: 'mail.send',
  mail_reply: 'mail.reply',
  calendar_create: 'calendar.create',
  reminder_create: 'reminder.create',
  notification: 'notification.push',
  sms_send: 'sms.send',
});

function text(value) {
  return value == null ? '' : String(value).trim();
}

// Same normalization external-action-controller.js applies before it stores
// `target.to` (trim, drop empties), so a target string is stable whether it is
// derived from the raw tool input or from an already-built envelope.
function asList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String).map((entry) => entry.trim()).filter(Boolean);
  return String(value).split(',').map((entry) => entry.trim()).filter(Boolean);
}

/**
 * The target string for `(envelope, capability)`.
 *
 * mail.send collapses the whole recipient list into one canonical string (sorted,
 * lower-cased, comma-joined) — `to: ['B@x', 'a@x']` and `to: ['a@x', 'B@x']`
 * are the same target and must share one policy row.
 */
function targetForEnvelope(envelope, capability) {
  const target = (envelope && envelope.target) || {};
  switch (capability) {
    case 'slack.post':
    case 'slack.reply':
      return text(target.channel);
    case 'mail.send':
      return asList(target.to).map((entry) => entry.toLowerCase()).sort().join(',');
    case 'mail.reply':
      return text(target.messageId);
    case 'calendar.create':
      return text(target.calendarId) || text(target.calendar) || '*default*';
    case 'reminder.create':
      return text(target.list) || '*default*';
    case 'notification.push':
      return text(target.device);
    case 'sms.send':
      return text(target.target);
    default:
      return text(target.target);
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Anchored glob: `*` matches any run of characters, everything else is literal.
 * `'*'` alone therefore matches every target.
 */
function globMatches(pattern, target) {
  const source = String(pattern).split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${source}$`).test(String(target));
}

/** -1 = no match; 0 = `'*'`; 1 = glob; 2 = exact. */
function specificity(pattern, target) {
  const pattern_ = String(pattern);
  const target_ = String(target);
  if (pattern_ === target_) return 2;
  if (pattern_ === '*') return 0;
  if (pattern_.includes('*')) return globMatches(pattern_, target_) ? 1 : -1;
  return -1;
}

// Deterministic winner among equally-ranked rules: latest created first, then id.
function bestRule(ranked) {
  return ranked.slice().sort((a, b) => (
    b.rank - a.rank
    || b.rule.created_at_ms - a.rule.created_at_ms
    || String(a.rule.id).localeCompare(String(b.rule.id))
  ))[0];
}

/**
 * The decision table. `db` is a raw SQLite handle (the same handle the HTTP and
 * worker layers already hold); the read is one indexed `SELECT` over
 * `action_policies`.
 *
 * @returns {{decision: 'allow'|'ask'|'deny', rule_id: string|null, matched: number}}
 */
function evaluatePolicy(db, { capability, target, now = Date.now } = {}) {
  const at = typeof now === 'function' ? now() : now;
  const store = createPolicyStoreModule({ getDb: () => db });
  const rules = store.listPolicies({ capability, now: at });
  const ranked = [];
  for (const rule of rules) {
    const rank = specificity(rule.target_pattern, target);
    if (rank >= 0) ranked.push({ rule, rank });
  }
  if (ranked.length === 0) return { decision: 'ask', rule_id: null, matched: 0 };

  const denies = ranked.filter((entry) => entry.rule.decision === 'deny');
  if (denies.length > 0) {
    return { decision: 'deny', rule_id: bestRule(denies).rule.id, matched: ranked.length };
  }

  const topRank = Math.max(...ranked.map((entry) => entry.rank));
  const top = ranked.filter((entry) => entry.rank === topRank);
  const decisions = new Set(top.map((entry) => entry.rule.decision));
  // An allow and an ask at the SAME rank disagree; asking is the recoverable
  // outcome (the owner can then allow-always), so it wins.
  const decision = decisions.size > 1 ? 'ask' : top[0].rule.decision;
  const winner = bestRule(top.filter((entry) => entry.rule.decision === decision));
  return { decision, rule_id: winner.rule.id, matched: ranked.length };
}

module.exports = {
  CAPABILITY_FOR_TOOL,
  CAPABILITIES,
  DECISIONS,
  targetForEnvelope,
  evaluatePolicy,
  globMatches,
  specificity,
  setLocalToolPrimitives,
  localToolPrimitives,
};
