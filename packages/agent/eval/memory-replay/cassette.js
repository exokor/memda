'use strict';

// The READER of the cassette — the recorded planner/verifier answers a frozen set carries.
//
// TWO MODEL MODES. `cassette` serves the recorded answers keyed by `sha256(role, model, messages)`
// and waits the recorded latency, so a code-only change is judged without model noise. A key the set did
// not record is a MISS: in `--cassette-only` it is never silently served live (the caller counts it and
// the run is INCONCLUSIVE), and otherwise it is a live call that is then recorded. `live` bypasses this
// module entirely (`evaluate.js` wires the real `completeForRole`).
//
// The KEY IS THE WRITER'S OWN (`freeze.js#cassetteKey`) — imported, never re-declared, so the reader and
// the writer of a set cannot disagree about what a key means. The recorded reply is a STRING
// (`freeze.js#recordingSeam` stores `replyText(response)`); it is served back in the client shape
// (`{content}`) the planner and the verifier parse, exactly as they saw it in production.

const fs = require('node:fs');
const path = require('node:path');

const { cassetteKey, replyText, JUDGE_TIMEOUT_MS } = require('./freeze');

/** The cassette file name inside a frozen set. */
const CASSETTE_FILE = 'cassette.jsonl';
/** The two seam roles a set records (freeze.js#recordingSeam call sites). */
const PLANNER_ROLE = 'planner';
const VERIFIER_ROLE = 'verifier';

/**
 * The default latency seam: really wait the recorded milliseconds, so a recorded deadline behaves as it
 * did when it was recorded. Injectable so a caller (a test, a batch runner) can replace it.
 */
const defaultSleep = (ms) => new Promise((resolve) => {
  // A recorded latency can never exceed the seam call's own timeout, and the judge's is the longest of
  // them (`freeze.js#JUDGE_TIMEOUT_MS`, the same pair `recordingSeam`/`judgePool` pass) — so that
  // constant IS the cap, imported rather than re-spelled, and a corrupt or clock-skewed `ms` cannot hang.
  const delay = Number.isFinite(ms) && ms > 0 ? Math.min(ms, JUDGE_TIMEOUT_MS) : 0;
  // NOT unref'd: the wait IS the work a replay is doing, and an unref'd timer would let a CLI process
  // exit in the middle of a turn whose recorded latency is the only thing still pending.
  setTimeout(resolve, delay);
});

/**
 * Read a set's cassette. A set with no cassette is an empty one, not an error (`--cassette-only` then
 * reports every call as a miss).
 *
 * @param {string} dir the frozen set directory
 * @returns {{ rows: Array<object>, byKey: Map<string, object> }}
 */
function loadCassette(dir) {
  const file = path.join(dir, CASSETTE_FILE);
  let rows = [];
  if (fs.existsSync(file)) {
    rows = fs.readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  const byKey = new Map();
  for (const row of rows) {
    if (row && typeof row.key === 'string' && !byKey.has(row.key)) byKey.set(row.key, row);
  }
  return { rows, byKey };
}

/**
 * The one seam direction: a recorded answer for `role` keyed on the request the caller makes.
 *
 * @param {{ cassette: { byKey: Map<string, object> }, role: string, cassetteOnly?: boolean,
 *           live?: Function|null, sleep?: Function, onMiss?: Function|null }} input
 * @returns {Function} an async seam `(args) => Promise<{content: string}>`
 */
function seamFor({ cassette, role, cassetteOnly = false, live = null, sleep = defaultSleep,
  onMiss = null, record = null, now = () => Date.now() }) {
  const byKey = cassette && cassette.byKey instanceof Map ? cassette.byKey : new Map();
  return async function serve(args = {}) {
    const key = cassetteKey({ role, model: args.model || null, messages: args.messages || [] });
    const row = byKey.get(key);
    if (!row) {
      if (typeof onMiss === 'function') onMiss({ role, key });
      // `--cassette-only` NEVER silently goes live: the miss is reported to the caller, which
      // raises it as the turn's own failure mode (the planner's `fallback_*`, the verifier's
      // `verifier_*`) and refuses to run the comparison. Without the flag a miss is an honest live call
      // — "otherwise a live call that is THEN RECORDED".
      if (cassetteOnly || typeof live !== 'function') {
        const error = new Error(`cassette miss (${role}): no recorded answer for ${key}`);
        error.code = 'CASSETTE_MISS';
        throw error;
      }
      const started = now();
      const response = await live(args);
      const entry = {
        key, role, model: args.model || null, response: replyText(response),
        ms: Math.max(0, now() - started),
      };
      byKey.set(key, entry); // a later turn with the same request hits, in this run and the next
      if (typeof record === 'function') record(entry);
      return response;
    }
    await sleep(row.ms);
    return { content: typeof row.response === 'string' ? row.response : '' };
  };
}

/**
 * Both seams from one cassette, with a shared miss counter. The counter is the caller's evidence:
 * any miss under `--cassette-only` makes the run INCONCLUSIVE.
 *
 * @returns {{ planComplete: Function, verifyComplete: Function, misses: () => number,
 *             missedKeys: () => string[] }}
 */
function cassetteSeams({ cassette, cassetteOnly = false, livePlan = null, liveVerify = null,
  sleep = defaultSleep, record = null, now = () => Date.now() } = {}) {
  const missed = [];
  const onMiss = (info) => missed.push(`${info.role}:${info.key}`);
  return {
    planComplete: seamFor({ cassette, role: PLANNER_ROLE, cassetteOnly, live: livePlan, sleep, onMiss, record, now }),
    verifyComplete: seamFor({ cassette, role: VERIFIER_ROLE, cassetteOnly, live: liveVerify, sleep, onMiss, record, now }),
    misses: () => missed.length,
    missedKeys: () => missed.slice(),
  };
}

module.exports = {
  CASSETTE_FILE,
  PLANNER_ROLE,
  VERIFIER_ROLE,
  defaultSleep,
  loadCassette,
  seamFor,
  cassetteSeams,
};
