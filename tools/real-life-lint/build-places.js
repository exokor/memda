#!/usr/bin/env node
'use strict';

// build-places: turn two GeoNames dumps into the committed `places.digest.json` that the `place`
// family of tools/real-life-lint.js matches against.
//
// Why a DIGEST and not a name list: the owner rule forbids real-life places, and the owner has a
// standing ruling that no mention of their region may appear in the repository. A plaintext list of
// the world's large cities and every admin-1 name of a few countries necessarily spells the owner's
// region, so it can never be committed. Instead this script stores, per name, sha256(salt +
// normalised-form) -- the SAME hashed-terms format and helpers (`tools/privacy/hashed-terms.js`) the
// business/event phrases use -- so the repo proves what it forbids without ever writing a name.
//
// The two input dumps are NOT committed (they are ~10 MB and are the operator's scratch input); only
// this script, the digest and the stop list are. Usage:
//
//   node tools/real-life-lint/build-places.js \
//     --cities .lane-briefs/inputs/cities15000.txt \
//     --admin1 .lane-briefs/inputs/admin1CodesASCII.txt \
//     --out    tools/real-life-lint/places.digest.json
//
//   node tools/real-life-lint/build-places.js --stop-add "<name>" --reason "<why not a place>"
//
// cities15000.txt columns (tab-separated): 0 geonameid, 1 name, 2 asciiname, 8 country code,
//   14 population.
// admin1CodesASCII.txt columns (tab-separated): 0 `CC.code`, 1 name, 2 asciiname, 3 geonameid.
//
// Filter: cities with population >= 1,000,000 (both `name` and `asciiname`, deduped) plus every
// admin-1 name and asciiname for the countries US, CA, GB, AU and IN. A name of 1..3 tokens is
// stored (both the space-joined and concatenated spelling); a longer name is counted as skipped.
// The digest keeps one salt, carried forward on rebuild, and prints counts only -- never a name.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hashedTerms = require('../privacy/hashed-terms.js');

const SOURCE_CITIES = 'https://download.geonames.org/export/dump/cities15000.zip';
const SOURCE_ADMIN1 = 'https://download.geonames.org/export/dump/admin1CodesASCII.txt';
const LICENCE = 'CC-BY 4.0 (GeoNames, https://www.geonames.org/)';
const MIN_POPULATION = 1_000_000;
const ADMIN1_COUNTRIES = new Set(['US', 'CA', 'GB', 'AU', 'IN']);
const MIN_REASON = 20;
const SALT_RE = /^[a-f0-9]{16,}$/;
const HERE = __dirname;
const DEFAULT_OUT = path.join(HERE, 'places.digest.json');
const DEFAULT_STOP = path.join(HERE, 'places-stop.txt');

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { cities: null, admin1: null, out: null, stop: null, stopAdd: null, reason: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i += 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      return value;
    };
    if (arg === '--cities') opts.cities = next();
    else if (arg === '--admin1') opts.admin1 = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--stop') opts.stop = next();
    else if (arg === '--stop-add') opts.stopAdd = next();
    else if (arg === '--reason') opts.reason = next();
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`unknown argument ${arg}`);
  }
  return opts;
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/);
}

/** City names (name + asciiname) whose population column is >= MIN_POPULATION. */
function cityNames(lines) {
  const names = new Set();
  for (const line of lines) {
    if (line === '' || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 15) continue;
    const population = Number(cols[14]);
    if (!Number.isFinite(population) || population < MIN_POPULATION) continue;
    for (const field of [cols[1], cols[2]]) {
      const name = (field || '').trim();
      if (name !== '') names.add(name);
    }
  }
  return names;
}

/** Admin-1 names (name + asciiname) for ADMIN1_COUNTRIES. */
function admin1Names(lines) {
  const names = new Set();
  for (const line of lines) {
    if (line === '' || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    const country = (cols[0] || '').split('.')[0];
    if (!ADMIN1_COUNTRIES.has(country)) continue;
    for (const field of [cols[1], cols[2]]) {
      const name = (field || '').trim();
      if (name !== '') names.add(name);
    }
  }
  return names;
}

/** FNV-1a over UTF-16 code units, 32-bit. The same function scans the tree; a mismatch only costs
 * an extra sha256 (a false positive), never a missed match (the digest is the source of truth). */
function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Continue an FNV-1a state through `str`, so a scan seeds a digest once with `fnv1a32(salt)` and
 * extends it per form with no `salt + form` string built (`fnvContinue(fnv1a32(a), b) === fnv1a32(a+b)`). */
function fnvContinue(state, str) {
  let h = state >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The salt to use: the existing file's, carried forward, or a fresh one. Rebuild stays byte-stable. */
function carriedSalt(out) {
  if (fs.existsSync(out)) {
    try {
      const raw = JSON.parse(fs.readFileSync(out, 'utf8'));
      if (raw && typeof raw.salt === 'string' && SALT_RE.test(raw.salt)) return raw.salt;
    } catch { /* unreadable/invalid: a fresh salt */ }
  }
  return crypto.randomBytes(32).toString('hex');
}

/** The derived scan header for a phrase/name list: an FNV pre-filter over every spelling, a
 * `starters` set of FNV(salt + first-token) so a scan skips a position that starts no term without
 * hashing longer windows, and the token/char window bounds. All are salted-hash values over a public
 * salt, so they leak no more than the sha256 list they guard; no term is written. */
function digestHeader(salt, phrases, termCount) {
  let minTokens = Infinity;
  let maxTokens = 0;
  let minChars = Infinity;
  let maxChars = 0;
  const fnv = new Set();
  const starters = new Set();
  for (const phrase of phrases) {
    const tokens = hashedTerms.tokensOf(phrase);
    if (tokens.length === 0 || tokens.length > hashedTerms.MAX_NGRAM) continue;
    minTokens = Math.min(minTokens, tokens.length);
    maxTokens = Math.max(maxTokens, tokens.length);
    for (const form of hashedTerms.windowForms(tokens)) {
      minChars = Math.min(minChars, form.length);
      maxChars = Math.max(maxChars, form.length);
      fnv.add(fnv1a32(salt + form));
    }
    starters.add(fnv1a32(salt + tokens[0]));
    starters.add(fnv1a32(salt + tokens.join('')));
  }
  if (minTokens === Infinity) { minTokens = 1; maxTokens = 0; minChars = 0; maxChars = 0; }
  return {
    version: 1,
    salt,
    termCount,
    minTokens,
    maxTokens,
    minChars,
    maxChars,
    fnv: [...fnv].sort((a, b) => a - b),
    starters: [...starters].sort((a, b) => a - b),
  };
}

/** The places digest header: the derived scan header plus the GeoNames provenance fields. */
function headerFor(salt, names, termCount) {
  return {
    ...digestHeader(salt, names, termCount),
    class: 'place',
    source: [SOURCE_CITIES, SOURCE_ADMIN1],
    licence: LICENCE,
    filter: `cities with population >= ${MIN_POPULATION} (name and asciiname) plus admin-1 names for ${[...ADMIN1_COUNTRIES].join(', ')}`,
    built: new Date().toISOString().slice(0, 10),
  };
}

function build(opts, io) {
  let names;
  try {
    names = cityNames(readLines(opts.cities));
    for (const name of admin1Names(readLines(opts.admin1))) names.add(name);
  } catch (error) {
    io.error(`[build-places] could not read input: ${error.message}\n`);
    return 2;
  }
  const out = opts.out;
  const salt = carriedSalt(out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify({ version: 1, salt, terms: [] }, null, 2)}\n`);
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let summary;
  try {
    summary = hashedTerms.addPhrases({ dataPath: out, klass: 'place', phrases: sorted });
  } catch (error) {
    io.error(`[build-places] could not write the digest: ${error.message}\n`);
    return 2;
  }
  const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
  const header = headerFor(salt, sorted, summary.total);
  const merged = { ...header, terms: doc.terms };
  fs.writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`);
  // Counts only -- never a name.
  io.write(`[build-places] wrote ${summary.total} name(s) to ${path.basename(out)} (${summary.skipped} skipped as >${hashedTerms.MAX_NGRAM} tokens)\n`);
  return 0;
}

/** Append the digest of one stop name (both spellings) to the stop list. Never prints the name. */
function stopAdd(opts, io) {
  const out = opts.out || DEFAULT_OUT;
  const stop = opts.stop || (opts.out ? path.join(path.dirname(path.resolve(opts.out)), 'places-stop.txt') : DEFAULT_STOP);
  const name = String(opts.stopAdd);
  const reason = String(opts.reason === null || opts.reason === undefined ? '' : opts.reason).trim();
  let salt;
  try {
    const raw = JSON.parse(fs.readFileSync(out, 'utf8'));
    if (!raw || typeof raw.salt !== 'string' || !SALT_RE.test(raw.salt)) throw new Error('no valid salt');
    salt = raw.salt;
  } catch (error) {
    io.error(`[build-places] --stop-add needs a readable digest at ${path.basename(out)} (${error.message})\n`);
    return 2;
  }
  const tokens = hashedTerms.tokensOf(name);
  if (tokens.length === 0 || tokens.length > hashedTerms.MAX_NGRAM) {
    io.error(`[build-places] --stop-add name normalises to ${tokens.length} token(s); expected 1..${hashedTerms.MAX_NGRAM}\n`);
    return 2;
  }
  if (reason.length < MIN_REASON) {
    io.error(`[build-places] --stop-add needs --reason of at least ${MIN_REASON} characters\n`);
    return 2;
  }
  // The reason must not spell the name it stops (it would defeat the digest).
  if (reason.toLowerCase().includes(name.toLowerCase())) {
    io.error('[build-places] --stop-add reason may not contain the name\n');
    return 2;
  }
  const digests = hashedTerms.windowForms(tokens).map((form) => hashedTerms.digestOf(salt, form));
  let text = '';
  try {
    text = fs.existsSync(stop) ? fs.readFileSync(stop, 'utf8') : '';
  } catch (error) {
    io.error(`[build-places] could not read the stop list: ${error.message}\n`);
    return 2;
  }
  const lines = text.split(/\r?\n/);
  const present = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    present.add(line.split('\t')[0].trim());
  }
  const fresh = digests.filter((digest) => !present.has(digest));
  if (fresh.length === 0) {
    io.write('[build-places] --stop-add: already present (0 added)\n');
    return 0;
  }
  let body = text.endsWith('\n') || text === '' ? text : `${text}\n`;
  for (const digest of fresh) body += `${digest}\t${reason}\n`;
  fs.mkdirSync(path.dirname(stop), { recursive: true });
  fs.writeFileSync(stop, body);
  io.write(`[build-places] --stop-add: added ${fresh.length} stop digest(s)\n`);
  return 0;
}

function main(argv, io = { write: (t) => process.stdout.write(t), error: (t) => process.stderr.write(t) }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.error(`[build-places] ${error.message}\n`);
    return 2;
  }
  if (opts.help) {
    io.write('usage: node tools/real-life-lint/build-places.js --cities FILE --admin1 FILE --out FILE\n'
      + '       node tools/real-life-lint/build-places.js --stop-add NAME --reason TEXT [--out FILE] [--stop FILE]\n');
    return 0;
  }
  if (opts.stopAdd !== null) return stopAdd(opts, io);
  for (const key of ['cities', 'admin1', 'out']) {
    if (typeof opts[key] !== 'string' || opts[key] === '') {
      io.error(`[build-places] missing --${key}\n`);
      return 2;
    }
  }
  return build(opts, io);
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { cityNames, admin1Names, fnv1a32, fnvContinue, digestHeader, headerFor, main };
