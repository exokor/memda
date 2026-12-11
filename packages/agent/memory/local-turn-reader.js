'use strict';

// The ONE local read-only turn reader.
//
// The judge reads every turn over CTM's HTTP API first; when that API is in cooldown the SAME turn is
// folded from CTM's own ledger, read-only, by CTM's OWN reader registry — never a second transcript
// parser. This module is the reader's ONLY home: `bin/memory-retrieval-freeze.js` (the offline
// freezer) requires it directly, and the memory judge gets it as a CALLER-INJECTED factory —
// `runMemoryJudge({ createLocalReader })` — wired by the production call sites (agent.js's
// `registerMemoryJobs`, lib/scheduler-worker-jobs.js's worker body). No judge file requires this
// module: a plain `require('./local-turn-reader')` in `memory/memory-judge.js` (or in the jobs module
// that calls it) would pull this module's CTM reader closure —
// `packages/ctm/lib/memory-injection-turn-codex.js` -> `lib/session-history.js` and its own
// requires — into the reach of every judge/jobs test, pushing files over the `hubFilesOver25Pct`
// ceiling; the injected value keeps that edge out of the reach graph entirely (and it is what
// `tools/split-file/loader-contract.js` requires — no `module.require` loader-value transfer).
//
// The dependency direction is deliberate and one-way: this leaf and the freezer reach CTM's reader; CTM
// never reaches back (no `lib → bin` require, which the dependency lint forbids).

const path = require('node:path');

// The turn key each registry reader takes the ledger's `prompt_id` under: CTM's Claude reader keys on
// `promptId`, its Codex reader on `turnId` (lib/memory-injection-turn-codex.js#TURN_READERS).
const TURN_ID_ARG = Object.freeze({ claude: 'promptId', codex: 'turnId' });

/** CTM's base ledger under the data dir both projects resolve — the same path
 *  `bin/memory-retrieval-freeze.js#defaultLedgerPath` computes. */
function defaultCtmLedgerPath(env = process.env) {
  const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
  const { CTM_DB_FILENAME } = require('./ctm-session-context');
  return path.join(resolveCtmDataDir(env), CTM_DB_FILENAME);
}

/**
 * A `ctmClient`-shaped turn source over CTM's ledger. The receipt is looked up in the
 * ledger, its transcript is resolved through `transcript_files` (`agent_session_id`, then
 * `ctm_session_id`), and the row's CLIENT chooses CTM's own registry reader — the same shape
 * `getInjectionTurn` returns. Every handle is read-only and LAZY (one per run, not per receipt); a
 * refusal is the client's own `{error}` shape, never a throw. `bin/memory-retrieval-freeze.js`
 * re-exports this EXACT binding (its callers and tests are unchanged).
 *
 * @returns {{getInjectionTurn: Function, close: Function}}
 */
function createLocalTurnReader({ ledgerPath = null, openDb = null } = {}) {
  const { openCtmDb, offlineCliReadEnv } = require('./ctm-session-context');
  // The registry is required HERE, not at module load: a run with no fallback needs no reader.
  const { TURN_READERS } = require('@memda/ctm/lib/memory-injection-turn-codex');
  const open = typeof openDb === 'function' ? openDb : openCtmDb;
  const dbPath = ledgerPath || defaultCtmLedgerPath();
  let opened = null;
  const handle = () => {
    if (!opened) opened = open({ dbPath, readonly: true, env: offlineCliReadEnv() });
    return opened && opened.db ? opened.db : null;
  };
  return {
    async getInjectionTurn({ receiptId } = {}) {
      let row = null;
      try {
        const db = handle();
        if (!db) return { error: 'ledger_unavailable' }; // an absent/unopenable ledger is never "no such turn"
        row = db.prepare('SELECT session_id, prompt_id, client FROM memory_injections WHERE receipt_id = ?')
          .get(String(receiptId)) || null;
      } catch {
        return { error: 'ledger_unavailable' }; // REPORT: an unreadable ledger is never "no such turn"
      }
      if (!row) return { error: 'injection_not_found' };
      const client = row.client == null ? '' : String(row.client);
      const reader = TURN_READERS[client];
      if (typeof reader !== 'function' || !TURN_ID_ARG[client]) return { error: 'unjoinable_client' };
      let transcriptPath = '';
      try {
        const found = handle().prepare('SELECT jsonl_path FROM transcript_files WHERE agent_session_id = ? OR ctm_session_id = ? LIMIT 1')
          .get(String(row.session_id), String(row.session_id));
        transcriptPath = found && found.jsonl_path ? String(found.jsonl_path) : '';
      } catch {
        transcriptPath = ''; // REPORT: no transcript_files table -> transcript_unavailable
      }
      if (!transcriptPath) return { error: 'transcript_unavailable' };
      const turn = await reader({ transcriptPath, [TURN_ID_ARG[client]]: row.prompt_id });
      if (!turn || turn.ok !== true) return { error: (turn && turn.reason) || 'turn_not_found' };
      return {
        receipt_id: String(receiptId), prompt_id: row.prompt_id,
        prompt_text: turn.prompt_text, reply_text: turn.reply_text, next_prompt_text: turn.next_prompt_text,
      };
    },
    close() {
      if (!opened) return;
      try { opened.close(); } catch { /* expected: closing an already-closed handle is a no-op */ }
      opened = null;
    },
  };
}

module.exports = {
  TURN_ID_ARG,
  defaultCtmLedgerPath,
  createLocalTurnReader,
};
