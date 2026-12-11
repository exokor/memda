'use strict';
// The closed skip-reason vocabulary for the deferred-restore wake pipeline --
// CamelCase machine tokens (the K8s-condition convention) that wakeSkips aggregates on; the
// human sentence lives beside them in a session diagnostic. Closed per release: additive only.
//
// Extracted from lib/session-lifecycle.js (which re-exports it) so server.js can name these tokens
// without growing past its file-size ratchet and so the vocabulary closure test can read the list
// without pulling in the lifecycle module.
const WAKE_SKIP_REASONS = Object.freeze([
  'OwnerRecoveryFence',
  'BackoffTaskMissingSessionId',
  'BackoffSessionReplaced',
  'CapacityRejected',
  'WakeBlocked',
  'GateBusy',
  'ResumeBlocked',
  'CodexLinkStale',
  'CodexLinkUnavailable',
  'CodexLinkBlocked',
  'LaunchPlanStale',
  'SessionReplaced',
  'McpWaitStale',
  'ResumeStormStale',
  'LaunchPlanNotSpawning',
  'RetryNotDeferred',
  'RetryAlreadyStarting',
  'RetryNoClients',
  'DrainPaused',
  'DrainPressureSkipped',
  'DrainIneligible',
  'SourceRecoveryEnvironmentInvalid',
  'LaunchGenerationUnavailable',
  'PrepareFailed',
  'LaunchBlocked',
  'LeadTransitionTargetOwnerMismatch',
  'LeadTransitionSourceOwnerMismatch',
  'LeadTransitionPresumedAbort',
  'LeadTransitionReconciliationFailed',
  'LeadTransitionReconciliationUnavailable',
  'LeadSourceRecoveryResumeMismatch',
  'TranscriptRestoreFailed',
  'LeadTransitionAttemptIssueRefused',
  'CreateRollback',
  // The owned GitHub
  // launcher pair could not be installed for a SELECTED restore, so the deferred launch is refused
  // before the spawn -- recorded by server/parts/55-set-deferred.js's runGithubBeforeDeferredRestore
  // setStarting callback. Additive: every token above keeps its name and order.
  'GithubLauncherInstallFailed',
  'AutoStartNotAttach',
]);

module.exports = { WAKE_SKIP_REASONS };
