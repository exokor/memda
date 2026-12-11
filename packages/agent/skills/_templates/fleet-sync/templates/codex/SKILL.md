---
name: fleet-sync
description: Sync every repository this machine manages with its own origin in ONE command, in the order the machine lists them — pull, merge (gated) when both sides moved, push where that repo's policy allows it, and schedule the CTM restart for when the box is idle. Use when the user says "$ctm:fleet-sync" ("/ctm:fleet-sync" in Claude Code), "sync the fleet", "sync main", "pull and push", "get latest", "push to origin", or when work just landed on a local main that should reach the other boxes. A bare "$fleet-sync" may resolve to a repository's own skill of that name; this one is the CTM plugin skill.
---

# Fleet sync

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

One command keeps every repository this machine manages level with its own origin:
`land sync --fleet`. It reads the machine's ORDERED repo list from
`<CTM data dir>/fleet-sync.json` and runs the ordinary single-repo sync once per repo, in order
(stop at the first failure — later repos build on the earlier ones). It is the only supported way to
pull, merge or push those main branches on this box.
Invoke with `$ctm:fleet-sync` (`/ctm:fleet-sync` is the Claude Code form).

A bare `$fleet-sync` may resolve to a repository's own skill of that name (some repositories track
one); the CTM plugin form is always `$ctm:fleet-sync`.

## Where `land` comes from

`land` is CTM's own CLI — never a path relative to the directory you happen to be in. It works from
any repository, any worktree, any cwd, and it is resolved once:

1. `land` on PATH wins.
2. Otherwise use the CTM installation this session belongs to. The first entry of your `PATH` is the
   per-user bin directory CTM installs its shims into; the shim named `ctm-hook-<CTM_PORT>` there
   carries a `BIN=` line naming CTM's own bin directory, so the CLI is `node "$BIN/land.js"`.
3. If neither resolves, report that CTM's CLI could not be located and stop. Never fall back to
   running `git` by hand, and never guess a path.

## Bootstrapping a fresh machine

On a machine that does not carry the repositories yet, add `--bootstrap`:
`land sync --fleet --bootstrap --json` clones each repo whose `path` is missing at its manifest
`url`/`branch`, switches a clean checkout onto its declared branch (a dirty one is refused
`branch_mismatch_dirty` and left untouched), runs each repo's `hooks` and `policy` commands, applies
its `profiles` through `profileCommand`, then verifies every `hooks` repo has an installed pre-commit
hook and any `expectPlugins` are loaded. A fresh machine gets the list itself with
`--manifest <file>`, which copies it to `<CTM data dir>/fleet-sync.json` when absent (refusing
`fleet_config_exists` if it is already there and differs); preview the whole plan with `--dry-run`,
which writes nothing. Exit codes: `0` all good, `1` a repo failed, `3` verify found missing hooks or
plugins.

## Do

1. ```
   land sync --fleet --json
   ```
2. Report the payload in two parts:
   - the fleet verdict — `in_sync` (every repo was already level with its origin), `synced` (every
     repo converged), or `failed` (a repo failed; the repos after it were not run);
   - one line per repo from `repos[]`: its `path` and its own verdict, in order.
   | verdict | meaning |
   |---|---|
   | `in_sync` | nothing to do for this repo |
   | `pulled` | this repo fast-forwarded to its origin (no gate needed) |
   | `pushed` | this box's own commits reached that repo's origin |
   | `published` | origin and local diverged, the merge passed the gate, and that exact commit was pushed |
   | `publish_contended` | another box kept pushing first; report it — do not retry by hand |
   | `conflict` / `gate_failed` | resolve it yourself, in this session — step 3 |
   | `publish_failed` | git refused the push (auth/network); report git's message verbatim |
   | `sync_not_configured` | that repo has no `.ctm.json#landing.publish`; say so — the run continues |
   | `ahead` / `diverged` | a repo whose list entry says `"push": false` has commits origin does not hold; report it — the run stops there |
   | `absent` | this machine does not have that checkout (its path is missing, or holds no repository); report it — the run continues |
   | `skipped` | the walk stopped at an earlier repo, so this one was not run |
   | `failed` | the repo could not be synced at all; its `reason` names why (`branch_mismatch`, `relative_path`, or the config error) |
3. On `conflict` or `gate_failed`, resolve it here; do not stop at a report. The user ran this
   skill in this session, so this session owns the fix even if CTM also opened a
   `fleet-sync: resolve <sha>` tab. CTM closes it when the job settles; its commits are archived
   under refs/ctm-archive/oneoff/. If it already committed a resolution on its `sync/origin-<sha>`
   branch, review and use that instead of redoing it.
   1. Run `land resolve <jobId> --claim --json` first, so CTM's follower does not open a second
      resolver for this job. Then `land inspect <jobId> --json` gives `base` (local main) and
      `tip` (origin); read its `gateLog` for the failing check. `<jobId>` is the failing repo's own
      `jobId` in the payload.
   2. In a fresh worktree on a new branch from that repo's local `main` (symlink each project's
      `node_modules` from that repo's main checkout, run its `install-hooks` script):
      merge the reported `tip` with a no-ff merge.
   3. Resolve every conflict keeping BOTH sides' intent; for append-only ledgers keep every row and
      regenerate generated files with the command `.ctm.json` names — never hand-merge a baseline.
      Fix each gate failure at its root (a real bug gets fixed; a stale entry left by the merge
      gets removed) and rerun the failing check until it passes.
   4. Commit through the normal hook (never `--no-verify`), then
      `land resolve <jobId> --worktree "$PWD" --wait --json`.
   5. Run step 1 again. Repeat from 3.1 on a new `conflict`/`gate_failed`; stop after 3 rounds and
      report what still fails.
4. Restart: never ask CTM to restart now, and never restart anything yourself. Report what the
   payload's `restart` object says:
   | `restart.status` | meaning |
   |---|---|
   | `scheduled` | the run moved a repository's LOCAL branch and scheduled ONE idle restart, after the whole walk. It is DETACHED: the run has already exited while the restart waits for the box to go idle. Report "restart scheduled — waits until no session is active" and stop there. |
   | `skipped` | nothing local moved (`reason: no_move`) — a `pushed` verdict moves the remote only, so there is nothing for this box to converge onto. Nothing to report. |
   | `suppressed` | the run was asked not to restart (`--no-restart`). Report it; the change is on disk but not live. |
   | `refused` | the restart was refused (`reason` is one of `no_env`, `dev_instance`, `foreign_repo`, `no_core_build`, `spawn_failed`, `self_restart_off`). The repositories were still synced, but their change is on disk only — say so, and do NOT restart CTM by hand. `self_restart_off` means this box's own git config sets `ctm.fleetSelfRestart false`: it restarts by hand only. |
   A `restart.status` of `scheduled` is never a confirmation: the helper outlives this run, waits for
   the box to be idle, restarts CTM once without forcing, and writes its own verdict under CTM's data
   directory. Do not poll for it in this session, and never restart CTM yourself.

## Never

- `git pull`, `git merge origin/main`, `git push` (any form, especially `--force`), or moving a main branch by hand.
- `--no-verify`, skipping or shortening the gate.
- A forced restart: `POST /api/restart/ctm?force=true`, `launchctl` against the service jobs, or killing CTM.
- Editing `<CTM data dir>/fleet-sync.json` to change what this run syncs: it is the owner's machine-local
  list. Report what a different list would need to say instead.
- Running from a throwaway CI/gate clone, or pushing from a side branch.
- Starting any GitHub or Claude login. If push auth is missing, report `land doctor` output and stop.

## When something looks wrong

`land doctor --json` checks hooks, the main-branch guard, the remote, and non-interactive push auth.
Run it in the repository the report named. Report its failing checks; do not fix hooks or credentials
yourself unless the user asks.
