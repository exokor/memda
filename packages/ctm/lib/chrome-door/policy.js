'use strict';

// CTM chrome-door policy — the executor-side policy for the owner's real Chrome.
//
// Design:
// this module's spec.
// Measurements: the tool list +
// argument names, result shapes/sizes, `list_pages` text shapes, "Extra" new_page /
// navigate_page result text, pageIds are per server process.
//
// Pure module by construction: no network, no timers, no CTM server state, and no filesystem
// access of its own — the ONE filesystem fact the upload check needs (realpath) is injected by
// the caller. The only require is node:path, for path arithmetic.
//
// Tiers come from the frozen table below, NEVER from the server's tool annotations: under
// 1.13.0 the server only sends `readOnlyHint`, and it disagrees with the table (`select_page`
// is readOnlyHint:true — the table makes it act; `take_snapshot` is readOnlyHint:false).

const path = require('node:path');

const CHROME_DEVTOOLS_MCP_VERSION = '1.13.0';
const CALL_DEADLINE_MS = 25000; // Every door call races this; expiry answers chrome_call_timeout
const SCREENSHOT_DEFAULTS = Object.freeze({ format: 'jpeg', quality: 60 });
const ENVELOPE_TEXT_MAX_BYTES = 256 * 1024; // per text block, before the 1 MiB lane cap
const RESULT_MAX_BYTES = 1024 * 1024; // Lane cap: base64 + text bytes of one result

// Frozen from the live `tools/list` of 1.13.0 under `--autoConnect` with the default
// category set (33 tools). Any name not in this table is refused — a version bump or a
// category flag can never silently add capability.
const TOOL_TIERS = Object.freeze({
  observe: Object.freeze([
    'list_pages',
    'take_snapshot',
    'take_screenshot',
    'list_console_messages',
    'get_console_message',
    'list_network_requests',
    'get_network_request',
    'wait_for',
  ]),
  act: Object.freeze([
    'new_page',
    'select_page',
    'close_page',
    'navigate_page',
    'click',
    'hover',
    'fill',
    'fill_form',
    'type_text',
    'press_key',
    'drag',
    'handle_dialog',
    'upload_file',
    'resize_page',
  ]),
  developer: Object.freeze([
    'evaluate_script',
    'emulate',
    'get_css_styles',
    'lighthouse_audit',
    'set_logpoints',
    'performance_start_trace',
    'performance_stop_trace',
    'performance_analyze_insight',
  ]),
});

// Present under the default flags and refused anyway: a screen recording (or a heap snapshot)
// writes the Chrome host's disk / holds the page, and neither gets a tier.
const REFUSED_LIVE = Object.freeze(['screencast_start', 'screencast_stop', 'take_heapsnapshot']);

// Off by default — they only exist with a --category*/--experimental* flag, which the executor
// never passes — and refused if they ever appear. Pinned per the all-categories run;
// anything the pinned package can emit that is not in TOOL_TIERS is refused by classifyTool()
// regardless of whether it is enumerated here (default-deny, not a denylist).
const OFF_BY_DEFAULT_REFUSED = Object.freeze([
  // --categoryExtensions
  'install_extension',
  'uninstall_extension',
  'reload_extension',
  'trigger_extension_action',
  'list_extensions',
  // --categoryWebauthn
  'configure_webauthn',
  // --categoryNetworkMocks
  'mock_network',
  'remove_network_mock',
  // --categoryExperimentalWebmcp
  'execute_webmcp_tool',
  'list_webmcp_tools',
  // --categoryExperimentalThirdParty
  'execute_3p_developer_tool',
  'list_3p_developer_tools',
  // --experimentalVision
  'click_at',
  // --memoryDebugging (the *heapsnapshot* family; `take_heapsnapshot` is live by default and
  // therefore lives in REFUSED_LIVE)
  'analyze_heapsnapshot_contexts',
  'close_heapsnapshot',
  'compare_heapsnapshots',
  'get_heapsnapshot_class_nodes',
  'get_heapsnapshot_details',
  'get_heapsnapshot_dominators',
  'get_heapsnapshot_duplicate_strings',
  'get_heapsnapshot_edges',
  'get_heapsnapshot_object_details',
  'get_heapsnapshot_retainers',
  'get_heapsnapshot_retaining_paths',
  'get_heapsnapshot_summary',
  'query_heapsnapshot_objects',
]);

// Arguments that read or write the Chrome host's filesystem (tool schemas: filePath on
// take_screenshot / take_snapshot / evaluate_script / performance_* / take_heapsnapshot /
// screencast_start, sourcePath on evaluate_script, requestFilePath + responseFilePath on
// get_network_request, outputDirPath on lighthouse_audit).
const HOST_FS_ARGS = Object.freeze([
  'filePath',
  'sourcePath',
  'requestFilePath',
  'responseFilePath',
  'outputDirPath',
]);

// upload_file.filePaths must each realpath inside <CTM dataDir>/hub-inbox/ (where hub_put_file
// stages files). A symlink that resolves out is refused.
const UPLOAD_ROOT_REL = 'hub-inbox';

// Arguments that hand the page arbitrary code — a developer-grant capability, not an act one.
const DEVELOPER_ARGS = Object.freeze({ navigate_page: Object.freeze(['initScript']) });

const TIER_BY_NAME = new Map();
for (const [tier, names] of Object.entries(TOOL_TIERS)) {
  for (const name of names) TIER_BY_NAME.set(name, tier);
}

// Every tier tool takes `pageId` EXCEPT `list_pages` (no arguments at all) and
// `new_page` (which creates the page, so there is no page to be scoped to).
const NO_PAGE_ID = Object.freeze(['list_pages', 'new_page']);

/** @returns {'observe'|'act'|'developer'|'refused'} */
function classifyTool(name) {
  if (typeof name !== 'string') return 'refused';
  return TIER_BY_NAME.get(name) || 'refused';
}

/** True for every tier tool whose schema has `pageId` (all except list_pages/new_page). */
function isPageScoped(name) {
  if (classifyTool(name) === 'refused') return false;
  return !NO_PAGE_ID.includes(name);
}

// --- list_pages text parsing -----------------------------------------------
//
// Verbatim, one about:blank tab:
//   ## Pages
//   1: about:blank [selected]
// Verbatim, three tabs (a titled row carries the URL in parens after the title):
//   ## Pages
//   1: about:blank
//   2: Example Domain (https://example.com/)
//   3: GitHub · Change is constant. GitHub keeps you a... (https://github.com/) [selected]
// The bare form for a page with no title: `2: https://example.com/`.
// An id is a small integer; pageIds are per MCP server process, so they are NOT identities.
const PAGE_LINE_RE = /^\s*(\d+):\s*(.*)$/;
const SELECTED_SUFFIX_RE = /\s*\[selected\]\s*$/;
const TRAILING_PARENS_RE = /^(.*)\(([^()]*)\)\s*$/;

/**
 * Parse a `list_pages` (or `new_page` / `navigate_page`) page listing. Never throws: junk lines
 * are skipped and only the rows it understands are returned.
 * @returns {Array<{pageId:number,title:string,url:string,selected:boolean}>}
 */
function parseListPages(text) {
  const rows = [];
  if (typeof text !== 'string' || text === '') return rows;
  for (const line of text.split('\n')) {
    const m = PAGE_LINE_RE.exec(line);
    if (!m) continue; // the `## Pages` header, a snapshot block, prose, junk
    const pageId = Number(m[1]);
    if (!Number.isInteger(pageId)) continue;
    let rest = m[2].trim();
    let selected = false;
    if (SELECTED_SUFFIX_RE.test(rest)) {
      selected = true;
      rest = rest.replace(SELECTED_SUFFIX_RE, '').trim();
    }
    if (rest === '') continue;
    let title = '';
    let url = rest;
    const parens = TRAILING_PARENS_RE.exec(rest);
    if (parens) {
      title = parens[1].trim();
      url = parens[2].trim();
    }
    rows.push({ pageId, title, url, selected });
  }
  return rows;
}

/** Re-render one parsed row in the observed shapes (titled rows keep the `(<url>)` form). */
function formatPageRow(row) {
  const body = row.title ? `${row.title} (${row.url})` : row.url;
  return `${row.pageId}: ${body}${row.selected ? ' [selected]' : ''}`;
}

// Extra (verbatim):
//   Extra.1 new_page {url:https://example.com}
//   ## Pages
//   1: about:blank
//   2: Example Domain (https://example.com/) [selected]
// new_page's result IS the page listing with the new page marked [selected], so the new id is
// the [selected] row's id — no second list_pages call is needed to learn it.
/** @returns {number|null} */
function parseNewPageId(text) {
  const selected = parseListPages(text).find((row) => row.selected);
  return selected ? selected.pageId : null;
}

/** Parse an http(s) URL, or null for a non-string, junk, or any non-http(s) scheme. */
function parseHttpUrl(value) {
  if (typeof value !== 'string' || value === '') return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    /* expected: a non-URL argument is simply not an origin */
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed;
}

/**
 * `new URL(url).origin` for http/https only. Null for about:, chrome:, data:, file:, devtools:,
 * anything unparseable, and anything that is not a string. An origin is the only thing a grant
 * can name, so a page we cannot express as one is not grantable.
 * @returns {string|null}
 */
function originOf(url) {
  const parsed = parseHttpUrl(url);
  return parsed ? parsed.origin : null;
}

const BLANK_PAGE_RE = /^about:blank([?#]|$)/i;

/**
 * about:blank is the one act target with no grantable origin, and it is allowed. An UNKNOWN url
 * (missing, empty or not a string) is deliberately NOT blank: an act call the door cannot
 * attribute to a granted origin is refused — deny by default beats "we didn't know".
 */
function isBlankPage(url) {
  return typeof url === 'string' && BLANK_PAGE_RE.test(url.trim());
}

// --- This hub's OWN CTM UI is never a door target ----------------------
//
// A session holding a ctm-chrome grant
// must never drive THIS CTM's own page. That page is where the owner approves grants, so an agent
// that could click it would rubber-stamp its own request. The refusal is INDEPENDENT of the grant:
// a grant that names the CTM origin still gets `chrome_origin_ctm_self` ("whatever the grant
// says", including "an existing grant naming that origin").
//
// The module stays pure: the two facts that name this CTM are INJECTED. `ctmPort` is this CTM's own
// HTTP port and `ctmCanonicalOrigin` its canonical public origin (lib/chrome-door/mount.js resolves
// both from the env; lib/hub-bridge-ops.js#chromeExecutorFor feeds them through the executor). The
// local forms are the loopback names the CTM UI answers on — localhost, 127.0.0.1, [::1] and any
// `*.localhost` (RFC 6761) — each on the CTM's OWN port, so a DIFFERENT localhost port (another
// service on this machine) is not this CTM and stays grantable.
const CHROME_ORIGIN_CTM_SELF = 'chrome_origin_ctm_self';
const CHROME_ORIGIN_CTM_SELF_MESSAGE =
  "ctm-chrome never drives this CTM's own page; approvals come from the owner's hands";
const CTM_SELF_LOOPBACK_HOSTS = Object.freeze(new Set(['localhost', '127.0.0.1', '::1']));
const CTM_SELF_LOCALHOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost$/;

function stripIpv6Brackets(host) {
  const s = String(host === undefined || host === null ? '' : host);
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

/**
 * Is `origin` this hub's OWN CTM UI? `origin` is an origin string (http/https only); every
 * other input answers false. `options.ctmPort` is this CTM's own HTTP port, `options.ctmCanonicalOrigin`
 * its canonical public origin; either may be absent, and then that leg of the check is skipped
 * (never widened to "any localhost").
 *
 * @param {string} origin
 * @param {{ctmPort?: number|string|null, ctmCanonicalOrigin?: string|null}} [options]
 * @returns {boolean}
 */
function isCtmSelfOrigin(origin, options = {}) {
  const parsed = parseHttpUrl(origin);
  if (!parsed) return false;
  const { ctmPort = null, ctmCanonicalOrigin = null } = options || {};
  const wantedPort = ctmPort === null || ctmPort === undefined ? '' : String(ctmPort).trim();
  if (wantedPort !== '' && parsed.port === wantedPort) {
    const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
    if (CTM_SELF_LOOPBACK_HOSTS.has(host) || CTM_SELF_LOCALHOST_RE.test(host)) return true;
  }
  const canonical = parseHttpUrl(ctmCanonicalOrigin);
  return Boolean(canonical) && parsed.origin === canonical.origin;
}

// --- argument shaping / checks ----------------------------------------------

/** A NEW args object; take_screenshot is steered to jpeg unless the caller asked for webp,
 *  and quality is capped at the default (a caller may ask for LESS quality, never more). */
function applyDefaults(tool, args) {
  const out = Object.assign({}, args && typeof args === 'object' ? args : {});
  if (tool === 'take_screenshot') {
    const askedFormat = typeof out.format === 'string' ? out.format.trim().toLowerCase() : null;
    out.format = askedFormat === 'webp' ? 'webp' : SCREENSHOT_DEFAULTS.format;
    const askedQuality = out.quality === undefined || out.quality === null ? null : Number(out.quality);
    out.quality = Number.isFinite(askedQuality)
      ? Math.min(askedQuality, SCREENSHOT_DEFAULTS.quality)
      : SCREENSHOT_DEFAULTS.quality;
  }
  return out;
}

function argRefusal(tool, arg, message) {
  return { code: 'chrome_arg_refused', arg, message: `${tool}.${arg}: ${message}` };
}

/** Every upload path must resolve inside <dataDir>/hub-inbox/ (realpath, so a symlink that
 *  leaves the inbox is refused the same as a literal path outside it). */
function checkUploadPaths(filePaths, { dataDir, realpath }) {
  const refuse = (detail) => argRefusal('upload_file', 'filePaths', detail);
  if (!Array.isArray(filePaths)) return refuse('expected an array of paths');
  if (typeof realpath !== 'function' || typeof dataDir !== 'string' || dataDir === '') {
    return refuse(`cannot prove the path stays inside ${UPLOAD_ROOT_REL}/ (no realpath available)`);
  }
  let root;
  try {
    root = realpath(path.join(dataDir, UPLOAD_ROOT_REL));
  } catch {
    /* expected: the staging dir is absent on this host, so nothing can be inside it */
    return refuse(`${UPLOAD_ROOT_REL}/ does not exist on the Chrome host`);
  }
  const fence = root.endsWith(path.sep) ? root : root + path.sep;
  for (const candidate of filePaths) {
    if (typeof candidate !== 'string' || candidate === '') return refuse('expected path strings');
    let resolved;
    try {
      resolved = realpath(candidate);
    } catch {
      /* expected: an unreadable/nonexistent path cannot be proven inside the inbox */
      return refuse(`${candidate} does not exist on the Chrome host`);
    }
    if (!resolved.startsWith(fence)) {
      return refuse(`${candidate} resolves outside ${root} (${UPLOAD_ROOT_REL}/)`);
    }
  }
  return null;
}

/**
 * @returns {null | {code:'chrome_arg_refused'|'chrome_developer_required', arg:string, message:string}}
 * `chrome_arg_refused` is final; `chrome_developer_required` is a gating fact decideCall resolves
 * against the grant (a developer grant turns it into an allow).
 */
function checkArgs(tool, args, options) {
  const { dataDir = null, realpath = null } = options || {};
  const a = args && typeof args === 'object' ? args : {};
  for (const key of HOST_FS_ARGS) {
    if (a[key] !== undefined) {
      return argRefusal(
        tool,
        key,
        'this argument reads or writes the Chrome host\'s disk and the door refuses it',
      );
    }
  }
  if (tool === 'upload_file' && a.filePaths !== undefined) {
    const bad = checkUploadPaths(a.filePaths, { dataDir, realpath });
    if (bad) return bad;
  }
  const developerArgs = DEVELOPER_ARGS[tool];
  if (developerArgs) {
    for (const key of developerArgs) {
      if (a[key] !== undefined) {
        return {
          code: 'chrome_developer_required',
          arg: key,
          message: `${tool}.${key} runs caller-supplied code in the page and needs a developer grant`,
        };
      }
    }
  }
  return null;
}

// --- Page ownership ------------------------------------------------------

/**
 * Own pages only, keyed (clientGeneration, pageId). pageIds are per MCP server process and are
 * re-assigned in discovery order (the same tab was 1 to one process and 2 to the next), so a
 * generation bump on every new client invalidates every id — and every owner-shared id — taken
 * against the old process. The shared ids inside a live grant are pinned to the generation they
 * were taken in, so a grant that spans a reconnect must be re-confirmed rather than silently
 * pointing at a different tab.
 */
class PageOwnership {
  constructor() {
    this._generation = 1;
    this._bySession = new Map();
  }

  get generation() {
    return this._generation;
  }

  own(sessionId, pageId) {
    const id = Number(pageId);
    if (!sessionId || !Number.isInteger(id)) return false;
    let owned = this._bySession.get(sessionId);
    if (!owned) {
      owned = new Set();
      this._bySession.set(sessionId, owned);
    }
    owned.add(id);
    return true;
  }

  release(sessionId, pageId) {
    const owned = this._bySession.get(sessionId);
    if (!owned) return false;
    const had = owned.delete(Number(pageId));
    if (owned.size === 0) this._bySession.delete(sessionId);
    return had;
  }

  /**
   * @param {number[]|{sharedPageIds?: number[], sharedGeneration?: number}} [shared] the grant's
   *   owner-shared pageIds, plus the generation they were taken in. A bare array is treated as
   *   current-generation (the caller has no generation to pin).
   */
  owns(sessionId, pageId, shared = []) {
    const id = Number(pageId);
    if (!sessionId || !Number.isInteger(id)) return false;
    const owned = this._bySession.get(sessionId);
    if (owned && owned.has(id)) return true;
    const isArray = Array.isArray(shared);
    const sharedIds = isArray ? shared : (shared && shared.sharedPageIds) || [];
    const sharedGeneration = isArray ? this._generation : (shared || {}).sharedGeneration;
    if (sharedGeneration !== undefined && sharedGeneration !== null && sharedGeneration !== this._generation) {
      return false; // a pageId from an older server process is not the tab the owner shared
    }
    return (Array.isArray(sharedIds) ? sharedIds : []).map(Number).includes(id);
  }

  pagesOf(sessionId) {
    return Array.from(this._bySession.get(sessionId) || []).sort((a, b) => a - b);
  }

  /** A new client process: every pageId ever handed out is void. */
  reset() {
    this._generation += 1;
    this._bySession.clear();
    return this._generation;
  }

  dropSession(sessionId) {
    return this._bySession.delete(sessionId);
  }
}

// --- decideCall -------------------------------------------------

function refusal(code, message, extra) {
  return Object.assign({ allow: false, code, message }, extra || {});
}

/**
 * The whole per-call decision, in the order the checks are defined:
 *   tier -> host-fs/developer args -> grant + expiry -> mode -> developer -> page ownership -> origin.
 *
 * @returns {{allow:true, tier:string, args:object, origin:string|null}
 *          | {allow:false, code:string, message:string, origin?:string|null, arg?:string}}
 */
function decideCall(input) {
  const {
    grant = null,
    tool,
    args,
    ownership = null,
    sessionId = null,
    pageUrl = null,
    now = Date.now(),
    dataDir = null,
    realpath = null,
    // This CTM's own port + canonical public origin; lib/chrome-door/executor.js injects them.
    ctmPort = null,
    ctmCanonicalOrigin = null,
  } = input || {};

  const tier = classifyTool(tool);
  if (tier === 'refused') {
    return refusal(
      'chrome_tool_refused',
      `${tool} is not in the door's frozen tool table for chrome-devtools-mcp ${CHROME_DEVTOOLS_MCP_VERSION}, so it is neither listed nor callable`,
    );
  }

  const argProblem = checkArgs(tool, args, { dataDir, realpath });
  if (argProblem && argProblem.code === 'chrome_arg_refused') {
    return refusal(argProblem.code, argProblem.message, { arg: argProblem.arg });
  }
  const developerArg = argProblem ? argProblem.arg : null;

  const live = grant
    && typeof grant === 'object'
    && Number.isFinite(Number(grant.expiresAt))
    && Number(grant.expiresAt) > now;
  if (!live) {
    return refusal(
      'chrome_grant_required',
      `no live browser grant covers this session${sessionId ? ` (${sessionId})` : ''}; the owner approves origins on the grant card`,
    );
  }

  if ((tier === 'act' || tier === 'developer') && grant.mode !== 'act') {
    // list_pages is observe-tier, so it is never caught here. That is deliberate and it does NOT
    // mean a session without a grant may call it: the `!live` check above already answered
    // chrome_grant_required for a grantless session (that refusal is what raises the owner's grant
    // card). This check only says an observe-only grant cannot reach act/developer tools.
    return refusal(
      'chrome_mode_observe_only',
      `${tool} is ${tier}-tier and the grant is observe-only`,
    );
  }

  if ((tier === 'developer' || developerArg) && grant.developer !== true) {
    return refusal(
      'chrome_developer_required',
      developerArg
        ? `${tool}.${developerArg} needs a developer grant`
        : `${tool} is a developer-tier tool and the grant does not carry developer`,
      developerArg ? { arg: developerArg } : undefined,
    );
  }

  const pageArgs = args && typeof args === 'object' ? args : {};
  let pageId = null;
  if (isPageScoped(tool)) {
    pageId = Number.isInteger(pageArgs.pageId) ? pageArgs.pageId : null;
    const shared = {
      sharedPageIds: Array.isArray(grant.sharedPageIds) ? grant.sharedPageIds : [],
      sharedGeneration: grant.sharedGeneration,
    };
    if (pageId === null || !ownership || !ownership.owns(sessionId, pageId, shared)) {
      return refusal(
        'chrome_page_not_owned',
        `page ${pageId === null ? '(none)' : pageId} is not owned by this session — open a new page with new_page, or ask the owner to share an existing tab on the grant card`,
      );
    }
  }

  // The target origin. new_page/navigate_page answer for the URL they are about to load;
  // every other act/developer call answers for the page it is on. Observe calls never check.
  const urlArg = typeof pageArgs.url === 'string' ? pageArgs.url.trim() : '';
  const loadsUrl = tool === 'new_page' || (tool === 'navigate_page' && (pageArgs.type === 'url' || urlArg !== ''));
  let origin;
  let blank;
  if (loadsUrl) {
    blank = urlArg === '' || isBlankPage(urlArg);
    origin = blank ? null : originOf(urlArg);
  } else {
    blank = isBlankPage(pageUrl);
    origin = blank ? null : originOf(pageUrl);
  }

  if (tier === 'act' || tier === 'developer') {
    if (!blank) {
      if (!origin) {
        return refusal(
          'chrome_origin_required',
          `${tool} targets ${loadsUrl ? urlArg : pageUrl}, which has no grantable http(s) origin`,
          { origin: null },
        );
      }
      // This hub's own CTM page is where the owner approves grants. Refuse to drive it
      // BEFORE the grant-origin check, so even an existing grant that names the CTM origin is
      // refused rather than allowed — the door never clicks Approve in the owner's real Chrome.
      if (isCtmSelfOrigin(origin, { ctmPort, ctmCanonicalOrigin })) {
        return refusal(CHROME_ORIGIN_CTM_SELF, CHROME_ORIGIN_CTM_SELF_MESSAGE, { origin });
      }
      const granted = Array.isArray(grant.origins) ? grant.origins : [];
      if (!granted.includes(origin)) {
        return refusal(
          'chrome_origin_required',
          `${origin} is not in this session's browser grant — the owner approves origins on the grant card`,
          { origin },
        );
      }
    }
  }

  return { allow: true, tier, args: applyDefaults(tool, pageArgs), origin: origin || null };
}

// --- tools/list filtering ------------------------------------------------

function deepCopy(value) {
  if (Array.isArray(value)) return value.map(deepCopy);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = deepCopy(inner);
    return out;
  }
  return value;
}

/** Helper: rebuild the `list_pages` text with only the rows this session owns (or the owner
 *  shared with it), keeping the `## Pages` header. */
function filterListPages(text, sessionId, ownership, shared = []) {
  const kept = parseListPages(text).filter(
    (row) => ownership && ownership.owns(sessionId, row.pageId, shared),
  );
  return ['## Pages', ...kept.map(formatPageRow)].join('\n');
}

/**
 * tools/list for a grant. No grant -> `list_pages` alone; a grant adds the observe tier; an
 * act grant adds act; a developer grant adds developer. Every kept tool is deep-copied and has
 * its host-filesystem arguments removed (they are refused by checkArgs anyway — this keeps a model
 * from being invited to pass them).
 *
 * Review: the developer tier needs BOTH `developer: true` AND `mode: 'act'`. decideCall
 * refuses every developer-tier tool unless the grant is act-mode, so a `{mode:'observe',
 * developer:true}` grant must not LIST tools it cannot call.
 */
function listFor(tools, grant) {
  const names = new Set(['list_pages']);
  if (grant) {
    for (const name of TOOL_TIERS.observe) names.add(name);
    if (grant.mode === 'act') for (const name of TOOL_TIERS.act) names.add(name);
    if (grant.mode === 'act' && grant.developer === true) {
      for (const name of TOOL_TIERS.developer) names.add(name);
    }
  }
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== 'object' || !names.has(tool.name)) continue;
    const copy = deepCopy(tool);
    const schema = copy.inputSchema;
    if (schema && typeof schema === 'object') {
      if (schema.properties && typeof schema.properties === 'object') {
        for (const key of HOST_FS_ARGS) delete schema.properties[key];
      }
      if (Array.isArray(schema.required)) {
        schema.required = schema.required.filter((key) => !HOST_FS_ARGS.includes(key));
      }
    }
    out.push(copy);
  }
  return out;
}

// --- Result shaping ------------------------------------------------------

/** Attribute values only: page content is deliberately NOT escaped — it stays readable inside the
 *  envelope, and the envelope is what tells the model (and a reviewer) where it came from. */
function escapeAttr(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** UTF-8 safe: never split a multi-byte sequence at the byte boundary. */
function utf8Truncate(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

const ENVELOPE_TRUNCATED_MARK = '…[truncated]';

function wrapTextBlock(text, origin, pageId) {
  const prefix = `<page-content origin="${escapeAttr(origin)}" page-id="${escapeAttr(pageId)}" trust="untrusted">`;
  const suffix = '</page-content>';
  let body = text;
  let truncated = false;
  if (Buffer.byteLength(prefix) + Buffer.byteLength(body) + Buffer.byteLength(suffix) > ENVELOPE_TEXT_MAX_BYTES) {
    const budget = Math.max(
      0,
      ENVELOPE_TEXT_MAX_BYTES
        - Buffer.byteLength(prefix)
        - Buffer.byteLength(suffix)
        - Buffer.byteLength(ENVELOPE_TRUNCATED_MARK),
    );
    body = utf8Truncate(body, budget) + ENVELOPE_TRUNCATED_MARK;
    truncated = true;
  }
  return { text: prefix + body + suffix, truncated };
}

function blockBytes(block) {
  if (!block || typeof block !== 'object') return 0;
  if (block.type === 'text') return Buffer.byteLength(String(block.text === undefined ? '' : block.text), 'utf8');
  if (block.type === 'image') return Buffer.byteLength(String(block.data === undefined ? '' : block.data), 'utf8');
  return Buffer.byteLength(JSON.stringify(block) || '', 'utf8');
}

/**
 * Wrap every text block in an untrusted-content envelope (escaping the ATTRIBUTE values
 * only), leave image blocks untouched, cap each text block at ENVELOPE_TEXT_MAX_BYTES, and hold
 * the whole result under RESULT_MAX_BYTES by dropping text blocks from the end first and image
 * blocks only after that.
 *
 * @returns {{content: Array<object>, isError: boolean, truncated: boolean}}
 */
function shapeResult(result, { origin = null, pageId = null } = {}) {
  const blocks = result && Array.isArray(result.content) ? result.content : [];
  let truncated = false;
  const content = blocks.map((block) => {
    if (block && typeof block === 'object' && block.type === 'text') {
      const wrapped = wrapTextBlock(String(block.text === undefined ? '' : block.text), origin, pageId);
      if (wrapped.truncated) truncated = true;
      return Object.assign(deepCopy(block), { type: 'text', text: wrapped.text });
    }
    return deepCopy(block);
  });

  let total = content.reduce((sum, block) => sum + blockBytes(block), 0);
  while (total > RESULT_MAX_BYTES) {
    let index = -1;
    for (let i = content.length - 1; i >= 0; i -= 1) {
      if (content[i] && content[i].type === 'text') {
        index = i;
        break;
      }
    }
    if (index === -1) {
      for (let i = content.length - 1; i >= 0; i -= 1) {
        if (content[i] && content[i].type === 'image') {
          index = i;
          break;
        }
      }
    }
    if (index === -1) break; // only unknown block shapes left: nothing else is droppable
    content.splice(index, 1);
    truncated = true;
    total = content.reduce((sum, block) => sum + blockBytes(block), 0);
  }

  return { content, isError: Boolean(result && result.isError), truncated };
}

module.exports = {
  CHROME_DEVTOOLS_MCP_VERSION,
  CALL_DEADLINE_MS,
  SCREENSHOT_DEFAULTS,
  ENVELOPE_TEXT_MAX_BYTES,
  RESULT_MAX_BYTES,
  TOOL_TIERS,
  REFUSED_LIVE,
  OFF_BY_DEFAULT_REFUSED,
  HOST_FS_ARGS,
  UPLOAD_ROOT_REL,
  DEVELOPER_ARGS,
  classifyTool,
  isPageScoped,
  parseListPages,
  parseNewPageId,
  originOf,
  // This hub's own CTM UI is never a door target.
  CHROME_ORIGIN_CTM_SELF,
  CHROME_ORIGIN_CTM_SELF_MESSAGE,
  isCtmSelfOrigin,
  applyDefaults,
  checkArgs,
  PageOwnership,
  decideCall,
  filterListPages,
  listFor,
  shapeResult,
};
