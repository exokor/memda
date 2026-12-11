'use strict';

/**
 * Schema-driven tool-call validation + repair prompts.
 *
 * Small local models (e.g. Gemma E4B) fail tool-use in two avoidable ways:
 *   - they emit a tool call with empty `{}` args, or missing required fields;
 *   - they emit a no-op edit where old_string === new_string.
 *
 * Both are fixable at the harness level — no fine-tuning — by validating the
 * call against the tool's own JSON schema (`input_schema.required`) and, when a
 * turn produced only invalid calls, feeding back a corrective prompt that names
 * the tool and the exact fields it must supply. This is provider/tool-agnostic:
 * it reads whatever tool catalog the run was given.
 */

const EDIT_TOOLS = new Set(['edit_file', 'multi_edit', 'apply_patch']);

function snapshotToolNames(tools) {
  if (!Array.isArray(tools)) return new Set();
  return new Set(tools
    .map((tool) => {
      const name = tool?.name;
      return typeof name === 'string' ? name : '';
    })
    .filter(Boolean));
}

function snapshotOfferedTools(originalNames, finalTools) {
  if (!(originalNames instanceof Set) || !Array.isArray(finalTools)) return Object.freeze([]);
  const names = new Set();
  const tools = [];
  for (const tool of finalTools) {
    const name = tool?.name;
    if (!name || !originalNames.has(name) || names.has(name)) continue;
    names.add(name);
    tools.push(Object.freeze({ ...tool, name }));
  }
  return Object.freeze(tools);
}

function toolNotOfferedResult(name) {
  return {
    error: `Tool \"${String(name || '')}\" was not offered for this request.`,
    code: 'MEMDA_TOOL_NOT_OFFERED',
    blocked: true,
  };
}

function toolByName(tools = [], name = '') {
  return (Array.isArray(tools) ? tools : []).find((tool) => (tool?.name || tool?.tool) === name) || null;
}

/** Required field names for a tool, or null if the tool is unknown. */
function toolRequiredFields(tools = [], name = '') {
  const tool = toolByName(tools, name);
  if (!tool) return null;
  const schema = tool.input_schema || tool.inputSchema || tool.parameters || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  return required.map(String);
}

function isBlank(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function callInput(call = {}) {
  const input = call.input || call.args || call.arguments || {};
  return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

/**
 * Validate one tool call against the catalog.
 * @returns {{ ok: boolean, problem: string|null, missing: string[], name: string }}
 */
function validateToolCall(call = {}, tools = []) {
  const name = String(call.name || call.tool || '').trim();
  const input = callInput(call);

  if (!name) return { ok: false, problem: 'unknown_tool', missing: [], name };
  const required = toolRequiredFields(tools, name);
  if (required === null) return { ok: false, problem: 'unknown_tool', missing: [], name };

  const missing = required.filter((field) => isBlank(input[field]));
  if (missing.length) {
    const allMissing = missing.length === required.length;
    return { ok: false, problem: allMissing ? 'empty_args' : 'missing_required', missing, name };
  }

  if (EDIT_TOOLS.has(name) && typeof input.old_string === 'string' && input.old_string === input.new_string) {
    return { ok: false, problem: 'noop_edit', missing: [], name };
  }

  return { ok: true, problem: null, missing: [], name };
}

/**
 * Validate a batch of calls from one turn.
 * @returns {{ valid, invalid, proseOnly, allInvalid, malformedCount, problems }}
 */
function validateToolCalls(calls = [], tools = []) {
  const list = Array.isArray(calls) ? calls : [];
  const valid = [];
  const invalid = [];
  for (const call of list) {
    const verdict = validateToolCall(call, tools);
    if (verdict.ok) valid.push({ call, verdict });
    else invalid.push({ call, verdict });
  }
  return {
    valid,
    invalid,
    proseOnly: list.length === 0,
    allInvalid: list.length > 0 && valid.length === 0,
    malformedCount: invalid.length,
    problems: invalid.map((entry) => entry.verdict),
  };
}

function describeRequired(tools, name) {
  const required = toolRequiredFields(tools, name);
  if (!required || !required.length) return '';
  return ` Required fields for ${name}: ${required.join(', ')}.`;
}

/** A corrective message to feed back to the model after a bad turn. */
function buildToolRepairMessage(validation = {}, tools = []) {
  if (validation.proseOnly) {
    return '[SYSTEM] You did not call any tool. Respond with exactly one tool call (not prose) '
      + 'to make progress, using a tool from the provided catalog with all required fields filled in.';
  }
  const lines = ['[SYSTEM] Your previous tool call(s) were invalid and were not executed. Fix and retry:'];
  for (const problem of validation.problems || []) {
    if (problem.problem === 'unknown_tool') {
      lines.push(`- "${problem.name || 'unknown'}" is not a known tool. Use a tool from the provided catalog.`);
    } else if (problem.problem === 'empty_args') {
      lines.push(`- ${problem.name} was called with empty arguments.${describeRequired(tools, problem.name)}`);
    } else if (problem.problem === 'missing_required') {
      lines.push(`- ${problem.name} is missing required field(s): ${problem.missing.join(', ')}.${describeRequired(tools, problem.name)}`);
    } else if (problem.problem === 'noop_edit') {
      lines.push(`- ${problem.name} had old_string identical to new_string (no-op). Provide a real change.`);
    }
  }
  return lines.join('\n');
}

/**
 * Decide whether a turn should trigger a corrective re-prompt. Pure so the
 * orchestrator's wiring is unit-testable without a live model.
 * @returns {{ shouldRepair: boolean, reason: string, message: string|null, problems: object[] }}
 */
function planToolCallRepair({ toolCalls = [], tools = [], repairs = 0, maxRepairs = 2, enabled = true } = {}) {
  if (!enabled) return { shouldRepair: false, reason: 'disabled', message: null, problems: [] };
  // Prose-only (no calls) is handled by the no-action guard, not here.
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { shouldRepair: false, reason: 'no_calls', message: null, problems: [] };
  }
  const validation = validateToolCalls(toolCalls, tools);
  if (!validation.allInvalid) {
    return { shouldRepair: false, reason: 'has_valid_call', message: null, problems: validation.problems };
  }
  if (repairs >= maxRepairs) {
    return { shouldRepair: false, reason: 'budget_exhausted', message: null, problems: validation.problems };
  }
  return {
    shouldRepair: true,
    reason: 'all_invalid',
    message: buildToolRepairMessage(validation, tools),
    problems: validation.problems,
  };
}

module.exports = {
  EDIT_TOOLS,
  snapshotToolNames,
  snapshotOfferedTools,
  toolNotOfferedResult,
  toolByName,
  toolRequiredFields,
  validateToolCall,
  validateToolCalls,
  buildToolRepairMessage,
  planToolCallRepair,
};
