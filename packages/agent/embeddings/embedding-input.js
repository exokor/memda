'use strict';

// The ONE place that builds the string sent to an
// embedding provider, plus the content address (model_key, sha256(NFC(text))) that
// the vector store keys vectors by. Pure: no DB, no provider, no require of ./embeddings.
//
// The composition below is frozen to what the producers already sent before this
// file existed, because a different string is a different vector:
//   memory                    (content || '').substring(0, 512)
//   knowledge                 `${subject} ${predicate} ${object}`.substring(0, 512)
//   prompt|session_analysis   String(text || '').slice(0, 2000)
// The one intended alignment is knowledge-search.js, which used the UNCUT, TRIMMED
// knowledge string; the 512 cut is the only behaviour change — see
// tests/embedding-input.test.js, which asserts it explicitly.
//
// Selection predicates (which rows are worth embedding — content length > 10, not a
// projection row, not archived) deliberately stay at the call sites. This module only
// builds text, and answers null when the text it built is blank, so a producer can
// skip the row without inventing its own emptiness test.

const crypto = require('crypto');

const MEMORY_INPUT_CHARS = 512;     // == loops/backfill.js embedBatch: (m.content || '').substring(0, 512)
const KNOWLEDGE_INPUT_CHARS = 512;  // == loops/backfill-knowledge.js: `${s} ${p} ${o}`.substring(0, 512)
const DOCUMENT_INPUT_CHARS = 2000;  // == api-memda.js _upsertEmbeddingForEntity: String(text || '').slice(0, 2000)

// The entity types whose input is a caller-composed document (title + body), not a row's
// own columns. http/context-api.js composes `${title}\n${content}` and passes it as `row.text`.
const DOCUMENT_ENTITY_TYPES = new Set(['prompt', 'session_analysis']);

/**
 * The exact string an embedding provider is sent for one row, or null when there is
 * nothing worth sending (blank after the cut). Throws on an unknown entity type: a new
 * producer has to be added here deliberately, or vectors would be built two ways.
 */
function embeddingInput(entityType, row) {
  const r = row || {};
  let text;
  if (entityType === 'memory') {
    text = (r.content || '').substring(0, MEMORY_INPUT_CHARS);
  } else if (entityType === 'knowledge') {
    text = `${r.subject} ${r.predicate} ${r.object}`.substring(0, KNOWLEDGE_INPUT_CHARS);
  } else if (DOCUMENT_ENTITY_TYPES.has(entityType)) {
    text = String(r.text || '').slice(0, DOCUMENT_INPUT_CHARS);
  } else {
    throw new TypeError(`embeddingInput: unknown entityType "${entityType}" — add it here deliberately`);
  }
  return text.trim() === '' ? null : text;
}

/** Content address of an input string: sha256 of its NFC-normalized UTF-8 bytes, 32 bytes. */
function textHash(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text).normalize('NFC'), 'utf8')).digest();
}

/** Model address: `${provider}/${model}@${dimensions}:${dtype}` for an EMBEDDING_MODELS entry plus its name. */
function modelKeyFor(config) {
  return `${config.provider}/${config.name}@${config.dimensions}:${config.quantize || 'float32'}`;
}

module.exports = {
  embeddingInput,
  textHash,
  modelKeyFor,
  MEMORY_INPUT_CHARS,
  KNOWLEDGE_INPUT_CHARS,
  DOCUMENT_INPUT_CHARS,
};
