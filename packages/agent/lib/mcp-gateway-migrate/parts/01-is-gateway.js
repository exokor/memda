'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const DEFAULT_GATEWAY_PORT = 3458;


function managedServers() { const extra = require('@memda/shared/plugin-host').listManagedMcpServers().map((s) => s.name).filter((n) => !S.BUILTIN_MANAGED_SERVERS.includes(n)); return extra.length ? Object.freeze([...S.BUILTIN_MANAGED_SERVERS, ...extra]) : S.BUILTIN_MANAGED_SERVERS; }
function serverClassDefaults() { const out = { ...S.BUILTIN_SERVER_CLASS_DEFAULTS }; for (const s of require('@memda/shared/plugin-host').listManagedMcpServers()) if (!out[s.name]) out[s.name] = s.serverClass; return Object.freeze(out); }

function _home(homeDir) {
  return homeDir || homeDirectory() || process.env.USERPROFILE || '';
}

function _claudeJsonPath(homeDir) {
  return path.join(_home(homeDir), '.claude.json');
}

function _codexTomlPath(homeDir) {
  return path.join(_home(homeDir), '.codex', 'config.toml');
}

function _gatewayUrl(port, name) {
  return `http://127.0.0.1:${Number(port) || DEFAULT_GATEWAY_PORT}/mcp/${name}`;
}

function _readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-client error attribution now lives in the leaf that OWNS the
// fixed client vocabulary — `attributeClient` / `asClient` in
// mcp-client-config.js (see the block above them). Only its callers remain
// here: every per-client capture/parse/plan step below runs inside
// `asClient(clientToken, fn)` so a refusal names the failing client.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Minimal span-tracking JSON reader — only what this module needs: given raw
// JSON text, returns a tree of {start, end, value|entries|items} nodes so a
// specific nested value's exact byte span can be located and spliced without
// touching anything else. `value` for scalars is the JSON.parse()'d value;
// objects expose `entries: Map<key, node>`, arrays expose `items: [node]`.
// ---------------------------------------------------------------------------

function _parseJsonSpans(text) {
  let i = 0;
  const n = text.length;
  function skipWs() { while (i < n && /\s/.test(text[i])) i++; }
  function parseString() {
    const start = i;
    i++; // opening quote
    while (i < n) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') { i++; break; }
      i++;
    }
    return JSON.parse(text.slice(start, i));
  }
  function parseLiteral() {
    const start = i;
    while (i < n && !/[,}\]\s]/.test(text[i])) i++;
    return JSON.parse(text.slice(start, i));
  }
  function parseValue() {
    skipWs();
    const start = i;
    let node;
    const ch = text[i];
    if (ch === '{') node = parseObject();
    else if (ch === '[') node = parseArray();
    else if (ch === '"') node = { value: parseString() };
    else node = { value: parseLiteral() };
    node.start = start;
    node.end = i;
    return node;
  }
  function parseObject() {
    i++; // {
    const entries = new Map();
    skipWs();
    if (text[i] === '}') { i++; return { isObject: true, entries }; }
    for (;;) {
      skipWs();
      const key = parseString();
      skipWs();
      i++; // :
      const val = parseValue();
      entries.set(key, val);
      skipWs();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; break; }
      throw new Error(`malformed JSON object near offset ${i}`);
    }
    return { isObject: true, entries };
  }
  function parseArray() {
    i++; // [
    const items = [];
    skipWs();
    if (text[i] === ']') { i++; return { isArray: true, items }; }
    for (;;) {
      items.push(parseValue());
      skipWs();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; break; }
      throw new Error(`malformed JSON array near offset ${i}`);
    }
    return { isArray: true, items };
  }
  return parseValue();
}

function _navigateJson(root, keyPath) {
  let cur = root;
  for (const key of keyPath) {
    if (!cur || !cur.isObject) return null;
    const next = cur.entries.get(key);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function _objectKeys(node) {
  return node && node.isObject ? Array.from(node.entries.keys()) : [];
}

function _spanText(text, node) {
  return text.slice(node.start, node.end);
}

// Applies a batch of {start, end, replacement} splices computed against a
// single ORIGINAL text snapshot, safely — rightmost span first, so earlier
// offsets are never invalidated by a later replacement changing the length.
function _applySplices(text, ops) {
  const sorted = [...ops].sort((a, b) => b.start - a.start);
  let result = text;
  for (const op of sorted) {
    result = result.slice(0, op.start) + op.replacement + result.slice(op.end);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function _isStdioCommandValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.url) return false;
  const type = String(value.type || '').toLowerCase();
  if (type === 'http' || type === 'streamable-http' || type === 'streamable_http' || type === 'sse') return false;
  return typeof value.command === 'string' && value.command.length > 0;
}

function _claudeEntryKeyPaths(root) {
  // Every (scope, keyPath-into-mcpServers-object) pair present in the file:
  // global -> ['mcpServers'], each project dir -> ['projects', dir, 'mcpServers'].
  const out = [{ scope: 'global', keyPath: ['mcpServers'] }];
  const projects = _navigateJson(root, ['projects']);
  for (const dir of _objectKeys(projects)) {
    out.push({ scope: `project:${dir}`, keyPath: ['projects', dir, 'mcpServers'] });
  }
  return out;
}

// MUTATION discovery is STRICT. A parse/read failure
  // is a refusal, never an empty result — "malformed" must not be mistaken for
  // "nothing to do" and silently skip (or worse, rewrite over) the file.
function _discoverClaudeJsonStrict(text) {
  const doc = S.parseClientConfig(text, { format: 'json' });
  const out = [];
  for (const scope of _claudeScopes(doc)) {
    const keyPath = scope.keyPath;
    if (!doc.exists(keyPath)) continue;
    for (const name of managedServers()) {
      const entryPath = [...keyPath, name];
      const value = doc.valueAt(entryPath);
      if (!S.isPlainObject(value)) continue;
      // An entry declaring BOTH a url and a stdio command is an explicit
      // transport conflict, not a silent skip — the plan refuses before any
      // effect instead of choosing one transport for the user.
      if (value.url && typeof value.command === 'string' && value.command) {
        throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
      }
      if (!_isStdioCommandValue(value)) continue;
      if (value.enabled === false) continue; // explicit client opt-out
      if (scope.scope !== 'global') {
        // A project-scoped opt-out keeps that project's entry untouched. The
        // match is an exact literal list member — never a name/URL heuristic.
        const dir = scope.scope.slice('project:'.length);
        const project = doc.valueAt(['projects', dir]);
        const disabled = S.isPlainObject(project) && Array.isArray(project.disabledMcpServers)
          ? project.disabledMcpServers.filter((item) => typeof item === 'string')
          : [];
        if (disabled.includes(name)) continue;
      }
      out.push({
        client: 'claude',
        scope: scope.scope,
        name,
        command: value.command,
        args: Array.isArray(value.args) ? value.args.slice() : [],
        env: S.isPlainObject(value.env) ? { ...value.env } : {},
        cwd: value.cwd,
        type: value.type,
        // The FULL native affected field map: strict discovery must not drop a
        // control (env_vars, an unknown key, ...) before validation sees it.
        controls: { ...value },
        keyPath: entryPath,
        rawValue: doc.entryRegion(entryPath).raw,
      });
    }
  }
  return out;
}

// Read-only public discovery keeps its historical array shape but is strict by
// construction now: a malformed client file THROWS the fixed parse refusal
// instead of silently reporting "nothing migratable".
function _discoverClaudeJson(homeDir) {
  const text = _readTextSafe(_claudeJsonPath(homeDir));
  if (text == null) return [];
  return _discoverClaudeJsonStrict(text);
}

function _claudeScopes(doc) {
  const out = [{ scope: 'global', keyPath: ['mcpServers'] }];
  const projects = doc.valueAt(['projects']);
  for (const dir of Object.keys(projects || {})) {
    if (!S.isPlainObject(projects[dir])) continue;
    out.push({ scope: `project:${dir}`, keyPath: ['projects', dir, 'mcpServers'] });
  }
  return out;
}

// Codex TOML discovery through the shared native-parser view (no regex reader).
// Dotted/quoted/inline/nested spellings are resolved semantically by the leaf;
// duplicate tables/keys and unrepresentable values refuse the whole plan.
// A `url`-form entry stays out of scope and is left untouched.
function _discoverCodexTomlStrict(text) {
  const doc = S.parseClientConfig(text, { format: 'toml' });
  const out = [];
  for (const name of managedServers()) {
    const tablePath = ['mcp_servers', name];
    const node = doc.nodeAt(tablePath);
    if (!node) continue;
    const values = node.value;
    // An explicit client opt-out is resolved BEFORE
    // any tuple repair — the entry stays byte/inode untouched, is never
    // gateway-routed and produces no ownership evidence.
    if (values.enabled === false) continue;
    if (typeof values.url === 'string' && values.url) {
      // A url-form entry is out of scope and left untouched — UNLESS it
      // ALSO declares a stdio command. That is an explicit transport conflict
      // ("URL+command even if two keys"), never a silent skip: migrating it
      // would pick a winner the user never chose.
      if (typeof values.command === 'string' && values.command) {
        throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
      }
      continue; // url-form — out of scope
    }
    const command = values.command;
    if (typeof command !== 'string' || !command) continue; // not a stdio command entry
    // This module records the entry's WHOLE-ENTRY source region as its
    // ownership evidence, and a legal TOML entry can still have none — an
    // implicit container declared only through dotted keys (`[mcp_servers]`
    // plus `playwright.command = "..."`) has no header to own, and a
    // non-contiguous table (another table's bytes interleaved inside its span)
    // is ambiguous. Both must REFUSE with the same fixed typed code the restore
    // path refuses with, BEFORE the plan records or writes anything: guessing a
    // region would bind evidence to bytes this migration does not own, and
    // dereferencing the absent region would surface a raw TypeError instead of
    // a typed refusal. ONE region is computed here and reused.
    const region = doc.entryRegion(tablePath);
    if (!region) throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    out.push({
      client: 'codex',
      scope: 'global',
      name,
      command,
      args: Array.isArray(values.args) ? values.args.slice() : [],
      env: {},
      envVars: values.env_vars,
      cwd: values.cwd,
      type: values.type,
      controls: { ...values },
      tablePath,
      rawValue: region.raw,
    });
  }
  return out;
}

function _discoverCodexToml(homeDir) {
  const text = _readTextSafe(_codexTomlPath(homeDir));
  if (text == null) return [];
  return _discoverCodexTomlStrict(text);
}

function discoverMigratableServers({ homeDir } = {}) {
  return [..._discoverClaudeJson(homeDir), ..._discoverCodexToml(homeDir)];
}

// ---------------------------------------------------------------------------
// Gateway config generation
// ---------------------------------------------------------------------------

// The ONE place that turns a {command, args, env} tuple into a
// gateway server config entry, applying the managed-set class defaults
// (playwright -> per-session + --isolated, codebase-memory-mcp -> maxRssMb,
// etc). Shared by buildGatewayConfig() (freshly discovered stdio entries) AND
// _regenerateManagedServerEntry() ("config file is gone but clients are
// already gateway-routed" recovery path) so the defaults table is defined
// exactly once.
function _buildServerEntry(name, { command, args, env } = {}) {
  const klass = serverClassDefaults()[name] || 'shared';
  // The implicit `--isolated` append is GONE. User args
  // are preserved EXACTLY; a curated default may only contain `--isolated` if
  // its actual owner already supplied it.
  const finalArgs = (Array.isArray(args) ? args : []).slice();
  const serverConfig = {
    class: klass,
    command,
    args: finalArgs,
    env: env || {},
    idleMs: 600000,
  };
  if (name === 'codebase-memory-mcp') serverConfig.maxRssMb = 1536;
  return serverConfig;
}

function _admitAffectedEntryControls(entry) {
  const controls = S.isPlainObject(entry.controls) ? entry.controls : {};
  const transportFields = entry.client === 'codex' ? S.CODEX_MIGRATION_TRANSPORT_FIELDS : S.CLAUDE_MIGRATION_TRANSPORT_FIELDS;
  for (const key of Object.keys(controls)) {
    if (key === 'enabled') continue; // resolved as an opt-out before routing
    if (transportFields.includes(key)) {
      if (entry.client === 'codex' && key === 'env_vars') {
        throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED'); // inherited/remote requirement
      }
      continue;
    }
    if (entry.client === 'codex') {
      if (!S.isSupportedCodexControl(key, controls[key])) throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
      continue;
    }
    if (!S.isSupportedClaudeControl(key, controls[key])) throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  }
}

function buildGatewayConfig(discovered, { port } = {}) {
  const servers = {};
  const notes = [];
  const byName = new Map();
  // Same-name migration tuples that DIFFER — including
  // cwd/env/scope differences — REFUSE the whole plan before any write instead
  // of silently selecting a winner ("Claude wins"). Identical tuples merge
  // into one gateway entry.
  for (const entry of discovered) {
    if (!managedServers().includes(entry.name)) continue;
    _admitAffectedEntryControls(entry);
    const admission = S.admitThirdPartyMigrationTuple({
      type: entry.type,
      command: entry.command,
      args: entry.args,
      env: entry.env,
      cwd: entry.cwd,
    });
    if (!admission.ok) throw new S.ClientConfigError('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    const existing = byName.get(entry.name);
    if (!existing) {
      byName.set(entry.name, Object.assign({}, entry, { admitted: admission.tuple }));
      continue;
    }
    const same = existing.command === entry.command
      && existing.cwd === entry.cwd
      && S.deepEqualJson(existing.args, entry.args)
      && S.deepEqualJson(existing.env, entry.env);
    if (!same) throw new S.ClientConfigError('CLIENT_CONFIG_CONFLICT');
    notes.push({ name: entry.name, note: 'duplicate_identical', clients: [existing.client, entry.client] });
  }

  for (const [name, entry] of byName.entries()) {
    const serverConfig = _buildServerEntry(name, entry);
    // Forward the declared cwd into the gateway tuple (downstream passes it to
    // the SDK stdio transport); absent cwd is simply absent.
    if (typeof entry.cwd === 'string' && entry.cwd) serverConfig.cwd = entry.cwd;
    servers[name] = serverConfig;
  }

  return { config: { port: Number(port) || DEFAULT_GATEWAY_PORT, servers }, notes };
}

// Client-file splices (claude.json / codex config.toml). The write+rename is the one
// implementation in packages/shared/platform/fs-replace.js; byte-identical reversibility is a property
// of the CONTENT written, which is unchanged — only the transient temp name differs.
function _atomicWriteFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomicSync(filePath, contents);
}

function _atomicWriteJson(filePath, data) {
  _atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

// The gateway's OWN config (mcp-gateway.json): atomic write, no-op when the
// content is byte-identical — history and rationale in lib/mcp-gateway-config-file.js.
function writeGatewayConfig(homeDir, gatewayConfig) {
  const configPath = S._gatewayConfigPath(homeDir);
  return S.writeGatewayConfigFile(configPath, gatewayConfig, _readTextSafe(configPath));
}

function readGatewayConfig(homeDir) {
  const text = _readTextSafe(S._gatewayConfigPath(homeDir));
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Migration (enable / disable)
// ---------------------------------------------------------------------------

function _hashText(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// --- snapshot / manifest -----------------------------------------------------

// Every affected row records the client/scope/name,
// the decoded semantic selector, original presence + exact ORIGINAL whole-entry
// source region, emitted presence + exact EMITTED whole-entry region, plus the
// existing source-file/hash metadata. Snapshot bytes remain the source of truth
// for the original data; literal env already present stays in a private
// directory (0700) with 0600 records and is never logged.
function _writeSnapshot(homeDir, timestamp, plan) {
  const dir = path.join(S._snapshotRoot(homeDir), timestamp);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copies = [
    ['claude.json', plan.claudeText],
    ['codex-config.toml', plan.codexText],
  ];
  for (const [fileName, text] of copies) {
    if (text != null) fs.writeFileSync(path.join(dir, fileName), text, { mode: 0o600 });
  }
  const manifest = S.buildOwnershipManifest({
    operation: S.OPERATIONS[0], // gateway-enable
    timestamp,
    files: {
      claude: plan.claudeText != null
        ? { path: _claudeJsonPath(homeDir), hash: _hashText(plan.claudeText), beforeHash: _hashText(plan.claudeText), afterHash: _hashText(plan.emittedClaude || plan.claudeText) }
        : null,
      codex: plan.codexText != null
        ? { path: _codexTomlPath(homeDir), hash: _hashText(plan.codexText), beforeHash: _hashText(plan.codexText), afterHash: _hashText(plan.emittedCodex || plan.codexText) }
        : null,
    },
    entries: plan.entries,
  });
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { dir, manifestPath, manifest };
}

// Operation-scoped manifest reader: the reader selects the
// intended operation EXPLICITLY, so a newest own-inject (`ensure-memda-entry`)
// record can never become disableGateway's restoration proof. A record that is
// not schema2 with emitted-source proof is read-only/manual — it refuses a
// destructive restore rather than being interpreted as ownership.
function _newestManifest(homeDir, operation) {
  const root = S._snapshotRoot(homeDir);
  let dirs;
  try {
    dirs = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'manifest.json')));
  } catch {
    return null;
  }
  if (!dirs.length) return null;
  dirs.sort();
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const dir = path.join(root, dirs[i]);
    const manifestPath = path.join(dir, 'manifest.json');
    const text = _readTextSafe(manifestPath);
    if (text == null) continue;
    let manifest = null;
    try {
      manifest = JSON.parse(text);
    } catch {
      manifest = null;
    }
    if (!manifest || manifest.operation !== operation) continue;
    S.validateOwnershipManifest(manifest, { operation });
    return { dir, manifestPath, manifest };
  }
  return null;
}

// --- enable --------------------------------------------------------------

// The migration is now a PLAN (pure) followed by validated splices. The
// plan records each affected entry's exact original/emitted whole-entry region
// for the ownership evidence; the caller writes the snapshot COMPLETELY before the
// first client-config replacement.
function _planClaudeMigration(text, entries, gatewayPort) {
  const doc = S.parseClientConfig(text, { format: 'json' });
  const ops = [];
  for (const entry of entries) {
    const valueRegion = doc.memberValueRegion(entry.keyPath.slice(0, -1), entry.keyPath[entry.keyPath.length - 1]);
    // Missing member/value: the document moved under us — refuse rather than
    // write an unproven span. (The WHOLE property must never be replaced by a
    // bare JSON value: that deletes the key/colon and emits malformed JSON.)
    if (!valueRegion) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    // Keep every supported non-transport control's ORIGINAL raw text; replace
    // only the transport projection.
    const kept = [];
    for (const key of doc.memberNames(entry.keyPath)) {
      if (S.CLAUDE_MIGRATION_TRANSPORT_FIELDS.includes(key) || key === 'enabled') continue;
      const propertyRegion = doc.memberPropertyRegion(entry.keyPath, key);
      if (propertyRegion) kept.push(propertyRegion.raw);
    }
    const url = _gatewayUrl(gatewayPort, entry.name);
    const inner = [`"type": "http"`, `"url": ${JSON.stringify(url)}`, ...kept].join(', ');
    ops.push({ start: valueRegion.start, end: valueRegion.end, replacement: `{ ${inner} }` });
  }
  if (!ops.length) return { text, rows: [] };

  const emittedText = S.applySourceEdits(text, ops);
  // Reparse + verify the COMPLETE planned document BEFORE the snapshot or any
  // configuration effect.
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'json' });
  for (const entry of entries) {
    const value = emittedDoc.valueAt(entry.keyPath);
    if (!S.isPlainObject(value) || value.type !== 'http' || value.url !== _gatewayUrl(gatewayPort, entry.name)) {
      throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
    }
  }
  const rows = entries.map((entry) => S.entryEvidence(doc, emittedDoc, entry.keyPath, {
    client: 'claude',
    scope: entry.scope,
    name: entry.name,
  }));
  return { text: emittedText, rows };
}

function _planCodexMigration(text, entries, gatewayPort) {
  const doc = S.parseClientConfig(text, { format: 'toml' });
  const ops = [];
  for (const entry of entries) {
    const region = doc.entryRegion(entry.tablePath);
    if (!region) throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
    // Convert to HTTP by REMOVING every stdio transport field and adding the
    // url — shared controls keep their original source lines verbatim (values,
    // order and missing/empty distinctions are preserved exactly).
    const keptLines = [];
    const deferredTables = [];
    const values = doc.nodeAt(entry.tablePath).value;
    for (const key of Object.keys(values)) {
      if (S.CODEX_TRANSPORT_FIELDS.includes(key)) continue;
      const propertyRegion = doc.memberPropertyRegion(entry.tablePath, key);
      if (!propertyRegion) continue;
      // A nested sub-table belongs AFTER the own table's scalar keys: emitted
      // among them, the `enabled = true` line below would silently become a
      // member of that sub-table.
      const node = doc.nodeAt([...entry.tablePath, key]);
      if (node && node.kind === 'toml-value') keptLines.push(propertyRegion.raw);
      else deferredTables.push(propertyRegion.raw.trim());
    }
    const enabledLine = keptLines.some((line) => /^\s*enabled\s*=/.test(line)) ? '' : 'enabled = true';
    const bodyLines = [...keptLines, ...(enabledLine ? [enabledLine] : []), ...deferredTables];
    // The region is CONTENT-ONLY — `_computeTomlTableRegion` ends at the
    // last owned item and excludes the line break/trivia that follows it, which
    // therefore stays on disk as the caller's own byte. Emitting an extra
    // terminal newline here would double that separator (one blank line per
    // converted table), and because the recorded row's `emittedRaw` is derived
    // from the emitted region (which excludes it too) the restore could never
    // delete it — so byte-identical reversibility broke. The replacement now
    // ends exactly at its last content byte and the outside bytes keep owning
    // the separator (natural EOF / no-newline-EOF / CRLF / trailing comment all
    // fall out of the same rule; no user trivia is ever trimmed).
    const blockHead = `[mcp_servers."${entry.name}"]\nurl = "${_gatewayUrl(gatewayPort, entry.name)}"`;
    const replacement = bodyLines.length ? `${blockHead}\n${bodyLines.join('\n')}` : blockHead;
    ops.push({ start: region.start, end: region.end, replacement });
  }
  if (!ops.length) return { text, rows: [] };
  const emittedText = S.applySourceEdits(text, ops);
  // Reparse + verify the COMPLETE planned semantics BEFORE the snapshot or any
  // configuration effect: a malformed or unintended plan is never written.
  const emittedDoc = S.parseClientConfig(emittedText, { format: 'toml' });
  for (const entry of entries) {
    const value = emittedDoc.valueAt(entry.tablePath);
    if (!S.isPlainObject(value) || value.url !== _gatewayUrl(gatewayPort, entry.name)) {
      throw new S.ClientConfigError('CLIENT_CONFIG_PARTIAL_APPLY');
    }
  }
  // Rows come from the ORIGINAL + the REPARSED EMITTED document, never from a
  // hand-built raw string.
  const rows = entries.map((entry) => S.entryEvidence(doc, emittedDoc, entry.tablePath, {
    client: 'codex',
    scope: entry.scope,
    name: entry.name,
  }));
  return { text: emittedText, rows };
}

// Is a given MANAGED_SERVERS name currently gateway-routed in
// EITHER client config, right now? Unlike discoverMigratableServers() (which
// only ever returns entries STILL in stdio form), this answers "yes" for a
// server that was already migrated — the case _mergedGatewayConfig needs to
// detect when mcp-gateway.json itself has gone missing.
// Read-only routing detection over ALREADY-CAPTURED text (no re-read, no
// lock-taking): used by the "mcp-gateway.json was deleted" regeneration
// path. A malformed file simply has no routing to detect here — mutation
// discovery is strict separately.
function _isGatewayRouteUrl(url, port) {
  const raw = String(url || '');
  return raw.startsWith(`http://127.0.0.1:${port}/mcp/`) || raw.startsWith(`http://localhost:${port}/mcp/`);
}

function _isGatewayRoutedInClaudeText(text, name, port) {
  if (text == null) return false;
  let doc;
  try {
    doc = S.parseClientConfig(text, { format: 'json' });
  } catch {
    return false;
  }
  for (const { keyPath } of _claudeScopes(doc)) {
    const value = doc.valueAt([...keyPath, name]);
    if (!S.isPlainObject(value)) continue;
    if (_isGatewayRouteUrl(value.url, port)) return true;
  }
  return false;
}

function _isGatewayRoutedInCodexText(text, name, port) {
  if (text == null) return false;
  let doc;
  try {
    doc = S.parseClientConfig(text, { format: 'toml' });
  } catch {
    return false;
  }
  const node = doc.nodeAt(['mcp_servers', name]);
  return Boolean(node) && _isGatewayRouteUrl(node.value.url, port);
}

function _detectGatewayRoutedManagedServers(texts, port) {
  return managedServers().filter((name) => _isGatewayRoutedInClaudeText(texts.claude, name, port)
    || _isGatewayRoutedInCodexText(texts.codex, name, port));
}

// Builds the gateway config that should be on disk after this
// enableGateway() call, covering THREE sources so it is never silently
// skipped or left partial:
//   (a) newly discovered stdio entries this call is migrating (`discovered`)
//   (b) whatever's already in the EXISTING mcp-gateway.json, preserved
//       verbatim for any server name (a) doesn't touch — an operator's hand
//       edits (custom idleMs, maxRssMb, class) must survive re-enable
//   (c) if the config file is simply GONE but the client configs already
//       route a managed server through the gateway ("someone deleted
//       mcp-gateway.json after a successful migration" case), regenerate that
//       server's entry from the newest migration snapshot's recorded
//       command/args/env, run back through the SAME class-defaults table (a)
//       and buildGatewayConfig() use (_buildServerEntry) — never a duplicate
//       table.
function _mergedGatewayConfig(homeDir, discovered, gatewayPort, texts = {}) {
  const { config: builtConfig } = buildGatewayConfig(discovered, { port: gatewayPort });
  const servers = { ...builtConfig.servers };

  const existing = texts.gatewayText ? _parseGatewayConfigText(texts.gatewayText) : readGatewayConfig(homeDir);
  if (existing && existing.servers && typeof existing.servers === 'object' && !Array.isArray(existing.servers)) {
    for (const [name, entry] of Object.entries(existing.servers)) {
      if (!servers[name]) servers[name] = entry; // preserved verbatim
    }
  } else {
    const routedNames = _detectGatewayRoutedManagedServers(texts, gatewayPort);
    if (routedNames.length) {
      // Regeneration reads the EXISTING gateway-enable snapshot root only —
      // an own-inject record can never authorize a gateway server entry.
      const manifestInfo = _newestManifest(homeDir, S.OPERATIONS[0]);
      if (manifestInfo) S.validateOwnershipManifest(manifestInfo.manifest, { operation: S.OPERATIONS[0] });
      const manifestEntries = manifestInfo && Array.isArray(manifestInfo.manifest.entries) ? manifestInfo.manifest.entries : [];
      // A routed managed server whose ORIGINAL tuple cannot be proven
      // REFUSES the whole operation before any effect. The previous behavior
      // (skip the unproven name) wrote a gateway config that silently omitted a
      // server the client still routes at — a config that reads as healthy
      // while the server is gone. There is no URL-prefix/name fallback and no
      // own-inject (ensure-memda-entry) record is ever consulted here.
      const refuseUnproven = () => { throw new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST'); };
      for (const name of routedNames) {
        if (servers[name]) continue;
        // Ownership rows carry no decoded command/args/env. Recover the
        // ORIGINAL tuple from the row's recorded ORIGINAL source region, and
        // only while the CURRENT document still proves the exact emitted region
        // we recorded (i.e. the client is still routed through this gateway).
        const row = manifestEntries.find((entry) => entry
          && entry.name === name
          && entry.emittedPresent === true
          && typeof entry.originalRaw === 'string'
          && entry.originalRaw
          && Array.isArray(entry.selector));
        if (!row) refuseUnproven(); // missing/ambiguous proof: never claim a healthy gateway

        const isCodex = row.selector[0] === 'mcp_servers';
        if (row.client !== (isCodex ? 'codex' : 'claude')) refuseUnproven();
        const sourceText = isCodex ? texts.codex : texts.claude;
        if (typeof sourceText !== 'string' || !sourceText) refuseUnproven();
        let doc = null;
        try {
          doc = S.parseClientConfig(sourceText, { format: isCodex ? 'toml' : 'json' });
        } catch {
          refuseUnproven();
        }
        const scope = row.scope && String(row.scope).startsWith('project:')
          ? String(row.scope).slice('project:'.length)
          : null;
        const selector = isCodex
          ? ['mcp_servers', name]
          : (scope ? ['projects', scope, 'mcpServers', name] : ['mcpServers', name]);
        // The recorded row must name EXACTLY the selector this scope resolves
        // to — a hand-edited scope/selector is not this operation's proof.
        if (row.selector.length !== selector.length
          || row.selector.some((segment, index) => String(segment) !== String(selector[index]))) {
          refuseUnproven();
        }
        const current = doc.entryRegion(selector);
        if (!current || current.raw !== row.emittedRaw) refuseUnproven(); // proof lost

        // ORIGINAL entry, parsed from the recorded ORIGINAL region alone.
        let originalEntry = null;
        try {
          originalEntry = isCodex
            ? S.parseClientConfig(row.originalRaw, { format: 'toml' }).valueAt(['mcp_servers', name])
            : JSON.parse(`{ ${row.originalRaw} }`)[name];
        } catch {
          originalEntry = null;
        }
        if (!S.isPlainObject(originalEntry)) refuseUnproven();

        const serverConfig = _buildServerEntry(name, {
          command: originalEntry.command,
          args: originalEntry.args,
          env: originalEntry.env,
        });
        if (typeof originalEntry.cwd === 'string' && originalEntry.cwd) serverConfig.cwd = originalEntry.cwd;
        servers[name] = serverConfig;
      }
    }
  }

  return { port: gatewayPort, servers };
}

function _parseGatewayConfigText(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!S.isClientConfigError(error)) {
      // A malformed gateway config is NOT silently treated as absent here; the
      // caller's lock-scoped capture/parse owns that decision.
    }
    return null;
  }
}

// Bounded admission of a fixed `{phase, code}` row drawn from the existing
// finite vocabulary: at most one row per phase (the error leaf enforces the
// same contract), and an unknown phase/code is dropped rather than forwarded.
function _pushCleanupIssue(issues, phase, code) {
  if (!S._CLEANUP_PHASE_SET.has(phase) || !S._CLEANUP_CODE_SET.has(code)) return false;
  if (issues.some((row) => row.phase === phase)) return false;
  issues.push(Object.freeze({ phase, code }));
  return true;
}

function _mergeCleanupIssues(baseRows, observedRows) {
  const merged = [];
  const phases = new Set();
  const rows = [...(Array.isArray(baseRows) ? baseRows : []), ...(observedRows || [])];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (!S._CLEANUP_PHASE_SET.has(row.phase) || !S._CLEANUP_CODE_SET.has(row.code)) continue;
    if (phases.has(row.phase)) continue;
    phases.add(row.phase);
    merged.push(Object.freeze({ phase: row.phase, code: row.code }));
  }
  return merged;
}
exports.managedServers = managedServers;
exports.serverClassDefaults = serverClassDefaults;
exports._home = _home;
exports._claudeJsonPath = _claudeJsonPath;
exports._codexTomlPath = _codexTomlPath;
exports._gatewayUrl = _gatewayUrl;
exports._readTextSafe = _readTextSafe;
exports._parseJsonSpans = _parseJsonSpans;
exports._navigateJson = _navigateJson;
exports._objectKeys = _objectKeys;
exports._spanText = _spanText;
exports._applySplices = _applySplices;
exports._isStdioCommandValue = _isStdioCommandValue;
exports._claudeEntryKeyPaths = _claudeEntryKeyPaths;
exports._discoverClaudeJsonStrict = _discoverClaudeJsonStrict;
exports._discoverClaudeJson = _discoverClaudeJson;
exports._claudeScopes = _claudeScopes;
exports._discoverCodexTomlStrict = _discoverCodexTomlStrict;
exports._discoverCodexToml = _discoverCodexToml;
exports.discoverMigratableServers = discoverMigratableServers;
exports._buildServerEntry = _buildServerEntry;
exports._admitAffectedEntryControls = _admitAffectedEntryControls;
exports.buildGatewayConfig = buildGatewayConfig;
exports._atomicWriteFile = _atomicWriteFile;
exports._atomicWriteJson = _atomicWriteJson;
exports.writeGatewayConfig = writeGatewayConfig;
exports.readGatewayConfig = readGatewayConfig;
exports._hashText = _hashText;
exports._writeSnapshot = _writeSnapshot;
exports._newestManifest = _newestManifest;
exports._planClaudeMigration = _planClaudeMigration;
exports._planCodexMigration = _planCodexMigration;
exports._isGatewayRouteUrl = _isGatewayRouteUrl;
exports._isGatewayRoutedInClaudeText = _isGatewayRoutedInClaudeText;
exports._isGatewayRoutedInCodexText = _isGatewayRoutedInCodexText;
exports._detectGatewayRoutedManagedServers = _detectGatewayRoutedManagedServers;
exports._mergedGatewayConfig = _mergedGatewayConfig;
exports._parseGatewayConfigText = _parseGatewayConfigText;
exports._pushCleanupIssue = _pushCleanupIssue;
exports._mergeCleanupIssues = _mergeCleanupIssues;
