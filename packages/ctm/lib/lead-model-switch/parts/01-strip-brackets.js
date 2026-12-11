'use strict';
const S = require('../state');



// historyPreparationMessage / parkRefusalDetail / PARK_REFUSAL_SENTENCES: see the approved helper.

function stripBrackets(value) {
  return String(value == null ? '' : value).trim().replace(/\[[^\]]*\]$/, '').trim().toLowerCase();
}

// Same canonicaliser the Memda chip uses (lib/memda-session-model-catalog.js canonicalModelId:
// strips dated/@latest suffixes, normalises claude-x.y vs claude-x-y), plus the Claude alias case:
// `--model sonnet` runs a dated concrete id.
function modelsMatch(agent, requested, observed) {
  const r = stripBrackets(requested);
  const o = stripBrackets(observed);
  if (!r || !o) return false;
  if (r === o) return true;
  const rc = S.canonicalModelId(r);
  const oc = S.canonicalModelId(o);
  if (rc && rc === oc) return true;
  if (agent === 'claude' && S.CLAUDE_ALIASES.includes(r)) return oc === `claude-${r}` || oc.startsWith(`claude-${r}-`);
  return false;
}

// Minimal check: Claude leads take a claude-* id or one of the model aliases; Codex has no check here.
function isSwitchableModel(agent, modelId) {
  if (agent !== 'claude') return true;
  const id = stripBrackets(modelId);
  return S.CLAUDE_ALIASES.includes(id) || id.startsWith('claude-');
}

function unsupportedReason(info) {
  if (info.type === 'memda') return 'memda';
  if (!info.agent || info.agent === 'shell') return 'shell';
  if (!S.SUPPORTED_AGENTS.includes(info.agent)) return 'agent_unknown';
  // A live session goes to park, which relaunches a never-prompted one fresh
  // (lib/park-fresh-relaunch.js); only a parked placeholder with no resume id cannot be restored.
  if (!info.resumeId && !info.live) return 'no_resume_id';
  return '';
}
exports.stripBrackets = stripBrackets;
exports.modelsMatch = modelsMatch;
exports.isSwitchableModel = isSwitchableModel;
exports.unsupportedReason = unsupportedReason;
