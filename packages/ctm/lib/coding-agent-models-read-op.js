'use strict';

const { MAX_AGENT_MODEL_ITEMS } = require('./coding-agent-models-read-limit');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

function resolveAgentModelsRead(payload = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (items.length > MAX_AGENT_MODEL_ITEMS) {
    const error = new Error(`resolveAgentModels accepts at most ${MAX_AGENT_MODEL_ITEMS} items`);
    error.code = 'CTM_READ_POOL_PAGE_TOO_LARGE';
    throw error;
  }
  const homeDir = payload.homeDir || homeDirectory();
  const nativeItems = [];
  const nativeIndexes = [];
  items.forEach((it, index) => {
    if (it?.owner) {
      nativeItems.push(it);
      nativeIndexes.push(index);
    } else if (it?.agentType === 'opencode') {
      const providerSessionId = typeof it.providerSessionId === 'string' ? it.providerSessionId
        : typeof it.sessionId === 'string' ? it.sessionId : '';
      if (providerSessionId.trim()) {
        nativeItems.push({
          ...it,
          owner: {
            ctmSessionId: typeof it.ctmSessionId === 'string' && it.ctmSessionId ? it.ctmSessionId : String(it.id || ''),
            agentType: 'opencode', providerSessionId: providerSessionId.trim(),
            processGeneration: Number.isSafeInteger(it.processGeneration) && it.processGeneration >= 0 ? it.processGeneration : 0,
          },
        });
        nativeIndexes.push(index);
      }
    }
  });
  const nativeResults = nativeItems.length
    ? require('../workers/read-pool-model-collector').collectNativeModelObservations(nativeItems, { homeDir })
    : [];
  const nativeByIndex = new Map(nativeIndexes.map((index, offset) => [index, nativeResults[offset]]));
  const mod = require('./coding-agent-models');
  return items.map((it, index) => {
    const out = { id: it?.id ?? null };
    try {
      if (nativeByIndex.has(index)) return { ...nativeByIndex.get(index), id: it.id };
      if (it?.agentType === 'opencode') return { id: it.id, owner: null, observations: [], reason: 'session_id_required', sourceRevision: null };
      if (it.agentType === 'claude') {
        // Legacy callers keep the transcript-only compatibility shape. Native owner descriptors
        // above use typed observations and never consult the legacy model presenter.
        out.modelTruth = mod.getClaudeSessionModelTruth({ jsonlPath: it.claudeJsonlPath });
        out.modelName = out.modelTruth.resolved || null;
      } else if (it.agentType === 'codex') {
        const truth = it.codexThreadId ? mod.getCodexThreadModelTruth(it.codexThreadId, homeDir) : null;
        out.modelName = truth?.model_id || null;
        out.modelSource = truth?.model_source || null;
        out.modelObservedAt = truth?.model_observed_at || 0;
        if (it.codexThreadId) {
          const turnContextReader = require('./codex-turn-context');
          const turn = turnContextReader.getCodexLastTurnContext(it.codexThreadId, homeDir,
            it.wantTurnContext ? { capBytes: turnContextReader.SCAN_CAP_BYTES } : {});
          out.modelEffort = (turn && turn.effort) || '';
          if (it.wantTurnContext) out.turnContext = turn;
        }
        if (!it.codexThreadId) out.reason = 'no_thread_id';
        if (it.wantCodexTitle && it.codexThreadId) out.codexTitle = mod.getCodexThreadAgentName(it.codexThreadId, homeDir) || null;
      }
    } catch (error) {
      out.error = typeof error?.message === 'string' ? error.message.slice(0, 256) : 'Model data could not be read';
      out.errorCode = typeof error?.code === 'string' ? error.code.slice(0, 64) : 'READ_ERROR';
    }
    return out;
  });
}

module.exports = { resolveAgentModelsRead, MAX_AGENT_MODEL_ITEMS };
