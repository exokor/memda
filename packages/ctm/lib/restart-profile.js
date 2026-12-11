'use strict';

// Phase timing for the restart/shutdown teardown, so a slow restart names the statement
// that cost the time instead of leaving a silent hole in the log.
//
// Restarts can leave the main thread off-CPU for a long stretch, so a slow restart
// cannot be attributed to a phase: between the `[restart-ledger]` line and the WAL
// checkpoint the teardown printed nothing at all. Boot, by contrast, has had
// `[boot-profile]` for exactly this reason.
//
// Deliberately not flag-gated: a restart happens rarely, the cost is one performance.now()
// per phase, and a diagnostic that is off by default is off when you need it.
//
// This module only measures. It must never change teardown behaviour, so every entry point
// is total: a phase that throws is still recorded and the error still propagates.

const { performance } = require('node:perf_hooks');

let _profile = null;
let _current = null;

function reset() {
  _profile = { startedAt: performance.now(), startedIso: new Date().toISOString(), marks: [] };
  _current = null;
  return _profile;
}

function _ensure() {
  if (!_profile) reset();
  return _profile;
}

// Record a phase that took `ms` milliseconds. `atMs` is its offset from reset(), which is
// what lets a reader line the phases up against the wall-clock gap in ctm.err.
function mark(label, ms) {
  const p = _ensure();
  p.marks.push({
    label: String(label),
    ms: Math.round(ms),
    atMs: Math.round(performance.now() - p.startedAt),
  });
  return p.marks[p.marks.length - 1];
}

// The phase currently in flight, or null. A teardown that hangs forever never reaches
// summary(), so this is the only thing that can name it -- read it from a diagnostics
// route or a debugger while the process is still stuck.
function current() {
  return _current;
}

function measure(label, fn) {
  const t0 = performance.now();
  _current = String(label);
  try {
    return fn();
  } finally {
    _current = null;
    mark(label, performance.now() - t0);
  }
}

async function measureAsync(label, fn) {
  const t0 = performance.now();
  _current = String(label);
  try {
    return await fn();
  } finally {
    _current = null;
    mark(label, performance.now() - t0);
  }
}

function getProfile() {
  if (!_profile) return null;
  return {
    startedIso: _profile.startedIso,
    totalMs: Math.round(performance.now() - _profile.startedAt),
    marks: _profile.marks.map((m) => ({ ...m })),
  };
}

// Slowest phase first: the point of the line is to answer "what ate the restart?" in one
// glance, so the answer is the first row.
function summary() {
  if (!_profile || _profile.marks.length === 0) return '[restart-profile] (no phases)';
  const total = Math.round(performance.now() - _profile.startedAt);
  const lines = [..._profile.marks]
    .sort((a, b) => b.ms - a.ms)
    .map((m) => `  ${String(m.ms).padStart(7)}ms  ${m.label} (at +${m.atMs}ms)`);
  return `[restart-profile] total=${total}ms, phases (slowest first):\n${lines.join('\n')}`;
}

module.exports = { reset, mark, measure, measureAsync, current, getProfile, summary };
