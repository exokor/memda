'use strict';

const LABELS = Object.freeze({
  off: 'Off', on: 'On', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'Extra high', max: 'Maximum',
});

function options(values) {
  return values.map(value => ({ value, label: LABELS[value] || value }));
}

function control(mode, values = [], nativeDefault = null, note = '') {
  const codingDefault = values.includes('medium')
    ? 'medium'
    : (mode === 'binary'
      ? (values.includes(nativeDefault) ? nativeDefault : (values.includes('on') ? 'on' : null))
      : (values.includes(nativeDefault) ? nativeDefault : null));
  return {
    mode,
    default_value: null,
    default_label: 'Model default',
    native_default: nativeDefault,
    coding_default_value: codingDefault,
    coding_default_label: codingDefault ? `Coding default (${LABELS[codingDefault] || codingDefault})` : 'Model default',
    values: options(values),
    override_supported: values.length > 0,
    route_coverage: 'all',
    note,
  };
}

// Claude model ids come in two schemes — modern `claude-<family>-<major>[-<minor>]`
// (claude-opus-4-8, claude-opus-5, claude-fable-5) and legacy
// `claude-<major>[-<minor>]-<family>` (claude-3-5-sonnet-20241022) — and may
// arrive with gateway prefixes (us.anthropic., anthropic/) or trailing
// date/version tags (-20251001, @20251101, -v1:0). Match anywhere in the id and
// cap the minor at two digits so an 8-digit date suffix is never read as one.
const CLAUDE_MODERN_RE = /claude-([a-z]+)-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/;
const CLAUDE_LEGACY_RE = /claude-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?-([a-z]+)/;

function parseClaudeModel(modelId) {
  const model = String(modelId || '').toLowerCase();
  let match = CLAUDE_MODERN_RE.exec(model);
  if (match) return { family: match[1], major: Number(match[2]), minor: Number(match[3] || 0) };
  match = CLAUDE_LEGACY_RE.exec(model);
  if (match) return { family: match[3], major: Number(match[1]), minor: Number(match[2] || 0) };
  return null;
}

function claudeAtLeast(parsed, major, minor = 0) {
  return parsed.major > major || (parsed.major === major && parsed.minor >= minor);
}

// Effort matrix per https://platform.claude.com/docs/en/build-with-claude/effort:
// every Claude 4.6+ model takes low/medium/high/max with a native default of
// high; xhigh exists on Opus 4.7+ and the entire Claude 5+ generation, but not
// the 4.6 pair. Newer generations inherit the full ladder by version comparison
// instead of per-model spellings. Opus 4.5 nominally supports effort but only
// alongside budget_tokens thinking, which is not the request shape
// providerReasoningParams emits, so it deliberately stays fixed.
function claudeEffortValues(parsed) {
  if (!parsed || !claudeAtLeast(parsed, 4, 6)) return null;
  const xhigh = claudeAtLeast(parsed, 5) || (parsed.family === 'opus' && claudeAtLeast(parsed, 4, 7));
  return xhigh
    ? ['off', 'low', 'medium', 'high', 'xhigh', 'max']
    : ['off', 'low', 'medium', 'high', 'max'];
}

// gpt-5.4+ and gpt-6+ (any suffix) reject reasoning_effort on a tool
// turn. Duplicated from packages/agent/llm/openai.js's TOOL_TURN_REJECTS_REASONING_RE
// (packages/shared/ must not require packages/agent/llm); a unit test asserts the two regex
// sources are byte-identical.
const TOOL_TURN_REJECTS_REASONING_RE = /^gpt-(?:5\.(?:[4-9]|\d{2,})|[6-9]|\d{2,})(?:[-.@]|$)/i;

function resolveReasoningControl({ providerType, modelId } = {}) {
  const provider = String(providerType || '').toLowerCase();
  const model = String(modelId || '').toLowerCase();

  if (provider === 'openai' && /^(gpt-5|o[1-9])/.test(model)) {
    const values = /^gpt-5(?:\.\d+)?(?:-|$)/.test(model)
      ? ['low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'];
    if (TOOL_TURN_REJECTS_REASONING_RE.test(model)) {
      const result = control('levels', values, null,
        'Applies to chat turns only — OpenAI runs tool-calling Chat Completions turns at effort none (model default).');
      result.tool_turn_effort = 'none';
      return result;
    }
    return control('levels', values, null, 'Uses the model provider default when unset.');
  }

  if (provider === 'anthropic') {
    const values = claudeEffortValues(parseClaudeModel(model));
    if (values) return control('levels', values, 'high', 'Adaptive thinking defaults to High.');
  }

  if (provider === 'google' && /^gemini-3/.test(model)) {
    const nativeDefault = /3\.5.*flash/.test(model) ? 'medium' : 'high';
    const values = /pro/.test(model)
      ? ['low', 'medium', 'high']
      : ['minimal', 'low', 'medium', 'high'];
    return control('levels', values, nativeDefault, `Gemini defaults to ${LABELS[nativeDefault]}.`);
  }

  if (provider === 'deepseek' && /deepseek-v4/.test(model)) {
    if (/flash/.test(model)) return control('levels', ['off', 'high', 'max'], 'off');
    return control('levels', ['high', 'max'], 'max');
  }

  if (provider === 'moonshot' && /kimi-k2(?:\.|-|$)/.test(model)) {
    return control('binary', ['off', 'on'], /k2\.[567]|thinking/.test(model) ? 'on' : null);
  }
  if (provider === 'zai' && /^glm-(?:4\.5|4\.6|5)/.test(model)) {
    return control('binary', ['off', 'on'], /glm-5/.test(model) ? 'on' : null);
  }
  if (provider === 'ollama' && /gpt-oss/.test(model)) {
    return control('levels', ['low', 'medium', 'high'], null);
  }
  if (provider === 'ollama' && /(deepseek-r1|qwen3|gemma4)/.test(model)) {
    return control('binary', ['off', 'on'], null);
  }
  return control('fixed', [], null, 'This model does not expose a configurable effort override.');
}

function intersectReasoningControls(controls = []) {
  if (!controls.length) return control('fixed');
  if (controls.some(item => !item || item.mode === 'fixed' || !item.override_supported)) {
    return control('fixed', [], controls[0]?.native_default || null,
      'No effort override is supported across every eligible route.');
  }
  const first = controls[0];
  const common = first.values
    .map(item => item.value)
    .filter(value => controls.every(item => item.values.some(option => option.value === value)));
  if (!common.length) return control('fixed', [], first.native_default || null);
  const mode = controls.every(item => item.mode === first.mode) ? first.mode : 'levels';
  return {
    ...control(mode, common, first.native_default, first.note),
    route_coverage: 'all',
    // tool_turn_effort otherwise never reaches a consumer past this
    // point — model-catalog.js's multi-route resolution goes through here,
    // and control() doesn't set the field, so it must be re-applied when
    // every eligible route agrees on the same tool-turn effort.
    ...(controls.every(item => item.tool_turn_effort === first.tool_turn_effort) && first.tool_turn_effort !== undefined
      ? { tool_turn_effort: first.tool_turn_effort }
      : {}),
  };
}

function validateReasoningEffort(reasoningControl, value) {
  if (value === null || value === undefined || value === '') return null;
  const normalized = String(value).toLowerCase();
  if (!reasoningControl?.override_supported) {
    throw new Error('This model does not support an effort override');
  }
  if (!reasoningControl.values.some(option => option.value === normalized)) {
    throw new Error(`Reasoning effort "${normalized}" is not supported by this model and route`);
  }
  return normalized;
}

function resolveCodingReasoningEffort(reasoningControl, value) {
  if (value !== null && value !== undefined && value !== '') {
    return validateReasoningEffort(reasoningControl, value);
  }
  return reasoningControl && reasoningControl.coding_default_value
    ? validateReasoningEffort(reasoningControl, reasoningControl.coding_default_value)
    : null;
}

function providerReasoningParams(providerType, effort) {
  if (effort == null || effort === '') return {};
  const provider = String(providerType || '').toLowerCase();
  const value = String(effort).toLowerCase();
  if (provider === 'openai' || provider === 'deepseek') return { reasoning_effort: value };
  if (provider === 'anthropic') {
    if (value === 'off') return {};
    return { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: value } };
  }
  if (provider === 'google') return { thinkingConfig: { thinkingLevel: value.toUpperCase() } };
  if (provider === 'moonshot') return { thinking: value === 'off' ? 'disabled' : 'enabled' };
  // Z.ai's real wire shape is an object, not a string — see
  // packages/agent/llm/zai.js:165-173 (`thinking: { type: 'enabled' | 'disabled' }`).
  if (provider === 'zai') return { thinking: { type: value === 'off' ? 'disabled' : 'enabled' } };
  if (provider === 'ollama') return { think: value === 'off' ? false : (value === 'on' ? true : value) };
  return {};
}

module.exports = {
  parseClaudeModel,
  claudeAtLeast,
  resolveReasoningControl,
  intersectReasoningControls,
  validateReasoningEffort,
  resolveCodingReasoningEffort,
  TOOL_TURN_REJECTS_REASONING_RE,
  providerReasoningParams,
};
