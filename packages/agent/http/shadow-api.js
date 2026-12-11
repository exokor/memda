'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the shadow-training route family
// (/api/memda/shadow/scoreboard, /shadow/stats, /shadow/comparisons,
// /training/export, /training/status, /training/start). Contiguous in the
// original file (sandwiched between GET /api/memda/config and PUT
// /api/memda/config, which stay in api-memda.js). Deps threaded as
// parameters, same pattern as http/knowledge-api.js — no circular require back
// onto api-memda.js. All relative `require('./eval/...')` calls are
// rewritten to `../eval/...` — this file lives one directory deeper than
// api-memda.js — and the runtime helpers themselves are re-pointed at the
// canonical `../runtime/evaluation/...` modules.
const { jsonResponse } = require('./api-utils');
const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir.js');

// MEMDA_DATA_DIR first (memda's own override), then the canonical resolver for
// the HOME-based default.
function _resolveDataDir() {
  return strFlag('MEMDA_DATA_DIR', '') || getDataDir();
}

function handleShadowApi(req, res, url, deps) {
  const {
    apiRead,
    brain,
    errorSink,
    fsp,
    ownerClient,
    readBrain,
    respondWithApiRead,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/shadow/scoreboard — aggregated scores by model+task via aggregator
  if (p === '/api/memda/shadow/scoreboard' && m === 'GET') {
    (async () => {
      try {
        const { updateAllModelTaskScores } = require('../runtime/evaluation/aggregator');
        const result = await updateAllModelTaskScores(brain);
        jsonResponse(res, { data: result });
      } catch (e) {
        jsonResponse(res, { data: { updated: 0, pairs: [] }, error: e.message });
      }
    })();
    return true;
  }

  // GET /api/memda/shadow/stats — shadow training pipeline stats
  if (p === '/api/memda/shadow/stats' && m === 'GET') {
    (async () => {
    try {
      const shadow = await apiRead('shadowStats', {}, { heavy: true });
      const { totalResults, evaluatedResults, avgScore, byModel, byTaskType, promotionCandidates, modelScores } = shadow;

      // Source breakdown — use harvest_state watermarks to get replay counts
      const replayStats = {};
      for (const hs of shadow.harvestStates || []) {
        replayStats[hs.source] = {
          totalProcessed: hs.total_harvested || 0,
          lastProcessedAt: hs.last_processed_at,
          updatedAt: hs.updated_at,
        };
      }

      // Harvest progress — total CTM sessions vs processed
      let harvestProgress = null;
      try {
        const { getPromptExecutionStats } = require('../memory/ctm-prompt-executions-client');
        const stats = await getPromptExecutionStats({ timeoutMs: 1000 });
        const singleReplayed = (replayStats['ctm-replay']?.totalProcessed) || 0;
        const multiReplayed = (replayStats['ctm-replay-mt']?.totalProcessed) || 0;

        harvestProgress = {
          totalSessions: stats.totalSessions || 0,
          totalPairs: stats.totalPairs || 0,
          multiTurnSessions: stats.multiTurnSessions || 0,
          singleTurnReplayed: singleReplayed,
          multiTurnReplayed: multiReplayed,
          totalReplayed: singleReplayed + multiReplayed,
          source: 'ctm-api',
        };
      } catch (e) {
        harvestProgress = { source: 'ctm-api', unavailable: true, error: e.message };
      }

      // Recent results — last 5 shadow results for sample browser
      const recentResults = shadow.recentResults || [];

      jsonResponse(res, { data: {
        totalResults, evaluatedResults,
        avgScore: avgScore != null ? Math.round(avgScore * 1000) / 1000 : null,
        byModel, byTaskType, promotionCandidates, modelScores,
        replayStats, harvestProgress, recentResults,
      } });
    } catch (e) {
      jsonResponse(res, { data: {
        totalResults: 0, evaluatedResults: 0, avgScore: null,
        byModel: [], byTaskType: [], promotionCandidates: [], modelScores: [],
        replayStats: {}, harvestProgress: null, recentResults: [],
      } });
    }
    })();
    return true;
  }

  // GET /api/memda/shadow/comparisons — paginated side-by-side comparison viewer
  if (p === '/api/memda/shadow/comparisons' && m === 'GET') {
    apiRead('shadowComparisons', {
      page: url.searchParams.get('page'),
      limit: url.searchParams.get('limit'),
      taskType: url.searchParams.get('task_type'),
    }, { heavy: true })
      .then(data => jsonResponse(res, { data }))
      .catch(error => jsonResponse(res, { data: { results: [], total: 0, page: 1, pageSize: 10 }, error: error.message }));
    return true;
  }

  // POST /api/memda/training/export — export training data to JSONL
  if (p === '/api/memda/training/export' && m === 'POST') {
    (async () => {
      try {
        const path = require('path');
        const { exportTrainingData, exportHarvestedData } = require('../runtime/evaluation/exporter');
        const dataDir = _resolveDataDir();
        const harvestDir = path.join(dataDir, 'training', 'harvested');
        const outputDir = path.join(dataDir, 'training');
        await fsp.mkdir(outputDir, { recursive: true });
        const timestamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
        const outputPath = path.join(outputDir, `training-${timestamp}.jsonl`);

        const brainResult = await exportTrainingData({ brain, outputPath });
        let harvestResult = { samples: [], stats: { total: 0 } };
        try {
          await fsp.access(harvestDir);
          harvestResult = await exportHarvestedData({ harvestDir, outputPath, minQuality: 0.6 });
        } catch { /* expected: fs.access of the harvest dir — ENOENT when no harvested samples were collected yet; the export continues with brain samples only and harvestResult.stats.total stays 0 */ }

        const totalCount = (brainResult.stats?.total || 0) + (harvestResult.stats?.total || 0);
        jsonResponse(res, { data: { path: outputPath, count: totalCount, brainStats: brainResult.stats, harvestStats: harvestResult.stats } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  // GET /api/memda/training/status — fine-tune job status
  if (p === '/api/memda/training/status' && m === 'GET') {
    try {
      return respondWithApiRead(res, Promise.resolve(readBrain('getTrainingRuns', [{ limit: 10 }])).then(runs => ({ data: { runs } })));
    } catch (e) {
      return jsonResponse(res, { data: { runs: [] }, error: e.message }), true;
    }
  }

  // POST /api/memda/training/start — start a fine-tuning job
  if (p === '/api/memda/training/start' && m === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const baseModel = data.baseModel || 'gemma4-4b';
        const dataPath = data.dataPath;

        if (!dataPath) {
          return jsonResponse(res, { error: 'dataPath is required' }, 400), true;
        }

        const path = require('path');

        // Validate dataPath to prevent path traversal — must be under the data directory
        const dataDir0 = _resolveDataDir();
        const resolvedDataPath = path.resolve(dataPath);
        if (!resolvedDataPath.startsWith(path.resolve(dataDir0) + path.sep) && resolvedDataPath !== path.resolve(dataDir0)) {
          return jsonResponse(res, { error: 'dataPath must be within the Memda data directory' }, 403), true;
        }
        const { trainModel, SUPPORTED_BASES } = require('../runtime/evaluation/trainer');

        if (!SUPPORTED_BASES[baseModel]) {
          return jsonResponse(res, { error: `Unsupported model: ${baseModel}. Supported: ${Object.keys(SUPPORTED_BASES).join(', ')}` }, 400), true;
        }

        const dataDir = _resolveDataDir();
        const started = await ownerClient().startTrainingRun({
          baseModel,
          dataPath,
          sampleCount: data.sampleCount || null,
          hyperparams: data.hyperparams || null,
        });
        const { runId, modelName } = started;
        const outputDir = path.join(dataDir, 'training', 'models', modelName);

        // Start training in background (fire-and-forget)
        const startTime = Date.now();
        trainModel({
          baseModel,
          dataPath,
          outputDir,
          outputName: modelName,
          hyperparams: data.hyperparams,
          onProgress: (prog) => {
            // Could broadcast via WebSocket in future
            console.log(`[training] ${prog.stage}: ${prog.message} (${prog.progress}%)`);
          },
        }).then(async result => {
          await writeBrain('updateTrainingRun', [runId, {
            status: result.success ? 'completed' : 'failed',
            finalLoss: result.metrics?.finalLoss || null,
            durationMs: Date.now() - startTime,
            completedAt: new Date().toISOString(),
          }]);
          if (result.success) {
            console.log(`[training] Completed: ${modelName} (loss: ${result.metrics?.finalLoss})`);
            // Add the fine-tuned model to shadow config
            // so it gets evaluated alongside the base model on next replay cycle
            try {
              const cfgPath = path.join(__dirname, '..', 'memda-config.json');
              const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
              const shadowModels = cfg.shadow?.models || [];
              // Add the fine-tuned model if not already present
              if (!shadowModels.find(m => m.model === modelName)) {
                shadowModels.push({ model: modelName, provider: 'ollama', weight: 1.0 });
                cfg.shadow.models = shadowModels;
                await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
                console.log(`[training] Auto-added ${modelName} to shadow config for evaluation`);
              }
            } catch (autoErr) {
              console.error('[training] Failed to auto-add to shadow config:', autoErr.message);
            }
          } else {
            console.error(`[training] Failed: ${result.error}`);
          }
        }).catch(async err => {
          await writeBrain('updateTrainingRun', [runId, {
            status: 'failed',
            durationMs: Date.now() - startTime,
            completedAt: new Date().toISOString(),
          }]).catch((error) => errorSink.report('api-memda', 'training_run_mark_failed', error));
          console.error(`[training] Error: ${err.message}`);
        });

        jsonResponse(res, { data: { runId, modelName, baseModel, status: 'active' } });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 400);
      }
    });
    return true;
  }

  return false;
}

module.exports = { handleShadowApi };
