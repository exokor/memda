'use strict';

// Outcome
// classification for a completed `codex exec --json` run, split out of
// agent-runners/codex.js (one responsibility per file — codex.js owns the spawn
// and streaming wiring, this module owns "what happened").
//
// A failed codex run surfaces its auth error only as
// `error` events whose `message` starts with "Reconnecting..." (transient
// notices per the codex `exec --json` contract) plus one terminal
// `item.completed{item.type:'error'}` naming the real cause ("unexpected status
// 401 Unauthorized: Missing bearer or basic authentication in header"). None of
// that was ever classified — the runner returned the raw JSONL dump as the
// answer and no failureKind, so the turn looked like a silent hang.
const { classifyAuthInteractiveError } = require('../coding/auth-error-classifier');

// A plain 401/Unauthorized/Missing-bearer signature is common enough across CLI
// tools (and narrow enough to not misfire on ordinary text) that it is checked
// directly, in addition to reusing the shared classifier above.
const AUTH_TEXT_RE = /\b401\b|Unauthorized|Missing bearer/i;
const RECONNECTING_RE = /^Reconnecting/;
const DETAIL_MAX_CHARS = 4000;

function isReconnectingNotice(event) {
  return event?.type === 'error' && typeof event.message === 'string' && RECONNECTING_RE.test(event.message);
}

// Pulls every human-readable string a codex event might carry, so the auth-text
// regex and the shared classifier both see the full picture regardless of which
// field (top-level message/error, or item.message/item.error) a given codex
// version used to report the failure.
function eventText(event) {
  const parts = [];
  const item = event?.item;
  if (typeof event?.message === 'string') parts.push(event.message);
  if (typeof event?.error === 'string') parts.push(event.error);
  else if (event?.error && typeof event.error === 'object' && typeof event.error.message === 'string') {
    parts.push(event.error.message);
  }
  if (item && typeof item === 'object') {
    if (typeof item.message === 'string') parts.push(item.message);
    if (typeof item.error === 'string') parts.push(item.error);
    if (typeof item.text === 'string' && item.type === 'error') parts.push(item.text);
  }
  return parts.join(' ');
}

// A "Reconnecting... n/5
// (unexpected status 401 Unauthorized: Missing bearer…)" notice's OWN message
// text must never feed the auth-signature scan — it is a transient-retry
// notice, not a terminal signal, per the codex `exec --json` contract this
// module already documents above. The prior implementation folded EVERY
// event's text (including these notices) into one `combinedText` blob before
// even checking whether the run ended in a real answer, so a run that
// recovered (N 401-flavored Reconnecting notices, then an agent_message) was
// misclassified as `cli_auth_failed`. Fix: track only the LAST terminal marker
// (`agent_message` = success, `turn.failed`/an error item = failure) as
// events are walked chronologically, and feed the auth classifier ONLY
// stderr, dropped raw (non-JSON) lines, and that terminal marker's own text —
// never a Reconnecting notice's message, never any other in-flight event.
function classifyCodexOutcome({ events = [], stderr = '', rawLines = [], exitCode, timedOut } = {}) {
  if (timedOut) {
    return { failureKind: 'cli_fallback_timeout', detail: 'codex CLI timed out' };
  }

  let terminalKind = null; // 'success' | 'turn_failed' | 'error_item'
  let terminalDetail = '';

  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'item.completed' && event?.item?.type === 'agent_message' && event.item.text) {
      terminalKind = 'success';
      terminalDetail = '';
    } else if (event?.type === 'turn.failed') {
      terminalKind = 'turn_failed';
      terminalDetail = eventText(event) || 'codex turn failed';
    } else if (event?.type === 'item.completed' && event?.item?.type === 'error') {
      terminalKind = 'error_item';
      terminalDetail = eventText(event) || 'codex reported an error item';
    }
    // Every other event (Reconnecting notices, tool items, reasoning, …) is
    // in-flight noise for classification purposes — its text never reaches
    // `authText`/the terminal-signal checks below.
  }

  // A run that ended in a real answer is a success — full stop — regardless
  // of how many transient Reconnecting notices (401-flavored or otherwise)
  // preceded it.
  if (terminalKind === 'success') {
    return { failureKind: null, detail: '' };
  }

  const authText = `${stderr || ''} ${(rawLines || []).join(' ')} ${terminalDetail}`.trim();
  const authClassifier = classifyAuthInteractiveError('codex', { message: authText });
  if (AUTH_TEXT_RE.test(authText) || authClassifier.isAuthInteractive) {
    return {
      failureKind: 'cli_auth_failed',
      detail: (terminalDetail || authText).trim().slice(0, DETAIL_MAX_CHARS),
    };
  }

  if (terminalKind === 'turn_failed' || terminalKind === 'error_item' || (Number.isInteger(exitCode) && exitCode !== 0)) {
    return {
      failureKind: 'cli_fallback_failed',
      detail: (terminalDetail || stderr || 'codex CLI reported a failure').trim().slice(0, DETAIL_MAX_CHARS),
    };
  }

  // Any number of "Reconnecting..." notices followed by a real answer is a
  // recovered transient — not a failure. No terminal marker at all (still
  // running / no answer yet) is likewise not classified here — the caller
  // (codex.js) derives a failureKind from `hasAnswer` for that case.
  return { failureKind: null, detail: '' };
}

module.exports = {
  classifyCodexOutcome,
  isReconnectingNotice,
};
