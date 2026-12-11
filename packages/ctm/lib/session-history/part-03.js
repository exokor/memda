// @a4-section session-history/part-03 -- moved verbatim from ../session-history.js (V lines 1381-2114) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let DEFAULT_CODEX_LOOKBACK_SEC, DEFAULT_CODEX_MAX_DELAY_SEC, StringDecoder, _codexRolloutRowWithFileInfo,
  _readCodexRolloutMetadata, codexMessageFromEntry, codexPaths, codexRolloutIdFromPath,
  codexSessionLineageFromPayload, createCodexPromptAudit, createCodexUserDeduper, extractTitleSignalFromRecord,
  findCodexSessionFiles, findCodexStateRolloutPath, findCodexThreadForSession, fs, getCodexThreadById,
  homeDirectory, isCodexRolloutCandidateName, normalizeCodexUserDeduper, parseSessionStartMs, path,
  recordCodexPromptAudit, structuredCapture, summarizeCodexPromptAudit, transcriptSource,
  unwrapCodexChunkedToolOutput;
srv.$mirrors({
  DEFAULT_CODEX_LOOKBACK_SEC: (v) => { DEFAULT_CODEX_LOOKBACK_SEC = v; },
  DEFAULT_CODEX_MAX_DELAY_SEC: (v) => { DEFAULT_CODEX_MAX_DELAY_SEC = v; },
  StringDecoder: (v) => { StringDecoder = v; },
  _codexRolloutRowWithFileInfo: (v) => { _codexRolloutRowWithFileInfo = v; },
  _readCodexRolloutMetadata: (v) => { _readCodexRolloutMetadata = v; },
  codexMessageFromEntry: (v) => { codexMessageFromEntry = v; }, codexPaths: (v) => { codexPaths = v; },
  codexRolloutIdFromPath: (v) => { codexRolloutIdFromPath = v; },
  codexSessionLineageFromPayload: (v) => { codexSessionLineageFromPayload = v; },
  createCodexPromptAudit: (v) => { createCodexPromptAudit = v; },
  createCodexUserDeduper: (v) => { createCodexUserDeduper = v; },
  extractTitleSignalFromRecord: (v) => { extractTitleSignalFromRecord = v; },
  findCodexSessionFiles: (v) => { findCodexSessionFiles = v; },
  findCodexStateRolloutPath: (v) => { findCodexStateRolloutPath = v; },
  findCodexThreadForSession: (v) => { findCodexThreadForSession = v; }, fs: (v) => { fs = v; },
  getCodexThreadById: (v) => { getCodexThreadById = v; }, homeDirectory: (v) => { homeDirectory = v; },
  isCodexRolloutCandidateName: (v) => { isCodexRolloutCandidateName = v; },
  normalizeCodexUserDeduper: (v) => { normalizeCodexUserDeduper = v; },
  parseSessionStartMs: (v) => { parseSessionStartMs = v; }, path: (v) => { path = v; },
  recordCodexPromptAudit: (v) => { recordCodexPromptAudit = v; },
  structuredCapture: (v) => { structuredCapture = v; },
  summarizeCodexPromptAudit: (v) => { summarizeCodexPromptAudit = v; },
  transcriptSource: (v) => { transcriptSource = v; },
  unwrapCodexChunkedToolOutput: (v) => { unwrapCodexChunkedToolOutput = v; },
});
// @a4-prelude-end

// Structured capture for Codex rollout items the legacy text parser drops:
// reasoning, function/tool/shell calls + outputs, apply_patch, web search,
// and compaction markers. Returns ONE message, an ARRAY of messages, or null.
// Kept separate from codexMessageFromEntry on purpose — session-stream,
// transcript-store, and relink-audit consume that function directly and must
// keep their user/assistant-only behavior. Only appendCodexEntryMessage (the
// conversation parse path) consults this.
function codexStructuredMessageFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const timestamp = entry.timestamp || '';

  if (entry.type === 'compacted') {
    const out = [structuredCapture.compactBoundaryMessage({ provider: 'codex', timestamp })];
    const summaryText = typeof entry.payload?.message === 'string' ? entry.payload.message.trim() : '';
    if (summaryText) {
      out.push(structuredCapture.compactSummaryMessage({ provider: 'codex', text: summaryText, timestamp }));
    }
    return out;
  }

  if (entry.type !== 'response_item' || !entry.payload || typeof entry.payload !== 'object') return null;
  const p = entry.payload;

  switch (p.type) {
    case 'reasoning': {
      const blockText = (blocks) => Array.isArray(blocks)
        ? blocks.filter((b) => b && typeof b.text === 'string' && b.text).map((b) => b.text).join('\n')
        : '';
      const text = (blockText(p.summary) || blockText(p.content) || '').trim();
      if (text) return structuredCapture.reasoningMessage({ provider: 'codex', text, timestamp });
      if (p.encrypted_content) return structuredCapture.reasoningMessage({ provider: 'codex', encrypted: true, timestamp });
      return null;
    }
    case 'function_call': {
      const name = String(p.name || '').trim();
      let parsedArgs = null;
      if (typeof p.arguments === 'string') { try { parsedArgs = JSON.parse(p.arguments); } catch { /* expected: codex function_call arguments are frequently truncated/partial JSON in a rollout; an unparseable envelope just leaves parsedArgs null so the call degrades to a generic toolCallMessage instead of dropping the tool call */ } }
      else if (p.arguments && typeof p.arguments === 'object') parsedArgs = p.arguments;
      const patch = structuredCapture.detectApplyPatch({
        name,
        argumentsJson: p.arguments,
        command: parsedArgs && parsedArgs.command,
      });
      if (patch) {
        return structuredCapture.patchMessage({
          provider: 'codex', patchText: patch.patchText, files: patch.files, callId: p.call_id, timestamp,
        });
      }
      if ((name === 'shell' || name === 'container.exec' || name === 'exec_command')
          && parsedArgs && parsedArgs.command) {
        return structuredCapture.shellMessage({ provider: 'codex', command: parsedArgs.command, callId: p.call_id, timestamp });
      }
      return structuredCapture.toolCallMessage({ provider: 'codex', tool: name || 'tool', callId: p.call_id, args: p.arguments, timestamp });
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      let outputText = typeof p.output === 'string' ? p.output
        : (p.output != null ? JSON.stringify(p.output) : '');
      let exitCode;
      let durationMs;
      if (outputText.startsWith('{')) {
        // Shell outputs arrive as a JSON envelope: {"output", "metadata": {"exit_code", "duration_seconds"}}
        try {
          const parsed = JSON.parse(outputText);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.output === 'string') outputText = parsed.output;
            const md = parsed.metadata || {};
            if (Number.isFinite(Number(md.exit_code))) exitCode = Number(md.exit_code);
            if (Number.isFinite(Number(md.duration_seconds))) durationMs = Math.round(Number(md.duration_seconds) * 1000);
          }
        } catch { /* expected: the shell-output JSON envelope is optional enrichment (exit_code/duration); a non-JSON or malformed body is kept verbatim as outputText, so a parse failure must not drop the tool result */ }
      } else {
        // Codex exec tool returns a plain-text envelope (`Chunk ID:…/Wall time:…/Process…/Output:\n<payload>`).
        // Codex's TUI strips it; strip it here too so the rollout-history compose doesn't render the raw
        // wrapper noise (which otherwise reverts the good live frame on every boundary serialize).
        const unwrapped = unwrapCodexChunkedToolOutput(outputText);
        if (unwrapped) {
          outputText = unwrapped.output;
          if (exitCode == null && Number.isFinite(unwrapped.exitCode)) exitCode = unwrapped.exitCode;
        }
      }
      return structuredCapture.toolResultMessage({
        provider: 'codex', callId: p.call_id, output: outputText, exitCode, durationMs, timestamp,
      });
    }
    case 'local_shell_call': {
      const action = p.action || {};
      const command = Array.isArray(action.command) ? action.command : [];
      const patch = structuredCapture.detectApplyPatch({ command });
      if (patch) {
        return structuredCapture.patchMessage({
          provider: 'codex', patchText: patch.patchText, files: patch.files, callId: p.call_id, timestamp,
        });
      }
      return structuredCapture.shellMessage({ provider: 'codex', command, callId: p.call_id, timestamp });
    }
    case 'custom_tool_call': {
      const name = String(p.name || '').trim();
      const patch = structuredCapture.detectApplyPatch({ name, input: p.input });
      if (patch) {
        return structuredCapture.patchMessage({
          provider: 'codex', patchText: patch.patchText, files: patch.files, callId: p.call_id, timestamp,
        });
      }
      return structuredCapture.toolCallMessage({ provider: 'codex', tool: name || 'tool', callId: p.call_id, args: p.input, timestamp });
    }
    case 'web_search_call': {
      const action = p.action || {};
      const query = String(action.query || p.query || '').trim();
      return structuredCapture.webSearchMessage({ provider: 'codex', query: query || 'web search', timestamp });
    }
    default:
      return null;
  }
}

function codexSessionMetaFromEntry(entry) {
  if (!entry || entry.type !== 'session_meta') return null;
  const payload = entry.payload || {};
  const lineage = codexSessionLineageFromPayload(payload);
  return {
    id: payload.id || '',
    cwd: payload.cwd || '',
    model: payload.model || payload.model_id || '',
    model_provider: payload.model_provider || '',
    git_branch: payload.git_branch || '',
    timestamp: payload.timestamp || entry.timestamp || '',
    source: lineage.source,
    thread_source: lineage.thread_source,
    parent_agent_session_id: lineage.parent_agent_session_id,
    parent_thread_id: lineage.parent_thread_id,
    agent_nickname: lineage.agent_nickname,
    agent_role: lineage.agent_role,
  };
}

function appendCodexEntryMessage(entry, messages, seenUsers) {
  if (!entry || typeof entry !== 'object') return false;
  const msg = codexMessageFromEntry(entry);
  if (!msg) {
    // Structured capture: items the text parser drops (reasoning, tool/shell
    // calls + outputs, patches, web search, compaction). role:'system' rows —
    // the user echo deduper does not apply.
    if (!structuredCapture.structuredCaptureEnabled()) return false;
    const structured = codexStructuredMessageFromEntry(entry);
    if (!structured) return false;
    for (const m of Array.isArray(structured) ? structured : [structured]) messages.push(m);
    return true;
  }
  if (msg.role === 'user') {
    const deduper = normalizeCodexUserDeduper(seenUsers);
    if (!deduper.remember(msg.text, msg.timestamp)) return false;
  }
  messages.push(msg);
  return true;
}

function parseCodexJsonlRecord(line, messages, state) {
  if (!line || !line.trim()) return { valid: true, messageAdded: false };
  let entry;
  try { entry = JSON.parse(line); } catch { return { valid: false, messageAdded: false }; }
  if (!entry || typeof entry !== 'object') return { valid: false, messageAdded: false };
  const titleSignal = extractTitleSignalFromRecord(entry);
  if (titleSignal.providerTitle || titleSignal.userTitle) {
    state.sessionMeta = state.sessionMeta || {};
    if (titleSignal.userTitle) {
      state.sessionMeta.title = titleSignal.userTitle;
      state.sessionMeta.custom_title = titleSignal.userTitle;
      state.sessionMeta.title_source = 'user';
    } else if (!state.sessionMeta.custom_title) {
      state.sessionMeta.title = titleSignal.providerTitle;
      state.sessionMeta.provider_title = titleSignal.providerTitle;
      state.sessionMeta.title_source = 'provider_title';
    }
  }
  if (!state.sessionMeta) {
    const meta = codexSessionMetaFromEntry(entry);
    if (meta?.id) state.sessionMeta = meta;
  } else if (!state.sessionMeta.id) {
    const meta = codexSessionMetaFromEntry(entry);
    if (meta?.id) state.sessionMeta = { ...meta, ...state.sessionMeta };
  }
  const messageAdded = appendCodexEntryMessage(entry, messages, state.seenUsers);
  if (state.audit) recordCodexPromptAudit(state.audit, entry, messageAdded ? messages[messages.length - 1] : null);
  return { valid: true, messageAdded };
}

function parseCodexJsonlLine(line, messages, state) {
  return parseCodexJsonlRecord(line, messages, state).messageAdded;
}

function parseCodexJsonlIntoMessages(content, messages, options = {}) {
  const raw = String(content || '');
  const state = {
    seenUsers: normalizeCodexUserDeduper(options.codexUserDeduper || options.seenUsers),
    sessionMeta: null,
    audit: createCodexPromptAudit(),
  };
  const before = messages.length;
  let linesRead = 0;
  let completeBytesRead = 0;

  let start = 0;
  while (start < raw.length) {
    const end = raw.indexOf('\n', start);
    if (end === -1) {
      const line = raw.slice(start);
      if (line) {
        linesRead++;
        const parsed = parseCodexJsonlRecord(line, messages, state);
        if (parsed.valid) completeBytesRead += Buffer.byteLength(line);
      }
      break;
    }
    const line = raw.slice(start, end);
    completeBytesRead += Buffer.byteLength(line) + 1;
    if (line) {
      linesRead++;
      parseCodexJsonlRecord(line, messages, state);
    }
    start = end + 1;
  }

  return {
    bytesRead: Buffer.byteLength(raw),
    completeBytesRead,
    linesRead,
    messagesAdded: messages.length - before,
    sessionMeta: state.sessionMeta,
    audit: summarizeCodexPromptAudit(state.audit),
  };
}

function parseCodexJsonlFileIntoMessages(filePath, messages, options = {}) {
  const state = {
    seenUsers: normalizeCodexUserDeduper(options.codexUserDeduper || options.seenUsers),
    sessionMeta: null,
    audit: createCodexPromptAudit(),
  };
  const before = messages.length;
  const chunkSize = options.chunkSize || 1024 * 1024;
  const decoder = new StringDecoder('utf8');
  let bytesReadTotal = 0;
  let completeBytesRead = 0;
  let linesRead = 0;
  let partial = '';

  for (const chunk of transcriptSource.readTranscriptChunksSync(filePath, chunkSize)) {
    const bytesRead = chunk.length;
    bytesReadTotal += bytesRead;
    const text = partial + decoder.write(chunk);
    let start = 0;
    while (true) {
      const end = text.indexOf('\n', start);
      if (end === -1) break;
      const line = text.slice(start, end);
      completeBytesRead += Buffer.byteLength(line) + 1;
      if (line) {
        linesRead++;
        parseCodexJsonlRecord(line, messages, state);
      }
      start = end + 1;
    }
    partial = text.slice(start);
  }
  const tail = decoder.end();
  if (tail) partial += tail;
  // Do not import/checkpoint a final newline-less record. Codex writes JSONL while a
  // process is live; the only durable record boundary is '\n'.

  return {
    bytesRead: bytesReadTotal,
    completeBytesRead,
    linesRead,
    messagesAdded: messages.length - before,
    sessionMeta: state.sessionMeta,
    audit: summarizeCodexPromptAudit(state.audit),
  };
}

async function parseCodexJsonlFileIntoMessagesAsync(filePath, messages, options = {}) {
  const state = {
    seenUsers: normalizeCodexUserDeduper(options.codexUserDeduper || options.seenUsers),
    sessionMeta: null,
    audit: createCodexPromptAudit(),
  };
  const before = messages.length;
  const chunkSize = options.chunkSize || 1024 * 1024;
  const yieldAfterMs = Math.max(5, Number(options.yieldAfterMs || 25));
  const decoder = new StringDecoder('utf8');
  let bytesReadTotal = 0;
  let completeBytesRead = 0;
  let linesRead = 0;
  let partial = '';
  let lastYieldAt = Date.now();

  async function maybeYield() {
    if (Date.now() - lastYieldAt < yieldAfterMs) return;
    await new Promise((resolve) => setImmediate(resolve));
    lastYieldAt = Date.now();
  }

  // Incremental tail import: start reading at the previously-imported byte offset instead of 0.
  // prevFileSize is always a record boundary (it's a prior completeBytesRead), so no partial line.
  // Each read transfers buf.length (1 MiB) ≤ INT32_MAX, so a multi-GB delta can never overflow
  // fs.read's Int32 `length` arg (which aborts the process), and we never hold it as one string.
  const startAt = Math.max(0, Math.floor(Number(options.startOffset) || 0));
  for await (const chunk of transcriptSource.createTranscriptReadStream(filePath, { start: startAt, highWaterMark: chunkSize })) {
    const bytesRead = chunk.length;
    bytesReadTotal += bytesRead;
    const text = partial + decoder.write(chunk);
    let start = 0;
    while (true) {
      const end = text.indexOf('\n', start);
      if (end === -1) break;
      const line = text.slice(start, end);
      completeBytesRead += Buffer.byteLength(line) + 1;
      if (line) {
        linesRead++;
        parseCodexJsonlRecord(line, messages, state);
      }
      start = end + 1;
    }
    partial = text.slice(start);
    await maybeYield();
  }
  const tail = decoder.end();
  if (tail) partial += tail;
  // Do not import/checkpoint a final newline-less record. Codex writes JSONL while a
  // process is live; the only durable record boundary is '\n'.

  return {
    bytesRead: bytesReadTotal,
    completeBytesRead,
    linesRead,
    messagesAdded: messages.length - before,
    sessionMeta: state.sessionMeta,
    audit: summarizeCodexPromptAudit(state.audit),
  };
}

function parseCodexJsonlTailFileIntoMessages(filePath, messages, options = {}) {
  const maxBytes = Math.max(1, Number(options.maxBytes || 10 * 1024 * 1024));
  const stat = transcriptSource.statTranscriptSync(filePath);
  if (!stat.exists) {
    return { bytesRead: 0, linesRead: 0, messagesAdded: 0, fileSize: 0, partial: false, failed: 1 };
  }
  const size = Number(stat.size || 0);
  if (size <= 0) {
    return { bytesRead: 0, linesRead: 0, messagesAdded: 0, fileSize: size, partial: false };
  }

  const readSize = Math.min(maxBytes, size);
  const startOffset = Math.max(0, size - readSize);
  try {
    const tailBytes = transcriptSource.readTranscriptRangeSync(filePath, startOffset, startOffset + readSize);
    const bytesRead = tailBytes.length;
    let content = tailBytes.toString('utf8');
    if (startOffset > 0) {
      const nlIdx = content.indexOf('\n');
      content = nlIdx >= 0 ? content.slice(nlIdx + 1) : '';
    }
    const before = messages.length;
    const parsed = parseCodexJsonlIntoMessages(content, messages, { codexUserDeduper: options.codexUserDeduper || options.seenUsers });
    return {
      ...parsed,
      bytesRead,
      messagesAdded: messages.length - before,
      fileSize: size,
      partial: startOffset > 0,
    };
  } catch {
    return { bytesRead: 0, linesRead: 0, messagesAdded: 0, fileSize: size, partial: startOffset > 0, failed: 1 };
  }
}

function normalizeCodexSearchValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/(^|[\s([{])[$/]+(?=[a-z0-9_-])/g, '$1')
    .replace(/\s+/g, ' ');
}

function codexSearchSnippet(text, terms) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const normalized = normalizeCodexSearchValue(raw);
  let idx = -1;
  for (const term of terms || []) {
    idx = normalized.indexOf(term);
    if (idx >= 0) break;
  }
  if (idx < 0) return raw.slice(0, 180);
  const start = Math.max(0, idx - 60);
  const end = Math.min(raw.length, idx + 140);
  return (start > 0 ? '...' : '') + raw.slice(start, end).trim() + (end < raw.length ? '...' : '');
}

function codexSearchMatchForMessage(msg, terms, order) {
  const text = msg?.text || '';
  const normalized = normalizeCodexSearchValue(text);
  if (!terms.every(term => normalized.includes(term))) return null;

  const rawLower = String(text).toLowerCase();
  let score = msg.role === 'user' ? 20 : 0;
  for (const term of terms) {
    if (rawLower.includes(`$${term}`) || rawLower.includes(`/${term}`)) score += 50;
    const wordRe = new RegExp(`(^|[^a-z0-9_-])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_-]|$)`, 'i');
    if (wordRe.test(text)) score += 10;
  }

  return {
    role: msg.role,
    timestamp: msg.timestamp || '',
    snippet: codexSearchSnippet(text, terms),
    _rankScore: score,
    _order: order,
  };
}

function searchCodexRolloutFileMessages(filePath, terms, row) {
  const state = { codexUserDeduper: createCodexUserDeduper(), sessionMeta: null };
  const matches = [];
  const chunkSize = 1024 * 1024;
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let order = 0;

  for (const chunk of transcriptSource.readTranscriptChunksSync(filePath, chunkSize)) {
    const text = partial + decoder.write(chunk);
    let start = 0;
    while (true) {
      const end = text.indexOf('\n', start);
      if (end === -1) break;
      const line = text.slice(start, end);
      if (line) {
        let entry;
        try { entry = JSON.parse(line); } catch { entry = null; }
        if (entry) {
          if (!state.sessionMeta) {
            const meta = codexSessionMetaFromEntry(entry);
            if (meta?.id) state.sessionMeta = meta;
          }
          const msg = codexMessageFromEntry(entry);
          if (msg) {
            if (msg.role === 'user') {
              if (!state.codexUserDeduper.remember(msg.text, msg.timestamp)) {
                start = end + 1;
                continue;
              }
            }
            const match = codexSearchMatchForMessage(msg, terms, order++);
            if (match) matches.push(match);
          }
        }
      }
      start = end + 1;
    }
    partial = text.slice(start);
  }
  const tail = decoder.end();
  if (tail) partial += tail;
  if (partial && partial.trim()) {
    let entry;
    try { entry = JSON.parse(partial); } catch { entry = null; }
    if (entry) {
      if (!state.sessionMeta) {
        const meta = codexSessionMetaFromEntry(entry);
        if (meta?.id) state.sessionMeta = meta;
      }
      const msg = codexMessageFromEntry(entry);
      if (msg) {
        let shouldConsider = true;
        if (msg.role === 'user') {
          if (!state.codexUserDeduper.remember(msg.text, msg.timestamp)) {
            shouldConsider = false;
          }
        }
        const match = shouldConsider ? codexSearchMatchForMessage(msg, terms, order++) : null;
        if (match) matches.push(match);
      }
    }
  }

  if (matches.length === 0) return null;
  const meta = state.sessionMeta || {};
  const id = row?.id || meta.id || codexRolloutIdFromPath(filePath);
  if (!id) return null;
  const logicalStat = transcriptSource.statTranscriptSync(filePath);
  const stat = logicalStat.exists ? logicalStat : null;
  const updatedAt = stat ? Math.floor(stat.mtimeMs / 1000) : (row?.updated_at || 0);
  return {
    id,
    title: row?.title || row?.provider_title || '',
    provider_title: row?.provider_title || '',
    custom_title: row?.custom_title || '',
    title_source: row?.title_source || '',
    first_user_message: row?.first_user_message || '',
    model: row?.model || meta.model || '',
    cwd: row?.cwd || meta.cwd || '',
    git_branch: row?.git_branch || meta.git_branch || '',
    created_at: row?.created_at || Math.floor(parseSessionStartMs(meta.timestamp) / 1000) || 0,
    updated_at: updatedAt,
    _jsonlPath: filePath,
    _fileSize: stat?.size || 0,
    _match: matches.sort((a, b) => (b._rankScore || 0) - (a._rankScore || 0) || (b._order || 0) - (a._order || 0))[0],
    _matchCount: matches.length,
  };
}

function searchCodexRolloutMessages(query, {
  homeDir = homeDirectory(),
  maxFiles = 100,
  limit = 50,
} = {}) {
  const terms = normalizeCodexSearchValue(query).split(/\s+/).filter(t => t.length >= 2);
  if (terms.length === 0) return [];
  const rows = listCodexSessionsFromRollouts(homeDir, maxFiles);
  const hits = [];
  for (const row of rows) {
    if (hits.length >= limit) break;
    const filePath = row._jsonlPath;
    if (!filePath) continue;
    const hit = searchCodexRolloutFileMessages(filePath, terms, row);
    if (hit) hits.push(hit);
  }
  return hits.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)).slice(0, limit);
}

function mergeCodexRecentThreadRow(existing, incoming) {
  if (!existing) return incoming;
  const providerResumeIds = new Set([
    ...(existing.providerResumeIds || []),
    ...(incoming.providerResumeIds || []),
  ].filter(Boolean));
  const preferIncoming = (incoming.updated_at || 0) > (existing.updated_at || 0)
    || (!existing.first_user_message && incoming.first_user_message)
    || (incoming._originalThreadId === incoming.id && existing._originalThreadId !== existing.id);
  const base = preferIncoming ? incoming : existing;
  const other = preferIncoming ? existing : incoming;
  return {
    ...base,
    title: base.title || other.title || '',
    provider_title: base.provider_title || other.provider_title || '',
    custom_title: base.custom_title || other.custom_title || '',
    title_source: base.title_source || other.title_source || '',
    first_user_message: base.first_user_message || other.first_user_message || '',
    model: base.model || other.model || '',
    cwd: base.cwd || other.cwd || '',
    git_branch: base.git_branch || other.git_branch || '',
    created_at: base.created_at || other.created_at || 0,
    updated_at: Math.max(base.updated_at || 0, other.updated_at || 0),
    providerResumeId: base.providerResumeId || other.providerResumeId || '',
    providerResumeIds: [...providerResumeIds],
    thread_source: base.thread_source || other.thread_source || '',
    parent_agent_session_id: base.parent_agent_session_id || base.parent_thread_id || other.parent_agent_session_id || other.parent_thread_id || '',
    parent_thread_id: base.parent_thread_id || base.parent_agent_session_id || other.parent_thread_id || other.parent_agent_session_id || '',
    agent_nickname: base.agent_nickname || other.agent_nickname || '',
    agent_role: base.agent_role || other.agent_role || '',
    _jsonlPath: base._jsonlPath || other._jsonlPath || '',
    _fileSize: base._fileSize || other._fileSize || 0,
    _modifiedAt: base._modifiedAt || other._modifiedAt || '',
  };
}

function normalizeCodexRecentThreadRows(rows, getRolloutInfo = () => ({})) {
  const byCanonicalId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const originalThreadId = String(row?.id || '').trim();
    if (!originalThreadId) continue;
    const rolloutInfo = getRolloutInfo(row) || {};
    const rolloutPath = rolloutInfo.rolloutPath || row.rollout_path || row._jsonlPath || '';
    const canonicalId = codexRolloutIdFromPath(rolloutPath) || originalThreadId;
    const providerResumeId = originalThreadId !== canonicalId ? originalThreadId : (row.providerResumeId || '');
    const providerResumeIds = [];
    if (providerResumeId) providerResumeIds.push(providerResumeId);
    for (const id of row.providerResumeIds || []) {
      const clean = String(id || '').trim();
      if (clean && clean !== canonicalId && !providerResumeIds.includes(clean)) providerResumeIds.push(clean);
    }
    const normalized = {
      ...row,
      id: canonicalId,
      providerResumeId,
      providerResumeIds,
      thread_source: row.thread_source || '',
      parent_agent_session_id: row.parent_agent_session_id || row.parent_thread_id || '',
      parent_thread_id: row.parent_thread_id || row.parent_agent_session_id || '',
      agent_nickname: row.agent_nickname || '',
      agent_role: row.agent_role || '',
      _originalThreadId: originalThreadId,
      _jsonlPath: rolloutPath,
      _fileSize: rolloutInfo.fileSize || row._fileSize || 0,
      _modifiedAt: rolloutInfo.modifiedAt || row._modifiedAt || '',
    };
    byCanonicalId.set(canonicalId, mergeCodexRecentThreadRow(byCanonicalId.get(canonicalId), normalized));
  }
  return [...byCanonicalId.values()].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
}

function commandLooksLikeCodex(value) {
  return /(^|\/)codex(\s|$)/i.test(String(value || ''));
}

function findCodexThreadForCtmSession({
  task,
  row,
  liveSession,
  cwd,
  createdAtMs,
  homeDir = homeDirectory(),
  lookbackSec = DEFAULT_CODEX_LOOKBACK_SEC,
  maxDelaySec = DEFAULT_CODEX_MAX_DELAY_SEC,
  allowAmbiguous = false,
  excludeSubagents = true,
} = {}) {
  const explicitId = row?.provider_resume_id || row?.agent_session_id || liveSession?._providerResumeId || liveSession?._claudeSessionId || '';
  if (explicitId) {
    const direct = getCodexThreadById(explicitId, homeDir);
    if (direct) return direct;
    const files = findCodexSessionFiles(explicitId, null, homeDir);
    if (files.length > 0) {
      const rollout = _readCodexRolloutMetadata(files[0]);
      if (rollout) {
        const hydrated = _codexRolloutRowWithFileInfo(rollout, files[0], { _source: 'codex_rollout' });
        return {
          ...hydrated,
          id: explicitId,
          providerResumeId: explicitId !== hydrated.id ? explicitId : '',
          _rolloutSessionId: hydrated.id || '',
        };
      }
      return {
        id: explicitId,
        title: row?.title || task?.label || '',
        first_user_message: row?.first_message || '',
        // The live session's model_id is never this thread's truth. (No state row and an
        // unreadable rollout head here, so there is no thread-side model to read; coding-agent-models
        // owns turn_context truth and requiring it from this lib would form a dependency cycle.)
        model: row?.model || '',
        cwd: cwd || row?.cwd || task?.cwd || liveSession?.cwd || '',
        git_branch: row?.git_branch || liveSession?.branch || '',
        created_at: parseSessionStartMs(createdAtMs || row?.created_at || task?.created_at || liveSession?.createdAt),
        updated_at: parseSessionStartMs(row?.modified_at || task?.created_at || liveSession?.createdAt),
      };
    }
  }

  const provider = String(row?.provider || task?.provider || liveSession?._providerId || '');
  const isCodex = provider === 'codex' || commandLooksLikeCodex(task?.cmd) || commandLooksLikeCodex(liveSession?.cmd);
  if (!isCodex) return null;

  const lookupCwd = cwd || task?.cwd || row?.cwd || row?.project_path || liveSession?.cwd || '';
  const lookupCreatedAt = createdAtMs || task?.created_at || row?.created_at || liveSession?._ctmOriginalCreatedAt || liveSession?.createdAt;
  if (!lookupCwd || lookupCreatedAt == null) return null;

  return findCodexThreadForSession({
    cwd: lookupCwd,
    createdAtMs: lookupCreatedAt,
    homeDir,
    lookbackSec,
    maxDelaySec,
    allowAmbiguous,
    excludeSubagents,
  });
}

// Scan ~/.codex/sessions/**/*.jsonl and return session metadata rows sorted by mtime DESC.
// Rollout JSONL is the authoritative recent-session source. state_5.sqlite can
// be asked for resume aliases explicitly, but stale aliases must not decide
// which transcript/title CTM displays.
function listCodexSessionsFromRollouts(homeDir = homeDirectory(), limit = 50, options = {}) {
  const useStateRedirects = !!options.useStateRedirects;
  const root = codexPaths.codexSessionsDir(homeDir);
  if (!fs.existsSync(root)) return [];
  const resultsByPath = new Map();
  const redirectedResumeIdsByPath = new Map();
  const addRedirect = (targetPath, resumeId) => {
    const key = path.resolve(targetPath);
    const ids = redirectedResumeIdsByPath.get(key) || [];
    if (resumeId && !ids.includes(resumeId)) ids.push(resumeId);
    redirectedResumeIdsByPath.set(key, ids);
  };
  const addRow = (filePath, row) => {
    const key = path.resolve(filePath);
    const existing = resultsByPath.get(key);
    if (existing) {
      const ids = new Set([...(existing.providerResumeIds || []), ...(row.providerResumeIds || [])]);
      resultsByPath.set(key, { ...existing, ...row, providerResumeIds: [...ids] });
    } else {
      resultsByPath.set(key, row);
    }
  };
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = transcriptSource.logicalTranscriptPath(path.join(dir, entry.name));
      if (entry.isDirectory()) { stack.push(fullPath); continue; }
      if (!entry.isFile() || !isCodexRolloutCandidateName(entry.name)) continue;
      let row = _readCodexRolloutMetadata(fullPath);
      if (!row) continue;
      row = _codexRolloutRowWithFileInfo(row, fullPath);
      if (useStateRedirects) {
        const stateRolloutPath = findCodexStateRolloutPath(row.id, homeDir);
        if (stateRolloutPath && path.resolve(stateRolloutPath) !== path.resolve(fullPath)) {
          addRedirect(stateRolloutPath, row.id);
          continue;
        }
      }
      addRow(fullPath, row);
    }
  }
  if (useStateRedirects) {
    for (const [targetPath, resumeIds] of redirectedResumeIdsByPath.entries()) {
      let row = resultsByPath.get(targetPath);
      if (!row && fs.existsSync(targetPath)) {
        row = _readCodexRolloutMetadata(targetPath);
        if (row) row = _codexRolloutRowWithFileInfo(row, targetPath);
      }
      if (!row) continue;
      const ids = new Set([...(row.providerResumeIds || []), ...resumeIds].filter(id => id && id !== row.id));
      row.providerResumeIds = [...ids];
      row.providerResumeId = row.providerResumeId || row.providerResumeIds[0] || '';
      addRow(targetPath, row);
    }
  }
  const results = [...resultsByPath.values()];
  results.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return results.slice(0, limit);
}
// @a4-epilogue-begin
srv.$provide({
  get codexStructuredMessageFromEntry() { return codexStructuredMessageFromEntry; },
  get parseCodexJsonlIntoMessages() { return parseCodexJsonlIntoMessages; },
  get parseCodexJsonlFileIntoMessages() { return parseCodexJsonlFileIntoMessages; },
  get parseCodexJsonlFileIntoMessagesAsync() { return parseCodexJsonlFileIntoMessagesAsync; },
  get parseCodexJsonlTailFileIntoMessages() { return parseCodexJsonlTailFileIntoMessages; },
  get searchCodexRolloutMessages() { return searchCodexRolloutMessages; },
  get normalizeCodexRecentThreadRows() { return normalizeCodexRecentThreadRows; },
  get findCodexThreadForCtmSession() { return findCodexThreadForCtmSession; },
  get listCodexSessionsFromRollouts() { return listCodexSessionsFromRollouts; },
}, 'fffffffff');
}; // @a4-epilogue-end
