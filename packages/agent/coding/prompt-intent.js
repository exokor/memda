'use strict';

// Hoisted out of coding-orchestrator.js so small, dependency-free modules
// (e.g. coding/goal/objective-contract.js) can classify a prompt as
// action-required without requiring the entire orchestrator module (huge,
// and a circular-require risk since coding-orchestrator.js itself pulls in
// goal/objective-contract.js indirectly via the coding pipeline).
//
// coding-orchestrator.js re-exports these same names so every existing
// caller/export keeps working unchanged.

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      return part?.text || part?.content || '';
    }).join('\n');
  }
  return content == null ? '' : String(content);
}

const ACTION_REQUIRED_PROMPT_RE = /\b(fix|implement|improve|update|change|edit|modify|add|remove|delete|refactor|build|create|write|generate|convert|repair|apply|run|test|verify|make)\b/i;
const NO_CHANGE_TASK_RE = /\b(review|audit|inspect|investigate|analy[sz]e|plan|design|assess|summari[sz]e|explain)\b/i;

function stripPathLikeTokens(text) {
  return String(text || '').replace(/(?:^|[\s`'"(])((?:\.?[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+)(?=[\s`'",):;.\]]|$)/g, ' ');
}

function isActionRequiredPrompt(prompt, { mode } = {}) {
  if (mode === 'plan' || mode === 'review') return false;
  const text = contentToText(prompt);
  if (/Implement the subtask above\. Use the tools/i.test(text)) return true;
  const intentText = stripPathLikeTokens(text);
  if (!ACTION_REQUIRED_PROMPT_RE.test(intentText)) return false;
  if (NO_CHANGE_TASK_RE.test(intentText) && !/\b(improve|fix|implement|update|change|edit|modify|apply|make|write|create|build)\b/i.test(intentText)) {
    return false;
  }
  return true;
}

module.exports = {
  contentToText,
  ACTION_REQUIRED_PROMPT_RE,
  NO_CHANGE_TASK_RE,
  stripPathLikeTokens,
  isActionRequiredPrompt,
};
