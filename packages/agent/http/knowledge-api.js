'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the knowledge-graph route family:
// knowledge/timeline, entities list + entity graph, knowledge/memories/
// people list views, the memory surface, dedup
// scan + purge, brief, stats, and the knowledge/:id status PUT. Deps (including
// the list-view helpers getKnowledgeList/getMemoriesList/getPeopleList/
// getBrief/getStats, which stay defined in api-memda.js because
// respondWithApiRead's readonly-DB routing wraps them) threaded as parameters,
// same pattern as the other http/*-api.js modules — no circular require back onto api-memda.js.
//
// Deleted the legacy `/timeline`, `/questions` and
// `/questions/:id/answer` routes, which read the same tables through the wrong
// keys (ORDER BY the TEXT `timestamp`, question status buckets) and are replaced
// by `/memory/timeline` and `/memory/conflicts`.
const { jsonResponse, readBody } = require('./api-utils');
// The owner-judgment route is loopback-only AND proof-bearing — the same door as
// /api/memda/internal/brain-op (api-memda.js). Both guards are required: the account token alone
// travels with CTM's generic proxy, so only the HMAC proof (packages/shared/internal-caller-proof.js) tells a
// real on-box caller from a proxied one. The deps seam lets a test run the handler without a socket.
const { isLoopbackRequest: defaultIsLoopbackRequest } = require('@memda/shared/request-provenance');
const { hasInternalCallerProof: defaultHasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
const { strFlag } = require('../lib/env-flags');

/** A caller mistake in an owner-judgment body: 400, never a 500. */
function invalidOwnerJudgment(message, code = 'invalid_owner_judgment') {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The MODEL rows for one receipt — the only source of the shared columns an owner row copies. The
 * daemon reads these itself (never the request), so a caller can neither invent an injection nor pick
 * which model labels its row is joined to. An unreadable/absent table reads as "no model rows".
 */
function readModelJudgmentRows(brain, receiptId) {
  if (typeof receiptId !== 'string' || receiptId === '') return [];
  let rows = [];
  try {
    rows = brain.getDb().prepare(`
      SELECT note_id, arm, rank, score, job_kind, session_id, prompt_id, injected_at_ms
        FROM memory_judgments
       WHERE judge = 'model' AND receipt_id = ?
       ORDER BY note_id
    `).all(receiptId);
  } catch {
    // expected: a brain without memory_judgments has never judged this receipt — reported as unknown
    return [];
  }
  return Array.isArray(rows) ? rows : [];
}

/**
 * Build the judge='owner' rows for ONE injection: a per-injection row (`note_id ''`, the `needed`
 * label) plus one row per labelled note. Every shared column (arm/rank/score/job_kind/session_id/
 * prompt_id/injected_at_ms) is copied from the daemon's own MODEL rows — the request carries labels
 * only — so the two raters are joined on the same injection and `judge='model'` can never be written
 * from here (the closed label sets are the judge's own constants, via memory/memory-judge.js).
 *
 * Throws an `invalid_owner_judgment` (or `unknown_receipt`) error on any caller mistake.
 */
function ownerJudgmentRows({ modelRows, body, rubricVersion, judgedAt }) {
  const labels = require('../memory/memory-judge');
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (payload.judge !== undefined && payload.judge !== 'owner') {
    throw invalidOwnerJudgment(`judge must not be set by the caller (got ${JSON.stringify(payload.judge)})`);
  }
  const receiptId = payload.receipt_id;
  if (typeof receiptId !== 'string' || receiptId === '') throw invalidOwnerJudgment('receipt_id is required');
  const notes = Array.isArray(payload.notes) ? payload.notes : null;
  if (!notes || notes.length === 0) throw invalidOwnerJudgment('notes must be a non-empty array');
  if (!labels.NEEDED_LABELS.includes(payload.needed)) {
    throw invalidOwnerJudgment(`needed must be one of ${labels.NEEDED_LABELS.join('/')}`);
  }
  if (!Array.isArray(modelRows) || modelRows.length === 0) {
    throw invalidOwnerJudgment(`unknown receipt: ${receiptId} has no model rows`, 'unknown_receipt');
  }
  const modelByNoteId = new Map(modelRows.filter((row) => row.note_id !== '').map((row) => [String(row.note_id), row]));
  for (const note of notes) {
    if (!note || typeof note !== 'object') throw invalidOwnerJudgment('each note must be an object');
    if (note.judge !== undefined && note.judge !== 'owner') {
      throw invalidOwnerJudgment(`a note may not set judge (got ${JSON.stringify(note.judge)})`);
    }
    if (typeof note.note_id !== 'string' || note.note_id === '') throw invalidOwnerJudgment('each note needs a note_id');
    if (!labels.RELEVANCE_LABELS.includes(note.relevance)) {
      throw invalidOwnerJudgment(`note ${note.note_id}: relevance must be one of ${labels.RELEVANCE_LABELS.join('/')}`);
    }
    if (!labels.USAGE_LABELS.includes(note.usage)) {
      throw invalidOwnerJudgment(`note ${note.note_id}: usage must be one of ${labels.USAGE_LABELS.join('/')}`);
    }
    if (!modelByNoteId.has(note.note_id)) {
      throw invalidOwnerJudgment(`note ${note.note_id}: not a shown note for receipt ${receiptId}`, 'unknown_receipt');
    }
  }
  const cameFrom = modelRows.find((row) => row.note_id === '') || modelRows[0];
  const shared = {
    receipt_id: receiptId,
    judge: 'owner',
    arm: cameFrom.arm === 'shadow' ? 'shadow' : 'inject',
    job_kind: cameFrom.job_kind === null || cameFrom.job_kind === undefined || cameFrom.job_kind === ''
      ? null : String(cameFrom.job_kind),
    judge_model: null,
    rubric_version: rubricVersion,
    session_id: typeof cameFrom.session_id === 'string' ? cameFrom.session_id : '',
    prompt_id: typeof cameFrom.prompt_id === 'string' ? cameFrom.prompt_id : '',
    injected_at_ms: Number(cameFrom.injected_at_ms) || 0,
    judged_at: judgedAt,
  };
  const rows = [{
    ...shared, note_id: '', relevance: null, usage: null, needed: payload.needed,
    owner_correction: null, rank: null, score: null,
  }];
  for (const note of notes) {
    const model = modelByNoteId.get(note.note_id);
    rows.push({
      ...shared, note_id: note.note_id, relevance: note.relevance, usage: note.usage,
      needed: null, owner_correction: null,
      rank: model.rank === undefined ? null : model.rank,
      score: model.score === undefined ? null : model.score,
    });
  }
  return rows;
}

function handleKnowledgeApi(req, res, url, deps) {
  const {
    brain,
    getBrief,
    getKnowledgeList,
    getMemoriesList,
    getPeopleList,
    getStats,
    readBrain,
    respondWithApiRead,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/knowledge/timeline
  if (p === '/api/memda/knowledge/timeline' && m === 'GET') {
    const subject = params.get('subject');
    if (!subject) return jsonResponse(res, { error: 'subject parameter required' }, 400), true;
    return respondWithApiRead(res, Promise.resolve(readBrain('getKnowledgeTimeline', [subject, {
      since: params.get('since') || undefined,
      until: params.get('until') || undefined,
    }])).then(data => ({ data })));
  }

  // GET /api/memda/entities
  if (p === '/api/memda/entities' && m === 'GET') {
    const entity_type = params.get('type') || undefined;
    const limit = parseInt(params.get('limit') || '100');
    return respondWithApiRead(res, Promise.resolve(readBrain('listEntities', [{ entity_type, limit }])).then(data => ({ data })));
  }

  // GET /api/memda/entities/:id/graph
  const entityGraphMatch = p.match(/^\/api\/memda\/entities\/([^/]+)\/graph$/);
  if (entityGraphMatch && m === 'GET') {
    const depth = parseInt(params.get('depth') || '2');
    return respondWithApiRead(res, Promise.resolve(readBrain('getEntityGraph', [entityGraphMatch[1], Math.min(depth, 5)])).then(data => ({ data })));
  }

  // GET /api/memda/knowledge
  if (p === '/api/memda/knowledge' && m === 'GET') {
    return respondWithApiRead(res, getKnowledgeList(params));
  }

  // GET /api/memda/memories
  if (p === '/api/memda/memories' && m === 'GET') {
    return respondWithApiRead(res, getMemoriesList(params));
  }

  // GET /api/memda/people
  if (p === '/api/memda/people' && m === 'GET') {
    return respondWithApiRead(res, getPeopleList());
  }

  // The Memory surface — one view, four tabs, two
  // routes. The timeline orders by `memories.occurred_at_ms` (the migration-89
  // INTEGER), never by the TEXT `timestamp`; rows more than a day in the future
  // are `upcoming`, not the newest memory. GET has no write and no page cap of
  // its own: brain/memory-surface-store.js clamps limit to 200 (default 100) and
  // `upcoming` to 20.
  if (p === '/api/memda/memory/timeline' && m === 'GET') {
    const beforeRaw = params.get('before_ms');
    const limitRaw = params.get('limit');
    return respondWithApiRead(res, readBrain('getMemoryTimeline', [{
      before_ms: beforeRaw === null || beforeRaw === '' ? undefined : Number(beforeRaw),
      limit: limitRaw === null || limitRaw === '' ? undefined : Number(limitRaw),
      source: params.get('source') || undefined,
    }]), data => data);
  }

  // GET /api/memda/memory/conflicts — pending contradiction questions, newest
  // first, each with the old/new knowledge rows side by side.
  if (p === '/api/memda/memory/conflicts' && m === 'GET') {
    const limitRaw = params.get('limit');
    const offsetRaw = params.get('offset');
    return respondWithApiRead(res, readBrain('listMemoryConflicts', [{
      limit: limitRaw === null || limitRaw === '' ? undefined : Number(limitRaw),
      offset: offsetRaw === null || offsetRaw === '' ? undefined : Number(offsetRaw),
    }]), data => data);
  }

  // POST /api/memda/memory/conflicts — the bulk verdict. One transaction per
  // page inside the owner (never one unbounded transaction for `all:true`), so
  // the request is a single owner round-trip whatever the backlog size.
  if (p === '/api/memda/memory/conflicts' && m === 'POST') {
    if (!brain) return jsonResponse(res, { error: 'Brain module not available for writes' }, 503), true;
    readBody(req).then(async body => {
      try {
        const result = await writeBrain('resolveMemoryConflicts', [{
          ids: Array.isArray(body.ids) ? body.ids : undefined,
          all: body.all === true,
          resolution: body.resolution,
        }]);
        jsonResponse(res, {
          resolved: Number(result && result.resolved) || 0,
          skipped: Number(result && result.skipped) || 0,
        });
      } catch (e) {
        // The store is the one validator: its `invalid_memory_conflict*` codes
        // are a caller mistake (400); anything else is the daemon's problem.
        const invalid = String(e && e.code || '').startsWith('invalid_memory_conflict');
        jsonResponse(res, { error: e.message }, invalid ? 400 : 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/memory/judgments/owner: the interactive owner CLI
  // (bin/memory-judge-review.js) posts ONE judged injection's owner labels here instead of opening the
  // brain itself. It is loopback-only AND proof-bearing (the /api/memda/internal/brain-op door), so a
  // bearer token that arrived through CTM's proxy cannot reach it. The daemon copies the shared columns
  // from the MODEL rows and writes `judge='owner'` rows through the owner's one write seam
  // (writeBrain → recordMemoryJudgments); a caller can never write judge='model'.
  if (p === '/api/memda/memory/judgments/owner' && m === 'POST') {
    if (!brain) return jsonResponse(res, { error: 'Brain module not available for writes' }, 503), true;
    const loopback = typeof deps.isLoopbackRequest === 'function' ? deps.isLoopbackRequest : defaultIsLoopbackRequest;
    const checkProof = typeof deps.hasInternalCallerProof === 'function' ? deps.hasInternalCallerProof : defaultHasInternalCallerProof;
    const token = typeof deps.apiToken === 'string' ? deps.apiToken : strFlag('MEMDA_API_TOKEN', '');
    if (!loopback(req) || !checkProof(req, token)) {
      return jsonResponse(res, { error: 'internal_caller_proof_required' }, 403), true;
    }
    readBody(req).then(async (body) => {
      let rows;
      try {
        rows = ownerJudgmentRows({
          modelRows: readModelJudgmentRows(brain, body && body.receipt_id),
          body,
          rubricVersion: require('../memory/memory-judge').RUBRIC_VERSION,
          judgedAt: new Date().toISOString(),
        });
      } catch (e) {
        // A caller mistake is 400; anything else is the daemon's problem (500).
        const callerMistake = e && (e.code === 'invalid_owner_judgment' || e.code === 'unknown_receipt');
        return jsonResponse(res, { error: e.message }, callerMistake ? 400 : 500);
      }
      try {
        const result = await writeBrain('recordMemoryJudgments', [{ rows }]);
        return jsonResponse(res, { written: Number(result && result.written) || rows.length });
      } catch (e) {
        return jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/dedup (dry run)
  if (p === '/api/memda/dedup' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const { findDuplicates } = require('../utils/dedup');
        const result = await findDuplicates({
          threshold: body.threshold || 0.85,
          source: body.source,
          domain: body.domain,
          dryRun: true,
          limit: body.limit || 1000,
        });
        jsonResponse(res, { data: result });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // POST /api/memda/dedup/purge
  if (p === '/api/memda/dedup/purge' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const { findDuplicates, purgeDuplicates } = require('../utils/dedup');
        const result = await findDuplicates({
          threshold: body.threshold || 0.85,
          source: body.source,
          domain: body.domain,
          dryRun: false,
          limit: body.limit || 1000,
        });
        const purgeResult = await purgeDuplicates(result.groups);
        jsonResponse(res, { data: { ...result.stats, ...purgeResult } });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // GET /api/memda/brief
  if (p === '/api/memda/brief' && m === 'GET') {
    return respondWithApiRead(res, getBrief(params));
  }

  // GET /api/memda/stats
  if (p === '/api/memda/stats' && m === 'GET') {
    return respondWithApiRead(res, getStats());
  }

  // PUT /api/memda/knowledge/:id
  const knowledgeMatch = p.match(/^\/api\/memda\/knowledge\/([^/]+)$/);
  if (knowledgeMatch && m === 'PUT') {
    if (!brain) return jsonResponse(res, { error: 'Brain module not available for writes' }, 503), true;
    readBody(req).then(async body => {
      try {
        if (body.action === 'confirm' || body.confirm === true) {
          await writeBrain('confirmKnowledge', [knowledgeMatch[1]]);
        } else {
          await writeBrain('updateKnowledgeStatus', [knowledgeMatch[1], body.status]);
        }
        jsonResponse(res, { data: { ok: true } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  return false;
}

module.exports = { handleKnowledgeApi, ownerJudgmentRows, readModelJudgmentRows };
