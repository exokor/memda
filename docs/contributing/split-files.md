# Working with split files

Some source files in this repository were too large to read, review, or lint comfortably, so
they were split into smaller pieces. No source file is allowed to grow past 1,500 lines
(`lint/file-size.config.json` in each package enforces it). This page explains how a split
file is laid out, how to find and change code in it, and what to avoid.

## The idea

A split file is an **entry** plus a directory of **sections**.

- The entry is the original file (for example `packages/ctm/server.js`). It keeps its name and
  its public behavior, so everything that imports or loads it keeps working.
- The sections sit in a directory next to it that shares its name (for example
  `packages/ctm/server/...` or `packages/ctm/public/js/setup/01-setup.js`).
  Each section holds a contiguous run of the original code, moved verbatim.
- A tool reassembles the original text on demand (the "virtual" text). Tests, lints, and source
  pins read that virtual text, so they behave as if the file had never been split.

Never move code between files by hand. Use `node tools/split-section.js` for every move.

## Section kinds

Each kind is chosen by the tool from the file type. The first line of a section file starts with
`@a4-section <id>` (and `mode=...` for the kinds other than link).

- **link**: server-side CommonJS. The section is a function that shares the entry's variables
  through generated glue; the entry calls it at the original position.
- **plain**: stateless helpers. The section is an ordinary module and the entry `require`s it.
- **closure**: browser scripts wrapped in one function. Sections are classic scripts that
  register themselves and run inside the entry's closure; the page lists them before the entry.
- **script**: browser scripts of plain function declarations, loaded just before the entry.
- **css**: a stylesheet cut at rule boundaries into ordered parts; load order keeps the cascade.
- **class / object**: a run of methods of one class, or of entries of one object or array
  literal, moved into a section and attached back in the same position.

## Finding code

Lint output, stack traces, and older notes may cite a line number of the unsplit file. Map it to
the real file and line:

```bash
node tools/split-section.js where packages/ctm/server.js:4210
node tools/split-section.js virtual packages/ctm/server.js    # print the whole unsplit text
```

`grep` over the entry's directory also works, because the code is verbatim.

## After you edit

The `split-file.js` browser-classic V3 kind is selected explicitly with
`plan <entry> --kind browser-classic`. Its physical members reconstruct one validated
HTTP program at the original URL; they are not separately executed scripts or Node
modules. `plan`, `apply`, and `verify` bind the genuine source revision and immutable
plan bytes. The older synthetic `split-file.js rebase` normalization is unsupported
for V3 and refuses with `BC-REBASE`; plan afresh from the actual changed source instead.
Mutable statement-position sidecars are likewise unsupported for this kind.
Automatic `--retarget-tests` is refused before emission: migrate executable consumers
to captured served programs and static inspections to the logical reader explicitly.

You can edit the body of a section or the entry like any other code. The glue that links the
pieces (blocks between `@a4-...-begin` and `@a4-...-end` markers, `srv.$...` calls, and the
generated header lines) is produced by the tool. After a change run:

```bash
node tools/split-file.js repin <entry>          # use the entry you touched
node tools/split-ledger-lint.js --root .        # every split entry is up to date
```

`repin` re-derives the generated pieces — the entry descriptor, its members, and both root
mirrors under `lint/split-manifests/` and `lint/split-plans/` — from the members as they now
stand on disk, and is a no-op when they already match the pin. It is the V3 `browser-classic`
re-pin; a cohort that did not change is left byte-for-byte alone. `split-ledger-lint` validates
every split owner and also runs in the commit gate; if it fails, run `repin <entry>` for the
entry it names and commit the result.

If a merge or rebase conflicts in an entry, run
`node tools/split-section.js merge-resolve <entry>` instead of resolving the generated parts.

## Table-dispatch sections

Four large dispatchers (the old `switch` or `if` chains) are tables plus handlers in sibling
sections. The dispatcher is small and looks the key up; each handler is a top-level function in
one of the sections next to it.

| Dispatcher | Table | Handlers live in |
| --- | --- | --- |
| `packages/ctm/workers/read-pool-worker.js` | `READ_POOL_OP_HANDLERS` (a `Map`, op name to handler) in `read-pool-worker/run-op.js` | `read-pool-worker/ops-*.js` |
| `packages/ctm/workers/db-owner-worker.js` | `DB_OWNER_OP_HANDLERS` in `db-owner-worker/run-op.js` | `db-owner-worker/ops-*.js` |
| `packages/ctm/lib/headless-term-service.js` | `HANDLERS` (message type to handler) in `headless-term-service/ops-dispatch.js` | `headless-term-service/ops-*.js` |
| `packages/agent/http/model-admin.js` (`handleModelAdminApi`) | ordered route table from `modelAdminRoutes()` in `model-admin/1-handle-model-admin-api.js` | `model-admin/2-*.js` ... `7-*.js` |

To find the code for an op, grep `handleX` (the op name in PascalCase) in the entry's directory.

To add an op:

1. Write the handler in the section whose group fits (each table has a comment listing the groups).
   Keep it a top-level function; the headless handlers must be `async` because the caller chains
   `.finally` / `.catch` on the result (a test pins this).
2. Add a row to the table, in the existing one-entry-per-line format (`  ['op', handleX],`).
   Tests that scan the table fail on a differently formatted entry. For the model-admin route
   table, order matters: an earlier route can shadow a later one.
3. Register the op in its registry where there is one (`lib/read-pool-op-registry.js`,
   `lib/db-owner-op-registry.js`); the handler-table tests check both directions.
4. Run `node tools/split-file.js repin <entry>` and `node tools/split-ledger-lint.js`.

## Adding a new section

Only do this when a file approaches the line limit. Pick a range that starts and ends at
top-level statements, then preview and apply it:

```bash
node tools/split-section.js outline <entry>                   # suggested cut points
node tools/split-section.js analyze <entry> --from 1200 --to 2400 --out <dir>/<name>.js
node tools/split-section.js apply   <entry> --from 1200 --to 2400 --out <dir>/<name>.js
```

Line numbers are lines of the virtual text. `analyze` reports anything it refuses (for example
code that uses `this`, `arguments`, or `module` at the top level, or writes a variable in a way it
cannot relink) and says why. Fix the cause in a separate commit, then try again. `apply` proves
that the reassembled text is identical to the original before it writes anything. After it
runs, run the tests that read the file and `check-all`.

To undo a split: `node tools/split-section.js unsplit <entry> --id <section-id>`.

## What not to do

- Do not edit generated lines (markers, `srv.$...` glue, header comments); change the code and run
  `rebuild`.
- Do not copy code out of a section by hand into a new file; use `apply`.
- Do not read an entry with `fs.readFileSync` in a new lint or tool and assume it holds all the
  code; read the virtual text (`readVirtualSource` in `tools/lib/a4-virtual.js`; tests get it
  automatically).
- Do not add top-level side effects to a section of helpers; keep stateless sections stateless.
- Do not raise a file-size limit to avoid splitting; add a section instead.
