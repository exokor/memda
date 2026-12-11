'use strict';

// lib/jsonl-conversation-parser.js's
// memda_part branch used to keep only tool_call/tool_result/error/cancelled, silently
// dropping reasoning/reasoning_state/turn_terminal parts — so a session rebuilt by the
// conversation importer lost model reasoning and non-completed-turn failure notices.
// Extracted (not inlined) because that file sits at its file-size-lint ceiling.

const { reasoningMessage } = require('./structured-capture');
const { isPartRecordType } = require('@memda/shared/transcript-record-type');

const MEMDA_REASONING_TEXT_CAP = 20000; // same cap memda-ctm-history.js's _pushTurnSegment uses

// A `memda_part reasoning` delta stream (zai/deepseek/moonshot) is many small parts sharing
// one (messageId, sectionId) pair; a `reasoning_state` part announces/updates that section's
// visibility without carrying its own text. Coalesced into ONE row per section, emitted with
// the same reasoningMessage() helper structured-capture.js uses for Claude-native thinking
// blocks, so the v2 admission path (conversation-provider-adapters.js's
// `metaKind === 'reasoning'` branch) treats it identically.
class MemdaReasoningFold {
  constructor(pushMessage) {
    this._push = pushMessage;
    this._pending = null;
  }

  isReasoningPart(entry) {
    return isPartRecordType(entry.type) && (entry.partType === 'reasoning' || entry.partType === 'reasoning_state');
  }

  accept(entry, lineIdx) {
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
    const messageId = String(data.messageId || '');
    const sectionId = String(data.sectionId || data.partId || '');
    const visibility = String(data.visibility || (data.redacted === true ? 'redacted' : 'unknown'));
    const deltaText = entry.partType === 'reasoning'
      ? String(data.text != null ? data.text : (data.content != null ? data.content : '')) : '';
    if (!this._pending || this._pending.messageId !== messageId || this._pending.sectionId !== sectionId) {
      this.flush(lineIdx);
      this._pending = { messageId, sectionId, text: '', visibility, timestamp: entry.timestamp };
    }
    if (deltaText && this._pending.text.length < MEMDA_REASONING_TEXT_CAP) {
      this._pending.text = (this._pending.text + deltaText).slice(0, MEMDA_REASONING_TEXT_CAP);
    }
    this._pending.visibility = visibility;
  }

  // Any entry OTHER than a reasoning/reasoning_state part ends the open run (same rule
  // memda-ctm-history.js's fold applies) — call before dispatching every other entry.
  maybeFlush(entry, lineIdx) {
    if (!this.isReasoningPart(entry)) this.flush(lineIdx);
  }

  flush(lineIdx) {
    const pending = this._pending;
    this._pending = null;
    if (!pending) return;
    const redacted = pending.visibility === 'redacted' || pending.visibility === 'omitted';
    const text = redacted && !pending.text.trim() ? 'Reasoning redacted' : pending.text;
    if (text.trim()) this._push(reasoningMessage({ provider: 'memda', text, timestamp: pending.timestamp }), lineIdx);
  }
}

// A non-completed turn_terminal is the durable record that the turn ended without an answer
// (failed/stopped/blocked/...). Admitted as `assistant_progress_summary` — the durable kind
// admission already reserves for a host-attributed, non-answer assistant notice — since
// provider 'memda' has no other reachable non-final assistant kind and adding one is out of
// scope (no new durable kind/migration). `status`/`detail` is the shared core; the two exported
// wrappers below adapt it to this parser's memda_part `entry` shape and to a `metadata.terminal`
// record shape (lib/memda-ctm-history.js's `_attachMemdaTurnTerminal`), so there is one text
// format and one admission shape for both callers, never a parallel copy.
function _terminalNotice(status, detail, timestamp) {
  const clean = String(status || '').trim();
  if (!clean || clean === 'completed') return null;
  const detailText = String(detail || '').trim();
  return {
    role: 'assistant',
    text: `[Memda ${clean}]${detailText ? ` ${detailText}` : ''}`,
    timestamp,
    metadata: { kind: 'assistant_progress_summary', partType: 'turn_terminal', status: clean },
  };
}

function turnTerminalNoticeMessage(entry) {
  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  return _terminalNotice(data.status, data.message || data.reason, entry.timestamp);
}

// lib/memda-history-migrator-v2.js lane: `terminal` is a durable-fold `metadata.terminal` record
// (lib/memda-turn-terminal.js's normalizeTurnTerminalData shape: {status, message, reason, ...}).
function turnTerminalNoticeFromRecord(terminal, { timestamp } = {}) {
  if (!terminal || typeof terminal !== 'object') return null;
  return _terminalNotice(terminal.status, terminal.message || terminal.reason, timestamp);
}

// lib/memda-history-migrator-v2.js's `_defaultMapMessages` commits
// `foldMemdaIncrementalDelta`'s (lib/memda-ctm-history.js) output straight into
// `messagesToDurableItems` — the SAME v2 admission conversation-provider-adapters.js uses for
// every other provider. That fold, though, carries a turn's reasoning in
// `metadata.turnSegments[]` on the turn's activity message and its terminal outcome in
// `metadata.terminal` on whichever message the turn last produced — admission reads neither
// (only a message's own `metadata.kind === 'reasoning'` / `_summaryKind`), so both were silently
// lost for every Memda v2-lane import, independent of the jsonl parser fix above. Expands each
// fold message into [reasoning rows (one per turnSegments reasoning/reasoning_state entry, in
// order, BEFORE the host) , host message unchanged, terminal notice (AFTER the host, if
// metadata.terminal is non-completed)] — never mutating the input. Position (not an explicit
// turnId copy) is what actually assigns the emitted rows' turn_id: conversation-provider-
// adapters.js seeds it from the nearest preceding human-prompt row in ARRAY ORDER
// (`sliceCarryTurnId`), so inserting immediately around the host message that already sits in
// the right turn is sufficient — metadata.turnId/parentUuid are still copied onto every emitted
// row (lib/memda-turn-id-stamp.js's `pushFoldMessage` already stamps the host with
// `metadata.turnId`) as a belt-and-suspenders match for any other identity consumer.
// Deterministic and pure, so the SAME expansion applied to `removedMessages` (both lanes in
// memda-history-migrator-v2.js map removals through this same function) retracts exactly what
// forward admission would have produced for that source content.
function expandMemdaFoldMessagesForDurable(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (const message of list) {
    if (!message || typeof message !== 'object') { out.push(message); continue; }
    const meta = message.metadata && typeof message.metadata === 'object' ? message.metadata : null;
    const carry = (item) => {
      const next = { ...item };
      if (message.parentUuid != null) next.parentUuid = message.parentUuid;
      if (meta && (meta.turnId != null || meta.parentUuid != null)) {
        next.metadata = { ...next.metadata, ...(meta.turnId != null ? { turnId: meta.turnId } : {}), ...(meta.parentUuid != null ? { parentUuid: meta.parentUuid } : {}) };
      }
      return next;
    };
    const segments = meta && Array.isArray(meta.turnSegments) ? meta.turnSegments : [];
    for (const segment of segments) {
      if (!segment || (segment.kind !== 'reasoning' && segment.kind !== 'reasoning_state')) continue;
      const redacted = segment.visibility === 'redacted' || segment.visibility === 'omitted';
      const text = redacted && !String(segment.text || '').trim() ? 'Reasoning redacted' : String(segment.text || '');
      if (!text.trim()) continue;
      out.push(carry(reasoningMessage({ provider: 'memda', text, timestamp: segment.timestamp || message.timestamp })));
    }
    out.push(message);
    if (meta && meta.terminal) {
      const notice = turnTerminalNoticeFromRecord(meta.terminal, { timestamp: message.timestamp });
      if (notice) out.push(carry(notice));
    }
  }
  return out;
}

module.exports = { MemdaReasoningFold, turnTerminalNoticeMessage, turnTerminalNoticeFromRecord, expandMemdaFoldMessagesForDurable };
