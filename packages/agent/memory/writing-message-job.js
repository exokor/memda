'use strict';

// The WHOLE-MESSAGE pass the existing weekly `writing-pairs-build` job runs
// after its sentence loop (memory/writing-pairs.js). No new job, no new scheduler — the committed
// builders (memory/writing-message-pairs.js, memory/writing-message-eval.js) finally get a caller, so
// the pack can stop reporting `message_layer_unverified` for a surface the eval has proved.
//
// Only a surface the owner's OWN data says is long-form (`long_share >= LONG_SHARE_MIN`, the ONE
// 0.10 memory/writing-pack-message.js defines — imported, never restated) is built and evaluated. A
// null profile (corpus below the 20-item floor) is never long-form.
//
// For a long-form surface the pass builds message pairs, runs the whole-message eval, decides the
// serve verdict and stores the ONE per-surface record the pack reads. An eval with no held-out item to
// score is not a measurement: nothing is stored, the surface is recorded `insufficient`, and the pack
// keeps reporting the layer unverified for it.
//
// Failure isolation (memory/writing-pairs.js:1115-1134): a throw on one surface is
// caught, recorded as `{ code, message }` and logged; the next surface still runs; the pass never
// throws out of itself and so never fails the sentence job or undoes a sentence row.
//
// Privacy: the result and the log carry counts, codes and numbers only — never any owner text.

const brain = require('../brain');
const { PAIR_SURFACES } = require('../lib/exemplar-text');
const { structureProfile: defaultStructureProfile } = require('./writing-structure');
// The ONE long-form switch. Imported from where it is defined, never restated here.
const { LONG_SHARE_MIN } = require('./writing-pack-message');
const { buildMessagePairs, messagePairsOn } = require('./writing-message-pairs');
const { runMessageEval, decideMessageServe, storeMessageServeRecord } = require('./writing-message-eval');

const NO_SHARE = 'none';

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // expected: no brain on this host -> every surface reads as unprofiled (null) and nothing is built
    return null;
  }
}

/** The reported error of a caught fault: a code and a bounded message, never a stack or any text. */
function errorInfo(err) {
  const code = (err && (err.code || err.name)) || 'Error';
  return { code: String(code), message: String((err && err.message) || err).slice(0, 200) };
}

/** `pairs` | `structure` | `both` | `none` — the arms the serve decision can pick. */
function serveLabel(decision) {
  const pairs = Boolean(decision && decision.serve_message_pairs);
  const structure = Boolean(decision && decision.serve_structure);
  if (pairs && structure) return 'both';
  if (pairs) return 'pairs';
  if (structure) return 'structure';
  return 'none';
}

function shareToken(record) {
  return Number.isFinite(record.long_share) ? String(record.long_share) : NO_SHARE;
}

/** The line, one per surface ALWAYS: counts, codes and numbers only. */
function logLine(log, surface, record, evalToken, serveToken) {
  const error = record.error ? ` error=${record.error.code}` : '';
  log.log(`[memda] Writing message layer: ${surface} long_share=${shareToken(record)}`
    + ` built=${record.built || 0} eval=${evalToken} serve=${serveToken}${error}`);
}

/**
 * The whole-message pass for every PAIR surface, in PAIR_SURFACES order.
 *
 * @param {object} opts
 * @param {object} [opts.brainDb]   an open brain handle; resolved from this process's brain when absent
 * @param {Function} [opts.complete] the LLM seam the sentence build uses; resolved to the sentence
 *   build's own `defaultComplete` when absent, so both layers of one weekly run call the same seam
 * @param {object} [opts.log]       defaults to console
 * @param {object} [opts.deps]      the test seam (`structureProfile`, `messagePairsOn`,
 *   `buildMessagePairs`, `runMessageEval`, `decideMessageServe`, `storeMessageServeRecord`, `openDb`)
 * @returns {Promise<object>} one record per PAIR surface — counts, codes and numbers only
 */
async function runMessageLayerPass({ brainDb = null, complete = null, log = console, deps = {} } = {}) {
  const profile = deps.structureProfile || defaultStructureProfile;
  const on = deps.messagePairsOn || messagePairsOn;
  const build = deps.buildMessagePairs || buildMessagePairs;
  const evaluate = deps.runMessageEval || runMessageEval;
  const decide = deps.decideMessageServe || decideMessageServe;
  const store = deps.storeMessageServeRecord || storeMessageServeRecord;
  // The ONE switch. An injected value wins (a test seam); otherwise it is the pack's own constant.
  const threshold = deps.longShareMin === undefined ? LONG_SHARE_MIN : deps.longShareMin;
  const db = brainDb || (deps.openDb || openDb)();
  // The ONE seam, the sentence build's own default (`defaultComplete`,
  // memory/writing-pairs.js:400) — resolved lazily so this module never loads the sentence build first.
  const seam = typeof complete === 'function'
    ? complete
    : require('./writing-pairs').defaultComplete({ brainDb: db });

  const flagOn = Boolean(on());
  const out = {};
  for (const surface of PAIR_SURFACES) {
    const record = { long_share: null };
    out[surface] = record;
    try {
      const prof = db ? profile({ surface, brainDb: db }) : null;
      record.long_share = prof && Number.isFinite(prof.long_share) ? prof.long_share : null;
      // Not long-form (or no profile at all) -> no build and no model call for this surface.
      if (!flagOn) {
        record.skipped = 'flag_off';
        logLine(log, surface, record, 'flag_off', 'none');
        continue;
      }
      if (!Number.isFinite(threshold)) {
        // The switch could not be read: `memory/writing-pack-message.js` defines it but does not
        // export it, so it reaches this module as `undefined`. Report that per surface instead of
        // silently treating every long-form corpus as short-form (which would look exactly like a
        // surface the owner simply does not write long on).
        record.error = {
          code: 'long_share_min_missing',
          message: 'memory/writing-pack-message.js must export LONG_SHARE_MIN, the long-form switch',
        };
        logLine(log, surface, record, 'error', 'none');
        continue;
      }
      if (!(record.long_share >= threshold)) {
        record.skipped = 'not_long_form';
        logLine(log, surface, record, 'not_long_form', 'none');
        continue;
      }
      const built = await build({ surface, brainDb: db, complete: seam });
      record.built = Number.isFinite(built && built.written) ? built.written : 0;
      const result = await evaluate({ surface, brainDb: db, complete: seam });
      // No held-out item to score -> the eval decided nothing; store nothing new.
      if (!(result && Number.isInteger(result.n) && result.n > 0)) {
        record.eval = 'insufficient';
        logLine(log, surface, record, 'insufficient', 'none');
        continue;
      }
      const decision = decide(result);
      record.eval = decision.arm || NO_SHARE;
      record.decision = decision;
      await store({ surface, record: decision, brainDb: db });
      logLine(log, surface, record, record.eval, serveLabel(decision));
    } catch (err) {
      record.error = errorInfo(err);
      logLine(log, surface, record, record.eval || 'error', 'none');
    }
  }
  return out;
}

module.exports = { runMessageLayerPass };
