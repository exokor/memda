'use strict';

// A grant card's TITLE — a plain-words approval
// question, never the word "grant". It names the action and its target from the grant's own `action` +
// `target` (the fields lib/program/events-render.js#grantTargetSummary reads) and the session it came
// from. The full target stays in `detail`, so a long ref/package never forces the title over `titleMax`:
// the title is assembled to fit, never cut.
//
// SPLIT OUT OF lib/owner-asks.js (a follow-up). That module sits at the 1500-line
// file-size cap, so these two pure builders moved into this LEAF: it REQUIRES NOTHING from
// lib/owner-asks.js — no cycle, no load-order edge — and `titleMax` and the one bounded-field writer are
// passed in, so the caller keeps the single implementation (lib/owner-asks.js#_bounded) and this
// module stays dependency-free.
//
// PURE. No clock, no store, no session read.

// The grant action vocabulary (lib/program/events-render.js GRANT_ACTION_LABEL, mirrored here so this
// module stays a leaf: it never requires the program store).
const GRANT_ACTION_LABEL = Object.freeze({
  git_push: 'push', npm_publish: 'publish', restart_primary: 'restart',
});

/** A field's text or '' — never the string "undefined". Mirrors lib/owner-asks.js#_text. */
function _text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * The caller's bounded single-line writer (lib/owner-asks.js#_bounded), or a byte-identical fallback so
 * this module is usable — and testable — on its own. The ellipsis is spent INSIDE `max`, and a
 * value that already fits is returned untouched.
 */
function _boundedFallback(value, max) {
  const clean = _text(value).replace(/\s+/g, ' ').trim();
  const limit = Math.max(0, Math.floor(Number(max)) || 0);
  if (clean.length <= limit) return clean;
  return limit > 0 ? `${clean.slice(0, limit - 1)}…` : '';
}

/**
 * The action phrase for a grant — "push to origin/main", "publish pkg@1.2.3", "restart memda on box".
 * An unknown action answers '' so the caller can fall back to the bare action verb. PURE.
 * @param {string} action
 * @param {object|null} target
 * @returns {string}
 */
function grantActionPhrase(action, target) {
  const t = target && typeof target === 'object' ? target : {};
  switch (action) {
    case 'git_push': {
      const ref = _text(t.ref).replace(/^refs\/heads\//, '');
      // The remote is named by its own bare name when the target carries one (a standing grant), else
      // by the last path segment of its URL ("…/owner/repo.git" -> "repo"). Only the ref may remain.
      const remoteUrl = _text(t.remote_url).replace(/\/+$/, '').replace(/\.git$/, '');
      const remote = _text(t.remote) || (remoteUrl ? remoteUrl.split(/[/:]/).pop() : '');
      const where = [remote, ref].filter(Boolean).join('/');
      return where ? `push to ${where}` : 'push';
    }
    case 'npm_publish': {
      const pkg = _text(t.package);
      const version = _text(t.version);
      return pkg ? `publish ${pkg}${version ? `@${version}` : ''}` : 'publish';
    }
    case 'restart_primary': {
      const service = _text(t.service);
      const machine = _text(t.machine);
      return service ? `restart ${service}${machine ? ` on ${machine}` : ''}` : 'restart';
    }
    case 'other':
      return _text(t.description) || 'the request';
    default:
      return '';
  }
}

/**
 * The plain-words approval title for a grant — "Approve <action phrase> from <session>?".
 * Assembled to fit `titleMax` without a cut: the full target phrase is used when it fits, otherwise the
 * bare action verb is used and the target rides `detail` alone. PURE.
 *
 * @param {string} action
 * @param {object|null} target
 * @param {string} sessionLabel
 * @param {{titleMax?:number, actionLabels?:object, bounded?:Function}} [deps] the caller's own ceiling
 *   and bounded writer (lib/owner-asks.js injects `TITLE_MAX` and `_bounded`), so it stays single-sourced
 * @returns {string}
 */
function grantApprovalTitle(action, target, sessionLabel, deps = {}) {
  const opts = deps && typeof deps === 'object' ? deps : {};
  const titleMax = Number.isFinite(Number(opts.titleMax)) && Number(opts.titleMax) > 0 ? Number(opts.titleMax) : 160;
  const actionLabels = opts.actionLabels && typeof opts.actionLabels === 'object' ? opts.actionLabels : GRANT_ACTION_LABEL;
  const bounded = typeof opts.bounded === 'function' ? opts.bounded : _boundedFallback;
  const label = sessionLabel || 'the session';
  const actionLabel = actionLabels[action] || action || 'grant';
  const phrase = grantActionPhrase(action, target);
  const full = phrase ? `Approve ${phrase} from ${label}?` : '';
  if (full && full.length <= titleMax) return full;
  const bare = `Approve ${actionLabel} from ${label}?`;
  return bare.length <= titleMax ? bare : bounded(bare, titleMax);
}

module.exports = { GRANT_ACTION_LABEL, grantActionPhrase, grantApprovalTitle };
