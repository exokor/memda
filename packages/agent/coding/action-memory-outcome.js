'use strict';

function nonEmptyError(value) {
  if (value == null || value === false || value === '') return '';
  if (value instanceof Error) return value.message || String(value);
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value.message) return String(value.message);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function classifyActionMemoryOutcome({
  result = null,
  error = null,
  controller = null,
  verified = false,
  durationMs = null,
  exitCode = null,
  resultType = '',
} = {}) {
  const objects = [controller, controller?.result, result]
    .filter((value) => value && typeof value === 'object');
  const statuses = objects.map((value) => String(value.status || value.state || '').toLowerCase());
  const permissionValues = objects.map((value) => String(value.permission || value.permissionStatus || '').toLowerCase());
  const blocked = objects.some((value) => value.blocked === true || value.denied === true)
    || statuses.some((status) => /(?:^|_)(?:blocked|denied|permission_denied)(?:$|_)/.test(status))
    || permissionValues.some((permission) => /denied|blocked/.test(permission));
  const cancelled = objects.some((value) => value.cancelled === true || value.canceled === true || value.aborted === true)
    || statuses.some((status) => /cancelled|canceled|aborted/.test(status));
  const explicitFailure = objects.some((value) => value.ok === false || value.success === false)
    || statuses.some((status) => /failed|failure|error/.test(status));
  const objectError = objects.map((value) => nonEmptyError(value.error)).find(Boolean) || '';
  const resolvedExitCode = [exitCode, ...objects.flatMap((value) => [value.exitCode, value.code])]
    .map((value) => (value == null || value === '' ? Number.NaN : Number(value)))
    .find((value) => Number.isFinite(value));
  const nonzeroExit = Number.isFinite(resolvedExitCode) && resolvedExitCode !== 0;
  const errorText = nonEmptyError(error) || objectError;
  const success = !(blocked || cancelled || explicitFailure || nonzeroExit || errorText);
  const inferredType = resultType
    || (result && typeof result === 'object' && (result.type || result.kind))
    || (result == null ? String(result) : typeof result);
  const duration = Number(durationMs);
  return {
    success,
    blocked,
    status: blocked ? 'blocked' : (success ? 'succeeded' : 'failed'),
    error: success ? '' : (errorText || (blocked ? 'Tool execution was blocked' : (cancelled ? 'Tool execution was cancelled' : 'Tool execution failed'))),
    durationMs: Number.isFinite(duration) ? Math.max(0, Math.trunc(duration)) : null,
    exitCode: Number.isFinite(resolvedExitCode) ? Math.trunc(resolvedExitCode) : null,
    resultType: String(inferredType || '').slice(0, 80),
    verified: success && verified === true,
  };
}

module.exports = { classifyActionMemoryOutcome };
