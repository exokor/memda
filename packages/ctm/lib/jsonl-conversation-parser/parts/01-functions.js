'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const _SESSION_FILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const { isPartRecordType, isMemdaProvider } = require('@memda/shared/transcript-record-type');



// Session id a Claude JSONL file OWNS, derived from its filename stem
// (`<uuid>.jsonl` / `<uuid>.jsonl.bak`). '' when the stem isn't a UUID
// (codex rollouts, memda history files).
function claudeFileSessionId(filePath) {
  const stem = path.basename(String(filePath || '')).replace(/\.jsonl(\.bak)?$/i, '');
  return _SESSION_FILE_UUID_RE.test(stem) ? stem : '';
} // always read small (subagent) files

function _jsonlContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  let imageCount = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'text' || block.type === 'input_text') && block.text) {
      parts.push(block.text);
    } else if (block.type === 'image' || block.type === 'input_image' || block.type === 'image_ref') {
      parts.push(`[Image #${++imageCount}]`);
    }
  }
  return parts.join('\n');
}

function _isClaudeSubagentJsonlPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').includes('/subagents/');
}
function _readSubagentFileInfo(filePath) {
  const key = String(filePath || '');
  if (S._subagentFileInfoCache.has(key)) return S._subagentFileInfoCache.get(key);
  const idMatch = path.basename(key).match(/^agent-(.+)\.jsonl$/i);
  const info = { id: idMatch ? idMatch[1] : '', agentType: '', description: '', parentToolUseId: '' };
  if (idMatch) {
    try {
      const meta = JSON.parse(fs.readFileSync(key.replace(/\.jsonl$/i, '.meta.json'), 'utf8'));
      if (meta && typeof meta === 'object') {
        info.agentType = typeof meta.agentType === 'string' ? meta.agentType : '';
        info.description = typeof meta.description === 'string' ? meta.description.slice(0, 200) : '';
        info.parentToolUseId = typeof meta.toolUseId === 'string' ? meta.toolUseId : '';
      }
    } catch { /* meta.json missing — linkage falls back to render-time matching */ }
  }
  if (S._subagentFileInfoCache.size > 512) S._subagentFileInfoCache.clear();
  S._subagentFileInfoCache.set(key, info);
  return info;
}

function _parseJsonlIntoMessages(content, messages, opts = {}) {
  if (content.includes('"type":"session_meta"') && content.includes('"originator":"codex-tui"')) {
    S.parseCodexJsonlIntoMessages(content, messages);
    return;
  }
  const sourceFile = opts && opts.sourceFile ? path.resolve(opts.sourceFile) : '';
  const sourceIsSubagent = _isClaudeSubagentJsonlPath(sourceFile);
  // Subagent provenance seam: a caller that already knows WHICH child this transcript belongs to may
  // pass opts.subagentInfo EXPLICITLY. Its mere presence (even an all-empty object) asserts the
  // caller's authority, so the parser must NOT read the `agent-<id>.meta.json` sidecar — it neither
  // needs the sidecar nor may it invent a spawn link. Detected with hasOwnProperty so an explicit
  // empty object still counts; an absent option keeps today's sidecar path byte-for-byte.
  // The OWN PROPERTY is the assertion: even `subagentInfo: null` (or an empty object) means the caller
  // owns provenance, so the sidecar is never read and is normalized to an all-empty shape.
  const explicitSubagentInfo = !!(opts && Object.prototype.hasOwnProperty.call(opts, 'subagentInfo'));
  const subagentFileInfo = explicitSubagentInfo
    ? S._normalizeExplicitSubagentInfo(opts.subagentInfo && typeof opts.subagentInfo === 'object' ? opts.subagentInfo : {})
    : (sourceIsSubagent ? _readSubagentFileInfo(sourceFile) : null);
  const sourceLabeledSubagent = sourceIsSubagent || explicitSubagentInfo;
  const summaries = opts && Array.isArray(opts.summaries) ? opts.summaries : null;
  // Line-level sessionId of the entry currently being parsed. Stamped on each
  // message so parseSessionFiles can drop inherited post-compact prefixes
  // (a new Claude session file starts with the PARENT file's lines, old
  // sessionId at the top, switching mid-file).
  let entrySessionId = '';
  // Per-line sidechain identity (inline Task-subagent turns carry
  // isSidechain/agentId/slug on the entry itself).
  let entrySidechain = null;
  let entrySlug = '';
  // Last contiguous run of messages emitted for one assistant parentUuid
  // (structured emission replaces the whole run when the row re-streams).
  let lastAssistantRun = null;
  const pushMessage = (msg, lineIdx) => {
    if (sourceFile) {
      msg._sourceFile = sourceFile;
      msg._sourceLine = lineIdx;
    }
    if (entrySessionId) msg._entrySessionId = entrySessionId;
    if (sourceLabeledSubagent || entrySidechain) {
      const metadata = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
      msg.metadata = { ...metadata, sourceKind: 'subagent' };
      // Nesting contract: which subagent this row belongs to and which Task
      // tool_use spawned it (parentToolUseId == the Task tool_call's callId).
      msg.metadata.subagent = {
        id: (subagentFileInfo && subagentFileInfo.id) || (entrySidechain && entrySidechain.id) || '',
        slug: entrySlug || '',
        agentType: (subagentFileInfo && subagentFileInfo.agentType) || '',
        description: (subagentFileInfo && subagentFileInfo.description) || '',
        parentToolUseId: (subagentFileInfo && subagentFileInfo.parentToolUseId) || '',
      };
      if (msg.role === 'user') {
        // The row STAYS a user row. It is typed by provenance
        // (subagent) and rendered as a nested context card — rewriting it to
        // role system was what made a subagent prompt masquerade as a turn
        // start in one reader and vanish in another.
        msg.metadata.originalRole = msg.metadata.originalRole || 'user';
        msg.metadata.promptKind = msg.metadata.promptKind || 'subagent';
        msg.metadata.provenance = 'subagent';
        msg.provenance = 'subagent';
        msg.roleLabel = msg.roleLabel || 'Subagent prompt';
        msg.agentLabel = msg.agentLabel || 'Subagent prompt';
      } else if (msg.role === 'assistant') {
        msg.roleLabel = msg.roleLabel || 'Subagent';
        msg.agentLabel = msg.agentLabel || 'Subagent';
      }
    }
    messages.push(msg);
    return msg;
  };
  const memdaReasoningFold = new S.MemdaReasoningFold(pushMessage); const lines = content.split('\n');

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (!line.trim()) continue;
    try {
      let entry = JSON.parse(line);
      const queuedPrompt = S.claudeQueuedPromptEntry(entry);
      if (queuedPrompt) entry = queuedPrompt;
      entrySessionId = typeof entry.sessionId === 'string' ? entry.sessionId : '';
      // Inline sidechain rows (Task subagents written into the SAME file by
      // older Claude Code versions). Gated: relabeling user→system changes
      // turn starts, so only new imports get it.
      entrySlug = typeof entry.slug === 'string' ? entry.slug : '';
      entrySidechain = !sourceLabeledSubagent && entry.isSidechain === true && S.structuredCaptureEnabled()
        ? { id: typeof entry.agentId === 'string' ? entry.agentId : '' }
        : null;
      memdaReasoningFold.maybeFlush(entry, lineIdx); if (entry.type === 'summary' && typeof entry.summary === 'string') {
        // Async-generated session title ({summary, leafUuid}); not a turn.
        if (summaries && entry.summary.trim()) {
          summaries.push({ summary: entry.summary.trim(), leafUuid: entry.leafUuid || '' });
        }
        continue;
      }
      if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
        if (S.structuredCaptureEnabled()) {
          const compactMeta = entry.compactMetadata || {};
          pushMessage(S.compactBoundaryMessage({
            provider: 'claude',
            trigger: compactMeta.trigger,
            preTokens: Number(compactMeta.preTokens),
            logicalParentUuid: entry.logicalParentUuid,
            timestamp: entry.timestamp,
          }), lineIdx);
        }
        continue;
      }
      if (entry.type === 'user' && entry.message?.role === 'user') {
        const c = entry.message.content;
        let text = _jsonlContentText(c);
        // Detect system/tool messages masquerading as user messages
        const isToolResult = Array.isArray(c) && c.some(b => b.type === 'tool_result');
        // _jsonlContentText only reads text/image blocks, so a pure tool_result
        // entry has empty text — structured capture still wants its blocks.
        if (!text && !(isToolResult && S.structuredCaptureEnabled())) continue;
        // Post-compact synthetic context summary: render as a collapsed
        // structured row under the compact divider, never as a user prompt.
        if (S.structuredCaptureEnabled() && (entry.isCompactSummary || entry.isVisibleInTranscriptOnly)) {
          pushMessage(S.compactSummaryMessage({ provider: 'claude', text, timestamp: entry.timestamp }), lineIdx);
          continue;
        }
        // ONE classifier decides what a user row is. A task notification
        // is a user row with provenance task_notification (not a system row);
        // a row that is nothing but <system-reminder> blocks is the one shape
        // still dropped here; everything else is kept and typed.
        // The shape (verdict + kind + visible text) comes from
        // lib/user-row-shape.js — the SAME function the live stream lane calls,
        // so an open tab and a reload can never disagree.
        const shape = isToolResult ? null : S.claudeUserRowShape(entry, text);
        if (!isToolResult && !shape) continue;
        if (isToolResult && S.structuredCaptureEnabled()) {
          // One structured tool_result message per block, paired to its
          // tool_use at render time via callId. The top-level toolUseResult
          // carries the rich result (structuredPatch for Edit, filePath,
          // durationMs) — attach it when the entry has a single result block.
          const resultBlocks = c.filter(b => b && b.type === 'tool_result');
          const tur = resultBlocks.length === 1 && entry.toolUseResult && typeof entry.toolUseResult === 'object'
            ? entry.toolUseResult : null;
          for (const block of resultBlocks) {
            const blockText = typeof block.content === 'string' ? block.content : _jsonlContentText(block.content);
            pushMessage(S.toolResultMessage({
              provider: 'claude',
              callId: block.tool_use_id,
              output: blockText || (tur && typeof tur.stdout === 'string' ? tur.stdout : ''),
              isError: block.is_error === true,
              filePath: tur ? (tur.filePath || tur.file_path) : undefined,
              durationMs: tur ? Number(tur.durationMs) : undefined,
              structuredPatch: tur ? tur.structuredPatch : undefined,
              timestamp: entry.timestamp,
            }), lineIdx);
          }
        } else if (isToolResult) {
          pushMessage({ role: 'system', text, timestamp: entry.timestamp }, lineIdx);
        } else {
          // System-reminder stripping lives inside claudeUserRowShape (bounded — see
          // lib/regex-scan-bound.js), so the durable text is the live text.
          // uuid/parentUuid carry the append-only tree edges (used by the Memda
          // session view's flag-gated branch projection); attached only when the
          // entry actually has them so message shape is unchanged otherwise.
          pushMessage({
            role: 'user',
            text: shape.text,
            provenance: shape.provenance,
            timestamp: entry.timestamp,
            metadata: {
              provenance: shape.provenance,
              provenanceReason: shape.reason,
              provenanceFrom: shape.from,
            },
            ...(entry.uuid ? { uuid: entry.uuid } : {}),
            ...(entry.parentUuid != null ? { parentUuid: entry.parentUuid } : {}),
          }, lineIdx);
        }
      } else if (entry.type === 'user' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
        // Memda chat rows come from the composer, so they are human by construction.
        pushMessage({ role: 'user', text: entry.content, provenance: 'human', metadata: { provenance: 'human' }, timestamp: entry.timestamp, ...(entry.uuid ? { uuid: entry.uuid } : {}), ...(entry.parentUuid != null ? { parentUuid: entry.parentUuid } : {}) }, lineIdx);
      } else if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
        const c = entry.message.content;
        if (!Array.isArray(c)) continue;
        if (S.structuredCaptureEnabled()) {
          // Structured emission: thinking → reasoning rows, tool_use → tool_call
          // rows (text stays exactly `[Tool: name]`, no longer inlined into the
          // assistant text), text blocks → ONE assistant message carrying
          // parentUuid + usage/model metadata.
          const run = [];
          const textParts = [];
          let textInsertIndex = -1; // keep block order: thinking → text → tool_use
          for (const block of c) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && block.text) {
              if (textInsertIndex === -1) textInsertIndex = run.length;
              textParts.push(block.text);
            } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
              // An empty/redacted thinking block is still a record that
              // the model reasoned and the text is unavailable — it becomes one
              // `reasoning_hidden` item per entry downstream, never a drop.
              // A redacted block's body is discarded rather than passed on:
              // reasoningMessage only takes its encrypted branch on empty text,
              // so forwarding it would leak the body as assistant_reasoning.
              const hidden = block.type === 'redacted_thinking';
              const reasoningText = hidden ? '' : (block.thinking || block.text || '');
              run.push(S.reasoningMessage({
                provider: 'claude',
                text: reasoningText,
                encrypted: hidden || !reasoningText,
                timestamp: entry.timestamp,
              }));
            } else if (block.type === 'tool_use') {
              const callMsg = S.toolCallMessage({
                provider: 'claude', tool: block.name, callId: block.id, args: block.input, timestamp: entry.timestamp,
              });
              // Task spawns: surface the subagent identity on the tool_call
              // row so subagent rows (metadata.subagent.parentToolUseId ==
              // this callId) can nest under it at render time.
              if ((block.name === 'Task' || block.name === 'Agent') && block.input && typeof block.input === 'object') {
                if (typeof block.input.subagent_type === 'string') callMsg.metadata.taskAgentType = block.input.subagent_type;
                if (typeof block.input.description === 'string') callMsg.metadata.taskDescription = block.input.description.slice(0, 200);
              }
              run.push(callMsg);
            }
          }
          if (textParts.length) {
            // parentUuid rides ONLY on the assistant text message — it is the
            // stream-tail merge's dedup identity; putting it on tool/reasoning
            // rows would collapse them into this message.
            const msg = { role: 'assistant', text: textParts.join('\n'), timestamp: entry.timestamp, parentUuid: entry.parentUuid };
            if (entry.uuid) msg.uuid = entry.uuid;
            const usage = S._usageMetadata(entry.message.usage);
            const model = typeof entry.message.model === 'string' ? entry.message.model : '';
            if (usage || model) {
              msg.metadata = {};
              if (usage) msg.metadata.usage = usage;
              if (model) msg.metadata.model = model;
            }
            run.splice(textInsertIndex === -1 ? run.length : textInsertIndex, 0, msg);
          }
          if (run.length) {
            // Streaming increments re-emit the SAME provider row (same
            // parentUuid) with more content. Replace the previous contiguous
            // run for that parentUuid — but only when nothing else landed in
            // between, so interleaved entries are never spliced away.
            if (entry.parentUuid && lastAssistantRun
                && lastAssistantRun.parentUuid === entry.parentUuid
                && lastAssistantRun.end === messages.length) {
              messages.splice(lastAssistantRun.start);
            }
            const start = messages.length;
            for (const m of run) pushMessage(m, lineIdx);
            lastAssistantRun = { parentUuid: entry.parentUuid, start, end: messages.length };
          }
          continue;
        }
        const parts = [];
        for (const block of c) {
          if (block.type === 'text' && block.text) {
            parts.push(block.text);
          } else if (block.type === 'tool_use') {
            parts.push(`[Tool: ${block.name}]`);
          }
        }
        if (parts.length > 0) {
          // Deduplicate: assistant messages arrive incrementally, keep only the last one with same parentUuid.
          // We surface parentUuid on the stored message (not the internal _parent) so the stream-tail merge
          // (lib/conversation-tail-merge.js) and the client renderer can dedup a still-streaming partial in the
          // live ring against the finalized copy in the conversation cache — the strong, timestamp-independent key.
          const lastMsg = messages[messages.length - 1];
          if (lastMsg && lastMsg.role === 'assistant' && lastMsg.parentUuid === entry.parentUuid) {
            lastMsg.text = parts.join('\n');
            if (sourceFile) {
              lastMsg._sourceFile = sourceFile;
              lastMsg._sourceLine = lineIdx;
            }
          } else {
            pushMessage({ role: 'assistant', text: parts.join('\n'), timestamp: entry.timestamp, ...(entry.uuid ? { uuid: entry.uuid } : {}), parentUuid: entry.parentUuid }, lineIdx);
          }
        }
      } else if (entry.type === 'assistant' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
        if (entry.content) pushMessage({ role: 'assistant', text: entry.content, timestamp: entry.timestamp, ...(entry.uuid ? { uuid: entry.uuid } : {}), ...(entry.parentUuid != null ? { parentUuid: entry.parentUuid } : {}) }, lineIdx);
      } else if (memdaReasoningFold.isReasoningPart(entry)) { memdaReasoningFold.accept(entry, lineIdx); } else if (isPartRecordType(entry.type)) {
        const data = entry.data || {}; if (entry.partType === 'turn_terminal') { const notice = S.turnTerminalNoticeMessage(entry); if (notice) pushMessage(notice, lineIdx); continue; }
        let text = '';
        if (entry.partType === 'tool_call') {
          text = `[Tool: ${data.name || 'tool'}]`;
        } else if (entry.partType === 'tool_result') {
          const result = typeof data.result === 'string' ? data.result : '';
          text = `[Tool result: ${data.name || 'tool'}]${result ? '\n' + result : ''}`;
        } else if (entry.partType === 'error') {
          text = `[Memda error] ${data.message || ''}`.trim();
        } else if (entry.partType === 'cancelled') {
          text = '[Memda cancelled]';
        }
        if (text) {
          pushMessage({
            role: 'system',
            text,
            timestamp: entry.timestamp,
            metadata: { partType: entry.partType || '', providerError: data.providerError || null, code: data.code || null },
          }, lineIdx);
        }
      }
    } catch { /* skip malformed line */ }
  }
  memdaReasoningFold.flush(lines.length - 1); }

// Read only the last `maxBytes` of a large file and parse the (line-aligned)
// tail. Moved VERBATIM from server.js so the pool tails identically.
function _parseJsonlTailIntoMessages(filePath, size, messages, opts = {}) {
  const readSize = Math.min(
    Math.max(1, Number(opts.maxBytes) || S.LARGE_SESSION_TAIL_READ_BYTES),
    Math.max(0, Number(size) || 0)
  );
  if (!readSize) return { bytesRead: 0, partial: true };
  const from = Math.max(0, size - readSize);
  let content = S.transcriptSource.readTranscriptRangeSync(filePath, from, from + readSize).toString('utf8');
  const nlIdx = content.indexOf('\n');
  if (nlIdx > 0) content = content.slice(nlIdx + 1);
  if (opts.isCodexRollout) {
    const parsed = S.parseCodexJsonlIntoMessages(content, messages, { codexUserDeduper: opts.codexUserDeduper || opts.seenUsers });
    return { ...parsed, bytesRead: readSize, partial: true };
  }
  _parseJsonlIntoMessages(content, messages, { sourceFile: filePath, summaries: opts.summaries });
  return { bytesRead: readSize, partial: true };
}

/**
 * Read + parse a session's JSONL file set into a combined, chronologically
 * sorted message list. This is the body of apiSessionMessages' cache-miss path,
 * extracted VERBATIM so it can run EITHER on the main thread or inside the read
 * pool with byte-identical behavior (parity by construction — same code, not a
 * fork). DB-free: it returns `codexParsedFiles` so the caller can write the
 * Codex conversation cache on the main thread.
 *
 * @param {string[]} filePaths
 * @param {Object} opts
 * @param {boolean} [opts.latencySensitiveLargeParse] — tail-read large files under a budget
 * @returns {{ messages, partialLoad, bytesRead, totalFiles, codexParsedFiles }}
 */
function parseSessionFiles(filePaths, opts = {}) {
  const latencySensitiveLargeParse = !!opts.latencySensitiveLargeParse;
  const messages = [];
  const summaries = [];
  let partialLoad = false;

  // Sort files by creation time (earliest first) so messages are chronological.
  // Sizes are LOGICAL sizes from the transcript resolver, so a Codex `.jsonl.zst` sibling is budgeted
  // and rendered exactly like the rollout it archives; every read below goes through the resolver.
  const filesWithTime = (Array.isArray(filePaths) ? filePaths : []).map(fp => {
    const st = S.transcriptSource.statTranscriptSync(fp);
    if (!st.exists) return null;
    return { fp: S.transcriptSource.logicalTranscriptPath(fp), originalFp: fp, birthtimeMs: st.birthtimeMs, size: st.size };
  }).filter(Boolean).sort((a, b) => a.birthtimeMs - b.birthtimeMs);
  const filesToParse = latencySensitiveLargeParse
    ? [...filesWithTime].sort((a, b) => b.birthtimeMs - a.birthtimeMs)
    : filesWithTime;

  let bytesRead = 0;
  let latencySensitiveBytesRead = 0;
  const codexUserDeduper = S.createCodexUserDeduper();
  const codexParsedFiles = [];
  for (const { fp, size, originalFp } of filesToParse) {
    // Detect codex-ness from the ORIGINAL path (a `.jsonl.zst` sibling names the rollout it archives).
    const isCodexRollout = (originalFp || fp).includes(`${path.sep}.codex${path.sep}sessions${path.sep}`)
      || !!S.codexRolloutIdFromPath(originalFp || fp)
      || (originalFp ? S.transcriptSource.isZstSiblingName(originalFp) : false);
    if (!latencySensitiveLargeParse && !isCodexRollout && bytesRead > 0 && bytesRead + size > S.PARSE_MAX_SYNC_SIZE && size > S.PARSE_SMALL_FILE_THRESHOLD) {
      // Budget exceeded — skip large files, but keep going for small subagent files
      partialLoad = true;
      continue; // continue instead of break — small files after this will still be read
    }
    try {
      let fileBytesRead = 0;
      const shouldTailForLatency = latencySensitiveLargeParse && size > S.PARSE_SMALL_FILE_THRESHOLD;
      if (shouldTailForLatency) {
        const remainingBudget = S.LATENCY_SENSITIVE_SYNC_BUDGET_BYTES - latencySensitiveBytesRead;
        if (remainingBudget <= 0) {
          partialLoad = true;
          continue;
        }
        const parsed = _parseJsonlTailIntoMessages(fp, size, messages, {
          isCodexRollout,
          codexUserDeduper,
          summaries,
          maxBytes: Math.min(S.LARGE_SESSION_TAIL_READ_BYTES, remainingBudget),
        });
        fileBytesRead = parsed.bytesRead || 0;
        latencySensitiveBytesRead += fileBytesRead;
        partialLoad = true;
      } else if (isCodexRollout) {
        // Codex rollouts are large because they include tool/event payloads.
        // The semantic user/assistant transcript is much smaller, so stream
        // the whole JSONL file and keep old eval output visible after restart.
        const before = messages.length;
        const parsed = S.parseCodexJsonlFileIntoMessages(fp, messages, { codexUserDeduper });
        fileBytesRead = parsed.bytesRead || size;
        codexParsedFiles.push({
          fp,
          size,
          parsed,
          messages: messages.slice(before),
        });
      } else if (size > S.LARGE_SESSION_TAIL_THRESHOLD_BYTES) {
        // For very large individual files (>50MB), read only the last 10MB
        // to show the most recent conversation without blocking the event loop
        const parsed = _parseJsonlTailIntoMessages(fp, size, messages, { summaries });
        fileBytesRead = parsed.bytesRead || 0;
        partialLoad = true; // Signal that we didn't load the full file
      } else {
        const content = S.transcriptSource.readTranscriptBufferSync(fp).toString('utf8');
        fileBytesRead = size;
        _parseJsonlIntoMessages(content, messages, { sourceFile: fp, summaries });
      }
      bytesRead += fileBytesRead;
    } catch (e) { console.error(`[session-messages] error reading ${path.basename(fp).slice(0, 8)}:`, e.message); }
  }

  // Cross-file stitching: after /compact, Claude Code starts a NEW session
  // file that INHERITS the parent file's lines (old sessionId at the top,
  // switching mid-file). When the owning file is also in this set — or still
  // on disk next to the child — keep only the owner's copy so merged project
  // dirs don't render the inherited prefix twice. Orphan prefixes (owner file
  // deleted) are kept: they are the only surviving copy.
  const ownedIds = new Set();
  for (const { fp } of filesWithTime) {
    const owned = claudeFileSessionId(fp);
    if (owned) ownedIds.add(owned);
  }
  const ownerOnDiskCache = new Map();
  const ownerExistsOnDisk = (sourceFile, entryId) => {
    const dir = path.dirname(sourceFile);
    const key = `${dir}|${entryId}`;
    if (!ownerOnDiskCache.has(key)) {
      // An archived, pinned or trashed owner file still exists; only a file the resolver cannot find lets the prefix render.
      const exists = S.transcriptSource.statTranscriptSync(path.join(dir, `${entryId}.jsonl`)).exists;
      ownerOnDiskCache.set(key, exists);
    }
    return ownerOnDiskCache.get(key);
  };
  const stitched = messages.filter(m => {
    const entryId = m._entrySessionId;
    if (!entryId || !m._sourceFile) return true;
    const fileId = claudeFileSessionId(m._sourceFile);
    if (!fileId || entryId === fileId) return true;
    if (!_SESSION_FILE_UUID_RE.test(entryId)) return true;
    return !(ownedIds.has(entryId) || ownerExistsOnDisk(m._sourceFile, entryId));
  });

  // Clean internal fields. NOTE: parentUuid is intentionally retained — it is the
  // stream-tail merge's strongest dedup key (collapses a live-ring streaming partial
  // against the cached finalized turn), and the client renderer reads it for data-parent-uuid.
  stitched.forEach(m => {
    delete m._sourceFile;
    delete m._sourceLine;
    delete m._entrySessionId;
  });

  // Sort all messages by timestamp across files
  S.sortTimelineMessagesInPlace(stitched);

  return { messages: stitched, partialLoad, bytesRead, totalFiles: filesWithTime.length, codexParsedFiles, summaries };
}
exports.claudeFileSessionId = claudeFileSessionId;
exports._jsonlContentText = _jsonlContentText;
exports._isClaudeSubagentJsonlPath = _isClaudeSubagentJsonlPath;
exports._readSubagentFileInfo = _readSubagentFileInfo;
exports._parseJsonlIntoMessages = _parseJsonlIntoMessages;
exports._parseJsonlTailIntoMessages = _parseJsonlTailIntoMessages;
exports.parseSessionFiles = parseSessionFiles;
