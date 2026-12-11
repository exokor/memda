# Ledger fixture

A tiny repository that `tests/split-file-ledgers.test.js` copies to a temp dir (no in-tree
writes) and runs `applyLedgers` against.

```
packages/ctm/tests/widget.test.js   the POST-SPLIT entry (loader only)
packages/ctm/tests/widget/state.js  fragment shared by the parts
packages/ctm/tests/widget/parts/01.js   the moved test + the moved silent catch
packages/ctm/tests/widget/init/01.js    an init fragment
packages/ctm/lint/source-pins.json              one pin targets the entry
packages/ctm/lib/main-thread-lint-exemptions.json  one exemption key names the entry
packages/ctm/lint/silent-catch.config.json      one count baseline
packages/ctm/lint/silent-catch-baseline.json
packages/ctm/lint/file-size.config.json         one frozen function
packages/ctm/lint/file-size-baseline.json
packages/ctm/lint/file-size-freeze.json
packages/ctm/tests/quarantine.json              one quarantine row
```

The split the tests describe:

```
plan.entry      = packages/ctm/tests/widget.test.js
plan.layout.dir = packages/ctm/tests/widget
manifest.files  = [ .../widget/state.js, .../widget/parts/01.js, .../widget/init/01.js ]
manifest.names  = { widgetRender: 'packages/ctm/tests/widget/parts/01.js' }
manifest.kind   = 'node-test'
```
