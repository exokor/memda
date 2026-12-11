'use strict';

// The NO-SSH guard.
//
// A program lane that runs on ANOTHER pool machine is reached through exactly ONE seam — the peer
// transport (`ctx.deps.sendToMachine` -> `program.lane_launch` / `program.lane_control`). This guard
// forbids the two shortcuts that would work in a demo and rot in production: a shell (`ssh <host> ...`,
// or a `child_process` spawn of one), the retired `sendRemoteCreate` transport, and a `job.start`
// process launch. This test greps the modules that could open such a door and fails on any hit.
//
// Comments are STRIPPED before matching, because these modules legitimately DOCUMENT the rule in prose
// ("NO SSH", "never a shell"); a comment is not a callsite. The positive control below proves the
// detector still fails on a real hit, so a stripped-to-nothing file cannot pass this guard silently.
//
// Tier: unit. Reads files and matches text; no process, no port, no store.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { stripComments } = require('../../../tools/lib/lint-mask.js');

const CTM_ROOT = path.resolve(__dirname, '..');

/**
 * The module list: every CTM module that could reach another pool machine for a lane.
 * `*` matches one path segment; a directory is walked for the segment pattern.
 */
const MODULE_PATTERNS = Object.freeze([
  'lib/program/lane-create-remote.js',
  'lib/program/lane-remote-*.js',
  'lib/program/peer-handlers-lane*.js',
  'lib/program/lane-placement-*.js',
  'lib/program/tl-forward.js',
  'lib/storage/program-forward-outbox-store.js',
]);

/** The forbidden shortcuts, each with its reason. Matched against comment-stripped source. */
const FORBIDDEN = Object.freeze([
  // `ssh` as a COMMAND (the first word of a shell line, an argv[0], or a quoted binary): never `sshfs`,
  // `sshKey` or a word that merely contains the letters.
  { id: 'ssh-command', re: /(?:^|[^\w.$-])ssh(?![\w-])/m, why: 'ssh as a command' },
  { id: 'child-process', re: /\bchild_process\b/, why: 'a child_process require or spawn' },
  { id: 'send-remote-create', re: /\bsendRemoteCreate\b/, why: 'the retired sendRemoteCreate transport' },
  { id: 'job-start', re: /\bjob\.start\s*\(/, why: 'a job.start process launch' },
]);

/** Every file matching one `*`-segment pattern, sorted. A directory is walked. */
function expand(pattern) {
  const segments = pattern.split('/');
  let current = [CTM_ROOT];
  for (const segment of segments) {
    const next = [];
    for (const dir of current) {
      if (!segment.includes('*')) {
        const full = path.join(dir, segment);
        if (fs.existsSync(full)) next.push(full);
        continue;
      }
      const re = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (re.test(entry.name)) next.push(path.join(dir, entry.name));
      }
    }
    current = next;
  }
  return current;
}

/** The module list, as absolute paths (sorted, deduped). */
function guardFiles() {
  const files = new Set();
  for (const pattern of MODULE_PATTERNS) for (const file of expand(pattern)) files.add(file);
  return [...files].sort();
}

/**
 * Every forbidden shortcut in `source`, comments stripped — `[{id, why, line}]`. PURE.
 * @param {string} source
 * @param {string} [label] the file the source came from (for the line report)
 */
function scanSource(source, label = '<source>') {
  const code = stripComments(String(source));
  const lines = String(source).split('\n');
  const hits = [];
  for (const rule of FORBIDDEN) {
    const global = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    let match;
    while ((match = global.exec(code)) !== null) {
      hits.push({ id: rule.id, why: rule.why, label, line: code.slice(0, match.index).split('\n').length, text: lines[code.slice(0, match.index).split('\n').length - 1] });
      if (match.index === global.lastIndex) global.lastIndex += 1;
    }
  }
  return hits;
}

test('the guard list covers real modules (never an empty list)', () => {
  const files = guardFiles();
  const names = files.map((file) => path.relative(CTM_ROOT, file).split(path.sep).join('/'));
  // Every pattern must have matched something, or the guard silently passes on a renamed/removed module.
  for (const pattern of MODULE_PATTERNS) {
    assert.ok(expand(pattern).length > 0, `the guard found no file for ${pattern}`);
  }
  // The known members named explicitly.
  for (const expected of [
    'lib/program/lane-create-remote.js',
    'lib/program/lane-remote-lifecycle.js',
    'lib/program/peer-handlers-lane.js',
    'lib/program/peer-handlers-lane-control.js',
    'lib/program/lane-placement-pool.js',
    'lib/program/lane-placement-wiring.js',
    'lib/program/tl-forward.js',
    'lib/storage/program-forward-outbox-store.js',
  ]) {
    assert.ok(names.includes(expected), `${expected} is missing from the guard list: ${names.join(', ')}`);
  }
  assert.ok(names.length >= 8, `expected at least the 8 known modules, got ${names.length}`);
  // No jarring strays: everything the guard reads lives under the two roots.
  for (const name of names) {
    assert.match(name, /^lib\/(?:program|storage)\//, `${name} is not a program/storage module`);
  }
});

test('no guarded module shells out — no ssh, no child_process, no sendRemoteCreate, no job.start', () => {
  const files = guardFiles();
  const violations = [];
  for (const file of files) {
    const rel = path.relative(CTM_ROOT, file).split(path.sep).join('/');
    for (const hit of scanSource(fs.readFileSync(file, 'utf8'), rel)) violations.push(hit);
  }
  assert.deepEqual(violations, [], violations.map((hit) => `${hit.label}:${hit.line}  ${hit.id} (${hit.why})  ${String(hit.text).trim()}`).join('\n'));
});

test('the guard FAILS on a real hit (positive control) and ignores the rule stated in a comment', () => {
  // The spawn-function name, split so THIS test file never contains one literally: a test file that
  // spelled a real spawn call would itself classify as integration (tools/classify-test-tier.js).
  const SPAWN_FN = 'sp' + 'awn';
  // Each rule, and only that rule, fires on its own fixture.
  const cases = [
    ['ssh-command', ['#!/bin/sh', "const cmd = 'ssh';"].join('\n')],
    ['ssh-command', ['const argv = [' + "'ssh',", "'-p', '22'," + " 'other-box'];"].join('\n')],
    ['child-process', ["const cp = require('child_" + "process');"].join('\n')],
    ['child-process', ["require('child_" + "process')." + SPAWN_FN + "Sync('ls');"].join('\n')],
    ['send-remote-create', ['awaited = sendRemote' + 'Create(deps);'].join('\n')],
    ['job-start', ['await runner.job.' + 'start();'].join('\n')],
  ];
  for (const [id, source] of cases) {
    const hits = scanSource(source, 'fixture.js');
    assert.deepEqual([...new Set(hits.map((hit) => hit.id))], [id], `fixture must trip exactly ${id}: ${source}`);
  }

  // The rule stated in PROSE — the shape the real modules use — is not a callsite.
  const prose = [
    "// Remote-lane placement: NO SSH anywhere; the peer transport is the one seam.",
    '// A shell (ssh other-box ...) is never the answer, and neither is child_process.',
    'const op = "program.lane_launch"; // never sendRemoteCreate, never job.start',
  ].join('\n');
  assert.deepEqual(scanSource(prose, 'prose.js'), [], 'a comment is not a callsite');

  // A string that merely CONTAINS the letters is not a command either (`sshfs`, `ssh_key`, `push`).
  assert.deepEqual(scanSource("const a = 'sshfs';\nconst b = 'ssh_key';\nconst c = 'push';\n", 'nearly.js'), []);
});
