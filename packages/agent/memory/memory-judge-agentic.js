'use strict';

// The AGENTIC memory judge for DELIVERED (inject-arm) notes.
//
// An offline validation ran Memda's OWN in-process read-only loop
// (`coding-orchestrator.js#runAgentLoop`, `mode: 'plan'`) as the judge and passed both validation sets.
// This module is the PRODUCTION port of that behaviour — it imports nothing from the validation
// harness; the harness is the spec, not a dependency.
//
// One call = one batch: a fresh temp dir holds `items.txt` (every item's fields, `BOUNDS`-clipped and
// hard-wrapped at WRAP_COL) plus verbatim copies of the judge's OWN rubric modules, and `runAgentLoop`
// labels the batch with the read-only tool set. The single trailing fenced block is parsed; a batch with
// any item missing or invalid has FAILED (the caller writes nothing for it and retries next tick).
//
// NO PERSISTENT SIDE EFFECTS. The loop is offline (`benchmark: true` drops worktree snapshots, a no-op
// journal dispatcher writes no journal, `persistTranscript: false` writes no transcript), but
// `runAgentLoop` ALSO writes three rows unconditionally — one `coding_turn` `model_usage_ledger` row
// (`coding/loop/create-run.js:197`), one `coding_start` `activity_log` row (`coding/loop/create-run.js:334`)
// and, per model call, one `runtime_events` row (`coding/loop/create-run.js:170`'s
// `recordUsageRuntimeEvent` → `brain.appendRuntimeEvent`). None has an option to suppress it (see the
// report). All THREE are brain/sink rows carrying THIS run's session id (`coding-orchestrator.js` derives
// `sid` from `opts.runId`, which this module passes), so this module suppresses exactly those three rows
// for exactly this run's session id, restoring every sink in a `finally` — a narrow, run-scoped filter
// that cannot touch a concurrent run's rows.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ── the judge's OWN constants ────────────────────────────────────────────────────────────────────
// The label vocabulary and its definitions come from the SHARED LEAF `memory-relevance-rubric.js`
// (memory-judge.js reads the same leaf), so there is still exactly ONE definition of each.
const { RELEVANCE_LABELS, RELEVANCE_DEFINITIONS } = require('./memory-relevance-rubric');

// The three constants the judge keeps to itself, RE-DECLARED here rather than required from
// `memory-judge.js`: that module requires THIS one (its agentic seam), so a require back would close a
// require cycle, which `lint/dependency-rules.json` forbids (cycle ceiling 0 — `--update-baseline` is
// not available to a worker, and no shared leaf module may be added). `tests/memory-judge-turn.test.js`
// pins all three (plus the two leaf values) to `memory-judge.js`'s own exports, so a rubric bump here
// cannot drift silently.
const RUBRIC_VERSION = 4;
const BOUNDS = Object.freeze({ prompt: 4000, reply: 6000, note: 2000 });
const USAGE_LABELS = Object.freeze(['used', 'ignored', 'contradicted', 'unclear']);

const TASK = 'memory-judge';
const FEATURE = 'memory-judge-agentic';

// ── constants (ported verbatim from the validated harness) ───────────────────────────────────────
const AGENTIC_BATCH_SIZE = 11;          // the brief: batches of 11 items
const AGENTIC_MAX_TURNS = 80;           // the harness: MAX_TURNS = 80 (the 40-turn cap was the failure)
const AGENTIC_BATCH_TIMEOUT_MS = 600000; // the brief: 600000 ms timeout per batch
const AGENTIC_MAX_BATCHES_PER_RUN = 12;  // the brief: at most 12 batches a run (~132 notes)
const WRAP_COL = 1600;                   // hard-wrap width: no line may exceed a read tool's 2000-char cap
// The rubric modules the agent reads (copied verbatim into the temp dir).
const RUBRIC_FILES = Object.freeze(['memory-relevance-rubric.js', 'memory-judge.js']);
// The closed output vocabularies for THIS prompt (the agentic prompt spells `needed` as yes|no only).
const AGENTIC_NEEDED_LABELS = Object.freeze(['yes', 'no']);
// A read-only tool whose name looks like a network/web tool must never be in the set.
const NETWORK_TOOL_RE = /(^|_)(web|fetch|http|https|browser|curl|download|search_web)(_|$)/i;

// Items are written in this field order; `next_prompt` spells out as `NEXT PROMPT`.
const WRAP_FIELDS = Object.freeze([
  ['prompt', 'PROMPT'],
  ['note', 'NOTE'],
  ['reply', 'REPLY'],
  ['next_prompt', 'NEXT PROMPT'],
]);

// A journal dispatcher that writes NOTHING — an explicit dispatcher wins in `selectJournalDispatcher`,
// so the default (whose fallback child is handed the LIVE brain path) is never selected.
const NOOP_JOURNAL_DISPATCHER = Object.freeze({
  async dispatchEntry() { return { ok: true, skipped: true, reason: 'memory-judge-agentic' }; },
  async dispatchSegment() { return { ok: true, skipped: true, reason: 'memory-judge-agentic' }; },
});

// ── small helpers ────────────────────────────────────────────────────────────────────────────────
/** One bounded string: null/undefined ⇒ '', never longer than `max`. */
function clip(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

/** Break `text` into chunks no longer than `col` characters (presentation only; nothing added/removed). */
function wrapText(text, col) {
  const out = [];
  for (let i = 0; i < text.length; i += col) out.push(text.slice(i, i + col));
  return out.length ? out : [''];
}

/** The batch's items in the packet's own field order, each clipped with the judge's own BOUNDS. */
function clipItem(row) {
  return {
    item: String(row.item),
    prompt: clip(row.prompt, BOUNDS.prompt),
    note: clip(row.note, BOUNDS.note),
    reply: clip(row.reply, BOUNDS.reply),
    next_prompt: clip(row.next_prompt, BOUNDS.prompt),
  };
}

/** The `items.txt` document: one wrapped block per field under an `ITEM <n> / <FIELD>` header. */
function renderWrappedItems(batch) {
  const lines = [];
  for (const row of batch) {
    for (const [key, header] of WRAP_FIELDS) {
      lines.push(`ITEM ${row.item} / ${header}`);
      for (const chunk of wrapText(row[key], WRAP_COL)) lines.push(chunk);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * The labelling prompt — the validated harness's wrapped-mode prompt, BYTE FOR BYTE.
 *
 * PARITY NOTE. This prompt asked for an extra `usage` field that the validated
 * harness never asked for; that was the ONLY difference between the two prompts, and the production run
 * scored below every harness run. Prompt parity is the relevance task's contract, so the extra field is
 * gone. `usage` is therefore NOT produced by the agentic path (it is written as null); see the report.
 * `needed` is kept because the harness prompt DOES ask for it.
 */
function buildPrompt(batch, tag = 'memory-judge') {
  const definitions = RELEVANCE_DEFINITIONS;
  const relevance = RELEVANCE_LABELS.join('|');
  return [
    `You are the labeller for batch "${tag}" — read the items yourself and decide.`,
    '',
    'Your working directory holds three inputs:',
    `- ${RUBRIC_FILES.join(' and ')} — the memory judge's own rubric. Read the prompt text near`,
    '  `RUBRIC_VERSION` and the label definitions (the `RELEVANCE_DEFINITIONS` text).',
    '- `items.txt` — the items to label, in packet order. Each item is four wrapped blocks, headed',
    '  `ITEM <n> / PROMPT`, `ITEM <n> / NOTE`, `ITEM <n> / REPLY` and `ITEM <n> / NEXT PROMPT`:',
    '  - the user prompt that an automatic memory note was attached to (PROMPT);',
    '  - the note itself (NOTE);',
    '  - the agent\'s reply (REPLY);',
    '  - the next user prompt (NEXT PROMPT).',
    '',
    `Label every one of the ${batch.length} items with the memory judge's own rubric,`,
    `version ${RUBRIC_VERSION}. You are the labeller: read each item yourself, then decide.`,
    '',
    'How to read the inputs: read `items.txt` once, straight through — no line exceeds 1600'
      + ' characters, so nothing is cut off. Do not re-read the same region repeatedly.',
    '',
    'Definitions to apply:',
    `  ${definitions}`,
    '  needed = did this prompt need ANY remembered context (yes or no), judged only from the text given.',
    '',
    'Output: as the LAST thing in your reply, print exactly ONE fenced code block (```...```). Inside',
    `it put exactly ${batch.length} lines, one per item, each a single JSON object of this shape:`,
    `{"item":"<the item number exactly as in items.txt>","relevance":"${relevance}","needed":"yes|no"}`,
    'Include every item exactly once, in items.txt order. Write nothing after the closing fence.',
  ].join('\n');
}

/** Every ``` fenced block's body in `text`, in order. */
function fencedBlocks(text) {
  const out = [];
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  const s = String(text === null || text === undefined ? '' : text);
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[1]);
  return out;
}

/**
 * Parse the labels out of the run's final answer: the LAST fenced block whose lines each parse as a JSON
 * object carrying an `item` field. Returns `{ byItem: Map, blocks, parseErrors }`.
 */
function parseLabels(output) {
  const blocks = fencedBlocks(output);
  const parseErrors = [];
  let chosen = null;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const lines = blocks[i].split('\n').map((line) => line.trim()).filter(Boolean);
    const parsed = [];
    let ok = lines.length > 0;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.item === undefined) { ok = false; break; }
        parsed.push(obj);
      } catch (error) {
        ok = false;
        parseErrors.push(`line not JSON: ${(error && error.message) || error}`);
        break;
      }
    }
    if (ok) { chosen = parsed; break; }
  }
  const byItem = new Map();
  if (chosen) {
    for (const obj of chosen) {
      byItem.set(String(obj.item), {
        relevance: RELEVANCE_LABELS.includes(obj.relevance) ? obj.relevance : null,
        usage: USAGE_LABELS.includes(obj.usage) ? obj.usage : null,
        needed: AGENTIC_NEEDED_LABELS.includes(obj.needed) ? obj.needed : null,
      });
    }
  }
  return { byItem, blocks, parseErrors, blockCount: blocks.length };
}

/**
 * The read-only `mode: 'plan'` tool set. THROWS if the set contains any network-shaped tool: this run
 * must never be able to reach the network, so the assertion is a hard failure, never a silent drop.
 */
function planTools(getToolsForMode = null) {
  const orchestrator = require('../coding-orchestrator');
  const resolve = typeof getToolsForMode === 'function' ? getToolsForMode : orchestrator.getToolsForMode;
  const all = resolve('plan');
  const network = all.filter((tool) => NETWORK_TOOL_RE.test(String((tool && tool.name) || '')));
  if (network.length) {
    const err = new Error(`memory-judge-agentic: plan mode exposes network tool(s): ${network.map((t) => t.name).join(', ')}`);
    err.code = 'MEMDA_AGENTIC_NETWORK_TOOL';
    throw err;
  }
  return all;
}

// ── the three hardcoded sinks `runAgentLoop` writes (see the header comment) ──────────────────────
/**
 * Run `fn` with the loop's three unconditional writes suppressed FOR THIS RUN ONLY: a `coding_turn`
 * `model_usage_ledger` row (`brain.recordModelUsage`), a `runtime_events` row per model call
 * (`brain.appendRuntimeEvent`) and an `activity_log` row (`lib/activity-log`'s `log`) — each only when
 * its session id equals `sessionId`. All sinks are restored in a `finally`. Nothing else is touched, so a
 * concurrent run's rows (a different session id) pass straight through.
 *
 * AWAITED: the loop writes those rows DURING its async run, so the wrapper stays installed until the
 * returned promise settles — restoring synchronously would lift the filter before the first write.
 *
 * @param {{sessionId:string}} scope
 * @param {Function} fn  called once; its settled value (or rejection) is propagated unchanged
 * @param {{recordModelUsage?:Function, appendRuntimeEvent?:Function, log?:Function}} [sinks] the module
 *   objects to patch; each defaults to the real one (`require('../brain')` for the first two,
 *   `require('../lib/activity-log')` for `log`). Injectable so a test can drive the wrapper without
 *   loading the brain singleton (the unit tier must not).
 */
async function withSuppressedRunSinks(scope, fn, sinks = null) {
  const sessionId = String((scope && scope.sessionId) || '');
  const provided = sinks && typeof sinks === 'object' ? sinks : {};
  const brain = provided.recordModelUsage || provided.appendRuntimeEvent ? provided : require('../brain');
  const activityLog = provided.log ? provided : require('../lib/activity-log');
  const hadRecord = Object.prototype.hasOwnProperty.call(brain, 'recordModelUsage');
  const origRecord = brain.recordModelUsage;
  const hadEvent = Object.prototype.hasOwnProperty.call(brain, 'appendRuntimeEvent');
  const origEvent = brain.appendRuntimeEvent;
  const hadLog = Object.prototype.hasOwnProperty.call(activityLog, 'log');
  const origLog = activityLog.log;
  const belongsToRun = (row) => row && String(row.sessionId ?? row.session_id ?? '') === sessionId;

  if (typeof origRecord === 'function') {
    brain.recordModelUsage = function suppressedRecordModelUsage(row) {
      // Drop ONLY this run's coding_turn row; every other caller's row passes through untouched.
      if (belongsToRun(row)) return null;
      return origRecord.apply(this, arguments);
    };
  }
  if (typeof origEvent === 'function') {
    brain.appendRuntimeEvent = function suppressedAppendRuntimeEvent(event) {
      // The per-model-call usage runtime event; telemetry for a run that must leave no trace.
      if (belongsToRun(event)) return { id: null, skipped: true, reason: 'memory-judge-agentic' };
      return origEvent.apply(this, arguments);
    };
  }
  if (typeof origLog === 'function') {
    activityLog.log = function suppressedActivityLog(entry) {
      if (belongsToRun(entry)) return Promise.resolve({ ok: true, skipped: true, reason: 'memory-judge-agentic' });
      return origLog.apply(this, arguments);
    };
  }
  try {
    return await fn();
  } finally {
    if (hadRecord) brain.recordModelUsage = origRecord; else delete brain.recordModelUsage;
    if (hadEvent) brain.appendRuntimeEvent = origEvent; else delete brain.appendRuntimeEvent;
    if (hadLog) activityLog.log = origLog; else delete activityLog.log;
  }
}

/** Resolve the pinned provider client + model id for the memory-judge task, exactly as the harness does. */
function resolvePinnedModel(brain) {
  const roles = require('../llm/model-roles');
  const resolved = roles.resolveRoleModel(brain, { task: TASK });
  if (!resolved || !resolved.model) {
    const err = new Error(`memory-judge-agentic: the memory-judge task resolved no model (${(resolved && resolved.source) || 'unset'})`);
    err.code = 'MEMDA_AGENTIC_MODEL_UNSET';
    throw err;
  }
  const providerRow = resolved.providerId
    ? (brain.getModelProviderWithKey(resolved.providerId) || brain.getModelProvider(resolved.providerId))
    : null;
  if (!providerRow) {
    const err = new Error(`memory-judge-agentic: no provider row for ${resolved.providerId}`);
    err.code = 'MEMDA_AGENTIC_PROVIDER_UNSET';
    throw err;
  }
  const { createClient } = require('../llm/client');
  const { _providerRuntimeType, _providerRuntimeConfig } = require('../llm/provider-runtime-config');
  return {
    model: resolved.model,
    providerId: resolved.providerId,
    providerType: _providerRuntimeType(providerRow),
    client: createClient(_providerRuntimeType(providerRow), _providerRuntimeConfig(providerRow)),
  };
}

/**
 * Label ONE batch of items with the agentic loop. Every dependency is injectable for tests.
 *
 * @param {object} deps
 * @param {Array<{item:string, prompt:string, note:string, reply:string, next_prompt:string}>} deps.items
 *   the batch's items (already gathered by the caller); each is `BOUNDS`-clipped here. `item` is the
 *   CALLER's own key and is what the returned label map is keyed by — items.txt is numbered `1`..`n`.
 * @param {object} deps.brain  a brain handle (role resolution + provider-row reads)
 * @param {Function} [deps.runAgentLoop] the loop seam; defaults to the real `coding-orchestrator`
 * @param {string} [deps.tmpdir] the parent dir for the batch's temp dir; defaults to `os.tmpdir()`
 * @param {Function} [deps.clock] the elapsed-time source, `() => epoch ms`; defaults to `Date.now`
 * @param {Array} [deps.tools] the read-only tool set; defaults to `planTools()` (asserted network-free)
 * @param {string} [deps.tag] the batch tag used in the prompt
 * @param {number} [deps.maxTurns] the per-batch turn cap; defaults to `AGENTIC_MAX_TURNS`
 * @param {number} [deps.timeoutMs] the per-batch timeout; defaults to `AGENTIC_BATCH_TIMEOUT_MS`
 * @returns {Promise<{ok:boolean, labels:Map<string,{relevance:string,usage:string,needed:string}>,
 *   usage:{input:number|null, output:number|null}, turns:number|null, latencyMs:number, error?:string}>}
 */
async function judgeBatch({
  items, brain, runAgentLoop = null, tmpdir = null, clock = null, tools = null, tag = 'memory-judge',
  maxTurns = AGENTIC_MAX_TURNS, timeoutMs = AGENTIC_BATCH_TIMEOUT_MS,
} = {}) {
  const rows = (Array.isArray(items) ? items : []).map(clipItem);
  // The item id the model must echo is the plain item NUMBER "1".."n" in
  // items.txt order — the validated harness's numbering — never the caller's own key. Production's key is
  // `<session_id>\0<prompt_id>\0<index>:<note_id>`, i.e. it carries NUL bytes; a model that strips or
  // normalizes control characters would fail EVERY batch forever, at full cost. The caller's key is kept
  // aside here and is what the returned label map is keyed by, so the numbering never escapes this call.
  const keyByNumber = new Map();
  const batch = rows.map((row, index) => {
    const number = String(index + 1);
    if (!keyByNumber.has(number)) keyByNumber.set(number, row.item);
    return { ...row, item: number };
  });
  const clockFn = typeof clock === 'function' ? clock : Date.now;
  const started = clockFn();
  const dir = fs.mkdtempSync(path.join(tmpdir || os.tmpdir(), 'memory-judge-agentic-'));
  const tags = new Set(batch.map((row) => String(row.item)));
  // The pinned provider/model facts the caller writes on the batch's ONE `model_usage_ledger` row.
  let pinnedFacts = { model: null, providerId: null, providerType: null };

  try {
    if (!batch.length) {
      return { ok: true, labels: new Map(), usage: { input: null, output: null }, turns: 0, latencyMs: clockFn() - started, model: null, providerId: null, providerType: null };
    }
    const loop = typeof runAgentLoop === 'function' ? runAgentLoop : require('../coding-orchestrator').runAgentLoop;
    const toolSet = Array.isArray(tools) ? tools : planTools();
    const pinned = resolvePinnedModel(brain);
    pinnedFacts = { model: pinned.model, providerId: pinned.providerId, providerType: pinned.providerType };
    const sessionId = `memory-judge-agentic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    fs.writeFileSync(path.join(dir, 'items.txt'), `${renderWrappedItems(batch)}\n`);
    const memoryDir = __dirname;
    for (const name of RUBRIC_FILES) fs.copyFileSync(path.join(memoryDir, name), path.join(dir, name));
    const prompt = buildPrompt(batch, tag);

    const opts = {
      cwd: dir,
      mode: 'plan',
      tools: toolSet,
      provider: pinned.client,
      model: pinned.model,
      providerPinned: true,
      modelPinned: true,
      timeoutMs,
      maxTurns,
      runtimeMode: 'agent',
      headless: true,
      headlessPolicy: 'allow',
      // The loop's own offline switch: disables whole-worktree side-git step snapshots.
      benchmark: true,
      allowCliFallback: false,
      permissionTimeoutMs: 0,
      transcript: null,
      persistTranscript: false,
      completionAudit: false,
      reviewThread: false,
      verify: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'memory-judge agentic labelling' },
      journalDispatcher: NOOP_JOURNAL_DISPATCHER,
      onJournalError: () => {},
      useStreamProcessor: true,
      capabilities: { mcpClient: null, skillRunner: null },
      // The run's own identity: the three suppressed sinks are matched on THIS session id.
      runId: sessionId,
    };

    let result = null;
    let failure = null;
    try {
      result = await withSuppressedRunSinks({ sessionId }, () => loop(prompt, opts));
    } catch (error) {
      failure = `runAgentLoop threw: ${(error && error.message) || error}`;
    }
    const latencyMs = clockFn() - started;
    const usage = (result && result.usage) || {};
    const input = Number.isFinite(Number(usage.input)) ? Number(usage.input) : null;
    const output = Number.isFinite(Number(usage.output)) ? Number(usage.output) : null;
    const turns = result && result.runMetrics && Number.isFinite(Number(result.runMetrics.turns))
      ? Number(result.runMetrics.turns)
      : (result && Array.isArray(result.log) ? result.log.length : null);
    const usageOut = { input, output };
    const base = { usage: usageOut, turns, latencyMs, ...pinnedFacts };

    if (failure || !result || result.success !== true) {
      return { ok: false, labels: new Map(), ...base, error: failure || `run_unsuccessful:${(result && result.status) || 'unknown'}` };
    }
    const parsed = parseLabels(result.output);
    if (!parsed.byItem.size) {
      return { ok: false, labels: new Map(), ...base, error: `no_labels:${parsed.parseErrors.length ? parsed.parseErrors[0] : 'no_fenced_block'}` };
    }
    const labels = new Map();
    const labelledNumbers = new Set();
    for (const [number, label] of parsed.byItem.entries()) {
      // A batch with any item missing or invalid has FAILED — write nothing for it. The model echoes the
      // items.txt NUMBER; the caller's own key is what the label map is keyed by.
      if (!tags.has(number)) return { ok: false, labels: new Map(), ...base, error: `unknown_item:${number}` };
      if (!label.relevance || !label.needed) return { ok: false, labels: new Map(), ...base, error: `invalid_label:${number}` };
      labelledNumbers.add(number);
      labels.set(keyByNumber.get(number), label);
    }
    for (const number of tags) {
      if (!labelledNumbers.has(number)) return { ok: false, labels: new Map(), ...base, error: `missing_item:${number}` };
    }
    return { ok: true, labels, ...base };
  } catch (error) {
    return {
      ok: false, labels: new Map(), usage: { input: null, output: null }, turns: null,
      latencyMs: clockFn() - started, ...pinnedFacts, error: (error && error.message) || String(error),
    };
  } finally {
    // The temp dir is ALWAYS removed — success, failure, or throw.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a best-effort cleanup */ }
  }
}

/** Split `items` into `ceil(n/size)` batches, as evenly sized as possible (earlier batches get the extra). */
function evenChunks(items, size) {
  const n = items.length;
  const count = Math.max(1, Math.ceil(n / size));
  const base = Math.floor(n / count);
  const rem = n % count;
  const chunks = [];
  let index = 0;
  for (let b = 0; b < count; b += 1) {
    const length = base + (b < rem ? 1 : 0);
    chunks.push(items.slice(index, index + length));
    index += length;
  }
  return chunks;
}

/**
 * Pack items into batches of at most `size`, oldest-first, keeping each TURN's items in one batch: a
 * `turn` is `{ items: [...] }`; a turn that would overflow the current batch starts a new one (POOL_DEPTH
 * <= size, so a single turn never overflows a batch by itself).
 *
 * @returns {Array<Array<object>>} batches of (turn, item) pairs
 */
function packTurnBatches(turns, size = AGENTIC_BATCH_SIZE) {
  const batches = [];
  let current = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    const turnItems = (turn && turn.items) || [];
    if (!turnItems.length) continue;
    if (current.length && current.length + turnItems.length > size) { batches.push(current); current = []; }
    for (const item of turnItems) current.push({ turn, item });
    if (current.length >= size) { batches.push(current); current = []; }
  }
  if (current.length) batches.push(current);
  return batches;
}

// ── the run-level pass (called once per `runMemoryJudge`, kept here to spare memory-judge.js) ─────

/**
 * Read ONE all-inject turn's evidence and build its agentic INPUT, reusing the CALLER's own readers
 * (`deps.readTurn`/`poolTurnNotes`/`readNotes`/`turnLabelsOf`/`askNeed`/`buildNeedCard`) so the items are
 * exactly the notes today's single-call path shows. `needed`/`needed_first` still come from the single
 * note-free need call unless a prior rubric-3 row already answered for this turn.
 *
 * @returns {Promise<{rows:object[], items:object[], itemIdFor:Map, needed:*, neededFirst:*}|null>}
 */
async function buildAgenticTurn({ turnRows, brain, ctmClient, askModel, skipped, deps, goneRef = null, judgedAt = null }) {
  const rows = Array.isArray(turnRows) ? turnRows.filter(Boolean) : [];
  if (!rows.length) return null;
  const first = rows[0];
  const promptId = typeof first.prompt_id === 'string' ? first.prompt_id : '';
  const sessionId = typeof first.session_id === 'string' ? first.session_id : '';

  // A receipt whose turn is DEFINITIVELY gone (two `turn_not_found` runs) is skipped before the read and
  // counted as `skipped.turn_gone` — never a `turn_unavailable` and never re-asked (judge-turn-gone.js).
  if (goneRef && deps.isGone(goneRef.current, first.receipt_id)) { skipped.turn_gone += 1; return null; }
  const turn = await deps.readTurn(ctmClient, first);
  if (!turn || turn.error) {
    const err = (turn && turn.error) || 'ctm_api_unavailable';
    if (goneRef && deps.isTurnNotFound(err)) goneRef.current = deps.noteMiss(goneRef.current, first.receipt_id, Date.parse(judgedAt));
    skipped.turn_unavailable += 1;
    deps.recordTurnSource(skipped, 'unavailable');
    deps.recordTurnFailure(skipped, { error: err, receiptId: first.receipt_id });
    return null;
  }
  deps.recordTurnSource(skipped, turn.turn_source);
  const pooledIds = deps.poolTurnNotes(rows, promptId);
  const pooled = deps.readNotes(brain, pooledIds);
  if (!pooled.ok) { skipped.notes_unavailable += 1; return null; }

  const priorLabels = deps.turnLabelsOf(brain, sessionId, promptId);
  let needed = null;
  let neededFirst = null;
  if (priorLabels) {
    needed = priorLabels.needed;
    neededFirst = priorLabels.needed_first;
  } else {
    const contextTail = typeof turn.context_tail === 'string' ? turn.context_tail : '';
    const needCard = deps.buildNeedCard({
      contextTail, prompt: turn.prompt_text, reply: turn.reply_text, nextPrompt: turn.next_prompt_text,
    });
    let needAnswer;
    try {
      needAnswer = await deps.askNeed(
        (messages) => askModel(messages, { system: deps.needRubric, maxTokens: deps.needMaxTokens }),
        [{ role: 'user', content: needCard }],
      );
    } catch (error) {
      // REPORT: a provider failure on the need call is the same unparsed sample as the single path.
      skipped.parse_error += 1;
      const fallbackMessage = error && error.message ? error.message : 'provider_error';
      const rowMessage = error && error.rowError && error.rowError.message ? error.rowError.message : null;
      deps.recordParseFailure(skipped, {
        reason: 'provider_error', receiptId: first.receipt_id,
        replyHead: rowMessage ? `${rowMessage} (fallback: ${fallbackMessage})` : fallbackMessage,
      });
      return null;
    }
    if (!needAnswer.ok) {
      skipped.parse_error += 1;
      deps.recordParseFailure(skipped, { reason: needAnswer.reason, receiptId: first.receipt_id, replyHead: needAnswer.lastReplyText });
      return null;
    }
    neededFirst = needAnswer.needed;
    // `neededFirst` is the note-free need call's answer. `needed` is NOT copied from it: the label row's
    // `needed` is the OR over THIS turn's own agentic item labels (see `agenticRowsForTurn`); `turn.needed`
    // here is only the fallback for a turn with no item labels (the noteless `labelRowsOnly` path, and a
    // prior rubric-3 `priorLabels` answer preserved in meaning). Mirrors the single path, where `needed` is
    // the pooled-card answer and `needed_first` the note-free one.
    needed = needAnswer.needed;
  }

  const turnKey = deps.turnKeyOf(first);
  const itemIdFor = new Map();
  const items = pooled.notes.map((note, index) => {
    const item = `${turnKey}\u0000${index}:${note.id}`;
    itemIdFor.set(note.id, item);
    return { item, prompt: turn.prompt_text, note: note.text, reply: turn.reply_text, next_prompt: turn.next_prompt_text };
  });
  return { rows, items, itemIdFor, needed, neededFirst };
}

/** A constant empty label map for a turn that has no notes to label (never mutated). */
const NO_LABELS = new Map();

/**
 * The turn-level `needed` for an agentic turn: the OR over THIS turn's own item labels — 'yes' if any
 * labelled item says 'yes', else 'no' if at least one labelled item carries a `needed` value, else the
 * fallback (`turn.needed`). The agentic prompt asks the model for a per-item `needed` yes|no; this is the
 * turn's answer to the same question the single path answers with its pooled card. A turn with NO labels
 * (the noteless `labelRowsOnly` path, or a prior rubric-3 `priorLabels` answer) falls back unchanged.
 *
 * NOTE (batching): `packTurnBatches` can split a turn bigger than the batch size across batches; each
 * batch then calls this with only the labels of the items IN that batch, so a split turn's `needed` is the
 * OR over the items available to that write. That is accepted — batching is not redesigned here.
 */
function turnNeededFromLabels(turn, labels) {
  let sawNeeded = false;
  for (const itemId of turn.itemIdFor.values()) {
    const label = labels.get(itemId);
    if (!label || (label.needed !== 'yes' && label.needed !== 'no')) continue;
    if (label.needed === 'yes') return 'yes';
    sawNeeded = true;
  }
  return sawNeeded ? 'no' : turn.needed;
}

/**
 * Build the rows to write for one agentic turn ONCE its items are labelled: the receipt's label row
 * (`note_id ''`, carrying the turn-level `needed` derived from this turn's item labels) and one note row
 * per (receipt, note), every row tagged `judge_method: 'agentic'` — the label row too, because it belongs
 * to the agentic verdict. Note rows keep `needed: null`; readers take `needed` from the `note_id ''` row.
 *
 * `labelRowsOnly` writes just the label rows: the shape a turn with NO pooled notes produces, which
 * is exactly what the single-call path writes for the same input. It is also what keeps a malformed
 * `note_ids` (entries that are null/blank, so nothing was pooled) from minting note rows with no label.
 */
function agenticRowsForTurn(turn, labels, judgeModel, judgedAt, deps, { labelRowsOnly = false } = {}) {
  const out = [];
  const needed = turnNeededFromLabels(turn, labels);
  for (const row of turn.rows) {
    const base = deps.receiptColumns(row);
    out.push({
      ...base, judge_model: judgeModel, rubric_version: deps.rubricVersion, judged_at: judgedAt,
      note_id: '', relevance: null, usage: null, needed, needed_first: turn.neededFirst,
      owner_correction: null, rank: null, score: null, pool_source: null, judge_method: 'agentic',
    });
    if (labelRowsOnly) continue;
    const noteIds = Array.isArray(row.note_ids) ? row.note_ids.map(String) : [];
    const ranks = Array.isArray(row.ranks) ? row.ranks : [];
    const scores = Array.isArray(row.scores) ? row.scores : [];
    for (let index = 0; index < noteIds.length; index += 1) {
      const label = labels.get(turn.itemIdFor.get(noteIds[index]));
      out.push({
        ...base, judge_model: judgeModel, rubric_version: deps.rubricVersion, judged_at: judgedAt,
        note_id: noteIds[index],
        relevance: label ? label.relevance : null,
        usage: label ? label.usage : null,
        needed: null, needed_first: null, owner_correction: null,
        rank: Number.isFinite(Number(ranks[index])) ? Number(ranks[index]) : null,
        score: Number.isFinite(Number(scores[index])) ? Number(scores[index]) : null,
        pool_source: 'ledger', judge_method: 'agentic',
      });
    }
  }
  return out;
}

/**
 * The pooled ITEM count of a set of un-walked turns, computed WITHOUT a turn read or a note read:
 * `deps.poolTurnNotes` needs only each row's `note_ids`/`prompt_id`, so a budget- or cap-stopped walk can
 * still report how many notes it deferred. Returns 0 when the seam is absent.
 */
function pooledItemCount(turns, deps) {
  const pool = deps && typeof deps.poolTurnNotes === 'function' ? deps.poolTurnNotes : null;
  if (!pool) return 0;
  let n = 0;
  for (const turnRows of Array.isArray(turns) ? turns : []) {
    const rowsArr = Array.isArray(turnRows) ? turnRows.filter(Boolean) : [];
    if (!rowsArr.length) continue;
    const pid = typeof rowsArr[0].prompt_id === 'string' ? rowsArr[0].prompt_id : '';
    n += pool(rowsArr, pid).length;
  }
  return n;
}

/**
 * The run's agentic pass: read + pool each collected inject turn, pack the items into batches of `size`
 * oldest-first, label each batch through the agentic loop, and return the rows to write. A batch that
 * fails writes NOTHING (the next tick retries those receipts, never a single-call fallback);
 * `circuitBreaker` consecutive failures stop the run; the batch cap (`maxBatches`) and the run time
 * budget defer the rest. ONE `model_usage_ledger` row is written per batch, success or failure.
 *
 * @returns {Promise<{rows:object[], judgedCount:number, judgedToday:number}>}
 */
async function runAgenticPass({
  turns, deps, brain, ctmClient, askModel, judgeModel, judgedAt, skipped, goneRef = null,
  judgeBatch: judgeBatchSeam = judgeBatch, recordUsage = null, runAgentLoop = null, tmpdir = null,
  clock = null, batchSize = AGENTIC_BATCH_SIZE, maxBatches = AGENTIC_MAX_BATCHES_PER_RUN,
  circuitBreaker = 2, runStartedAt = 0, budgetMs = Infinity, dailyCap = Infinity, judgedToday = 0,
} = {}) {
  const clockFn = typeof clock === 'function' ? clock : Date.now;
  const rows = [];
  let judgedCount = 0;
  // Phase 1: read + pool each turn into items, oldest-first (the caller's order). A walk stopped by the
  // cap or the run budget leaves the UNREACHED turns uncollected; their pooled note counts are added to
  // `agentic_deferred` below (pure — `poolTurnNotes` reads only `note_ids`/`prompt_id`), so the counter
  // reports the real leftovers instead of silently dropping them.
  const turnList = Array.isArray(turns) ? turns : [];
  const built = [];
  const noteLess = [];
  let reached = turnList.length;
  for (let i = 0; i < turnList.length; i += 1) {
    if (judgedToday >= dailyCap) { skipped.cap += 1; reached = i; break; }
    if (clockFn() - runStartedAt >= budgetMs) { skipped.budget += 1; reached = i; break; }
    const turn = await buildAgenticTurn({ turnRows: turnList[i], brain, ctmClient, askModel, skipped, deps, goneRef, judgedAt });
    if (!turn) continue;
    if (turn.items.length) built.push(turn); else noteLess.push(turn);
  }
  if (reached < turnList.length) skipped.agentic_deferred += pooledItemCount(turnList.slice(reached), deps);
  // Phase 1b: a turn whose pooled note set is EMPTY needs no model labelling, but it must still get
  // its receipt label row (`note_id ''`) — exactly the row the single-call path writes for the same input.
  // Without it nothing was written, so `alreadyJudged` never saw the receipt while the note-free need call
  // above still ran on every tick, at full provider cost, forever. The row is free (the need answer is
  // already in hand), so it is written regardless of the batch cap, the run budget and the breaker.
  for (const turn of noteLess) {
    rows.push(...agenticRowsForTurn(turn, NO_LABELS, judgeModel, judgedAt, deps, { labelRowsOnly: true }));
    judgedCount += turn.rows.length;
    judgedToday += turn.rows.length;
  }
  // Phase 2: label the batches.
  const batches = packTurnBatches(built, batchSize);
  let consecutiveFailures = 0;
  let batchesRun = 0;
  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b];
    const batchItems = batch.map((entry) => entry.item);
    const deferredItems = () => batches.slice(b).reduce((sum, rest) => sum + rest.length, 0);
    if (consecutiveFailures >= circuitBreaker) { skipped.agentic_circuit += deferredItems(); break; }
    if (batchesRun >= maxBatches) { skipped.agentic_deferred += deferredItems(); break; }
    if (judgedToday >= dailyCap) { skipped.cap += 1; skipped.agentic_deferred += deferredItems(); break; }
    if (clockFn() - runStartedAt >= budgetMs) { skipped.budget += 1; skipped.agentic_deferred += deferredItems(); break; }
    batchesRun += 1;
    let res;
    try {
      res = await judgeBatchSeam({ items: batchItems, brain, runAgentLoop, tmpdir, clock: clockFn });
    } catch (error) {
      // REPORT: a seam throw is a failed batch — no rows for its receipts, counted and retried next tick.
      res = { ok: false, labels: new Map(), usage: { input: null, output: null }, turns: null, latencyMs: null, error: (error && error.message) || String(error) };
    }
    if (typeof recordUsage === 'function') {
      try {
        // ONE ledger row per batch, success or failure. `recordModelUsage` (brain/models.js) applies
        // `estimateModelUsageCost` to fill `cost_usd` from the model registry facts.
        await recordUsage({
          source: 'memda.memory-judge', feature: FEATURE, modelId: (res && res.model) || judgeModel,
          providerId: (res && res.providerId) || null, providerType: (res && res.providerType) || null,
          inputTokens: (res && res.usage && res.usage.input) ?? null,
          outputTokens: (res && res.usage && res.usage.output) ?? null,
          latencyMs: (res && res.latencyMs) ?? null,
          status: res && res.ok ? 'ok' : 'error',
          metadata: { items: batch.length, turns: (res && res.turns) ?? null, ok: Boolean(res && res.ok) },
        });
      } catch {
        // REPORT: a failed ledger write must never discard an already-labelled batch — the rows below are
        // still written and only this batch's cost row is lost.
        skipped.ledger_error = (skipped.ledger_error || 0) + 1;
      }
    }
    if (!res || !res.ok) {
      consecutiveFailures += 1;
      skipped.agentic_failed += batch.length;
      continue;
    }
    consecutiveFailures = 0;
    for (const turn of new Set(batch.map((entry) => entry.turn))) {
      rows.push(...agenticRowsForTurn(turn, res.labels, judgeModel, judgedAt, deps));
      judgedCount += turn.rows.length;
      judgedToday += turn.rows.length;
    }
  }
  return { rows, judgedCount, judgedToday };
}

// ── the local turn reader ─────────────────────────────────────────────────────────
// The ONE local read-only turn reader moved OUT of this module to the hub-clean leaf
// `memory/local-turn-reader.js`: requiring it back here (a plain `require('./local-turn-reader')`)
// re-created the `packages/ctm/lib/memory-injection-turn-codex.js → lib/session-history.js`
// reach edge this module's 71 house tests then carried, pushing three files over the
// `hubFilesOver25Pct` ceiling. `bin/memory-retrieval-freeze.js` requires that leaf directly, and the
// judge takes it as a CALLER-INJECTED value (`runMemoryJudge({ createLocalReader })`, wired by
// `memory/memory-jobs.js` and its own callers), so this module no longer names the reader at all.

module.exports = {
  TASK,
  FEATURE,
  // The judge's own three constants, re-declared here (with the two shared leaf values) — the drift
  // guard in `tests/memory-judge-turn.test.js` pins every one to `memory-judge.js`'s export.
  RUBRIC_VERSION,
  BOUNDS,
  USAGE_LABELS,
  AGENTIC_BATCH_SIZE,
  AGENTIC_MAX_TURNS,
  AGENTIC_BATCH_TIMEOUT_MS,
  AGENTIC_MAX_BATCHES_PER_RUN,
  WRAP_COL,
  RUBRIC_FILES,
  AGENTIC_NEEDED_LABELS,
  NETWORK_TOOL_RE,
  NOOP_JOURNAL_DISPATCHER,
  clip,
  wrapText,
  clipItem,
  renderWrappedItems,
  buildPrompt,
  fencedBlocks,
  parseLabels,
  NO_LABELS,
  planTools,
  withSuppressedRunSinks,
  resolvePinnedModel,
  judgeBatch,
  evenChunks,
  packTurnBatches,
  pooledItemCount,
  buildAgenticTurn,
  agenticRowsForTurn,
  runAgenticPass,
};
