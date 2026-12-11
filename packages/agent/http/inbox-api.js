'use strict';

// Inbox API: the three routes the redesigned Inbox view
// reads and writes. Verbatim-shaped after http/feedback-api.js — a
// `handleXxxApi(req, res, url, deps)` that returns `false` when the path is not
// its own, so api-memda.js can dispatch to it with one line.
//
// Every read goes through readBrain (the read pool) and every write through
// writeBrain (the owner worker, gated by BRAIN_CALL_WHITELIST), exactly like the
// rest of the redesigned surfaces.
const { jsonResponse, readBody } = require('./api-utils');

const STATES = new Set(['unread', 'read', 'done', 'dismissed']);
const KINDS = new Set(['job_result', 'job_paused', 'slack_message', 'approval', 'connection']);
// "<created_at_ms>:<id>" — see brain/inbox-store.js. Validated here as well as in
// the store so a malformed cursor is a 400 from the route, whatever the read
// pool does with the error object.
const CURSOR_PATTERN = /^\d+:.+$/;

function badRequest(res, error) {
  jsonResponse(res, { error }, 400);
  return true;
}

function parseStateParam(params) {
  const raw = params.get('state');
  // `states: null` = no filter sent, so the store's own default applies. Always an
  // object: an earlier shape returned bare null here and the caller's `.error`
  // read threw on every GET that omitted `state`.
  if (raw == null || raw === '') return { states: null };
  const states = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (states.length === 0) return { error: 'invalid state' };
  for (const state of states) {
    if (!STATES.has(state)) return { error: `invalid state: ${state}` };
  }
  return { states };
}

function parseKindParam(params) {
  const raw = params.get('kind');
  if (raw == null || raw === '') return { kind: null };
  if (!KINDS.has(raw)) return { error: `invalid kind: ${raw}` };
  return { kind: raw };
}

function handleInboxApi(req, res, url, deps) {
  const { readBrain, writeBrain } = deps || {};
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/inbox?state=unread,read&kind=&limit=50&before=
  if (p === '/api/memda/inbox' && m === 'GET') {
    const parsedState = parseStateParam(url.searchParams);
    if (parsedState.error) return badRequest(res, parsedState.error);
    const parsedKind = parseKindParam(url.searchParams);
    if (parsedKind.error) return badRequest(res, parsedKind.error);
    const opts = { kind: parsedKind.kind };
    // Only forward a param that was actually sent — the store's own defaults
    // (limit 50) must not be overridden by a null that Number() reads as 0.
    if (parsedState.states) opts.state = parsedState.states;
    const limit = url.searchParams.get('limit');
    if (limit != null && limit !== '') opts.limit = Number(limit);
    const before = url.searchParams.get('before');
    if (before != null && before !== '') {
      // The cursor is opaque text ("<created_at_ms>:<id>"); the client passes
      // next_before back verbatim, so it must never be coerced to a number here.
      if (!CURSOR_PATTERN.test(before)) return badRequest(res, 'invalid_cursor');
      opts.before = before;
    }
    // Promise.resolve, like every other read route: readBrain returns a promise
    // through the read pool and a plain value under the in-process test seam.
    Promise.resolve(readBrain('listInboxItems', [opts]))
      .then((result) => jsonResponse(res, result))
      .catch((error) => jsonResponse(
        res,
        { error: error && error.code === 'invalid_inbox_cursor' ? 'invalid_cursor' : error.message },
        error && error.code === 'invalid_inbox_cursor' ? 400 : 500
      ));
    return true;
  }

  // GET /api/memda/inbox/summary
  if (p === '/api/memda/inbox/summary' && m === 'GET') {
    Promise.resolve(readBrain('inboxSummary'))
      .then((summary) => jsonResponse(res, summary))
      .catch((error) => jsonResponse(res, { error: error.message }, 500));
    return true;
  }

  // PATCH /api/memda/inbox/:id — body {state}
  const patch = p.match(/^\/api\/memda\/inbox\/([\w-]+)$/);
  if (patch && m === 'PATCH') {
    const id = patch[1];
    return readBody(req).then((body) => {
      const state = body && typeof body.state === 'string' ? body.state : '';
      if (!STATES.has(state)) return badRequest(res, `invalid state: ${state}`);
      return Promise.resolve(writeBrain('setInboxState', [id, state])).then((item) => {
        if (!item) return jsonResponse(res, { error: 'not_found' }, 404);
        return jsonResponse(res, item);
      }).catch((error) => jsonResponse(res, { error: error.message }, 500));
    }).catch((error) => jsonResponse(res, { error: error.message }, 400));
  }

  return false;
}

module.exports = { handleInboxApi };
