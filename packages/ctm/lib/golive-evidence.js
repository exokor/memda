'use strict';

const { isValidIpv4 } = require('./wan-scan');

const DEFAULT_REQUIRED_CHECK_IDS = new Set(Object.freeze([
  'public_unauth_api_rejected',
  'public_static_bootstrap_ok',
  'public_ws_ticket_required',
  'instance_identity_match',
  'private_path_alive',
]));

function requiredCheckIdsFor(ctx) {
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const requiredCheckIds = new Set(DEFAULT_REQUIRED_CHECK_IDS);
  if (safeCtx.deviceToken) {
    requiredCheckIds.add('scoped_token_limits');
    requiredCheckIds.add('revocation_closes_access');
  }
  if (safeCtx.wanScan) {
    requiredCheckIds.add('wan_exposure_scan');
  }
  return requiredCheckIds;
}

function wanAcceptanceOutcome(result) {
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const caveats = Array.isArray(result?.caveats) ? result.caveats.join(' ') : '';
  const summary = findings.map((f) => (f && typeof f === 'object' ? `${f.port}=${f.state}` : 'invalid finding')).join(', ') || 'no findings';
  const openPorts = findings.filter((f) => f && f.state === 'open').map((f) => f.port);
  const evidence = `wan_ip=${result?.wan_ip || 'unknown'} method=${result?.method || 'unknown'} ${summary}${caveats ? ` — ${caveats}` : ''}`;
  if (openPorts.length) {
    return { status: 'fail', evidence, error: `open port(s) detected: ${openPorts.join(', ')}` };
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { status: 'skipped', evidence: 'WAN scan returned no usable result; check scanner configuration and rerun.' };
  }
  if (!isValidIpv4(result.wan_ip)) {
    return { status: 'skipped', evidence: 'WAN scan did not identify a valid WAN IPv4 address; check WAN IP discovery and rerun it.' };
  }
  if (!Array.isArray(result.findings) || result.findings.length === 0) {
    return { status: 'skipped', evidence: 'WAN scan returned no port findings; confirm the probe list and rerun it.' };
  }
  if (findings.some((finding) => !finding
      || typeof finding !== 'object'
      || Array.isArray(finding)
      || !['closed', 'filtered', 'open'].includes(finding.state))) {
    return { status: 'skipped', evidence: 'WAN scan returned an invalid port state; inspect the probe result and rerun it.' };
  }
  return { status: 'pass', evidence };
}

function acceptanceStepResult(result) {
  if (result?.ok) {
    return {
      status: 'verified',
      detail: 'All acceptance checks passed.',
      evidence: result.checks ?? null,
    };
  }
  const checks = result?.checks;
  if (Array.isArray(checks) && !checks.some((check) => check.status === 'fail')) {
    return {
      status: 'pending',
      detail: 'Required acceptance evidence is incomplete.',
      evidence: checks,
    };
  }
  return {
    status: 'failed',
    detail: 'One or more acceptance checks failed.',
    evidence: (checks || result) ?? null,
  };
}

module.exports = {
  requiredCheckIdsFor,
  wanAcceptanceOutcome,
  acceptanceStepResult,
};
