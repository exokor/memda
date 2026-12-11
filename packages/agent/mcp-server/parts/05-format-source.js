'use strict';
const S = require('../state');
const evidenceFrom = require('./04-evidence-from');
const fs = require('node:fs');
const path = require('node:path');
const envFlags = require('../../lib/env-flags'); // Every flag read goes through boolFlag, never a raw process.env read
// A session resource link is handed to a MODEL and passed back here, so it may have been minted
// by a machine of the other build family (this build spells the scheme `memda-session://`, the export's
// `memda-session://`). The reader accepts every family's spelling; the emitters below keep writing this
// build's own.
const { familySpellings, familyEquals } = require('@memda/shared/brand-family');



// Every family's spelling of the session-link scheme, as `URL.protocol` reports it (with the colon).
const SESSION_LINK_PROTOCOLS = familySpellings('memda-session:');
// The task-context resource (`memda-context://task/<query>`) is likewise handed to a model and
// passed back here, so it too may carry the other build family's spelling of its scheme. Same pattern:
// the reader accepts every family's spelling; the emitters below keep writing this build's own.
const TASK_CONTEXT_PROTOCOLS = familySpellings('memda-context:');

function assertJsonlPath(filePath) {
  if (!filePath || typeof filePath !== 'string') throw new Error('uri must be a JSONL file path');
  if (filePath.split(/[\\/]+/).includes('..')) throw new Error('uri cannot contain traversal segments');
  if (path.extname(filePath) !== '.jsonl') throw new Error('uri must end in .jsonl');
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error('uri must point to a file');
  return resolved;
}

function formatSourceAdapter(entry) {
  const schema = entry.schema || {};
  return {
    id: entry.id || schema.adapterId,
    adapterId: schema.adapterId,
    version: schema.version,
    supportsIncremental: Boolean(schema.supportsIncremental),
    defaultPrivacyClass: schema.defaultPrivacyClass,
    declaredTransformations: schema.declaredTransformations || [],
  };
}

function isSessionMemory(memory) {
  const source = memory?.source || '';
  const type = memory?.memory_type || '';
  return familyEquals(source, 'memda-diary')
    || String(memory?.id || '').startsWith('conversation-v2:')
    || source.endsWith('-jsonl')
    || type.startsWith('coding_session_')
    || type === 'coding_journal'
    || type === 'coding_journal_segment'
    || type === 'agent_diary';
}

function parseMetadata(memory) {
  try {
    const parsed = JSON.parse(memory?.metadata || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function sessionMemoryTriggerMatch(memory, query) {
  const trigger = String(parseMetadata(memory).trigger_hint || '').toLowerCase();
  const phrase = String(query || '').trim().toLowerCase();
  if (!trigger || !phrase) return false;
  if (trigger.includes(phrase)) return true;
  const terms = phrase.match(/[a-z0-9_./:-]+/g) || [];
  return terms.length > 0 && terms.every((term) => trigger.includes(term));
}

function formatSessionMemory(memory) {
  const metadata = parseMetadata(memory);
  const formatted = {
    id: memory.id,
    source: memory.source,
    source_id: memory.source_id,
    session_id: metadata.sessionId || metadata.sourceId || inferSourceId(memory.source_id),
    cwd: metadata.cwd || memory.source_channel || '',
    branch: metadata.gitBranch || metadata.branch || '',
    memory_type: memory.memory_type,
    timestamp: memory.timestamp,
    snippet: String(memory.content || '').slice(0, 800),
    metadata: {
      itemId: metadata.itemId,
      role: metadata.role,
      tool_call_count: Array.isArray(metadata.toolCalls) ? metadata.toolCalls.length : undefined,
      files_edited: compactFilesEdited(metadata),
    },
  };
  const contentBytes = Math.max(0, Number(memory.content_bytes) || 0);
  if (memory.content == null && contentBytes > 0) {
    formatted.omitted = true;
    formatted.omission_reason = 'envelope_exceeds_byte_budget';
    formatted.payload = {
      available: false,
      raw_bytes: contentBytes,
      details_available_from: 'canonical_provider_transcript',
      reason: 'not_persisted_in_ctm_projection',
    };
  }
  if (Math.max(0, Number(memory.metadata_bytes) || 0) > 32 * 1024) {
    formatted.metadata_omitted = true;
  }
  return formatted;
}

function contextMemorySummaries({ session_ids, query, task, limit = 50 } = {}) {
  // The full query policy + projection lives in brain/current-state-memory.js; this wire only
  // hands it the brain. Both arms read CURRENT journal/diary state in SQL before any limit, and
  // generic memories keep their ordinary retrieval on the search path.
  return S.currentStateMemory.contextMemorySummaries({ brain: S.brain, session_ids, query, task, limit });
}

function formatSourceRecord(record, { includeRaw = false, rawBudget = 0 } = {}) {
  const metadata = record?.metadata && typeof record.metadata === 'object' ? record.metadata : {};
  const formatted = {
    source_id: record.sourceId,
    item_id: record.itemId,
    role: record.role,
    memory_type: record.memoryType,
    timestamp: record.timestamp,
    snippet: String(record.content || '').slice(0, 800),
    metadata: {
      durable_kind: metadata.durableKind,
      session_id: metadata.sessionId,
      turn_id: metadata.turnId,
      provider: metadata.provider,
      model: metadata.model,
      position_key: metadata.positionKey,
      tool_call_count: Array.isArray(metadata.toolCalls) ? metadata.toolCalls.length : undefined,
      files_edited: compactFilesEdited(metadata),
    },
  };
  if (!includeRaw) return formatted;
  const raw = record.contentRaw;
  const rawBytes = Buffer.byteLength(JSON.stringify(raw ?? null), 'utf8');
  if (rawBytes <= rawBudget) return { ...formatted, raw, raw_bytes: rawBytes };
  return {
    ...formatted,
    raw_omitted: true,
    payload: {
      available: false,
      raw_bytes: rawBytes,
      details_available_from: 'canonical_provider_transcript',
      reason: 'payload_byte_limit',
    },
  };
}

async function collectDirectSessionPage(adapter, sourceRef, options = {}) {
  const context = new S.SourceIngestContext();
  const validatedSource = typeof adapter.validateSource === 'function'
    ? adapter.validateSource(sourceRef)
    : sourceRef;
  let sourceBytes = 0;
  try {
    sourceBytes = Math.max(0, fs.statSync(validatedSource.sourceFile || validatedSource.uri).size);
  } catch {
    sourceBytes = Math.max(0, Number(validatedSource.metadata?.verifiedTranscriptSize) || 0);
  }
  const sourceScanLimit = sourceBytes > 0
    ? Math.min(sourceBytes, S.DIRECT_SESSION_SOURCE_SCAN_BYTES)
    : S.DIRECT_SESSION_SOURCE_SCAN_BYTES;
  const source = {
    ...validatedSource,
    metadata: {
      ...(validatedSource.metadata || {}),
      readMaxBytes: sourceScanLimit,
      directSourceSize: sourceBytes,
    },
  };
  const sourceId = String(source.sourceId || sourceRef.sourceId || source.sourceFile || '').trim();
  const byteLimit = S.normalizeByteLimit(options.byteLimit ?? options.byte_limit);
  const recordLimit = evidenceFrom.clampLimit(options.limit, 50, 200);
  const direction = 'newer';
  const generation = 1;
  const secret = S.defaultCursorSecret();
  let afterIndex = -1;
  if (options.cursor) {
    const decoded = S.decodeSessionPageCursor(options.cursor, {
      secret, sessionId: sourceId, generation, direction,
    });
    if (!decoded.ok) {
      return {
        ...decoded,
        source: { adapterId: source.adapterId, sourceId, sourceFile: source.sourceFile },
        records: [],
      };
    }
    afterIndex = Number.parseInt(decoded.cursor.orderKey, 10);
    if (!Number.isSafeInteger(afterIndex) || afterIndex < 0) afterIndex = -1;
  }

  const accepted = [];
  let memoryIndex = -1;
  let hasMore = false;
  let truncatedReason = null;
  let rawRemaining = options.include_raw
    ? Math.min(S.HARD_SESSION_PAGE_BYTES, Math.max(1, Math.trunc(Number(options.payload_byte_limit))))
    : 0;
  for await (const candidate of adapter.ingest({ source, context })) {
    const record = typeof adapter.validateRecord === 'function'
      ? adapter.validateRecord(candidate)
      : candidate;
    if (record.type !== S.RECORD_TYPES.MEMORY_RECORD) continue;
    memoryIndex += 1;
    if (memoryIndex <= afterIndex) continue;
    if (accepted.length >= recordLimit) {
      hasMore = true;
      truncatedReason = 'row_limit';
      break;
    }
    let formatted = formatSourceRecord(record, {
      includeRaw: Boolean(options.include_raw),
      rawBudget: rawRemaining,
    });
    if (formatted.raw_bytes) rawRemaining = Math.max(0, rawRemaining - formatted.raw_bytes);
    const probe = directSessionResult({
      source,
      records: [...accepted.map((item) => item.record), formatted],
      diagnostics: context.diagnostics,
      hasMore: true,
      nextCursor: 'x'.repeat(180),
      truncatedReason: 'byte_limit',
      byteLimit,
    });
    if (probe.encoded_bytes > byteLimit) {
      if (accepted.length > 0) {
        hasMore = true;
        truncatedReason = 'byte_limit';
        break;
      }
      formatted = {
        source_id: record.sourceId,
        item_id: record.itemId,
        role: record.role,
        memory_type: record.memoryType,
        timestamp: record.timestamp,
        omitted: true,
        omission_reason: 'envelope_exceeds_byte_budget',
        payload: {
          available: false,
          raw_bytes: Buffer.byteLength(String(record.content || ''), 'utf8'),
          details_available_from: 'canonical_provider_transcript',
          reason: 'payload_byte_limit',
        },
      };
      const stubProbe = directSessionResult({
        source,
        records: [formatted],
        diagnostics: [],
        hasMore: true,
        nextCursor: 'x'.repeat(180),
        truncatedReason: 'byte_limit',
        byteLimit,
      });
      if (stubProbe.encoded_bytes > byteLimit) {
        hasMore = true;
        truncatedReason = 'byte_limit_too_small';
        break;
      }
    }
    accepted.push({ index: memoryIndex, record: formatted });
  }

  if (sourceBytes > sourceScanLimit && !truncatedReason) {
    hasMore = true;
    truncatedReason = 'source_scan_limit';
  }

  const last = accepted[accepted.length - 1] || null;
  const nextCursor = hasMore && last ? S.encodeSessionPageCursor({
    sessionId: sourceId,
    generation,
    direction,
    orderKey: String(last.index).padStart(16, '0'),
    stableKey: String(last.record.item_id || last.index),
  }, { secret }) : null;
  return directSessionResult({
    source,
    records: accepted.map((item) => item.record),
    diagnostics: context.diagnostics,
    hasMore,
    nextCursor,
    truncatedReason,
    byteLimit,
  });
}

function directSessionResult({
  source, records, diagnostics, hasMore, nextCursor, truncatedReason, byteLimit,
}) {
  const result = {
    source: {
      adapterId: source.adapterId,
      sourceId: source.sourceId,
      sourceFile: source.sourceFile,
    },
    diagnostics: (diagnostics || []).slice(0, 20).map(compactSourceDiagnostic),
    records,
    has_more: Boolean(hasMore),
    next_cursor: nextCursor || null,
    truncated_reason: truncatedReason || null,
    encoded_bytes: 0,
    transfer: {
      projection: 'envelope',
      byte_limit: byteLimit,
      hard_byte_limit: S.HARD_SESSION_PAGE_BYTES,
      full_context_supported: false,
      unbounded_reads_deprecated: true,
      ...(Number(source?.metadata?.directSourceSize) > Number(source?.metadata?.readMaxBytes) ? {
        source_scan_truncated: true,
        source_scan_limit_bytes: Number(source.metadata.readMaxBytes),
        continuation_available_from: 'canonical_provider_transcript',
      } : {}),
    },
  };
  stabilizeMcpResultBytes(result);
  return result;
}

function stabilizeMcpResultBytes(value) {
  let measured = 0;
  let previous = -1;
  while (measured !== previous) {
    previous = measured;
    value.encoded_bytes = measured;
    measured = Buffer.byteLength(JSON.stringify(value), 'utf8');
  }
  value.encoded_bytes = measured;
  return measured;
}

function compactSourceDiagnostic(item = {}) {
  const level = item.level === 'error' ? 'error' : 'warn';
  const requestedCode = String(item.code || '');
  const code = S.DIRECT_SOURCE_DIAGNOSTIC_CODES.has(requestedCode)
    ? requestedCode
    : (level === 'error' ? 'source_read_error' : 'jsonl_parse_warning');
  const line = Number.isSafeInteger(Number(item.line))
    ? Math.max(0, Math.min(1_000_000_000, Number(item.line)))
    : 0;
  return { level, code, line };
}

function inferSourceId(sourceId = '') {
  const parts = String(sourceId).split(':');
  if (parts.length <= 2) return sourceId || '';
  return parts.slice(0, 2).join(':');
}

function compactFilesEdited(metadata = {}) {
  const values = Array.isArray(metadata.filesEdited)
    ? metadata.filesEdited
    : (Array.isArray(metadata.changed_files) ? metadata.changed_files : []);
  return values.slice(0, 20).map((value) => String(value || '').slice(0, 256));
}

function memorySessionPage(sourceId, { limit, cursor = null, byteLimit } = {}) {
  const sessionId = String(sourceId || '').trim();
  const generation = 1;
  const direction = 'newer';
  const secret = S.defaultCursorSecret();
  const normalizedByteLimit = S.normalizeByteLimit(byteLimit);
  const recordLimit = evidenceFrom.clampLimit(limit, 50, 200);
  let afterTimestamp = '';
  let afterId = '';
  if (cursor) {
    const decoded = S.decodeSessionPageCursor(cursor, {
      secret, sessionId, generation, direction,
    });
    if (!decoded.ok) {
      const failure = {
        ...decoded,
        source: { adapterId: 'memda-memory', sourceId: sessionId },
        records: [],
        encoded_bytes: 0,
      };
      stabilizeMcpResultBytes(failure);
      return failure;
    }
    afterTimestamp = decoded.cursor.orderKey;
    afterId = decoded.cursor.stableKey;
  }

  const db = S.brain.getDb();
  const rows = db.prepare(`
    SELECT id,source,source_id,source_channel,memory_type,timestamp,
           CASE WHEN length(CAST(content AS BLOB)) <= 8192 THEN content ELSE NULL END AS content,
           length(CAST(content AS BLOB)) AS content_bytes,
           CASE WHEN length(CAST(metadata AS BLOB)) <= 32768 THEN metadata ELSE NULL END AS metadata,
           length(CAST(metadata AS BLOB)) AS metadata_bytes
      FROM memories
    WHERE archived_at IS NULL
      AND (source_id = ? OR substr(source_id,1,length(?) + 1) = ? || ':')
      AND (timestamp > ? OR (timestamp = ? AND id > ?))
    ORDER BY timestamp ASC,id ASC
    LIMIT ?
  `).all(
    sessionId, sessionId, sessionId,
    afterTimestamp, afterTimestamp, afterId, recordLimit + 1,
  );

  const accepted = [];
  let hasMore = rows.length > recordLimit;
  let truncatedReason = hasMore ? 'row_limit' : null;
  for (const row of rows.slice(0, recordLimit)) {
    let formatted = formatSessionMemory(row);
    const probe = directSessionResult({
      source: { adapterId: 'memda-memory', sourceId: sessionId },
      records: [...accepted, formatted],
      diagnostics: [],
      hasMore: true,
      nextCursor: 'x'.repeat(256),
      truncatedReason: 'byte_limit',
      byteLimit: normalizedByteLimit,
    });
    if (probe.encoded_bytes > normalizedByteLimit) {
      if (accepted.length > 0) {
        hasMore = true;
        truncatedReason = 'byte_limit';
        break;
      }
      formatted = {
        id: row.id,
        source: row.source,
        source_id: row.source_id,
        session_id: sessionId,
        memory_type: row.memory_type,
        timestamp: row.timestamp,
        omitted: true,
        omission_reason: 'envelope_exceeds_byte_budget',
        payload: {
          available: false,
          raw_bytes: Math.max(0, Number(row.content_bytes) || 0),
          details_available_from: 'canonical_provider_transcript',
          reason: 'not_persisted_in_ctm_projection',
        },
      };
      const stubProbe = directSessionResult({
        source: { adapterId: 'memda-memory', sourceId: sessionId },
        records: [formatted], diagnostics: [], hasMore: true,
        nextCursor: 'x'.repeat(256), truncatedReason: 'byte_limit',
        byteLimit: normalizedByteLimit,
      });
      if (stubProbe.encoded_bytes > normalizedByteLimit) {
        hasMore = true;
        truncatedReason = 'byte_limit_too_small';
        break;
      }
    }
    accepted.push(formatted);
  }

  const last = accepted[accepted.length - 1] || null;
  const nextCursor = hasMore && last ? S.encodeSessionPageCursor({
    sessionId,
    generation,
    direction,
    orderKey: String(last.timestamp || ''),
    stableKey: String(last.id || ''),
  }, { secret }) : null;
  return directSessionResult({
    source: { adapterId: 'memda-memory', sourceId: sessionId },
    records: accepted,
    diagnostics: [],
    hasMore,
    nextCursor,
    truncatedReason,
    byteLimit: normalizedByteLimit,
  });
}

function writeDiaryEntry(args = {}) {
  if (!args.session_id) throw new Error('session_id is required');
  const agent = sanitizeToken(args.agent || 'memda');
  const event = sanitizeToken(args.event || 'manual');
  const baseSourceId = `diary:${agent}:${args.session_id}:${event}`;
  const timestamp = new Date().toISOString();
  const metadata = {
    agent,
    sessionId: args.session_id,
    lineage_version: 1, // The lineage fields below are the authoritative identity, version 1
    event,
    cwd: args.cwd || '',
    branch: args.branch || '',
    changed_files: arrayOfStrings(args.changed_files),
    commands: arrayOfStrings(args.commands),
    decisions: arrayOfStrings(args.decisions),
    blockers: arrayOfStrings(args.blockers),
    next_steps: arrayOfStrings(args.next_steps),
  };
  const content = formatDiaryContent({ ...metadata, summary: args.summary || '' });
  const memory = {
    source: 'memda-diary',
    source_id: baseSourceId,
    source_channel: metadata.cwd,
    memory_type: 'agent_diary',
    direction: 'outbound',
    participants: agent,
    subject: args.session_id,
    content,
    content_raw: content,
    metadata: JSON.stringify(metadata),
    importance: 0.75,
    timestamp,
  };
  let sourceId = baseSourceId;
  let inserted = S.brain.insertMemory(memory);
  if (!inserted) {
    sourceId = `${baseSourceId}:${timestamp}:${S.uuidv4()}`;
    inserted = S.brain.insertMemory({ ...memory, source_id: sourceId });
  }
  return {
    stored: Boolean(inserted),
    duplicate: !inserted,
    id: inserted?.id || null,
    source_id: sourceId,
  };
}

function readDiaryEntries(args = {}) {
  const limit = evidenceFrom.clampLimit(args.limit, 20, 100);
  const entries = S.brain.listMemories({ source: 'memda-diary', limit: limit * 3 })
    .filter((memory) => memory.memory_type === 'agent_diary')
    .map((memory) => ({ memory, metadata: parseMetadata(memory) }))
    .filter(({ metadata }) => !args.agent || metadata.agent === args.agent)
    .filter(({ metadata }) => !args.session_id || metadata.sessionId === args.session_id)
    .slice(0, limit)
    .map(({ memory, metadata }) => ({
      id: memory.id,
      memory_type: memory.memory_type,
      source_id: memory.source_id,
      session_id: metadata.sessionId || '',
      agent: metadata.agent || '',
      event: metadata.event || '',
      cwd: metadata.cwd || '',
      branch: metadata.branch || '',
      timestamp: memory.timestamp,
      content: memory.content,
      changed_files: metadata.changed_files || [],
      commands: metadata.commands || [],
      decisions: metadata.decisions || [],
      blockers: metadata.blockers || [],
      next_steps: metadata.next_steps || [],
    }));
  return { entries };
}

function formatDiaryContent(entry) {
  const lines = [];
  lines.push(`Agent diary for ${entry.agent} session ${entry.sessionId} (${entry.event})`);
  if (entry.summary) lines.push(`Summary: ${entry.summary}`);
  if (entry.cwd) lines.push(`CWD: ${entry.cwd}`);
  if (entry.branch) lines.push(`Branch: ${entry.branch}`);
  for (const [label, values] of [
    ['Changed files', entry.changed_files],
    ['Commands', entry.commands],
    ['Decisions', entry.decisions],
    ['Blockers', entry.blockers],
    ['Next steps', entry.next_steps],
  ]) {
    if (values.length) lines.push(`${label}: ${values.join('; ')}`);
  }
  return lines.join('\n');
}

function arrayOfStrings(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : [];
}

function sanitizeToken(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9_.:-]+/g, '-').slice(0, 80) || 'memda';
}

function reconnectBrain() {
  const db = S.brain.getDb();
  let checkpoint = null;
  try { checkpoint = db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* expected: PASSIVE wal_checkpoint on reconnect — SQLITE_BUSY while another connection holds the WAL read lock; the response reports checkpoint:null and the next reconnect retries */ }
  return {
    stats: S.brain.getBrainStats(),
    checkpoint,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) { req.destroy(); reject(new Error('Body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { resolve(null); }
    });
    req.on('error', reject);
  });
}

function jsonResponse(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readMcpResource(uri) {
  if (!uri || typeof uri !== 'string') throw new Error('resource uri is required');

  if (uri === 'memda://status/session-memory') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(await S.executeTool('memda_memory_status', {})),
    };
  }
  if (uri === 'memda://profile/compact') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify((await S.populationReadthrough.profileLeg({ limit: 6 }, (profileArgs) => evidenceFrom.buildUserProfile(profileArgs))).profile), // Same read-through leg as buildContextHint — the home's profile on a non-primary, null (never a local-complete substitute) when the home is unavailable
    };
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Invalid resource uri: ${uri}`);
  }

  if (SESSION_LINK_PROTOCOLS.includes(parsed.protocol) && parsed.hostname === 'ctm') {
    const [rawSessionId, rawMode] = parsed.pathname.split('/').filter(Boolean);
    if (!rawSessionId) throw new Error('memda-session resource requires a session id');
    const sessionId = decodeURIComponent(rawSessionId);
    const mode = rawMode || 'full';
    const context = await S.ctmContextClient.getSessionContext({
      session_id: sessionId,
      limit: mode === 'full' || mode === 'messages' ? 0 : 200,
      format: mode === 'compact' || mode === 'summary' ? 'compact' : 'messages',
      dedupe: true,
    });
    if (mode === 'compact' || mode === 'summary') {
      return {
        uri,
        mimeType: 'text/markdown',
        text: context.text || S.ctmSessionContext.renderContextMarkdown(context, { compact: true }),
      };
    }
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(context),
    };
  }

  if (TASK_CONTEXT_PROTOCOLS.includes(parsed.protocol) && parsed.hostname === 'task') {
    const task = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    if (!task) throw new Error('memda-context task resource requires an encoded task query');
    const pack = await S.ctmContextClient.buildContextPack({ task, mode: 'compact' });
    return {
      uri,
      mimeType: 'text/markdown',
      text: pack.text || S.ctmSessionContext.renderContextMarkdown(pack, { compact: true }),
    };
  }

  throw new Error(`Unknown resource uri: ${uri}`);
}

function memoryRoutingPromptText(memdaPort) {
  return S.memdaAgentMemoryInstructions(memdaPort)
    .replace(/<!-- memda-memory-routing:start -->\n?/g, '')
    .replace(/<!-- memda-memory-routing:end -->\n?/g, '')
    .trim();
}

function readMcpPrompt(name, args = {}) {
  if (name === 'memda_memory_routing') {
    const port = Number(args.memda_port || process.env.MEMDA_PORT || 3457);
    return {
      description: 'Memda MCP memory routing policy',
      messages: [{
        role: 'user',
        content: { type: 'text', text: memoryRoutingPromptText(port) },
      }],
    };
  }
  if (name === 'memda_coding_resume') {
    const task = String(args.task || '').trim();
    const sessionId = String(args.session_id || '').trim();
    const lines = [
      'Resume this coding work using Memda MCP session memory before relying on web search or raw files.',
      '',
      'Steps:',
      '1. If Memda health is uncertain, call `memda_memory_status`.',
      '2. If the task references Slack, Gmail, calendar, or other live-source access, call `memda_live_capabilities` before assuming tools are missing.',
      '3. Call `memda_context_pack` with the current task to recover prior attempts, decisions, changed files, and next steps.',
      '4. If a session id is provided, call `memda_get_session` for exact source context.',
      '5. Use `memda_search_sessions` for targeted follow-up searches and `memda_diary_read` for recent handoff notes.',
      '6. Cite returned session ids/timestamps when using retrieved context. Use public web only for public/current facts or after Memda misses.',
    ];
    if (task) lines.push('', `Task: ${task}`);
    if (sessionId) lines.push(`Session id: ${sessionId}`);
    return {
      description: 'Resume coding work with Memda CTM session context',
      messages: [{
        role: 'user',
        content: { type: 'text', text: lines.join('\n') },
      }],
    };
  }
  return null;
}

function buildToolResourceLinks(toolName, result) {
  if (!result || typeof result !== 'object') return [];
  const links = [];
  const addSession = (sessionId, title) => {
    if (!sessionId || links.some(link => link.uri.includes(encodeURIComponent(sessionId)))) return;
    links.push({
      type: 'resource_link',
      uri: `memda-session://ctm/${encodeURIComponent(sessionId)}/compact`,
      name: title || `CTM session ${sessionId}`,
      description: 'Compact CTM session context linked from Memda tool output',
      mimeType: 'text/markdown',
      annotations: { audience: ['assistant'], priority: 0.85 },
    });
  };

  if (toolName === 'memda_search_sessions') {
    for (const item of result.results || []) {
      if (item.source_layer === 'ctm-db' || item.source_layer === 'ctm-api') {
        addSession(item.session_id, item.title);
      }
    }
  }
  if (toolName === 'memda_context_pack') {
    for (const item of result.sessions || []) {
      addSession(item.session_id || item.id, item.title);
    }
  }
  if (toolName === 'memda_context_hint' && result.lookup) {
    for (const item of result.lookup.session_results || []) {
      addSession(item.session_id || item.ctm_session_id || item.agent_session_id, item.title);
    }
  }
  return links.slice(0, 5);
}

/**
 * The absolute caller deadline the stdio proxy sent in `x-memda-deadline-at` (epoch ms), as a
 * finite positive number, or null when the header is absent, unparsable or non-positive. An HTTP
 * caller that sends no header (every caller but the stdio proxy) gets `null` and no deadline.
 */
function parseDeadlineAt(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Has the caller's deadline already passed when tools/call dispatch starts? */
function deadlineExpiredBeforeStart(context, now) {
  const deadlineAt = Number(context?.deadlineAt);
  return Number.isFinite(deadlineAt) && deadlineAt > 0 && now >= deadlineAt;
}

async function handleMcpMessage(msg, context = {}) {
  const doorRefusal = S.callerDoorResponse(msg, context); // Caller door: no bearer, no caller-context call.
  if (doorRefusal) return doorRefusal;
  const control = S.handleControlMessage(msg, {
    sessionIdFactory: S.uuidv4,
    // The daemon is the terminal MCP dispatcher, so it accepts notifications
    // that do not need a response. Stdio keeps this false and proxies future
    // notification methods here instead of silently swallowing them.
    acceptAnyNotification: true,
    leadGuidance: S.leadGuidanceForMessage(msg, S.brain), // Gates the exploration hand-off block
    // The daemon answers tools/list too, but over HTTP it has no per-session caller
    // id and no stream to push on, so it gates on role alone (sessionId ''). No listChanged, no
    // hubContext here -- both are stdio-proxy behaviours.
    hideTools: await S.hubBridgeClient.hideTools({ tools: S.MCP_TOOLS, sessionId: '' }),
  });
  if (control.handled) return control.result;

  const { id, method, params } = msg;

  switch (method) {
    case 'prompts/get': {
      const prompt = readMcpPrompt(params?.name, params?.arguments || {});
      if (!prompt) {
        return { response: S.mcpResponse(id, { content: [{ type: 'text', text: `Unknown prompt: ${params?.name}` }], isError: true }) };
      }
      return { response: S.mcpResponse(id, prompt) };
    }

    case 'resources/read': {
      try {
        const content = await readMcpResource(params?.uri);
        return { response: S.mcpResponse(id, { contents: [{ uri: content.uri, mimeType: content.mimeType, text: content.text }] }) };
      } catch (err) {
        return { response: S.mcpResponse(id, { contents: [{ uri: params?.uri || '', mimeType: 'text/plain', text: `Error: ${err.message}` }], isError: true }) };
      }
    }

    case 'tools/call': {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const startedAt = Date.now();
      // The caller's deadline traveled here on
      // `x-memda-deadline-at`. If it has already passed -- the daemon's main thread was stalled
      // while the proxy gave up -- the tool did not run and never will, so it is dropped, not run for
      // nobody. Flag MEMDA_MCP_DROP_EXPIRED, default ON.
      if (envFlags.boolFlag('MEMDA_MCP_DROP_EXPIRED', true) && deadlineExpiredBeforeStart(context, startedAt)) {
        const tool = toolName || 'unknown';
        const lateMs = startedAt - context.deadlineAt;
        console.warn(`[mcp] dropped expired ${tool} late_ms=${lateMs}`);
        return {
          response: S.mcpResponse(id, {
            content: [{ type: 'text', text: `${tool} was not run: its caller's deadline passed ${lateMs} ms before Memda could start it.` }],
            isError: true,
            structuredContent: { code: 'deadline_expired_before_start', late_ms: lateMs },
          }),
        };
      }
      const complete = S.createToolCallCompletion({ tool: toolName, context, recordToolCall: S.recordToolCall }); // ONE completion owner per invocation (telemetry from context.memoryTelemetry, records exactly once, returns the envelope it wraps).
      try {
        const result = require('../../lib/linked-coverage-derive').attachDerivedCoverage(toolName, toolArgs, await S.executeTool(toolName, toolArgs, context)); // Readers that build their result inline report the coverage envelope here; net-zero in the frozen file
        if (S.mcpPerfLogsEnabled()) {
          console.warn(`[mcp] tool ${toolName || 'unknown'} completed in ${Date.now() - startedAt}ms`);
        }
        if (result === null) {
          return complete(null, { response: S.mcpResponse(id, { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true }) }, { unknownTool: true });
        }
        const modelResult = require('../../memory/model-context-pack').composeModelToolResult(toolName, toolArgs, result, buildToolResourceLinks); // ONE lazy final composition -- the governed pack never serializes raw content or builds raw links, the embedded packs are projected, and every other tool keeps toolResultContent(result, buildToolResourceLinks(toolName, result))
        return complete(result, { response: S.mcpResponse(id, modelResult) }); // The FINAL model-facing bound, after coverage/resource composition; every other tool is returned by identity
      } catch (err) {
        if (S.mcpPerfLogsEnabled()) {
          console.warn(`[mcp] tool ${toolName || 'unknown'} failed in ${Date.now() - startedAt}ms: ${err.message}`);
        }
        // A CTM refusal wrapped by ctm-context-client's _wrapCtmDelegateError keeps the
        // parsed CTM body on err.body; surface its next_step instead of dropping it with err.message
        // (unless the message already carries it, e.g. a refusal whose message IS the JSON body).
        const nextStep = err && err.body && typeof err.body === 'object' && typeof err.body.next_step === 'string'
          && !String(err.message).includes(err.body.next_step) ? err.body.next_step : '';
        return complete(null, { response: S.mcpResponse(id, { content: [{ type: 'text', text: nextStep ? `Error: ${err.message}\nnext_step: ${nextStep}` : `Error: ${err.message}` }], isError: true, ...(err?.code === 'ctm_unreachable' ? { structuredContent: { error: { code: 'ctm_unreachable', message: err.message } } } : {}) }) }, { thrown: true }); // ONLY the CTM-leg network code rides structuredContent (the stdio proxy keys on a code, not prose); every other error keeps its current shape -- "a refusal is never a resolved native answer" (tests-integration/mcp-server.test.js:2301)
      }
    }

    default:
      return { response: S.mcpError(id, -32601, `Method not found: ${method}`) };
  }
}

async function handleMcp(req, res) {
  const startedAt = Date.now();
  let msg;
  try {
    msg = await readBody(req);
  } catch {
    S.mcpRuntimeDiagnostics.recordPhase('completion', {
      durationMs: Date.now() - startedAt,
      outcome: 'error',
    });
    return jsonResponse(res, S.mcpError(null, -32700, 'Parse error'), 400);
  }

  const method = Array.isArray(msg) ? 'batch' : msg?.method;
  const protocol = Array.isArray(msg) ? '' : msg?.params?.protocolVersion;
  if (method === 'initialize') {
    S.mcpRuntimeDiagnostics.recordPhase('initialize_received', {
      durationMs: Date.now() - startedAt,
      method,
      protocol,
      outcome: 'success',
    });
  }

  const result = await handleMcpMessage(msg, {
    transport: 'http',
    sessionId: req.headers['mcp-session-id'] || '',
    protocolVersion: req.headers['mcp-protocol-version'] || '',
    // The proxy's absolute deadline for THIS request, if it sent one (the stdio proxy does).
    // The tools/call dispatch drops a request whose deadline has already passed, and the
    // writing check fits its phases into the budget this deadline implies.
    deadlineAt: parseDeadlineAt(req.headers['x-memda-deadline-at']),
    ...S.requestContext(req, S.callerDoorBearerOk), // The bearer verdict plus the bounded telemetry labels (bearerOk is the SAME once-computed verdict).
  });
  if (S.CONTROL_METHODS.includes(method)) {
    S.mcpRuntimeDiagnostics.recordPhase('local_response_built', {
      durationMs: Date.now() - startedAt,
      method,
      protocol: result.protocolVersion || protocol,
      outcome: 'success',
    });
  }
  S.mcpRuntimeDiagnostics.recordPhase('completion', {
    durationMs: Date.now() - startedAt,
    method,
    protocol: result.protocolVersion || protocol,
    outcome: 'success',
  });
  if (result.sessionId) res.setHeader('Mcp-Session-Id', result.sessionId);
  res.setHeader('MCP-Protocol-Version', result.protocolVersion || S.PROTOCOL_VERSION);
  if (!result.response) {
    res.writeHead(result.status || 202);
    res.end();
    return;
  }
  return jsonResponse(res, result.response, result.status || 200);
}
exports.assertJsonlPath = assertJsonlPath;
exports.formatSourceAdapter = formatSourceAdapter;
exports.isSessionMemory = isSessionMemory;
exports.parseMetadata = parseMetadata;
exports.sessionMemoryTriggerMatch = sessionMemoryTriggerMatch;
exports.formatSessionMemory = formatSessionMemory;
exports.contextMemorySummaries = contextMemorySummaries;
exports.formatSourceRecord = formatSourceRecord;
exports.collectDirectSessionPage = collectDirectSessionPage;
exports.directSessionResult = directSessionResult;
exports.stabilizeMcpResultBytes = stabilizeMcpResultBytes;
exports.compactSourceDiagnostic = compactSourceDiagnostic;
exports.inferSourceId = inferSourceId;
exports.compactFilesEdited = compactFilesEdited;
exports.memorySessionPage = memorySessionPage;
exports.writeDiaryEntry = writeDiaryEntry;
exports.readDiaryEntries = readDiaryEntries;
exports.formatDiaryContent = formatDiaryContent;
exports.arrayOfStrings = arrayOfStrings;
exports.sanitizeToken = sanitizeToken;
exports.reconnectBrain = reconnectBrain;
exports.readBody = readBody;
exports.jsonResponse = jsonResponse;
exports.readMcpResource = readMcpResource;
exports.memoryRoutingPromptText = memoryRoutingPromptText;
exports.readMcpPrompt = readMcpPrompt;
exports.buildToolResourceLinks = buildToolResourceLinks;
exports.handleMcpMessage = handleMcpMessage;
exports.handleMcp = handleMcp;
