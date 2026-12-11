'use strict';

// WP-5, R-1/R-5/R-13:
// the ONE owner-rows module.
//
// Three functions used to live in `memory/writing-pack.js` and were restated by two sibling packages
// while that file sat at its 1,500-line cap (the "A LATER PACKAGE OWNS THIS COPY" notes in
// `memory/writing-rules.js` and the projection query in `memory/writing-rule-tool.js`). They are
// MOVED here — not copied — and every caller now requires them:
//
//   * `surfaceSourceFilter(surface)`      the D-6 surface→memory-source mapping the pack reads;
//   * `selectOwnerRows(db, opts)`         the pack's bounded owner-row read (D-6 priorities 2/3);
//   * `findSessionProjectionEvidence(...)` the SESSION-scoped owner-prompt lookup (D25.5): this
//                                         session's own `conversation_projection_v2` rows, each
//                                         proved by the strict resolver.
//
// The writing store's rule-surface predicate (`ruleSurfacePredicate`) and its read
// (`selectOwnerSurfaceRows`) live here too: a writing RULE's surface is the §6.2/§6.6 vocabulary
// (`chat | email | text | document` — WP-1 makes the pair surfaces the rule surfaces), which is NOT
// the pack's sink vocabulary (`slack* | email | card_doc`), so the two mappings are deliberately
// separate functions over one module rather than one function bent to serve both.
//
// No database is ever CONSTRUCTED here: every read runs on a handle its caller already holds
// (`brain.ensureDb()` inside this process, or a test's cloned brain). The module opens nothing, writes
// nothing and reads no flag.

const brain = require('../brain');
const { classifyAuthorship, createEvidenceResolver, PROJECTION_PREFIX } = require('../brain/agent-memory-evidence');
const aiShingleIndex = require('../lib/ai-shingle-index');
const { pairSurfaceOf } = require('../lib/exemplar-text');
const { ownerTextIncludes } = require('@memda/shared/owner-answer-text');

const VOICE_SOURCE = 'memda-writing';
const EXEMPLAR_TYPE = 'writing_exemplar';
const RULE_TYPE = 'writing_rule';

// The two evidence constants the pack's own write doors share with `findSessionProjectionEvidence`.
const EVIDENCE_MIN_CHARS = 8;
const EVIDENCE_LIKE_CHARS = 48;
const EVIDENCE_ROW_LIMIT = 200;
const EVIDENCE_PROJECTION_LIMIT = 40;

// The evidence-reference formats this private writer may NORMALIZE before handing a reference to the
// strict resolver. `memory/accepted-finals.js` stored `memory:<id>` on its rules while the resolver's
// own contract is a BARE memory id (a plain id reads `memories`, `conversation-v2:<key>` reads the
// projection), so an already-stored valid rule would otherwise never resolve. Normalizing happens
// HERE, on the read side, for these two doors only: the raw stored history and the shared resolver
// contract are both untouched.
const MEMORY_REF_PREFIX = 'memory:';
// A legacy `ctm:<session>` reference names the CTM session the words came from. That is a DISCOVERY
// ROOT — it scopes the session's OWN projection rows, which the strict resolver must still prove — and
// never owner proof by itself (the raw CTM store keeps no custody).
const CTM_REF_PREFIX = 'ctm:';

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (char) => `\\${char}`);
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> selection reports an empty pack with a gap, never throws.
    return null;
  }
}

// ── the pack's own surface mapping (D-6) ─────────────────────────────────────────────────────────
// D-6: the surface family a memory source maps to. Only the two mappings the design names are
// taken: slack* <-> source 'slack', email <-> memory_type 'email_sent'. Any other surface has no
// owner-row candidate source here, so priorities 2/3 simply contribute nothing for it.
function surfaceSourceFilter(surface) {
  const s = String(surface || '').trim().toLowerCase();
  if (s.startsWith('slack')) return { sql: "source = 'slack'", family: 'slack' };
  if (s === 'email') return { sql: "memory_type = 'email_sent'", family: 'email' };
  return null;
}

// The SQL prefilter that goes with each genre regex: a SQLite `LIKE` cannot run a `\b`, so these
// are deliberately BROADER than the regex in writing-pack.js (the regex is the authority; a missing
// term only costs recall, and each term is a substring of a literal the regex also matches). The
// prefilter is what keeps priority 2 off a full table scan.
const GENRE_SQL_TERMS = Object.freeze({
  celebration: ['congrat', 'demo', 'promotion', 'farewell', 'welcome', '祝福'],
  thanks: ['thank', 'kudos', 'shout', 'appreciat', '感谢'],
  announcement: ['announc', 'all-hands', 'allhands', '公告'],
  feedback: ['feedback', 'review'],
  reply: ['reply', 'respond', '回复'],
  intro: ['intro'],
  request: ['ask', 'request'],
});

function genreSqlClause(genre) {
  const terms = GENRE_SQL_TERMS[String(genre || '').trim().toLowerCase()];
  if (!terms || !terms.length) return null;
  return `(${terms.map(() => 'content LIKE ?').join(' OR ')})`;
}

function selectOwnerRows(db, { surface, genre, minChars, maxChars, limit }) {
  const filter = surfaceSourceFilter(surface);
  if (!filter) return [];
  const params = [minChars, maxChars];
  // `source_channel` rides along for the D-6 self-DM exclusion (WP-3 §5).
  let sql = `SELECT id, content, source, source_channel, memory_type, direction, metadata, timestamp FROM memories
              WHERE memory_type IN ('message_sent','email_sent')
                AND LENGTH(content) BETWEEN ? AND ?
                AND ${filter.sql}`;
  const genreClause = genreSqlClause(genre);
  if (genreClause) {
    sql += ` AND ${genreClause}`;
    for (const term of GENRE_SQL_TERMS[String(genre).trim().toLowerCase()]) params.push(`%${term}%`);
  }
  sql += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(limit);
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return []; // expected: a brain without the memories table (bootstrap) has no owner rows
  }
}

// ── the writing store's own surface mapping (§6.2/§6.6) ──────────────────────────────────────────
// The rule-surface vocabulary (`chat | email | document`) is not the sink vocabulary above: 'chat' is
// a `message_sent` row and 'document' is a `drive_doc_chunk` row of a solo-authored document. Kept as
// its own function so `surfaceSourceFilter` keeps the pack's exact behaviour (a caller that passed
// `surface:'chat'` to the pack got no owner rows before this module existed, and still does).
const DOC_SOURCE = 'drive';
const DOC_TYPE = 'drive_doc_chunk';

function ruleSurfacePredicate(surface) {
  if (surface === 'chat') return { sql: "(source = 'slack' AND memory_type = 'message_sent')", family: 'slack' };
  if (surface === 'email') return { sql: "memory_type = 'email_sent'", family: 'email' };
  if (surface === 'text') return { sql: "(source IN ('imessage','sms') AND memory_type = 'message_sent')", family: 'text' };
  if (surface === 'document') return { sql: `(source = '${DOC_SOURCE}' AND memory_type = '${DOC_TYPE}')`, family: 'document' };
  return null;
}

// WP-1 (R-2): a PAIR surface and a
// RULE surface are ONE vocabulary — texts are their own form, so `text` is a rule surface too. The
// pair predicate is the rule predicate, so the two can never drift apart.
function pairSurfacePredicate(surface) {
  return ruleSurfacePredicate(surface);
}

// The pair store's source rows, read by primary key in chunks of 400 (SQLite's default variable
// limit is 999, so 400 is the bound the rest of this code base already uses). Moved here from
// memory/writing-rules.js so the pair READ and the pair BUILD resolve a source row the same way.
// A chunk that fails contributes nothing: a missing source row means "no surface fact", never a throw.
const SELECT_ROWS_BY_ID_CHUNK = 400;
function selectRowsById(db, ids) {
  const out = new Map();
  if (!db || typeof db.prepare !== 'function') return out;
  const all = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean))];
  for (let offset = 0; offset < all.length; offset += SELECT_ROWS_BY_ID_CHUNK) {
    const chunk = all.slice(offset, offset + SELECT_ROWS_BY_ID_CHUNK);
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT id, source, memory_type FROM memories WHERE id IN (${chunk.map(() => '?').join(',')})`,
      ).all(...chunk);
    } catch {
      rows = []; // expected: no source rows resolvable -> these pairs carry no surface fact
    }
    for (const row of rows) out.set(String(row.id), { source: row.source, memory_type: row.memory_type });
  }
  return out;
}

/**
 * The pair surface of each stored pair's metadata, in order. A pair that resolves without a source
 * row (`pairSurfaceOf(meta, null)` is not null) costs no read; the others have their source row read
 * once through `selectRowsById`.
 *
 * The ONE resolver: the build's count, the rules read (`pairsForSurface`) and the eval read
 * (`loadPairsFromBrain`) all call this, so their "does this pair need its source row?" test cannot
 * drift from `pairSurfaceOf` (which trims and lower-cases, unlike the three inlined copies it replaces).
 *
 * @param {object} db
 * @param {Array<object|null>} metas parsed pair metadata
 * @returns {Array<'chat'|'email'|'text'|'document'|null>}
 */
function pairSurfacesOf(db, metas) {
  const list = Array.isArray(metas) ? metas : [];
  const needIds = [];
  for (const meta of list) {
    if (pairSurfaceOf(meta, null) !== null) continue; // resolves without a read
    if (meta && meta.source_memory_id) needIds.push(String(meta.source_memory_id));
  }
  const sourceRows = needIds.length ? selectRowsById(db, needIds) : new Map();
  return list.map((meta) => {
    const bare = pairSurfaceOf(meta, null);
    if (bare !== null) return bare;
    const row = meta && meta.source_memory_id ? sourceRows.get(String(meta.source_memory_id)) : null;
    return pairSurfaceOf(meta, row || null);
  });
}

/** The surface an agent-drafted (`accepted_final`) example belongs to, in SQL terms (see ACCEPTED_FINAL). */
function exemplarSurfaceSql(family) {
  if (family === 'slack') return "json_extract(metadata,'$.surface') LIKE 'slack%'";
  if (family === 'email') return "json_extract(metadata,'$.surface') = 'email'";
  if (family === 'document') return "json_extract(metadata,'$.surface') IN ('doc','card_doc')";
  // No exemplar is ever stored for another family (texts have no send tool, so no accepted final):
  // match nothing rather than borrow a different family's exemplars.
  return '0';
}

/**
 * The daily job's read (`memory/writing-rules.js#ownerRowsForSurface`): the owner's own rows of one
 * RULE surface, PLUS the accepted-final exemplars stored for that surface. The job's own post-filter
 * (the agent-drafted exclusion, the self-DM exclusion, the document authorship test and the cleaner)
 * stays with the job; only the SQL lives here, so the predicate and the read have one definition.
 *
 * @param {object} db a brain handle
 * @param {'chat'|'email'|'text'|'document'} surface
 * @param {number} limit the newest-N bound
 * @returns {{family:string|null, rows:object[]}}
 */
function selectOwnerSurfaceRows(db, surface, limit) {
  const predicate = ruleSurfacePredicate(surface);
  if (!predicate || !db || typeof db.prepare !== 'function') return { family: predicate ? predicate.family : null, rows: [] };
  try {
    return {
      family: predicate.family,
      rows: db.prepare(
        `SELECT id, content, source, source_channel, memory_type, metadata, timestamp FROM memories
          WHERE (${predicate.sql})
             OR (source = '${VOICE_SOURCE}' AND memory_type = '${EXEMPLAR_TYPE}' AND ${exemplarSurfaceSql(predicate.family)})
          ORDER BY timestamp DESC LIMIT ?`,
      ).all(limit),
    };
  } catch {
    // expected: a brain without the memories table (bootstrap) has no owner rows to measure
    return { family: predicate.family, rows: [] };
  }
}

// ── the evidence boundary (D25.5) ───────────────────────────────────────────────────────────────
// Index-free `%prefix%` LIKE probes for one quote: the literal text, plus its JSON-string-escaped form
// (a structured reply stores the owner's answer as escaped JSON, so the decoded bytes are what the
// parser matches while the LIKE must look for the escaped bytes).
function evidenceLikeProbes(quote) {
  const head = quote.slice(0, EVIDENCE_LIKE_CHARS);
  const probes = [escapeLike(head)];
  // `JSON.stringify` of a string does not throw (a lone surrogate is escaped, not rejected), so this
  // second probe is unconditional: the literal text plus its JSON-string-escaped form.
  const escaped = escapeLike(JSON.stringify(head).slice(1, -1));
  if (escaped !== probes[0]) probes.push(escaped);
  return probes;
}

function ownerEvidenceResolver(db) {
  const handle = db || openDb();
  if (!handle) return null;
  // The handle rides along so the primary-send leg below reads the SAME brain the resolver reads.
  return { ...createEvidenceResolver({ getDb: () => handle }), db: handle };
}

// The owner-voice store's OWN derived rows: never proof of themselves or of another voice row,
// whatever `classifyAuthorship` types them for retrieval (an exemplar is typed `owner` there).
const DERIVED_VOICE_TYPES = new Set([EXEMPLAR_TYPE, RULE_TYPE]);

// D25.5 "primary owner memory" for the voice store (job-aware-context-owner-voice D-3/D-12): a
// message the owner SENT is the owner's words by producer construction -- the Slack/iMessage
// adapters type a row `message_sent` only when the sender is the owner (adapters/slack.js:45,
// adapters/imessage.js:130), and `email_sent` is the owner's mail. `classifyAuthorship` is the ONE
// place that types those rows (`owner`; a memda-chat send is `owner_instruction`, never prose). The
// agent-memory note predicate (`isOwnerAttributed`) is deliberately narrower and is NOT widened here:
// this leg applies to the voice store's two doors only, and it never admits a derived voice row.
function isPrimaryOwnerSend(db, id) {
  if (!db) return false;
  let row = null;
  try {
    row = db.prepare('SELECT id, source, memory_type, direction, content, metadata FROM memories WHERE id = ?').get(id);
  } catch {
    return false; // expected: a brain without the memories table (bootstrap) proves nothing
  }
  if (!row || DERIVED_VOICE_TYPES.has(String(row.memory_type || '').trim().toLowerCase())) return false;
  const { author } = classifyAuthorship(row, { aiShingleIndex: aiShingleIndex.peekAiShingleIndex() });
  return author === 'owner';
}

// Resolve ONE stored reference through the strict resolver and require the quote to sit in exactly one
// projected owner ANSWER section. Returns the bounded evidence reference, or null when it is not
// proved owner words.
function provedOwnerSource(resolver, ref, quote) {
  let source = null;
  try {
    source = resolver.resolveSource(ref);
  } catch {
    // REPORT: a resolver failure is "not proved" — the write is refused rather than handed the bytes.
    return null;
  }
  if (!source) return null;
  const owner = source.role === 'user' || (source.kind === 'memory' && isPrimaryOwnerSend(resolver.db, ref));
  if (!owner) return null;
  return ownerTextIncludes(source.content, quote) ? { kind: source.kind, ref } : null;
}

// Split a STORED evidence reference into the part the strict resolver can resolve exactly and the CTM
// session it merely SCOPES. A recognized historical `memory:` prefix becomes the bare id the resolver
// expects; a legacy `ctm:<session>` becomes a discovery root and NO resolvable reference (a raw CTM
// row keeps no custody, so the reference itself can never be proof); anything else is passed through
// unchanged, which means an unrecognized prefix resolves to nothing rather than to some other row.
function normalizeEvidenceRef(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ref: '', session: '' };
  if (value.startsWith(MEMORY_REF_PREFIX)) {
    return { ref: value.slice(MEMORY_REF_PREFIX.length).trim(), session: '' };
  }
  if (value.startsWith(CTM_REF_PREFIX)) {
    return { ref: '', session: value.slice(CTM_REF_PREFIX.length).trim() };
  }
  return { ref: value, session: '' };
}

// The session's OWN retained projection rows, custody-proved by the strict resolver. A `%probe%` LIKE
// still examines this session's matching candidates (no constant-time claim): the scope predicate is
// what keeps it off a global scan, and it is backed by `UNIQUE(session_id, stable_key)`.
function findSessionProjectionEvidence(quote, sessionId, db, resolver) {
  const text = String(quote ?? '').trim();
  if (text.length < EVIDENCE_MIN_CHARS) return null;
  const sessionKey = String(sessionId || '').trim();
  if (!sessionKey) return null;
  const handle = db || openDb();
  if (!handle) return null;
  const res = resolver || ownerEvidenceResolver(handle);
  if (!res) return null;
  for (const probe of evidenceLikeProbes(text)) {
    let rows = [];
    try {
      rows = handle.prepare(
        `SELECT stable_key FROM conversation_projection_v2
          WHERE session_id = ? AND kind = 'user_prompt' AND text LIKE ? ESCAPE '\\' LIMIT ?`,
      ).all(sessionKey, `%${probe}%`, EVIDENCE_PROJECTION_LIMIT);
    } catch {
      return null; // expected: a brain without the projection table has no owner prompt evidence
    }
    for (const row of rows) {
      const ref = `${PROJECTION_PREFIX}${row.stable_key}`;
      const proved = provedOwnerSource(res, ref, text);
      if (proved) return proved;
    }
  }
  return null;
}

module.exports = {
  VOICE_SOURCE,
  EXEMPLAR_TYPE,
  RULE_TYPE,
  DOC_SOURCE,
  DOC_TYPE,
  EVIDENCE_MIN_CHARS,
  EVIDENCE_LIKE_CHARS,
  EVIDENCE_ROW_LIMIT,
  EVIDENCE_PROJECTION_LIMIT,
  DERIVED_VOICE_TYPES,
  GENRE_SQL_TERMS,
  escapeLike,
  openDb,
  surfaceSourceFilter,
  genreSqlClause,
  selectOwnerRows,
  ruleSurfacePredicate,
  pairSurfacePredicate,
  selectRowsById,
  pairSurfacesOf,
  exemplarSurfaceSql,
  selectOwnerSurfaceRows,
  evidenceLikeProbes,
  ownerEvidenceResolver,
  isPrimaryOwnerSend,
  provedOwnerSource,
  normalizeEvidenceRef,
  findSessionProjectionEvidence,
};
