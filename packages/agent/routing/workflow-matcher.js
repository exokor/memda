'use strict';

const crypto = require('crypto');
const {
  queryEmbedCacheEnabled,
  getCachedQueryEmbedding,
  setCachedQueryEmbedding,
} = require('../lib/query-embed-cache');

const promptCache = new Map();
const anchorCache = new Map();
// Real embedding vectors for workflow anchors, keyed by
// `${anchorText} ${workflowSetVersion}` — separate from `anchorCache` above
// (which is only ever populated/consumed by the sync scorer, keyed by
// `${workflow.id}:${workflow.version}`). `resolveWorkflowMatchAsync`
// previously re-embedded every workflow anchor on every prompt-cache miss;
// this cache makes anchors embed once per workflow-set version.
const asyncAnchorEmbedCache = new Map();
const PROMPT_CACHE_MAX_ENTRIES = 256;
const ANCHOR_CACHE_MAX_ENTRIES = 1024;
const ASYNC_ANCHOR_EMBED_CACHE_MAX_ENTRIES = 1024;
const cacheMetrics = { hits: 0, misses: 0, evictions: 0 };
let tieBreakCount = 0;
let workflowDependencies = null;

function configureWorkflowDependencies(dependencies = {}) {
  for (const name of ['seedTemplates', 'listWorkflows', 'similarity', 'resolveTier']) {
    if (typeof dependencies[name] !== 'function') {
      throw new TypeError(`workflow matcher requires ${name}`);
    }
  }
  workflowDependencies = Object.freeze({ ...dependencies });
}

function service() {
  if (!workflowDependencies) throw new Error('workflow matcher dependencies are not configured');
  return workflowDependencies;
}

function cacheGet(cache, key) {
  if (!cache.has(key)) {
    cacheMetrics.misses++;
    return undefined;
  }
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  cacheMetrics.hits++;
  return value;
}

function cacheSet(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value);
    cacheMetrics.evictions++;
  }
}

const CATEGORY_PATTERNS = {
  coding: /\b(fix|bug|implement|build|code|refactor|test|regression|feature|deploy|release)\b/i,
  research: /\b(research|investigate|compare|evidence|sources?|deep[- ]?dive|landscape)\b/i,
  writing: /\b(write|draft|rewrite|edit|memo|proposal|announcement|document)\b/i,
  utility: /\b(summarize|digest|title|commit message|extract|format|classify)\b/i,
  review: /\b(review|audit|inspect|find defects?|find bugs?|verdict)\b/i,
  release: /\b(release|deploy|ship to production|publish)\b/i,
};

const WORKFLOW_PATTERNS = {
  'wf_coding-design-first': /\b(design|architecture|architect|multi[- ]file|substantial|new (?:system|feature|workflow|persistence))\b/i,
  'wf_coding-quick-fix': /\b(fix|bug|regression|repair|one[- ]line|narrow|small issue|broken)\b/i,
  'wf_research-deep-dive': /\b(research|deep[- ]?dive|evidence|primary sources?|compare|landscape|fact check)\b/i,
  'wf_review-only': /\b(review|audit|find defects?|find bugs?|pull request|\bdiff\b|verdict|without (?:editing|changing))\b/i,
  'wf_release-deploy': /\b(release|deploy|ship to production|publish)\b/i,
};

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function slug(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function explicitWorkflowId(prompt) {
  const text = String(prompt || '');
  const hit = text.match(/^\s*\/wf\s+([\w-]+)/i) || text.match(/\buse (?:the )?([\w-]+) workflow\b/i);
  return hit ? hit[1].toLowerCase() : null;
}

function isQuestionOnly(prompt) {
  const text = String(prompt || '').trim();
  return /^(?:(?:hi|hey|hello)(?:\s+memda)?[,!:\s]+)?(?:what|why|how|when|where|who|which|can you explain|tell me)\b/i.test(text)
    && !CATEGORY_PATTERNS.coding.test(text)
    && !CATEGORY_PATTERNS.research.test(text)
    && !CATEGORY_PATTERNS.writing.test(text);
}

function workflowSetVersion(workflows) {
  return hash(workflows.map(item => `${item.id}:${item.version}:${item.enabled ? 1 : 0}`).join('|')).slice(0, 16);
}

function anchorText(workflow) {
  return [workflow.summary, ...(workflow.examples || [])].join('\n');
}

function defaultEmbed(text, similarity) {
  return { text: String(text || ''), similarity };
}

function cosine(left, right, similarity) {
  if (Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.length) {
    let dot = 0; let a = 0; let b = 0;
    for (let i = 0; i < left.length; i++) {
      dot += Number(left[i]) * Number(right[i]);
      a += Number(left[i]) ** 2; b += Number(right[i]) ** 2;
    }
    return a && b ? dot / Math.sqrt(a * b) : 0;
  }
  return similarity(left?.text || left, right?.text || right);
}

// Direct when this process holds the brain read-write, via the
// brain owner's 'workflowLogMatch' custom call otherwise — NOT loops/brain-write.js's
// brainWrite(), whose customWrites lookup is hardcoded to loops/brain-custom-writes.js
// and has no entry for this file's _commitLogMatch (same reasoning as
// routing/workflow-service.js's _writeWorkflowCustom / embeddings.js's
// _writeEmbeddingsCustom). resolveWorkflowMatch below stays SYNCHRONOUS (its return
// value never depended on this write completing, and a tight synchronous cached hot
// loop — tests-integration/workflow-routing.test.js's <30ms/call budget — must not gain
// an await) — every call site below fires this off and does not await it, same as
// before (logMatch's return value was never used either).
async function logMatch(brain, prompt, result) {
  const payload = {
    id: `match_${crypto.randomUUID()}`, promptHash: hash(prompt), workflowId: result.workflow?.id || '',
    source: result.source, confidence: result.confidence, decision: result.decision,
    metadataJson: JSON.stringify({ candidates: result.candidates, ambiguous: !!result.ambiguous }),
  };
  const brainModule = require('../brain');
  if (brainModule.isDbOpen() && !brainModule.getDb().readonly) {
    _commitLogMatch(payload);
    return;
  }
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) {
    await parentBrainOwner.brainCall('workflowLogMatch', [payload]);
    return;
  }
  const err = new Error('workflow-matcher: no writable brain and no brain owner available for workflowLogMatch');
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

function _commitLogMatch({ id, promptHash, workflowId, source, confidence, decision, metadataJson } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_matches
    (id,prompt_hash,workflow_id,source,confidence,decision,metadata_json) VALUES (?,?,?,?,?,?,?)`)
    .run(id, promptHash, workflowId, source, confidence, decision, metadataJson);
  return { ok: true };
}

function resolveWorkflowMatch(brain, prompt, options = {}) {
  const dependencies = service();
  dependencies.seedTemplates(brain).catch(() => { /* expected: fire-and-forget: seedTemplates()'s write is idempotent (checked-then-insert) and this call's return value was never awaited before either */ });
  const text = String(prompt || '').trim();
  const workflows = dependencies.listWorkflows(brain, { includeDisabled: false }).filter(item => item.autoMatch);
  const explicit = explicitWorkflowId(text);
  if (explicit) {
    const workflow = workflows.find(item => item.id === `wf_${explicit}` || slug(item.name) === explicit);
    const result = workflow
      ? { matched: true, workflow, confidence: 1, source: 'explicit', decision: 'auto', candidates: [{ id: workflow.id, name: workflow.name, score: 1 }] }
      : { matched: false, workflow: null, confidence: 0, source: 'explicit', decision: 'none', candidates: [] };
    if (options.log !== false) logMatch(brain, text, result).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
    return result;
  }

  if (!text || isQuestionOnly(text)) {
    const result = { matched: false, workflow: null, confidence: 0, source: 'keyword-veto', decision: 'none', candidates: [] };
    if (options.log !== false) logMatch(brain, text, result).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
    return result;
  }

  const version = workflowSetVersion(workflows);
  const cacheKey = `${hash(text)}:${version}`;
  const cachedPrompt = options.useCache !== false ? cacheGet(promptCache, cacheKey) : undefined;
  if (cachedPrompt !== undefined) {
    const cached = cachedPrompt;
    if (options.log !== false) logMatch(brain, text, cached).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
    return cached;
  }

  const embed = options.embed || ((value) => defaultEmbed(value, dependencies.similarity));
  const promptEmbedding = embed(text);
  const candidates = workflows.map(workflow => {
    const pattern = CATEGORY_PATTERNS[workflow.category];
    const specificPattern = WORKFLOW_PATTERNS[workflow.id];
    const keywordScore = specificPattern?.test(text) ? 0.96 : (pattern?.test(text) ? 0.8 : 0);
    const anchorKey = `${workflow.id}:${workflow.version}`;
    let embeddedAnchor = options.useCache !== false ? cacheGet(anchorCache, anchorKey) : undefined;
    if (!embeddedAnchor || options.useCache === false) {
      embeddedAnchor = embed(anchorText(workflow));
      cacheSet(anchorCache, anchorKey, embeddedAnchor, ANCHOR_CACHE_MAX_ENTRIES);
    }
    const negative = Math.max(0, ...(workflow.negativeHints || []).map(hint => dependencies.similarity(text, hint)));
    const embeddingScore = Math.max(0, cosine(promptEmbedding, embeddedAnchor, dependencies.similarity) - negative * 0.6);
    return { workflow, score: Math.max(keywordScore, embeddingScore), keywordScore, embeddingScore,
      source: keywordScore > embeddingScore ? 'keyword' : 'embedding' };
  }).sort((a, b) => b.score - a.score || a.workflow.id.localeCompare(b.workflow.id));

  let top = candidates[0] || null;
  const runnerUp = candidates[1] || null;
  const threshold = top?.workflow.matchThreshold ?? 0.62;
  const ambiguous = !!top && ((runnerUp && top.score - runnerUp.score <= 0.06)
    || (top.score >= threshold - 0.08 && top.score <= threshold + 0.05));
  let source = top?.source || 'none';
  if (ambiguous && typeof options.tieBreak === 'function') {
    tieBreakCount++;
    const selection = options.tieBreak({ prompt: text, candidates: candidates.slice(0, 3).map(item => ({
      id: item.workflow.id, name: item.workflow.name, summary: item.workflow.summary, score: item.score,
    })) });
    if (selection && selection !== 'none') top = candidates.find(item => item.workflow.id === selection) || top;
    else top = null;
    source = 'llm-tiebreak';
  }

  const margin = top ? Math.max(0, top.score - (runnerUp?.score || 0)) : 0;
  const confidence = top ? Math.min(1, top.score + margin * 0.35) : 0;
  const matched = !!top && confidence >= top.workflow.matchThreshold;
  const decision = matched ? (confidence >= 0.85 ? 'auto' : 'suggest') : 'none';
  const result = { matched, workflow: matched ? top.workflow : null, confidence, source, decision, ambiguous,
    candidates: candidates.slice(0, 3).map(item => ({ id: item.workflow.id, name: item.workflow.name, score: item.score })) };
  cacheSet(promptCache, cacheKey, result, PROMPT_CACHE_MAX_ENTRIES);
  if (options.log !== false) logMatch(brain, text, result).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
  return result;
}

async function defaultEmbeddingBatch(texts, options = {}) {
  try {
    const timeoutMs = Number(options.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return await require('../embeddings').batchComputeEmbeddings(texts);
    }
    return await require('../embeddings').batchComputeEmbeddings(texts, {
      timeoutMs,
      suppressBackoff: true,
      logErrors: false,
    });
  } catch { return null; }
}

async function defaultTieBreak(brain, { prompt, candidates }) {
  try {
    const selected = service().resolveTier(brain, 'utility', 'routing:match');
    const llm = require('../llm/client');
    const client = llm.createClient(selected.provider, llm.getProviderRuntimeConfig(selected.provider));
    const response = await client.chat({ model: selected.model, temperature: 0, maxTokens: 100, messages: [{ role: 'user', content:
      `Choose the single best routing workflow id for the prompt, or none. Return only the id or none.\nPrompt: ${prompt}\nCandidates:\n${candidates.map(item => `${item.id}: ${item.summary}`).join('\n')}` }] });
    const value = String(response?.content || '').trim();
    return candidates.some(item => item.id === value) ? value : 'none';
  } catch { return 'none'; }
}

async function settleEnrichmentWithin(operation, deadlineAt, fallback) {
  if (!deadlineAt) return operation();
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return fallback;
  let timer;
  const task = Promise.resolve().then(operation);
  // If the provider cannot consume our deadline, its late rejection must not
  // become unhandled after the fallback has already won the race.
  task.catch(() => {});
  try {
    return await Promise.race([
      task,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(fallback), remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveWorkflowMatchAsync(brain, prompt, options = {}) {
  const dependencies = service();
  await dependencies.seedTemplates(brain);
  const text = String(prompt || '').trim();
  if (explicitWorkflowId(text) || !text || isQuestionOnly(text)) return resolveWorkflowMatch(brain, text, options);
  const workflows = dependencies.listWorkflows(brain, { includeDisabled: false }).filter(item => item.autoMatch);
  const version = workflowSetVersion(workflows);
  const cacheKey = `${hash(text)}:${version}`;
  const cachedPrompt = options.useCache !== false ? cacheGet(promptCache, cacheKey) : undefined;
  if (cachedPrompt !== undefined) {
    const cached = cachedPrompt;
    if (options.log !== false) logMatch(brain, text, cached).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
    return cached;
  }

  // Anchors embed once per workflow-set version (not once per
  // message), and the prompt itself goes through the shared query-embed
  // cache. Only texts that miss both caches go through the batch provider.
  const useCache = options.useCache !== false && queryEmbedCacheEnabled();
  const anchorTexts = workflows.map(anchorText);
  const vectorMap = new Map();

  const cachedPromptVector = useCache ? getCachedQueryEmbedding(text) : null;
  if (cachedPromptVector !== null) vectorMap.set(text, cachedPromptVector);

  const missingAnchorTexts = [];
  for (const anchorTxt of anchorTexts) {
    const cachedAnchorVector = useCache ? cacheGet(asyncAnchorEmbedCache, `${anchorTxt} ${version}`) : undefined;
    if (cachedAnchorVector !== undefined) vectorMap.set(anchorTxt, cachedAnchorVector);
    else missingAnchorTexts.push(anchorTxt);
  }

  const needsPromptEmbed = cachedPromptVector === null;
  const missingTexts = [...(needsPromptEmbed ? [text] : []), ...missingAnchorTexts];

  const enrichmentTimeoutMs = Number(options.enrichmentTimeoutMs);
  const deadlineAt = Number.isFinite(enrichmentTimeoutMs) && enrichmentTimeoutMs > 0
    ? Date.now() + Math.floor(enrichmentTimeoutMs)
    : 0;
  const embeddingBudgetMs = deadlineAt ? Math.max(1, deadlineAt - Date.now()) : undefined;

  if (missingTexts.length > 0) {
    const vectors = await settleEnrichmentWithin(
      () => (options.embedBatch || defaultEmbeddingBatch)(missingTexts, { timeoutMs: embeddingBudgetMs }),
      deadlineAt,
      null,
    );
    if (Array.isArray(vectors) && vectors.length === missingTexts.length) {
      let index = 0;
      if (needsPromptEmbed) {
        const vector = vectors[index++];
        if (vector != null) {
          vectorMap.set(text, vector);
          if (useCache) setCachedQueryEmbedding(text, vector);
        }
      }
      for (const anchorTxt of missingAnchorTexts) {
        const vector = vectors[index++];
        if (vector != null) {
          vectorMap.set(anchorTxt, vector);
          if (useCache) cacheSet(asyncAnchorEmbedCache, `${anchorTxt} ${version}`, vector, ASYNC_ANCHOR_EMBED_CACHE_MAX_ENTRIES);
        }
      }
    }
  }

  // All-or-nothing: only hand resolveWorkflowMatch a real-vector embed
  // function when every text (prompt + every anchor) resolved to a vector —
  // a partial map would make cosine() silently compare a vector against an
  // `undefined` right-hand side for whichever anchor missed.
  const complete = vectorMap.has(text) && anchorTexts.every(anchorTxt => vectorMap.has(anchorTxt));
  const embed = complete ? (value => vectorMap.get(String(value || ''))) : undefined;
  let result = resolveWorkflowMatch(brain, prompt, { ...options, embed, tieBreak: undefined, log: false });
  if (result.ambiguous) {
    const pick = await settleEnrichmentWithin(
      () => (options.tieBreakAsync || defaultTieBreak)(brain, {
        prompt: String(prompt || ''),
        candidates: result.candidates.map(candidate => ({ ...candidate,
          summary: workflows.find(item => item.id === candidate.id)?.summary || '' })),
      }),
      deadlineAt,
      'none',
    );
    result = resolveWorkflowMatch(brain, prompt, { ...options, embed, useCache: false, log: false, tieBreak: () => pick });
  }
  if (options.log !== false) logMatch(brain, prompt, result).catch(() => { /* expected: fire-and-forget: logMatch's write is a best-effort analytics row, never awaited before either, and resolveWorkflowMatch's synchronous return value never depended on it */ });
  return result;
}

function clearMatcherCaches() {
  promptCache.clear(); anchorCache.clear(); asyncAnchorEmbedCache.clear(); tieBreakCount = 0;
}

function matcherStats() {
  return {
    promptCacheSize: promptCache.size,
    anchorCacheSize: anchorCache.size,
    asyncAnchorEmbedCacheSize: asyncAnchorEmbedCache.size,
    tieBreakCount,
    ...cacheMetrics,
  };
}

require('../lib/memory-inventory').registerCache('routing.workflow-matcher', {
  owner: 'routing/workflow-matcher',
  maxBytes: 32 * 1024 * 1024,
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: promptCache.size + anchorCache.size + asyncAnchorEmbedCache.size,
    currentBytes: require('../lib/memory-inventory').estimateBytes([promptCache, anchorCache, asyncAnchorEmbedCache]),
    ...cacheMetrics,
  }),
  clear: clearMatcherCaches,
});

module.exports = {
  clearMatcherCaches,
  configureWorkflowDependencies,
  explicitWorkflowId,
  isQuestionOnly,
  matcherStats,
  resolveWorkflowMatch,
  resolveWorkflowMatchAsync,
  _commitLogMatch,
};
