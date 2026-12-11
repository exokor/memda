'use strict';

// The band the check measures a draft against, learned from the OWNER'S OWN sent rows.
//
// The defect this replaces: `bandFrom(exemplars)` reads the 3-5 rows SERVED for one
// request, so the band moves with the request, and `fact_budget.max_anchors` was a constant (6/8)
// that a long, anchor-heavy message blew through, while the corpus as a whole sits at a lower anchor
// density. The corpus is the norm; the served exemplars are not.
//
// Reads only: `memories` rows of the surface family (lib/exemplar-text.js `surfaceFamily` /
// `rowFamily`), cleaned with `cleanExemplarText`, PII rows and sub-20-word texts dropped, newest 500
// kept, and nothing at all below 50 rows -- a thin corpus must not invent a band, so the caller falls
// back to its exemplar band. The percentile math itself lives in lib/writing-metrics.js.

const { computeVoiceMetrics, bandFromPercentiles } = require('../lib/writing-metrics');
const {
  cleanExemplarText, containsPii, rowFamily, surfaceFamily,
} = require('../lib/exemplar-text');

// lib/exemplar-text.js's SURFACE_FAMILY_PREFERENCE, restated for the one entry that is not the
// identity: a signed document is written work, and its nearest owner corpus is email then Slack. The
// module keeps that map private (it exports `familyTier`, not the map), so the requirement is stated
// here rather than widening another module's public surface.
const DOCUMENT_FAMILIES = Object.freeze(['email', 'slack']);
// countAnchors is the check's own count, required (never re-implemented) so a draft and the corpus it
// is measured against can never disagree about what an anchor is. lib/writing-check.js requires only
// lib/writing-metrics, so this direction is acyclic.
const { countAnchors } = require('../lib/writing-check');

// The read is bounded at the 2,000 newest owner rows; the band itself is the newest 500 of them.
const SCAN_LIMIT = 2000;
const CORPUS_LIMIT = 500;
// Fewer than 50 owner rows is not a corpus -- the caller's exemplar band stands instead.
const MIN_CORPUS_ROWS = 50;
// The prose floor (lib/exemplar-text.js MIN_PROSE_WORDS): a fragment is not a sample of prose style.
const MIN_CORPUS_WORDS = 20;
// One hour per (family, register); a fresh send must not change a band mid-conversation.
const CACHE_TTL_MS = 60 * 60 * 1000;

const WORD_RE = /[\p{L}][\p{L}\p{N}\p{M}'’-]*/gu;
// NFKC is only meaningful for text that holds a non-ASCII character; mirrors
// packages/shared/owner-sinks.js#normaliseForMatch locally (this module may not require it). Case is
// preserved — `countAnchors` (lib/writing-check.js) looks for capitalised words.
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** NFKC-normalise only when the text holds a non-ASCII character (ASCII skips it entirely). */
function normaliseForMatch(text) {
  const s = text === null || text === undefined ? '' : String(text);
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
}

const cache = new Map(); // `${family}|${register}` -> { at, band }

/**
 * The owner's own band for this request, or null when there is not enough owner text to learn one.
 *
 * @param {object} db a brain handle (or null)
 * @param {{surface?:string, register?:string, nowMs?:number, noCache?:boolean}} [options]
 *   `nowMs` is the cache clock the tests drive; `noCache` bypasses the 1 h cache entirely.
 * @returns {object|null} see `bandFromPercentiles` (keys `warm_per_100w`, `colons_per_100w`,
 *   `words_per_sentence`, `anchors_per_100w`, `quotes_max`, `em_dashes_max`, `source`, `rows`)
 */
function ownerBand(db, options = {}) {
  const { surface, register, nowMs, noCache } = options;
  const family = surfaceFamily(surface);
  // A surface with no channel family has no owner corpus to read (a `chat`/doc request falls back).
  if (!family) return null;
  if (!db || typeof db.prepare !== 'function') return null;

  const key = `${family}|${String(register ?? '')}`;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!noCache) {
    const hit = cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.band;
  }
  const band = computeBand(db, family === 'document' ? DOCUMENT_FAMILIES : [family]);
  if (!noCache) cache.set(key, { at: now, band });
  return band;
}

/** The corpus read: owner rows of `families`, cleaned and gated, newest first, newest 500 kept. */
function computeBand(db, families) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT content, source, memory_type, metadata FROM memories
        WHERE memory_type IN ('message_sent','email_sent')
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(SCAN_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no owner corpus
    return null;
  }

  const metrics = [];
  for (const row of rows) {
    if (metrics.length >= CORPUS_LIMIT) break;
    if (!families.includes(rowFamily(row))) continue;
    // The corpus text is kept UNFOLDED here: NFKC is scoped to word tokens, and
    // the two readers fold internally — `computeVoiceMetrics` and `countAnchors` normalise their own
    // word arrays. Only this module's own word count folds, so the corpus side and the draft side fold
    // exactly the same thing.
    const text = cleanExemplarText(row.content);
    if (!text || containsPii(text)) continue;
    const words = normaliseForMatch(text).match(WORD_RE) || [];
    if (words.length < MIN_CORPUS_WORDS) continue;
    const measured = computeVoiceMetrics(text);
    metrics.push({
      ...measured,
      anchors_per_100w: Math.round(((100 * countAnchors(text)) / words.length) * 100) / 100,
    });
  }
  if (metrics.length < MIN_CORPUS_ROWS) return null;
  return bandFromPercentiles(metrics);
}

/** Test seam: the cache is process-wide (one read per family/register per hour), so tests reset it. */
function _resetOwnerBandCacheForTests() {
  cache.clear();
}

module.exports = {
  ownerBand,
  _resetOwnerBandCacheForTests,
  MIN_CORPUS_ROWS,
  CACHE_TTL_MS,
};
