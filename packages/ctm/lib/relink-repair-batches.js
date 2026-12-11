'use strict';

function buildRelinkRepairBatches(audit, maxTabs = 100) {
  const limit = Math.max(2, Math.trunc(Number(maxTabs) || 100));
  const tabs = (Array.isArray(audit?.tabs) ? audit.tabs : [])
    .filter((tab) => tab?.verdict === 'cross_linked');
  const byId = new Map(tabs.map((tab) => [String(tab.ctm_session_id || ''), tab]));
  const seen = new Set();
  const groups = [];

  for (const tab of tabs) {
    const id = String(tab.ctm_session_id || '');
    if (!id || seen.has(id)) continue;
    const otherId = String(tab.details?.other_ctm_session_id || '');
    const other = otherId ? byId.get(otherId) : null;
    const group = [tab];
    seen.add(id);
    if (other && otherId !== id && !seen.has(otherId)) {
      group.push(other);
      seen.add(otherId);
    }
    groups.push(group);
  }

  const batches = [];
  let current = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > limit) {
      batches.push({ tabs: current, summary: audit?.summary || {} });
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) batches.push({ tabs: current, summary: audit?.summary || {} });
  return batches;
}

async function applyRelinkRepairBatches(audit, options = {}) {
  if (typeof options.apply !== 'function') {
    throw new TypeError('applyRelinkRepairBatches requires an apply function');
  }
  const combined = { fixed: 0, skipped: 0, actions: [] };
  for (const batch of buildRelinkRepairBatches(audit, options.maxTabs)) {
    const result = await options.apply(batch);
    if (!result) continue;
    combined.fixed += Number(result.fixed || 0);
    combined.skipped += Number(result.skipped || 0);
    if (Array.isArray(result.actions)) combined.actions.push(...result.actions);
  }
  return combined;
}

module.exports = { applyRelinkRepairBatches, buildRelinkRepairBatches };
