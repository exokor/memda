// @a4-section server/api-prompts/part-02 -- moved verbatim from ../../api-prompts.js (V lines 1079-2072) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let DESKTOP_CACHE_ONLY_MESSAGE, IMAGE_SERVE_DRAFT_FALLBACK, MOBILE_ATTACHMENT_MAX_BYTES, _embedPrompt,
  _getPublishedPermissionRules, _logImageTiming, _readRequestControl, _recordImageMetric, _terminalDraftStatus,
  _tpOldestPendingMs, buildDraftDeliveryCompletionRequest, cancelDraftRequestForApi, claudeDesktopSessions, db,
  desktopFork, draftRequestIdentity, fs, fsp, jsonResponse, os, path, promptRouteError, readBody, readRawBody,
  reportRouteError, resolveDraftImageFallbackPath, runTerminalDraft, safeStoredAttachmentFilename,
  sanitizeAttachmentFilename, sanitizeAttachmentMimeType, saveImageViaOwner, tagRouteValidationError;
srv.$mirrors({
  DESKTOP_CACHE_ONLY_MESSAGE: (v) => { DESKTOP_CACHE_ONLY_MESSAGE = v; },
  IMAGE_SERVE_DRAFT_FALLBACK: (v) => { IMAGE_SERVE_DRAFT_FALLBACK = v; },
  MOBILE_ATTACHMENT_MAX_BYTES: (v) => { MOBILE_ATTACHMENT_MAX_BYTES = v; },
  _embedPrompt: (v) => { _embedPrompt = v; },
  _getPublishedPermissionRules: (v) => { _getPublishedPermissionRules = v; },
  _logImageTiming: (v) => { _logImageTiming = v; }, _readRequestControl: (v) => { _readRequestControl = v; },
  _recordImageMetric: (v) => { _recordImageMetric = v; },
  _terminalDraftStatus: (v) => { _terminalDraftStatus = v; },
  _tpOldestPendingMs: (v) => { _tpOldestPendingMs = v; },
  buildDraftDeliveryCompletionRequest: (v) => { buildDraftDeliveryCompletionRequest = v; },
  cancelDraftRequestForApi: (v) => { cancelDraftRequestForApi = v; },
  claudeDesktopSessions: (v) => { claudeDesktopSessions = v; }, db: (v) => { db = v; },
  desktopFork: (v) => { desktopFork = v; }, draftRequestIdentity: (v) => { draftRequestIdentity = v; },
  fs: (v) => { fs = v; }, fsp: (v) => { fsp = v; }, jsonResponse: (v) => { jsonResponse = v; },
  os: (v) => { os = v; }, path: (v) => { path = v; }, promptRouteError: (v) => { promptRouteError = v; },
  readBody: (v) => { readBody = v; }, readRawBody: (v) => { readRawBody = v; },
  reportRouteError: (v) => { reportRouteError = v; },
  resolveDraftImageFallbackPath: (v) => { resolveDraftImageFallbackPath = v; },
  runTerminalDraft: (v) => { runTerminalDraft = v; },
  safeStoredAttachmentFilename: (v) => { safeStoredAttachmentFilename = v; },
  sanitizeAttachmentFilename: (v) => { sanitizeAttachmentFilename = v; },
  sanitizeAttachmentMimeType: (v) => { sanitizeAttachmentMimeType = v; },
  saveImageViaOwner: (v) => { saveImageViaOwner = v; },
  tagRouteValidationError: (v) => { tagRouteValidationError = v; },
});
// @a4-prelude-end

async function handleConvertDesktopSession(req, res, deps = {}) {
  const desktop = deps.desktop || claudeDesktopSessions;
  const fork = deps.fork || desktopFork;

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return promptRouteError(res, error, { status: 400, payload: { error: 'invalid_body' } });
  }

  const desktopUuid = String((body && body.desktopUuid) || '').trim();
  const cwd = String((body && body.cwd) || '').trim();
  if (!desktopUuid || !cwd) {
    return jsonResponse(res, 400, { error: 'desktopUuid and cwd are required' });
  }

  const session = desktop.getSession(desktopUuid);
  if (!session) {
    return jsonResponse(res, 404, { error: 'Claude Desktop conversation not found' });
  }

  let messages;
  try {
    messages = await desktop.getMessages(desktopUuid) || [];
  } catch (error) {
    const unavailable = error?.code === 'PROVIDER_UNAVAILABLE' || error?.code === 'PROVIDER_TIMEOUT';
    return promptRouteError(res, error, {
      status: unavailable ? 503 : 500,
      payload: { error: unavailable ? 'provider_index_unavailable' : 'desktop_messages_failed' },
    });
  }
  if (messages.length === 0) {
    return jsonResponse(res, 409, { error: 'cache_only', message: DESKTOP_CACHE_ONLY_MESSAGE });
  }

  try {
    const result = await fork.convertDesktopConversation({ session: { ...session, messages }, cwd });
    return jsonResponse(res, 200, { ok: true, ...result });
  } catch (e) {
    if (/no .*message/i.test(e && e.message || '')) {
      return jsonResponse(res, 409, { error: 'cache_only', message: DESKTOP_CACHE_ONLY_MESSAGE });
    }
    return promptRouteError(res, e, { payload: { error: 'convert_failed' } });
  }
}

async function handleCreatePrompt(req, res) {
  try {
    const data = await readBody(req);
    const id = await db.createPrompt(data);
    // Fire-and-forget embedding
    _embedPrompt(id, data.title || '', data.content || '');
    jsonResponse(res, 201, { id, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetPrompt(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  const { prompt } = await _readRequestControl('promptBundle', { id });
  if (!prompt) return jsonResponse(res, 404, { error: 'Not found' });
  jsonResponse(res, 200, prompt);
}

async function handleUpdatePrompt(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/').pop());
    const data = await readBody(req);
    await db.updatePrompt(id, data);
    // Re-embed if content changed
    if (data.content !== undefined || data.title !== undefined) {
      const { prompt } = await _readRequestControl('prompt', { id });
      if (prompt) _embedPrompt(id, prompt.title, prompt.content);
    }
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeletePrompt(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deletePrompt(id);
  jsonResponse(res, 200, { ok: true });
}

async function handleGetVersions(req, res, url) {
  const id = parseInt(url.pathname.split('/')[3]);
  const { rows } = await _readRequestControl('promptVersions', { id });
  jsonResponse(res, 200, rows);
}

async function handleRestoreVersion(req, res, url) {
  try {
    const promptId = parseInt(url.pathname.split('/')[3]);
    const data = await readBody(req);
    await db.restorePromptVersion(promptId, data.version_id);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetUsage(req, res, url) {
  const id = parseInt(url.pathname.split('/')[3]);
  const { usage } = await _readRequestControl('promptUsage', { id });
  jsonResponse(res, 200, usage);
}

async function handleTrackUsage(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/')[3]);
    const body = await readBody(req);
    await db.trackPromptUsage({
      prompt_id: id,
      session_id: body.session_id || '',
      result: body.result || '',
      effectiveness_score: body.effectiveness_score || null,
    });
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetUsageSessions(req, res, url) {
  const id = parseInt(url.pathname.split('/')[3]);
  const { rows } = await _readRequestControl('promptUsageSessions', { id });
  jsonResponse(res, 200, rows);
}

async function handleSessionPrompts(req, res, url) {
  const sessionId = url.searchParams.get('session_id');
  if (!sessionId) {
    jsonResponse(res, 400, { error: 'Missing session_id' });
    return;
  }
  const { rows } = await _readRequestControl('sessionPrompts', { sessionId });
  jsonResponse(res, 200, rows);
}

async function handleResourceLinks(req, res, url) {
  try {
    const type = url.searchParams.get('type') || '';
    const id = url.searchParams.get('id') || '';
    const limit = parseInt(url.searchParams.get('limit') || '30', 10);
    const result = await _readRequestControl('resourceContext', { type, id, limit });
    if (result.error) {
      const error = new Error(result.error.message);
      error.code = result.error.code;
      throw error;
    }
    const data = result.data;
    jsonResponse(res, 200, data);
  } catch (e) {
    if (e.code === 'CTM_REQUEST_CONTROL_UNAVAILABLE') throw e;
    if (e.code === 'ENOENT') return jsonResponse(res, 404, { error: e.message });
    if (e.code === 'EINVAL') {
      return promptRouteError(res, tagRouteValidationError(e, { status: 400 }), { status: 400 });
    }
    promptRouteError(res, e, { payload: { error: 'Failed to build resource map' } });
  }
}

async function handleResourceViews(req, res, url) {
  try {
    const limit = parseInt(url.searchParams.get('limit') || '20', 10);
    const result = await _readRequestControl('resourceViews', { limit });
    if (result.error) {
      const error = new Error(result.error.message);
      error.code = result.error.code;
      throw error;
    }
    jsonResponse(res, 200, result.data);
  } catch (e) {
    if (e.code === 'CTM_REQUEST_CONTROL_UNAVAILABLE') throw e;
    promptRouteError(res, e, { payload: { error: 'Failed to build resource views' } });
  }
}

// --- Folders ---
async function handleListFolders(req, res) {
  const { rows } = await _readRequestControl('folders');
  jsonResponse(res, 200, rows);
}

async function handleCreateFolder(req, res) {
  try {
    const data = await readBody(req);
    const id = await db.createFolder(data);
    jsonResponse(res, 201, { id, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleUpdateFolder(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/').pop());
    const data = await readBody(req);
    await db.updateFolder(id, data);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteFolder(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deleteFolder(id);
  jsonResponse(res, 200, { ok: true });
}

async function handleReorderPrompts(req, res) {
  try {
    const { ids } = await readBody(req);
    await db.reorderPrompts(ids);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDuplicatePrompt(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/')[3]);
    const newId = await db.duplicatePrompt(id);
    jsonResponse(res, 201, { id: newId, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleListChildren(req, res, url) {
  const id = parseInt(url.pathname.split('/')[3]);
  const { rows } = await _readRequestControl('promptChildren', { id });
  jsonResponse(res, 200, rows);
}

async function handleSetParent(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/')[3]);
    const { parent_id } = await readBody(req);
    await db.setPromptParent(id, parent_id);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleCreateGroup(req, res) {
  try {
    const { ids } = await readBody(req);
    if (!ids || ids.length < 2) return jsonResponse(res, 400, { error: 'Need at least 2 prompt ids' });

    // Fetch prompts to build AI context
    const { rows: prompts } = await _readRequestControl('promptsByIds', { ids });
    if (prompts.length < 2) return jsonResponse(res, 400, { error: 'Prompts not found' });

    // Generate AI summary for the group
    let title, content, contentHtml;
    try {
      const promptDescriptions = prompts.map(p => {
        const snippet = (p.content || '').slice(0, 500).trim();
        return `Title: ${p.title || 'Untitled'}\nContent: ${snippet || '(empty)'}`;
      }).join('\n\n---\n\n');

      const aiResponse = await callClaude([{
        role: 'user',
        content: `You are summarizing a group of prompts that a user wants to organize together. Generate a concise group title and a brief summary describing what these prompts have in common or what they collectively do.

Here are the prompts being grouped:

${promptDescriptions}

Respond in this exact JSON format (no markdown, no code fences):
{"title": "short group title (max 60 chars)", "summary": "1-2 sentence summary of what these prompts do together"}`
      }], 256, { task: 'prompt-group' });

      const aiText = aiResponse.content?.[0]?.text || '';
      const parsed = JSON.parse(aiText);
      title = parsed.title;
      content = parsed.summary;
      const safeSummary = (parsed.summary || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      contentHtml = `<p>${safeSummary}</p>`;
    } catch (aiErr) {
      // AI failed — fall through to DB fallback (concatenated titles)
      console.error('[create-group] AI summary failed, using fallback:', aiErr.message);
    }

    const groupId = await db.createGroupFromPrompts(ids, { title, content, contentHtml });
    jsonResponse(res, 201, { id: groupId, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleReorderFolders(req, res) {
  try {
    const { ids } = await readBody(req);
    await db.reorderFolders(ids);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

// --- AI Search ---
// Background AI helper for the prompts/permissions features (AI search, rule
// interpretation, history scan, group summaries). Delegates to the provider-aware
// background-LLM layer (Codex CLI / Claude CLI / Anthropic / DeepSeek / Ollama /
// whatever the user starred on the AI Providers page) instead of a hardcoded
// Anthropic fetch — which 404'd for anyone without ANTHROPIC_* env configured.
// Keeps the Anthropic response shape ({ content: [{ text }] }) callers expect.
async function callClaude(messages, maxTokens = 1024, opts = {}) {
  const { callBackgroundLlm } = require('./lib/background-llm');
  const prompt = (Array.isArray(messages) ? messages : [])
    .map((m) => (typeof m?.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n\n');
  const result = await callBackgroundLlm(prompt, { maxTokens, task: opts.task || 'background' });
  return { content: [{ text: result.text || '' }] };
}

async function handleAiSearch(req, res) {
  try {
    const { query } = await readBody(req);
    if (!query || !query.trim()) return jsonResponse(res, 400, { error: 'Query required' });

    // Get all prompts with summaries
    const { rows: allPrompts } = await _readRequestControl('promptCatalog');
    if (!allPrompts.length) return jsonResponse(res, 200, { results: [] });

    // Build prompt catalog for Claude
    const catalog = allPrompts.map(p => {
      const snippet = (p.content || '').slice(0, 300).replace(/\n+/g, ' ').trim();
      const tags = p.tags || '[]';
      return `[ID:${p.id}] "${p.title}" (${p.context_type}) tags:${tags}\n  ${snippet}`;
    }).join('\n\n');

    const response = await callClaude([{
      role: 'user',
      content: `You are a search engine for a prompt library. Given the user's search query, find the most relevant prompts from the catalog below and return them ranked by relevance.

Search query: "${query.trim()}"

Prompt catalog:
${catalog}

Return a JSON array of objects with these fields:
- id: the prompt ID number
- relevance: a score from 0-100
- reason: a brief explanation (1 sentence) of why this prompt matches

Only include prompts with relevance >= 30. Return at most 10 results, sorted by relevance descending.
Return ONLY the JSON array, no other text.`
    }], 1024, { task: 'prompt-search' });

    const text = response.content?.[0]?.text || '[]';
    // Extract JSON from response (handle markdown code blocks)
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    const results = jsonMatch ? JSON.parse(jsonMatch[0]) : [];

    // Enrich results with prompt data
    const enriched = results.map(r => {
      const prompt = allPrompts.find(p => p.id === r.id);
      if (!prompt) return null;
      return {
        id: r.id,
        title: prompt.title,
        context_type: prompt.context_type,
        tags: prompt.tags,
        updated_at: prompt.updated_at,
        pinned: prompt.pinned,
        starred: prompt.starred,
        relevance: r.relevance,
        reason: r.reason,
      };
    }).filter(Boolean);

    jsonResponse(res, 200, { results: enriched });
  } catch (e) {
    promptRouteError(res, e, { payload: { error: 'AI search failed' } });
  }
}

// --- Images ---
async function handleUploadImage(req, res, url) {
  const requestStartedAt = performance.now();
  // The request's own span starts here, so the stall overlap below covers the body read too.
  const startedAtMs = Date.now();
  const tpOldestMs = _tpOldestPendingMs();
  try {
    const promptId = parseInt(url.searchParams.get('prompt_id') || '0');
    const filename = url.searchParams.get('filename') || 'image.png';
    const mimeType = req.headers['content-type'] || 'image/png';
    // defer_row=1 is a legacy-compatible response hint. The media-store path always
    // makes the blob and journal durable before responding; this flag only controls
    // whether a caller waits for the asynchronous row projection and a concrete id.
    const deferRow = url.searchParams.get('defer_row') === '1';
    const requestId = String(
      req.headers['x-ctm-upload-request-id'] || url.searchParams.get('request_id') || '',
    ).trim();
    const _tRead0 = performance.now();
    const buffer = await readRawBody(req);
    const bodyMs = performance.now() - _tRead0;
    const result = await saveImageViaOwner(promptId, buffer, filename, mimeType, deferRow, { requestId });
    const safe = _logImageTiming('upload', {
      bytes: buffer.length, bodyMs, startedAtMs, tpOldestMs,
      roundTripMs: performance.now() - _tRead0,
      source: url.searchParams.get('source') || '', defer: deferRow,
    }, result);
    jsonResponse(res, 201, safe);
  } catch (e) {
    _recordImageMetric({ source: url.searchParams.get('source') || 'upload', latencyMs: performance.now() - requestStartedAt, ok: false });
    const status = _imageFailureStatus(e);
    _prepareImageFailureResponse(res, status);
    if (status >= 400 && status < 500) tagRouteValidationError(e, { status });
    promptRouteError(res, e, { status, payload: _imageFailurePayload(e) });
  }
}

function _terminalDraftRoute(url) {
  const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/image-drafts(?:\/([^/]+)(?:\/(content|delivery|freeze|submit|retry))?)?$/);
  if (!match) return null;
  try {
    return { sessionId: decodeURIComponent(match[1]), attachmentId: match[2] ? decodeURIComponent(match[2]) : '', action: match[3] || '' };
  } catch { return null; }
}

function _imageFailureStatus(error, fallbackStatus = 500) {
  const terminalStatus = _terminalDraftStatus(error);
  if (terminalStatus !== 500 || fallbackStatus === 500) return terminalStatus;
  return fallbackStatus;
}

function _imageFailurePayload(error) {
  return error?.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN'
    ? { errorClass: 'IMPLEMENTATION_INVARIANT_VIOLATED' }
    : {};
}

function _prepareImageFailureResponse(res, status) {
  if (status === 503 && res && typeof res.setHeader === 'function') res.setHeader('Retry-After', '2');
}

function _terminalDraftOp(req, route) {
  if (req.method === 'GET' && !route.attachmentId) return 'list';
  if (req.method === 'GET' && route.action === 'content') return 'content';
  if (req.method === 'POST' && !route.attachmentId) return 'create';
  if (req.method === 'DELETE' && !route.attachmentId) return 'cancel-request';
  if (req.method === 'POST' && route.action === 'delivery') return 'delivery-complete';
  if (req.method === 'PUT') return 'apply';
  if (route.action === 'freeze' || route.action === 'submit' || req.method === 'DELETE') return 'state';
  return 'unknown';
}

function _ifMatchRevision(req) {
  const raw = String(req.headers['if-match'] || '').trim();
  const match = raw.match(/terminal-draft-[^-]+(?:-[^-]+)*-(\d+)"?$/);
  if (!match) return 0;
  return Number(match[1]);
}

// Orphan a draft and (optionally) purge it unless a submitted prompt still references it.
async function _orphanTerminalDraft(sessionId, attachmentId, expectedRevision, purge) {
  const item = await runTerminalDraft('state', { sessionId, attachmentId, state: 'orphaned', expectedRevision });
  if (!purge) return item;
  const purged = await runTerminalDraft('purge-if-unreferenced', {
    sessionId, attachmentId, expectedRevision: Number(item && item.revision || 0) || undefined,
  });
  return { ...item, ...purged };
}

async function handleTerminalImageDraft(req, res, url) {
  const requestStartedAt = performance.now();
  const route = _terminalDraftRoute(url);
  if (!route) return jsonResponse(res, 404, { error: 'Not found' });
  try {
    if (req.method === 'POST' && route.attachmentId === 'diagnostics' && !route.action) {
      const body = await readBody(req, 64 * 1024).catch(() => ({}));
      await runTerminalDraft('diagnostic', {
        sessionId: route.sessionId,
        event: body && body.event,
        attachmentId: body && body.attachmentId,
        details: body && body.details,
        metrics: Array.isArray(body && body.metrics) ? body.metrics.slice(-20) : [],
      });
      return jsonResponse(res, 202, { accepted: true });
    }
    if (req.method === 'GET' && !route.attachmentId) {
      const items = await runTerminalDraft('list', { sessionId: route.sessionId });
      return jsonResponse(res, 200, { images: items });
    }
    if (req.method === 'GET' && route.attachmentId && route.action === 'content') {
      const item = await runTerminalDraft('content', route);
      if (!item) return jsonResponse(res, 404, { error: 'Not found' });
      res.writeHead(200, {
        'Content-Type': item.mimeType,
        'Content-Length': item.buffer.length,
        'Cache-Control': 'private, no-store',
        ETag: item.etag,
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(item.buffer);
    }
    if (req.method === 'POST' && !route.attachmentId) {
      const buffer = await readRawBody(req, 25 * 1024 * 1024);
      const item = await runTerminalDraft('create', {
        sessionId: route.sessionId,
        provider: url.searchParams.get('provider') || '',
        mode: url.searchParams.get('mode') === 'path' ? 'path' : 'token',
        ordinal: Number(url.searchParams.get('ordinal') || 0),
        requestId: url.searchParams.get('request_id') || '',
        filename: url.searchParams.get('filename') || 'terminal-image.png',
        mimeType: req.headers['content-type'] || 'image/png',
        buffer,
      });
      res.setHeader && res.setHeader('ETag', item.etag);
      _recordImageMetric({ source: 'terminal-draft', latencyMs: performance.now() - requestStartedAt, ok: true, bytes: buffer.length });
      return jsonResponse(res, 201, item);
    }
    if (req.method === 'POST' && route.attachmentId && route.action === 'delivery') {
      const expectedRevision = _ifMatchRevision(req);
      if (!expectedRevision) return jsonResponse(res, 428, { error: 'If-Match is required' });
      const body = await readBody(req, 64 * 1024).catch(() => ({}));
      const item = await runTerminalDraft('delivery-complete', buildDraftDeliveryCompletionRequest({
        sessionId: route.sessionId, attachmentId: route.attachmentId, expectedRevision, body,
      }));
      return jsonResponse(res, 200, item);
    }
    if (req.method === 'PUT' && route.attachmentId && !route.action) {
      const expectedRevision = _ifMatchRevision(req);
      if (!expectedRevision) return jsonResponse(res, 428, { error: 'If-Match is required' });
      const buffer = await readRawBody(req, 25 * 1024 * 1024);
      const item = await runTerminalDraft('apply', {
        sessionId: route.sessionId, attachmentId: route.attachmentId, expectedRevision,
        filename: url.searchParams.get('filename') || 'terminal-image.png',
        mimeType: req.headers['content-type'] || 'image/png', buffer,
      });
      res.setHeader && res.setHeader('ETag', item.etag);
      return jsonResponse(res, 200, item);
    }
    if (req.method === 'POST' && route.attachmentId && route.action === 'retry') {
      // With the server reconciler owning delivery, a client-side "Retry" on a failed draft
      // must NOT paste directly (that races
      // a client-driven WS attach-image against the reconciler's own delivery attempt -- the
      // same double-delivery class as the paste/restore-hydration paths). Flipping the store
      // state back to 'ready' is the ONE thing the client does; setDraftStateUnlocked's
      // 'ready' transition already nudges the reconciler (see _runTerminalDraftOperation's
      // 'state' op in server.js), which then delivers it through the normal readiness-gated
      // path (or the user can still force it via "Deliver now"). Legacy (flag off) callers
      // are unaffected -- they never call this route; they call attach-image directly.
      const expectedRevision = _ifMatchRevision(req);
      if (!expectedRevision) return jsonResponse(res, 428, { error: 'If-Match is required' });
      const item = await runTerminalDraft('state', {
        sessionId: route.sessionId, attachmentId: route.attachmentId, state: 'ready', expectedRevision,
      });
      return jsonResponse(res, 200, item);
    }
    if (req.method === 'POST' && route.attachmentId && route.action === 'freeze') {
      const expectedRevision = _ifMatchRevision(req);
      if (!expectedRevision) return jsonResponse(res, 428, { error: 'If-Match is required' });
      const body = await readBody(req, 64 * 1024).catch(() => ({}));
      const item = await runTerminalDraft('state', {
        sessionId: route.sessionId, attachmentId: route.attachmentId, state: 'frozen', expectedRevision,
        submittedInputId: body && body.submittedInputId,
        // Session-image reference recording validates this state against the owner's
        // IN-MEMORY draft store, published before the SQL projection. Enqueue that projection
        // `urgent` -- ahead of the read on the same lane -- without making the client await it.
        projectionPriority: 'urgent',
      });
      return jsonResponse(res, 200, item);
    }
    if (req.method === 'POST' && route.attachmentId && route.action === 'submit') {
      const body = await readBody(req, 64 * 1024).catch(() => ({}));
      const item = await runTerminalDraft('state', {
        sessionId: route.sessionId, attachmentId: route.attachmentId, state: 'submitted',
        expectedRevision: _ifMatchRevision(req) || undefined, submittedInputId: body && body.submittedInputId,
      });
      return jsonResponse(res, 200, item);
    }
    if (req.method === 'DELETE' && !route.attachmentId) {
      // Cancel by idempotency key: the client aborted the upload before it saw the 201, so it has no attachmentId.
      const requestId = url.searchParams.get('request_id') || '';
      if (!requestId) return jsonResponse(res, 400, { error: 'request_id is required' });
      return jsonResponse(res, 200, await cancelDraftRequestForApi({
        sessionId: route.sessionId, requestId, runTerminalDraft, orphanTerminalDraft: _orphanTerminalDraft,
      }));
    }
    if (req.method === 'DELETE' && route.attachmentId && !route.action) {
      const result = await _orphanTerminalDraft(
        route.sessionId, route.attachmentId, _ifMatchRevision(req) || undefined, url.searchParams.get('purge') === '1',
      );
      return jsonResponse(res, 200, result);
    }
    return jsonResponse(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    if (error && error.code === 'CTM_UPLOAD_ABORTED') {
      if (res.destroyed || res.writableEnded) return;
      return jsonResponse(res, 499, { error: 'Client aborted image upload', code: 'CTM_UPLOAD_ABORTED' });
    }
    if (req.method === 'POST' && route && !route.attachmentId) {
      _recordImageMetric({ source: 'terminal-draft', latencyMs: performance.now() - requestStartedAt, ok: false });
    }
    const status = _terminalDraftStatus(error);
    _prepareImageFailureResponse(res, status);
    const op = _terminalDraftOp(req, route);
    if (op !== 'diagnostic') {
      await Promise.resolve(runTerminalDraft('diagnostic', {
        sessionId: route.sessionId,
        event: 'image-server-error',
        attachmentId: route.attachmentId || '',
        details: { op, code: String(error?.code || 'CTM_UPLOAD_FAILED'), status },
        metrics: [],
      })).catch((diagnosticError) => {
        reportRouteError(`${res._ctmRouteScope}:diagnostic`, diagnosticError);
      });
    }
    if (status >= 400 && status < 500) tagRouteValidationError(error, { status });
    const payload = _imageFailurePayload(error);
    if (error && error.details && error.details.current) payload.current = error.details.current;
    return promptRouteError(res, error, { status, payload });
  }
}

const INGEST_IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

// Decode a file:// URL or accept a plain absolute path. Returns '' if neither.
function _ingestPathFromInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) {
    try { return path.resolve(decodeURIComponent(new URL(raw).pathname || '')); }
    catch { return ''; }
  }
  if (path.isAbsolute(raw)) return path.resolve(raw);
  return '';
}

// Only stabilize image references that live in user-controlled temp/home roots.
// This is the macOS screenshot/drag case (e.g. /var/folders/.../TemporaryItems/...png).
// Refuse arbitrary system paths so this localhost-only endpoint can't be coaxed
// into copying sensitive files into the served images dir.
//
// SECURITY: `candidate` MUST already be a realpath-resolved path (symlinks
// followed) and each root is realpath-resolved here, so a `.png` symlink living
// inside an allowed temp root but pointing at e.g. /etc/shadow cannot pass the
// containment check (its real target is outside the allowed roots). A purely
// string-based path.resolve() check would be bypassable by such a symlink.
function _ingestSourceAllowed(candidate) {
  const realRoots = [];
  const pushRoot = (p) => {
    if (!p) return;
    // Resolve each root through realpath too (e.g. macOS /tmp -> /private/tmp,
    // /var -> /private/var) so the comparison is symlink-stable on both sides.
    try { realRoots.push(fs.realpathSync(p)); } catch { /* root may not exist */ }
  };
  try { pushRoot(os.tmpdir()); } catch { /* expected: os.tmpdir() itself failing (rare, e.g. no writable temp dir) just omits the OS temp root; pushRoot already swallows its own realpath failures, and the hard-coded macOS temp roots below still populate realRoots */ }
  for (const env of ['TMPDIR', 'HOME']) {
    if (process.env[env]) pushRoot(process.env[env]);
  }
  // macOS per-user temp + screenshot scratch live under /var/folders and /private/var/folders.
  for (const r of ['/var/folders', '/private/var/folders', '/tmp', '/private/tmp']) pushRoot(r);
  return realRoots.some(root => {
    const rel = path.relative(root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

// Ingest a local image FILE by path (not bytes) and return a stable, served copy.
// Used by the terminal image-reference paste path so CTM forwards a stable
// images-dir path to the provider instead of the ephemeral macOS temp path
// (which leaks the local fs and disappears once the screenshot scratch is reaped).
async function handleIngestImagePath(req, res) {
  try {
    const body = await readBody(req, 64 * 1024);
    const resolved = _ingestPathFromInput(body && (body.path || body.url || body.reference));
    if (!resolved) return jsonResponse(res, 400, { error: 'invalid_path' });
    const ext = path.extname(resolved).toLowerCase();
    const mimeType = INGEST_IMAGE_EXT_MIME[ext];
    if (!mimeType) return jsonResponse(res, 400, { error: 'unsupported_image_type' });
    // SECURITY: reject symlinks outright, then resolve the real (symlink-followed)
    // path BEFORE the allowlist check. Otherwise a `.png` symlink inside an allowed
    // temp root could point at an arbitrary file (e.g. /etc/shadow) and slip past a
    // string-only containment check, then be copied into the served images dir.
    let lst;
    try { lst = await fs.promises.lstat(resolved); }
    catch { return jsonResponse(res, 404, { error: 'file_not_found' }); }
    if (lst.isSymbolicLink()) return jsonResponse(res, 403, { error: 'path_not_allowed' });
    let realPath;
    try { realPath = await fs.promises.realpath(resolved); }
    catch { return jsonResponse(res, 404, { error: 'file_not_found' }); }
    if (!_ingestSourceAllowed(realPath)) return jsonResponse(res, 403, { error: 'path_not_allowed' });
    let stat;
    try { stat = await fs.promises.stat(realPath); }
    catch { return jsonResponse(res, 404, { error: 'file_not_found' }); }
    if (!stat.isFile() || stat.size <= 0) return jsonResponse(res, 400, { error: 'not_a_file' });
    // Copy (never disturbs the user's temp file): read the bytes, then store through the
    // filesystem-first media path. `deferRow=false` keeps this route's
    // `{id}` response contract — saveImageViaOwner awaits the urgent row projection, whose id
    // (applyMediaJournalEntry, routed to the core writer) is what the caller needs.
    const _tSave0 = performance.now();
    // This route has no readRawBody — the file read IS its body, so startedAtMs/bodyMs are
    // taken around it and the request span (and its stall overlap) begins here.
    const startedAtMs = Date.now();
    const tpOldestMs = _tpOldestPendingMs();
    const buffer = await fs.promises.readFile(realPath);
    const bodyMs = performance.now() - _tSave0;
    const result = await saveImageViaOwner(0, buffer, path.basename(realPath), mimeType, false);
    _logImageTiming('ingest-path', {
      bytes: stat.size, bodyMs, startedAtMs, tpOldestMs, roundTripMs: performance.now() - _tSave0,
    }, result);
    jsonResponse(res, 201, {
      id: result.id,
      filename: result.filename,
      path: result.path,
      url: `/api/images/file/${encodeURIComponent(result.filename)}`,
    });
  } catch (e) {
    promptRouteError(res, e, { status: 400 });
  }
}

async function handleUploadMobileAttachment(req, res, url) {
  const requestStartedAt = performance.now();
  // The span + threadpool reading start before the body read (see handleUploadImage).
  const startedAtMs = Date.now();
  const tpOldestMs = _tpOldestPendingMs();
  try {
    const kind = url.searchParams.get('kind') === 'image' ? 'image' : 'file';
    const fallback = kind === 'image' ? 'phone-image.png' : 'phone-attachment.bin';
    const filename = sanitizeAttachmentFilename(url.searchParams.get('filename'), fallback);
    const storedFilename = safeStoredAttachmentFilename(filename);
    const mimeType = sanitizeAttachmentMimeType(req.headers['content-type']);
    const _tRead0 = performance.now();
    const buffer = await readRawBody(req, MOBILE_ATTACHMENT_MAX_BYTES);
    const bodyMs = performance.now() - _tRead0;
    if (!buffer.length) {
      jsonResponse(res, 400, { error: 'attachment_empty' });
      return;
    }
    const requestId = String(
      req.headers['x-ctm-upload-request-id'] || url.searchParams.get('request_id') || '',
    ).trim();
    const result = await saveImageViaOwner(0, buffer, storedFilename, mimeType, true, {
      requestId,
      allowNonImage: kind === 'file',
    });
    const safe = _logImageTiming('mobile', {
      bytes: buffer.length, bodyMs, startedAtMs, tpOldestMs, roundTripMs: performance.now() - _tRead0,
    }, result);
    jsonResponse(res, 201, {
      ...safe,
      kind,
      originalName: filename,
      mimeType,
      size: buffer.length,
    });
  } catch (e) {
    _recordImageMetric({ source: 'mobile', latencyMs: performance.now() - requestStartedAt, ok: false });
    const status = _imageFailureStatus(e);
    _prepareImageFailureResponse(res, status);
    if (status >= 400 && status < 500) tagRouteValidationError(e, { status });
    promptRouteError(res, e, { status, payload: _imageFailurePayload(e) });
  }
}

async function handleSessionImageRefs(req, res, pathSessionId) {
  try {
    const body = await readBody(req, 256 * 1024);
    // The media-write-behind draft store keeps terminal image drafts in its own
    // in-memory/journaled rows instead of the legacy terminal_draft_image* tables
    // db.recordSessionImageRefs's secure resolver queries by default -- resolve each
    // referenced attachment against the LIVE store here (main-thread, before this call
    // crosses the DB-owner-mutation boundary where a live function reference could not
    // survive) and hand over a plain, pre-resolved Map so the resolver can bridge to it.
    // Best-effort: falls through to the legacy SQL path unchanged when the draft service
    // is unavailable (e.g. write-behind off) or a given attachment isn't a terminal draft.
    // The PATH is the routing key; a body naming a different session is refused.
    const bodySessionId = String((body && (body.sessionId || body.session_id)) || '').trim();
    const routeSessionId = String(pathSessionId || '').trim();
    if (routeSessionId && bodySessionId && bodySessionId !== routeSessionId) {
      throw tagRouteValidationError(new Error('Session id in body does not match the route'), { status: 400, code: 'CTM_SESSION_IMAGE_REF_SESSION_MISMATCH' });
    }
    const sessionId = bodySessionId || routeSessionId;
    const images = Array.isArray(body && body.images) ? body.images
      : Array.isArray(body && body.attachments) ? body.attachments : [];
    const mediaDrafts = new Map();
    if (sessionId) {
      for (const img of images) {
        const attachmentId = String((img && (img.attachmentId || img.attachment_id)) || '').trim();
        if (!attachmentId || mediaDrafts.has(attachmentId)) continue;
        try {
          const draft = await runTerminalDraft('internal', { sessionId, attachmentId });
          if (draft) {
            mediaDrafts.set(attachmentId, {
              revision: Number(draft.revision || 0),
              state: draft.state || '',
              submittedInputId: draft.submittedInputId || '',
              filePath: draft.currentPath || '',
              workingPath: draft.workingPath || '',
              mimeType: draft.mimeType || '',
              filename: draft.filename || '',
              contentHash: draft.contentHash || '',
            });
          }
        } catch { /* not a media-store draft (or service unavailable) -- legacy resolver handles it */ }
      }
    }
    const result = await db.recordSessionImageRefs(body || {}, { mediaDrafts });
    const safeResult = { ...(result || {}) };
    delete safeResult.refDir;
    jsonResponse(res, 200, { ok: true, ...safeResult });
  } catch (e) {
    promptRouteError(res, e, {
      status: 400,
      payload: {
      ok: false,
      skipped: Array.isArray(e.details) ? e.details : undefined,
      manifest: e.manifest || undefined,
      },
    });
  }
}

async function handleGetImage(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  const { image: img } = await _readRequestControl('image', { id });
  if (!img) return jsonResponse(res, 404, { error: 'Not found' });
  jsonResponse(res, 200, img);
}

async function handleServeImage(req, res, url) {
  let rawFilename = url.pathname.replace('/api/images/file/', '');
  try { rawFilename = decodeURIComponent(rawFilename); } catch { /* expected: malformed percent-encoding in the requested filename falls through to the raw undecoded string, which path.basename() below still reduces to a safe basename */ }
  const safeFilename = path.basename(rawFilename);
  const isUsableImageFile = async (p) => {
    try {
      const stat = await fsp.stat(p);
      return stat.isFile() && stat.size > 0;
    }
    catch { return false; }
  };
  const canReadImageFile = async (p) => {
    let fd = null;
    try {
      fd = await fsp.open(p, 'r');
      const probe = Buffer.alloc(1);
      const result = await fd.read(probe, 0, 1, 0);
      return result.bytesRead > 0;
    } catch {
      return false;
    } finally {
      if (fd !== null) { try { await fd.close(); } catch { /* expected: closing an fd that's already invalid/closed may throw; fd is being discarded either way so a close failure has no further effect */ } }
    }
  };
  const serveImagePlaceholder = () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">' +
      '<rect width="320" height="180" rx="8" fill="#1f2335"/>' +
      '<text x="160" y="92" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#7aa2f7">Image unavailable</text>' +
      '</svg>'
    );
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml',
      'Content-Length': svg.length,
      'Cache-Control': 'no-store',
      'X-CTM-Image': 'placeholder',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : svg);
  };
  const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
  const requestedExt = path.extname(safeFilename).toLowerCase();
  if (!mimeMap[requestedExt]) {
    serveImagePlaceholder(); return;
  }
  let filePath = path.join(db.DEFAULT_IMAGES_DIR, safeFilename);
  if (!await isUsableImageFile(filePath)) {
    // Filename may be either the original upload name or the stored hash
    // basename embedded in markdown/session history. Resolve only paths that
    // came from the images table and whose basename matches the request.
    const { rows: imgs } = await _readRequestControl('imagePathsByFilename', { filename: safeFilename });
    for (const img of imgs) {
      const resolvedImgPath = img && img.file_path ? path.resolve(img.file_path) : null;
      if (!resolvedImgPath || path.basename(resolvedImgPath) !== safeFilename) continue;
      if (await isUsableImageFile(resolvedImgPath)) {
        filePath = resolvedImgPath;
        break;
      }
    }
  }
  if (!await isUsableImageFile(filePath) && IMAGE_SERVE_DRAFT_FALLBACK) {
    const identity = draftRequestIdentity(safeFilename);
    if (identity) {
      try {
        const { draft } = await _readRequestControl('terminalDraftImageByAttachment', {
          attachmentId: identity.attachmentId,
        });
        const fallbackPath = await resolveDraftImageFallbackPath({
          requestedFilename: safeFilename,
          draft,
          imagesDir: db.DEFAULT_IMAGES_DIR,
          draftsDir: db.TERMINAL_DRAFTS_DIR,
          isUsable: isUsableImageFile,
        });
        if (fallbackPath) filePath = fallbackPath;
      } catch {
        // A fallback lookup must never turn an unavailable thumbnail into a request failure.
      }
    }
  }
  if (!await isUsableImageFile(filePath)) {
    serveImagePlaceholder(); return;
  }
  if (!await canReadImageFile(filePath)) {
    serveImagePlaceholder(); return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const stat = await fsp.stat(filePath);
  res.writeHead(200, {
    'Content-Type': mimeMap[ext],
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) serveImagePlaceholder();
    else res.destroy();
  });
  stream.pipe(res);
}

async function handleUpdateAnnotations(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/')[3]);
    const data = await readBody(req);
    await db.updateImageAnnotations(id, data.annotations);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteImage(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deleteImage(id);
  jsonResponse(res, 200, { ok: true });
}

// --- Chains ---
async function handleListChains(req, res) {
  const { rows } = await _readRequestControl('chains');
  jsonResponse(res, 200, rows);
}

async function handleCreateChain(req, res) {
  try {
    const data = await readBody(req);
    const id = await db.createChain(data);
    jsonResponse(res, 201, { id, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetChain(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  const { chain } = await _readRequestControl('chain', { id });
  if (!chain) return jsonResponse(res, 404, { error: 'Not found' });
  jsonResponse(res, 200, chain);
}

async function handleUpdateChain(req, res, url) {
  try {
    const id = parseInt(url.pathname.split('/').pop());
    const data = await readBody(req);
    await db.updateChain(id, data);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteChain(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deleteChain(id);
  jsonResponse(res, 200, { ok: true });
}

// --- Permissions ---
function handleListPermRules(req, res) {
  jsonResponse(res, 200, _getPublishedPermissionRules());
}

async function handleUpsertPermRule(req, res) {
  try {
    const data = await readBody(req);
    await db.upsertPermissionRule(data);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}
// @a4-epilogue-begin
srv.$provide({
  get handleConvertDesktopSession() { return handleConvertDesktopSession; },
  get handleCreatePrompt() { return handleCreatePrompt; }, get handleGetPrompt() { return handleGetPrompt; },
  get handleUpdatePrompt() { return handleUpdatePrompt; },
  get handleDeletePrompt() { return handleDeletePrompt; },
  get handleGetVersions() { return handleGetVersions; },
  get handleRestoreVersion() { return handleRestoreVersion; }, get handleGetUsage() { return handleGetUsage; },
  get handleTrackUsage() { return handleTrackUsage; },
  get handleGetUsageSessions() { return handleGetUsageSessions; },
  get handleSessionPrompts() { return handleSessionPrompts; },
  get handleResourceLinks() { return handleResourceLinks; },
  get handleResourceViews() { return handleResourceViews; },
  get handleListFolders() { return handleListFolders; },
  get handleCreateFolder() { return handleCreateFolder; },
  get handleUpdateFolder() { return handleUpdateFolder; },
  get handleDeleteFolder() { return handleDeleteFolder; },
  get handleReorderPrompts() { return handleReorderPrompts; },
  get handleDuplicatePrompt() { return handleDuplicatePrompt; },
  get handleListChildren() { return handleListChildren; }, get handleSetParent() { return handleSetParent; },
  get handleCreateGroup() { return handleCreateGroup; },
  get handleReorderFolders() { return handleReorderFolders; }, get callClaude() { return callClaude; },
  get handleAiSearch() { return handleAiSearch; }, get handleUploadImage() { return handleUploadImage; },
  get _terminalDraftRoute() { return _terminalDraftRoute; },
  get handleTerminalImageDraft() { return handleTerminalImageDraft; },
  get _ingestPathFromInput() { return _ingestPathFromInput; },
  get _ingestSourceAllowed() { return _ingestSourceAllowed; },
  get handleIngestImagePath() { return handleIngestImagePath; },
  get handleUploadMobileAttachment() { return handleUploadMobileAttachment; },
  get handleSessionImageRefs() { return handleSessionImageRefs; },
  get handleGetImage() { return handleGetImage; }, get handleServeImage() { return handleServeImage; },
  get handleUpdateAnnotations() { return handleUpdateAnnotations; },
  get handleDeleteImage() { return handleDeleteImage; }, get handleListChains() { return handleListChains; },
  get handleCreateChain() { return handleCreateChain; }, get handleGetChain() { return handleGetChain; },
  get handleUpdateChain() { return handleUpdateChain; }, get handleDeleteChain() { return handleDeleteChain; },
  get handleListPermRules() { return handleListPermRules; },
  get handleUpsertPermRule() { return handleUpsertPermRule; },
}, 'ffffffffffffffffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
