# Continuous integration

Public CI is defined in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml). It runs on every
pull request and on pushes to `main`, on a pinned Linux runner (`ubuntu-24.04`, x64) with the Node
version from `.node-version` (the `engines.node` field in `package.json` is the minimum). It has read-only
repository permissions, no secrets, and cancels superseded runs of the same pull request.

CI is deliberately small: lint, unit tests and scans. Everything else is the maintainers' job.

## Jobs and how to reproduce them locally

Run each from the repository root after `npm ci`. Unset `CTM_PROCESS_ROLE` if your shell inherited it from a
running CTM (`env -u CTM_PROCESS_ROLE ...`). Do not run tests against a CTM instance you are using; the
suites start their own servers on free ports and use a throwaway `HOME`.

| Job | Commands |
| --- | --- |
| `lint` | `(cd packages/ctm && npm run lint)`<br>`(cd packages/agent && npm run lint)`<br>`npm run lint:oss` (root `npm run lint` runs the file-size and [function-size](function-size.md) limits as one root-wide check over `tools/` and every package, then the shared and installer chains add the cross-package require check; the commit gate runs it for any `packages/`, `tools/` or `lint/` change)<br>`node tools/split-section.js check-all --root packages`<br>`node tools/doc-status-lint.js --repo-root .` |
| `unit (ctm)` | `(cd packages/ctm && CTM_ASSERT_NO_MAIN_WRITES=1 node bin/run-test-suite.js --tier unit)` |
| `unit (agent, shared, installer, tooling)` | `(cd packages/agent && node tests/run-hermetic.js --tier unit)`<br>`(cd packages/shared && npm test)`<br>`(cd packages/installer && npm test)`<br>`node --test tests/a4-split-section.test.js tests/a4-members.test.js tests/a4-tooling.test.js tests/a4-frontend.test.js tests/a4-extract-style.test.js packages/ctm/tests/module-link.test.js` |
| `scans` | `PRIVATE_DATA_SCAN_ROOT="$PWD" node tools/check-private-data.js --no-baseline`<br>`gitleaks detect --no-git --source . --redact --config .gitleaks.toml` |

Notes:

- The scans read the checked-out tree, so run them before `npm ci` (or point them at a clean checkout);
  otherwise they will walk `node_modules`.
- Run the jobs from a git checkout. `split-section.js check-all` and the scans read `.git`; if you reproduce
  CI on an exported tree, `git init` and commit it first.
- The `scans` job uses only generic rules (the private-data scanner with `--generic-only`, and gitleaks).
  Maintainers scan a release against their organisation's own strings with tooling kept outside this
  repository; contributors do not need it.
- `gitleaks` is installed in CI as a pinned, checksum-verified release binary (see the workflow for the
  version). Locally, `brew install gitleaks` is fine.
- Tests never need a real `claude`/`codex` CLI, a keychain, or a GUI. The unit tiers use fakes, and the test
  runners give every test file a hermetic `HOME` under a temporary directory.
- The test slot broker (`tools/with-test-slots.js`, used by the lint runner and the installer tests) works
  without a daemon: it falls back to a per-host state directory and needs no separate process.
- If a ratchet file (`lint/*baseline*.json`, `lint/file-size.config.json`, `lint/source-pins.json`,
  `tests/dynamic-requires.json`, `tests/quarantine.json`) needs to change, do that in a commit that changes
  nothing else; see [AGENTS.md](../../AGENTS.md).
- Source files that are generated from sections are checked by `split-section.js check-all`; if it fails,
  see [split-files.md](split-files.md).

Golden and fixture files under `tests/**/golden/` and `tests/**/fixtures/` are judged for owner
provenance by `node tools/fixture-provenance-lint.js`: a file name (`owner-`, `real-`, `capture`), a
provenance claim in the file or a covering README, or a long chat/CJK prose block. The pre-commit hook
runs it on the staged index (`--staged`); `--tree` (and `--tree --rev <ref>`) is the publish-time and
nightly half. Exempt a genuinely synthetic fixture in `lint/fixture-provenance.allow.json` with a
one-sentence `synthetic` statement.

Fixture files and test files are judged for person names by `node tools/person-name-lint.js`: a
`First Last` pair whose first word is a common given name or whose second is a common surname, in a
golden/fixture file or in a test file's string literals and comments. A finding names `path:line` and
a rule only, never the matched name. The pre-commit hook runs it on the staged index (`--staged`);
`--tree` (and `--tree --rev <ref>`) is the publish-time and nightly half. List a synthetic
placeholder, or exempt a whole file with a stated reason, in `lint/person-name.allow.json`.

Image and video files are refused anywhere in the tree by `node tools/media-file-lint.js`: a media
file extension, or an image/video signature in the first bytes whatever the name. The pre-commit hook
runs it on the staged index (`--staged`); `--tree` (and `--tree --rev <ref>`) is the publish-time and
nightly half. The only exemption is a content-hash entry in `lint/media-files.allow.json` (the app
icons); replacing an icon changes its hash and is refused.

## What stays at the maintainer tier

These are not run by public CI and a pull request is not expected to run them:

- `bash tools/test-gate.sh --commit` / `--full`: the affected-contract selector with resource evidence,
  the integration and end-to-end tiers, and the on-demand browser tier.
- Nightly runs: flake detection and reports, deflake evidence (the run log stays local and gitignored;
  a settled campaign copies it under `~/.local/state/ctm-memda/deflake-evidence/logs/` and a
  `quarantine.json` cites it by content hash, `deflake sha256:<16hex> <pass>/<runs> pass`; a release
  commit carries the whole-file receipt as a `Whole-File-Pass-Receipt:` trailer), quarantine expiry
  checks, browser and rendering tiers, and live-provider (real CLI) qualification.
- The host-wide test slot broker's multi-run admission and the machine-level result stores.
- Ratchet and pre-commit enforcement (isolated-commit rules for baselines and goldens).

If a pull request touches an area covered only by those tiers, a maintainer runs them before merging.

The landing queue runs the gates in `.ctm.json#landing.gates` on the integrator before it moves `main`; nothing in CI replaces that run.
