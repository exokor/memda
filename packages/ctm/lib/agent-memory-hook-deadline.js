'use strict';

// The `start` route (Claude's
// `UserPromptSubmit`) is the one whose response carries the memory briefing, which CTM composes only
// after the recall's own deadline has settled. Its OUTER cap must stay larger than that inner one, or
// the recall is cut off and no briefing is delivered. The chain nests:
//
//   broker race 7,152 ms (lib/agent-memory-broker.js#DEFAULT_DEADLINE_MS = 6,000 + V, V = the verifier's
// p99 plus the 300 ms offset)
//     < this cap 8,152 ms
//       < hang guard 10,152 ms (bin/agent-memory-hook.js#HANG_STOP_MS)
//         < every installed native hook timeout 12 s (lib/agent-hooks-codex-workspace.js#EVENT_SPECS,
//           lib/agent-hooks-gemini-settings.js#GEMINI_TIMEOUT_MS, lib/agent-hooks-installer/parts/
//           01-functions.js#CURSOR_HOOK_TIMEOUT_S)
//
// Every other route keeps the 2 s default (bin/claude-hook.js#HOOK_RESPONSE_TIMEOUT_MS).
//
// A LEAF on purpose: zero requires. bin/claude-hook.js needs only this number, and its own import graph
// reaches the whole CTM landing/test-env closure — tools/test-reach-lint.js counts every test file that
// transitively imports a module, and a test file that needed the cap through bin/claude-hook.js pushed
// packages/shared/github-account-selection.js over the 25 % hub ceiling for no reason. bin/claude-hook.js still
// re-exports the same name, so importers that already go through the hook keep working.
const MEMORY_HOOK_RESPONSE_TIMEOUT_MS = 8152;

module.exports = { MEMORY_HOOK_RESPONSE_TIMEOUT_MS };
