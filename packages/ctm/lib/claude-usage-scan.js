'use strict';

const crypto = require('crypto');

// The token chip is "main thread" usage, so its callers keep the default and skip subagent
// (isSidechain) records; the transcript usage ledger counts every call and passes includeSidechain.
function usageFromRecord(record, { includeSidechain = false } = {}) {
  if (!record || record.type !== 'assistant' || (record.isSidechain === true && !includeSidechain)) return null;
  // Claude records local API diagnostics as assistant messages; they are not provider usage.
  if (record.isApiErrorMessage === true) return null;
  const message = record.message;
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.role !== 'assistant') return null;
  if (message.model === '<synthetic>') return null;
  const usage = message.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  if (!keys.some((key) => Object.prototype.hasOwnProperty.call(usage, key))) return null;
  const numberFor = (key) => {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) return 0;
    const value = Number(usage[key]);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const result = {
    input: numberFor('input_tokens'), output: numberFor('output_tokens'),
    cacheRead: numberFor('cache_read_input_tokens'), cacheCreate: numberFor('cache_creation_input_tokens'),
  };
  return Object.values(result).some((value) => value == null) ? null : result;
}

function responseKey(record) {
  const message = record && record.message;
  if (message && message.id != null && String(message.id)) return `message:${message.id}`;
  const requestId = record && (record.requestId != null ? record.requestId : (message && message.requestId));
  if (requestId != null && String(requestId)) return `request:${requestId}`;
  const uuid = record && (record.uuid != null ? record.uuid : (message && message.uuid));
  return uuid != null && String(uuid) ? `uuid:${uuid}` : null;
}

function promptTokens(usage) { return usage.input + usage.cacheRead + usage.cacheCreate; }
let maxRescanObserver = null;
function setMaxRescanObserverForTests(observer) { maxRescanObserver = typeof observer === 'function' ? observer : null; }

function recomputeSeenMaxPrompt(acc) {
  if (maxRescanObserver) maxRescanObserver();
  let max = 0, owner = null;
  for (const [key, usage] of Object.entries(acc.seen || {})) {
    const prompt = promptTokens(usage);
    if (prompt > max) { max = prompt; owner = key; }
  }
  acc.maxSeenPrompt = max;
  acc.maxSeenPromptOwner = owner;
  acc.maxPrompt = Math.max(acc.anonymousMaxPrompt || 0, max);
}

// Window evidence is per model. `seen` entries carry the model that produced them, so the
// same "a shrinking owner forces a recompute" rule (recomputeSeenMaxPrompt) applies per model.
function recomputeModelSeenMaxPrompt(acc, model) {
  const evidence = modelEvidence(acc, model);
  let max = 0, owner = null;
  for (const [key, usage] of Object.entries(acc.seen || {})) {
    if (String((usage && usage.model) || '') !== String(model || '')) continue;
    const prompt = promptTokens(usage);
    if (prompt > max) { max = prompt; owner = key; }
  }
  evidence.maxSeenPrompt = max;
  evidence.maxSeenPromptOwner = owner;
  evidence.maxPrompt = Math.max(evidence.anonymousMaxPrompt || 0, max);
}

// Claude Code auto-compacts near the context limit (a measurement of the window) AND, since
// 2.1.299, ~54 min after the last activity (idle compaction — not a window measurement at all).
// The two are logged identically, but the census is cleanly bimodal: threshold compactions sit
// < 9 min after the previous record, idle ones 54-56 min, none in between. 30 min splits them with
// ~24 min of margin on each side.
const IDLE_COMPACT_GAP_MS = 30 * 60 * 1000;

// The per-model evidence entry (created on first use). Same shape as the session-wide fields it
// mirrors: maxPrompt is the model's accepted-prompt floor, autoCompactAt its non-idle auto evidence.
function modelEvidence(acc, model) {
  if (!acc.windowEvidence || typeof acc.windowEvidence !== 'object') acc.windowEvidence = {};
  const name = String(model || '');
  let evidence = acc.windowEvidence[name];
  if (!evidence) {
    evidence = { maxPrompt: 0, anonymousMaxPrompt: 0, maxSeenPrompt: 0, maxSeenPromptOwner: null, autoCompactAt: 0 };
    acc.windowEvidence[name] = evidence;
  }
  return evidence;
}

// The resolver's input — the evidence of the model that served the most recent usage record.
function currentWindowEvidence(acc) {
  const evidence = acc && acc.windowEvidence ? acc.windowEvidence[String(acc.lastUsageModel || '')] : null;
  return {
    maxPrompt: (evidence && Number(evidence.maxPrompt)) || 0,
    autoCompactAt: (evidence && Number(evidence.autoCompactAt)) || 0,
  };
}

function recordDigest(record) { return crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex'); }

function scanChunk(text, acc, skipFirstDigest) {
  let skipped = false;
  for (let start = 0; start < text.length;) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!skipped && skipFirstDigest && recordDigest(record) === skipFirstDigest) { skipped = true; continue; }
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      const metadata = record.compactMetadata && typeof record.compactMetadata === 'object' ? record.compactMetadata : {};
      // Classify against the PREVIOUS record's timestamp, then advance it to this boundary's.
      // Missing/unparseable timestamps at either end mean "not idle" (today's behaviour), which keeps
      // timestamp-free fixtures green — such a boundary stays ordinary auto evidence.
      const boundaryMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
      const previousMs = typeof acc.lastRecordAt === 'string' ? Date.parse(acc.lastRecordAt) : NaN;
      const isAuto = metadata.trigger === 'auto';
      const idle = isAuto && Number.isFinite(boundaryMs) && Number.isFinite(previousMs)
        && (boundaryMs - previousMs) >= IDLE_COMPACT_GAP_MS;
      if (idle) {
        // Idle compaction: it resets the current context (below) but measures nothing about the
        // window, so it never becomes session-wide or per-model window evidence.
        acc.idleCompacts = (acc.idleCompacts || 0) + 1;
      } else if (isAuto) {
        const preTokens = Number(metadata.preTokens) || 0;
        acc.autoCompactAt = Math.max(acc.autoCompactAt || 0, preTokens);
        const evidence = modelEvidence(acc, acc.lastUsageModel);
        evidence.autoCompactAt = Math.max(evidence.autoCompactAt || 0, preTokens);
      }
      if (metadata.postTokens != null) {
        const postTokens = Number(metadata.postTokens) || 0;
        acc.lastTurn = postTokens;
        acc.lastContextOwner = 'compact-boundary';
        // The boundary's own identity and time travel WITH it. Without them a later
        // re-summary of this same record cannot be told apart from a NEW compaction, so the
        // telemetry row was re-recorded (new id, createdAtMs = now) on every transcript change.
        acc.compactBoundary = {
          trigger: metadata.trigger || 'manual',
          preTokens: Number(metadata.preTokens) || 0,
          postTokens,
          source: 'claude-compact-boundary',
          id: typeof record.uuid === 'string' && record.uuid ? record.uuid : null,
          at: Number.isFinite(boundaryMs) ? boundaryMs : null,
        };
      }
      if (typeof record.timestamp === 'string') acc.lastRecordAt = record.timestamp;
      continue;
    }
    if (typeof record.timestamp === 'string') acc.lastRecordAt = record.timestamp;
    const usage = usageFromRecord(record);
    if (!usage) continue;
    const key = responseKey(record);
    const model = String((record.message && record.message.model) || '');
    const previous = key && acc.seen[key];
    const previousPrompt = previous ? promptTokens(previous) : 0;
    if (previous) {
      if (previous.input === usage.input && previous.output === usage.output && previous.cacheRead === usage.cacheRead && previous.cacheCreate === usage.cacheCreate) continue;
      acc.input -= previous.input; acc.output -= previous.output; acc.cacheRead -= previous.cacheRead; acc.cacheCreate -= previous.cacheCreate;
    }
    acc.input += usage.input; acc.output += usage.output; acc.cacheRead += usage.cacheRead; acc.cacheCreate += usage.cacheCreate;
    // The time of the last usage RECORD (not of the scan), written to tokens_breakdown.lastUsageAt.
    if (typeof record.timestamp === 'string' && (!acc.lastUsageAt || Date.parse(record.timestamp) >= Date.parse(acc.lastUsageAt))) acc.lastUsageAt = record.timestamp;
    // The model is carried on the `seen` entry (the four-counter equality check above compares
    // counters only) so a shrinking owner can recompute its own model's prompt floor.
    if (key) acc.seen[key] = { ...usage, model };
    acc.lastUsageModel = model;
    const prompt = promptTokens(usage);
    const evidence = modelEvidence(acc, model);
    if (!key || !previous || acc.lastContextOwner === key) { acc.lastTurn = prompt; acc.lastContextOwner = key || null; }
    if (!key) {
      acc.anonymousMaxPrompt = Math.max(acc.anonymousMaxPrompt || 0, prompt);
      acc.maxPrompt = Math.max(acc.maxPrompt || 0, prompt);
      evidence.anonymousMaxPrompt = Math.max(evidence.anonymousMaxPrompt || 0, prompt);
      evidence.maxPrompt = Math.max(evidence.maxPrompt || 0, prompt);
    } else {
      if (prompt >= (acc.maxSeenPrompt || 0)) {
        acc.maxSeenPrompt = prompt; acc.maxSeenPromptOwner = key; acc.maxPrompt = Math.max(acc.anonymousMaxPrompt || 0, prompt);
      } else if (previous && acc.maxSeenPromptOwner === key && prompt < previousPrompt) {
        recomputeSeenMaxPrompt(acc);
      }
      if (prompt >= (evidence.maxSeenPrompt || 0)) {
        evidence.maxSeenPrompt = prompt; evidence.maxSeenPromptOwner = key; evidence.maxPrompt = Math.max(evidence.anonymousMaxPrompt || 0, prompt);
      } else if (previous && evidence.maxSeenPromptOwner === key && prompt < previousPrompt) {
        recomputeModelSeenMaxPrompt(acc, previous.model != null ? String(previous.model) : model);
      }
    }
  }
}

function newAccumulator() {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, lastTurn: null, maxPrompt: 0,
    anonymousMaxPrompt: 0, maxSeenPrompt: 0, maxSeenPromptOwner: null, lastContextOwner: null,
    autoCompactAt: 0, compactBoundary: null, lastUsageAt: null, seen: {},
    lastRecordAt: null, lastUsageModel: '', idleCompacts: 0, windowEvidence: {} };
}

// --- seen-map compaction (CTM heap OOM) ----------------------------------------
// `acc.seen` is the de-dup map: one entry per distinct response key, each holding the four
// usage counters + the model. On a 350 MB transcript it reaches ~162k entries (~33 MB of heap),
// and 500 retained `_cache` entries of that shape can hold 0.4-0.5 GB. Compaction bounds it
// WITHOUT dropping the incremental offset: the scalars (input/output/cacheRead/cacheCreate,
// lastTurn, compactBoundary, autoCompactAt, lastUsageAt, windowEvidence …) are untouched, so the
// next append still reads only the bytes after `offset` and the totals stay identical.
//
// Kept (the entries the recompute / window-evidence paths need — see recomputeSeenMaxPrompt,
// recomputeModelSeenMaxPrompt and currentWindowEvidence above):
//   - the session-wide max-prompt owner (`acc.maxSeenPromptOwner`), and
//   - each model's max-prompt owner (`windowEvidence[model].maxSeenPromptOwner`),
// so a later recompute reproduces the same per-model window evidence;
// plus a FIXED trailing window of the most recently inserted keys (object insertion order), so a
// duplicate usage record from a recent message is still de-duped.
//
// ASSUMPTION: a transcript's duplicate records are adjacent or near (streamed chunks of ONE
// message, written back to back), so the trailing window covers them. A duplicate separated from
// its original by more than `trailing` distinct keys would be counted twice — a shape the
// append-only Claude transcript this cache exists for does not produce.
const SEEN_MAX_DEFAULT = 20000;
const SEEN_TRAILING_DEFAULT = 2000;

// Seen-keys needed for the per-model (and session-wide) max-prompt evidence.
function maxPromptOwnerKeys(acc) {
  const keep = new Set();
  if (!acc || typeof acc !== 'object') return keep;
  if (acc.maxSeenPromptOwner) keep.add(acc.maxSeenPromptOwner);
  const evidence = acc.windowEvidence && typeof acc.windowEvidence === 'object' ? acc.windowEvidence : null;
  if (evidence) {
    for (const name of Object.keys(evidence)) {
      const owner = evidence[name] && evidence[name].maxSeenPromptOwner;
      if (owner) keep.add(owner);
    }
  }
  return keep;
}

// Compact `acc.seen` in place when it holds more than `seenMax` keys. Returns true when it shrank.
// Only an accumulator whose seen map is over a ceiling is touched; a normal transcript is a no-op.
function compactSeen(acc, { seenMax = SEEN_MAX_DEFAULT, trailing = SEEN_TRAILING_DEFAULT } = {}) {
  if (!acc || !acc.seen || typeof acc.seen !== 'object') return false;
  const keys = Object.keys(acc.seen);
  const cap = Number.isFinite(Number(seenMax)) ? Math.max(0, Math.floor(Number(seenMax))) : SEEN_MAX_DEFAULT;
  if (keys.length <= cap) return false;
  const keep = maxPromptOwnerKeys(acc);
  const tail = Number.isFinite(Number(trailing)) ? Math.max(0, Math.floor(Number(trailing))) : SEEN_TRAILING_DEFAULT;
  for (let i = Math.max(0, keys.length - tail); i < keys.length; i += 1) keep.add(keys[i]);
  const next = {};
  for (const key of keys) if (keep.has(key)) next[key] = acc.seen[key];
  acc.seen = next;
  return true;
}

function cacheEvidence({ size, checkpoint, stat, prior = null, digestSpan }) {
  const witnessBytes = 4096;
  const prefixLength = prior ? prior.prefixLength : Math.min(witnessBytes, size);
  const checkpointStart = prior ? prior.checkpointStart : Math.max(0, Math.min(size, checkpoint) - witnessBytes);
  const checkpointLength = prior ? prior.checkpointLength : Math.min(witnessBytes, Math.max(0, size - checkpointStart));
  try {
    return { dev: Number.isFinite(Number(stat?.dev)) ? Number(stat.dev) : null, ino: Number.isFinite(Number(stat?.ino)) ? Number(stat.ino) : null,
      prefixLength, prefixDigest: digestSpan(0, prefixLength), checkpointStart, checkpointLength,
      checkpointDigest: digestSpan(checkpointStart, checkpointLength) };
  } catch { return null; }
}

function sameIncarnation(cached, evidence) {
  if (!cached || !cached.evidence || !evidence) return false;
  const old = cached.evidence;
  if (old.dev != null && old.ino != null && evidence.dev != null && evidence.ino != null && (old.dev !== evidence.dev || old.ino !== evidence.ino)) return false;
  return old.prefixLength === evidence.prefixLength && old.prefixDigest === evidence.prefixDigest
    && old.checkpointStart === evidence.checkpointStart && old.checkpointLength === evidence.checkpointLength
    && old.checkpointDigest === evidence.checkpointDigest;
}

module.exports = { usageFromRecord, scanChunk, newAccumulator, recordDigest, cacheEvidence, sameIncarnation, setMaxRescanObserverForTests,
  compactSeen, maxPromptOwnerKeys, SEEN_MAX_DEFAULT, SEEN_TRAILING_DEFAULT,
  IDLE_COMPACT_GAP_MS, modelEvidence, currentWindowEvidence };
