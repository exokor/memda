'use strict';
const S = require('../state');
const SCHEMA_VERSION = 2;



// ---------------------------------------------------------------------------
// Small structural utilities. `__proto__` (and any other dangerous key) must
// never reach a native object's prototype, so every decoded member is written
// with an explicit own-property definition.
// ---------------------------------------------------------------------------

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return target;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownKeys(value) {
  return isPlainObject(value) ? Object.keys(value) : [];
}

function hasOwn(value, key) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, key);
}

// Collision-free encoding of a decoded key SEGMENT ARRAY. A quoted TOML key
// may itself contain '.' or an escaped U+0000, so neither joining with '.' nor
// with a NUL separator is injective; JSON.stringify of the string array is.
function tomlPathKey(pathSegments) {
  const segments = Array.isArray(pathSegments) ? pathSegments : [];
  return JSON.stringify(segments.map((seg) => String(seg)));
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (a && b && typeof a === 'object') {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    if (ak.length !== bk.length) return false;
    return ak.every((key, index) => key === bk[index] && deepEqualJson(a[key], b[key]));
  }
  return false;
}

// `refusal` is the optional fixed class naming WHY a parse was refused
// (CLIENT_CONFIG_PARSE_REFUSED only — the constructor enforces that). It is
// never free text.
function refuse(code, refusal) {
  throw new S.ClientConfigError(code, refusal === undefined ? undefined : { refusal });
}

function _jsoncParser() {
  // Lazy: never loaded by error construction or module import.
  return require('jsonc-parser');
}

function _normalizeJsonNode(node, text) {
  const start = node.offset;
  const end = node.offset + node.length;
  switch (node.type) {
    case 'object': {
      const entries = [];
      const seenKeys = new Set();
      const byKey = new Map();
      for (const child of node.children || []) {
        if (!child || child.type !== 'property') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
        const keyNode = (child.children || [])[0];
        const valueNode = (child.children || [])[1];
        if (!keyNode || !valueNode) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
        const key = String(child.value !== undefined ? child.value : keyNode.value);
        if (seenKeys.has(key)) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'duplicate-key'); // duplicate at this depth
        seenKeys.add(key);
        const entry = {
          key,
          keyStart: keyNode.offset,
          keyEnd: keyNode.offset + keyNode.length,
          start: child.offset,
          end: child.offset + child.length,
          value: _normalizeJsonNode(valueNode, text),
        };
        entries.push(entry);
        byKey.set(key, entry);
      }
      return { kind: 'object', start, end, entries, byKey, raw: text.slice(start, end) };
    }
    case 'array': {
      const items = (node.children || []).map((child) => _normalizeJsonNode(child, text));
      return { kind: 'array', start, end, items, raw: text.slice(start, end) };
    }
    case 'string':
    case 'number':
    case 'boolean':
    case 'null':
      return {
        kind: node.type === 'null' ? 'null' : node.type,
        start,
        end,
        value: node.value === undefined ? null : node.value,
        raw: text.slice(start, end),
      };
    default:
      return refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  }
}

function parseJsonDocument(text) {
  if (typeof text !== 'string' || !text.trim()) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'empty');
  if (text.charCodeAt(0) === 0xfeff) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'bom'); // BOM: unsupported encoding marker
  const { parseTree } = _jsoncParser();
  const errors = [];
  let tree;
  try {
    tree = parseTree(text, errors, S.JSON_PARSE_OPTIONS);
  } catch {
    refuse('CLIENT_CONFIG_PARSE_REFUSED', 'syntax');
  }
  if (!tree || errors.length) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'syntax');
  // Complete EOF: nothing but whitespace may follow the parsed value.
  if (text.slice(tree.offset + tree.length).trim() !== '') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'syntax');
  return { format: 'json', text, root: _normalizeJsonNode(tree, text) };
}

// ---------------------------------------------------------------------------
// TOML (toml-eslint-parser 0.12.0, lazily required, explicit TOML 1.0).
//
// The pinned parser owns the grammar. Its ACTUAL 0.12.0 AST shape is:
//   Program.body           === [TOMLTopLevelTable]
//   TOMLTopLevelTable.body :  (TOMLKeyValue | TOMLTable)[]
//   TOMLTable              :  .kind 'standard'|'array', .key, .resolvedKey, .body
//   TOMLKeyValue           :  .key (TOMLKey), .value (TOMLContentNode)
//   TOMLKey.keys           :  (TOMLBare | TOMLQuoted)[]
//   scalars                :  TOMLValue with .kind string|integer|float|
//                             boolean|offset-date-time|local-date-time|
//                             local-date|local-time
//   TOMLArray.elements / TOMLInlineTable.body
// (there is no TOMLBasicString/TOMLInteger/TOMLArrayTable node type).
//
// This adapter builds a SEMANTIC node tree over that AST. Decoded key
// SEGMENT ARRAYS are preserved (never joined/split on a delimiter), so a
// quoted `"a.b"` member stays distinguishable from the dotted `a.b` nesting,
// and each node keeps its native range so an affected entry's exact source
// extent is provable. Values are decoded LAZILY: a valid but unrepresentable
// value (date/time, inf/nan, array-of-tables) that is NOT part of an affected
// path never refuses the document; only an affected tuple/control/region does.
// ---------------------------------------------------------------------------

function _tomlParser() {
  return require('toml-eslint-parser');
}

function _nodeRange(node) {
  if (!node || typeof node !== 'object') return null;
  const range = node.range;
  if (Array.isArray(range) && range.length === 2 && Number.isInteger(range[0]) && Number.isInteger(range[1])) return range;
  const loc = node.loc;
  if (loc && loc.start && loc.end && Number.isInteger(loc.start.offset) && Number.isInteger(loc.end.offset)) {
    return [loc.start.offset, loc.end.offset];
  }
  return null;
}

// Decoded key segments of a TOMLKey / TOMLKeyValue / TOMLTable. TOMLQuoted
// carries the already-unescaped literal, TOMLBare the bare name; the two are
// never conflated. Empty quoted keys (`"" = 1`) are legal TOML and stay empty.
function _tomlKeySegments(node) {
  if (!node || typeof node !== 'object') return null;
  const keyNode = node.type === 'TOMLKey' ? node : node.key;
  const keys = keyNode && Array.isArray(keyNode.keys) ? keyNode.keys : null;
  if (!keys || !keys.length) return null;
  const out = [];
  for (const key of keys) {
    if (!key || typeof key !== 'object') return null;
    if (key.type === 'TOMLBare' && typeof key.name === 'string') { out.push(key.name); continue; }
    if (key.type === 'TOMLQuoted' && typeof key.value === 'string') { out.push(key.value); continue; }
    return null;
  }
  return out;
}

// Non-throwing native decode. `{representable:false}` is what keeps an
// unrelated opaque value (a date, inf/nan, an array-of-tables body element)
// from refusing the whole document; the caller refuses only when the value it
// actually needs is unrepresentable.
function _decodeTomlNative(node) {
  if (!node || typeof node !== 'object') return { representable: false };
  const type = String(node.type || '');
  if (type === 'TOMLValue') {
    switch (String(node.kind || '')) {
      case 'string':
        return typeof node.value === 'string' ? { representable: true, value: node.value } : { representable: false };
      case 'boolean':
        return typeof node.value === 'boolean' ? { representable: true, value: node.value } : { representable: false };
      case 'integer':
      case 'float': {
        const num = typeof node.value === 'number' ? node.value : Number(node.value);
        return Number.isFinite(num) ? { representable: true, value: num } : { representable: false };
      }
      default:
        // offset-date-time / local-date-time / local-date / local-time.
        return { representable: false };
    }
  }
  if (type === 'TOMLArray') {
    const elements = Array.isArray(node.elements) ? node.elements : null;
    if (!elements) return { representable: false };
    const out = [];
    for (const element of elements) {
      const decoded = _decodeTomlNative(element);
      if (!decoded.representable) return { representable: false };
      out.push(decoded.value);
    }
    return { representable: true, value: out };
  }
  // TOMLInlineTable is materialized through the semantic tree's own children,
  // so it is representable only there; anything else is opaque here.
  return { representable: false };
}

function _tomlMakeNode(kind, segment, parentPath, extra) {
  const path = parentPath.concat([segment]);
  return Object.assign({
    kind,
    segment,
    path,
    pathKey: tomlPathKey(path),
    children: null,
    header: null,
    implicit: false,
    start: null,
    end: null,
  }, extra);
}

// Walk (creating, when needed) the implicit/declared table named by one dotted
// segment. Traversing a DECLARED table is legal (`[a.b]` after `[a]`);
// traversing a scalar is not. Traversing an ARRAY OF TABLES is legal TOML 1.0
// (`[[a.b]]` / `[a.b]` refer to the most recent element) — the node is RETURNED
// and the caller absorbs the whole header+body range into it; nothing
// under an array of tables is ever decoded, indexed or edited.
function _tomlChildContainer(parent, segment, start) {
  const existing = parent.children.get(segment);
  if (existing) {
    if (existing.kind === 'array-table') return existing;
    if (existing.kind !== 'table') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
    return existing;
  }
  const created = _tomlMakeNode('table', segment, parent.path, { children: new Map(), implicit: true, start });
  parent.children.set(segment, created);
  return created;
}

// Insert one `key = value` (or dotted `a.b = value`) under `container`. The
// pinned parser already reports duplicate keys (`dupe-keys`) and dotted/table
// collisions as ParseErrors; these checks are the semantic backstop for the
// shapes a lossless single-definition-per-path contract cannot represent.
function _insertTomlKeyValue(container, kvNode, text) {
  const segments = _tomlKeySegments(kvNode);
  const range = _nodeRange(kvNode);
  if (!segments || !range) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  let parent = container;
  for (let i = 0; i < segments.length - 1; i += 1) {
    parent = _tomlChildContainer(parent, segments[i], range[0]);
    // A dotted key whose prefix passes THROUGH an array of tables stays
    // refused `shape` (valid TOML, but not a shape this contract can index).
    if (parent.kind !== 'table') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  }
  const segment = segments[segments.length - 1];
  if (parent.children.has(segment)) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'duplicate-key');
  const native = kvNode.value;
  const node = _tomlMakeNode('value', segment, parent.path, {
    kv: kvNode,
    valueNode: native,
    start: range[0],
    end: range[1],
  });
  if (native && native.type === 'TOMLInlineTable') {
    node.children = new Map();
    const body = Array.isArray(native.body) ? native.body : [];
    for (const child of body) {
      if (!child || child.type !== 'TOMLKeyValue') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
      _insertTomlKeyValue(node, child, text);
    }
  }
  parent.children.set(segment, node);
  return node;
}

// Insert a `[a.b]` header and its body. The header extent is derived from the
// native KEY token plus the closing bracket, never from table.range[1] (which
// the parser extends over the table BODY).
//
// An array-of-tables node owns `entries: [{start,end}]`, one per
// source region, in source order. A repeated `[[a]]` APPENDS an entry instead
// of refusing, and any header (`[a.x]` / `[[a.x…]]`) whose path passes through
// an existing array-table is ABSORBED the same way — TOML 1.0 says such a
// reference names the most recently defined element. Nothing under an array of
// tables is decoded, indexed or editable.
function _absorbTomlArrayTableEntry(node, start, end) {
  node.entries.push({ start, end });
  return node;
}

function _insertTomlTable(root, tableNode, text) {
  const segments = _tomlKeySegments(tableNode);
  const range = _nodeRange(tableNode);
  if (!segments || !range) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  const isArray = String(tableNode.kind || 'standard') === 'array';
  let container = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    container = _tomlChildContainer(container, segments[i], range[0]);
    // This header descends into an array of tables — absorb its whole
    // range (header + body) and stop. Its body is never walked.
    if (container.kind === 'array-table') return _absorbTomlArrayTableEntry(container, range[0], range[1]);
  }
  const segment = segments[segments.length - 1];
  const existing = container.children.get(segment);
  if (isArray) {
    if (existing) {
      // A second `[[a]]` appends an entry to the SAME node. Any other
      // existing kind (a scalar, or a table declared by `[a]`/`a.b = 1`) is
      // not this contract's shape and keeps refusing.
      if (existing.kind !== 'array-table') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
      return _absorbTomlArrayTableEntry(existing, range[0], range[1]);
    }
    const node = _tomlMakeNode('array-table', segment, container.path, {
      header: tableNode,
      entries: [{ start: range[0], end: range[1] }],
      start: range[0],
      end: range[1],
    });
    container.children.set(segment, node);
    return node;
  }
  let node = existing;
  if (node) {
    if (node.kind !== 'table' || !node.implicit) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
    node.implicit = false;
    node.header = tableNode;
    node.start = range[0];
  } else {
    node = _tomlMakeNode('table', segment, container.path, {
      children: new Map(),
      header: tableNode,
      implicit: false,
      start: range[0],
    });
    container.children.set(segment, node);
  }
  const keyRange = _nodeRange(tableNode.key) || range;
  const closing = text.indexOf(']', keyRange[1]);
  if (closing === -1) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  node.headerStart = range[0];
  node.headerEnd = closing + 1;
  const body = Array.isArray(tableNode.body) ? tableNode.body : [];
  for (const child of body) {
    if (!child || child.type !== 'TOMLKeyValue') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
    _insertTomlKeyValue(node, child, text);
  }
  return node;
}

// Every node that occupies source, in no particular order: `{start,end,path}`
// plus whether the item is a table header / an array-of-tables entry.
function _collectTomlItems(node, out) {
  if (!node) return;
  if (node.kind === 'value') {
    out.push({ start: node.start, end: node.end, path: node.path, value: true });
  } else if (node.kind === 'table') {
    if (!node.implicit && node.headerStart != null) {
      out.push({ start: node.headerStart, end: node.headerEnd, path: node.path, header: true });
    }
  } else if (node.kind === 'array-table') {
    // One item PER source entry, so the region/contiguity math sees each
    // `[[a]]` (and every absorbed descendant header) separately.
    for (const entry of node.entries) out.push({ start: entry.start, end: entry.end, path: node.path, arrayTable: true });
    return;
  }
  if (node.children) for (const child of node.children.values()) _collectTomlItems(child, out);
}

function _tomlPathIsUnder(prefix, path) {
  if (!Array.isArray(path) || path.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (path[i] !== prefix[i]) return false;
  return true;
}

// The exact source extent of a semantic node: a value's `key = value` span, an
// array-of-tables entry's own span, or a table's header/descendant union (which
// an implicit container — created by a dotted key such as `a.b = 1` — has no
// header for).
function _tomlNodeExtent(node) {
  if (!node) return null;
  if (node.kind === 'array-table') {
    // The union of every owned source entry; entries are in source order.
    return { start: node.entries[0].start, end: Math.max(...node.entries.map((entry) => entry.end)) };
  }
  if (node.kind === 'value') {
    return node.start == null ? null : { start: node.start, end: node.end };
  }
  let start = node.headerStart != null ? node.headerStart : null;
  let end = node.headerEnd != null ? node.headerEnd : null;
  if (node.children) {
    for (const child of node.children.values()) {
      const extent = _tomlNodeExtent(child);
      if (!extent) continue;
      if (start == null || extent.start < start) start = extent.start;
      if (end == null || extent.end > end) end = extent.end;
    }
  }
  return start == null ? null : { start, end };
}

// A declared table's whole-entry region. The COMPLETE descendant set is
// computed first; the region spans its header through the last owner content.
// Any item that belongs to a different subtree and falls inside that span makes
// the layout ambiguous (contiguous === false) — the restore path must refuse
// rather than guess. Comments/trivia are preserved bytes and are never used as
// proof of anything.
function _computeTomlTableRegion(tableNode, items) {
  let regionEnd = tableNode.headerEnd;
  for (const item of items) {
    if (!_tomlPathIsUnder(tableNode.path, item.path)) continue;
    if (item.end > regionEnd) regionEnd = item.end;
  }
  let contiguous = true;
  for (const item of items) {
    if (_tomlPathIsUnder(tableNode.path, item.path)) continue;
    if (item.start < regionEnd && item.end > tableNode.headerStart) { contiguous = false; break; }
  }
  tableNode.regionStart = tableNode.headerStart;
  tableNode.regionEnd = regionEnd;
  tableNode.contiguous = contiguous;
}

function parseTomlDocument(text) {
  if (typeof text !== 'string') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'empty');
  if (text.charCodeAt(0) === 0xfeff) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'bom');
  const { parseTOML } = _tomlParser();
  let program;
  try {
    program = parseTOML(text, { tomlVersion: '1.0' });
  } catch {
    // Includes every native ParseError: syntax, control characters, duplicate
    // keys (`dupe-keys`), unterminated constructs, invalid dates/numbers.
    refuse('CLIENT_CONFIG_PARSE_REFUSED', 'syntax');
  }
  if (!program || typeof program !== 'object' || program.type !== 'Program') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  const top = Array.isArray(program.body) ? program.body[0] : null;
  if (!top || top.type !== 'TOMLTopLevelTable' || !Array.isArray(top.body)) refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');

  const root = {
    kind: 'table',
    segment: null,
    path: [],
    pathKey: tomlPathKey([]),
    children: new Map(),
    header: null,
    implicit: false,
    start: 0,
    end: 0,
  };
  const tableRecords = [];
  for (const child of top.body) {
    if (!child || typeof child !== 'object') refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
    if (child.type === 'TOMLKeyValue') { _insertTomlKeyValue(root, child, text); continue; }
    if (child.type === 'TOMLTable') { tableRecords.push(_insertTomlTable(root, child, text)); continue; }
    // An unknown top-level node kind is refused rather than silently ignored.
    refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  }

  const items = [];
  _collectTomlItems(root, items);
  const arrayTables = new Set();
  for (const item of items) if (item.arrayTable) arrayTables.add(tomlPathKey(item.path));
  for (const record of tableRecords) {
    if (record.kind === 'table') _computeTomlTableRegion(record, items);
  }
  return { format: 'toml', text, root, arrayTables };
}

// The decoded semantic value of a semantic node. Throws
// CLIENT_CONFIG_CONTEXT_UNSUPPORTED for an AFFECTED value the supported subset
// cannot represent; unrelated opaque values are simply never reached.
function _tomlNodeValue(node) {
  if (!node || typeof node !== 'object') return refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  if (node.kind === 'array-table') return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  if (node.kind === 'table' || (node.kind === 'value' && node.children)) {
    const out = {};
    for (const [segment, child] of node.children) defineOwn(out, segment, _tomlNodeValue(child));
    return out;
  }
  if (node.kind !== 'value') return refuse('CLIENT_CONFIG_PARSE_REFUSED', 'shape');
  const decoded = _decodeTomlNative(node.valueNode);
  if (!decoded.representable) return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  return decoded.value;
}

// NON-THROWING deep decode of one native node, used by the lazy leaf view. An
// unrepresentable member (a date/time, inf/nan, an array-of-tables, an exotic
// element) is reported as `{representable:false}` instead of refusing the
// document — the refusal belongs to whoever actually needs that value, and an
// unrelated opaque value nobody selected must never refuse a plan.
function _tomlLazyValue(node) {
  if (!node || typeof node !== 'object') return { representable: false, value: null };
  if (node.kind === 'table' || (node.kind === 'value' && node.children)) {
    const out = {};
    let representable = true;
    for (const [segment, child] of node.children) {
      const decoded = _tomlLazyValue(child);
      if (!decoded.representable) representable = false;
      defineOwn(out, segment, decoded.value);
    }
    return { representable, value: out };
  }
  if (node.kind === 'value') {
    const decoded = _decodeTomlNative(node.valueNode);
    return decoded.representable ? { representable: true, value: decoded.value } : { representable: false, value: null };
  }
  return { representable: false, value: null };
}

// ---------------------------------------------------------------------------
// The uniform document view consumers navigate. JSON paths are arrays of
// decoded keys; TOML paths are arrays of decoded key segments (dotted/quoted
// spellings already resolved by the parser).
// ---------------------------------------------------------------------------

function _jsonValueOf(node) {
  switch (node.kind) {
    case 'object': {
      const out = {};
      for (const entry of node.entries) defineOwn(out, entry.key, _jsonValueOf(entry.value));
      return out;
    }
    case 'array':
      return node.items.map(_jsonValueOf);
    case 'null':
      return null;
    default:
      return node.value;
  }
}

// parseClientConfig(text, { format }) -> ClientConfigDocument
// Throws ClientConfigError for anything the lossless contract cannot
// represent. Never returns a partially-decoded document.
function parseClientConfig(text, { format } = {}) {
  if (format === 'json') return new S.ClientConfigDocument(parseJsonDocument(text));
  if (format === 'toml') return new S.ClientConfigDocument(parseTomlDocument(text));
  return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
}

// The empty document an explicitly admitted, ABSENT injector target may start
// from. Never used to "reset" a malformed existing document.
function emptyJsonDocumentText() {
  return '{\n  "mcpServers": {}\n}\n';
}

// ---------------------------------------------------------------------------
// Validated source edits. Edits are {start, end, replacement}
// against ONE immutable original text; overlapping ranges and ambiguous
// same-offset insertions are refused before anything is written.
// ---------------------------------------------------------------------------

function applySourceEdits(text, edits) {
  if (typeof text !== 'string') refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  if (!Array.isArray(edits)) refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  const normalized = edits.map((edit) => {
    const { start, end, replacement } = edit || {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || typeof replacement !== 'string') {
      return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    }
    if (start < 0 || end < start || end > text.length) return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    return { start, end, replacement };
  });
  const sorted = [...normalized].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.start < prev.end) refuse('CLIENT_CONFIG_CONFLICT'); // overlapping ranges
    if (cur.start === prev.start) refuse('CLIENT_CONFIG_CONFLICT'); // ambiguous same-offset insertion
  }
  let result = text;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const edit = sorted[i];
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
  }
  return result;
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isLiteralStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isSupportedCodexToolsMap(value) {
  if (!isPlainObject(value)) return false;
  for (const [toolName, toolValue] of Object.entries(value)) {
    if (!toolName) return false;
    if (!isPlainObject(toolValue)) return false;
    for (const key of Object.keys(toolValue)) {
      if (key === 'approval_mode') {
        if (typeof toolValue[key] !== 'string' || !S.APPROVAL_MODES.includes(toolValue[key])) return false;
      } else if (key === 'output_token_limit') {
        if (!isPositiveSafeInteger(toolValue[key])) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

// Validate one Codex control. `false` means the caller must REFUSE the
// conversion rather than delete or reinterpret the field.
function isSupportedCodexControl(name, value) {
  switch (name) {
    case 'enabled':
    case 'required':
    case 'supports_parallel_tool_calls':
      return typeof value === 'boolean';
    case 'startup_timeout_sec':
    case 'tool_timeout_sec':
      return isNonNegativeFiniteNumber(value);
    case 'startup_timeout_ms':
      return isNonNegativeSafeInteger(value);
    // Schema/output limits are POSITIVE integers — 0 is invalid.
    case 'tool_input_schema_max_bytes':
      return isPositiveSafeInteger(value);
    case 'enabled_tools':
    case 'disabled_tools':
      return isLiteralStringList(value);
    case 'name':
      return typeof value === 'string';
    case 'startup_readiness':
      return typeof value === 'string' && S.STARTUP_READINESS_VALUES.includes(value);
    case 'default_tools_approval_mode':
      return typeof value === 'string' && S.APPROVAL_MODES.includes(value);
    case 'tools':
      return isSupportedCodexToolsMap(value);
    default:
      return false;
  }
}

function isSupportedClaudeControl(name, value) {
  switch (name) {
    case 'timeout':
      return isNonNegativeFiniteNumber(value) || isNonNegativeSafeInteger(value);
    case 'alwaysLoad':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

// A managed THIRD-PARTY tuple is migratable only when every element is a
// literal the plan can prove: absolute native-platform command,
// explicit absolute cwd, literal string args, string->string env, no
// inherited/remote context. Anything else refuses — never inferred, never
// expanded, never PATH-resolved.
function isAbsoluteCommand(command) {
  return typeof command === 'string' && command.startsWith('/');
}

function isAbsoluteCwd(cwd) {
  return typeof cwd === 'string' && cwd.startsWith('/');
}

function isLiteralStringMap(value) {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((item) => typeof item === 'string');
}

// Classify a decoded third-party client entry for MIGRATION admission. Returns
// { ok: true, tuple } for the supported subset, or { ok: false } — the caller
// refuses the whole plan (no partial writes, no gateway entry).
function admitThirdPartyMigrationTuple(value) {
  if (!isPlainObject(value)) return { ok: false };
  const type = value.type === undefined ? 'stdio' : String(value.type).toLowerCase();
  if (type !== 'stdio') return { ok: false };
  for (const field of Object.keys(value)) {
    if (field === 'type' || field === 'command' || field === 'args' || field === 'env' || field === 'cwd') continue;
    return { ok: false }; // unknown affected control on an entry being converted
  }
  if (!isAbsoluteCommand(value.command)) return { ok: false }; // relative/PATH command: no proven context
  if (!isAbsoluteCwd(value.cwd)) return { ok: false }; // inferred cwd is not admissible
  if (value.args !== undefined && !isLiteralStringList(value.args)) return { ok: false };
  if (!isLiteralStringMap(value.env)) return { ok: false }; // inherited/remote-only requirements unsupported
  return {
    ok: true,
    tuple: {
      command: value.command,
      cwd: value.cwd,
      args: Array.isArray(value.args) ? value.args.slice() : [],
      env: value.env === undefined ? {} : { ...value.env },
      envDeclared: value.env !== undefined,
      argsDeclared: value.args !== undefined,
    },
  };
}

function buildOwnershipManifest({ operation, timestamp, files, entries }) {
  if (!S._OPERATION_SET.has(operation)) return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  return {
    schemaVersion: SCHEMA_VERSION,
    operation,
    timestamp,
    files: files || {},
    entries: Array.isArray(entries) ? entries : [],
  };
}

// Complete finite ownership evidence for ONE affected entry, derived from the
// parsed ORIGINAL and EMITTED documents (AST-verified, never string-guessed).
// A creation row binds the inserted region INCLUDING the single separator this
// call owns; a property-only region could not authorize deleting a comma.
// Exact owned-insertion boundary for ONE creation edit, in the coordinates of
// the text that edit planned against. The removable span is the edit's
// REPLACEMENT verbatim — so any trivia the call itself inserted (a comma, a
// newline, indentation) is owned and removed, while every byte the user wrote
// around it is not. Returns null when the span cannot be proven.
function creationBoundaryEvidence(preText, edits, selector) {
  if (typeof preText !== 'string' || !Array.isArray(edits) || !Array.isArray(selector) || !selector.length) return null;
  const stageText = applySourceEdits(preText, edits);
  const doc = parseClientConfig(stageText, { format: 'json' });
  const member = doc.memberPropertyRegion(selector.slice(0, -1), selector[selector.length - 1]);
  if (!member) return null;
  const sorted = [...edits].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  for (const edit of sorted) {
    // Net length change of every edit to the LEFT of this one — i.e. with a
    // LOWER original offset. applySourceEdits() splices at ORIGINAL offsets
    // (right-to-left only orders the application), so an edit to the right
    // leaves this offset untouched while every earlier edit shifts it. Using
    // the right-hand deltas (the previous, wrong rule) silently mislocates the
    // span as soon as more than one member is inserted at different offsets.
    let delta = 0;
    for (const other of sorted) {
      if (other.start >= edit.start) continue;
      delta += other.replacement.length - (other.end - other.start);
    }
    const start = edit.start + delta;
    const end = start + edit.replacement.length;
    if (stageText.slice(start, end) !== edit.replacement) continue;
    if (member.start < start || member.end > end) continue;
    const boundary = doc.memberRemovalRegion(selector.slice(0, -1), selector[selector.length - 1]);
    if (!boundary) return null;
    return {
      boundary: boundary.boundary,
      emittedRegionRaw: edit.replacement,
      insertedLeading: member.start - start,
      insertedTrailing: end - member.end,
    };
  }
  return null;
}

function entryEvidence(originalDoc, emittedDoc, selector, { client, scope, name, creationBoundary } = {}) {
  if (!emittedDoc || !Array.isArray(selector) || !selector.length) return refuse('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  const before = originalDoc ? originalDoc.entryRegion(selector) : null;
  const after = emittedDoc.entryRegion(selector);
  if (!after) return refuse('CLIENT_CONFIG_OWNERSHIP_LOST'); // emitted region cannot be proven
  const originalPresent = Boolean(before);
  const row = {
    client,
    scope,
    name,
    selector,
    originalPresent,
    originalRaw: before ? before.raw : '',
    emittedPresent: true,
    emittedRaw: after.raw,
    presence: originalPresent ? 'present->present' : 'absent->present',
  };
  if (!originalPresent) {
    if (emittedDoc.format === 'json') {
      // Prefer the exact insertion evidence computed from the EDIT itself (so
      // call-inserted trivia is owned rather than any neighbouring user bytes).
      const exact = creationBoundary && creationBoundary.emittedRegionRaw !== undefined
        ? creationBoundary
        : (() => {
          const removal = emittedDoc.memberRemovalRegion(selector.slice(0, -1), selector[selector.length - 1]);
          return removal ? {
            boundary: removal.boundary,
            emittedRegionRaw: removal.raw,
            insertedLeading: after.start - removal.start,
            insertedTrailing: removal.end - after.end,
          } : null;
        })();
      if (!exact) return refuse('CLIENT_CONFIG_OWNERSHIP_LOST');
      row.boundary = exact.boundary;
      row.emittedRegionRaw = exact.emittedRegionRaw;
      row.insertedLeading = exact.insertedLeading;
      row.insertedTrailing = exact.insertedTrailing;
    } else {
      row.boundary = 'entry';
      row.emittedRegionRaw = after.raw;
      row.insertedLeading = 0;
      row.insertedTrailing = 0;
    }
  }
  return row;
}

// Validate a manifest read back from disk for ONE intended operation. Old
// records without emitted-source proof are read-only/manual: they are refused
// here rather than interpreted as ownership.
function validateOwnershipManifest(manifest, { operation } = {}) {
  if (!manifest || typeof manifest !== 'object') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  if (manifest.schemaVersion !== SCHEMA_VERSION) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  if (!S._OPERATION_SET.has(manifest.operation)) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  if (operation && manifest.operation !== operation) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  if (!Array.isArray(manifest.entries)) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    if (!entry.client || !entry.name || !Array.isArray(entry.selector)) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    if (typeof entry.originalPresent !== 'boolean' || typeof entry.emittedPresent !== 'boolean') {
      refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    }
    // Exactly one supported presence transition, stated explicitly.
    const transition = entry.originalPresent
      ? (entry.emittedPresent ? 'present->present' : 'present->absent')
      : (entry.emittedPresent ? 'absent->present' : 'absent->absent');
    if (entry.presence !== undefined && entry.presence !== transition) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    if (transition === 'absent->absent') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    if (entry.emittedPresent && typeof entry.emittedRaw !== 'string') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    if (entry.originalPresent && typeof entry.originalRaw !== 'string') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
    // The removal/creation evidence must bind the boundary THIS call owns: a
    // property-only emittedRaw can never authorize deleting a user's delimiter.
    if (transition === 'absent->present') {
      if (!S._BOUNDARY_SET.has(entry.boundary)) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
      if (typeof entry.emittedRegionRaw !== 'string') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
      // Finite, bounded slice offsets: how much of the owned region precedes /
      // follows the semantic property. Bounded integers only — no third ledger.
      for (const field of ['insertedLeading', 'insertedTrailing']) {
        const value = entry[field];
        if (value === undefined) continue;
        if (!Number.isSafeInteger(value) || value < 0 || value > entry.emittedRegionRaw.length) refuse('CLIENT_CONFIG_RESTORE_REFUSED');
      }
    }
    // present->absent is only supported with an exact absence/restoration
    // anchor; without one the record stays manual rather than guessed at.
    if (transition === 'present->absent') refuse('CLIENT_CONFIG_RESTORE_REFUSED');
  }
  return manifest;
}
exports.defineOwn = defineOwn;
exports.isPlainObject = isPlainObject;
exports.ownKeys = ownKeys;
exports.hasOwn = hasOwn;
exports.tomlPathKey = tomlPathKey;
exports.deepEqualJson = deepEqualJson;
exports.refuse = refuse;
exports._jsoncParser = _jsoncParser;
exports._normalizeJsonNode = _normalizeJsonNode;
exports.parseJsonDocument = parseJsonDocument;
exports._tomlParser = _tomlParser;
exports._nodeRange = _nodeRange;
exports._tomlKeySegments = _tomlKeySegments;
exports._decodeTomlNative = _decodeTomlNative;
exports._tomlMakeNode = _tomlMakeNode;
exports._tomlChildContainer = _tomlChildContainer;
exports._insertTomlKeyValue = _insertTomlKeyValue;
exports._absorbTomlArrayTableEntry = _absorbTomlArrayTableEntry;
exports._insertTomlTable = _insertTomlTable;
exports._collectTomlItems = _collectTomlItems;
exports._tomlPathIsUnder = _tomlPathIsUnder;
exports._tomlNodeExtent = _tomlNodeExtent;
exports._computeTomlTableRegion = _computeTomlTableRegion;
exports.parseTomlDocument = parseTomlDocument;
exports._tomlNodeValue = _tomlNodeValue;
exports._tomlLazyValue = _tomlLazyValue;
exports._jsonValueOf = _jsonValueOf;
exports.parseClientConfig = parseClientConfig;
exports.emptyJsonDocumentText = emptyJsonDocumentText;
exports.applySourceEdits = applySourceEdits;
exports.isNonNegativeFiniteNumber = isNonNegativeFiniteNumber;
exports.isNonNegativeSafeInteger = isNonNegativeSafeInteger;
exports.isPositiveSafeInteger = isPositiveSafeInteger;
exports.isLiteralStringList = isLiteralStringList;
exports.isSupportedCodexToolsMap = isSupportedCodexToolsMap;
exports.isSupportedCodexControl = isSupportedCodexControl;
exports.isSupportedClaudeControl = isSupportedClaudeControl;
exports.isAbsoluteCommand = isAbsoluteCommand;
exports.isAbsoluteCwd = isAbsoluteCwd;
exports.isLiteralStringMap = isLiteralStringMap;
exports.admitThirdPartyMigrationTuple = admitThirdPartyMigrationTuple;
exports.buildOwnershipManifest = buildOwnershipManifest;
exports.creationBoundaryEvidence = creationBoundaryEvidence;
exports.entryEvidence = entryEvidence;
exports.validateOwnershipManifest = validateOwnershipManifest;
