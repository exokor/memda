'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const parse5 = require('parse5');
const { safeFile } = require('./file-reference-resolver');
const { isSensitive, refusal } = require('./session-path-grant');

const MAX_SCOPES = 200;
const SCOPE_TTL_MS = 30 * 60 * 1000;
const TYPE_LIMITS = new Map([
  ['.html', ['text/html; charset=utf-8', 4 * 1024 * 1024]],
  ['.htm', ['text/html; charset=utf-8', 4 * 1024 * 1024]],
  ['.css', ['text/css; charset=utf-8', 2 * 1024 * 1024]],
  ['.png', ['image/png', 12 * 1024 * 1024]],
  ['.jpg', ['image/jpeg', 12 * 1024 * 1024]],
  ['.jpeg', ['image/jpeg', 12 * 1024 * 1024]],
  ['.gif', ['image/gif', 12 * 1024 * 1024]],
  ['.webp', ['image/webp', 12 * 1024 * 1024]],
  ['.avif', ['image/avif', 12 * 1024 * 1024]],
  ['.svg', ['image/svg+xml', 2 * 1024 * 1024]],
  ['.ico', ['image/x-icon', 2 * 1024 * 1024]],
]);
const scopes = new Map();

function pruneScopes({ now = Date.now(), makeRoom = false } = {}) {
  for (const [id, scope] of scopes) {
    if (now - scope.touchedAt > SCOPE_TTL_MS) scopes.delete(id);
  }
  if (makeRoom) while (scopes.size >= MAX_SCOPES) scopes.delete(scopes.keys().next().value);
}

// `granted` marks a scope created for a link the session read grant allowed. A granted
// root can be a printed directory (even $HOME), so every resource the page pulls in is
// re-checked against the same deny list as the clicked file — the grant never widens what the
// deny list protects. Non-granted scopes are byte-for-byte unchanged.
async function createPreviewScope(root, canonicalPath, { granted = false } = {}) {
  const checked = await safeFile(root, canonicalPath);
  if (!checked.path) return checked.denied
    ? { status: 'denied', reason: checked.reason }
    : checked.incomplete ? { status: 'incomplete', reason: checked.reason } : { status: 'not-found' };
  const realRoot = await fs.promises.realpath(root);
  const relPath = path.relative(realRoot, checked.path).split(path.sep).join('/');
  if (!TYPE_LIMITS.has(path.extname(relPath).toLowerCase()) || !/\.html?$/i.test(relPath)) {
    return { status: 'unsupported', reason: 'preview requires HTML' };
  }
  pruneScopes({ makeRoom: true });
  const id = crypto.randomUUID().replace(/-/g, '');
  scopes.set(id, { root: realRoot, entry: relPath, touchedAt: Date.now(), granted: granted === true });
  return { status: 'ok', id, root: realRoot, relPath };
}

function resourcePrefix(id) {
  return `/api/reviews/file-preview-resource/${id}/`;
}

function scopedUrl(value, prefix, basePath) {
  const text = String(value || '').trim();
  if (!text || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(text)) return text;
  const suffixIndex = text.search(/[?#]/);
  const rawPath = suffixIndex < 0 ? text : text.slice(0, suffixIndex);
  const suffix = suffixIndex < 0 ? '' : text.slice(suffixIndex);
  if (rawPath.includes('\\')) return '#ctm-preview-blocked';
  const absolute = rawPath.startsWith('/');
  const segments = absolute
    ? []
    : path.posix.dirname('/' + String(basePath || '')).split('/').filter(Boolean);
  for (const rawSegment of rawPath.split('/')) {
    if (!rawSegment || rawSegment === '.') continue;
    let segment;
    try { segment = decodeURIComponent(rawSegment); }
    catch (error) { segment = rawSegment; }
    if (segment.includes('/') || segment.includes('\\')) return '#ctm-preview-blocked';
    if (segment === '..') {
      if (!segments.length) return '#ctm-preview-blocked';
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return prefix + segments.map(encodeURIComponent).join('/') + suffix;
}

function rewriteSrcset(value, prefix, basePath) {
  const input = String(value);
  let output = '';
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /[\s,]/.test(input[index])) output += input[index++];
    const urlStart = index;
    while (index < input.length && !/\s/.test(input[index])) index += 1;
    let url = input.slice(urlStart, index);
    const trailing = /,+$/.exec(url)?.[0] || '';
    if (trailing) url = url.slice(0, -trailing.length);
    output += scopedUrl(url, prefix, basePath) + trailing;
    let depth = 0;
    while (index < input.length) {
      const char = input[index++];
      output += char;
      if (char === '(') depth += 1;
      else if (char === ')' && depth) depth -= 1;
      else if (char === ',' && depth === 0) break;
    }
  }
  return output;
}

function rewriteCss(css, prefix, basePath = '') {
  return String(css)
    .replace(/url\(\s*(["']?)([^)]*?)\1\s*\)/gi, (_all, quote, value) => `url(${quote}${scopedUrl(value, prefix, basePath)}${quote})`)
    .replace(/(@import\s+)(["'])([^"']*)\2/gi, (_all, pre, quote, value) => `${pre}${quote}${scopedUrl(value, prefix, basePath)}${quote}`);
}

const URL_ATTRIBUTES = new Set(['href', 'src', 'poster', 'action', 'formaction', 'data']);
const REMOVED_ELEMENTS = new Set(['base', 'iframe', 'object', 'embed']);
function rewriteHtml(html, id, relPath = '') {
  const prefix = resourcePrefix(id);
  const document = parse5.parse(String(html), { sourceCodeLocationInfo: true });
  function visit(node) {
    if (!Array.isArray(node.childNodes)) return;
    node.childNodes = node.childNodes.filter(child => {
      const name = String(child.tagName || '').toLowerCase();
      if (REMOVED_ELEMENTS.has(name)) return false;
      if (name === 'meta') {
        const refresh = (child.attrs || []).some(attr => attr.name.toLowerCase() === 'http-equiv' && attr.value.trim().toLowerCase() === 'refresh');
        if (refresh) return false;
      }
      return true;
    });
    for (const child of node.childNodes) {
      const name = String(child.tagName || '').toLowerCase();
      const loc = child.sourceCodeLocation;
      if (child.attrs && loc && loc.startLine) {
        const value = `${loc.startLine}-${loc.endLine || loc.startLine}`;
        const existing = child.attrs.find(attr => attr.name === 'data-cr-line');
        if (existing) existing.value = value;
        else child.attrs.push({ name: 'data-cr-line', value });
      }
      for (const attr of child.attrs || []) {
        const attrName = attr.name.toLowerCase();
        if (URL_ATTRIBUTES.has(attrName)) attr.value = scopedUrl(attr.value, prefix, relPath);
        else if (attrName === 'srcset') attr.value = rewriteSrcset(attr.value, prefix, relPath);
        else if (attrName === 'style') attr.value = rewriteCss(attr.value, prefix, relPath);
      }
      if (name === 'style') {
        for (const text of child.childNodes || []) {
          if (text.nodeName === '#text') text.value = rewriteCss(text.value, prefix, relPath);
        }
      }
      visit(child);
    }
  }
  visit(document);
  return parse5.serialize(document);
}

async function readHandleBounded(handle, initialStat, limit) {
  if (!initialStat.isFile()) return { status: 'unsupported', reason: 'directory target' };
  if (initialStat.size > limit) return { status: 'too-large', size: initialStat.size, limit };
  const capacity = Math.min(limit + 1, Math.max(1, initialStat.size + 1));
  const buffer = Buffer.allocUnsafe(capacity);
  let total = 0;
  while (total < capacity) {
    const read = await handle.read(buffer, total, capacity - total, total);
    if (read.bytesRead === 0) break;
    total += read.bytesRead;
  }
  const after = await handle.stat();
  if (after.size > limit || total > limit) return { status: 'too-large', size: Math.max(after.size, total), limit };
  if (after.size !== initialStat.size || total !== initialStat.size) {
    return { status: 'incomplete', reason: 'file changed while reading' };
  }
  return { status: 'ok', data: buffer.subarray(0, total) };
}

async function readPreviewResource(id, rawPath) {
  pruneScopes();
  const scope = scopes.get(String(id || ''));
  if (!scope) return { status: 'expired', reason: 'preview expired; reopen the original link' };
  let relPath;
  try { relPath = decodeURIComponent(String(rawPath || '')).replace(/^\/+/, ''); }
  catch { return { status: 'invalid', reason: 'malformed resource path' }; }
  if (!relPath || relPath.includes('\\') || relPath.includes('\0')) return { status: 'invalid', reason: 'invalid resource path' };
  const type = TYPE_LIMITS.get(path.extname(relPath).toLowerCase());
  if (!type) return { status: 'unsupported', reason: 'resource type is not allowed' };
  const checked = await safeFile(scope.root, relPath);
  if (!checked.path) return checked.denied
    ? { status: 'denied', reason: checked.reason }
    : checked.incomplete ? { status: 'incomplete', reason: checked.reason } : { status: 'not-found' };
  // A granted scope re-applies the credential/key deny list to every resource it serves.
  if (scope.granted && isSensitive(checked.path)) return { status: 'denied', reason: refusal('sensitive-path').reason };
  let handle;
  try { handle = await fs.promises.open(checked.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (error) { return { status: error?.code === 'ENOENT' ? 'not-found' : error?.code === 'ELOOP' ? 'denied' : 'incomplete', reason: error?.code || 'open failed' }; }
  let bounded;
  try {
    bounded = await readHandleBounded(handle, await handle.stat(), type[1]);
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'not-found' : 'incomplete', reason: error?.code || 'read failed' };
  } finally {
    await handle.close();
  }
  if (bounded.status !== 'ok') return bounded;
  let data = bounded.data;
  scope.touchedAt = Date.now();
  if (/\.html?$/i.test(relPath)) data = Buffer.from(rewriteHtml(data.toString('utf8'), id, relPath));
  else if (/\.css$/i.test(relPath)) data = Buffer.from(rewriteCss(data.toString('utf8'), resourcePrefix(id), relPath));
  return { status: 'ok', data, type: type[0], path: checked.path, relPath };
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}
function resolutionStatusCode(status) {
  return { resolved: 200, ambiguous: 409, denied: 403, 'not-found': 404, incomplete: 503, invalid: 400 }[status] || 500;
}
function resolvedIdentity(row) {
  return {
    path: row.canonicalPath, relativePath: row.relPath, root: row.root, projectRoot: row.root,
    matchKind: row.matchKind,
    provenance: row.provenance || (row.worktree && row.worktree !== row.root ? 'sibling-worktree' : 'requested-checkout'),
    worktree: row.worktree || row.root, branch: row.branch || '',
  };
}
function resolutionPayload(result, requestedPath, sessionId = '', authorizedProject = '') {
  const payload = { status: result.status, requestedPath, searchedScopes: result.searchedScopes || [], complete: result.complete !== false };
  if (result.reason) payload.reason = result.reason;
  // The stable refusal code travels with the reason (additive — consumers read
  // data.error || data.message || data.reason, so nothing on the client has to change).
  if (result.code) payload.code = result.code;
  if (result.retryable) payload.retryable = true;
  if (result.truncated) payload.truncated = true;
  if (result.degraded?.length) payload.degraded = result.degraded;
  if (result.status === 'ambiguous') payload.candidates = (result.candidates || []).map(resolvedIdentity);
  if (result.status !== 'resolved') return payload;
  const resolved = resolvedIdentity(result);
  const query = new URLSearchParams({ project: authorizedProject || resolved.root, path: resolved.path });
  if (sessionId) query.set('sessionId', sessionId);
  const ext = path.extname(resolved.relativePath).toLowerCase();
  const preview = ext === '.html' || ext === '.htm';
  payload.resolved = resolved;
  payload.capabilities = {
    preview, previewUrl: preview ? `/api/reviews/file-preview?${query}` : '',
    raw: true, rawUrl: `/api/reviews/file-raw?${query}`,
    source: true, reveal: true, editor: true,
  };
  return payload;
}
function sendStaticResponse(res, status, body, contentType, csp) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    'Content-Type': contentType, 'Content-Length': data.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer',
  });
  res.end(data);
}
function previewErrorHtml(title, message) {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font:14px system-ui;background:#111827;color:#e5e7eb;padding:2rem}code{word-break:break-all;color:#fca5a5}</style><h1>${escapeHtml(title)}</h1><p><code>${escapeHtml(message)}</code></p>`;
}
function previewResolutionHtml(result, project, requestedPath, { machine = '' } = {}) {
  if (result.status !== 'ambiguous') return previewErrorHtml('Preview unavailable', result.reason || result.status);
  // A chooser rendered for a BOX-owned document must send the next click back to the same
  // box (the local path passes no machine, so these links are byte-for-byte unchanged).
  const machineId = String(machine == null ? '' : machine);
  const items = (result.candidates || []).map(row => {
    const query = new URLSearchParams({ project: row.root, path: row.relPath });
    if (machineId) query.set('machine', machineId);
    return `<li><a href="/api/reviews/file-preview?${escapeHtml(query.toString())}"><code>${escapeHtml(row.canonicalPath)}</code></a> <small>${escapeHtml(row.branch || row.matchKind)}</small></li>`;
  }).join('');
  const retry = new URLSearchParams({ project, path: requestedPath });
  if (machineId) retry.set('machine', machineId);
  return `<!doctype html><meta charset="utf-8"><title>Choose a file</title><style>body{font:14px system-ui;background:#111827;color:#e5e7eb;padding:2rem}a{color:#93c5fd}code{word-break:break-all}</style><h1>Choose a file</h1><p>More than one checkout contains <code>${escapeHtml(requestedPath)}</code>.</p><ul>${items}</ul><p><a href="/api/reviews/file-preview?${escapeHtml(retry.toString())}">Retry search</a></p>`;
}
/**
 * The ONE resource CSP string, built from a request-scoped namespace. api-reviews.js built
 * this inline at :769-776; the local route and the hub's remote-scope forwarder now share it, so a
 * proxied resource can never be served with a weaker policy than a local one.
 */
function resourceCsp(namespace) {
  return [
    "default-src 'none'", `style-src 'unsafe-inline' ${namespace}`,
    `img-src data: ${namespace}`, `font-src ${namespace}`,
    "script-src 'none'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'",
    "media-src 'none'", "form-action 'none'", "base-uri 'none'", "sandbox allow-same-origin",
  ].join('; ');
}
function previewNamespace(req, id) {
  const host = String(req.headers?.host || '').replace(/[^A-Za-z0-9.:[\]-]/g, '');
  const proto = String(req.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim() === 'https' ? 'https' : 'http';
  return host ? `${proto}://${host}${resourcePrefix(id)}` : resourcePrefix(id);
}
function previewShellHtml(scope, identity, opts = {}) {
  const embed = !!opts.embed;
  const src = resourcePrefix(scope.id) + scope.relPath.split('/').map(encodeURIComponent).join('/');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(path.basename(identity.path))}</title><style>html,body{height:100%;margin:0;background:#111827;color:#e5e7eb;font:12px system-ui}header{height:34px;display:flex;align-items:center;gap:10px;padding:0 12px;border-bottom:1px solid #374151}strong{color:#86efac}span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}iframe{display:block;width:100%;height:${embed ? '100%' : 'calc(100% - 35px)'};border:0;background:white}</style></head><body>${embed ? '' : `<header><strong>Static preview</strong><span>Original document: ${escapeHtml(identity.path)}</span></header>`}<iframe id="preview-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" src="${escapeHtml(src)}" title="${escapeHtml(path.basename(identity.path))}"></iframe><script nonce="${scope.id}">const frame=document.getElementById('preview-frame');if(location.hash)frame.src=frame.getAttribute('src')+location.hash;</script></body></html>`;
}

function clearPreviewScopes() { scopes.clear(); }

module.exports = {
  MAX_SCOPES, SCOPE_TTL_MS,
  createPreviewScope, readPreviewResource, readHandleBounded, resourcePrefix, rewriteHtml, rewriteCss, clearPreviewScopes,
  resolutionStatusCode, resolvedIdentity, resolutionPayload, sendStaticResponse,
  previewErrorHtml, previewResolutionHtml, previewNamespace, previewShellHtml, resourceCsp,
};
