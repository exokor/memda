'use strict';
const S = require('../state');
const openBrain = require('./01-open-brain');
const fs = require('node:fs');
const path = require('node:path');
const DEFAULT_SEED = 1;
const SAMPLE_RATE_MIN = 0.10;
const SAMPLE_RATE_MAX = 0.20;
const DEFAULT_MIN_PER_LABEL = 150;
const DEFAULT_SPEND_CAP_USD = 5;
const DEFAULT_DAYS = 7;
const DEFAULT_CI_RESAMPLES = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120000;
const PROGRESS_EVERY = 10;
const CHECKPOINT_KIND = 'memory-judge-blind-check.checkpoint';
const EST_CHARS_PER_TOKEN = 4;
const EST_USD_PER_1K_TOKENS = 0.01;
const CROSS_MAX_TOKENS = 800;
const CROSS_NEED_MAX_TOKENS = 200;
// The provider-error classes that abort the run at once (a dead key or a gone model is never
// retried and is never counted as `unparsed`), the transient classes that abort only after
// `TRANSIENT_ABORT_AT` consecutive failures, and that threshold.
const FATAL_PROVIDER_TYPES = Object.freeze(['auth_error', 'auth_forbidden', 'model_unavailable']);
const TRANSIENT_PROVIDER_TYPES = Object.freeze(['network', 'timeout', 'provider_unavailable', 'rate_limited']);
const TRANSIENT_ABORT_AT = 3;



// ── Calibration ───────────────────────────────────────────────────────────────────────
//
// One run over the last `--days` days: sample 10–20% per label, print the spend estimate BEFORE the
// first request, re-grade each sampled item blind with the cross judge, and report Cohen's κ with a
// bootstrap 95% CI per label. Counts only (no id, prompt or note text); the brain is opened read-only
// and NOTHING is written. The cross judge is the SAME `memory-judge-cross` role the go/no-go
// resolves; while unset the run stops with `cross_judge_unset` and makes zero requests.

/** The four labels' binary collapse: `yes` for a need label, `relevant`-only for a relevance label. */
function yesClass(label, value) {
  if (S.NEED_LABELS.includes(label)) return value === 'yes';
  return S.isTargetRelevant(value);
}

/** Parse and dedupe the comma-separated `--labels` list; an unknown label is a usage error. */
function normalizeCalibrationLabels(rawLabels) {
  const labels = [];
  for (const entry of Array.isArray(rawLabels) ? rawLabels : []) {
    for (const part of String(entry).split(',')) {
      const label = part.trim();
      if (!label) continue;
      if (!S.CALIBRATION_LABELS.includes(label)) return { error: `unknown --labels value: ${label}` };
      if (!labels.includes(label)) labels.push(label);
    }
  }
  if (!labels.length) return { error: '--calibrate needs --labels' };
  return { labels };
}

/**
 * The sample size: `max(ceil(rate × eligible), min(min-per-label, eligible))`, capped at
 * `max(0.20 × eligible, min(min-per-label, eligible))` — so a label is never sampled below its floor
 * unless the population is smaller, and never above 20% unless the population is at or below the floor
 * (then every eligible item is taken).
 */
function sampleSizeFor(rate, eligible, minPerLabel) {
  const e = Math.max(0, Math.floor(eligible));
  if (!e) return 0;
  const minN = Math.min(Math.max(0, Math.floor(minPerLabel)), e);
  const floorN = Math.max(Math.ceil(rate * e), minN);
  const cap = Math.max(Math.ceil(SAMPLE_RATE_MAX * e), minN);
  return Math.min(floorN, cap);
}

/** Up to `n` deterministic indices of `count` items, seeded by `mulberry32`, returned sorted ascending. */
function sampleIndices(count, n, seed) {
  const total = Math.max(0, Math.floor(count));
  const take = Math.max(0, Math.min(Math.floor(n), total));
  if (take >= total) return Array.from({ length: total }, (_, i) => i);
  const rng = openBrain.mulberry32(seed);
  const indices = Array.from({ length: total }, (_, i) => i);
  for (let i = total - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices.slice(0, take).sort((a, b) => a - b);
}

/** Cohen's κ over aligned binary rater pairs (`true` = the label's `yes` class). */
function kappaBinary(pairs) {
  const n = pairs.length;
  if (!n) return { n: 0, agree: 0, kappa: null };
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (const [a, b] of pairs) {
    if (a === b) agree += 1;
    if (a) aYes += 1;
    if (b) bYes += 1;
  }
  const po = agree / n;
  const pe = (aYes / n) * (bYes / n) + (1 - aYes / n) * (1 - bYes / n);
  return { n, agree, kappa: pe === 1 ? null : S.round3((po - pe) / (1 - pe)) };
}

/** The 2×2 confusion the output names: `yes_yes` / `yes_no` / `no_yes` / `no_no` (primary, cross). */
function confusionOf(pairs) {
  const out = { yes_yes: 0, yes_no: 0, no_yes: 0, no_no: 0 };
  for (const [a, b] of pairs) out[`${a ? 'yes' : 'no'}_${b ? 'yes' : 'no'}`] += 1;
  return out;
}

/**
 * A seeded bootstrap 95% CI for κ: `resamples` resamples of the pairs with replacement, the 2.5th and
 * 97.5th percentiles of the resampled κ. The interval is widened to contain the point estimate, so it
 * is never inconsistent with the κ it qualifies. `null` when there is nothing to resample.
 */
function bootstrapKappaCi(pairs, { resamples = DEFAULT_CI_RESAMPLES, seed = DEFAULT_SEED, kappa = null } = {}) {
  const n = pairs.length;
  if (!n) return null;
  const rng = openBrain.mulberry32((Number(seed) || 0) ^ 0x9e3779b9);
  const values = [];
  for (let r = 0; r < resamples; r += 1) {
    const sample = new Array(n);
    for (let i = 0; i < n; i += 1) sample[i] = pairs[Math.floor(rng() * n)];
    const k = kappaBinary(sample).kappa;
    if (k !== null) values.push(k);
  }
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  let lo = values[Math.floor(0.025 * values.length)];
  let hi = values[Math.min(values.length - 1, Math.ceil(0.975 * values.length) - 1)];
  const point = kappa === null ? kappaBinary(pairs).kappa : kappa;
  if (point !== null) { lo = Math.min(lo, point); hi = Math.max(hi, point); }
  return [S.round3(lo), S.round3(hi)];
}

/** The κ + CI + confusion block the per-label output carries. */
function kappaStats(pairs, seed) {
  const k = kappaBinary(pairs);
  return {
    agree: k.agree,
    kappa: k.kappa,
    kappa_ci95: bootstrapKappaCi(pairs, { seed, kappa: k.kappa }),
    confusion: confusionOf(pairs),
  };
}

/** A conservative per-item prompt size (chars) from the judge's own card bounds — char/4 is the proxy. */
function estimateCharsPerItem(label) {
  const b = S.judge.BOUNDS;
  const overhead = 64;
  if (label === 'needed_first') return b.prompt * 2 + b.reply + overhead;
  return b.prompt * 2 + b.reply + b.note + overhead;
}

// ── Spend accounting ───────────────────────────────────────────────────────────────────────
// Two per-Mtok prices turn the char/4 estimate into dollars and let the run track its ACTUAL spend from
// each response's `usage`. Both prices must be given to switch the estimate off the documented constant;
// the hard cap below then stops issuing requests before an over-cap call.

/** The chars a request actually sends (`messages[].content`), the input side of the char/4 proxy. */
function messagesChars(messages) {
  return (Array.isArray(messages) ? messages : [])
    .reduce((sum, message) => sum + (message && typeof message.content === 'string' ? message.content.length : 0), 0);
}

/** One call's cost in USD from token counts and the two prices. */
function callCostUsd({ inputTokens, outputTokens, priced }) {
  return ((Number(inputTokens) || 0) * priced.in + (Number(outputTokens) || 0) * priced.out) / 1e6;
}

/** The usage a `completeForRole` response carries (`{input, output}`), or null when it has none. */
function usageTokens(response) {
  const usage = response && typeof response === 'object' ? response.usage : null;
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input);
  const output = Number(usage.output);
  if (!Number.isFinite(input) && !Number.isFinite(output)) return null;
  return { input: Number.isFinite(input) ? input : 0, output: Number.isFinite(output) ? output : 0 };
}

/** A `--price-*-usd-per-mtok` value: null when unset, the number when valid, `false` when invalid. */
function parsePriceOpt(raw) {
  if (raw === null || raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return false;
  return value;
}

/**
 * One label's estimated spend. With prices: `Σ_calls (input_tokens × in + max_output_tokens × out) / 1e6`,
 * input_tokens being the existing char/4 proxy over the label's sampled items and CALLS deduped per
 * receipt (a receipt's relevance items share ONE `buildVerdict` call; `needed_first` makes one note-free
 * need call per item). Output is the call's own maxTokens — a true upper bound. Without prices it keeps
 * the documented char/4 × per-1k-token constant, unchanged.
 */
function estimateLabelUsd({ label, items, priced, crossMaxTokens, needMaxTokens }) {
  const chars = items.length * estimateCharsPerItem(label);
  if (!priced) return (chars / EST_CHARS_PER_TOKEN / 1000) * EST_USD_PER_1K_TOKENS;
  const calls = label === 'needed_first'
    ? items.length
    : new Set(items.map((item) => String(item.receipt_id))).size;
  const maxTokens = label === 'needed_first' ? needMaxTokens : crossMaxTokens;
  return callCostUsd({ inputTokens: chars / EST_CHARS_PER_TOKEN, outputTokens: calls * maxTokens, priced });
}

/**
 * The eligible items of one label in the window: judged rows of that label (`judge='model'`), oldest
 * first. `needed`/`needed_first` live on the turn's `note_id=''` row; the relevance labels live on the
 * arm's note rows.
 */
function readEligibleItems(brain, label, { sinceMs, untilMs }) {
  const specs = {
    needed: { where: "note_id = '' AND needed IS NOT NULL", col: 'needed' },
    needed_first: { where: "note_id = '' AND needed_first IS NOT NULL", col: 'needed_first' },
    relevance_inject: { where: "note_id <> '' AND arm = 'inject' AND relevance IS NOT NULL", col: 'relevance' },
    relevance_shadow: { where: "note_id <> '' AND arm = 'shadow' AND relevance IS NOT NULL", col: 'relevance' },
  };
  const spec = specs[label];
  return brain.getDb().prepare(
    `SELECT receipt_id, note_id, session_id, prompt_id, judge_model, ${spec.col} AS label, injected_at_ms
       FROM memory_judgments
      WHERE judge = 'model' AND ${spec.where}
        AND injected_at_ms >= @sinceMs AND injected_at_ms < @untilMs
      ORDER BY injected_at_ms ASC, receipt_id ASC, note_id ASC`,
  ).all({ sinceMs, untilMs }).map((row) => ({
    receipt_id: String(row.receipt_id),
    note_id: String(row.note_id),
    session_id: typeof row.session_id === 'string' ? row.session_id : '',
    prompt_id: typeof row.prompt_id === 'string' ? row.prompt_id : '',
    judge_model: row.judge_model === null || row.judge_model === undefined ? null : String(row.judge_model),
    primary: row.label,
  }));
}

/**
 * The cross-label seam for one sampled item, resolved through the judge's own readers so the card is
 * exactly the one the cross pass would show. Returns the cross label, or null when it cannot be read.
 */
async function crossLabelForItem(label, item, ctx) {
  if (label === 'needed_first') {
    const turn = await ctx.turnFor(item.receipt_id);
    if (!turn || turn.error) return null;
    const card = S.judge.buildNeedCard({
      contextTail: typeof turn.context_tail === 'string' ? turn.context_tail : '',
      prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text,
    });
    const parsed = S.judge.parseNeedAnswer(await ctx.askNeed(item.receipt_id, [{ role: 'user', content: card }]));
    if (!parsed.ok) ctx.markUnparsed(item.receipt_id);
    return parsed.ok ? parsed.needed : null;
  }
  const verdict = await ctx.verdictFor(item.receipt_id);
  if (!verdict) return null;
  if (label === 'needed') {
    const labelRow = verdict.find((entry) => entry.note_id === '');
    return labelRow ? labelRow.needed : null;
  }
  const noteRow = verdict.find((entry) => entry.note_id === item.note_id);
  return noteRow ? noteRow.relevance : null;
}

/**
 * The per-receipt cross context: one cached turn read and one cached `buildVerdict` call per receipt
 * (the judge's own cross path), plus the note-free need ask for `needed_first`.
 *
 * `crossMaxTokens`/`needMaxTokens` are the per-run ceilings (`--cross-max-tokens`), and every
 * answer is inspected for the `unparsed` count — an empty reply or a `stopReason === 'max_tokens'`
 * truncation marks the receipt; a `buildVerdict` parse failure (the judge's own `skipped.parse_error`
 * delta) marks it too. `stoppedRef` is a live flag the caller flips when the hard spend cap refuses a
 * request, so a refused call is never miscounted as an unparsed answer. `null` is the refusal value the
 * parser rejects; it is never sent to a provider.
 */
function makeCrossContext({ brain, client, ledgerRows, resolved, askRaw, nowMs, crossMaxTokens = CROSS_MAX_TOKENS, needMaxTokens = CROSS_NEED_MAX_TOKENS, stoppedRef = null }) {
  const byReceipt = new Map((Array.isArray(ledgerRows) ? ledgerRows : [])
    .map((row) => [String(row.receipt_id), row]));
  const turnCache = new Map();
  const verdictCache = new Map();
  const judgedAt = new Date(nowMs).toISOString();
  const skipped = S.judge.emptySkips();
  const stopped = () => Boolean(stoppedRef && stoppedRef.value);
  // A receipt whose answer was empty, truncated, or failed to parse — the `unparsed` count per label.
  const unparsedReceipts = new Set();
  const recordAnswer = (receiptId, response) => {
    if (stopped()) return;
    const text = replyTextOf(response);
    const truncated = Boolean(response) && typeof response === 'object' && response.stopReason === 'max_tokens';
    if (!text || truncated) unparsedReceipts.add(receiptId);
  };
  const ask = (receiptId, messages, askOpts) => Promise.resolve(askRaw(messages, askOpts, receiptId))
    .then(
      (response) => { recordAnswer(receiptId, response); return response; },
      // A thrown provider error yields no cross label — the judge swallows it to `null`, so the
      // receipt is counted as unparsed here (a fatal class aborts the run before that is ever reported).
      (error) => { if (!stopped()) unparsedReceipts.add(receiptId); throw error; },
    );
  return {
    stopped,
    isUnparsed: (receiptId) => unparsedReceipts.has(receiptId),
    markUnparsed: (receiptId) => { if (!stopped()) unparsedReceipts.add(receiptId); },
    async turnFor(receiptId) {
      if (!turnCache.has(receiptId)) turnCache.set(receiptId, await S.judge.readTurn(client, { receipt_id: receiptId }));
      return turnCache.get(receiptId);
    },
    async verdictFor(receiptId) {
      if (!verdictCache.has(receiptId)) {
        const row = byReceipt.get(receiptId);
        let verdict = null;
        if (row) {
          const parseErrorsBefore = skipped.parse_error;
          try {
            verdict = await S.judge.buildVerdict({
              row, brain, ctmClient: client, judgeModel: resolved.model, judgedAt, skipped,
              askModel: (messages) => ask(receiptId, messages, { system: S.judge.RUBRIC, maxTokens: crossMaxTokens }),
            });
          } catch {
            // REPORT: a provider/transport throw on one receipt writes no cross label for it — the pass continues
            verdict = null;
          }
          if (!stopped() && skipped.parse_error > parseErrorsBefore) unparsedReceipts.add(receiptId);
        }
        verdictCache.set(receiptId, verdict);
      }
      return verdictCache.get(receiptId);
    },
    askNeed: (receiptId, messages) => ask(receiptId, messages, { system: S.judge.NEED_RUBRIC, maxTokens: needMaxTokens }),
  };
}

/** The reply text of whichever shape the `complete` seam returned (a string, or a `{content}` object). */
function replyTextOf(response) {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object' && typeof response.content === 'string') return response.content;
  return '';
}

/** The human report (and the JSON body) one calibration run prints. */
function formatCalibrationReport(payload) {
  if (payload.error) {
    return `blind-check calibrate: ${payload.error}`
      + (payload.skipped ? ` (${payload.skipped})` : '')
      + (Array.isArray(payload.enabled_ids) && payload.enabled_ids.length ? ` (enabled registry ids: ${payload.enabled_ids.join(', ')})` : '')
      + (payload.estimate_usd !== undefined ? ` — estimate_usd ${payload.estimate_usd} > spend-cap ${payload.spend_cap_usd}` : '')
      + ' — no provider request made';
  }
  const lines = [];
  if (payload.aborted) {
    lines.push(`blind-check calibrate: aborted ${payload.aborted}`
      + (payload.provider_error_class ? ` (provider_error_class ${payload.provider_error_class})` : '')
      + (payload.served_model ? ` (served ${payload.served_model.served_provider}:${payload.served_model.served_model})` : '')
      + ` after ${payload.requests} provider request(s) — partial report follows`);
  }
  lines.push(`blind-check calibrate: labels ${payload.labels.map((entry) => entry.label).join(',')} `
    + `(sample-rate ${payload.sample_rate}, min-per-label ${payload.min_per_label}, days ${payload.days}, seed ${payload.seed})`);
  lines.push(`estimate_usd ${payload.estimate_usd}${payload.dry_run ? ' (dry-run — no provider request made)' : ''}`);
  for (const entry of payload.labels) {
    if (entry.kappa === undefined) {
      lines.push(`  ${entry.label.padEnd(16)} eligible ${entry.eligible} n_sized ${entry.n_sized} n ${entry.n}`);
      continue;
    }
    lines.push(`  ${entry.label.padEnd(16)} eligible ${entry.eligible} n_sized ${entry.n_sized} n ${entry.n} agree ${entry.agree} `
      + `kappa ${entry.kappa === null ? 'n/a' : entry.kappa} ci95 ${entry.kappa_ci95 ? `[${entry.kappa_ci95[0]}, ${entry.kappa_ci95[1]}]` : '[n/a]'} `
      + `confusion ${JSON.stringify(entry.confusion)} cross_model ${entry.cross_model} primary_model ${entry.primary_model === null ? 'n/a' : entry.primary_model} `
      + `graded ${entry.graded} unparsed ${entry.unparsed} requests ${entry.requests}`);
  }
  if (!payload.dry_run) {
    if (payload.spend_usd !== null && payload.spend_usd !== undefined) lines.push(`spend_usd ${payload.spend_usd}`);
    lines.push(`stopped_at_cap ${payload.stopped_at_cap ? 'true' : 'false'}`);
    lines.push(`done: ${payload.requests} provider request(s)`);
  }
  return lines.join('\n');
}

/**
 * The calibrate report. `--out <file>` writes the SAME JSON body to the file (mode 0600) so the
 * log lines on stdout cannot corrupt it; stdout keeps today's shape either way (the JSON body under
 * `--json`, the human report otherwise). Every abort path goes through here too, so a partial report
 * always lands wherever the final one would.
 */
function writeCalibration(output, opts, payload) {
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (opts.json) output.write(`${JSON.stringify(payload, null, 2)}\n`);
  else output.write(`${formatCalibrationReport(payload)}\n`);
}

/** The first checkpoint line: the run's identity (window is stored but excluded from the match set). */
function checkpointHeader(r) {
  return {
    kind: CHECKPOINT_KIND, version: 1, seed: r.seed, labels: r.labels, sample_rate: r.rate,
    min_per_label: r.minPerLabel, max_per_label: r.maxPerLabel ?? null, days: r.days,
    since_ms: r.sinceMs, until_ms: r.untilMs, cross_model: r.crossModel || null,
  };
}

/** True when an existing header describes the SAME run (every field the sample and the model depend on). */
function checkpointMatches(header, want) {
  return Boolean(header) && header.kind === CHECKPOINT_KIND && header.version === 1
    && S.CHECKPOINT_MATCH_KEYS.every((key) => JSON.stringify(header[key]) === JSON.stringify(want[key]));
}

/** The checkpoint as `{header, lines}`; null when the file is absent. A torn final line (a kill
 *  mid-write) ends the read — the lines after a torn line are never trusted. */
function readCheckpoint(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {
      // expected: a torn final line is the kill point — resume continues from the last complete line
      break;
    }
  }
  return rows.length ? { header: rows[0], lines: rows.slice(1) } : null;
}

/** Append one JSON line; `first` creates the file with mode 0600. */
function appendCheckpoint(file, row, first) {
  const body = `${JSON.stringify(row)}\n`;
  if (first) fs.writeFileSync(file, body, { mode: 0o600 });
  else fs.appendFileSync(file, body);
}

/** A per-request deadline: resolve the sentinel `REQUEST_TIMEOUT` after `ms`, else the promise's own
 *  value/rejection. `setTimer`/`clearTimer` are seams so a test fires it without a real sleep. */
function withRequestTimeout(promise, ms, setTimer, clearTimer) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimer(() => { if (!settled) { settled = true; resolve(S.REQUEST_TIMEOUT); } }, ms);
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimer(timer); resolve(value); } },
      (error) => { if (!settled) { settled = true; clearTimer(timer); reject(error); } },
    );
  });
}

// ── the pinned cross model ─────────────────────────────────────────────────────────────
//
// The calibration grades ONE named model; a call served by any other model corrupts the measurement.
// The pin check refuses an unpinned or unknown pin before any request; the served-model check verifies the model
// the response was actually served by; the ONE provider-error classifier (`llm/provider-error`)
// classifies a thrown provider error and aborts the run on a fatal class or on three consecutive transient failures.

/** A compound `<provider>:<model>` registry pin — both sides non-empty. */
function isCompoundPin(pin) {
  if (typeof pin !== 'string') return false;
  const idx = pin.lastIndexOf(':');
  return idx > 0 && idx < pin.length - 1;
}

/**
 * The ENABLED registry ids for one bare model id (ids only), sorted. `[]` when the registry is
 * unreadable — the refusal still fires, it simply has nothing to list.
 */
function enabledRegistryIdsForModelId(brain, modelId) {
  try {
    return brain.getDb()
      .prepare('SELECT id FROM model_registry WHERE model_id = ? AND enabled = 1 ORDER BY id')
      .all(String(modelId))
      .map((row) => String(row.id));
  } catch {
    // REPORT: an unreadable registry lists nothing; the caller refuses either way
    return [];
  }
}

/**
 * The `<provider>:<model>` pin resolves to a registry row AND a provider row that are both
 * enabled — the exact registry id on success, `null` otherwise. Never throws.
 */
function enabledCompoundPin(brain, pin) {
  try {
    const db = brain.getDb();
    const idx = pin.lastIndexOf(':');
    const providerPart = pin.slice(0, idx);
    const modelPart = pin.slice(idx + 1);
    const entry = db.prepare('SELECT * FROM model_registry WHERE id = ?').get(pin)
      || db.prepare('SELECT * FROM model_registry WHERE provider_id = ? AND model_id = ? AND enabled = 1').get(providerPart, modelPart)
      || null;
    if (!entry || Number(entry.enabled) === 0) return null;
    const provider = db.prepare('SELECT enabled FROM model_providers WHERE id = ?').get(String(entry.provider_id));
    if (!provider || Number(provider.enabled) === 0) return null;
    return String(entry.id);
  } catch {
    // REPORT: an unreadable registry cannot prove the pin — the caller refuses as not found
    return null;
  }
}

/**
 * The `completeForRole` response fields that name the SERVED provider/model, compared with the
 * compound pin. `routedVia.registryId` (only set on the explicit-row path) is authoritative when
 * present; otherwise the served `providerId`/`model`. A response that carries neither (a stub, or an
 * adapter that reports nothing) cannot be verified and is not a mismatch. Returns the served
 * `{served_provider, served_model, served_registry_id}` on a mismatch, else `null`.
 */
function servedPinMismatch(response, pin) {
  if (!isCompoundPin(pin) || !response || typeof response !== 'object') return null;
  const idx = pin.lastIndexOf(':');
  const wantProvider = pin.slice(0, idx);
  const wantModel = pin.slice(idx + 1);
  const registryId = response.routedVia && response.routedVia.registryId ? String(response.routedVia.registryId) : null;
  const servedProvider = response.providerId === null || response.providerId === undefined ? null : String(response.providerId);
  const servedModel = response.model === null || response.model === undefined ? null : String(response.model);
  const served = { served_provider: servedProvider, served_model: servedModel, served_registry_id: registryId };
  if (registryId !== null) return registryId === pin ? null : served;
  if (servedProvider === null && servedModel === null) return null;
  if (servedProvider !== null && servedProvider !== wantProvider) return served;
  if (servedModel !== null && servedModel !== wantModel) return served;
  return null;
}

/** The provider-error type of a thrown `complete` error, via the ONE classifier. Never throws. */
function providerErrorType(error) {
  try {
    const classified = require('../../../llm/provider-error').classifyProviderError(error);
    return classified && typeof classified.type === 'string' ? classified.type : null;
  } catch {
    // REPORT: an unclassifiable throw stays non-fatal — the caller's own error path reports it
    return null;
  }
}

async function calibrateMode(opts, deps, output, err) {
  const parsed = parseCalibrationOptions(opts, err);
  if (parsed.error) return parsed.error;
  const { labels, rate, minPerLabel, spendCap, days, seed, maxPerLabel, crossMaxTokens, needMaxTokens, priced, crossModel } = parsed;

  const nowMs = deps.now ? deps.now() : Date.now();
  // A REAL run hands this brain to `completeForRole`, which asserts the module shape and resolves the
  // provider through its readers — so it opens the guarded brain MODULE read-only; `--dry-run` issues no
  // call and keeps the raw two-read adapter. `deps.brain` (the test seam) always wins.
  const brain = openBrain.openCalibrationBrain({ ...deps, dryRun: Boolean(opts.dryRun) });

  // `--cross-model` must be a compound `<provider>:<model>` registry id that exists and is
  // enabled. A bare id is refused (exit 4, cross_model_unpinned) with the enabled registry ids for
  // that model id; an unknown/disabled compound id is refused (cross_model_not_found). Both refusals
  // make ZERO provider requests. `--dry-run` skips the registry check but still refuses a bare id.
  // The cross judge is the SAME role the go/no-go resolves — UNLESS `--cross-model` names one directly.
  const pin = resolveCrossJudgePin(crossModel, opts, brain, output, deps);
  if (pin.exit !== undefined) return pin.exit;
  const resolved = pin.resolved;

  // One hung call must not eat the run — a per-request deadline (default 120 s) cuts it.
  const requestTimeoutMs = opts.requestTimeoutMs === null || opts.requestTimeoutMs === undefined
    ? DEFAULT_REQUEST_TIMEOUT_MS : Number(opts.requestTimeoutMs);
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 0) {
    err.write('memory-judge-blind-check: --request-timeout-ms must be a non-negative integer\n'); return S.EXIT.usage;
  }
  // Resume from a matching checkpoint (done items skipped, spend/requests seeded from its lines);
  // a mismatching header is refused (exit 4) before any request. `--probe`/`--dry-run` never checkpoint.
  const checkpointPath = opts.checkpoint && !opts.probe && !opts.dryRun ? path.resolve(opts.checkpoint) : null;
  // The header pins the run's OWN cross model — the resolved role model when `--cross-model` is unset,
  // so a run whose role changed between attempts refuses instead of silently mixing two judges.
  const runParams = { seed, labels, rate, minPerLabel, maxPerLabel, days, crossModel: resolved.model };
  const restored = restoreCalibrationCheckpoint({ checkpointPath, runParams, labels, nowMs, err });
  if (restored.exit !== undefined) return restored.exit;
  const sinceMs = restored.sinceMs;
  const untilMs = restored.untilMs;
  let writeHeader = restored.writeHeader;
  const prior = restored.prior;
  const progressRef = restored.progressRef;

  const { eligible, sized, sampled } = sampleCalibrationLabels({
    brain, labels, sinceMs, untilMs, rate, minPerLabel, maxPerLabel, seed,
  });
  const estimateUsd = S.round4(labels.reduce((sum, label) => (
    sum + estimateLabelUsd({ label, items: sampled[label], priced, crossMaxTokens, needMaxTokens })
  ), 0));
  const base = {
    sample_rate: rate, min_per_label: minPerLabel, spend_cap_usd: spendCap, days, seed, estimate_usd: estimateUsd,
    cross_model: resolved.model, spend_usd: 0, stopped_at_cap: false,
  };

  if (estimateUsd > spendCap) {
    writeCalibration(output, opts, { ...base, error: 'spend_cap_exceeded', requests: 0 });
    return S.EXIT.refused;
  }
  if (opts.dryRun) {
    writeCalibration(output, opts, {
      ...base, dry_run: true, requests: 0,
      labels: labels.map((label) => ({ label, eligible: eligible[label], n_sized: sized[label], n: sampled[label].length })),
    });
    return S.EXIT.ok;
  }

  const complete = deps.complete
    || ((args) => require('../../../llm/model-roles').completeForRole({ ...args, brain }));
  const client = openBrain.turnReader(deps);
  const ledgerRows = deps.ledgerRows
    || require('../../memory-retrieval-gonogo').readLedgerFile(deps.ledgerPath || openBrain.defaultLedgerPath(deps));
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;

  // `--probe`: exactly ONE cross request on the first sampled item, then print the resolved
  // model/provider, latency, stopReason, token usage and usd — a working provider confirmed before a run.
  if (opts.probe) {
    return runCalibrationProbe({
      opts, labels, sampled, resolved, crossModel, priced, output, err, deps,
      brain, client, ledgerRows, nowMs, crossMaxTokens, needMaxTokens, requestTimeoutMs, setTimer, clearTimer, complete,
    });
  }

  // A live flag the cross context reads: once the hard cap refuses a request, no further request is issued
  // and no refused call is counted as an unparsed answer.
  const stoppedRef = { value: false };
  // The run-level fatal the `complete` seam wrapper sets. The judge's `buildVerdict` swallows a
  // provider throw into `null`, so the loop reads this AFTER each item and stops before grading it.
  const fatalRef = { code: null, error_class: null, served: null };
  const runStartMs = nowMs;
  const clock = deps.now || (() => Date.now());
  const plannedTotal = labels.reduce((sum, label) => sum + sampled[label].length, 0);
  const tokenUse = new Map();      // receipt -> cumulative {in,out} of this run
  const tokenRecorded = new Map(); // receipt -> {in,out} already written to the checkpoint
  const ask = makeCalibrationAskRaw({
    complete, requestTimeoutMs, crossModel, priced, spendCap, err, clock, runStartMs,
    initialSpent: restored.spent, initialRequests: restored.requests, progressRef, plannedTotal,
    stoppedRef, fatalRef, tokenUse, tokenRecorded, setTimer, clearTimer,
  });
  const ctx = makeCrossContext({
    brain, client, ledgerRows, resolved, askRaw: ask.askRaw, nowMs, crossMaxTokens, needMaxTokens, stoppedRef,
  });

  const results = [];
  for (const label of labels) {
    if (stoppedRef.value || fatalRef.code) break;
    const items = sampled[label];
    const state = prior.get(label) || { pairs: [], unparsed: 0, requests: 0, done: new Set() };
    const pairs = [...state.pairs];
    const primaries = new Set();
    const requestsBefore = ask.requests();
    let unparsed = state.unparsed;
    for (let position = 0; position < items.length; position += 1) {
      if (stoppedRef.value || fatalRef.code) break;
      const item = items[position];
      if (item.judge_model) primaries.add(item.judge_model);
      if (state.done.has(position)) continue; // already finished in the checkpointed run
      const spentBefore = ask.spent();
      const requestsBeforeItem = ask.requests();
      let crossValue;
      try {
        crossValue = await crossLabelForItem(label, item, ctx);
      } catch (error) {
        // A fatal class (or three consecutive transients) is the abort, recorded in the seam
        // wrapper; anything else keeps the pre-existing behaviour — the throw reaches `main` (exit 1).
        if (!fatalRef.code) throw error;
        crossValue = null;
      }
      if (stoppedRef.value || fatalRef.code) break; // the item is never graded, no checkpoint line
      const tokens = ask.takeTokens(item.receipt_id);
      const isUnparsed = crossValue === null || crossValue === undefined;
      if (!isUnparsed) { pairs.push([yesClass(label, item.primary), yesClass(label, crossValue)]); progressRef.graded += 1; }
      else if (ctx.isUnparsed(item.receipt_id)) { unparsed += 1; progressRef.unparsed += 1; }
      if (checkpointPath) {
        if (writeHeader) {
          appendCheckpoint(checkpointPath, checkpointHeader({ ...runParams, sinceMs, untilMs }), true);
          writeHeader = false;
        }
        appendCheckpoint(checkpointPath, {
          label, position, primary: item.primary, cross: isUnparsed ? null : crossValue,
          unparsed: isUnparsed && ctx.isUnparsed(item.receipt_id),
          requests: ask.requests() - requestsBeforeItem, input_tokens: tokens.in, output_tokens: tokens.out,
          usd: S.round6(ask.spent() - spentBefore),
        }, false);
      }
    }
    results.push({
      label, eligible: eligible[label], n_sized: sized[label], n: items.length, graded: pairs.length, unparsed,
      requests: state.requests + (ask.requests() - requestsBefore), ...kappaStats(pairs, seed),
      cross_model: resolved.model, primary_model: primaries.size === 1 ? [...primaries][0] : null,
    });
  }
  if (client && typeof client.close === 'function' && client !== deps.client) client.close();

  // An aborted run writes the PARTIAL report (to `--out` if given) with `aborted: <code>` and
  // keeps the checkpoint; the exit code is 5.
  return writeFinalCalibration({
    output, opts, base, results, requests: ask.requests(), spent: ask.spent(), priced, stoppedRef, fatalRef,
  });
}

/**
 * Parse and validate every `--calibrate` flag: labels, sample rate, the per-label floor/ceiling, the
 * window, seed, prices and the optional cross model pin. Returns `{ error }` (the usage exit code)
 * when a flag is invalid, else the parsed option set the run reads.
 */
function parseCalibrationOptions(opts, err) {
  const parsedLabels = normalizeCalibrationLabels(opts.labels);
  if (parsedLabels.error) { err.write(`memory-judge-blind-check: ${parsedLabels.error}\n`); return { error: S.EXIT.usage }; }
  const labels = parsedLabels.labels;
  const rate = opts.sampleRate === null || opts.sampleRate === undefined ? null : Number(opts.sampleRate);
  if (rate === null || !Number.isFinite(rate) || rate < SAMPLE_RATE_MIN || rate > SAMPLE_RATE_MAX) {
    err.write(`memory-judge-blind-check: --sample-rate must be within [${SAMPLE_RATE_MIN}, ${SAMPLE_RATE_MAX}]\n`);
    return { error: S.EXIT.usage };
  }
  const minPerLabel = opts.minPerLabel === null || opts.minPerLabel === undefined ? DEFAULT_MIN_PER_LABEL : Number(opts.minPerLabel);
  if (!Number.isInteger(minPerLabel) || minPerLabel < 1) {
    err.write('memory-judge-blind-check: --min-per-label must be a positive integer\n'); return { error: S.EXIT.usage };
  }
  const spendCap = opts.spendCapUsd === null || opts.spendCapUsd === undefined ? DEFAULT_SPEND_CAP_USD : Number(opts.spendCapUsd);
  if (!Number.isFinite(spendCap) || spendCap < 0) {
    err.write('memory-judge-blind-check: --spend-cap-usd must be a non-negative number\n'); return { error: S.EXIT.usage };
  }
  const days = opts.days === null || opts.days === undefined ? DEFAULT_DAYS : Number(opts.days);
  if (!Number.isInteger(days) || days < 1) { err.write('memory-judge-blind-check: --days must be a positive integer\n'); return { error: S.EXIT.usage }; }
  const seed = opts.seed === null || opts.seed === undefined ? DEFAULT_SEED : Number(opts.seed);
  if (!Number.isInteger(seed)) { err.write('memory-judge-blind-check: --seed must be an integer\n'); return { error: S.EXIT.usage }; }
  // The optional per-label cap applied AFTER sizing.
  const maxPerLabel = opts.maxPerLabel === null || opts.maxPerLabel === undefined ? null : Number(opts.maxPerLabel);
  if (maxPerLabel !== null && (!Number.isInteger(maxPerLabel) || maxPerLabel < 1)) {
    err.write('memory-judge-blind-check: --max-per-label must be a positive integer\n'); return { error: S.EXIT.usage };
  }
  // The raised ceiling for BOTH cross calls; `completeForRole` clamps it to its own 4096 max.
  const crossMaxTokens = opts.crossMaxTokens === null || opts.crossMaxTokens === undefined
    ? CROSS_MAX_TOKENS : Number(opts.crossMaxTokens);
  if (!Number.isInteger(crossMaxTokens) || crossMaxTokens < 1) {
    err.write('memory-judge-blind-check: --cross-max-tokens must be a positive integer\n'); return { error: S.EXIT.usage };
  }
  const needMaxTokens = opts.crossMaxTokens === null || opts.crossMaxTokens === undefined
    ? CROSS_NEED_MAX_TOKENS : crossMaxTokens;
  // Both prices are needed to move the estimate off the constant; one alone is a usage error.
  const priceIn = parsePriceOpt(opts.priceInUsdPerMtok);
  const priceOut = parsePriceOpt(opts.priceOutUsdPerMtok);
  if (priceIn === false || priceOut === false || (priceIn === null) !== (priceOut === null)) {
    err.write('memory-judge-blind-check: --price-in-usd-per-mtok and --price-out-usd-per-mtok must both be given, non-negative\n');
    return { error: S.EXIT.usage };
  }
  const priced = priceIn === null ? null : { in: priceIn, out: priceOut };
  // An explicit cross model SKIPS role resolution entirely — no `model_defaults` read, no role write.
  const crossModel = opts.crossModel === null || opts.crossModel === undefined ? null : String(opts.crossModel).trim();
  if (opts.crossModel !== null && opts.crossModel !== undefined && !crossModel) {
    err.write('memory-judge-blind-check: --cross-model needs a model id\n'); return { error: S.EXIT.usage };
  }
  return { labels, rate, minPerLabel, spendCap, days, seed, maxPerLabel, crossMaxTokens, needMaxTokens, priced, crossModel };
}

/**
 * Resolve the run's cross judge. `--cross-model` must be a compound `<provider>:<model>` registry
 * id that exists and is enabled (a bare id is refused, exit 4, with the enabled registry ids for that
 * model id; an unknown/disabled compound id is refused as `cross_model_not_found`). Both refusals make
 * ZERO provider requests. Otherwise the SAME role the go/no-go resolves is used. Returns `{ exit }`
 * when refused, else `{ resolved }`.
 */
function resolveCrossJudgePin(crossModel, opts, brain, output, deps) {
  if (crossModel && !isCompoundPin(crossModel)) {
    writeCalibration(output, opts, {
      error: 'cross_model_unpinned', cross_model: crossModel,
      enabled_ids: enabledRegistryIdsForModelId(brain, crossModel), requests: 0,
    });
    return { exit: S.EXIT.refused };
  }
  if (crossModel && !opts.dryRun && !enabledCompoundPin(brain, crossModel)) {
    const modelPart = crossModel.slice(crossModel.lastIndexOf(':') + 1);
    writeCalibration(output, opts, {
      error: 'cross_model_not_found', cross_model: crossModel,
      enabled_ids: enabledRegistryIdsForModelId(brain, modelPart), requests: 0,
    });
    return { exit: S.EXIT.refused };
  }
  const resolved = crossModel
    ? { model: crossModel, skipped: null }
    : (deps.crossResolved || S.judge.resolveCrossJudgeModel(brain));
  if (!resolved || !resolved.model) {
    writeCalibration(output, opts, {
      error: 'cross_judge_unset', skipped: (resolved && resolved.skipped) || 'model_unset', cross_model: null, requests: 0,
    });
    return { exit: S.EXIT.refused };
  }
  return { resolved };
}

/**
 * Read the resume checkpoint and seed `sinceMs`/`untilMs`, the per-label prior state, spend and
 * request counters and the progress ref from its lines. A mismatching header is refused (exit 4) before
 * any request. Returns `{ exit }` when refused, else the restored run state.
 */
function restoreCalibrationCheckpoint({ checkpointPath, runParams, labels, nowMs, err }) {
  let sinceMs = nowMs - runParams.days * 24 * 60 * 60 * 1000;
  let untilMs = nowMs;
  let writeHeader = true;
  const prior = new Map(); // label -> { pairs, unparsed, requests, done }
  let spent = 0;
  let requests = 0;
  const progressRef = { graded: 0, unparsed: 0 };
  if (checkpointPath) {
    const existing = readCheckpoint(checkpointPath);
    const want = checkpointHeader({ ...runParams, sinceMs, untilMs });
    if (existing && !checkpointMatches(existing.header, want)) {
      err.write('memory-judge-blind-check: --checkpoint header does not match this run (seed/labels/sample params/cross model); use a fresh file\n');
      return { exit: S.EXIT.refused };
    }
    if (existing) {
      writeHeader = false;
      sinceMs = Number(existing.header.since_ms);
      untilMs = Number(existing.header.until_ms);
      for (const line of existing.lines) {
        if (!line || typeof line.label !== 'string' || !labels.includes(line.label)) continue;
        const state = prior.get(line.label) || { pairs: [], unparsed: 0, requests: 0, done: new Set() };
        state.done.add(Number(line.position));
        state.requests += Number(line.requests) || 0;
        if (typeof line.cross === 'string') { state.pairs.push([yesClass(line.label, line.primary), yesClass(line.label, line.cross)]); progressRef.graded += 1; }
        else if (line.unparsed) { state.unparsed += 1; progressRef.unparsed += 1; }
        spent = S.round6(spent + (Number(line.usd) || 0));
        requests += Number(line.requests) || 0;
        prior.set(line.label, state);
      }
    }
  }
  return { sinceMs, untilMs, writeHeader, prior, spent, requests, progressRef };
}

/** The eligible items per label, the sized `n` (before `--max-per-label`), and the sampled items. */
function sampleCalibrationLabels({ brain, labels, sinceMs, untilMs, rate, minPerLabel, maxPerLabel, seed }) {
  const eligible = {};
  const sized = {};
  const sampled = {};
  for (const label of labels) {
    const items = readEligibleItems(brain, label, { sinceMs, untilMs });
    eligible[label] = items.length;
    const nSized = sampleSizeFor(rate, items.length, minPerLabel);
    const n = maxPerLabel === null ? nSized : Math.min(nSized, maxPerLabel);
    sized[label] = nSized;
    sampled[label] = sampleIndices(items.length, n, seed + S.CALIBRATION_LABELS.indexOf(label)).map((index) => items[index]);
  }
  return { eligible, sized, sampled };
}

/**
 * `--probe`: exactly ONE cross request on the first sampled item, then print the resolved
 * model/provider, latency, stopReason, token usage and usd — a working provider confirmed before a run.
 */
async function runCalibrationProbe({
  opts, labels, sampled, resolved, crossModel, priced, output, err, deps,
  brain, client, ledgerRows, nowMs, crossMaxTokens, needMaxTokens, requestTimeoutMs, setTimer, clearTimer, complete,
}) {
  const label = labels.find((entry) => sampled[entry].length);
  if (!label) { err.write('memory-judge-blind-check: --probe found no sampled item\n'); return S.EXIT.refused; }
  const item = sampled[label][0];
  let response = null;
  let probeRequests = 0;
  const probeRaw = (messages, askOpts) => {
    if (probeRequests >= 1) return null; // exactly one cross request, whatever the parser does next
    probeRequests += 1;
    const call = Promise.resolve().then(() => complete({
      task: S.judge.CROSS_TASK, feature: S.judge.CROSS_TASK, temperature: 0, maxTokens: askOpts.maxTokens,
      timeoutMs: requestTimeoutMs, system: askOpts.system, messages, ...(crossModel ? { model: crossModel } : {}),
    }));
    return withRequestTimeout(call, requestTimeoutMs, setTimer, clearTimer)
      .then((value) => { response = value === S.REQUEST_TIMEOUT ? null : value; return response; });
  };
  const probeCtx = makeCrossContext({ brain, client, ledgerRows, resolved, askRaw: probeRaw, nowMs, crossMaxTokens, needMaxTokens });
  const crossValue = await crossLabelForItem(label, item, probeCtx);
  if (client && typeof client.close === 'function' && client !== deps.client) client.close();
  const usage = usageTokens(response);
  const usd = priced && usage ? S.round6(callCostUsd({ inputTokens: usage.input, outputTokens: usage.output, priced })) : null;
  const payload = {
    probe: true, label, model: resolved.model,
    provider_type: (response && (response.providerType || response.provider)) || null,
    provider_id: (response && response.providerId) || null,
    latency_ms: response && Number.isFinite(response.latencyMs) ? response.latencyMs : null,
    stop_reason: response ? response.stopReason || null : null,
    input_tokens: usage ? usage.input : null, output_tokens: usage ? usage.output : null, usd,
    cross_label: crossValue === null || crossValue === undefined ? null : crossValue, requests: probeRequests,
  };
  if (opts.json) output.write(`${JSON.stringify(payload, null, 2)}\n`);
  else output.write(`blind-check probe: model ${payload.model} provider ${payload.provider_type || 'n/a'} `
    + `latency_ms ${payload.latency_ms === null ? 'n/a' : payload.latency_ms} stop_reason ${payload.stop_reason || 'n/a'} `
    + `tokens in=${payload.input_tokens === null ? 'n/a' : payload.input_tokens} out=${payload.output_tokens === null ? 'n/a' : payload.output_tokens} `
    + `usd ${payload.usd === null ? 'n/a' : payload.usd} cross_label ${payload.cross_label || 'unparsed'} requests ${payload.requests}\n`);
  return response ? S.EXIT.ok : S.EXIT.refused;
}

/**
 * The `complete` seam wrapper for a run: the hard spend cap (refuse BEFORE a request whose worst case
 * would breach it; the whole-sample projection also stops it), the provider-error
 * classifier, the served-model check, a per-request timeout and token accounting.
 * Owns the run's `spent`/`requests` counters, exposed as `spent()`/`requests()` so the caller's report
 * and checkpoint read the same numbers; `stoppedRef`/`fatalRef` are the caller's live flags.
 */
function makeCalibrationAskRaw({
  complete, requestTimeoutMs, crossModel, priced, spendCap, err, clock, runStartMs,
  initialSpent, initialRequests, progressRef, plannedTotal, stoppedRef, fatalRef, tokenUse, tokenRecorded,
  setTimer, clearTimer,
}) {
  let spent = initialSpent;
  let requests = initialRequests;
  let consecutiveTransient = 0;
  // The spend so far extrapolated over the whole planned sample — the run's own projection.
  const projectedUsd = () => (progressRef.graded > 0 ? S.round6((spent / progressRef.graded) * plannedTotal) : 0);
  const takeTokens = (receiptId) => {
    const current = tokenUse.get(receiptId) || { in: 0, out: 0 };
    const written = tokenRecorded.get(receiptId) || { in: 0, out: 0 };
    tokenRecorded.set(receiptId, current);
    return { in: current.in - written.in, out: current.out - written.out };
  };
  const askRaw = (messages, askOpts, receiptId) => {
    // The hard cap: refuse BEFORE a request whose worst case would breach `--spend-cap-usd`. It also
    // stops before crossing it when the projection over the whole sample already exceeds the cap. The
    // refusal value (`null`) is what the parser rejects; it is never sent to a provider and never counted.
    const worst = priced ? callCostUsd({
      inputTokens: messagesChars(messages) / EST_CHARS_PER_TOKEN, outputTokens: askOpts.maxTokens, priced,
    }) : 0;
    if (priced && (S.round6(spent + worst) > spendCap || projectedUsd() > spendCap)) { stoppedRef.value = true; return null; }
    requests += 1;
    // A counts-only progress line every `PROGRESS_EVERY` requests (never an id or prompt
    // text), carrying elapsed seconds and the projected total usd.
    if (requests % PROGRESS_EVERY === 0) {
      err.write(`blind-check calibrate progress: requests ${requests} graded ${progressRef.graded} `
        + `unparsed ${progressRef.unparsed} spend_usd ${priced ? spent : 'n/a'} `
        + `elapsed_s ${S.round1((clock() - runStartMs) / 1000)} projected_usd ${priced ? projectedUsd() : 'n/a'}\n`);
    }
    const call = Promise.resolve().then(() => complete({
      task: S.judge.CROSS_TASK, feature: S.judge.CROSS_TASK, temperature: 0, maxTokens: askOpts.maxTokens,
      timeoutMs: requestTimeoutMs, system: askOpts.system, messages,
      // `--cross-model` rides the seam as an explicit pin (`completeForRole`'s `model`), so the role is
      // never read and the run's cross model is exactly the flag value.
      ...(crossModel ? { model: crossModel } : {}),
    }));
    // A thrown provider error is classified with the ONE classifier (`llm/provider-error`), never
    // re-parsed here. A fatal class sets the run-level fatal; three consecutive transient failures set
    // `cross_provider_unstable`. The error is rethrown so `buildVerdict` swallows it as before — the
    // loop reads `fatalRef` after the item and stops before grading it.
    let thrown = null;
    const guarded = withRequestTimeout(call, requestTimeoutMs, setTimer, clearTimer)
      .catch((error) => { thrown = error; return undefined; });
    return guarded.then((response) => {
      if (thrown) {
        const type = providerErrorType(thrown);
        if (FATAL_PROVIDER_TYPES.includes(type)) {
          fatalRef.code = 'cross_provider_fatal';
          fatalRef.error_class = type;
        } else if (TRANSIENT_PROVIDER_TYPES.includes(type)) {
          consecutiveTransient += 1;
          if (consecutiveTransient >= TRANSIENT_ABORT_AT) { fatalRef.code = 'cross_provider_unstable'; fatalRef.error_class = type; }
        } else {
          consecutiveTransient = 0;
        }
        throw thrown;
      }
      consecutiveTransient = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      if (response === S.REQUEST_TIMEOUT) {
        // A timed-out call is unparsed AND its worst case is booked as spend. Our own
        // deadline is a transient failure for the consecutive count.
        consecutiveTransient += 1;
        if (consecutiveTransient >= TRANSIENT_ABORT_AT && !fatalRef.code) { fatalRef.code = 'cross_provider_unstable'; fatalRef.error_class = 'timeout'; }
        spent = S.round6(spent + worst);
        inputTokens = Math.round(messagesChars(messages) / EST_CHARS_PER_TOKEN);
        outputTokens = askOpts.maxTokens;
      } else {
        // The response's served provider/model must be the pin — a mismatch aborts the run and the
        // item is never graded.
        const mismatch = servedPinMismatch(response, crossModel);
        if (mismatch) { fatalRef.code = 'served_model_mismatch'; fatalRef.served = mismatch; fatalRef.error_class = null; }
        const usage = usageTokens(response);
        if (usage) {
          inputTokens = usage.input;
          outputTokens = usage.output;
          if (priced) spent = S.round6(spent + callCostUsd({ inputTokens: usage.input, outputTokens: usage.output, priced }));
        }
      }
      if (receiptId !== undefined && receiptId !== null) {
        const current = tokenUse.get(receiptId) || { in: 0, out: 0 };
        tokenUse.set(receiptId, { in: current.in + inputTokens, out: current.out + outputTokens });
      }
      return response === S.REQUEST_TIMEOUT ? null : response;
    });
  };
  return { askRaw, takeTokens, spent: () => spent, requests: () => requests };
}

/**
 * Write the run's final report — the partial (aborted) report on a fatal, else the normal one —
 * and return the run's exit code.
 */
function writeFinalCalibration({ output, opts, base, results, requests, spent, priced, stoppedRef, fatalRef }) {
  if (fatalRef.code) {
    writeCalibration(output, opts, {
      ...base, dry_run: false, aborted: fatalRef.code, requests,
      spend_usd: priced ? spent : null, stopped_at_cap: stoppedRef.value,
      provider_error_class: fatalRef.error_class || null, served_model: fatalRef.served || null,
      labels: results,
    });
    return S.EXIT.aborted;
  }
  writeCalibration(output, opts, {
    ...base, dry_run: false, requests, spend_usd: priced ? spent : null, stopped_at_cap: stoppedRef.value, labels: results,
  });
  return S.EXIT.ok;
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

function resolveOutDir(opts, deps) {
  if (!opts.out) return { error: 'missing --out' };
  const dataDir = deps.dataDir || S.resolveCtmDataDir();
  const dir = path.resolve(opts.out);
  if (!openBrain.isUnderEval(dir, dataDir)) return { error: `--out must resolve under ${openBrain.evalRoot(dataDir)}` };
  return { dir };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const output = deps.output || process.stdout;
  const err = deps.err || process.stderr;
  const parsed = openBrain.parseArgs(argv);
  if (parsed.opts.help) { output.write(`${S.USAGE}\n`); return S.EXIT.ok; }
  if (parsed.error) { err.write(`memory-judge-blind-check: ${parsed.error}\n${S.USAGE}\n`); return S.EXIT.usage; }
  const opts = parsed.opts;
  try {
    // The checkpoint and the provider probe belong to `--calibrate` alone.
    if ((opts.probe || opts.checkpoint) && opts.mode !== 'calibrate') {
      err.write('memory-judge-blind-check: --probe and --checkpoint are --calibrate only\n'); return S.EXIT.usage;
    }
    // `--calibrate` writes nothing and takes no `--out`; the other modes require an eval/ dir.
    if (opts.mode === 'calibrate') {
      // --brain / --ledger name the (read-only) files; an injected test path still wins.
      const calDeps = {
        ...deps,
        brainPath: deps.brainPath || (opts.brain ? path.resolve(opts.brain) : undefined),
        ledgerPath: deps.ledgerPath || (opts.ledger ? path.resolve(opts.ledger) : undefined),
      };
      return await calibrateMode(opts, calDeps, output, err);
    }
    const out = resolveOutDir(opts, deps);
    if (out.error) { err.write(`memory-judge-blind-check: ${out.error}\n`); return S.EXIT.usage; }
    if (opts.mode === 'build') return await openBrain.buildMode(opts, out.dir, deps, output, err);
    if (opts.mode === 'cross') return await openBrain.crossMode(opts, out.dir, deps, output, err);
    return await openBrain.scoreMode(opts, out.dir, deps, output, err);
  } catch (error) {
    // REPORT: an unexpected internal failure is not a usage error and not a verdict — exit 1.
    err.write(`memory-judge-blind-check: ${(error && error.message) || error}\n`);
    return 1;
  }
}
exports.yesClass = yesClass;
exports.normalizeCalibrationLabels = normalizeCalibrationLabels;
exports.sampleSizeFor = sampleSizeFor;
exports.sampleIndices = sampleIndices;
exports.kappaBinary = kappaBinary;
exports.confusionOf = confusionOf;
exports.bootstrapKappaCi = bootstrapKappaCi;
exports.kappaStats = kappaStats;
exports.estimateCharsPerItem = estimateCharsPerItem;
exports.messagesChars = messagesChars;
exports.callCostUsd = callCostUsd;
exports.usageTokens = usageTokens;
exports.parsePriceOpt = parsePriceOpt;
exports.estimateLabelUsd = estimateLabelUsd;
exports.readEligibleItems = readEligibleItems;
exports.crossLabelForItem = crossLabelForItem;
exports.makeCrossContext = makeCrossContext;
exports.replyTextOf = replyTextOf;
exports.formatCalibrationReport = formatCalibrationReport;
exports.writeCalibration = writeCalibration;
exports.isCompoundPin = isCompoundPin;
exports.enabledRegistryIdsForModelId = enabledRegistryIdsForModelId;
exports.enabledCompoundPin = enabledCompoundPin;
exports.servedPinMismatch = servedPinMismatch;
exports.providerErrorType = providerErrorType;
exports.FATAL_PROVIDER_TYPES = FATAL_PROVIDER_TYPES;
exports.TRANSIENT_PROVIDER_TYPES = TRANSIENT_PROVIDER_TYPES;
exports.TRANSIENT_ABORT_AT = TRANSIENT_ABORT_AT;
exports.checkpointHeader = checkpointHeader;
exports.checkpointMatches = checkpointMatches;
exports.readCheckpoint = readCheckpoint;
exports.appendCheckpoint = appendCheckpoint;
exports.withRequestTimeout = withRequestTimeout;
exports.calibrateMode = calibrateMode;
exports.resolveOutDir = resolveOutDir;
exports.main = main;
