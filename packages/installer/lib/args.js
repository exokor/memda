'use strict';

// Argument parsing for the thin create-memda installer. Pure: no I/O.

const { parsePathAlias } = require('./migrate/maps');
const { normalizeHostMaps } = require('./migrate/pinned-defaults');
// The two values `--kv-collision` accepts (kv-collision.js): the module owns the rule, this parser owns
// rejecting anything else as a usage problem.
const { OPTIONS: KV_COLLISION_OPTIONS } = require('./migrate/kv-collision');

const COMMANDS = ['install', 'update', 'start', 'stop', 'status', 'doctor', 'uninstall', 'migrate', 'switch', 'repoint-agents', 'service', 'plugin', 'help', 'version'];

// The thin installer and the published create-memda both offer the engine's whole verb
// set; the subcommand's own arguments are the engine CLI's (packages/shared/plugin-install/cli.js).
const PLUGIN_SUBCOMMANDS = ['add', 'remove', 'update', 'enable', 'disable', 'list', 'settings', 'catalog'];

// flag -> { key, takesValue }
const FLAGS = {
  '--source': { key: 'source', value: true },
  // The explicit release identity (install/update). `--ref` is the tag, `--commit` the commit
  // it must resolve to, `--sha256` the release tarball's digest (needed when git is unavailable). An
  // explicit identity is all-or-nothing; lib/release-identity.js refuses a partial one.
  '--ref': { key: 'ref', value: true },
  '--commit': { key: 'commit', value: true },
  '--sha256': { key: 'sha256', value: true },
  '--repo': { key: 'repo', value: true },
  '--from': { key: 'from', value: true },
  '--home': { key: 'home', value: true },
  '--dry-run': { key: 'dryRun', value: false },
  '--path-alias': { key: 'pathAliases', value: true, multi: true },
  // The legacy checkout the migrator reads a default-changed setting from (its overlay /
  // manifest). Optional: without it the migrator looks where the legacy install records its own
  // source tree, and falls back to the manifest default it assumes.
  '--legacy-source': { key: 'legacySource', value: true },
  // The exact host pair a pinned URL read out of the legacy tree is redirected to. Repeatable,
  // and the ONLY thing the migrator rewrites in such a URL -- it carries no endpoint of its own, so
  // without a pair for the host the URL simply is not written.
  '--host-map': { key: 'hostMaps', value: true, multi: true },
  // Which of the legacy install's two brain candidates to migrate when both are
  // non-empty (the migrator refuses rather than guess). Must name one of the candidates. `switch` takes
  // it too: a staged switch defaults to the brain its stage recorded and refuses a flag that disagrees.
  // Any other verb has no legacy brain to name, so parseArgs refuses the flag there (a usage error).
  '--brain-source': { key: 'brainSource', value: true },
  // The operator's explicit acceptance of the identity report's `unadopted` list (identity-report.js):
  // with it a real `--apply` no longer refuses while such an entry exists -- each is left exactly where
  // it is (the migrator never edits it) and reported as left in place, action `left_in_place_by_flag`.
  // `migrate` and `switch` (which forwards it to every migrator verb) take it; any other verb plans no
  // identity report, so parseArgs refuses the flag there (a usage error, exit 2, nothing written).
  '--leave-unadopted-identity': { key: 'leaveUnadoptedIdentity', value: false },
  // The kv-key collision rule (kv-collision.js): a `kv_store` key the target already holds under this
  // build's spelling, where the two rows' values DIFFER, needs a decision -- `keep-current` drops the
  // legacy row, `keep-legacy` drops the current-spelled one and renames the legacy row onto the freed
  // key (the PRIMARY KEY order matters). Byte-equal values resolve automatically, and two legacy
  // spellings of one key always refuse; an unknown value is a usage problem. Accepted by `migrate`
  // (apply/plan) and `migrate readopt`.
  '--kv-collision': { key: 'kvCollision', value: true },
  // Move a PRE-EXISTING target aside instead of refusing. The target is renamed (one
  // rename(2), never deleted and never merged into) to `<target>.pre-migrate-<UTC stamp>`, and the
  // run proceeds into a fresh one. No value: the stamp is the run's own clock.
  '--set-aside-existing-target': { key: 'setAsideExistingTarget', value: false },
  // The migrate verbs: exactly one of these, or none (the plan, as before).
  '--apply': { key: 'apply', value: false },
  '--status': { key: 'status', value: false },
  '--rollback': { key: 'rollback', value: false },
  '--finalize': { key: 'finalize', value: false },
  // The data-only verbs: the dress rehearsal, the backup and the restore that
  // proves it. None of them reaches the journaled apply or touches a service.
  '--rehearse': { key: 'rehearse', value: false },
  '--backup': { key: 'backup', value: false },
  '--restore': { key: 'restore', value: false },
  // The incremental sync verb and its modifiers (Memda incremental sync). `--sync` writes ONLY
  // under `--stage`; `--check-equal` also builds a full run from the same snapshots and compares;
  // `--final` is the quiesced pass that reads the stopped source directly. `--from-staged` turns
  // `--apply` into the real switch: the staged target is renamed into the real home.
  '--sync': { key: 'sync', value: false },
  '--stage': { key: 'stage', value: true },
  '--check-equal': { key: 'checkEqual', value: false },
  '--final': { key: 'final', value: false },
  '--from-staged': { key: 'fromStaged', value: true },
  // Force the full census, per-DB plan and full verify on a pass that could run delta checks.
  '--full-checks': { key: 'fullChecks', value: false },
  // The databases an operator wants rendered WHOLE from the new source when a page pass proves they
  // changed (a trigger closure can make a database's incremental pass far slower than its whole render).
  // Repeatable and/or comma-separated: `--render-whole task-manager.db,telemetry.db`. `migrate --sync` only.
  '--render-whole': { key: 'renderWhole', value: true, multi: true },
  // The low-disk floor for `--sync`: when free space on the stage's filesystem drops below
  // this many GiB the run stops at its next phase boundary, and it never starts the `--check-equal`
  // DB-only run when starting that run would cross the floor. `run.js` owns the default (150 GiB).
  '--min-free-gb': { key: 'minFreeGb', value: true },
  '--disk-floor-gb': { key: 'diskFloorGb', value: true },
  // The `--until-idle` repeat loop for `migrate --sync`. Passes run back to back until two in a
  // row report nothing to sync; `--interval-s <n>` is the wait between them (default 300, 0 allowed) and
  // `--max-passes <n>` the ceiling (default 48). `run.js`/`converge.js` own the defaults; args.js owns
  // rejecting anything but `migrate --sync`.
  '--until-idle': { key: 'untilIdle', value: false },
  '--interval-s': { key: 'intervalS', value: true },
  '--max-passes': { key: 'maxPasses', value: true },
  // Where those three write: `--to` (the backup directory; the directory a restore is written into),
  // `--scratch` (the rehearsal's scratch dir) and `--keep` (keep the scratch dir after a clean run).
  '--to': { key: 'to', value: true },
  '--scratch': { key: 'scratch', value: true },
  '--keep': { key: 'keep', value: false },
  // The directory this run stages its PRIVATE copies of the source databases in (one 0700 subdirectory
  // per run, removed with it): the operator points it at the filesystem the target lives on (run-staging.js).
  '--staging-dir': { key: 'stagingDir', value: true },
  // Read-only check of a rehearsal receipt -- does its `migrator` hash still equal this
  // code's? A stale receipt is refused with both hashes named. Not a verb: it reads one file and stops.
  '--check-receipt': { key: 'checkReceipt', value: true },
  '--sandbox': { key: 'sandbox', value: false },
  '--data-dir': { key: 'dataDir', value: true },
  // `migrate readopt`: the one directory the verb re-adopts IN PLACE (an already-migrated data dir).
  // Distinct from --data-dir, which names an INSTALL's data directory.
  '--data': { key: 'data', value: true },
  // `migrate readopt`: where the legacy home keeps the provider-key file this copy's sealed
  // credentials were sealed with (a directory, or the key file itself). Optional -- readopt falls
  // back to the home the migration journal records, then to the copy's own `keys/provider.key`.
  '--key-from': { key: 'keyFrom', value: true },
  '--port': { key: 'port', value: true },
  '--dir': { key: 'dir', value: true },
  '--plugin': { key: 'plugins', value: true, multi: true },
  // The plugin identities whose npm install scripts are allowed to run (`<name>@<version>`,
  // repeatable). Without an entry a plugin's install scripts do not run -- consent is per identity,
  // and the engine (packages/shared/plugin-install) enforces it.
  '--allow-scripts': { key: 'allowScripts', value: true, multi: true },
  '--wait': { key: 'waitSeconds', value: true },
  '--no-wait': { key: 'noWait', value: false },
  '--yes': { key: 'yes', value: false },
  '-y': { key: 'yes', value: false },
  '--purge-data': { key: 'purgeData', value: false },
  '--allow-primary-data': { key: 'allowPrimaryData', value: false },
  // `switch`: the new checkout the service is installed for, and the two switches that lift
  // its sandbox guard -- `--real-home` says "this IS my HOME, change it", `--backup-env` allows
  // replacing a differing target .env after backing it up.
  '--checkout': { key: 'checkout', value: true },
  // `repoint-agents`: the checkout being RETIRED (its transcripts and memory dirs under
  // ~/.claude/projects are what the copy comes from), and the switch that turns the default legacy
  // MCP-entry removal off for a run that only wants the rest.
  '--legacy-checkout': { key: 'legacyCheckout', value: true },
  '--no-legacy-mcp-removal': { key: 'noLegacyMcpRemoval', value: false },
  '--real-home': { key: 'realHome', value: false },
  '--backup-env': { key: 'backupEnv', value: false },
  // The switch runtime: the ABSOLUTE node the service unit/plist names
  // (otherwise the switch resolves the checkout's pinned node, the managed node, `which node`, or its
  // own runtime -- never a bare `node`), and how long verify waits for first-boot health before
  // refusing (default: 20 minutes; a brand-spelled env override is honoured when the flag is absent,
  // checkout-helpers.js resolveRuntimeOptions). `switch` only; see validateCutoverRuntimeFlags.
  '--node-bin': { key: 'nodeBin', value: true },
  '--verify-timeout-ms': { key: 'verifyTimeoutMs', value: true },
  // `service` (the product's own service install path): exactly one verb, or none (install).
  '--install': { key: 'install', value: false },
  '--uninstall': { key: 'uninstall', value: false },
  // Opt the `service` command into the signed Memda.app launcher. The
  // value is OPTIONAL -- `--memda-app` uses the default bundle `<home>/Applications/Memda.app`,
  // `--memda-app <path>` names another. `--build-memda-app` implies `--memda-app` and builds first.
  '--memda-app': { key: 'memdaApp', value: true, optional: true },
  '--build-memda-app': { key: 'buildMemdaApp', value: false },
  '--json': { key: 'json', value: false },
  '--help': { key: 'help', value: false },
  '-h': { key: 'help', value: false },
  '--version': { key: 'version', value: false },
  '-v': { key: 'version', value: false },
};

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function parsePort(text) {
  if (!/^[0-9]{1,5}$/.test(String(text))) throw new UsageError(`--port must be a number, got: ${text}`);
  const port = Number(text);
  // The five listeners are port..port+4, so the base must leave room below 65535.
  if (port < 1024 || port > 65531) throw new UsageError(`--port must be between 1024 and 65531, got: ${text}`);
  return port;
}

// `--allow-scripts <name>@<version>`: an exact plugin identity. A bare name, a range without a name
// or anything npm could not resolve to one package is a usage problem, nothing is installed.
function parseAllowScripts(value) {
  const text = String(value);
  if (!/^(@[^/@\s]+\/)?[^/@\s]+@\S+$/.test(text)) {
    throw new UsageError(`--allow-scripts must be <name>@<version> (for example my-plugin@1.2.3), got: ${text}`);
  }
  return text;
}

// The `--until-idle` loop and its two knobs belong to `migrate --sync` alone, and the loop
// cannot be combined with `--final` (a `--final` pass reads the stopped source in place and never
// converges, so the loop would only ever run to its ceiling). `--interval-s` is a non-negative number of
// seconds, `--max-passes` a positive whole pass count; anything else is a usage problem, exit 2, nothing
// written.
function validateUntilIdle(out) {
  const flags = out.flags;
  for (const [key, name] of [['untilIdle', 'until-idle'], ['intervalS', 'interval-s'], ['maxPasses', 'max-passes']]) {
    if (flags[key] !== undefined && !(out.command === 'migrate' && flags.verb === 'sync')) {
      throw new UsageError(`--${name} is only for \`create-memda migrate --sync\``);
    }
  }
  if (flags.untilIdle && flags.final) {
    throw new UsageError('--until-idle cannot be combined with --final: a --final pass reads the stopped source in place and never converges');
  }
  if (flags.intervalS !== undefined) {
    const n = Number(flags.intervalS);
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--interval-s must be a non-negative number of seconds, got: ${flags.intervalS}`);
    flags.intervalS = n;
  }
  if (flags.maxPasses !== undefined) {
    const n = Number(flags.maxPasses);
    if (!Number.isInteger(n) || n < 1) throw new UsageError(`--max-passes must be a positive whole number of passes, got: ${flags.maxPasses}`);
    flags.maxPasses = n;
  }
}

// `--render-whole <db>[,<db>...]` names databases a `migrate --sync` pass renders WHOLE from the
// new source when a page pass proves they changed (a trigger closure can make one database's incremental
// pass far slower than its whole render; run.js). `migrate --sync` only, refusing in the same style as
// `--full-checks`/`--until-idle`; the value is one or more database file names, from a repeatable flag
// and/or a comma list, trimmed and flattened. Kept beside `validateUntilIdle` rather than inline so
// `parseArgs` stays inside its own-lines budget (docs/contributing/function-size.md).
function validateRenderWhole(out) {
  if (out.flags.renderWhole === undefined) return;
  if (!(out.command === 'migrate' && out.flags.verb === 'sync')) {
    throw new UsageError('--render-whole is only for `create-memda migrate --sync`');
  }
  const dbs = out.flags.renderWhole.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter((s) => s.length > 0);
  if (!dbs.length) throw new UsageError('--render-whole needs at least one database file name');
  out.flags.renderWhole = dbs;
}

// Read one value-flag's value, preserving the parser's exact accept/refuse rules: `--x=v`, or a
// following token (which must not be missing, empty, or another `--flag`). An OPTIONAL-value flag
// (`--memda-app`) may also stand alone -- then the value is the boolean `true`, and an empty `--x=`
// means the same thing. Returns the value and how many extra argv tokens were consumed. Kept beside
// the other validators so `parseArgs` stays inside its own-lines budget (function-size.md).
function readFlagValue(name, spec, arg, eq, argv, i) {
  if (eq > 0) {
    const value = arg.slice(eq + 1);
    if (value === '') {
      if (!spec.optional) throw new UsageError(`${name} needs a value`);
      return { value: true, advance: 0 };
    }
    return { value, advance: 0 };
  }
  const next = argv[i + 1];
  // An optional-value flag with no value takes the next token only when it is a real value; a token
  // that is itself a flag (`-x`/`--x`) leaves the flag bare.
  if (spec.optional && (next === undefined || String(next).startsWith('-'))) return { value: true, advance: 0 };
  if (next === undefined || next === '' || String(next).startsWith('--')) throw new UsageError(`${name} needs a value`);
  return { value: next, advance: 1 };
}

// `--build-memda-app` implies `--memda-app` (it is meaningless alone), and
// both are the `service` command's opt-in to the signed Memda.app launcher. Validate what the caller
// TYPED first, so a refusal names the flag they used, then apply the implication. Kept beside
// `validateUntilIdle`/`validateRenderWhole` rather than inline (function-size.md).
function validateServiceAppFlags(out) {
  for (const [name, key] of [['memda-app', 'memdaApp'], ['build-memda-app', 'buildMemdaApp']]) {
    if (out.flags[key] !== undefined && out.command !== 'service') {
      throw new UsageError(`--${name} is only for \`create-memda service\``);
    }
  }
  if (out.flags.buildMemdaApp && out.flags.memdaApp === undefined) out.flags.memdaApp = true;
}

// The switch's runtime knobs. `--node-bin` and `--verify-timeout-ms` are
// `switch`'s alone -- no other verb starts a service unit or polls health -- and the timeout is a
// non-negative whole number of milliseconds. Kept beside its siblings rather than inline so `parseArgs`
// stays inside its own-lines budget (docs/contributing/function-size.md).
function validateCutoverRuntimeFlags(out) {
  for (const name of ['node-bin', 'verify-timeout-ms']) {
    const key = name === 'node-bin' ? 'nodeBin' : 'verifyTimeoutMs';
    if (out.flags[key] !== undefined && out.command !== 'switch') {
      throw new UsageError(`--${name} is only for \`create-memda switch\``);
    }
  }
  if (out.flags.verifyTimeoutMs !== undefined) {
    const n = Number(out.flags.verifyTimeoutMs);
    if (!Number.isInteger(n) || n < 0) throw new UsageError(`--verify-timeout-ms must be a non-negative whole number of milliseconds, got: ${out.flags.verifyTimeoutMs}`);
    out.flags.verifyTimeoutMs = n;
  }
}

// Flags that name the legacy tree's own pinned URLs (`--host-map`) or its brain file (`--brain-source`),
// and the choice to leave the identity report's unadopted entries in place (`--leave-unadopted-identity`):
// `migrate`'s and `switch`'s alone. `switch` hands each to every migrator verb it runs; on any other verb
// there is nothing for them to name, so the flag is a usage problem (exit 2, nothing written). Kept out
// of `parseArgs` (at its own-lines budget, lint/function-size-baseline.json) rather than inlined.
function validateMigrateSwitchFlags(out) {
  const verbs = ['migrate', 'switch'];
  if (out.flags.hostMaps !== undefined && !verbs.includes(out.command)) {
    throw new UsageError('--host-map is only for `create-memda migrate` or `create-memda switch`');
  }
  for (const [name, key] of [['brain-source', 'brainSource'], ['leave-unadopted-identity', 'leaveUnadoptedIdentity']]) {
    if (out.flags[key] !== undefined && !verbs.includes(out.command)) {
      throw new UsageError(`--${name} is only for \`create-memda migrate\` or \`create-memda switch\``);
    }
  }
}

function parseArgs(argv) {
  const out = { command: 'install', positional: [], flags: {} };
  let commandSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const spec = FLAGS[name];
      if (!spec) throw new UsageError(`unknown option: ${name}`);
      if (spec.value) {
        const { value, advance } = readFlagValue(name, spec, arg, eq, argv, i);
        i += advance;
        if (spec.multi) (out.flags[spec.key] = out.flags[spec.key] || []).push(String(value));
        else out.flags[spec.key] = value === true ? true : String(value);
      } else {
        if (eq > 0) throw new UsageError(`${name} does not take a value`);
        out.flags[spec.key] = true;
      }
    } else if (!commandSeen && COMMANDS.includes(arg)) {
      out.command = arg;
      commandSeen = true;
    } else {
      out.positional.push(arg);
      commandSeen = true; // a bare directory means `install <dir>`; commands must come first
    }
  }
  if (out.flags.help) out.command = 'help';
  else if (out.flags.version) out.command = 'version';
  if (out.flags.port !== undefined) out.flags.port = parsePort(out.flags.port);
  if (out.flags.pathAliases) {
    // `--path-alias <old>=<new>`, repeatable: each pair is an exact directory prefix (both sides
    // absolute). The migrator consumes the parsed list and validates it once more for callers that do
    // not come through here; a malformed pair is a usage problem, exit 2, nothing written.
    out.flags.pathAliases = out.flags.pathAliases.map((value) => {
      const parsed = parsePathAlias(value);
      if (!parsed.ok) throw new UsageError(parsed.reason);
      return parsed.alias;
    });
  }
  if (out.flags.hostMaps) {
    // `--host-map <oldHost>=<newHost>`, repeatable: an exact host pair (no scheme, port or path). The
    // migrator validates the parsed list once more for callers that do not come through here.
    const parsed = normalizeHostMaps(out.flags.hostMaps);
    if (!parsed.ok) throw new UsageError(parsed.reason);
    out.flags.hostMaps = parsed.hostMaps;
  }
  if (out.flags.waitSeconds !== undefined) {
    if (!/^[0-9]+$/.test(out.flags.waitSeconds)) throw new UsageError('--wait must be a number of seconds');
    out.flags.waitSeconds = Number(out.flags.waitSeconds);
  }
  if (out.flags.plugins && out.command !== 'install') throw new UsageError('--plugin is only for install (use `create-memda plugin add <spec>` later)');
  for (const key of ['ref', 'commit', 'sha256']) {
    if (out.flags[key] !== undefined && out.command !== 'install' && out.command !== 'update') {
      throw new UsageError(`--${key} is only for install and update`);
    }
  }
  if (out.flags.allowScripts) {
    if (!['install', 'update', 'plugin'].includes(out.command)) throw new UsageError('--allow-scripts is only for install, update and plugin add/update');
    out.flags.allowScripts = out.flags.allowScripts.map(parseAllowScripts);
  }
  // `migrate`, `switch` and `repoint-agents` each take at most one verb; `--sandbox` rides along with
  // migrate's verbs. `switch` offers the three that name its own effects; `repoint-agents` the two
  // (its journal is read from the file, so it has no `status`); the data-only verbs stay migrate's.
  const SWITCH_VERBS = ['apply', 'status', 'rollback'];
  const REPOINT_VERBS = ['apply', 'rollback'];
  const verbs = ['apply', 'status', 'rollback', 'finalize', 'rehearse', 'backup', 'restore', 'sync'].filter((key) => out.flags[key]);
  if (verbs.length > 1) throw new UsageError(`takes at most one of --apply/--status/--rollback/--finalize/--rehearse/--backup/--restore/--sync, got: ${verbs.map((v) => `--${v}`).join(' ')}`);
  if (verbs.length === 1) {
    if (out.command === 'switch') {
      if (!SWITCH_VERBS.includes(verbs[0])) throw new UsageError(`--${verbs[0]} is only for \`create-memda migrate\``);
    } else if (out.command === 'repoint-agents') {
      if (!REPOINT_VERBS.includes(verbs[0])) throw new UsageError(`--${verbs[0]} is not for \`create-memda repoint-agents\` (use --dry-run, --apply or --rollback)`);
    } else if (out.command !== 'migrate') {
      throw new UsageError(`--${verbs[0]} is only for \`create-memda migrate\`, \`create-memda switch\` or \`create-memda repoint-agents\``);
    }
    if (out.flags.dryRun) throw new UsageError(`--dry-run plans and stops, so it cannot be combined with --${verbs[0]}`);
    out.flags.verb = verbs[0];
  }
  // `--sync` and its modifiers are migrate's; `--from-staged` is only ever the `--apply` switch.
  for (const name of ['checkEqual', 'final', 'fromStaged', 'minFreeGb', 'diskFloorGb']) {
    if (out.flags[name] !== undefined && out.command !== 'migrate') {
      throw new UsageError(`--${name === 'checkEqual' ? 'check-equal' : name === 'fromStaged' ? 'from-staged' : name === 'minFreeGb' ? 'min-free-gb' : name === 'diskFloorGb' ? 'disk-floor-gb' : name} is only for \`create-memda migrate\``);
    }
  }
  // `--stage <dir>` names an incremental sync stage. `migrate --sync` writes it; `switch
  // --apply` reads its state.json seal and runs the staged-target apply (`--from-staged <stage>`).
  if (out.flags.stage !== undefined && out.command !== 'migrate' && out.command !== 'switch') {
    throw new UsageError('--stage is only for `create-memda migrate --sync` or `create-memda switch`');
  }
  if (out.flags.verb === 'sync' && !out.flags.stage) throw new UsageError('--sync needs --stage <dir>: the directory it writes (and its state) to');
  if (out.flags.checkEqual && out.flags.verb !== 'sync') throw new UsageError('--check-equal is only for `create-memda migrate --sync`');
  if (out.flags.final && out.flags.verb !== 'sync') throw new UsageError('--final is only for `create-memda migrate --sync`');
  if (out.flags.fullChecks && !(out.command === 'migrate' && (out.flags.verb === 'sync' || (out.flags.verb === 'apply' && out.flags.fromStaged !== undefined)))) {
    throw new UsageError('--full-checks is only for `create-memda migrate --sync` or `migrate --apply --from-staged`');
  }
  // The `--render-whole` database list, validated next to `--until-idle`'s own validator (below).
  validateRenderWhole(out);
  if (out.flags.fromStaged !== undefined && out.flags.verb !== 'apply') {
    throw new UsageError('--from-staged is only for `create-memda migrate --apply` (the staged-target switch)');
  }
  // The low-disk floor is a number of GiB; anything else is a usage problem (exit 2, nothing written).
  if (out.flags.minFreeGb !== undefined) {
    const n = Number(out.flags.minFreeGb);
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--min-free-gb must be a non-negative number of GiB, got: ${out.flags.minFreeGb}`);
    out.flags.minFreeGb = n;
  }
  if (out.flags.diskFloorGb !== undefined) {
    const n = Number(out.flags.diskFloorGb);
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--disk-floor-gb must be a non-negative number of GiB, got: ${out.flags.diskFloorGb}`);
    out.flags.diskFloorGb = n;
  }
  // The `--until-idle` loop's own flags and values.
  validateUntilIdle(out);
  validateCutoverRuntimeFlags(out); // --node-bin, --verify-timeout-ms
  if (out.flags.sandbox && out.command !== 'migrate') throw new UsageError('--sandbox is only for `create-memda migrate`');
  // `--checkout` names the new checkout for `switch`, `service` and `repoint-agents`; --real-home is
  // the switch's and repoint-agents' guard switch, --backup-env only the switch's.
  if (out.flags.checkout !== undefined && out.command !== 'switch' && out.command !== 'service' && out.command !== 'repoint-agents') {
    throw new UsageError('--checkout is only for `create-memda switch`, `create-memda service` or `create-memda repoint-agents`');
  }
  if (out.flags.realHome !== undefined && out.command !== 'switch' && out.command !== 'repoint-agents') {
    throw new UsageError('--real-home is only for `create-memda switch` or `create-memda repoint-agents`');
  }
  if (out.flags.backupEnv !== undefined && out.command !== 'switch') throw new UsageError('--backup-env is only for `create-memda switch`');
  for (const [name, key] of [['legacy-checkout', 'legacyCheckout'], ['no-legacy-mcp-removal', 'noLegacyMcpRemoval']]) {
    if (out.flags[key] !== undefined && out.command !== 'repoint-agents') throw new UsageError(`--${name} is only for \`create-memda repoint-agents\``);
  }
  // `service` is install (default), uninstall, or a dry-run plan of either -- at most one verb, and no
  // verb at all means install.
  const serviceVerbs = ['install', 'uninstall'].filter((key) => out.flags[key]);
  if (serviceVerbs.length > 1) throw new UsageError(`service takes at most one of --install/--uninstall, got: ${serviceVerbs.map((v) => `--${v}`).join(' ')}`);
  for (const key of ['install', 'uninstall']) {
    if (out.flags[key] !== undefined && out.command !== 'service') throw new UsageError(`--${key} is only for \`create-memda service\``);
  }
  validateServiceAppFlags(out);
  if (out.command === 'switch' && !out.flags.checkout) throw new UsageError('switch needs --checkout <dir>: the new checkout the service runs from');
  if (out.command === 'service' && !out.flags.checkout) throw new UsageError('service needs --checkout <dir>: the checkout the service runs from');
  if (out.command === 'repoint-agents' && !out.flags.checkout) throw new UsageError('repoint-agents needs --checkout <dir>: the new checkout the agents run from');
  if (out.command === 'repoint-agents' && !out.flags.legacyCheckout) throw new UsageError('repoint-agents needs --legacy-checkout <dir>: the checkout being retired');
  validateMigrateSwitchFlags(out);
  for (const [name, key] of [['to', 'to'], ['scratch', 'scratch'], ['keep', 'keep'],
    ['staging-dir', 'stagingDir'], ['set-aside-existing-target', 'setAsideExistingTarget'], ['check-receipt', 'checkReceipt'],
    ['kv-collision', 'kvCollision']]) {
    if (out.flags[key] !== undefined && out.command !== 'migrate') throw new UsageError(`--${name} is only for \`create-memda migrate\``);
  }
  // The rule owns the decision, this parser owns the vocabulary: anything but the two values is a usage
  // problem (exit 2, nothing written), never a silently-ignored flag.
  if (out.flags.kvCollision !== undefined && !KV_COLLISION_OPTIONS.includes(out.flags.kvCollision)) {
    throw new UsageError(`--kv-collision must be one of ${KV_COLLISION_OPTIONS.join('|')}, got: ${out.flags.kvCollision}`);
  }
  // `--check-receipt` reads one receipt and stops, so a verb alongside it would be a contradiction.
  if (out.flags.checkReceipt !== undefined && out.flags.verb) {
    throw new UsageError(`--check-receipt reads a receipt and stops, so it cannot be combined with --${out.flags.verb}`);
  }
  if (out.command === 'plugin') {
    // plugin <sub> ...; the install directory comes from --dir / MEMDA_INSTALL_DIR only, and the
    // subcommand's arguments are handed to the installed core's engine CLI unchanged.
    const [sub = 'list', ...rest] = out.positional;
    if (!PLUGIN_SUBCOMMANDS.includes(sub)) {
      throw new UsageError(`unknown plugin subcommand: ${sub} (use ${PLUGIN_SUBCOMMANDS.join(', ')})`);
    }
    if (sub === 'add' && rest.length === 0) throw new UsageError('plugin add needs at least one <spec>');
    if (sub === 'remove' && rest.length !== 1) throw new UsageError('plugin remove needs exactly one <name|spec>');
    // `catalog` is discovery: like `list`, it takes no positional arguments. A top-level
    // `--json` is this parser's own flag and is forwarded to the engine CLI by the caller, exactly as
    // it is for every other verb (`--json` never reaches `rest`).
    if ((sub === 'update' || sub === 'list' || sub === 'catalog') && rest.length) throw new UsageError(`unexpected argument: ${rest[0]}`);
    if ((sub === 'enable' || sub === 'disable') && rest.length !== 1) throw new UsageError(`plugin ${sub} needs exactly one package name`);
    if (sub === 'settings' && rest.length === 0) throw new UsageError('plugin settings needs a plugin id');
    out.plugin = { sub, args: rest };
    out.positional = [];
  }
  // `migrate readopt --data <dir>`: the IN-PLACE re-adoption of an already-migrated data directory.
  // It is a subcommand rather than one of the `--verb` flags above, because it takes neither --from
  // nor --home: it reads and writes exactly one directory the caller names, with the instance stopped.
  // Lifted out of `positional` here, so `migrate` keeps its "takes no directory" rule below.
  if (out.command === 'migrate' && out.positional[0] === 'readopt') {
    out.positional = out.positional.slice(1);
    out.flags.readopt = true;
  }
  if (out.flags.readopt) {
    if (!out.flags.data) throw new UsageError('migrate readopt needs --data <dir>: the already-migrated data directory to re-adopt');
    for (const flag of ['from', 'home']) {
      if (out.flags[flag] !== undefined) throw new UsageError(`migrate readopt takes --data only (no --${flag}): it re-adopts one data directory in place`);
    }
    if (out.flags.verb) throw new UsageError(`migrate readopt takes no --${out.flags.verb}: it is a data-dir-only verb`);
  } else if (out.flags.data !== undefined) {
    throw new UsageError('--data is only for `create-memda migrate readopt`');
  } else if (out.flags.keyFrom !== undefined) {
    throw new UsageError('--key-from is only for `create-memda migrate readopt`');
  }
  const dirCommands = ['install', 'update', 'start', 'stop', 'status', 'doctor', 'uninstall'];
  if (out.positional.length > 1) throw new UsageError(`unexpected argument: ${out.positional[1]}`);
  if (out.positional.length === 1) {
    if (!dirCommands.includes(out.command)) throw new UsageError(`${out.command} takes no directory`);
    if (out.flags.dir && out.flags.dir !== out.positional[0]) throw new UsageError('give the directory once (argument or --dir)');
    out.flags.dir = out.positional[0];
  }
  return out;
}

module.exports = { COMMANDS, PLUGIN_SUBCOMMANDS, FLAGS, UsageError, parseArgs };
