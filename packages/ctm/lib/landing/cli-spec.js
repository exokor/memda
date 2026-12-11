'use strict';
// The `land` CLI's usage text and per-verb flag table, moved out of bin/land.js (which sits at its
// file-size freeze) so a new verb's two rows do not grow the dispatcher. bin/land.js re-exports both.

function usageText(WAIT_TIMEOUT_S) {
  return [
    'usage: land <command> [options]',
    '',
    '  land init [--guard] [--agent-file CLAUDE.md|AGENTS.md]',
    '  land guard install',
    '  land submit [--branch <name>] [--title <text>] [--priority normal|high|urgent] [--reason <text>] [--queue-anyway] [--wait] [--json]',
    '  land merge --owner-directed --quote "<exact words>" [--branch <ref>] [--json]',
    '  land merge --receipt <receiptId> [--json]',
    '  land merge-check <receiptId> [--json]',
    '  land run [--once]',
    '  land verify [--target <name>] [--repo <path>] [--json]',
    '  land verify --tip <sha> --identity <key>[,<key>...] [--timeout-ms <n>] [--json] [--advance]',
    '  land import --repo <path> --bundle <file> --proofs <json> --from <boxId> [--session <id>] [--json]',
    '  land hold [--until <ISO|30m|4h>] [--reason <text>] [--include-sync]',
    '  land resume',
    '  land priority <jobId> normal|high|urgent [--reason <text>] [--json]',
    '  land status [--json] [--read-only] [--repo <path>] [--radar-for <branch>[,<branch>]]',
    `  land wait <jobId> [--timeout-s ${WAIT_TIMEOUT_S}]`,
    '  land inspect <jobId> [--repo <path>]',
    '  land cancel <jobId> [--force]',
    '  land requeue <jobId> [--json]',
    '  land release <jobId> [--json]',
    '  land conflicts [--with <branch>] [--json]',
    '  land claim <path>... [--ttl-h 4] [--session <id>] [--json]',
    '  land unclaim [--session <id>] [--json]',
    '  land record-proof --tree <oid> --plan-base <rev> --log <path> --seconds <n> [--selection <json-file>] [--commit <sha>] [--json]',
    '  land report merge-delta [--json]',
    '  land sync [--wait] [--pull-only] [--no-restart] [--restart-now] [--json] [--fleet] [--bootstrap] [--manifest <file>] [--dry-run]',
    '  land resolve <jobId> --worktree <dir> [--wait] [--json]',
    '  land resolve <jobId> --claim [--session <id>] [--json]',
    '  land doctor [--json]',
    '  land stats [--since <ISO>] [--json] [--check]',
    '  land lint [--rev <rev>] [--json]',
    '  land rule status|close <reason> [--json]',
    '  land mirror init --integrator-repo <path> [--box-id <id>] [--json]',
  ].join('\n');
}

const FLAG_SPECS = Object.freeze({
  init: { bool: ['guard'], value: ['agent-file'] },
  guard: { bool: [], value: [] },
  submit: { bool: ['wait', 'json', 'queue-anyway'], value: ['branch', 'title', 'priority', 'reason', 'via'] },
  // The integrator half of a forward — runs ON the integrator, so `--repo` names the
  // checkout (ssh carries no cwd). The mirror's half is its ordinary `submit`.
  import: { bool: ['json'], value: ['repo', 'bundle', 'proofs', 'from', 'session'] },
  // The CTM-internal half only — CTM writes the receipt and spawns this. The agent-facing
  // `--owner-directed --quote` front door adds its own flags to this row.
  merge: { bool: ['json', 'owner-directed'], value: ['receipt', 'quote', 'branch'] },
  'merge-check': { bool: ['json'], value: [] },
  run: { bool: ['once'], value: [] },
  // One gate run for the current tip, or a named no-op.
  // The same verb also runs a bounded REPLAY of named identities at a named
  // tip — `--tip <sha>`, `--identity <key>[,<key>...]` (a canonical `kind\0phase\0file` key; several are
  // named comma-separated, per the `--radar-for` idiom above — `parseArgs` keeps only the last value of
  // a repeated flag, so a repeatable form is not the house convention), the whole-verb `--timeout-ms`,
  // and the `--advance` opt-in that lets a fully-green replay move the fence.
  verify: { bool: ['json', 'advance'], value: ['target', 'repo', 'tip', 'identity', 'timeout-ms'] },
  hold: { bool: ['include-sync'], value: ['until', 'reason'] },
  resume: { bool: [], value: [] },
  priority: { bool: ['json'], value: ['reason'] },
  status: { bool: ['json', 'read-only'], value: ['repo', 'radar-for'] }, // `--read-only` writes nothing under the landing root (the successor probe)
  wait: { bool: [], value: ['timeout-s'] },
  inspect: { bool: [], value: ['repo'] }, // As for `status`, a mirror reads this job on the integrator over the transport (ssh carries no cwd)
  cancel: { bool: ['force'], value: [] },
  // The third stop kind — `land requeue <job>`, nothing to force and no target to name.
  requeue: { bool: ['json'], value: [] },
  release: { bool: ['json'], value: [] },
  conflicts: { bool: ['json'], value: ['with'] },
  claim: { bool: ['json'], value: ['ttl-h', 'session'] },
  unclaim: { bool: ['json'], value: ['session'] },
  'record-proof': { bool: ['json'], value: ['tree', 'plan-base', 'log', 'seconds', 'selection', 'commit'] },
  report: { bool: ['json'], value: [] },
  // `--fleet`: walk this machine's ordered repo list (`<CTM data dir>/fleet-sync.json`)
  // through the same single-repo sync, in order, stopping at the first failure. Absent list ⇒ the repo
  // of the cwd alone, so `--fleet` is a superset of the plain verb.
  // `--no-restart` is the flag form of `LAND_SYNC_NO_RESTART=1` — the caller owns the restart
  // (`land sync --fleet` schedules ONE after the whole walk) and the move reports
  // `restart: {spawned: false, reason: 'suppressed'}`.
  // `--bootstrap` makes the same walk clone missing repos and run each repo's hooks/policy/
  // profiles, then verify; `--manifest <file>` seeds a fresh machine's list; `--dry-run` prints the
  // plan and writes nothing. `--bootstrap`/`--manifest`/`--dry-run` apply only to the fleet walk.
  sync: { bool: ['wait', 'json', 'pull-only', 'no-restart', 'restart-now', 'fleet', 'bootstrap', 'dry-run'], value: ['manifest'] },
  resolve: { bool: ['wait', 'json', 'claim'], value: ['worktree', 'session'] },
  doctor: { bool: ['json'], value: [] },
  stats: { bool: ['json', 'check'], value: ['since'] },
  // The tree's admission-lint verdict, recorded in the tree-keyed cache so the queue does not
  // re-run the chain for it (`lib/landing/lint-record.js`).
  lint: { bool: ['json'], value: ['rev'] },
  integrator: { bool: ['json', 'check', 'outgoing'], value: ['box-id'] },
  // `land mirror init --integrator-repo <path> [--box-id <id>] [--json]` configures THIS checkout
  // as a same-host forwarding mirror (lib/landing/mirror-cli.js). `--integrator-repo` is required; the
  // box id is optional (minted when absent).
  mirror: { bool: ['json'], value: ['integrator-repo', 'box-id'] },
});

module.exports = { usageText, FLAG_SPECS };
