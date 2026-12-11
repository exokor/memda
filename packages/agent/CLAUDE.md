# memda — pointers & gotchas

See root `../../CLAUDE.md` first for service-management and
`/ctm-dev` safety rules — those are load-bearing and not repeated here.

## Fast loop

- **One test file** (hermetic runner, isolated env/tmp per file):
  `node tests/run-hermetic.js tests/<file>.test.js`
- **Only what changed vs main**: `npm run test:changed` (selects through the
  static require graph, `../../tools/test-impact-graph.js`, unioned with the file-stem
  rule).
- **One tier**: `node tests/run-hermetic.js --tier unit|integration|e2e|all`;
  `--slow` runs the opt-in `tests-slow/` tier alone (soaks, MLX/CUDA, training —
  900 s files, never part of the gate).
- **Shared fixtures**: `tests/helpers/temp-brain-db.js` (`cloneDb` — a byte copy
  of a pre-migrated brain, one `initDb` per file), `tests/helpers/coding-world.js`
  (`cloneWorld` git worlds), `tests/helpers/reserved-ports.js` (`pickPort()` /
  `pickPortNumber()` — lease first, never probe-close-rebind), `../../tools/wait-for.js`
  (`waitFor`). Hygiene rules H-3..H-8: `AGENTS.md`. Never run project tests with
  bare `node --test`; use `tests/run-hermetic.js <file>`, or `node
  ../../tools/with-test-slots.js -- node --test <files>` when you must run it directly
  (broker rule, `AGENTS.md` Test hygiene). `MEMDA_TEST_CONCURRENCY` is an upper
  bound only — the actual width is what the host slot broker grants.
- **Rerun-failed-once is ON by default**: default is
  `attempts=2` — a failed file gets one retry in a fresh isolated env. A file
  that fails then passes on retry is reported as **FLAKY**, never a plain
  pass, and is recorded as evidence to the machine-level store
  `~/.cache/ctm-memda-test-results/flake-events.jsonl`
  (`npm run test:flaky-report` summarizes both projects) — it does
  **not** fail the run. `MEMDA_TEST_FILE_ATTEMPTS=1` restores the old strict
  single-attempt behavior (no retry, no possible FLAKY).
- **Never auto-run sub-package suites** (e.g. anything under a nested
  `package.json`) as part of the top-level loop — run them explicitly, on
  their own, when you're actually changing that sub-package.

## Lint chain (`npm run lint`)

`lint:catches` (silent-catch), `lint:sse-senders`, `lint:shell-denies`,
`lint:zero-work-verdict`, `lint:verification-polarity`, then the ratchets:
- `lint:file-size` — frozen files/functions can't grow (config:
  `lint/file-size.config.json`).
- `lint:flag-read` — new raw `process.env.CTM_*`/`MEMDA_*` reads outside
  `lib/env-flags.js` (config: `lint/flag-read.config.json`).

## Seams

- `lib/env-flags.js` — `boolFlag`/`strFlag`, the one truthiness/string
  parser; route new env reads through here, not raw `process.env`.
- `lib/ctm-endpoint.js` — single source of truth for "where is CTM"
  (`ctmPort()`), replacing scattered `|| 3456` fallbacks. Four DI'd
  client sites intentionally keep their own local resolution — see the
  file's header comment before touching those.
- `../shared/host-identity.js` — `defaultInstanceId()`; `lib/brain-host-identity.js`
  derives the brain DB's instance id from it plus a path hash.
- `../../ARCHITECTURE.md` — read before non-trivial changes to loops, brain
  DB, scheduler, skills, or channels. Its **Design guardrails** section
  is the guardrail against the manager-of-managers anti-pattern: coordinate
  agents via data, never via a nested planner/manager tree.

## Test plan and evidence

Commit normally: the pre-commit hook runs the fast checks on the staged snapshot;
`land submit` lands it and the post-merge verifier runs the full suite after
landing. The full gate is optional — `bash ../../tools/test-gate.sh --commit` selects
the current worktree delta against HEAD (with `--staged-snapshot` for exact index
verification). Graph and
explicit fixture/asset ownership drive selection; timing history never drops tests.
Use `node ../../tools/test-plan.js --root .. --base HEAD --mode worktree --explain`
from this project to inspect the reasons. Both runners preserve first-attempt
failures, structured receipts and full output artifacts with bounded in-memory tails.


## Test output artifacts

External test receipts store clean-PASS output beside the receipt under `.output/`. Completed PASS directories carry completion metadata; retention keeps the newest 20 and prunes only metadata-valid PASS directories older than 7 days. Failed, flaky, active, invalid-metadata, and symlink paths are never pruned by the launcher.
