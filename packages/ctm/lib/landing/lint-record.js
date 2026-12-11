'use strict';
// `land lint` — the ONE producer of a tree's admission-lint verdict, so an agent can
// pay for the chain once on the tip it is about to submit instead of making the queue pay for it.
//
// An admission's lint result is CONTENT-addressed — `lint-cache/<tree>-<chainDigest>.json` — so a
// run recorded for tree T is exactly the run the next admission whose train tree is T would have made
// ("ADMITTED … lints 0s", proven live on job <job-id>). Nothing here re-implements the chain:
// `mergeFirst.mergedTreeLints` is the producer admission itself calls — the "one writer", and the
// same call the warm sweep makes — and it already reads the cache BEFORE spawning anything. So
// `land lint` and admission can never disagree about what a tree's verdict is, and a second `land lint`
// on the same tree spawns nothing at all.
//
// A cached verdict is honoured whatever the job's history. That half is in the admission
// (`merge-first.js#admitTrain` reads its exhausted-member escape after this cache lookup); this verb is
// what puts the verdict there for a member that was already requeued over an inconclusive chain.
//
// Exit codes: 0 PASS · 1 FAIL (every failing identity printed) · 3 UNFINISHED (a phase the bound
// killed — nothing was stored for it, so the tree is still unjudged) · 2 usage (a `--rev` this
// repository does not have).

const lintCache = require('./lint-cache');
const mergeFirst = require('./merge-first');
const train = require('./train');
const { loadTargetLandingConfig } = require('./config');
const { revParseOrNull } = require('./git');

// The verdict -> exit code table. UNFINISHED is 3 — the same "the queue could not answer" shape
// `land submit`'s conflict refusal uses — and never 1, which a script would read as "this tree is red".
const EXIT_CODES = Object.freeze({ PASS: 0, FAIL: 1, UNFINISHED: 3 });

// The tree's phases in chain order, as `{ phase, status, identities }`, read from the ONE record the
// run wrote (`lint-cache`), so a phase this call's cache served and a phase this call ran read back
// identically. A phase that reached NO verdict — the bound killed it, or the host errored — is stored
// nowhere (`lint-cache.phasesOfRuns`), and therefore reads back here as `status: null`: that is exactly
// how a caller tells "judged" from "not judged", and it is what makes the UNFINISHED verdict legible.
function phasesOf(root, tree, digest, entries) {
  const cached = tree && digest ? lintCache.readLintCache(root, tree, digest) : null;
  const phases = cached && cached.phases ? cached.phases : {};
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const phase = phases[entry.phase];
    return {
      phase: entry.phase,
      status: phase && typeof phase.status === 'number' ? phase.status : null,
      identities: phase && Array.isArray(phase.identities) ? phase.identities : [],
    };
  });
}

/**
 * Lint `rev`'s tree with the admission chain and record every finished phase (the producer
 * is `merge-first.js#mergedTreeLints`, the same one admission and the warm sweep call).
 *
 * A tree with no chain runs no phase and is a PASS with `phases: []` — there is nothing that could be
 * red on it, which is exactly how admission reads the same tree (`merge-first.js#noLints`). A cached
 * verdict for the same `(tree, digest)` is returned without spawning anything (`cached: true`).
 *
 * @param {{root: string, cwd: string, common: string}} ctx the landing context (`bin/land.js#context`)
 * @param {{rev?: string, signal?: AbortSignal}} [opts] `rev` is resolved to `${rev}^{tree}`
 * @returns {Promise<{tree: string|null, digest: string|null, cached: boolean,
 *   verdict: 'PASS'|'FAIL'|'UNFINISHED',
 *   phases: Array<{phase: string, status: number|null, identities: string[]}>, wallMs: number}>}
 * @throws a `usage` error when `rev` is not a revision of this repository
 */
async function recordTreeLint(ctx, { rev = 'HEAD', signal } = {}) {
  const started = Date.now();
  const commit = revParseOrNull(ctx.cwd, rev);
  if (!commit) {
    // A revision this repository does not have is the CALLER's mistake, not a verdict about a tree:
    // exit 2 with the name they used, never a fabricated tree or a silent HEAD.
    const error = new Error(`unknown revision ${JSON.stringify(rev)}`);
    error.code = 'usage';
    throw error;
  }
  const config = loadTargetLandingConfig(ctx.cwd);
  // The tree is the cache key's first half, so it is read once here and named on the row/label below.
  const tree = lintCache.treeOf(ctx.cwd, commit);
  const lints = await mergeFirst.mergedTreeLints({
    workdir: ctx.cwd,
    config,
    root: ctx.root,
    // The run's own id: `lint-<tree12>`. Admission names its run for the TRAIN (`admit-<jobId>`), so a
    // `land lint` run is never mistaken for one of its own worktrees or logs.
    jobId: `lint-${String(tree || commit).slice(0, 12)}`,
    commit,
    trainsRoot: train.trainsRoot(ctx.cwd, ctx.common).dir,
    signal,
  });
  const phases = phasesOf(ctx.root, tree, lints.digest, lints.entries);
  // A phase the bound killed judges nothing, so the tree is UNFINISHED rather than red —
  // reading it as FAIL is the one thing that would turn a slow host into a red tree.
  const verdict = lints.inconclusive.length ? 'UNFINISHED' : (lints.failures.length ? 'FAIL' : 'PASS');
  return { tree, digest: lints.digest, cached: lints.cached, verdict, phases, wallMs: Date.now() - started };
}

// The human summary: the verdict, the tree it is about, and — for every phase — its status and the
// identities a reader would need to act on. One line per phase, so a red tree names WHICH phase failed.
function lintReport(result) {
  const first = `${result.verdict} ${result.tree} digest ${String(result.digest).slice(0, 12)}`
    + ` in ${(result.wallMs / 1000).toFixed(1)}s${result.cached ? ' (cache hit)' : ''}`;
  const lines = [first];
  for (const phase of result.phases) {
    const status = phase.status === null ? 'no verdict' : (phase.status === 0 ? 'PASS' : `FAIL (${phase.status})`);
    lines.push(`  ${phase.phase}: ${status}`);
    for (const identity of phase.identities) lines.push(`    ${identity}`);
  }
  if (result.verdict === 'UNFINISHED') {
    lines.push('  nothing was recorded for the phase(s) above; the next run starts them again');
  }
  return lines.join('\n');
}

/**
 * `land lint [--rev <rev>] [--json]` — record `rev`'s tree and report the verdict.
 *
 * @param {{root: string, cwd: string, common: string}} ctx the landing context (`bin/land.js#context`)
 * @param {{flags: Set<string>, values: object}} values the parsed CLI options
 * @returns {Promise<number>} 0 PASS · 1 FAIL · 3 UNFINISHED · 2 usage
 */
async function cmdLint(ctx, values = {}) {
  const json = Boolean(values.flags && values.flags.has('json'));
  const rev = values.values && values.values.rev !== undefined ? values.values.rev : 'HEAD';
  const emit = (text) => process.stdout.write(`${text}\n`);
  let result;
  try {
    result = await recordTreeLint(ctx, { rev });
  } catch (error) {
    if (error && error.code === 'usage') {
      process.stderr.write(`land: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  if (json) emit(JSON.stringify(result));
  else emit(lintReport(result));
  return EXIT_CODES[result.verdict];
}

module.exports = { EXIT_CODES, recordTreeLint, cmdLint, lintReport };
