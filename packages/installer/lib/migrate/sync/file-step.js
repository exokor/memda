'use strict';

// The `--sync` / `--final` run's FILE step, the incremental twin of files-manifest.js's
// `runFileStep`.
//
// `runFileStep` copies the WHOLE source tree (files.js `applyFiles`). This module copies only the paths
// that changed since the previous run (files-delta.js's `syncFiles`), then runs the SAME carries `runFileStep`
// runs -- the pin of the legacy defaults, the adopted service env, the agent's config, the clean-shutdown
// marker -- and flushes the SAME manifest, so `verify-files` reads the staged target exactly as it reads
// a from-scratch one.
//
// It is wired into the pipeline through index.js's `fileApplier` seam: the applier is called where
// `runFileStep` would be, with the same context (`{ plan, maps, manifest, targetRoot, targetDataDir,
// pinPlan, envPlan, agentConfigPlan, result, fs, now, stagingDir }`) and returns the same shape
// (`{ applied, manifest: { file, entries } }`).
//
// `syncFiles({ plan, realTargetRoot, stagedRoot, prev, maps })` writes the tree PHYSICALLY under
// `stagedRoot` while every path rewrite inside a transform still names the REAL home (`plan.dstRoot`).
// `prev` is the previous run's file state (state.json `files`); `null` on run 0, where the result equals
// a from-scratch `applyFiles`.
//
// Runs beside the rest of lib/migrate/, so it requires only node: builtins and siblings.

const fs = require('node:fs');

const { syncFiles } = require('./files-delta');
const { rerecordTargetFile } = require('../files-manifest');
const { applyEnvAdoption } = require('../env-adoption');
const { applyPinnedDefaults } = require('../pinned-defaults');
const { applyAgentConfig } = require('../agent-config');
const { writeCleanShutdownMarker } = require('../boot-marker');

// The carries that ride the file step, in the SAME order `runFileStep` runs them (the adopted service env
// first, then the pinned defaults on top, then the agent config, then the marker). Each is idempotent:
// the pin APPENDS only what the target `.env` does not already hold, the agent config never overwrites,
// and the marker is a fixed file.
function runFileCarries({ manifest, targetRoot, targetDataDir, pinPlan, envPlan, agentConfigPlan, result, fs: fsImpl = fs, now = () => undefined }) {
  const adoptedEnv = applyEnvAdoption(envPlan, { targetDataDir, fs: fsImpl });
  if (result) result.envAdoptedWritten = adoptedEnv.written;
  if (adoptedEnv.file && fsImpl.existsSync(adoptedEnv.file)) {
    rerecordTargetFile({ manifest, targetRoot, file: adoptedEnv.file, fs: fsImpl, modified: 'env-adoption', create: true });
  }
  const pinned = applyPinnedDefaults(pinPlan, { targetDataDir, fs: fsImpl });
  if (result) result.pinnedDefaultsWritten = pinned.written;
  if (pinned.file && fsImpl.existsSync(pinned.file)) {
    rerecordTargetFile({ manifest, targetRoot, file: pinned.file, fs: fsImpl, modified: 'pinned-defaults' });
  }
  const carried = applyAgentConfig(agentConfigPlan, { fs: fsImpl });
  if (result) {
    result.agentConfigWritten = carried;
    if (result.agentConfig) result.agentConfig.action = carried.action;
  }
  const marker = writeCleanShutdownMarker({ targetDataDir, fs: fsImpl, at: now() });
  if (result) result.cleanShutdownMarker = marker;
}

// The `applied`-shaped summary of one sync pass, for `result.files.applied` (the run summary and the
// receipt read the same fields `runFileStep`'s `applyFiles` counts fill). `adopted`/`adoptedBytes`
// are the files a resumed run found already staged and took as done without re-copying; they are counted
// APART from `copied` so a resumed pass's own work is not overstated. `swept` is the stray nodes a
// no-state run removed from inside a directory entry. `vanished` is the from-scratch `applyFiles` field the
// receipt reads (`files-manifest.js` writeReceipt): the planned SOURCE paths that had gone by the time the
// copy reached them, carried here from `syncFiles` so a `--sync` run reports them exactly as a full run does.
function syncApplied({ counts, manifest, vanished = null }) {
  return {
    copied: counts.copied,
    transformed: counts.transformed,
    renamed: 0,
    archived: 0,
    snapshotted: 0,
    skipped: counts.unchanged,
    rebuild: 0,
    deleted: counts.deleted,
    linksRecreated: counts.linksRecreated,
    adopted: counts.adopted || 0,
    adoptedBytes: counts.adoptedBytes || 0,
    swept: counts.swept || 0,
    vanished: vanished || { count: 0, sample: [] },
    manifest: manifest.count(),
  };
}

/**
 * One incremental file pass. Called by index.js in place of `runFileStep`.
 *
 * @param {object} ctx the file step's context (the same object `runFileStep` takes).
 * @param {{ prev?: object|null, holder?: object|undefined, checkpoint?: {file: string}|null,
 *   sweep?: boolean }} seam `prev` is the previous run's state (`state.json` `files`), `null` on run 0;
 *   `holder` receives `{ state, counts, ms, checkpoint, leftovers }` so the caller can persist `state`
 *   after a fully successful run; `checkpoint` is the crash-checkpoint sink `syncFiles` appends to.
 * @returns {{ applied: object, manifest: { file: string, entries: number } }}
 */
function runSyncFileStep(ctx, { prev = null, holder = null, checkpoint = null, sweep = undefined } = {}) {
  const {
    plan, maps, manifest, targetRoot, targetDataDir, pinPlan, envPlan = null, agentConfigPlan,
    result, fs: fsImpl = fs, now = () => null, stagingDir = null,
  } = ctx;
  // `targetRoot` IS the physical staged tree here: with `stagedTarget` the pipeline derived it from the
  // stage dir, while `toHome` (so `plan.dstRoot`) stayed the real HOME the maps rewrite onto.
  const sync = syncFiles({ plan, realTargetRoot: plan.dstRoot, stagedRoot: targetRoot, prev, maps, fsImpl, stagingDir, at: now(), checkpoint, sweep });
  if (holder) { holder.state = sync.state; holder.counts = sync.counts; holder.ms = sync.ms; holder.checkpoint = sync.checkpoint; holder.leftovers = sync.leftovers; }
  // syncFiles writes its own manifest under the staged root; fold its entries into the run's writer so
  // the carries below can re-record the files they touch and one flush writes the whole manifest.
  for (const entry of sync.manifest.entries || []) manifest.record(entry);
  runFileCarries({ manifest, targetRoot, targetDataDir, pinPlan, envPlan, agentConfigPlan, result, fs: fsImpl, now });
  manifest.flush({ force: true });
  return { applied: syncApplied({ counts: sync.counts, manifest, vanished: sync.vanished }), manifest: { file: manifest.file, entries: manifest.count() } };
}

/**
 * The applier factory: captures the previous run's file state (`prev`), the checkpoint sink and a holder
 * the caller reads `state` back from after a fully successful run.
 */
function makeSyncFileApplier({ prev = null, holder = null, checkpoint = null, sweep = undefined } = {}) {
  return (ctx) => runSyncFileStep(ctx, { prev, holder, checkpoint, sweep });
}

module.exports = { runSyncFileStep, makeSyncFileApplier, runFileCarries, syncApplied };
