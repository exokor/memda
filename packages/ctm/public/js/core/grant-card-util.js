//@provides: grantActionSummary, grantGroupKey, groupGrants, grantExpiryText
// The grant card's pure summary/expiry/group helpers: the one-line target summary, the group key
// and partition, and the meta line ("expires in 3 h · Dec 4, 7:10 AM PT"). Split out of
// public/js/core/grant-card.js so the card module stays inside the 1500-line cap. Move-only: no
// behaviour change.
//
// WHY: public/js/core/grant-card.js crossed the 1500-line ratchet (tools/file-size-lint.js) after main's
// dismiss-warnings lane (+17/-10) and this branch's all-decided group collapse met. tools/split-file.js
// refuses public classic scripts ("kind-not-implemented"), so this is a manual, behaviour-neutral
// extraction of a self-contained pure block.
//
// Dual mode, exactly like public/js/core/grant-failure-text.js and js/core/grant-card-hub-asks.js: the
// top-level declarations become browser globals (public/index.html and public/m/index.html load this
// file just before grant-card.js, and public/m/sw.js precaches it) and `module.exports` serves the Node
// tests plus grant-card.js's own `_gu` require. `_guText` is this module's OWN private copy of `_text`:
// classic scripts share one top-level scope, and grant-card.js keeps its own `_text` (the `_oa`-prefix
// rule in js/core/owner-asks-external.js — a moved helper takes its own copy rather than reaching back
// into the module it left). No DOM and no module-private state: every helper is pure.

function _guText(value) {
  return value === null || value === undefined ? '' : String(value);
}

// Every expiry is rendered in Pacific time (the same zone
// public/js/global-banner-details.js pins). The phone shell (public/m/index.html) does NOT load that
// banner module, so the card's own line cannot depend on it — this is the card-local copy of the rule.
// Intl handles PST/PDT; the label is always "PT". '' for a non-finite input, so the caller keeps the
// raw stamp rather than hiding it.
const PACIFIC_TZ = 'America/Los_Angeles';

function _pacificExpiryTime(ms) {
  if (!Number.isFinite(ms)) return '';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC_TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(new Date(ms));
  } catch (error) {
    // HANDLE: an engine without Intl/formatToParts renders the relative line alone rather than throwing.
    return '';
  }
  const pick = (type) => {
    const part = parts.find((candidate) => candidate.type === type);
    return part ? part.value : '';
  };
  const month = pick('month');
  const day = pick('day');
  const hour = pick('hour');
  const minute = pick('minute');
  const dayPeriod = pick('dayPeriod');
  if (!month || !day || !hour || !minute || !dayPeriod) return '';
  return `${month} ${day}, ${hour}:${minute} ${dayPeriod} PT`;
}

/** The one-line target summary the owner reads beside the action. Pure. */
function grantActionSummary(action, target) {
  const kind = _guText(action);
  const t = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
  if (kind === 'git_push') {
    return `${_guText(t.remote_url)} ${_guText(t.sha).slice(0, 12)} → ${_guText(t.ref)}`.trim();
  }
  if (kind === 'npm_publish') return `${_guText(t.package)}@${_guText(t.version)}`;
  if (kind === 'restart_primary') return `${_guText(t.service)} on ${_guText(t.machine)}`.trim();
  if (kind === 'other') return _guText(t.description);
  return _guText(t.description) || kind;
}

// The shared SCOPE half of the group key — the one field that must never be
// approved across a bulk click. A group card shows it ONCE, in the head.
function _grantScopeText(action, target) {
  const kind = _guText(action);
  const t = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
  if (kind === 'git_push') return _guText(t.remote_url);
  if (kind === 'npm_publish') return _guText(t.package);
  if (kind === 'restart_primary') return _guText(t.machine);
  return '';
}

// What a group's ITEM row says, i.e. the target text AFTER the shared scope the head
// already shows. For git_push that is `sha12 → ref` (the remote is in the head); anything else falls
// back to the full one-line summary, so an unknown action never renders an empty row.
function _grantItemSummary(action, target) {
  const kind = _guText(action);
  const t = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
  if (kind === 'git_push') return `${_guText(t.sha).slice(0, 12)} → ${_guText(t.ref)}`.trim();
  return grantActionSummary(kind, t);
}

// The card's meta line — the relative window PLUS the absolute Pacific instant, e.g.
// "expires in 3 h · Dec 4, 7:10 AM PT". Pure; `nowMs` is injectable so a test never reads the wall
// clock. `options.verb` names the leading phrase ('expires' by default, 'first window ends' for a
// renewable row). Text is '' when the stamp is missing or unparseable — the single card then keeps the
// raw string (do not hide data); a group card drops the line, as before.
function grantExpiryText(expiresAt, nowMs, options) {
  const raw = _guText(expiresAt).trim();
  if (!raw) return { text: '', title: '' };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return { text: '', title: '' };
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const delta = ms - now;
  if (delta <= 0) return { text: 'expired', title: raw };
  const verb = _guText(options && options.verb).trim() || 'expires';
  const minutes = Math.round(delta / 60000);
  const relative = minutes < 60 ? `in ${minutes} min` : `in ${Math.round(delta / 3600000)} h`;
  const absolute = _pacificExpiryTime(ms);
  return { text: absolute ? `${verb} ${relative} · ${absolute}` : `${verb} ${relative}`, title: raw };
}

// The group key. Two pending grants share a bulk button only when action, owner
// (grantee session or lane), the owner's exact quote and the per-action scope all match — one owner
// "go" labels a whole batch with one quote, and different remotes/lanes must never be
// approved together. `\u0001` cannot appear in any of the four fields' normal values.
const GRANT_GROUP_KEY_SEP = '\u0001';

function grantGroupKey(grant) {
  const g = grant && typeof grant === 'object' ? grant : {};
  const action = _guText(g.action);
  const who = _guText(g.grantee_session_id == null ? g.granteeSessionId : g.grantee_session_id)
    || _guText(g.lane_slug == null ? g.laneSlug : g.lane_slug);
  const target = g.target && typeof g.target === 'object' && !Array.isArray(g.target) ? g.target : {};
  return [action, who, _guText(g.quote), _grantScopeText(action, target)].join(GRANT_GROUP_KEY_SEP);
}

/**
 * Partition grants by `grantGroupKey`, preserving server order — groups in the order of
 * their first member, items inside a group in their own order. Never mutates the input.
 * @returns {Array<{key: string, grants: Array<object>}>}
 */
function groupGrants(grants) {
  const list = Array.isArray(grants) ? grants : [];
  const byKey = new Map();
  const order = [];
  for (const grant of list) {
    const key = grantGroupKey(grant);
    if (!byKey.has(key)) { byKey.set(key, []); order.push(key); }
    byKey.get(key).push(grant);
  }
  return order.map((key) => ({ key, grants: byKey.get(key) }));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    grantActionSummary, grantExpiryText, grantGroupKey, groupGrants,
    // grant-card.js's `_gu` resolver reaches these two too (the group card composes them), so they
    // travel with the block rather than staying in grant-card.js.
    _grantScopeText, _grantItemSummary,
  };
}
