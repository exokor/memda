'use strict';

// Makers as data. packages/agent/data/model-makers.json
// is the ONLY place a maker slug, its display name, aliases, family prefixes
// and series tokens are defined; the grammar reads them through this module.
// The running server never writes the file: a person reviews and commits
// additions.
//
// File shape (per maker): slug, display, aliases[], family_prefixes[],
// series_tokens[], direct_provider_types[], and optionally
//   family_patterns[]  regex sources (case-insensitive, tested at the START of
//                      the name) for a family a plain prefix cannot express,
//                      e.g. the OpenAI reasoning line `^o\d`;
//   modal_search_tokens[]  family prefixes (single token, each one of the
//                      maker's own family_prefixes) the Modal free-form search
//                      looks for inside a deployment name;
//   traits[]           behaviours the grammar keys on, from KNOWN_TRAITS;
//   family_display{}   { "glm": "GLM" }: how a family word is written in a
//                      derived display name. The value may only change
//                      the case of its key; a family word with no entry is
//                      title-cased;
//   decide_only_families[]  families of this maker served by the decisions API
//                      only: a row whose model parses
//                      to this maker and one of these families is decide-only
//                      on ANY provider type. Each entry is a non-empty
//                      lower-case family word.
//
// Validation runs at require time and throws: slugs are lower-case
// [a-z0-9-]+ and unique; an alias, family prefix or series token belongs to one
// maker only (across all three kinds); no alias equals another maker's slug;
// family_patterns compile; traits are known; a family_display key is a
// lower-case word claimed by one maker and its value differs from it only in case.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'model-makers.json');

const KNOWN_TRAITS = new Set([
  'fused_date_snapshots', // a fused trailing -MMDD/-YYMM token is a snapshot date for this maker
  'versioned_id_revision', // the raw id is the revision of a dateless model at version >= 4.6
  'line_word_before_version', // the maker's current spelling puts the line word before the version (claude-opus-4), an older one after the family (claude-4-opus): one model, one id
]);

const SLUG_RE = /^[a-z0-9-]+$/;

// lower-case, runs of non-alphanumerics to '-', trimmed.
function normalizeKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function fail(message) {
  throw new Error(`model-makers: ${message}`);
}

function stringList(maker, field) {
  const list = maker[field] == null ? [] : maker[field];
  if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())) {
    fail(`maker '${maker.slug}': ${field} must be an array of non-empty strings`);
  }
  return list;
}

function buildMakers(doc) {
  if (!doc || !Array.isArray(doc.makers)) fail('file must be { version, makers: [...] }');
  const bySlug = new Map();
  const aliasIndex = new Map(); // normalised slug/alias -> slug
  const claimed = new Map(); // alias | family prefix | series token -> slug
  const familyPrefixes = []; // { prefix, slug }, longest first
  const familyPatterns = []; // { re, slug }
  const seriesIndex = new Map(); // token -> slug
  const directTypes = new Map(); // provider type -> slug
  const modalSearchTokens = []; // single-token family words the Modal search looks for
  const traits = new Map(); // slug -> Set
  const familyDisplay = new Map(); // lower-case family word -> display spelling

  for (const maker of doc.makers) {
    const slug = maker && maker.slug;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) fail(`invalid slug ${JSON.stringify(slug)}`);
    if (bySlug.has(slug)) fail(`duplicate slug '${slug}'`);
    const decideOnlyFamilies = stringList(maker, 'decide_only_families').map((family) => {
      const key = family.trim();
      if (key !== key.toLowerCase() || !/^[a-z0-9][a-z0-9-]*$/.test(key)) {
        fail(`maker '${slug}': decide_only_families entry ${JSON.stringify(family)} must be a non-empty lower-case family word`);
      }
      return key;
    });
    bySlug.set(slug, {
      slug,
      display: maker.display || slug,
      decide_only_families: Object.freeze(decideOnlyFamilies),
    });
  }
  const claim = (value, slug, kind) => {
    const owner = claimed.get(value);
    if (owner && owner !== slug) fail(`${kind} '${value}' is claimed by both '${owner}' and '${slug}'`);
    claimed.set(value, slug);
  };
  for (const maker of doc.makers) {
    const { slug } = maker;
    aliasIndex.set(slug, slug);
    for (const alias of stringList(maker, 'aliases')) {
      const key = normalizeKey(alias);
      if (bySlug.has(key) && key !== slug) fail(`alias '${alias}' of '${slug}' equals the slug of another maker`);
      claim(key, slug, 'alias');
      aliasIndex.set(key, slug);
    }
    for (const prefix of stringList(maker, 'family_prefixes')) {
      const key = prefix.trim().toLowerCase();
      claim(key, slug, 'family prefix');
      familyPrefixes.push({ prefix: key, slug });
    }
    for (const token of stringList(maker, 'series_tokens')) {
      const key = token.trim().toLowerCase();
      claim(key, slug, 'series token');
      seriesIndex.set(key, slug);
    }
    for (const source of stringList(maker, 'family_patterns')) {
      let re;
      try { re = new RegExp(source, 'i'); } catch (err) { fail(`maker '${slug}': family pattern ${JSON.stringify(source)} does not compile (${err.message})`); }
      familyPatterns.push({ re, slug });
    }
    for (const token of stringList(maker, 'modal_search_tokens')) {
      const key = token.trim().toLowerCase();
      if (key.includes('-') || !maker.family_prefixes.map((f) => f.trim().toLowerCase()).includes(key)) {
        fail(`maker '${slug}': modal search token '${token}' must be one of its single-token family prefixes`);
      }
      modalSearchTokens.push(key);
    }
    for (const type of stringList(maker, 'direct_provider_types')) {
      const key = type.trim().toLowerCase();
      if (directTypes.has(key) && directTypes.get(key) !== slug) fail(`direct provider type '${key}' is claimed by two makers`);
      directTypes.set(key, slug);
    }
    const display = maker.family_display == null ? {} : maker.family_display;
    if (typeof display !== 'object' || Array.isArray(display)) fail(`maker '${slug}': family_display must be an object`);
    for (const [word, spelled] of Object.entries(display)) {
      if (!/^[a-z0-9]+$/.test(word)) fail(`maker '${slug}': family_display key '${word}' must be a lower-case word`);
      if (typeof spelled !== 'string' || spelled.toLowerCase() !== word) {
        fail(`maker '${slug}': family_display '${word}' must be spelled '${word}' in another case, got ${JSON.stringify(spelled)}`);
      }
      if (familyDisplay.has(word)) fail(`family_display '${word}' is defined twice`);
      familyDisplay.set(word, spelled);
    }
    const makerTraits = new Set(stringList(maker, 'traits'));
    for (const trait of makerTraits) if (!KNOWN_TRAITS.has(trait)) fail(`maker '${slug}': unknown trait '${trait}'`);
    traits.set(slug, makerTraits);
  }
  familyPrefixes.sort((a, b) => b.prefix.length - a.prefix.length || (a.prefix < b.prefix ? -1 : 1));

  return {
    version: doc.version,
    bySlug,
    slugs: new Set(bySlug.keys()),
    aliasIndex,
    familyPrefixes,
    familyPatterns,
    seriesIndex,
    familyDisplay,
    directTypes,
    modalSearchTokens: modalSearchTokens.sort((a, b) => b.length - a.length || (a < b ? -1 : 1)),
    hasTrait: (slug, trait) => !!(traits.get(slug) && traits.get(slug).has(trait)),
  };
}

// loadMakers() reads the shipped file; loadMakers({ doc }) validates an
// in-memory document (tests); loadMakers({ file }) reads another path.
function loadMakers(opts = {}) {
  if (opts.doc) return buildMakers(opts.doc);
  return buildMakers(JSON.parse(fs.readFileSync(opts.file || DEFAULT_FILE, 'utf8')));
}

module.exports = { loadMakers, normalizeKey, DEFAULT_FILE, KNOWN_TRAITS };
