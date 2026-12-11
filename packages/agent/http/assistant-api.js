'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js): persona management (the question-digest
// inspection route and briefing-items CRUD that also lived here are deleted).
// These are "assistant surface" routes, grouped into one domain
// module. Non-adjacent in the original file (skills-management and
// briefing-items headings sat between them); this single dispatch call
// (inserted at the former /api/memda/personas position) replaces all
// formerly separate ranges.
const { jsonResponse, readBody } = require('./api-utils');

function handleAssistantApi(req, res, url, deps) {
  const {
    apiReadErrorBody,
    apiReadErrorStatus,
    brain,
    ensureBrainInit,
    ownerClient,
    parseLimit,
    projectedListResponse,
    readBrain,
    respondWithApiRead,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // --- Persona Management ---

  // GET /api/memda/personas
  if (p === '/api/memda/personas' && m === 'GET') {
    if (!brain) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    try {
      return respondWithApiRead(res, Promise.resolve(readBrain('listPersonas')).then(data => ({ data })));
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // POST /api/memda/personas
  if (p === '/api/memda/personas' && m === 'POST') {
    if (!brain || !ensureBrainInit()) return jsonResponse(res, { error: 'Brain module not available' }, 503), true;
    readBody(req).then(async body => {
      try {
        if (!body.person_id) {
          jsonResponse(res, { error: 'person_id is required' }, 400);
          return;
        }
        const result = await ownerClient().upsertPersonaForPerson(body);
        jsonResponse(res, { data: result }, result.created ? 201 : 200);
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }
  // GET /api/memda/questions/digest is DELETED with loops/question-digest.js —
  // its scheduler job was already removed and nothing else read the route. It now
  // falls through to 404.
  // GET /api/memda/briefing-items and
  // PUT /api/memda/briefing-items/:id are DELETED. The Inbox (inbox_items,
  // http/inbox-api.js) supersedes briefing items, and migration 97 dropped the
  // table these two routes read and wrote. Both paths now fall through to 404.

  return false;
}

module.exports = { handleAssistantApi };
