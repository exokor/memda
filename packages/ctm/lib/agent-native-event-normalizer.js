'use strict';

// Provider adapters translate their native records into this small stream shape.
// The canonical kernel owns sequencing/schema decoration after this boundary.

const { isPartRecordType } = require('@memda/shared/transcript-record-type');
const CANONICAL_TYPES = /^(session|turn|message|activity|tool|approval|queue|artifact|work|task|subagent|input|usage|context|adapter|lifecycle)[._-]/;
const MAX_WORK_ITEMS = 100;
const MAX_WORK_LABEL = 240;
const MAX_SUBAGENT_LABEL = 240;
const MAX_SUBAGENT_RESULT = 500;

function text(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
  if (typeof value === 'object') return text(value.text || value.content || value.output || value.result || value.message);
  return String(value);
}

function token(value) {
  return String(value == null ? '' : value).trim();
}

function nativeId(raw, index, suffix) {
  const part = raw.part || {};
  const item = raw.item || {};
  const data = raw.data || {};
  const message = raw.message || {};
  const payload = raw.payload || {};
  const base = token(raw.id || raw.uuid || raw.event_id || raw.eventId || raw.call_id || raw.callId ||
    payload.call_id || payload.callId || payload.id || part.id || item.id ||
    message.id || data.eventId || data.id || data.itemId || data.turnId || data.toolCallId ||
    data.approvalId);
  if (!base) return suffix ? `fallback:${suffix}` : '';
  return suffix ? `${base}:${suffix}` : base;
}

function workStatus(value) {
  const status = token(value).toLowerCase().replace(/[\s-]+/g, '_');
  if (/complete|completed|done|success|succeeded|finished/.test(status)) return 'completed';
  if (/^(pending|queued|todo|not_started|notstarted)$/.test(status)) return 'pending';
  if (/block|approval|permission/.test(status)) return 'blocked';
  if (/progress|active|running|started|working|stopping|waiting/.test(status)) return 'in_progress';
  if (/fail|error/.test(status)) return 'failed';
  if (/cancel|abort|stop/.test(status)) return 'cancelled';
  return 'pending';
}

function workLabel(item) {
  if (typeof item === 'string') return token(item).replace(/\s+/g, ' ').slice(0, MAX_WORK_LABEL);
  if (!item || typeof item !== 'object') return '';
  return token(item.label || item.content || item.step || item.name || item.summary || item.title)
    .replace(/\s+/g, ' ')
    .slice(0, MAX_WORK_LABEL);
}

function normalizeWorkPayload(value = {}) {
  const source = value && typeof value === 'object' ? value : {};
  let sourceItems = source.items || source.tasks || source.todos || source.plan || source.lanes || [];
  if (!Array.isArray(sourceItems)) sourceItems = [];
  if (!sourceItems.length && workLabel(source)) sourceItems = [source];
  const items = sourceItems.slice(0, MAX_WORK_ITEMS).map((item) => ({
    label: workLabel(item),
    status: workStatus(item && typeof item === 'object' ? (item.status || item.state) : ''),
  })).filter((item) => item.label);
  const explicitCurrent = workLabel(source.current || source.currentTask || source.active);
  const active = items.find((item) => item.status === 'in_progress' || item.status === 'blocked');
  const current = explicitCurrent || active?.label || null;
  const status = items.some((item) => item.status === 'failed') ? 'failed'
    : items.some((item) => item.status === 'in_progress' || item.status === 'blocked') ? 'running'
      : items.length && items.every((item) => item.status === 'completed') ? 'completed' : 'idle';
  return {
    items,
    current,
    status,
    itemCount: Math.max(sourceItems.length, Number(source.itemCount || 0) || 0),
    hasMore: source.hasMore === true || sourceItems.length > items.length,
  };
}

function workEvent(provider, raw, index, suffix, payload, fields = {}) {
  const normalized = normalizeWorkPayload(payload);
  return event(provider, raw, index, suffix, 'work.updated', {
    ...fields,
    data: {
      ...normalized,
      ...(payload?.authoritative === true ? { authoritative: true } : {}),
    },
  });
}

function oneLine(value, limit) {
  return text(value).replace(/\s+/g, ' ').trim().slice(0, limit);
}

function isSubagentTool(value) {
  return /^(task|agent)$/.test(token(value).toLowerCase().replace(/[\s_-]+/g, ''));
}

function subagentEvent(provider, raw, index, suffix, payload, fields = {}) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const id = token(source.id || source.subagentId || fields.toolCallId);
  if (!id) return null;
  return event(provider, raw, index, suffix, 'subagent.updated', {
    ...fields,
    taskId: id,
    providerData: fields.providerData || { kind: 'subagent', toolCallId: token(fields.toolCallId || id) },
    data: {
      id,
      agentId: token(source.agentId),
      parentId: token(source.parentId),
      type: oneLine(source.type || source.agentType || 'general-purpose', 80),
      title: oneLine(source.title || source.description || source.prompt || 'Delegated task', MAX_SUBAGENT_LABEL),
      status: token(source.status || 'running').toLowerCase().replace(/[\s-]+/g, '_'),
      startedAt: source.startedAt || timeOf(raw) || '',
      elapsedMs: Math.max(0, Number(source.elapsedMs || 0) || 0),
      result: oneLine(source.result, MAX_SUBAGENT_RESULT),
      transcriptSummary: oneLine(source.transcriptSummary || source.summary, MAX_SUBAGENT_RESULT),
      toolCallId: token(fields.toolCallId || source.toolCallId || id),
    },
  });
}

function claudeSubagentOwnerId(raw, context = {}) {
  const input = raw.input && typeof raw.input === 'object' ? raw.input : {};
  const parentToolUseId = token(raw.parentToolUseId || raw.parent_tool_use_id || input.parentToolUseId || input.parent_tool_use_id);
  if (parentToolUseId) return parentToolUseId;
  const agentId = token(raw.subagentId || raw.subagent_id || raw.agentId || raw.agent_id ||
    input.subagentId || input.subagent_id || input.agentId || input.agent_id);
  return token(context.subagentOwners?.[agentId] || agentId);
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function timeOf(raw) {
  return raw.timestamp || raw.created_at || raw.createdAt || raw.time?.created || raw.part?.time?.start || '';
}

function sourceFor(provider) {
  return provider === 'memda' ? 'memda-jsonl'
    : provider === 'codex' ? 'codex-json'
      : provider === 'claude' ? 'claude-stream-json'
        : provider === 'opencode' ? 'opencode-json'
          : `${provider || 'unknown'}-native`;
}

function canonicalToolName(value) {
  const raw = token(value);
  const key = raw.toLowerCase().replace(/[\s_-]+/g, '');
  if (/^(read|readfile|fileread|cat)$/.test(key)) return 'Read';
  if (/^(bash|shell|runshell|command|commandexecution|execcommand)$/.test(key)) return 'Shell';
  if (/^(edit|editfile|patch|applypatch|filechange|write|writefile)$/.test(key)) return 'Patch';
  return raw || 'Tool';
}

// Native TurnItem variants are PascalCase (`CommandExecution`)
// while legacy rollout / item.completed records use snake_case. Recognize the explicit
// supported aliases for each wire shape instead of lowercasing an arbitrary string and
// guessing the underscore conversion. Unknown types keep the pre-existing display naming.
function nativeItemType(item) {
  const raw = token(item && typeof item === 'object' ? item.type : '');
  switch (raw) {
    case 'CommandExecution': case 'command_execution': return 'command_execution';
    case 'FileChange': case 'file_change': return 'file_change';
    case 'AgentMessage': case 'agent_message': case 'message': return 'agent_message';
    case 'Reasoning': case 'reasoning': return 'reasoning';
    case 'McpToolCall': case 'mcp_tool_call': return 'mcp_tool_call';
    case 'WebSearch': case 'web_search': return 'web_search';
    default: return raw ? raw.toLowerCase() : '';
  }
}

function phase(status, kind = 'tool') {
  const value = token(status).toLowerCase().replace(/[\s_-]+/g, '.');
  if (/cancel|abort|interrupt/.test(value)) return kind === 'turn' ? 'cancelled' : 'failed';
  if (/fail|error|denied/.test(value)) return 'failed';
  if (/complete|success|finish|resolved|done|stop/.test(value)) return 'completed';
  if (/wait|pending/.test(value)) return kind === 'turn' ? 'waiting' : 'started';
  return 'started';
}

function event(provider, raw, index, suffix, type, fields = {}) {
  return {
    id: nativeId(raw, index, suffix),
    type,
    source: fields.source || sourceFor(provider),
    fidelity: fields.fidelity || 'native',
    timestamp: fields.timestamp || timeOf(raw),
    providerData: raw,
    ...fields,
  };
}

function toolEvent(provider, raw, index, suffix, name, status, fields = {}, context = {}) {
  const toolCallId = token(fields.toolCallId || raw.toolCallId || raw.tool_call_id || raw.callID ||
    raw.call_id || raw.item?.id || raw.part?.callID || raw.part?.call_id || raw.part?.id || raw.data?.toolCallId || nativeId(raw, index));
  const toolName = canonicalToolName(name || context.toolNames?.[toolCallId]);
  if (context.toolNames && toolCallId) context.toolNames[toolCallId] = toolName;
  const toolPhase = phase(status, 'tool');
  return event(provider, raw, index, suffix || `tool-${toolPhase}`, `tool.${toolPhase}`, {
    ...fields,
    toolCallId,
    toolName,
    status: toolPhase === 'started' ? 'running' : toolPhase,
    data: { ...(fields.data || {}), name: toolName, status: toolPhase === 'started' ? 'running' : toolPhase },
  });
}

function translateControl(provider, raw, index) {
  if (raw.source !== 'ctm-control' && !raw.ctmControl) return null;
  return [event(provider, raw, index, '', raw.type, {
    ...raw,
    source: 'ctm-control',
    fidelity: raw.fidelity || 'runtime',
    providerData: raw.providerData,
  })];
}

function translateMemda(raw, index, context) {
  const recordType = token(raw.type).toLowerCase();
  if (recordType === 'session_meta') {
    return [event('memda', raw, index, '', 'session.ready', { data: { provider: 'memda', metadata: raw } })];
  }
  if (recordType === 'user' || recordType === 'assistant') {
    return [event('memda', raw, index, '', 'message.completed', {
      role: recordType, text: text(raw.message?.content ?? raw.content), messageId: raw.uuid || raw.id,
      data: { role: recordType, attachments: raw.attachments || [] },
    })];
  }
  if (!isPartRecordType(recordType)) return [];
  const partType = token(raw.partType).toLowerCase();
  const data = raw.data || {};
  const status = data.status || data.state || '';
  if (partType === 'runtime_turn' || partType === 'step_start' || partType === 'step_finish') {
    const turnPhase = partType === 'step_start' ? 'started' : partType === 'step_finish' ? phase(status || 'completed', 'turn') : phase(status, 'turn');
    return [event('memda', raw, index, '', `turn.${turnPhase}`, { turnId: data.turnId || data.turn_id || raw.turnId, data })];
  }
  if (partType === 'runtime_item') {
    const name = data.name || data.kind || '';
    if (data.role === 'assistant' || name === 'assistant_message') {
      return [event('memda', raw, index, '', 'message.completed', {
        role: 'assistant', text: text(data.text || data.content), turnId: data.turnId,
        messageId: data.itemId || data.item_id || raw.uuid,
        data: { ...data, isFinal: data.isFinal === true || phase(status, 'tool') === 'completed' },
      })];
    }
    return [toolEvent('memda', raw, index, '', name, status, {
      toolCallId: data.toolCallId || data.tool_call_id || data.itemId || data.item_id,
      turnId: data.turnId || data.turn_id,
      text: text(data.output || data.result), data,
    }, context)];
  }
  if (partType === 'tool_call') return [toolEvent('memda', raw, index, '', data.name || data.tool, 'started', { toolCallId: data.toolCallId, data }, context)];
  if (partType === 'tool' || partType === 'tool_result' || partType === 'tool_done') {
    return [toolEvent('memda', raw, index, '', data.name || data.tool, status || (data.error ? 'failed' : 'completed'), {
      toolCallId: data.toolCallId || data.tool_call_id, text: text(data.output || data.result), data,
    }, context)];
  }
  if (partType === 'approval_request' || partType === 'approval_response') {
    const approvalId = data.approvalId || data.permissionId || data.id || raw.uuid;
    return [event('memda', raw, index, '', partType === 'approval_request' ? 'approval.requested' : 'approval.resolved', {
      approvalId, data: { ...data, approvalId, authoritative: true, liveConfirmed: true },
    })];
  }
  if (partType === 'runtime_event' && /approval[._-]request|permission[._-]request/.test(data.type || data.name || '')) {
    const approvalId = data.approvalId || data.permissionId || data.eventId || raw.uuid;
    return [event('memda', raw, index, '', 'approval.requested', { approvalId, data: { ...data, approvalId, authoritative: true, liveConfirmed: true } })];
  }
  if (partType === 'lane_event') return [workEvent('memda', raw, index, '', data, {
    providerData: { kind: 'lane_event', toolCallId: token(data.toolCallId || data.taskId || '') },
  })];
  if (partType === 'text') return [event('memda', raw, index, '', 'message.completed', { role: 'assistant', text: text(data.text), data })];
  return [];
}

function codexItem(raw, index, context) {
  const item = raw.item || raw.data?.item || {};
  const itemType = nativeItemType(item);
  const completed = /completed|done|failed/.test(token(raw.type));
  const status = item.status || (completed ? 'completed' : 'started');
  if (itemType === 'agent_message' || itemType === 'message') {
    return [event('codex', raw, index, '', 'message.completed', {
      role: item.role || 'assistant', text: text(item.text || item.content), messageId: item.id,
      turnId: raw.turn_id || raw.turnId, data: { ...item, isFinal: completed && (item.role || 'assistant') === 'assistant' },
    })];
  }
  if (itemType === 'reasoning') return [event('codex', raw, index, '', completed ? 'activity.completed' : 'activity.started', { text: text(item.text), data: item })];
  const name = itemType === 'command_execution' ? 'Shell' : itemType === 'file_change' ? 'Patch' : item.name || item.tool || itemType;
  const result = [toolEvent('codex', raw, index, '', name, status, {
    toolCallId: item.id, turnId: raw.turn_id || raw.turnId,
    text: text(item.aggregated_output || item.output), data: { ...item, command: item.command, exitCode: item.exit_code },
  }, context)];
  if (itemType === 'file_change' && completed) {
    const first = Array.isArray(item.changes) ? item.changes[0] : null;
    result.push(event('codex', raw, index, 'artifact', 'artifact.updated', {
      artifactId: item.id, data: { id: item.id, kind: 'diff', title: first?.path || item.path || 'File changes', changes: item.changes || [] },
    }));
  }
  return result;
}

function translateCodex(raw, index, context) {
  const recordType = token(raw.type).toLowerCase().replace(/_/g, '.');
  if (recordType === 'thread.started') return [event('codex', raw, index, '', 'session.ready', { data: { threadId: raw.thread_id || raw.threadId } })];
  if (/^turn\.(started|completed|failed|cancelled)$/.test(recordType)) {
    return [event('codex', raw, index, '', recordType, { turnId: raw.turn_id || raw.turnId || raw.id, data: { usage: raw.usage } })];
  }
  if (/^item\.(started|completed|updated)$/.test(recordType)) return codexItem(raw, index, context);
  if (recordType === 'response.item') {
    const payload = raw.payload || {};
    const kind = token(payload.type).toLowerCase();
    const name = token(payload.name).toLowerCase().replace(/[\s-]+/g, '_');
    if (kind === 'function_call' && name === 'update_plan') {
      const args = parseJsonObject(payload.arguments);
      const toolCallId = token(payload.call_id || payload.callId || payload.id);
      return [workEvent('codex', raw, index, 'work', args, {
        toolCallId,
        providerData: { kind: 'update_plan', toolCallId },
      })];
    }
  }
  const method = token(raw.method).toLowerCase();
  if (/requestapproval|request_approval/.test(method)) {
    const params = raw.params || {};
    const approvalId = token(raw.id || params.approvalId || params.itemId);
    return [event('codex', raw, index, '', 'approval.requested', {
      approvalId, turnId: params.turnId, toolCallId: params.itemId,
      data: { ...params, approvalId, authoritative: true, liveConfirmed: true, scope: params.scope || 'once' },
    })];
  }
  if (recordType === 'event.msg' || recordType === 'event_msg') {
    const payload = raw.payload || {};
    const type = token(payload.type).toLowerCase();
    if (type === 'user_message' || type === 'agent_message') return [event('codex', raw, index, '', 'message.completed', {
      role: type === 'user_message' ? 'user' : 'assistant', text: text(payload.message || payload.text), data: { ...payload, isFinal: type === 'agent_message' && payload.isFinal === true },
    })];
    if (type === 'task_started') return [event('codex', raw, index, '', 'turn.started', { turnId: payload.turn_id || payload.id, data: payload })];
    if (type === 'task_complete') {
      const out = [event('codex', raw, index, 'turn', 'turn.completed', { turnId: payload.turn_id || payload.id, data: payload })];
      if (payload.last_agent_message) out.unshift(event('codex', raw, index, 'final', 'message.completed', { role: 'assistant', text: payload.last_agent_message, data: { ...payload, isFinal: true } }));
      return out;
    }
    // The paginated native rollout wraps a completed/started ITEM inside
    // event_msg.payload. Translate the item through the same codexItem contract so the
    // PascalCase CommandExecution variant is recognized (it previously fell through and
    // produced no event at all). The narrow workspace-activity side channel is a separate
    // projection — this only restores the display/tool event.
    if (type === 'item_completed' || type === 'item_started' || type === 'item_updated') {
      if (!payload.item) return [];
      return codexItem({ ...raw, type: `item.${type.slice('item_'.length)}`, item: payload.item,
        turn_id: payload.turn_id || raw.turn_id }, index, context);
    }
    if (type === 'exec_command_end') return [toolEvent('codex', raw, index, '', 'Shell', payload.exit_code === 0 ? 'completed' : 'failed', { toolCallId: payload.call_id, text: text(payload.output), data: payload }, context)];
    if (type === 'patch_apply_end') return [toolEvent('codex', raw, index, '', 'Patch', payload.success === false ? 'failed' : 'completed', { toolCallId: payload.call_id, data: payload }, context)];
    if (type === 'context_compacted') return [event('codex', raw, index, '', 'context.compacted', { data: payload })];
    if (type === 'token_count') return [event('codex', raw, index, '', 'usage.updated', { data: payload.info || payload })];
  }
  return [];
}

function translateClaude(raw, index, context) {
  const recordType = token(raw.type).toLowerCase();
  if (!context.subagentOwners) context.subagentOwners = Object.create(null);
  const sidechainAgentId = token(raw.agentId || raw.agent_id);
  const sidechainParentId = token(raw.parentToolUseId || raw.parent_tool_use_id);
  if (sidechainAgentId && sidechainParentId) context.subagentOwners[sidechainAgentId] = sidechainParentId;
  if (recordType === 'system') {
    const subtype = token(raw.subtype).toLowerCase();
    if (subtype === 'init') return [event('claude', raw, index, '', 'session.ready', { data: { sessionId: raw.session_id, model: raw.model } })];
    const hook = token(raw.hook_name || raw.hookName).toLowerCase();
    if (hook === 'permissionrequest' || hook === 'permission_request') {
      const approvalId = token(raw.hook_id || raw.id || raw.tool_use_id);
      const requested = !/response|completed|finished/.test(subtype);
      const subagentId = claudeSubagentOwnerId(raw, context);
      return [event('claude', raw, index, '', requested ? 'approval.requested' : 'approval.resolved', {
        approvalId, toolCallId: raw.tool_use_id,
        data: { ...(raw.input || {}), approvalId, ...(subagentId ? { subagentId } : {}), hookGoverned: true, authoritative: true },
      })];
    }
    return [];
  }
  if (recordType === 'assistant' || recordType === 'user') {
    const message = raw.message || {};
    const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: text(message.content || raw.content) }];
    const out = [];
    if (!context.subagents) context.subagents = Object.create(null);
    blocks.forEach((block, blockIndex) => {
      if (block.type === 'text' && text(block.text)) out.push(event('claude', raw, index, `text-${blockIndex}`, 'message.completed', {
        role: recordType, text: text(block.text), messageId: message.id ? `${message.id}:${blockIndex}` : '', data: { role: recordType },
      }));
      if (block.type === 'tool_use') {
        out.push(toolEvent('claude', raw, index, `tool-${blockIndex}`, block.name, 'started', {
          toolCallId: block.id, data: { name: block.name, input: block.input || {} },
        }, context));
        if (isSubagentTool(block.name)) {
          const input = block.input && typeof block.input === 'object' ? block.input : {};
          const toolCallId = token(block.id);
          const parentId = token(input.parentId || input.parent_id || input.parentToolUseId || input.parent_tool_use_id ||
            raw.parentToolUseId || raw.parent_tool_use_id || raw.subagentParentId || raw.subagent_parent_id);
          const subagent = {
            id: token(input.agent_id || input.agentId || toolCallId),
            agentId: token(input.agent_id || input.agentId),
            parentId,
            type: input.subagent_type || input.agent_type || input.agentType || block.name,
            title: input.description || input.prompt || `${block.name} task`,
            status: 'running',
            startedAt: timeOf(raw),
            toolCallId,
          };
          context.subagents[toolCallId] = subagent;
          const update = subagentEvent('claude', raw, index, `subagent-${blockIndex}`, subagent, {
            toolCallId, providerData: { kind: 'subagent_spawn', toolCallId },
          });
          if (update) out.push(update);
        }
        if (token(block.name).toLowerCase().replace(/[\s_-]+/g, '') === 'todowrite') {
          const toolCallId = token(block.id);
          out.push(workEvent('claude', raw, index, `work-${blockIndex}`, block.input || {}, {
            toolCallId,
            providerData: { kind: 'todo_write', toolCallId },
          }));
        }
      }
      if (block.type === 'tool_result') {
        const toolCallId = token(block.tool_use_id);
        out.push(toolEvent('claude', raw, index, `result-${blockIndex}`, context.toolNames?.[toolCallId], block.is_error ? 'failed' : 'completed', {
          toolCallId, text: text(block.content), data: { output: text(block.content), isError: !!block.is_error },
        }, context));
        const prior = context.subagents[toolCallId];
        if (prior) {
          const endedAt = Date.parse(timeOf(raw) || '');
          const startedAt = Date.parse(prior.startedAt || '');
          const result = oneLine(block.content, MAX_SUBAGENT_RESULT);
          const update = subagentEvent('claude', raw, index, `subagent-result-${blockIndex}`, {
            ...prior,
            status: block.is_error ? 'failed' : 'completed',
            elapsedMs: Number.isFinite(endedAt) && Number.isFinite(startedAt) ? Math.max(0, endedAt - startedAt) : 0,
            result,
            transcriptSummary: result,
          }, { toolCallId, providerData: { kind: 'subagent_result', toolCallId } });
          if (update) out.push(update);
        }
      }
    });
    return out;
  }
  if (recordType === 'result') {
    const failed = !!raw.is_error || /error|failed/.test(token(raw.subtype).toLowerCase());
    const out = [];
    if (text(raw.result)) out.push(event('claude', raw, index, 'final', 'message.completed', {
      role: 'assistant', text: text(raw.result), data: { isFinal: !failed, usage: raw.usage },
    }));
    out.push(event('claude', raw, index, 'turn', failed ? 'turn.failed' : 'turn.completed', { data: { usage: raw.usage, costUsd: raw.total_cost_usd } }));
    return out;
  }
  return [];
}

function translateOpencode(raw, index, context) {
  const recordType = token(raw.type).toLowerCase().replace(/-/g, '_');
  const part = raw.part || {};
  const turnId = part.messageID || raw.messageID || raw.sessionID || '';
  if (recordType === 'step_start') return [event('opencode', raw, index, '', 'turn.started', { turnId, data: part })];
  if (recordType === 'tool_use') {
    const state = part.state || {};
    return [toolEvent('opencode', raw, index, '', part.tool, state.status || 'started', {
      toolCallId: part.callID || part.id, turnId, text: text(state.output),
      data: { ...state, name: canonicalToolName(part.tool), input: state.input || {} },
    }, context)];
  }
  if (recordType === 'text') return [event('opencode', raw, index, '', 'message.completed', {
    role: 'assistant', text: text(part.text), messageId: part.id, turnId,
    data: { ...part, isFinal: part.final !== false },
  })];
  if (recordType === 'step_finish') {
    const reason = token(part.reason || raw.reason).toLowerCase();
    const type = /cancel|abort|interrupt/.test(reason) ? 'turn.cancelled' : /error|fail/.test(reason) ? 'turn.failed' : 'turn.completed';
    return [event('opencode', raw, index, '', type, { turnId, data: { ...part, usage: part.tokens } })];
  }
  return [];
}

function translateProviderRecord(provider, raw, context = {}) {
  provider = token(provider).toLowerCase().replace(/^memda$/, 'memda');
  raw = raw && typeof raw === 'object' ? raw : {};
  const index = Number(context.index || 0);
  if (!context.toolNames) context.toolNames = Object.create(null);
  const control = translateControl(provider, raw, index);
  if (control) return control;
  if (CANONICAL_TYPES.test(token(raw.type).toLowerCase()) && raw.fidelity) {
    return [event(provider, raw, index, '', raw.type, raw)];
  }
  if (provider === 'memda') return translateMemda(raw, index, context);
  if (provider === 'codex') return translateCodex(raw, index, context);
  if (provider === 'claude') return translateClaude(raw, index, context);
  if (provider === 'opencode') return translateOpencode(raw, index, context);
  return [];
}

module.exports = {
  MAX_WORK_ITEMS,
  MAX_SUBAGENT_LABEL,
  canonicalToolName,
  normalizeWorkPayload,
  translateProviderRecord,
};
