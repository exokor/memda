'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
// The ancestor-directory walk. POSIX keeps its own uid/not-writable law (see below);
// win32 has no uid/mode at all, so the walk becomes containment in the profile root plus "no
// ancestor is a link".
const { isWindows } = require('@memda/shared/platform/secure-fs.js');
const { WIN32, homeDir: homeDirectory, isUnder } = require('@memda/shared/platform/fs-path.js');
const { isLink } = require('@memda/shared/platform/links.js');
// The managed agent-instruction write is opt-out-able. The flag is
// read through the ONE canonical parser (never a raw `process.env` read), so the flag-read and
// flag-registry ratchets stay clean.
const { boolFlag } = require('../../env-flags');
const MEMDA_SERVER_NAME = 'memda';
const AGENT_INSTRUCTIONS_BEGIN = '<!-- memda-memory-routing:start -->';
const AGENT_INSTRUCTIONS_END = '<!-- memda-memory-routing:end -->';
const ENSURE_MEMDA_ENTRY_OPERATION = 'ensure-memda-entry';



function _targetClient(target) {
  const token = target ? S.MCP_TARGET_CLIENTS[target.id] : undefined;
  // No token is a programming error, never a silently anonymous refusal.
  if (!token) throw new TypeError('mcp-integration: unmapped MCP target id');
  return token;
}

// Each ensure TARGET's config file as one FIXED display label, so a refused plan
// can be reported as "the \"memda\" entry in ~/.claude.json" without ever carrying a real path, an entry
// name or any other text read from the user's document. TOTAL over MCP_TARGETS on purpose — a new target
// id with no label fails here rather than printing an anonymous refusal — and every value is one of the
// frozen labels the ClientConfigError constructor accepts (see mcp-client-config/init/01.js), asserted by
// tests/mcp-own-script-transition.test.js.
const MCP_TARGET_FILE_LABELS = Object.freeze({
  'claude-code-user': '~/.claude.json',
  'claude-code-project': '<project>/.mcp.json',
  codex: '~/.codex/config.toml',
  cursor: '~/.cursor/mcp.json',
  windsurf: '~/.codeium/windsurf/mcp_config.json',
  'claude-desktop': '~/Library/Application Support/Claude/claude_desktop_config.json',
});

function _targetConfigFileLabel(target) {
  const label = target ? MCP_TARGET_FILE_LABELS[target.id] : undefined;
  if (!label) throw new TypeError('mcp-integration: unmapped MCP target id');
  return label;
}

// The ensure boot lines (packages/agent/server.js, CTM memda-mcp-auto-config.js)
// print the message plus the bounded attribution an owned refusal carries.
function ensureFailureMessage(err) {
  const { client, refusal } = err && typeof err === 'object' ? S.attributionOptions(err) : {};
  const parts = [client && `client=${client}`, refusal && `refusal=${refusal}`].filter(Boolean);
  return `${err && err.message}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

function memdaMcpUrl(memdaPort) {
  return `http://localhost:${Number(memdaPort) || 3457}/mcp`;
}

function _stdioTransportForced(opts = {}) {
  // Force-stdio lever for callers that never set opts.transport / MEMDA_MCP_TRANSPORT
  // explicitly (e.g. a future daemon-unreachable breaker). Kept separate from the
  // explicit opts.transport / MEMDA_MCP_TRANSPORT overrides below so both continue
  // to win outright over this default-shaping knob.
  const raw = String(opts.stdioForced != null ? opts.stdioForced : process.env.MEMDA_MCP_TRANSPORT_STDIO || '')
    .trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function _requestedMcpTransport(opts = {}) {
  const raw = String(opts.transport || process.env.MEMDA_MCP_TRANSPORT || '').trim().toLowerCase();
  if (raw === S.MEMDA_MCP_TRANSPORTS.STDIO) return S.MEMDA_MCP_TRANSPORTS.STDIO;
  if (raw === S.MEMDA_MCP_TRANSPORTS.HTTP || raw === 'streamable-http' || raw === 'streamable_http') return S.MEMDA_MCP_TRANSPORTS.HTTP;
  // Provider-native stdio is the reliable default: the client owns the MCP
  // child and can reach it even when its host/sandbox cannot reach localhost.
  // HTTP remains an explicit supported transport for remote-capable clients.
  if (_stdioTransportForced(opts)) return S.MEMDA_MCP_TRANSPORTS.STDIO;
  return S.MEMDA_MCP_TRANSPORTS.STDIO;
}

// The own runtime/script authority (captureOwnRuntime) and its private
// OWN_RUNTIME_CONTEXT channel live in lib/mcp-ownership.js, imported at the top of this file.

function memdaMcpStdioConfig(opts = {}) {
  // resolveRealNode() de-bundles a SELF-SIGNED bundle clone (agents spawn this MCP per session, so
  // a self-signed bundle path is a restart-storm multiplier) but KEEPS a Developer-ID-signed bundle
  // exec (trust-cached → no storm, AND macOS TCC prompts show "Memda", not "node"). See
  // lib/real-node.js. Configs self-heal when this changes: the mismatch is detected as
  // `wrong_command` / `updated` and rewritten on the next ensure.
  //
  // This SYNC helper (and every other sync config/status generator) reads the own
  // DATA tuple ONCE per public call — no child probe, no full sync binary hash and no runtime-health
  // claim — and reuses the operation's captured authority when the caller threaded one.
  const own = S.captureOwnRuntime(opts);
  return { type: 'stdio', command: own.command, args: [own.script] };
}

function memdaMcpConfig(memdaPort, opts = {}) {
  if (_requestedMcpTransport(opts) === S.MEMDA_MCP_TRANSPORTS.HTTP) {
    return { type: 'http', url: memdaMcpUrl(memdaPort) };
  }
  return memdaMcpStdioConfig(opts);
}

function _entryTransport(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const type = String(entry.type || '').toLowerCase();
  if (type === 'stdio' || entry.command) return S.MEMDA_MCP_TRANSPORTS.STDIO;
  if (type === 'http' || type === 'streamable-http' || type === 'streamable_http' || entry.url) return S.MEMDA_MCP_TRANSPORTS.HTTP;
  return '';
}

function _argsEqual(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  return left.length === right.length && left.every((value, index) => String(value) === String(right[index]));
}

// The finite OWN Memda authority. Recognition is a
// finite source-contract compatibility check against the ONE tuple this
// product generates — never a basename/URL heuristic. Known variants are:
//   * the exact current tuple (byte/inode no-op),
//   * the historical literal `node` executable (own-proxy exception, approved
//     ONLY for the exact current absolute memda-mcp-stdio.js one-argument
//     tuple),
//   * an omitted JSON `type` field when EVERY other own field matches exactly.
// Anything else — a different absolute runtime, a script alias, a shell
// wrapper, user env/cwd/args, url/headers, orphan fragments — is a CONFLICT
// that refuses the planned mutation and preserves the bytes.
// The ONE expected own config for this operation (captured once by the
// orchestrator and passed down; the accessor keeps single-target callers simple).
function _expectedOwnConfig(memdaPort, opts = {}) {
  return memdaMcpConfig(memdaPort, opts);
}

function _ownStdioAuthority(opts = {}) {
  const own = S.captureOwnRuntime(opts);
  return { command: own.command, args: [own.script], script: own.script };
}

// Classify one JSON own entry against the current authority.
// Returns { status: 'exact' } | { status: 'upgrade', edits } | { status: 'conflict' }.
// The finite OWN stdio shape (current authoritative executable OR the approved
// historical literal `node`, exactly one current absolute script argument, no
// env/cwd/extra args/url/headers, explicit or omitted `type`).
function _isRecognizedOwnStdioJsonEntry(entry, authority) {
  if (!S.isPlainObject(entry)) return null;
  for (const key of Object.keys(entry)) {
    if (!S._OWN_JSON_ENTRY_FIELDS.has(key)) return null;
  }
  const typeOmitted = entry.type === undefined;
  if (!typeOmitted && String(entry.type).toLowerCase() !== S.MEMDA_MCP_TRANSPORTS.STDIO) return null;
  if (!_argsEqual(entry.args, authority.args)) return null;
  const literalNode = entry.command === 'node';
  if (entry.command !== authority.command && !literalNode) return null;
  return { typeOmitted, literalNode };
}

// The finite shape of a STALE own entry — a stdio entry that is otherwise the own-law
// shape (`type` stdio/omitted, exactly ONE `memda-mcp-stdio.js` script argument, no extra fields,
// a non-empty command) but whose script can no longer be compared to this install's. PURE: it only
// reports the named script (or null); the caller performs the existence stat UNDER THE LOCK, so no
// path is inspected here and no basename/URL/port heuristic is introduced. The script argument must
// still end in `memda-mcp-stdio.js`, so an entry with no such argument, an `url` entry or a
// non-object entry keeps today's verdict.
function _staleStdioScript(entry) {
  if (!S.isPlainObject(entry)) return null;
  for (const key of Object.keys(entry)) {
    if (!S._OWN_JSON_ENTRY_FIELDS.has(key)) return null;
  }
  if (entry.type !== undefined && String(entry.type).toLowerCase() !== S.MEMDA_MCP_TRANSPORTS.STDIO) return null;
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (args.length !== 1 || typeof args[0] !== 'string') return null;
  if (!/memda-mcp-stdio\.js$/.test(args[0])) return null;
  if (typeof entry.command !== 'string' || !entry.command) return null;
  return args[0];
}

function _classifyOwnJsonEntry(entry, expected, authority, ownHttpUrl) {
  if (!S.isPlainObject(entry)) return { status: 'conflict' };
  if (expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP) {
    // Known own HTTP is the complete source-generated shape at the EXACT
    // currently requested URL: no stdio leftovers, no extra fields.
    const keys = Object.keys(entry);
    if (keys.length === 2 && entry.type === 'http' && entry.url === expected.url) return { status: 'exact' };
    // Finite transport conversion: a RECOGNIZED own stdio entry may convert to
    // the exact canonical HTTP tuple currently requested. An arbitrary
    // other-port/unknown HTTP or a non-own stdio entry still conflicts.
    if (_isRecognizedOwnStdioJsonEntry(entry, authority)) return { status: 'convert' };
    return { status: 'conflict' };
  }
  const own = _isRecognizedOwnStdioJsonEntry(entry, authority);
  if (own) {
    if (own.typeOmitted) return { status: 'upgrade', needsType: true, needsCommand: own.literalNode };
    if (own.literalNode) return { status: 'upgrade', needsType: false, needsCommand: true };
    return { status: 'exact' };
  }
  // Reverse conversion is admitted ONLY for the exact own HTTP tuple at the
  // CURRENT supplied memda port; another port stays a conflict.
  const keys = Object.keys(entry);
  if (ownHttpUrl && keys.length === 2 && entry.type === 'http' && entry.url === ownHttpUrl) {
    return { status: 'convert' };
  }
  return { status: 'conflict' };
}

// The FINITE "a prior operation this product authored emitted a DIFFERENT absolute RAW
// runtime command for this exact own stdio entry" transition.
//
// The entry is re-classified with the CURRENT command substituted in: only when the rest of the entry
// is already EXACTLY the own law (stdio/omitted type, exactly the ONE current stable script argument,
// no extra fields, no unknown controls, a supported finite env_vars variant) does the classification
// report `exact`/`upgrade`. Everything else — an extra control, a different script spelling, a
// literal `node`, a relative command, a URL/HTTP tuple, a shell wrapper — stays a conflict, so this
// can never widen recognition. The caller must still supply a genuine prior-emitted ownership proof.
//
// The probe is built by defining own DATA properties (never `Object.assign`), so a decoded key named
// `__proto__` cannot reach a prototype here.
function _copyWithCommand(values, command) {
  const probe = {};
  for (const key of Object.keys(values)) {
    if (key === 'command') continue;
    Object.defineProperty(probe, key, { value: values[key], enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(probe, 'command', { value: command, enumerable: true, writable: true, configurable: true });
  return probe;
}

// A client config may carry a WIN32 absolute path while this code runs on any
// host — a roamed/shared config, a test pinning the win32 shape, or the win32 laptop itself. `path`
// folds only the AMBIENT platform's rules, so a `C:\…` command or script reads as "relative" off win32
// and the finite own transitions below would silently decline a genuinely own entry. Fold BOTH flavors
// instead: the shape test asks only "is this an absolute path", never which host is reading it. A
// drive-RELATIVE form (`C:foo`) and every POSIX-relative form stay non-absolute.
function _isAbsoluteOwnPath(value) {
  return typeof value === 'string' && (path.win32.isAbsolute(value) || path.posix.isAbsolute(value));
}

function _ownCommandTransition(values, format, expected, authority, ownHttpUrl) {
  if (!S.isPlainObject(values)) return null;
  const recordedCommand = values.command;
  if (!_isAbsoluteOwnPath(recordedCommand)) return null;
  if (recordedCommand === authority.command) return null; // no transition to admit
  const probe = _copyWithCommand(values, authority.command);
  const verdict = format === 'toml'
    ? _classifyOwnTomlEntry(probe, expected, authority, ownHttpUrl)
    : _classifyOwnJsonEntry(probe, expected, authority, ownHttpUrl);
  if (verdict.status === 'exact') return { recordedCommand, needsType: false, needsEnvVars: false };
  if (verdict.status !== 'upgrade') return null;
  return {
    recordedCommand,
    needsType: verdict.needsType === true,
    needsEnvVars: verdict.needsEnvVars === true,
  };
}

// The second finite own transition: a PRIOR install of this product emitted a DIFFERENT
// absolute stdio script (`args: [<old install root>/memda/bin/memda-mcp-stdio.js]`) into this exact
// own entry. Re-installing at another root (or updating after a root moved) must be able to adopt that
// entry instead of refusing it forever.
//
// Nothing about the recorded PATH is inspected for a basename/URL/port heuristic — the ownership proof
// is the caller's genuine prior `ensure-memda-entry` evidence (`_readPriorOwnEvidence`: same operation,
// same client/scope/name/selector, same PHYSICAL target, and the current bytes still exactly the region
// that operation emitted). This helper only establishes the FINITE transition SHAPE:
//   * `args` is exactly ONE absolute path string, different from the current own script;
//   * `command` is the current authority command, or the approved literal `node`, or another absolute
//     path (an older runtime — the probe below replaces it with the current one);
//   * every other field is the known own field set (`type` stdio/omitted, nothing else) — the probe is
//     re-classified by the SAME classifier the exact path uses, so an extra control, a non-stdio type,
//     a non-array/zero-or-many-arg `args`, a relative script or an HTTP tuple all stay a conflict.
// Like `_ownCommandTransition`, the caller must ALSO supply the prior-evidence proof; neither the shape
// alone nor the record alone widens recognition.
function _copyWithArgs(values, args) {
  const probe = {};
  for (const key of Object.keys(values)) {
    if (key === 'args') continue;
    Object.defineProperty(probe, key, { value: values[key], enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(probe, 'args', { value: args, enumerable: true, writable: true, configurable: true });
  return probe;
}

function _ownScriptTransition(values, format, expected, authority, ownHttpUrl) {
  if (!S.isPlainObject(values)) return null;
  const recorded = values.args;
  if (!Array.isArray(recorded) || recorded.length !== 1) return null;
  const recordedScript = recorded[0];
  if (!_isAbsoluteOwnPath(recordedScript)) return null;
  if (recordedScript === authority.script) return null; // no script transition to admit
  const recordedCommand = values.command;
  const commandIsAbsolute = _isAbsoluteOwnPath(recordedCommand);
  if (recordedCommand !== 'node' && !commandIsAbsolute) return null;
  const probe = _copyWithArgs(_copyWithCommand(values, authority.command), [authority.script]);
  const verdict = format === 'toml'
    ? _classifyOwnTomlEntry(probe, expected, authority, ownHttpUrl)
    : _classifyOwnJsonEntry(probe, expected, authority, ownHttpUrl);
  if (verdict.status !== 'exact' && verdict.status !== 'upgrade') return null;
  return {
    recordedScript,
    recordedCommand,
    needsScript: true,
    needsType: verdict.needsType === true,
    // The probe already carries the CURRENT command, so the classifier never reports it; the recorded
    // command still has to be rewritten whenever it is not already the authority command.
    needsCommand: recordedCommand !== authority.command,
  };
}

// `opts` carries the operation's ONCE-captured own runtime authority: the status path never
// resolves the runtime/script independently.
function _jsonEntryMatchesExpected(entry, expected, opts) {
  return _classifyOwnJsonEntry(entry, expected, _ownStdioAuthority(opts)).status === 'exact';
}

function _home(homeDir) {
  return homeDir || homeDirectory() || process.env.USERPROFILE || '';
}

function readMcpTombstones(homeDir) {
  const home = _home(homeDir);
  if (!home) return [];
  const tombstonePath = path.join(home, S.MCP_TOMBSTONES_RELATIVE_PATH);
  if (!fs.existsSync(tombstonePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(tombstonePath, 'utf8'));
    return Array.isArray(parsed?.removed) ? parsed.removed.map(String) : [];
  } catch (err) {
    /* expected: a malformed tombstone file must never block MCP auto-config —
       treat it as "no tombstones" and warn once per process so it gets fixed. */
    if (!S._tombstoneWarnedOnce) {
      S._tombstoneWarnedOnce = true;
      console.warn(`[mcp-integration] ignoring invalid tombstone file ${tombstonePath}: ${err.message}`);
    }
    return [];
  }
}

// MUTATION path: the tombstone set is captured ONCE inside the operation hold
// and threaded as an immutable value. The tolerant public reader above stays a
// READ-ONLY observation surface (status/detection); a strict mutator must never
// reach it, because a malformed file there is indistinguishable from "no
// tombstones" — the exact fail-open this contract forbids.
function _captureTombstonesOnce(context) {
  const tombstonePath = path.join(context.homeDir, S.MCP_TOMBSTONES_RELATIVE_PATH);
  // Reserved-object admission happens BEFORE any JS FD is opened on this
  // source or its canonical referent.
  S.assertNotReserved(tombstonePath, context);
  let stat = null;
  try {
    stat = fs.lstatSync(tombstonePath, { bigint: true });
  } catch (error) {
    // Genuine absence is the ONLY non-refusal outcome; an unreadable/unknown
    // observation is not "no tombstones".
    if (error && error.code === 'ENOENT') return Object.freeze([]);
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  let text;
  try {
    text = fs.readFileSync(tombstonePath, 'utf8');
  } catch {
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new S.ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'syntax' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.removed)) {
    throw new S.ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'shape' });
  }
  const removed = [];
  for (const item of parsed.removed) {
    if (typeof item !== 'string' || !item) throw new S.ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'shape' });
    removed.push(item);
  }
  return Object.freeze(removed);
}

// `source` is either an opts object carrying the captured, validated tombstone
// set (mutation paths) or a homeDir string (read-only detection).
function _isTombstoned(target, source) {
  const key = `${target.id}:${MEMDA_SERVER_NAME}`;
  if (source && typeof source === 'object' && Array.isArray(source.tombstones)) {
    return source.tombstones.includes(key);
  }
  const homeDir = typeof source === 'string' ? source : (source && source.homeDir);
  return readMcpTombstones(homeDir).includes(key);
}

function _projectDir(opts = {}) {
  return opts.projectDir || opts.cwd || '';
}

function _targetBase(target, opts = {}) {
  return target.base === 'project' ? _projectDir(opts) : _home(opts.homeDir);
}

function _targetPaths(target, opts = {}) {
  const base = _targetBase(target, opts);
  if (!base) return { detectPath: '', configPath: '' };
  return {
    detectPath: path.join(base, target.detectPath),
    configPath: path.join(base, target.configPath),
  };
}

function _legacyClaudeProjectPath(homeDir) {
  const home = _home(homeDir);
  return home ? path.join(home, '.claude', 'mcp.json') : '';
}

function _isDetected(target, opts = {}) {
  if (target.explicit && !opts.includeProjectConfigs) return false;
  const paths = _targetPaths(target, opts);
  if (!paths.detectPath) return false;
  return fs.existsSync(paths.detectPath);
}

function _isInstructionTargetDetected(target, homeDir) {
  const home = _home(homeDir);
  return target.detectPaths.some(detectPath => fs.existsSync(path.join(home, detectPath)));
}

function _readJsonConfig(configPath) {
  if (!fs.existsSync(configPath)) return { config: {}, exists: false };
  try {
    return { config: JSON.parse(fs.readFileSync(configPath, 'utf8')), exists: true };
  } catch (err) {
    return { config: null, exists: true, error: err };
  }
}

// The whole-file JSON.stringify rewrite is GONE.
// Every JSON mutation is now a validated source splice over the captured
// document, planned entirely inside the caller's single lock hold.
// Plan the insertion of one `name: {entry}` member without touching any other
// byte of the document.
function _planJsonInsertion(doc, name, entryText) {
  const serversPath = ['mcpServers'];
  const serversExists = doc.exists(serversPath);
  if (serversExists) {
    const serversValue = doc.valueAt(serversPath);
    if (!S.isPlainObject(serversValue)) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT'); // unknown affected layout
    const names = doc.memberNames(serversPath);
    if (!names.length) {
      const inner = doc.objectInnerStart(serversPath);
      return [{ start: inner, end: inner, replacement: `${JSON.stringify(name)}: ${entryText}` }];
    }
    const last = doc.memberPropertyRegion(serversPath, names[names.length - 1]);
    return [{ start: last.end, end: last.end, replacement: `, ${JSON.stringify(name)}: ${entryText}` }];
  }
  const rootNames = doc.memberNames([]);
  const member = `${JSON.stringify('mcpServers')}: { ${JSON.stringify(name)}: ${entryText} }`;
  if (!rootNames.length) {
    const inner = doc.objectInnerStart([]);
    return [{ start: inner, end: inner, replacement: member }];
  }
  const lastRoot = doc.memberPropertyRegion([], rootNames[rootNames.length - 1]);
  return [{ start: lastRoot.end, end: lastRoot.end, replacement: `, ${member}` }];
}

// Reparse the complete emitted document and prove the intended own semantics
// BEFORE any effect.
function _verifyJsonOwnEntry(emittedText, expected, opts) {
  const doc = S.parseClientConfig(emittedText, { format: 'json' });
  const value = doc.valueAt(['mcpServers', MEMDA_SERVER_NAME]);
  if (!value) throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
  if (_classifyOwnJsonEntry(value, expected, _ownStdioAuthority(opts)).status !== 'exact') {
    throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
  }
  return doc;
}

// PLAN phase for one JSON target: EVERY selected target is
// planned — capture, parse, classify — before the FIRST write, so one
// unsupported later target refuses the whole plan with zero configuration
// effects. Returns { row, source, emitted }: `emitted === null` means no
// write; otherwise the orchestrator performs the single replace + close.
// PURE own-entry edit planner for ONE already-parsed JSON document: no capture,
// no write, no I/O. Returns { action, edits } so the caller can COMPOSE several
// plans (own entry + session-plugin routing) into one emitted document.
function _planOwnJsonEntryEdits(doc, original, { expected, authority, tombstoned, ownHttpUrl, allowCommandTransition = false, adoptStale = false }) {
  const serverPath = ['mcpServers', MEMDA_SERVER_NAME];
  const existing = doc.valueAt(serverPath);
  if (existing !== null && existing !== undefined) {
    // Client opt-outs are resolved BEFORE tuple repair. A genuinely
    // DISABLED own entry (an explicit `enabled: false`) is left byte/inode
    // untouched, produces no ownership evidence and never becomes a gateway
    // server. The reported action is `already_configured` ("=", no change) so
    // the installer's action mapping can never mislabel it as "added".
    if (S.isPlainObject(existing) && existing.enabled === false) {
      return { action: 'already_configured', edits: [] };
    }
    const verdict = _classifyOwnJsonEntry(existing, expected, authority, ownHttpUrl);
    if (verdict.status === 'conflict') {
      // An own-shaped stdio entry whose script names a path that DOES NOT EXIST belongs
      // to a deleted install, so this install adopts it. The caller (inside the ONE lock hold) has
      // already proven the absence through the stat seam and narrowed the shape
      // (`_staleStdioScript`); nothing here re-reads the filesystem. The whole entry region is
      // replaced with the canonical own tuple, so no stale field survives.
      if (adoptStale) {
        const region = doc.entryRegion(serverPath);
        if (!region || region.presence !== 'property') throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        return {
          action: 'updated',
          edits: [{ start: region.start, end: region.end, replacement: `${JSON.stringify(MEMDA_SERVER_NAME)}: ${JSON.stringify(expected)}` }],
        };
      }
      // A conflicted own tuple is admitted ONLY with the caller's genuine prior
      // `ensure-memda-entry` proof AND a finite transition shape. TWO finite transitions exist — the
      // recorded RAW runtime command (`_ownCommandTransition`) and the recorded RAW stdio script
      // (`_ownScriptTransition`, an earlier install at another root). Both are required, so neither a
      // caller flag nor a record alone can widen recognition.
      const transition = allowCommandTransition
        ? (_ownCommandTransition(existing, 'json', expected, authority, ownHttpUrl)
          || _ownScriptTransition(existing, 'json', expected, authority, ownHttpUrl))
        : null;
      if (!transition) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      const edits = [];
      if (transition.needsType) {
        const inner = doc.objectInnerStart(serverPath);
        if (inner === null) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        edits.push({ start: inner, end: inner, replacement: '"type": "stdio", ' });
      }
      // The script argument is replaced wholesale by the ONE current own authority (never merged,
      // never appended). `applySourceEdits` orders the ranges, so the push order here is free.
      if (transition.needsScript) {
        const argsRegion = doc.memberValueRegion(serverPath, 'args');
        if (!argsRegion) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        edits.push({
          start: argsRegion.start,
          end: argsRegion.end,
          replacement: JSON.stringify([authority.script]),
        });
      }
      if (transition.needsCommand || !transition.needsScript) {
        const commandRegion = doc.memberValueRegion(serverPath, 'command');
        if (!commandRegion) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        edits.push({
          start: commandRegion.start,
          end: commandRegion.end,
          replacement: JSON.stringify(authority.command),
        });
      }
      return { action: 'updated', edits };
    }
    if (verdict.status === 'exact') return { action: 'already_configured', edits: [] };
    if (verdict.status === 'convert') {
      // Replace ONLY the own property region; the caller's separator is
      // preserved because the region excludes it.
      const region = doc.entryRegion(serverPath);
      if (!region || region.presence !== 'property') throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      return {
        action: 'updated',
        edits: [{ start: region.start, end: region.end, replacement: `${JSON.stringify(MEMDA_SERVER_NAME)}: ${JSON.stringify(expected)}` }],
      };
    }
    const edits = [];
    if (verdict.needsType) {
      const inner = doc.objectInnerStart(serverPath);
      edits.push({ start: inner, end: inner, replacement: '"type": "stdio", ' });
    }
    if (verdict.needsCommand) {
      const region = doc.memberValueRegion(serverPath, 'command');
      if (!region) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      edits.push({ start: region.start, end: region.end, replacement: JSON.stringify(authority.command) });
    }
    return { action: 'updated', edits };
  }
  // Absent entry: respect a tombstone (resolved BEFORE tuple repair), otherwise
  // ADD the exact own tuple.
  if (tombstoned) return { action: 'tombstoned', edits: [] };
  return { action: 'added', edits: _planJsonInsertion(doc, MEMDA_SERVER_NAME, JSON.stringify(expected)) };
}

function _jsonStatus(target, configPath, memdaPort, opts = {}) {
  const loaded = _readJsonConfig(configPath);
  if (loaded.error) {
    return { kind: 'mcp_config', tool: target.tool, status: 'invalid_config', configPath, error: loaded.error.message };
  }
  const entry = loaded.config?.mcpServers?.[MEMDA_SERVER_NAME];
  const expected = memdaMcpConfig(memdaPort, opts);
  if (entry && _jsonEntryMatchesExpected(entry, expected, opts)) {
    return { kind: 'mcp_config', tool: target.tool, status: 'configured', configPath, transport: expected.type };
  }
  if (entry) {
    const transport = _entryTransport(entry);
    if (transport && transport !== expected.type) {
      return { kind: 'mcp_config', tool: target.tool, status: 'wrong_transport', configPath, transport, expectedTransport: expected.type, url: entry.url || '' };
    }
    if (expected.type === 'http') {
      return { kind: 'mcp_config', tool: target.tool, status: 'wrong_port', configPath, transport, url: entry.url || '' };
    }
    return { kind: 'mcp_config', tool: target.tool, status: 'wrong_command', configPath, transport, command: entry.command || '' };
  }
  if (_isTombstoned(target, opts.homeDir)) {
    return { kind: 'mcp_config', tool: target.tool, status: 'tombstoned', configPath };
  }
  return { kind: 'mcp_config', tool: target.tool, status: 'not_configured', configPath };
}

// `_ensureJsonTarget`/`_ensureCodexTarget` are no
// longer public-ish lock-taking wrappers. They are PRIVATE unlocked
// collaborators (`_ensureJsonTargetLocked` above, `_ensureCodexTargetLocked`
// below) invoked from `ensureMcpIntegrations` inside its ONE hold. A public
// lock-taking wrapper must never be called from an already-held callback.
// The finite set of native paths whose value is a TRANSPORT field of some
// entry: `command` (scalar) or `args` (literal string array). The selector is
// passed INTO the lazy leaf view so only these paths are ever decoded.
//
// The scope is another MCP entry (`mcp_servers.<name>` — the historical
// shape) AND the document root / any non-MCP table (`[otel] args = [...]`,
// `command = ...` at root), which the earlier rule missed entirely. A deeper
// `mcp_servers.<name>.<sub>.<field>` path is a nested value, not an entry
// transport field, and the own namespace is the entry this operation owns.
function _isOrphanTransportPath(segments) {
  if (!Array.isArray(segments) || !segments.length) return false;
  const field = segments[segments.length - 1];
  if (field !== 'command' && field !== 'args') return false;
  if (segments[0] === 'mcp_servers') return segments.length === 3 && segments[1] !== MEMDA_SERVER_NAME;
  return true;
}

// The orphan-fragment "cleanup" policy
// is GONE, and detection is NATIVE + SEMANTIC — never a raw occurrence count
// over the source text. An unowned fragment exists only when an affected
// transport field is EXACTLY the current authoritative memda-mcp-stdio.js path
// (the whole scalar, or one literal element of an args array). A comment, an
// unrelated string/array value, a non-transport field, an unrelated opaque
// value or another legitimate MCP entry's own command is not an owned fragment
// and never refuses; the bytes are preserved either way (nothing is stripped).
//
// `ownScript` is the OPERATION's once-captured authoritative script (honoring
// `opts.stdioScript`) — never a fresh module-level lookup, so a caller that
// selected a different script is never judged against the wrong authority.
function _hasUnownedMemdaFragments(doc, ownScript) {
  if (!doc || doc.format !== 'toml') return false;
  for (const leaf of doc.leaves({ select: _isOrphanTransportPath })) {
    if (!_isOrphanTransportPath(leaf.path)) continue;
    const value = leaf.value;
    if (typeof value === 'string') {
      if (value === ownScript) return true;
      continue;
    }
    if (Array.isArray(value) && value.some((item) => item === ownScript)) return true;
  }
  return false;
}

// No hand-rolled TOML string/array extraction remains: decoded values,
// quoting and ranges all come from the shared pure leaf's native parser view.
function _tomlString(value) {
  return `"${String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Classify one decoded Codex own entry against the current authority.
//
// The finite transport conversion works in BOTH directions for Codex too
// (it already did for JSON): a recognized own stdio block converts to the exact
// currently-requested HTTP tuple, and the exact own HTTP tuple at the CURRENTLY
// supplied memda port converts back to the canonical stdio block. Anything
// else — another port, a URL lookalike, mixed transport fields, a wrong
// runtime/script, an unknown enabled control — is a CONFLICT that refuses
// before any effect.
function _classifyOwnTomlEntry(values, expected, authority, ownHttpUrl) {
  const keys = Object.keys(values);
  const has = (key) => Object.prototype.hasOwnProperty.call(values, key);
  if (has('url')) {
    // Known own HTTP is the complete source-generated shape at the EXACT
    // currently requested URL: `url` + `enabled` + only SUPPORTED shared
    // controls (their raw lines are preserved verbatim). Nothing else may ride
    // along — a stdio leftover, `type`/`env`, or an unknown control refuses.
    const extraKeys = keys.filter((key) => key !== 'url' && key !== 'enabled');
    const ownHttpShape = keys.includes('enabled')
      && extraKeys.every((key) => S.CODEX_SHARED_CONTROLS.includes(key) && S.isSupportedCodexControl(key, values[key]));
    if (ownHttpShape && values.url === expected.url && expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP) {
      return { status: 'exact' };
    }
    // Reverse conversion: the exact own HTTP tuple at the CURRENT port may be
    // converted back to the canonical stdio block. An old/other port never can.
    if (ownHttpShape && ownHttpUrl && values.url === ownHttpUrl && expected.type === S.MEMDA_MCP_TRANSPORTS.STDIO) {
      return { status: 'convert' };
    }
    return { status: 'conflict' };
  }
  for (const key of keys) {
    if (!S._CODEX_OWN_TRANSPORT_FIELDS.includes(key) && !S.CODEX_SHARED_CONTROLS.includes(key)) return { status: 'conflict' };
  }
  // A shared control whose VALUE this contract does not support refuses rather
  // than being dropped or reinterpreted while the block is rewritten.
  for (const key of keys) {
    if (!S.CODEX_SHARED_CONTROLS.includes(key)) continue;
    if (!S.isSupportedCodexControl(key, values[key])) return { status: 'conflict' };
  }
  const args = values.args;
  if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) return { status: 'conflict' };
  if (args.length !== authority.args.length || args.some((item, index) => item !== authority.args[index])) return { status: 'conflict' };
  const literalNode = values.command === 'node';
  if (values.command !== authority.command && !literalNode) return { status: 'conflict' };
  let needsEnvVars = true;
  if (has('env_vars')) {
    const declared = values.env_vars;
    if (!Array.isArray(declared) || declared.some((item) => typeof item !== 'string')) return { status: 'conflict' };
    const variant = S.CODEX_ENV_VAR_VARIANTS.find((names) => names.length === declared.length && names.every((name, index) => name === declared[index]));
    if (!variant) return { status: 'conflict' };
    needsEnvVars = variant.length !== S.CODEX_STDIO_ENV_VARS.length;
  }
  // A RECOGNIZED own stdio block being asked for HTTP is a conversion, never
  // "exact" — reporting exact here left the bytes in stdio form while the
  // caller believed the transport had been converted.
  if (expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP) return { status: 'convert' };
  if (literalNode) return { status: 'upgrade', needsCommand: true, needsEnvVars };
  if (needsEnvVars) return { status: 'upgrade', needsCommand: false, needsEnvVars: true };
  return { status: 'exact' };
}

// Read-only status (kept array-compatible for `detectMcpIntegrations`). The
// MUTATOR never trusts this: it reparses strictly inside its lock hold and
// refuses on any parse/ownership ambiguity.
function _codexStatus(target, configPath, memdaPort, opts = {}) {
  const row = (status, extra) => Object.assign({ kind: 'mcp_config', tool: target.tool, status, configPath }, extra || {});
  const expected = memdaMcpConfig(memdaPort, opts);
  let text = '';
  try {
    text = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  } catch {
    return row('invalid_config');
  }
  if (!text.trim()) {
    return _isTombstoned(target, opts.homeDir) ? row('tombstoned') : row('not_configured');
  }
  let doc;
  try {
    doc = S.parseClientConfig(text, { format: 'toml' });
  } catch (error) {
    if (!S.isClientConfigError(error)) throw error;
    return row('invalid_config');
  }
  const node = doc.nodeAt(S.CODEX_OWN_TABLE);
  if (!node) {
    return _isTombstoned(target, opts.homeDir) ? row('tombstoned') : row('not_configured');
  }
  const values = node.value;
  const url = typeof values.url === 'string' ? values.url : '';
  const transport = url ? S.MEMDA_MCP_TRANSPORTS.HTTP : S.MEMDA_MCP_TRANSPORTS.STDIO;
  const verdict = _classifyOwnTomlEntry(values, expected, _ownStdioAuthority(opts));
  if (verdict.status === 'exact') return row('configured', { transport: expected.type });
  if (transport !== expected.type) {
    return row('wrong_transport', { transport, expectedTransport: expected.type, url });
  }
  if (expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP) return row('wrong_port', { transport, url });
  return row('wrong_command', { transport, command: typeof values.command === 'string' ? values.command : '' });
}

function _codexOwnBlockText(expected) {
  return expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP
    ? `[mcp_servers."memda"]\nurl = ${_tomlString(expected.url)}\nenabled = true\n`
    : `[mcp_servers."memda"]\ncommand = ${_tomlString(expected.command)}\nargs = [${expected.args.map(_tomlString).join(', ')}]\nenv_vars = [${S.CODEX_STDIO_ENV_VARS.map(_tomlString).join(', ')}]\nenabled = true\n`;
}

// The canonical own block for a TRANSPORT CONVERSION, with every supported
// non-transport control line preserved VERBATIM from the current entry (order,
// values and spacing included) — a conversion rewrites the transport, never the
// user's controls.
function _codexConvertedBlockText(doc, values, expected) {
  const lines = [`[mcp_servers."${MEMDA_SERVER_NAME}"]`];
  if (expected.type === S.MEMDA_MCP_TRANSPORTS.HTTP) {
    lines.push(`url = ${_tomlString(expected.url)}`);
  } else {
    lines.push(`command = ${_tomlString(expected.command)}`);
    lines.push(`args = [${expected.args.map(_tomlString).join(', ')}]`);
    lines.push(`env_vars = [${S.CODEX_STDIO_ENV_VARS.map(_tomlString).join(', ')}]`);
  }
  // A nested sub-table (e.g. `[mcp_servers."memda".tools.…]`) must be emitted
  // AFTER the own table's scalar keys, otherwise the `enabled` key that follows
  // would silently become a member of the sub-table instead. It is preserved
  // verbatim, just moved to the end.
  const deferredTables = [];
  for (const key of Object.keys(values)) {
    if (key === 'url' || key === 'enabled' || S._CODEX_OWN_TRANSPORT_FIELDS.includes(key)) continue;
    const region = doc.memberPropertyRegion(S.CODEX_OWN_TABLE, key);
    if (!region) continue;
    const node = doc.nodeAt([...S.CODEX_OWN_TABLE, key]);
    if (node && node.kind === 'toml-value') lines.push(region.raw.trim());
    else deferredTables.push(region.raw.trim());
  }
  lines.push('enabled = true');
  for (const block of deferredTables) lines.push(block);
  return lines.join('\n');
}

function _verifyTomlOwnEntry(emittedText, expected, opts) {
  const doc = S.parseClientConfig(emittedText, { format: 'toml' });
  const node = doc.nodeAt(S.CODEX_OWN_TABLE);
  if (!node) throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
  if (_classifyOwnTomlEntry(node.value, expected, _ownStdioAuthority(opts)).status !== 'exact') {
    throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
  }
  return doc;
}

// PLAN phase for the Codex TOML target (private; the caller holds the single
// lock and performs the replace after ALL targets planned successfully).
function _planCodexTarget({ target, logicalPath, memdaPort, opts, context, allowMissing, sources = [] }) {
  const expected = memdaMcpConfig(memdaPort, opts);
  const row = (action) => ({ kind: 'mcp_config', tool: target.tool, action, configPath: logicalPath, transport: expected.type });
  // Mutation path: the operation's ONCE-captured, validated tombstone set.
  const tombstoned = _isTombstoned(target, opts);
  const source = S.captureClientConfigFile(logicalPath, { mutexContext: context, allowMissing });
  const plan = (rowValue, emitted) => ({ row: rowValue, source, emitted: emitted === undefined ? null : emitted });
  try {
    if (source.text === null && tombstoned) return plan(row('tombstoned'));
    const original = source.text === null ? '' : source.text;
    let doc = null;
    if (original.trim()) doc = S.parseClientConfig(original, { format: 'toml' });
    // An explicit client opt-out is resolved BEFORE any tuple
    // repair or WHOLE-TABLE decode. The native `enabled` field is read on its
    // own through the lazy, non-throwing accessor, so a disabled own entry —
    // including the known literal-`node`/missing-env_vars variants, and even
    // one carrying an unsupported opaque sibling value — stays byte- and
    // inode-identical, produces NO ownership evidence and is never upgraded.
    if (doc) {
      const enabled = doc.lazyValueAt([...S.CODEX_OWN_TABLE, 'enabled']);
      if (enabled.present && enabled.representable && enabled.value === false) {
        return plan(row('already_configured'));
      }
    }
    if (doc && _hasUnownedMemdaFragments(doc, _ownStdioAuthority(opts).script)) {
      throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
    }
    const node = doc ? doc.nodeAt(S.CODEX_OWN_TABLE) : null;
    if (!node) {
      if (tombstoned) return plan(row('tombstoned'));
      const prefix = original.trim() ? `${original.replace(/\s+$/g, '')}\n\n` : '';
      const emitted = `${prefix}${_codexOwnBlockText(expected)}`;
      _verifyTomlOwnEntry(emitted, expected, opts);
      return plan(row('added'), emitted);
    }
    const authority = _ownStdioAuthority(opts);
    let verdict = _classifyOwnTomlEntry(node.value, expected, authority, memdaMcpUrl(memdaPort));
    if (verdict.status === 'conflict') {
      // A conflicted own Node tuple is admitted ONLY with the caller's genuine prior
      // `ensure-memda-entry` proof for this exact client/scope/selector/physical target AND the finite
      // transition shape. The admitted change is exactly the one the existing upgrade edit path
      // applies below — the recorded RAW command (plus the current env_vars spelling when the prior
      // block carried an older finite variant) — and nothing else.
      // BOTH finite transitions are consulted here, exactly as the JSON
      // planner does (`_planOwnJsonEntryEdits`) — the recorded RAW runtime command (`_ownCommandTransition`)
      // AND the recorded RAW stdio script (`_ownScriptTransition`). Before this the Codex TOML path
      // consulted ONLY the command transition, so an UPDATE refused its own earlier release dir
      // (`…\releases\v0.10.7-oldrelease\…` vs `…\releases\v0.10.7-…-r2\…`, same install root) with
      // `conflicts with this install`. Same proof requirement: neither a caller flag nor the record alone
      // widens recognition, and a genuinely foreign entry (no proof) still refuses.
      const transition = _ownCommandTransition(node.value, 'toml', expected, authority, memdaMcpUrl(memdaPort))
        || _ownScriptTransition(node.value, 'toml', expected, authority, memdaMcpUrl(memdaPort));
      const proof = transition
        ? _readPriorOwnEvidence({
          homeDir: opts.homeDir,
          context,
          sources,
          identity: _ownEvidenceIdentity({ format: 'toml', tool: target.tool }),
          format: 'toml',
          logicalPath,
          physicalPath: source.targetPath,
          doc,
          expected,
          authority,
          ownHttpUrl: memdaMcpUrl(memdaPort),
          env: opts.env,
        })
        : null;
      if (!proof) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      const t = proof.transition;
      // The rewritten tuple mirrors the recorded transition: a script swap rewrites `args`, a command
      // swap (or any script swap, which must also land the current runtime) rewrites `command`.
      verdict = {
        status: 'upgrade',
        needsScript: t.needsScript === true,
        needsCommand: t.needsCommand === true || t.needsScript !== true,
        needsEnvVars: t.needsEnvVars === true,
      };
    }
    if (verdict.status === 'exact') return plan(row('already_configured'));
    if (verdict.status === 'convert') {
      // Convert the transport in EITHER direction, replacing only the own
      // block's extent and keeping every supported control line verbatim.
      const region = doc.entryRegion(S.CODEX_OWN_TABLE);
      if (!region) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      const emitted = S.applySourceEdits(original, [{
        start: region.start,
        end: region.end,
        replacement: _codexConvertedBlockText(doc, node.value, expected),
      }]);
      _verifyTomlOwnEntry(emitted, expected, opts);
      return plan(row('updated'), emitted);
    }
    const edits = [];
    // A script swap replaces the ONE `args` entry wholesale with the current own authority
    // (never merged, never appended) — the TOML twin of the JSON planner's `needsScript` edit.
    if (verdict.needsScript) {
      const argsRegion = doc.memberValueRegion(S.CODEX_OWN_TABLE, 'args');
      if (!argsRegion) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      edits.push({ start: argsRegion.start, end: argsRegion.end, replacement: `[${_tomlString(authority.script)}]` });
    }
    if (verdict.needsCommand) {
      const region = doc.memberValueRegion(S.CODEX_OWN_TABLE, 'command');
      if (!region) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
      edits.push({ start: region.start, end: region.end, replacement: _tomlString(authority.command) });
    }
    if (verdict.needsEnvVars) {
      const arrayText = `[${S.CODEX_STDIO_ENV_VARS.map(_tomlString).join(', ')}]`;
      const region = doc.memberValueRegion(S.CODEX_OWN_TABLE, 'env_vars');
      if (region) {
        edits.push({ start: region.start, end: region.end, replacement: arrayText });
      } else {
        const argsRegion = doc.memberPropertyRegion(S.CODEX_OWN_TABLE, 'args');
        if (!argsRegion) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
        edits.push({ start: argsRegion.end, end: argsRegion.end, replacement: `\nenv_vars = ${arrayText}` });
      }
    }
    const emitted = S.applySourceEdits(original, edits);
    _verifyTomlOwnEntry(emitted, expected, opts);
    return plan(row('updated'), emitted);
  } catch (error) {
    source.close();
    throw error;
  }
}

// Thin wrapper: this module owns WHERE the block is installed (the marker constants, the resolved
// stdio script and the HTTP endpoint for this port); the protocol leaf owns WHAT it says.
function memdaAgentMemoryInstructions(memdaPort, opts = {}) {
  // The instruction block names the SAME once-captured own script the config tuple uses.
  return S.buildManagedAgentInstructions({
    beginMarker: AGENT_INSTRUCTIONS_BEGIN,
    endMarker: AGENT_INSTRUCTIONS_END,
    stdioScript: S.captureOwnRuntime(opts).script,
    mcpUrl: memdaMcpUrl(memdaPort),
  });
}

function _upsertMarkedBlock(text, block) {
  const existing = String(text || '').replace(/\r\n/g, '\n');
  const nextBlock = String(block || '').trimEnd() + '\n';
  const start = existing.indexOf(AGENT_INSTRUCTIONS_BEGIN);
  const end = existing.indexOf(AGENT_INSTRUCTIONS_END);
  if (start >= 0 && end > start) {
    const afterEnd = end + AGENT_INSTRUCTIONS_END.length;
    return `${existing.slice(0, start)}${nextBlock}${existing.slice(afterEnd).replace(/^\n+/, '\n')}`;
  }
  const prefix = existing.trimEnd();
  return prefix ? `${prefix}\n\n${nextBlock}` : nextBlock;
}

function _instructionStatus(target, instructionPath, memdaPort, opts = {}) {
  if (!fs.existsSync(instructionPath)) {
    return { kind: 'agent_instructions', tool: target.tool, status: 'not_configured', configPath: instructionPath };
  }
  const existing = fs.readFileSync(instructionPath, 'utf8');
  const expected = memdaAgentMemoryInstructions(memdaPort, opts).trimEnd();
  if (existing.includes(expected)) {
    return { kind: 'agent_instructions', tool: target.tool, status: 'configured', configPath: instructionPath };
  }
  if (existing.includes(AGENT_INSTRUCTIONS_BEGIN) && existing.includes(AGENT_INSTRUCTIONS_END)) {
    return { kind: 'agent_instructions', tool: target.tool, status: 'stale', configPath: instructionPath };
  }
  return { kind: 'agent_instructions', tool: target.tool, status: 'not_configured', configPath: instructionPath };
}

// Default ON in source; `MEMDA_MANAGED_AGENT_INSTRUCTIONS=0` skips
// the write entirely and removes nothing (the file keeps whatever block it already holds). Read per
// call through the canonical parser so a test can toggle process.env between cases.
const managedAgentInstructionsOn = () => boolFlag('MEMDA_MANAGED_AGENT_INSTRUCTIONS', true);

function _ensureInstructionTarget(target, homeDir, memdaPort, opts = {}) {
  if (!_isInstructionTargetDetected(target, homeDir)) {
    return { kind: 'agent_instructions', tool: target.tool, action: 'not_installed' };
  }
  if (!managedAgentInstructionsOn()) {
    return { kind: 'agent_instructions', tool: target.tool, action: 'skipped' };
  }
  const instructionPath = path.join(_home(homeDir), target.instructionPath);
  const status = _instructionStatus(target, instructionPath, memdaPort, opts);
  if (status.status === 'configured') {
    return { kind: 'agent_instructions', tool: target.tool, action: 'already_configured', configPath: instructionPath };
  }
  const existing = _readInstructionText(instructionPath);
  fs.mkdirSync(path.dirname(instructionPath), { recursive: true });
  fs.writeFileSync(instructionPath, _upsertMarkedBlock(existing, memdaAgentMemoryInstructions(memdaPort, opts)));
  // Announce the change, name the file, and tell the user how to opt out. Same
  // `console.warn('[mcp-integration] ...')` style the tombstone reader above uses.
  console.warn(`[mcp-integration] updated the Memda-managed instruction block in ${instructionPath}; set MEMDA_MANAGED_AGENT_INSTRUCTIONS=0 to opt out.`);
  return {
    kind: 'agent_instructions',
    tool: target.tool,
    action: status.status === 'stale' ? 'updated' : 'added',
    configPath: instructionPath,
  };
}

// Read the existing instruction file while keeping "there is nothing
// there" (ENOENT) distinct from "it could not be read". An unreadable file must
// never be silently treated as an EMPTY one — that is exactly the path that
// would overwrite a user's own instructions with a fresh block — so any other
// failure is rethrown and becomes the public boundary's fixed refusal.
function _readInstructionText(instructionPath) {
  try {
    return fs.readFileSync(instructionPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function detectAgentMemoryInstructions(memdaPort, opts = {}) {
  const homeDir = opts.homeDir;
  const scopedOpts = S.scopedOwnRuntime(opts);
  return S.AGENT_INSTRUCTION_TARGETS.map((target) => {
    if (!_isInstructionTargetDetected(target, homeDir)) {
      return { kind: 'agent_instructions', tool: target.tool, status: 'not_installed' };
    }
    return _instructionStatus(target, path.join(_home(homeDir), target.instructionPath), memdaPort, scopedOpts);
  });
}

// The PUBLIC writer boundary for the agent-instruction files. The
// instruction writer is deliberately NOT lock-wrapped (agent memory files are
// not contended), but it must not hand a raw fs failure — an EACCES/ENOTDIR
// message carrying the user's real HOME path — to the CLI or the boot path.
// A genuine owned refusal keeps its code and class; every other value (unknown
// IO, a parser/native failure, a non-Error throw, a path-bearing OS error)
// becomes the ONE fixed UPDATE_FAILED whose message states the outcome is
// unknown. Nothing raw is interpolated, and no `operationCompleted: true` is
// claimed: a failure here means the operation did NOT complete.
function _instructionWriteRefusal(error) {
  if (S.isClientConfigError(error)) return error;
  return new S.ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED');
}

// Ownership evidence: every entry this ensure REPLACES or
// CREATES records its exact original/emitted WHOLE-ENTRY source region plus its
// semantic selector, in the EXISTING gateway snapshot root, with the
// `ensure-memda-entry` operation discriminator so a newest own-inject record can
// never become disableGateway's restore proof. Snapshots are written completely
// BEFORE the first configuration change; a later IO failure reports partial
// progress rather than claiming a rollback.
// The plan shapes handled here are: a composed JSON JOB (own entry + optional
// session-plugin routing in ONE physical document) and a standalone Codex TOML
// plan. ONE snapshot directory records every affected entry of one operation,
// with the operation discriminator that makes it usable only for its own
// restore path.
//
// The ONE identity of an `ensure-memda-entry` own record. The history reader below must
// match on EXACTLY the client/scope/name/selector this writer records, so both sides share one
// literal definition instead of two drifting spellings.
function _ownEvidenceIdentity({ format, tool = '' }) {
  return format === 'toml'
    ? { client: tool, scope: 'global', name: MEMDA_SERVER_NAME, selector: ['mcp_servers', MEMDA_SERVER_NAME] }
    : { client: 'claude', scope: 'global', name: MEMDA_SERVER_NAME, selector: ['mcpServers', MEMDA_SERVER_NAME] };
}

function _settleUnusedHistorySource(source) {
  let closed = null;
  try {
    closed = source.close();
  } catch {
    throw new S.ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED');
  }
  if (closed && closed.ok === false) throw new S.ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED');
}

// A READ-ONLY twin of `_ensurePrivateDirectory`'s admission law: every EXISTING component of the
// snapshot chain below the owned boundary must be a real, non-link directory that this user owns and
// that no one else can write; above it the filesystem is the system's, so root-owned real ancestors
// are legitimate. It creates NOTHING and reports a genuinely missing chain as `false` — absence is the
// honest "no history to read" answer, not a refusal.
function _admitHistoryDirectoryChain(dirPath, boundary, { platform = process.platform, fs: ops = fs, home = homeDirectory() } = {}) {
  const ownedRoot = path.resolve(boundary);
  const target = path.resolve(dirPath);
  if (target !== ownedRoot && !target.startsWith(`${ownedRoot}${path.sep}`)) {
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  if (isWindows(platform)) {
    // NTFS carries no uid/mode, so the walk is replaced by containment in the profile root
    // (which boot already verified) plus "no ancestor is a link". A missing chain is still `false`.
    if (!isUnder(target, home, WIN32)) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    try {
      ops.lstatSync(target);
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    }
    _assertNoLinkAncestors(target, ops);
    return true;
  }
  const parts = target.split(path.sep).filter(Boolean);
  let current = path.sep;
  for (const part of parts) {
    current = path.join(current, part);
    let stat = null;
    try {
      stat = ops.lstatSync(current, { bigint: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    if (current === ownedRoot || current.startsWith(`${ownedRoot}${path.sep}`)) {
      // POSIX: today's law, unchanged — this user owns it and no one else can write it (the
      // Debian user-private-group rule, so a pam_umask 0775 `~/.memda` on the user's own private
      // group stays legitimate). assertPrivate is NOT called here: its `(mode & 0o077) === 0` rule
      // is stricter than this site's law and would refuse existing 0775 chains.
      if (stat.uid !== BigInt(process.getuid()) || !S.isWritableOnlyByOwner(stat)) {
        throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
      }
      continue;
    }
    if (stat.uid === 0n) continue; // system ancestor above the owned boundary
    if (stat.uid === BigInt(process.getuid()) && S.isWritableOnlyByOwner(stat)) continue;
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  return true;
}

// (win32): a link anywhere in the chain defeats containment, so every component of the chain
// must be a real directory (lstat, never stat). A missing component is not a link.
function _assertNoLinkAncestors(target, ops) {
  let current = path.resolve(target);
  for (;;) {
    let link = false;
    try {
      link = isLink(current, { fs: ops });
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    }
    if (link) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function _historyManifestPaths(homeDir, env) {
  const { snapshotRoot: root, ownedBoundary } = S.gatewayPathsFor(homeDir, env);
  if (!_admitHistoryDirectoryChain(root, ownedBoundary)) return [];
  let entries = null;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }
  const names = entries
    .filter((entry) => entry && typeof entry.name === 'string' && entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
  // Snapshot directory names ARE the operation's own ISO stamp (`:`/`.` replaced by `-`), so a
  // descending code-unit sort is newest-first. No timestamp policy is derived from them and no
  // unlock/rewrite permission is inferred. Every name is returned: the scan below stops at the
  // FIRST record that matches, and an unrelated (or newer) operation is closed and skipped without
  // ever hiding an older valid proof.
  names.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0));
  return names.map((name) => path.join(root, name, 'manifest.json'));
}

// Parse the PRIOR tuple from the record's OWN emitted region alone (never from a realpath, a
// basename, a URL prefix or the current config's semantic layer), and require it to be the strict own
// stdio shape with one absolute RAW command and exactly the ONE current stable script argument.
function _priorRecordedTuple({ entry, format, expected, authority, ownHttpUrl }) {
  let values = null;
  try {
    if (format === 'toml') {
      values = S.parseClientConfig(entry.emittedRaw, { format: 'toml' }).valueAt(entry.selector);
    } else {
      if (entry.selector.length !== 2) return null;
      const wrapper = `{ ${JSON.stringify(entry.selector[0])}: { ${entry.emittedRaw} } }`;
      values = S.parseClientConfig(wrapper, { format: 'json' }).valueAt(entry.selector);
    }
  } catch {
    return null; // a recorded region this parser cannot read is not authority
  }
  if (!S.isPlainObject(values)) return null;
  const transition = _ownCommandTransition(values, format, expected, authority, ownHttpUrl)
    || _ownScriptTransition(values, format, expected, authority, ownHttpUrl);
  if (!transition) return null;
  return transition;
}

function _priorOwnRecordProof({ manifest, identity, format, logicalPath, physicalPath, doc, expected, authority, ownHttpUrl }) {
  const files = manifest.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
  if (!Object.prototype.hasOwnProperty.call(files, logicalPath)) return null;
  const row = files[logicalPath];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.path !== logicalPath) return null;
  // A record written before the additive physical binding existed carries NO authority here.
  if (typeof row.physicalPath !== 'string' || row.physicalPath !== physicalPath) return null;
  if (typeof row.hash !== 'string') return null;
  const selectorKey = JSON.stringify(identity.selector);
  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.client !== identity.client || entry.scope !== identity.scope || entry.name !== identity.name) continue;
    if (JSON.stringify(entry.selector) !== selectorKey) continue;
    if (entry.emittedPresent !== true || typeof entry.emittedRaw !== 'string') continue;
    // The CURRENT source bytes must still be EXACTLY the whole region this operation emitted …
    if (!S.entryMatchesEmitted(doc, entry)) continue;
    // … and the prior semantic tuple parsed from that recorded region must be the strict own shape.
    const transition = _priorRecordedTuple({ entry, format, expected, authority, ownHttpUrl });
    if (!transition) continue;
    return Object.freeze({ recordedCommand: transition.recordedCommand, transition });
  }
  return null;
}

/**
 * Search this operation's own history for the newest record that proves a prior `ensure-memda-entry`
 * emitted the exact own entry the current document still holds. Returns that proof (or `null`), and
 * pushes the ONE relied-upon captured source into `sources` so the existing PRE-EFFECT revalidation
 * and the existing once-close `finally` cover it.
 */
function _readPriorOwnEvidence({
  homeDir, context, sources, identity, format, logicalPath, physicalPath, doc, expected, authority, ownHttpUrl, env,
}) {
  for (const manifestPath of _historyManifestPaths(homeDir, env || process.env)) {
    const source = S.captureClientConfigFile(manifestPath, { mutexContext: context, allowMissing: true });
    if (source.text === null) {
      _settleUnusedHistorySource(source);
      continue;
    }
    let manifest = null;
    try {
      manifest = JSON.parse(source.text);
    } catch {
      _settleUnusedHistorySource(source);
      throw new S.ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED', { refusal: 'syntax' });
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
        || manifest.operation !== ENSURE_MEMDA_ENTRY_OPERATION) {
      // Not this operation's history: closed and skipped. Unknown-operation history never upgrades.
      _settleUnusedHistorySource(source);
      continue;
    }
    try {
      S.validateOwnershipManifest(manifest, { operation: ENSURE_MEMDA_ENTRY_OPERATION });
    } catch {
      // A malformed/manual record for OUR operation is a refusal, never a guess.
      _settleUnusedHistorySource(source);
      throw new S.ClientConfigError('CLIENT_CONFIG_RESTORE_REFUSED');
    }
    const proof = _priorOwnRecordProof({
      manifest, identity, format, logicalPath, physicalPath, doc, expected, authority, ownHttpUrl,
    });
    if (!proof) {
      _settleUnusedHistorySource(source);
      continue;
    }
    sources.push(source);
    return proof;
  }
  return null;
}
exports._targetClient = _targetClient;
exports.ensureFailureMessage = ensureFailureMessage;
exports.memdaMcpUrl = memdaMcpUrl;
exports._stdioTransportForced = _stdioTransportForced;
exports._requestedMcpTransport = _requestedMcpTransport;
exports.memdaMcpStdioConfig = memdaMcpStdioConfig;
exports.memdaMcpConfig = memdaMcpConfig;
exports._entryTransport = _entryTransport;
exports._argsEqual = _argsEqual;
exports._expectedOwnConfig = _expectedOwnConfig;
exports._ownStdioAuthority = _ownStdioAuthority;
exports._isRecognizedOwnStdioJsonEntry = _isRecognizedOwnStdioJsonEntry;
exports._classifyOwnJsonEntry = _classifyOwnJsonEntry;
exports._staleStdioScript = _staleStdioScript;
exports._copyWithCommand = _copyWithCommand;
exports._ownCommandTransition = _ownCommandTransition;
exports._targetConfigFileLabel = _targetConfigFileLabel;
exports._ownScriptTransition = _ownScriptTransition;
exports._jsonEntryMatchesExpected = _jsonEntryMatchesExpected;
exports._home = _home;
exports.readMcpTombstones = readMcpTombstones;
exports._captureTombstonesOnce = _captureTombstonesOnce;
exports._isTombstoned = _isTombstoned;
exports._projectDir = _projectDir;
exports._targetBase = _targetBase;
exports._targetPaths = _targetPaths;
exports._legacyClaudeProjectPath = _legacyClaudeProjectPath;
exports._isDetected = _isDetected;
exports._isInstructionTargetDetected = _isInstructionTargetDetected;
exports._readJsonConfig = _readJsonConfig;
exports._planJsonInsertion = _planJsonInsertion;
exports._verifyJsonOwnEntry = _verifyJsonOwnEntry;
exports._planOwnJsonEntryEdits = _planOwnJsonEntryEdits;
exports._jsonStatus = _jsonStatus;
exports._isOrphanTransportPath = _isOrphanTransportPath;
exports._hasUnownedMemdaFragments = _hasUnownedMemdaFragments;
exports._tomlString = _tomlString;
exports._classifyOwnTomlEntry = _classifyOwnTomlEntry;
exports._codexStatus = _codexStatus;
exports._codexOwnBlockText = _codexOwnBlockText;
exports._codexConvertedBlockText = _codexConvertedBlockText;
exports._verifyTomlOwnEntry = _verifyTomlOwnEntry;
exports._planCodexTarget = _planCodexTarget;
exports.memdaAgentMemoryInstructions = memdaAgentMemoryInstructions;
exports._upsertMarkedBlock = _upsertMarkedBlock;
exports._instructionStatus = _instructionStatus;
exports._ensureInstructionTarget = _ensureInstructionTarget;
exports._readInstructionText = _readInstructionText;
exports.detectAgentMemoryInstructions = detectAgentMemoryInstructions;
exports._instructionWriteRefusal = _instructionWriteRefusal;
exports._ownEvidenceIdentity = _ownEvidenceIdentity;
exports._settleUnusedHistorySource = _settleUnusedHistorySource;
exports._admitHistoryDirectoryChain = _admitHistoryDirectoryChain;
exports._assertNoLinkAncestors = _assertNoLinkAncestors;
exports._historyManifestPaths = _historyManifestPaths;
exports._priorRecordedTuple = _priorRecordedTuple;
exports._priorOwnRecordProof = _priorOwnRecordProof;
exports._readPriorOwnEvidence = _readPriorOwnEvidence;
