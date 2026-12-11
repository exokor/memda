# CTM + Memda: working in this repository

This file is the quick start for contributors and for AI coding agents working in a clone of
this repository. [`AGENTS.md`](AGENTS.md) holds the rules (done-checks, test hygiene, ratchets);
[`CONTRIBUTING.md`](CONTRIBUTING.md) covers the pull request workflow. Everything below was checked
against the repository; if a command here stops working, fix this file in the same change.

## Layout

| Path | What it is |
|---|---|
| `packages/ctm/` | CTM server and dashboard (`server.js`, `server/`, `lib/`, `public/`, `protocol/`). Has its own `CLAUDE.md`. |
| `packages/agent/` | Memda daemon (`brain/`, `jobs/`, `loops/`, `skills/`, `llm/`, `http/`, MCP server). Has its own `CLAUDE.md`. |
| `packages/shared/` | Code used by both daemons (`@memda/shared`), including `plugin-host/` and `storage/`. |
| `packages/installer/` | `create-memda`, the thin npm installer. |
| `tools/` | Dev launcher (`dev.sh`), the test gate, lints, split-file tooling, export and scan scripts. |
| `lint/`, `tests/`, `tests-integration/` | Repo-level lint configs and baselines, and tests for the tooling itself. |
| `docs/` | `docs/contributing/` (CI, split files) and `docs/site/` (the documentation site). |

Read [`ARCHITECTURE.md`](ARCHITECTURE.md) before a non-trivial change. Its "Design guardrails"
section is binding: agents coordinate through data, never through a manager-of-managers tree.

## Setup

macOS only (v1). Node.js: `.node-version` names the version the maintainers test with; `engines.node` in
`package.json` is the minimum (`>=24.22.0`). `npm ci` refuses an older Node.

```bash
npm ci          # one install for every workspace; builds the native modules
```

Native modules are built for the Node you ran `npm ci` with. Run the server and the tests under that
same Node, or run `npm rebuild` after switching.

If your shell inherited variables from a running CTM (`CTM_PROCESS_ROLE`, `CTM_PORT`,
`MEMDA_API_TOKEN`), unset them before running tests or tools: `env -u CTM_PROCESS_ROLE ...`.

## Run a dev instance safely

Never test code changes against a CTM you are using for real work (the default `npm start` runs on
port 3456, Memda on 3457). Restarting it kills your live sessions, and tests that talk to it can
change its state. Use the dev launcher:

```bash
bash tools/dev.sh --fresh          # empty throwaway databases (the default)
bash tools/dev.sh --refresh        # start from a snapshot of your ~/.memda/data databases
bash tools/dev.sh --reuse          # keep and reuse the databases of an earlier dev run
bash tools/dev.sh --print-config   # print the ports it would pick, then exit
```

(`npm run dev`, `npm run dev:fresh` and `npm run dev:refresh` are aliases.) The launcher picks
free ports, runs CTM and Memda with a scratch data directory under `/tmp`, and prints a `Dev CTM:` URL.
Use only that URL for curl and browser checks. Stop the instance with `Ctrl+C`, or from another
shell with `bash tools/dev.sh --stop <CTM port>`. Do not kill the listeners by hand: that orphans the
session-host processes. `bash tools/dev.sh --purge` removes the scratch directories of dead dev instances.

Dev instances never start a real `claude` or `codex` login. To run the real `claude` CLI against an
isolated home, use `bash tools/dev.sh --sandbox-home DIR`; it refuses to start unless that home is
already logged in.

To run the checkout as a normal (non-dev) service: `npm start` (foreground CTM, which starts Memda)
and `npm run stop`. See the [README](README.md).

## Background shells — declare a deadline, never feed stdin with sleep

A background shell that can never finish keeps its session unparkable and shows up as a
`quiet` bg chip.
**Every `run_in_background` Bash command declares its own lifetime:**

```
node tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit
```

Choose N for the command's honest worst case (a gate ≤ 90 min). `tools/bounded.js` runs the command in its own process group,
SIGTERMs the group at N, SIGKILLs it 1 s later, and exits 124 (deadline) or 137 (SIGKILL needed).
`TaskStop` still works: the wrapper forwards TaskStop's SIGTERM to that group.

**Longer than 2 h, or must outlive the session** (nightly gate, soak, a dev instance that runs all day):
`bounded.js` dies with the agent process (CTM restart, session exit), so launch it with
`node tools/durable-job.js start --name <slug> --deadline-ms N -- <cmd>` instead — the service manager
owns the job — and wait with Monitor until the printed `receipt=` file exists (or ask later with
`node tools/durable-job.js status --dir <dir>`). The hook denies a `run_in_background` `bounded.js`
over 7200000 ms. Nightly: `node tools/durable-job.js start --name nightly --deadline-ms 14400000 -- bash tools/nightly-gate.sh`.

Two shapes this does **not** cover. (1) Foreground commands — they keep the Bash tool timeout.
(2) A foreground command the harness moves to the background after its timeout carries no deadline;
CTM asks about that one at `Stop` once quiet — `TaskStop` it then, or justify it in one line.

**Never feed stdin with `sleep N |`.** `sleep 1800 | npm publish …` leaves a 30-minute sleeper
after the consumer exits. Use `cmd < /dev/null`, a here-string, or a fifo the consumer closes.

If you already have one running, stop it with `TaskStop <task-id>` (your own task ids only).


## Testing

The commands to run before you call a change done (each package's lint chain then its unit tier,
and the commit gate, which runs the lint and test contracts your change reaches):

- **Memda**: `cd packages/agent && npm test`
- **CTM**: `cd packages/ctm && npm test`
- **Commit gate**: `bash tools/test-gate.sh --commit`

Memda reads this section as the repository's declared verification commands (its tests check it
against this file), so keep each bullet exactly in this form (a bold label and one inline code span,
nothing after it) and keep explanations in the next section.

## Test runners and tiers

Tests use Node's built-in runner through project runners that isolate `HOME`, data directories and
ports for every test file. Do not run project tests with a bare `node --test` (it takes no host slot and
can orphan runners); use the runners below, or `node tools/with-test-slots.js -- node --test <files>`
when you must run it directly.

Each package has tiers by directory: `tests/` (unit, 60 s per file), `tests-integration/` (300 s),
`tests-e2e/` (900 s) and the opt-in `tests-slow/` (900 s, soaks and real-hardware tests, never part of a
gate). A new test goes in the tier its own signals put it in: a test that spawns a child process or a real
server is integration or e2e, pure logic is unit.

Fast loop (run from the package directory):

```bash
cd packages/ctm
node bin/run-test-suite.js tests/<file>.test.js        # one file
npm run test:changed                                   # what changed against main, via the require graph
node bin/run-test-suite.js --tier unit                 # one tier: unit | integration | e2e | all

cd packages/agent
node tests/run-hermetic.js tests/<file>.test.js
npm run test:changed
node tests/run-hermetic.js --tier unit
```

`npm test` in a package runs its lint chain and then the unit tier. `packages/shared` and
`packages/installer` use plain `npm test`.

The commit gate selects the lint and test contracts that your change reaches and prints a
`[test-gate] VERDICT:` line:

```bash
bash tools/test-gate.sh --commit              # plans your working-tree changes against HEAD
bash tools/test-gate.sh --fast --changed      # also runs the curated browser contracts
bash tools/test-gate.sh --full                # all Node tiers plus smoke browser work (long)
bash tools/test-gate.sh --merged-tree <ref>   # your branch merged with <ref>, in a temporary worktree
bash tools/test-gate.sh --commit --no-cache   # ignore cached green results
```

Other options: `--slow`, `--root <dir>`, `--no-lock`, `--phases-file <path>`. The gate runs lint, unit
tests and `split-section.js check-all` as phases. Public CI runs a smaller set; see
[`docs/contributing/ci.md`](docs/contributing/ci.md) for the exact commands.

A run that prints `FLAKY` passed only on its isolated rerun. It is evidence of a problem, not a pass; see
"Flaky requires evidence" in [`AGENTS.md`](AGENTS.md).

## Lint

```bash
(cd packages/ctm && npm run lint)     # the CTM lint chain (see packages/ctm/lint/lint-chain.json)
(cd packages/agent && npm run lint)   # the Memda lint chain
npm run lint:oss                      # root tools, packages/shared, packages/installer
```

Many lints are ratchets: a count may go down but not up (the baselines live in `lint/` and
`packages/*/lint/`). Every new `catch` or promise rejection tail must rethrow, handle, report, or carry a
narrowly justified `/* expected: <reason> */` comment; `node tools/silent-catch-lint.js --config
packages/ctm/lint/silent-catch.config.json --report` lists the current inventory.

### Design docs

Design docs, investigation notes and evidence captures are not kept in this repository; the maintainers
write them in their private docs repository, whose location an agent finds with
`git config --get memda.privateDocsDir` (when it is unset, ask the maintainer -- never write the doc into
this repository). `node tools/doc-file-lint.js --tree` refuses a new one, and the pre-commit hook runs the
same check on the staged index.

## Split files

Some large source files are generated from section files, with a thin entry file that links them. Edit the
section (or the entry's own code), then regenerate the glue and check:

```bash
node tools/split-section.js rebuild <entry>            # e.g. packages/ctm/server.js
node tools/split-section.js check-all --root packages  # every split entry is up to date
node tools/split-section.js where <entry>:<line>       # map a line of the unsplit text to file:line
```

Never move code between files by hand, and no source file may exceed 1,500 lines. Details:
[`docs/contributing/split-files.md`](docs/contributing/split-files.md).

## Cross-package requires

Inside `packages/<a>`, code that requires something from `packages/<b>` must use the workspace name
(`require('@memda/shared/request-provenance')`), never a relative path that climbs out of the package
(`../shared/...`). Requires inside one package stay relative. `npm ci` links `@memda/ctm`, `@memda/agent`
and `@memda/shared` into `node_modules`. The check runs in every package lint chain:

```bash
node tools/rewrite-cross-package-requires.js --check    # exit 1 if a cross-package relative require remains
node tools/rewrite-cross-package-requires.js --write    # rewrite them in place
```

The few requires that must stay relative are listed with a reason in
`lint/cross-package-requires.allow.json`; do not add to it without a reason a reviewer accepts.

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

## Database and login safety

- **No session data in source code.** Never use a real session, paste, terminal capture, chat reply or transcript, or any personal data, as a test fixture, golden, example or doc sample, not even "verbatim" or "the owner's sample". Always write a synthetic one with the same shape (same widths, scripts and structure), and say in the file that it is synthetic. A fixture whose name or README says owner-, real-, capture, "live session" or "the owner selected" is refused at commit (`tools/fixture-provenance-lint.js`).
- Do not call `db.initDb()` or `brain.initDb()` bare from a script or test: it opens real state. Use the
  test helpers (`packages/ctm/tests/helpers/temp-db.js`, `packages/agent/tests/helpers/temp-brain-db.js`) or
  a dev instance.
- No test, probe or dev run may start a GitHub or Claude login. Child processes get their environment from
  `buildSandboxCliEnv` in `packages/shared/sandbox-cli-env.js`, and `tools/real-cli-spawn-lint.js` refuses a
  new spawn of a real `claude`, `codex`, `gh` or `gemini` in test code that does not. Never run
  `claude auth login` or `gh auth login` to make a sandbox work. A missing credential is the correct outcome.

## Strict deflake history custody

Named-Node campaigns retain private receipts, native output and selected source under
`$XDG_STATE_HOME/ctm-memda/deflake-campaigns/<runId>` (fallback:
`~/.local/state/ctm-memda/deflake-campaigns/<runId>`). This directory must be writable;
capture/seal/completion I/O failure blocks campaign qualification and retains temporary
diagnostics even when the test body passed. Completed archives are historical-only,
never fresh cache/release credit or automatic failure clearance. There is no age-only
archive sweep; retention/reference ownership is a separate follow-up. Do not upload or
commit the private archive. Root/browser deflake behavior is unchanged.

## Publishing the installer

`create-memda` (`packages/installer/`) has no build step. Review `packages/installer/README.md` against
`bin/create-memda.js`, bump the version in `packages/installer/package.json` (and the root
`package.json`), run `(cd packages/installer && npm test && bash tests-smoke/smoke.sh)`, and have a
maintainer publish.
