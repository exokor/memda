'use strict';

// The PURE artifact-reference extractor. Given one transcript message (a tool call, a tool
// result, a user prompt or an assistant final) it answers the deterministic, generic set of external
// artifacts that message touches — no I/O, no DB, no clock. The store
// (lib/storage/session-artifacts-store.js) and the ingest adapter
// (lib/conversation-provider-adapters/parts/01-functions.js) are the only callers.
//
// Everything here is generic on purpose: ids are ids, hosts are hosts. There is no per-product table
// beyond the URL shapes above, so a document the owner edited through a Bash
// `curl .../batchUpdate` is recovered exactly like one edited through a first-class tool.

// The mutation vocabulary: a tool call whose flattened input contains any of these is an EDIT of
// whatever artifacts the same text mentions. Frozen so a caller cannot widen it silently.
const MUTATION_TOKENS = Object.freeze([
  'batchUpdate', 'create', 'update', 'insert', 'delete', 'patch', 'post', 'put',
  'edit', 'write', 'append', 'upload', 'comment',
  '-X POST', '-X PUT', '-X PATCH', '--method', 'pr create', 'issue create',
]);

// Tool names whose input carries a destination file path (Claude Code's file writers plus Codex's
// apply_patch / file_change shapes). Lower-cased before the lookup.
const FILE_WRITE_TOOLS = Object.freeze(new Set([
  'write', 'edit', 'multiedit', 'notebookedit',
  'apply_patch', 'applypatch', 'file_change', 'filechange', 'write_file', 'edit_file',
]));

// JSON fields in a tool input map that name an id whose URL form is the same artifact key.
const BARE_ID_FIELDS = Object.freeze([
  ['documentId', 'gdoc'],
  ['spreadsheetId', 'gsheet'],
  ['presentationId', 'gslides'],
  ['fileId', 'gdrive'],
]);

const URL_RE = /\bhttps?:\/\/[^\s"'<>()[\]{}]+/gi;

// The keys whose string value NAMES the artifact the message is about. One list is shared by the
// label regex below and the key-context flattener (`_labelLines`), so a `title` can never be
// recognized in one place and lost in the other.
const LABEL_KEYS = Object.freeze(['title', 'name', 'subject', 'summary', 'tabTitle', 'tab_title']);
// The label keys, in each of `"title": "x"`, `title: x`, `TITLE: x`, `title='x'`.
const LABEL_RE = new RegExp(
  `["']?\\b(?:${LABEL_KEYS.join('|')})\\b["']?\\s*[:=]\\s*`
  + '(?:"([^"]{3,160})"|\'([^\']{3,160})\'|([^\\n,{}"]{3,160}))',
  'gi',
);

// --- text flattening -------------------------------------------------------------------------------

function _stringValues(value, out = []) {
  if (typeof value === 'string') { out.push(value); return out; }
  if (Array.isArray(value)) { for (const item of value) _stringValues(item, out); return out; }
  if (value && typeof value === 'object') { for (const key of Object.keys(value)) _stringValues(value[key], out); return out; }
  return out;
}

const LABEL_KEY_SET = new Set(LABEL_KEYS.map((key) => key.toLowerCase()));

// The label-bearing pairs, depth-first in key order, as `key: value` lines. Keeping the KEY is what
// lets `extractLabels` see a name the JSON carries as a structured field (`{"title": "…"}`), not only
// one already written as `title: …` inside a string. A key nested under `requests[].addSheet.
// properties` is reached the same way; array indices are transparent.
function _labelLines(value, out = []) {
  if (Array.isArray(value)) { for (const item of value) _labelLines(item, out); return out; }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (typeof child === 'string' && child && LABEL_KEY_SET.has(String(key).toLowerCase())) {
        out.push(`${key}: ${child}`);
      }
      _labelLines(child, out);
    }
    return out;
  }
  return out;
}

function _tryParseJson(text) {
  try { return JSON.parse(text); } catch { /* expected: a non-JSON string is flattened as-is */ return undefined; }
}

/**
 * Every string reachable in a value, depth-first in key order — equivalent to source-corpus
 * inputTextOf — PLUS the `key: value` line for every label-bearing key, so a structured
 * `{"title": "…"}` reaches the label rules with its key intact.
 */
function flattenInputText(input) {
  if (input == null) return '';
  const parsed = typeof input === 'string' ? _tryParseJson(input) : input;
  if (typeof input === 'string' && parsed === undefined) return input;
  const values = _stringValues(parsed).join('\n');
  const labels = _labelLines(parsed).join('\n');
  return labels ? `${values}\n${labels}` : values;
}

// --- URL canonicalization --------------------------------------------------------------------------

function _trimTrailingSlash(pathname) {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

// Strip userinfo; keep only the allowed query keys; keep only a `#gid=` fragment.
function _keptUrl(parsed) {
  const scheme = parsed.protocol.replace(/:$/, '');
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? `:${parsed.port}` : '';
  const keptQuery = [];
  for (const key of ['tab', 'gid', 'id']) {
    const value = parsed.searchParams.get(key);
    if (value != null) keptQuery.push(`${key}=${value}`);
  }
  const fragment = /^#gid=/.test(parsed.hash) ? parsed.hash : '';
  return `${scheme}://${host}${port}${parsed.pathname}${keptQuery.length ? `?${keptQuery.join('&')}` : ''}${fragment}`;
}

function _googleDocKey(host, pathname) {
  if (host === 'docs.google.com') {
    let m = pathname.match(/\/document\/d\/([^/]+)/);
    if (m) return { kind: 'gdoc', key: `gdoc:${m[1]}`, id: m[1] };
    m = pathname.match(/\/spreadsheets\/d\/([^/]+)/);
    if (m) return { kind: 'gsheet', key: `gsheet:${m[1]}`, id: m[1] };
    m = pathname.match(/\/presentation\/d\/([^/]+)/);
    if (m) return { kind: 'gslides', key: `gslides:${m[1]}`, id: m[1] };
    return null;
  }
  // The first-class API hosts name the SAME document by id (`/v1/documents/<ID>:batchUpdate`), so a
  // call that mutates through one mints the same key as the document it edited. The `:` that opens a
  // method suffix (`:batchUpdate`) is not part of the id.
  if (host === 'docs.googleapis.com') {
    const m = pathname.match(/^\/v1\/documents\/([^/:]+)/);
    if (m) return { kind: 'gdoc', key: `gdoc:${m[1]}`, id: m[1] };
  }
  if (host === 'sheets.googleapis.com') {
    const m = pathname.match(/^\/v4\/spreadsheets\/([^/:]+)/);
    if (m) return { kind: 'gsheet', key: `gsheet:${m[1]}`, id: m[1] };
  }
  if (host === 'slides.googleapis.com') {
    const m = pathname.match(/^\/v1\/presentations\/([^/:]+)/);
    if (m) return { kind: 'gslides', key: `gslides:${m[1]}`, id: m[1] };
  }
  return null;
}

function _specialKey(host, pathname, searchParams) {
  const gdoc = _googleDocKey(host, pathname);
  if (gdoc) return gdoc;
  if (host === 'drive.google.com') {
    const m = pathname.match(/\/(?:file|drive)\/d\/([^/]+)/);
    if (m) return { kind: 'gdrive', key: `gdrive:${m[1]}`, id: m[1] };
    if (/^\/(?:open|uc|drive\/u\/\d+)$/.test(pathname) || pathname.startsWith('/open')) {
      const id = searchParams.get('id');
      if (id) return { kind: 'gdrive', key: `gdrive:${id}`, id };
    }
  }
  if (host === 'github.com' || host === 'www.github.com') {
    let m = pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (m) return { kind: 'github-pr', key: `github-pr:${m[1]}/${m[2]}#${m[3]}`, id: `${m[1]}/${m[2]}#${m[3]}` };
    m = pathname.match(/^\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
    if (m) return { kind: 'github-issue', key: `github-issue:${m[1]}/${m[2]}#${m[3]}`, id: `${m[1]}/${m[2]}#${m[3]}` };
  }
  // A generic issue tracker: any host, path `/browse/<KEY-N>`.
  const browse = pathname.match(/\/browse\/([A-Z][A-Z0-9]*-\d+)\b/);
  if (browse) return { kind: 'issue', key: `issue:${browse[1]}`, id: browse[1] };
  if (/(^|\.)slack\.com$/.test(host)) {
    const m = pathname.match(/\/archives\/([A-Z0-9]+)\/p(\d+)/);
    if (m) {
      const digits = m[2];
      const ts = digits.length > 10 ? `${digits.slice(0, 10)}.${digits.slice(10)}` : digits;
      return { kind: 'slack', key: `slack:${m[1]}/${ts}`, id: `${m[1]}/${ts}` };
    }
  }
  if (/(^|\.)notion\.so$/.test(host)) {
    const m = pathname.match(/-([0-9a-f]{32})(?:$|\/)/i);
    if (m) return { kind: 'notion', key: `notion:${m[1].toLowerCase()}`, id: m[1].toLowerCase() };
  }
  return null;
}

// The canonical, human-openable page for a kind whose id alone determines it. A mutating API call
// (`…/document/d/<ID>/batchUpdate`, `…/v1/documents/<ID>:batchUpdate`) names the same document as its
// editing page, so the ledger stores the page a person can open rather than the endpoint the tool
// happened to call. A kind the id cannot place — `issue` (the tracker host is not part of the key),
// `slack`, `notion`, a bare `url:` — has no canonical form and keeps the URL it was found with.
function _githubCanonical(id, segment) {
  const m = String(id).match(/^([^/]+)\/([^#]+)#(\d+)$/);
  return m ? `https://github.com/${m[1]}/${m[2]}/${segment}/${m[3]}` : '';
}

const CANONICAL_URLS = Object.freeze({
  gdoc: (id) => `https://docs.google.com/document/d/${id}/edit`,
  gsheet: (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`,
  gslides: (id) => `https://docs.google.com/presentation/d/${id}/edit`,
  gdrive: (id) => `https://drive.google.com/file/d/${id}/view`,
  'github-pr': (id) => _githubCanonical(id, 'pull'),
  'github-issue': (id) => _githubCanonical(id, 'issues'),
});

/**
 * The human-openable URL for an artifact key, or '' when the kind has no canonical form.
 * @param {string} kind
 * @param {string} id the id part of the key (`gdoc:<id>`, `github-pr:<owner>/<repo>#<n>`, …)
 * @returns {string}
 */
function canonicalUrlFor(kind, id) {
  const build = CANONICAL_URLS[String(kind || '')];
  const key = String(id == null ? '' : id).trim();
  if (typeof build !== 'function' || !key) return '';
  try {
    return build(key) || '';
  } catch {
    /* expected: an id whose shape the builder cannot place has no canonical URL */
    return '';
  }
}

/**
 * Canonicalize one URL to {key, kind, url} (or null for a non-http(s) / unparsable value).
 * @param {string} raw
 * @returns {{key: string, kind: string, url: string}|null}
 */
function canonicalizeUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!/^https?:\/\//i.test(text)) return null;
  let parsed;
  try { parsed = new URL(text); } catch { /* expected: an unparsable URL is not an artifact */ return null; }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname || '/';
  const kept = _keptUrl(parsed);
  const special = _specialKey(host, pathname, parsed.searchParams);
  if (special) {
    return { key: special.key, kind: special.kind, url: canonicalUrlFor(special.kind, special.id) || kept };
  }
  const genericPath = _trimTrailingSlash(pathname);
  return { key: `url:${scheme}://${host}${genericPath}`, kind: 'url', url: kept };
}

// --- labels ----------------------------------------------------------------------------------------

function extractLabels(text) {
  const source = String(text == null ? '' : text);
  if (!source) return [];
  const seen = new Set();
  for (const match of source.matchAll(LABEL_RE)) {
    const value = String(match[1] || match[2] || match[3] || '').trim();
    if (value.length < 3 || value.length > 160) continue;
    seen.add(value);
    if (seen.size >= 8) break;
  }
  return [...seen];
}

// --- mutation detection ----------------------------------------------------------------------------

function _tokenRe(token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A flag or a phrase matches as a plain substring; a single word must match on word boundaries so
  // `post` does not fire inside `posted` and `create` does not fire inside `created`.
  return /[\s-]/.test(token) ? new RegExp(escaped, 'i') : new RegExp(`\\b${escaped}\\b`, 'i');
}

const MUTATION_RES = Object.freeze(MUTATION_TOKENS.map((token) => [token, _tokenRe(token)]));

function hasMutationToken(text) {
  const source = String(text == null ? '' : text);
  if (!source) return false;
  return MUTATION_RES.some(([, re]) => re.test(source));
}

// --- the file-path rule (pathFromInput semantics, lib/workspace-activity-adapter.js:185-190) -----

function _location(value) {
  return typeof value === 'string' && value.length <= 8192 && !value.includes('\0') && value.startsWith('/') ? value : '';
}

function filePathFromInput(input) {
  if (!input || typeof input !== 'object') return '';
  return _location(input.file_path || input.filePath || input.path || input.workdir || input.new_cwd || input.cwd);
}

// --- the extractor ---------------------------------------------------------------------------------

/**
 * Extract the artifact references one transcript message names.
 * @param {object} args
 * @param {'tool_call'|'tool_result'|'user_prompt'|'assistant_final'} args.source
 * @param {string} [args.tool] the tool name (tool_call / tool_result)
 * @param {string} [args.text] the human-readable message text
 * @param {string|object} [args.input] the tool input (a JSON string or a map)
 * @param {boolean} [args.mutating] for a tool_result, whether its matching tool_call was mutating
 * @returns {Array<{key: string, kind: string, url: string, action: string, labels: string[]}>}
 */
function extractArtifactRefs({ source, tool, text, input, mutating } = {}) {
  const src = String(source || '');
  const toolName = String(tool || '').toLowerCase();
  const inputMap = input && typeof input === 'object' && !Array.isArray(input)
    ? input
    : (typeof input === 'string' ? _tryParseJson(input) : undefined);
  const haystack = [String(text == null ? '' : text), flattenInputText(input)].filter(Boolean).join('\n');
  const labels = extractLabels(haystack);

  let action = 'referenced';
  if (src === 'tool_call') {
    action = (FILE_WRITE_TOOLS.has(toolName) || hasMutationToken(haystack)) ? 'edited' : 'referenced';
  } else if (src === 'tool_result' && mutating === true) {
    action = 'created';
  }

  const refs = [];
  const seen = new Set();
  const push = (ref) => {
    if (!ref || seen.has(ref.key)) return;
    seen.add(ref.key);
    refs.push({ key: ref.key, kind: ref.kind, url: ref.url || '', action, labels: [...labels] });
  };

  for (const match of haystack.matchAll(URL_RE)) {
    push(canonicalizeUrl(match[0].replace(/[.,;:)\]]+$/, '')));
  }
  if (inputMap && typeof inputMap === 'object') {
    for (const [field, kind] of BARE_ID_FIELDS) {
      const id = inputMap[field];
      if (typeof id === 'string' && id.trim()) {
        const clean = id.trim();
        push({ key: `${kind}:${clean}`, kind, url: canonicalUrlFor(kind, clean) });
      }
    }
    if (FILE_WRITE_TOOLS.has(toolName)) {
      const filePath = filePathFromInput(inputMap);
      if (filePath) push({ key: `file:${filePath}`, kind: 'file', url: '' });
    }
  }
  return refs;
}

// --- the ingest-side tool-row mapping ---------------------------------------------------------------

// The structured-capture kinds that ARE a tool call (their metadata carries the input).
const TOOL_INPUT_KINDS = Object.freeze(['tool_call', 'shell', 'patch', 'web_search']);

/**
 * Map ONE structured-capture tool row (the shape lib/structured-capture.js builds, and the only shape
 * the transcript parser ever produces for a tool call / tool result) onto the extractor's arguments.
 *
 * This is the single mapping every ingest site shares, so a reference is recovered identically whether
 * the row arrived through the live adapter or through the transcript-store parse. PURE: no I/O.
 *
 * @param {object} message a `{role, text, timestamp, metadata:{kind,...}}` tool row
 * @returns {null|{source:string, tool:string, text:string, input:*}} null for a non-tool row
 */
function toolRowExtractArgs(message) {
  const meta = message && typeof message === 'object' && message.metadata && typeof message.metadata === 'object'
    ? message.metadata : {};
  const kind = String(meta.kind || '').trim().toLowerCase();
  const text = typeof message?.text === 'string' ? message.text : '';
  const tool = String(meta.tool || '');
  if (!TOOL_INPUT_KINDS.includes(kind) && kind !== 'tool_result') return null;
  if (kind === 'tool_call') return { source: 'tool_call', tool, text, input: meta.argsPreview };
  if (kind === 'shell') return { source: 'tool_call', tool: 'shell', text, input: meta.command };
  if (kind === 'web_search') return { source: 'tool_call', tool: 'web_search', text, input: meta.query };
  // Codex's apply_patch / file_change arrives as a `patch` row whose metadata names the target file,
  // so the row is mapped onto the file-write tool name that mints a `file:<path>` key.
  if (kind === 'patch') {
    return {
      source: 'tool_call', tool: 'apply_patch', text,
      input: { files: meta.files, filePath: meta.filePath, path: meta.filePath },
    };
  }
  return { source: 'tool_result', tool, text, input: meta.filePath };
}

/**
 * The refs one tool row names. `mutating` is the caller's answer to "was the call this result
 * answers a mutation?" — a tool_result only ever mints `created` when it was.
 */
function refsFromToolRow(message, { mutating = false } = {}) {
  const args = toolRowExtractArgs(message);
  if (!args) return [];
  return extractArtifactRefs({ ...args, mutating: mutating === true });
}

module.exports = {
  canonicalUrlFor,
  canonicalizeUrl,
  extractArtifactRefs,
  extractLabels,
  filePathFromInput,
  flattenInputText,
  hasMutationToken,
  refsFromToolRow,
  toolRowExtractArgs,
  MUTATION_TOKENS,
  FILE_WRITE_TOOLS,
  TOOL_INPUT_KINDS,
};
