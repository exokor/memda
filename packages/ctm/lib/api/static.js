'use strict';

const zlib = require('node:zlib');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { registerApiRoutes } = require('../api-router');
const { staticAssetIdentity } = require('../static-live-reload');
const { hasClassicEntryMarker } = require('../classic-script-asset');

const API_PREFIX = '/api/';
const ROOT_PATH = '/';
const DESKTOP_PATH = '/index.html';
const MOBILE_PATH = '/m/index.html';
const MOBILE_CLAIM_PATH = '/m/claim.html';
const MOBILE_SW_PATH = '/m/sw.js';

// The transport-security `securityCspForPath` already allows `connect-src ...
// /m/manifest.json`: the phone's boot-failure probe reads a PEER hub's public
// manifest with `mode: 'cors'`, `credentials: 'omit'`, `redirect: 'error'`, so that
// response must be CORS-readable from ANY origin. The file is a fixed, non-secret PWA
// manifest (app name/icons/start_url — public/m/manifest.json, no machine, session or
// token metadata), so `Access-Control-Allow-Origin: *` is the whole grant: never
// `Access-Control-Allow-Credentials`, never a reflected Origin, and only for this ONE
// exact path. A simple GET/HEAD carrying no custom request headers is not preflighted,
// so no Allow-Headers/Allow-Methods and no OPTIONS handling is involved.
const PUBLIC_MANIFEST_PATH = '/m/manifest.json';
const PUBLIC_MANIFEST_READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Pure decision: the response headers (to merge into an asset response) that make the
 * fixed public phone manifest readable cross-origin, or `null` when this request must
 * NOT receive them.
 *
 * Deliberately narrow — every widening here grants an anonymous cross-origin read:
 *   - the path must be EXACTLY `/m/manifest.json`: not an alias (`/m/`, `/m`,
 *     `/m/claim`), not a suffix/subpath (`/m/manifest.json/`, `/m/manifest.json.bak`),
 *     and not any other asset (JS/HTML/API/private).
 *   - only GET and HEAD; POST and every other verb is refused — a mutation of a static
 *     path is not a reachability probe.
 *   - an absent method is read as GET: the static route is registered `method: '*'` for
 *     every alias, and callers' request stand-ins may omit it, so an absent verb means
 *     "read" and never a mutation. Production always passes an explicit method.
 *
 * The caller applies this only to a response that actually resolved the asset (200, its
 * gzip representation, or a conditional 304) — 403/404 keep no CORS grant.
 */
function publicManifestCorsHeaders(method, pathname) {
  if (pathname !== PUBLIC_MANIFEST_PATH) return null;
  const verb = String(method || 'GET').toUpperCase();
  if (!PUBLIC_MANIFEST_READ_METHODS.has(verb)) return null;
  return { 'Access-Control-Allow-Origin': '*' };
}

// The phone shell pulls a few dozen assets through a dev tunnel on every load, against a
// per-user tunnel quota. Static assets are a boot snapshot, so gzip each
// eligible asset ONCE per boot identity and serve the cached bytes; a per-request
// compression middleware is deliberately avoided (main-thread deflate pressure).
const GZIP_MIN_BYTES = 1024;
const GZIP_LEVEL = 6;
const GZIP_CONTENT_TYPE_PREFIXES = [
  'application/javascript',
  'text/javascript',
  'text/css',
  'application/json',
  'image/svg+xml',
];

/**
 * Pure eligibility + representation decision (unit-testable, no req/res).
 *
 * `contentType` may carry a `; charset=...` suffix — only the media type decides.
 * `acceptEncoding` is the raw request header value; `gzip;q=0` (explicit refusal)
 * must NOT count as acceptance.
 *
 * Returns 'gzip' when the response should be the gzip representation, 'identity'
 * otherwise. `typeEligible` is reported separately because an identity response
 * for an eligible type still needs `Vary: Accept-Encoding` — caches must not
 * reuse one encoding's entry for a request with a different Accept-Encoding.
 */
function staticEncodingFor({ contentType, length, acceptEncoding, ext, isTemplated }) {
  if (isTemplated) return { encoding: 'identity', typeEligible: false };
  const mediaType = String(contentType || '').split(';')[0].trim().toLowerCase();
  const typeEligible = GZIP_CONTENT_TYPE_PREFIXES.includes(mediaType);
  if (!typeEligible) return { encoding: 'identity', typeEligible: false };
  if (String(ext) === '.html') return { encoding: 'identity', typeEligible: false };
  const byteLength = Number(length);
  if (!Number.isFinite(byteLength) || byteLength < GZIP_MIN_BYTES) {
    return { encoding: 'identity', typeEligible: true };
  }
  if (!acceptsGzip(acceptEncoding)) return { encoding: 'identity', typeEligible: true };
  return { encoding: 'gzip', typeEligible: true };
}

/**
 * RFC 9110 token check on Accept-Encoding: a comma-separated list where the
 * token `gzip` (case-insensitive) appears with weight > 0. `gzip;q=0` explicitly
 * refuses and must not count; `gzip;q=0.001` accepts. Anything unparseable as a
 * weight (e.g. `gzip;q=abc`) is treated as q=1 per the lenient-delta-seconds
 * precedent of header parsing — browsers never send it.
 */
function acceptsGzip(acceptEncodingHeader) {
  const raw = String(acceptEncodingHeader || '');
  if (!raw) return false;
  return raw.split(',').some((entry) => {
    const [token, ...params] = entry.split(';').map((part) => part.trim());
    if (token.toLowerCase() !== 'gzip') return false;
    const q = params.map((p) => p.trim().toLowerCase())
      .find((p) => p.startsWith('q='));
    if (!q) return true;
    const weight = Number(q.slice(2));
    return Number.isFinite(weight) ? weight > 0 : true;
  });
}

// key `${identity}:${requestAssetPath}` -> { data: Buffer, promise: Promise<Buffer> }.
// Storing the PROMISE (not the resolved value) means concurrent requests for the
// same asset share one in-flight compression instead of queueing duplicates.
//
// Bounding/correctness: the Map is cleared whenever the boot identity changes
// (new boot = new bytes = old gzip entries are wrong). AND, because dev-role
// live static reload (lib/static-live-reload.js) can serve NEWER DISK bytes while
// the boot identity stays fixed, a hit additionally verifies the entry's source
// bytes against the request's bytes (native memcmp — microseconds even for the
// 600 KB app.js) and recompresses on mismatch. Without that check the first
// gzip of a dev iteration would be served forever, freezing live reload.
const _gzipCache = new Map();
let _gzipCacheIdentity = null;

function _gzipCacheKey(identity, requestAssetPath) {
  return `${identity}:${requestAssetPath}`;
}

/**
 * zlib.gzip promisified with cache-the-promise semantics. On rejection the key
 * is deleted (so a later request can retry) and the error RETHROWs to the caller,
 * which owns the fallback disposition (REPORT + identity bytes — never a crash).
 */
function gzipCached(identity, requestAssetPath, data) {
  const key = _gzipCacheKey(identity, requestAssetPath);
  if (_gzipCacheIdentity !== identity) {
    _gzipCache.clear();
    _gzipCacheIdentity = identity;
  }
  const entry = _gzipCache.get(key);
  if (entry && entry.data.equals(data)) return entry.promise;
  const captured = Buffer.from(data);
  const promise = new Promise((resolve, reject) => {
    zlib.gzip(captured, { level: GZIP_LEVEL }, (err, gzipped) => {
      if (err) reject(err); else resolve(gzipped);
    });
  }).then((gzipped) => gzipped, (err) => {
    if (_gzipCache.get(key)?.promise === promise) _gzipCache.delete(key);
    throw err;
  });
  _gzipCache.set(key, { data: captured, promise });
  return promise;
}

let _deps = null;
let _classicCapture = null;

function configure(deps = {}) {
  _deps = deps;
  _classicCapture = deps.classicStaticCapture || null;
}

async function resolveResponseAsset(requestPath, physicalData) {
  if (_classicCapture && typeof _classicCapture.resolve === 'function') {
    return _classicCapture.resolve(requestPath, physicalData);
  }
  const bootEntry = typeof _deps.bootStaticAsset === 'function' && requestPath.endsWith('.js')
    ? _deps.bootStaticAsset(requestPath) : null;
  if (hasClassicEntryMarker(physicalData) || hasClassicEntryMarker(bootEntry)) {
    const error = new Error('BC-MISSING: typed static asset requires a checked classicStaticCapture dependency');
    error.code = 'BC-MISSING';
    throw error;
  }
  return { data: physicalData, bootEntry: undefined, role: 'physical' };
}

function isApiPath(pathname) {
  return String(pathname || '').startsWith(API_PREFIX);
}

function normalizeAssetPath(pathname) {
  if (pathname === ROOT_PATH) return DESKTOP_PATH;
  if (pathname === '/m/' || pathname === '/m') return MOBILE_PATH;
  if (pathname === '/m/claim') return MOBILE_CLAIM_PATH;
  return pathname;
}

function isDesktopHtmlPath(pathname) {
  return pathname === ROOT_PATH || pathname === DESKTOP_PATH
    || pathname === '/owner-login.html' || pathname === '/owner-pending.html'
    || pathname === '/pair-browser.html';
}

function isMobileHtmlPath(pathname) {
  return pathname === '/m/' || pathname === '/m' || pathname === MOBILE_PATH
    || pathname === '/m/claim' || pathname === MOBILE_CLAIM_PATH;
}

// Auto-claim the owner's LOCAL browser on
// the DESKTOP document, so its `ctm_owner_device` Set-Cookie rides the HTML. Loopback-only (the proof
// re-checks, and refuses anything else), never for `/m/` or a non-document path, and never for a
// non-loopback caller (so a relayed/tunnelled request is untouched). The claim NEVER throws — it already
// fails closed — and its kernel lookup is bounded by the proof's own 500 ms deadline. A failed claim
// must not 500 the document, so this contains any surprise in a report and lets the bytes go out.
async function maybeClaimLocalBrowser(req, res, url) {
  if (url.pathname !== ROOT_PATH && url.pathname !== DESKTOP_PATH) return;
  if (!isLoopbackRequest(req)) return;
  try {
    // Loaded lazily: the static phase is the hot boot path and only a loopback desktop GET needs it.
    await require('../desktop-browser-claim').claimLocalBrowser(req, res, {});
  } catch (error) {
    // REPORT: a claim fault degrades to "the page loads, unclaimed", never to a broken document.
    console.warn('[static] desktop-browser claim failed:', (error && error.message) || error);
  }
}

async function handleStaticRequest(req, res, url) {
  if (typeof _deps.guardDesktopEntry === 'function'
    && await _deps.guardDesktopEntry(req, res, url)) return;

  if (url.pathname === ROOT_PATH && _deps.setup.needsSetup()) {
    res.writeHead(302, { Location: '/index.html#setup' });
    res.end();
    return;
  }

  const docReviewTarget = _deps.documentReview.parseDocumentPathname(url.pathname);
  if (docReviewTarget) {
    const location = `/index.html#review&type=doc&path=${encodeURIComponent(docReviewTarget.path)}&line=${docReviewTarget.line}`;
    res.writeHead(302, { Location: location });
    res.end();
    return;
  }

  const requestAssetPath = normalizeAssetPath(url.pathname);
  // The boot snapshot retains only a subset of `public/` — `*.map` is excluded on
  // every profile, and the small profile retains only the boot-classic capture set. A path the
  // snapshot holds no bytes for is resolved through the ASYNC lazy resolver (fs.promises inside
  // lib/boot-static-assets.js#resolveAsset); no synchronous read may run on this thread. A file that
  // moved since boot is refused 503 `restart_required`: the bytes a client sees must be the bytes
  // present at boot. A 404 keeps the existing not-found path below.
  let physicalData = await _deps.resolveStaticAssetBytes(requestAssetPath);
  if (physicalData == null && typeof _deps.resolveLazyStaticAsset === 'function') {
    const lazy = await _deps.resolveLazyStaticAsset(requestAssetPath);
    if (lazy && lazy.status === 503) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: lazy.error }));
      return;
    }
    if (lazy && lazy.status === 200) physicalData = lazy.data;
  }
  const resolved = await resolveResponseAsset(requestAssetPath, physicalData);
  const data = resolved.data;
  if (!data) {
    if (requestAssetPath.includes('..')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  if (!requestAssetPath.startsWith('/')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // Typed classic entries become their validated HTTP program before hashing
  // or compression. Their boot counterpart is also an actual response body.
  // Ordinary physical assets retain the existing live-reload boot lookup.
  const liveReload = _deps.staticLiveReload === true;
  const bootEntry = resolved.bootEntry !== undefined ? resolved.bootEntry
    : (liveReload && typeof _deps.bootStaticAsset === 'function'
      ? _deps.bootStaticAsset(requestAssetPath) : null);
  const assetIdentity = staticAssetIdentity({
    bootIdentity: _deps.staticIdentity,
    liveReload,
    bootEntry,
    data,
  });

  const ext = _deps.pathModule.extname(requestAssetPath);
  const contentType = _deps.mimeTypes[ext] || 'application/octet-stream';
  // The desktop/mobile HTML templating branches and /m/sw.js are templated
  // (per-request substitution), so they never get a gzip representation — only
  // pure boot bytes do.
  const isTemplated = (isDesktopHtmlPath(url.pathname) || isMobileHtmlPath(url.pathname)) && ext === '.html'
    || url.pathname === MOBILE_SW_PATH;
  const encodingDecision = staticEncodingFor({
    contentType,
    length: data.length,
    acceptEncoding: req.headers['accept-encoding'],
    ext,
    isTemplated,
  });
  // A request whose `?v=` names THIS boot's
  // staticIdentity asks for immutable bytes — the token *is* the byte-set key, so
  // the client need never revalidate it over the relay. Templated responses and
  // live-reload responses are excluded: both can change bytes under one identity.
  const immutableAsset = !liveReload && !isTemplated
    && url.searchParams.get('v') === String(_deps.staticIdentity || '\0');
  const staticHead = _deps.resolveStaticResponseHead(
    assetIdentity,
    req.headers['if-none-match'],
    ext,
    contentType,
    { encoding: encodingDecision.encoding, immutable: immutableAsset },
  );
  if (encodingDecision.typeEligible) {
    staticHead.headers['Vary'] = 'Accept-Encoding';
  }
  // The fixed public manifest is CORS-readable from any origin. Merged into the head
  // that the 304 branch and the 200 (identity or gzip) branch both write, so one merge
  // covers every response this asset can produce. The gzip-FAILURE fallback below re-resolves
  // its own head and therefore merges again — the grant must survive that path too.
  const manifestCorsHeaders = publicManifestCorsHeaders(req.method, url.pathname);
  if (manifestCorsHeaders) Object.assign(staticHead.headers, manifestCorsHeaders);
  if (staticHead.status === 304) {
    res.writeHead(304, staticHead.headers);
    res.end();
    return;
  }

  let body = data;
  let contentEncoding = null;
  if (encodingDecision.encoding === 'gzip') {
    try {
      body = await gzipCached(assetIdentity, requestAssetPath, data);
      contentEncoding = 'gzip';
    } catch (err) {
      // REPORT: one warn line, then fall back to the identity representation —
      // a compression failure must never 500 a static asset the identity bytes
      // can still serve. The fallback re-resolves the head (the identity
      // representation has its own ETag "<id>", so a client holding valid
      // identity bytes can still be answered 304).
      console.warn('[static] gzip failed; serving identity bytes:', requestAssetPath,
        (err && err.message) || err);
      // Same request, same URL, same identity bytes as the head resolved above, so
      // the immutable decision is identical — the fallback must not silently drop
      // back to a revalidating head for a URL the client was told is immutable.
      const fallbackHead = _deps.resolveStaticResponseHead(
        assetIdentity,
        req.headers['if-none-match'],
        ext,
        contentType,
        { encoding: 'identity', immutable: immutableAsset },
      );
      fallbackHead.headers['Vary'] = 'Accept-Encoding';
      if (manifestCorsHeaders) Object.assign(fallbackHead.headers, manifestCorsHeaders);
      res.writeHead(fallbackHead.status, fallbackHead.headers);
      res.end(fallbackHead.status === 304 ? undefined : data);
      return;
    }
  }
  if (isDesktopHtmlPath(url.pathname) && ext === '.html') {
    const template = _deps.desktopTemplateConfig();
    body = Buffer.from(data.toString('utf8')
      .replace(/__CTM_AGENT_UI_FLAGS__/g, JSON.stringify(template.agentUiFlags))
      .replace(/__CTM_LIFECYCLE_FLAGS__/g, JSON.stringify(template.lifecycleFlags))
      .replace(/__CTM_INPUT_LATENCY_TELEMETRY__/g, JSON.stringify(template.inputLatencyTelemetry))
      .replace(/__CTM_RENDER_TEST_ENABLED__/g, JSON.stringify(template.renderTest === true))
      .replace(/__CTM_ASSET_EPOCH__/g, _deps.staticIdentity)
      .replace(/__CTM_CODEX_DRAFT_SCAN__/g, JSON.stringify(template.codexDraftScan))
      .replace(/__CTM_CODEX_DRAFT_SCAN_MS__/g, JSON.stringify(template.codexDraftScanMs))
      .replace(/__CTM_BACKGROUND_OUTPUT_LANE__/g, JSON.stringify(template.backgroundOutputLane))
      .replace(/__CTM_STATUS_STRIP_BUDGET__/g, JSON.stringify(template.statusStripBudget))
      .replace(/__CTM_INPUT_MAINTENANCE_GUARD__/g, JSON.stringify(template.inputMaintenanceGuard))
      .replace(/__CTM_MEMDA_PLAIN_STATUS_COPY__/g, JSON.stringify(template.memdaPlainStatusCopy))
      .replace(/__CTM_MEMDA_ACTIVITY_RENDER_DEDUP__/g, JSON.stringify(template.memdaActivityRenderDedup))
      .replace(/__CTM_MEMDA_ACTIVITY_HEADER_COPY__/g, JSON.stringify(template.memdaActivityHeaderCopy))
      .replace(/__CTM_MEMDA_LIVE_NARRATION_BUBBLE__/g, JSON.stringify(template.memdaLiveNarrationBubble))
      .replace(/__CTM_REVIEW_EMPTY_NOT_TERMINAL__/g, JSON.stringify(template.reviewEmptyNotTerminal))
      .replace(/__CTM_CODING_AGENT_WORKFLOW_ROUTING_ENABLED__/g,
        JSON.stringify(template.codingAgentWorkflowRoutingEnabled)), 'utf8');
  }

  if (isMobileHtmlPath(url.pathname) && ext === '.html') {
    const cspNonce = _deps.crypto.randomBytes(16).toString('base64url');
    const html = data.toString('utf8')
      .replace(/__CTM_MOBILE_ASSET__/g, _deps.staticIdentity)
      .replace(/__CTM_CODING_AGENT_WORKFLOW_ROUTING_ENABLED__/g,
        JSON.stringify(_deps.desktopTemplateConfig().codingAgentWorkflowRoutingEnabled))
      .replace(/<script(?=[\s>])/g, `<script nonce="${cspNonce}"`);
    body = Buffer.from(html, 'utf8');
    _deps.applySecurityHeaders(req, res, { pathname: url.pathname, cspNonce });
  } else if (url.pathname === MOBILE_SW_PATH) {
    body = Buffer.from(
      data.toString('utf8').replace(/__CTM_MOBILE_ASSET__/g, _deps.staticIdentity),
      'utf8',
    );
  }
  // Before the head is written, a loopback desktop document may mint + set the owner cookie, so
  // the Set-Cookie rides this response. Non-loopback and `/m/` are untouched; a refusal is silent.
  await maybeClaimLocalBrowser(req, res, url);
  res.writeHead(200, contentEncoding === 'gzip'
    ? { ...staticHead.headers, 'Content-Encoding': 'gzip' }
    : staticHead.headers);
  res.end(body);
}

function register() {
  registerApiRoutes('static', [
    ...['/', '/index.html', '/m/', '/m', '/m/index.html', '/m/claim', '/m/claim.html', '/m/sw.js']
      .map((routePath) => ({ phase: 'static', method: '*', path: routePath, handler: handleStaticRequest })),
  ]);
}

module.exports = {
  configure,
  isApiPath,
  normalizeAssetPath,
  isDesktopHtmlPath,
  isMobileHtmlPath,
  handleStaticRequest,
  register,
  publicManifestCorsHeaders,
  staticEncodingFor,
  acceptsGzip,
};
