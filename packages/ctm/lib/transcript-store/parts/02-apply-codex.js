'use strict';
const S = require('../state');
const ensureTranscript = require('./01-ensure-transcript');
const path = require('path');
const { isPartRecordType, isMemdaProvider } = require('@memda/shared/transcript-record-type');



// The ingest-side artifact seam. The ingest lane never stores a tool row (state.omitToolRows),
// but the row's INPUT is exactly where an artifact reference lives, so every site that is about to drop
// one reports it to `state.onToolRow` FIRST. Nothing is materialized: the row is handed over, the caller
// keeps only the extracted refs, and the returned/output rows are unchanged. Absent the callback this is
// a no-op, so the walk stays byte-for-byte identical when the ledger is off.
//
// Each reported row carries `rowOrdinal`, a counter shared with the rows that ARE kept (stamped in
// `messagesFromEntry` below) so the consumer can attribute a dropped row to the turn of the nearest
// preceding kept row. Both use the same counter, and a turn boundary is always a RECORD boundary (a
// human prompt is its own record, never a tool row), so per-record ordering granularity is exact here.
function reportToolRows(state, rows) {
  if (!state || typeof state.onToolRow !== 'function') return;
  for (const row of rows) {
    if (!row) continue;
    state.rowOrdinal = Number(state.rowOrdinal || 0) + 1;
    state.onToolRow({ ...row, rowOrdinal: state.rowOrdinal });
  }
}

function hasSessionMessageRows(db) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get();
  } catch {
    return false;
  }
}

function ensureSessionMessageRowsCanonicalColumns(db) {
  if (!hasSessionMessageRows(db)) return false;
  for (const ddl of [
    "ALTER TABLE session_message_rows ADD COLUMN source_id TEXT DEFAULT ''",
    "ALTER TABLE session_message_rows ADD COLUMN source_path TEXT DEFAULT ''",
    "ALTER TABLE session_message_rows ADD COLUMN source_provider TEXT DEFAULT ''",
    'ALTER TABLE session_message_rows ADD COLUMN source_seq INTEGER DEFAULT 0',
    'ALTER TABLE session_message_rows ADD COLUMN byte_start INTEGER DEFAULT 0',
    'ALTER TABLE session_message_rows ADD COLUMN byte_end INTEGER DEFAULT 0',
    "ALTER TABLE session_message_rows ADD COLUMN event_hash TEXT DEFAULT ''",
    "ALTER TABLE session_message_rows ADD COLUMN message_uuid TEXT DEFAULT ''",
    "ALTER TABLE session_message_rows ADD COLUMN parent_uuid TEXT DEFAULT ''",
    'ALTER TABLE session_message_rows ADD COLUMN parser_version INTEGER DEFAULT 0',
    'ALTER TABLE session_message_rows ADD COLUMN content_overflow INTEGER NOT NULL DEFAULT 0',
  ]) {
    try { db.exec(ddl); } catch { /* column already exists */ }
  }
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_message_rows_message_uuid
        ON session_message_rows(ctm_session_id, message_uuid)
        WHERE message_uuid IS NOT NULL AND message_uuid != '';
      CREATE INDEX IF NOT EXISTS idx_session_message_rows_source
        ON session_message_rows(source_id, source_seq);
      CREATE INDEX IF NOT EXISTS idx_session_message_rows_event_hash
        ON session_message_rows(event_hash)
        WHERE event_hash IS NOT NULL AND event_hash != '';
    `);
  } catch {}
  return true;
}

function visibleTextFromClaudeContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'text' && block.text)
    .map(block => block.text)
    .join('\n')
    .trim();
}

// P0 read-pool OOM fix: bounded — see lib/regex-scan-bound.js. Was an unbounded
// `.replace(/…/g, …)` over the FULL raw entry text; a single giant (280MB+)
// pasted/tool-output turn let this one global replace flatten+scan the whole
// string and blow the read-pool worker's heap cap. `<system-reminder>` tags are
// always a provider-injected prefix near the start of the text, so bounding the
// scan is a no-op for every realistic message.
function cleanClaudeUserText(text) {
  const raw = String(text || '');
  // .trim() is ALSO a full-string scan that forces the same OOM-prone flatten as a
  // regex on a giant ConsString — bounded (boundedTrim) for the same reason as the
  // replace above.
  const withoutReminders = S.boundedTrim(S.boundedGlobalReplace(raw, /<system-reminder>[\s\S]*?<\/system-reminder>/g, ''));
  return withoutReminders || S.boundedTrim(raw);
}

// Cheap per-row token estimate (~4 chars/token). Feeds an incremental session
// total; exact provider-authoritative counts are recomputed on the live path.
function estimateRowTokens(text) {
  const len = String(text || '').length;
  return len ? Math.max(1, Math.ceil(len / 4)) : 0;
}

function codexMessagesFromEntry(entry, state = {}) {
  if (!entry || typeof entry !== 'object') return [];

  if (entry.type === 'event_msg' && entry.payload?.type === 'task_complete' && entry.payload.last_agent_message) {
    const message = S.normalizeTranscriptMessage({
      role: 'assistant',
      text: String(entry.payload.last_agent_message || '').trim(),
      timestamp: entry.timestamp || '',
      metadata: {
        finalSource: 'task_complete',
        providerEventType: 'task_complete',
        turnId: entry.payload.turn_id || '',
      },
      terminal: true,
    });
    if (message) applyCodexAssistantSemanticIdentity(message, state);
    return message ? [message] : [];
  }

  const msg = S.codexMessageFromEntry(entry);
  if (msg) {
    if (msg.role === 'user') {
      if (!state.codexUserDeduper) state.codexUserDeduper = S.createCodexUserDeduper();
      if (!state.codexUserDeduper.remember(msg.text, msg.timestamp)) {
        // Criterion 3: a Codex rollout echoes one user turn through two envelopes and the
        // deduper drops the second. That drop is correct for ordinary ingest and UNCHANGED here --
        // but it means this read cannot prove every equal user occurrence was seen, so record it.
        // Only the strict PROOF reread reads the flag; ordinary ingest output is identical.
        state.proofWindowDedupedUser = true;
        return [];
      }
    }
    const metadata = {
      ...(msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {}),
    };
    let terminal = msg.terminal;
    if (entry.type === 'response_item' && entry.payload?.type === 'message') {
      const payload = entry.payload || {};
      if (payload.id) metadata.providerMessageId = String(payload.id);
      if (payload.turn_id) metadata.turnId = String(payload.turn_id);
      if (payload.phase) metadata.phase = String(payload.phase);
      metadata.providerEventType = 'response_item.message';
      const phase = String(payload.phase || '').trim().toLowerCase();
      terminal = phase !== 'analysis' && phase !== 'commentary';
    }
    const message = S.normalizeTranscriptMessage({ ...msg, metadata, terminal });
    if (message) applyCodexAssistantSemanticIdentity(message, state);
    return message ? [message] : [];
  }

  if (!S.structuredCapture.structuredCaptureEnabled()) return [];
  const structured = S.codexStructuredMessageFromEntry(entry);
  const messages = Array.isArray(structured) ? structured : (structured ? [structured] : []);
  const rows = messages.map(S.normalizeTranscriptMessage).filter(Boolean);
  if (!state.omitToolRows) return rows;
  const kept = [];
  for (const row of rows) {
    if (S.TOOL_ROW_KINDS.has(row.metadata?.kind)) reportToolRows(state, [row]);
    else kept.push(row);
  }
  return kept;
}

function applyCodexAssistantSemanticIdentity(message, state = {}) {
  if (!message || String(message.role || '') !== 'assistant') return message;
  const semanticText = ensureTranscript.normalizedSemanticText(message.text);
  if (!semanticText) return message;
  if (!state.codexAssistantSemanticByText) state.codexAssistantSemanticByText = new Map();
  const textHash = ensureTranscript.sha1(semanticText);
  const ms = ensureTranscript.timestampMs(message.timestamp);
  const map = state.codexAssistantSemanticByText;
  const recent = map.get(textHash);
  const fallbackUuid = contentMessageUuid(message.role, message.timestamp, message.text);
  let semanticUuid = fallbackUuid;
  if (recent && ms != null && recent.timestampMs != null
      && Math.abs(ms - recent.timestampMs) <= S.CODEX_ASSISTANT_SEMANTIC_DEDUPE_WINDOW_MS) {
    semanticUuid = recent.uuid;
    message.metadata = {
      ...(message.metadata || {}),
      uuid: semanticUuid,
      semanticDuplicateOf: recent.uuid,
      semanticDuplicateWindowMs: S.CODEX_ASSISTANT_SEMANTIC_DEDUPE_WINDOW_MS,
    };
    return message;
  }
  message.metadata = {
    ...(message.metadata || {}),
    uuid: semanticUuid,
    semanticTextHash: textHash,
  };
  map.set(textHash, { uuid: semanticUuid, timestampMs: ms });
  return message;
}

// Cross-PASS semantic dedup for codex assistant finals. applyCodexAssistantSemanticIdentity only
// dedupes the response_item/task_complete twin pair within one parse pass (its map lives in
// per-pass state), but the twins sit ~60ms apart in the rollout — a near-realtime ingest tick or
// chunk/budget boundary that lands between them handed the second twin a fresh content uuid
// (contentMessageUuid hashes the timestamp, which differs) and INSERT OR IGNORE let it through: a
// permanent duplicate row that every rows-backed history compose then re-rendered (live session
// S01 — duplicated final blocks that a reflow healed only until the next compose-backed
// snapshot re-delivered them). Re-running the identity pass at APPLY time, seeded with the
// session's durable assistant tail, spans the boundary: a leading twin of this pass inherits the
// durable row's uuid and collides into UNIQUE(ctm_session_id, message_uuid). Deterministic no-op
// for everything else — non-duplicates recompute the exact uuid the parse pass already stamped.
function applyCodexSemanticIdentityAcrossPasses(db, ctmSessionId, messages) {
  const state = { codexAssistantSemanticByText: new Map() };
  try {
    const tail = db.prepare(`
      SELECT text, timestamp, message_uuid FROM session_message_rows
       WHERE ctm_session_id = ? AND role = 'assistant'
       ORDER BY message_index DESC LIMIT 4
    `).all(ctmSessionId);
    for (const row of tail.reverse()) { // ascending, so the newest row wins a semantic-hash tie
      const semanticText = ensureTranscript.normalizedSemanticText(row.text);
      const uuid = String(row.message_uuid || '');
      if (!semanticText || !uuid) continue;
      state.codexAssistantSemanticByText.set(ensureTranscript.sha1(semanticText), { uuid, timestampMs: ensureTranscript.timestampMs(row.timestamp) });
    }
  } catch { /* rows table absent — the in-pass dedup still applies */ }
  for (const message of messages) applyCodexAssistantSemanticIdentity(message, state);
}

function messagesFromEntry(entry, provider, state = {}) {
  if (!entry || typeof entry !== 'object') return [];
  let messages;
  if (provider === 'codex') messages = codexMessagesFromEntry(entry, state);
  else if (provider === 'claude') messages = claudeMessagesFromEntry(entry, state);
  else {
    const message = messageFromEntry(entry, provider, state);
    messages = message ? [message] : [];
  }
  return messages.map((message, sourceBlockIndex) => {
    state.rowOrdinal = Number(state.rowOrdinal || 0) + 1; // shared with reportToolRows
    return { ...message, sourceBlockIndex, rowOrdinal: state.rowOrdinal };
  });
}

function shouldDropInheritedClaudeEntry(entry, state = {}) {
  const sourceFile = String(state.sourceFile || '');
  const fileSessionId = S.claudeFileSessionId(sourceFile);
  const entrySessionId = String(entry?.sessionId || '');
  if (!fileSessionId || !entrySessionId || entrySessionId === fileSessionId) return false;
  const fileDir = path.dirname(sourceFile);
  if (!state.ownerOnDisk) state.ownerOnDisk = new Map();
  if (!state.ownerOnDisk.has(entrySessionId)) {
    // An archived owner is still an owner, so the inherited prefix is dropped rather than imported twice.
    state.ownerOnDisk.set(entrySessionId, S.transcriptSource.statTranscriptSync(path.join(fileDir, `${entrySessionId}.jsonl`)).exists);
  }
  return !!state.ownerOnDisk.get(entrySessionId);
}

function claudeMessagesFromEntry(entry, state = {}) {
  if (!entry || typeof entry !== 'object') return [];
  const queued = S.claudeQueuedPromptEntry(entry);
  if (queued) entry = queued;
  if (shouldDropInheritedClaudeEntry(entry, state)) return [];

  // A `custom-title`/`ai-title` record produces no rows, but CTM is already reading
  // every record here — keep the last non-inherited one of each kind so ingestJsonlFile can apply
  // it (lib/agent-title-apply.js). Last wins; an ai-title never clears a custom-title.
  const titleSignal = S.extractTitleSignalFromRecord(entry);
  if (titleSignal.userTitle || titleSignal.providerTitle) {
    if (!state.agentTitleSignals) state.agentTitleSignals = {};
    if (titleSignal.userTitle) state.agentTitleSignals.customTitle = titleSignal.userTitle;
    else state.agentTitleSignals.aiTitle = titleSignal.providerTitle;
  }

  if (entry.type === 'system' && entry.subtype === 'compact_boundary'
      && S.structuredCapture.structuredCaptureEnabled()) {
    const compactMeta = entry.compactMetadata || {};
    return [S.structuredCapture.compactBoundaryMessage({
      provider: 'claude',
      trigger: compactMeta.trigger,
      preTokens: Number(compactMeta.preTokens),
      logicalParentUuid: entry.logicalParentUuid,
      timestamp: entry.timestamp || '',
    })];
  }

  if (entry.type === 'user' && entry.message?.role === 'user') {
    const content = entry.message.content;
    const captureOn = S.structuredCapture.structuredCaptureEnabled();
    const isToolResult = Array.isArray(content) && content.some(block => block && block.type === 'tool_result');
    let text = visibleTextFromClaudeContent(content);
    text = isToolResult ? text : cleanClaudeUserText(text);

    if (captureOn && (entry.isCompactSummary || entry.isVisibleInTranscriptOnly)) {
      text = S.normalizeVisibleText(text);
      return text ? [S.structuredCapture.compactSummaryMessage({ provider: 'claude', text, timestamp: entry.timestamp || '' })] : [];
    }

    if (captureOn && isToolResult) {
      const resultBlocks = content.filter(block => block && block.type === 'tool_result');
      const tur = resultBlocks.length === 1 && entry.toolUseResult && typeof entry.toolUseResult === 'object'
        ? entry.toolUseResult : null;
      const rows = resultBlocks.map((block) => {
        const blockText = typeof block.content === 'string' ? block.content
          : Array.isArray(block.content)
            ? block.content.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n')
            : '';
        return S.structuredCapture.toolResultMessage({
          provider: 'claude',
          callId: block.tool_use_id,
          output: blockText || (tur && typeof tur.stdout === 'string' ? tur.stdout : ''),
          isError: block.is_error === true,
          filePath: tur ? (tur.filePath || tur.file_path) : undefined,
          durationMs: tur ? Number(tur.durationMs) : undefined,
          structuredPatch: tur ? tur.structuredPatch : undefined,
          timestamp: entry.timestamp || '',
        });
      }).filter(Boolean);
      // The ingest lane stores no tool row, so report it before the drop.
      if (state.omitToolRows) { reportToolRows(state, rows); return []; }
      return rows;
    }
    if (isToolResult && state.omitToolRows) return [];

    text = S.normalizeVisibleText(text);
    if (!text) return [];
    // A tool_result masquerading as a user row is NOT a prompt: with structured
    // capture off it reaches this branch as a role-system row with no provenance
    // (never a turn). The ingest lane never gets here (omitToolRows above).
    if (isToolResult) {
      return [{
        role: 'system',
        text,
        timestamp: entry.timestamp || '',
        metadata: {
          uuid: entry.uuid || '',
          cwd: entry.cwd || '',
          gitBranch: entry.gitBranch || '',
        },
      }];
    }
    // Classify once, here. Non-human user rows become typed context
    // (kind context_note downstream); only the image echo and a row that is
    // nothing but <system-reminder> blocks are dropped. Task notifications ARE
    // user rows — they are not tool results and must not be rewritten.
    const prov = S.classifyUserProvenance({
      provider: 'claude', entry, text, metadata: { sourceKind: state.sourceKind },
    });
    if (prov.reason === 'image_echo' || prov.reason === 'system_reminder_only') return [];
    const isSubagentTask = state.sourceKind === 'subagent';
    return [{
      role: 'user',
      text,
      provenance: prov.provenance,
      timestamp: entry.timestamp || '',
      metadata: {
        uuid: entry.uuid || '',
        cwd: entry.cwd || '',
        gitBranch: entry.gitBranch || '',
        provenance: prov.provenance,
        provenanceReason: prov.reason,
        provenanceFrom: prov.from,
        ...(isSubagentTask ? { sourceKind: 'subagent', originalRole: 'user', promptKind: 'subagent', roleLabel: 'Subagent prompt', agentLabel: 'Subagent prompt' } : {}),
      },
    }];
  }

  if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
    const content = entry.message.content;
    const hasToolUse = Array.isArray(content)
      && content.some((block) => block && block.type === 'tool_use');
    if (!Array.isArray(content)) {
      const text = S.normalizeVisibleText(visibleTextFromClaudeContent(content));
      return text ? [{
        role: 'assistant',
        text,
        timestamp: entry.timestamp || '',
        parentUuid: entry.parentUuid || '',
        terminal: !hasToolUse,
        metadata: { parentUuid: entry.parentUuid || '', model: entry.message.model || entry.model || '' },
      }] : [];
    }
    if (!S.structuredCapture.structuredCaptureEnabled()) {
      const text = S.normalizeVisibleText(visibleTextFromClaudeContent(content));
      return text ? [{
        role: 'assistant',
        text,
        timestamp: entry.timestamp || '',
        parentUuid: entry.parentUuid || '',
        terminal: !hasToolUse,
        metadata: { parentUuid: entry.parentUuid || '', model: entry.message.model || entry.model || '' },
      }] : [];
    }

    const run = [];
    const textParts = [];
    let textInsertIndex = -1;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text) {
        if (textInsertIndex === -1) textInsertIndex = run.length;
        textParts.push(block.text);
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        // An empty/redacted thinking block still records that the model
        // reasoned and that we may not show it. Dropping it (the old
        // `&& (block.thinking || block.text)` guard) is what made a long
        // agentic turn look like it thought about nothing.
        //
        // redacted_thinking carries text we are NOT allowed to surface, so its
        // text is discarded here rather than passed along: reasoningMessage
        // only takes its encrypted branch when the text is empty, so passing
        // the redacted body would produce a plain '[Reasoning]\n<body>' row
        // and leak it as assistant_reasoning.
        const hidden = block.type === 'redacted_thinking';
        const reasoningText = hidden ? '' : (block.thinking || block.text || '');
        run.push(S.structuredCapture.reasoningMessage({
          provider: 'claude',
          text: reasoningText,
          encrypted: hidden || !reasoningText,
          timestamp: entry.timestamp || '',
        }));
      } else if (block.type === 'tool_use') {
        const toolRow = S.structuredCapture.toolCallMessage({
          provider: 'claude',
          tool: block.name,
          callId: block.id,
          args: block.input,
          timestamp: entry.timestamp || '',
        });
        // Report the tool call before the ingest lane drops it.
        if (state.omitToolRows) reportToolRows(state, [toolRow]);
        else run.push(toolRow);
      }
    }
    if (textParts.length) {
      const text = S.normalizeVisibleText(textParts.join('\n'));
      const msg = {
        role: 'assistant',
        text,
        timestamp: entry.timestamp || '',
        parentUuid: entry.parentUuid || '',
        terminal: !hasToolUse,
      };
      const usage = S._usageMetadata(entry.message.usage);
      const model = typeof entry.message.model === 'string' ? entry.message.model : '';
      if (usage || model || entry.parentUuid) {
        msg.metadata = {};
        if (entry.parentUuid) msg.metadata.parentUuid = entry.parentUuid;
        if (usage) msg.metadata.usage = usage;
        if (model) msg.metadata.model = model;
      }
      run.splice(textInsertIndex === -1 ? run.length : textInsertIndex, 0, msg);
    }
    return run.filter(Boolean);
  }

  const message = messageFromEntry(entry, 'claude', state);
  return message ? [message] : [];
}

function messageFromEntry(entry, provider, state = {}) {
  if (!entry || typeof entry !== 'object') return null;

  if (provider === 'codex') {
    const messages = codexMessagesFromEntry(entry, state);
    return messages.length ? messages[0] : null;
  }

  if (entry.type === 'user' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
    const text = S.normalizeVisibleText(entry.content.trim());
    // Memda chat rows are typed by the composer that wrote them: always human.
    return text ? { role: 'user', text, provenance: 'human', timestamp: entry.timestamp || '', metadata: { provenance: 'human' } } : null;
  }

  if (entry.type === 'assistant' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
    const text = S.normalizeVisibleText(entry.content.trim());
    return text ? { role: 'assistant', text, timestamp: entry.timestamp || '', metadata: {} } : null;
  }

  if (isPartRecordType(entry.type)) {
    const data = entry.data || {};
    if (state.omitToolRows && (entry.partType === 'tool_call' || entry.partType === 'tool_result')) {
      // A Memda part record names its tool input on `data.input` (lib/memda-row-history.js:434).
      reportToolRows(state, [{
        role: 'system',
        text: entry.partType === 'tool_call' ? `[Tool: ${data.name || 'tool'}]` : `[Tool result: ${data.name || 'tool'}]`,
        timestamp: entry.timestamp || '',
        metadata: {
          kind: entry.partType, tool: data.name || '', callId: data.id || '',
          argsPreview: data.input, filePath: data.filePath || data.path,
        },
      }]);
      return null;
    }
    let text = '';
    if (entry.partType === 'tool_call') text = `[Tool: ${data.name || 'tool'}]`;
    else if (entry.partType === 'tool_result') text = `[Tool result: ${data.name || 'tool'}]`;
    else if (entry.partType === 'artifact') text = artifactText(data);
    else if (entry.partType === 'capability_routed') text = capabilityRouteText(data);
    else if (entry.partType === 'error') text = `[Memda error] ${data.message || ''}`.trim();
    else if (entry.partType === 'cancelled') text = '[Memda cancelled]';
    return text ? { role: 'system', text, timestamp: entry.timestamp || '', metadata: { partType: entry.partType || '', providerError: data.providerError || null, code: data.code || null } } : null;
  }

  if (entry.type === 'user' && entry.message?.role === 'user') {
    const content = entry.message.content;
    const isToolResult = Array.isArray(content) && content.some(block => block && block.type === 'tool_result');
    if (isToolResult && state.omitToolRows) {
      // Same rows the structured-capture branch above builds, reported instead of dropped.
      reportToolRows(state, content.filter(block => block && block.type === 'tool_result').map((block) => S.structuredCapture.toolResultMessage({
        provider: 'claude',
        callId: block.tool_use_id,
        output: typeof block.content === 'string' ? block.content
          : (Array.isArray(block.content) ? block.content.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n') : ''),
        isError: block.is_error === true,
        timestamp: entry.timestamp || '',
      })).filter(Boolean));
      return null;
    }
    let text = visibleTextFromClaudeContent(content);
    text = isToolResult ? text : cleanClaudeUserText(text);
    text = S.normalizeVisibleText(text);
    if (!text) return null;
    const prov = S.classifyUserProvenance({
      provider: 'claude', entry, text, metadata: { sourceKind: state.sourceKind },
    });
    if (!isToolResult && (prov.reason === 'image_echo' || prov.reason === 'system_reminder_only')) return null;
    const isSubagentTask = !isToolResult && state.sourceKind === 'subagent';
    return {
      role: isToolResult ? 'system' : 'user',
      text,
      ...(isToolResult ? {} : { provenance: prov.provenance }),
      timestamp: entry.timestamp || '',
      metadata: {
        uuid: entry.uuid || '',
        cwd: entry.cwd || '',
        gitBranch: entry.gitBranch || '',
        ...(isToolResult ? {} : {
          provenance: prov.provenance,
          provenanceReason: prov.reason,
          provenanceFrom: prov.from,
        }),
        ...(isSubagentTask ? { sourceKind: 'subagent', originalRole: 'user', promptKind: 'subagent', roleLabel: 'Subagent prompt', agentLabel: 'Subagent prompt' } : {}),
      },
    };
  }

  if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
    const hasToolUse = Array.isArray(entry.message.content)
      && entry.message.content.some((block) => block && block.type === 'tool_use');
    const text = S.normalizeVisibleText(visibleTextFromClaudeContent(entry.message.content));
    if (!text) return null;
    return {
      role: 'assistant',
      text,
      timestamp: entry.timestamp || '',
      terminal: !hasToolUse,
      metadata: { parentUuid: entry.parentUuid || '', model: entry.message.model || entry.model || '' },
    };
  }

  return null;
}

function artifactText(data = {}) {
  const artifact = data.artifact || {};
  const kind = artifact.kind || data.type || 'artifact';
  const label = artifact.path || artifact.originalPath || artifact.artifactId || '';
  const bits = [`[Artifact: ${kind}]`];
  if (artifact.bytes) bits.push(`${artifact.bytes} bytes`);
  if (artifact.metadata?.page_count) bits.push(`${artifact.metadata.page_count} pages`);
  if (label) bits.push(label);
  return bits.join(' ');
}

function capabilityRouteText(data = {}) {
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities : [];
  if (!capabilities.length) return '';
  const names = capabilities.map((capability) => capability.id || capability.label).filter(Boolean);
  return names.length ? `[Memda capability routes] ${names.join(', ')}` : '';
}

function eventHash(agentSessionId, message) {
  return ensureTranscript.sha1([
    agentSessionId,
    message.role || '',
    message.timestamp || '',
    message.text || '',
  ].join('\0'));
}

function canonicalRowMessage(message, filePath) {
  const metadata = { ...(message.metadata || {}) };
  const sourceKind = metadata.sourceKind || (ensureTranscript.isSubagentTranscriptPath(filePath) ? 'subagent' : '');
  let role = message.role;
  if (sourceKind === 'subagent') {
    metadata.sourceKind = 'subagent';
    if (role === 'user') {
      metadata.originalRole = metadata.originalRole || 'user';
      metadata.promptKind = metadata.promptKind || 'subagent';
      metadata.agentLabel = metadata.agentLabel || 'Subagent prompt';
      metadata.roleLabel = metadata.roleLabel || 'Subagent prompt';
      role = 'system';
    } else if (role === 'assistant') {
      metadata.agentLabel = metadata.agentLabel || 'Subagent';
      metadata.roleLabel = metadata.roleLabel || 'Subagent';
    }
  }
  return { ...message, role, metadata };
}

function sessionRowMeta(message) {
  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const carry = { tcol: 1 };
  if (message.parentUuid) carry.parentUuid = message.parentUuid;
  if (Object.keys(metadata).length) carry.metadata = metadata;
  return JSON.stringify(carry);
}

// The content-only message identity for providerless (Codex) rows: role + timestamp + text hash.
// Exported so the one-time dedup migration (bin/dedup-session-message-rows.js) computes the SAME
// uuid it will store, so post-migration survivors dedup against future re-copies. Keep in sync.
function contentMessageUuid(role, timestamp, text) {
  return ensureTranscript.sha1([
    String(role || ''),
    String(timestamp || ''),
    ensureTranscript.sha1(String(text || '')),
  ].join('\0'));
}

function stableMessageUuid({ message }) {
  const meta = message.metadata || {};
  const providerUuid = String(meta.uuid || message.uuid || '').trim();
  if (providerUuid) return providerUuid;
  // Providerless messages (Codex rollouts) carry no native uuid. Derive one from message CONTENT
  // only — role + timestamp + text — NOT the rollout id or byte offsets. WHY: a resumed Codex
  // session re-copies the entire prior conversation into each new rollout file, and the same
  // message lands at DIFFERENT byte offsets (and under a different agent_session_id) in each copy.
  // The old position/rollout-derived uuid was therefore fresh on every copy, so the partial
  // UNIQUE(ctm_session_id, message_uuid) index never deduped re-copies and INSERT OR IGNORE let
  // them through — the mechanism behind a single session reaching 1.6M rows (~150 forward-copies of
  // ~500 messages). transcript_events already dedups this way via its content-only event_hash and
  // stayed ~180x smaller for the same session. A content uuid makes re-copies collide so
  // INSERT OR IGNORE rejects them; the unique index is already scoped per ctm_session_id, and
  // message_index only advances on a real insert (no gaps from ignored rows). Legitimately repeated
  // prompts survive — distinct sends carry distinct timestamps.
  return contentMessageUuid(message.role, message.timestamp, message.text);
}
exports.hasSessionMessageRows = hasSessionMessageRows;
exports.ensureSessionMessageRowsCanonicalColumns = ensureSessionMessageRowsCanonicalColumns;
exports.visibleTextFromClaudeContent = visibleTextFromClaudeContent;
exports.cleanClaudeUserText = cleanClaudeUserText;
exports.estimateRowTokens = estimateRowTokens;
exports.codexMessagesFromEntry = codexMessagesFromEntry;
exports.applyCodexAssistantSemanticIdentity = applyCodexAssistantSemanticIdentity;
exports.applyCodexSemanticIdentityAcrossPasses = applyCodexSemanticIdentityAcrossPasses;
exports.messagesFromEntry = messagesFromEntry;
exports.shouldDropInheritedClaudeEntry = shouldDropInheritedClaudeEntry;
exports.claudeMessagesFromEntry = claudeMessagesFromEntry;
exports.messageFromEntry = messageFromEntry;
exports.artifactText = artifactText;
exports.capabilityRouteText = capabilityRouteText;
exports.eventHash = eventHash;
exports.canonicalRowMessage = canonicalRowMessage;
exports.sessionRowMeta = sessionRowMeta;
exports.contentMessageUuid = contentMessageUuid;
exports.stableMessageUuid = stableMessageUuid;
