'use strict';

// Admission for a RECORDED browser-split maintained edit.
//
// The split-commit proof (splitVerifyResult in tools/check-isolated-commit.js) re-splits the PARENT's monolith,
// so it can only ever prove an INITIAL split: after a split the parent's entry is a loader, and the
// analyzer refuses it ("not a single top-level IIFE"). A maintained edit that the recorder
// `node tools/split-file.js record --browser [--resplit]` has written is proved differently -- the
// recording is replayed against the HEAD tree and must reproduce the staged bytes exactly -- and
// this module is the checker's half of that proof.
//
// The predicate is the append-only provenance ledger lint/split-records.jsonl in the staged set: it
// is only ever written by the recorder, so its presence (and nothing else, in particular not the
// commit message, which git has not written yet at pre-commit time) selects this proof. With no such
// ledger staged, behaviour is unchanged and an initial split still goes through `verify --staged`.
//
// This logic lives here, not in tools/check-isolated-commit.js, because that file is at its size
// budget; the hook there injects the spawn and calls splitRecordResult.

// The append-only provenance ledger tools/split-file/browser-record.js appends one row to per changed
// owner (its own LEDGER constant).
const SPLIT_RECORDS_LEDGER = 'lint/split-records.jsonl';

// The proof is the recorder itself: `node tools/split-file.js record --browser --verify-staged`, spawned
// the way splitVerifyResult spawns `verify` (same cwd, same node). Exit 0 admits the commit's
// recorded files; any other status, a spawn error or unreadable output refuses, quoting the proof's
// own output so the failure names the mismatched path.
function splitRecordResult(options = {}) {
  // The spawn itself stays in tools/check-isolated-commit.js (the registered process-role owner, next
  // to splitVerifyResult's identical spawn); without an injected runner this proof fails closed.
  const runner = options.runRecordVerify;
  if (typeof runner !== 'function') return { ok: false, reason: `split record proof has no runner (${SPLIT_RECORDS_LEDGER})` };
  let result;
  try {
    result = runner(['record', '--browser', '--verify-staged']);
  } catch (error) {
    return { ok: false, reason: `split record proof could not run (${SPLIT_RECORDS_LEDGER}): ${error.message}` };
  }
  const output = `${result?.stdout || ''}${result?.stderr || ''}`.trim();
  if (result && result.status === 0) {
    return {
      ok: true,
      exemption: 'split-record',
      reason: `split record admitted: ${output || `${SPLIT_RECORDS_LEDGER} reproduced by the recorder`}`,
    };
  }
  const status = result && Number.isInteger(result.status) ? result.status : null;
  const detail = output || `record --browser --verify-staged exited ${status === null ? 'without a status' : status}`;
  return { ok: false, reason: `split record failed its proof (${SPLIT_RECORDS_LEDGER}):\n${detail}` };
}

module.exports = { splitRecordResult, SPLIT_RECORDS_LEDGER };
