'use strict';

function shouldPersistCodexStartupResume(session, dbModule) {
  const transitionId = String(session?._modelExecutionRecipe?.transitionId || '');
  if (!transitionId) return true;
  if (typeof dbModule?.getCodingModelTransition !== 'function') return false;
  try {
    const transition = dbModule.getCodingModelTransition(transitionId);
    return transition?.state === 'committed';
  } catch {
    return false;
  }
}

function persistCodexStartupResumeFromLink({ session, dbModule, persist } = {}) {
  if (!shouldPersistCodexStartupResume(session, dbModule)) return false;
  if (typeof persist !== 'function') return false;
  persist();
  return true;
}

module.exports = { shouldPersistCodexStartupResume, persistCodexStartupResumeFromLink };
