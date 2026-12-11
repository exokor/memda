'use strict';
const S = require('../state');
const psafeGeneration = require('../parts/01-safe-generation');
const createCoding = require('../parts/02-create-coding');
const createDurable = require('../parts/03-create-durable');



{ const __split_t = require('../../db-owner-worker-client'); S.requestOnActiveDbOwner = __split_t.requestOnActiveDbOwner; }
{ const __split_t = require('../../agent-capabilities'); S.detectAgentType = __split_t.detectAgentType; }
{ const __split_t = require('../../coding-session-model-adapters'); S.claudeHookModelObservations = __split_t.claudeHookModelObservations; }
// The runtime validates cursors through the PURE checkpoint leaf; it must not load the
// scanner's transcript I/O (fs/decoders) merely to reject a malformed cursor.
{ const __split_t = require('../../coding-session-model-scan-checkpoint'); S.normalizeModelScanCheckpoint = __split_t.normalizeModelScanCheckpoint; }
{ const __split_t = require('../../coding-session-model-projection'); S.compatibilityModelFact = __split_t.compatibilityModelFact; }
// The existing state validator, used to fail closed on a malformed/foreign store reply instead
// of counting an owner-shaped stub as processed evidence. The state module is NOT modified.
{ const __split_t = require('../../coding-session-model-state'); S.validateModelState = __split_t.validateModelState; }
{ const __split_t = require('../../coding-session-model-owner'); S.buildOwner = __split_t.buildOwner; }
{ const __split_t = require('../../model-execution-recipe-metadata'); S.modelExecutionRecipeMetadata = __split_t.modelExecutionRecipeMetadata; }
// The ONE pure bounded public projection/signature/created-whitelist helper. It performs no
// I/O, so the getter/signature below stay bounded synchronous in-memory work.
{ const __split_t = require('../../coding-session-model-public'); S.publicModelFields = __split_t.publicModelFields; S.publicModelSignature = __split_t.publicModelSignature; }
{ const __split_t = require('../../model-switch-event'); S.HOOK_POST_MODEL_SWITCH = __split_t.HOOK_POST_MODEL_SWITCH; S.getModelSwitchReceipt = __split_t.getModelSwitchReceipt; S.buildModelSwitchEvent = __split_t.buildModelSwitchEvent; S.readCanonicalSwitchReceipt = __split_t.readCanonicalSwitchReceipt; }
// The pin-capture RULES, in their own leaf module (no cycle).
{ const __split_t = require('../../launch-model-pin-capture'); S.createLaunchModelPinRecorder = __split_t.createLaunchModelPinRecorder; }



S.NATIVE_SELECTION_SOURCES = new Set(['hook:PostModelSwitch', 'codex:thread-settings']);
// The observation SOURCE the hook adapter stamps on PostModelSwitch evidence. `HOOK_POST_MODEL_SWITCH`
// is the hook EVENT name ('PostModelSwitch'); the fact's `source` is this namespaced value, and
// Comparing the two was the association bug.

S.MODEL_PROVIDER_ENV_KEYS = Object.freeze(['HOME', 'CODEX_HOME', 'CTM_CODEX_SESSIONS_DIR', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME', 'OPENCODE_DATA_DIR', 'XDG_DATA_HOME']);
// The live session field carrying the canonical native switch receipt. It is
// defined NON-ENUMERABLE so it can never leak onto a session-list wire payload.

// The agent types whose sessions have a native CLI owner. Every other session (a shell, native
// Memda chat) has no native owner at all and therefore publishes NO authority envelope.
S.NATIVE_AGENT_TYPES = new Set(['claude', 'codex', 'gemini', 'opencode', 'dsh']);

// The two harnesses whose host receipt is qualified to carry an exact
// session/generation/provider-thread recipe. Anything else has no adoption authority at all —
// it stays an explicitly unavailable owner rather than being forced through this path.
S.ADOPTION_HARNESSES = Object.freeze({ claude: 'claude-code', codex: 'codex-cli' });

/*
 * The durable store's terminal generation code (lib/storage/coding-session-generation-store.js): a
 * malformed RELATIONAL launch-generation counter (a watermark/reservation above the row's own
 * counter) or a generation overflow. adopt() runs applyGenerationAdoption() INSIDE its transaction,
 * so this arrives as a THROWN error rather than a refusal shape — the whole model-state write rolls
 * back with it, and no later tick can make it succeed. Never retried, never relabelled.
 */


S.__module.exports = { createCodingSessionModelRuntime: createCoding.createCodingSessionModelRuntime, createDurableModelResultApplier: createDurable.createDurableModelResultApplier, modelProviderEnv: psafeGeneration.modelProviderEnv, projectModelState: psafeGeneration.projectModelState, sameOwner: psafeGeneration.sameOwner };