'use strict';

const crypto = require('node:crypto');
const { detectAgentType, normalizeAgentType } = require('./agent-capabilities');

const ACTIONS = new Set(['none', 'suggest', 'auto']);

function normalizeWorkflowMatch(payload) {
  const match = payload && payload.match;
  const workflow = match && match.workflow;
  const action = payload && payload.decision;
  if (!match || match.matched !== true || !workflow || !String(workflow.id || '').trim()
      || !String(workflow.name || '').trim() || !ACTIONS.has(action) || action === 'none') {
    return { action: 'none', matched: false };
  }
  const confidence = Number(match.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return { action: 'none', matched: false };
  return {
    action,
    matched: true,
    workflowId: String(workflow.id),
    workflowName: String(workflow.name),
    confidence,
    source: String(match.source || 'unknown'),
    resolutions: Array.isArray(payload.resolutions) ? payload.resolutions : [],
  };
}

function required(value, label) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function buildWorkflowQueueItem({
  sessionId, workflowId, workflowName, prompt, confidence, source, routeMode, cwd, decisionId = '', now = Date.now(), id = '',
}) {
  const originalPrompt = required(prompt, 'Prompt');
  const normalizedConfidence = Number(confidence);
  if (!Number.isFinite(normalizedConfidence) || normalizedConfidence < 0 || normalizedConfidence > 1) {
    throw new Error('Match confidence must be between 0 and 1');
  }
  const name = required(workflowName, 'Workflow name');
  return {
    id: id || `workflow:${crypto.randomUUID()}`,
    type: 'inline',
    title: `Workflow: ${name}`,
    text: originalPrompt,
    createdAt: Number(now) || Date.now(),
    metadata: {
      origin: 'ctm-workflow-router',
      ctmSessionId: required(sessionId, 'Session ID'),
      workflowId: required(workflowId, 'Workflow ID'),
      workflowName: name,
      originalPrompt,
      confidence: normalizedConfidence,
      matchSource: String(source || 'unknown'),
      routeMode: required(routeMode, 'Route mode'),
      cwd: required(cwd, 'Working directory'),
      ...(decisionId ? { decisionId: String(decisionId) } : {}),
    },
  };
}

function isWorkflowQueueItem(item) {
  return item?.metadata?.origin === 'ctm-workflow-router';
}

function routableSession(getSession, sessionId) {
  const session = getSession(sessionId);
  if (!session) {
    const error = new Error('Session not found'); error.status = 404; throw error;
  }
  const agentType = normalizeAgentType(session.agentType || session._providerId || session.type)
    || detectAgentType(session.cmd || '');
  if (!['codex', 'claude', 'opencode'].includes(agentType)) {
    const error = new Error('Workflow preflight is available for coding-agent sessions'); error.status = 409; throw error;
  }
  return session;
}

async function matchStructuredPrompt({ sessionId, prompt, getSession, requestMemdaData, decisionId = '' }) {
  routableSession(getSession, sessionId);
  const text = required(prompt, 'Prompt');
  const payload = await requestMemdaData('/api/models/workflows/dry-run', {
    method: 'POST', body: { prompt: text, sessionId },
  });
  const match = normalizeWorkflowMatch(payload);
  return match.matched ? { ...match, decisionId: decisionId || crypto.randomUUID() } : match;
}

async function queueWorkflowRoute({
  sessionId, prompt, workflowId, confirmed = false, decisionId = '', queueItemId = '', cwd = '', getSession,
  requestMemdaData, setupQueue, queueEngine,
}) {
  const session = routableSession(getSession, sessionId);
  const text = required(prompt, 'Prompt');
  const expectedWorkflowId = required(workflowId, 'Workflow ID');
  const payload = await requestMemdaData('/api/models/workflows/dry-run', {
    method: 'POST', body: { prompt: text, sessionId },
  });
  const match = normalizeWorkflowMatch(payload);
  if (!match.matched || match.workflowId !== expectedWorkflowId) {
    const error = new Error('Workflow match changed; preflight the prompt again'); error.status = 409; throw error;
  }
  if (match.action === 'suggest' && confirmed !== true) {
    const error = new Error('Workflow suggestion requires confirmation'); error.status = 409; throw error;
  }
  const routeDecisionId = decisionId || crypto.randomUUID();
  const item = buildWorkflowQueueItem({
    sessionId, workflowId: match.workflowId, workflowName: match.workflowName, prompt: text,
    confidence: match.confidence, source: match.source,
    routeMode: match.action === 'auto' ? 'auto' : 'accepted-suggestion',
    cwd: cwd || session.cwd,
    decisionId: routeDecisionId,
    id: queueItemId,
  });
  setupQueue(sessionId);
  const queue = queueEngine.appendItems(sessionId, { mode: 'auto', autoStart: true, items: [item] });
  let outcomeWarning = '';
  try {
    await requestMemdaData(`/api/models/workflows/${encodeURIComponent(match.workflowId)}/launch`, {
      method: 'POST', body: { outcome: 'accepted', decisionId: routeDecisionId, source: 'ctm-native' },
    });
  } catch (error) {
    outcomeWarning = error && error.message ? error.message : 'Unable to record launch outcome';
  }
  return { action: 'queued', decisionId: routeDecisionId, match, queue, item, outcomeWarning };
}

async function recordWorkflowOutcome({
  sessionId, prompt, workflowId, outcome, decisionId, getSession, requestMemdaData,
}) {
  routableSession(getSession, sessionId);
  const text = required(prompt, 'Prompt');
  const expectedWorkflowId = required(workflowId, 'Workflow ID');
  const normalizedOutcome = required(outcome, 'Outcome');
  if (normalizedOutcome !== 'dismissed') {
    const error = new Error('Only dismissed workflow suggestions can be recorded here');
    error.status = 400;
    throw error;
  }
  const routeDecisionId = required(decisionId, 'Decision ID');
  const payload = await requestMemdaData('/api/models/workflows/dry-run', {
    method: 'POST', body: { prompt: text, sessionId },
  });
  const match = normalizeWorkflowMatch(payload);
  if (!match.matched || match.action !== 'suggest' || match.workflowId !== expectedWorkflowId) {
    const error = new Error('Workflow match changed; preflight the prompt again');
    error.status = 409;
    throw error;
  }
  const recorded = await requestMemdaData(`/api/models/workflows/${encodeURIComponent(match.workflowId)}/launch`, {
    method: 'POST',
    body: { outcome: normalizedOutcome, decisionId: routeDecisionId, source: 'ctm-native' },
  });
  return { ok: true, outcome: normalizedOutcome, decisionId: routeDecisionId, match, recorded };
}

async function dispatchWorkflowQueueItem({ sessionId, item, requestMemdaData }) {
  if (!isWorkflowQueueItem(item)) throw new Error('Expected a CTM workflow queue item');
  const metadata = item.metadata;
  return requestMemdaData(`/api/models/workflows/${encodeURIComponent(metadata.workflowId)}/runs`, {
    method: 'POST',
    body: {
      prompt: metadata.originalPrompt,
      cwd: metadata.cwd,
      sessionId,
      trigger: 'ctm-native',
      decisionId: metadata.decisionId || '',
    },
  });
}

module.exports = {
  normalizeWorkflowMatch,
  buildWorkflowQueueItem,
  isWorkflowQueueItem,
  matchStructuredPrompt,
  queueWorkflowRoute,
  recordWorkflowOutcome,
  dispatchWorkflowQueueItem,
};
