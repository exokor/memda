'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const { brainWrite } = require('../loops/brain-write');

// runMemoryConsolidation() is dependency-injected
// (`options.brain || require('../brain')`) so its own unit tests
// (tests/memory-consolidation.test.js) can pass a lightweight fake brain
// with none of the real sqlite/worker plumbing brainWrite() requires —
// brainWrite() always resolves the REAL brain singleton internally
// (loops/brain-write.js hardcodes `require('../brain')`), so calling it
// with a fake `brain` in scope would silently ignore that fake and either
// write to the real (uninitialized-in-tests) singleton or throw
// MEMDA_BRAIN_WRITE_UNAVAILABLE. Route through brainWrite only when the
// caller's `brain` IS that real singleton (always true in production,
// where scheduler-worker-jobs.js passes `_ensureBrain()` — the same
// `require('../brain')` — as `{ brain }`); otherwise call the injected
// fake directly, exactly as before this change.
const _realBrain = require('../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

const LEASE_KEY = 'coding_memory_consolidation:lease:v1';
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 500;
const STALE_PAGE_LIMIT = 100;
const MAX_SUMMARY_ITEMS = 128;
const MAX_SOURCE_IDS_PER_ITEM = 128;
const MAX_SUMMARY_SOURCE_IDS = 2048;
const SEMANTIC_UPDATE_THRESHOLD = 0.45;
const CONTRADICTION_THRESHOLD = 0.35;

async function runMemoryConsolidation(options = {}) {
  const brain = options.brain || require('../brain');
  const nowMs = Number((options.now || Date.now)());
  const leaseProvider = options.lease || createFileLease(brain);
  let lease = null;
  let leaseLost = false;
  let leaseError = '';
  let stopHeartbeat = null;
  const markLeaseLost = (error) => {
    leaseLost = true;
    leaseError = String(error?.message || error || 'lease renewal failed').slice(0, 240);
  };
  const leaseLostError = (cause = null) => {
    const error = new Error(leaseError || 'Memory consolidation lease renewal was lost');
    error.code = 'MEMDA_CONSOLIDATION_LEASE_LOST';
    if (cause) error.cause = cause;
    return error;
  };
  const requireLease = async () => {
    if (leaseLost) throw leaseLostError();
    try {
      if (lease.isValid?.() === false || (await lease.renew?.()) === false) {
        markLeaseLost('Memory consolidation lease renewal was lost');
        throw leaseLostError();
      }
    } catch (error) {
      if (error?.code === 'MEMDA_CONSOLIDATION_LEASE_LOST') throw error;
      markLeaseLost(error);
      throw leaseLostError(error);
    }
  };
  try {
    try {
      lease = require('../lib/throttled-lease-renew').throttleRenew(await leaseProvider.acquire(), 25); // renew() round trip at most once per 25 guarded writes; isValid()/leaseLost still checked on every one
    } catch (error) {
      return { aborted: true, reason: 'lease_lost', leaseError: String(error?.message || error).slice(0, 240) };
    }
    if (!lease?.acquired) return { skipped: true, reason: 'lease_held' };
    try {
      stopHeartbeat = lease.startHeartbeat?.((error) => markLeaseLost(error));
    } catch (error) {
      markLeaseLost(error);
    }
    if (leaseLost) return { aborted: true, reason: 'lease_lost', leaseError };
    const load = (options.loadGate || defaultLoadGate)();
    if (!load || load.ok === false) return { skipped: true, reason: load?.reason || 'load_gate' };
    const budget = (options.budgetGate || (() => defaultBudgetGate(brain)))();
    if (!budget || budget.ok === false) return { skipped: true, reason: budget?.reason || 'provider_budget_low' };
    const activeResult = await (options.activeSessionIds || defaultActiveSessionIds)();
    if (activeResult?.ok === false) {
      return { skipped: true, reason: 'active_state_unavailable', detail: activeResult.reason || 'unknown' };
    }
    const active = normalizeSet(activeResult?.sessionIds ?? activeResult);
    if (active.size > 0) return { skipped: true, reason: 'active_sessions', activeSessions: active.size };

    if (typeof brain.listMemoryConsolidationCandidates !== 'function'
      || typeof brain.markMemoryConsolidated !== 'function') {
      throw new Error('Brain storage does not support durable consolidation state');
    }
    if (typeof brain.getProjectMemorySummary !== 'function') {
      throw new Error('Brain storage does not support exact project summary lookup');
    }
    const candidates = brain.listMemoryConsolidationCandidates({ limit: MAX_CANDIDATES });
    const journals = candidates.filter((row) => row.source === 'memda-coding' && row.memory_type === 'coding_journal');
    const summaries = new Map();
    const result = {
      candidates: candidates.length,
      processed: 0,
      decisions: { ADD: 0, UPDATE: 0, DELETE: 0, NOOP: 0 },
      nextStepsArchived: 0,
      archivedStale: 0,
      audit: [],
      errors: [],
    };
    const consolidatedAt = new Date(nowMs).toISOString();

    for (const candidate of candidates) {
      try {
        const metadata = parseMetadata(candidate.metadata);
        const repoKey = candidateRepoKey(candidate, metadata);
        if (!repoKey) {
          result.decisions.NOOP += 1;
          await requireLease();
          await _write(brain, 'markMemoryConsolidated', candidate.id, consolidatedAt);
          continue;
        }

        if (candidate.memory_type === 'coding_journal') {
          const repoJournals = typeof brain.getProjectJournalMemories === 'function'
            ? brain.getProjectJournalMemories(repoKey, { recentLimit: 50 })
            : journals;
          await requireLease();
          result.nextStepsArchived += await archiveCompletedNextSteps(brain, repoJournals, candidate, metadata, nowMs);
        }
        let staged = summaries.get(repoKey);
        if (!staged) {
          const summary = brain.getProjectMemorySummary(repoKey);
          staged = {
            summary,
            metadata: summary ? parseSummaryMetadata(summary.metadata, repoKey) : emptySummaryMetadata(repoKey),
            dirty: false,
            candidateIds: [],
          };
          staged.itemIndex = new Map(staged.metadata.items.map((item, index) => [item.key, index]));
          summaries.set(repoKey, staged);
        }
        const summaryMetadata = staged.metadata;
        const key = consolidationKey(candidate, metadata);
        const keyedIndex = staged.itemIndex.get(key);
        const existingIndex = keyedIndex != null && summaryMetadata.items[keyedIndex]?.status !== 'archived' ? keyedIndex : -1;
        const existingItem = existingIndex >= 0 ? summaryMetadata.items[existingIndex] : null;
        const indexedNearest = (!options.decide && typeof brain.searchMemories === 'function'
          ? brain.searchMemories({ query: metadata.trigger_hint || metadata.request || key, source: 'memda-consolidation', memory_type: 'project_memory_summary', limit: 5 })
          : []).filter((row) => candidateRepoKey(row, parseMetadata(row.metadata)) === repoKey);
        const nearest = [{
          id: staged.summary?.id || `staged:${repoKey}`,
          source_channel: repoKey,
          metadata: summaryMetadata,
        }, ...indexedNearest.filter((row) => row.id !== staged.summary?.id)];
        const proposedItem = buildItem(candidate, metadata, key, nowMs);
        const nearestTarget = existingItem
          ? { item: existingItem, index: existingIndex, similarity: 1, exact: true }
          : (options.decide ? null : findNearestTarget(nearest, proposedItem));
        const decision = normalizeDecision(await (options.decide || defaultDecision)({
          candidate, metadata, nearest, existingItem, nearestTarget, proposedItem,
        }));
        const targetIndex = existingIndex >= 0
          ? existingIndex
          : (staged.itemIndex.get(decision.targetKey) ?? -1);
        const targetItem = targetIndex >= 0 ? summaryMetadata.items[targetIndex] : null;
        const audit = decisionAudit(decision, candidate, nowMs);
        result.decisions[decision.action] += 1;
        if (result.audit.length < 100) result.audit.push(audit);

        if (decision.action === 'ADD') {
          const addition = addSummaryItem(summaryMetadata, { ...proposedItem, lastDecision: audit });
          if (addition.added) {
            staged.itemIndex = new Map(summaryMetadata.items.map((item, index) => [item.key, index]));
          }
        } else if (decision.action === 'UPDATE' && targetItem) {
          summaryMetadata.items[targetIndex] = { ...updateItem(targetItem, proposedItem, nowMs), lastDecision: audit };
        } else if (decision.action === 'DELETE' && targetItem) {
          summaryMetadata.items[targetIndex] = {
            ...targetItem,
            status: 'archived',
            archivedAt: new Date(nowMs).toISOString(),
            archiveReason: String(metadata.consolidationReason || 'superseded_or_completed').slice(0, 240),
            lastDecision: audit,
          };
        }

        if (decision.action !== 'NOOP') {
          staged.dirty = true;
        }
        recordSummarySource(summaryMetadata, candidateIdentity(candidate));
        staged.candidateIds.push(candidate.id);
      } catch (error) {
        result.errors.push({ id: candidate.id, error: String(error?.message || error).slice(0, 240) });
        if (error?.code === 'MEMDA_CONSOLIDATION_LEASE_LOST') leaseLost = true;
        break;
      }
    }

    if (!leaseLost) {
      for (const [repoKey, staged] of summaries) {
        try {
          if (staged.dirty) {
            await requireLease();
            staged.summary = await persistProjectSummary(brain, repoKey, staged, nowMs);
          }
          for (const candidateId of staged.candidateIds) {
            await requireLease();
            if (await _write(brain, 'markMemoryConsolidated', candidateId, consolidatedAt)) result.processed += 1;
          }
        } catch (error) {
          result.errors.push({ id: staged.candidateIds[0] || repoKey, error: String(error?.message || error).slice(0, 240) });
          if (error?.code === 'MEMDA_CONSOLIDATION_LEASE_LOST') leaseLost = true;
          break;
        }
      }
    }

    if (!leaseLost && (typeof brain.listStaleUnrecalledJournals !== 'function'
      || typeof brain.archiveMemoryIfUnrecalled !== 'function')) {
      throw new Error('Brain storage does not support conditional stale journal archival');
    }
    if (!leaseLost) {
      const cutoff = new Date(nowMs - STALE_AFTER_MS).toISOString();
      const staleJournals = brain.listStaleUnrecalledJournals(cutoff, { limit: STALE_PAGE_LIMIT });
      for (const journal of staleJournals) {
        await requireLease();
        const archived = await _write(brain, 'archiveMemoryIfUnrecalled', journal.id, {
          cutoff,
          archivedAt: consolidatedAt,
          reason: 'unrecalled_30d',
        });
        if (archived) result.archivedStale += 1;
      }
    }
    if (leaseLost) return { ...result, aborted: true, reason: 'lease_lost', leaseError };
    return result;
  } finally {
    try { stopHeartbeat?.(); } catch { /* expected: finally-block cleanup — stopHeartbeat is the closure returned by startHeartbeat and can throw if the interval was already cleared by a lease-loss path; letting it throw here would replace the run's real result or error with a cleanup error */ }
    // The default lease's release() is async (owner-routed) —
    // a bare sync try/catch can never catch its rejection, which becomes an unhandled
    // rejection (fatal on Node 25). REPORT disposition: log it, never let it mask the
    // run's real result/error, same intent as the original catch-and-drop.
    try { await lease?.release?.(); } catch (error) { console.error('[memory-consolidation] lease release failed:', error?.message || error); }
  }
}

async function archiveCompletedNextSteps(brain, journals, candidate, metadata, nowMs) {
  if (String(metadata.terminalStatus || '') !== 'done') return 0;
  const evidence = completionEvidence(metadata);
  if (!evidence.credible) return 0;
  const repoKey = candidateRepoKey(candidate, metadata);
  let count = 0;
  for (const prior of journals) {
    if (prior.id === candidate.id || String(prior.timestamp || '') > String(candidate.timestamp || '')) continue;
    const priorMetadata = parseMetadata(prior.metadata);
    if (candidateRepoKey(prior, priorMetadata) !== repoKey) continue;
    const nextSteps = Array.isArray(priorMetadata.nextSteps) ? priorMetadata.nextSteps : [];
    const retained = nextSteps.filter((step) => !stepResolvedByEvidence(step, evidence.text));
    if (retained.length === nextSteps.length) continue;
    const archived = nextSteps.filter((step) => stepResolvedByEvidence(step, evidence.text)).map((step) => ({
      text: String(step),
      archivedAt: new Date(nowMs).toISOString(),
      reason: 'completed_by_terminal_evidence',
      sourceSessionId: metadata.sessionId || candidate.subject || '',
    }));
    await _write(brain, 'updateMemoryMetadata', prior.id, {
      ...priorMetadata,
      nextSteps: retained,
      archivedNextSteps: [...(Array.isArray(priorMetadata.archivedNextSteps) ? priorMetadata.archivedNextSteps : []), ...archived],
    });
    prior.metadata = JSON.stringify({
      ...priorMetadata,
      nextSteps: retained,
      archivedNextSteps: [...(Array.isArray(priorMetadata.archivedNextSteps) ? priorMetadata.archivedNextSteps : []), ...archived],
    });
    count += archived.length;
  }
  return count;
}

function defaultDecision({ metadata, existingItem, nearestTarget, proposedItem }) {
  const explicit = String(metadata.consolidationAction || '').toUpperCase();
  const target = existingItem
    ? { item: existingItem, similarity: 1, exact: true }
    : nearestTarget;
  if (['ADD', 'UPDATE', 'DELETE', 'NOOP'].includes(explicit)) {
    return { action: explicit, reason: 'explicit', similarity: target?.similarity || 0, targetKey: target?.item?.key || '' };
  }
  if (!target?.item) return { action: 'ADD', reason: 'novel', similarity: 0, targetKey: '' };
  const priorIds = [...(target.item.sourceJournalIds || []), ...(target.item.sourceMemoryIds || [])];
  const candidateIds = [...(proposedItem.sourceJournalIds || []), ...(proposedItem.sourceMemoryIds || [])];
  if (candidateIds.some((id) => priorIds.includes(id))) {
    return { action: 'NOOP', reason: 'replay', similarity: target.similarity, targetKey: target.item.key };
  }
  if (target.similarity >= CONTRADICTION_THRESHOLD && isContradiction(target.item.body, proposedItem.body)) {
    return { action: 'DELETE', reason: 'contradiction', similarity: target.similarity, targetKey: target.item.key };
  }
  if (target.exact || target.similarity >= SEMANTIC_UPDATE_THRESHOLD) {
    return {
      action: 'UPDATE',
      reason: target.exact ? 'exact_key' : 'semantic_duplicate',
      similarity: target.similarity,
      targetKey: target.item.key,
    };
  }
  return { action: 'ADD', reason: 'novel', similarity: target.similarity, targetKey: '' };
}

function normalizeDecision(value) {
  const raw = String(value?.action || value || 'NOOP').toUpperCase();
  const action = ['ADD', 'UPDATE', 'DELETE', 'NOOP'].includes(raw) ? raw : 'NOOP';
  return {
    action,
    reason: String(value?.reason || (action === 'NOOP' ? 'invalid_or_noop' : 'external')).slice(0, 80),
    similarity: clampScore(value?.similarity),
    targetKey: String(value?.targetKey || '').slice(0, 240),
  };
}

function buildItem(candidate, metadata, key, nowMs) {
  const sessionId = String(metadata.sessionId || candidate.subject || candidate.id);
  const blockers = Array.isArray(metadata.blockers) ? metadata.blockers.map(String).slice(0, 8) : [];
  const legacyNextSteps = Array.isArray(metadata.next_steps) ? metadata.next_steps : [];
  const nextSteps = (Array.isArray(metadata.nextSteps) ? metadata.nextSteps : legacyNextSteps).map(String).slice(0, 8);
  const terminalStatus = String(metadata.terminalStatus || metadata.role || '').slice(0, 40);
  const openWork = blockers.length > 0 || nextSteps.length > 0 || ['stopped_early', 'abort', 'error'].includes(terminalStatus);
  const item = {
    key,
    body: itemBody(metadata, candidate),
    status: 'active',
    terminalStatus,
    openWork,
    blockers,
    nextSteps,
    utility: Math.max(openWork ? 0.9 : 0.2, clampScore(candidate.importance ?? metadata.importance ?? 0.5)),
    createdAt: candidate.timestamp || new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (candidate.memory_type === 'coding_journal') item.sourceJournalIds = [sessionId];
  else item.sourceMemoryIds = [candidateIdentity(candidate)];
  return item;
}

function updateItem(existing, proposed, nowMs) {
  return {
    ...existing,
    body: proposed.body || existing.body,
    status: 'active',
    terminalStatus: proposed.terminalStatus,
    openWork: proposed.openWork,
    blockers: [...proposed.blockers],
    nextSteps: [...proposed.nextSteps],
    utility: proposed.utility,
    ...mergeBoundedSourceIds(existing, proposed, 'sourceJournalIds'),
    ...mergeBoundedSourceIds(existing, proposed, 'sourceMemoryIds'),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function mergeBoundedSourceIds(existing, proposed, field) {
  const incoming = [...new Set(Array.isArray(proposed[field]) ? proposed[field].map(String) : [])];
  const retained = [...new Set(Array.isArray(existing[field]) ? existing[field].map(String) : [])];
  const novel = incoming.filter((id) => !retained.includes(id));
  const all = [...retained, ...novel];
  const singular = field === 'sourceJournalIds' ? 'sourceJournal' : 'sourceMemory';
  const countKey = `${singular}IdCount`;
  const hashKey = `${field}Hash`;
  const truncatedKey = `${field}Truncated`;
  const previousCount = Math.max(retained.length, Number(existing[countKey]) || 0);
  return {
    [field]: all.slice(-MAX_SOURCE_IDS_PER_ITEM),
    [countKey]: previousCount + novel.length,
    [truncatedKey]: existing[truncatedKey] === true || all.length > MAX_SOURCE_IDS_PER_ITEM,
    [hashKey]: rollingHash(existing[hashKey], novel.length ? novel : retained),
  };
}

function emptySummaryMetadata(repoKey) {
  return {
    repoKey,
    items: [],
    itemsTotal: 0,
    itemsTruncated: false,
    itemsHash: '',
    sourceIds: [],
    sourceIdCount: 0,
    sourceIdsTruncated: false,
    sourceIdsHash: '',
  };
}

function addSummaryItem(metadata, item) {
  metadata.itemsTotal = Math.max(metadata.items.length, Number(metadata.itemsTotal) || 0) + 1;
  metadata.itemsHash = rollingHash(metadata.itemsHash, [item.key, item.body]);
  if (metadata.items.length < MAX_SUMMARY_ITEMS) {
    metadata.items.push(item);
    return { added: true, evicted: null };
  }
  const evictionIndex = selectSummaryEvictionIndex(metadata.items);
  const [evicted] = metadata.items.splice(evictionIndex, 1, item);
  metadata.itemsTruncated = true;
  metadata.itemsEvicted = Math.max(0, Number(metadata.itemsEvicted) || 0) + 1;
  metadata.itemsEvictionHash = rollingHash(metadata.itemsEvictionHash, [
    evicted?.key, evicted?.body, 'capacity_recency_utility',
  ]);
  metadata.lastEviction = {
    key: String(evicted?.key || '').slice(0, 240),
    reason: 'capacity_recency_utility',
    evictedAt: item.updatedAt || item.createdAt || '',
  };
  return { added: true, evicted };
}

function selectSummaryEvictionIndex(items) {
  let selected = 0;
  for (let index = 1; index < items.length; index += 1) {
    if (compareEvictionPriority(items[index], items[selected]) < 0) selected = index;
  }
  return selected;
}

function compareEvictionPriority(left, right) {
  const leftOpen = summaryItemHasOpenWork(left) ? 1 : 0;
  const rightOpen = summaryItemHasOpenWork(right) ? 1 : 0;
  if (leftOpen !== rightOpen) return leftOpen - rightOpen;
  const leftUtility = Number.isFinite(Number(left?.utility)) ? Number(left.utility) : defaultSummaryUtility(left);
  const rightUtility = Number.isFinite(Number(right?.utility)) ? Number(right.utility) : defaultSummaryUtility(right);
  if (leftUtility !== rightUtility) return leftUtility - rightUtility;
  const leftTime = String(left?.updatedAt || left?.createdAt || '');
  const rightTime = String(right?.updatedAt || right?.createdAt || '');
  return leftTime.localeCompare(rightTime) || String(left?.key || '').localeCompare(String(right?.key || ''));
}

function summaryItemHasOpenWork(item) {
  return item?.openWork === true
    || (Array.isArray(item?.blockers) && item.blockers.length > 0)
    || (Array.isArray(item?.nextSteps) && item.nextSteps.length > 0)
    || ['stopped_early', 'abort', 'error'].includes(String(item?.terminalStatus || ''));
}

function defaultSummaryUtility(item) {
  if (summaryItemHasOpenWork(item)) return 0.9;
  if (String(item?.terminalStatus || '') === 'done') return 0.2;
  return 0.5;
}

function recordSummarySource(metadata, sourceId) {
  const id = String(sourceId || '');
  if (!id) return;
  const retained = Array.isArray(metadata.sourceIds) ? metadata.sourceIds.map(String) : [];
  if (retained.includes(id)) return;
  metadata.sourceIdCount = Math.max(retained.length, Number(metadata.sourceIdCount) || 0) + 1;
  metadata.sourceIdsHash = rollingHash(metadata.sourceIdsHash, [id]);
  metadata.sourceIds = [...retained, id].slice(-MAX_SUMMARY_SOURCE_IDS);
  metadata.sourceIdsTruncated = metadata.sourceIdsTruncated === true || retained.length + 1 > MAX_SUMMARY_SOURCE_IDS;
}

function rollingHash(previous, values) {
  const hash = crypto.createHash('sha256');
  hash.update(String(previous || ''));
  for (const value of values) hash.update('\0').update(String(value || ''));
  return hash.digest('hex');
}

async function persistProjectSummary(brain, repoKey, staged, nowMs) {
  const patch = {
    content: renderSummary(staged.metadata),
    metadata: JSON.stringify(staged.metadata),
    timestamp: new Date(nowMs).toISOString(),
  };
  if (staged.summary?.id) return _write(brain, 'updateMemory', staged.summary.id, patch);
  const memory = {
    source: 'memda-consolidation',
    source_id: summarySourceId(repoKey),
    source_channel: repoKey,
    memory_type: 'project_memory_summary',
    direction: 'internal',
    subject: repoKey,
    importance: 0.8,
    ...patch,
  };
  let inserted = await _write(brain, 'insertMemory', memory);
  if (inserted?.id) return { id: inserted.id, ...memory };
  const concurrent = brain.getProjectMemorySummary(repoKey);
  if (concurrent?.id) return _write(brain, 'updateMemory', concurrent.id, patch);
  inserted = await _write(brain, 'insertMemory', memory);
  if (inserted?.id) return { id: inserted.id, ...memory };
  const refetched = brain.getProjectMemorySummary(repoKey);
  if (refetched?.id) return _write(brain, 'updateMemory', refetched.id, patch);
  throw new Error(`Project summary insert was deduplicated but could not be refetched for ${repoKey}`);
}

function itemBody(metadata, candidate) {
  const request = String(metadata.request || candidate.content || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const status = String(metadata.terminalStatus || metadata.role || candidate.memory_type || 'unknown').slice(0, 40);
  return `${status}: ${request}`.trim();
}

function consolidationKey(candidate, metadata) {
  const raw = metadata.trigger_hint || metadata.triggerHint || metadata.request
    || (Array.isArray(metadata.changedFiles) ? metadata.changedFiles.join(' ') : '')
    || (Array.isArray(metadata.changed_files) ? metadata.changed_files.join(' ') : '')
    || candidate.subject || candidate.id;
  return normalizeText(raw).slice(0, 240) || String(candidate.id);
}

function candidateIdentity(candidate) {
  return `${candidate.source || 'memory'}:${candidate.source_id || candidate.id}`;
}

function candidateRepoKey(candidate, metadata = parseMetadata(candidate?.metadata)) {
  const raw = String(metadata.repoKey || metadata.cwd || metadata.project || candidate?.source_channel || '').trim();
  if (!raw) return '';
  try { return require('../coding/repo-identity').canonicalRepoKey(raw); }
  catch { return raw; }
}

function lexicalTokens(value) {
  const stop = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'the', 'to', 'with', 'done', 'unknown', 'conversation']);
  return new Set(normalizeText(value).split(' ').filter((token) => token.length > 1 && !stop.has(token)));
}

function similarity(left, right) {
  const a = lexicalTokens(left);
  const b = lexicalTokens(right);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function findNearestTarget(nearest, proposedItem) {
  let best = null;
  for (const row of Array.isArray(nearest) ? nearest : []) {
    const metadata = parseSummaryMetadata(row.metadata, candidateRepoKey(row));
    for (const item of metadata.items) {
      if (item.status === 'archived') continue;
      const score = Math.max(
        similarity(item.key, proposedItem.key),
        similarity(item.body, proposedItem.body),
        similarity(`${item.key} ${item.body}`, `${proposedItem.key} ${proposedItem.body}`),
      );
      if (!best || score > best.similarity) best = { item, similarity: score, exact: item.key === proposedItem.key };
    }
  }
  return best;
}

function isContradiction(existingBody, proposedBody) {
  const existing = lexicalTokens(existingBody);
  const proposed = lexicalTokens(proposedBody);
  const negative = ['remove', 'delete', 'disable', 'drop', 'replace', 'stop'];
  const positive = ['keep', 'enable', 'retain', 'preserve', 'use'];
  return (negative.some((word) => proposed.has(word)) && positive.some((word) => existing.has(word)))
    || (positive.some((word) => proposed.has(word)) && negative.some((word) => existing.has(word)));
}

function completionEvidence(metadata) {
  const passedTests = (Array.isArray(metadata.testEvidence) ? metadata.testEvidence : [])
    .filter((entry) => entry && typeof entry === 'object' && entry.pass === true);
  const commits = Array.isArray(metadata.commits) ? metadata.commits : [];
  const values = [metadata.request, ...commits];
  for (const evidence of passedTests) {
    values.push(evidence.name, evidence.command, evidence.detail, evidence.summary);
  }
  return {
    credible: passedTests.length > 0 || commits.length > 0,
    text: values.filter(Boolean).join(' '),
  };
}

function stepResolvedByEvidence(step, evidenceText) {
  const wanted = lexicalTokens(step);
  const observed = lexicalTokens(evidenceText);
  if (!wanted.size || !observed.size) return false;
  let matched = 0;
  for (const token of wanted) if (observed.has(token)) matched += 1;
  return matched / wanted.size >= 0.67;
}

function clampScore(value) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0;
}

function decisionAudit(decision, candidate, nowMs) {
  return {
    action: decision.action,
    reason: decision.reason,
    similarity: Number(decision.similarity.toFixed(4)),
    candidateId: candidateIdentity(candidate),
    decidedAt: new Date(nowMs).toISOString(),
  };
}

function renderSummary(metadata) {
  const active = metadata.items.filter((item) => item.status !== 'archived');
  const lines = [`# Project memory — ${metadata.repoKey}`];
  for (const item of active) lines.push(`- ${item.body} [${(item.sourceJournalIds || []).join(', ')}]`);
  return lines.join('\n');
}

function parseSummaryMetadata(value, repoKey) {
  const parsed = parseMetadata(value);
  const items = Array.isArray(parsed.items) ? parsed.items.slice(0, MAX_SUMMARY_ITEMS).map((item) => ({ ...item })) : [];
  const derivedSourceIds = items.flatMap((item) => [
    ...(Array.isArray(item.sourceJournalIds) ? item.sourceJournalIds : []),
    ...(Array.isArray(item.sourceMemoryIds) ? item.sourceMemoryIds : []),
  ]).map(String);
  const sourceIds = [...new Set(Array.isArray(parsed.sourceIds) ? parsed.sourceIds.map(String) : derivedSourceIds)]
    .slice(-MAX_SUMMARY_SOURCE_IDS);
  return {
    ...emptySummaryMetadata(repoKey),
    ...parsed,
    repoKey,
    items,
    itemsTotal: Math.max(items.length, Number(parsed.itemsTotal) || 0),
    itemsTruncated: parsed.itemsTruncated === true || (Array.isArray(parsed.items) && parsed.items.length > MAX_SUMMARY_ITEMS),
    sourceIds,
    sourceIdCount: Math.max(sourceIds.length, Number(parsed.sourceIdCount) || 0),
    sourceIdsTruncated: parsed.sourceIdsTruncated === true || (Array.isArray(parsed.sourceIds) && parsed.sourceIds.length > MAX_SUMMARY_SOURCE_IDS),
  };
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function summarySourceId(repoKey) {
  return `project-memory-summary:${crypto.createHash('sha256').update(repoKey).digest('hex').slice(0, 24)}`;
}

function normalizeSet(value) {
  return value instanceof Set ? value : new Set(Array.isArray(value) ? value.map(String) : []);
}

function defaultBudgetGate(brain) {
  try {
    const result = require('../llm/provider-backpressure').shouldSkipLowPriorityLlmJob({
      jobName: 'memory-consolidation', brain,
    });
    return result?.skip ? { ok: false, reason: 'provider_budget_low', detail: result.reason } : { ok: true };
  } catch (error) {
    return { ok: false, reason: 'provider_budget_unknown', detail: error?.message || String(error) };
  }
}

function defaultLoadGate() {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  const load = Number(os.loadavg?.()[0]) || 0;
  const max = Math.max(2, cpus * 1.5);
  return load > max ? { ok: false, reason: 'system_load_high', load } : { ok: true, load };
}

async function defaultActiveSessionIds() {
  return require('./ctm-context-client').getActiveCodingSessionIds({}, { cooldownMs: 0 });
}

// createBrainLeaseStore's raw kv_store get/set/delete assume this
// process holds the brain read-write — true whenever a test injects options.store (its
// own in-memory fake, exercised by tests/memory-consolidation.test.js's synchronous
// heartbeat/interval assertions, which this branch preserves byte-for-byte) but NOT
// necessarily true for the real default store in a worker job (loops/consolidation's
// runMemoryConsolidation is the scheduler's 'memory.consolidation' job, which can run
// against a read-only brain). Route the DEFAULT store's acquire/renew/release through
// _createFileLeaseAsync (below) instead, which reaches the SAME kv_store row via
// brainWrite's custom-call dispatch. Callers always get back a lease object; only its
// acquire()/renew()/release() methods are (harmlessly) async in the default-store case.
function createFileLease(brain, options = {}) {
  if (options.store) return _createFileLeaseSync(brain, options);
  return _createFileLeaseAsync(brain, options);
}

// The ONE heartbeat setInterval shared by
// both startHeartbeat()s below (were two identical-shaped blocks, sync try/catch vs async
// .then()/.catch() — two recovery-timer surfaces instead of the one already registered).
// `renew` may return a plain boolean (sync path — must resolve with ZERO extra microtask
// hop, since tests/memory-consolidation.test.js's mock-timer assertions need the renewal
// to commit within the SAME tick() call) or a Promise<boolean> (async/brainWrite path);
// branching on `typeof result.then === 'function'` picks the right path without a
// Promise.resolve() wrapper. `onInvalid()` flags the lease invalid and nulls the caller's
// own `heartbeat` closure var so release()/a second startHeartbeat() see it stopped.
function _startLeaseHeartbeat(renew, heartbeatMs, onLost, onInvalid) {
  let handle = setInterval(() => {
    let result;
    try {
      result = renew();
    } catch (error) {
      onInvalid();
      clearInterval(handle);
      try { onLost(error); } catch { /* expected: onLost is a caller-supplied callback running inside a setInterval tick — a throw here would surface as an unhandled exception on the timer instead of reaching any caller; the lease is already marked invalid and the caller's next requireLease() check aborts the run regardless */ }
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then((ok) => {
        if (ok) return;
        onInvalid();
        clearInterval(handle);
        try { onLost(new Error('Lease token was lost during interval renewal')); } catch { /* expected: onLost is a caller-supplied callback running inside a setInterval tick — a throw here would surface as an unhandled exception on the timer, not to any caller; the lease is already marked invalid and the caller's next requireLease() check aborts the run regardless */ }
      }, (error) => {
        onInvalid();
        clearInterval(handle);
        try { onLost(error); } catch { /* expected: onLost is a caller-supplied callback running inside a setInterval tick — a throw here would surface as an unhandled exception on the timer instead of reaching any caller; the lease is already marked invalid and the caller's next requireLease() check aborts the run regardless */ }
      });
      return;
    }
    if (result) return;
    onInvalid();
    clearInterval(handle);
    try { onLost(new Error('Lease token was lost during interval renewal')); } catch { /* expected: onLost is a caller-supplied callback running inside a setInterval tick — a throw here would surface as an unhandled exception on the timer, not to any caller; the lease is already marked invalid and the caller's next requireLease() check aborts the run regardless */ }
  }, heartbeatMs);
  handle.unref?.();
  return handle;
}

// Only ever reached with an injected options.store (the dispatcher above routes the
// no-store default to _createFileLeaseAsync instead) — test doubles
// (tests/memory-consolidation.test.js) inject their own in-memory store here.
function _createFileLeaseSync(brain, options = {}) {
  const store = options.store;
  const now = options.now || Date.now;
  const pid = Number(options.pid ?? process.pid);
  const makeToken = options.token || crypto.randomUUID;
  const isProcessAlive = options.isProcessAlive || processIsAlive;
  const ttlMs = Math.max(20, Number(options.ttlMs) || 10 * 60 * 1000);
  const heartbeatMs = Math.max(5, Math.min(Math.floor(ttlMs / 2), Number(options.heartbeatMs) || Math.floor(ttlMs / 3)));
  return {
    acquire() {
      const token = String(makeToken());
      const acquiredAtMs = Number(now());
      const leaseValue = {
        pid,
        token,
        ttlMs,
        acquiredAt: new Date(acquiredAtMs).toISOString(),
        expiresAt: new Date(acquiredAtMs + ttlMs).toISOString(),
      };
      const outcome = store.transact(() => {
        const current = parseLease(store.get(LEASE_KEY));
        const expiry = Date.parse(current?.expiresAt || current?.expires || '');
        const expiryGraceMs = current?.renewedAt ? Math.max(0, Number(current.ttlMs) || ttlMs) * 4 : 0;
        const live = current?.token
          && Number.isFinite(expiry)
          && expiry + expiryGraceMs > acquiredAtMs
          && isProcessAlive(Number(current.pid));
        if (live) return { acquired: false, owner: current };
        store.set(LEASE_KEY, JSON.stringify(leaseValue));
        return { acquired: true, reclaimed: Boolean(current?.token) };
      });
      if (!outcome.acquired) return { acquired: false, owner: outcome.owner, leaseKey: LEASE_KEY };
      let valid = true;
      let heartbeat = null;
      const renew = () => store.transact(() => {
        const current = parseLease(store.get(LEASE_KEY));
        if (!current || current.token !== token) {
          valid = false;
          return false;
        }
        const renewedAtMs = Number(now());
        const renewed = {
          ...current,
          renewedAt: new Date(renewedAtMs).toISOString(),
          expiresAt: new Date(renewedAtMs + ttlMs).toISOString(),
        };
        store.set(LEASE_KEY, JSON.stringify(renewed));
        return true;
      });
      return {
        acquired: true,
        reclaimed: outcome.reclaimed,
        lease: leaseValue,
        heartbeatMs,
        renew,
        isValid: () => valid,
        startHeartbeat(onLost = () => {}) {
          if (heartbeat) return () => { clearInterval(heartbeat); heartbeat = null; };
          try {
            if (!renew()) {
              try { onLost(new Error('Lease token was lost during initial renewal')); } catch { /* expected: onLost is a caller-supplied callback; a throw from it must not escape startHeartbeat, which would turn "lease lost" into an exception at the acquisition site instead of the no-op stop function returned below */ }
              return () => {};
            }
          } catch (error) {
            valid = false;
            try { onLost(error); } catch { /* expected: onLost is a caller-supplied callback; `valid` is already false so the run aborts via requireLease() regardless, and a throw from the callback must not escape startHeartbeat */ }
            return () => {};
          }
          heartbeat = _startLeaseHeartbeat(renew, heartbeatMs, onLost, () => { valid = false; heartbeat = null; });
          return () => {
            if (heartbeat) clearInterval(heartbeat);
            heartbeat = null;
          };
        },
        release() {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = null;
          return store.transact(() => {
            const current = parseLease(store.get(LEASE_KEY));
            if (!current || current.token !== token) {
              valid = false;
              return false;
            }
            store.delete(LEASE_KEY);
            valid = false;
            return true;
          });
        },
      };
    },
  };
}

// The default (no options.store) lease provider. acquire/renew each
// route through brainWrite's custom-call dispatch (loops/brain-custom-writes.js's
// consolidationLeaseAcquire/Renew/Release) — direct when this process holds the brain
// read-write, via the brain owner otherwise. Every decision (expiry/grace/liveness) that
// createBrainLeaseStore's synchronous acquire() made locally now happens INSIDE that
// custom-write call (get-then-decide-then-set/delete in one atomic transaction, on
// whichever process executes it), not here — this factory only owns the token/ttl
// bookkeeping and the heartbeat timer.
function _createFileLeaseAsync(brain, options = {}) {
  const { brainWrite } = require('../loops/brain-write');
  const now = options.now || Date.now;
  const pid = Number(options.pid ?? process.pid);
  const makeToken = options.token || crypto.randomUUID;
  const ttlMs = Math.max(20, Number(options.ttlMs) || 10 * 60 * 1000);
  const heartbeatMs = Math.max(5, Math.min(Math.floor(ttlMs / 2), Number(options.heartbeatMs) || Math.floor(ttlMs / 3)));
  return {
    async acquire() {
      const token = String(makeToken());
      const nowMs = Number(now());
      const outcome = await brainWrite('consolidationLeaseAcquire', { pid, token, ttlMs, nowMs });
      if (!outcome.acquired) return { acquired: false, owner: outcome.owner, leaseKey: LEASE_KEY };
      let valid = true;
      let heartbeat = null;
      const renew = async () => {
        const result = await brainWrite('consolidationLeaseRenew', { token, ttlMs, nowMs: Number(now()) });
        if (!result.renewed) valid = false;
        return result.renewed;
      };
      return {
        acquired: true,
        reclaimed: outcome.reclaimed,
        lease: outcome.lease,
        heartbeatMs,
        renew,
        isValid: () => valid,
        startHeartbeat(onLost = () => {}) {
          if (heartbeat) return () => { clearInterval(heartbeat); heartbeat = null; };
          renew().then((ok) => {
            if (ok) return;
            try { onLost(new Error('Lease token was lost during initial renewal')); } catch { /* expected: onLost is a caller-supplied callback; a throw from it must not escape startHeartbeat, which would turn "lease lost" into an exception at the acquisition site instead of the no-op stop function returned below */ }
          }).catch((error) => {
            valid = false;
            try { onLost(error); } catch { /* expected: onLost is a caller-supplied callback; `valid` is already false so the run aborts via requireLease() regardless, and a throw from the callback must not escape startHeartbeat */ }
          });
          heartbeat = _startLeaseHeartbeat(renew, heartbeatMs, onLost, () => { valid = false; heartbeat = null; });
          return () => {
            if (heartbeat) clearInterval(heartbeat);
            heartbeat = null;
          };
        },
        async release() {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = null;
          const result = await brainWrite('consolidationLeaseRelease', { token });
          valid = false;
          return result.released;
        },
      };
    },
  };
}

function parseLease(value) {
  try {
    const parsed = JSON.parse(value || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

module.exports = {
  LEASE_KEY,
  MAX_SOURCE_IDS_PER_ITEM,
  MAX_SUMMARY_ITEMS,
  MAX_SUMMARY_SOURCE_IDS,
  STALE_AFTER_MS,
  createFileLease,
  defaultDecision,
  runMemoryConsolidation,
  summarySourceId,
};
