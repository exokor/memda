#!/usr/bin/env node
'use strict';

// create-memda: thin installer. Gets the source, runs one `npm ci` at the repo root, and wraps the
// repo's own start/stop scripts. Everything else lives in the repo. macOS only, Node >= 24.22.0.

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const childProcess = require('node:child_process');
const { UsageError, parseArgs, FLAGS, COMMANDS } = require('../lib/args');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { InstallError, DEFAULT_PORT, MIN_NODE, resolveLayout, readMarker, adoptMarkerDataDir } = require('../lib/layout');
const { resolveRepoUrl } = require('../lib/source');
const { resolveIdentity } = require('../lib/release-identity');
const { runDoctor, formatDoctor, doctorFailed } = require('../lib/doctor');
const { install, update, uninstall, requireInstall, readSourceMinNode } = require('../lib/lifecycle');
const { getStatus, startService, stopService } = require('../lib/service');
const { installedJobFor, jobLoaded, startInstalledJob, stopInstalledJob } = require('../lib/install-service');
const { runPluginCommand } = require('../lib/plugins');

// This process's own user id, read ONCE: launchd's `gui/<uid>` domain and the service uninstall both
// need it, and neither may fall back to the literal 0 (which addresses ROOT's domain and silently
// starts nothing for a non-root operator). null on a platform without a numeric user id (Windows).
const USER_UID = typeof process.getuid === 'function' ? process.getuid() : null;

// The verify budget's env override name, spelled the way brand.js spells env names (the same helper
// checkout-helpers.js resolveVerifyTimeoutMs reads), so the help text never hard-codes the brand: it is
// MEMDA_SWITCH_VERIFY_TIMEOUT_MS in tools and MEMDA_SWITCH_VERIFY_TIMEOUT_MS in the export.
const VERIFY_TIMEOUT_ENV = renameSpelling('MEMDA_SWITCH_VERIFY_TIMEOUT_MS', LEGACY.spellings, CURRENT.spellings);

const HELP = `create-memda - install and run CTM + Memda (macOS, Node >= ${MIN_NODE})

Usage: create-memda [command] [dir] [options]

Commands:
  install [dir]   fetch the release into <dir> (default ~/${CURRENT.homeDirName}) and run npm ci   (default command)
  update          fetch the release this installer names into a staged copy, npm ci, then swap it in;
                  also re-installs the plugins
  start           start CTM (which starts Memda) in the background
  stop            stop them
  status          show whether they are running and healthy
  doctor          check Node, Xcode Command Line Tools, ports and disk space
  migrate         copy an older install's data into a new home: migrate --from <old home dir> --home <new HOME>
                  [--path-alias <old>=<new>]... [--legacy-source <dir>] [--host-map <oldHost>=<newHost>]...
                  [--brain-source <path>] [--set-aside-existing-target] [--port N] [--staging-dir <dir>]
                  [--kv-collision keep-current|keep-legacy] [--dry-run] [--json]
                  [--sandbox] [--apply | --status | --rollback | --finalize]
                  (no verb is a data copy: it never stops or starts a service)
                  --backup --from <dir> --to <dir>      consistent backup of a legacy home + sha256 manifest
                  --restore --from <backup> --to <dir>  verify the manifest, then restore into an empty dir
                  --rehearse --from <dir> [--scratch <dir>] [--keep]
                                                        copy, sandbox --apply, verify; writes only in scratch
                                                        and leaves <scratch>/receipt.json (schema 1)
                  --sync --from <dir> --stage <dir> [--check-equal] [--final] [--min-free-gb <n>]
                  [--render-whole <db>[,<db>...]]
                                                        incremental sync: keep <stage>/target current
                                                        from a live legacy home; writes ONLY under --stage
                                                        (base snapshots, target, state.json, runs/, lock)
                  --until-idle                          with --sync: run passes back to back until two in a
                                                        row report nothing to sync (exit 0); 1 on the first
                                                        failed pass; --max-passes caps the passes
                  --interval-s <n>                      with --sync --until-idle: seconds between passes
                                                        (default 300; 0 runs them back to back)
                  --max-passes <n>                      with --sync --until-idle: the pass ceiling
                                                        (default 48); exit 0 with \`stopped: max passes\`
                  --check-equal                         with --sync: also build a full run from the same
                                                        snapshots and compare (equal? in the receipt)
                  --final                               with --sync: the quiesced pass -- read the stopped
                                                        source directly; refuse if it changes mid-run
                  --min-free-gb <n>                     with --sync: stop at the next phase boundary when
                                                        free space on the stage's filesystem is below <n> GiB
                                                        (default 150); never starts the --check-equal DB run
                                                        when starting it would cross the floor
                  --apply --from-staged <stage>         the switch: rename the staged target into HOME,
                                                        after verify and before the integrations step
                  --check-receipt <file>                read-only: is that receipt still valid for THIS
                                                        code (its migrator hash still current)?
                  readopt --data <dir> [--key-from <dir|file>] [--kv-collision keep-current|keep-legacy] [--dry-run] [--json]
                                                        re-adopt an ALREADY-migrated data directory IN
                                                        PLACE: rewrite the brand enum cells and the
                                                        brand-token DDL an older migrator left behind.
                                                        Data-dir only (run it with the instance
                                                        stopped); each database is renamed to
                                                        <db>.pre-readopt-<stamp> as its rollback copy,
                                                        and nothing is touched where a database needs no
                                                        change
  switch          cut a machine over to a new checkout: switch --checkout <dir> --legacy-source <dir>
                  [--home <dir>] [--port N] [--receipt <file> | --stage <dir>]
                  [--brain-source <path>] [--leave-unadopted-identity]
                  [--host-map <oldHost>=<newHost> ...]
                  [--dry-run | --apply | --rollback | --status]
                  [--real-home] [--backup-env] [--json]
                  [--rollback --dry-run] [--rollback --delete-rolled-back <path>]
                  [--integrator-machine <id>] [--integrator-repo <dir>]
                  Runs the journaled steps preflight -> quiesce -> migrate -> env -> gitconfig -> service
                  -> aux -> start -> verify and records them under <home>/${CURRENT.homeDirName}-cutover/switch-journal.json.
                  --apply/--rollback change this machine, so they run only when <home> holds a
                  .cutover-sandbox marker (a rehearsal) or --real-home is passed; inside a sandbox a
                  service command needs CUTOVER_FAKE_SERVICE_BIN=<dir> of fakes. A rollback NEVER
                  deletes the new data home: it renames it into <home>/${CURRENT.homeDirName}-cutover/rolled-back/<UTC stamp>/
                  and reports what it kept (--rollback --dry-run prints that plan and writes nothing).
                  --delete-rolled-back <path> deletes exactly one such folder, by the exact path the
                  journals recorded -- nothing else in this command ever deletes anything.
                  --apply additionally needs evidence: either --receipt <file>, the fresh GREEN rehearsal
                  receipt for THIS code (\`migrate --rehearse\` writes it), or --stage <dir>, a SEALED
                  incremental sync stage (\`migrate --sync --stage\`); without one the switch refuses
                  before any effect. A stale/not-green receipt, or an unsealed stage (\`stage_not_sealed\`),
                  is refused by name. --dry-run runs EVERY predictable refusal check, lists them all in
                  \`refusals\` (and exits 1 if any fired), and reports the run-time facts it can already
                  observe (legacy workers, a non-legacy port holder) under \`predicted\`; it writes
                  nothing. --rollback never needs a receipt or a stage
                  A MIRROR clone whose integrator re-minted its instance id refuses in preflight unless
                  --integrator-machine <id> names the successor pool member; --integrator-repo <dir>
                  names its checkout, proven by the pool probe in the verify step (a mismatch unsets the
                  two integrator keys this run wrote and reports landing_integrator_unverified)
  repoint-agents  re-point the agent CLIs after the switch: repoint-agents --checkout <dir>
                  --legacy-checkout <dir> [--home <dir>] [--dry-run | --apply | --rollback]
                  [--real-home] [--no-legacy-mcp-removal] [--json]
                  Copies the retired checkout's ~/.claude/projects/<dir>/ (and each of its
                  .claude/worktrees/*) to the new checkout's dir name; rewrites the mcp__<old>__*
                  permission entries in ~/.claude/settings*.json; removes the old MCP server entry
                  from ~/.claude.json and ~/.codex/config.toml; and removes the old routing block
                  from ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md. Reports counts and paths only.
                  Journals under <home>/${CURRENT.homeDirName}-cutover/agents-journal.json, with the
                  undo recorded before each effect; --rollback replays them in reverse. --apply and
                  --rollback change this machine, so they run only with a .cutover-sandbox marker in
                  <home> or with --real-home
  service         install the background service for one checkout: service --checkout <dir>
                  [--home <dir>] [--port N] [--install | --uninstall | --dry-run] [--json]
                  [--memda-app [<bundle path>] | --build-memda-app]
                  [--wait-idle [<minutes>] | --no-wait | --restart-anyway]
                  Renders the launchd plist/launcher (darwin) or the systemd user unit (linux) with
                  modes 0600/0700 and NO value out of the checkout .env -- the process loads that file
                  itself. With no verb it installs (and loads); --uninstall removes exactly what
                  install wrote. It changes this machine, so it runs only for the real HOME or inside
                  a .cutover-sandbox rehearsal (which needs CUTOVER_FAKE_SERVICE_BIN=<dir> of fakes)
  plugin          plugin add <spec>... | plugin remove <name|spec|id> | plugin update | plugin list
                  plugin enable|disable <name> | plugin settings <id> [key=value ...] | plugin catalog
                  (run by the installed core's plugin engine; \`plugin add\` prints the trust warning
                  and installs nothing until it has)
  uninstall       remove what install created (data is kept unless --purge-data)

Exit codes:
  0 ok   1 refused (the item is named in the output)   2 usage or safety problem (nothing written)
  3 internal error in the migrator: a bug, nothing to act on but report it (CREATE_MEMDA_DEBUG=1
    prints the stack; --json keeps stdout to one line either way)
  75 service not switched: a session is still working (see --wait-idle/--no-wait/--restart-anyway)

Options:
  --path-alias <old>=<new>
                       migrate: rewrite an absolute directory prefix found in migrated path cells and
                       path leaves before the brand home map (repeatable). For a rehearsal run on a
                       COPY of a home whose cells still name the ORIGINAL home, e.g.
                       --path-alias /users/old/.memda=/tmp/copy/.memda
  --legacy-source <dir>
                       migrate: the legacy install's own checkout, read (as text) for the DEFAULT value
                       of a setting this build changed -- today the telemetry flag (whose declared
                       default is off; the effective value may differ), and the built-in telemetry
                       and feedback ENDPOINTS. Without it the migrator looks at <old home>/source, the
                       path the legacy config.json records and the legacy launch job's working
                       directory; if none is readable it assumes the manifest default and says so
  --host-map <oldHost>=<newHost>
                       migrate / switch: redirect a pinned ENDPOINT read out of the legacy checkout, e.g.
                       --host-map ingest.example.invalid=telemetry.example.invalid (repeatable, exact host
                       match). The migrator has no endpoint of its own: a URL whose host no pair names
                       is not written, and a real --apply refuses at the plan stage naming the host.
                       switch forwards every pair to the migrator verb it runs
  --leave-unadopted-identity
                       migrate / switch: accept the identity report's \`unadopted\` list -- the client-config
                       keys and unreadable units that name the legacy home and have no planned action.
                       Without it a real --apply refuses while any such entry exists; with it the run
                       goes on, each entry is left exactly where it is (the migrator never edits it), and
                       both the result and the receipt list it as left in place by the flag
  --brain-source <path>
                       migrate / switch: pick which of the legacy install's two brain candidates to
                       migrate when both are non-empty (the migrator refuses rather than guess). The
                       other is carried as a file, never converted; a 0-byte candidate is not a brain.
                       switch: a staged switch (--stage <dir>) also takes it, but a value that
                       disagrees with the brain the stage recorded is refused -- the switch never
                       migrates a different brain than its stage did
  --set-aside-existing-target
                       migrate: when the target already exists and is not empty (and holds no migrate
                       journal), rename it aside to <target>.pre-migrate-<UTC stamp> -- one rename(2),
                       never a delete and never a merge -- and migrate into a fresh target. A sha256
                       manifest of what moved is written to <target>/migrate/set-aside-manifest.json,
                       and --rollback renames it back after proving it byte-identical. Without the flag
                       the run refuses and names the flag
  --staging-dir <dir>
                       migrate: the directory this run stages its PRIVATE copies of the source databases
                       in -- one 0700 subdirectory per run, 0600 files, removed with the run. The
                       operator points it at the filesystem the target lives on; a dry run stages there
                       too. The run never creates, chmods or removes <dir> itself, and a <dir> that is
                       missing, is a file, or is inside --from is exit 2 before anything is written
  --kv-collision keep-current|keep-legacy
                       migrate / readopt: which kv_store row to keep when a key is present under BOTH
                       spellings with DIFFERENT values (the target was set up by this build before).
                       keep-current drops the legacy row, keep-legacy drops the current-spelled row and
                       renames the legacy one onto the freed key. Byte-equal values resolve on their own
                       (keep the current-spelled row), and two different legacy spellings of one key
                       always refuse; without the flag a differing pair refuses and names both values.
                       Key names and counts are reported, never a value
  --apply             migrate: run the journaled, locked, resumable apply, including the two steps that
                      change this machine (stop the legacy job, start this install, take the client
                      integration backups). Steps are recorded under
                      <home>/${CURRENT.homeDirName}/migrate/journal.json; a killed run resumes where it stopped.
                      Outside --sandbox, --home must be your HOME
  --status            migrate: print the target's journal (--json returns it); nothing is written, always allowed
  --rollback          migrate: undo a finished apply -- set the migrated copy ASIDE (never delete it),
                      restore the integrations backups and re-bootstrap the legacy service job (same
                      --home rule); the folder it was set aside in is reported and deleting it is a
                      separate, explicit act (\`switch --rollback --delete-rolled-back <path>\`)
  --finalize          migrate: a finished apply removes its legacy integration entries; never deletes data
                      (same --home rule)
  --sync              migrate: the incremental sync verb -- keep a staged target (<stage>/target) current
                      from a live legacy home, writing ONLY under --stage (base snapshots, target,
                      state.json, runs/<id>/receipt.json, sync.lock). The staged target's path cells name
                      HOME's .memda, never the stage. Needs --stage; refuses a stage that holds HOME or the
                      source home. --check-equal adds a full run from the same snapshots and compares;
                      --final is the quiesced pass that reads the stopped source directly (no snapshot).
                      --until-idle repeats passes until two in a row report nothing to sync (--interval-s
                      between them, default 300; --max-passes, default 48)
  --until-idle        migrate: with --sync, repeat passes until two in a row report nothing to sync and
                      exit 0 -- a converged pass writes nothing to the target and promotes no new base.
                      Exit 1 on the first failed pass; --max-passes exits 0 with \`stopped: max passes\`
  --interval-s <n>    migrate: with --sync --until-idle, seconds to wait between passes (default 300; 0
                      runs them back to back). The lock is released while it waits
  --max-passes <n>    migrate: with --sync --until-idle, the pass ceiling (default 48)
  --stage <dir>       migrate: where --sync writes (and the dir --from-staged names), e.g. a directory on
                      HOME's own filesystem; required with --sync. switch: the sealed stage to apply from
  --min-free-gb <n>   migrate: with --sync, the free-space floor in GiB (default 150). When free space on
                      the stage's filesystem drops below it the run stops at its next phase boundary, and
                      it never starts the --check-equal DB-only run when starting it would cross the floor
  --render-whole <db>[,<db>...]
                      migrate: with --sync, the databases (file names such as task-manager.db) to render
                      WHOLE from the new source when a page pass proves they changed, instead of the
                      incremental pass (a trigger closure can make one database's incremental pass far
                      slower than its whole render). Repeatable and/or comma-separated. A database with no
                      changed page still reports nothing to sync, so a no-change pass stays a no-op
  --from-staged <dir> migrate: with --apply, the real switch -- the staged target at <dir>/target/<home>
                      is renamed into HOME after verify-dbs/verify-files and before the integrations step.
                      Refuses (nothing renamed) on an existing target, a baseId mismatch, a live sync.lock,
                      a different filesystem, or an un-replayed targetAhead
  --sandbox           migrate: do not touch the real system -- the running-source pid check is skipped and
                      system commands are recorded, not run (system commands are injected separately).
                      The rehearsal path: required with --apply/--rollback/--finalize when --home is not HOME
  --checkout <dir>     switch/service/repoint-agents: the checkout the service (or the agents) run from
  --legacy-checkout <dir>
                       repoint-agents: the checkout being RETIRED -- its ~/.claude/projects/<dir>/ and
                       each of its .claude/worktrees/* are the transcript/memory dirs that get copied
  --no-legacy-mcp-removal
                       repoint-agents: leave the old MCP server entry in place (~/.claude.json and
                       ~/.codex/config.toml); by default it is removed once the new entry exists
  --real-home          switch/repoint-agents: --apply/--rollback may change the real HOME; without it
                       (and without a .cutover-sandbox marker) the command refuses before any write
  --delete-rolled-back <path>
                       switch --rollback only: delete exactly the set-aside folder a rollback recorded
                       (its full path, as \`switch --rollback --json\` reports it under
                       rollback.keptNew.to); no prefix match and no glob, and a path no journal
                       recorded is refused. Without this flag a rollback deletes nothing at all: it
                       renames the new data home into <home>/${CURRENT.homeDirName}-cutover/rolled-back/<UTC stamp>/
                       instead
  --backup-env         switch: back up an existing, differing target .env before replacing it
  --memda-app [<bundle path>]
                       service: run the launchd job through the signed Memda.app launcher instead of
                       ctm-service.sh, so macOS attributes every permission to the stable identity
                       com.memda.app. The optional value is the app bundle to use (default
                       <home>/Applications/Memda.app); the bundle must already be built. To go back to
                       the script launcher, run the same \`service\` command without --memda-app.
  --build-memda-app    service: imply --memda-app and build/refresh the app bundle first (a real run
                       builds it; --dry-run records "would build" and changes nothing)
  --node-bin <path>    switch: the ABSOLUTE node the service unit/plist names (verified executable at
                       preflight). Without it the switch resolves the checkout's pinned-node helper, the
                       managed node, \`which node\` or its own runtime -- never a bare \`node\`, which
                       launchd's PATH cannot find
  --verify-timeout-ms <ms>
                       switch: how long verify (and the rollback's legacy-answer wait) polls for health
                       before refusing, a non-negative whole number of milliseconds (default 1200000,
                       twenty minutes -- a first boot may rebuild its conversation store before it
                       answers). Without the flag the env override ${VERIFY_TIMEOUT_ENV} is
                       honoured, then the default. Progress is printed at most every 30 seconds
  --wait-idle [<minutes>]
                       service: before stopping the service, ask the RUNNING CTM's restart gate and
                       wait for it to allow the switch, up to <minutes> (default 120). A real run
                       stops nothing while a session is still working: it waits, so a service switch
                       cannot cut a live session's gate mid-run. Bare --wait-idle keeps the 2 h default
  --no-wait            service: read the restart gate once; if it is blocked, stop nothing and exit 75
                       (EX_TEMPFAIL). Mutually exclusive with --wait-idle and --restart-anyway
  --restart-anyway     service: switch the service even if the gate is blocked, after logging the
                       sessions it overrides. Mutually exclusive with --wait-idle and --no-wait
  --receipt <file>     switch --apply: the rehearsal receipt backing this cutover -- \`migrate --rehearse\`
                       writes it into its scratch dir as receipt.json. The switch refuses before any
                       effect unless the receipt is green (go, nothing changed) for THIS code; --dry-run
                       reports the verdict without refusing, and --rollback never needs one. With
                       --stage the receipt is not needed (the stage's seal is the backing) and is
                       ignored
  --dir <dir>          install directory (or MEMDA_INSTALL_DIR)
  --data-dir <dir>     data directory (default <dir>/data; never ~/.memda/data)
  --data <dir>         migrate readopt: the already-migrated data directory to re-adopt in place
  --key-from <path>    migrate readopt: where the legacy provider key is (a dir holding keys/provider.key, or the file)
  --port <n>           base port: CTM n, Memda n+1, OAuth proxy n+2, native n+3, MCP gateway n+4 (default ${DEFAULT_PORT}; saved at install). migrate --apply probes this port to prove the
                       legacy job is stopped and starts the new one on it; without it an install on another port must be stopped and verified by hand
  --repo <url>         source repository (or MEMDA_REPO_URL; a published installer carries its own)
  --ref <tag>          the release TAG to install (there is no default branch); requires --commit
  --commit <40-hex>    the commit --ref must resolve to; the install is refused if the checkout
                       (git) or the archive (sha256) is not exactly this release
  --sha256 <64-hex>    the release tarball's sha256; needed only when git is unavailable
  --allow-scripts <name>@<version>
                       install/update: allow that plugin's npm install scripts to run (repeatable).
                       Without an entry a plugin that declares install scripts is not installed
  --plugin <spec>      install: also install a plugin (repeatable). <spec> is anything \`npm install\` takes:
                       a git URL with #tag, a registry name, or a local path. Goes to <dir>/plugins,
                       survives \`update\`; a failing plugin warns but never fails the install
  --source <path>      install from a local checkout instead of downloading (development)
  --wait <seconds>     how long start waits for health (default 120); --no-wait skips
  --purge-data         with uninstall: also delete the data directory
  -y, --yes            do not ask for confirmation
  --allow-primary-data allow a data dir under ~/.memda (shares an existing install's data)
  -h, --help  -v, --version
`;

const SANDBOX_MARKER = '.cutover-sandbox';

/**
 * `create-memda service --checkout <dir> [--home <dir>] [--port N] [--install|--uninstall|--dry-run]
 * [--json]`: the product's own service install path, standalone. It renders and writes the
 * unit/plist through the SAME kit `switch` uses (lib/service-unit.js) and never reads a .env, so no
 * provider key can reach ~/Library/LaunchAgents or ~/.config/systemd/user.
 *
 * Exit codes: 0 ok, 1 refused/failed, 2 usage or safety problem (nothing written). The service is
 * changed only for the real HOME, or inside a rehearsal sandbox (the `.cutover-sandbox` marker), where
 * the exec must go through CUTOVER_FAKE_SERVICE_BIN -- the same guard, and the same makeServiceExec,
 * as lib/cutover/switch.js.
 */
/**
 * The darwin
 * reinstall. Hold the respawn sentinel, boot the old job out and settle until launchd says it is gone,
 * write the new definition with the sentinel's removal DEFERRED, start convergently, drop the
 * sentinel, then judge the result by health -- never by the bootstrap status. A failure exits 1 with
 * the three-check checklist; the hold is released on every outcome.
 */
async function runDarwinServiceReinstall({ deps, plan, flags, result, say, exec, home, checkout, port, uid, fs }) {
  const launchd = require('../lib/launchd-job-control');
  const { probe, waitFor } = require('../lib/service');
  const serviceUnit = require('../lib/service-unit');
  const record = (commands) => result.ran.push(...commands.map((command) => `${command.file} ${command.args.join(' ')}`));
  const domain = launchd.launchdDomain(uid);
  const svc = `${domain}/${plan.serviceName}`;
  const hold = launchd.holdServiceRespawn({ home, fs });
  let failure = null;
  try {
    await launchd.bootoutAndSettle({ exec, svc, now: deps.now, sleep: deps.sleep });
    record([{ file: 'launchctl', args: ['bootout', svc] }]);
    await waitForPortFree(deps, port);
    // The sentinel's removal is DEFERRED: applyPlan must not delete it between the bootout and
    // the bootstrap, or CTM's recovery helper re-arms inside the window.
    record((serviceUnit.applyPlan({ ...plan, remove: [] }, { fs, exec, log: say }).ran) || []);
    await launchd.startConverged({ exec, domain, svc, plist: plan.manifest.plist, now: deps.now, sleep: deps.sleep });
    record([{ file: 'launchctl', args: ['bootstrap', domain, plan.manifest.plist] }]);
    for (const file of plan.remove || []) {
      try { fs.rmSync(file, { force: true }); } catch { /* expected: a deferred path already gone is not a failure */ }
    }
  } catch (error) {
    failure = error;
  } finally {
    hold.release();
  }
  const waitSeconds = flags.waitSeconds === undefined ? 120 : Number(flags.waitSeconds);
  if (!failure && flags.noWait !== true) {
    // Readiness is the health verdict, the same two probes `startService` uses.
    const ready = await waitFor(deps, async () => (await probe(deps, port, '/livez')) === 200 && (await probe(deps, port + 1, '/healthz')) === 200, waitSeconds * 1000);
    if (!ready) failure = new Error(`the service for ${plan.serviceName} did not answer /livez and /healthz within ${waitSeconds}s`);
  }
  if (failure) {
    result.ok = false;
    result.exitCode = 1;
    const message = String((failure && failure.message) || failure);
    result.refusals.push(message);
    say(message);
    // Exactly three checks plus the rerun command and the log path. Never "manual repair".
    say(`The service for ${plan.serviceName} did not start. Check:`);
    say(`  1. launchctl print ${svc} shows the job loaded with a pid`);
    say(`  2. curl -fsS http://127.0.0.1:${port}/livez answers 200`);
    say(`  3. curl -fsS http://127.0.0.1:${port + 1}/healthz answers 200`);
    say(`Then rerun: create-memda service --checkout ${checkout}${flags.home ? ` --home ${home}` : ''}`);
    say(`Logs: ${serviceUnit.logDir(home)}`);
    return result;
  }
  result.ok = true;
  result.exitCode = 0;
  if (flags.noWait === true) say('Started the service; not waiting for health (--no-wait).');
  say(`Installed the service for ${checkout} (${plan.serviceName}).`);
  return result;
}

async function runServiceCommand(deps, flags) {
  const serviceUnit = require('../lib/service-unit');
  const serviceGate = require('../lib/service-gate');
  const { makeServiceExec } = require('../lib/cutover/switch');
  const fs = deps.fs || nodeFs;
  const lines = [];
  const say = (line) => { if (!flags.json) lines.push(line); };
  const result = {
    ok: false,
    exitCode: 2,
    dryRun: flags.dryRun === true,
    verb: flags.uninstall ? 'uninstall' : 'install',
    platform: deps.platform || process.platform,
    home: null,
    checkout: null,
    serviceName: null,
    manifestPath: null,
    files: [],
    ran: [],
    refusals: [],
  };
  const done = (value) => ({ result: value, lines });
  const fail = (exitCode, message) => { result.exitCode = exitCode; result.refusals.push(message); say(message); return result; };
  const asInstallError = (error) => {
    if (error instanceof InstallError) return done(fail(1, error.message));
    throw error; // RETHROW: anything else is a bug
  };
  if (!flags.checkout) return done(fail(2, 'service needs --checkout <dir>: the checkout the service runs from'));
  const home = path.resolve(String(flags.home || deps.home || os.homedir()));
  const checkout = path.resolve(String(flags.checkout));
  result.home = home;
  result.checkout = checkout;
  const real = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); /* expected: a path that does not exist yet compares lexically */ }
  };
  const userHome = real(deps.home || os.homedir());
  const sandboxMarker = fs.existsSync(path.join(home, SANDBOX_MARKER));
  const isRealHome = real(home) === userHome;
  if (!isRealHome && !sandboxMarker) {
    return done(fail(1, `refusing to change the service in ${home}: it is not this HOME (${userHome}) and has no ${SANDBOX_MARKER} marker`));
  }
  const exec = isRealHome
    ? (file, args = []) => deps.run(file, args)
    : makeServiceExec({ env: deps.env || {}, realHome: false, run: deps.run, fs });
  const uid = USER_UID === null ? 0 : USER_UID;
  // An installer-made install's source/ (its marker sits beside it): the service carries that install's
  // own env and port. Any other checkout keeps today's behaviour (its own .env, CTM_PORT or the default).
  let install = null;
  try { install = require('../lib/install-service').installForCheckout(checkout, { home, fs }); } catch (error) { return asInstallError(error); }
  const port = flags.port || (install && install.marker.port) || (deps.env && deps.env.CTM_PORT) || DEFAULT_PORT;
  if (install) result.install = { root: install.layout.root, dataDir: install.layout.dataDir, port };
  // An install still running from `create-memda start` holds the ports the job would bind: refuse rather
  // than load a second CTM that fails to start.
  if (install && !flags.uninstall && !flags.dryRun && (await getStatus(deps, install.layout, install.marker)).running) {
    return done(fail(1, `the install at ${install.layout.root} is running outside a service; stop it first (\`create-memda stop --dir ${install.layout.root}\`), then install the service`));
  }

  // BEFORE the first stop command of a real run (install OR uninstall -- both boot the
  // job out), ask the RUNNING CTM's restart gate and wait for it to allow the switch. Stopping the
  // service while a session works kills CTM, Memda and that session's gate mid-run.
  // `--no-wait` refuses and changes nothing (exit 75, EX_TEMPFAIL); `--restart-anyway` proceeds and
  // names what it overrides; the default waits up to `--wait-idle` minutes. No CTM listening on the
  // port is `no_ctm` (a first install / an already-dead service): proceed. Returns a non-ok result
  // when the switch must NOT happen, else null.
  const refusalFromGate = async () => {
    const gate = await serviceGate.waitForServiceGate({
      port,
      fetchImpl: deps.fetch,
      sleep: deps.sleep,
      now: deps.now,
      mode: flags.restartAnyway === true ? 'restart_anyway' : (flags.noWait === true ? 'no_wait' : 'wait'),
      waitMs: typeof flags.waitIdle === 'number' ? flags.waitIdle * 60000 : undefined,
      log: say,
    });
    if (gate.proceed) return null;
    return fail(75, `Service not switched: ${gate.blockers.length} session(s) still working (${gate.blockers.join(', ')}). Re-run with --wait-idle <minutes> or --restart-anyway.`);
  };

  if (flags.uninstall) {
    let plan;
    try { plan = serviceUnit.planServiceUninstall({ home, uid, fs }); } catch (error) { return asInstallError(error); }
    result.serviceName = plan.serviceName;
    result.manifestPath = plan.manifestPath;
    result.removed = plan.remove;
    result.touched = plan.touch;
    if (!result.dryRun) { const refusal = await refusalFromGate(); if (refusal) return done(refusal); }
    serviceUnit.applyUninstall(plan, { fs, exec, dryRun: result.dryRun, log: say });
    result.ok = true;
    result.exitCode = 0;
    say(`CTM service uninstalled (${plan.serviceName}).`);
    return done(result);
  }

  // `--memda-app [<bundle path>]` runs the launchd job through the signed
  // Memda.app launcher instead of ctm-service.sh; `--build-memda-app` implies it and builds the bundle
  // first. The script launcher stays the DEFAULT: without either flag nothing here changes.
  let memdaApp = null;
  if (flags.memdaApp !== undefined) {
    const bundlePath = typeof flags.memdaApp === 'string'
      ? path.resolve(String(flags.memdaApp))
      : serviceUnit.defaultMemdaAppBundlePath(home);
    result.memdaApp = { bundlePath, configPath: serviceUnit.memdaLaunchConfigPath(home), tier: null };
    if (flags.buildMemdaApp) {
      if (result.dryRun) {
        // A dry run never builds: it records what a real run would do.
        say(`would build the Memda app at ${bundlePath}`);
      } else {
        // Lazy: the app builder lives in a SEPARATE package (macos/ + lib/memda-app.js), absent from a
        // bare installer export, so a run that never asks for the app never loads it.
        const { ensureMemdaApp } = require('../lib/memda-app');
        const built = ensureMemdaApp({
          bundlePath,
          version: require('../package.json').version,
          // The app builder runs cc/swiftc/codesign through the injected exec, so no test spawns one.
          execFile: deps.execFile || ((file, args, opts) => deps.run(file, args, opts)),
          fs,
          platform: result.platform,
          home,
        });
        result.memdaApp.tier = built && built.tier !== undefined ? built.tier : null;
        say(`built the Memda app at ${bundlePath} (tier ${result.memdaApp.tier}).`);
      }
    }
    memdaApp = { bundlePath };
  }

  let plan;
  try {
    // A dry run resolves nothing: it plans against the runtime this process already runs on (switch.js
    // does the same) and writes nothing, runs nothing.
    // An install runs on the Node its dependencies were built with: the one the marker records, else the
    // one running create-memda (the install and update commands build node_modules with it).
    const installNode = install && typeof install.marker.nodePath === 'string' && fs.existsSync(install.marker.nodePath)
      ? install.marker.nodePath : (deps.execPath || process.execPath);
    const nodeBin = result.dryRun
      ? (deps.execPath || 'node')
      : (install ? installNode : serviceUnit.resolveNodeBin({ checkout, home, run: deps.run, fs, platform: result.platform }));
    plan = serviceUnit.planServiceInstall({
      platform: result.platform, home, checkout, nodeBin, port, uid, fs, memdaApp,
      install: install ? { root: install.layout.root, env: require('../lib/install-service').installServiceEnv(install.layout, port) } : null,
      // Only `--build-memda-app` may proceed with a missing app (it builds it, or -- under
      // `--dry-run` -- plans that build). A plain `--memda-app --dry-run` still refuses by name.
      willBuild: flags.buildMemdaApp === true,
    });
  } catch (error) { return asInstallError(error); }
  result.serviceName = plan.serviceName;
  result.manifestPath = plan.manifestPath;
  result.files = plan.files.map((file) => file.path);
  if (result.dryRun) {
    serviceUnit.applyPlan(plan, { fs, exec, dryRun: true, log: say });
    result.ok = true;
    result.exitCode = 0;
    return done(result);
  }
  // Ask the restart gate BEFORE the first stop command. A refusal (--no-wait, or the
  // wait deadline) returns here having run NOTHING; `no_ctm`/allowed/override falls through.
  { const refusal = await refusalFromGate(); if (refusal) return done(refusal); }
  if (result.platform === 'darwin') {
    // The darwin reinstall. The linux and win32 paths below are unchanged.
    return done(await runDarwinServiceReinstall({ deps, plan, flags, result, say, exec, home, checkout, port, uid, fs }));
  }
  // Stop a previously loaded copy of the job before its definition is replaced (install-service.sh
  // booted the old one out first, waited for the port, then bootstrapped the new one), then load the
  // new one. A stop that finds nothing is not an error: the exec reports a status, it does not throw.
  const record = (commands) => result.ran.push(...commands.map((command) => `${command.file} ${command.args.join(' ')}`));
  record(serviceUnit.runCommands(exec, plan.stopCommands, { log: say }));
  await waitForPortFree(deps, port);
  record((serviceUnit.applyPlan(plan, { fs, exec, log: say }).ran) || []);
  record(serviceUnit.runCommands(exec, plan.startCommands, { log: say }));
  result.ok = true;
  result.exitCode = 0;
  say(`Installed the service for ${checkout} (${plan.serviceName}).`);
  return done(result);
}

/**
 * `create-memda migrate readopt --data <dir> [--dry-run] [--json]`: re-adopt an ALREADY-migrated data
 * directory in place (the brand enum cells and the brand-token DDL an older migrator left behind).
 *
 * Data-dir only -- it takes neither --from nor --home, and it never stops, starts or quiesces a
 * service, so it is dispatched before the migrator's own verbs (and before resolveLayout). Exit codes:
 * 0 ok/unchanged, 1 refused, 2 usage (nothing written), 3 an internal error in the re-adoption.
 */
async function runReadoptCommand(deps, flags) {
  const { readoptDataDir } = require('../lib/migrate/readopt');
  const lines = [];
  const result = await readoptDataDir({
    dataDir: flags.data,
    dryRun: flags.dryRun === true,
    keyFrom: flags.keyFrom,
    // The kv-key collision rule (kv-collision.js): a key under both spellings with differing values
    // needs `keep-current`/`keep-legacy`; equal values resolve on their own.
    kvCollision: flags.kvCollision,
    log: flags.json ? () => {} : (line) => lines.push(line), // --json keeps stdout to one line
  });
  if (flags.json) deps.log(JSON.stringify(result));
  else if (result.exitCode === 2) process.stderr.write(`${lines.join('\n')}\n`); // usage goes to stderr
  else deps.log(lines.join('\n'));
  return result.exitCode;
}

// ---- the cut-over verbs' own flag spellings -----------------------------------------------------
//
// `switch --rollback --delete-rolled-back <path>`, `switch/repoint-agents --rollback --dry-run` and
// `switch --receipt <file>` are the cut-over CLI's own additions (lib/args.js is shared by every command
// and this change does not touch it), so all three are lifted out of argv HERE, before parseArgs sees
// them. Everything else is rendered and validated by parseArgs exactly as before, and each rule lives
// where the effect does: `--delete-rolled-back` is refused without `--rollback` (and outside `switch`)
// here and in lib/cutover/switch.js; `--rollback --dry-run` writes nothing (switch.js runRollback); and
// `--receipt` is the fresh green rehearsal receipt `--apply` requires (switch.js
// switchReceiptVerdict).
//
// The scan mirrors args.js's own table: a value flag takes the next token with it, so a value that
// looks like a flag is never mistaken for one.
function liftCutoverFlags(argv) {
  const rest = [];
  let command = null;
  let bare = false;
  let deleteRolledBack;
  let receipt;
  let integratorMachine;
  let integratorRepo;
  // The service command's restart-gate flags, lifted here for the same reason -- they are
  // this command's own additions to a shared parser. `--no-wait` already exists in args.js (start's
  // flag) and needs no lift; the three are reconciled (mutual exclusion) in validateServiceGateFlags.
  let waitIdle;
  let restartAnyway;
  const verbs = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const spec = FLAGS[name];
      if (name === '--delete-rolled-back') {
        const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
        if (eq <= 0) i += 1;
        if (value === undefined || value === '' || (eq <= 0 && String(value).startsWith('--'))) {
          throw new UsageError('--delete-rolled-back needs a value: the exact rolled-back folder a rollback recorded');
        }
        deleteRolledBack = String(value);
        continue;
      }
      if (name === '--receipt') {
        const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
        if (eq <= 0) i += 1;
        if (value === undefined || value === '' || (eq <= 0 && String(value).startsWith('--'))) {
          throw new UsageError('--receipt needs a value: the path of the rehearsal receipt that backs this switch');
        }
        receipt = String(value);
        continue;
      }
      if (name === '--integrator-machine' || name === '--integrator-repo') {
        const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
        if (eq <= 0) i += 1;
        if (value === undefined || value === '' || (eq <= 0 && String(value).startsWith('--'))) {
          throw new UsageError(`${name} needs a value: ${name === '--integrator-machine' ? 'the successor pool member id' : "the integrator's checkout path"}`);
        }
        if (name === '--integrator-machine') integratorMachine = String(value);
        else integratorRepo = String(value);
        continue;
      }
      if (name === '--wait-idle') {
        // An OPTIONAL value (minutes), like args.js's `--memda-app`: bare means "the default 2 h",
        // `--wait-idle <n>` / `--wait-idle=<n>` carries the minutes. A following flag is never eaten.
        if (eq > 0) waitIdle = arg.slice(eq + 1) === '' ? true : arg.slice(eq + 1);
        else if (argv[i + 1] !== undefined && argv[i + 1] !== '' && !String(argv[i + 1]).startsWith('-')) { waitIdle = String(argv[i + 1]); i += 1; }
        else waitIdle = true;
        continue;
      }
      if (name === '--restart-anyway') {
        if (eq > 0) throw new UsageError('--restart-anyway does not take a value');
        restartAnyway = true;
        continue;
      }
      if (spec && spec.value && eq <= 0) {
        rest.push(arg);
        if (argv[i + 1] !== undefined) { rest.push(argv[i + 1]); i += 1; }
        continue;
      }
      if (name === '--rollback' || name === '--apply' || name === '--status') verbs.add(name.slice(2));
      rest.push(arg);
      continue;
    }
    // args.js: the FIRST bare token is the command (a later one is a positional argument).
    if (!bare) { bare = true; command = COMMANDS.includes(arg) ? arg : 'install'; }
    rest.push(arg);
  }
  const cutover = command === 'switch' || command === 'repoint-agents';
  let dryRun = false;
  if (cutover && verbs.has('rollback')) {
    const index = rest.indexOf('--dry-run');
    if (index >= 0) { rest.splice(index, 1); dryRun = true; }
  }
  if (command !== 'switch' && deleteRolledBack !== undefined) {
    throw new UsageError('--delete-rolled-back is only for `create-memda switch --rollback --delete-rolled-back <path>`');
  }
  if (command !== 'switch' && receipt !== undefined) {
    throw new UsageError('--receipt is only for `create-memda switch`');
  }
  if (command !== 'switch' && integratorMachine !== undefined) {
    throw new UsageError('--integrator-machine is only for `create-memda switch`');
  }
  if (command !== 'switch' && integratorRepo !== undefined) {
    throw new UsageError('--integrator-repo is only for `create-memda switch`');
  }
  if (command !== 'service' && waitIdle !== undefined) {
    throw new UsageError('--wait-idle is only for `create-memda service`');
  }
  if (command !== 'service' && restartAnyway) {
    throw new UsageError('--restart-anyway is only for `create-memda service`');
  }
  return { argv: rest, command, deleteRolledBack, dryRun, receipt, integratorMachine, integratorRepo, waitIdle, restartAnyway };
}

// parseArgs plus the cut-over spellings lifted above, merged into its flags: `--rollback --dry-run`
// plans the undo and writes nothing (args.js refuses the pair on its own, a dry run stops),
// `--delete-rolled-back <path>` reaches switch.js, which refuses it without `--rollback`, and
// `--receipt <file>` reaches switch.js, whose gate requires a fresh green one for `--apply`.
// `--wait-idle [<minutes>]` and `--restart-anyway` are the `service` command's own, lifted
// for the same reason (`--no-wait`, already in args.js, completes the trio).
function parseCliArgs(argv) {
  const cutover = liftCutoverFlags(argv);
  const parsed = parseArgs(cutover.argv);
  if (cutover.dryRun) parsed.flags.dryRun = true;
  if (cutover.deleteRolledBack !== undefined) parsed.flags.deleteRolledBack = cutover.deleteRolledBack;
  if (cutover.receipt !== undefined) parsed.flags.receipt = cutover.receipt;
  if (cutover.integratorMachine !== undefined) parsed.flags.integratorMachine = cutover.integratorMachine;
  if (cutover.integratorRepo !== undefined) parsed.flags.integratorRepo = cutover.integratorRepo;
  if (cutover.waitIdle !== undefined) parsed.flags.waitIdle = cutover.waitIdle;
  if (cutover.restartAnyway) parsed.flags.restartAnyway = true;
  validateServiceGateFlags(parsed);
  return parsed;
}

// The `service` command's restart-gate flags are mutually exclusive -- an operator either
// waits (the default, `--wait-idle [<minutes>]`), refuses without waiting (`--no-wait`) or goes anyway
// (`--restart-anyway`). Combining two is a usage problem (exit 2, nothing changed). Kept beside
// parseCliArgs rather than inline (function-size.md).
function validateServiceGateFlags(parsed) {
  const flags = parsed.flags;
  const chosen = [];
  if (flags.waitIdle !== undefined) chosen.push('--wait-idle');
  if (flags.noWait === true) chosen.push('--no-wait');
  if (flags.restartAnyway === true) chosen.push('--restart-anyway');
  if (chosen.length > 1) {
    throw new UsageError(`service takes at most one of --wait-idle/--no-wait/--restart-anyway, got: ${chosen.join(' ')}`);
  }
  // `--wait-idle <minutes>`: a positive number of minutes; the bare flag keeps the 2 h default.
  if (flags.waitIdle !== undefined && flags.waitIdle !== true) {
    const minutes = Number(flags.waitIdle);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`--wait-idle must be a positive number of minutes, got: ${flags.waitIdle}`);
    flags.waitIdle = minutes;
  }
}

// The old wrapper's `sleep 1` existed to let a booted-out job release the port before the new one
// binds it. Wait for that instead of sleeping blind (switch.js does the same, in its start step), and
// only when the caller injected the two deps: a run that cannot probe the port proceeds immediately.
async function waitForPortFree(deps, port, timeoutMs = 5000) {
  if (typeof deps.isPortFree !== 'function' || typeof deps.sleep !== 'function') return;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await deps.isPortFree(port)) return;
    if (Date.now() >= deadline) return; // the start still runs; launchd/systemd retries from ThrottleInterval
    await deps.sleep(250);
  }
}

function realDeps(env = process.env) {
  const out = (s) => process.stdout.write(`${s}\n`);
  const run = (cmd, args, opts = {}) => {
    const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, ...opts });
    return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  return {
    fs: nodeFs, env, platform: process.platform, nodeVersion: process.version, execPath: process.execPath,
    log: out,
    warn: (s) => process.stderr.write(`${s}\n`),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    run,
    runLive: (cmd, args, opts = {}) => {
      const r = childProcess.spawnSync(cmd, args, { stdio: 'inherit', env, ...opts });
      return { status: r.error ? 127 : r.status };
    },
    isPortFree: (port) => new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    }),
    httpGet: (url) => new Promise((resolve) => {
      const req = http.get(url, { timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve(0));
      req.on('timeout', () => { req.destroy(); resolve(0); });
    }),
    isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } },
    killGroup: (pid, sig) => { try { process.kill(-pid, sig); } catch { /* expected: group already gone */ } },
    spawnDetached: (cmd, args, { cwd, env: childEnv, logFile }) => {
      const fd = nodeFs.openSync(logFile, 'a');
      const child = childProcess.spawn(cmd, args, { cwd, env: childEnv, detached: true, stdio: ['ignore', fd, fd] });
      child.unref();
      nodeFs.closeSync(fd);
      return child.pid;
    },
    // Raw SINGLE-HOP https GET: the redirect loop (and its per-hop host allow-list) lives in
    // lib/source.js, so nothing here can be talked into following a redirect on its own.
    // The optional second argument is the caller's options bag — the
    // `{ agent }` `downloadArchive` hands over while an env proxy is active, and nothing at all
    // otherwise (`{}`). It is spread over the UA header, so a caller can only ADD what it owns.
    get: (url, options = {}) => new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'user-agent': 'create-memda' }, ...options }, (res) => {
        resolve({ statusCode: res.statusCode, headers: res.headers, body: res });
      });
      req.on('error', reject);
    }),
    confirm: (question) => new Promise((resolve) => {
      if (!process.stdin.isTTY) { resolve(false); return; }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(`${question} [y/N] `, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
    }),
  };
}

// The CLI is the ONE caller that wires the real exec --
// the migrator's own default records and never spawns. `homedir` is undefined on purpose: the
// migrator resolves its own HOME, and only a run whose HOME is this machine's own may reach
// systemctl/launchctl. `--sandbox` gets NO exec at all: that is the rehearsal shape ("record
// what a real run would do, change nothing"), exactly the migrator's own default; a guarded exec
// would refuse the first service command (no CUTOVER_FAKE_SERVICE_BIN) and turn every
// `--apply --sandbox` into exit 3.
function migrateExecFor(flags, deps) {
  if (flags.sandbox === true) return undefined;
  const { realMigrateExec } = require('../lib/service-exec');
  return realMigrateExec({ homedir: undefined, sandbox: false, env: deps.env || process.env });
}

/**
 * The `migrate` verb. It runs before resolveLayout like help/version: the migrator reads only
 * --from (an older install's home) and writes only under --home, so it needs no install layout.
 *
 * Migration carries an install OLDER than the single shared config file (a pre-installer
 * home) into a new one. That history is POSIX-only -- a native Windows install has nothing to
 * migrate from -- so the verb is refused up front, with the seam's structured
 * UNAVAILABLE_ON_PLATFORM result, before any migrator code runs.
 */
async function runMigrateCommand(deps, flags) {
  // No install layout: the migrator reads only --from (an older install's home) and writes only
  // under --home, so it runs before resolveLayout, like help/version.
  //
  // Migration carries an install OLDER than the single shared config file (a pre-installer
  // home) into a new one. That history is POSIX-only -- a native Windows install has nothing to
  // migrate from -- so the verb is refused up front, with the seam's structured
  // UNAVAILABLE_ON_PLATFORM result, before any layout or migrator code runs.
  const platform = deps.platform || process.platform;
  if (platform === 'win32') {
    const outcome = { ok: false, code: 'UNAVAILABLE_ON_PLATFORM', feature: 'migrate', platform };
    if (flags.json) deps.log(JSON.stringify(outcome));
    else deps.warn(`create-memda: migrate is not offered on ${platform} (UNAVAILABLE_ON_PLATFORM): nothing to migrate from`);
    return 1;
  }
  // The migrator maps an old install's names onto this build's, so it needs the legacy brand. On a
  // public tree the brand is private data read at run time; without it there is nothing to migrate
  // FROM and the run is refused (exit 2) before any migrator code loads.
  const legacyBrand = require('../lib/legacy-names.js');
  if (legacyBrand.available !== true) {
    const reason = legacyBrand.loadError ? ` (${legacyBrand.loadError})` : '';
    deps.warn(`create-memda: no legacy brand configured (set MEMDA_LEGACY_BRAND_FILE or write ~/.memda/overlays/personal/legacy-brand.json)${reason}`);
    return 2;
  }
  // `migrate readopt --data <dir>`: re-adopt an ALREADY-migrated data directory in place (the
  // brand enum cells and the brand-token DDL an older migrator left behind). Own helper, like the
  // other standalone verbs below.
  if (flags.readopt) return runReadoptCommand(deps, flags);
  // --check-receipt: read-only. It reads one receipt, compares its `migrator` hash with
  // this code's, and writes nothing; a stale one is refused (exit 1) naming both hashes.
  if (flags.checkReceipt !== undefined) {
    const { checkReceipt, formatReceiptCheck } = require('../lib/migrate/receipt');
    const outcome = checkReceipt({ file: flags.checkReceipt });
    if (flags.json) deps.log(JSON.stringify(outcome));
    else if (outcome.ok) deps.log(formatReceiptCheck(outcome));
    else deps.warn(formatReceiptCheck(outcome));
    return outcome.ok ? 0 : 1;
  }
  const { runMigrate } = require('../lib/migrate');
  const lines = [];
  const debug = (deps.env && deps.env.CREATE_MEMDA_DEBUG) === '1';
  const result = await runMigrate({
    from: flags.from,
    home: flags.home,
    dryRun: flags.dryRun === true,
    pathAliases: flags.pathAliases,
    legacySource: flags.legacySource,
    // Which brain candidate to migrate when the legacy install has two non-empty
    // ones (the migrator refuses rather than guess).
    brainSource: flags.brainSource,
    // Rename a pre-existing target aside (never delete or merge into it) instead of
    // refusing. `--rollback` renames it back, byte for byte.
    setAsideExistingTarget: flags.setAsideExistingTarget === true,
    kvCollision: flags.kvCollision, // kv-collision.js: differing values under both key spellings
    // The directory this run stages its private copies of the source databases in (run-staging.js):
    // the operator points it at the target's own filesystem. Dry runs stage there too.
    stagingDir: flags.stagingDir,
    // The base port the quiesce down-check probes (and the one the target service
    // is started on). The migrator defaults to the build's port, but an install on another port
    // would then never read as stopped -- the down-check would probe 3456 while the legacy job
    // answers on its own port -- so the CLI's parsed `--port` is passed through.
    port: flags.port,
    hostMaps: flags.hostMaps,
    leaveUnadoptedIdentity: flags.leaveUnadoptedIdentity === true, // leave unadopted identity entries in place
    verb: flags.verb || null,
    sandbox: flags.sandbox === true,
    exec: migrateExecFor(flags, deps),
    // The incremental sync verb and the staged-target switch. `stage` is where `--sync` writes
    // (only there); `checkEqual`/`final` are its modifiers; `fromStaged` turns `--apply` into the
    // switch (the staged target is renamed into the real home).
    stage: flags.stage,
    checkEqual: flags.checkEqual === true,
    final: flags.final === true,
    fromStaged: flags.fromStaged,
    // The low-disk floor for --sync (GiB): parsed by args.js; undefined leaves run.js's own default (150).
    minFreeGb: flags.minFreeGb === undefined ? undefined : Number(flags.minFreeGb),
    diskFloorGb: flags.diskFloorGb === undefined ? undefined : Number(flags.diskFloorGb),
    // The databases `--sync` renders WHOLE from the new source when a page pass proves they changed
    // (`--render-whole`, parsed by args.js into an array of file names). run.js reads `options.renderWhole`.
    renderWhole: flags.renderWhole,
    // The `--until-idle` repeat loop for `--sync` and its two knobs (`--interval-s` seconds
    // between passes, `--max-passes` the ceiling). args.js accepts them only with `migrate --sync`;
    // converge.js owns the defaults (300 s, 48 passes) for any value left undefined here.
    untilIdle: flags.untilIdle === true,
    intervalS: flags.intervalS === undefined ? undefined : Number(flags.intervalS),
    maxPasses: flags.maxPasses === undefined ? undefined : Number(flags.maxPasses),
    // backup / restore / rehearse: the backup or restore target, the rehearsal scratch dir, and
    // whether a clean rehearsal keeps its scratch dir.
    to: flags.to,
    scratch: flags.scratch,
    keep: flags.keep === true,
    // The CLI owns the real process/log deps; the migrator's service step reuses them so a start
    // behaves exactly like `create-memda start` (tests inject their own).
    serviceDeps: deps,
    log: flags.json ? () => {} : (line) => lines.push(line), // --json keeps stdout to one line
    // Exit 3 is a bug: the stack never reaches the result (so never the --json line), and it goes
    // to stderr unless this is a --json run and CREATE_MEMDA_DEBUG=1 was not set.
    onInternalError: (error) => {
      if (debug || !flags.json) deps.warn(`create-memda: migrate: ${(error && error.stack) || error}`);
    },
  });
  if (flags.json) deps.log(JSON.stringify(result));
  else if (result.exitCode === 2) process.stderr.write(`${lines.join('\n')}\n`); // usage goes to stderr
  else deps.log(lines.join('\n'));
  return result.exitCode;
}

async function main(argv, deps = realDeps()) {
  let parsed;
  try { parsed = parseCliArgs(argv); } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`create-memda: ${e.message}\n\n${HELP}`); return 2; }
    throw e;
  }
  const { command, flags } = parsed;
  try {
    if (command === 'help') { deps.log(HELP.trimEnd()); return 0; }
    if (command === 'version') { deps.log(require('../package.json').version); return 0; }
    if (command === 'switch') {
      // The per-machine cutover driver. Like `migrate`, it reads --checkout/--legacy-source/
      // --home and writes only under --home, so it runs before resolveLayout.
      const { runSwitch } = require('../lib/cutover/switch');
      const lines = [];
      const result = await runSwitch({
        checkout: flags.checkout,
        legacySource: flags.legacySource,
        home: flags.home || os.homedir(),
        from: flags.from,
        // The legacy brain to migrate. Without it the switch defaults to the brain its
        // stage recorded (`--stage`), and refuses a value that disagrees with that record; the migrator
        // resolves an unnamed brain exactly as `migrate --brain-source` does.
        brainSource: flags.brainSource,
        // The same two choices `migrate` takes -- the URL host rewrites, and the
        // operator's acceptance of the identity report's unadopted list -- forwarded to every migrator
        // verb the switch runs (args.js parses both; the migrator owns their meaning).
        hostMaps: flags.hostMaps,
        leaveUnadoptedIdentity: flags.leaveUnadoptedIdentity,
        port: flags.port,
        dryRun: flags.dryRun === true,
        verb: flags.verb || null,
        stage: flags.stage, // apply from this SEALED stage (--from-staged), else refuse
        // The fresh green rehearsal receipt `--apply` must be given (`--dry-run` reports it only).
        receipt: flags.receipt,
        realHome: flags.realHome === true,
        backupEnv: flags.backupEnv === true, deleteRolledBack: flags.deleteRolledBack,
        integratorMachine: flags.integratorMachine, integratorRepo: flags.integratorRepo,
        log: flags.json ? () => {} : (line) => lines.push(line),
        // A test seam only (the real deps carry none): the checkout stop's process listing.
        listProcesses: deps.listProcesses,
        // The uid launchd's `gui/<uid>` domain is built from. Passed explicitly so the
        // switch never falls back to 0 on a platform that has a numeric user id (Windows: undefined).
        uid: USER_UID === null ? undefined : USER_UID,
        // The operator's own absolute node path, and the mark that preflight must verify
        // it -- a value the CLI did not get is not the CLI's to validate.
        nodeBin: flags.nodeBin,
        nodeBinExplicit: flags.nodeBin !== undefined,
        // The health budget, validated by args.js; undefined keeps switch.js's 20 min.
        verifyTimeoutMs: flags.verifyTimeoutMs,
      });
      if (flags.json) deps.log(JSON.stringify(result));
      else if (result.exitCode === 2) process.stderr.write(`${lines.join('\n')}\n`);
      else deps.log(lines.join('\n'));
      return result.exitCode;
    }
    if (command === 'repoint-agents') {
      // Re-point the agent CLIs after the machine's switch. Like `switch` it reads
      // --checkout/--legacy-checkout/--home and writes only under --home (plus the client configs that
      // live there), so it runs before resolveLayout.
      const { runRepointAgents } = require('../lib/cutover/agent-repoint');
      const lines = [];
      const result = await runRepointAgents({
        home: flags.home || os.homedir(),
        checkout: flags.checkout,
        legacyCheckout: flags.legacyCheckout,
        dryRun: flags.dryRun === true,
        verb: flags.verb || null,
        realHome: flags.realHome === true,
        legacyMcpRemoval: flags.noLegacyMcpRemoval !== true,
        env: deps.env || process.env,
        log: flags.json ? () => {} : (line) => lines.push(line),
      });
      if (flags.json) deps.log(JSON.stringify(result));
      else if (result.exitCode === 2) process.stderr.write(`${lines.join('\n')}\n`); // usage goes to stderr
      else deps.log(lines.join('\n'));
      return result.exitCode;
    }
    if (command === 'service') {
      // The checkout service kit, standalone. Like `switch` it reads --checkout/--home and
      // writes only under --home, so it runs before resolveLayout.
      const { result, lines } = await runServiceCommand(deps, flags);
      if (flags.json) deps.log(JSON.stringify(result));
      else if (result.exitCode === 2) process.stderr.write(`${lines.join('\n')}\n`); // usage goes to stderr
      else deps.log(lines.join('\n'));
      return result.exitCode;
    }
    if (command === 'migrate') return runMigrateCommand(deps, flags);
    const fs = deps.fs || nodeFs;
    let layout = resolveLayout({ flags, env: deps.env, home: deps.home || os.homedir(), cwd: deps.cwd || process.cwd() });
    if (command !== 'install') layout = adoptMarkerDataDir(layout, fs);
    switch (command) {
      case 'install': {
        // The repository name is for the doctor report; the refusal itself (missing identity or
        // missing repository) comes from acquisition, which is the only place that needs the answer.
        let repoUrl = '';
        if (!flags.source) {
          try { repoUrl = resolveRepoUrl({ flags, env: deps.env }); } catch { repoUrl = ''; }
        }
        const r = await install(deps, { layout, flags, repoUrl });
        const bad = r.plugins.filter((p) => p.status !== 'installed');
        if (r.plugins.length) deps.log(`\nPlugins: ${r.plugins.length - bad.length} installed${bad.length ? `, ${bad.length} FAILED (see warnings above; \`create-memda doctor\` shows them, \`update\` retries)` : ''}`);
        deps.log(`\nInstalled to ${r.root}\n  data: ${r.dataDir}\n  next: create-memda start${flags.dir ? ` --dir ${r.root}` : ''}  (CTM on http://localhost:${r.port})`);
        return 0;
      }
      case 'update': await update(deps, { layout, flags }); deps.log('Updated.'); return 0;
      case 'plugin': {
        // Every verb runs in the INSTALLED core's engine CLI — one engine, the one
        // the host that loads the plugin is version-matched to — and this case is only the plumbing
        // (the install marker, the layout, the exit code). `add` prints the trust line first.
        requireInstall(layout, fs);
        const { sub, args } = parsed.plugin;
        return runPluginCommand(deps, layout, { sub, args, json: flags.json === true, yes: flags.yes === true, allowScripts: flags.allowScripts || [] });
      }
      case 'start': {
        const marker = requireInstall(layout, fs);
        const job = installedJobFor(deps, layout);
        if (job) {
          // `create-memda service` installed a launchd job for this install: load it, never spawn a second CTM.
          const r = await startInstalledJob(deps, layout, marker, job, { waitSeconds: flags.waitSeconds, noWait: flags.noWait });
          deps.log(`${r.alreadyRunning ? 'Already running' : 'Started'}: CTM http://localhost:${r.port} (service ${r.service}), data ${layout.dataDir}`);
          return 0;
        }
        const st = await startService(deps, layout, marker, { waitSeconds: flags.waitSeconds, noWait: flags.noWait });
        deps.log(`${st.alreadyRunning ? 'Already running' : 'Started'}: CTM http://localhost:${st.port} (pid ${st.pid}), data ${layout.dataDir}`);
        return 0;
      }
      case 'stop': {
        const marker = requireInstall(layout, fs);
        const job = installedJobFor(deps, layout);
        if (job) {
          // Boot the job out (with the no-respawn sentinel, so nothing brings it back) and return once its ports are free.
          const r = await stopInstalledJob(deps, layout, marker, job);
          deps.log(r.stopped ? `Stopped (service ${r.service} unloaded; \`create-memda start\` loads it again).` : 'Not running.');
          return 0;
        }
        const r = await stopService(deps, layout, marker);
        deps.log(r.stopped ? 'Stopped.' : 'Not running.');
        return 0;
      }
      case 'status': {
        const marker = readMarker(layout, fs);
        if (!marker) { deps.log(`No install at ${layout.root}`); return 1; }
        const st = await getStatus(deps, layout, marker);
        const job = installedJobFor(deps, layout);
        // A service-managed install has no pid file: the loaded job is what "running" means.
        if (job) Object.assign(st, { running: jobLoaded(deps, job), service: job.label });
        deps.log(flags.json ? JSON.stringify(st) : `${st.running ? 'running' : 'stopped'} pid=${st.pid || '-'}${st.service ? ` service=${st.service}` : ''} port=${st.port} ctm=${st.ctm} memda=${st.memda} data=${st.dataDir}`);
        return st.running && st.ctm === 200 && st.memda === 200 ? 0 : 1;
      }
      case 'doctor': {
        const marker = readMarker(layout, fs);
        const running = marker ? (await getStatus(deps, layout, marker)).running : false;
        // The release this installer would target, for the report only: `doctor` never refuses, so a
        // missing or incomplete identity is a check result, not an error.
        let identity = null;
        try { identity = resolveIdentity({ flags, env: deps.env, fs }); } catch { identity = null; }
        const results = await runDoctor(deps, {
          layout, port: flags.port || (marker && marker.port) || DEFAULT_PORT,
          minNode: marker ? readSourceMinNode(fs, layout.source) : MIN_NODE,
          running, identity,
          repoUrl: deps.env.MEMDA_REPO_URL || flags.repo || (identity && identity.repoUrl) || '', hasLocalSource: Boolean(flags.source || marker),
        });
        deps.log(flags.json ? JSON.stringify(results) : formatDoctor(results));
        return doctorFailed(results) ? 1 : 0;
      }
      case 'uninstall': {
        const r = await uninstall(deps, { layout, flags });
        deps.log(r.removed ? `Removed.${r.dataKept ? ` Data kept in ${r.dataDir}` : ''}` : 'Aborted; nothing removed.');
        return r.removed ? 0 : 1;
      }
      default: return 2;
    }
  } catch (e) {
    if (e instanceof InstallError) { process.stderr.write(`create-memda: ${e.message}\n`); return 1; }
    throw e;
  }
}

module.exports = { main, realDeps, runServiceCommand, HELP };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`create-memda: ${e && e.stack || e}\n`); process.exitCode = 1; });
}
