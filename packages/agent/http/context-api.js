'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js): the embeddings-upsert/search family plus
// the prompt-context enrichment routes (entity-knowledge, analyze-prompt).
// These don't honestly fit assistant-api/feedback-api/admin-api — they're
// all "turn raw text into entities/knowledge/embeddings for context
// injection", a genuinely distinct domain from personas/digest,
// external-event intake, or ops/admin — hence a 4th module rather than
// forcing a dishonest 3-way split. Contiguous in the original file.
// `_upsertEmbeddingForEntity`/`_ensureEmbeddingsInit` are threaded as deps
// (private helpers defined in api-memda.js); `require('./embeddings')` etc.
// become `require('../embeddings')` since this module lives in http/.
const { jsonResponse, readBody } = require('./api-utils');

function handleContextApi(req, res, url, deps) {
  const {
    _ensureEmbeddingsInit,
    _upsertEmbeddingForEntity,
    brain,
    ensureBrainInit,
    readBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  if (p === '/api/memda/prompt-embeddings/upsert' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const text = `${body.title || ''}\n${body.content || ''}`;
        const result = await _upsertEmbeddingForEntity(body.promptId, 'prompt', text);
        jsonResponse(res, result, result.status || 200);
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }
  // Generalized embedding-upsert endpoint. Currently used by CTM's
  // session-analysis writer (entityType 'session_analysis') so semantic
  // session search has something to read; prompt-embeddings/upsert above
  // could migrate to this route too but is left alone to avoid churn.
  if (p === '/api/memda/embeddings/upsert' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const entityType = String(body.entityType || '');
        const result = await _upsertEmbeddingForEntity(body.entityId, entityType, body.text);
        jsonResponse(res, result, result.status || 200);
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }
  if (p === '/api/memda/prompt-embeddings/search' && m === 'GET') {
    // _ensureEmbeddingsInit is async now (embeddingsModule.init's DDL routes
    // through brainWrite) — chained via .then() rather than awaited so this handler stays
    // synchronous-returning (`return true` below), same shape every other route in this
    // dispatcher uses for an async body.
    Promise.resolve(_ensureEmbeddingsInit()).then(() => {
      const embeddingsModule = require('../embeddings');
      if (!embeddingsModule.isAvailable()) return jsonResponse(res, { results: [] });
      const query = params.get('q') || '';
      const limit = parseInt(params.get('limit') || '20', 10) || 20;
      return Promise.resolve(embeddingsModule.computeEmbedding(query)).then((embedding) => {
        if (!embedding) {
          jsonResponse(res, { results: [] });
          return;
        }
        const results = embeddingsModule.searchSimilarEntities(embedding, limit, 'prompt') || [];
        jsonResponse(res, { results });
      });
    }).catch((e) => jsonResponse(res, { results: [], error: e.message }, 400));
    return true;
  }
  if (p === '/api/memda/context/entity-knowledge' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        if (!brain || !ensureBrainInit()) return jsonResponse(res, { items: [], error: 'Brain module not available' }, 503);
        const names = Array.isArray(body.names) ? body.names : [];
        const items = await Promise.all(names.slice(0, 10).map(async (name) => {
          const entity = await readBrain('findEntity', [name]);
          const canonical = entity?.canonical_name || null;
          const knowledge = canonical
            ? await readBrain('findKnowledge', [{ subject: canonical, limit: 3, orderBy: 'confidence DESC' }])
            : [];
          return {
            name,
            entity: entity ? {
              id: entity.id,
              canonical_name: entity.canonical_name,
              entity_type: entity.entity_type,
            } : null,
            knowledge: knowledge.map((triple) => ({
              subject: triple.subject,
              predicate: triple.predicate,
              object: triple.object,
              confidence: triple.confidence,
            })),
          };
        }));
        jsonResponse(res, { items });
      } catch (e) {
        jsonResponse(res, { items: [], error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { items: [], error: e.message }, 400));
    return true;
  }
  if (p === '/api/memda/context/analyze-prompt' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const text = body.text || '';
        if (text.length < 10) return jsonResponse(res, { entities: [], knowledge: [], topics: [] });

        let topics = [];
        try {
          const topicMatcher = require('../context/topic-matcher');
          topics = topicMatcher.classifyTopics(text);
        } catch { /* expected: topic-matcher classifyTopics — fails when the topic config is not loaded; the response's topics stays [] while entities/knowledge still resolve */ }

        const candidateNames = new Set();
        const namePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;
        let match;
        while ((match = namePattern.exec(text)) !== null) {
          candidateNames.add(match[1]);
          const words = match[1].split(/\s+/);
          for (let i = 0; i < words.length - 1; i++) {
            candidateNames.add(words[i] + ' ' + words[i + 1]);
          }
        }
        const pathPattern = /(?:\/[\w.-]+)+\.\w+/g;
        while ((match = pathPattern.exec(text)) !== null) candidateNames.add(match[0]);
        const codePattern = /\b([a-z][a-zA-Z0-9]*(?:[A-Z][a-z]+)+|[a-z]+(?:_[a-z]+){1,})\b/g;
        while ((match = codePattern.exec(text)) !== null) {
          if (match[1].length > 4) candidateNames.add(match[1]);
        }

        const entities = [];
        try {
          const entityNorm = require('../extraction/entity-normalizer');
          for (const name of [...candidateNames].slice(0, 15)) {
            const type = entityNorm.detectEntityType(name);
            const signals = entityNorm.scoreEntitySignals(name, text);
            entities.push({
              name,
              type: (signals && signals.entity_type) || type || 'concept',
              confidence: (signals && signals.confidence) || 0.5,
            });
          }
        } catch {
          for (const name of [...candidateNames].slice(0, 15)) {
            let type = 'concept';
            if (name.startsWith('/') || /\.\w+$/.test(name)) type = 'file';
            else if (/[a-z][A-Z]/.test(name) || name.includes('_')) type = 'code';
            entities.push({ name, type, confidence: 0.5 });
          }
        }

        const knowledge = [];
        if (brain && ensureBrainInit()) {
          for (const ent of entities.slice(0, 5)) {
            const brainEntity = await readBrain('findEntity', [ent.name]);
            if (!brainEntity) continue;
            ent.brainId = brainEntity.id;
            ent.type = brainEntity.entity_type || ent.type;
            const triples = await readBrain('findKnowledge', [{ subject: brainEntity.canonical_name, limit: 3, orderBy: 'confidence DESC' }]);
            for (const triple of triples) {
              knowledge.push({
                subject: triple.subject,
                predicate: triple.predicate,
                object: triple.object,
                confidence: triple.confidence,
              });
            }
          }
        }

        jsonResponse(res, { entities: entities.slice(0, 10), knowledge: knowledge.slice(0, 10), topics });
      } catch (e) {
        jsonResponse(res, { entities: [], knowledge: [], topics: [], error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { entities: [], knowledge: [], topics: [], error: e.message }, 400));
    return true;
  }

  return false;
}

module.exports = { handleContextApi };
