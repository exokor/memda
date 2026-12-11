'use strict';
// The nightly node same-run resume contract. Two seams are driven from the SHIPPED script
// text -- never a hand-built copy:
//   * tools/nightly-gate.sh's node resume loop (`nightly_node_phase`), with
//     `nightly_node_once` / `nightly_node_resume_pause` stubbed so a re-entry costs no
//     wall time and a test can pick each attempt's exit status and evidence;
//   * tools/test-gate.sh's `--resume-from` plumbing (`resume_receipt_for_phase` +
//     `node_invocation_args`), which is how a prior partial receipt reaches a phase's
//     runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { binScript } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The scripts, from THIS tree's own entry-script directory ('bin' here, 'tools' in the export),
// so the path is resolved by the same probe the product uses rather than by a layout literal.
const nightlyPath = binScript('nightly-gate.sh', __dirname, { root: REPO_ROOT });
const gatePath = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });

// Same brace-counting extraction the render-loop test uses (tests-integration/
// browser-release-operator-process.test.js), so both loops are driven the same way.
function extractShellFunction(script, name) {
  const marker = `${name}() {`;
  const start = script.indexOf(marker);
  assert.ok(start >= 0, `${name} is kept in ONE function`);
  let depth = 0;
  for (let index = script.indexOf('{', start); index < script.length; index += 1) {
    if (script[index] === '{') depth += 1;
    else if (script[index] === '}') { depth -= 1; if (depth === 0) return script.slice(start, index + 1); }
  }
  throw new Error(`${name} has no closing brace`);
}

function makePriorEvidenceRoot(dir) {
  const receiptDir = path.join(dir, 'node-evidence.prior', 'root-full', 'artifacts', 'run-1');
  fs.mkdirSync(receiptDir, { recursive: true });
  fs.writeFileSync(path.join(receiptDir, 'result.json'), JSON.stringify({ tree: 'a'.repeat(40), lane: 'root-full', tests: [] }));
  // ctm-full/memda-full write their partial receipt DIRECTLY into the prepared invocation
  // dir (project_result_environment binds <PROJECT>_TEST_RESULT_PATH to <invocationDir>/result.json),
  // next to the started.json planResume needs as its sibling.
  for (const phase of ['ctm-full', 'memda-full']) {
    const invocationDir = path.join(dir, 'node-evidence.prior', phase);
    fs.mkdirSync(invocationDir, { recursive: true });
    fs.writeFileSync(path.join(invocationDir, 'result.json'), JSON.stringify({ tree: 'a'.repeat(40), lane: phase, tests: [] }));
    fs.writeFileSync(path.join(invocationDir, 'started.json'), JSON.stringify({ version: 1, invocationId: phase, producerPid: 1, projectRoot: invocationDir, requestedFiles: [] }));
  }
  return path.join(dir, 'node-evidence.prior');
}

// Each step names its exit status and whether the attempt left a node-evidence root
// holding a phase receipt (the resumable case) or nothing at all.
function runNightlyNodeLoop({ steps, cap = 6 }) {
  const script = fs.readFileSync(nightlyPath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-nightly-node-'));
  try {
    const evidence = makePriorEvidenceRoot(dir);
    const stepScript = steps.map((step, index) => `
if [ "$n" -eq ${index + 1} ]; then
  echo "attempt $n: ${step.label || `status-${step.status}`}"
${step.evidence ? `  echo "[test-gate] node evidence root: ${evidence}"\n` : ''}  return ${step.status}
fi`).join('');
    const driver = `
set -uo pipefail
TIER_LABEL=full
GATE_LOG="${dir}/node-gate.log"
NIGHTLY_NODE_ATTEMPT_CAP=${cap}
NIGHTLY_NODE_RESUME_PAUSE_MS=1000
${extractShellFunction(script, 'nightly_node_resume_root')}
${extractShellFunction(script, 'nightly_node_should_resume')}
nightly_node_resume_pause() { echo "pause $1"; }
ATTEMPTS_FILE="${dir}/attempts"
nightly_node_once() {
  local n
  n=$(( $(cat "$ATTEMPTS_FILE" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$ATTEMPTS_FILE"
${stepScript}
  echo "attempt $n: unexpected"; return 1
}
${extractShellFunction(script, 'nightly_node_phase')}
nightly_node_phase
printf 'STATUS=%s ATTEMPTS=%s LOGFAIL=%s EXITFAIL=%s\\n' "$GATE_STATUS" "$(cat "$ATTEMPTS_FILE")" "$NODE_LOG_FAILURE" "$NODE_EXIT_FAILURE"
`;
    return { out: execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir }), dir, evidence };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the nightly resumes an INCONCLUSIVE node gate and stops on the resumed PASS', () => {
  const { out } = runNightlyNodeLoop({ steps: [
    { status: 3, evidence: true, label: 'inconclusive' },
    { status: 0, label: 'pass' },
  ] });
  assert.match(out, /attempt 1: inconclusive/, out);
  assert.match(out, /node gate INCONCLUSIVE \(rc 3\) with resumable evidence; resuming from .* \(attempt 2\)/, out);
  assert.match(out, /pause 1000/, 'the re-entry paused through the stub-able function');
  assert.match(out, /attempt 2: pass/, out);
  assert.match(out, /STATUS=0 ATTEMPTS=2 LOGFAIL=0 EXITFAIL=0/, out);
  assert.doesNotMatch(out, /attempt 3/, 'a completed PASS never re-enters');
});

test('the nightly never re-enters on a FAIL (rc 1)', () => {
  const { out } = runNightlyNodeLoop({ steps: [
    { status: 1, evidence: true, label: 'failed' },
    { status: 0, label: 'pass' },
  ] });
  assert.match(out, /attempt 1: failed/, out);
  assert.match(out, /STATUS=1 ATTEMPTS=1 /, out);
  assert.doesNotMatch(out, /attempt 2/, 'rc 1 stops the loop');
});

test('the nightly does not resume an INCONCLUSIVE gate that left no evidence', () => {
  const { out } = runNightlyNodeLoop({ steps: [{ status: 3, evidence: false, label: 'inconclusive-no-evidence' }] });
  assert.match(out, /STATUS=3 ATTEMPTS=1 /, out);
  assert.doesNotMatch(out, /attempt 2/, 'rc 3 with no node-evidence root stops the loop');
});

test('the nightly stops at the resume attempt cap', () => {
  const { out } = runNightlyNodeLoop({
    cap: 3,
    steps: [
      { status: 3, evidence: true, label: 'one' },
      { status: 3, evidence: true, label: 'two' },
      { status: 3, evidence: true, label: 'three' },
      { status: 0, label: 'pass' },
    ],
  });
  assert.match(out, /attempt 3: three/, out);
  assert.match(out, /node resume attempt cap \(3\) reached; stopping/, out);
  assert.match(out, /STATUS=3 ATTEMPTS=3 /, out);
  assert.doesNotMatch(out, /attempt 4/, 'the cap is a hard stop');
});

test('a fast-tier run never resumes', () => {
  const script = fs.readFileSync(nightlyPath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-fast-'));
  try {
    const evidence = makePriorEvidenceRoot(dir);
    const driver = `
set -uo pipefail
TIER_LABEL=fast
GATE_LOG="${dir}/node-gate.log"
printf '[test-gate] node evidence root: %s\\n' "${evidence}" > "$GATE_LOG"
${extractShellFunction(script, 'nightly_node_resume_root')}
${extractShellFunction(script, 'nightly_node_should_resume')}
R="$(nightly_node_should_resume 3 "$GATE_LOG")"
printf 'RESUME=[%s]\\n' "$R"
`;
    const out = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.match(out, /RESUME=\[\]/, 'a fast-tier gate is never resumed, even with evidence');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the nightly resumes when only a ctm-full/memda-full receipt (invocation-dir layout) was banked', () => {
  const script = fs.readFileSync(nightlyPath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-direct-'));
  try {
    const evidence = makePriorEvidenceRoot(dir);
    fs.rmSync(path.join(evidence, 'root-full'), { recursive: true, force: true });
    const driver = `
set -uo pipefail
TIER_LABEL=full
GATE_LOG="${dir}/node-gate.log"
printf '[test-gate] node evidence root: %s\\n' "${evidence}" > "$GATE_LOG"
${extractShellFunction(script, 'nightly_node_resume_root')}
${extractShellFunction(script, 'nightly_node_should_resume')}
R="$(nightly_node_should_resume 3 "$GATE_LOG")"
printf 'RESUME=[%s]\\n' "$R"
`;
    const out = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.ok(out.includes(`RESUME=[${evidence}]`), `a root holding only invocation-dir receipts is resumable: ${out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('item 3: the --resume-from root is never reaped, even when old and past the newest-20 cutoff', () => {
  const script = fs.readFileSync(gatePath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-reap-'));
  try {
    const results = path.join(dir, 'results');
    fs.mkdirSync(results);
    const roots = [];
    for (let index = 0; index < 25; index += 1) {
      const root = path.join(results, `node-evidence.${String(index).padStart(2, '0')}`);
      fs.mkdirSync(path.join(root, 'root-full', 'artifacts', 'run-1'), { recursive: true });
      roots.push(root);
    }
    // Deterministic newest-first ordering, and every root is well past the 7-day age gate
    // (`find -mtime +7` truncates to whole days, so an exactly-8-day fixture sits on the
    // boundary and is not reliably eligible).
    const base = Date.now() - 10 * 86400 * 1000;
    roots.forEach((root, index) => { const when = new Date(base + index * 3600 * 1000); fs.utimesSync(root, when, when); });
    // `ls -1dt | tail -n +21` therefore offers roots[0..4]; roots[0] is the resume root.
    const protectedRoot = roots[0];
    const driver = `
set -uo pipefail
${extractShellFunction(script, 'reap_stale_node_evidence')}
reap_stale_node_evidence ${JSON.stringify(fs.realpathSync(results))} ${JSON.stringify(path.join(dir, 'current'))} ${JSON.stringify(protectedRoot)}
`;
    const out = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.equal(fs.existsSync(protectedRoot), true, `the resume root survived:\n${out}`);
    assert.equal(fs.existsSync(path.join(protectedRoot, 'root-full', 'artifacts', 'run-1')), true, 'its phase receipts survived too');
    for (const root of roots.slice(1, 5)) assert.equal(fs.existsSync(root), false, `${root} was reaped`);
    for (const root of roots.slice(5)) assert.equal(fs.existsSync(root), true, `${root} is inside the newest 20 and was never a candidate`);
    // The gate must therefore canonicalize the caller's spelling before the reap comparison.
    assert.match(script, /reap_stale_node_evidence "\$results_real" "\$NODE_EVIDENCE_ROOT" "\$\{RESUME_FROM_ROOT:-\}"/);
    assert.match(script, /RESUME_FROM_ROOT="\$\(cd "\$RESUME_FROM_ROOT" 2>\/dev\/null && pwd -P\)"/);
    // Without the third argument (an ordinary run) the oldest root IS reaped.
    const ordinary = execFileSync('bash', ['-c', `
set -uo pipefail
${extractShellFunction(script, 'reap_stale_node_evidence')}
reap_stale_node_evidence ${JSON.stringify(fs.realpathSync(results))} ${JSON.stringify(path.join(dir, 'current'))}
`], { encoding: 'utf8', cwd: dir });
    assert.match(ordinary, /node-evidence reaped: /, ordinary);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('item 3: the nightly always resumes from the NEWEST root its latest attempt wrote', () => {
  const script = fs.readFileSync(nightlyPath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-newest-'));
  try {
    // The shipped loop truncates the gate log once and then `tee -a`s every attempt, so the
    // LAST root line in an accumulating multi-attempt log is the newest attempt's.
    const log = path.join(dir, 'node-gate.log');
    fs.writeFileSync(log, [
      '[test-gate] node evidence root: /results/node-evidence.aaa',
      '[test-gate] VERDICT: INCONCLUSIVE',
      '[test-gate] node evidence root: /results/node-evidence.bbb',
      '[test-gate] VERDICT: INCONCLUSIVE',
      '',
    ].join('\n'));
    const driver = `
set -uo pipefail
${extractShellFunction(script, 'nightly_node_resume_root')}
printf 'ROOT=[%s]\\n' "$(nightly_node_resume_root ${JSON.stringify(log)})"
`;
    const out = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.match(out, /ROOT=\[\/results\/node-evidence\.bbb\]/, out);
    // and the loop truncates the log before the first attempt, so an attempt never sees the previous attempt's root
    assert.match(script, /^\s*: > "\$GATE_LOG"$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the gate hands a phase its prior partial receipt, and nothing without one', () => {
  const script = fs.readFileSync(gatePath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-gate-args-'));
  try {
    const prior = makePriorEvidenceRoot(dir);
    const driver = (resumeRoot) => `
set -uo pipefail
RESUME_FROM_ROOT=${JSON.stringify(resumeRoot)}
PLAN_PERSISTED_FILE=""
NODE_INVOCATION_PHASES=(root-full)
NODE_INVOCATION_DIRS=("${dir}/current/root-full")
${extractShellFunction(script, 'resume_receipt_for_phase')}
${extractShellFunction(script, 'node_invocation_index')}
${extractShellFunction(script, 'node_invocation_args')}
printf 'ARGS=[%s]\\n' "$(node_invocation_args root-full)"
`;
    const withPrior = execFileSync('bash', ['-c', driver(prior)], { encoding: 'utf8', cwd: dir });
    const expected = path.join(prior, 'root-full', 'artifacts', 'run-1', 'result.json');
    assert.match(withPrior, /--gate-invocation/, withPrior);
    assert.ok(withPrior.includes(`--resume-from ${expected}`), `the phase got its prior receipt\n${withPrior}`);
    const withoutPrior = execFileSync('bash', ['-c', driver('')], { encoding: 'utf8', cwd: dir });
    assert.doesNotMatch(withoutPrior, /--resume-from/, 'an ordinary run passes no resume flag');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B a chained root without a phase receipt follows resume-source back to the root that has one', () => {
  const script = fs.readFileSync(gatePath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-chain-'));
  try {
    // Root N: the phase's receipt (artifacts layout) with its started.json sibling.
    const n = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.N-')));
    const nReceiptDir = path.join(n, 'root-full', 'artifacts', 'run-1');
    fs.mkdirSync(nReceiptDir, { recursive: true });
    fs.writeFileSync(path.join(nReceiptDir, 'result.json'), JSON.stringify({ tree: 'a'.repeat(40), lane: 'root-full', tests: [] }));
    // Root N+1: resumed from N, but root-full never ran -> NO receipt for it, only resume-source.
    const np1 = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.N1-')));
    fs.writeFileSync(path.join(np1, 'resume-source'), `${n}\n`);
    const driver = (root) => `
set -uo pipefail
RESUME_FROM_ROOT=${JSON.stringify(root)}
PLAN_PERSISTED_FILE=""
NODE_INVOCATION_PHASES=(root-full)
NODE_INVOCATION_DIRS=("${dir}/current/root-full")
${extractShellFunction(script, 'resume_receipt_for_phase')}
${extractShellFunction(script, 'node_invocation_index')}
${extractShellFunction(script, 'node_invocation_args')}
printf 'ARGS=[%s]\\n' "$(node_invocation_args root-full)"
`;
    const out = execFileSync('bash', ['-c', driver(np1)], { encoding: 'utf8', cwd: dir });
    const expected = path.join(n, 'root-full', 'artifacts', 'run-1', 'result.json');
    assert.ok(out.includes(`--resume-from ${expected}`), `the chain fell back to N's receipt\n${out}`);
    // Bounded: a self-referential chain terminates with no receipt rather than looping forever.
    fs.writeFileSync(path.join(np1, 'resume-source'), `${np1}\n`);
    const selfRef = execFileSync('bash', ['-c', driver(np1)], { encoding: 'utf8', cwd: dir, timeout: 15000 });
    assert.doesNotMatch(selfRef, /--resume-from/, 'a self-referential chain stops with no receipt');
    // A chain whose roots hold no receipt at all yields nothing (an ordinary full run).
    const empty = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.empty-')));
    fs.writeFileSync(path.join(empty, 'resume-source'), `${np1}\n`);
    const none = execFileSync('bash', ['-c', driver(empty)], { encoding: 'utf8', cwd: dir });
    assert.doesNotMatch(none, /--resume-from/, 'no receipt anywhere in the chain -> ordinary run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B the gate records its own --resume-from source in the new root', () => {
  const script = fs.readFileSync(gatePath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-write-'));
  try {
    const evidenceBase = path.join(dir, 'evidence');
    fs.mkdirSync(evidenceBase);
    const prior = path.join(dir, 'node-evidence.prior');
    fs.mkdirSync(prior);
    const driver = (resumeFrom) => `
set -uo pipefail
ROOT=${JSON.stringify(REPO_ROOT)}
GATE_TMP=${JSON.stringify(path.join(dir, 'gate-tmp'))}
mkdir -p "$GATE_TMP"
EVIDENCE_ROOT_OVERRIDE=${JSON.stringify(evidenceBase)}
RESUME_FROM_ROOT=${JSON.stringify(resumeFrom)}
NODE_EVIDENCE_ROOT=""
NODE_EVIDENCE_NEEDED=0
NODE_GATE_TREE_ATTEMPTED=0
NODE_GATE_TREE=""
${extractShellFunction(script, 'ensure_node_evidence')}
ensure_node_evidence
printf 'SOURCE=[%s]\\n' "$(cat "$NODE_EVIDENCE_ROOT/resume-source" 2>/dev/null)"
`;
    const out = execFileSync('bash', ['-c', driver(prior)], { encoding: 'utf8', cwd: dir });
    assert.ok(out.includes(`SOURCE=[${prior}]`), `the new root records the source it resumed from\n${out}`);
    // An ordinary run (no --resume-from) records no chain.
    const plain = execFileSync('bash', ['-c', driver('')], { encoding: 'utf8', cwd: dir });
    assert.match(plain, /SOURCE=\[\]/, 'an ordinary run records no resume source');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (B) nightly follow-up: the newest node-evidence root may have banked NOTHING of its
// own (its whole node run resumed from an earlier attempt), leaving only the `<root>/resume-source`
// pointer the gate wrote. nightly_node_should_resume must follow that chain -- the SAME signal the
// gate's resume_receipt_for_phase walks, bounded to 16 hops -- and resume from the nearest ancestor
// that DID bank a receipt, instead of giving up and starting an ordinary, whole-inventory nightly.
test('B nightly_node_should_resume follows resume-source back when the newest root banked no receipt', () => {
  const script = fs.readFileSync(nightlyPath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-nightly-chain-'));
  try {
    // The ancestor that DID bank a root-full receipt (artifacts layout).
    const older = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.old-')));
    const olderReceipt = path.join(older, 'root-full', 'artifacts', 'run-1');
    fs.mkdirSync(olderReceipt, { recursive: true });
    fs.writeFileSync(path.join(olderReceipt, 'result.json'), JSON.stringify({ tree: 'a'.repeat(40), lane: 'root-full', tests: [] }));
    // The newest root: no phase receipt of its own, only the resume-source pointer to `older`.
    const newest = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.new-')));
    fs.writeFileSync(path.join(newest, 'resume-source'), `${older}\n`);
    const logFile = path.join(dir, 'gate.log');
    fs.writeFileSync(logFile, `[test-gate] node evidence root: ${newest}\n`);
    const driver = `
set -uo pipefail
TIER_LABEL=full
${extractShellFunction(script, 'nightly_node_resume_root')}
${extractShellFunction(script, 'nightly_node_should_resume')}
printf 'ROOT=[%s]\\n' "$(nightly_node_should_resume 3 ${JSON.stringify(logFile)})"
`;
    const out = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.ok(out.includes(`ROOT=[${older}]`), `the chain fell back to the ancestor holding a receipt\n${out}`);
    // Regression: a newest root that itself holds a receipt is still returned (no chain needed).
    const selfContained = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'node-evidence.self-')));
    const selfReceipt = path.join(selfContained, 'ctm-full');
    fs.mkdirSync(selfReceipt, { recursive: true });
    fs.writeFileSync(path.join(selfReceipt, 'result.json'), JSON.stringify({ tree: 'a'.repeat(40), lane: 'ctm-full', tests: [] }));
    fs.writeFileSync(logFile, `[test-gate] node evidence root: ${selfContained}\n`);
    const direct = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir });
    assert.ok(direct.includes(`ROOT=[${selfContained}]`), `a root with its own receipt resumes directly\n${direct}`);
    // Bounded: a self-referential chain terminates with nothing rather than looping forever.
    fs.writeFileSync(path.join(newest, 'resume-source'), `${newest}\n`);
    fs.writeFileSync(logFile, `[test-gate] node evidence root: ${newest}\n`);
    const selfRef = execFileSync('bash', ['-c', driver], { encoding: 'utf8', cwd: dir, timeout: 15000 });
    assert.match(selfRef, /ROOT=\[\]/, 'a self-referential chain stops with no receipt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the gate finds a ctm-full/memda-full receipt that sits directly in the invocation dir', () => {
  const script = fs.readFileSync(gatePath, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-daily-gate-args-'));
  try {
    const prior = makePriorEvidenceRoot(dir);
    const driver = (resumeRoot) => `
set -uo pipefail
RESUME_FROM_ROOT=${JSON.stringify(resumeRoot)}
PLAN_PERSISTED_FILE=""
NODE_INVOCATION_PHASES=(ctm-full memda-full)
NODE_INVOCATION_DIRS=("${dir}/current/ctm-full" "${dir}/current/memda-full")
${extractShellFunction(script, 'resume_receipt_for_phase')}
${extractShellFunction(script, 'node_invocation_index')}
${extractShellFunction(script, 'node_invocation_args')}
printf 'CTM=[%s]\\nMEMDA=[%s]\\n' "$(node_invocation_args ctm-full)" "$(node_invocation_args memda-full)"
`;
    const out = execFileSync('bash', ['-c', driver(prior)], { encoding: 'utf8', cwd: dir });
    // project_result_environment's layout: the receipt IS <root>/<phase>/result.json, with its
    // started.json beside it -- what planResume's sibling lookup requires.
    assert.ok(out.includes(`--resume-from ${path.join(prior, 'ctm-full', 'result.json')}`), `ctm-full got its prior receipt\n${out}`);
    assert.ok(out.includes(`--resume-from ${path.join(prior, 'memda-full', 'result.json')}`), `memda-full got its prior receipt\n${out}`);
    // Each phase is handed its OWN receipt, never its sibling's.
    assert.doesNotMatch(out.split('MEMDA=')[0], /memda-full\/result.json/, 'ctm-full is never handed the memda receipt');
    const withoutPrior = execFileSync('bash', ['-c', driver('')], { encoding: 'utf8', cwd: dir });
    assert.doesNotMatch(withoutPrior, /--resume-from/, 'an ordinary run passes no resume flag');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
