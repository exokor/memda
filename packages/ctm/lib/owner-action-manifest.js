'use strict';

const data = require('./owner-action-manifest-data.json');

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const OWNER_SCOPES = new Set(['read', 'respond', 'create', 'admin']);
const MANIFEST_SCOPES = new Set(['read', 'respond', 'create', 'admin', 'sync']);
const OWNER_ACCESS = new Set(['human', 'internal', 'deny']);
const MAX_SEGMENT_LENGTH = 256;
const MAX_ASSET_TAIL_SEGMENTS = 32;
const MAX_ASSET_TAIL_BYTES = 4096;
const ASSET_TAIL_BASE = '/api/reviews/file-preview-resource/:resourceKey';

function makeHttpEntry(row) {
  if (!Array.isArray(row) || (row.length !== 5 && row.length !== 6)) {
    throw new TypeError('invalid static HTTP action row');
  }
  const [method, path, scope, ownerAccess, localHumanException, pathShape = 'exact'] = row;
  const segments = typeof path === 'string' && path.startsWith('/') ? path.slice(1).split('/') : [];
  const validPath = segments.length > 0 && !segments.some((segment) => !segment)
    && segments.every((segment) => segment.startsWith(':')
      ? /^:[A-Za-z][A-Za-z0-9_]*$/.test(segment)
      : /^[A-Za-z0-9._~-]+$/.test(segment));
  if (!HTTP_METHODS.has(method) || !validPath || !MANIFEST_SCOPES.has(scope)
    || !OWNER_ACCESS.has(ownerAccess) || typeof localHumanException !== 'boolean'
    || (ownerAccess === 'human' && !OWNER_SCOPES.has(scope))
    || !['exact', 'bounded-asset-tail'].includes(pathShape)
    || (pathShape === 'bounded-asset-tail'
      && (method !== 'GET' || path !== ASSET_TAIL_BASE || ownerAccess !== 'human' || scope !== 'read'))) {
    throw new TypeError('invalid static HTTP action row');
  }
  const entry = {
    id: 'http:' + method + ':' + path
      + (pathShape === 'bounded-asset-tail' ? '/:relativeAssetTail' : ''),
    kind: 'http',
    method,
    path,
    scope,
    ownerAccess,
    localHumanException: localHumanException === true,
    pathShape,
  };
  return Object.freeze(entry);
}

function makeWsEntry(row) {
  if (!Array.isArray(row) || row.length !== 3) throw new TypeError('invalid static WS action row');
  const [type, scope, ownerAccess] = row;
  if (typeof type !== 'string' || !type || !OWNER_SCOPES.has(scope) || ownerAccess !== 'human') {
    throw new TypeError('invalid static WS action row');
  }
  return Object.freeze({
    id: 'ws:' + type,
    kind: 'ws',
    type,
    scope,
    ownerAccess,
    localHumanException: false,
  });
}

function makeRemoteEntry(row) {
  if (!Array.isArray(row) || row.length !== 3) throw new TypeError('invalid static remote action row');
  const [type, scope, ownerAccess] = row;
  if (typeof type !== 'string' || !/^[a-z][a-z0-9_.-]*$/.test(type)
    || !OWNER_SCOPES.has(scope) || ownerAccess !== 'human') {
    throw new TypeError('invalid static remote action row');
  }
  return Object.freeze({
    id: 'remote:' + type,
    kind: 'remote',
    type,
    scope,
    ownerAccess,
    localHumanException: false,
  });
}

const HTTP_ENTRIES = Object.freeze(data.http.map(makeHttpEntry));
const WS_ENTRIES = Object.freeze(data.ws.map(makeWsEntry));
const REMOTE_ENTRIES = Object.freeze(data.remote.map(makeRemoteEntry));
if (new Set(HTTP_ENTRIES.map((entry) => entry.id)).size !== HTTP_ENTRIES.length
  || new Set(WS_ENTRIES.map((entry) => entry.id)).size !== WS_ENTRIES.length
  || new Set(REMOTE_ENTRIES.map((entry) => entry.id)).size !== REMOTE_ENTRIES.length
  || new Set([...HTTP_ENTRIES, ...WS_ENTRIES, ...REMOTE_ENTRIES].map((entry) => entry.id)).size
    !== HTTP_ENTRIES.length + WS_ENTRIES.length + REMOTE_ENTRIES.length) {
  throw new TypeError('duplicate static owner action ID');
}
const WS_BY_TYPE = new Map(WS_ENTRIES.map((entry) => [entry.type, entry]));
const REMOTE_BY_TYPE = new Map(REMOTE_ENTRIES.map((entry) => [entry.type, entry]));
const HTTP_BY_METHOD = new Map();
for (const entry of HTTP_ENTRIES) {
  const entries = HTTP_BY_METHOD.get(entry.method) || [];
  entries.push(entry);
  HTTP_BY_METHOD.set(entry.method, entries);
}
for (const entries of HTTP_BY_METHOD.values()) {
  entries.sort((left, right) => {
    const leftSegments = left.path.slice(1).split('/');
    const rightSegments = right.path.slice(1).split('/');
    for (let index = 0; index < Math.min(leftSegments.length, rightSegments.length); index += 1) {
      const leftSlot = leftSegments[index].startsWith(':');
      const rightSlot = rightSegments[index].startsWith(':');
      if (leftSlot !== rightSlot) return leftSlot ? 1 : -1;
    }
    return rightSegments.length - leftSegments.length;
  });
}

function decodedSegments(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.startsWith('//')
    || pathname.trim() !== pathname || pathname.includes('://')
    || /[?#\\\u0000-\u001f\u007f]/.test(pathname)) return null;

  const rawSegments = pathname.slice(1).split('/');
  if (!rawSegments.length || rawSegments.some((segment) => !segment)) return null;
  const result = [];
  for (const rawSegment of rawSegments) {
    let segment;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (!segment || segment === '.' || segment === '..' || segment.length > MAX_SEGMENT_LENGTH
      || /[\\/\u0000-\u001f\u007f?#]/.test(segment)
      || /%(?:25|2e|2f|5c|00)/i.test(segment)) return null;
    result.push(segment);
  }
  return result;
}

function matchPathTemplate(template, actualSegments) {
  const templateSegments = template.slice(1).split('/');
  if (templateSegments.length !== actualSegments.length) return false;
  for (let index = 0; index < templateSegments.length; index += 1) {
    const expected = templateSegments[index];
    if (expected.startsWith(':')) continue;
    if (expected !== actualSegments[index]) return false;
  }
  return true;
}

function matchesAssetTail(entry, actualSegments) {
  const templateSegments = entry.path.slice(1).split('/');
  const tail = actualSegments.slice(templateSegments.length);
  if (tail.length < 1 || tail.length > MAX_ASSET_TAIL_SEGMENTS) return false;
  for (let index = 0; index < templateSegments.length; index += 1) {
    const expected = templateSegments[index];
    if (!expected.startsWith(':') && expected !== actualSegments[index]) return false;
  }
  const resourceKey = actualSegments[templateSegments.length - 1];
  if (!/^[a-f0-9]{32}$/.test(resourceKey || '')) return false;
  return Buffer.byteLength(tail.join('/'), 'utf8') <= MAX_ASSET_TAIL_BYTES;
}

function resolveHttp(method, pathname) {
  if (typeof method !== 'string' || !HTTP_METHODS.has(method)) return null;
  const actualSegments = decodedSegments(pathname);
  if (!actualSegments) return null;
  const candidates = HTTP_BY_METHOD.get(method) || [];
  const entry = candidates.find((candidate) => candidate.pathShape === 'exact'
    && matchPathTemplate(candidate.path, actualSegments))
    || candidates.find((candidate) => candidate.pathShape === 'bounded-asset-tail'
      && matchesAssetTail(candidate, actualSegments));
  if (!entry) return null;
  return Object.freeze({
    id: entry.id,
    kind: entry.kind,
    method: entry.method,
    path: pathname,
    scope: entry.scope,
    ownerAccess: entry.ownerAccess,
    localHumanException: entry.localHumanException,
  });
}

function resolveOwnerAction(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (Object.prototype.hasOwnProperty.call(input, 'remoteType')) {
    if (Object.prototype.hasOwnProperty.call(input, 'wsType')
      || Object.prototype.hasOwnProperty.call(input, 'method')
      || Object.prototype.hasOwnProperty.call(input, 'pathname')
      || typeof input.remoteType !== 'string') return null;
    const entry = REMOTE_BY_TYPE.get(input.remoteType);
    if (!entry) return null;
    return Object.freeze({ ...entry });
  }
  if (Object.prototype.hasOwnProperty.call(input, 'wsType')) {
    if (Object.prototype.hasOwnProperty.call(input, 'method')
      || Object.prototype.hasOwnProperty.call(input, 'pathname')
      || typeof input.wsType !== 'string') return null;
    const entry = WS_BY_TYPE.get(input.wsType);
    if (!entry) return null;
    return Object.freeze({ ...entry });
  }
  return resolveHttp(input.method, input.pathname);
}

function listOwnerActions() {
  return [...HTTP_ENTRIES, ...WS_ENTRIES, ...REMOTE_ENTRIES].map((entry) => {
    const copy = { ...entry };
    if (copy.pathShape === 'bounded-asset-tail') {
      copy.assetTailMaxSegments = MAX_ASSET_TAIL_SEGMENTS;
      copy.assetTailMaxBytes = MAX_ASSET_TAIL_BYTES;
    } else {
      delete copy.pathShape;
    }
    return copy;
  });
}

function getOwnerActionRule(input) {
  const action = resolveOwnerAction(input);
  if (!action || action.ownerAccess !== 'human' || !OWNER_SCOPES.has(action.scope)) return null;
  const rule = {
    id: action.id,
    actionId: action.id,
    kind: action.kind,
    scope: action.scope,
    ownerAccess: action.ownerAccess,
    localHumanException: action.localHumanException,
    mutation: action.kind === 'http'
      ? !['GET', 'HEAD'].includes(action.method)
      : action.scope !== 'read',
    stepUp: 'never',
    loopbackOnly: false,
  };
  if (action.kind === 'http') {
    rule.method = action.method;
    rule.path = action.path;
  } else {
    rule.type = action.type;
  }
  return Object.freeze(rule);
}

module.exports = {
  resolveOwnerAction,
  listOwnerActions,
  getOwnerActionRule,
};
