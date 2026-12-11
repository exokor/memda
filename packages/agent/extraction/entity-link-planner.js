'use strict';

/**
 * Read-only entity resolution + link planning (brain-owner).
 *
 * createEntityResolver answers "what would brain.findEntityFuzzy(name) return?" from ONE
 * snapshot of the entities table instead of four table scans per lookup, and planEntityLinks
 * mirrors findOrCreateEntity's decision tree without a single write. The backfill job child
 * runs both on its read-only connection and ships only decisions to the brain owner
 * (loops/brain-custom-writes.js commitEntityLinks), so the one writer never scans entities.
 * A normal module on top of extraction/entity-normalizer.js (which does not require it, so no cycle);
 * separate from the normalizer so that file stays under its size ceiling.
 */

const brain = require('../brain');
const { COMMON_WORDS, normalizeName, detectEntityType, scoreEntitySignals } = require('./entity-normalizer');

const MAX_DISTANCE = 2; // findEntityFuzzy's default maxDistance

// SQLite LOWER() folds ASCII only; JS toLowerCase() folds Unicode. The SQL side of
// findEntityFuzzy lowers the COLUMN with LOWER(), the parameter with JS, so mirror both.
// Edit-distance prefilter: a 32-bit set of (char code mod 32). Every character of `a` whose
// class is absent from `b` cannot align with any character of `b`, so it costs at least one
// edit; hence editDistance(a, b) >= max(|classes(a) - classes(b)|, |classes(b) - classes(a)|).
// A candidate whose bound exceeds MAX_DISTANCE can never be selected, so skipping it before
// the O(n*m) DP changes no result.
function charMask(s) {
  let m = 0;
  for (let i = 0; i < s.length; i += 1) m |= 1 << (s.charCodeAt(i) & 31);
  return m;
}
function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

// `LOWER(canonical_name) LIKE '%x%'`: with no wildcard in x it is plain substring containment
// (ASCII case folding already applied to both sides). `%` and `_` in x are LIKE wildcards in
// the real query, so a name containing either is matched as `'%' || x || '%'` (`%` -> any run
// of code points, `_` -> exactly one code point, everything else literal) rather than falling
// back to the real findEntityFuzzy, which would not see entities remembered during planning.
// x comes from text extracted out of ingested messages, so it is attacker-influenced: this is an
// iterative two-pointer glob with ONE backtrack point (the last `%`), never a RegExp built from
// input, so a pattern like '%a%a%a%a!' cannot trigger exponential or high-degree polynomial
// backtracking (worst case O(pattern * haystack), no regex engine involved).
function likeMatcher(lower) {
  if (!/[%_]/.test(lower)) return (hay) => hay.includes(lower);
  const pat = ['%']; // leading % : unanchored start
  for (const ch of lower) {
    if (ch === '%' && pat[pat.length - 1] === '%') continue; // collapse consecutive %
    pat.push(ch);
  }
  if (pat[pat.length - 1] !== '%') pat.push('%'); // trailing % : unanchored end
  return (hay) => {
    const s = [...hay];
    let p = 0;
    let i = 0;
    let star = -1; // index in pat of the last `%`
    let mark = 0; // haystack index the last `%` has consumed up to
    while (i < s.length) {
      if (p < pat.length && pat[p] === '%') {
        star = p;
        mark = i;
        p += 1;
      } else if (p < pat.length && (pat[p] === '_' || pat[p] === s[i])) {
        p += 1;
        i += 1;
      } else if (star >= 0) {
        p = star + 1;
        mark += 1;
        i = mark;
      } else {
        return false;
      }
    }
    while (p < pat.length && pat[p] === '%') p += 1;
    return p === pat.length;
  };
}

/**
 * @param {{db: object, listPeople: Function}} deps - db is the CALLER's connection (read-only in the job child).
 * @returns {{find, findExact, person, remember}}
 */
function createEntityResolver({ db, listPeople }) {
  const list = []; // { row, ascii, cn } in rowid order; pending rows are appended after the snapshot
  const exact = new Map(); // ascii-lowered canonical_name -> first entry (no trim, like the SQL)
  const alias = new Map(); // lower(trim(alias)) -> first entry
  const byLength = new Map(); // trimmed JS-lowered canonical_name length -> entries in rowid order
  // Substring pass: all ascii-lowered names joined by NUL so ONE indexOf replaces a 60k-entry loop.
  // A NUL-free needle cannot match across a separator; `starts[i]` is entry i's offset.
  let haystack = '';
  const starts = [];
  let nulInNames = false;

  function add(row) {
    const name = row.canonical_name;
    const entry = { row, idx: list.length, ascii: typeof name === 'string' ? asciiLower(name) : null, cn: (name || '').toLowerCase().trim() };
    entry.mask = charMask(entry.cn);
    entry.aliasKeys = [];
    list.push(entry);
    starts.push(haystack.length + (list.length > 1 ? 1 : 0));
    haystack += (list.length > 1 ? '\0' : '') + (entry.ascii || '');
    if (entry.ascii !== null && entry.ascii.includes('\0')) nulInNames = true;
    if (entry.ascii !== null && !exact.has(entry.ascii)) exact.set(entry.ascii, entry);
    if (row.aliases !== null && row.aliases !== undefined) {
      try {
        const aliases = JSON.parse(row.aliases);
        if (Array.isArray(aliases)) {
          for (const a of aliases) {
            if (typeof a !== 'string') break; // the real `.some()` throws here, abandoning the row
            const key = a.toLowerCase().trim();
            if (!alias.has(key)) { alias.set(key, entry); entry.aliasKeys.push(key); }
          }
        }
      } catch { /* expected: legacy entity rows whose aliases column is not JSON cannot match by alias, same as findEntityFuzzy */ }
    }
    const bucket = byLength.get(entry.cn.length);
    if (bucket) bucket.push(entry); else byLength.set(entry.cn.length, [entry]);
  }

  let lastRowid = 0;
  for (const row of db.prepare('SELECT rowid AS _rowid, * FROM entities ORDER BY rowid').all()) {
    lastRowid = row._rowid;
    delete row._rowid;
    add(row);
  }
  let committedCount = list.length;

  const peopleByName = new Map();
  try {
    for (const p of listPeople({})) {
      const key = p.name && p.name.toLowerCase();
      if (key && !peopleByName.has(key)) peopleByName.set(key, p);
    }
  } catch { /* expected: findOrCreateEntity swallows a people-table failure and falls through to type detection */ }

  const findExact = (name) => {
    if (!name) return null;
    return exact.get(name.toLowerCase().trim())?.row || null;
  };

  function substringMatch(lower) {
    if (!nulInNames && !/[%_\0]/.test(lower)) {
      const pos = haystack.indexOf(lower);
      if (pos < 0) return null;
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
      }
      return list[lo];
    }
    const like = likeMatcher(lower);
    return list.find((e) => e.ascii !== null && like(e.ascii)) || null;
  }

  function find(name) {
    if (!name) return null;
    const lower = name.toLowerCase().trim();
    const hit = exact.get(lower) || alias.get(lower);
    if (hit) return hit.row;
    const sub = substringMatch(lower);
    if (sub) return sub.row;
    if (lower.length < 3) return null;
    const queryMask = charMask(lower);
    let best = null;
    let bestDist = MAX_DISTANCE + 1;
    for (let len = lower.length - MAX_DISTANCE; len <= lower.length + MAX_DISTANCE; len += 1) {
      for (const e of byLength.get(len) || []) {
        if (popcount(queryMask & ~e.mask) > MAX_DISTANCE || popcount(e.mask & ~queryMask) > MAX_DISTANCE) continue;
        const dist = brain._editDistance(lower, e.cn);
        if (dist > 0 && dist <= MAX_DISTANCE && (dist < bestDist || (dist === bestDist && e.idx < best.idx))) {
          best = e;
          bestDist = dist;
        }
      }
    }
    return best ? best.row : null;
  }

  // mark()/rewind(): planEntityLinks remembers its pending (`create:N`) rows so later mentions in the
  // same batch reuse them; rewind drops everything remembered since mark() so a CACHED resolver
  // (getEntityResolver) never carries one call's pending rows into the next. Remembered rows are only
  // ever appended, so rewinding is a pop of the tail plus a haystack truncation.
  function mark() {
    return { size: list.length, haystackLength: haystack.length, nulInNames };
  }
  function rewind(token) {
    while (list.length > token.size) {
      const entry = list.pop();
      starts.pop();
      if (entry.ascii !== null && exact.get(entry.ascii) === entry) exact.delete(entry.ascii);
      for (const key of entry.aliasKeys) if (alias.get(key) === entry) alias.delete(key);
      const bucket = byLength.get(entry.cn.length);
      bucket.pop();
      if (!bucket.length) byLength.delete(entry.cn.length);
    }
    haystack = haystack.slice(0, token.haystackLength);
    nulInNames = token.nulInNames;
  }

  return {
    find,
    findExact,
    person: (name) => peopleByName.get(name.toLowerCase()) || null,
    remember: add,
    mark,
    rewind,
    // Cache support (getEntityResolver): rows are committed rows, in rowid order.
    _committed: () => ({ lastRowid, count: committedCount }),
    _append: (row) => { lastRowid = row._rowid; const { _rowid, ...rest } = row; add(rest); committedCount += 1; },
  };
}

const RESOLVER_MAX_AGE_MS = 10 * 60 * 1000;
const resolverCache = new WeakMap(); // db -> { resolver, builtAt, count }

/**
 * ONE resolver per db connection, reused across calls. A reuse appends entities inserted since the
 * last call (rowid > lastRowid) instead of re-reading the table, and rebuilds from scratch when the
 * cache is older than 10 minutes or the table's row count no longer equals what the cache holds
 * (deletes/merges). Planning never leaves pending rows behind (planEntityLinks rewinds), so what the
 * cache holds is always committed rows. In-place updates (aliases, renames) are picked up by the next
 * rebuild; commitEntityLinks verifies every planned entityId still exists.
 */
function getEntityResolver({ db, listPeople }, now = Date.now()) {
  const cached = resolverCache.get(db);
  if (cached && now - cached.builtAt <= RESOLVER_MAX_AGE_MS) {
    const { resolver } = cached;
    const fresh = db.prepare('SELECT rowid AS _rowid, * FROM entities WHERE rowid > ? ORDER BY rowid').all(resolver._committed().lastRowid);
    const total = db.prepare('SELECT COUNT(*) AS n FROM entities').get().n;
    if (total === resolver._committed().count + fresh.length) {
      for (const row of fresh) resolver._append(row);
      return resolver;
    }
  }
  const resolver = createEntityResolver({ db, listPeople });
  resolverCache.set(db, { resolver, builtAt: now });
  return resolver;
}

function planSide(text, ownerName, surroundingText, resolver, state) {
  if (!text || text.length < 2) return null;
  const normalized = normalizeName(text);
  if (!normalized || normalized.length < 2) return null;
  if (COMMON_WORDS.has(normalized.toLowerCase())) return null;
  const ref = (row) => (state.pending.has(row) ? { pendingKey: row.id } : { entityId: row.id });
  const create = (entity) => {
    const pendingKey = `create:${++state.seq}`;
    const row = { id: pendingKey, ...entity };
    state.pending.add(row);
    resolver.remember(row);
    return { create: entity, pendingKey };
  };

  if (ownerName && normalized.toLowerCase() === ownerName.toLowerCase()) {
    const owner = resolver.findExact(ownerName);
    if (owner) return ref(owner);
    return create({
      canonical_name: ownerName,
      entity_type: 'person',
      aliases: JSON.stringify([]),
      properties: JSON.stringify({ is_owner: true, confidence: 1.0, confidence_source: 'onboarding' }),
    });
  }

  const existing = resolver.find(normalized);
  if (existing) return ref(existing);

  const match = resolver.person(normalized);
  if (match) {
    return create({
      canonical_name: match.name,
      entity_type: 'person',
      aliases: match.aliases || '[]',
      properties: JSON.stringify({ person_id: match.id, confidence: 1.0, confidence_source: 'onboarding' }),
    });
  }

  let entityType = detectEntityType(normalized);
  let signalResult = null;
  if (!entityType && surroundingText) {
    signalResult = scoreEntitySignals(normalized, surroundingText);
    if (signalResult) entityType = signalResult.entity_type;
  }
  if (!entityType) return null;

  const props = signalResult
    ? {
      confidence: signalResult.confidence,
      confidence_source: 'detected',
      signal_categories: signalResult.signal_categories,
      person_score: signalResult.person_score,
      project_score: signalResult.project_score,
      tool_score: signalResult.tool_score,
    }
    : { confidence: 0.7, confidence_source: 'detected' };
  return create({
    canonical_name: normalized,
    entity_type: entityType,
    aliases: JSON.stringify([]),
    properties: JSON.stringify(props),
  });
}

/**
 * Decide, without writing, what linkKnowledgeToEntities would do for each knowledge row.
 * Each side is null | { entityId } | { create, pendingKey } (first mention of a new entity)
 * | { pendingKey } (a later mention of an entity already planned for creation in this batch).
 * @returns {Array<{id: string, subject: object|null, object: object|null}>}
 */
function planEntityLinks(batch, ownerName, { resolver } = {}) {
  if (!resolver) throw new TypeError('planEntityLinks requires { resolver }');
  const state = { seq: 0, pending: new Set() };
  const plans = [];
  const token = typeof resolver.mark === 'function' ? resolver.mark() : null;
  try {
    for (const entry of batch || []) {
      if (!entry || !entry.id) continue;
      try {
        const subject = planSide(entry.subject, ownerName, undefined, resolver, state);
        const object = planSide(entry.object, ownerName, undefined, resolver, state);
        plans.push({ id: entry.id, subject, object });
      } catch { /* expected: one row's bad subject/object shape must not abort the batch — same best-effort contract as the owner-side loop it replaces */ }
    }
  } finally {
    if (token) resolver.rewind(token); // pending rows live only for this call (see getEntityResolver)
  }
  return plans;
}

module.exports = { createEntityResolver, getEntityResolver, planEntityLinks, likeMatcher };
