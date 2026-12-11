'use strict';

// Resolves Google's PUBLISHED gemini-cli installed-app OAuth client id/secret at run
// time, so no copy of the pair ships in source. Resolution order:
//
//   1. the OWNER build's overlay, `<config dir>/overlays/<layer>/gemini-cli-oauth-client.json`
//      -- the same published pair, routed to the `personal` destination by
//      the export routing registry (rule owner-feature-defaults), so the exported build carries
//      none of it;
//   2. GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET, an explicit override (owner
//      build or CI) -- carried over from the resolver this file was flowed back from;
//   3. the locally installed Gemini CLI package, parsed with a regex and NEVER executed;
//   else UNAVAILABLE_MESSAGE is thrown.
//
// The pair is public by design: it ships inside the `@google/gemini-cli` bundle, and
// gemini-cli itself posts it to Google's token endpoint to refresh the OAuth token that the
// user's OWN `gemini` CLI created in `~/.gemini/oauth_creds.json`. It is not an owner
// credential and grants nothing the user could not re-derive by unpacking the published npm
// package. It is used ONLY to refresh a token the user's own gemini-cli obtained -- never to
// mint a new grant. The overlay VALUE is allowlisted BY EXACT VALUE in
// tools/check-private-data.js, and ONLY at that path: a second copy anywhere else, or any
// other secret of the same shape, is a scanner failure.
//
// Callers resolve at the point of use (never at module load), so a tree with no client to
// resolve still loads every module and reports UNAVAILABLE_MESSAGE through its own degrade
// path. Dependency-free.
//
// Branch 3 -- reading and parsing the LOCALLY INSTALLED
// `@google/gemini-cli` package to lift its OAuth client pair -- is a runtime dependency on
// ANOTHER application's published client identity, not a Memda-registered one. That dependency is
// documented (see docs/site/guides/configuration.md) and DEFAULT-ON, because a `gemini_cli` user
// already relies on it; an operator who does not want Memda to read another application's client
// pair can turn it OFF with MEMDA_GEMINI_CLI_OAUTH set to a falsy token (0/false/no/off). Branches
// 1 (the owner build's own overlay) and 2 (an explicit GEMINI_OAUTH_CLIENT_ID/SECRET the operator
// supplies) are themselves explicit configuration and are never gated by this flag.

const fs = require('fs');
const os = require('os');
const path = require('path');

const UNAVAILABLE_MESSAGE =
  'Gemini CLI OAuth refresh unavailable: install Gemini CLI (npm i -g @google/gemini-cli), or '
  + 'set GEMINI_OAUTH_CLIENT_ID and GEMINI_OAUTH_CLIENT_SECRET';

// Thrown in place of UNAVAILABLE_MESSAGE when the operator has turned the installed-CLI read off.
// It names the flag, so the refusal is actionable rather than looking like "Gemini CLI is missing".
const DISABLED_MESSAGE =
  'Gemini CLI OAuth refresh unavailable: reading the installed Gemini CLI\'s client pair is disabled '
  + 'by MEMDA_GEMINI_CLI_OAUTH; unset it (or set it to 1) to read the installed Gemini CLI, or set '
  + 'GEMINI_OAUTH_CLIENT_ID and GEMINI_OAUTH_CLIENT_SECRET';

// The flag that turns the installed-CLI read (branch 3) OFF. Read from
// the injected `env` (default `process.env`), never `process.env` directly, so a test drives it
// without touching the real environment and the raw-read lint is unaffected. Unset keeps today's
// behaviour (the read happens); a falsy token (matching lib/env-flags.js: `0/false/no/off`) disables
// it. Any other value -- including a truthy token like `1` -- leaves it enabled.
const OAUTH_FLAG = 'MEMDA_GEMINI_CLI_OAUTH';
const FLAG_FALSY = new Set(['0', 'false', 'no', 'off']);

function _installedCliReadEnabled(env) {
  const raw = env ? env[OAUTH_FLAG] : undefined;
  if (raw === undefined || raw === null) return true;
  return !FLAG_FALSY.has(String(raw).trim().toLowerCase());
}

// The owner build's copy of the published pair is overlay DATA, read through the
// one overlay reader from `<config dir>/overlays/<layer>/gemini-cli-oauth-client.json` (personal,
// then company) — never from a file beside this source. The exported build has no
// such overlay and resolves the user's installed gemini CLI instead; an overlay with no
// clientId/clientSecret pair resolves to nothing (`_overlayPair({})` is null).
const { readOverlay } = require('./overlays');
const OWNER_CLIENT = readOverlay('gemini-cli-oauth-client');

const ID_RE = /\b(\d{6,}-[a-z0-9]+\.apps\.googleusercontent\.com)\b/;
const SECRET_RE = /\b(GOCSPX-[A-Za-z0-9_-]{10,})\b/;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

let _cache; // undefined = not resolved yet

// A resolve source is {clientId, clientSecret} or nothing: a file that exists but carries only
// one half is not a client, and the caller has to be told so rather than handed a broken pair.
function _pair(id, secret, source) {
  const clientId = String(id || '').trim();
  const clientSecret = String(secret || '').trim();
  return clientId && clientSecret ? { clientId, clientSecret, source } : null;
}

function _overlayPair(overlay) {
  if (!overlay || typeof overlay !== 'object') return null;
  return _pair(overlay.clientId, overlay.clientSecret, 'owner-overlay');
}

function _safeStat(p) {
  try { return fs.statSync(p); } catch { /* expected: candidate path may not exist */ return null; }
}

function _listJs(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs')).map((f) => path.join(dir, f));
  } catch { /* expected: candidate dir may not exist */ return []; }
}

function _globalRoots(env, home) {
  const roots = [];
  const add = (p) => { if (p) roots.push(p); };
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const bin = path.join(dir, 'gemini');
    if (!_safeStat(bin)) continue;
    try {
      const real = fs.realpathSync(bin);
      let cur = path.dirname(real);
      for (let i = 0; i < 6; i++) { add(cur); cur = path.dirname(cur); }
    } catch { /* expected: broken symlink */ }
    add(path.join(dir, '..', 'lib', 'node_modules', '@google', 'gemini-cli'));
  }
  if (env.npm_config_prefix) add(path.join(env.npm_config_prefix, 'lib', 'node_modules', '@google', 'gemini-cli'));
  for (const prefix of ['/opt/homebrew', '/usr/local', '/usr', path.join(home, '.npm-global'), path.join(home, '.local')]) {
    add(path.join(prefix, 'lib', 'node_modules', '@google', 'gemini-cli'));
  }
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  try {
    for (const v of fs.readdirSync(nvm)) add(path.join(nvm, v, 'lib', 'node_modules', '@google', 'gemini-cli'));
  } catch { /* expected: nvm not installed */ }
  return roots;
}

function _candidateFiles(root) {
  const files = [];
  files.push(...(_listJs(path.join(root, 'bundle'))));
  for (const core of [
    path.join(root, 'node_modules', '@google', 'gemini-cli-core'),
    path.join(root, '..', 'gemini-cli-core'),
    root,
  ]) {
    files.push(path.join(core, 'dist', 'src', 'code_assist', 'oauth2.js'));
  }
  return files;
}

// The extraction site: lifts the OAuth client id/secret out of a locally installed
// `@google/gemini-cli` file. This is the Gemini CLI's own published client identity, NOT a
// Memda-registered one, and it is read ONLY on the default-enabled installed-CLI path of
// resolveGeminiCliOAuthClient (skipped entirely when MEMDA_GEMINI_CLI_OAUTH is falsy). The file is
// parsed, never executed.
function _parseFile(file) {
  const st = _safeStat(file);
  if (!st || !st.isFile() || st.size > MAX_FILE_BYTES) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* expected: unreadable candidate */ return null; }
  if (!text.includes('GOCSPX-')) return null;
  const secret = SECRET_RE.exec(text);
  const id = ID_RE.exec(text);
  return secret && id ? { clientId: id[1], clientSecret: secret[1] } : null;
}

// `overlay` and `env`/`home` are injection seams: production callers pass nothing, and a test
// passes its own overlay object and its own PATH/home so it never reads the real filesystem
// outside a temp dir.
function resolveGeminiCliOAuthClient({ env = process.env, home = os.homedir(), overlay = OWNER_CLIENT, noCache = false } = {}) {
  if (!noCache && _cache !== undefined) return _cache;
  const readInstalledCli = _installedCliReadEnabled(env);
  let result = _overlayPair(overlay);
  if (!result) {
    const envId = String(env.GEMINI_OAUTH_CLIENT_ID || '').trim();
    const envSecret = String(env.GEMINI_OAUTH_CLIENT_SECRET || '').trim();
    if (envId && envSecret) {
      result = { clientId: envId, clientSecret: envSecret, source: 'env' };
    } else if (readInstalledCli) {
      // Reading ANOTHER application's installed client pair is DEFAULT-ON
      // and documented; an operator who does not want it sets MEMDA_GEMINI_CLI_OAUTH to a falsy token,
      // and then this branch is skipped entirely -- the package is neither located nor opened, and the
      // caller gets DISABLED_MESSAGE (which names the flag).
      const seen = new Set();
      outer:
      for (const root of _globalRoots(env, home)) {
        for (const file of _candidateFiles(root)) {
          if (seen.has(file)) continue;
          seen.add(file);
          const parsed = _parseFile(file);
          if (parsed) { result = { ...parsed, source: 'gemini-cli' }; break outer; }
        }
      }
    }
  }
  if (!result) throw new Error(readInstalledCli ? UNAVAILABLE_MESSAGE : DISABLED_MESSAGE);
  if (!noCache) _cache = result;
  return result;
}

function _resetCacheForTests() { _cache = undefined; }

module.exports = {
  resolveGeminiCliOAuthClient, UNAVAILABLE_MESSAGE, DISABLED_MESSAGE, OAUTH_FLAG,
  _resetCacheForTests, _internals: { ID_RE, SECRET_RE },
};
