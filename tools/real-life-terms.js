#!/usr/bin/env node
'use strict';

// real-life-terms — the PRIVATE term source for the `private` family of tools/real-life-lint.js.
//
// The owner keeps a seventh family OUTSIDE the repository: real names, their location, personal
// events, employer, code names and business terms. None of it is ever committed — not the term, not a
// digest of a term, not a per-term count. The terms live in a hashed-term file on the owner's machine
// and are read at CHECK time by the lint. This tool is the only writer.
//
// The file format is EXACTLY tools/privacy/hashed-terms.js's (`{version:1, salt, terms:[...]}`), built
// with that module's own helpers (`addPhrases`, `tokensOf`, `windowForms`, `digestOf`); there is no
// second hashing implementation. Only counts are ever printed.
//
//   node tools/real-life-terms.js refresh [--memda-people] [--seed CLASS=FILE ...] [--out PATH]
//   node tools/real-life-terms.js status  [--out PATH]
//
// Default --out: `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/real-life/.terms.json` (file mode 0600, dir
// 0700). A refresh carries the salt forward, so the same seeds give byte-identical output.
//
// CLASSES: person | place | event | org | codename | business. A `person` entry is a full-name form
// (2-3 tokens); a single-token entry is admitted only for org|codename|place and only when that token
// is at least SINGLE_TOKEN_MIN characters (a short token is a substring of ordinary text).
//
// `--memda-people` reads the people names from Memda over the MCP HTTP endpoint (env MEMDA_URL,
// default http://127.0.0.1:3457/mcp, bearer env MEMDA_API_TOKEN). The transport is INJECTABLE so a test
// never contacts a live port; an unreachable source exits 2 and writes no file. A source that ANSWERS
// with 0 people prints one warning naming its coverage state and still exits 0 (the person class is
// simply empty; that is not a failure).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const hashedTerms = require('./privacy/hashed-terms.js');
// The owner-only file/dir primitives live behind the platform seam, never spelled raw here
// (platform-seam-lint patterns 5 and 6): `ensurePrivateRootSync` is mkdir -p + owner-only on POSIX and an
// ACL on win32, and `OWNER_FILE_MODE` is the seam's owner-only FILE mode.
const { OWNER_FILE_MODE, chmodPortable, ensurePrivateRootSync } = require('../packages/shared/platform/secure-fs.js');

const CLASSES = ['person', 'place', 'event', 'org', 'codename', 'business'];
const SINGLE_TOKEN_CLASSES = new Set(['org', 'codename', 'place']);
const SINGLE_TOKEN_MIN = 5;
const CONFIG_PARTS = ['ctm-memda', 'real-life'];
const FILE_NAME = '.terms.json';
const SALT_RE = /^[0-9a-f]{16,}$/;
const DEFAULT_MEMDA_URL = 'http://127.0.0.1:3457/mcp';

class UsageError extends Error {}

/**
 * The default path of the private terms file: `${XDG_CONFIG_HOME:-<home>/.config}/ctm-memda/real-life/`
 * `.terms.json`. An empty/whitespace XDG_CONFIG_HOME means "unset" (the XDG spec), never the root.
 * `env`/`homeDir` are injectable so a test never reads the owner's real config directory.
 */
function defaultTermsPath({ env = process.env, homeDir = os.homedir() } = {}) {
  const xdg = env && typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const configHome = xdg === '' ? path.join(homeDir, '.config') : path.resolve(xdg);
  return path.join(configHome, ...CONFIG_PARTS, FILE_NAME);
}

/** The non-empty, trimmed, non-comment lines of a seed file: one term per line. */
function readSeedFile(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/** Does `phrase` belong in the private list under `klass`? Counts only the normalised tokens. */
function eligible(klass, phrase) {
  const tokens = hashedTerms.tokensOf(phrase);
  if (tokens.length === 0 || tokens.length > hashedTerms.MAX_NGRAM) return false;
  if (tokens.length === 1) {
    if (!SINGLE_TOKEN_CLASSES.has(klass)) return false;
    return tokens[0].length >= SINGLE_TOKEN_MIN;
  }
  return true;
}

/**
 * Read the People names from the Memda MCP HTTP endpoint (`tools/call` name `list_people`).
 * @returns {Promise<{names: string[], complete: boolean}>} the names, and whether the reader declared
 *   its own coverage complete. `list_people` is a DERIVED-coverage reader: its result carries
 *   `coverage.complete`. An absent coverage is reported `false` (unknown), never assumed complete.
 */
async function fetchMemdaPeople({ url, token, fetch: fetchImpl, limit = 200 } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('no fetch available');
  const endpoint = url || process.env.MEMDA_URL || DEFAULT_MEMDA_URL;
  const bearer = token === undefined ? process.env.MEMDA_API_TOKEN : token;
  const res = await doFetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_people', arguments: { limit } },
    }),
  });
  if (!res || typeof res.status !== 'number' || res.status !== 200) {
    throw new Error(`memda list_people: status ${res && res.status}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('memda list_people: response is not JSON');
  }
  if (body && body.error) throw new Error(`memda list_people: ${(body.error && body.error.code) || 'error'}`);
  const payload = extractToolPayload(body);
  const rows = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.people) ? payload.people : []);
  const names = rows
    .map((row) => (row && typeof row === 'object' ? row.name : row))
    .filter((name) => typeof name === 'string' && name.trim() !== '');
  const complete = Boolean(payload && payload.coverage && payload.coverage.complete === true);
  return { names, complete };
}

/** The tool result payload of a JSON-RPC envelope: `structuredContent`, else the JSON of a text item. */
function extractToolPayload(body) {
  const result = body && body.result;
  if (!result || typeof result !== 'object') return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    if (item && item.type === 'text' && typeof item.text === 'string') {
      try {
        return JSON.parse(item.text);
      } catch { /* expected: a non-JSON text item carries no tool payload */ }
    }
  }
  return null;
}

/** The salt to use: the existing file's, carried forward, or a fresh random one. */
function carriedSalt(out) {
  if (fs.existsSync(out)) {
    try {
      const raw = JSON.parse(fs.readFileSync(out, 'utf8'));
      if (raw && typeof raw.salt === 'string' && SALT_RE.test(raw.salt)) return raw.salt;
    } catch { /* expected: an unreadable/invalid file is rebuilt from a fresh salt */ }
  }
  return crypto.randomBytes(32).toString('hex');
}

/** Tighten the written terms file to the seam's owner-only mode (a later `addPhrases` rewrite may loosen it). */
function hardenTermsFile(file) {
  try {
    chmodPortable(file, OWNER_FILE_MODE);
  } catch { /* expected: a filesystem without owner-only modes is not fatal */ }
}

/**
 * `refresh`: gather seeds (and Memda people), fold them into the hashed-term file, print counts only.
 * @returns {Promise<number>} exit code
 */
async function refresh(opts, io, deps = {}) {
  const out = opts.out ? path.resolve(opts.out) : defaultTermsPath();
  const isDefault = opts.out === null || opts.out === undefined;
  const byClass = new Map();
  const add = (klass, terms) => {
    if (!byClass.has(klass)) byClass.set(klass, new Set());
    const set = byClass.get(klass);
    for (const term of terms) if (eligible(klass, term)) set.add(term);
  };

  for (const [klass, file] of opts.seeds) {
    let terms;
    try {
      terms = readSeedFile(file);
    } catch (error) {
      io.error(`[real-life-terms] could not read the ${klass} seed: ${(error && (error.code || error.name)) || 'unreadable'}\n`);
      return 2;
    }
    add(klass, terms);
  }

  if (opts.memdaPeople) {
    let people;
    try {
      people = await fetchMemdaPeople({ fetch: deps.fetch, url: deps.memdaUrl, token: deps.token });
    } catch (error) {
      io.error(`[real-life-terms] could not read people from Memda: ${(error && error.message) || 'unreachable'}\n`);
      return 2;
    }
    // An answering-but-empty source is a real coverage state worth surfacing, not a failure: the
    // person class stays empty and the exit code is unaffected.
    if (people.names.length === 0) {
      io.error(`[real-life-terms] warning: memda returned 0 people (coverage complete=${people.complete}); person class is empty\n`);
    }
    add('person', people.names);
  }

  const salt = carriedSalt(out);
  const dir = path.dirname(out);
  try {
    ensurePrivateRootSync(dir);
    if (isDefault) ensurePrivateRootSync(path.dirname(dir));
    fs.writeFileSync(out, `${JSON.stringify({ version: 1, salt, terms: [] }, null, 2)}\n`, { mode: OWNER_FILE_MODE });
  } catch (error) {
    io.error(`[real-life-terms] could not write the terms file: ${(error && error.message) || 'unwritable'}\n`);
    return 2;
  }

  const counts = {};
  for (const klass of CLASSES) {
    const phrases = [...(byClass.get(klass) || [])].sort();
    counts[klass] = phrases.length;
    if (phrases.length) hashedTerms.addPhrases({ dataPath: out, klass, phrases });
  }
  hardenTermsFile(out);
  io.write(`[real-life-terms] refresh: ${CLASSES.map((k) => `${k}=${counts[k]}`).join(' ')} -> ${out}\n`);
  return 0;
}

/** `status`: print the path, per-class counts and mtime; never a term. */
function status(opts, io) {
  const out = opts.out ? path.resolve(opts.out) : defaultTermsPath();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch {
    io.write(`[real-life-terms] status: no readable terms file at ${out}\n`);
    return 0;
  }
  let doc;
  try {
    doc = hashedTerms.parseDoc(raw, 'the private terms file');
  } catch (error) {
    io.error(`[real-life-terms] status: ${(error && error.message) || 'unreadable'}\n`);
    return 2;
  }
  const counts = {};
  for (const klass of CLASSES) counts[klass] = 0;
  for (const term of doc.terms) counts[term.class] = (counts[term.class] || 0) + 1;
  let mtime = 'unknown';
  try {
    mtime = fs.statSync(out).mtime.toISOString();
  } catch { /* expected: a stat failure leaves the mtime unknown */ }
  io.write(`[real-life-terms] status: ${CLASSES.map((k) => `${k}=${counts[k]}`).join(' ')} mtime=${mtime} ${out}\n`);
  return 0;
}

const USAGE = 'usage: node tools/real-life-terms.js refresh [--memda-people] [--seed CLASS=FILE ...] [--out PATH]\n'
  + '       node tools/real-life-terms.js status [--out PATH]\n';

function parseArgs(argv) {
  const opts = { command: null, seeds: [], out: null, memdaPeople: false, memdaUrl: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === 'refresh' || arg === 'status') opts.command = arg;
    else if (arg === '--memda-people') opts.memdaPeople = true;
    else if (arg === '--seed') {
      const value = argv[i += 1];
      if (value === undefined) throw new UsageError('--seed needs CLASS=FILE');
      opts.seeds.push(parseSeed(value));
    } else if (arg.startsWith('--seed=')) opts.seeds.push(parseSeed(arg.slice('--seed='.length)));
    else if (arg === '--out') { opts.out = argv[i += 1]; if (opts.out === undefined) throw new UsageError('--out needs a value'); }
    else if (arg === '--memda-url') { opts.memdaUrl = argv[i += 1]; if (opts.memdaUrl === undefined) throw new UsageError('--memda-url needs a value'); }
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`unknown argument ${arg}`);
  }
  return opts;
}

function parseSeed(spec) {
  const eq = String(spec).indexOf('=');
  if (eq <= 0) throw new UsageError(`--seed needs CLASS=FILE (got ${eq < 0 ? 'no =' : 'an empty class'})`);
  const klass = spec.slice(0, eq).trim();
  const file = spec.slice(eq + 1);
  if (!CLASSES.includes(klass)) throw new UsageError(`--seed class must be one of ${CLASSES.join(', ')}`);
  if (file === '') throw new UsageError('--seed needs a FILE');
  return [klass, file];
}

async function run(argv, io = { write: (t) => process.stdout.write(t), error: (t) => process.stderr.write(t) }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.error(`[real-life-terms] ${error.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help || opts.command === null) {
    io.write(USAGE);
    return opts.help ? 0 : 2;
  }
  if (opts.command === 'status') return status(opts, io);
  return refresh(opts, io, deps);
}

if (require.main === module) {
  run(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`[real-life-terms] ${error instanceof Error ? error.message : error}\n`);
      process.exitCode = 2;
    });
}

module.exports = {
  run, refresh, status, fetchMemdaPeople, extractToolPayload, defaultTermsPath,
  readSeedFile, eligible, parseArgs, CLASSES, SINGLE_TOKEN_MIN, DEFAULT_MEMDA_URL,
};
