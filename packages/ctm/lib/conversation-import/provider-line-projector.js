'use strict';

// options.seedBytes (from lib/resume-lineage.seedSkipFor, looked up once per file by the caller):
// lines that end inside a CTM-seeded prefix are already in the store -- dropped before JSON.parse.
//
// `strictOriginWindow: true` is a PROOF-ONLY read mode. A normal ingest is
// TOLERANT -- an unparseable line is skipped and the read continues -- and that tolerance is exactly
// what makes ordinary ingest output unusable as a statement that "every user occurrence in this span
// was seen". In strict mode the same projector REJECTS the window with a FIXED typed code instead:
// a malformed record means a user occurrence may have been silently skipped, and a dropped
// duplicate Codex user witness means a second equal occurrence was erased. Nothing here upgrades a
// body/timestamp equality into a provider identity; it only refuses to call an incomplete read
// complete. Ordinary ingest behaviour is byte-for-byte unchanged.
const STRICT_WINDOW_PARSE_ERROR = 'CTM_ORIGIN_PROOF_WINDOW_PARSE';
const STRICT_WINDOW_DEDUPE_ERROR = 'CTM_ORIGIN_PROOF_WINDOW_DEDUPE';

function strictWindowError(code) {
  // Fixed, typed, and message-free: no input value, path, session id or body text is ever echoed.
  const error = new Error('origin proof window is incomplete');
  error.code = code;
  return error;
}

function projectProviderLines(lines, options = {}) {
  const seedBytes = Number(options.seedBytes) > 0 ? Number(options.seedBytes) : 0;
  const state = options.state && typeof options.state === 'object' ? options.state : {};
  const strict = options.strictOriginWindow === true || state.strictOriginWindow === true;
  const messages = [];
  let recordsParsed = 0;
  for (const lineInfo of Array.isArray(lines) ? lines : []) {
    if ((options.deadline > 0 && Date.now() >= options.deadline) || options.shouldCancel?.()) {
      const error = new Error('Transcript parse cancelled');
      error.code = options.deadline > 0 && Date.now() >= options.deadline
        ? 'CTM_READ_POOL_REQUEST_EXPIRED'
        : 'CTM_READ_POOL_REQUEST_CANCELLED';
      throw error;
    }
    // A seeded-prefix skip is a witness the strict reread did not see either, so the proof window
    // is refused rather than silently narrowed. The proof rerader never passes seedBytes.
    if (seedBytes && lineInfo.byteEnd <= seedBytes) {
      if (strict) throw strictWindowError(STRICT_WINDOW_PARSE_ERROR);
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(lineInfo.line);
    } catch {
      if (strict) throw strictWindowError(STRICT_WINDOW_PARSE_ERROR);
      continue;
    }
    recordsParsed += 1;
    for (const message of options.messagesFromEntry(entry, options.provider, state)) {
      if (!message || !message.text) continue;
      messages.push(options.boundMessage(message, options.filePath, lineInfo));
    }
  }
  // The Codex user deduper drops the second occurrence of one echoed user turn — the right ingest
  // behaviour, and precisely why a read that took that path cannot prove it saw every occurrence.
  if (strict && state.proofWindowDedupedUser) throw strictWindowError(STRICT_WINDOW_DEDUPE_ERROR);
  return { messages, recordsParsed };
}

module.exports = {
  projectProviderLines,
  STRICT_WINDOW_PARSE_ERROR,
  STRICT_WINDOW_DEDUPE_ERROR,
};
