'use strict';

const { deriveExternalActionLedger } = require('../lib/external-action-ledger');

const VERIFICATION_TOOL_NAME_RE = /(?:test|verify|screenshot|smoke|diagnostic|lint|build|check_url|url_check|pdf_info|pdf_render_pages|make_pdf)/i;
// A run_shell command counts as verification ONLY when it invokes a real
// test/lint/build runner. The old pattern matched the bare words
// test|spec|lint|build|typecheck anywhere in the command JSON, so the
// shell-builtin existence probe `test -d node_modules && echo ...` (and any
// path containing "test") classified as a SUCCESSFUL verification — which both
// over-credited acceptance evidence and tripped the stream loop's
// verified-after-edit early exit, ending coding turns with no final answer.
const VERIFICATION_COMMAND_RE = new RegExp([
  // package-manager script runners (`npm test`, `npm run build`, `bun run lint`, …)
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:test\b|run\s+\S+)`,
  // direct test/lint/type runners
  String.raw`\b(?:pytest|jest|mocha|vitest|playwright|tsc|eslint|stylelint|ruff|mypy|flake8|rspec|phpunit)\b`,
  String.raw`\bnode\s+--(?:test|check)\b`,
  // language toolchains
  String.raw`\b(?:cargo|go)\s+(?:test|build|check|vet)\b`,
  String.raw`\bmake\s+(?:test|check|lint|build)\b`,
  String.raw`\bmvn\s+(?:test|verify|package)\b`,
  String.raw`\bgradlew?\s+(?:test|build|check)\b`,
  // frontend build/lint CLIs
  String.raw`\b(?:vue-cli-service|vite|webpack|rollup|esbuild|next|nuxt|ng)\s+(?:test|lint|build|typecheck|e2e)\b`,
  // misc verification probes
  String.raw`\bgit\s+diff\s+--check\b`,
  String.raw`\bcurl\s+[^|;&]*(?:localhost|127\.0\.0\.1)`,
  String.raw`\b(?:check_url|pdfinfo|pdftoppm|pdftotext)\b`,
].join('|'), 'i');

function callName(call = {}) {
  return String(call.name || call.tool || '');
}

function callInput(call = {}) {
  return call.input || call.args || {};
}

function inputHashFor(call = {}) {
  if (call.inputHash) return String(call.inputHash);
  try {
    return JSON.stringify(callInput(call)).slice(0, 500);
  } catch {
    return String(callInput(call)).slice(0, 500);
  }
}

function hasResultEvidence(call = {}) {
  return Object.prototype.hasOwnProperty.call(call, 'result')
    || Object.prototype.hasOwnProperty.call(call, 'ok')
    || Object.prototype.hasOwnProperty.call(call, 'success')
    || Object.prototype.hasOwnProperty.call(call, 'exitCode')
    || Boolean(call.error);
}

function toolResultSucceeded(call = {}) {
  const result = Object.prototype.hasOwnProperty.call(call, 'result') ? call.result : call;
  if (call.error === true || typeof call.error === 'string') return false;
  if (!hasResultEvidence(call)) return false;
  if (result && typeof result === 'object') {
    if (result.error) return false;
    if (result.ok === false || result.success === false) return false;
    if (typeof result.exitCode === 'number' && result.exitCode !== 0) return false;
  }
  if (call.ok === false || call.success === false) return false;
  if (typeof call.exitCode === 'number' && call.exitCode !== 0) return false;
  return true;
}

function isVerificationToolCall(call = {}) {
  const name = callName(call);
  const input = String(inputHashFor(call));
  if (name === 'browser_screenshot' || name === 'browser_smoke_test' || name === 'check_url' || name === 'url_check'
      || name === 'pdf_info' || name === 'pdf_render_pages' || name === 'make_pdf') return true;
  if (name === 'run_shell') return VERIFICATION_COMMAND_RE.test(input);
  return VERIFICATION_TOOL_NAME_RE.test(name);
}

function isSuccessfulVerificationToolCall(call = {}) {
  return isVerificationToolCall(call) && toolResultSucceeded(call);
}

function hasVerificationEvidence(toolCallHistory = []) {
  return (toolCallHistory || []).some(isSuccessfulVerificationToolCall)
    || hasExternalActionReadBackEvidence(toolCallHistory);
}

function hasExternalActionReadBackEvidence(toolCallHistory = []) {
  const ledger = deriveExternalActionLedger({ toolCalls: toolCallHistory });
  return ledger.actions.some((action) => action.status === 'executed'
    && action.verification?.state === 'verified'
    && action.verification?.evidence?.kind === 'external_action_read_back');
}

function hasFailedVerificationAttempt(toolCallHistory = []) {
  return (toolCallHistory || [])
    .some((call) => isVerificationToolCall(call) && hasResultEvidence(call) && !toolResultSucceeded(call));
}

function normalizeToolCallEvidence(call = {}, result) {
  const normalized = {
    name: callName(call),
    inputHash: inputHashFor(call),
  };
  if (call.id || call.toolCallId) normalized.id = call.id || call.toolCallId;
  if (Object.prototype.hasOwnProperty.call(call, 'input')) normalized.input = call.input;
  if (Object.prototype.hasOwnProperty.call(call, 'args')) normalized.args = call.args;
  if (Object.prototype.hasOwnProperty.call(call, 'error')) normalized.error = call.error;
  if (arguments.length > 1) normalized.result = result;
  else if (Object.prototype.hasOwnProperty.call(call, 'result')) normalized.result = call.result;
  if (hasResultEvidence(normalized)) normalized.ok = toolResultSucceeded(normalized);
  return normalized;
}

function hasSuccessfulToolEvidence(toolCallHistory = [], toolName = '') {
  const expected = String(toolName || '');
  if (!expected) return false;
  return (toolCallHistory || []).some((call) => callName(call) === expected && toolResultSucceeded(call));
}

function collectToolEvidence(toolCallHistory = [], toolName = '') {
  const expected = String(toolName || '');
  return (toolCallHistory || [])
    .filter((call) => callName(call) === expected)
    .map((call) => ({
      name: callName(call),
      ok: toolResultSucceeded(call),
      result: call.result && typeof call.result === 'object' ? call.result : call,
    }));
}

function buildAcceptanceContract({
  request = '',
  subtask = {},
  changedFiles = [],
  frontend = false,
  requiresFileChanges = false,
  objectiveContract = null,
} = {}) {
  const canonical = objectiveContract
    ? require('./goal/objective-contract').parseObjectiveContract(objectiveContract)
    : null;
  const explicit = subtask.acceptance && typeof subtask.acceptance === 'object' ? subtask.acceptance : {};
  const text = `${request}\n${subtask.title || ''}\n${subtask.prompt || ''}`;
  const frontendTask = frontend || /\b(?:website|web\s?page|frontend|ui|ux|html|css|javascript|responsive|layout|browser)\b/i.test(text);
  const validators = new Set(Array.isArray(explicit.validators) ? explicit.validators : []);
  if (frontendTask) {
    validators.add('frontend.static_contract');
    validators.add('frontend.screenshot_evidence');
    validators.add('frontend.browser_runtime');
  }
  const writePolicy = canonical
    ? (canonical.mode === 'mutation' ? 'must-write' : 'may-write')
    : (explicit.write_policy || explicit.writePolicy || (requiresFileChanges ? 'must-write' : 'may-write'));
  const requirements = canonical
    ? canonical.requirements.filter((item) => item.status === 'current')
    : [];
  const contract = {
    source: canonical ? 'objective-contract' : 'legacy-heuristic',
    objectiveHash: canonical?.objectiveHash || null,
    objectiveContractVersion: canonical?.contractVersion || null,
    requirementIds: requirements.map((item) => item.requirementId),
    proofPolicies: [...new Set(requirements.map((item) => item.proofPolicy))],
    taskKind: explicit.task_kind || explicit.taskKind || (frontendTask ? 'frontend-ui' : 'code'),
    writePolicy,
    validators: [...validators],
    requiresFrontendValidation: frontendTask,
    changedFiles: [...new Set(changedFiles || [])],
    recoveryPolicy: explicit.recovery_policy || explicit.recoveryPolicy || 'retry-with-validator-failure',
  };
  Object.freeze(contract.requirementIds);
  Object.freeze(contract.proofPolicies);
  Object.freeze(contract.validators);
  Object.freeze(contract.changedFiles);
  return Object.freeze(contract);
}

function validatorFailure(name, message, detail = {}) {
  return {
    name,
    ok: false,
    message,
    detail,
  };
}

function validatorPass(name, message, detail = {}) {
  return {
    name,
    ok: true,
    message,
    detail,
  };
}

function summarizeValidatorFailures(report = {}) {
  return (report.validators || [])
    .filter((item) => item && item.ok === false)
    .map((item) => item.message || item.name)
    .filter(Boolean);
}

module.exports = {
  callName,
  callInput,
  inputHashFor,
  hasResultEvidence,
  toolResultSucceeded,
  isVerificationToolCall,
  isSuccessfulVerificationToolCall,
  hasVerificationEvidence,
  hasExternalActionReadBackEvidence,
  hasFailedVerificationAttempt,
  normalizeToolCallEvidence,
  hasSuccessfulToolEvidence,
  collectToolEvidence,
  buildAcceptanceContract,
  validatorFailure,
  validatorPass,
  summarizeValidatorFailures,
};
