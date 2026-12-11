'use strict';
// Claude Code wakes an idle agent with a UserPromptSubmit whose prompt is a task-notification block naming the
// finished background task. Start-anchored: a user prompt that merely quotes the tag mid-text is not one. The
// start-anchored test is the shared provenance classifier's (the one home of the marker text).
// Returns { id, status } or undefined (also when the id or the status is missing).
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

function parseTaskNotification(prompt) {
  if (typeof prompt !== 'string') return undefined;
  if (classifyUserProvenance({ provider: 'claude', text: prompt }).provenance !== 'task_notification') return undefined;
  const id = /<task-id>([^<]{1,80})<\/task-id>/.exec(prompt);
  const status = /<status>([a-z_]{1,24})<\/status>/.exec(prompt);
  if (!id || !status) return undefined;
  return { id: id[1], status: status[1] };
}

module.exports = { parseTaskNotification };
