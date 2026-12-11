'use strict';

// Local (ollama) model residency policy for BACKGROUND/TIMER callers.
//
// Ollama's `keep_alive` request field controls how long a model stays loaded
// in VRAM after a request completes (default '5m'; '0' unloads immediately).
// It is a PER-REQUEST field, not global state — every caller that omits it
// gets ollama's 5-minute default, which is fine for an interactive chat but
// wrong for machinery that ticks every 30-120s forever: each tick re-arms a
// fresh 5-minute window, so the model (e.g. nomic-embed-text, 370MB GPU)
// never has a chance to unload between ticks even when there is nothing to
// do that tick.
//
// IMPORTANT: this constant is for TIMER/BATCH callers ONLY (think loop,
// backfill loop, eval/training evaluators, batch embedding indexing).
// Interactive/foreground paths (chat, live search-as-you-type queries) must
// keep ollama's own default ('5m', i.e. omit the field / pass nothing) so a
// user actively working doesn't pay a reload latency between keystrokes.
const { strFlag, boolFlag } = require('./env-flags');

// A busy drain (backfill sweeping a backlog, or think processing many
// pending memories) issues calls seconds apart, well inside this window, so
// the model stays warm-by-use for the whole drain. Once the drain goes
// quiet, the model is free to unload within ~2 minutes instead of being
// pinned by every subsequent no-op tick re-arming ollama's 5-minute default.
const BACKGROUND_KEEP_ALIVE = strFlag('MEMDA_OLLAMA_BACKGROUND_KEEP_ALIVE', '2m');

// --- Sustained REAL memory pressure unloads resident local models ---------------------
//
// Consumes packages/agent/lib/host-pressure.js's existing
// sampler (level: 'ok'|'soft'|'hard'|'critical', pageoutSustainedSamples: consecutive
// samples with pageouts actively growing) — no new sampler needed. "Sustained real pressure"
// is level >= the 'soft' rung (host-pressure.js's own warn-equivalent — it is already the
// first rung above 'ok') AND pageoutSustainedSamples >= 1 for that same sample. Swap
// percentage is deliberately never read here — even though host-pressure.js's own level
// classification may have used it upstream, this module never inspects sample.swapUsedPct,
// and the unload is never triggered by swap% alone.
const LEVEL_RANK = { ok: 0, soft: 1, hard: 2, critical: 3 };
const WARN_RANK = LEVEL_RANK.soft;

function _levelRank(level) {
  return LEVEL_RANK[String(level || 'ok')] ?? 0;
}

function _isQualifyingSample(sample) {
  if (!sample) return false;
  const rank = _levelRank(sample.level);
  const sustained = Number(sample.pageoutSustainedSamples) || 0;
  return rank >= WARN_RANK && sustained >= 1;
}

/**
 * Sustained-pressure local-model unloader. Consecutive qualifying samples (level >= warn AND
 * sustained pageouts) latch a single unloadAll() per pressure episode; a call in flight at
 * trigger time defers the unload to the next qualifying sample rather than losing the
 * episode; a sample that drops back below warn ends the episode and re-arms.
 *
 * @param {object} deps
 * @param {() => object} deps.getPressure - unused by onPressureSample directly (samples are
 *   pushed in), kept for symmetry/DI convenience of callers that want a single object to wire.
 * @param {() => boolean} deps.isLocalCallInFlight
 * @param {() => Promise<{unloaded: Array, freedBytes: number}>} deps.unloadAll
 * @param {boolean} [deps.enabled]
 * @param {number} [deps.minSamples]
 * @param {(...args: any[]) => void} [deps.log]
 */
function createPressureUnloader({
  getPressure,
  isLocalCallInFlight,
  unloadAll,
  enabled = boolFlag('MEMDA_LOCAL_MODEL_PRESSURE_UNLOAD', true),
  minSamples = 3,
  log = console.log,
} = {}) {
  let consecutiveQualifying = 0;
  let armed = true; // false once an unload has fired for the current episode
  let unloadedThisEpisode = false;
  let pendingTrigger = false; // hit minSamples but isLocalCallInFlight() was true

  function _state() {
    return {
      consecutiveQualifying,
      armed,
      unloadedThisEpisode,
      pendingTrigger,
      enabled,
      minSamples,
    };
  }

  async function _fireUnload(sample) {
    pendingTrigger = false;
    unloadedThisEpisode = true;
    armed = false;
    try {
      const result = await unloadAll();
      const names = (result?.unloaded || []).map((u) => u.name).filter(Boolean);
      const freedBytes = result?.freedBytes || 0;
      log(`[local-model-policy] pressure-unload fired (level=${sample?.level}, ` +
        `pageoutSustainedSamples=${sample?.pageoutSustainedSamples}, ` +
        `models=${names.length ? names.join(',') : 'none'}, freedBytes=${freedBytes})`);
    } catch (err) {
      log(`[local-model-policy] pressure-unload failed: ${String(err?.message || err).slice(0, 160)}`);
      // Leave armed=false / unloadedThisEpisode=true — we do not retry mid-episode on error;
      // the episode still ends normally on the next sub-warn sample.
    }
  }

  function onPressureSample(sample) {
    if (!enabled) return;

    if (!_isQualifyingSample(sample)) {
      if (consecutiveQualifying > 0 || unloadedThisEpisode || !armed) {
        log(`[local-model-policy] pressure episode re-armed (level=${sample?.level})`);
      }
      consecutiveQualifying = 0;
      armed = true;
      unloadedThisEpisode = false;
      pendingTrigger = false;
      return;
    }

    consecutiveQualifying += 1;

    if (unloadedThisEpisode) return; // already fired this episode — latched

    if (consecutiveQualifying >= minSamples || pendingTrigger) {
      if (isLocalCallInFlight()) {
        pendingTrigger = true;
        return;
      }
      // Fire-and-forget: onPressureSample is a synchronous hook called from a sampler tick;
      // the unload runs async and unloadedThisEpisode is set synchronously first so a second
      // qualifying sample arriving before the HTTP round-trip completes can't double-fire.
      void _fireUnload(sample);
    }
  }

  return { onPressureSample, _state };
}

module.exports = { BACKGROUND_KEEP_ALIVE, createPressureUnloader };
