'use strict';

// The daemon deliberately advances only one durable backfill phase per worker
// request. Row/batch cursors remain owned by backfill.js; this state only
// records which existing cursor-driven phase is eligible next.
const PHASES = ['noise', 'classify', 'embed', 'knowledge', 'entity', 'index', 'completion'];
const SCHEMA_VERSION = 1;

function inertDoneResult() {
  return {
    classified: 0, embedded: 0, embeddedKnowledge: 0, entityLinked: 0, indexed: 0,
    noiseStripped: 0, done: true, unembedded: 0, embedFailed: 0,
    failures: { index_writes: 0 },
  };
}

function classifyMemory(mem) {
  const content = (mem.content || '').toLowerCase();
  const channel = (mem.source_channel || '').toLowerCase();
  let domain = 'work';
  let topic = null;
  if (channel.includes('random') || channel.includes('fun') || channel.includes('social')) domain = 'social';
  else if (channel.includes('personal') || channel.includes('health') || channel.includes('fitness')) domain = 'personal';
  else if (channel.includes('ops') || channel.includes('infra') || channel.includes('devops') || channel.includes('sre') || channel.includes('engineering') || channel.startsWith('eng-')) domain = 'technical';
  else if (channel.includes('admin') || channel.includes('hr') || channel.includes('finance') || channel.includes('legal')) domain = 'admin';
  const domains = [
    [/\b(deploy|ci|pipeline|docker|kubernetes|terraform|git|commit|merge|branch|bug|error|crash|api|endpoint|database|sql|redis|cache|server|node|python|react|test|lint|postgres|mysql|sqlite|migration|build|release|infra|monitor|alert|incident|outage|auth|security)\b/, 'technical'],
    [/\b(family|vacation|travel|health|gym|workout|hobby|celebration|weekend plan|day off)\b/, 'personal'],
    [/\b(lunch|coffee|happy hour|congrats|welcome|goodbye|farewell|thank you|great job|shoutout)\b/, 'social'],
    [/\b(meeting|calendar|schedule|reminder|todo|task|deadline|review|standup|1:1|one-on-one|okr|goal|budget)\b/, 'admin'],
  ];
  for (const [pattern, value] of domains) if (pattern.test(content)) { domain = value; break; }
  const topics = [
    [/\b(deploy|deployment|ship|release|rollback)\b/, 'deployment'], [/\b(ci|pipeline|build|github.actions|jenkins)\b/, 'ci-pipeline'], [/\b(auth|authentication|login|oauth|sso|jwt)\b/, 'auth'], [/\b(database|sql|postgres|mysql|sqlite|migration)\b/, 'database'], [/\b(hiring|interview|candidate|recruit|onboard)\b/, 'hiring'], [/\b(review|feedback|perf|performance.review|promotion)\b/, 'performance'], [/\b(incident|outage|page|alert|oncall|on-call)\b/, 'incidents'], [/\b(docker|container|kubernetes|k8s|helm)\b/, 'infrastructure'], [/\b(test|testing|unit.test|e2e|coverage)\b/, 'testing'], [/\b(api|endpoint|rest|graphql|grpc)\b/, 'api'], [/\b(slack|channel|message|thread)\b/, 'slack'], [/\b(memda|brain)\b/, 'memda'], [/\b(budget|cost|billing|expense|invoice)\b/, 'finance'], [/\b(meeting|standup|sync|1:1|retro)\b/, 'meetings'], [/\b(design|ui|ux|figma|mockup|prototype)\b/, 'design'], [/\b(security|vuln|cve|patch|encrypt)\b/, 'security'], [/\b(monitor|metric|dashboard|grafana|datadog)\b/, 'observability'],
  ];
  for (const [pattern, value] of topics) if (pattern.test(content)) { topic = value; break; }
  return { domain, topic: topic || (channel ? channel.replace(/^#/, '').slice(0, 50) : null) };
}

function parseState(raw, modelGeneration) {
  try {
    const parsed = JSON.parse(raw || '');
    if (parsed?.schemaVersion === SCHEMA_VERSION && PHASES.includes(parsed.phase)
      && parsed.modelGeneration === modelGeneration) return parsed;
  } catch {
    // Expected: malformed or obsolete phase state restarts at noise; batch cursors remain durable.
  }
  return { schemaVersion: SCHEMA_VERSION, phase: 'noise', modelGeneration };
}

function hasPendingFrontier(brain, frontiers) {
  try {
    return frontiers.some(([table, where, id, cursor]) => brain.getDb()
      .prepare(`SELECT 1 FROM ${table} WHERE ${where} AND ${id} > ? LIMIT 1`)
      .get(brain.getKv(cursor) || '0'));
  } catch { return true; }
}

function nextPhase(phase) {
  return PHASES[(PHASES.indexOf(phase) + 1) % PHASES.length];
}

function processed(result) {
  return result.classified + result.embedded + result.embeddedKnowledge + result.entityLinked
    + result.indexed + result.noiseStripped;
}

async function runSlicedPhase({ budget, getState, setState, modelGeneration, abortIfRequested, result, operations }) {
  // `phaseBudget` is intentionally an explicit daemon contract. The current
  // scheduler passes 1; accepting a higher value keeps the helper honest for
  // direct diagnostics without changing legacy runOnce semantics.
  const limit = Math.max(1, Math.trunc(Number(budget) || 1));
  const rawState = getState();
  const currentModel = modelGeneration();
  let state = parseState(rawState, currentModel);
  let parsed;
  try { parsed = JSON.parse(rawState || ''); } catch {
    // Expected: malformed/obsolete state cannot select a phase, so retain cursors and fall back to noise.
  }
  if (parsed?.schemaVersion === SCHEMA_VERSION && parsed.modelGeneration !== currentModel) {
    await arguments[0].onModelGenerationChanged?.(parsed.modelGeneration, currentModel);
    state = { schemaVersion: SCHEMA_VERSION, phase: 'noise', modelGeneration: currentModel };
  }
  let lastPhase = state.phase;
  for (let used = 0; used < limit; used += 1) {
    abortIfRequested();
    lastPhase = state.phase;
    let outcome;
    try { outcome = await operations[lastPhase](); } catch (error) {
      // D-9: a throwing phase still rotates so one bad phase cannot starve index/completion.
      await setState({ schemaVersion: SCHEMA_VERSION, phase: nextPhase(lastPhase), modelGeneration: modelGeneration() });
      throw error;
    }
    abortIfRequested();
    if (outcome?.advance === false) {
      return {
        ...result, phase: lastPhase, hasMore: true, continuation: true, processed: processed(result),
      };
    }
    if (lastPhase === 'completion' && outcome?.done) {
      return {
        ...result, phase: lastPhase, hasMore: false, continuation: false, processed: processed(result),
      };
    }
    state = { schemaVersion: SCHEMA_VERSION, phase: nextPhase(lastPhase), modelGeneration: modelGeneration() };
    abortIfRequested();
    await setState(state);
  }
  return {
    ...result, phase: lastPhase, hasMore: true, continuation: true, processed: processed(result),
  };
}

async function noiseStripBatch({ brain, stripNoise, retryWrite, brainWrite, setKv, cursorKey, doneKey, batchSize, abortIfRequested }, opts = {}) {
  opts.abortIfRequested?.();
  if (brain.getKv(doneKey) === '1') return 0;
  const batch = brain.getDb().prepare(
    'SELECT id, content FROM memories WHERE id > ? ORDER BY id ASC LIMIT ?'
  ).all(brain.getKv(cursorKey) || '0', batchSize);
  if (batch.length === 0) { opts.abortIfRequested?.(); await setKv('backfill-noise-done', doneKey, '1'); return 0; }
  const changed = [];
  for (const memory of batch) {
    if (!memory.content || memory.content.length <= 50 || !memory.content.includes('<system-reminder>')) continue;
    const cleaned = stripNoise(memory.content);
    if (cleaned !== memory.content) changed.push({ id: memory.id, cleaned });
  }
  const write = await retryWrite('backfill-noise', () => brainWrite('backfillStripNoiseBatch', changed));
  for (const id of write.strippedIds || []) brain.mirrorMemoryToShadow?.(id);
  opts.abortIfRequested?.();
  await setKv('backfill-noise-cursor', cursorKey, batch[batch.length - 1].id);
  if (batch.length < batchSize) { opts.abortIfRequested?.(); await setKv('backfill-noise-done', doneKey, '1'); }
  return write.stripped || 0;
}

async function runSlicedBackfill(opts, deps) {
  const result = {
    classified: 0, embedded: 0, embeddedKnowledge: 0, entityLinked: 0, indexed: 0, noiseStripped: 0,
    done: false, unembedded: 0, embedFailed: 0, failures: { index_writes: 0 },
  };
  if (await deps.doneGuard()) return { ...await deps.inertDoneResult(), phase: 'completion', hasMore: false, continuation: false, processed: 0 };
  return runSlicedPhase({
    budget: opts.phaseBudget, getState: deps.getState, setState: deps.setState,
    modelGeneration: deps.modelGeneration, abortIfRequested: deps.abortIfRequested,
    onModelGenerationChanged: deps.onModelGenerationChanged, result,
    operations: deps.operations(opts, result),
  });
}

module.exports = { PHASES, SCHEMA_VERSION, classifyMemory, hasPendingFrontier, inertDoneResult, parseState, runSlicedPhase, runSlicedBackfill, noiseStripBatch };
