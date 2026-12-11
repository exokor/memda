'use strict';

// A Claude agent session's `jsonl_path` may name its backup twin (`<id>.jsonl.bak`) rather than the
// live `<id>.jsonl`. `claude --resume <id>` re-opens the LIVE file, and the transcript manifest, the
// trash index and the archive restore ladder are all keyed by that live path, so every resume-ladder
// input and restore target is normalized to it here.
//
// The `.bak` itself stays a read source for history exactly where it is today (the launch preflight's
// `restoreFromBak` discovery, `findClaudeResumeTranscript`); only the resume TARGET moves. A path that
// is not a `.jsonl.bak` twin is returned unchanged, so this is a no-op everywhere else.

const BAK_SUFFIX = '.jsonl.bak';

/** `<id>.jsonl.bak` -> `<id>.jsonl`; any other path is returned unchanged (trimmed). */
function claudeResumeTargetPath(jsonlPath) {
  const p = String(jsonlPath || '').trim();
  return p.endsWith(BAK_SUFFIX) ? p.slice(0, -'.bak'.length) : p;
}

module.exports = { claudeResumeTargetPath };
