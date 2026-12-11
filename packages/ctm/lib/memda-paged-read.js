'use strict';

// Server-side loader for Memda's paged list routes (/api/models/registry,
// /pricing, /facts). Code that needs every row follows next_page_token to
// the end and returns the COMPLETE list or throws — never a partial list as
// success. The timeout is PER PAGE and is passed through to requestMemdaData.

function pagedReadError(message, extra) {
  return Object.assign(new Error(message), { code: 'MEMDA_PAGED_READ_FAILED' }, extra || {});
}

async function requestMemdaAllPages(requestMemdaData, path, options = {}) {
  const listKey = options.listKey || 'models';
  const pageSize = options.pageSize || 500;
  const timeoutMs = options.timeoutMs || 2500;
  const maxPages = options.maxPages || 400;
  const params = options.params || {};

  const items = [];
  const seenTokens = new Set();
  let token = '';
  let first = null;
  let totalSize = 0;
  let catalogStatus;
  const catalogWarnings = [];
  const warningKeys = new Set();

  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ page_size: String(pageSize) });
    if (token) query.set('page_token', token);
    for (const key of Object.keys(params)) {
      if (params[key] !== undefined && params[key] !== null) query.set(key, String(params[key]));
    }
    const body = await requestMemdaData(`${path}?${query.toString()}`, {}, timeoutMs);
    if (!body || !Array.isArray(body[listKey])) {
      throw pagedReadError(`${path} page ${page + 1} has no "${listKey}" array`);
    }
    if (typeof body.next_page_token !== 'string') {
      throw pagedReadError(`${path} page ${page + 1} has no next_page_token string`);
    }
    if (!first) {
      first = body;
      totalSize = Number.isFinite(Number(body.total_size)) ? Number(body.total_size) : 0;
      catalogStatus = body.catalog_status;
    }
    for (const item of body[listKey]) items.push(item);
    if (Array.isArray(body.catalog_warnings)) {
      for (const warning of body.catalog_warnings) {
        // Each page carries its own copy of a whole-catalog warning: de-duplicate by code|message, as the browser loader does.
        const key = `${warning && warning.code}|${warning && warning.message}`;
        if (!warningKeys.has(key)) { warningKeys.add(key); catalogWarnings.push(warning); }
      }
    }
    if (body.catalog_status && body.catalog_status !== 'ok') catalogStatus = body.catalog_status;
    if (!body.next_page_token) {
      return { items, total_size: totalSize, catalog_status: catalogStatus, catalog_warnings: catalogWarnings, first };
    }
    if (seenTokens.has(body.next_page_token)) {
      throw pagedReadError(`${path} repeated next_page_token on page ${page + 1}`);
    }
    seenTokens.add(body.next_page_token);
    token = body.next_page_token;
  }
  throw pagedReadError(`${path} did not finish within ${maxPages} pages`);
}

module.exports = { requestMemdaAllPages };
