'use strict';

// The EVIDENCE KEY of a question card.
//
// A dismissal's identity is the pair (ask id, evidenceKey). The key fingerprints exactly the fields
// that count as new evidence, so "the same question re-sent" hashes to the same value
// and is suppressed, while a changed question, ask line, option set or facts string hashes to a new one
// and is shown. The covered fields are named HERE so a change outside them (a reminder, a re-render, a
// reboot, a machine re-registration) is deliberately NOT evidence.
//
// PURE: no I/O, no clock, no state. It runs identically in the owning store and in the hub's derived
// rows, so a local item and a derived item for the same row carry the same key.
//
// The normalizer is the ONE the store dedupes on: `owner-questions.js#questionNormalized` re-exports
// THIS function. It lives here over the `owner-words-match` leaf (requires only `node:crypto`), so the
// store and the key cannot drift AND this module needs no edge back into owner-questions.js — which
// requires it, so a top-level require back would be the load-order cycle `dependency-lint` refuses.

const crypto = require('node:crypto');
const { normalizeQuoteText } = require('./owner-words-match');

const EVIDENCE_KEY_VERSION = 'q1';

/** the dedupe key: lower-cased, whitespace collapsed (the grants normalization, then lower-cased). */
function questionNormalized(value) {
  return normalizeQuoteText(value).toLowerCase();
}

function normalize(value) {
  return questionNormalized(value === undefined || value === null ? '' : value);
}

/**
 * `'q1:' + first 16 hex of sha256(lines joined by '\n')` over
 *   questionNormalized(question), questionNormalized(ask||''),
 *   JSON.stringify((options||[]).map(questionNormalized)),
 *   questionNormalized(facts||''),
 * salt
 *
 * @param {{question?: string, ask?: string, options?: string[]|null, facts?: string, deadlineMs?: number|null}} q
 * @param {string} [salt]
 * @returns {string}
 */
function questionEvidenceKey(q = {}, salt = '') {
  const source = q && typeof q === 'object' ? q : {};
  const options = Array.isArray(source.options) ? source.options : [];
  const lines = [
    normalize(source.question),
    normalize(source.ask || ''),
    JSON.stringify(options.map((option) => normalize(option))),
    normalize(source.facts || ''),
    salt === undefined || salt === null ? '' : String(salt),
  ];
  const hash = crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
  return `${EVIDENCE_KEY_VERSION}:${hash.slice(0, 16)}`;
}

module.exports = { questionEvidenceKey, questionNormalized, EVIDENCE_KEY_VERSION };
