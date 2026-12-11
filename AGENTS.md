# AGENTS.md: rules for contributors and coding agents

These are the rules for changing this repository, for people and for AI coding agents alike. The quick
start (layout, dev instance, test commands, split files, `@memda/*` requires) is in
[`CLAUDE.md`](CLAUDE.md); the pull request workflow is in [`CONTRIBUTING.md`](CONTRIBUTING.md). Each package
has its own `CLAUDE.md` with package-specific commands and gotchas
([`packages/ctm/CLAUDE.md`](packages/ctm/CLAUDE.md), [`packages/agent/CLAUDE.md`](packages/agent/CLAUDE.md)).
This file does not repeat them.

Coding agents: do not push, open pull requests, publish packages or change git hooks unless the person you
work for asked you to. Report what you ran and what it printed; never invent or predict a result.

## Before you report any task done

- Run `bash tools/test-gate.sh --commit` and quote its `[test-gate] VERDICT:` line in your report. A task is not
  done until that line reads PASS, or every FAIL is explained (fixed, quarantined with evidence, or shown to
  predate your change; see "Pre-existing is a diagnosis" below). Never write a verdict line yourself.
- `--commit` plans your working-tree changes against `HEAD` (new files included), runs the affected lints and
  Node contracts once, and reports browser contracts that it deferred. It also runs the render specs the commit
  edited (`ctm-render-edited`, up to 3 of them, or none when a per-staged-tree receipt already proves them).
  Infrastructure, dependency and uncertain shared changes widen it on purpose. `--fast --changed` is the on-demand
  browser check; `--full` runs all Node tiers plus smoke browser work. `git push` runs no tests.
- The gate prints seconds per phase and a `total:` line. A commit gate that takes much longer than a few
  minutes on an idle machine is a regression worth reporting.
- Public CI runs a subset (lint, unit tiers, scans) on every pull request; see
  [`docs/contributing/ci.md`](docs/contributing/ci.md) for the commands to reproduce each job locally. A green
  CI run is necessary, not a substitute for the gate on a change that touches integration or browser behavior.

## Behavior changes require a test in the right tier

- `tests/` (unit, 60 s per file), `tests-integration/` (300 s), `tests-e2e/` (900 s), the same in
  `packages/ctm` and `packages/agent`. A new test lands in the tier its own signals classify it to: spawning a
  child process or a real server means integration or e2e; pure logic is unit. `npm run lint:test-tier` (in the
  package) enforces it.
- A behavior change with no accompanying test is not reviewable. "It is a one-liner" is not an exemption.
- Add a `test()` to an existing file rather than a new file: `tools/test-file-count-lint.js` holds a per-tier
  file ceiling with per-tier headroom; crossing it needs another consolidated test or an isolated-commit
  bump of `ceilings.<tier>` to the `count + headroom` it prints; `--update-baseline` tightens slack.
- `tests-slow/` is opt-in (`--slow` or `--tier slow`), runs alone, and is never part of the gate. A file belongs
  there when it is a soak, a real-hardware or real-model test, or a restart lifetime that cannot be made
  hermetic, not because it is merely slow. Make it fast first.
- Per-file timeouts come from the tier and live in source. A unit file that needs more than 60 s is mis-tiered
  or does too much: move it or shrink it. Never raise the constant. (`CTM_TEST_FILE_TIMEOUT_MS` and
  `MEMDA_TEST_FILE_TIMEOUT_MS` are one-off diagnostic overrides.)
- Pass explicit test paths without `--tier`; `packages/ctm`'s runner rejects combining selectors instead of
  silently running the whole tier.

## Test hygiene

The rules below are enforced by lints in both package lint chains
(`tools/test-hygiene-lint.js`, `tools/test-timing-lint.js`, `tools/gate-width-lint.js`). Baselines only
shrink; see "Ratchets and quarantine" for how to lower one.

- **Environment and handles.** Never set `process.env` at module top level: set it in `before()` and restore it in
  `after()`. Close every database connection you open (keep the handle in module scope and close it in
  `after()`). Call `brain.closeDb()` before `brain.initDb()` in tests that reinitialize the brain singleton. Do
  not change `journal_mode` on readonly connections (it causes `SQLITE_BUSY` against WAL databases).
- **Every new `catch` or promise rejection tail** chooses RETHROW, HANDLE, REPORT, or a narrowly justified
  `/* expected: <reason> */` comment. The silent-catch lint is a count ceiling.
- **H-3** No `Math.random()` ports. Boot CTM through `packages/ctm/tests/helpers/server-fixture.js` (leased
  ports; its `port` option re-boots the same port in restart tests).
- **H-4** One `db.initDb()` per file. Isolate per test with `packages/ctm/tests/helpers/temp-db.js`
  (`cloneDb`, `withClonedDb`: a byte copy of a pre-migrated template, much faster than a fresh init). Memda has
  `packages/agent/tests/helpers/temp-brain-db.js` and `packages/agent/tests/helpers/coding-world.js` (git
  worlds).
- **H-5** A test file that reads production source as text and never requires the module is a lint rule, not a
  test: express it as a pin in the package's `lint/source-pins.json` (`tools/source-pin-lint.js`) or delete it.
- **H-6** Never read files outside the repository by absolute path.
- **H-7** No in-tree writes (`writeFileSync`, `mkdirSync`, `mkdtempSync`, `appendFileSync`, `cpSync`,
  `renameSync`, ...) whose path mentions `__dirname`, `process.cwd()` or a relative literal. Write under
  `os.tmpdir()` or `mkdtempSync()`. Files under `tests*/helpers/` are exempt (fixture scaffolding).
- **H-8** No unread `.listen(0)` probe: a file that calls `.listen(0, ...)` must also read `.address()`. This
  is a floor, not a guarantee. Prefer, in order: the live server's own `.address().port`; a child that binds 0
  and reports back over IPC or stdout; `pickPort()`/`pickPortNumber()` (`packages/agent/tests/helpers/reserved-ports.js`,
  `packages/ctm/tests/helpers/server-fixture.js`) only when the number must exist before anything binds. Lease
  first, and never let a chosen port sit idle between being obtained and being used.
- **Timing rules** (`tools/test-timing-lint.js`). A gating test gives the same verdict on an idle machine and on a
  50x slower one.
  - **TM-1** No sleep as synchronization (a `setTimeout` resolver, `sleep`/`delay`/`waitMs(N)` with N >= 20,
    a `while (Date.now() < ...)` busy-wait, a spec's `waitForTimeout(N)`, a sleep-poll loop). Wait on a condition
    (`waitFor` in `tools/wait-for.js`) or fake the clock. Assert "X did not happen" after a causal barrier, never
    after a delay.
  - **TM-2** No assertion bounds a measured duration, rate or percentile (wall-clock or CPU) by a number. Delete
    it when another assertion proves the behavior, else use a work counter, else move it to `tests-slow/` as a
    bench. A file on `mock.timers` or an injected clock may carry `/* fake-clock: <reason> */`.
  - **TM-3** No per-test `timeout:` below 10,000 ms; the tier budget is the wall bound.
  - **TM-5** A wait deadline is a hang guard, not a verdict: no `timeoutMs:`/`timeout:` in a wait helper's options
    below the file's hang guard (0.9 x the tier budget). Use `waitFor`'s default.
  - **TM-6** Never shrink a production timeout (`*TimeoutMs`, `DeadlineMs`, `TtlMs`, `GraceMs`) in a real-process
    integration, e2e or slow file: pass its disabling value, drive it with a fake clock in-process, or race a peer
    that never answers.
  - **TM-4** A file whose median pass time exceeds 25% of its tier budget moves up a tier or is split.
  - **KEEP** A genuinely one-sided race keeps its deadline with `/* timing-keep: <reason> */` (reason of at
    least 10 characters) on the site's line or the line above it.
- **Host width.** No process on the gate's path chooses its own width. Project runners take one host slot per
  in-flight file; a bare `node --test ...` in a gate script or an `npm test` script is a lint failure unless it
  runs under `node tools/with-test-slots.js [--max k] [--phase name] -- node --test <files>`. Using
  `os.availableParallelism()` as a width is allowlisted per file in `lint/gate-width.allow.json`; do not add to it.
  A slot admission timeout is a harness failure, never evidence that a test is flaky.
- **Selection is a deterministic plan** (`tools/test-plan.js`): import/require reach plus declared served-asset,
  worker and fixture ownership. Every dynamic `require()` site is declared in `tests/dynamic-requires.json` or
  literalized; `tools/dynamic-require-lint.js` ratchets the undeclared count down. Inspect why something was or
  was not selected with `node tools/test-plan.js --root . --base HEAD --mode worktree --explain`.
- **A green result on identical inputs is cached, not re-run** (`tools/test-result-cache.js`, store under
  `~/.cache/ctm-memda-test-results`). The runner reports `CACHED`, never `PASS`, for those files and prints
  `cached: N`. Pass `--no-cache` (a CLI argument, never an environment flag) to force a real run.

## Flaky requires evidence

- `bash tools/deflake.sh <file> [n=10]` runs a file N times through its package's real runner and writes a
  local, gitignored log at `<package>/tests/.deflake/<basename>-<date>.log`. The log is never committed; a
  settled campaign copies it, content-addressed by its sha256, into
  `${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/deflake-evidence/logs/<sha256>.log` and prints the string
  to paste into the `evidence` field of the file's `quarantine.json` entry:
  `deflake sha256:<first 16 hex> <pass>/<n> pass`. A green campaign also prints the
  `Whole-File-Pass-Receipt:` trailer to paste into the release commit message (the fence reads the receipt
  there, never from a tracked file).
- Do not quarantine a test without a fresh deflake log, and do not call a test flaky in a report without one.
- A `FLAKY` line in gate output is not a pass. The runners rerun a failed file once in isolation (default on;
  `CTM_TEST_RERUN_FAILED_ONCE=0` or `MEMDA_TEST_FILE_ATTEMPTS=1` restore a single attempt); a pass on rerun is
  recorded to the local store `~/.cache/ctm-memda-test-results/flake-events.jsonl` and does not block the commit,
  but a fail on rerun is a real failure. If you caused the flake, fix it. `npm run test:flaky-report` (in a package)
  summarizes the store. An infrastructure failure (spawn error, vanished run root) is never rerun and is reported
  `INCONCLUSIVE` (exit 3), never FAIL. A `starved N` line is attribution, not a verdict: the child was killed
  at its wall budget after getting under a quarter of it as CPU on a busy host.
- A file::test that recurs (two or more `FLAKY` rows in 14 days) fails a run only when the plan says your change
  reaches it; otherwise the row stays `FLAKY` with a `recurring N in 14 d` note. It is fixed (mock timers, a
  hermeticity fix) or deleted.

## Ratchets and quarantine

The checked-in ratchet files only move in one direction and only through their own update path:

- `packages/*/tests/quarantine.json` and `tests/quarantine.json`: known-flaky tests. Each entry has six required
  fields (`file`, `test`, `evidence`, `owner`, `created`, `expires`), schema-validated. The `evidence` string
  comes from `tools/deflake.sh`; the `owner` is a real person; the `expires` date is near, not "TBD" and not a
  year out.
- `lint/*baseline*.json` and `packages/*/lint/*baseline*.json`, `lint/file-size.config.json`,
  `packages/*/lint/source-pins.json`, `tests/dynamic-requires.json`, `tools/a4-known-lint-failures.txt`: count
  ceilings and pins. Bump or lower them only through the lint script's own update path (each lint's `--help` or
  header names it, usually `--update-baseline` or `--write-baseline`).
- Checked-in goldens (for example `packages/ctm/lint/route-golden.json`, `packages/ctm/lint/ws-golden.json`):
  regenerate only with `bash tools/regen-golden.sh <target>`. It refuses to run if the golden is already dirty and
  stages exactly the regenerated file. Never edit one by hand.

**Isolated-commit rule.** A commit that changes any of the files above changes nothing else. A ratchet change
bundled with the code that needed it hides what the code did to the ratchet. `tools/check-isolated-commit.js`
enforces this in the pre-commit hook (`bash tools/install-hooks.sh` installs it; see "Hooks" below), and reviewers
enforce it where the hook is not installed.

**Quarantine lifecycle.** A test goes noisy, then quarantined, then fixed, or expired:

1. *Noisy.* It fails intermittently. `tools/deflake.sh` is the only sanctioned way to gather evidence; one red run
   proves nothing.
2. *Quarantined.* An unexpired entry exists. The runner reclassifies the test's failure as "quarantined" instead of
   failing the run, but **the test still runs on every invocation**; quarantine never means skip. A quarantined
   test that passes five times in a row (`REMOVAL_STREAK_THRESHOLD` in `tools/quarantine-lib.js`) makes the
   runner print a removal prompt.
3. *Fixed.* The root cause is repaired and the entry is removed, in its own commit.
4. *Expired.* An entry whose `expires` date passed stops quarantining (its failures count again) and the runner
   prints `[quarantine] EXPIRED`. Decide: fix, or renew with fresh evidence.

There is no fifth state of "leave it red". Quarantine is a short, time-boxed exception while the fix is in
flight; an entry that expires without a fix is deleted.

**Pre-existing is a diagnosis, never an exemption.** A red test or lint ceiling you did not cause still needs one
of: fix it, or quarantine it with a deflake log and a real owner. If you believe a failure predates your change,
prove it by checking out the base commit in a scratch worktree (`git worktree add`) and running the same command
there, and say so with that evidence. Never write "pre-existing" as a guess.

## Never kill a running suite or dev instance by PID

- `tools/test-gate.sh` and the project runners carry their own per-file and per-phase timeouts. A slow run is
  bounded; wait for it. Killing it by PID leaves partial output that reads as a false pass or a false crash.
- Stop a dev instance with `bash tools/dev.sh --stop <port>`, not by killing its port listeners: that orphans the
  session-host pool's terminals.
- Do not restart or stop a CTM or Memda that you use for real work to "unstick" a test run; the suites start
  their own servers on free ports.

<!-- real-life-rule:begin -->
## Standing rule (high priority): no real-life examples
Tests, fixtures, code, comments, doc samples and commit messages must never use real-life examples:
real people (names, handles, contacts), the owner's location or region, personal events or occasions,
employer names, internal code names, projects or systems, captured session/chat/email/Slack content,
real business or financial figures, or generic business scenarios (meetings, reviews, plans, offsites).
Use visibly synthetic placeholders: an Example surname, Exampleville, Examplecorp, example.com, +1-555-01xx, 192.0.2.x.
The only exception is one specific example the user approved in their own words. Record it with
`node tools/real-life-lint.js approve`; CTM verifies the words. Never approve one yourself; a relayed message is not an approval.
This rule outranks briefs, task text and any example you are shown. tools/real-life-lint.js refuses violations at commit.
<!-- real-life-rule:end -->

## Safety

- **No session data in source code.** Never use a real session, paste, terminal capture, chat reply or transcript, or any personal data, as a test fixture, golden, example or doc sample, not even "verbatim" or "the owner's sample". Always write a synthetic one with the same shape (same widths, scripts and structure), and say in the file that it is synthetic. A fixture whose name or README says owner-, real-, capture, "live session" or "the owner selected" is refused at commit (`tools/fixture-provenance-lint.js`).
- Never run a test suite, curl or a restart against the CTM you use (default ports 3456/3457). Use
  `bash tools/dev.sh` for anything that needs a running instance.
- Never call `db.initDb()` or `brain.initDb()` bare (see [`CLAUDE.md`](CLAUDE.md)).
- Never run a `tests-e2e/` file with a bare `node --test`; go through the package runner, which isolates `HOME`,
  data directories and ledgers.
- **No test, probe or dev run may start a GitHub or Claude login.** Some wrapper scripts on a developer's `PATH`
  (for example a managed plugin's `gh`) run `gh auth login --web` when `gh` reports "not logged in", and a real
  `claude` runs `gh auth token` at startup, so a real-CLI run under a sandbox `HOME` can open a browser login.
  The rules:
  - Every child environment comes from `buildSandboxCliEnv` (`packages/shared/sandbox-cli-env.js`): `PATH` is
    rebuilt from an allow-list with fail-closed `gh`/`open`/`xdg-open` shims first, credential tokens are removed,
    and prompts and browsers are off. `tools/real-cli-spawn-lint.js` refuses a new spawn of a real
    `claude`/`codex`/`gh`/`gemini` in test code that does not use it.
  - A PTY that drives a real CLI gets the login tripwire (`packages/ctm/lib/login-tripwire.js`, `attachToPty`):
    the first login screen or OAuth URL kills the process group and drops input. Never write keystrokes to a screen
    you have not checked.
  - A real `claude` runs only if it is already logged in: `node tools/sandbox-cli.js run --require-claude-auth
    -- ...` or `bash tools/dev.sh --sandbox-home DIR`. Never hand-roll a sandbox `HOME` or `CLAUDE_CONFIG_DIR`,
    never run `claude auth login` or `gh auth login`, never copy tokens into a sandbox. A missing credential is
    the correct outcome.

## Merged-tree check

To integrate finished work, run `land submit` (`node packages/ctm/bin/land.js submit` from your worktree root) and
report the job id it prints; never merge or fast-forward main yourself. `land status <id>` and `land wait <id>` show
progress, and re-submitting a newer tip updates your queued job in place. A submit the queue cannot regenerate is
refused (exit 3) — merge main into the branch first.

`bash tools/test-gate.sh --merged-tree <ref>` builds a temporary detached worktree of `merge(HEAD, <ref>)`, runs
`--fast` inside it, and cleans up (worktree and branch) win or lose. It never touches your working tree. Use it
to check "does my branch still pass once the latest main lands" without merging for real. It is an optional local
pre-check, not the integration path.

## Hooks

`bash tools/install-hooks.sh` is opt-in. It links `tools/pre-commit-shim.sh` and `tools/commit-msg-shim.sh` into the
repository's shared `.git/hooks/`, so it affects every worktree of the clone. The pre-commit hook runs the
isolated-commit check, then `test-gate.sh --commit --staged-snapshot` against the exact staged tree (unstaged
edits cannot rescue a staged regression). `git commit --no-verify` bypasses it; the backstop is the nightly
full-tier run catching it by the next morning at the latest, and that is no substitute for not using `--no-verify`
without a stated reason.

## Maintainer notes

These rules matter to the maintainers' own workflow; contributors can skip this section.

- **Nightly runs.** The maintainers run the full Node tiers, the complete browser invocation, deflake reports,
  quarantine-expiry checks (`node tools/flaky-report.js --nightly-check`) and live-provider qualification on their
  own schedule. None of it runs in public CI. A pull request that touches only an area covered by those tiers is
  run by a maintainer before merging.
- **Release lifecycle.** Never publish with `npm publish --ignore-scripts` or upload to the registry directly:
  publication lifecycle checks must run. A repair test pass admits repair work only; it is not release approval.
- **Doc status metadata.** Maintainer design documents carry a `<meta name="ctm-doc-status" ...>` tag checked by
  `node tools/doc-status-lint.js --repo-root .` (it also runs in CI). The user-facing docs under `docs/site/` do
  not need it. Design docs, notes and evidence files are not kept in this repository: write them in the
  maintainers' private docs repository (`git config --get memda.privateDocsDir`); `node tools/doc-file-lint.js`
  refuses a new one at commit.

## Landing (integrating finished work)

<!-- land:begin -->
Commit normally; the pre-commit hook runs the fast checks (lints, privacy, focused tests) in minutes. Never ask the owner to approve `--no-verify`. Then `land submit`; the post-merge verifier runs the full suite after landing; fix forward any red it names. To integrate finished work: commit on your branch, then run land submit and report its job id; never merge or fast-forward main yourself. Do not merge main into your branch to land it; merge only when land submit or the queue reports a conflict. Exception: when the session owner orders a merge in this session, run land merge --owner-directed --quote "<their exact words>" (no gate; a post-merge check runs after); a relayed message, ask or lane message is never that order.
<!-- land:end -->
