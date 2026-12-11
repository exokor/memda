//@provides: derivedMergedFromSessions, newOwnerAskIds, ownerAskNotifyText
// NO @needs line: every name here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
// Two non-render blocks split out of public/js/core/owner-asks-inbox.js: the DERIVED-GRANT
// FALLBACK (the pending grants `state.sessions` implies) with the
// private helpers only it uses, and the NOTICE HALF (`newOwnerAskIds` and the sentence the waiting
// notification carries). The file name is `owner-asks-external.js`; its
// content is the pair of blocks that made the cut — the external-ask seam had to stay in the
// inbox, see the note at the bottom.
//
// WHY the split: the inbox went over the 1500-line ratchet (tools/file-size-lint.js) once
// the fallback and the notice half
// had both landed, and public/index.html is line-frozen. Neither block is on the render path: the
// fallback only runs before a hub ships `/api/owner-asks` (a 404), and the notice half only turns a new
// `machine/id` into a toast. index.html and public/m/index.html load this file immediately BEFORE the
// inbox module.
//
// Dual browser/node, the same conventions as the file it came from: plain globals in the browser — the
// inbox resolves each name global-first, exactly like its old `_dep` — plus `module.exports` for the
// tests. No DOM and no timers at module scope.
//
// The helpers below are this module's OWN copies under an `_oa` prefix, never the inbox's names: classic
// scripts share one top-level scope (a second `const _askKey` would throw) and node has no cross-module
// lexical scope at all.

// The same resolve-a-global-first pattern as pending-grant-pill.js's `_pgpDep`: in the browser
// grant-card.js/pending-grant-pill.js have already run and their declarations are globals; in node the
// require graph has them. A missing dep degrades rather than throws — the pill must never take the
// page's tick down.
function _oaDep(name) {
  if (typeof globalThis !== 'undefined' && typeof globalThis[name] === 'function') return globalThis[name];
  if (typeof require !== 'function') return null;
  const providers = [require('./pending-grant-pill.js'), require('./grant-card.js')];
  for (const mod of providers) {
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  return null;
}

function _oaText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** An ask's `createdAt` as a comparable number; an unreadable one sorts last, never "oldest". */
function _oaAskTime(ask) {
  const raw = ask && typeof ask === 'object' ? ask.createdAt : null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const parsed = Date.parse(_oaText(raw));
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** The machine a session object runs on — `meta.machine`, the field the rows badge ('' for local). */
function _oaMachineOfSession(session) {
  if (!session || typeof session !== 'object') return '';
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : session;
  return _oaText(meta.machine != null ? meta.machine : session.machine).trim();
}

/** `sessionsMap` as `{id, session}` pairs: a Map, an `[id, session]` array, or a plain object. */
function _oaEntries(sessionsMap) {
  const out = [];
  if (!sessionsMap) return out;
  if (typeof sessionsMap.entries === 'function' && typeof sessionsMap.get === 'function') {
    for (const [key, session] of sessionsMap.entries()) out.push({ id: _oaText(key).trim(), session: session });
    return out;
  }
  if (Array.isArray(sessionsMap)) {
    for (const item of sessionsMap) {
      if (Array.isArray(item)) out.push({ id: _oaText(item[0]).trim(), session: item[1] });
      else if (item && typeof item === 'object') out.push({ id: _oaText(item.id).trim(), session: item });
    }
    return out;
  }
  if (typeof sessionsMap === 'object') {
    for (const key of Object.keys(sessionsMap)) out.push({ id: _oaText(key).trim(), session: sessionsMap[key] });
  }
  return out;
}

/** Every ask in a merged payload, whatever shape the caller stored it in. `[]` when unreadable. */
function _oaAskList(merged) {
  if (!merged || typeof merged !== 'object') return [];
  const asks = Array.isArray(merged.asks) ? merged.asks : [];
  return asks.filter((ask) => ask && typeof ask === 'object');
}

/** The dedupe key: `machine/id`. '' for an ask that names neither. */
function _oaAskKey(ask) {
  const machine = _oaText(ask && ask.machine).trim();
  const id = _oaText(ask && ask.id).trim();
  return machine && id ? machine + '/' + id : '';
}

/** The row's own pending grants, the two shapes grant-card.js reads. Local fallback only. */
function _oaLocalGrantsOf(session) {
  if (!session || typeof session !== 'object') return [];
  if (Array.isArray(session.pendingGrants)) return session.pendingGrants;
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  return meta && Array.isArray(meta.pendingGrants) ? meta.pendingGrants : [];
}

/**
 * The pre-existing pill, kept as the fallback while a machine has not shipped `/api/owner-asks`: the
 * pending grants of `sessionsMap`, in the merged payload's shape and with EXACTLY the counts
 * `pendingGrantTotals` reports (the row's own `pendingGrantCount` wins over the capped list).
 */
function derivedMergedFromSessions(sessionsMap, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const grantsOf = _oaDep('rowPendingGrantsOf') || _oaLocalGrantsOf;
  const countOf = _oaDep('rowPendingGrantCountOf') || ((session) => _oaLocalGrantsOf(session).length);
  const summaryOf = _oaDep('grantActionSummary');
  const asks = [];
  for (const entry of _oaEntries(sessionsMap)) {
    const listed = grantsOf(entry.session);
    const count = Math.max(0, Math.floor(Number(countOf(entry.session)) || 0));
    const meta = entry.session && entry.session.meta && typeof entry.session.meta === 'object' ? entry.session.meta : {};
    const machine = _oaMachineOfSession(entry.session);
    for (let index = 0; index < count; index += 1) {
      const grant = listed[index] && typeof listed[index] === 'object' ? listed[index] : {};
      const action = _oaText(grant.action).trim();
      asks.push({
        id: 'grant:' + (_oaText(grant.id).trim() || entry.id + '#' + index),
        kind: 'grant',
        machine: machine,
        machineName: _oaText(meta.machineName).trim(),
        sessionId: entry.id,
        sessionLabel: _oaText(meta.label).trim(),
        title: action ? (summaryOf ? _oaText(summaryOf(action, grant.target)) : action) : 'Pending grant',
        detail: '',
        createdAt: _oaAskTime({ createdAt: grant.created_at }),
        expiresAt: null,
        actions: ['open'],
        ref: { grantId: _oaText(grant.id).trim() },
        derived: true,
      });
    }
  }
  const at = typeof options.now === 'function' ? Number(options.now()) : Date.now();
  return { at: at, machines: [], asks: asks, derived: true };
}

/**
 * The `${machine}/${id}` keys in `merged` this browser has not seen before. `prevIds` may be
 * a Set, an array or a plain object keyed by the same strings.
 */
function newOwnerAskIds(prevIds, merged) {
  const prev = prevIds instanceof Set ? prevIds
    : Array.isArray(prevIds) ? new Set(prevIds)
      : prevIds && typeof prevIds === 'object' ? new Set(Object.keys(prevIds))
        : new Set();
  const out = [];
  for (const ask of _oaAskList(merged)) {
    const key = _oaAskKey(ask);
    if (!key || prev.has(key) || out.includes(key)) continue;
    out.push(key);
  }
  return out;
}

/** The sentence the waiting notification for `ask` carries. Pure. */
function ownerAskNotifyText(ask) {
  const title = _oaText(ask && ask.title).trim();
  const name = _oaText(ask && ask.machineName).trim();
  return 'Needs you: ' + (title || _oaText(ask && ask.kind) || 'an owner ask') + (name ? ' (' + name + ')' : '');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { derivedMergedFromSessions, newOwnerAskIds, ownerAskNotifyText };
}

// WHY NOT THE SEAM: `_ownerAskExternal`, `registerExternalAsks`
// and `mergeOwnerAskExternal` have to stay top-level in the inbox. public/js/app/phone-access.js calls
// `window.CtmOwnerAsks.registerExternalAsks(...)` from its own 15 s plan poll, and the realms that prove
// it — tests/phone-access-inbox.test.js' vm context (it runs phone-access.js and the inbox source, and
// nothing else) and the browser's own load order — reach that function through the INBOX's top-level
// scope. Moving it here made `CtmOwnerAsks.registerExternalAsks` undefined in that realm (4 pass /
// 5 fail). What is here instead is the part of the inbox that no such realm needs, and each name is
// re-exported from the inbox unchanged.
