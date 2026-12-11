'use strict';

const DEFAULT_SCHEMA_VERSION = 1;

function _string(value) {
  return String(value || '').trim();
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function _isHosted(manifest) {
  return !!(manifest && (
    manifest.deployment?.hostedPrimary ||
    manifest.deployment?.mode === 'hosted' ||
    manifest.executionHost?.kind === 'hosted'
  ));
}

function buildTerminalRemoteUxStatus(options = {}) {
  const env = options.env || process.env;
  const manifest = options.manifest || {};
  const hosted = _isHosted(manifest);
  const latencyMs = Number(options.latencyMs ?? env.CTM_REMOTE_RTT_MS);
  const thresholdMs = Math.max(20, Number(env.CTM_TERMINAL_PREDICTIVE_ECHO_THRESHOLD_MS || 90) || 90);
  const predictiveMode = _string(env.CTM_TERMINAL_PREDICTIVE_ECHO || 'auto').toLowerCase();
  const aliasEnabled = predictiveMode === '1' || predictiveMode === 'true' || predictiveMode === 'on';
  const legacyFlagEnabled = env.CTM_STATE_SYNC_PREDICT === '1';
  const clientFlagEnabled = legacyFlagEnabled || aliasEnabled;
  const activeForObservedLatency = clientFlagEnabled && (!Number.isFinite(latencyMs) || latencyMs >= thresholdMs);
  const resumeCursorEnabled = !_truthy(env.CTM_TERMINAL_RESUME_CURSOR_DISABLED) && env.CTM_TERMINAL_RESUME_CURSOR !== '0';
  const warnings = [];
  if (hosted && predictiveMode === '0') warnings.push('predictive_echo_disabled_on_hosted_primary');
  if (hosted && predictiveMode === 'auto' && !legacyFlagEnabled) warnings.push('predictive_echo_auto_not_armed');
  if (hosted && !resumeCursorEnabled) warnings.push('resume_cursor_disabled_on_hosted_primary');

  return {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    hosted,
    resumeCursor: {
      enabled: resumeCursorEnabled,
      source: 'server_state_sync',
      persistence: 'scrollback_snapshot_and_frame_cursor',
    },
    predictiveEcho: {
      mode: predictiveMode || 'auto',
      implemented: true,
      clientFlagEnabled,
      enabled: activeForObservedLatency,
      thresholdMs,
      observedLatencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
      configEnv: 'CTM_STATE_SYNC_PREDICT',
      hostedAliasEnv: 'CTM_TERMINAL_PREDICTIVE_ECHO',
      scope: 'printable_input_only',
      disabledFor: ['alternate_screen', 'bracketed_paste', 'unknown_cursor_mode'],
    },
    warnings,
  };
}

module.exports = {
  buildTerminalRemoteUxStatus,
};
