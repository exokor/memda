'use strict';

// The tool-name -> action-kind classifier the per-turn action digest counts by
// (lib/session-action-digest.js). It is a LEAF on purpose: lib/agent-doc-writes.js needs only this
// classifier, and reaching it through session-action-digest.js put the whole transcript store behind
// packages/shared/owner-sinks.js (and so behind every Memda test that loads the writing pack) —
// tools/test-reach-lint.js measured that as +134 hub files. Pure: no I/O, no requires.

const SHELL = new Set(['bash', 'shell', 'exec', 'exec_command', 'local_shell', 'container.exec', 'write_stdin', 'bashoutput', 'killshell']);
const READ = new Set(['read', 'view_image', 'notebookread']);
const EDIT = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch']);
const SEARCH = new Set(['grep', 'glob', 'ls', 'toolsearch', 'tool_search']);
const WEB = new Set(['webfetch', 'websearch', 'web_search', 'web_search_call']);
const AGENT = new Set(['agent', 'task', 'spawn_agent', 'send_input', 'wait', 'close_agent', 'sendmessage']);

function kindOf(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('mcp__') || n.split('.')[0] === 'mcp' && n.includes('.')) return 'mcp';
  if (SHELL.has(n)) return 'shell';
  if (READ.has(n)) return 'read';
  if (EDIT.has(n)) return 'edit';
  if (SEARCH.has(n)) return 'search';
  if (WEB.has(n)) return 'web';
  if (AGENT.has(n)) return 'agent';
  return 'other';
}

module.exports = { kindOf };
