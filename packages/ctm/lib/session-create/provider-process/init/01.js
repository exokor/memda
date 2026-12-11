'use strict';
const S = require('../state');
const readCodex = require('../parts/01-read-codex');
const createProvider = require('../parts/02-create-provider');
// Cycle break (dependency-lint): part 01 reaches part 02 through state bound here, after both parts load,
// instead of requiring it back (02 already requires 01).
S.createProviderSession = createProvider.createProviderSession;





S.fsConstants = require('node:fs').constants;

{ const __split_t = require('../../../resume-transcript-mtime'); S.resumeTranscriptMtimeMs = __split_t.resumeTranscriptMtimeMs; S.seedStaleness = __split_t.seedStaleness; }
{ const __split_t = require('../../../codex-rollout-snapshot'); S.markSeamNewerTranscript = __split_t.markSeamNewerTranscript; }
{ const __split_t = require('../../../session-history'); S.extractResumeTarget = __split_t.extractResumeTarget; }
{ const __split_t = require('../../../session-class'); S.sessionPolicy = __split_t.sessionPolicy; S.killSessionProcess = __split_t.killSessionProcess; }
{ const __split_t = require('../../../launch-model-override'); S.applyLaunchModelOverride = __split_t.applyLaunchModelOverride; S.applyLaunchEffortOverride = __split_t.applyLaunchEffortOverride; S.applyLaunchModelPin = __split_t.applyLaunchModelPin; S.isValidOverrideModel = __split_t.isValidOverrideModel; }
// The box's OWNER default for a new Claude lead
// (`claude_lead_default_model`) — the fresh-create ladder's rung (c). The accessor is pure and injected (`getSetting`/`onError`), so the
// launch path unit-tests without a DB; a missing/thrower reader is "no default", never an error thrown into a spawn.
{ const __split_t = require('../../../lead-default-model'); S.readLeadDefault = __split_t.readLeadDefault; }
{ const __split_t = require('../../../launch-model-pin-backfill'); S.backfillLeadModelPin = __split_t.backfillLeadModelPin; }
{ const __split_t = require('../../lead-route-launch'); S.prepareLeadRoute = __split_t.prepareLeadRoute; S._prepareLeadWorkerProxy = __split_t.prepareLeadWorkerProxy; S.revokeLeadRouteForSession = __split_t.revokeLeadRouteForSession; S.getLeadTokenOwnership = __split_t.getLeadTokenOwnership; }
// The real native cleanup factory lives in the private lifetime module, so this file
// (like response.js) only delegates to it.
{ const __split_t = require('../../native-lead-lifetime'); S.commitAndBindLeadRouteLifetimeToProcess = __split_t.commitAndBindLeadRouteLifetimeToProcess; S.applyLeadRouteLifetimeArgs = __split_t.applyLeadRouteLifetimeArgs; S.releaseLeadRouteLifetime = __split_t.releaseLeadRouteLifetime; }
{ const __split_t = require('../../../model-execution-recipe-metadata'); S.RECIPE_ENV_KEY = __split_t.RECIPE_ENV_KEY; S.MAX_RECIPE_BYTES = __split_t.MAX_RECIPE_BYTES; S.modelExecutionRecipeMetadata = __split_t.modelExecutionRecipeMetadata; }
{ const __split_t = require('../../../deferred-restore-attempt'); S.validateDeferredRestoreAttempt = __split_t.validateDeferredRestoreAttempt; }
{ const __split_t = require('../../../lead-model-restore-reconciliation'); S.getPrivateSourceRecoveryEnvironment = __split_t.getPrivateSourceRecoveryEnvironment; S.capturePrivateSourceEnvironment = __split_t.capturePrivateSourceEnvironment; S.hasCapturedEmptySourceEnvironmentRestore = __split_t.hasCapturedEmptySourceEnvironmentRestore; }
{ const __split_t = require('../../../host-handoff'); S.modelStorageRootsFromEnv = __split_t.modelStorageRootsFromEnv; S.privateOverridesFromEnv = __split_t.privateOverridesFromEnv; }
// The host-carried launch-environment record is built by the ONE capture function.
{ const __split_t = require('../../../launch-environment'); S.captureLaunchEnvironment = __split_t.captureLaunchEnvironment; }
// The rollback launch capture (moved out of this file, same spawn point) -- see
// lib/session-create/provider-launch-context.js for the field-by-field contract.
{ const __split_t = require('../../provider-launch-context'); S.buildProviderLaunchCapture = __split_t.buildProviderLaunchCapture; S.captureSpawnGithubContext = __split_t.captureSpawnGithubContext; }
// The hub's agent-skill bundle, applied to the SPAWN argv/env only.
{ const __split_t = require('../../../agent-bundle/spawn'); S.applyAgentBundleToSpawn = __split_t.applyAgentBundleToSpawn; S.resolveSpawnBundleForSession = __split_t.resolveSpawnBundleForSession; }
{ const __split_t = require('../../../agent-bundle/drift'); S.treeHex = __split_t.treeHex; } // The spawn result names the tree it applied
S.codexNativeProviderGate = require('../../codex-native-provider-gate');
S.MAX_CODEX_CONFIG_BYTES = 1024 * 1024;
// The PURE client-visible projection of the spawn-time pick. It lives in the leaf
// module (subagent-pick.js) because BOTH this file and subagent-pick-table.js project the same shape
// and neither may require the other.
{ const __split_t = require('../../subagent-pick'); S.projectSubagentPick = __split_t.projectSubagentPick; S.appliedNativeEffort = __split_t.appliedNativeEffort; }

S._getDeps = null;

S.__module.exports = { configure: readCodex.configure, createProviderSession: createProvider.createProviderSession, prepareProviderSession: readCodex.prepareProviderSession, isLiveForCwdConflict: readCodex.isLiveForCwdConflict,
  _applyLeadRouteToSpawn: readCodex._applyLeadRouteToSpawn, applyModelExecutionRecipeToSpawnEnv: readCodex.applyModelExecutionRecipeToSpawnEnv, modelExecutionRecipeForSpawn: readCodex.modelExecutionRecipeForSpawn,
  readCodexConfigReceipt: readCodex.readCodexConfigReceipt, _applySubagentPickToSpawn: readCodex._applySubagentPickToSpawn };