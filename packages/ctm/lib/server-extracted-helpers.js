'use strict';

// Pure helpers moved verbatim out of server.js (its file-size ceiling is a ratchet) to make room for the
// session-status-ledger wiring. No behavior change; each was free of server-module state.


function _publicRuntimeApproval(row) {
  if (!row) return null;
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return {
    approval_id: row.approvalId || row.approval_id || '',
    ctm_session_id: row.ctmSessionId || row.ctm_session_id || '',
    agent_session_id: row.agentSessionId || row.agent_session_id || '',
    turn_id: row.turnId || row.turn_id || '',
    status: row.status || '',
    prompt: row.prompt || '',
    tool_name: row.toolName || row.tool_name || '',
    decision: row.decision || '',
    decided_by: row.decidedBy || row.decided_by || '',
    requested_at_ms: Number(row.requestedAtMs || row.requested_at_ms || 0),
    resolved_at_ms: Number(row.resolvedAtMs || row.resolved_at_ms || 0),
    metadata: {
      source: metadata.source || '',
      requestId: metadata.requestId || '',
      fingerprint: metadata.fingerprint || '',
      riskLevel: metadata.riskLevel || '',
      groupKey: metadata.groupKey || '',
      liveConfirmed: metadata.liveConfirmed === true,
      hookGoverned: metadata.hookGoverned === true,
      warning: metadata.warning || '',
      recoveryState: metadata.recoveryState || '',
      blockerCode: metadata.blockerCode || '',
      evidenceSource: metadata.evidenceSource || '',
      promptKind: metadata.promptKind || '',
      interactionId: metadata.interactionId || '',
      policyProfile: metadata.policyProfile || '',
      resumeGeneration: Number(metadata.resumeGeneration || 0),
      processGeneration: Number(metadata.processGeneration || 0),
      outputGeneration: Number(metadata.outputGeneration || 0),
      recoveredFrameSeq: Number(metadata.recoveredFrameSeq || 0),
      expiresAtMs: Number(metadata.expiresAtMs || 0),
    },
  };
}



function _storageMetricRollup(rows = []) {
  const byPhase = {};
  for (const row of rows || []) {
    const phase = row.phase || 'unknown';
    const cur = byPhase[phase] || {
      count: 0,
      errorCount: 0,
      totalMs: 0,
      maxMs: 0,
      pendingSum: 0,
      maxPending: 0,
    };
    cur.count += Number(row.count) || 0;
    cur.errorCount += Number(row.errorCount) || 0;
    cur.totalMs += Number(row.totalMs) || 0;
    cur.maxMs = Math.max(cur.maxMs, Number(row.maxMs) || 0);
    cur.pendingSum += Number(row.pendingSum) || 0;
    cur.maxPending = Math.max(cur.maxPending, Number(row.maxPending) || 0);
    byPhase[phase] = cur;
  }
  for (const phase of Object.keys(byPhase)) {
    const row = byPhase[phase];
    row.avgMs = row.count ? row.totalMs / row.count : 0;
    row.avgPending = row.count ? row.pendingSum / row.count : 0;
  }
  return byPhase;
}

function _publicRemoteDevice(device) {
  if (!device) return null;
  return {
    id: device.id,
    label: device.label,
    scopes: device.scopes,
    authorization_status: device.authorization_status || (device.revoked_at ? 'revoked' : 'authorized'),
    connection_status: device.connection_status || (device.revoked_at ? 'revoked' : 'offline'),
    connected_now: !!device.connected_now,
    recently_used: !!device.recently_used,
    device_hint: device.device_hint || '',
    credential_count: Number(device.credential_count || 0),
    credential_origins: Array.isArray(device.credential_origins) ? device.credential_origins : [],
    duplicate_group_id: device.duplicate_group_id || '',
    duplicate_count: Number(device.duplicate_count || 1),
    duplicate_of: device.duplicate_of || null,
    superseded_by: device.superseded_by || null,
    created_at: device.created_at,
    claimed_at: device.claimed_at,
    passkey_bound_at: device.passkey_bound_at,
    last_used_at: device.last_used_at,
    revoked_at: device.revoked_at,
    expires_at: device.expires_at,
  };
}

function _createDurationHistogram(bucketsMs) {
  const buckets = bucketsMs.slice().sort((a, b) => a - b);
  const bucketCounts = new Array(buckets.length + 1).fill(0); // last slot = overflow (> max bucket)
  let count = 0;
  let sumMs = 0;
  return {
    record(ms) {
      const v = Math.max(0, Number(ms) || 0);
      count += 1;
      sumMs += v;
      const idx = buckets.findIndex((b) => v <= b);
      bucketCounts[idx === -1 ? buckets.length : idx] += 1;
    },
    summary() {
      return {
        count,
        avgMs: count ? Math.round(sumMs / count) : 0,
        buckets: buckets
          .map((leMs, i) => ({ leMs, count: bucketCounts[i] }))
          .concat([{ leMs: null, count: bucketCounts[buckets.length] }]),
      };
    },
  };
}

function _serializedSnapshotHasStyleAttrs(data) {
  if (!data) return false;
  const re = /\x1b\[([0-9;]*)m/g;
  let match;
  let inspected = 0;
  while ((match = re.exec(String(data))) && inspected < 512) {
    inspected += 1;
    const raw = match[1] || '';
    const codes = raw
      ? raw.split(';').filter((part) => part !== '').map((part) => Number(part))
      : [0];
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (!Number.isFinite(code)) continue;
      if ((code >= 1 && code <= 9) ||
          (code >= 30 && code <= 37) ||
          (code >= 40 && code <= 47) ||
          (code >= 90 && code <= 97) ||
          (code >= 100 && code <= 107)) return true;
      if ((code === 38 || code === 48) && Number.isFinite(codes[i + 1])) return true;
    }
  }
  return false;
}

function _publicWorktreeCreateJob(job) {
  const now = Date.now();
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    name: job.name,
    cwd: job.cwd,
    namespace: job.namespace,
    baseBranch: job.baseBranch || '',
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    elapsedMs: now - job.startedAt,
    cancelRequested: !!job.cancelRequested,
    progress: job.progress || null,
    events: job.events.slice(-12),
    result: job.result || null,
    error: job.error || null,
  };
}

function _recentSessionApiIds(session) {
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  add(session?.sessionId);
  add(session?.provisionalId);
  add(session?.ctmSessionId || session?.ctm_session_id);
  add(session?.agentSessionId || session?.agent_session_id);
  const list = session?.agentSessionIds || session?.agent_session_ids;
  if (Array.isArray(list)) {
    for (const id of list) add(id);
  } else if (typeof list === 'string') {
    for (const id of list.split(',')) add(id);
  }
  for (const agent of (Array.isArray(session?.agentSessions) ? session.agentSessions : [])) {
    add(agent?.agentSessionId || agent?.agent_session_id || agent?.sessionId);
  }
  return ids;
}

module.exports = {
  _recentSessionApiIds,
  _publicRuntimeApproval,
  _storageMetricRollup,
  _publicRemoteDevice,
  _createDurationHistogram,
  _serializedSnapshotHasStyleAttrs,
  _publicWorktreeCreateJob,
};
