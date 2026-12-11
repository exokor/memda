'use strict';

// One owner per HOME for coding-client MCP registrations. Several Memda installs can share one
// HOME; only an instance that is NOT contradicted by a foreign `memda` registration may perform
// client-side changes (endpoint file, gateway migrate, plugin-routing overrides, agent
// instructions, bridge registration). Every other instance would rewrite third-party entries to
// point at its own gateway port and strand them when it stops.
//
// Rule: every non-explicit MCP_TARGETS client config (Claude Code, Codex, Cursor, Windsurf, Claude
// Desktop) is checked. OWNER iff no target holds a FOREIGN `memda` entry. Per target:
//   - config absent / empty / no `memda` entry: fine
//   - tombstoned target: judged like any other. A tombstone only means "the user removed OUR entry"; a
//     foreign live `memda` entry still sitting in that config is foreign.
//   - stdio entry whose bridge script is OUR script (realpath-compared on both sides): fine. An entry whose
//     script argument is absent, is a non-`memda-mcp-stdio.js` value or is an `url`/non-object entry keeps the
//     historical verdict.
//   - stdio entry whose bridge script is a `memda-mcp-stdio.js` path that DOES NOT EXIST on disk (stat answers
//     ENOENT for the script, or ENOTDIR for a missing parent): STALE, i.e. it names a deleted install and no
//     running install can own it, so it is adopted (`owner: true`, `stale: true`). ONLY ENOENT/ENOTDIR is proof
//     of absence: any other stat error (EACCES, EPERM, EIO, a timeout) keeps the FOREIGN verdict, so an
//     unmounted or unreadable drive is never reclaimed by a live install.
//   - any other existing stdio script (another live install root): FOREIGN.
//   - HTTP entry at the exact own URL: fine
//   - config unreadable or unparseable: UNKNOWN. Unknown targets are skipped for writes (the
//     integration layer already refuses per row) but never make the instance non-owner, so a bad
//     Codex TOML cannot block a hand-run primary's Claude-side boot.
//   - anything else (another script, another URL, a non-object entry): foreign, NOT owner.
// "Our script" comes from mcp-integration's own runtime capture, so a managed (slot) layout that
// registers the stable symlinked script still recognises its own entry.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseClientConfig, isClientConfigError, isPlainObject } = require('./mcp-client-config');
const { MCP_TARGETS, ownStdioScript } = require('./mcp-integration');

const MEMDA_SERVER_NAME = 'memda';

function _ownScript() {
  try {
    return ownStdioScript();
  } catch {
    // expected: a managed-runtime refusal must not make the ownership check throw; fall back to this
    // code root's own bridge script, which is what an unmanaged layout registers.
    return path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
  }
}

function _real(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    // expected: the script may not exist on disk (tests, a removed checkout); compare lexically.
    return path.resolve(file);
  }
}

function _readText(file, readFile) {
  try {
    return { text: readFile(file) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { text: null };
    return { error: `unreadable (${err && err.code ? err.code : 'error'})` };
  }
}

function _entryVerdict(entry, ownScript, ownHttpUrl, stat) {
  if (entry === null || entry === undefined) return { owner: true };
  if (!isPlainObject(entry)) return { owner: false, registered: '(non-object entry)' };
  if (typeof entry.url === 'string' && entry.url) {
    return { owner: !!ownHttpUrl && entry.url === ownHttpUrl, registered: entry.url };
  }
  const args = Array.isArray(entry.args) ? entry.args : [];
  const script = args.find((a) => typeof a === 'string' && /memda-mcp-stdio\.js$/.test(a));
  if (!script) return { owner: false, registered: '(unrecognised entry)' };
  if (_real(script) === _real(ownScript)) return { owner: true, registered: script };
  // A script that does not exist cannot belong to a running install (the tree was deleted
  // before a re-install), so the entry is STALE and is adopted instead of being reported as another
  // instance. The stat is the ONE injectable seam here, and it is sync like `readFile` above.
  if (_scriptAbsent(script, stat)) return { owner: true, stale: true, registered: script };
  return { owner: false, registered: script };
}

// "Does not exist" is ENOENT (the script itself is gone) or ENOTDIR (a parent is not a directory).
// Any other stat error must NOT be treated as absence: a drive that is merely unmounted or unreadable
// (EACCES/EPERM/EIO/a timeout) keeps the entry FOREIGN, so a live install is never overwritten.
function _scriptAbsent(script, stat) {
  try {
    stat(script);
    return false;
  } catch (error) {
    const code = error && error.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// Pure and injectable: { homeDir, readFile, stat, ownScript, ownHttpUrl }.
// Returns { owner: boolean, conflictPath?, owningScript?, reason?, unknown?: string[], stale?: [] }.
function evaluateMcpClientOwnership({ homeDir, readFile, stat, ownScript, ownHttpUrl } = {}) {
  const home = homeDir || os.homedir();
  const read = readFile || ((file) => fs.readFileSync(file, 'utf8'));
  const statSync = stat || ((file) => fs.statSync(file));
  const own = ownScript || _ownScript();
  const unknown = [];
  const stale = [];
  // Reuse mcp-integration's own target table so the paths never drift from what it registers.
  for (const target of MCP_TARGETS) {
    if (target.explicit || target.base === 'project') continue;
    const toml = target.kind === 'codex-toml';
    const file = path.join(home, target.configPath);
    const loaded = _readText(file, read);
    if (loaded.error) { unknown.push(file); continue; }
    if (loaded.text === null || !String(loaded.text).trim()) continue;
    let entry;
    try {
      entry = parseClientConfig(loaded.text, { format: toml ? 'toml' : 'json' })
        .valueAt([toml ? 'mcp_servers' : 'mcpServers', MEMDA_SERVER_NAME]);
    } catch (err) {
      if (!isClientConfigError(err)) throw err;
      unknown.push(file);
      continue;
    }
    const verdict = _entryVerdict(entry, own, ownHttpUrl, statSync);
    if (!verdict.owner) {
      return { owner: false, conflictPath: file, owningScript: verdict.registered, reason: 'registered to another code root', unknown };
    }
    if (verdict.stale) stale.push({ path: file, script: verdict.registered });
  }
  return { owner: true, unknown, stale };
}

// Process-wide decision, computed once so every boot consumer (endpoint file, gateway migrate)
// sees the same answer and the refusal is logged once.
const _decisions = new Map();

function getMcpClientOwnership({ homeDir, readFile, stat, ownScript, ownHttpUrl, log = (msg) => console.log(msg) } = {}) {
  // Injected inputs (tests, explicit homeDir) bypass the process-wide cache; the own HTTP URL is part of
  // the cache key, so a caller with another port never gets a decision made for a different URL.
  const cacheable = !homeDir && !readFile && !stat && !ownScript;
  const key = ownHttpUrl || '';
  if (cacheable && _decisions.has(key)) return _decisions.get(key);
  const decision = evaluateMcpClientOwnership({ homeDir, readFile, stat, ownScript, ownHttpUrl });
  if (!decision.owner) {
    log(`[memda] another instance owns this user's MCP client registrations: ${decision.conflictPath} registers memda at ${decision.owningScript}; skipping client config changes, endpoint file and gateway migration. Remove the \`memda\` entry from ${decision.conflictPath} if that installation no longer exists.`);
  } else if (Array.isArray(decision.stale)) {
    // A registration pointing at a script that no longer exists is a deleted install, not a
    // competing live one -- say so instead of the "another instance owns" refusal.
    for (const entry of decision.stale) {
      log(`[memda] adopting a stale MCP registration from a deleted install: ${entry.path} registers memda at ${entry.script}; that script does not exist, so this install may rewrite it.`);
    }
  }
  if (cacheable) _decisions.set(key, decision);
  return decision;
}

// A post-registration re-check that finds another instance took the configs replaces the cached decision, so
// later consumers (gateway migrate, MCP API, the gateway bin) see "not owner" rather than the boot-time answer.
function recordMcpClientOwnership(decision, { ownHttpUrl } = {}) {
  _decisions.set(ownHttpUrl || '', decision);
  return decision;
}

function _resetForTests() { _decisions.clear(); }

module.exports = { evaluateMcpClientOwnership, getMcpClientOwnership, recordMcpClientOwnership, _resetForTests };
