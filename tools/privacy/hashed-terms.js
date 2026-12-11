'use strict';

// tools/privacy/hashed-terms.js — the committed hashed-term check.
//
// The company name and the abbreviation of a work-machine label are the one class of term a
// DESTINATION checkout cannot express: the export's routing table — the source-side file that carries
// every other term — does not exist there, and the local gitignored denylists are absent on most
// boxes, so nothing in the open-source repo's commit gate, test gate or landing checks them. This module is the
// exception: a term list that ships IN the public engine and still never spells a term. It stores,
// per phrase, sha256(SALT + normalised-form); a scan normalises the text the same way, hashes every
// 1..3-token window in the spellings below, and reports a hit whose digest is in the list. The plain
// phrase is never written here, never printed, and never carried in a report: a finding names the
// term's opaque id and a digest of the matched value (the same redaction company-gate.js uses).
//
// NORMALISATION. Text and phrases fold through ./company-normalize.js#skeletonOf (NFKC, the ASCII
// TR39 confusables table, invisible format characters stripped), lower-case, then split on
// non-alphanumerics. So `ZebraCorp-Mac`, `zebracorp_mac` and `ZEBRACORPMAC` all reduce to the tokens
// the list was seeded from, whatever separator or case a file used.
//
// WINDOWS. For every run of 1..3 adjacent tokens, BOTH the space-joined form (`a b c`) and the
// concatenated form (`abc`) are hashed, so a phrase written with separators and the same phrase
// written as one identifier both hit the one entry. A one-token window has one form (the two
// coincide).
//
// FALSE-POSITIVE SAFETY. A SHORT token — a two-letter abbreviation of a machine label, say — is a
// substring of ordinary text: a date's digit groups, a shell command's first word, an identifier in
// code. A one-token digest for it would fire on a file that has nothing to do with the owner. The
// list therefore records, per entry, the token count (`ngram`) its digest was taken over, and an
// operator seeds such an abbreviation ONLY as a multi-token phrase: the entry then hashes the
// abbreviation next to the machine word it names (the `mac`/`box`/`laptop` suffix), so the
// abbreviation matches only in that company and never alone, while a distinctive full name is seeded
// as a one-token entry and matches on its own. (The real phrases are added by the operator out of
// band; this file never names them.)
//
// SEEDING. `node tools/privacy/hashed-terms.js add --class company --from-file <path> [--data-file
// <path>]` appends the digests of every non-empty line of <path> (one phrase per line). The plain
// phrase file is the operator's own and is not committed.
//
// PUBLIC DEFAULT AND THE PRIVATE FILE. The committed list (`hashed-terms.json`, next to this file) is
// the PUBLIC DEFAULT and carries NO terms: a digest of a guessable phrase over a public salt is
// reversible by dictionary, so no real term may be committed in any form (plain, char code, base64 or
// hash). The operator seeds the real digests into a PRIVATE data file on the machine, which loadIndex
// reads when the committed default carries no terms. Its default location mirrors the installed-policy
// directory policy.js already uses -- `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/privacy/` -- under a
// leading-dot name (`.hashed-terms.json`) so the installed-policy reader (`*.json`, policy.js) never
// picks it up. Seed it with `--data-file <private path>`; a tree with no private file (an export, CI)
// simply scans against the empty default.
//
// WAIVERS. A hit is an ordinary engine finding, so the engine's ONE waiver mechanism (`cli.js allow`
// writing routing.json privacy.allow) covers it; this module invents none.
//
// The check reads only hashed values, so it runs under --generic-only and on every source kind
// (--tree, --tracked, --staged, --working-tree) and is registered under the check id `hashed-terms`.
// The committed list is empty by design (see PUBLIC DEFAULT above); the real digests live in the
// operator's private data file, never in this tree.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { skeletonOf } = require('./company-normalize');

const CHECK_ID = 'hashed-terms';
const RULE_ID = 'hashed-company-term';
const SCHEMA_VERSION = 1;
const MAX_NGRAM = 3;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SALT_RE = /^[0-9a-f]{16,}$/;
const DATA_FILE = path.join(__dirname, 'hashed-terms.json');
// `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/privacy/`, the directory policy.js installs private
// policies into. A leading-dot file name keeps this list out of that reader's `*.json` glob.
const PRIVACY_CONFIG_PARTS = ['ctm-memda', 'privacy'];
const PRIVATE_FILE_NAME = '.hashed-terms.json';

/**
 * The default path of the PRIVATE hashed-term data file: `${XDG_CONFIG_HOME:-<home>/.config}/`
 * `ctm-memda/privacy/.hashed-terms.json`. An empty or whitespace XDG_CONFIG_HOME means "unset" (the
 * XDG spec), never the filesystem root. `env`/`homeDir` are injectable so a test never reads the
 * owner's real config directory. Evaluated per call, never at load.
 */
function defaultPrivatePath({ env = process.env, homeDir = os.homedir() } = {}) {
  const xdg = env && typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const configHome = xdg === '' ? path.join(homeDir, '.config') : path.resolve(xdg);
  return path.join(configHome, ...PRIVACY_CONFIG_PARTS, PRIVATE_FILE_NAME);
}

// A STATIC require keeps the data file in the engine's copied closure (tests/helpers/bin-closure.js,
// the OSS export); loadIndex still parses the file itself, so a malformed one fails closed.
let bundled = null;
try { bundled = require('./hashed-terms.json'); }
catch { /* expected: a bare fixture may ship without the data file; loadIndex reports it as unmeasured */ }

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Fold, lower-case, split on non-alphanumerics: the tokens both seeding and scanning compare. */
function tokensOf(text) {
  const raw = text === undefined || text === null ? '' : String(text);
  return skeletonOf(raw).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** The two spellings of one token window: space-joined and concatenated (one form for one token). */
function windowForms(window) {
  const joined = window.join(' ');
  const concat = window.join('');
  return joined === concat ? [joined] : [joined, concat];
}

/** The lookup digest: sha256(SALT + form). The salt only domain-separates the list; it is public. */
const digestOf = (salt, form) => sha256(`${salt}${form}`);

/** Validate one parsed document, naming no value it holds. Throws a fixed-message Error. */
function parseDoc(raw, label) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} is not a JSON object`);
  if (raw.version !== SCHEMA_VERSION) throw new Error(`${label} has version ${JSON.stringify(raw.version)}; expected ${SCHEMA_VERSION}`);
  if (typeof raw.salt !== 'string' || !SALT_RE.test(raw.salt)) throw new Error(`${label} needs a lowercase-hex salt`);
  if (!Array.isArray(raw.terms)) throw new Error(`${label} has no terms array`);
  const terms = raw.terms.map((term) => {
    if (term === null || typeof term !== 'object' || Array.isArray(term)) throw new Error(`${label} has a term that is not an object`);
    if (typeof term.id !== 'string' || term.id === '') throw new Error(`${label} has a term without an id`);
    if (typeof term.class !== 'string' || term.class === '') throw new Error(`${label} has a term without a class`);
    if (!SHA256_RE.test(String(term.sha256))) throw new Error(`${label} has a term whose sha256 is not 64 lowercase hex`);
    if (!Number.isInteger(term.ngram) || term.ngram < 1 || term.ngram > MAX_NGRAM) {
      throw new Error(`${label} has a term whose ngram is not 1..${MAX_NGRAM}`);
    }
    return { id: term.id, class: term.class, sha256: term.sha256, ngram: term.ngram };
  });
  return { version: raw.version, salt: raw.salt, terms };
}

/** Read and validate ONE list file, or throw a fixed-message Error. Names no value it holds. */
function readDoc(dataPath) {
  let raw = dataPath === DATA_FILE && bundled !== null ? bundled : null;
  if (raw === null) {
    let text;
    try {
      text = fs.readFileSync(dataPath, 'utf8');
    } catch (error) {
      throw new Error(`the hashed-term list ${path.basename(dataPath)} could not be read (${(error && (error.code || error.name)) || 'unreadable'})`);
    }
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`the hashed-term list ${path.basename(dataPath)} is not valid JSON`);
    }
  }
  return parseDoc(raw, `the hashed-term list ${path.basename(dataPath)}`);
}

/** The salt and digest -> {id, class, ngram} map of a validated document. */
function indexFrom(doc) {
  const index = new Map();
  for (const term of doc.terms) if (!index.has(term.sha256)) index.set(term.sha256, term);
  return { salt: doc.salt, index, terms: doc.terms };
}

/** A validated document from `file`, or null when the file is absent (a private file is optional). */
function readDocIfPresent(file) {
  if (typeof file !== 'string' || file === '' || !fs.existsSync(file)) return null;
  return readDoc(file);
}

/**
 * Read and validate the term list, or throw a fixed-message Error (which the scan reports as
 * `unmeasured`, never as clean). Returns the salt and a digest -> {id, class, ngram} map.
 *
 * An EXPLICIT `dataPath` (a test's scratch file, `add`'s target) is read as given. When the caller
 * passes none, the committed list is the PUBLIC DEFAULT: if it carries terms it is used directly,
 * and if it is EMPTY (the shipped state) the operator's private data file at `privatePath` is read
 * when present. So a plain tree scans against whatever terms exist without a private file, and a
 * machine with one gets the real coverage.
 */
function loadIndex({ dataPath = DATA_FILE, privatePath = defaultPrivatePath() } = {}) {
  const doc = readDoc(dataPath);
  if (dataPath !== DATA_FILE || doc.terms.length > 0) return indexFrom(doc);
  const priv = readDocIfPresent(privatePath);
  return indexFrom(priv || doc);
}

/** The digest of the first spelling of `window` that is in the list, or null. */
function matchWindow(window, loaded) {
  for (const form of windowForms(window)) {
    const digest = digestOf(loaded.salt, form);
    if (loaded.index.has(digest)) return digest;
  }
  return null;
}

/**
 * Every finding in `text`, one per (line, matched digest). A finding is value-free: the opaque term
 * id, its class, and a digest of the matched value.
 */
function scanText(text, loaded) {
  const out = [];
  const seen = new Set();
  const lines = String(text === undefined || text === null ? '' : text).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const tokens = tokensOf(lines[index]);
    for (let start = 0; start < tokens.length; start += 1) {
      const maxLen = Math.min(MAX_NGRAM, tokens.length - start);
      for (let len = 1; len <= maxLen; len += 1) {
        const digest = matchWindow(tokens.slice(start, start + len), loaded);
        if (digest === null) continue;
        const key = `${index}\u0000${digest}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const term = loaded.index.get(digest);
        out.push({
          line: index + 1, rule: RULE_ID, termId: term.id, class: term.class,
          valueSha256: digest, valueSha8: digest.slice(0, 8),
        });
      }
    }
  }
  return out;
}

/** The non-empty, trimmed lines of a phrase file: one phrase per line, the operator's own input. */
function readPhrases(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * Append the digests of `phrases` to the list. A phrase of 1..3 tokens becomes one `id` and one
 * entry per spelling (space-joined and concatenated); a phrase already present adds nothing; a
 * phrase that normalises to no token or to more than three is counted as skipped and never stored.
 * Returns counts only — never a phrase.
 */
function addPhrases({ dataPath = DATA_FILE, klass = 'company', phrases = [] } = {}) {
  const empty = { version: SCHEMA_VERSION, salt: crypto.randomBytes(32).toString('hex'), terms: [] };
  const current = fs.existsSync(dataPath) ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : empty;
  const doc = parseDoc(current, `the hashed-term list ${path.basename(dataPath)}`);
  const known = new Set(doc.terms.map((term) => term.sha256));
  let counter = doc.terms.length;
  let added = 0;
  let skipped = 0;
  for (const phrase of phrases) {
    const tokens = tokensOf(phrase);
    if (tokens.length === 0 || tokens.length > MAX_NGRAM) {
      skipped += 1;
      continue;
    }
    counter += 1;
    const id = `${String(klass).slice(0, 1) || 't'}${counter}`;
    const fresh = windowForms(tokens)
      .map((form) => digestOf(doc.salt, form))
      .filter((digest) => !known.has(digest));
    if (fresh.length === 0) {
      counter -= 1;
      continue;
    }
    for (const digest of fresh) {
      known.add(digest);
      doc.terms.push({ id, class: klass, sha256: digest, ngram: tokens.length });
      added += 1;
    }
  }
  fs.writeFileSync(dataPath, `${JSON.stringify(doc, null, 2)}\n`);
  return { added, skipped, total: doc.terms.length };
}

/** The module's own argv parser: `add` takes only `--flag value` pairs. */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[arg.slice(2)] = true;
    else {
      out[arg.slice(2)] = next;
      i += 1;
    }
  }
  return out;
}

const USAGE = 'usage: node tools/privacy/hashed-terms.js add --class <class> --from-file <path> [--data-file <path>]\n';

/** `add`: seed digests from a phrase file. Prints counts only, never a phrase. */
function main(argv, io = { write: (t) => process.stdout.write(t), error: (t) => process.stderr.write(t) }) {
  if (argv[0] !== 'add') {
    io.error(USAGE);
    return 2;
  }
  const args = parseArgs(argv.slice(1));
  if (typeof args['from-file'] !== 'string' || args['from-file'] === '') {
    io.error('[privacy] HashedTermsError: add needs --from-file <path>\n');
    return 2;
  }
  let phrases;
  try {
    phrases = readPhrases(args['from-file']);
  } catch (error) {
    io.error(`[privacy] HashedTermsError: ${(error && error.message) || 'the phrase file could not be read'}\n`);
    return 2;
  }
  let summary;
  try {
    summary = addPhrases({
      dataPath: args['data-file'] === undefined ? DATA_FILE : path.resolve(String(args['data-file'])),
      klass: args.class === undefined ? 'company' : String(args.class),
      phrases,
    });
  } catch (error) {
    io.error(`[privacy] HashedTermsError: ${(error && error.message) || 'the term list could not be written'}\n`);
    return 2;
  }
  io.write(`[privacy] hashed-terms: added ${summary.added} digest(s), skipped ${summary.skipped} line(s), list now ${summary.total} entr(ies)\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  CHECK_ID, RULE_ID, MAX_NGRAM, DATA_FILE, PRIVATE_FILE_NAME, defaultPrivatePath,
  tokensOf, windowForms, digestOf, loadIndex, scanText, readPhrases, addPhrases, parseDoc, main,
};
