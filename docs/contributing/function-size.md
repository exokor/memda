# Function-size ratchet

`tools/function-size-lint.js` keeps oversized functions from multiplying while the worst ones are refactored.
It is one root-wide check (`lint/function-size.config.json`) covering `tools/` and every package, wired into the
root `npm run lint` (`lint/lint-chain.json`). It therefore runs in `npm run lint` / `npm run lint:oss`, in the
commit gate (the `oss-lint` phase of `tools/test-gate.sh`, selected for any `packages/`, `tools/` or `lint/`
change) and in the CI `lint` job. The per-package ctm and agent lint chains do not run it.

## The rule

- Metric: a function's **own lines** = the lines of the function that are not strictly inside a nested
  function. A factory that holds many small helpers is measured by what it holds itself; a nested function's
  first and last lines count for the parent, since they can share a line with parent code (`xs.map(a => a)`).
- Limit: **200 own-lines** (`lint/function-size.config.json`). Scope: non-test `.js` under `packages/` and `tools/`
  (tests, `*.test.js`, `*.spec.js`, `vendor`, `*.min.js` are excluded).
- A4 `a4Section` wrapper functions are generated containers and are not measured; the functions inside them are.
  An A4 split entry is measured as its composed whole (its virtual text) under the entry's own path, and its
  section files are not scanned again, so a function keeps one baseline key whether the tree carries the
  entry whole or split. A reported line in an entry is a virtual-text line; `split-section where` maps it to
  the section file.
- `lint/function-size-baseline.json` freezes every function that was over the limit when the ratchet was introduced,
  at its current own-lines. A new function over the limit fails; a baselined function that grows fails.
- Entries are keyed `file::name` (enclosing named functions joined by `>`, plus `#n` for duplicate names in one
  file), never by line number, so edits elsewhere in the file do not churn the baseline.

## When it fails

Split the function (extract helpers, or move a section into its own section file; see `split-files.md`). Do not
raise a ceiling to make it fit.

## Ratcheting down

When a function shrinks (or is deleted), `npm run lint` prints `ratchet down: run --write-baseline`. This is only a
warning (`--strict-stale` turns it into a failure). Regenerate the baseline in its **own isolated commit**
(`lint/function-size-baseline.json` is a ratchet file):

```
node tools/function-size-lint.js --config lint/function-size.config.json --write-baseline
```

`--write-baseline` rewrites the whole file deterministically and refuses (leaving it untouched) if any entry would
grow or a new over-limit function would be added. `--allow-grow` overrides that and is only for an owner-approved
regeneration (for example after merging branches that edited baselined functions). `--report` prints the full
inventory, largest first.
