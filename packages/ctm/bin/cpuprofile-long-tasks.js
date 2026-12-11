#!/usr/bin/env node
'use strict';

// CPU-profile long-task analyzer.
//
// Reads a V8 `.cpuprofile` (the format CTM writes on SIGUSR2) and reports where the main
// thread's wall time went: total duration, busy/gc time, the top self and top inclusive app
// frames, the long non-idle runs ("long tasks") with their dominant stacks, and a task
// histogram. Pure `fs` read, no dependencies.
//
// Usage: node bin/cpuprofile-long-tasks.js <file.cpuprofile> [minMs=50]
//
// Attribution follows the scratch reference: each sample's time delta is credited to the
// sampled node's self time and to every distinct frame on its stack for inclusive time.
// A run of consecutive samples whose function is not "(idle)" is one "long task" — those
// runs may span several macrotasks, so each value is an upper bound on a single block.

const fs = require('node:fs');
const { CTM_DIR_CANDIDATES } = require('@memda/shared/repo-root');

// A sample on either of these contributes no busy time at all (the run is broken only by
// "(idle)"; "(program)" and "(garbage collector)" extend a run, as in the reference).
const NON_BUSY_FRAME_NAMES = new Set(['(idle)', '(program)']);
const GC_FRAME_NAME = '(garbage collector)';
// The CTM project's own directory in whichever layout this script runs in (`packages/ctm` here;
// a legacy tools-checkout spelling comes from the one legacy source, never a literal). Every
// candidate is escaped so its `/` and `.` are literal in the alternation.
const CTM_DIR_ALT = CTM_DIR_CANDIDATES.map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
// Frames whose name matches here print under "top inclusive"; long-task stacks are kept only
// when the frame's url matches the narrower APP_STACK_RE.
const APP_FRAME_RE = new RegExp(`${CTM_DIR_ALT}|memda|lib/|server/`);
const APP_STACK_RE = new RegExp(`${CTM_DIR_ALT}|memda`);
const HISTOGRAM_EDGES_MS = [16, 50, 100, 200, 500, 1000];
const TOP_SELF_LIMIT = 25;
const TOP_INCLUSIVE_LIMIT = 40;
const STACK_KEY_FRAMES = 4;
const STACK_KEY_TAIL = ' > … ';
const LONG_TASK_FRAMES = 3;
const LONG_TASK_LIMIT = 25;
const DEFAULT_MIN_MS = 50;

// `a/b/packages/ctm/lib/x.js` -> `packages/ctm/lib/x.js` (keeps the tail from
// the last project boundary, matching the reference exactly).
function normalizeUrl(url) {
  return String(url || '').replace(new RegExp(`^.*/(${CTM_DIR_ALT}|memda|node_modules)/`), '$1/');
}

function frameName(callFrame) {
  const functionName = callFrame.functionName || '(anon)';
  // V8 always carries a numeric lineNumber; the `?? -1` only keeps a hand-written profile
  // from rendering "NaN" (it is identity for every real profile).
  const line = (callFrame.lineNumber ?? -1) + 1;
  return `${functionName}@${normalizeUrl(callFrame.url)}:${line}`;
}

// Pure: profile in, report data out. No I/O, no globals.
function analyzeCpuProfile(profile, { minMs = DEFAULT_MIN_MS } = {}) {
  const nodes = Array.isArray(profile && profile.nodes) ? profile.nodes : [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of nodes) for (const child of node.children || []) parent.set(child, node.id);

  const stackOf = (id) => {
    const frames = [];
    let cursor = id;
    while (cursor != null) {
      const node = byId.get(cursor);
      if (!node) break;
      frames.push(node);
      cursor = parent.get(cursor);
    }
    return frames.reverse();
  };

  const startTime = profile && profile.startTime ? profile.startTime : 0;
  const rawSamples = Array.isArray(profile && profile.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile && profile.timeDeltas) ? profile.timeDeltas : [];
  // Absolute timestamp of every sample: startTime + the running sum of timeDeltas.
  let clock = startTime;
  const samples = rawSamples.map((id, index) => {
    clock += timeDeltas[index] || 0;
    return { id, t: clock };
  });
  const endTime = profile && typeof profile.endTime === 'number' ? profile.endTime : startTime;
  const durationMs = (endTime - startTime) / 1000;

  const selfMs = new Map();
  let busyMs = 0;
  let gcMs = 0;
  for (let i = 0; i < samples.length - 1; i += 1) {
    const node = byId.get(samples[i].id);
    if (!node) continue;
    const deltaMs = (samples[i + 1].t - samples[i].t) / 1000;
    const functionName = node.callFrame.functionName;
    if (NON_BUSY_FRAME_NAMES.has(functionName)) continue;
    if (functionName === GC_FRAME_NAME) gcMs += deltaMs;
    busyMs += deltaMs;
    const key = frameName(node.callFrame);
    selfMs.set(key, (selfMs.get(key) || 0) + deltaMs);
  }

  // Inclusive time: every distinct frame on the sampled node's stack (deduplicated within a
  // single stack), except idle/program samples, which have no app time to attribute.
  const inclusiveMs = new Map();
  for (let i = 0; i < samples.length - 1; i += 1) {
    const node = byId.get(samples[i].id);
    if (!node) continue;
    const functionName = node.callFrame.functionName;
    if (NON_BUSY_FRAME_NAMES.has(functionName)) continue;
    const deltaMs = (samples[i + 1].t - samples[i].t) / 1000;
    const seen = new Set();
    for (const frame of stackOf(samples[i].id)) {
      const key = frameName(frame.callFrame);
      if (seen.has(key)) continue;
      seen.add(key);
      inclusiveMs.set(key, (inclusiveMs.get(key) || 0) + deltaMs);
    }
  }

  // Long tasks: maximal runs of consecutive non-idle samples. Only "(idle)" breaks a run,
  // so a run may span several macrotasks (see the header note in formatReport).
  const runs = [];
  let current = null;
  for (let i = 0; i < samples.length - 1; i += 1) {
    const node = byId.get(samples[i].id);
    if (!node) continue;
    const deltaMs = (samples[i + 1].t - samples[i].t) / 1000;
    if (node.callFrame.functionName === '(idle)') {
      if (current) { runs.push(current); current = null; }
      continue;
    }
    if (!current) current = { startOffsetMs: (samples[i].t - startTime) / 1000, ms: 0, frames: new Map() };
    current.ms += deltaMs;
    const appFrames = stackOf(samples[i].id).filter((frame) => APP_STACK_RE.test(frame.callFrame.url || ''));
    const head = appFrames.slice(0, STACK_KEY_FRAMES).map((frame) => frameName(frame.callFrame)).join(' > ');
    const key = appFrames.length > STACK_KEY_FRAMES
      ? `${head}${STACK_KEY_TAIL}${frameName(appFrames[appFrames.length - 1].callFrame)}`
      : head;
    current.frames.set(key, (current.frames.get(key) || 0) + deltaMs);
  }
  if (current) runs.push(current);

  const longTasks = runs
    .filter((run) => run.ms >= minMs)
    .sort((a, b) => b.ms - a.ms)
    .map((run) => ({
      startOffsetMs: run.startOffsetMs,
      ms: run.ms,
      frames: [...run.frames].sort((a, b) => b[1] - a[1]).slice(0, LONG_TASK_FRAMES),
    }));

  const histogram = {};
  for (const edge of HISTOGRAM_EDGES_MS) histogram[edge] = runs.filter((run) => run.ms >= edge).length;

  return {
    durationMs,
    busyMs,
    gcMs,
    topSelf: [...selfMs].sort((a, b) => b[1] - a[1]).slice(0, TOP_SELF_LIMIT),
    topInclusive: [...inclusiveMs]
      .filter(([key]) => APP_FRAME_RE.test(key))
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_INCLUSIVE_LIMIT),
    longTasks,
    histogram,
  };
}

const padMs = (value, width) => value.toFixed(0).padStart(width);

// The CLI's whole stdout, so the wording is testable without spawning a process.
function formatReport(result, { minMs = DEFAULT_MIN_MS } = {}) {
  const lines = [];
  const busyPct = result.durationMs > 0 ? (100 * result.busyMs) / result.durationMs : 0;
  lines.push(`duration ${result.durationMs.toFixed(0)} ms, busy ${result.busyMs.toFixed(0)} ms (${busyPct.toFixed(1)}%), gc ${result.gcMs.toFixed(0)} ms`);

  lines.push('--- top self');
  for (const [key, ms] of result.topSelf) lines.push(`${padMs(ms, 7)}  ${key}`);

  lines.push('--- top inclusive (app frames)');
  for (const [key, ms] of result.topInclusive) lines.push(`${padMs(ms, 7)}  ${key}`);

  const longSum = result.longTasks.reduce((sum, task) => sum + task.ms, 0);
  lines.push(`--- long tasks >= ${minMs} ms: ${result.longTasks.length} (sum ${longSum.toFixed(0)} ms); by duration`);
  lines.push('    each value is an upper bound on a single block: a run of consecutive non-idle');
  lines.push('    samples may span several macrotasks');
  for (const task of result.longTasks.slice(0, LONG_TASK_LIMIT)) {
    lines.push(`${padMs(task.ms, 6)} ms at +${(task.startOffsetMs / 1000).toFixed(1)}s`);
    for (const [key, ms] of task.frames) lines.push(`        ${padMs(ms, 5)}  ${key.slice(0, 330)}`);
  }

  const histogram = HISTOGRAM_EDGES_MS.map((edge) => `${edge}+:${result.histogram[edge]}`).join(' ');
  lines.push(`task histogram ${histogram}`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const file = argv[0];
  if (!file) {
    process.stderr.write('usage: node bin/cpuprofile-long-tasks.js <file.cpuprofile> [minMs=50]\n');
    process.exitCode = 2;
    return;
  }
  const minMs = Number(argv[1] || DEFAULT_MIN_MS);
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  process.stdout.write(formatReport(analyzeCpuProfile(profile, { minMs }), { minMs }));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { analyzeCpuProfile, formatReport };
