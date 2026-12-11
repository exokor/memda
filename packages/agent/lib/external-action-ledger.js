'use strict';

const crypto = require('node:crypto');

const READ_BACK_TOOLS = Object.freeze({
  slack: new Set(['slack_read_channel', 'slack_read_thread']),
  email: new Set(['mail_search', 'gmail_read', 'mail_read']),
  calendar: new Set(['calendar_list', 'calendar_events']),
});

const ACTION_TOOL_DOMAINS = Object.freeze({
  slack_send_message: ['slack', 'send_message'],
  mail_send: ['email', 'send_email'],
  mail_reply: ['email', 'reply_email'],
  calendar_create: ['calendar', 'create_event'],
  reminder_create: ['reminder', 'create_reminder'],
  notification: ['notification', 'send_notification'],
});

function parseObject(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

function callName(call = {}) {
  return String(call.name || call.tool || call.tool_name || call.toolName || '').trim();
}

function callInput(call = {}) {
  return call.input || call.args || call.arguments || call.data?.input || call.payload?.input || {};
}

function callResult(call = {}) {
  const value = call.result ?? call.output ?? call.data?.result ?? call.payload?.result;
  return parseObject(value) || (value && typeof value === 'object' ? value : {});
}

function textResult(call = {}) {
  const raw = call.result ?? call.output ?? call.data?.result ?? call.payload?.result ?? '';
  if (typeof raw === 'string') return raw;
  try { return JSON.stringify(raw || {}); } catch { return String(raw || ''); }
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function targetFor(domain, input = {}, action = {}) {
  const target = action.target && typeof action.target === 'object' ? action.target : {};
  if (domain === 'slack') return { channel: target.channel || input.channel_name || input.channel || input.channel_id || '' };
  if (domain === 'email') return {
    to: target.to || input.to || [],
    messageId: target.messageId || input.message_id || input.reply_to_message_id || '',
  };
  if (domain === 'calendar') return {
    calendar: target.calendar || input.calendar || input.calendar_name || input.calendar_id || input.calendarId || '',
  };
  return Object.keys(target).length ? target : { target: input.target || input.to || '' };
}

function payloadFor(domain, input = {}, action = {}) {
  if (action.payload && typeof action.payload === 'object') return action.payload;
  if (domain === 'slack') return { message: input.message || input.text || '' };
  if (domain === 'email') return { subject: input.subject || '', body: input.body || input.message || '' };
  if (domain === 'calendar') return {
    title: input.title || input.summary || '',
    start: input.start_date || input.start || '',
    end: input.end_date || input.end || '',
  };
  return { ...input };
}

function payloadContent(domain, payload = {}) {
  if (domain === 'slack') return payload.message || payload.text || '';
  if (domain === 'email') return payload.body || payload.message || payload.subject || '';
  if (domain === 'calendar') return payload.title || payload.summary || '';
  return payload.message || payload.title || '';
}

function normalizedAction(raw = {}, fallback = {}) {
  const toolName = String(raw.toolName || raw.tool_name || fallback.toolName || '').trim();
  const known = ACTION_TOOL_DOMAINS[toolName] || [];
  const domain = String(raw.domain || fallback.domain || known[0] || '').trim();
  const operation = String(raw.operation || fallback.operation || known[1] || '').trim();
  const input = fallback.input || {};
  const target = targetFor(domain, input, raw);
  const payload = payloadFor(domain, input, raw);
  const payloadHash = String(raw.payloadHash || raw.payload_hash || fallback.payloadHash || hashValue({ domain, toolName, target, payload }));
  return {
    id: String(raw.id || fallback.id || `external_action_${payloadHash.slice(0, 16)}`),
    domain,
    operation,
    toolName,
    target,
    payload,
    payloadHash,
  };
}

function resultSucceeded(call, result) {
  if (call.error === true || typeof call.error === 'string' || call.isError === true) return false;
  if (result.error || result.isError === true || result.ok === false || result.success === false) return false;
  return true;
}

function verificationFromResult(result = {}) {
  if (result.verified === true || result.verification?.ok === true || result.alreadyExecuted === true) {
    return {
      state: 'verified',
      evidence: result.verification?.evidence || result.verification || {
        kind: result.alreadyExecuted ? 'idempotency_ledger' : 'tool_result',
        summary: result.alreadyExecuted ? 'the action was already recorded as executed' : 'the action tool returned verified evidence',
      },
    };
  }
  if (result.verification?.ok === false) {
    return {
      state: 'failed',
      evidence: result.verification,
    };
  }
  return { state: 'unverified', evidence: null };
}

function targetKey(domain, target = {}) {
  if (domain === 'slack') return normalizeText(target.channel).toLowerCase().replace(/^#/, '');
  if (domain === 'email') {
    const to = Array.isArray(target.to) ? target.to : [target.to];
    return normalizeText(target.messageId || to.filter(Boolean).sort().join(',')).toLowerCase();
  }
  if (domain === 'calendar') return normalizeText(target.calendar).toLowerCase();
  return normalizeText(target.target).toLowerCase();
}

function readBackDescriptor(call, index) {
  const name = callName(call);
  const domain = Object.keys(READ_BACK_TOOLS).find((candidate) => READ_BACK_TOOLS[candidate].has(name));
  if (!domain) return null;
  const input = callInput(call);
  const result = callResult(call);
  if (!resultSucceeded(call, result)) return null;
  return {
    index,
    name,
    domain,
    targetKey: targetKey(domain, targetFor(domain, input)),
    text: normalizeText(textResult(call)),
  };
}

function readBackEvidence(action, reads, afterIndex) {
  const content = normalizeText(payloadContent(action.domain, action.payload));
  const key = targetKey(action.domain, action.target);
  if (!key || !content) return null;
  for (const read of reads) {
    if (read.index <= afterIndex || read.domain !== action.domain || read.targetKey !== key) continue;
    if (!read.text.includes(content)) continue;
    return {
      kind: 'external_action_read_back',
      tool: read.name,
      target: key,
      contentHash: hashValue(content),
      summary: `${read.name} matched the action target and content`,
    };
  }
  return null;
}

function actionFromCall(call, result) {
  const name = callName(call);
  const input = callInput(call);
  const staged = result.staged_action || result.action || result.envelope || null;
  if (staged) {
    return normalizedAction(staged, {
      toolName: staged.toolName || result.recommended_tool || name,
      domain: result.domain,
      operation: result.operation,
      input,
    });
  }
  if (ACTION_TOOL_DOMAINS[name]) return normalizedAction({}, { toolName: name, input });
  if (result.external_action_gateway === true) {
    return normalizedAction({}, {
      toolName: result.recommended_tool || name,
      domain: result.domain,
      operation: result.operation,
      input,
    });
  }
  return null;
}

function deriveExternalActionLedger({ toolCalls = [], runtimeEvents = [], stagedActions = [] } = {}) {
  const calls = [...(Array.isArray(toolCalls) ? toolCalls : []), ...(Array.isArray(runtimeEvents) ? runtimeEvents : [])];
  const reads = calls.map(readBackDescriptor).filter(Boolean);
  const entries = new Map();

  const upsert = (action, patch, index) => {
    if (!action || !action.domain || !action.operation) return;
    const key = action.payloadHash || action.id;
    const previous = entries.get(key);
    const candidate = {
      ...action,
      status: patch.status,
      path: patch.path,
      verification: patch.verification || { state: 'unverified', evidence: null },
      sequence: previous ? Math.min(previous.sequence, index) : index,
    };
    const rank = { failed: 4, executed: 3, staged: 2, blocked: 1 };
    if (!previous || (rank[candidate.status] || 0) >= (rank[previous.status] || 0)) entries.set(key, candidate);
  };

  stagedActions.forEach((raw, index) => {
    const action = normalizedAction(raw);
    upsert(action, { status: 'staged', path: 'envelope' }, -stagedActions.length + index);
  });

  calls.forEach((call, index) => {
    const result = callResult(call);
    const action = actionFromCall(call, result);
    if (!action) return;
    if (result.external_action_gateway === true && result.blocked === true) {
      upsert(action, {
        status: result.staged_action || result.action ? 'staged' : 'blocked',
        path: result.staged_action || result.action ? 'envelope' : 'model_tool',
      }, index);
      return;
    }
    if (result.blocked === true && result.external_action === true) {
      upsert(action, { status: 'staged', path: 'envelope' }, index);
      return;
    }
    if (!resultSucceeded(call, result)) {
      upsert(action, {
        status: 'failed',
        path: result.path || 'model_tool',
        verification: { state: 'failed', evidence: { summary: result.error || 'action execution failed' } },
      }, index);
      return;
    }
    const wasExecuted = result.sent === true || result.executed === true || result.created === true
      || result.alreadyExecuted === true || result.external_action === true || result.verified === true;
    if (wasExecuted) {
      upsert(action, {
        status: 'executed',
        path: result.path || (result.action || result.envelope ? 'envelope' : 'model_tool'),
        verification: verificationFromResult(result),
      }, index);
    }
  });

  for (const [key, entry] of entries) {
    if (entry.status !== 'blocked' && entry.status !== 'staged') continue;
    const evidence = readBackEvidence(entry, reads, entry.sequence);
    if (!evidence) continue;
    entries.set(key, {
      ...entry,
      status: 'executed',
      path: 'out_of_band',
      verification: { state: 'verified', evidence },
    });
  }

  const actions = [...entries.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .map(({ sequence, ...action }) => action);
  return { actions };
}

function hasUnverifiedExternalActions(ledger = {}) {
  return (ledger.actions || []).some((action) => action.status === 'failed'
    || action.status === 'blocked'
    || action.status === 'staged'
    || action.verification?.state !== 'verified');
}

module.exports = {
  ACTION_TOOL_DOMAINS,
  READ_BACK_TOOLS,
  deriveExternalActionLedger,
  hasUnverifiedExternalActions,
  hashValue,
  normalizedAction,
  readBackEvidence,
};
