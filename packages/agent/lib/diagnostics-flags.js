'use strict';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

function _flagValue(env, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  }
  return undefined;
}

function _truthy(value) {
  if (value == null) return false;
  return TRUE_VALUES.has(String(value).trim().toLowerCase());
}

function _falsey(value) {
  if (value == null) return false;
  return FALSE_VALUES.has(String(value).trim().toLowerCase());
}

function _enabledByFlag(env, names, defaultValue = false) {
  const value = _flagValue(env, names);
  if (_truthy(value)) return true;
  if (_falsey(value)) return false;
  return defaultValue;
}

function runtimeDiagnosticsEnabled(env = process.env) {
  return _enabledByFlag(env, [
    'MEMDA_RUNTIME_DIAGNOSTICS',
    'MEMDA_DIAGNOSTICS',
  ], false);
}

function eventLoopMonitorEnabled(env = process.env) {
  return _enabledByFlag(env, [
    'MEMDA_EVENT_LOOP_MONITOR',
  ], true);
}

function runtimeEventLedgerEnabled(env = process.env) {
  return runtimeDiagnosticsEnabled(env) && _enabledByFlag(env, [
    'MEMDA_RUNTIME_EVENT_LEDGER',
  ], true);
}

function bootProfileEnabled(env = process.env) {
  return runtimeDiagnosticsEnabled(env) && _enabledByFlag(env, [
    'MEMDA_BOOT_PROFILE',
  ], true);
}

function perfLogsEnabled(env = process.env) {
  return runtimeDiagnosticsEnabled(env) && _enabledByFlag(env, [
    'MEMDA_PERF_LOGS',
  ], true);
}

function processInventoryEnabled(env = process.env) {
  return runtimeDiagnosticsEnabled(env) && _enabledByFlag(env, [
    'MEMDA_PROCESS_INVENTORY',
  ], false);
}

function flagSnapshot(env = process.env) {
  const runtime = runtimeDiagnosticsEnabled(env);
  return {
    runtime_diagnostics: runtime,
    event_loop_monitor: eventLoopMonitorEnabled(env),
    runtime_event_ledger: runtimeEventLedgerEnabled(env),
    boot_profile: bootProfileEnabled(env),
    perf_logs: perfLogsEnabled(env),
    process_inventory: processInventoryEnabled(env),
  };
}

module.exports = {
  runtimeDiagnosticsEnabled,
  eventLoopMonitorEnabled,
  runtimeEventLedgerEnabled,
  bootProfileEnabled,
  perfLogsEnabled,
  processInventoryEnabled,
  flagSnapshot,
  _truthy,
  _falsey,
};
