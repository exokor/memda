# create-memda

Thin installer for **CTM** (Coding Task Manager) and **Memda**: a browser workspace for coding
agents plus a personal memory agent, running on your machine.

It downloads one exact **release** — never a branch — runs `npm ci` once at the repository root (npm
workspaces), and wraps the repository's own start and stop scripts. It does not sign, notarize, or
install a managed runtime, write to the keychain, or register a LaunchAgent.

**Requirements:** macOS (v1 is macOS-only), Node.js **24.22.0 or later**, npm, and the Xcode
Command Line Tools (`xcode-select --install`) for native modules such as `better-sqlite3` and
`node-pty`. `git` is optional; without it the installer downloads the release tarball.

## Release identity

Every install and update targets an **immutable release**: a tag, the commit that tag must resolve
to, the tarball's sha256, and the repository URL. The four values travel inside the package you chose
to run — `lib/release-identity.json`, written at publish time — so nothing is fetched to decide what
to trust, and a replaced GitHub asset cannot carry a matching digest.

| Where you are | What it uses |
|---|---|
| A published package (the file is baked) | The baked identity; nothing to pass. |
| A source checkout (the file is all `null`) | Nothing is baked, so a **network** install/update refuses with the flags to pass: `--ref <tag> --commit <40-hex sha1>`, plus `--sha256 <64-hex>` when `git` is unavailable. Both together are required, checked before anything is written. |
| Developing from a checkout | `--source <path>` copies a local checkout (its **git-tracked** files only) and needs no identity at all. |

What the network paths enforce:

- **git**: `git clone --branch <tag> --depth 1`, then `git rev-parse HEAD` must equal the commit in
  the identity. A checkout at any other revision is deleted and the install is refused.
- **tarball**: downloaded from `github.com`, `codeload.github.com` or
  `objects.githubusercontent.com` only, over https, checked on **every** redirect hop; the bytes are
  hashed against the identity's sha256; and every archive member is validated before extraction —
  no absolute path, no `..`, no symlink or hardlink that resolves outside the archive root, no
  device or fifo. Extraction happens in a staging directory beside the destination and is renamed
  into place, so a refusal leaves nothing behind.
- **update**: staged the same way (both paths), and the live tree is swapped only once the staged
  copy is complete: `source` → `source.old`, `source.new` → `source`, then the marker, then
  `source.old` is deleted, then the plugins are re-installed. A failure at any step puts the old tree
  and its marker back, so a failed update is "never having switched".

`bin/bake-release-identity.js` is the publish-time helper that writes the file (the release workflow
calls it); it validates all four fields and refuses to write a partial identity.

### Producing a release archive

`bin/pack-release.js` is the **producer** of the archive the release owner publishes — it packs, and it
never publishes:

```bash
node bin/pack-release.js --tag v1.0.0 --commit <40-hex> --sha256 <64-hex> \
  --repo <https://host/owner/repo> --out <dir>
```

It bakes the identity into a private staging copy (the checkout it runs from is never written), runs
`npm pack --offline --ignore-scripts` there, and writes two immutable artifacts (mode 0444) into
`--out`: `<name>-<version>.tgz` and `<name>-<version>.handoff.json`, which holds the schema, the
package name and version, the staging `packageDir` (kept), the tarball path, its `sha256`/`sha512`,
npm's `integrity`, `entryCount`, the sorted `entries`, the baked `identity`, the `vendored` closure
list and `producedBy`. Neither
file is ever overwritten: a run whose `--out` already holds the archive (or the handoff) is refused
(exit 1). The consumer verifies the `sha256`/`sha512` and publishes **exactly those bytes** — the
`sha256` inside the identity is the SOURCE release tarball's digest, never this package's own. Exit
codes: 0 packed, 1 refused, 2 usage.

The package ships `files: ["bin/", "lib/", "README.md"]`, but several of those files statically
`require` modules that live OUTSIDE the package — a sibling checkout through `..`
(`../../shared/platform/process-tree.js`) or, in the OSS export, the workspace-package specifier
(`@memda/shared/public-runtime.js`). An installed tarball has neither a sibling checkout nor a
`@memda/*` dependency, so each such load is a `MODULE_NOT_FOUND` the moment it runs. Before packing,
`pack-release` therefore analyzes the package's **runtime closure** (`lib/package-closure.js`): every
static `require` reachable from the shipped files is classified, and each one that resolves outside
the package is copied into the staging tree at `vendor/<path relative to the checkout root>` and its
specifier rewritten to reach that copy. A vendored file must be tracked by git in the checkout, a
specifier that resolves to no such file (a bare npm dependency the package does not declare, an
untracked file, or a non-literal `require` outside the one run-time engine lookup in
`lib/plugins.js`) is refused with its file, line and reason. `vendor/` is added to the STAGED
manifest's `files` only; the source manifest is never touched. The handoff's schema is
`thin-installer-handoff/2`, and its `vendored` list is `[{ source, path, sha256 }]`, sorted by
`path` — the file that was copied, where it lands in the tarball, and the digest of its PACKED bytes
(a vendored file may itself be rewritten, so its digest is the staged one). Because the
staging copy is what is packed, the checkout the producer runs from is never modified and
running `pack-release` from the tree stays unchanged.

## Quick start

```bash
npx create-memda install          # once published; installs into ~/.memda
cd ~/.memda && npx create-memda start
```

Or from a clone, without this package:

```bash
git clone https://github.com/exokor/memda.git memda && cd memda
npm ci
npm start
```

Open **http://localhost:3456** (setup page: `/setup.html`).

> A source checkout has no release identity baked in, so a network install from one needs
> `--ref <tag> --commit <40-hex>` (plus `--sha256 <64-hex>` without git) and `--repo <url>` (the
> public repository is https://github.com/exokor/memda). For development, install from a local
> checkout with `--source <path>`.

## Commands

| Command | What it does |
|---|---|
| `install [dir]` | Fetch the release this installer names into `dir` and run `npm ci`. Default command. |
| `update` | Fetch the release into `<dir>/source.new`, `npm ci` there, carry `.env` and `packages/agent/.mcp-endpoint.json` over, then swap it in and write the marker last; the plugins are re-installed afterwards. Stop the service first. A failure before the swap deletes `source.new` and leaves the old source, its `node_modules` and the marker exactly as they were. |
| `start` | Start CTM in the background (`npm start`); CTM starts and supervises Memda. Waits up to `--wait` seconds (default 120) for CTM `/livez` and Memda `/healthz`. |
| `stop` | Ask CTM to stop Memda (`npm run stop`), then stop CTM's process group. Detached agent-session hosts are left alone on purpose (CTM re-adopts them on the next `start`); an empty one exits by itself after about 5 minutes. |
| `status` | Running or stopped, pid, port, health. Exit code 0 only when both services are healthy. |
| `doctor` | Check Node version, macOS, npm, git, Xcode CLT, free ports and disk space, and (when plugins are installed) what the plugin host loaded. |
| `plugin add <spec>...` / `plugin remove <name\|spec>` / `plugin list` / `plugin catalog` | Manage plugins after install (see "Plugins"); `plugin catalog` lists what your configured catalogs offer. Restart to load changes. |
| `uninstall` | Remove the source, logs and marker after asking. Data is kept unless `--purge-data`. Before removing `source/` it read-only checks the coding-client MCP configs (`~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`, Windsurf, Claude Desktop) and, if any still registers this install's `memda` bridge, prints which files so you can remove those entries (and the memory-routing block in `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`). It never edits those files; the MCP endpoint file goes away with `source/`. |

Commands other than `install` find the install with `--dir <dir>` or `MEMDA_INSTALL_DIR`
(default `~/.memda`).

## Migrating an older install

```bash
npx create-memda migrate --from ~/.memda --home "$HOME" [--path-alias <old>=<new>]... \
  [--legacy-source <dir>] [--host-map <oldHost>=<newHost>]... [--brain-source <path>] \
  [--set-aside-existing-target] [--kv-collision keep-current|keep-legacy] [--dry-run] [--json] [--sandbox] \
  [--apply | --status | --rollback | --finalize]

npx create-memda migrate readopt --data <already-migrated data dir> \
  [--kv-collision keep-current|keep-legacy] [--dry-run] [--json]
```

`--from` is an older install's home directory (`~/.memda`, or its `data` dir) and `--home` is the
HOME the data is copied into: the command writes an install root named after this build's brand under
`--home`, migrates the databases named in the column manifest, copies the rest of the tree according
to the file manifest, verifies the result against an independent implementation, and (on success)
writes `<home>/<brand>/migrated-from.json` recording what came from where.

### Where the older install keeps its data (and its brain)

The run does **not** assume the older install's data dir is `<home>/data`: it resolves the layout the
way the older server did, first hit wins —

1. the older service's own environment: a **systemd** user unit's `Environment=` /
   `EnvironmentFile=` (`EnvironmentVariables` in a **launchd** plist), with `%h` and `~` expanded to
   the service user's home — every file named this way is read too;
2. any `.env` file the caller names (for example the repo's own `~/src/memda/.env`);
3. the repo `.env` of the legacy checkout, `<legacy-source>/.env`, when `--legacy-source` is given;
4. the older home's own `.env`, `<home>/data/.env`;
5. the default, `<home>/data`.

Each file that exists is reported in `--json` as its own entry of `source.envSources`
(`kind`: `unit`, `unit-env-file`, `plist`, `env-file`, `repo-env`, `data-env`), in read order.

`CTM_DATA_DIR` names the data dir; `MEMDA_DATA_DIR` (or its retired spelling `MEMDA_DATA_DIR`) names
the **brain** dir, which then holds `memda-brain.db`. Every resolved dir must be inside `--from`:
a service env naming another machine's home is a refusal (exit 1, nothing written) rather than a
silent read elsewhere. The brain identity file is read from the **brain** dir (that is where the older
installs keep it, `live-data/memda-brain-identity.json`), not from the data dir.

`--rehearse` resolves this same layout for the **real** source first, read-only and with the same
inputs and discovery rule, and hands the answer to its copy (re-based onto that copy) — so a rehearsal
migrates the brain a real run would, not the 0-byte leftover the copy would otherwise resolve to. A
layout the real run would refuse refuses the rehearsal the same way, before anything is copied, and the
rehearsal reports the brain it used as `rehearse.brain: { path, resolvedFrom, carried }`.

This machine's own unit/plist (`~/.config/systemd/user/<name>.service`, or the launchd plist) is read
only when `--from` is a home **on this machine** — inside the run's `HOME`. A rehearsal copy under a
temp directory is never read through, so a fixture run resolves from the defaults unless it names the
service's files itself.

The brain the engine migrates is the resolved file — wherever it lives — and it is never *also*
byte-copied unconverted: the engine-migrated brain set (the DB, its `-wal`/`-shm` and that identity
file) is excluded from the copy of its parent directory, while the rest of the directory follows its
normal classification. The target layout is always this build's default (`<home>/<brand>/data`): the
override is not carried over.

Two candidates (`<home>/data/memda-brain.db` and `<brain dir>/memda-brain.db`, plus this build's
own spelling of the name) are compared: **two non-empty brains refuse** (exit 1) naming both paths,
so nothing has to be guessed. `--brain-source <path>` picks one of the candidates; the other is
carried as a file, never converted. A **0-byte** candidate is not a brain: it is never chosen while a
non-empty one exists, and it is reported as `brainCarried: [{ src, dst, reason: "carried, not
migrated" }]` in `--json` (the carried file is written beside the migrated brain, never over it).

### Transcripts move into one sessions directory, and clashing names are classified

An older install can keep transcripts in **three** directories, depending on the pin its service unit
carried: `<home>/sessions` (what this build's `defaultSessionsDir` computes with no pin, and the only
sessions root the session list and the transcript walk read), `<home>/live-data/sessions` (an install
pinned to `MEMDA_DATA_DIR=<home>/live-data`) and `<home>/data/sessions` (the agent's own store). The
new install sets no such pin, so a transcript left behind in either of the last two would be invisible
to the user's session list after the switch.

The run therefore **consolidates** them: every transcript carried under `<home>/live-data/sessions/**`
or `<home>/data/sessions/**` is written to `<home>/<brand>/sessions/<its relative path>` — the relative
subpath is kept, so the per-project `<slug>/<id>.jsonl` family survives — with the class it had (a
`*.jsonl` name keeps `session-meta-jsonl`, everything else is a byte copy). `<home>/sessions/**` stays
where it is; below its top level the manifest's own glob never reached, so those records are re-tagged
too. Every stored path cell that named a moved file (`core.db agent_sessions.jsonl_path`,
`task-manager.db transcript_files.jsonl_path`, `core.db ctm_sessions.project_path`) is rewritten to the
new location, and the run prints

```
  sessions clashes: identical=0 prefix=0 divergent=0
  sessions bak restored=<n> ambiguous=<n>
  sessions consolidated: moved=<n> from live-data/sessions=<n> data/sessions=<n>
```

A session whose history survives only as a `<id>.jsonl.bak` **twin** (a provider that rotates on
compaction and died between the rename and the new file; a session whose stored id and file name
disagree) is restored **at apply time**, on the consolidated sessions directory: the run resolves the id
the next boot will open the session under (the carried legacy prefix wins over a fresh current mint —
`packages/shared/session-id.js`) and, when that plain log is **absent** and exactly one of its `.jsonl.bak`
spellings is a plain file with content, **copies** the twin to it (the twin is kept, so the operation
stays reversible). Two or more content twins name one session and the run restores **nothing** for it —
that is the same shape the boot itself refuses — and it is counted, `ambiguous=`, so a migration never
silently leaves the boot to write a fresh one-line transcript beside a twin that holds the history. A
plain log that is already there is never touched, however short it is. Both counts are printed always
(zeros on a `--dry-run`, which writes nothing), and the restored file is recorded in the files manifest,
so the verify step hashes it like everything else.

The clash line is printed **always**, a `--dry-run` and an `--apply` alike, zeros included: it is the
read-only measurement to look at before the switch. It counts the destination names two source files
both want (a name can exist in all three directories — a real hub holds dozens or thousands of them),
classified like this:

* **identical** — the copies are byte-identical: one is kept, the others are dropped (their bytes are
  already at the destination; nothing is written from them and nothing is deleted from the source).
* **prefix** — the shorter copy is an older copy or a stub: its bytes are a prefix of the longer one's
  and it ends on a line boundary (it is empty, ends with a newline, or the longer file continues with
  one). The longer is carried under the name; the shorter is **copied, never deleted**, to
  `<home>/<brand>/legacy-archive/sessions-clash/<source dir tag>/<its relative path>`, where the tag is
  `sessions`, `live-data-sessions` or `data-sessions`. Nothing there is a transcript a resolver lists,
  and the migrated path cells still resolve to the carried copy.
* **divergent** — two different histories under one name (a same-length different file counts here):
  the run **refuses** (exit 1, nothing written under the target). The refusal names the count and the
  source directories only, never a file, and prints the path of a `0600` list of the clashing relative
  paths written into the run's private staging root. Run it with `--staging-dir <dir>` to keep that
  directory (`<dir>` must already exist, and must not be inside `--from`); without it the run's own
  staging directory is removed on exit like every other staged copy, and the same list is on `--json`
  as `files.sessions.divergentPaths`.

**Resolving a divergent clash.** The name exists in more than one of the three directories with
different histories, and the run cannot know which one is yours:

1. read the list (`--dry-run` first; its line prints the file's path, and `--json` carries the same
   list) — each entry is the path relative to the source sessions directory;
2. open the copies under `<home>/sessions/<rel>`, `<home>/live-data/sessions/<rel>` and
   `<home>/data/sessions/<rel>` and pick the history you want under the name;
3. keep that one where it is and move the other aside in its own directory, to a name that no longer
   clashes (for example `<id>.jsonl.pre-switch`), so nothing is deleted and both histories survive;
4. re-run `--dry-run` until the line reads `divergent=0` — `identical` and `prefix` need no action —
   and then run the migration.

### A pinned data directory is adopted into `<home>/data`, and its twins are kept

An older install's service unit may pin its data directory **outside** `<home>/data`
(`MEMDA_DATA_DIR=<home>/live-data`, and sometimes `CTM_DATA_DIR` too). The new
install sets no pin, so both services read `<home>/<brand>/data` — and everything the pinned directory
held used to arrive under `<home>/<brand>/live-data/`, which nothing in the new build reads. The run
therefore **adopts** the pinned directory: every regular file under it is written to
`<home>/<brand>/data/<its relative path>`, with the class its name has under the `data` area
(`chat-attachments/`, `run-artifacts/`, `usage-journals/`, `scrollback/`, `worker-reports/`,
`model-profiles/`, `sync-inbox/`, ... are byte copies; a top-level database is migrated by the engine,
its cells rewritten, like any other — never byte-copied). **Every** pinned directory is treated this way,
whichever side pinned it: the CTM data directory, and the Memda one the brain lives in (which is the
directory resolved above when no env variable names it). The list is **derived from the directory**, never a hand list: a
name the manifest classes `skip` or does not classify at all (`perf-incidents/`, `recovery.log*`,
`cpu-profiles/`, `brain-wal.jsonl`, and any name nobody listed) is **carried** — nothing is dropped.

**The pin need not be in the unit.** On a hub whose service definition sets no data-dir variable at all,
`<home>/live-data` is still the directory in use: CTM starts Memda with `MEMDA_LIVE_DATA_DIR`
(`packages/ctm/lib/memda-supervisor.js`), and Memda's own served-brain rule
(`packages/agent/lib/live-data-role-guard.js`) then reads its data directory out of it. The run resolves that
same rule **from the legacy home's files** — a `live-data/` directory carrying the served marker
(`instance-id.json`) or the live-data protection marker (`.memda-live-data`) is the pinned directory,
with no env variable involved — so the adoption above runs on such an install too. Where each resolved
directory came from is printed on every run (home-relative names only, never an absolute path):

```
  data dirs: ctm=data (default) memda=live-data (spawn-rule)
```

The source is `unit` (the service definition), `env` (a `.env` the run read), `spawn-rule` (the rule
above, proven by a marker file inside `live-data/`) or `default`. It prints for a refused run as well,
because "the layout resolved the wrong directory" is exactly what a refusal has to be readable against.

The one exception is a name whose manifest **skip reason** is process liveness — a pid file, a lock, a
socket, or the live-data shield marker `.memda-live-data` (`file-classes.reasons.json` decides: the
names `memda.pid`, `session-hosts`, `worker-watch` and `.memda-live-data` today, plus the `*.pid`,
`*.sock`, `*.lock` and `*.write-lock*` patterns). Those are **archived** under
`<home>/<brand>/legacy-archive/live-data/<rel>`, never carried and never deleted: a stale pid, lock or
socket must not become a live file in the new data directory. `brain-wal.jsonl` (the brain's rotating
write-audit log) is carried to `<home>/<brand>/data/brain-wal.jsonl` **and** archived beside it, so the
pre-migration record survives independently of the copy the new install appends to.

Each carried file is compared with the `<home>/data` twin that would land on the **same destination**,
and the run prints the result — one line per family, plus the summary:

```
  live-data run-artifacts: carried=3 identical=0 prefix=0 divergent=0 archived=0
  live-data adopted: carried=<n> identical=<n> prefix=<n> replaced=<n> divergent=<n>
```

Both lines print **always** (a `--dry-run` and an `--apply` alike, zeros included), counts only, never
a file name. The classes:

* **identical** — the copies are byte-identical: one is written, the other is not written at all (its
  bytes are already there). Nothing is deleted from the source.
* **prefix** — the shorter copy is an older copy or a stub (its bytes are the longer one's first bytes
  and it ends on a line boundary). The longer is carried under the name; the shorter is **copied, never
  deleted**, to `<home>/<brand>/legacy-archive/data-clash/<side>/<rel>`, where `<side>` is `data` or
  `live-data`.
* **divergent** — two different histories (`telemetry.db` on both sides is the known one, and the
  `sync-inbox/` file names). **Nothing refuses.** The **pinned** copy is the ACTIVE one: it is migrated
  (a database) or carried (a file) to `<home>/<brand>/data/<rel>`, because that is the copy the running
  service read and wrote. The `<home>/data` twin is **kept**, never dropped: for a database or an
  ordinary file it is copied to `<home>/<brand>/legacy-archive/data-clash/data/<rel>` (a database with
  its `-wal`/`-shm`/`-journal`, so the archive is a consistent snapshot), and in the dual-writer
  `sync-inbox/` family it stays beside the pinned copy as `<name>.from-data`. Every divergent relative
  path is listed in a `0600` file in the run's private staging root (`--staging-dir <dir>` keeps that
  directory; `--json` carries the same list as `files.pinnedDirAdopt.diverted`).

**Which copy did the services write last?** Compare the two files' mtimes: the migrated copy is the one
under `<home>/<brand>/data/<rel>`, and its archive twin is under
`<home>/<brand>/legacy-archive/data-clash/data/<rel>`. For a database pair (`telemetry.db`), the newer
mtime is the copy the running services wrote last — the migrator keeps that one active either way, and
the older one is the archive. To reconcile by hand, open both databases read-only, decide which rows you
want, and copy the archive's rows into the migrated database; nothing under `--from` needs to change.

<!-- The adoption's own guard: after the plan, every regular file under the pinned directory must be
accounted for as carried, archived, or already planned by an earlier step (the brain, the sessions
consolidation, a nested manifest entry, the codex rules, or the pinned dir's databases). A file none of
those covers refuses the run with the COUNT only — never a name — because a silent drop is exactly what
this step exists to prevent. An earlier step covers only the files it NAMES: if a nested manifest entry
claims ONE file of a family, the family's other files are still adopted (they do not fall back to the
parent `live-data/` copy, and the guard still holds them to account). -->

**Stored paths follow what was actually adopted.** Every path cell that names a file under
`<home>/<legacy home dir>/live-data/<rel>` is rewritten to `<home>/<brand>/data/<rel>` **only when the
run really carried that file there** — one pair per family whose whole subtree was adopted, and
per-file pairs for the files of a family that was only partly adopted (a liveness name, a claimed
sibling). Everything the adoption did not move keeps the plain brand-home rewrite it had before this
step existed: `live-data/backups/` and `live-data/sync-join/` (the home manifest archives them), a
liveness name that went to `legacy-archive/`, the shorter copy of a `prefix` pair, and a stray
`live-data/` on a home whose service pins nothing at all. The verifier re-derives the same pairs from
the same plan result, so a cell the engine forgot to rewrite is reported as a mismatch.

**A stored path under an ARCHIVED directory names the archive destination.** The `archive` class (
`data/agent-bundles`, `data/backups`, `live-data/backups`, `live-data/sync-join`, a legacy brain that
was not migrated, the shorter copy of a `prefix` pair) is carried to
`<home>/<brand>/legacy-archive/<its path relative to the legacy home>` — never to the same relative
path — so a `path` cell that names a file inside one is rewritten **to the archive destination**, and
the migrated cell names a file that exists. Agent working directories live under `data/agent-bundles`,
so this is the case real cells hit (`core.db agent_sessions.project_path` and `ctm_sessions.project_path`
today). The rewrite follows the plan exactly like the adoption's: a pair exists only for an entry the
plan really archived, matched at a path boundary and longest first, in the absolute and the `~`
spelling. A cell under a directory the plan did **not** archive keeps the plain brand-home rewrite. The
clash archives (`legacy-archive/sessions-clash/...`, `legacy-archive/data-clash/...`) are the one
exception: the row that named an archived shorter copy is carried forward onto the copy that was kept,
so those cells keep their consolidated destination.

### Nested databases are snapshotted, never byte-copied

A SQLite file inside a directory the run copies whole (`live-data/`, a plugin's own data dir) is a
database, not bytes: copying a hot database beside its `-wal` is the classic way to corrupt a copy, and
the copy would drag the `-wal`/`-shm` sidecars along. Every such file whose first 16 bytes are
`SQLite format 3\0` is therefore **snapshotted** with SQLite's own consistent online copy
(`VACUUM INTO`, from a private staged copy, read-only), so the target is one consistent file with no
journal beside it. Its manifest entry says `action: "snapshot"`, records the snapshot's `sha256`/`bytes`
**and** the source main file as read (`sourceSha256`/`sourceBytes` — a live source moves), plus the
per-table row counts (`tables: { <name>: <rows> }`) the target arrived with.

A nested database **no manifest declares** is snapshotted but never rewritten: the run reports what it
holds, as counts only, in `nestedDbs`:

```json
"nestedDbs": [ { "rel": "live-data/notes.db", "tables": { "turns": 412 },
                 "brandCells": 3, "pathCells": 1 } ]
```

`verify-files` checks such an entry by opening the **target** read-only and requiring
`PRAGMA integrity_check` = `ok` plus the recorded row counts — never by re-hashing it against the
source, which is live and moves under the run.

A plugin may declare a database of its own so it gets the full engine (brand/path rewriting and
verify) through its own column manifest, in its `package.json`:

```json
"memda": { "migrate": { "home": { "notes.db": { "action": "db", "classes": "columns.json" } } } }
```

The archive class (backups, replica snapshots) is unaffected in spirit — those files stay faithful
point-in-time copies — and a `.db`-named archive member that is not a database at all is byte-copied.

### A newer source refuses; an unreadable one is named

Each database's own version marker is compared with the one this build's column manifest was generated
from: `PRAGMA user_version`, and the `settings.schema_version` cell where the database keeps one
(CTM does; the brain uses the header integer). **A source newer than the manifest refuses** (exit 1),
naming the database and both numbers; an equal or older source is what the engine exists for and
passes.

A source that is **not a database at all** — a truncated or garbage `*.db`, at the top level of the
data dir or nested in a copied directory — is a refusal too, never an internal error: exit **1**, with
the file's path in the message. It is never reported as the exit-3 "this is a bug" case, because an
unreadable input is the operator's to look at, not a defect in the migrator.

### Your settings come with you

Your settings do not all live in `<old home>/data/.env`. In an install that pins these, the provider, model, auth
method, owner name and storage policy live in the **repo `.env`** (`~/src/memda/.env`), which the
systemd unit loads with `EnvironmentFile=%h/src/memda/.env`, or in the launchd plist's
`EnvironmentVariables`. Those values used to be lost at cut-over, so the migrator now adopts the older
service's **effective environment** into `<home>/<brand>/data/.env`.

The environment is read once, from the same sources as the layout above and with the same precedence:
the service definition first (within one systemd unit, `EnvironmentFile=` beats `Environment=`, and a
later file beats an earlier one — systemd's own rule), then the repo `.env` under `--legacy-source`,
then the older home's `<data>/.env`; first hit per key wins. A key already declared in the older
`<data>/.env` takes that effective value, so the new install runs with what the old server ran with.

Two groups are deliberately **not** carried:

* `MEMDA_DATA_DIR`, `CTM_DATA_DIR` and their retired spellings — the target layout is always this
  build's default;
* the process-environment names that are not settings — `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`,
  `PWD`, `TERM`, `LANG`, `LC_*`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`.

Both are reported by name, in the summary and in `--json`:

```json
"envAdopted": [ { "key": "MEMDA_MODEL", "from": "unit-env-file" },
                { "key": "MEMDA_PROVIDER", "from": "repo-env", "renamedFrom": "MEMDA_PROVIDER" } ],
"envSkipped": [ { "key": "MEMDA_DATA_DIR",
                  "reason": "data-dir override: the target layout is always the default" } ]
```

`from` is the source the value came from (`unit`, `unit-env-file`, `plist`, `env-file`, `repo-env`,
`data-env`); `renamedFrom` appears only when the name changed. Names only, never a value: a secret is
copied byte-identical and never printed, and never goes through the brand value map. A path value is
path-mapped exactly as any other migrated `.env` value is. The target `.env` is left mode 0600, and is
created when the older install had none.

### Every home and data entry is classified (residue is archived, never dropped)

The migration classifies every top-level entry under the older install's home and data dirs. The
plan refuses a name it cannot classify, naming it, so nothing is ever silently dropped or hauled
unconverted:

- **Carried** (`copy`) — owner state the new build reads back (session history, settings, plugin
  directories, and the like).
- **Archived** (`archive`) — bytes no path in the new install reads: older brain backups, replica
  snapshots, and historical *residue* left by a build that is gone. Archived entries are copied
  unchanged under `<brand home>/legacy-archive/<their path>`, listed in `migrate/files-manifest.json`
  with action `archive`, and never offered to a restore path. Nothing is deleted.
- **Skipped** (`skip`) — transient state the new build recreates: logs (including numbered
  rotations), pid/socket/lock files, caches, inboxes and repair logs.
- **Rebuilt** (`rebuild`) — files the build regenerates rather than copies.
- **Transformed** (`transform`) — a file whose *contents* must change with the brand, never its bytes:
  a JSON config's server names and path values, `.env` keys, or a session transcript's stored
  `session_meta.agentKind` enum. A transform entry is re-derivable, so `verify-files` runs the same
  transformer again over the source bytes and compares its output with the target. The session
  transcripts under the home's `sessions/` dir are the one family classed per **file**: the directory
  itself stays `copy`, and the manifest's `nested` map names `sessions/*.jsonl`, so each transcript is
  planned as its own entry — excluded from the directory copy — and only its `session_meta` line's
  `agentKind` (the stored session-kind enum, which becomes this build's spelling of the same value) is
  rewritten. Every other byte of every line is carried verbatim, and a line that is not JSON is carried
  verbatim and counted.
- **The Codex CLI home** (`<data dir>/codex`, where a dev or OSS install points `CODEX_HOME`) is planned
  **child by child**. The owner's history is carried: `sessions/` (dated `YYYY/MM/DD/rollout-*.jsonl`
  and the flat form), `archived_sessions/`, `state_5.sqlite` (the thread index, carried unchanged; its
  old-home path cells are **counted**, never rewritten, and the run prints
  `! codex thread index: carried unchanged; <n> path cell(s) point under the old home — resume-by-thread
  may not work for them`), `memories/`, `memories_v2/`, `history.jsonl`, and the **owner-authored skill
  directories** under `skills/`. Two files are **never** carried, by a rule that names them and that no
  class can loosen: `auth.json` (the provider credential) and `config.toml` (whose managed MCP block
  holds a bearer token). CTM's own managed skill copies (a directory carrying the `.ctm-managed`
  marker) are skipped because the install re-provisions them, and the run reports both skill groups by
  directory name. `version.json`, `log/**`, any `*.log`, `tmp/`, `shell_snapshots/` and
  `.codex-global-state` stay skipped, and any direct child the manifest does not name is skipped too
  (default-deny): never carried, never a refusal. A stored path naming a carried rollout transcript is
  counted `checked` by the carried-path guard; the guard's `by_dir: codex=<n>` bucket counts only cells
  naming a codex path the run does not carry.

Names that belong to one machine or one owner are matched by a generic *pattern*, never by their
literal name (for example `*-launch.sh`, `*.keychain-db`, `ctm-devtunnel-*`). A file a plugin owns is
declared by that plugin in its own `package.json` (`memda.migrate.home`), read as data out of the
older install's plugin manifest — or, when the plugin is not installed there yet, out of the
`--legacy-source` checkout's own plugin declarations.

The database migration has the same two extra kinds: a **runtime** table (created lazily by
the running product, one per provider or model — the sqlite-vec embedding stores) is carried over
untouched and its rows are never rewritten, and a **residue** table or column (no current code
creates it, e.g. a retired checkpoint or search index) is carried untouched as well, with its
brand-bearing cells counted and reported so you can rule on them. Residue is never deleted.

Brand-spelled values that are *identifiers* rather than prose get their own column classes. `tag` is
an enum the code writes and matches — the session agent identifiers (`memda-coding`, `codex`,
`claude`) — so its brand spelling is renamed exactly as code is renamed and its other values are left
alone. `legacy-title` maps exactly the generated default session title (`Memda session`) to this
build's spelling of the same title, and copies every real, owner-written title — including one that
merely contains the default — verbatim. `slug-prefix` rewrites the **leading** `<brand>:` of an id the
code builds as `<brand>:<id>` — the conversation-source identity, and the runtime **approval** /
**input-envelope** ids (`<brand>:<requestId>`, `<brand>:<clientMessageId>`) that the pending-approval
sweeper and the envelope lookup match by that literal — and copies the rest of the id (its own `:`
included) verbatim. `kv-key` rewrites the **leading** brand token of a `kv_store` key when it is a
key-name token (the brand spelling at the start, followed by `_`, `-` or `:`: `memda_provider`,
`memda_model`, `memda_owner_name`, `memda_session_head:<sid>`, `memda_model_registry_id`,
`memda_conversation_collapse`) and copies every byte after it — a carried session id, a scope key, a
`:`-separated value — verbatim, so a key that merely contains the brand is never fuzzed. A rewrite
that would land on a key the table already holds — which happens when the target home was already
booted or set up by this build, so it holds the current spelling beside the legacy one — never
overwrites a row: byte-equal values resolve on their own (the current-spelled row is kept, the legacy
row dropped, and the count is reported), while differing values refuse with both spellings of the flag
named, and `--kv-collision keep-current` (drop the legacy row) or `--kv-collision keep-legacy` (drop
the current-spelled row, then rename the legacy one onto the freed key) is the decision. Two
*different* legacy spellings of one key always refuse — there is no current/legacy choice to make.
Every line names the key and counts, never a value; the rollback copy (`<db>.pre-readopt-<stamp>` for
`readopt`, the untouched source or the set-aside tree for `migrate`) undoes either choice. Prose
columns are never touched.

The same many-to-one collapse can move two rows onto one **UNIQUE** or **PRIMARY** key of this build's
schema, so the plan checks that too — before the first write, in a dry run and in an apply alike. The
key set is this build's own (`lib/migrate/unique-keys.json`, generated by
`bin/migrate-unique-keys.js` from a fresh schema), never the source's: a legacy brain without
`idx_memories_source_unique` carries no such index, yet this build's first boot would create it and
delete one of the two rows. Per colliding group the run keeps the lowest-rowid row active and:

* rows that are **byte-equal after the rewrite** are one record under two spellings — the extras are
  dropped and counted `identical`;
* a **per-origin clock** (`brain_vv.origin_instance_id`, `brain_member_vv`) refuses by name, before any
  write: fusing two peers' version vectors is not a decision the migrator may make;
* anything else is **set aside**: every loser is written byte for byte, every column's pre-rewrite
  value and its rowid included, to `<target>/legacy-archive/collisions/<db file>/<table>.jsonl` (mode
  0600 in a 0700 directory) and listed one line at a time (`<db>\t<table>\t<key>\trowid=<n>`) in
  `key-collisions.txt` in the run's staging root. Nothing is deleted: the row is not carried into the
  target, and the archive is the copy.

**A set-aside row carries its children with it** (`lib/migrate/key-collision.js`). Two kinds are moved,
and both are archived the same way — one JSON object per line, under the file name of the database the
child lives in:

* a **declared FOREIGN KEY** child (`PRAGMA foreign_key_list`), followed **recursively**: a child that is
  itself a parent takes its own dependents too, so one memory's whole dependent subtree is archived with
  it. A table whose key points at itself (a `superseded_by`-style self-loop) or a two-table cycle is
  walked at most once per row — the guard is the row's address, so the walk terminates on the data — and
  a chain deeper than `FK_MAX_DEPTH` (8) is cut.
* a **soft reference**: a column that holds a memory id with **no declared FOREIGN KEY at all**. These
  are not discoverable from `PRAGMA foreign_key_list`, so the migrator names them in one DECLARED table,
  `SOFT_REFERENCES`, each entry citing the product reader that joins it (`memory_index.memory_id`; the
  `(entity_type, entity_id)`-keyed `embedding_refs` / `embedding_waits` / `embedding_map` rows;
  `brain_row_clock.row_id` and `brain_sync_conflicts.row_id` for `table_name = 'memories'`). A drift test
  regenerates the product schemas, enumerates every `*memory_id` / `*_id`-beside-`entity_type` column,
  and FAILS when the schema grows one the table does not name.

A row in **another database** (`embedding_map` in `task-manager.db`, which mirrors the brain's vector
map) is archived under **that** database's file name, and the verifier subtracts it from that database's
own comparison. A column that merely **mentions** a set-aside id — the JSON array `knowledge.source_memory_ids`,
a `feedback_items` pointer — is **kept, not archived**, because the product keeps it (its own delete rule
filters the id out of the array in place); the run only counts it (`mentions=<n>`) and lists its address
under a `mention:<table>.<column>` label. Nothing is deleted for a mention.

**A KEPT row whose key MOVES carries its own children too.** The kept row is the group's lowest-rowid
row, which is not always the one already spelled this build's way: when it is the legacy-spelled row
(`memda:sess-1` kept, `memda:sess-1` set aside — the same conversation under two spellings), the brand
rewrite MOVES the kept row's key onto the spelling the loser held. Rows that reference **the kept row**
are not in the set-aside list (that list is the losers' children), and the ordinary per-table value
rewrite reaches them only after the set-aside step has committed, so the run re-points them **inside the
same transaction**, through its own column maps: the kept row's declared-FK children are found with the
same recursive walk (`PRAGMA foreign_key_list`, cycle-guarded, `FK_MAX_DEPTH` deep) started from the
kept row's pre-rewrite values, and each child's FK cells are written with the value the ordinary rewrite
would write (so that pass later finds nothing left to change — the maps are idempotent). A child column
this run does not rewrite is left alone, never guessed at: `PRAGMA foreign_key_check` on the target is
the verdict. The deletes and the move share **one** `defer_foreign_keys` transaction, because a
set-aside parent and its children leave in one change and a key move that other rows reference cannot be
ordered statement by statement.

The scan covers the collisions a brand rewrite MOVES onto one key: a group whose rows already shared
the key before the rewrite is carried unchanged by this rule, and a NULL in a key is never a collision
(SQLite treats every NULL as distinct in a UNIQUE index).

**Pre-existing `memories` duplicates are named, not left to the first boot**
(`lib/migrate/pre-existing-dups.js`). A legacy brain without `idx_memories_source_unique` can already
hold several `memories` rows on one `(source, source_id)`. This build's boot creates that index on every
start, and when it cannot, it deletes every row of such a group but the lowest-rowid one, unnamed. The
migrator does that work itself, beforehand: when the source lacks the index, it sets aside exactly the
rows that boot would delete (every row but `MIN(rowid)` per rewritten `(source, source_id)` with
`source_id` not NULL; the migrator keeps the source rowids) under the kind `pre_existing_duplicate`. The
rows are archived and listed like any set-aside row, and their dependants leave the way the boot removes
them: a `knowledge` row whose evidence was only those memories is archived as a `cascade` row
(`pre_existing_duplicate:memories` in the list), declared-FK and soft-reference children go with their
parent, and the FTS shadows are reported as derived (rebuilt, never archived). The boot's own dedupe then
names 0 rows on the migrated brain. With the index present, the shape cannot exist and the pass does
nothing.

**A `superseded_by` pointer to a row that leaves is cleared, and named.** `knowledge.superseded_by`
references `knowledge(id)`. When a carried row points at a row the run sets aside, the run sets the
pointer to NULL in the same transaction as the delete (the boot's own delete rule does the same). Each
cleared cell is archived with its ORIGINAL value in
`<target>/legacy-archive/collisions/<db file>/<table>.pointers.jsonl` (one object per cell:
`table`, `column`, `original`, `rowid`, `pk`), listed as `<db>\t<table>\tpointer_cleared\trowid=<n>`, and
counted. The verifier expects NULL for exactly those cells and compares every other pointer as usual.

**Known limit: the migrator is stricter than the boot on an empty id.** A pre-existing duplicate row
whose `memories.id` is NULL or the empty string is set aside (archived and named, so nothing is lost),
while the boot's own delete skips such ids and would keep the row. No product write path mints such an
id: only a hand-built brain can hold one.

The report prints, for every colliding table (children on their **own** table's line), one line

```
  <db>.<table>: N kept, M set aside (identical: K, pre-existing duplicate: P, pointer cleared: Q)
```

where `N` is the rows the table carries into the target, `M` the ones set aside (its own losers plus the
children other tables' losers dragged into it), `K` the byte-equal duplicates dropped, `P` the
pre-existing duplicates (and their dependants) set aside, and `Q` the cells whose `superseded_by` was
cleared. It always prints the summary

```
  key collisions: tables=<n> identical=<n> set_aside=<n> pre_existing_duplicate=<n> pointer_cleared=<n> mentions=<n> refused=<n>
```

— counts and key column names only, never a value. A table that only mentions a memory has no collision
line at all (nothing of it leaves the target); its count rides the summary. The verifier re-derives its
expectation per table as `source − identical − set_aside − pre_existing_duplicate` (including the
cross-database children), expects NULL in each cleared pointer cell, and checks each archive file holds
exactly the lines the plan promised.

### Reading the archive back: restoring a set-aside row

A set-aside row is untouched data, not a deletion — each line of
`<target>/legacy-archive/collisions/<db file>/<table>.jsonl` is one JSON object: every column's
**pre-rewrite** value plus `rowid` (the address it had in the source). To put one back, insert it into
the migrated database **under a fresh key** — the original key is exactly what collided, so reusing it
would collide again against the row the run kept:

```bash
# 1. Look at the row you want back (never edit the archive in place).
node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n");
  console.log(JSON.parse(l[0]))' "<target>/legacy-archive/collisions/<db file>/memories.jsonl"
```

Then insert it with SQLite (the `rowid` field is the source address, not a column — drop it, and set a
`source_id` the home does not already hold; forget the `source_id` and the target's own
`idx_memories_source_unique` will refuse the insert):

```sql
INSERT INTO memories (id, source, source_id, memory_type, content, timestamp, /* ...every other column... */)
VALUES ('<a fresh id>', '<source>', '<a fresh source_id>', 'text', '<content>', '<timestamp>' /* ... */);
```

The archive's column set is exactly the table's own, so the narrowest safe recipe is to read the JSON,
delete its `rowid` member, override `id` and `source_id`, and insert the rest verbatim. Do it with the
service stopped (the migrator's own quiesce step is what makes this safe), and keep the archive file: it
is the only copy of the row.

A brain whose identity **file** and identity **rows** (`kv_store.brain_instance_identity`,
`brain_local_identity`) name different installs is refused by name at plan time, before any write; the
refusal names the identity file (home-relative) and the two rows, in shape form with no id value. Boot
the legacy build once so it settles its identity, then rerun — the migrator never reconciles the two
sides, because a disagreement is exactly how a copy is detected.

`identity` is the fleet instance id `<brand>-<host>-<suffix>`: every column that holds one is
rewritten to this build's prefix, so the brain's own origin id never keeps the old spelling beside the
new one after a migration — and the same rule reaches the two `kv_store` values that hold a machine's
id inside JSON (`brain_sync.membership` and `brain_sync.join`, both `homeInstanceId`), declared as
data in the manifest (`kvValueJson`, one kv key -> JSON pointer -> class) rather than special-cased in
code. A value that is not JSON, a row whose kv key the declaration does not name, and a JSON value
without the leaf are all carried byte for byte. Provenance is not a rename: a recorded id change
(`brain_instance_clone_lineage`) and every `instance_lineage` row are copied verbatim.

A **carried session id** is never rewritten, and neither is a name built from it. A coding session's
id is `<brand prefix><bare id>` — plus the `<brand prefix><agent kind>-<bare id>` form a coding
harness mints — it is referenced outside the databases (pool and hub sync map keys, session resource
links already handed to a model, worker-report file paths), and the transcript under the sessions dir
is *named* after it (`<id>.jsonl`, `<id>.jsonl.bak`). So the one shape is held everywhere the
migrator maps a name or a value: a transcript arrives under the name it had (`sessions/<id>.jsonl`,
`data/sessions/<project>/<id>.jsonl`, `<id>.scrollback.json`, `worker-reports/<id>.md`), the id
columns keep their value, and a `path` cell that names the transcript keeps its basename while its
home-dir prefix is rewritten — the migrated cell resolves to the file that was written. An id is held
*is, or contains*: the id itself (`<prefix><uuid>`, or `<prefix><agent kind>-<uuid>`), and any longer
name that carries it after a separator (`session-image-<prefix><uuid>.png`), because a name holding an
id belongs to the session the id names and this machine cannot know whether the machine the value came
from has already migrated it. Only the ID's own shape is held: a name that merely *resembles* one is
renamed exactly as before — a directory named for the brand home, `<brand>-brain.db`, `<brand>-history`,
`<brand>-jsonl-v<n>`, `<brand>-<agent kind>-<name>.json`, the project-entry directory `<brand>` spells
and the instance-id form `<brand>-<host>-<suffix>` — and so are the identifier fields a transcript's
own transform owns (the brand object key, its `schema` tag, the version and provider tags, the
session-kind enum) and nothing else: a transcript's `sessionId`, `session_id`, `parentSessionId`,
`chatSessionId` or `runId` field is carried byte for byte.

A path a database holds that is **not under the source home** is another machine's home — a synced box
keeps the paths its own Mac wrote — so it is copied **byte for byte**: this machine cannot know whether
that machine migrated, and the value is reported as `foreign, not checked`, never rewritten and never
refused. For the paths that *are* under the source home the verify step proves the loop closes: every
`path` cell whose file was in the source **and that the file plan set out to carry** must name a file
the target actually holds under that name, and every source file whose name carries a session id must
be in the target under that name. A missing one refuses the run (`carried_path_missing` /
`carried_name_missing`, naming the `table.column` and a count, never the path). A cell whose file was
not in the source either is counted apart (`absent_in_source`), and so is one naming a file the plan
deliberately does not carry — a `skip`-class file or directory (dev-tooling state, caches), a
`rebuild` entry (the install builds its own), or any path the walk never descends (`skipped_in_plan`)
— neither refuses. A cell under an **`archive`** entry is carried too, but to
`<target>/legacy-archive/<its source-relative path>` instead of the same relative path, so it is
checked **there** (present → `archived`, never refused; absent from its own archive destination, with
the source file present, → a real `missing`). Agent working dirs live under `data/agent-bundles`, an
archive entry, so this is the case real `path` cells hit. Every run reports the counts, in `--json`
and in the summary:

```
carried_paths checked=42 foreign=3 missing=0 absent_in_source=1 skipped_in_plan=7 archived=1
```

A non-zero `skipped_in_plan` is **broken down**, so "no data loss" is something the operator reads
rather than assumes: one more line names the skip-class DIRECTORY each counted cell sits under
(relative to its area home — `data`'s own entries by their bare name, a home entry by its name,
a skip-class file by the directory that holds it), plus the two cases no directory names —
`(uncovered)` for a cell no plan entry covers at all, `(link)` for a file reached only through a
symbolic link the walk never descends (`files.js` copies the link, never its contents). Directory
names only: never a file name, never a stored value. The same counts ride `--json` as
`filesVerify.carriedPaths.skippedByDir`, and BOTH are absent when the bucket is zero, so a clean run's
output is unchanged:

```
carried_paths skipped_in_plan by_dir: codex=3 session-hosts=1 (uncovered)=0 (link)=0
```

A cell under a skip-class or rebuild-class directory is **not** held pointing at the old home: its
home-dir prefix is rewritten with every other path cell, so the migrated row names a file the target
does not hold (the directory was never carried) — read the breakdown, then read the named directory
under the legacy home while it is still there. An `archive` cell is rewritten to the archive
destination itself (see "A stored path under an ARCHIVED directory names the archive destination"
above), so `archived` counts cells that resolve
where the bytes really are.

### Dev-tooling state and caches are left in place

The gate receipts, durable jobs and deflake campaigns under `~/.local/state/ctm-<brand>`, and the
rebuildable caches under `~/.cache/ctm-<brand>` and `~/.cache/ctm-<brand>-test-results`, are **not**
carried: they stay where they are. The plan reports them and the migrator writes
nothing under them — and nothing under this build's own state dir either:

```json
"leftInPlace": [ { "path": "~/.local/state/ctm-<brand>", "entries": 1300, "bytes": 123456,
                   "bytesComplete": true, "ruling": "leave-in-place",
                   "reason": "dev-tooling history; leave in place" } ]
```

`entries` is the directory's top-level entry count and `bytes` its recursive apparent size; past
2,000,000 visited entries the walk stops and reports `bytesComplete: false` rather than walking on.
Symlinks are never followed, and a directory that is not there is simply absent from the list. The two
caches carry `ruling: "review-default"` — that rule names only the state dir, so they are this
review's default, not a design rule. These directories count 0 toward `unclassified`/`unadopted`
and are never in a file manifest, because nothing is carried from them.

### Identity outside the home is planned, not discovered

The bindings this step moves do not live under the home being copied. A client config, a systemd user
unit or a launchd plist can name the older install from anywhere, so the plan *reports* each one with
its planned action and refuses a real `--apply` while any of them has none:

```json
"identity": {
  "planned": [ { "item": "mcp-codex", "path": ".codex/config.toml", "action": "planned" },
               { "item": "marketplace-codex", "path": ".codex/config.toml", "action": "planned" },
               { "item": "ctm-tunnel.service", "path": "<home>/.config/systemd/user/ctm-tunnel.service",
                 "action": "planned: cut-over service step" },
               { "item": "~/.local/state/ctm-<brand>", "path": "~/.local/state/ctm-<brand>",
                 "action": "left_in_place" } ],
  "unadopted": [ { "item": "/statusLine/command", "path": ".claude/settings.json", "action": "unadopted" } ]
}
```

- **`planned`** — every client binding the run plans (MCP entries, hooks, the Codex `notify` key, the
  hook shims, the instruction / routing block, the plugin marketplaces), the dev-tooling directories, and
  every unit / plist whose text names the older home.
- **`planned: cut-over service step`** — the migrator does not write a unit or a plist. The service
  cut-over installs the new jobs and disables the old ones, so those files are reported here, counted
  as adopted, and never touched.
- **`unadopted`** — anything else that names the older home: a client-config key the migrator does not
  know, or a unit it cannot read. A real `--apply` refuses while this list is non-empty, naming every
  entry; `--dry-run` and `--rehearse` print it and write nothing.

The scan covers the three marketplace client configs, `<home>/.config/systemd/user/*.service|*.timer`
and `<home>/Library/LaunchAgents/*.plist` — the last two only when `--from` is inside the run's HOME, so
a fixture run or a rehearsal copy never reads this machine's own jobs. Names and paths only: never a
file's content.

### The `ctm-local` plugin marketplace is re-pointed

`claude plugin marketplace add` and `codex plugin marketplace add` register the CTM plugin's local
marketplace in three client files, and each one names `<older home>/data/ctm-plugin/…`:

| File | What is re-pointed |
|---|---|
| `~/.claude/settings.json` | `extraKnownMarketplaces["ctm-local"].source.path` |
| `~/.claude/plugins/known_marketplaces.json` | `["ctm-local"].source.path` and `["ctm-local"].installLocation` |
| `~/.codex/config.toml` | `source` inside `[marketplaces.ctm-local]` |

A path inside the older home is re-pointed to the same relative path under the new one, through the
run's own path maps; an entry that already names the new home is a no-op, and one that points anywhere
else is the user's own edit — reported, never touched. Apply backs the file up first and keeps its
mode, `--rollback` restores it byte for byte, and `--finalize` leaves the re-pointed entry alone
(it is the new install's own registration by then). A config the JSON serializer would not round-trip
is a **named refusal**, never a silent skip.

The run is journaled and resumable, and the verbs decide how far it goes:

| Verb | What it does |
|---|---|
| *(none)* | **The data copy, and nothing else** — the plan, then the snapshot and the data steps. It never stops or starts a service and never edits a client config, so a rehearsal is safe. |
| `--dry-run` | The plan: what a run would do. Writes nothing at all. |
| `--apply` | The full run: quiesce the legacy source, the data copy, verify, then the integrations and service steps. Safe to repeat — a run that was killed resumes where it stopped. |
| `--status` | Print the target's journal (`--json` returns it). Writes nothing, always allowed. |
| `--rollback` | Undo a finished apply: the migrated copy goes (it is a copy; the source is untouched), the integrations backups are restored and the legacy job is re-bootstrapped. A target that was set aside is renamed back first, after its sha256 manifest is re-checked. |
| `--finalize` | A finished apply drops its legacy integration entries. It never deletes data, source or target. |

### Re-adopting a directory an older migrator already converted: `migrate readopt`

A home migrated by an OLDER build can be *migrated-named but not brand-converted*: the databases, their
tables and their columns already carry this build's names, while enum cells still hold the legacy brand
(`provider`, `origin`, `runner`, `agent_type`) and the schema SQL still spells it inside a quoted
literal (`CHECK (origin IN ('ctm','<legacy>'))`, a `DEFAULT`, a trigger body). This build writes and
matches the CURRENT token, so such a home refuses its first boot at `SQLITE_CONSTRAINT_CHECK`.

Re-running the migrator means copying the owner's home again; re-adopting it **in place** does not:

```bash
npx create-memda migrate readopt --data ~/.memda/data --dry-run   # the plan, writes nothing
npx create-memda migrate readopt --data ~/.memda/data             # the re-adoption
```

It is a **data-directory-only** operation: it never stops, starts or quiesces a service, never touches a
client config and never spawns a child process. Run it with the instance **stopped** — the run refuses
(exit 1) when a `-wal`/`-shm` beside a database is non-empty, when a recorded `*.pid` (or the apply
lock) names a live pid, or when the directory has not been migrated yet (a database still named for the
legacy brand).

For each database the column manifest knows, `<db>` is renamed to `<db>.pre-readopt-<UTC stamp>` (one
`rename(2)`, same directory, so it stays on one filesystem) and the engine migrates the new `<db>` FROM
that copy; the verifier then checks the pair. The `.pre-readopt-<stamp>` files are **kept** as the
rollback copy and printed. A refusal or a verify failure deletes the partial target and renames the copy
back, so there is never a half-adopted database.

`--data` must be the directory that actually holds the databases — the brain included. A migrated home
whose service pinned `MEMDA_DATA_DIR=<home>/<brand>/live-data` holds its brain there, beside the
`data` dir rather than inside it; pass that directory to re-adopt the brain too.

The plan is recomputed first, so the verb is **idempotent**: a database whose plan asks for no cell, no
DDL object and no rename is reported `unchanged` and not touched at all — not even its mtime. A second
run therefore rewrites nothing. Identity is **not** touched (no fingerprint is re-stamped and no
`*-identity.json` is read or written), so a copy stays a clone. `--json` reports, per database,
`{ file, cells, cellsByColumn, ddl, renames, unchanged, verify, rollback, ms }` — counts, object names
and paths only, never a cell value.

### Already non-empty target: `--set-aside-existing-target`

A target that already exists and is not empty — and holds no migrate journal — is a refusal, because
merging into somebody else's directory or deleting it are both ways to lose data. The flag is the way
forward: the pre-existing target is renamed, in one `rename(2)` inside its own parent directory, to
`<target>.pre-migrate-<UTC stamp>` (never deleted, never copied-and-deleted, never merged into), and
the run proceeds into a fresh target. Before the rename the tree is hashed into
`<target>/migrate/set-aside-manifest.json` (schema 1: path, size, sha256, mode per file); `--rollback`
re-checks that manifest, removes the migrated copy and renames the directory back — refusing, and
deleting nothing, if it cannot. Without the flag the refusal message names it. `--dry-run` reports the
rename it would perform, and performs nothing.

### Where the run's own copies of your data go: `--staging-dir`

Every reader of a source database works on a **private copy** (the database plus its `-wal`), because a
read-only open of a WAL database still creates `<db>-wal`/`-shm` beside it and the migrator never writes
under `--from`. Those copies are as large as the source databases and their WAL files, so the run owns **one** directory for
them: `<--home>/.migrate-stage-<pid>` on a real run, or a fresh private `mkdtemp` under the system temp
dir on a `--dry-run` (which writes nothing under `--home`). Either way the root is mode `0700`, every
staged file `0600`, and it is removed on every exit path — a refusal, a failed verify, a `SIGINT` or a
`SIGTERM`.

`--staging-dir <dir>` puts that directory inside one you name instead. Point it at the filesystem the
target lives on: the run's disk pre-check then measures the filesystem the copies actually occupy (on a
dry run, that is the only filesystem it measures). The run creates one private `0700` subdirectory
inside `<dir>` and removes only that; `<dir>` itself is never created, `chmod`ed or removed. A `<dir>`
that is missing, is not a directory, or is inside `--from` is exit 2, before anything is written.

### A run that was killed: the next run collects what it left

`SIGKILL`, a power loss and the OOM killer run neither the run's own cleanup nor its `SIGINT`/`SIGTERM`
handler, so a directory full of private database copies can be left behind. Every directory the run
creates therefore carries a small `.owner.json` (mode `0600`, `{ "pid": …, "startedAtMs": … }`), and the
**next** run looks for those directories before it stages anything of its own — under `--home`, in the
system temp dir, and inside `--staging-dir`. A directory whose marker names a pid that is no longer
running is removed, with one line (`staging: removed stale <name> (owner pid <n> not running, <n> bytes)`)
and a `staleStaging: [{ name, bytes, action }]` array in `--json`. Nothing is followed out of it: a
symlink inside is unlinked, never entered.

A directory whose owning pid **is** running is another migrate run and is never touched. Under `--home`
and inside `--staging-dir` (the run's own destination) that refuses the run
(`another migrate run is in progress (<name>)`), and so does a directory with neither a marker nor a pid in
its name, which is named for you to check and remove by hand.

The **system temp dir** is shared with every other program, so reclamation there is far more cautious: the
directory's name proves nothing, and the run removes one only when ALL of these hold — the platform can
name the current user; the directory is a PRIVATE root that user owns (no group/other permission bits);
the whole PATH TO THE ROOT binds the name to that user — its parent and every ancestor up to `/` is a real
directory owned by that user or by root, writable by others only when it is sticky (a sticky directory
owned by any other account is NOT safe, because the sticky bit still lets its owner rename entries); and a
trusted `.owner.json` — a regular file that user owns, owner-only, naming a pid that is no longer running.
The private root plus that safe path are the real guarantee: with every component owned by the user or
root and writable by others only when sticky, no OTHER user can rename, replace, or write entries inside a
directory we own and only we can write, so the removal acts on exactly what was verified. Same-user
processes are outside that guarantee. Anything short of those four conditions is left EXACTLY as it is
(not opened, not sized), reported with one warning line and `{ action: "left", bytes: null, reason: … }`,
and the run carries on — never a guess, never a refusal. A pid in a directory's name only identifies a
live peer to skip; it never makes a temp-dir directory removable. In every scope a directory that changes
identity (a different directory, or a symlink, now sits at that path) or vanishes between the check and the
removal is skipped (`action: "changed"` / `"missing"`) — in the `--home`/`--staging-dir` scopes, where the
name's pid is itself proof, that re-check is the protection, and in the temp dir it only narrows the window
for same-user races, not the replacement guarantee above. A `--dry-run` reports the `--home` half of that
sweep rather than removing anything
(`staging: stale <name> under --home would be removed by a real run`), because a dry run writes nothing
under `--home`.

`--apply`, `--rollback` and `--finalize` change **this machine**: they stop the legacy service job, start
this install and write or remove the client integration bindings. Outside `--sandbox` they therefore
refuse (exit 2, nothing written) unless `--home` is your own HOME. Rehearse on a copy with `--sandbox`,
or with no verb at all — neither touches a service.

The journal is `<home>/<brand>/migrate/journal.json` — one record per step, written as a temp file
plus `fsync` plus rename, so a reader never sees a half-written journal. A step is journaled
`started` before it writes anything and `done` only once its postcondition holds, so a run that died
mid-step is distinguishable from one that never reached it: the next `--apply` redoes that step (and
whatever it had half-written) and skips the ones already done. A run without `--apply` records the
quiesce, integrations and service steps `skipped` — they stay undone, so the `--apply` that follows
performs them. Concurrent applies are serialized by
`<home>/<brand>/migrate/lock` (created with `O_EXCL` and holding the pid): a second `--apply` while
the holder is alive exits 1 naming the holder, while a lock whose holder is gone is stale, replaced,
and the takeover is recorded in the journal.

`--path-alias <old>=<new>` (repeatable, both sides absolute) rewrites an exact directory prefix in the
migrated path values before the brand home map runs. Use it for a rehearsal on a **copy** of a home
whose rows and files still hold absolute paths under the original home:

```bash
cp -a ~/.memda /tmp/rehearse/.memda
npx create-memda migrate --from /tmp/rehearse/.memda --home /tmp/rehearse/home \
  --path-alias "$HOME/.memda=/tmp/rehearse/.memda"
```

The alias feeds the brand map its own input, so `/users/old/.memda/data/x` becomes
`/tmp/rehearse/.memda/data/x` and then `<new home>/<brand>/data/x` — nothing in the migrated copy
points back at the real home. The prefixes are matched at a path boundary (`~/.memda-oss` and
`~/.memda2` are different directories, and are left alone) and the longest prefix wins. A pair with a
missing `=`, an empty side or a relative path is a usage problem (exit 2, nothing written). `--json`
reports the normalized pairs as `pathAliases` and, per database, how many path cells the alias stage
rewrote (`plan.aliasRewrites`).

### Reading a rehearsal receipt

`--rehearse` writes **`<scratch>/receipt.json`** (schema 1) — the cutover runbook's per-machine gate
artifact — beside the tree it rehearsed, prints a one-line summary of it, and returns it as
`rehearse.receipt` in `--json`. Pass `--keep` to keep the scratch dir (and so the receipt) after a clean
run; a run that failed keeps its scratch dir either way.

```json
{
  "schema": 1,
  "at": "2026-01-01T00:00:00.000Z",
  "migrator": { "package": "create-memda", "version": "0.10.1", "sha256": "…" },
  "manifest": { "generatedFrom": { "core.db": { "userVersion": 0, "schemaVersion": null } } },
  "source": { "root": ".", "brain": { "path": "live-data/memda-brain.db",
              "resolvedFrom": "unit-env-file", "carried": ["data/memda-brain.db"] } },
  "counts": { "censusUnclassified": 0, "censusUncovered": 0, "filesUnclassified": 0,
              "verifyMismatches": 0, "manifestMisses": 0, "identityUnadopted": 0, "refusals": 0 },
  "brain": { "file": "memda-brain.db", "tables": { "memories": { "source": 2, "target": 2 } } },
  "archive": { "files": 24, "bytes": 604 },
  "leftInPlace": [], "envAdopted": [], "envSkipped": [],
  "sourceUnchanged": true, "go": true, "failed": []
}
```

- **`migrator.sha256`** is a digest over the sorted contents of every `*.js` and `*.json` in
  `lib/migrate/`, so a receipt is tied to the exact code that produced it. `create-memda migrate
  --check-receipt <file>` (read-only, writes nothing) says whether that hash is still this code's; a
  receipt from any other revision is refused with both hashes named. A receipt older than the newest
  migrator commit is therefore not evidence — re-run `--rehearse`.
- **`counts`** is the gate: unclassified/uncovered census columns, unclassified file entries, the
  independent verifier's per-database mismatches, the file manifest's misses (`verify-files`), unadopted
  identity items, and the run's own refusals. Numbers only — never a cell value.
- **`brain`** is the per-table row count of the source brain against the migrated target brain, for the
  tables the column manifest classes; `memories` is the count the acceptance criterion is about. (The
  migrator's own `brain_metadata` bookkeeping row is the one documented difference.)
- **`source`**, **`leftInPlace`** and **`envAdopted`/`envSkipped`** hold paths **relative to the source
  root** (or `~`-relative) and key NAMES: never an absolute home path, so a receipt can be pasted into a
  review.
- **`go`** is true only when every count is 0, `sourceUnchanged` is true, and the sandboxed apply and its
  verifier both said ok. Otherwise it is false and `failed` names the fields, so a receipt is a verdict
  rather than a table to interpret.

> A rehearsal on a **real** home (the per-machine runbook step) needs the owner's grant: it reads that
> home, copies gigabytes and needs free disk for the target plus the archive set. Until then, rehearse a
> copy with `--sandbox`; nothing here starts a service or writes outside the scratch dir.

### Defaults this build changed

Two settings in the older install were controlled by a **default**, and this build changed that
default. Migrating would silently flip them for an owner who never set them by hand, so the migrator
writes the legacy install's **effective** value into the target's `<home>/<brand>/data/.env` as an
explicit setting. A fresh install is untouched: none of this runs outside `migrate`.

| Setting | Older install | This build |
|---|---|---|
| Usage telemetry | `MEMDA_TELEMETRY` flag, whose declared default is **off**; endpoint `MEMDA_TELEMETRY_URL`, else the checkout's built-in default (read as text) | sends only when the flag is on **and** an endpoint is set — there is no built-in endpoint |
| Remote feedback | always on; endpoint `CTM_FEEDBACK_URL`, else `MEMDA_FEEDBACK_URL`, else the checkout's built-in default (read as text) | enabled only when a feedback URL is configured |

If the effective telemetry value is on, the pin writes `<brand>_TELEMETRY=1` and
`<brand>_TELEMETRY_URL=<endpoint>`; if it is off, nothing is written. The effective feedback endpoint
is written under the name this build reads (`CTM_FEEDBACK_URL` when the older install set that one —
its value is copied verbatim — else `<brand>_FEEDBACK_URL`), or not at all when nothing readable
declared one. `CTM_TELEMETRY=0` in the older `.env` always wins: the line is carried over as it is and
nothing is pinned for telemetry.

The value comes from, in order: the older **service definition** — the launchd plist's
`EnvironmentVariables`, or the systemd user unit's `Environment=` / `EnvironmentFile=` (the same files
step 1 of the layout resolution reads above, and in the same order), read under the older home the run
reads — tagged `source: explicit-unit`; the older `.env` (`source: explicit`); the older install's own
source tree, whose overlay and manifest are read **as text** — pass it with
`--legacy-source <dir>`, or let the migrator find it at `<old home>/source`, at the path the older
`config.json` records, or in the older launch job's working directory (`source: legacy-overlay` /
`legacy-default`); and, when none of those is readable, the declared manifest default the migrator
assumes (`source: assumed-default`). An assumed value is reported loudly in the summary, so the
operator can pass `--legacy-source <dir>` and run again.

The service definition wins over the `.env` for the same name, because that is the value the older
process actually ran with: the older product's own dotenv loader assigns a file value only when the
name is not already in the environment
(`packages/ctm/server/init/01.js`, `packages/ctm/bin/ctm-service-entry.js`), and the
plist/unit sets those names before the process starts. In a hub install the pin can live **only** in the
service definition — there is no data-dir `.env` at all — which is why this probe reads both.

An **endpoint** comes from the older service definition or `.env` (copied verbatim — it is your own
choice, and no host map ever touches it) or from the older checkout's own source, whose built-in
default URL is parsed **as text** out of the agent's `telemetry.js` and CTM's
`lib/remote-feedback-client.js` (read as text, never `require`d). This installer carries no endpoint of
its own, so a URL it reads out of the checkout is
written with its host replaced only when you name that host:

```bash
npx create-memda migrate --from ~/.memda --home "$HOME" --apply \
  --host-map ingest.example.invalid=telemetry.example.invalid
```

`--host-map <oldHost>=<newHost>` is repeatable and matches the host **exactly** (no scheme, port or
path on either side; anything else is a usage problem, exit 2, nothing written). A source-(b) URL whose
host no pair names is **not written**: a real `--apply` refuses at the plan stage, before the first
write (exit 1, nothing under `--home`), with
`pinned <setting> URL host <host> has no --host-map entry; pass --host-map <host>=<new host>` — the host
there is read out of your own checkout at run time, and is never a literal in this installer's code. A
rehearsal (`--sandbox`), a `--dry-run` and the verb-less data copy change nothing on this machine, so
they keep the loud note and simply write nothing for that setting.

A real `--apply` does not write an assumed value either, for the same reason: an `assumed-default` pin
is a reading of this installer, not of the install being migrated, so the run refuses at the plan stage
(exit 1, nothing under `--home`) with
`telemetry/feedback default could not be determined; pass --legacy-source <legacy checkout>`. Under
`--sandbox`, `--dry-run` and the verb-less data copy the loud note is the whole remedy.

`--json` reports both settings as `pinnedDefaults: [{ setting, value, source, wroteTo }]`
(`value: null` when nothing was pinned — including a `legacy-default` URL this run was not allowed to
write, `wroteTo: null` on a `--dry-run`), plus `telemetryEndpoint`, `pinnedDefaultNotes`, the host
pairs it used (`hostMaps`) and the legacy checkout it read (`legacySource: { dir, via }`). A
`--legacy-source` that is not a checkout, or a malformed `--host-map`, is a usage problem (exit 2,
nothing written).

`--sandbox` says "do not touch this machine": the running-source pid check is skipped and every
system command is recorded instead of run. It is what a rehearsal on a copy uses; without it, a live
legacy server whose `*.pid` under the source data dir is still alive stops the run (exit 1, "stop the
legacy server first"). The integrations module and the service layer are injected by the caller, so a
test — or the parity harness — supplies fakes for both. Under `--sandbox` the quiesce step's own
process reading is not taken either (the caller has already frozen the copy); its port reading is
never taken by the migrator itself, because a migrate run does not open a connection of its own to a
live service port.

### The source is quiesced before the snapshot, and proven quiet after it

An `--apply` stops the legacy job in its own journaled step, **`quiesce`**, which sits between the
plan (`census`) and the snapshot — not after it. That order is the whole point: a source that is still
being written to makes every byte copied after a snapshot silently incomplete, and a service manager
with a restart policy will bring a *killed* server straight back (`Restart=on-failure` on systemd,
`KeepAlive` on launchd), which is not something a one-time pid check at the start of the run can see.
Step 8 therefore only **starts** this install; it no longer stops anything.

`quiesce` runs the legacy stop command and then requires three independent readings — nothing
answering on the CTM port, the source's recorded pid (when its own `*.pid` files name one) gone, and
the supervisor not reporting the job as running — to agree that the source is down. A reading that
still shows the source up refuses the run (exit 1) and names what is still up. Once that check has
passed, every source database's `(size, mtime)` and its `-wal` size is recorded — *after* the stop,
because stopping the server is itself what checkpoints SQLite and shrinks the `-wal` — and stored in
the journal's `quiesce` record; after `verify-dbs` the down-check is re-read and those fingerprints are
compared. A supervisor that restarted the server mid-run — the failure this section exists for — is
then an exit-1 refusal naming the database, never a copy that quietly misses the writes made after the
snapshot. A run that resumes a journal whose `quiesce` is already `done` compares against the
fingerprints **that run** journaled, so a write made while the run was dead is still caught; a journal
too old to hold them refuses rather than skipping the check.

What it does **not** do:

- It reads only `--from` — the older install is never written to, and it is never deleted by
  `migrate`. `--finalize` removes the legacy *integration entries* only; the data stays where it is.
- It writes only under `--home`. With `--dry-run` it reports the plan and writes nothing, and
  **without a verb it only copies data** — the quiesce, integrations and service steps are skipped,
  and a later `--apply` on the same target picks them up where this run left off.
- It refuses rather than guesses: any unclassified table, column or data-dir entry stops the run with
  the item named (exit 1), and a usage or safety problem — a missing `--from`/`--home`, a non-empty
  target that has no journal, `--home` equal to the source home — stops it before anything is written
  (exit 2). A target that *has* a journal is a resume, not a refusal. A source database that cannot be
  opened as a database, and a source newer than this build's schema manifest, are the same exit-1
  refusal with the file named — never exit 3.
- It exits **3** on an internal error (a bug in the migrator, not a refusal): the result carries
  `error: { name, message }` and the run says what was left behind. Nothing to act on — report it.
  The stack goes to stderr, except on a `--json` run, where `CREATE_MEMDA_DEBUG=1` is needed; either
  way stdout stays one line.
- Apart from the quiesce and service steps of an `--apply` (which stop the legacy job and start this
  install) it changes no launch agent or integration, and it never edits a client's MCP configuration
  itself. A run with no verb and a `--dry-run` change nothing at all outside `--home`.

`--json` prints the result object (counts and names only) instead of the human summary.

## Where things go

```
~/.memda/                    --dir / MEMDA_INSTALL_DIR (this build's brand home directory)
  .create-memda.json         marker: proves the installer made this directory
  source/                    the repository checkout (git clone, tarball, or --source copy)
  data/                      CTM_DATA_DIR = MEMDA_DATA_DIR   (--data-dir / MEMDA_INSTALL_DATA_DIR)
  plugins/                   private plugins; outside source/, so `update` never wipes it (see "Plugins")
  bin/gws, bin/gws.state-dir the account-routing wrapper and the sidecar naming its state dir; removed by uninstall
  gws/                       gws account map, setup hint and token cache; removed by uninstall
  logs/ctm.log  run/ctm.pid
```

- Pass `--data-dir` (or `MEMDA_INSTALL_DATA_DIR`) to `install` only: the data dir is recorded in the marker and every
  other command (`start`, `stop`, `status`, `doctor`, `update`, `uninstall`) uses the recorded one. Naming a different
  data dir on those commands is an error, never a silent switch.
- The default install directory is this build's brand home directory — the one the app already looks
  in — and the default data directory is `<dir>/data` inside it. The installer still refuses a
  directory *inside* a brand home (`~/.memda/x`, or the current brand's home plus anything), and
  refuses an explicit `--data-dir` under a brand home unless you pass `--allow-primary-data`, so a
  new install never shares databases with an install made by the previous installer.
- `install` refuses a directory that already has files and was not created by this installer.
  `uninstall` removes only the paths listed above. The `gws` routing map, setup hint and token cache live in
  `<root>/gws` and the wrapper in `<root>/bin`, so a primary's `~/.memda/bin/gws` and
  `~/.memda/data/gws-*` are never touched by an install, wherever `--data-dir` points. An existing
  `gws` that is not Memda's wrapper is never overwritten or removed.
- `MEMDA_INSTALL_ROOT`: `start` sets this one variable to the install root. It is the only thing that moves
  state out of `~/.memda` (the gws routing files above and `<root>/run/config-cache.json`). A hand-run
  Memda or CTM never sets it, so it keeps the `~/.memda` paths even when its data dir was migrated.
- Ports: CTM `n`, Memda `n+1`, OAuth proxy `n+2`, native listener `n+3`, MCP gateway `n+4`; default `n = 3456`,
  change with `install --port <n>` (saved in the marker). `start` refuses to run if any of the five
  is taken.
- `start` runs with your environment minus any inherited `CTM_*`, `MEMDA_*` and `MEMDA_*` variables,
  plus the ports and data directory above (`MEMDA_MCP_AUTO_CONFIG` is passed through).

## What Memda changes outside the install directory

Running the app (not the installer) can: register Memda as an MCP server with coding clients it
finds (Claude Code, Codex, Cursor, Windsurf, Claude Desktop) and add a memory-routing block to
`~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Start with `MEMDA_MCP_AUTO_CONFIG=0` to opt out.
Turning on live session status in the dashboard installs agent hooks.

## Options

`--dir`, `--data-dir`, `--port`, `--repo`, `--ref <tag>` (with `--commit <40-hex>`; there is no
default branch), `--sha256 <64-hex>` (the release tarball's digest, needed only when `git` is
unavailable), `--source <path>`
(copy a local checkout's **git-tracked** files only, without `node_modules`, `.git` or `internal/`;
ignored and untracked files are never copied, and a directory git cannot enumerate — not a repo, or
git missing — is refused rather than copied wholesale; a caller that genuinely needs extra untracked
files must name them in an explicit manifest),
`--plugin <spec>` (install only; repeatable), `--allow-scripts <name>@<version>` (install/update;
repeatable — see "Plugins"), `--wait <s>` / `--no-wait`, `--purge-data`,
`-y/--yes`, `--json` (status, doctor). `migrate` takes `--from <dir>`, `--home <dir>`,
`--path-alias <old>=<new>` (repeatable), `--legacy-source <dir>`,
`--host-map <oldHost>=<newHost>` (repeatable), `--brain-source <path>`,
`--set-aside-existing-target`, `--kv-collision keep-current|keep-legacy`, `--dry-run`, `--sandbox`, and
at most one of `--apply` / `--status` / `--rollback` / `--finalize`.

`service --checkout <dir>` installs the background service; it takes `--home <dir>`, `--port <n>`,
`--install` / `--uninstall` / `--dry-run`, and the permission opt-ins `--memda-app [<bundle path>]` /
`--build-memda-app`. A real (non-`--dry-run`) run asks the running CTM's restart gate before it stops
the service: `--wait-idle [<minutes>]` (the default) waits up to `<minutes>` (default 120) for every
session to go idle, `--no-wait` reads the gate once and exits 75 (EX_TEMPFAIL) without stopping
anything when a session is still working, and `--restart-anyway` switches anyway after logging the
sessions it overrides. The three are mutually exclusive.

## Plugins

Core has a plugin host (`packages/shared/plugin-host`). An organisation can ship its own plugin
privately and have the installer put it in place:

```bash
create-memda install --plugin <spec> [--plugin <spec2> ...]
create-memda plugin add <spec>        # later, on an existing install
```

`<spec>` is anything `npm install` accepts: a git URL with a tag (`git+ssh://...#v1.2.0`), a registry
package name (`@acme/memda-plugin@^1`), or a local path (made absolute against your current directory).
Nothing about where a plugin lives is built into the installer.

A plugin's own npm install scripts (`preinstall`/`install`/`postinstall`, and `prepare` for a git or
directory spec) run code with your privileges, so they are **off by default**. Consent is per exact
identity, and `--allow-scripts <name>@<version>` says it on the command line (repeatable, install and
update only):

```bash
create-memda install --plugin @acme/memda-plugin@^1 --allow-scripts @acme/memda-plugin@1.4.0
create-memda update --allow-scripts @acme/memda-plugin@1.4.0
```

The engine (`packages/shared/plugin-install`) enforces it: an identity that is not named never runs its
scripts, and the name/version pair must match what the spec resolved to — a range has to be pinned to
the version you actually consented to.

- Plugins are installed with `npm install --prefix <dir>/plugins <spec>`, outside `source/`.
  `<dir>/plugins/memda-plugins.json` records each spec and the package name it resolved to;
  `<dir>/plugins/config.json` lists the package names for the plugin host (hand-added entries are kept).
- `start` runs the services with `MEMDA_PLUGINS_CONFIG=<dir>/plugins/config.json` and
  `MEMDA_PLUGINS_PATH=<dir>/plugins`, so bare package names resolve from `<dir>/plugins/node_modules`.
  (The list is not in `<data>/config.json` because that file is CTM's own token file.)
- `update` replaces `source/`, leaves `plugins/` alone, then re-runs `npm install` against every recorded
  spec (so a registry range or a moving git branch picks up new versions; a pinned `#tag` stays put).
- A plugin that fails to install (bad spec, no network, no access) never fails the core install or update:
  the installer prints a warning, records the failure, `doctor` reports it, and `update` retries it.
- `doctor` also runs `plugin-host/cli.js status` with the same environment and lists each plugin as active
  or failed (for example a plugin whose `apiVersion` is newer than this core supports).
- A non-active plugin's `doctor` line carries the next step: restart the CTM service and reload open app
  pages so the host picks up the files just installed; if it still reports an unsupported feature or API
  version, that plugin needs a newer host (or a build for this one).

### Removing a plugin that owns a service

A plugin that owns a service or any durable runtime state declares it in its own `package.json` and exports
a removal hook, and `create-memda plugin remove <name>` runs that hook **before** it touches anything:

```json
{ "name": "@acme/memda-plugin", "main": "index.js",
  "memda": { "apiVersion": 1, "cleanup": true } }
```

```js
// the plugin's own module (`main`)
module.exports = {
  async prepareRemoval({ dataDir, execPath }) {
    // stop your own service, quiesce your own state, using the paths you are given
    return { ok: true };            // exit 0 / {ok:true} means "safe to remove my files"
    // return { ok: false, error: 'tunnel still open' };  // or throw / exit non-zero
  }
};
```

- The hook runs in a short, separate Node process (`<execPath> -e <driver> <entry> <payload>`) with
  `cwd = <dir>/plugins`; the installer never loads plugin code in-process, and the payload carries only
  `dataDir` and `execPath` (no secrets in argv).
- The install records the declaration as `cleanupRequired: true` in `memda-plugins.json`, and `update`
  keeps it: only a completed removal clears it, never a version bump.
- If the hook fails (non-zero exit, a throw, or `{ok:false}`) the removal is refused with
  `plugin_cleanup_needed`, and the manifest entry, `plugins/config.json`, `node_modules/<name>` and the
  npm project files are all left exactly as they were. The same refusal applies when the record says
  cleanup is required but the package's files are missing — with nothing to run, the installer cannot
  claim the service is stopped.
- A manifest entry whose `name` is not a valid package name (`pkg`, or `@scope/pkg`) is refused up front
  with `plugin_record_invalid`: it is never path-joined, never handed to npm, and never given to a hook.
- Plugins that declare nothing are removed exactly as before.
- Plugins can run arbitrary code with your privileges: only install specs you trust.

## Development

```bash
cd packages/installer
npm test                          # unit tests (fakes; no network, no npm ci)
bash tests-smoke/smoke.sh         # slow end-to-end: install from this checkout, start, health, stop, uninstall
```

License: MIT.
