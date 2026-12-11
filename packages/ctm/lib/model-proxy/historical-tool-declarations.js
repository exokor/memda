'use strict';

const CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT = 'ctm-proxy-historical-tools-v1';

function normalizeHistoricalAdditionalTools(body, { trustedRoutedCodexLead = false } = {}) {
  if (!trustedRoutedCodexLead || !Array.isArray(body?.tools) || !Array.isArray(body?.input)) {
    return { ok: true, body, removedCount: 0 };
  }

  let removedCount = 0;
  const input = [];
  for (const item of body.input) {
    if (!item || typeof item !== 'object' || !Object.hasOwn(item, 'type') || item.type !== 'additional_tools') {
      input.push(item);
      continue;
    }

    const keys = Reflect.ownKeys(item);
    const allowed = new Set(['type', 'role', 'tools', 'id']);
    if (keys.some((key) => typeof key !== 'string' || !allowed.has(key)) ||
        !Object.hasOwn(item, 'role') || !Object.hasOwn(item, 'tools') ||
        item.role !== 'developer' || !Array.isArray(item.tools) ||
        (Object.hasOwn(item, 'id') && item.id !== null &&
          (typeof item.id !== 'string' || item.id.length === 0))) {
      return { ok: false, reason: 'historical_tool_declaration_invalid' };
    }
    removedCount += 1;
  }

  if (removedCount === 0) return { ok: true, body, removedCount: 0 };
  return { ok: true, body: { ...body, input }, removedCount };
}

module.exports = {
  CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT,
  normalizeHistoricalAdditionalTools,
};
