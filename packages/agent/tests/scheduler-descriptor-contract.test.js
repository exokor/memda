'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { supportedSchedulerWorkerJobs } = require('../lib/scheduler-worker-jobs');

// The memory maintenance jobs (`memory-consolidation`, `note-maintenance`) register from
// memory/memory-jobs.js — agent.js::main is at its function-size ceiling — so the production
// scheduler is the registrations in BOTH files. The worker case for a job lives in
// lib/scheduler-worker-jobs.js (`runSchedulerJob` + `supportedSchedulerWorkerJobs()`).
const SOURCE = [
  fs.readFileSync(path.resolve(__dirname, '..', 'agent.js'), 'utf8'),
  fs.readFileSync(path.resolve(__dirname, '..', 'memory', 'memory-jobs.js'), 'utf8'),
].join('\n');

test('every production scheduler descriptor is worker-backed or an explicit constant-time control', () => {
  const blocks = [...SOURCE.matchAll(/scheduler\.register\(\{([\s\S]*?)\n  \}\);/g)].map((match) => match[1]);
  // The `tasks` and `skills` registrations were replaced by the ONE
  // `jobs` registration. The dead `initiative` registration is deleted with
  // loops/initiative.js. `note-maintenance` was added, taking the count to
  // 19 descriptors across the two registration files.
  // A drop BELOW 14 means a descriptor stopped being recognised by the parser.
  assert.ok(blocks.length >= 14, 'static contract must enumerate the production scheduler');
  const supported = new Set(supportedSchedulerWorkerJobs());
  for (const block of blocks) {
    const name = block.match(/\n\s*name:\s*'([^']+)'/)?.[1];
    assert.ok(name, 'scheduler descriptor must have a static name');
    const explicitControl = /worker:\s*false/.test(block)
      && /workerHeavy:\s*false/.test(block)
      && /executionClass:\s*'constant-time-control'/.test(block);
    assert.ok(supported.has(name) || explicitControl, `${name} must be worker-backed or constant-time control`);
    assert.doesNotMatch(block, /workerFallbackLocal:\s*true/, `${name} must fail closed`);
  }
});

test('supportedSchedulerWorkerJobs() is exactly the registered worker-routed jobs plus the deferred boot jobs (no dead entries)', () => {
  const blocks = [...SOURCE.matchAll(/scheduler\.register\(\{([\s\S]*?)\n  \}\);/g)].map((match) => match[1]);
  const registeredWorkerJobs = blocks
    .map((block) => ({
      name: block.match(/\n\s*name:\s*'([^']+)'/)?.[1],
      control: /worker:\s*false/.test(block) && /executionClass:\s*'constant-time-control'/.test(block),
    }))
    .filter((job) => !job.control)
    .map((job) => job.name);
  const supported = supportedSchedulerWorkerJobs();
  assert.equal(new Set(supported).size, supported.length, 'no duplicate worker job names');
  const deferred = supported.filter((name) => name.startsWith('deferred:'));
  for (const name of deferred) {
    assert.ok(SOURCE.includes(`'${name}'`), `${name} is a worker job that agent.js never runs`);
  }
  assert.deepEqual(
    supported.filter((name) => !name.startsWith('deferred:')).sort(),
    [...registeredWorkerJobs].sort(),
    'every worker job is registered in agent.js and every registered non-control job has a worker case',
  );
});
