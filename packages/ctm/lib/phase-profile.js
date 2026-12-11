'use strict';

// Generic phase timing, modeled on lib/restart-profile.js's slowest-first one-liner, but as
// a factory with instance state instead of module globals so unrelated call sites (boot's
// conversation-storage migration, a future caller, tests) never share a clock or a mark list.
//
// This module only measures. A phase that throws is still recorded and the error still
// propagates -- callers must never change behaviour based on timing.

const { performance } = require('node:perf_hooks');

function createPhaseProfile(tag) {
  const label = String(tag);
  const startedAt = performance.now();
  const marks = [];
  let current = null;

  function mark(phaseLabel, ms) {
    const entry = {
      label: String(phaseLabel),
      ms: Math.round(ms),
      atMs: Math.round(performance.now() - startedAt),
    };
    marks.push(entry);
    return entry;
  }

  function measure(phaseLabel, fn) {
    const t0 = performance.now();
    current = String(phaseLabel);
    try {
      return fn();
    } finally {
      current = null;
      mark(phaseLabel, performance.now() - t0);
    }
  }

  async function measureAsync(phaseLabel, fn) {
    const t0 = performance.now();
    current = String(phaseLabel);
    try {
      return await fn();
    } finally {
      current = null;
      mark(phaseLabel, performance.now() - t0);
    }
  }

  function currentPhase() {
    return current;
  }

  // Slowest phase first: the point of the line is to answer "what ate the boot?" in one
  // glance, so the answer is the first row.
  function summary() {
    const total = Math.round(performance.now() - startedAt);
    const lines = [...marks]
      .sort((a, b) => b.ms - a.ms)
      .map((m) => `  ${String(m.ms).padStart(7)}ms  ${m.label} (at +${m.atMs}ms)`);
    const header = `[${label}] phases total=${total}ms (slowest first):`;
    return lines.length ? `${header}\n${lines.join('\n')}` : header;
  }

  return {
    mark,
    measure,
    measureAsync,
    current: currentPhase,
    summary,
  };
}

module.exports = { createPhaseProfile };
