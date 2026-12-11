'use strict';

function classifyTaskType(content) {
  if (!content) return 'chat';
  const lower = content.toLowerCase();
  if (/\b(function|class|const |let |var |import |require\(|def |async |await |return )\b/.test(content)) return 'coding';
  if (/\b(fix|bug|error|implement|refactor|test|deploy|build)\b/i.test(lower)) return 'coding';
  if (/\b(plan|design|architect\w*|roadmap|strategy|prioritize|brainstorm|spec\b|tradeoffs?|trade-offs?|discuss|proposal)\b/i.test(lower)) return 'planning';
  if (/\b(what is|how do|explain|why does|describe|compare)\b/i.test(lower)) return 'qa';
  if (/\b(slack|reply|respond|message|dm|channel)\b/i.test(lower)) return 'slack-reply';
  return 'chat';
}

module.exports = { classifyTaskType };
