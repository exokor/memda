'use strict';

const crypto = require('node:crypto');

function createCompletionAuditOwner({
  enabled,
  prompt,
  runBudgetController,
  sid,
  onPlanChanged = () => {},
  dependencies = {},
}) {
  const {
    EvidenceLedger,
    auditCompletion,
    coverageVerdict,
    extractRequirements,
    isAskCoverageEnabled,
    isTransientRetryEnabled,
    onEvidenceError = () => {},
    tryHarvestGwsSheetsInventory,
    tryHarvestGwsSheetsRead,
  } = dependencies;
  const requirements = enabled ? extractRequirements(prompt) : [];
  const evidenceLedger = enabled ? new EvidenceLedger() : null;
  let todos = [];
  let completedTodoCount = 0;
  let updateTodosCalled = false;
  let coverageAutoSeedAttempted = false;
  let lastAudit = null;

  const persistTodos = () => onPlanChanged(todos);
  const noteTodoProgress = () => {
    const completedNow = todos.filter((todo) => todo?.status === 'completed').length;
    if (completedNow > completedTodoCount) {
      runBudgetController.reset('completionAuditRedrives');
      runBudgetController.reset('noProgressRedriveStreak');
    }
    completedTodoCount = completedNow;
  };
  const hasUnfinishedTodos = () => todos.some(
    (todo) => todo && (todo.status === 'pending' || todo.status === 'in_progress'),
  );
  const updateTodos = (nextTodos) => {
    updateTodosCalled = true;
    todos = Array.isArray(nextTodos) ? nextTodos : [];
    noteTodoProgress();
    persistTodos();
  };
  const autoCompleteSeededTodo = (target) => {
    if (!todos.length) return;
    let changed = false;
    for (const todo of todos) {
      if (!todo || !todo.fromCoverage || todo.status === 'completed') continue;
      const item = String(todo.coverageItem || '');
      if (item && (target === item || target.endsWith(`:${item}`))) {
        todo.status = 'completed';
        changed = true;
      }
    }
    if (!changed) return;
    noteTodoProgress();
    persistTodos();
  };
  const recordEvidence = (toolCalls = [], toolResults = [], turnIndex = 0) => {
    if (!evidenceLedger) return;
    const coverageEnabled = enabled && isAskCoverageEnabled();
    toolCalls.forEach((call, index) => {
      const record = toolResults[index] || {};
      const result = record.result || record;
      evidenceLedger.recordTool(
        { name: call.name, input: call.input, ok: result?.error ? false : (record.ok ?? result?.ok) },
        result,
        { transcriptRef: `${sid}:turn:${turnIndex}:tool:${index}` },
      );
      if (isTransientRetryEnabled() && result?.error) {
        try {
          const targetHash = crypto.createHash('sha256')
            .update(JSON.stringify(call.input || {}))
            .digest('hex').slice(0, 16);
          evidenceLedger.recordToolFailure(call.name, targetHash, Boolean(result?.transient));
        } catch (error) {
          onEvidenceError('tool_failure', error);
        }
      }
      if (!coverageEnabled || call.name !== 'run_shell') return;
      const command = String(call.input?.command || '');
      const outputText = typeof result === 'string'
        ? result
        : String(result?.output ?? result?.stdout ?? result?.summary ?? '');
      try {
        const inventory = tryHarvestGwsSheetsInventory?.(command, outputText);
        if (inventory) evidenceLedger.recordInventory(inventory.source, inventory.items);
        const read = tryHarvestGwsSheetsRead?.(command);
        if (read) {
          evidenceLedger.recordRead('run_shell', read.target, { range: read.range });
          autoCompleteSeededTodo(read.target);
        }
      } catch (error) {
        onEvidenceError('coverage_harvest', error);
      }
    });
  };
  const seedCoverageTodos = () => {
    if (!enabled || !isAskCoverageEnabled()) return;
    if (coverageAutoSeedAttempted || updateTodosCalled) return;
    coverageAutoSeedAttempted = true;
    if (!evidenceLedger) return;
    const coverageRequirements = requirements.filter(
      (requirement) => requirement.kind === 'coverage' && requirement.set && requirement.truncatedCount == null,
    );
    const seeded = [];
    for (const requirement of coverageRequirements) {
      const verdict = coverageVerdict(requirement, evidenceLedger);
      if (verdict.unknown) continue;
      for (const item of verdict.missing) {
        if (seeded.length >= 10) break;
        seeded.push({
          id: `coverage_${item}_${seeded.length}`,
          content: `Read ${item} (coverage: the user asked for ${requirement.set.quantifier} ${requirement.set.name})`,
          status: 'pending',
          fromCoverage: true,
          coverageItem: item,
        });
      }
      if (seeded.length >= 10) break;
    }
    if (!seeded.length) return;
    todos = [...todos, ...seeded];
    persistTodos();
  };
  const auditHandback = (finalAnswer = '', hadEdit = false) => {
    if (!evidenceLedger) return null;
    const unfinished = hasUnfinishedTodos();
    if ((!hadEdit && !unfinished) || (!requirements.length && !unfinished)) {
      lastAudit = { ok: true, met: [], unproven: [], applicable: false };
      return lastAudit;
    }
    lastAudit = auditCompletion(requirements, evidenceLedger, { finalAnswer, todos });
    return lastAudit;
  };
  const snapshot = () => ({
    evidenceLedger,
    lastAudit,
    requirements,
    todos,
  });

  return Object.freeze({
    auditHandback,
    evidenceLedger,
    hasUnfinishedTodos,
    recordEvidence,
    requirements,
    seedCoverageTodos,
    snapshot,
    updateTodos,
  });
}

module.exports = { createCompletionAuditOwner };
