'use strict';

// Serves GET /api/models/registry the way Memda's paged contract does, for specs that mock the
// route. Honors page_size / page_token (an opaque offset token) and ids; a request with neither
// page_size nor ids gets 400 page_size_required, so a stray unpaged caller fails the spec instead
// of passing against a mock that returns the whole list.
//   const r = pagedRegistryResponse(url, models, { catalog_status: 'partial', catalog_warnings: [...] });
//   route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) })
function pagedRegistryResponse(rawUrl, models, extra) {
  const url = new URL(rawUrl, 'http://fixture.invalid');
  const rows = Array.isArray(models) ? models : [];
  const meta = Object.assign({ catalog_status: 'ok', catalog_warnings: [] }, extra || {});
  const ids = url.searchParams.get('ids');
  if (ids != null) {
    const wanted = new Set(ids.split(',').filter(Boolean));
    return { status: 200, body: Object.assign({ models: rows.filter((m) => wanted.has(m.id)) }, meta) };
  }
  const rawSize = url.searchParams.get('page_size');
  if (rawSize == null) return { status: 400, body: { error: 'page_size is required', code: 'page_size_required' } };
  const size = Number(rawSize);
  if (!Number.isInteger(size) || size < 1 || size > 500) return { status: 400, body: { error: 'invalid page_size', code: 'invalid_page_size' } };
  const token = url.searchParams.get('page_token') || '';
  const offset = token ? Number(/^o(\d+)$/.exec(token) && /^o(\d+)$/.exec(token)[1]) : 0;
  if (!Number.isInteger(offset) || offset > rows.length) return { status: 400, body: { error: 'invalid page_token', code: 'invalid_page_token' } };
  const end = Math.min(rows.length, offset + size);
  return { status: 200, body: Object.assign({ models: rows.slice(offset, end), next_page_token: end < rows.length ? 'o' + end : '', total_size: rows.length }, meta) };
}

// The pricing and facts routes use the same page_size / page_token contract with their own list key
// ({ models, ... } for pricing, { facts, ... } for facts) and no ids form. An unpaged request is a 400.
function pagedListResponse(rawUrl, rows, listKey, extra) {
  const r = pagedRegistryResponse(rawUrl, rows, { catalog_status: undefined, catalog_warnings: undefined });
  if (r.status !== 200) return r;
  const body = { [listKey]: r.body.models, next_page_token: r.body.next_page_token, total_size: r.body.total_size };
  return { status: 200, body: Object.assign(body, extra || {}) };
}
function pagedPricingResponse(rawUrl, rows, extra) {
  const r = pagedListResponse(rawUrl, rows, 'models', Object.assign({ schema_version: 2, generated_at: '2026-09-30T00:00:00.000Z' }, extra || {}));
  if (r.status === 200 && new URL(rawUrl, 'http://fixture.invalid').searchParams.get('page_token')) delete r.body.fallbacks; // first page only
  return r;
}
function pagedFactsResponse(rawUrl, rows) {
  return pagedListResponse(rawUrl, rows, 'facts');
}

// GET /api/models/coding-catalog: the same page_size / page_token walk over payload.models; every
// other field of the payload (source, generated_at, providers, counts, ...) rides on every page, as
// the server's whole-catalog fields do. An unpaged request is a 400 page_size_required.
// options.pageSize overrides the requested page_size so a small fixture still spans several pages.
function pagedCodingCatalogResponse(rawUrl, payload, options) {
  if (options && options.pageSize) {
    const u = new URL(rawUrl, 'http://fixture.invalid');
    if (u.searchParams.has('page_size')) u.searchParams.set('page_size', String(options.pageSize));
    rawUrl = u.pathname + u.search;
  }
  const rest = Object.assign({}, payload || {});
  const models = Array.isArray(rest.models) ? rest.models : [];
  delete rest.models;
  const r = pagedRegistryResponse(rawUrl, models);
  if (r.status !== 200) return r;
  return { status: 200, body: Object.assign({}, r.body, rest) };
}

function fulfillPagedCodingCatalog(route, payload, options) {
  const r = pagedCodingCatalogResponse(route.request().url(), payload, options);
  return route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
}

function fulfillPagedRegistry(route, models, extra) {
  const r = pagedRegistryResponse(route.request().url(), models, extra);
  return route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
}

module.exports = { pagedRegistryResponse, pagedPricingResponse, pagedFactsResponse, pagedCodingCatalogResponse, fulfillPagedCodingCatalog, fulfillPagedRegistry };
