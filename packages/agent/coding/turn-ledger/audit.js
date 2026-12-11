'use strict';

const { payloadHash } = require('./reducer');
const { messageText } = require('./legacy-adapter');
const { isPartRecordType } = require('@memda/shared/transcript-record-type');

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function normalizedStatus(value) {
  const status = String(value || '');
  return status.startsWith('interrupted') ? 'interrupted' : status;
}

function sortedStrings(value) {
  return (Array.isArray(value) ? value : []).map(String).sort();
}

function sameArray(left, right) {
  return JSON.stringify(sortedStrings(left)) === JSON.stringify(sortedStrings(right));
}

function issue(code, detail = {}) {
  return { code, ...detail };
}

function auditTurnLedger(db, {
  now = new Date().toISOString(),
  staleOutboxMs = 30_000,
} = {}) {
  if (!db?.prepare) throw new TypeError('turn ledger audit requires a SQLite database handle');
  const issues = [];
  const rows = db.prepare(`
    SELECT s.*, (
      SELECT MAX(e.seq) FROM turn_events e
       WHERE e.session_id = s.session_id AND e.turn_id = s.turn_id
    ) AS max_event_seq
      FROM turn_snapshots s
     ORDER BY s.session_id, s.turn_id
  `).all();
  for (const row of rows) {
    const identity = { sessionId: row.session_id, turnId: row.turn_id };
    const snapshot = parseJson(row.snapshot_json);
    if (!snapshot) {
      issues.push(issue('snapshot_json_invalid', identity));
      continue;
    }
    if (Number(row.last_seq) !== Number(snapshot.lastSeq)) {
      issues.push(issue('snapshot_column_sequence_mismatch', identity));
    }
    if (Number(row.last_seq) !== Number(row.max_event_seq || 0)) {
      issues.push(issue('snapshot_event_sequence_mismatch', identity));
    }
    if (String(row.snapshot_hash || '') !== payloadHash(snapshot)) {
      issues.push(issue('snapshot_hash_mismatch', identity));
    }
    if (snapshot.terminal?.status === 'completed') {
      const answerId = String(snapshot.terminal.answerMessageId || '');
      const answer = snapshot.messages?.[answerId];
      const expectedAuthor = snapshot.mode === 'command' ? 'command_runtime' : 'model';
      if (!answerId || !String(answer?.text || '').trim()) {
        issues.push(issue('completed_snapshot_without_answer', identity));
      } else if (answer.author !== expectedAuthor) {
        issues.push(issue('completed_snapshot_answer_author_mismatch', { ...identity, expectedAuthor }));
      }
    }
  }

  const pending = db.prepare(`
    SELECT o.*, e.session_id, e.turn_id, e.seq
      FROM turn_event_outbox o
      JOIN turn_events e ON e.event_id = o.event_id
     WHERE o.delivered_at IS NULL
     ORDER BY o.created_at, o.event_id, o.destination
  `).all();
  const nowMs = Date.parse(now);
  const stale = pending.filter((row) => Number.isFinite(nowMs)
    && Number.isFinite(Date.parse(row.created_at))
    && nowMs - Date.parse(row.created_at) > Math.max(0, Number(staleOutboxMs) || 0));
  if (stale.length) {
    issues.push(issue('stale_transport_outbox', {
      count: stale.length,
      oldestAgeMs: Math.max(...stale.map(row => nowMs - Date.parse(row.created_at))),
    }));
  }
  return {
    ok: issues.length === 0,
    issues,
    summary: {
      snapshots: rows.length,
      pendingOutbox: pending.length,
      staleOutbox: stale.length,
    },
  };
}

function compareLegacyProjection(snapshot = {}, records = []) {
  const rows = Array.isArray(records) ? records : [];
  const contradictions = [];
  const terminals = rows.filter(row => isPartRecordType(row?.type) && row?.partType === 'turn_terminal');
  const legacyTerminal = terminals.at(-1)?.data || null;
  const identity = { sessionId: snapshot.sessionId || '', turnId: snapshot.turnId || '' };
  if (!legacyTerminal && snapshot.terminal) {
    contradictions.push(issue('legacy_terminal_missing', identity));
  } else if (legacyTerminal) {
    const legacyStatus = normalizedStatus(legacyTerminal.status);
    const canonicalStatus = normalizedStatus(snapshot.terminal?.status);
    if (legacyStatus === 'completed' && (legacyTerminal.hasAnswer !== true || !legacyTerminal.answerMessageId)) {
      contradictions.push(issue('legacy_completed_without_answer', identity));
    }
    if (canonicalStatus && legacyStatus !== canonicalStatus) {
      contradictions.push(issue('terminal_status_contradiction', { ...identity, canonicalStatus, legacyStatus }));
    }
    if (canonicalStatus === 'completed' && legacyStatus === 'completed') {
      const canonicalAnswerId = String(snapshot.terminal?.answerMessageId || '');
      const legacyAnswerId = String(legacyTerminal.answerMessageId || '');
      if (canonicalAnswerId !== legacyAnswerId) {
        contradictions.push(issue('answer_identity_contradiction', identity));
      } else {
        const legacyAnswer = rows.find(row => row?.type === 'assistant' && String(row.uuid || '') === legacyAnswerId);
        const canonicalText = String(snapshot.messages?.[canonicalAnswerId]?.text || '');
        if (!legacyAnswer || payloadHash(canonicalText) !== payloadHash(messageText(legacyAnswer))) {
          contradictions.push(issue('answer_text_contradiction', identity));
        }
      }
    }
    if (!sameArray(snapshot.terminal?.changedFiles, legacyTerminal.changedFiles)) {
      contradictions.push(issue('changed_files_contradiction', identity));
    }
  }

  let generating = false;
  for (const row of rows) {
    const data = row?.data || {};
    if (typeof data.generating === 'boolean') generating = data.generating;
    if (row?.partType === 'turn_terminal') generating = false;
  }
  const lastTerminalIndex = rows.findLastIndex(row => row?.partType === 'turn_terminal');
  if (lastTerminalIndex >= 0 && rows.slice(lastTerminalIndex + 1).some(row => row?.data?.generating === true)) generating = true;
  if (snapshot.terminal && generating) contradictions.push(issue('stuck_generating_after_terminal', identity));

  const legacyToolCount = rows.filter(row => row?.partType === 'tool_call').length;
  if (legacyToolCount !== Object.keys(snapshot.tools || {}).length) {
    contradictions.push(issue('tool_count_contradiction', identity));
  }
  const legacyWaitCount = rows.filter(row => ['permission_request', 'input_requested'].includes(row?.partType)).length;
  const canonicalWaitCount = (snapshot.facts || []).filter(fact => ['permission.requested', 'input.requested'].includes(fact.type)).length;
  if (legacyWaitCount !== canonicalWaitCount) contradictions.push(issue('wait_count_contradiction', identity));
  const legacyExternalCount = rows.filter(row => row?.partType === 'external_action').length;
  const canonicalExternalCount = (snapshot.facts || []).filter(fact => fact.type === 'external_action.recorded').length;
  if (legacyExternalCount !== canonicalExternalCount) {
    contradictions.push(issue('external_action_count_contradiction', identity));
  }
  return { ok: contradictions.length === 0, contradictions };
}

module.exports = { auditTurnLedger, compareLegacyProjection };
