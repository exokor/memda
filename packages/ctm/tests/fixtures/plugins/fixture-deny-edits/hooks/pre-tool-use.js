'use strict';
// Fixture contribution: deny any Write/Edit whose target path names DENYME.
// A SENTINEL that only a test payload carries, so a matching edit proves the seam ran and a
// non-matching one proves it stayed silent. Reads the file path out of either provider's payload:
// Claude's `tool_input.file_path`/`notebook_path`, or Codex's `apply_patch` body.

function targetOf(payload) {
  const input = payload && payload.tool_input;
  if (!input || typeof input !== 'object') return '';
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.notebook_path === 'string') return input.notebook_path;
  // Codex's apply_patch: the patch text (including the `*** Update File:` line) is `tool_input.input`.
  if (typeof input.input === 'string') return input.input;
  if (typeof input.patch === 'string') return input.patch;
  return '';
}

module.exports.decide = function decide(payload) {
  const target = targetOf(payload);
  if (target.includes('DENYME')) return { decision: 'deny', reason: `fixture-deny-edits refuses ${target}` };
  return null;
};
