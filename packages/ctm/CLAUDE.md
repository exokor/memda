# packages/ctm — pointers & gotchas

See the root [`CLAUDE.md`](../../CLAUDE.md) first for the dev-instance safety rules
(`bash tools/dev.sh`) — those are load-bearing and not repeated here.

## Fast loop

- **One test file**: `node bin/run-test-suite.js tests/<file>.test.js`
- **Only what changed vs main**: `npm run test:changed`
- **One tier**: `node bin/run-test-suite.js --tier unit|integration|e2e|all`;
  `--slow` (or `--tier slow`) runs the opt-in `tests-slow/` tier alone (900 s
  files; never part of the gate). `--changed` selects through the static require
  graph (`../../tools/test-impact-graph.js`), not just by file stem.
- **The commit gate** (both projects + packages/shared/, lint runs in parallel with tests):
  `bash ../../tools/test-gate.sh --commit` — see root `CLAUDE.md` and `AGENTS.md`.
  Lint itself is `node ../../tools/lint-parallel.js --config lint/lint-chain.json` (44
  scripts pooled, ~30 s).
- **Shared fixtures**: `tests/helpers/temp-db.js` (`cloneDb`/`withClonedDb`, one
  `initDb` per file), `tests/helpers/server-fixture.js` (`startServer`, leased
  ports; `pickPort()`/`pickPortNumber()` when a port number must exist before
  anything binds), `../../tools/wait-for.js` (`waitFor`, `waitForHttpOk`). Hygiene
  rules H-1..H-8 (H-7 no in-tree writes, H-8 no abandoned `listen(0)` probes):
  `AGENTS.md`. Never run project tests with bare `node --test` — it orphans
  spinning runners and takes no host slot; use `bin/run-test-suite.js <file>`, or,
  when you must run `node --test` directly, `node ../../tools/with-test-slots.js -- node
  --test <files>` (broker rule, `AGENTS.md` §Test hygiene; `../../tools/gate-width-lint.js`
  fails a bare form on the gate's path). `--no-broker` is for meta-tests only.
- **Known-flaky, not a baseline file**: `tests/baselines/failure-set.txt` and
  `--against-baseline` are RETIRED. Quarantine a test in `tests/quarantine.json`
  (six required fields, schema-validated; an expired entry stops quarantining and fails the nightly) with
  evidence from `bash ../../tools/deflake.sh tests/<file>.test.js [n=10]` — never hand-edit
  the ledger outside its own isolated commit.
- **Render smoke** (fast Playwright subset, not the full render suite):
  `npm run test:render:smoke` (runs both the `smoke` project and `smoke-image`, the
  one-paste attachment-shelf invariant). `npm run test:render:smoke:image` runs just
  `smoke-image` — `tools/test-gate.sh --fast` (on demand) runs it plus the curated
  render lane; `--commit` (pre-commit) runs neither; `--full` runs the combined
  `npm run test:render:smoke`.
- **Table-layout parity after a Claude Code upgrade** (`~/.memda/data/agent-version-cache.json` changed): `node bin/claude-table-parity.js` — read-only census of every table the live screen drew vs CTM's re-draw; the painted store rotates (`lib/painted-row-store.js` drop/sweep/prune), so the floor is a ratio, not a count: predictedAgree / drawings ≥ 0.95 and byteIdentical / drawings ≥ 0.40; a lower ratio means the layout changed upstream → new design revision, never a runtime version switch.

## Lint chain (`npm run lint`)

Runs main-thread, client-write-path, silent-catch, toast-key,
resume-loading-contract, probe-metric, terminal-grid-provenance,
history-seed-duplication, keyframe-admission, term-container-band,
attachment-tray-geometry, submission-wire-name, sidebar-age-unit,
review-empty-render, terminal-history-contract, memory-guard-default,
terminal-write, then the **ratchet lints**:
- `bin/session-access-lint.js` — raw session-map access (config:
  `lint/session-access.config.json`, `maxNewFileOccurrences: 0`).
- `bin/client-globals-lint.js` — client global leakage (`public/js/core`).
- `../../tools/file-size-lint.js` — frozen files/functions can't grow (config:
  `lint/file-size.config.json`; frozen functions include `handleApi`,
  `handleCreate`, `_runBootSequence`, `handleTerminalActivateV2`,
  `_handleHttpRequest`, client `createTerminal`/`activateTab`/`onSnapshot`/
  `onStateSyncFrame`, `db.js`'s `_runMigrationsInner`).
- `../../tools/flag-lint.js` — new raw `process.env.CTM_*`/`MEMDA_*` reads outside
  `lib/env-flags.js` (config: `lint/flag-read.config.json`).
- `../../tools/transcript-open-lint.js` — an fs call on a provider transcript path
  outside `lib/transcript-source.js` (config: `lint/transcript-open.config.json`;
  baseline: `lint/transcript-open-baseline.json`, rows carry a `keep` or `pending`
  reason; acorn name-binding pass, so a reader named with an unlisted variable passes).
- `bin/render-ungated-lint.js` — render spec files matched by no gated
  Playwright project (config-free; baseline: `lint/render-ungated-baseline.json`).

## Extraction seams

- `lib/api-router.js` + `lib/api/*.js` — `registerApiRoutes()`; a route must
  be deleted from the legacy `handleApi` if/else chain in the SAME commit it
  is registered here (`tests-integration/api-router-parity.test.js` enforces).
- `lib/ws-router.js` + `lib/ws/*.js` — same pattern for WS handlers
  (`tests/ws-router-parity.test.js`).
- `server-state.js` — `getSession`/`requireSession` + `CtmSession` typedef;
  do not read the raw session map directly outside this file.
- `lib/env-flags.js` — `boolFlag(name, default)`, the one truthiness parser.
- `lib/data-dir.js` — `getDataDir()`.
- `lib/migrations/` — versioned `vNN-*.js` files; the ladder halts on the
  first failed migration (no partial-apply-and-continue).
- `public/` is a **boot snapshot** + reload, not live source — restart-gated
  except under dev role, where `CTM_STATIC_LIVE_RELOAD` (default on) serves
  bytes live.

## Top-3 gotchas

1. Never test/restart against ports 3456/3457 (your own running CTM) — use `bash tools/dev.sh`.
2. Never call `db.initDb()` bare — only through a dev instance or the temp-db test helpers.
3. Route/WS extraction that doesn't delete the legacy branch in the same
   commit fails the parity test — the router dispatches first, so the stale
   legacy branch would otherwise sit shadowed and rot unnoticed.

## Codex hook 127 storms (runbook pointer)

Codex sessions spamming `hook exited with code 127` on every tool call =
stale `${PLUGIN_ROOT}` after a workspace-plugin update; restart the codex
session.

## Test plan and evidence

`bash ../../tools/test-gate.sh --commit` selects the current worktree delta against
HEAD; the hook passes `--staged-snapshot` for exact index verification. Graph and
explicit fixture/asset ownership drive selection; timing history never drops tests.
Use `node ../../tools/test-plan.js --root .. --base HEAD --mode worktree --explain`
from this project to inspect the reasons. Both runners preserve first-attempt
failures, structured receipts and full output artifacts with bounded in-memory tails.


## Test output artifacts

External test receipts store clean-PASS output beside the receipt under `.output/`. Completed PASS directories carry completion metadata; retention keeps the newest 20 and prunes only metadata-valid PASS directories older than 7 days. Failed, flaky, active, invalid-metadata, and symlink paths are never pruned by the launcher.
