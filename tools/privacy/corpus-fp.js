'use strict';

// tools/privacy/corpus-fp.js — the private-corpus fingerprint check.
//
// A fingerprint set is built out of band from text that must never leave the machine: the builder
// folds and tokenises that text, hashes every 8-token shingle with a per-machine HMAC key, winnows
// the hashes, and writes only the surviving 16-hex fingerprints to a private file next to the key.
// The text itself is never stored here, never shipped and never printed. This module reads the
// fingerprint file, recomputes the shingle hashes of the text it scans, and groups the shingles
// whose fingerprints are in the set into clusters. A finding carries a line, the rule name, the
// number of matched shingles in its cluster and that cluster's tier, and nothing else.
//
// UNMEASURED IS NEVER PASS. With no fingerprint file, no key, a file that is not the expected
// schema, or a key whose id does not match the file, `load` returns `{ok:false, reason}` and the
// caller keeps the check unmeasured rather than reporting the text clean.
//
// TOKENISER. The scan side tokenises exactly as the builder must, byte for byte: NFKC-fold, drop
// the zero-width characters that render as nothing (U+200B..U+200D, U+2060, U+FEFF), lower-case,
// split on runs of characters that are neither a letter nor a number, and keep every non-empty
// token together with the 1-based line it came from. A divergence here would silently change every
// fingerprint and the check would stop matching without saying so.
//
// FINGERPRINT. The fingerprint of an 8-token shingle is the first 16 hex characters of
// HMAC-SHA256(key, tokens.join(' ')). The scan computes EVERY shingle — it does not winnow on the
// query side — and looks each one up in the loaded set. Because the builder keeps only the winnowed
// subset, a shared run's surviving fingerprints need not be adjacent, so the scan clusters hits
// instead of demanding consecutive ones: a hit joins the current cluster while its start token index
// is within K tokens of the previous hit's start, and a wider gap opens a new cluster. One finding
// is reported per cluster, `{line, rule, run, tier}`. Winnowing with a window of four keeps roughly
// two fifths of the builder's hashes while still storing at least one hash of any run the two texts
// share: any shared run of w+k−1 = 11 tokens or more always yields a finding.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CHECK_ID = 'corpus-fp';
const RULE_ID = 'corpus-fp';
/** Shingle length in tokens. */
const K = 8;
/** Winnowing window length in shingle hashes (builder side; how many hashes survive). */
const W = 4;
const SCHEMA_VERSION = 1;
const FP_RE = /^[0-9a-f]{16}$/;
const KEY_HEX_RE = /^[0-9a-f]{64}$/;
// `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/privacy/`, the directory the engine keeps its private
// files in. The leading-dot names keep these files out of the installed-policy `*.json` reader.
const PRIVACY_CONFIG_PARTS = ['ctm-memda', 'privacy'];
const FP_FILE_NAME = '.corpus-fp.json';
const KEY_FILE_NAME = '.corpus-key';
/** The zero-width characters the tokeniser drops: they render as nothing and must not split a word. */
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/u;

/**
 * The default path of the private fingerprint file:
 * `${XDG_CONFIG_HOME:-<home>/.config}/ctm-memda/privacy/.corpus-fp.json`. An empty or whitespace
 * XDG_CONFIG_HOME means "unset" (the XDG spec), never the filesystem root. `env`/`homeDir` are
 * injectable so a test never reads the owner's real config directory. Evaluated per call.
 */
function defaultPath({ env = process.env, homeDir = os.homedir() } = {}) {
  const xdg = env && typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const configHome = xdg === '' ? path.join(homeDir, '.config') : path.resolve(xdg);
  return path.join(configHome, ...PRIVACY_CONFIG_PARTS, FP_FILE_NAME);
}

/** The key file that sits beside a fingerprint file. */
function keyPath(file = defaultPath()) {
  return path.join(path.dirname(file), KEY_FILE_NAME);
}

/**
 * The tokens of `text`, each with the 1-based line it came from. NFKC, drop zero-width characters,
 * lower-case, split on runs of non-letter/non-number, drop empties. Splitting line by line keeps the
 * line number and yields the same token sequence as splitting the whole text once, because a line
 * break is itself a split character.
 */
function tokenize(text) {
  const src = text === undefined || text === null ? '' : String(text);
  const tokens = [];
  const lines = src.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const folded = lines[index].normalize('NFKC').replace(ZERO_WIDTH_RE, '').toLowerCase();
    for (const value of folded.split(TOKEN_SPLIT_RE)) {
      if (value !== '') tokens.push({ value, line: index + 1 });
    }
  }
  return tokens;
}

/** A 32-byte key Buffer from a Buffer or a 64-character lowercase-hex string. */
function toKeyBuffer(key) {
  if (Buffer.isBuffer(key)) return key;
  if (typeof key === 'string' && KEY_HEX_RE.test(key.trim())) return Buffer.from(key.trim(), 'hex');
  throw new Error('corpus-fp: the key must be a Buffer or 64 lowercase-hex characters');
}

/** The first 16 hex characters of HMAC-SHA256(key, message). */
function fingerprintOf(keyBuffer, message) {
  return crypto.createHmac('sha256', keyBuffer).update(message).digest('hex').slice(0, 16);
}

/** Every 8-token shingle of `tokens` as `{fp, tokenStart, tokenEnd}` (token indices, inclusive). */
function shinglesOf(tokens, keyBuffer) {
  const out = [];
  for (let start = 0; start + K <= tokens.length; start += 1) {
    const message = tokens.slice(start, start + K).map((token) => token.value).join(' ');
    out.push({ fp: fingerprintOf(keyBuffer, message), tokenStart: start, tokenEnd: start + K - 1 });
  }
  return out;
}

/** Every 8-token shingle fingerprint of `text`, in order. */
function fingerprints(text, key) {
  return shinglesOf(tokenize(text), toKeyBuffer(key));
}

/** Validate one parsed fingerprint document; returns the fields the check uses, or null. */
function validateDoc(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== SCHEMA_VERSION) return null;
  if (raw.k !== K || raw.w !== W) return null;
  if (typeof raw.keyId !== 'string') return null;
  if (!Array.isArray(raw.fps)) return null;
  for (const fp of raw.fps) if (typeof fp !== 'string' || !FP_RE.test(fp)) return null;
  return { keyId: raw.keyId, fps: raw.fps };
}

/**
 * Read and validate the fingerprint file and the key beside it. Returns
 * `{ok:true, set:Set<string>, keyId, key:Buffer}` or `{ok:false, reason}` where reason is one of
 * `'absent'` (the fingerprint file or the key file is missing), `'corrupt'` (unreadable, not valid
 * JSON, not schema 1, a malformed fingerprint or a malformed key) or `'key-mismatch'` (the file's
 * keyId is not the id of the key). The caller must treat every `{ok:false}` as unmeasured.
 */
function load(file = defaultPath(), { keyFile = keyPath(file) } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: error && error.code === 'ENOENT' ? 'absent' : 'corrupt' };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'corrupt' };
  }
  const doc = validateDoc(raw);
  if (doc === null) return { ok: false, reason: 'corrupt' };

  let keyText;
  try {
    keyText = fs.readFileSync(keyFile, 'utf8');
  } catch (error) {
    return { ok: false, reason: error && error.code === 'ENOENT' ? 'absent' : 'corrupt' };
  }
  const keyHex = keyText.trim();
  if (!KEY_HEX_RE.test(keyHex)) return { ok: false, reason: 'corrupt' };
  const key = Buffer.from(keyHex, 'hex');
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
  if (doc.keyId !== keyId) return { ok: false, reason: 'key-mismatch' };
  return { ok: true, set: new Set(doc.fps), keyId, key };
}

/** One finding for a cluster: its first shingle's line, the matched count and the tier. */
function findingOf(tokens, tokenStart, run) {
  return { line: tokens[tokenStart].line, rule: RULE_ID, run, tier: run >= 2 ? 'block' : 'rank' };
}

/**
 * Every finding in `text`: one per cluster of shingles whose fingerprint is in `loaded.set`,
 * reported at the line of the cluster's first token. A hit joins the current cluster while its
 * start token index is within K of the previous hit's start; a wider gap opens a new cluster. A
 * finding is value-free — `{line, rule, run, tier}` only, where `tier` is `'block'` for two or more
 * matched shingles and `'rank'` for a lone one.
 */
function scanText(text, loaded, key = loaded && loaded.key) {
  const set = loaded && loaded.set;
  if (!(set instanceof Set)) return [];
  const tokens = tokenize(text);
  const shingles = shinglesOf(tokens, toKeyBuffer(key));
  const findings = [];
  let clusterStart = -1;
  let clusterRun = 0;
  let lastStart = -1;
  for (let index = 0; index < shingles.length; index += 1) {
    if (!set.has(shingles[index].fp)) continue;
    const start = shingles[index].tokenStart;
    if (clusterRun > 0 && start - lastStart <= K) {
      clusterRun += 1;
    } else {
      if (clusterRun > 0) findings.push(findingOf(tokens, clusterStart, clusterRun));
      clusterStart = start;
      clusterRun = 1;
    }
    lastStart = start;
  }
  if (clusterRun > 0) findings.push(findingOf(tokens, clusterStart, clusterRun));
  return findings;
}

module.exports = {
  CHECK_ID, RULE_ID, K, W, defaultPath, keyPath, tokenize, fingerprints, load, scanText,
};
