'use strict';

// Owner profile facts.
//
// A read-time, bounded, SLOT-TYPED view of the owner's profile facts, which live as ordinary
// knowledge rows with heterogeneous subjects (the owner entity, or the free-text subject
// "User personal info") and predicates ("has mobile number" vs "phone number"). There is no new
// table, no migration, no LLM, no fan-out and no top-k text ranking: the SQL is bounded by
// category + owner-subject resolution, then every candidate row is classified through ONE ordered
// rule table (PROFILE_PREDICATE_RULES). Code never branches on a slot name — address and phone are
// two rows of that table, like every other slot.
//
// Raw `FROM knowledge` SQL lives here on purpose: this is the storage layer (brain/), which
// tests/knowledge-read-bounds.test.js permits (its SQL_OK_PREFIXES includes 'brain/').

// One ordered rule table, first match wins. `subject` is 'owner' or 'spouse' (a row whose subject
// is the current related.spouse.name value). A rule whose `slot` carries a `*` is an
// issuer-templated slot: the `*` is replaced by the rule regex's first capture (lower-cased).
const PROFILE_PREDICATE_RULES = Object.freeze([
  { slot: 'adr.home', subject: 'owner', re: /^(has )?(home )?address$|^(has )?home address$|^lives at$/i },
  { slot: 'adr.work', subject: 'owner', re: /^(has )?(work|office) address$/i },
  { slot: 'tel.mobile', subject: 'owner', re: /^(has )?(mobile|cell)( phone)?( number)?$/i },
  { slot: 'tel.home', subject: 'owner', re: /^(has )?(home )?(tele)?phone( number)?$/i },
  { slot: 'tel.work', subject: 'owner', re: /^(has )?(work|office) (tele)?phone( number)?$/i },
  { slot: 'email.personal', subject: 'owner', re: /^(has )?(personal )?email( address)?$/i },
  { slot: 'email.work', subject: 'owner', re: /^(has )?(work|office) email( address)?$/i },
  { slot: 'org.employer', subject: 'owner', re: /^(is_employed_by|works (at|for)|employer)$/i },
  { slot: 'title', subject: 'owner', re: /^(has )?(job )?title$|^works as$/i },
  { slot: 'bday', subject: 'owner', re: /^(has )?birthday$|^born on$/i },
  { slot: 'related.spouse.name', subject: 'owner', re: /^spouse_name$|^(is )?married to$/i },
  { slot: 'related.child.name', subject: 'owner', re: /^(has )?child(ren)?( name)?$|^parent of$/i },
  { slot: 'related.spouse.org', subject: 'spouse', re: /^(is_employed_by|works (at|for)|employer)$/i },
  { slot: 'account.*.id', subject: 'owner', re: /^(.+?) (member|account|policy) (id|number)$/i },
  { slot: 'account.*.email', subject: 'owner', re: /^(.+?) account email$/i },
]);

// The concrete, enumerable slots — derived from the rule table so the two can never drift. The
// issuer-templated `account.*` rules are excluded: their slot names are only known once a row is
// classified (the issuer comes from the predicate).
const PROFILE_SLOTS = Object.freeze([...new Set(PROFILE_PREDICATE_RULES.filter(rule => !rule.slot.includes('*')).map(rule => rule.slot))]);

// The slot-word vocabulary a caller query must name for the router/lookup leg to fire.
// These mirror the rule table's predicate vocabulary in query language; they are listed, not regexed.
const PROFILE_SLOT_WORDS = Object.freeze(['address', 'phone', 'mobile', 'cell', 'telephone', 'email',
  'employer', 'spouse', 'wife', 'husband', 'birthday', 'member id', 'account']);

// The free-text subjects an owner profile row may carry, plus the owner's display name and
// first name, resolved at read time. Listed, never regexed.
const OWNER_SUBJECT_ALIASES = Object.freeze(['user', 'the user', 'owner', 'me', 'user personal info', "user's personal info"]);

// The two rule tables and the pure `selectInjectionSlots` live in
// lib/agent-memory-owner-profile.js and are re-exported HERE, so this module keeps the public
// surface it exposes. Placement note: a `lib/ -> brain/` require is a dependency-lint
// violation (ladder `shared-memda`; baseline 85, only-down) and `brain.js` is exactly at its
// file-size freeze ceiling, so the tables cannot live here without breaking a ratchet. The ladder
// permits the OTHER direction (`brain/` requires `lib/`), so this adds no dependency edge.
// The keys of SLOT_WORD_SLOTS are PROFILE_SLOT_WORDS — owner-profile.test.js pins the two together.
const { PERSONAL_ADMIN_CUES, SLOT_WORD_SLOTS, SLOT_WORD_MATCHERS, selectInjectionSlots } =
  require('../lib/agent-memory-owner-profile');

// The read is bounded to the categories profile facts live in, so the scan can never
// grow with the brain.
const PROFILE_CATEGORIES = Object.freeze(['personal', 'work', 'relationship']);

/**
 * Classify one knowledge predicate into a profile slot. First matching rule wins; rules are
 * filtered by the row's subject kind ('owner' or 'spouse'). Returns `{ slot, rule }` or null.
 */
function classifyProfilePredicate(predicate, subject = 'owner') {
  const text = String(predicate || '').trim();
  if (!text) return null;
  for (const rule of PROFILE_PREDICATE_RULES) {
    if (rule.subject !== subject) continue;
    const match = rule.re.exec(text);
    if (!match) continue;
    const slot = rule.slot.includes('*')
      ? rule.slot.replace('*', String(match[1] || '').trim().toLowerCase())
      : rule.slot;
    return { slot, rule };
  }
  return null;
}

function _parseSourceMemoryIds(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    // REPORT: a malformed source_memory_ids cell contributes no ids; the fact itself is still
    // returned with the ids it has. Never throw a whole profile read over one bad provenance cell.
    return [];
  }
}

function _ownerAliases(ownerName) {
  const aliases = new Set(OWNER_SUBJECT_ALIASES);
  const name = String(ownerName || '').trim().toLowerCase();
  if (name) {
    aliases.add(name);
    const first = name.split(/\s+/)[0];
    if (first) aliases.add(first);
  }
  return [...aliases];
}

// The owner entity id is the most frequent subject_entity_id among rows whose subject is the
// owner's display name.
function _resolveOwnerEntityId(db, ownerName) {
  if (!ownerName) return null;
  const row = db.prepare(
    `SELECT subject_entity_id, COUNT(*) AS n
       FROM knowledge
      WHERE lower(subject) = lower(?) AND subject_entity_id IS NOT NULL
      GROUP BY subject_entity_id
      ORDER BY n DESC, subject_entity_id ASC
      LIMIT 1`
  ).get(String(ownerName));
  return row?.subject_entity_id || null;
}

function _profileSelectSql() {
  return `SELECT id, subject, predicate, object, confidence, first_seen, last_confirmed, source_memory_ids
            FROM knowledge
           WHERE status = 'active' AND superseded_by IS NULL
             AND (valid_to IS NULL OR valid_to > ?)
             AND category IN (${PROFILE_CATEGORIES.map(() => '?').join(', ')})`;
}

function _projectSlot(slot, rows, includeConflicts) {
  const [current, ...rest] = rows;
  const alternatives = [];
  if (includeConflicts) {
    const seen = new Set([String(current.object)]);
    for (const row of rest) {
      const value = String(row.object);
      if (seen.has(value)) continue;
      seen.add(value);
      alternatives.push({ value, knowledge_id: row.id, last_confirmed: row.last_confirmed });
    }
  }
  return {
    slot,
    value: String(current.object),
    knowledge_id: current.id,
    first_seen: current.first_seen,
    last_confirmed: current.last_confirmed,
    confidence: Number(current.confidence ?? 0),
    source_memory_ids: _parseSourceMemoryIds(current.source_memory_ids),
    alternatives,
  };
}

module.exports = function createOwnerProfile({ getDb }) {
  /**
   * @param {object}   [opts]
   * @param {string[]} [opts.slots]            subset of PROFILE_SLOTS; default all
   * @param {boolean}  [opts.includeConflicts] default true
   * @param {string}   [opts.asOf]             ISO time; default now
   * @returns {{ owner: {name: string|null, entityId: string|null},
   *             slots: Array<{ slot, value, knowledge_id, first_seen, last_confirmed, confidence,
   *                            source_memory_ids, alternatives }>,
   *             missing: string[],
   *             scanned: number }}
   */
  function readOwnerProfile({ slots = null, includeConflicts = true, asOf = null } = {}) {
    const db = getDb();
    const requested = Array.isArray(slots) && slots.length
      ? [...new Set(slots.map(slot => String(slot)))]
      : [...PROFILE_SLOTS];
    const at = asOf || new Date().toISOString();

    const ownerName = db.prepare('SELECT value FROM owner WHERE key = ?').get('name')?.value || null;
    const ownerEntityId = _resolveOwnerEntityId(db, ownerName);
    const aliases = _ownerAliases(ownerName);

    const ownerRows = db.prepare(
      `${_profileSelectSql()}
         AND (subject_entity_id = ? OR lower(subject) IN (${aliases.map(() => '?').join(', ')}))
        ORDER BY last_confirmed DESC, confidence DESC`
    ).all(at, ...PROFILE_CATEGORIES, ownerEntityId, ...aliases);

    // The household leg. The spouse's name is one of the owner rows; rows ABOUT the spouse
    // then resolve too. One extra bounded query, only when a spouse name exists.
    let spouseName = null;
    for (const row of ownerRows) {
      const hit = classifyProfilePredicate(row.predicate, 'owner');
      if (hit && hit.slot === 'related.spouse.name') { spouseName = String(row.object); break; }
    }
    const spouseRows = spouseName
      ? db.prepare(
        `${_profileSelectSql()} AND subject = ? ORDER BY last_confirmed DESC, confidence DESC`
      ).all(at, ...PROFILE_CATEGORIES, spouseName)
      : [];

    const classified = [];
    for (const row of ownerRows) {
      const hit = classifyProfilePredicate(row.predicate, 'owner');
      if (hit) classified.push({ row, slot: hit.slot });
    }
    for (const row of spouseRows) {
      const hit = classifyProfilePredicate(row.predicate, 'spouse');
      if (hit) classified.push({ row, slot: hit.slot });
    }

    const bySlot = new Map();
    for (const { row, slot } of classified) {
      if (!bySlot.has(slot)) bySlot.set(slot, []);
      bySlot.get(slot).push(row);
    }

    const out = [];
    const missing = [];
    const emitted = new Set();
    for (const wanted of requested) {
      const rows = bySlot.get(wanted);
      if (!rows || !rows.length) { missing.push(wanted); continue; }
      emitted.add(wanted);
      out.push(_projectSlot(wanted, rows, includeConflicts));
    }
    // Issuer-templated slots (account.<issuer>.id/email) are the only slots a caller CANNOT name,
    // because their names are not in PROFILE_SLOTS. Append just those; a `slots` subset stays a
    // subset, so `missing` keeps meaning "a slot the caller asked for has no row".
    for (const [slot, rows] of bySlot) {
      if ((Array.isArray(slots) && slots.length) || emitted.has(slot) || PROFILE_SLOTS.includes(slot)) continue; // a caller-named subset stays a subset
      out.push(_projectSlot(slot, rows, includeConflicts));
    }

    return {
      owner: { name: ownerName, entityId: ownerEntityId },
      slots: out,
      missing,
      scanned: classified.length,
    };
  }

  // PROFILE_SLOT_WORDS rides the factory result too: brain.js (frozen) destructures it from this
  // instance, so it must not live only on the module statics.
  return { readOwnerProfile, classifyProfilePredicate, PROFILE_SLOTS, PROFILE_SLOT_WORDS, PERSONAL_ADMIN_CUES, SLOT_WORD_SLOTS, selectInjectionSlots };
};

module.exports.PROFILE_PREDICATE_RULES = PROFILE_PREDICATE_RULES;
module.exports.PROFILE_SLOTS = PROFILE_SLOTS;
module.exports.PROFILE_SLOT_WORDS = PROFILE_SLOT_WORDS;
module.exports.OWNER_SUBJECT_ALIASES = OWNER_SUBJECT_ALIASES;
module.exports.classifyProfilePredicate = classifyProfilePredicate;
module.exports.PERSONAL_ADMIN_CUES = PERSONAL_ADMIN_CUES;
module.exports.SLOT_WORD_SLOTS = SLOT_WORD_SLOTS;
module.exports.SLOT_WORD_MATCHERS = SLOT_WORD_MATCHERS;
module.exports.selectInjectionSlots = selectInjectionSlots;
