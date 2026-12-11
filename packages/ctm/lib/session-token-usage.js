'use strict';

// Per-session token-usage summary.
//
// Produces the numbers shown next to the model-name chip in the top bar:
//   { total, ctx, ctxWindow, ctxPct, exact, totalLabel, breakdown }
//
// Sources, in order of fidelity:
//   - Claude Code: ~/.claude/projects/<hash>/<id>.jsonl — every assistant entry
//     carries message.usage (input/output/cache_read/cache_creation tokens). We
//     sum billed tokens for `total` (input + cache_write + output + reasoning,
//     excluding cache_read) and take the last turn for `ctx`; compact_boundary
//     postTokens reset `ctx` when Claude compacts without emitting usage. EXACT.
//   - Codex: ~/.codex/sessions/.../rollout-*.jsonl — periodic `token_count`
//     events whose `total_token_usage` is already cumulative and which also
//     carry `model_context_window`. We read the LAST such event. EXACT.
//   - OpenCode: message metadata imported from opencode.db carries provider
//     token/cost counters. EXACT unless CTM_OPENCODE_EXACT_TOKENS=0.
//   - Memda: exact per-call ledger bridge (computed outside this module).
//   - Everything else (Cursor/Gemini/Aider): estimate by tokenizing the parsed
//     message text. Marked `exact:false` so the UI can render a `~` prefix.
//
// Claude files can be tens of MB and we recompute on every turn-finish, so the
// Claude path scans INCREMENTALLY: JSONL is append-only, so we keep a running
// total + byte offset per file and only read the bytes appended since last time.
// Codex events are cumulative, so we only ever read the file tail.

const transcriptSource = require('./transcript-source');
const crypto = require('crypto');
const claudeUsageScan = require('./claude-usage-scan');
const { estimateCostFromBreakdown } = require('./model-pricing');
const { runSync } = require('./perf-tracker');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const envFlags = require('./env-flags');

const CODEX_NATIVE_BASELINE_TOKENS = 12000;
// Codex: a cumulative token_count event normally sits within the last few KB, so
// read a small tail first and grow only if it isn't found (huge final tool blob).
const CODEX_TAIL_BYTES = 64 * 1024;
const CODEX_TAIL_BYTES_MAX = 4 * 1024 * 1024;

// Claude: the append-scan reads [offset, size) in bounded chunks (CTM_CLAUDE_SCAN_CHUNK_BYTES, default
// 4 MB) and decodes only complete lines, so peak memory is O(chunk + longest line), never O(file).
const CLAUDE_SCAN_CHUNK_BYTES_DEFAULT = 4 * 1024 * 1024;
function _claudeScanChunkBytes() {
  const n = envFlags.intFlag('CTM_CLAUDE_SCAN_CHUNK_BYTES', CLAUDE_SCAN_CHUNK_BYTES_DEFAULT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : CLAUDE_SCAN_CHUNK_BYTES_DEFAULT;
}

// CTM heap OOM: the retained `_cache` is bounded by BYTES, not only by count. A 350 MB transcript
// leaves ~162k `acc.seen` entries; 500 of those entries is 0.4-0.5 GB. The ceiling below triggers
// compaction of an accumulator whose seen map grows past it (see claude-usage-scan.js#compactSeen).
function _claudeSeenMax() {
  const n = envFlags.intFlag('CTM_TOKEN_USAGE_SEEN_MAX', claudeUsageScan.SEEN_MAX_DEFAULT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : claudeUsageScan.SEEN_MAX_DEFAULT;
}

// Per-entry retained-byte estimate + the whole-cache budget. An entry costs a fixed overhead plus
// its seen keys; the running total is kept as entries are installed and evicted LRU-first.
const CACHE_BUDGET_BYTES_DEFAULT = 64 * 1024 * 1024;
const CACHE_BYTES_PER_SEEN_KEY = 200;
const CACHE_ENTRY_OVERHEAD_BYTES = 2048;
function _cacheBudgetBytes() {
  const n = envFlags.intFlag('CTM_TOKEN_USAGE_CACHE_BUDGET_BYTES', CACHE_BUDGET_BYTES_DEFAULT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : CACHE_BUDGET_BYTES_DEFAULT;
}
function _estimateCacheEntryBytes(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const acc = entry.acc;
  const seenCount = acc && acc.seen && typeof acc.seen === 'object' ? Object.keys(acc.seen).length : 0;
  return seenCount * CACHE_BYTES_PER_SEEN_KEY + CACHE_ENTRY_OVERHEAD_BYTES;
}

// Claude's usable context window is NOT a fixed property of the model id (Claude Code runs a
// per-session 200K vs 1M mode; per-model capacity is Memda's model_facts), so it is read from
// the session's own evidence, in this precedence:
//   (a) a THRESHOLD auto compact_boundary preTokens — authoritative up or down, but only when it
//       snaps to a standard tier at or above the same model's largest prompt. Idle
//       auto compactions (~54 min idle, logged identically) measure nothing; the scanner drops
//       them by timing. Manual /compact is ignored. Evidence is per model.
//   (b) max(ceil-tier(largest single-turn prompt for the current model), context1m ? 1M : 0,
//       factsWindow) — a prompt the API accepted is a hard lower bound; [1m] proves 1M mode;
//       factsWindow comes from the caller (server.js). Ties: prompt-evidence > model-selected-1m
//       > model-facts.
//   (c) all zero → window 0, ctxPct null, source 'unknown'.
// Evidence snaps to the nearest standard window with a tolerance, so an auto-compact that
// overshoots 1M (e.g. 1,008,316) reads as the 1M tier instead of rounding up to 2M.
const { CTX_WINDOW_TIERS: _CTX_WINDOW_TIERS } = require('./ctx-window-tiers');
const _CTX_WINDOW_TOLERANCE = 1.05;
function _snapToCtxTier(observed) {
  const obs = Math.max(0, Number(observed) || 0);
  if (obs <= _CTX_WINDOW_TIERS[0] * _CTX_WINDOW_TOLERANCE) return _CTX_WINDOW_TIERS[0];
  let bestTier = 0;
  let bestDiff = Infinity;
  for (const tier of _CTX_WINDOW_TIERS.slice(1)) {
    const diff = Math.abs(obs - tier) / tier;
    if (diff < bestDiff) {
      bestDiff = diff;
      bestTier = tier;
    }
  }
  return bestDiff <= (_CTX_WINDOW_TOLERANCE - 1) ? bestTier : Math.round(obs);
}
function _ceilCtxTier(observed) {
  const obs = Math.max(0, Number(observed) || 0);
  if (obs <= 0) return 0;
  for (const tier of _CTX_WINDOW_TIERS) {
    if (obs <= tier) return tier;
  }
  return Math.round(obs);
}
// Claude window precedence — see the comment block above. Pure; the caller supplies every input.
function _claudeCtxWindow({ factsWindow = 0, context1m = false, maxPrompt = 0, autoCompactAt = 0 } = {}) {
  const autoAt = Math.max(0, Number(autoCompactAt) || 0);
  const promptWindow = _ceilCtxTier(Math.max(0, Number(maxPrompt) || 0));
  // Only an on-tier compaction no smaller than the same model's prompt evidence counts.
  if (autoAt > 0) {
    const autoTier = _snapToCtxTier(autoAt);
    if (_CTX_WINDOW_TIERS.includes(autoTier) && autoTier >= promptWindow) {
      return { window: autoTier, source: 'compact-boundary' };
    }
  }

  const oneMWindow = context1m ? 1000000 : 0;
  const factsWin = Math.max(0, Number(factsWindow) || 0);

  // Tie-break order: prompt-evidence > model-selected-1m > model-facts (first listed wins ties).
  let best = { window: promptWindow, source: 'prompt-evidence' };
  if (oneMWindow > best.window) best = { window: oneMWindow, source: 'model-selected-1m' };
  if (factsWin > best.window) best = { window: factsWin, source: 'model-facts' };

  if (best.window > 0) return best;
  return { window: 0, source: 'unknown' };
}

// Compact human label: 980 -> "980", 1234 -> "1.2k", 1_200_000 -> "1.2M".
function formatTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return (k < 10 ? k.toFixed(1) : Math.round(k)) + 'k';
  }
  const m = v / 1_000_000;
  return (m < 10 ? m.toFixed(1) : Math.round(m)) + 'M';
}

function _isClaude(provider) { return String(provider || '').toLowerCase() === 'claude'; }
function _isCodex(provider) { return String(provider || '').toLowerCase() === 'codex'; }

function _ctxPct(ctx, window, suppressPct) {
  const w = Math.max(0, Number(window) || 0);
  if (suppressPct || w <= 0) return null;
  const rawCtx = Math.max(0, Number(ctx) || 0);
  return Math.round((Math.min(rawCtx, w) / w) * 100);
}

function _pctLeftFromUsed(ctxPct) {
  return ctxPct != null && Number.isFinite(Number(ctxPct))
    ? Math.max(0, Math.min(100, 100 - Math.round(Number(ctxPct))))
    : null;
}

function _codexPctLeftNative(ctx, window) {
  const w = Math.max(0, Number(window) || 0);
  if (w <= CODEX_NATIVE_BASELINE_TOKENS) return null;
  const rawCtx = Math.max(0, Number(ctx) || 0);
  const usable = w - CODEX_NATIVE_BASELINE_TOKENS;
  const used = Math.max(0, rawCtx - CODEX_NATIVE_BASELINE_TOKENS);
  return Math.max(0, Math.min(100, Math.round(((usable - used) / usable) * 100)));
}

// Codex's footer percent used (100 - pct left); null when the window is not above the baseline.
function _codexCtxPctNative(ctx, window) { const left = _codexPctLeftNative(ctx, window); return left == null ? null : 100 - left; }
// The model the bound thread declares in the Codex state DB (tail without a turn_context).
function _codexBoundThreadModel(threadId, homeDir) {
  try { return require('./coding-agent-models').getCodexThreadModelTruth(threadId, homeDir || homeDirectory())?.model_id || null; }
  catch { /* expected: state DB absent/unreadable means no fallback model */ return null; }
}

// Match a brace-balanced JSON object beginning at the `{` that follows `key` at
// or after `from`. Returns the parsed object or null. Used for Codex events,
// whose token objects are small.
function _matchObjectAfter(text, key, from = 0) {
  const at = text.indexOf(key, from);
  if (at === -1) return null;
  let i = text.indexOf('{', at);
  if (i === -1) return null;
  const start = i;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

const _CODEX_TOKEN_COUNT_PAYLOAD_RE = /"payload"\s*:\s*\{\s*"type"\s*:\s*"token_count"/;

function _codexSummaryFromTokenCountLines(text) {
  if (!text) return null;
  let end = text.length;
  while (end > 0) {
    const start = text.lastIndexOf('\n', end - 1);
    const line = text.slice(start + 1, end).trim();
    if (line && _CODEX_TOKEN_COUNT_PAYLOAD_RE.test(line)) {
      const summary = _codexSummaryFromTokenCountLine(line);
      if (summary) return summary;
    }
    if (start === -1) break;
    end = start;
  }
  return null;
}

function _codexDisjointOutputBuckets(usage) {
  const rawOutput = Math.max(0, Number(usage?.output_tokens) || 0);
  // Codex reports reasoning_output_tokens as a subset of output_tokens. Keep the
  // shared pricing buckets disjoint while preserving their sum as raw output.
  const reasoning = Math.min(rawOutput, Math.max(0, Number(usage?.reasoning_output_tokens) || 0));
  return { output: rawOutput - reasoning, reasoning };
}

function _codexSummaryFromTokenCountLine(line) {
  if (!line) return null;
  try {
    const obj = JSON.parse(line);
    const payload = obj && obj.payload;
    const info = payload && payload.info;
    if (!payload || payload.type !== 'token_count' || !info) return null;
    if (!info.total_token_usage || typeof info.total_token_usage !== 'object') return null;
    const last = info.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null;
    const lastTotal = last ? Number(last.total_tokens) : 0;
    const lastOutput = _codexDisjointOutputBuckets(last);
    const lastComponents = last
      ? (Number(last.input_tokens) || 0) + lastOutput.output + lastOutput.reasoning
      : 0;
    return {
      lastUsageAt: typeof obj.timestamp === 'string' ? obj.timestamp : null,
      total: info.total_token_usage,
      last,
      window: Number(info.model_context_window) || 0,
      postCompact: !!(lastTotal > 0 && lastComponents === 0),
    };
  } catch {
    return null;
  }
}

function _codexCurrentContextTokens(summary) {
  const last = summary && summary.last;
  if (last && typeof last === 'object') {
    // Codex emits a post-compaction token_count where input/output are zero but
    // total_tokens is the new compacted context size. Treat 0 as valid; do not
    // fall through to cumulative total_token_usage or the badge pins at 100%.
    const lastTotal = Number(last.total_tokens);
    if (Number.isFinite(lastTotal) && lastTotal > 0) return lastTotal;
    const lastInput = Number(last.input_tokens);
    if (Number.isFinite(lastInput) && lastInput > 0) return lastInput;
    const output = _codexDisjointOutputBuckets(last);
    const componentTotal = (Number(last.input_tokens) || 0) + output.output + output.reasoning;
    return Math.max(0, componentTotal);
  }
  const total = summary && summary.total;
  return Number(total && total.input_tokens) || 0;
}

// Read the last `readLen` bytes of a file as utf8.
function _readFileTail(jsonlPath, fileSize, readLen) {
  const len = Math.min(readLen, fileSize);
  return transcriptSource.readTranscriptRangeSync(jsonlPath, Math.max(0, fileSize - len), fileSize).toString('utf8');
}

function _readFileRange(jsonlPath, start, len) {
  const from = Math.max(0, start);
  return transcriptSource.readTranscriptRangeSync(jsonlPath, from, from + len).toString('utf8');
}

// Read a small tail first; grow (×8) only when the window didn't contain a
// token_count event. lastIndexOf+forward-scan means a window that includes the
// key includes its (EOF-ward) object, so a partial leading line never corrupts.
function _codexSummaryGrowing(jsonlPath, fileSize) {
  let readLen = CODEX_TAIL_BYTES;
  for (;;) {
    let text;
    try { text = _readFileTail(jsonlPath, fileSize, readLen); } catch { return null; }
    const c = _codexSummaryFromTail(text);
    if (c) return c;
    if (readLen >= fileSize) return null;
    if (readLen >= CODEX_TAIL_BYTES_MAX) {
      return {
        partial: true,
        diagnostics: {
          tailMiss: true,
          tailBytes: Math.min(readLen, fileSize),
          fileSize,
          fullScanAvailable: true,
        },
      };
    }
    readLen = Math.min(readLen * 8, CODEX_TAIL_BYTES_MAX, fileSize);
  }
}

function _codexSummaryFullScan(jsonlPath, fileSize) {
  let last = null;
  const chunkSize = Math.max(CODEX_TAIL_BYTES, Number(process.env.CTM_CODEX_FULL_SCAN_CHUNK_BYTES) || 1024 * 1024);
  let carry = '';
  for (let offset = 0; offset < fileSize; offset += chunkSize) {
    let text;
    try { text = _readFileRange(jsonlPath, offset, Math.min(chunkSize, fileSize - offset)); } catch { return null; }
    const combined = carry + text;
    const parts = combined.split('\n');
    carry = parts.pop() || '';
    for (const line of parts) {
      if (_CODEX_TOKEN_COUNT_PAYLOAD_RE.test(line)) {
        const summary = _codexSummaryFromTokenCountLine(line);
        if (summary) last = summary;
      }
    }
  }
  if (carry && _CODEX_TOKEN_COUNT_PAYLOAD_RE.test(carry)) {
    const summary = _codexSummaryFromTokenCountLine(carry);
    if (summary) last = summary;
  }
  return last;
}

// --- Codex: read the last cumulative token_count event -------------------------
// The model the rollout itself last declared (turn_context), found in the tail already read; never the tab's model.
function _codexTurnContextModel(text) {
  for (let at = text.lastIndexOf('"turn_context"'); at !== -1; at = text.lastIndexOf('"turn_context"', at - 1)) {
    const start = text.lastIndexOf('\n', at) + 1;
    const end = text.indexOf('\n', at);
    try {
      const rec = JSON.parse(text.slice(start, end === -1 ? text.length : end));
      const model = rec && rec.type === 'turn_context' && rec.payload && (rec.payload.model || rec.payload.model_id);
      if (model) return String(model);
    } catch { /* expected: a partial leading line or a text mention of "turn_context" is not a record */ }
    if (at === 0) break;
  }
  return null;
}
function _codexSummaryFromTail(text) {
  const found = _codexSummaryFromTailRecords(text);
  return found ? { ...found, turnContextModel: _codexTurnContextModel(text) } : found;
}
function _codexSummaryFromTailRecords(text) {
  const structured = _codexSummaryFromTokenCountLines(text);
  if (structured) return structured;

  // Find the last token_count event; its total_token_usage is cumulative.
  const lastIdx = text.lastIndexOf('"total_token_usage"');
  if (lastIdx === -1) return null;
  const total = _matchObjectAfter(text, '"total_token_usage"', lastIdx);
  if (!total) return null;
  const last = _matchObjectAfter(text, '"last_token_usage"', lastIdx);
  const winM = text.slice(lastIdx).match(/"model_context_window":\s*(\d+)/);
  const window = winM ? parseInt(winM[1], 10) || 0 : 0;
  const lastTotal = last ? Number(last.total_tokens) : 0;
  const lastOutput = _codexDisjointOutputBuckets(last);
  const lastComponents = last
    ? (Number(last.input_tokens) || 0) + lastOutput.output + lastOutput.reasoning
    : 0;
  return { total, last, window, postCompact: !!(lastTotal > 0 && lastComponents === 0) };
}

// --- Estimate tier -------------------------------------------------------------
let _encoder = null;
let _encoderTried = false;
function _estimateTokens(str) {
  const text = String(str || '');
  if (!text) return 0;
  if (!_encoderTried) {
    _encoderTried = true;
    try { _encoder = require('gpt-tokenizer'); }
    catch { _encoder = null; }
  }
  if (_encoder && typeof _encoder.encode === 'function') {
    try { return _encoder.encode(text).length; } catch { /* fall through */ }
  }
  // Heuristic fallback (~4 chars/token) when the tokenizer dep isn't present.
  return Math.ceil(text.length / 4);
}

function estimateFromMessages(messages, model, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  let input = 0;
  let output = 0;
  for (let k = 0; k < list.length; k++) {
    const m = list[k];
    // Structured-capture rows (tool calls/results, reasoning, patches) carry
    // capped derived text; counting them would shift the estimate tier for
    // sessions imported after the capture upgrade. Estimate from the same
    // user/assistant prose the pre-capture importer produced.
    if (m && m.role === 'system' && m.metadata && m.metadata.kind) continue;
    const count = _estimateTokens(m && (m.text || m.content));
    const role = String(m && m.role || '').toLowerCase();
    if (role === 'assistant') output += count;
    else input += count;
  }
  const total = input + output;
  const ctxWindow = Math.max(0, Number(opts.factsWindow) || 0);
  return _finalize({ total, ctx: total, ctxWindow, exact: false,
    breakdown: { input, output, cacheRead: 0, cacheCreate: 0, reasoning: 0, estimated: total },
    model,
    provider: opts.provider || opts.adapter || '',
    source: 'message-estimate',
    fidelity: 'estimate',
    suppressPct: true,
    windowSource: ctxWindow > 0 ? 'model-facts' : 'unknown',
  });
}

// --- Exact message-metadata tier ----------------------------------------------
function _nonNegativeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function _usageBucket(usage, keys) {
  if (!usage || typeof usage !== 'object') return 0;
  for (const key of keys) {
    const n = _nonNegativeNumber(usage[key]);
    if (n > 0) return n;
  }
  return 0;
}

function _metadataProvider(message, md) {
  const raw = md && (md.provider || md.providerId || md.provider_id)
    || message && (message.provider || message.adapter || message.source)
    || '';
  const provider = String(raw || '').toLowerCase();
  if (/gemini|google/.test(provider)) return 'gemini';
  if (provider === 'opencode') return 'opencode';
  return provider;
}

function _usageFromMessageMetadata(message) {
  const md = message && typeof message === 'object' ? message.metadata : null;
  if (!md || typeof md !== 'object' || Array.isArray(md)) return null;
  const provider = _metadataProvider(message, md);
  if (process.env.CTM_OPENCODE_EXACT_TOKENS === '0') return null;
  const usage = md.usage || md.usageMetadata || md.usage_metadata || md.tokenUsage || md.tokens;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const hasKnownUsageShape = ['input_tokens', 'inputTokens', 'promptTokenCount', 'prompt_token_count', 'total_tokens', 'totalTokens', 'totalTokenCount', 'total_token_count']
    .some((key) => usage[key] != null);
  const exactProvider = provider === 'opencode' || provider === 'gemini' || provider === 'google' || provider === 'gemini-cli';
  if (!exactProvider && !hasKnownUsageShape) return null;
  // OpenCode's local store carries output and reasoning as independent counters;
  // observed rows can have reasoning > output, so Codex's subset normalization
  // must not be applied here. Gemini thoughts are likewise disjoint.
  const out = {
    input: _usageBucket(usage, ['input_tokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens', 'promptTokenCount', 'prompt_token_count', 'prompt']),
    output: _usageBucket(usage, ['output_tokens', 'outputTokens', 'output', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'candidates_token_count', 'candidates']),
    cacheRead: _usageBucket(usage, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cachedTokens', 'cachedContentTokenCount', 'cached_content_token_count', 'cached']),
    cacheCreate: _usageBucket(usage, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_write_tokens', 'cacheWriteTokens', 'cacheWrite', 'cache_write']),
    reasoning: _usageBucket(usage, ['reasoning_output_tokens', 'reasoningOutputTokens', 'reasoning_tokens', 'reasoningTokens', 'thoughtsTokenCount', 'thoughts_token_count', 'thoughts']),
  };
  const totalOnly = _usageBucket(usage, ['total_tokens', 'totalTokens', 'totalTokenCount', 'total_token_count', 'total']);
  if (!(out.input || out.output || out.cacheRead || out.cacheCreate || out.reasoning) && totalOnly) {
    out.input = totalOnly;
  }
  if (!(out.input || out.output || out.cacheRead || out.cacheCreate || out.reasoning)) return null;
  const rawCost = md.costUsd ?? md.cost_usd ?? md.cost;
  const cost = rawCost == null ? null : Number(rawCost);
  if (Number.isFinite(cost) && cost >= 0) out.costUsd = cost;
  out.provider = provider || 'message-metadata';
  out.source = provider === 'opencode'
    ? 'opencode-local-store'
    : (provider === 'gemini' || provider === 'google' || provider === 'gemini-cli')
      ? 'gemini-message-metadata'
      : 'message-metadata';
  return out;
}

function exactUsageFromMessages(messages, model, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return null;
  let input = 0, output = 0, cacheRead = 0, cacheCreate = 0, reasoning = 0;
  let ctx = 0;
  let costUsd = 0;
  let hasCost = false;
  let count = 0;
  let provider = opts.provider || opts.adapter || '';
  let source = 'message-metadata';
  for (const message of list) {
    const usage = _usageFromMessageMetadata(message);
    if (!usage) continue;
    count += 1;
    if (usage.provider) provider = usage.provider;
    if (usage.source) source = usage.source;
    input += usage.input;
    output += usage.output;
    cacheRead += usage.cacheRead;
    cacheCreate += usage.cacheCreate;
    reasoning += usage.reasoning;
    ctx = usage.input + usage.cacheRead;
    if (Number.isFinite(Number(usage.costUsd)) && Number(usage.costUsd) >= 0) {
      costUsd += Number(usage.costUsd);
      hasCost = true;
    }
  }
  if (!count) return null;
  const total = input + cacheCreate + output + reasoning;
  const breakdown = { input, output, cacheRead, cacheCreate, reasoning };
  const cost = hasCost ? costUsd : null;
  if (cost != null) breakdown.costUsd = cost;
  const ctxWindow = Math.max(0, Number(opts.factsWindow) || 0);
  return _finalize({
    total,
    ctx,
    ctxWindow,
    exact: true,
    breakdown,
    cost,
    costSource: cost != null ? 'provider_reported' : null,
    model,
    provider,
    source,
    pricingRows: opts.pricingRows,
    fidelity: 'native',
    windowSource: ctxWindow > 0 ? 'model-facts' : 'unknown',
  });
}

// --- Shaping -------------------------------------------------------------------
function _finalize({
  total,
  ctx,
  ctxWindow,
  exact,
  breakdown,
  cost,
  costSource,
  model,
  provider,
  source,
  diagnostics,
  pricingRows,
  pctLeftNative,
  fidelity,
  windowSource,
  suppressPct,
  compactBoundary,
  autoCompact,
  servedModel,
  ctxPct: nativeCtxPct,
}) {
  const window = ctxWindow > 0 ? ctxWindow : 0;
  const rawCtx = Math.max(0, Number(ctx) || 0);
  const resolvedFidelity = fidelity || (exact ? 'native' : 'estimate');
  const pctSuppressed = suppressPct || window <= 0 || resolvedFidelity === 'estimate';
  const ctxPct = Number.isFinite(nativeCtxPct) && !pctSuppressed
    ? nativeCtxPct
    : _ctxPct(rawCtx, window, pctSuppressed || nativeCtxPct === null);
  const diag = diagnostics && typeof diagnostics === 'object' ? { ...diagnostics } : {};
  if (window > 0 && rawCtx > window) diag.overflowTokens = Math.round(rawCtx - window);
  const breakdownOut = breakdown && typeof breakdown === 'object' ? { ...breakdown } : null;
  let resolvedCost = cost === undefined || cost == null ? null : Number(cost);
  let resolvedCostSource = costSource || null;
  let resolvedCostFormula = null;
  if (!(Number.isFinite(resolvedCost) && resolvedCost >= 0)) {
    resolvedCost = null;
    if (exact && breakdownOut) {
      const estimated = estimateCostFromBreakdown(breakdownOut, { model, provider, pricingRows });
      if (estimated) {
        resolvedCost = estimated.costUsd;
        resolvedCostSource = estimated.costSource;
        resolvedCostFormula = estimated.costFormula;
        breakdownOut.costFormula = estimated.costFormula;
      }
    }
  }
  if (Number.isFinite(resolvedCost) && resolvedCost >= 0 && breakdownOut) {
    breakdownOut.costUsd = resolvedCost;
    if (resolvedCostSource) breakdownOut.costSource = resolvedCostSource;
  }
  const cumulativeTotal = Math.max(0, Math.round(Number(total) || 0));
  const contextTokens = Math.round(rawCtx);
  const cumulativeLabel = formatTokens(cumulativeTotal);
  const contextLabel = formatTokens(contextTokens);
  const label = process.env.CTM_CHIP_HEADLINE === 'total' ? cumulativeLabel : contextLabel;
  const nativeLeft = pctLeftNative != null && Number.isFinite(Number(pctLeftNative))
    ? Math.max(0, Math.min(100, Math.round(Number(pctLeftNative))))
    : _pctLeftFromUsed(ctxPct);
  return {
    total: cumulativeTotal,
    cumulativeTotal,
    cumulativeLabel,
    label,
    ctx: contextTokens,
    ctxWindow: window,
    ctxPct,
    pctLeftNative: nativeLeft,
    exact: !!exact,
    totalLabel: cumulativeLabel,
    contextLabel,
    headline: process.env.CTM_CHIP_HEADLINE === 'total' ? 'total' : 'context',
    fidelity: resolvedFidelity,
    // Every _finalize caller now passes an explicit source; 'model-static' was the retired
    // static-map label and is dead now that the map itself is gone.
    windowSource: windowSource || 'unknown',
    suppressPct: !!(suppressPct || resolvedFidelity === 'estimate'),
    compactBoundary: compactBoundary || null,
    autoCompact: Math.max(0, Math.round(Number(autoCompact) || 0)),
    breakdown: breakdownOut,
    cost: resolvedCost,
    costUsd: resolvedCost,
    costSource: resolvedCostSource,
    costFormula: resolvedCostFormula,
    source: source || null,
    servedModel: servedModel || null,
    diagnostics: Object.keys(diag).length ? diag : null,
  };
}

function hasTokenBreakdown(summary) {
  const b = summary && summary.breakdown;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  return ['input', 'output', 'cacheRead', 'cacheCreate', 'reasoning', 'estimated']
    .some((key) => Number(b[key]) > 0);
}

function shouldEnrichFileBackedTokenSummary(summary, fileBacked) {
  return !!(fileBacked && summary && summary.exact !== false && !hasTokenBreakdown(summary));
}

// --- Per-file cache (incremental for Claude, tail for Codex) -------------------
// keyed by jsonlPath -> { size, mtimeMs, offset, acc, summary }
// Bounded LRU: a long-lived primary sees many transcripts (incl. rotated/compacted
// ones whose paths never recur), so an unbounded Map would leak. Map preserves
// insertion order; we evict the oldest key and refresh recency on hit.
const _cache = new Map();
const _CACHE_MAX = 500;
let _cacheBytes = 0; // running total of _estimateCacheEntryBytes over every retained entry

// Refund what each key was CHARGED at set time: the append path mutates `cached.acc` in place, so a
// re-estimate of `previous` already includes the growth and would cancel it (budget never binds).
const _cacheEntryBytes = new Map();
function _cacheSet(key, val) {
  if (_cache.has(key)) { _cacheBytes -= _cacheEntryBytes.get(key) || 0; _cache.delete(key); }
  _cache.set(key, val);
  _cacheEntryBytes.set(key, _estimateCacheEntryBytes(val));
  _cacheBytes += _cacheEntryBytes.get(key);
  // Evict least-recently-used entries (Map insertion order; a re-set key moved to the end above)
  // until BOTH the count cap and the byte budget hold. The entry just set is never evicted: the
  // loop stops at the single remaining entry, so a lone oversized transcript keeps its entry.
  while ((_cache.size > _CACHE_MAX || _cacheBytes > _cacheBudgetBytes()) && _cache.size > 1) {
    const oldest = _cache.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    _cacheBytes -= _cacheEntryBytes.get(oldest) || 0;
    _cacheEntryBytes.delete(oldest); _cache.delete(oldest);
  }
  if (_cacheBytes < 0) _cacheBytes = 0;
}

function _statSafe(p) {
  const view = transcriptSource.statTranscriptSync(p);
  return view.exists ? view : null;
}

function _digestFileSpan(jsonlPath, start, length) {
  if (length <= 0) return '';
  return crypto.createHash('sha256').update(transcriptSource.readTranscriptSpanSync(jsonlPath, start, start + length)).digest('hex');
}

// A bounded retained-byte witness supplements stat metadata. It catches same-path
// rewrites even when a filesystem preserves the apparent size and mtime. It is
// evidence, not a proof against an adversarial rewrite with identical witnesses.
function _claudeCacheEvidence(jsonlPath, size, checkpoint, stat, prior = null) {
  return claudeUsageScan.cacheEvidence({ size, checkpoint, stat, prior,
    digestSpan: (start, length) => _digestFileSpan(jsonlPath, start, length) });
}

// `statHint` ({size, mtimeMs}) lets a caller that already freshly stat'd the file
// (e.g. _sessionPayload via _activeSessionFileInfo) skip a redundant statSync.
function _computeFromFile(provider, jsonlPath, model, statHint, opts = {}) {
  const st = (statHint && Number.isFinite(statHint.size) && Number.isFinite(statHint.mtimeMs))
    ? statHint
    : _statSafe(jsonlPath);
  if (!st || (typeof st.isFile === 'function' && !st.isFile())) return null;
  const sizeKey = st.size;
  const mtimeKey = st.mtimeMs;
  const cached = _cache.get(jsonlPath);
  const cachedTailMiss = !!(cached && cached.summary && cached.summary.diagnostics && cached.summary.diagnostics.tailMiss);
  const cachedClaudeEvidence = _isClaude(provider)
    ? _claudeCacheEvidence(jsonlPath, st.size, cached && cached.offset || 0, st, cached && cached.evidence)
    : null;
  if (cached && cached.size === sizeKey && cached.mtimeMs === mtimeKey && cached.summary
    && (!_isClaude(provider) || claudeUsageScan.sameIncarnation(cached, cachedClaudeEvidence))
    && !(opts.codexFullScan === true && cachedTailMiss)) {
    _cacheSet(jsonlPath, cached); // refresh LRU recency
    return cached.summary;
  }

  if (_isCodex(provider)) {
    let c = _codexSummaryGrowing(jsonlPath, st.size);
    if (!c) return null;
    if (c.partial && opts.codexFullScan === true) {
      const scanned = _codexSummaryFullScan(jsonlPath, st.size);
      if (scanned) c = { ...scanned, diagnostics: { ...(scanned.diagnostics || {}), fullScan: true } };
    }
    if (c.partial) {
      const factsWindow = Math.max(0, Number(opts.factsWindow) || 0);
      const summary = _finalize({
        total: 0,
        ctx: 0,
        ctxWindow: factsWindow,
        exact: true,
        breakdown: null,
        model,
        provider,
        source: 'codex-token-count-tail-miss',
        fidelity: 'native',
        windowSource: factsWindow ? 'model-facts' : 'unknown',
        diagnostics: c.diagnostics || { tailMiss: true },
        pricingRows: opts.pricingRows,
      });
      _cacheSet(jsonlPath, { size: sizeKey, mtimeMs: mtimeKey, summary });
      return summary;
    }
    const tt = c.total || {};
    // "total" = genuinely-new tokens this session (exclude cached re-reads, which
    // are re-counted every turn and would balloon into the billions). Codex's
    // input_tokens INCLUDES cached_input_tokens, so subtract them out.
    const cachedIn = Number(tt.cached_input_tokens) || 0;
    const inputTokens = Number(tt.input_tokens) || 0;
    const output = _codexDisjointOutputBuckets(tt);
    const cachedConvention = cachedIn > inputTokens ? 'cached_exceeds_input_not_nested' : '';
    const nonCachedIn = cachedConvention ? inputTokens : Math.max(0, inputTokens - cachedIn);
    const total = nonCachedIn + output.output + output.reasoning;
    const ctx = _codexCurrentContextTokens(c);
    const diagnostics = {
      ...((c && c.diagnostics) || {}),
      ...(c.postCompact ? { compacted: true } : {}),
      ...(cachedConvention ? { cachedConvention } : {}),
    };
    const codexFactsWindow = Math.max(0, Number(opts.factsWindow) || 0);
    const codexWindow = c.window || codexFactsWindow;
    const boundModel = !c.turnContextModel && opts.codexThreadId ? _codexBoundThreadModel(opts.codexThreadId, opts.homeDir) : null;
    diagnostics.servedModelSource = c.turnContextModel ? 'turn-context' : (boundModel ? 'bound-thread' : null);
    const summary = _finalize({
      total, ctx, ctxWindow: codexWindow, exact: true,
      breakdown: {
        input: inputTokens,
        output: output.output,
        cacheRead: Number(tt.cached_input_tokens) || 0,
        cacheCreate: Number(tt.cache_write_input_tokens) || 0,
        reasoning: output.reasoning,
        ...(c.lastUsageAt ? { lastUsageAt: c.lastUsageAt } : {}),
      },
      model,
      provider,
      source: c.postCompact ? 'codex-post-compact-token-count' : 'codex-token-count',
      servedModel: c.turnContextModel || boundModel || null,
      ctxPct: _codexCtxPctNative(ctx, codexWindow),
      pctLeftNative: _codexPctLeftNative(ctx, codexWindow),
      fidelity: 'native',
      windowSource: c.window ? 'in-band' : (codexFactsWindow ? 'model-facts' : 'unknown'),
      compactBoundary: c.postCompact ? {
        trigger: 'provider', preTokens: 0, postTokens: ctx,
        source: 'codex-token-count', id: null,
        at: Number.isFinite(Date.parse(c.lastUsageAt)) ? Date.parse(c.lastUsageAt) : null,
      } : null,
      diagnostics,
      pricingRows: opts.pricingRows,
    });
    _cacheSet(jsonlPath, { size: sizeKey, mtimeMs: mtimeKey, summary });
    return summary;
  }

  // Claude (and any other provider whose transcript matches the Claude usage
  // shape): incremental append-scan.
  let acc;
  let offset;
  let reusedCachedAccumulator = false;
  const cacheEvidence = _claudeCacheEvidence(jsonlPath, st.size, cached && cached.offset || 0, st, cached && cached.evidence);
  if (cached && cached.acc && st.size >= cached.offset
    && claudeUsageScan.sameIncarnation(cached, cacheEvidence)) {
    acc = cached.acc;
    offset = cached.offset;
    if (!acc.seen || typeof acc.seen !== 'object') acc.seen = {};
    reusedCachedAccumulator = true;
  } else {
    acc = claudeUsageScan.newAccumulator();
    offset = 0;
  }
  if (st.size > offset) {
    // Named span so this read loop shows up attributed in perf-lag evidence. Callers on main bound
    // the span with CTM_TOKEN_SCAN_MAIN_MAX (_claudeAppendExceedsMainBound); a whole 250-400 MB
    // transcript decoded as ONE string overflowed both the read-pool worker and main heaps, so each
    // chunk is sliced at its last 0x0A (no multibyte character is ever split). The chunk size is
    // clamped to transcript-source's per-call read ceiling.
    const scanFailed = runSync('token-usage:main-scan', () => {
      try {
        const chunkSize = Math.min(_claudeScanChunkBytes(), transcriptSource.MAX_RANGE_BYTES || CLAUDE_SCAN_CHUNK_BYTES_DEFAULT);
        let scanOffset = offset;
        let carry = null; // bytes after the last newline seen so far: a partial (not yet complete) line
        // The cached EOF record can only be the span's first record: skip its digest once.
        let skipDigestPending = reusedCachedAccumulator ? cached.eofDigest : null;
        while (scanOffset < st.size) {
          const readEnd = Math.min(scanOffset + chunkSize, st.size);
          const chunk = transcriptSource.readTranscriptRangeSync(jsonlPath, scanOffset, readEnd);
          scanOffset += chunk.length;
          if (chunk.length === 0) break; // shrank past the stat: nothing left to read
          const combined = carry && carry.length ? Buffer.concat([carry, chunk]) : chunk;
          const newlineAt = combined.lastIndexOf(0x0A);
          if (newlineAt < 0) { carry = Buffer.from(combined); continue; } // no complete line yet
          const completeBytes = newlineAt + 1;
          claudeUsageScan.scanChunk(combined.subarray(0, completeBytes).toString('utf8'), acc, skipDigestPending);
          skipDigestPending = null;
          carry = Buffer.from(combined.subarray(completeBytes));
        }

        // A legacy transcript can end in one valid JSON record without a final newline.
        // Count it for compatibility, but leave the byte checkpoint at the last newline so
        // an append that completes a partial record is always replayed safely. A digest of
        // its parsed record suppresses one replay when a later newline terminates it.
        const tailText = carry && carry.length ? carry.toString('utf8') : '';
        let eofDigest = null;
        if (tailText && !tailText.includes('\uFFFD')) {
          try {
            const eof = JSON.parse(tailText);
            const digest = claudeUsageScan.recordDigest(eof);
            if (!(reusedCachedAccumulator && cached.eofDigest === digest)) claudeUsageScan.scanChunk(tailText, acc);
            eofDigest = digest;
          } catch { acc.eofDigest = null; }
        }
        acc.eofDigest = eofDigest;
        offset = scanOffset - (carry ? carry.length : 0);
        return false;
      } catch { return true; }
    });
    if (scanFailed) return null;
  }
  // Bound the retained de-dup map before the accumulator is cached (CTM heap OOM). Compaction keeps
  // every scalar (totals/offset/evidence) intact and only trims `seen`, so the next append still
  // reads just the new bytes and the totals match a cold full scan for a normal transcript.
  claudeUsageScan.compactSeen(acc, { seenMax: _claudeSeenMax() });
  // "total" = genuinely-new tokens (non-cached input + new cache-creation +
  // output). cache_READ is the context re-read every turn; including it balloons
  // the count into the billions, so it lives in the breakdown/tooltip only.
  const total = acc.input + acc.cacheCreate + acc.output;
  if (acc.input + acc.output + acc.cacheRead + acc.cacheCreate === 0) {
    // No usage found (e.g. not actually a Claude transcript). Let caller fall
    // back to estimation rather than showing 0.
    _cacheSet(jsonlPath, { size: sizeKey, mtimeMs: mtimeKey, acc, offset, eofDigest: acc.eofDigest || null, evidence: _claudeCacheEvidence(jsonlPath, st.size, offset, st), summary: null });
    return null;
  }
  // The current model's evidence, never the session-wide maxima.
  const windowEvidence = claudeUsageScan.currentWindowEvidence(acc);
  const r = _claudeCtxWindow({
    factsWindow: opts.factsWindow,
    context1m: opts.context1m,
    maxPrompt: windowEvidence.maxPrompt,
    autoCompactAt: windowEvidence.autoCompactAt,
  });
  const summary = _finalize({
    total,
    ctx: Number.isFinite(Number(acc.lastTurn)) ? Number(acc.lastTurn) : total,
    ctxWindow: r.window,
    exact: true,
    breakdown: {
      input: acc.input, output: acc.output,
      cacheRead: acc.cacheRead, cacheCreate: acc.cacheCreate,
      ...(acc.lastUsageAt ? { lastUsageAt: acc.lastUsageAt } : {}),
    },
    model,
    provider,
    pricingRows: opts.pricingRows,
    source: 'claude-jsonl-usage',
    fidelity: 'native',
    windowSource: r.source,
    compactBoundary: acc.compactBoundary || null,
    autoCompact: acc.autoCompactAt || 0,
  });
  _cacheSet(jsonlPath, { size: sizeKey, mtimeMs: mtimeKey, acc, offset, eofDigest: acc.eofDigest || null, evidence: _claudeCacheEvidence(jsonlPath, st.size, offset, st), summary });
  return summary;
}

/**
 * Compute the token-usage summary for a session.
 * @param {object} o
 * @param {string} o.provider  agent type: 'claude' | 'codex' | 'cursor' | ...
 * @param {string} [o.jsonlPath]  transcript path (Claude/Codex authoritative)
 * @param {string} [o.model]  model id, for diagnostics/pricing (never a window lookup — see factsWindow)
 * @param {Array}  [o.messages]  parsed messages, for the estimate tier
 * @param {number} [o.factsWindow]  the session's resolved model-facts/registry context window
 *   (0 = none); the caller (server.js) resolves this — this file has no registry/network access
 * @param {boolean} [o.context1m]  true when the session's Claude model selection carries a [1m] tag
 * @param {object} [o.stat]  a fresh {size, mtimeMs} the caller already stat'd,
 *   to skip a redundant statSync (must be current — used as the cache key + read range)
 * @returns {object|null} summary, or null when nothing is computable
 */
function computeSessionTokenUsage({ provider, jsonlPath, model, messages, stat, factsWindow, context1m, pricingRows, adapter, codexThreadId, homeDir } = {}) {
  const opts = {
    factsWindow: Math.max(0, Number(factsWindow) || 0),
    context1m: !!context1m,
    codexFullScan: arguments[0] && arguments[0].codexFullScan,
    pricingRows,
    provider,
    adapter,
    codexThreadId: typeof codexThreadId === 'string' && codexThreadId ? codexThreadId : null,
    homeDir,
  };
  if (jsonlPath && (_isClaude(provider) || _isCodex(provider) || !provider)) {
    const fromFile = _computeFromFile(provider, jsonlPath, model, stat, opts);
    if (fromFile) return fromFile;
  }
  if (Array.isArray(messages) && messages.length) {
    const exactFromMessages = exactUsageFromMessages(messages, model, opts);
    if (exactFromMessages) return exactFromMessages;
    return estimateFromMessages(messages, model, opts);
  }
  return null;
}

function _resetCacheForTests() { _cache.clear(); _cacheEntryBytes.clear(); _cacheBytes = 0; }
function _cacheSizeForTests() { return _cache.size; }
function _cacheBytesForTests() { return _cacheBytes; }
function _setClaudeMaxRescanObserverForTests(observer) { claudeUsageScan.setMaxRescanObserverForTests(observer); }

// A read-pool worker computes the cold seed in its OWN module instance of this file (a
// separate require() in the worker thread), so its `_cache` entry never reaches the main
// thread's cache automatically. The worker calls `_peekCacheEntry` after computing to capture
// the {size, mtimeMs, offset, acc, summary} state, ships it back over the read-pool transport,
// and the main thread installs it here via `primeCache` — so the NEXT on-main incremental scan
// (Claude's offset-based append) resumes from the worker's offset instead of rescanning from 0.
function _peekCacheEntry(jsonlPath) {
  return _cache.get(jsonlPath) || null;
}

// Install a cache entry computed off-thread. `entry` must be the same shape `_cacheSet` stores:
// {size, mtimeMs, offset?, acc?, summary}. Never throws; a malformed entry is a no-op.
function primeCache(jsonlPath, entry) {
  if (!jsonlPath || !entry || typeof entry !== 'object') return;
  if (!Number.isFinite(entry.size) || !Number.isFinite(entry.mtimeMs)) return;
  _cacheSet(jsonlPath, entry);
}

// A read-pool worker computes in its OWN module instance, so it ships the cache entry back
// for main to install (primeCache). Shipping the whole entry structured-clones its `acc.seen`
// (~141k entries, 14.5 MB of JSON, ~55 MB retained on main) for every cold seed. The slim entry
// keeps every field EXCEPT the bulk `seen`, reduced to the per-model (and session-wide) max-prompt
// owner entries plus the last SLIM_TRAILING_KEYS keys, so a record of a message straddling the resume
// offset is still de-duplicated on main (a few dozen KB, not MBs). `offset`,
// the scalars and `windowEvidence` are untouched, so a primed main cache resumes from the worker's
// offset and its next append still scans only the new bytes.
const SLIM_TRAILING_KEYS = 128;
function _slimCacheEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry || null;
  if (!entry.acc || typeof entry.acc !== 'object') return entry; // Codex entries carry no accumulator
  const acc = entry.acc;
  const keep = claudeUsageScan.maxPromptOwnerKeys(acc);
  const src = acc.seen && typeof acc.seen === 'object' ? acc.seen : {};
  const keys = Object.keys(src);
  for (let i = Math.max(0, keys.length - SLIM_TRAILING_KEYS); i < keys.length; i += 1) keep.add(keys[i]);
  const seen = {};
  for (const key of keys) if (keep.has(key)) seen[key] = src[key];
  return { ...entry, acc: { ...acc, seen } };
}

module.exports = {
  computeSessionTokenUsage, STANDARD_CTX_WINDOW: _CTX_WINDOW_TIERS[0], // first tier: callers never respell it
  exactUsageFromMessages,
  estimateFromMessages,
  formatTokens,
  _claudeCtxWindow,
  _resetCacheForTests,
  _cacheSizeForTests,
  _setClaudeMaxRescanObserverForTests,
  hasTokenBreakdown,
  shouldEnrichFileBackedTokenSummary,
  _codexSummaryFullScan,
  _CACHE_MAX,
  _peekCacheEntry,
  primeCache,
  _slimCacheEntry,
  _cacheBytesForTests,
  _estimateCacheEntryBytes,
  _CACHE_BYTES_PER_SEEN_KEY: CACHE_BYTES_PER_SEEN_KEY,
  _CACHE_ENTRY_OVERHEAD_BYTES: CACHE_ENTRY_OVERHEAD_BYTES,
};
