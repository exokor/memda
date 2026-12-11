'use strict';

// Arm C:
// the weight-space arm's PROTOCOL, kept pure. A writer model (codex exec,
// or any `cmd:` the caller injects) is asked for the d -> 16 -> 1 weights directly, with no
// training code, and is given metric READ-BACKS on the TRAIN split only — a fixed forward-pass
// budget with no gradients. Nothing here touches the file system,
// the clock or a child process: the caller injects `write` (the writer call) and `record`
// (the audit sink), so the whole loop is unit-testable and the audit files stay in bin/.
//
// Validation discipline (the point of the arm): the writer never sees a validation or test
// number. Rounds are scored on TRAIN and read back to the writer; the round with the best
// VALIDATION log-loss is chosen afterwards, and TEST is read exactly once at the end.
//
// A round whose reply is not valid JSON of the right shape is a FAILED ROUND: it is
// recorded, the previous weights stay in force, and the loop continues. NaN/Infinity
// weights are rejected by the same validator (mlp.normaliseWeights).

const crypto = require('node:crypto');

const metrics = require('./metrics');
const mlp = require('./mlp');

/** Deterministic JSON (sorted keys are unnecessary: the shape is fixed) for the sha and the audit. */
function weightsJson(params) {
  return JSON.stringify(mlp.toMessageShape(params));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** The sha256 of one round's weights — the arm C "weights sha" the report prints. */
function weightsSha256(params) {
  return sha256(weightsJson(params));
}

/** Arm C's read-back metrics: TRAIN only, never validation or test numbers. */
function readBack(params, X, y) {
  const probs = mlp.predict(params, X);
  return {
    auc: metrics.auc(probs, y),
    logloss: metrics.logLoss(probs, y),
    accuracy: metrics.accuracy(probs, y),
    confusion: metrics.confusion(probs, y),
    rows: X.length,
  };
}

/** The feature schema block of the prompt: one line per column, in matrix order. */
function renderSchemaTable(schema) {
  return schema.map((entry, index) => `${index + 1}. ${entry.name} — ${entry.meaning} [${entry.transform}]`).join('\n');
}

/**
 * Render one round's prompt from the template file. `{{D}}`, `{{HIDDEN}}`,
 * `{{FEATURE_SCHEMA}}`, `{{TRAIN_CSV}}` and `{{ROUND_BLOCK}}` are the only placeholders.
 */
function renderPrompt({ template, d, hidden, schema, trainCsv, roundBlock }) {
  const rendered = String(template)
    .replaceAll('{{D}}', String(d))
    .replaceAll('{{HIDDEN}}', String(hidden))
    .replaceAll('{{FEATURE_SCHEMA}}', renderSchemaTable(schema))
    .replaceAll('{{TRAIN_CSV}}', trainCsv)
    .replaceAll('{{ROUND_BLOCK}}', roundBlock);
  if (rendered.includes('{{')) throw new Error('weight-space-arm: unsubstituted prompt placeholder');
  return rendered;
}

/** Round 0 has nothing to read back; later rounds get the train metrics + the previous weights. */
function renderRoundBlock({ round, previous, previousSha, trainX, trainY }) {
  if (round === 0 || !previous) {
    return [
      '## Round 0',
      'No weights have been evaluated yet. Reply with your first JSON object.',
    ].join('\n');
  }
  const back = readBack(previous, trainX, trainY);
  return [
    `## Round ${round} — read-back of your previous reply (TRAIN split only)`,
    `- AUC: ${format(back.auc)}`,
    `- log-loss: ${format(back.logloss)}`,
    `- accuracy @0.5: ${format(back.accuracy)}`,
    `- confusion @0.5: tp=${back.confusion.tp} fp=${back.confusion.fp} tn=${back.confusion.tn} fn=${back.confusion.fn}`,
    '',
    `Previous weights (sha256 ${previousSha}):`,
    '```json',
    weightsJson(previous),
    '```',
    '',
    'Reply with improved weights, in the same JSON contract, and nothing else.',
  ].join('\n');
}

function format(value) {
  return value === null || value === undefined ? 'n/a' : String(Math.round(value * 1e6) / 1e6);
}

/**
 * Parse one writer reply. A reply is accepted only when it is a single JSON object of the
 * exact d -> hidden -> 1 shape with finite numbers everywhere; everything else is the
 * failed-round error string the audit records.
 * @returns {{ok:true, params:object}|{ok:false, error:string}}
 */
function parseWeights(reply, d, { hidden = mlp.HIDDEN } = {}) {
  const text = typeof reply === 'string' ? reply.trim() : '';
  if (!text) return { ok: false, error: 'empty reply' };
  let parsed;
  try {
    parsed = JSON.parse(stripCodeFence(text));
  } catch (error) {
    return { ok: false, error: `reply is not JSON: ${error.message}` };
  }
  return mlp.normaliseWeights(parsed, d, { hidden });
}

/** A writer that wrapped its JSON in a ```json fence is tolerated; nothing else is stripped. */
function stripCodeFence(text) {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
  return fenced ? fenced[1] : text;
}

/** The round with the best VALIDATION log-loss (ties: the earlier round wins). */
function selectBestRound(rounds) {
  let best = null;
  for (const round of rounds) {
    if (!round.ok || typeof round.val_logloss !== 'number') continue;
    if (!best || round.val_logloss < best.val_logloss) best = round;
  }
  return best;
}

/**
 * Run the whole arm: rounds 0..forwardPasses.
 *
 * @param {object} options
 * @param {string} options.template   the prompt template's text
 * @param {number} options.d          input dimension
 * @param {number} [options.hidden]   hidden width (16)
 * @param {Array} options.schema      FEATURE_SCHEMA-filtered entries (one per column)
 * @param {string} options.trainCsv   the standardised TRAIN split as CSV
 * @param {number[][]} options.trainX standardised train features (read-back only)
 * @param {number[]} options.trainY   train labels
 * @param {number[][]} options.valX   standardised validation features (selection only)
 * @param {number[]} options.valY     validation labels
 * @param {number} options.forwardPasses K (rounds 1..K) — 0 runs round 0 alone
 * @param {(prompt:string, round:number) => Promise<string>} options.write the writer call
 * @param {(event:{kind:'prompt'|'reply'|'round', round:number, text?:string, record?:object}) => void} [options.record] audit sink
 * @returns {Promise<{rounds:object[], rounds_failed:number, best:object|null, weights:object|null, weights_sha256:string|null}>}
 */
async function runWeightSpaceArm(options) {
  const {
    template, d, hidden = mlp.HIDDEN, schema, trainCsv, trainX, trainY, valX, valY,
    forwardPasses = 10, write, record = () => {},
  } = options;
  const rounds = [];
  let previous = null;
  let previousSha = null;
  let roundsFailed = 0;
  for (let round = 0; round <= forwardPasses; round++) {
    const roundBlock = renderRoundBlock({ round, previous, previousSha, trainX, trainY });
    const prompt = renderPrompt({ template, d, hidden, schema, trainCsv, roundBlock });
    record({ kind: 'prompt', round, text: prompt });
    let reply = '';
    let writeError = null;
    try {
      reply = await write(prompt, round);
    } catch (error) {
      writeError = `writer failed: ${error && error.message ? error.message : String(error)}`;
    }
    record({ kind: 'reply', round, text: typeof reply === 'string' ? reply : '' });
    const parsed = writeError ? { ok: false, error: writeError } : parseWeights(reply, d, { hidden });
    const entry = {
      round,
      ok: parsed.ok,
      error: parsed.ok ? null : parsed.error,
      weights_sha256: null,
      train: null,
      val_logloss: null,
    };
    if (parsed.ok) {
      previous = parsed.params;
      entry.weights_sha256 = weightsSha256(parsed.params);
      previousSha = entry.weights_sha256;
      entry.train = readBack(parsed.params, trainX, trainY);
      entry.val_logloss = mlp.logLoss(parsed.params, valX, valY);
    } else {
      roundsFailed += 1;
    }
    // `params` is deliberately NOT serialised into the audit entry: the run directory keeps
    // the reply text and the sha, never a second copy of the weights.
    entry.params = parsed.ok ? parsed.params : null;
    record({ kind: 'round', round, record: entry });
    rounds.push(entry);
  }
  const best = selectBestRound(rounds);
  return {
    rounds,
    rounds_failed: roundsFailed,
    best,
    weights: best ? best.params : null,
    weights_sha256: best ? best.weights_sha256 : null,
  };
}

module.exports = {
  format,
  parseWeights,
  readBack,
  renderPrompt,
  renderRoundBlock,
  renderSchemaTable,
  runWeightSpaceArm,
  selectBestRound,
  sha256,
  stripCodeFence,
  weightsJson,
  weightsSha256,
};
