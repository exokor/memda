'use strict';
const { randomUUID } = require('node:crypto');
const brain = require('../lib/brain-events').brainProxy; // lazy proxy, not require('../brain') — see lib/brain-events.js
const { brainWrite } = require('../loops/brain-write');
const { classifySkillError, writeRunArtifact } = require('../lib/run-artifacts'); // run-failure instrumentation
const { getDefaultClient } = require('../llm/client');
const { resolveRoleModel, recordRoleUsage } = require('../llm/model-roles');
const { executeTool, getToolDefinitions } = require('./tool-executor');
const { skillTelemetryName } = require('./skill-ownership');
let telemetry;
try { telemetry = require('../telemetry'); } catch { telemetry = { track() {} }; }

function createSkillTimeoutError(skill, timeoutMs) {
  const err = new Error(`Skill "${skill?.name || 'unknown'}" timed out after ${timeoutMs}ms`);
  err.code = 'MEMDA_SKILL_TIMEOUT';
  err.status = 408;
  err.timeoutMs = timeoutMs;
  return err;
}

function remainingSkillTimeoutMs(startTime, timeoutMs) {
  return Math.max(0, Math.trunc(Number(timeoutMs) || 0) - (Date.now() - startTime));
}

async function chatWithSkillTimeout(provider, request, { skill, startTime, timeoutMs }) {
  const remainingMs = remainingSkillTimeoutMs(startTime, timeoutMs);
  if (remainingMs <= 0) throw createSkillTimeoutError(skill, timeoutMs);

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch {}
    }, remainingMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  try {
    return await provider.chat({
      ...request,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (timedOut || controller?.signal?.aborted) {
      const timeoutErr = createSkillTimeoutError(skill, timeoutMs);
      timeoutErr.cause = err;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run a single skill via the harness registry.
 *
 * Harness selection is now pluggable.
 * Plugins can register specialized harnesses (e.g. ollama-only, sonnet-only)
 * and the registry picks by priority. Default 'claude-tool-use' harness
 * (priority 0) wraps the existing Haiku tool-use loop in _runSkillInternal.
 */
async function runSkill(skill, opts = {}) {
  const {
    selectSkillHarness,
    ensureDefaultHarness,
    ensureScriptHarness,
  } = require('./skill-harness-registry');
  ensureScriptHarness(_runInternalScriptSkill);
  ensureDefaultHarness(_runSkillInternal);
  const selection = selectSkillHarness(skill, opts);
  const startTime = Date.now();
  // Log the selection — mirrors OpenClaw's logAgentHarnessSelection
  // (selection.ts:246). Even at debug level, the trail exists in telemetry.
  try {
    telemetry.track('skill_harness_selected', {
      skill: skillTelemetryName(skill),
      harness: selection.harness.id,
      reason: selection.selectedReason,
      candidate_count: selection.candidates.length,
    });
  } catch {}

  let rawResult;
  try {
    rawResult = await selection.harness.runAttempt(skill, opts);
  } catch (err) {
    const outcome = normalizeHarnessOutcome(err.skillRunOutcome || {
      status: 'failure',
      error: err,
      stderr_tail: err.stderr_tail,
    }, {
      duration: Date.now() - startTime,
      model: opts.model,
    });
    await recordHarnessOutcome(skill, outcome, opts);
    err.skillExecutionRecorded = true;
    throw err;
  }

  const outcome = normalizeHarnessOutcome(rawResult, {
    duration: Date.now() - startTime,
    model: opts.model,
  });
  await recordHarnessOutcome(skill, outcome, opts);
  if (!outcome.success) {
    const err = new Error(outcome.errorDetail || `Skill "${skill.name}" reported failure`);
    err.code = 'MEMDA_SKILL_FAILED';
    err.skillOutcome = outcome;
    err.skillExecutionRecorded = true;
    throw err;
  }
  return outcome;
}

function normalizeHarnessOutcome(rawResult, defaults = {}) {
  const result = rawResult && typeof rawResult === 'object' ? rawResult : {};
  let status;
  if (result.status === 'success' || result.status === 'failure') {
    status = result.status;
  } else if (typeof result.success === 'boolean') {
    status = result.success ? 'success' : 'failure';
  } else if (typeof result.ok === 'boolean') {
    status = result.ok ? 'success' : 'failure';
  } else if (result.error) {
    status = 'failure';
  } else {
    // Backward compatibility: a custom harness that returns cleanly without
    // an outcome object completed successfully, including a legitimate no-op.
    status = 'success';
  }

  const toolCallDetails = Array.isArray(result.toolCallDetails)
    ? result.toolCallDetails
    : (Array.isArray(result.toolCalls) ? result.toolCalls : []);
  const toolResultDetails = Array.isArray(result.toolResultDetails)
    ? result.toolResultDetails
    : (Array.isArray(result.toolResults) ? result.toolResults : []);
  const toolCalls = Number.isFinite(Number(result.toolCalls))
    ? Math.max(0, Math.trunc(Number(result.toolCalls)))
    : toolCallDetails.length;
  const memoriesCreated = Number.isFinite(Number(result.memoriesCreated))
    ? Math.max(0, Math.trunc(Number(result.memoriesCreated)))
    : 0;
  const duration = Number.isFinite(Number(result.duration))
    ? Math.max(0, Math.trunc(Number(result.duration)))
    : Math.max(0, Math.trunc(Number(defaults.duration) || 0));
  const errorDetail = status === 'failure' ? composeHarnessError(result) : null;

  return {
    ...result,
    status,
    success: status === 'success',
    memoriesCreated,
    toolCalls,
    duration,
    model: result.model || defaults.model || null,
    toolCallDetails,
    toolResultDetails,
    errorDetail,
  };
}

function composeHarnessError(result) {
  const rawError = result?.error;
  const primary = rawError instanceof Error
    ? (rawError.stack || rawError.message)
    : (rawError?.stack || rawError?.message || rawError || 'Skill harness reported failure');
  const tail = result?.stderr_tail || rawError?.stderr_tail;
  const text = String(primary);
  if (!tail || text.includes(String(tail))) return text;
  return `${text}\n\nstderr tail:\n${String(tail)}`;
}

async function recordHarnessOutcome(skill, outcome) {
  // A failure records its CLASS here and its body in a run
  // artifact file (storage minimization, c62ac9687) — skill_executions.error stays
  // NULL. An artifact-write failure must never fail the skill run itself.
  let errorClass = null;
  let artifactPath = null;
  if (outcome.status === 'failure') {
    errorClass = classifySkillError(outcome.errorDetail);
    try {
      artifactPath = writeRunArtifact({
        kind: 'skill',
        id: randomUUID(),
        error: outcome.errorDetail || '',
        output: outcome.stderr_tail || '',
      });
    } catch (err) {
      console.warn(`[run-artifacts] skill ${skill.id}: ${err && err.message}`); // REPORT: the execution row still lands, just without a body file
    }
  }
  await brainWrite('insertSkillExecution', {
    skill_id: skill.id,
    status: outcome.status,
    memories_created: outcome.memoriesCreated,
    duration_ms: outcome.duration,
    model: outcome.model,
    error_class: errorClass,
    artifact_path: artifactPath,
  });
  await brainWrite('updateSkillStats', skill.id, outcome.success);
}

async function _runInternalScriptSkill(skill, opts = {}) {
  const { resolveInternalSkill } = require('./internal-skill-registry');
  const moduleName = String(skill?.prompt_template || '').startsWith('INTERNAL_SKILL:')
    ? String(skill.prompt_template).slice('INTERNAL_SKILL:'.length)
    : skill?.name;
  const resolved = resolveInternalSkill(moduleName);
  if (!resolved) {
    const err = new Error(`Unknown internal skill module: ${moduleName || 'unknown'}`);
    err.code = 'MEMDA_INTERNAL_SKILL_NOT_FOUND';
    throw err;
  }

  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const result = await resolved.factory({ brain, log }) || {};
  const failed = Boolean(result.error);
  return {
    ...result,
    status: failed ? 'failure' : 'success',
    memoriesCreated: result.memoriesCreated
      || result.messagesIngested
      || result.updated
      || 0,
    model: 'internal',
    error: failed ? result.error : null,
    stderr_tail: result.stderr_tail,
  };
}

/**
 * Internal implementation — the original Claude tool-use body.
 * Exported for the bundled default harness; not part of the public API.
 */
const _runSkillInternal = (skill, opts = {}) => require('../llm/usage-accounting').withUsageContext({ feature: 'skill' }, () => _runSkillBody(skill, opts));
async function _runSkillBody(skill, opts = {}) {
  const ownerName = brain.getOwnerName();
  const startTime = Date.now();

  // Build tool definitions — use skill's custom ones or defaults
  const rawTools = skill.tool_definitions
    ? JSON.parse(skill.tool_definitions)
    : getToolDefinitions();
  const tools = filterToolsForSkill(rawTools, skill);

  // Build the prompt
  const prompt = skill.prompt_template || buildDefaultPrompt(skill, ownerName);

  const provider = getDefaultClient();
  const resolvedModel = resolveRoleModel(brain, { task: 'skill', model: opts.model }).model;
  const messages = [{ role: 'user', content: prompt }];
  const allToolCalls = [];
  const allToolResults = [];
  let memoriesCreated = 0;
  let completionReason = null;

  // Agentic loop — Claude may make multiple tool calls
  // Allow SKILL.md to override max_turns and timeout_ms
  const MAX_TURNS = opts.max_turns || 5;
  const timeoutMs = opts.timeout_ms || 120000;
  try {
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (remainingSkillTimeoutMs(startTime, timeoutMs) <= 0) {
      throw createSkillTimeoutError(skill, timeoutMs);
    }
    const { withRetry } = require('../llm/retry');
    const response = await withRetry(() => chatWithSkillTimeout(provider, {
      model: resolvedModel,
      maxTokens: 4096,
      // The loops/*.directives.md opt-in override is deleted — 0 .directives.md files
      // ever existed, so augmentSystemPrompt() was always a no-op passthrough here.
      system: `You are MEMDA, ${ownerName}'s digital twin agent. You are executing a data-fetching skill: "${skill.name}". Use the available tools to gather data. Return the data as a structured list of observations/memories.`,
      messages,
      tools,
      promptCache: true,
    }, { skill, startTime, timeoutMs }), 2);
    recordRoleUsage({ task: 'skill', response, model: resolvedModel, brain });
    // If no tool calls, we're done — extract memories from the text
    if (response.toolCalls.length === 0) {
      const text = response.content || '';
      if (text.trim()) {
        memoriesCreated += await storeSkillMemories(text, skill);
      }
      completionReason = 'clean_return';
      break;
    }

    // Execute each tool call
    const toolResultBlocks = [];
    for (const toolCall of response.toolCalls) {
      allToolCalls.push({ name: toolCall.name, input: toolCall.input });

      const execResult = await executeTool(toolCall.name, toolCall.input);
      allToolResults.push({ name: toolCall.name, ...execResult });

      toolResultBlocks.push({
        type: 'tool_result',
        tool_use_id: toolCall.id,
        content: execResult.success
          ? (typeof execResult.result === 'string' ? execResult.result : JSON.stringify(execResult.result))
          : `Error: ${execResult.error}`,
        is_error: !execResult.success,
      });
    }

    // Reconstruct Anthropic-format content blocks for message history
    const assistantContent = [];
    if (response.content) assistantContent.push({ type: 'text', text: response.content });
    for (const tc of response.toolCalls) {
      assistantContent.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input });
    }
    messages.push({ role: 'assistant', content: assistantContent });
    messages.push({ role: 'user', content: toolResultBlocks });

    // If Claude signals stop, break
    if (response.stopReason === 'end_turn') {
      const finalText = response.content || '';
      if (finalText.trim()) {
        memoriesCreated += await storeSkillMemories(finalText, skill);
      }
      completionReason = 'end_turn';
      break;
    }
  }

  if (!completionReason) {
    const err = new Error(`Skill "${skill.name}" did not complete within ${MAX_TURNS} agent turns`);
    err.code = 'MEMDA_SKILL_INCOMPLETE';
    throw err;
  }

  const duration = Date.now() - startTime;
  return {
    status: 'success',
    completionReason,
    memoriesCreated,
    toolCalls: allToolCalls.length,
    toolCallDetails: allToolCalls,
    toolResultDetails: allToolResults,
    duration,
    model: resolvedModel,
  };
  } catch (err) {
    err.skillRunOutcome = {
      status: 'failure',
      error: err,
      stderr_tail: err.stderr_tail,
      memoriesCreated,
      toolCalls: allToolCalls.length,
      toolCallDetails: allToolCalls,
      toolResultDetails: allToolResults,
      duration: Date.now() - startTime,
      model: resolvedModel,
    };
    throw err;
  }
}

function filterToolsForSkill(tools = [], skill = {}) {
  const allowed = normalizeAllowedToolsForSkill(skill);
  if (!allowed.length || allowed.includes('*')) return tools;
  const allowedSet = new Set(allowed.map((item) => item.toLowerCase()));
  return (tools || []).filter((tool) => {
    const names = [
      tool?.name,
      tool?.tool,
      tool?.id,
      tool?.server && tool?.name ? `${tool.server}.${tool.name}` : '',
      tool?.server && tool?.name ? `${tool.server}__${tool.name}` : '',
    ].map((item) => String(item || '').toLowerCase()).filter(Boolean);
    return names.some((name) => allowedSet.has(name));
  });
}

function normalizeAllowedToolsForSkill(skill = {}) {
  try {
    const { normalizeAllowedTools } = require('./skill-loader');
    const normalized = normalizeAllowedTools(skill);
    if (normalized.length) return normalized;
  } catch {}
  const raw = skill.allowed_tools || skill.allowedTools || skill['allowed-tools'] || skill.permissions || [];
  const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return values
    .map((item) => (typeof item === 'string' ? item : item?.tool || item?.name || item?.id || ''))
    .map((item) => String(item || '').trim())
    .filter(Boolean);
}

function buildDefaultPrompt(skill, ownerName) {
  return `Execute the skill "${skill.name}": ${skill.description || 'Fetch data and return observations.'}

Return your findings as a list of observations. Each observation should be a factual statement about what you found. The data will be stored as memories in ${ownerName}'s brain.`;
}

async function storeSkillMemories(text, skill) {
  // Parse text into individual memories
  const lines = text.split('\n').filter(l => l.trim() && l.trim().length > 10);
  let count = 0;
  for (const line of lines) {
    const cleaned = line.replace(/^[-*\u2022]\s*/, '').trim();
    if (!cleaned) continue;
    await brainWrite('insertMemory', {
      source: `skill:${skill.name}`,
      source_id: `skill-${skill.id}-${Date.now()}-${count}`,
      memory_type: 'observed',
      direction: 'observed',
      content: cleaned,
      timestamp: new Date().toISOString(),
      metadata: JSON.stringify({ skill_id: skill.id, skill_name: skill.name }),
    });
    count++;
  }
  return count;
}

module.exports = {
  runSkill,
  _runSkillInternal,
  filterToolsForSkill,
};
