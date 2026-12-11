'use strict';

const crypto = require('node:crypto');
const { createApprovalBlocklistPolicy } = require('./approval-blocklist-policy');
const { matchPermission, parseExceptions } = require('./permission-match');

function createApprovalPolicyRevision({ dbModule } = {}) {
  let snapshotReader = null;
  const blocklist = createApprovalBlocklistPolicy({ dbModule: {
    getSetting(key, fallback) {
      if (!snapshotReader) return dbModule.getSetting(key, fallback);
      const snapshot = snapshotReader();
      if (!snapshot || snapshot.dirty !== false || !snapshot.settings) throw new Error('control snapshot unavailable');
      return Object.prototype.hasOwnProperty.call(snapshot.settings, key) ? snapshot.settings[key] : fallback;
    },
  } });

  function setSnapshotReader(reader) {
    snapshotReader = typeof reader === 'function' ? reader : null;
  }
  function rows() {
    if (snapshotReader) {
      const snapshot = snapshotReader();
      return snapshot && snapshot.dirty === false && Array.isArray(snapshot.permRules)
        ? snapshot.permRules
        : null;
    }
    try { return typeof dbModule.listPermRules === 'function' ? dbModule.listPermRules({}) : null; }
    catch { return null; }
  }
  function permissionRevision(input) {
    if (!Array.isArray(input)) return '';
    const semanticRows = input.map(row => ({
      rule: String(row?.rule || ''), listType: String(row?.list_type || ''),
      scope: String(row?.scope || 'global'), project: String(row?.project || ''),
      alwaysAsk: !!row?.always_ask,
      exceptions: parseExceptions(row).map(value => ({ type: String(value.type || ''), value: String(value.value || '') })),
    }));
    return crypto.createHash('sha256').update(JSON.stringify(semanticRows)).digest('hex');
  }
  function combine(blocklistRevision, permissionRows) {
    const explicitRevision = permissionRevision(permissionRows);
    if (!blocklistRevision || !explicitRevision) return '';
    return crypto.createHash('sha256').update(`${blocklistRevision}\n${explicitRevision}`).digest('hex');
  }
  async function evaluateWithSnapshot(context, session, options) {
    const permissionRows = rows();
    const block = await blocklist.evaluate(context, session, options);
    return { block, permissionRows, revision: combine(block.policyRevision, permissionRows) };
  }
  function evaluateExplicitPermissionPolicy(context, session, options = {}, state = {}) {
    const supplied = options.explicitPolicy && typeof options.explicitPolicy === 'object'
      ? options.explicitPolicy
      : null;
    if (supplied && (supplied.action === 'deny' || supplied.action === 'ask')) {
      return {
        decision: supplied.action, terminal: true,
        decidedBy: supplied.decidedBy || 'explicit-policy',
        riskLevel: supplied.riskLevel || (supplied.action === 'deny' ? 'high' : 'medium'),
        reason: supplied.reason || `Explicit ${supplied.action} policy matched`,
        label: supplied.label || supplied.rule || context.toolName,
        ruleId: supplied.ruleId || null,
      };
    }
    if (!Array.isArray(state.permissionRows)) {
      return {
        decision: 'ask', terminal: true, decidedBy: 'policy', riskLevel: 'medium',
        reason: 'Permission policy snapshot is unavailable; manual review required.',
        label: context.toolName, blocklistPolicyRevision: '',
      };
    }
    const match = supplied?.action === 'allow'
      ? {
          action: 'allow', rule: supplied.rule || supplied.label || 'provider policy',
          viaException: supplied.viaException || null,
        }
      : matchPermission({
          toolName: context.toolName, command: context.command || '',
          mcpServer: context.mcpServer, mcpTool: context.mcpTool,
          sessionId: options.sessionId || session?.id || context.sessionId || '',
        }, state.permissionRows);
    if (match?.action === 'deny') {
      return {
        decision: 'ask', terminal: true, decidedBy: 'user-deny', riskLevel: 'high',
        reason: `Permission Manager deny rule matched: ${match.rule}`, label: match.rule,
        blocklistPolicyRevision: state.revision,
      };
    }
    if (match?.action === 'ask') {
      return {
        decision: 'ask', terminal: true, decidedBy: 'permission-rules', riskLevel: 'medium',
        reason: `Permission Manager Always Ask rule matched: ${match.rule}`, label: match.rule,
        blocklistPolicyRevision: state.revision,
      };
    }
    return {
      outcome: match?.action === 'allow' ? 'allow' : 'pass',
      source: match?.action === 'allow' ? 'user-allow' : 'permission-manager',
      blocklistPolicyRevision: state.revision, permissionMatch: match || null,
      permRuleId: (match && match.id) ?? null, // Attribution
    };
  }
  async function hardFloor(context, session, options) {
    const state = await evaluateWithSnapshot(context, session, options);
    const { block, revision } = state;
    if (block.exempted) {
      console.log(`[approval-agent] blocklist exception ${block.exceptionId} suppressed "${block.suppressed?.reason}" for cmd="${String(context?.command || '').slice(0, 200)}"`);
    }
    if (block.disabled || !block.blocked) {
      return { ...state, result: { outcome: 'pass', source: block.disabled ? 'blocklist-disabled' : 'blocklist', blocklistPolicyRevision: revision } };
    }
    if (block.analysisRequired) {
      return { ...state, result: {
        decision: 'ask', terminal: true, decidedBy: 'policy', riskLevel: 'high',
        reason: `Shell semantic policy requires review (${block.reasonCode}): ${block.reason}`,
        reasonCode: block.reasonCode, label: 'Semantic command review required', blocklistPolicyRevision: revision,
        analysisRevision: block.analysisRevision || '', actionDigest: block.actionDigest || '',
      } };
    }
    return { ...state, result: {
      decision: 'ask', terminal: true, decidedBy: 'blocklist', riskLevel: 'high',
      reason: `Dangerous-command blocklist matched (${block.category}): ${block.reason}`,
      label: `⚠️ Blocklist: ${block.reason}`, blocklistCategory: block.category,
      blocklistPatternId: block.patternId, blocklistPolicyRevision: revision,
      analysisRevision: block.analysisRevision || '', actionDigest: block.actionDigest || '',
      matchedSpan: block.matchedSpan || null, semanticRole: block.semanticRole || '',
    } };
  }
  const current = () => combine(blocklist.snapshot().policyRevision, rows());
  return Object.freeze({ current, evaluateWithSnapshot, evaluateExplicitPermissionPolicy, hardFloor, setSnapshotReader });
}

module.exports = { createApprovalPolicyRevision };
