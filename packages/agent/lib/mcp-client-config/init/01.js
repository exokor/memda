'use strict';
const S = require('../state');
const freezeSecondary = require('../parts/01-freeze-secondary');
const isSupported = require('../parts/02-is-supported');
const planEntry = require('../parts/03-plan-entry');
const SCHEMA_VERSION = 2;



// The ONE
// pure leaf that owns MCP client-config parsing, source-region selection,
// validated source edits, the finite shared-control/transport policy and the
// single fixed ClientConfigError code -> message map.
//
// PURITY CONTRACT: requiring this module loads
// only Node builtins. Both parser packages are required lazily INSIDE the parse
// operations, so `ClientConfigError` construction and importing a mutation
// owner never pulls a parser (or the lock driver) into a boot path
// (the installer forwarder loads
// the template integration before any installed dependency exists).
//
// SOURCE OF TRUTH: this module never reserializes a whole user document. It
// yields exact JS string offsets so callers splice only the region they own and
// every unrelated byte — comments, ordering, whitespace, CRLF, Unicode —
// survives untouched.

// ---------------------------------------------------------------------------
// Fixed error vocabulary. One code -> one message; no
// caller-supplied message, no raw path/parser/native/env interpolation.
// `secondaryIssues` is a bounded list of fixed-phase/fixed-code observations,
// never an OS error object.
// ---------------------------------------------------------------------------

S.ERROR_MESSAGES = Object.freeze({
  // Lock / admission.
  CLIENT_CONFIG_LOCK_UNAVAILABLE: 'client-config lock is unavailable; no configuration was changed',
  CLIENT_CONFIG_LOCK_TIMEOUT: 'client-config lock admission timed out; no configuration was changed',
  CLIENT_CONFIG_UPDATE_FAILED: 'client-config update failed; the operation outcome is unknown',
  CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED: 'client-config update completed but lock cleanup did not',
  // Collaborators.
  CLIENT_CONFIG_PARSE_REFUSED: 'client configuration could not be parsed safely; nothing was changed',
  CLIENT_CONFIG_CONTEXT_UNSUPPORTED: 'client configuration is outside the supported subset; nothing was changed',
  CLIENT_CONFIG_CONFLICT: 'client configuration conflicts with the planned change; nothing was changed',
  CLIENT_CONFIG_OWNERSHIP_LOST: 'client configuration ownership could not be proven; nothing was changed',
  CLIENT_CONFIG_PARTIAL_APPLY: 'client configuration update stopped after a partial write',
  CLIENT_CONFIG_RESTORE_REFUSED: 'recorded ownership evidence does not match the current configuration; restore refused',
});

S.ERROR_CODES = Object.freeze(Object.keys(S.ERROR_MESSAGES));

// Finite cleanup phases/codes: at most one row per phase.
S.SECONDARY_PHASES = Object.freeze(['rollback', 'database-close', 'directory-close']);
S.SECONDARY_CODES = Object.freeze(['BUSY', 'IO_ERROR', 'OWNERSHIP', 'UNAVAILABLE']);

// WHICH client configuration refused, and WHY, as two more FIXED
// vocabularies. Both exist only so one log line can name the failing client
// and the kind of refusal — never a path, file name, parser message or any
// other user text (the error class itself refuses free text in either field).
//
// DERIVED from the two owners that capture, parse, plan and write per-client
// documents. `mcp-gateway-migrate.js` (its path helpers, and the `client`-
// carrying row it records for each of them):
//   'claude-code'     -> ~/.claude.json                          (_claudeJsonPath)
//   'codex'           -> ~/.codex/config.toml                    (_codexTomlPath)
//   'gateway-config'  -> ~/.memda/mcp-gateway.json               (_gatewayConfigPath)
//   'gateway-history' -> ~/.memda/live-data/mcp-gateway-snapshots/<stamp>/manifest.json
//                                                                (_snapshotRoot)
// and `mcp-integration.js`'s MCP_TARGETS writer, whose MCP_TARGET_CLIENTS maps
// every ensure target id onto one of these tokens (no ensure target is
// anonymous):
//   'claude-code'     -> ~/.claude.json (claude-code-user) and .mcp.json (claude-code-project)
//   'codex'           -> ~/.codex/config.toml
//   'cursor'          -> .cursor/mcp.json
//   'windsurf'        -> .codeium/windsurf/mcp_config.json
//   'claude-desktop'  -> Library/Application Support/Claude/claude_desktop_config.json
S.CLIENT_CONFIG_CLIENTS = Object.freeze([
  'claude-code',
  'codex',
  'cursor',
  'windsurf',
  'claude-desktop',
  'gateway-config',
  'gateway-history',
]);

// One fixed class per refusal SHAPE. `syntax` is the format's own parse error
// (JSON / jsonc / TOML: comments the strict options reject, trailing commas,
// unterminated constructs); `duplicate-key` is one key defined twice at the
// same depth; `shape` is a document that parsed but whose STRUCTURE the
// supported subset cannot represent (wrong top-level type, non-property child,
// missing key/value node, unknown node type, bad `removed` item).
S.CLIENT_CONFIG_REFUSALS = Object.freeze([
  'empty',
  'bom',
  'encoding',
  'syntax',
  'duplicate-key',
  'shape',
]);

// The client-config LOCK's fixed PHASE vocabulary. A
// `CLIENT_CONFIG_LOCK_UNAVAILABLE` says only "the lock was unavailable"; the
// fenced soak proved that is not enough to name the branch that refused. The
// class therefore accepts ONE more fixed field — `step`, the lock phase that
// refused — so one log line can say WHERE without exporting a path, a file name
// or a message. DERIVED from the lock's own refusal funnels
// (packages/agent/lib/client-config-lock/parts/02-errno.js and 03-observe-sidecar.js):
//   lock_home          HOME resolution (option validation included)
//   lock_dir           lock-directory resolution
//   lock_ancestor      the ancestor walk, directory admission and its guards
//   lock_mutex_create  the exclusive `client-config.sqlite` create
//   lock_mutex_stat    the existing-database metadata admission and its
//                      re-observation at every named boundary
//   lock_mutex_open    the native connection open on the mutex file
//   lock_legacy_marker the fixed `client-config.lock` refusal marker
//   lock_runtime       the runtime hold: seam/clock refusals, and the raw
//                      SQLite/file failures converted there
//   lock_integrity     the `PRAGMA quick_check` result
//   lock_sidecar       the reserved sidecar observation / reservation check
S.LOCK_STEPS = Object.freeze([
  'lock_home',
  'lock_dir',
  'lock_ancestor',
  'lock_mutex_create',
  'lock_mutex_stat',
  'lock_mutex_open',
  'lock_legacy_marker',
  'lock_runtime',
  'lock_integrity',
  'lock_sidecar',
]);

// A SECOND fixed phase
// vocabulary, owned HERE beside LOCK_STEPS because it is the same kind of field on
// the same class — the `step` a `CLIENT_CONFIG_OWNERSHIP_LOST` refusal carries. It
// names WHICH capture / revalidate / replace branch proved ownership was lost, using
// the identical pattern as LOCK_STEPS (one frozen token per refusal funnel, attached
// by the lock parts; free text refused by construction). DERIVED from the
// ownership-loss funnels in packages/agent/lib/client-config-lock/parts/02-errno.js and
// 03-observe-sidecar.js:
//   capture_inode_swap   the opened object's identity moved between lstat and open
//   capture_torn_read    a short read / growth bookend while capturing bytes
//   capture_read_failed  the raw open→read→decode failure under capture
//   revalidate_presence  closed source, unresolved/absent leaf, or a retargeted alias
//   revalidate_identity  the target's inode/mode/uid/nlink moved
//   revalidate_bytes     the guard read no longer matches the captured bytes
//   revalidate_symlink   the recorded symlink leaf changed
//   replace_scratch      the scratch parent/leaf identity moved before the rename
//   parent_deferred      the deferred-parent step's ancestor moved
//   parent_binding       the admitted parent is no longer bound to its canonical path
S.OWNERSHIP_STEPS = Object.freeze([
  'capture_inode_swap',
  'capture_torn_read',
  'capture_read_failed',
  'revalidate_presence',
  'revalidate_identity',
  'revalidate_bytes',
  'revalidate_symlink',
  'replace_scratch',
  'parent_deferred',
  'parent_binding',
]);

// The errno/SQLite class a RAW lock failure was converted from — the
// second fixed field of a converted failure, never its message. `other` is the
// ONE catch-all; an unmapped errno or SQLite code lands there rather than
// leaking a number or a string off the wire.
S.LOCK_ERRNO_CLASSES = Object.freeze([
  'EACCES',
  'EPERM',
  'EROFS',
  'ENOENT',
  'SQLITE_CANTOPEN',
  'SQLITE_READONLY',
  'SQLITE_IOERR',
  'SQLITE_BUSY',
  'other',
]);

// WHICH client config file refused, and WHICH own entry is in it, as two MORE
// fixed vocabularies — so the installer can print ONE actionable line (file + entry + remedy) without
// ever carrying a path, an entry name or a command read from the user's document. Both are derived
// from `mcp-integration.js`'s OWN target table: `client` names the client, `configFile` names the file
// it writes, `entry` names the single server this product ever manages.
S.CLIENT_CONFIG_ENTRY_NAMES = Object.freeze(['memda']);

S.CLIENT_CONFIG_FILE_LABELS = Object.freeze([
  '~/.claude.json',
  '<project>/.mcp.json',
  '~/.codex/config.toml',
  '~/.cursor/mcp.json',
  '~/.codeium/windsurf/mcp_config.json',
  '~/Library/Application Support/Claude/claude_desktop_config.json',
]);

S._ERROR_CODE_SET = new Set(S.ERROR_CODES);
S._ENTRY_NAME_SET = new Set(S.CLIENT_CONFIG_ENTRY_NAMES);
S._CONFIG_FILE_LABEL_SET = new Set(S.CLIENT_CONFIG_FILE_LABELS);
S._SECONDARY_PHASE_SET = new Set(S.SECONDARY_PHASES);
S._SECONDARY_CODE_SET = new Set(S.SECONDARY_CODES);
S._CLIENT_SET = new Set(S.CLIENT_CONFIG_CLIENTS);
S._REFUSAL_SET = new Set(S.CLIENT_CONFIG_REFUSALS);
// The class validates `step` against ONE set; both fixed phase vocabularies
// (the lock's and the ownership-loss phases) are admitted here, at the owner, so the
// lock parts only READ a token and never mutate this set.
S._LOCK_STEP_SET = new Set([...S.LOCK_STEPS, ...S.OWNERSHIP_STEPS]);
S._LOCK_ERRNO_SET = new Set(S.LOCK_ERRNO_CLASSES);
// The complete set of field names `ClientConfigError` accepts. Anything else in
// the options bag is a programming error (see `_readOwnDataOption`).
S._OPTION_NAMES = new Set(['operationCompleted', 'secondaryIssues', 'client', 'refusal', 'step', 'errnoClass', 'entry', 'configFile']);

S.ClientConfigError = class ClientConfigError extends Error {
  // The class itself is the brand, as a true PRIVATE field — not a
  // module-global registry and not a `WeakSet`. `Object.create(ClientConfigError.prototype)`
  // with correct-looking own `name`/`code`/`message` DATA fields (and any raw
  // `cause`/`stack` it wants to carry) has no `#owned` slot, so it can never be
  // admitted as a safe owned error no matter how faithful its shape is.
  #owned = true;

  static isOwnedBrand(value) {
    try {
      return #owned in value;
    } catch {
      return false;
    }
  }

  // `code` MUST be one of the fixed codes above. `options` accepts only the
  // bounded fields below — anything else (a raw message, cause, path, tuple)
  // is a programming error and is refused rather than leaked.
  //
  // SAFETY BOUNDARY: `name`, `code`, `message`, `stack` and the
  // bounded option fields are installed as non-writable, non-configurable own
  // DATA properties. There is deliberately NO module-global error registry: the
  // class itself is the brand, and `isClientConfigError()` re-validates the own
  // DATA descriptors, so a genuine instance can never be mutated into carrying
  // raw private text (or an accessor) and still read as a safe fixed error.
  constructor(code, options = {}) {
    if (typeof code !== 'string' || !S._ERROR_CODE_SET.has(code)) {
      throw new TypeError('ClientConfigError: invalid code');
    }
    // Options are read as OWN DATA descriptors only: no accessor, iterator,
    // `toJSON` or other trap-driven shape is ever invoked, and an unexpected
    // shape refuses with a fixed TypeError that interpolates nothing.
    const operationCompleted = freezeSecondary._readOwnDataOption(options, 'operationCompleted');
    const secondaryIssues = freezeSecondary._readOwnDataOption(options, 'secondaryIssues');
    const client = freezeSecondary._readOwnDataOption(options, 'client');
    const refusal = freezeSecondary._readOwnDataOption(options, 'refusal');
    const step = freezeSecondary._readOwnDataOption(options, 'step');
    const errnoClass = freezeSecondary._readOwnDataOption(options, 'errnoClass');
    const entry = freezeSecondary._readOwnDataOption(options, 'entry');
    const configFile = freezeSecondary._readOwnDataOption(options, 'configFile');
    // Both new fields admit ONLY a member of their fixed vocabulary, and
    // `refusal` is meaningful only for the parse refusal it classifies. A path,
    // file name, parser message or any other free text is a programming error
    // and is refused here — it can therefore never reach an installed field (or
    // a log line derived from one).
    if (client !== undefined && !S._CLIENT_SET.has(client)) throw new TypeError('ClientConfigError: invalid client');
    if (refusal !== undefined && !S._REFUSAL_SET.has(refusal)) throw new TypeError('ClientConfigError: invalid refusal');
    if (refusal !== undefined && code !== 'CLIENT_CONFIG_PARSE_REFUSED') {
      throw new TypeError('ClientConfigError: refusal requires CLIENT_CONFIG_PARSE_REFUSED');
    }
    // The lock's phase token and the errno/SQLite class of the raw
    // failure it converted are TWO MORE closed vocabularies. Free text — a path,
    // a file name, a message — is refused HERE, so it can never reach an
    // installed field or a log line derived from one.
    if (step !== undefined && !S._LOCK_STEP_SET.has(step)) throw new TypeError('ClientConfigError: invalid step');
    if (errnoClass !== undefined && !S._LOCK_ERRNO_SET.has(errnoClass)) throw new TypeError('ClientConfigError: invalid errnoClass');
    // The two fields that make ONE conflict line actionable. Both admit ONLY a member of their
    // fixed vocabulary, so an entry name or a file label read out of the user's document is refused
    // here and can never reach an installed field (or a printed line derived from one).
    if (entry !== undefined && !S._ENTRY_NAME_SET.has(entry)) throw new TypeError('ClientConfigError: invalid entry');
    if (configFile !== undefined && !S._CONFIG_FILE_LABEL_SET.has(configFile)) throw new TypeError('ClientConfigError: invalid configFile');
    // `configFile` is admitted for the OTHER located refusal too.
    // "client configuration ownership could not be proven" is the same class of refusal as the planned-
    // change conflict — an own `memda` region CTM wrote is no longer provable as its own — and it is
    // exactly the one that reached the installer as `MCP setup failed: client configuration ownership
    // could not be proven; nothing was changed`, naming no file and no remedy. The label vocabulary is
    // unchanged (a path or any free text is still refused above), so this widens WHICH code may carry a
    // location, never what a location may say.
    if (configFile !== undefined && code !== 'CLIENT_CONFIG_CONFLICT' && code !== 'CLIENT_CONFIG_OWNERSHIP_LOST') {
      throw new TypeError('ClientConfigError: configFile requires CLIENT_CONFIG_CONFLICT or CLIENT_CONFIG_OWNERSHIP_LOST');
    }
    super(S.ERROR_MESSAGES[code]);
    // Materialize V8's own `stack` first, then pin it: sealing it here means no
    // lazy accessor can appear later on a supposedly immutable error.
    const ownStack = this.stack;
    Object.defineProperty(this, 'name', { value: 'ClientConfigError', enumerable: false, writable: false, configurable: false });
    Object.defineProperty(this, 'code', { value: code, enumerable: true, writable: false, configurable: false });
    Object.defineProperty(this, 'message', { value: S.ERROR_MESSAGES[code], enumerable: false, writable: false, configurable: false });
    Object.defineProperty(this, 'stack', {
      value: typeof ownStack === 'string' ? ownStack : '',
      enumerable: false,
      writable: false,
      configurable: false,
    });
    if (operationCompleted === true) {
      Object.defineProperty(this, 'operationCompleted', { value: true, enumerable: true, writable: false, configurable: false });
    }
    if (secondaryIssues !== undefined) {
      Object.defineProperty(this, 'secondaryIssues', {
        value: freezeSecondary._freezeSecondaryIssues(secondaryIssues),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    // Installed exactly like the fields above — immutable own DATA, and
    // only when the caller actually supplied one.
    if (client !== undefined) {
      Object.defineProperty(this, 'client', { value: client, enumerable: true, writable: false, configurable: false });
    }
    if (refusal !== undefined) {
      Object.defineProperty(this, 'refusal', { value: refusal, enumerable: true, writable: false, configurable: false });
    }
    // Installed exactly like the fields above — immutable own DATA, and
    // only when the caller actually supplied one.
    if (step !== undefined) {
      Object.defineProperty(this, 'step', { value: step, enumerable: true, writable: false, configurable: false });
    }
    if (errnoClass !== undefined) {
      Object.defineProperty(this, 'errnoClass', { value: errnoClass, enumerable: true, writable: false, configurable: false });
    }
    // Installed exactly like the fields above — immutable own DATA, and only when supplied.
    if (entry !== undefined) {
      Object.defineProperty(this, 'entry', { value: entry, enumerable: true, writable: false, configurable: false });
    }
    if (configFile !== undefined) {
      Object.defineProperty(this, 'configFile', { value: configFile, enumerable: true, writable: false, configurable: false });
    }
    Object.preventExtensions(this); // no caller can graft extra fields onto a safe error
  }
};

// ---------------------------------------------------------------------------
// JSON (jsonc-parser 3.3.1, lazily required).
//
// Strict options: comments, trailing commas and empty content are REFUSED for
// an existing document. parseTree is fault-tolerant, so we
// additionally require zero errors, complete EOF and an explicitly traversed
// duplicate-key check before any caller navigates by key (findNodeAtLocation
// keeps the first match and silently overwrites repeats, so duplicate
// detection must never rely on object lookup).
// ---------------------------------------------------------------------------

S.JSON_PARSE_OPTIONS = Object.freeze({
  disallowComments: true,
  allowTrailingComma: false,
  allowEmptyContent: false,
});

S.ClientConfigDocument = class ClientConfigDocument {
  constructor(raw) {
    this.format = raw.format;
    this.text = raw.text;
    this.root = raw.root;
    this._arrayTables = raw.arrayTables || null;
  }

  _jsonNode(keyPath) {
    let node = this.root;
    for (const key of keyPath) {
      if (!node || node.kind !== 'object') return null;
      const entry = node.byKey.get(key);
      if (!entry) return null;
      node = entry.value;
    }
    return node;
  }

  _jsonEntry(keyPath) {
    if (!keyPath.length) return null;
    const parent = this._jsonNode(keyPath.slice(0, -1));
    if (!parent || parent.kind !== 'object') return null;
    return parent.byKey.get(keyPath[keyPath.length - 1]) || null;
  }

  // Navigate the SEMANTIC tree: dotted, quoted, inline and implicit spellings
  // all resolve through decoded segments, independent of physical layout.
  _tomlNode(pathSegments) {
    let node = this.root;
    for (const segment of pathSegments) {
      if (!node || !node.children) return null;
      const child = node.children.get(String(segment));
      if (!child) return null;
      node = child;
    }
    return node || null;
  }

  _tomlTable(pathSegments) {
    const node = this._tomlNode(pathSegments);
    return node && node.kind === 'table' ? node : null;
  }

  _tomlValueRecord(pathSegments) {
    const node = this._tomlNode(pathSegments);
    return node && node.kind === 'value' ? node : null;
  }

  // Decoded value at a semantic path, or null when absent. Ambiguity was
  // refused at parse time, so a non-null result is the single definition.
  valueAt(pathSegments) {
    const node = this.nodeAt(pathSegments);
    return node ? node.value : null;
  }

  nodeAt(pathSegments) {
    if (!Array.isArray(pathSegments)) return null;
    if (this.format === 'json') {
      const node = this._jsonNode(pathSegments);
      return node
        ? { value: isSupported._jsonValueOf(node), start: node.start, end: node.end, raw: node.raw, kind: node.kind }
        : null;
    }
    const record = this._tomlValueRecord(pathSegments);
    if (record) {
      return { value: isSupported._tomlNodeValue(record), start: record.start, end: record.end, raw: this.text.slice(record.start, record.end), kind: 'toml-value' };
    }
    const table = this._tomlTable(pathSegments);
    if (table) {
      const extent = isSupported._tomlNodeExtent(table);
      if (!extent) return null;
      return {
        value: isSupported._tomlNodeValue(table),
        start: extent.start,
        end: extent.end,
        raw: this.text.slice(extent.start, extent.end),
        kind: 'toml-table',
      };
    }
    return null;
  }

  exists(pathSegments) {
    if (this.format === 'json') return Boolean(this._jsonNode(pathSegments));
    // Never decodes: an unrelated opaque value still EXISTS without refusing.
    return Boolean(this._tomlNode(pathSegments));
  }

  // NON-THROWING decode of ONE path. `{present, representable, value}`
  // — an opaque value (date/time, inf/nan, array-of-tables, exotic nesting) is
  // reported as `representable:false` instead of refusing the document. This
  // is what lets a planner inspect one native field FIRST (an explicit opt-out
  // flag, a transport field) without decoding — or being refused by — any
  // sibling it does not own.
  lazyValueAt(pathSegments) {
    if (!Array.isArray(pathSegments)) return { present: false, representable: true, value: undefined };
    if (this.format === 'json') {
      const node = this._jsonNode(pathSegments);
      if (!node) return { present: false, representable: true, value: undefined };
      return { present: true, representable: true, value: isSupported._jsonValueOf(node) };
    }
    const node = this._tomlNode(pathSegments);
    if (!node) return { present: false, representable: true, value: undefined };
    const decoded = isSupported._tomlLazyValue(node);
    return { present: true, representable: decoded.representable, value: decoded.value };
  }

  // Exact source region of the value at `pathSegments` (JSON) or of the whole
  // contiguous entry (TOML). Null for TOML when the entry's region is not
  // unambiguous.
  entryRegion(pathSegments) {
    if (this.format === 'json') {
      const entry = this._jsonEntry(pathSegments);
      if (entry) return { start: entry.start, end: entry.end, raw: this.text.slice(entry.start, entry.end), presence: 'property' };
      const node = this._jsonNode(pathSegments);
      if (node) return { start: node.start, end: node.end, raw: node.raw, presence: 'value' };
      return null;
    }
    const record = this._tomlValueRecord(pathSegments);
    if (record) return { start: record.start, end: record.end, raw: this.text.slice(record.start, record.end), presence: 'value' };
    const table = this._tomlTable(pathSegments);
    if (table) {
      // An implicit container has no header to own, and a non-contiguous
      // layout is explicitly ambiguous — both refuse rather than guess.
      if (table.headerStart == null || !table.contiguous) return null;
      return {
        start: table.headerStart,
        end: table.regionEnd,
        raw: this.text.slice(table.headerStart, table.regionEnd),
        presence: 'table',
      };
    }
    return null;
  }

  // Own member names of the object/table at `pathSegments`.
  memberNames(pathSegments) {
    if (this.format === 'json') {
      const node = this._jsonNode(pathSegments);
      return node && node.kind === 'object' ? node.entries.map((entry) => entry.key) : [];
    }
    const node = this._tomlNode(pathSegments);
    if (!node || !node.children) return [];
    const children = [...node.children.values()].filter((child) => child.start != null);
    children.sort((a, b) => (a.start - b.start) || String(a.segment).localeCompare(String(b.segment)));
    return children.map((child) => child.segment);
  }

  // Whole-property region of `key` inside the object/table at `pathSegments`
  // (`"key": value` for JSON, the `key = value` line for TOML), or null.
  memberPropertyRegion(pathSegments, key) {
    if (this.format === 'json') {
      const parent = this._jsonNode(pathSegments);
      if (!parent || parent.kind !== 'object') return null;
      const entry = parent.byKey.get(key);
      if (!entry) return null;
      return { start: entry.start, end: entry.end, raw: this.text.slice(entry.start, entry.end) };
    }
    const table = this._tomlTable(pathSegments);
    if (!table) return null;
    const record = table.children ? table.children.get(String(key)) : null;
    if (!record) return null;
    // A declared SUB-TABLE's extent is its header plus its descendants: a table
    // node has no `end`, so the raw `key = value` slice would silently run to
    // the end of the document.
    const extent = isSupported._tomlNodeExtent(record) || { start: record.start, end: record.end };
    return { start: extent.start, end: extent.end, raw: this.text.slice(extent.start, extent.end) };
  }

  // Value-only region of `key` inside the object/table at `pathSegments`.
  memberValueRegion(pathSegments, key) {
    if (this.format === 'json') {
      const parent = this._jsonNode(pathSegments);
      if (!parent || parent.kind !== 'object') return null;
      const entry = parent.byKey.get(key);
      if (!entry) return null;
      return { start: entry.value.start, end: entry.value.end, raw: this.text.slice(entry.value.start, entry.value.end), kind: entry.value.kind };
    }
    const table = this._tomlTable(pathSegments);
    if (!table) return null;
    const record = table.children ? table.children.get(String(key)) : null;
    if (!record || record.kind !== 'value') return null;
    const valueRange = isSupported._nodeRange(record.valueNode) || [record.start, record.end];
    return { start: valueRange[0], end: valueRange[1], raw: this.text.slice(valueRange[0], valueRange[1]), kind: 'toml-value' };
  }

  // Offset immediately after the opening `{` of the object at `pathSegments`
  // (JSON) — the unambiguous insertion point for one new member.
  objectInnerStart(pathSegments) {
    const node = this._jsonNode(pathSegments);
    return node && node.kind === 'object' ? node.start + 1 : null;
  }

  // The exact REMOVABLE extent of one JSON member, together with the finite
  // boundary classification that says which single separator this call owns.
  //
  // A property-only region (`"key":value`) cannot authorize deleting a comma:
  // removing it from `{"a":{},"b":{}}` would leave `{,"b":{}}`. The separator
  // is therefore derived from the AST entry order plus the document text —
  // `leading` owns the comma BEFORE the member (it is not the first member),
  // `trailing` owns the comma AFTER it (it is the first but not the last), and
  // `none` means the member is the object's sole member and owns no separator.
  memberRemovalRegion(pathSegments, key) {
    if (this.format !== 'json') return null;
    const parent = this._jsonNode(pathSegments);
    if (!parent || parent.kind !== 'object') return null;
    const index = parent.entries.findIndex((entry) => entry.key === String(key));
    if (index === -1) return null;
    const entry = parent.entries[index];
    const hasBefore = index > 0;
    const hasAfter = index < parent.entries.length - 1;
    const boundary = hasBefore ? 'leading' : (hasAfter ? 'trailing' : 'none');
    let start = entry.start;
    let end = entry.end;
    if (boundary === 'leading') {
      let cursor = entry.start - 1;
      while (cursor >= 0 && /\s/.test(this.text[cursor])) cursor -= 1;
      if (this.text[cursor] !== ',') return null; // unrepresentable separator: refuse, never guess
      start = cursor;
    } else if (boundary === 'trailing') {
      let cursor = entry.end;
      while (cursor < this.text.length && /\s/.test(this.text[cursor])) cursor += 1;
      if (this.text[cursor] !== ',') return null;
      end = cursor + 1;
    }
    return { start, end, boundary, raw: this.text.slice(start, end) };
  }

  // Every (path, value) pair in the document, in source order — used by strict
  // planners to prove a proposed mutation touches only what it claims.
  //
  // TOML decoding is LAZY and SELECTIVE. `select(path)` (optional)
  // decides which paths are decoded at all; an unselected path, and any opaque
  // value (a date/time, inf/nan, an array-of-tables), is reported as
  // `{opaque: true}` with no decoded value rather than refusing the document.
  // An unrelated opaque value therefore cannot refuse a plan whose own
  // affected fields are all representable.
  leaves({ select } = {}) {
    const selected = typeof select === 'function' ? select : null;
    const out = [];
    if (this.format === 'json') {
      const walk = (node, prefix) => {
        if (!node) return;
        if (node.kind === 'object') {
          for (const entry of node.entries) walk(entry.value, prefix.concat([entry.key]));
          return;
        }
        if (node.kind === 'array') {
          node.items.forEach((item, index) => walk(item, prefix.concat([String(index)])));
          return;
        }
        out.push({ path: prefix, value: node.value === undefined ? null : node.value });
      };
      walk(this.root, []);
      return out;
    }
    // Non-throwing in EVERY branch: an unrelated opaque value is reported as
    // `opaque` rather than refusing the whole document.
    const walk = (node) => {
      if (!node || !node.children) return;
      for (const child of node.children.values()) {
        if (child.kind === 'value') {
          if (selected && !selected(child.path)) {
            out.push({ path: child.path, value: undefined, opaque: true });
            continue;
          }
          const decoded = isSupported._tomlLazyValue(child);
          out.push({ path: child.path, value: decoded.value, opaque: !decoded.representable });
          continue;
        }
        if (child.kind === 'array-table') { out.push({ path: child.path, value: null, opaque: true }); continue; }
        walk(child);
      }
    };
    walk(this.root);
    return out;
  }
};

// ---------------------------------------------------------------------------
// Finite shared-control policy.
// Unknown fields in an entry being CONVERTED refuse the whole plan; unknown
// fields in an entry nobody touches stay raw bytes and are never inspected.
// ---------------------------------------------------------------------------

// Codex TOML controls that remain client-side source, typed literally.
S.CODEX_SHARED_CONTROLS = Object.freeze([
  'enabled',
  'required',
  'startup_timeout_sec',
  'startup_timeout_ms',
  'tool_timeout_sec',
  'enabled_tools',
  'disabled_tools',
  'name',
  'startup_readiness',
  'supports_parallel_tool_calls',
  'tool_input_schema_max_bytes',
  'default_tools_approval_mode',
  'tools',
]);

// Claude Code JSON shared controls (timeout / alwaysLoad only).
S.CLAUDE_SHARED_CONTROLS = Object.freeze(['timeout', 'alwaysLoad']);

// Transport-owned fields: removed from the CLIENT entry when it becomes HTTP,
// never carried beside `url` (current Codex rejects mixed stdio/http fields).
S.TRANSPORT_FIELDS = Object.freeze(['type', 'command', 'args', 'env', 'env_vars', 'cwd']);

// Fields that force a refusal when present on an entry being converted.
S.UNSUPPORTED_CONVERSION_FIELDS = Object.freeze([
  'auth',
  'oauth',
  'oauth_resource',
  'scopes',
  'omit_tools_from',
  'headers',
  'environment_id',
]);

S.APPROVAL_MODES = Object.freeze(['auto', 'prompt', 'writes', 'approve']);
S.STARTUP_READINESS_VALUES = Object.freeze(['connection', 'catalog']);

// ---------------------------------------------------------------------------
// Ownership evidence.
// ONE operation discriminator per record so a newest own-inject record can
// never become disableGateway's restore proof.
// ---------------------------------------------------------------------------


S.OPERATIONS = Object.freeze(['gateway-enable', 'plugin-override', 'ensure-memda-entry']);
S._OPERATION_SET = new Set(S.OPERATIONS);
// Finite insertion/removal boundary metadata. `boundary` says which
// SINGLE separator an inserted JSON member owns; TOML rows use `entry`.
S.BOUNDARY_VALUES = Object.freeze(['leading', 'trailing', 'none', 'entry']);
S._BOUNDARY_SET = new Set(S.BOUNDARY_VALUES);
S.PRESENCE_TRANSITIONS = Object.freeze(['absent->present', 'present->present', 'present->absent']);
S._PRESENCE_TRANSITION_SET = new Set(S.PRESENCE_TRANSITIONS);

S.__module.exports = {
  APPROVAL_MODES: S.APPROVAL_MODES,
  CLAUDE_SHARED_CONTROLS: S.CLAUDE_SHARED_CONTROLS,
  CODEX_SHARED_CONTROLS: S.CODEX_SHARED_CONTROLS,
  ClientConfigError: S.ClientConfigError,
  ERROR_CODES: S.ERROR_CODES,
  ERROR_MESSAGES: S.ERROR_MESSAGES,
  CLIENT_CONFIG_CLIENTS: S.CLIENT_CONFIG_CLIENTS,
  CLIENT_CONFIG_REFUSALS: S.CLIENT_CONFIG_REFUSALS,
  // The two fixed LOCATION vocabularies a conflict carries, exported beside the client vocabulary
  // they belong to: a reader (the installer's own test, or a future consumer of the refusal) names
  // the entry/file through these rather than spelling a project directory.
  CLIENT_CONFIG_ENTRY_NAMES: S.CLIENT_CONFIG_ENTRY_NAMES,
  CLIENT_CONFIG_FILE_LABELS: S.CLIENT_CONFIG_FILE_LABELS,
  LOCK_ERRNO_CLASSES: S.LOCK_ERRNO_CLASSES,
  LOCK_STEPS: S.LOCK_STEPS,
  // The ownership-loss phase vocabulary, exported beside LOCK_STEPS so the lock
  // parts import the frozen list from its owner rather than declaring a copy.
  OWNERSHIP_STEPS: S.OWNERSHIP_STEPS,
  OPERATIONS: S.OPERATIONS,
  SCHEMA_VERSION,
  SECONDARY_CODES: S.SECONDARY_CODES,
  SECONDARY_PHASES: S.SECONDARY_PHASES,
  STARTUP_READINESS_VALUES: S.STARTUP_READINESS_VALUES,
  TRANSPORT_FIELDS: S.TRANSPORT_FIELDS,
  UNSUPPORTED_CONVERSION_FIELDS: S.UNSUPPORTED_CONVERSION_FIELDS,
  admitThirdPartyMigrationTuple: isSupported.admitThirdPartyMigrationTuple,
  applySourceEdits: isSupported.applySourceEdits,
  asClient: freezeSecondary.asClient,
  attributeClient: freezeSecondary.attributeClient,
  attributionOptions: freezeSecondary.attributionOptions,
  buildOwnershipManifest: isSupported.buildOwnershipManifest,
  configError: freezeSecondary.configError,
  BOUNDARY_VALUES: S.BOUNDARY_VALUES,
  PRESENCE_TRANSITIONS: S.PRESENCE_TRANSITIONS,
  deepEqualJson: isSupported.deepEqualJson,
  defineOwn: isSupported.defineOwn,
  creationBoundaryEvidence: isSupported.creationBoundaryEvidence,
  entryEvidence: isSupported.entryEvidence,
  entryMatchesEmitted: planEntry.entryMatchesEmitted,
  emptyJsonDocumentText: isSupported.emptyJsonDocumentText,
  hasOwn: isSupported.hasOwn,
  isAbsoluteCommand: isSupported.isAbsoluteCommand,
  isAbsoluteCwd: isSupported.isAbsoluteCwd,
  isClientConfigError: freezeSecondary.isClientConfigError,
  isLiteralStringList: isSupported.isLiteralStringList,
  isLiteralStringMap: isSupported.isLiteralStringMap,
  isNonNegativeFiniteNumber: isSupported.isNonNegativeFiniteNumber,
  isNonNegativeSafeInteger: isSupported.isNonNegativeSafeInteger,
  isPlainObject: isSupported.isPlainObject,
  isPositiveSafeInteger: isSupported.isPositiveSafeInteger,
  isSupportedClaudeControl: isSupported.isSupportedClaudeControl,
  isSupportedCodexControl: isSupported.isSupportedCodexControl,
  ownKeys: isSupported.ownKeys,
  parseClientConfig: isSupported.parseClientConfig,
  planEntryRestore: planEntry.planEntryRestore,
  tomlPathKey: isSupported.tomlPathKey,
  validateOwnershipManifest: isSupported.validateOwnershipManifest,
};