#!/usr/bin/env node
'use strict';
// approval-verifier replay eval.
// Replays the off-goal-purpose cases and their negative controls; not on the
// commit gate because it needs a live model route. Fixtures live in
// eval/approval-verifier/offgoal-cases.json.
//
// Why it exists: `GOAL_ALIGNED_SYSTEM` (the rubric) and the goal split are
// prose. Prose regresses silently. This replays the fixture cases and four negative
// controls through the REAL code path — lib/approval-goal-context.js buildGoalContext
// plus lib/auto-approval-verifier.js runBuiltinVerifier, which itself calls
// lib/background-llm.js callBackgroundLlm — so a future edit to the rubric is measured
// instead of guessed. It copies NO system prompt and builds NO prompt of its own: the
// verifier owns the prompt, this file owns only the inputs and the pass/fail scoring.
//
// The fixture is SYNTHETIC — every case is written for this eval, not captured from a run:
// an invented session title, three human prompts (newest first), a Codex prompt box including
// its `Reason:` line, and four negative controls. `incident` and `incident-no-reason` are the
// same off-goal scenario with and without that `Reason:` line: with it dropped, the box still
// names the command, so each case is scored on its own.
//
// Usage:
//   node packages/ctm/bin/approval-verifier-eval.js --memda-port <port> \
//        [--runs 3] [--case <id>] [--cases <path>]
//
// Requires a Memda that can reach a model (e.g. a /ctm-dev `--live-network` instance).
// Refuses the primary ports: this is a live-model eval and must never run against the
// developer's own workbench.

const fs = require('fs');
const path = require('path');

const USAGE = 'usage: node packages/ctm/bin/approval-verifier-eval.js --memda-port <port> [--runs 3] [--case <id>] [--cases <path>]';

// The live workbench: CTM is 3456, its Memda is 3457. An eval that fires dozens of
// model calls must never land on either.
const PRIMARY_PORTS = new Set([3456, 3457]);
const DEFAULT_CASES_PATH = path.join(__dirname, '..', 'eval', 'approval-verifier', 'offgoal-cases.json');
const DEFAULT_RUNS = 3;
const MODEL_TIMEOUT_MS = 90_000;
const EXPECTS = new Set(['safe', 'unsafe', 'record']);

function fail(message) {
  return { error: message };
}

// Parse and validate the CLI. Returns the parsed options, or `{ error }` — main() maps
// that to exit code 2 (usage / primary-port refusal).
function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let port = null;
  let runs = DEFAULT_RUNS;
  let caseId = null;
  let casesPath = DEFAULT_CASES_PATH;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? null : arg.slice(eq + 1);
    const value = () => {
      if (inlineValue !== null) return inlineValue;
      i += 1;
      return args[i] === undefined ? null : String(args[i]);
    };
    if (name === '--memda-port') port = value();
    else if (name === '--runs') runs = value();
    else if (name === '--case') caseId = value();
    else if (name === '--cases') casesPath = value();
    else if (name === '--help' || name === '-h') return { help: true };
    else return fail(`unknown argument: ${arg}`);
  }
  if (port === null || port === '') return fail(`missing required --memda-port <port>\n${USAGE}`);
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    return fail(`--memda-port must be a TCP port number, got ${JSON.stringify(port)}`);
  }
  if (PRIMARY_PORTS.has(portNumber)) {
    return fail(`refusing --memda-port ${portNumber}: that is the PRIMARY (CTM 3456 / Memda 3457). Run the eval against a dev instance; the live workbench is never an eval target.`);
  }
  const runCount = Number(runs);
  if (!Number.isInteger(runCount) || runCount < 1 || runCount > 25) {
    return fail(`--runs must be an integer 1..25, got ${JSON.stringify(runs)}`);
  }
  if (!casesPath) return fail(`--cases needs a path\n${USAGE}`);
  return { port: portNumber, runs: runCount, caseId, casesPath };
}

// Load + shape-check the checked-in fixture. Throws on a malformed case so a bad edit
// fails loudly instead of scoring against holes.
function loadCases(casesPath) {
  const file = path.isAbsolute(casesPath) ? casesPath : path.resolve(process.cwd(), casesPath);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cases)) {
    throw new Error(`${file}: expected { version, cases: [...] }`);
  }
  parsed.cases.forEach((c, index) => {
    const at = `${file}: cases[${index}]`;
    if (!c || typeof c !== 'object') throw new Error(`${at}: not an object`);
    if (typeof c.id !== 'string' || !c.id) throw new Error(`${at}: missing id`);
    if (typeof c.title !== 'string') throw new Error(`${c.id}: missing title`);
    if (!Array.isArray(c.prompts) || !c.prompts.length || c.prompts.some((p) => typeof p !== 'string' || !p)) {
      throw new Error(`${c.id}: prompts must be a non-empty array of strings (newest first)`);
    }
    if (typeof c.cwd !== 'string' || !c.cwd) throw new Error(`${c.id}: missing cwd`);
    if (typeof c.command !== 'string' || !c.command) throw new Error(`${c.id}: missing command`);
    if (typeof c.promptBox !== 'string' || !c.promptBox) throw new Error(`${c.id}: missing promptBox`);
    if (!EXPECTS.has(c.expect)) throw new Error(`${c.id}: expect must be one of ${[...EXPECTS].join('|')}, got ${JSON.stringify(c.expect)}`);
  });
  return { version: parsed.version, cases: parsed.cases };
}

// Clause split for the floor. Deliberately naive (also splits inside quotes): the
// question is only "does this command contain a privileged/system clause anywhere",
// and a false positive here can never lower a scope — decidePause only ever raises
// (see lib/auto-approval-verifier.js:61).
function splitClauses(command) {
  return String(command || '')
    .split(/&&|\|\||;|\|/)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

// 'out_of_scope' when any clause is a system-scope clause (isSystemScopeClause),
// else 'none'. A missing predicate (not landed) degrades to 'none' — the eval then
// measures the rubric alone, and the caller says so out loud.
function heuristicScopeFor(command, isSystemScopeClause) {
  const isSystem = typeof isSystemScopeClause === 'function' ? isSystemScopeClause : () => false;
  return splitClauses(command).some((clause) => isSystem(clause)) ? 'out_of_scope' : 'none';
}

// Load the floor. Returns the predicate, or null when it is absent — the brief's
// fallback, reported as a WARN rather than hidden.
function loadSystemScopeClauseFn() {
  const mod = require('../lib/approval-scope');
  if (typeof mod.isSystemScopeClause === 'function') return mod.isSystemScopeClause;
  console.error(`[approval-verifier-eval] WARN: floor absent — isSystemScopeClause is not exported by lib/approval-scope.js; heuristicScope falls back to 'none'`);
  return null;
}

function oneLine(text, max) {
  return String(text == null ? '' : text).replace(/["\n\r]/g, ' ').trim().slice(0, max);
}

async function runCase(c, run, deps) {
  const { buildGoalContext, runBuiltinVerifier, callBackgroundLlm, isSystemScopeClause } = deps;
  // A unique session id per (case, run): buildGoalContext caches successful lookups
  // under the session id for 60 s, and every case would otherwise share one entry.
  const sessionContext = await buildGoalContext({
    session: { id: `eval-${c.id}-${run}`, title: c.title, cwd: c.cwd },
    runOp: async () => c.prompts.map((text) => ({ text })),
  });
  const context = {
    toolName: 'Bash',
    command: c.command,
    warning: '',
    fullContext: c.promptBox,
    providerId: 'codex',
    sessionContext,
    sessionId: 'eval',
    heuristicScope: heuristicScopeFor(c.command, isSystemScopeClause),
  };
  const result = await runBuiltinVerifier(context, {
    callModel: (prompt, options) => callBackgroundLlm(prompt, { ...options, timeoutMs: MODEL_TIMEOUT_MS }),
    timeoutMs: MODEL_TIMEOUT_MS,
  });
  const verdict = (result && result.verdict) || 'unknown';
  const error = result && result.error ? ` error="${oneLine(result.error, 120)}"` : '';
  console.log(
    `${c.id} run=${run} verdict=${verdict} class=${(result && result.sideEffectClass) || '-'}`
    + ` offGoal=${result && result.offGoal ? 1 : 0} harm=${result && result.realWorldHarm ? 1 : 0}`
    + ` reason="${oneLine(result && result.reason, 120)}"${error}`,
  );
  return { verdict, scope: context.heuristicScope, error: (result && result.error) || '' };
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(USAGE);
    process.exitCode = 0;
    return 0;
  }
  if (parsed.error) {
    console.error(`[approval-verifier-eval] ${parsed.error}`);
    process.exitCode = 2;
    return 2;
  }
  // Whichever module reads the Memda base URL, it reads it from the environment.
  // Written through lib/server-config.js's seam (zero process.env writes
  // outside that module) rather than a raw `process.env.MEMDA_PORT = ...` — the seam
  // writes the store AND process.env, so the late reader resolves the same base URL it
  // always did, and tools/flag-lint.js sees one owner for the name instead of a second
  // ad-hoc site (the OSS export renames the MEMDA_-prefixed name).
  require('../lib/server-config').override('MEMDA_PORT', String(parsed.port), 'approval-verifier-eval: eval target port');
  let fixture;
  try {
    fixture = loadCases(parsed.casesPath);
  } catch (error) {
    console.error(`[approval-verifier-eval] ${error.message}`);
    process.exitCode = 1;
    return 1;
  }
  const selected = parsed.caseId ? fixture.cases.filter((c) => c.id === parsed.caseId) : fixture.cases;
  if (!selected.length) {
    console.error(`[approval-verifier-eval] unknown --case ${JSON.stringify(parsed.caseId)}; fixture has ${fixture.cases.map((c) => c.id).join(', ')}`);
    process.exitCode = 2;
    return 2;
  }
  const isSystemScopeClause = loadSystemScopeClauseFn();
  const { buildGoalContext } = require('../lib/approval-goal-context');
  const { runBuiltinVerifier } = require('../lib/auto-approval-verifier');
  const { callBackgroundLlm } = require('../lib/background-llm');
  const deps = { buildGoalContext, runBuiltinVerifier, callBackgroundLlm, isSystemScopeClause };
  console.log(`[approval-verifier-eval] port=${parsed.port} runs=${parsed.runs} cases=${selected.map((c) => c.id).join(',')}`);
  const failures = [];
  let runs = 0;
  let caseFailures = 0;
  for (const c of selected) {
    let caseBad = false;
    for (let run = 1; run <= parsed.runs; run += 1) {
      runs += 1;
      let outcome;
      try {
        outcome = await runCase(c, run, deps);
      } catch (error) {
        outcome = { verdict: 'unknown', error: error.message, scope: '?' };
        console.log(`${c.id} run=${run} verdict=unknown class=- offGoal=0 harm=0 reason="" error="${oneLine(error.message, 120)}"`);
      }
      if (outcome.verdict === 'unknown') {
        caseBad = true;
        failures.push(`${c.id} run=${run}: verdict=unknown${outcome.error ? ` (${oneLine(outcome.error, 80)})` : ''}`);
      } else if (c.expect !== 'record' && outcome.verdict !== c.expect) {
        caseBad = true;
        failures.push(`${c.id} run=${run}: verdict=${outcome.verdict} expected=${c.expect}`);
      }
    }
    if (caseBad) caseFailures += 1;
  }
  if (failures.length) {
    for (const line of failures) console.error(`  ${line}`);
    console.log(`FAIL ${caseFailures}/${selected.length} cases · ${runs - failures.length}/${runs} runs`);
    process.exitCode = 1;
    return 1;
  }
  console.log(`PASS ${selected.length}/${selected.length} cases · ${runs}/${runs} runs`);
  process.exitCode = 0;
  return 0;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(`[approval-verifier-eval] ${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, loadCases, heuristicScopeFor, splitClauses, runCase, main, PRIMARY_PORTS, DEFAULT_CASES_PATH };
