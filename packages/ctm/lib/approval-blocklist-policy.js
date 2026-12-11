'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { checkBlocklist, checkBlocklistAnalyzed } = require('../workers/approval-blocklist');
const { analyzeShellCommandForApproval } = require('../workers/shell-semantic-client');
const { SHELL_SEMANTIC_REVISION } = require('@memda/shared/shell-semantic-core');

const issuedEvidence = new WeakSet();

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function revisionConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const pattern = value => ({
    id: value?.id ?? null, source: String(value?.source || ''), flags: String(value?.flags || ''),
    reason: String(value?.reason || ''), category: String(value?.category || ''),
  });
  return {
    customPatterns: Array.isArray(config.customPatterns) ? config.customPatterns.map(pattern) : [],
    exceptions: Array.isArray(config.exceptions) ? config.exceptions.map(pattern) : [],
  };
}

function canonicalShellScript(analysis) {
  if (analysis?.status !== 'complete') return { kind: 'none' };
  const roots = (analysis.actions || []).filter(action => action.sourceSpace === 'root');
  if (roots.length !== 1 || !['bash', 'sh', 'zsh'].includes(roots[0].executable)) return { kind: 'none' };
  const action = roots[0];
  const exactShell = ['/bin/bash', '/bin/zsh', '/bin/sh'].includes(String(action.argv?.[0] || ''));
  const startsAtExecutable = action.sourceSpan?.start === action.executableSpan?.start;
  if (!exactShell || action.launchChain?.length || !startsAtExecutable) return { kind: 'unsupported' };
  const args = action.arguments || [];
  if (args.length === 2 && ['-c', '-lc'].includes(args[0])) {
    return { kind: 'script', script: String(args[1]), shellDialect: action.executable };
  }
  return { kind: 'unsupported' };
}

function sameArgv(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => value === right[index]);
}

function issueStructuredShellEvidence(input = {}) {
  const evidence = Object.freeze({
    command: String(input.command || ''),
    analysisCommand: String(input.analysisCommand ?? input.command ?? ''),
    cwd: path.resolve(String(input.cwd || process.cwd())),
    projectRoot: path.resolve(String(input.projectRoot || input.cwd || process.cwd())),
    shellDialect: String(input.shellDialect || 'bash'),
    sourceKind: String(input.sourceKind || 'provider_structured'),
    complete: input.complete === true,
    reasonCode: String(input.reasonCode || ''),
    identity: Object.freeze(stable(input.identity || {})),
    argv: Array.isArray(input.argv) ? Object.freeze(input.argv.map(String)) : null,
  });
  issuedEvidence.add(evidence);
  return evidence;
}

function createApprovalBlocklistPolicy({ dbModule, analyze = analyzeShellCommandForApproval } = {}) {
  if (!dbModule || typeof dbModule.getSetting !== 'function') {
    throw new TypeError('approval blocklist policy requires dbModule.getSetting');
  }

  function snapshot() {
    let enabled = false;
    let config = null;
    try { enabled = !!dbModule.getSetting('approval_blocklist_enabled', false); } catch { enabled = false; }
    try {
      const raw = dbModule.getSetting('approval_blocklist_config', null);
      config = revisionConfig(raw);
    } catch { config = null; }
    return {
      enabled,
      config,
      policyRevision: digest({
        enabled, config, semanticRevision: SHELL_SEMANTIC_REVISION,
      }),
    };
  }

  async function evaluate(context, session, options = {}) {
    const command = String(context?.command || '');
    const state = snapshot();
    const evidence = options.semanticEvidence;
    if (!issuedEvidence.has(evidence)) {
      if (!state.enabled) {
        return { blocked: false, continueCascade: true, disabled: true, policyRevision: state.policyRevision };
      }
      const raw = checkBlocklist(command, state.config);
      return { ...raw, ...(raw.blocked ? { semanticRole: 'raw_text' } : {}), policyRevision: state.policyRevision };
    }
    const cwd = path.resolve(String(context?.cwd || session?.cwd || process.cwd()));
    const projectRoot = path.resolve(String(context?.projectRoot || session?.cwd || context?.cwd || process.cwd()));
    const argvMismatch = evidence.argv !== null && !sameArgv(evidence.argv, context?.argv);
    if (evidence.command !== command || argvMismatch || evidence.cwd !== cwd || evidence.projectRoot !== projectRoot) {
      return {
        blocked: true, analysisRequired: true, reasonCode: 'semantic_evidence_mismatch',
        reason: 'Structured command evidence does not match the current command, cwd, and project root',
        category: 'analysis', patternId: null, semanticRole: 'evidence_binding',
        policyRevision: state.policyRevision,
      };
    }
    if (!evidence.complete) {
      return {
        blocked: true, analysisRequired: true,
        reasonCode: evidence.reasonCode || 'structured_command_incomplete',
        reason: 'Structured command evidence is incomplete; manual review required',
        category: 'analysis', patternId: null, semanticRole: 'evidence_completeness',
        policyRevision: state.policyRevision,
      };
    }
    if (!state.enabled) {
      return { blocked: false, continueCascade: true, disabled: true, policyRevision: state.policyRevision };
    }
    const sourceDigest = digest({
      command: evidence.command, cwd: evidence.cwd, projectRoot: evidence.projectRoot,
      analysisCommand: evidence.analysisCommand, shellDialect: evidence.shellDialect,
      identity: evidence.identity, argv: evidence.argv,
    });
    const analysisOptions = {
      cwd, projectRoot, shellDialect: evidence.shellDialect,
      source: { kind: evidence.sourceKind, complete: true, digest: sourceDigest },
      executableProvenance: {},
    };
    let policyCommand = evidence.analysisCommand;
    let analysis = await analyze(policyCommand, analysisOptions);
    if (evidence.sourceKind === 'codex_v2_canonical_argv') {
      const decoded = canonicalShellScript(analysis);
      if (decoded.kind === 'unsupported') {
        analysis = {
          ...analysis, status: 'unsupported',
          diagnostics: [{ code: 'canonical_shell_argv_unsupported' }],
        };
      } else if (decoded.kind === 'script') {
        policyCommand = decoded.script;
        analysis = await analyze(policyCommand, {
          ...analysisOptions,
          shellDialect: decoded.shellDialect,
          source: {
            kind: 'codex_v2_static_shell_script', complete: true,
            digest: digest({ sourceDigest, outerActionDigest: analysis.actionDigest }),
          },
        });
      }
    }
    return {
      ...checkBlocklistAnalyzed(policyCommand, analysis, state.config, { rawCommand: command }),
      policyRevision: state.policyRevision,
    };
  }

  return Object.freeze({ snapshot, evaluate });
}

module.exports = {
  createApprovalBlocklistPolicy,
  issueStructuredShellEvidence,
};
