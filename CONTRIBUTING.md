# Contributing

Thank you for helping improve CTM and Memda. This page covers how to set up a checkout, what a good
change looks like, and what runs on your pull request. The detailed rules for tests, lints and
ratchets are in [`AGENTS.md`](AGENTS.md), and [`CLAUDE.md`](CLAUDE.md) is the command quick start. Both are
written for people as well as for AI coding agents.

Be kind to each other: see the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem,
do not open an issue; follow [`SECURITY.md`](SECURITY.md).

The project is released under the MIT license ([`LICENSE`](LICENSE)).

## Development setup

- **macOS only (v1).** The product and its native modules (`better-sqlite3`, `node-pty`) are built and tested
  on macOS. Install the Xcode Command Line Tools: `xcode-select --install`.
- **Node.js.** [`.node-version`](.node-version) (also [`.nvmrc`](.nvmrc)) names the version the maintainers test
  with; `fnm use` and `nvm use` read it. `engines.node` in [`package.json`](package.json) is the minimum
  (`>=24.22.0`), and `npm ci` refuses anything older.
- **Install** from the repository root, once for every workspace:

  ```bash
  git clone https://github.com/exokor/memda.git && cd memda
  npm ci
  ```

  Native modules are built for the Node that ran `npm ci`; run the tests under the same Node, or `npm rebuild`
  after switching.
- **Run a dev instance** with `bash tools/dev.sh` (it picks free ports and throwaway data, and prints a
  `Dev CTM:` URL). Never test against a CTM you use for real work. See "Run a dev instance safely" in
  [`CLAUDE.md`](CLAUDE.md).
- The repository layout is `packages/{ctm,agent,shared,installer}` plus root `tools/`; read
  [`ARCHITECTURE.md`](ARCHITECTURE.md) before a non-trivial change.

## Workflow

1. Open an issue first for anything larger than a small fix, so the approach can be agreed before you invest in it.
2. Fork the repository (or branch, if you have write access) and keep your branch focused on one change.
3. Make the change **with a test**. A behavior change without a test in the right tier
   (`tests/`, `tests-integration/`, `tests-e2e/`) is not reviewable.
4. Run the checks listed below locally before you open the pull request.
5. Open the pull request against `main`. Explain what changed and why, how you verified it, and anything a reviewer
   should look at closely. Keep it small enough to review; split unrelated changes.
6. Respond to review by adding commits; a maintainer can squash on merge.

Behavior that only makes sense for one organisation or environment (a corporate gateway, an
internal MCP server, extra network hosts) belongs in a plugin, not in core. The extension API is
[`packages/shared/plugin-host/README.md`](packages/shared/plugin-host/README.md); users install
plugins with `create-memda --plugin <spec>` ([`packages/installer/README.md`](packages/installer/README.md#plugins)).

### Things that need a separate commit

Changes to ratchet files (`lint/*baseline*.json`, `packages/*/lint/*baseline*.json`,
`lint/file-size.config.json`, `*/lint/source-pins.json`, `tests/dynamic-requires.json`, `quarantine.json`) and to
checked-in goldens go in their own commit that changes nothing else, and only through the owning tool's update
path (`bash tools/regen-golden.sh <target>` for goldens). Details: "Ratchets and quarantine" in
[`AGENTS.md`](AGENTS.md).

Some large source files are generated from section files. Edit the section, then run
`node tools/split-section.js rebuild <entry>`; never hand-edit generated glue. See
[`docs/contributing/split-files.md`](docs/contributing/split-files.md).

Code in one package that needs another package must require it by workspace name
(`@memda/shared/...`), not a relative path. `node tools/rewrite-cross-package-requires.js --check` finds
violations.

## Checks to run

Run from the repository root unless noted. If your shell inherited variables from a running CTM, prefix with
`env -u CTM_PROCESS_ROLE`.

```bash
npm ci
(cd packages/ctm && npm run lint)
(cd packages/agent && npm run lint)
npm run lint:oss
node tools/split-section.js check-all --root packages
git commit                                # the pre-commit hook runs the fast checks (lints, privacy, focused tests); the post-merge verifier runs the full suite
# optional: bash tools/test-gate.sh --commit   # the full gate, for whoever wants it
```

For the fast loop on one test file, see "Test runners and tiers" in [`CLAUDE.md`](CLAUDE.md).

### What CI runs

[CI](.github/workflows/ci.yml) runs on every pull request, on Linux (`ubuntu-24.04`) with the Node from `.node-version`, with
read-only permissions and no secrets: the lint chains, the split-file check, the doc-status lint, the unit tiers
for every package, and the private-data, denylist and secret scans. The exact commands, so that you can reproduce
each job locally, are in [`docs/contributing/ci.md`](docs/contributing/ci.md). The integration and e2e tiers, the
browser tier and the nightly runs are not part of public CI; a maintainer runs them for changes that reach them.

## Commit messages

Use a conventional subject: `type(scope): imperative summary`, then a body that explains why. The types in
use are `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `build` and `ci`; the scope names the area
(`ctm`, `agent`, `shared`, `installer`, `tools`, `lint`, ...). Example subjects:

```
feat(ctm): resume a session in the folder that owns it
fix(agent): keep memory sync running when one entry cannot be applied
docs(contributing): describe the split-file workflow
```

Keep the subject under about 100 characters.

## What not to include

- No secrets, tokens, personal data, or real transcripts in code, tests or fixtures. Two local layers
  check for them, and there is no third: the L0 git hooks that `tools/install-hooks.sh` installs — the
  `pre-commit` hook scans the staged index (`node tools/privacy/cli.js scan --staged`) and the
  `commit-msg` hook scans the message — and the L1 `privacy` phase of the commit gate
  (`tools/test-gate.sh --commit`), which scans the whole oss-routed tree at the staged rev. There is no
  CI in this repo and no opt-out flag: a check that cannot run refuses the commit rather than passing.
  Fixtures are redacted.
- Tests must not need a real `claude`/`codex` login, a keychain or a GUI, and must never start a login.
- Generated files, `node_modules/`, and local data directories stay out of commits.
