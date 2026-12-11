'use strict';

// Drift alarm: turn a SILENT auto-approval detection miss into an observable signal.
//
// CTM recognizes CLI approval prompts by scraping the PTY and matching provider
// regexes (providers/*). When a CLI (e.g. Codex) ships a new prompt UI, no provider
// matches, detectProvider() returns null, and the session strands on a manual banner
// with NO error surfaced — the only signal today is a frustrated user. This module
// recognizes that exact situation structurally so the caller can record/log it.
//
// evaluateDrift() raises ONLY when all three hold:
//   1. the session is blocked waiting on user input (not mid-stream), AND
//   2. no provider matched the captured text (providerMatched === false), AND
//   3. a numbered/inline choice menu is structurally present on screen
//      (lib/terminal-choice detects menus independent of any provider).
// (3) is what separates "an approval prompt we failed to recognize" from ordinary
// idle output, keeping the alarm specific (low false-positive rate). The returned
// `fingerprint` lets the caller dedupe so one parked prompt records once, not per poll.

const terminalChoice = require('./terminal-choice');

// An option label carrying one of these verbs means the menu is an APPROVAL the
// CLI is asking us to grant — exactly what a provider should have matched. A generic
// agent question ("Which file? 1. a 2. b") has no such verb, so it is NOT flagged:
// this keeps the alarm specific to "an approval we failed to recognize", not "the
// agent is asking the user something".
const APPROVAL_VERB_RE = /\b(allow|approve|always\s+allow|grant|accept(?:\s+edits)?|run the (?:tool|command)|yes,?\s+(?:proceed|and|run))\b/i;

function _tail(s, n) {
  const t = String(s || '');
  return t.length <= n ? t : t.slice(-n);
}

function evaluateDrift({ text, providerMatched, waitingForInput } = {}) {
  if (providerMatched) return null;
  if (!waitingForInput) return null;
  const screen = String(text || '');
  if (!screen.trim()) return null;

  const choice = terminalChoice.extractTerminalChoice(screen);
  if (!choice || !Array.isArray(choice.options) || !choice.options.length) return null;

  // Require an approval verb among the option labels (the specificity filter above).
  const labels = choice.options.map((o) => String((o && (o.label || o.value)) || '')).join(' • ');
  if (!APPROVAL_VERB_RE.test(labels)) return null;

  return {
    kind: choice.kind || 'unknown',
    inline: !!choice.inline,
    optionCount: Array.isArray(choice.options) ? choice.options.length : 0,
    selectedIndex: Number.isInteger(choice.selectedIndex) ? choice.selectedIndex : -1,
    fingerprint: choice.fingerprint || '',
    tail: _tail(screen, 500),
  };
}

// Returns the drift record when no provider recognizes `text` and evaluateDrift raises; else null.
// This is the entry point callers use at the moment they PUNT on a live menu — so the
// "no provider matched" decision and the drift evaluation cannot drift apart.
// Never throws: an evaluation (or detection) error is REPORTED — a comment-only catch here
// would hide the alarm's own failure, which is exactly the silence this module exists to break.
function driftIfUnrecognized({ text, detectProvider } = {}) {
  try {
    if (detectProvider && detectProvider(text)) return null;
    return evaluateDrift({ text, providerMatched: false, waitingForInput: true });
  } catch (err) {
    console.warn('[approval-drift] evaluation failed:', err && err.message ? err.message : err);
    return null;
  }
}

module.exports = { evaluateDrift, driftIfUnrecognized };
