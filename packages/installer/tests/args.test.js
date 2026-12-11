'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, UsageError, PLUGIN_SUBCOMMANDS } = require('../lib/args');

test('no arguments means install', () => {
  assert.deepEqual(parseArgs([]), { command: 'install', positional: [], flags: {} });
});

test('a bare directory is `install <dir>`', () => {
  assert.equal(parseArgs(['my-memda']).flags.dir, 'my-memda');
  assert.equal(parseArgs(['install', 'my-memda']).flags.dir, 'my-memda');
});

test('every command is recognised and takes its flags', () => {
  for (const c of ['install', 'update', 'start', 'stop', 'status', 'doctor', 'uninstall', 'migrate']) {
    assert.equal(parseArgs([c, '--yes']).command, c);
  }
  const p = parseArgs(['start', '--port', '7556', '--wait=30', '--no-wait']);
  assert.equal(p.flags.port, 7556);
  assert.equal(p.flags.waitSeconds, 30);
  assert.equal(p.flags.noWait, true);
});

test('value flags accept both `--x v` and `--x=v`', () => {
  assert.equal(parseArgs(['--source', '/a']).flags.source, '/a');
  assert.equal(parseArgs(['--source=/a']).flags.source, '/a');
  assert.equal(parseArgs(['--data-dir', '/d', '--ref', 'v1']).flags.dataDir, '/d');
});

test('bad input is a UsageError', () => {
  assert.throws(() => parseArgs(['--nope']), UsageError);
  assert.throws(() => parseArgs(['--source']), UsageError);
  assert.throws(() => parseArgs(['--source', '--yes']), UsageError);
  assert.throws(() => parseArgs(['--port', 'abc']), UsageError);
  assert.throws(() => parseArgs(['--port', '80']), UsageError);
  assert.throws(() => parseArgs(['--port', '65535']), UsageError);
  assert.throws(() => parseArgs(['a', 'b']), UsageError);
  assert.throws(() => parseArgs(['help', 'x']), UsageError);
  assert.throws(() => parseArgs(['--yes=1']), UsageError);
  assert.throws(() => parseArgs(['--wait', 'soon']), UsageError);
});

test('`migrate` takes --from/--home/--dry-run and no directory', () => {
  const p = parseArgs(['migrate', '--from', '/Users/example-alice/.memda', '--home', '/Users/example-bob', '--dry-run', '--json']);
  assert.equal(p.command, 'migrate');
  assert.equal(p.flags.from, '/Users/example-alice/.memda');
  assert.equal(p.flags.home, '/Users/example-bob');
  assert.equal(p.flags.dryRun, true);
  assert.equal(p.flags.json, true);
  assert.equal(parseArgs(['migrate', '--from=/a', '--home=/b']).flags.from, '/a');
  assert.equal(parseArgs(['migrate']).flags.from, undefined);
  assert.throws(() => parseArgs(['migrate', '--from']), UsageError);
  assert.throws(() => parseArgs(['migrate', '--home', '--yes']), UsageError);
  assert.throws(() => parseArgs(['migrate', '/some/dir']), UsageError, 'migrate takes no directory');
});

test('`migrate` takes --path-alias <old>=<new>, repeatable and validated', () => {
  const p = parseArgs(['migrate', '--from', '/a/.memda', '--home', '/b', '--path-alias', '/users/old/.memda=/tmp/copy/.memda', '--path-alias=/x=/y']);
  assert.deepEqual(p.flags.pathAliases, [{ from: '/users/old/.memda', to: '/tmp/copy/.memda' }, { from: '/x', to: '/y' }]);
  // a trailing slash is normalized away: the prefix is an exact directory
  assert.deepEqual(parseArgs(['migrate', '--path-alias', '/x/=/y/']).flags.pathAliases, [{ from: '/x', to: '/y' }]);
  assert.equal(parseArgs(['migrate']).flags.pathAliases, undefined);
  for (const bad of ['nope', '=/x', '/x=', 'relative=/x', '/x=relative', '~/.memda=/x']) {
    assert.throws(() => parseArgs(['migrate', '--path-alias', bad]), UsageError, bad);
  }
  assert.throws(() => parseArgs(['migrate', '--path-alias']), UsageError);
});

test('`migrate` verbs: at most one, migrate-only, and never with --dry-run', () => {
  for (const verb of ['apply', 'status', 'rollback', 'finalize', 'rehearse', 'backup', 'restore']) {
    const p = parseArgs(['migrate', `--${verb}`]);
    assert.equal(p.flags.verb, verb);
    assert.equal(p.flags[verb], true);
    assert.throws(() => parseArgs(['start', `--${verb}`]), /only for/, verb);
  }
  // No verb keeps the plan/full-run behaviour, and --sandbox rides along with a verb or with none.
  assert.equal(parseArgs(['migrate']).flags.verb, undefined);
  assert.equal(parseArgs(['migrate', '--sandbox', '--apply']).flags.sandbox, true);
  assert.equal(parseArgs(['migrate', '--sandbox']).flags.sandbox, true);
  assert.throws(() => parseArgs(['migrate', '--apply', '--status']), /at most one of/);
  assert.throws(() => parseArgs(['migrate', '--dry-run', '--apply']), /--dry-run plans and stops/);
  assert.throws(() => parseArgs(['start', '--sandbox']), /only for/);
  assert.throws(() => parseArgs(['migrate', '--apply=1']), /does not take a value/);
});

test('`migrate` data-only verbs take --to/--scratch/--keep, and only for `migrate`', () => {
  // --backup writes its tree into --to; --restore reads a backup dir and writes --to.
  assert.deepEqual(parseArgs(['migrate', '--from', '/a/.memda', '--backup', '--to', '/vol/bk']).flags,
    { from: '/a/.memda', backup: true, to: '/vol/bk', verb: 'backup' });
  assert.equal(parseArgs(['migrate', '--from', '/vol/bk', '--restore', '--to=/a/.memda']).flags.to, '/a/.memda');
  // --rehearse writes only inside --scratch, and --keep keeps that tree after a clean run.
  const p = parseArgs(['migrate', '--from', '/a/.memda', '--rehearse', '--scratch', '/tmp/run-1', '--keep']);
  assert.equal(p.flags.verb, 'rehearse');
  assert.equal(p.flags.scratch, '/tmp/run-1');
  assert.equal(p.flags.keep, true);
  assert.equal(parseArgs(['migrate', '--rehearse']).flags.scratch, undefined);
  // None of the three may be combined with another verb, and none of them belongs to another command.
  assert.throws(() => parseArgs(['migrate', '--rehearse', '--apply']), /at most one of/);
  assert.throws(() => parseArgs(['migrate', '--backup', '--dry-run']), /--dry-run plans and stops/);
  for (const argv of [['--to', '/x'], ['--scratch', '/x'], ['--keep']]) {
    assert.throws(() => parseArgs(['status', ...argv]), /only for/, argv.join(' '));
  }
  assert.throws(() => parseArgs(['migrate', '--to']), /needs a value/);
});

test('`migrate` takes --staging-dir <dir>, and only for `migrate`', () => {
  // The directory the run stages its own private copies of the source databases in (run-staging.js):
  // a path, no validation here -- the migrator refuses a missing/non-directory/inside---from one with
  // exit 2 before anything is written.
  const p = parseArgs(['migrate', '--from', '/a/.memda', '--home', '/b', '--staging-dir', '/vol/stage']);
  assert.equal(p.flags.stagingDir, '/vol/stage');
  assert.equal(parseArgs(['migrate', '--staging-dir=/vol/stage']).flags.stagingDir, '/vol/stage');
  // It rides along with the dry run (a dry run stages there too) and with --apply.
  assert.equal(parseArgs(['migrate', '--dry-run', '--staging-dir', '/vol/stage']).flags.dryRun, true);
  assert.equal(parseArgs(['migrate', '--apply', '--staging-dir', '/vol/stage']).flags.stagingDir, '/vol/stage');
  assert.equal(parseArgs(['migrate']).flags.stagingDir, undefined);
  assert.throws(() => parseArgs(['migrate', '--staging-dir']), /needs a value/);
  assert.throws(() => parseArgs(['start', '--staging-dir', '/x']), /--staging-dir is only for/);
});

test('`migrate` takes --brain-source <path>, and only for `migrate`', () => {
  // Which of two non-empty brain candidates to migrate. A path, no validation here
  // (the migrator refuses at run time unless it names a real candidate).
  const p = parseArgs(['migrate', '--from', '/a/.memda', '--home', '/b', '--brain-source', '/a/.memda/live-data/memda-brain.db']);
  assert.equal(p.flags.brainSource, '/a/.memda/live-data/memda-brain.db');
  assert.equal(parseArgs(['migrate', '--brain-source=/a/.memda/data/memda-brain.db']).flags.brainSource, '/a/.memda/data/memda-brain.db');
  assert.equal(parseArgs(['migrate']).flags.brainSource, undefined);
  assert.throws(() => parseArgs(['migrate', '--brain-source']), /needs a value/);
  assert.throws(() => parseArgs(['start', '--brain-source', '/x']), /--brain-source is only for/);
});

test('`migrate`/`switch` take repeatable --host-map <old>=<new>, and no other verb does', () => {
  // An exact host pair redirecting a pinned endpoint read out of the legacy tree. `switch`
  // forwards every pair to the migrator verb it runs, so both verbs accept it.
  const p = parseArgs(['migrate', '--host-map', 'old.example.invalid=new.example.invalid']);
  assert.deepEqual(p.flags.hostMaps, [{ from: 'old.example.invalid', to: 'new.example.invalid' }]);
  const sw = parseArgs(['switch', '--checkout', '/co', '--host-map', 'a.example.invalid=b.example.invalid', '--host-map', 'c.example.invalid=d.example.invalid']);
  assert.equal(sw.command, 'switch');
  assert.deepEqual(sw.flags.hostMaps, [
    { from: 'a.example.invalid', to: 'b.example.invalid' },
    { from: 'c.example.invalid', to: 'd.example.invalid' },
  ]);
  assert.equal(parseArgs(['migrate']).flags.hostMaps, undefined);
  assert.throws(() => parseArgs(['migrate', '--host-map']), /needs a value/);
  // A malformed pair, a URL instead of a host, and a repeated host are all usage problems.
  assert.throws(() => parseArgs(['migrate', '--host-map', 'nohostpair']), /--host-map needs <oldHost>=<newHost>/);
  assert.throws(() => parseArgs(['migrate', '--host-map', 'https:\/\/a.example.invalid=b.example.invalid']), /host names \(no scheme, port or path\)/);
  assert.throws(() => parseArgs(['migrate', '--host-map', 'a.example.invalid=b.example.invalid', '--host-map', 'A.example.invalid=c.example.invalid']), /--host-map names A\.example\.invalid twice/);
  for (const argv of [['start', '--host-map', 'a.example.invalid=b.example.invalid'], ['status', '--host-map', 'a.example.invalid=b.example.invalid']]) {
    assert.throws(() => parseArgs(argv), /--host-map is only for/, argv.join(' '));
  }
});

test('`migrate`/`switch` take --leave-unadopted-identity, and no other verb does', () => {
  // Accept the identity report's non-empty `unadopted` list instead of refusing `--apply`.
  assert.equal(parseArgs(['migrate', '--leave-unadopted-identity']).flags.leaveUnadoptedIdentity, true);
  assert.equal(parseArgs(['switch', '--checkout', '/co', '--leave-unadopted-identity']).flags.leaveUnadoptedIdentity, true);
  assert.equal(parseArgs(['migrate']).flags.leaveUnadoptedIdentity, undefined);
  assert.throws(() => parseArgs(['migrate', '--leave-unadopted-identity=yes']), /does not take a value/);
  for (const argv of [['start', '--leave-unadopted-identity'], ['status', '--leave-unadopted-identity']]) {
    assert.throws(() => parseArgs(argv), /--leave-unadopted-identity is only for/, argv.join(' '));
  }
});

test('`migrate` takes --kv-collision keep-current|keep-legacy, and only for `migrate`', () => {
  // The kv-key collision rule (kv-collision.js): which row to keep when a `kv_store` key is present
  // under both spellings with DIFFERENT values. Only the two values are vocabulary here; the rule owns
  // what they mean.
  for (const value of ['keep-current', 'keep-legacy']) {
    assert.equal(parseArgs(['migrate', '--kv-collision', value]).flags.kvCollision, value);
    assert.equal(parseArgs(['migrate', `--kv-collision=${value}`]).flags.kvCollision, value);
    // It rides along with every migrate verb that can hit a collision, readopt included.
    assert.equal(parseArgs(['migrate', '--apply', '--kv-collision', value]).flags.kvCollision, value);
    assert.equal(parseArgs(['migrate', 'readopt', '--data', '/a/data', '--kv-collision', value]).flags.kvCollision, value);
  }
  assert.equal(parseArgs(['migrate']).flags.kvCollision, undefined);
  assert.throws(() => parseArgs(['migrate', '--kv-collision']), /needs a value/);
  // An unknown value is a usage problem, never a silently ignored flag.
  assert.throws(() => parseArgs(['migrate', '--kv-collision', 'newer']), /--kv-collision must be one of keep-current\|keep-legacy, got: newer/);
  assert.throws(() => parseArgs(['migrate', '--kv-collision', 'KEEP-CURRENT']), /must be one of/);
  assert.throws(() => parseArgs(['start', '--kv-collision', 'keep-current']), /--kv-collision is only for/);
});

test('`migrate` takes --check-receipt <file>, read-only, and only for `migrate`', () => {
  // Read one rehearsal receipt and say whether its migrator hash is still this code's. It is
  // not a verb (it writes nothing), and it cannot be combined with one.
  const p = parseArgs(['migrate', '--from', '/a/.memda', '--check-receipt', '/tmp/receipt.json']);
  assert.equal(p.flags.checkReceipt, '/tmp/receipt.json');
  assert.equal(p.flags.verb, undefined);
  assert.equal(parseArgs(['migrate', '--check-receipt=/tmp/r.json']).flags.checkReceipt, '/tmp/r.json');
  assert.equal(parseArgs(['migrate']).flags.checkReceipt, undefined);
  assert.throws(() => parseArgs(['migrate', '--check-receipt']), /needs a value/);
  assert.throws(() => parseArgs(['migrate', '--check-receipt', '/r.json', '--rehearse']), /cannot be combined with --rehearse/);
  assert.throws(() => parseArgs(['status', '--check-receipt', '/r.json']), /--check-receipt is only for/);
});

test('--help and --version win over the command', () => {
  assert.equal(parseArgs(['start', '--help']).command, 'help');
  assert.equal(parseArgs(['-v']).command, 'version');
});

test('the release identity flags are install/update only, and complete-identity shape is not parsed here', () => {
  const p = parseArgs(['install', '--ref', 'v1.2.3', '--commit', 'a'.repeat(40), '--sha256', 'b'.repeat(64)]);
  assert.deepEqual([p.flags.ref, p.flags.commit, p.flags.sha256], ['v1.2.3', 'a'.repeat(40), 'b'.repeat(64)]);
  assert.equal(parseArgs(['update', `--ref=v1`, `--commit=${'c'.repeat(40)}`]).flags.commit, 'c'.repeat(40), '--x=v works');
  // There is no default branch any more: no flag at all is simply no identity (the refusal, if there
  // is one, comes from lib/release-identity.js -- this parser never invents a ref).
  assert.equal(parseArgs(['install']).flags.ref, undefined);
  for (const cmd of ['status', 'doctor', 'start', 'stop', 'uninstall', 'plugin']) {
    assert.throws(() => parseArgs([cmd, '--ref', 'v1']), /only for install and update/, cmd);
    assert.throws(() => parseArgs([cmd, '--commit', 'a'.repeat(40)]), /only for install and update/, cmd);
    assert.throws(() => parseArgs([cmd, '--sha256', 'b'.repeat(64)]), /only for install and update/, cmd);
  }
});

test('--allow-scripts is repeatable, <name>@<version>, and install/update/plugin only', () => {
  assert.deepEqual(parseArgs(['plugin', 'add', 'x', '--allow-scripts', 'x@1.0.0']).flags.allowScripts, ['x@1.0.0']);
  const p = parseArgs(['install', '--allow-scripts', 'plug@1.2.3', '--allow-scripts=@scope/p@^2']);
  assert.deepEqual(p.flags.allowScripts, ['plug@1.2.3', '@scope/p@^2']);
  assert.deepEqual(parseArgs(['update', '--allow-scripts', 'plug@1']).flags.allowScripts, ['plug@1']);
  assert.equal(parseArgs(['install']).flags.allowScripts, undefined);
  for (const bad of ['plug', '@1.2.3', 'plug@', 'a@b@c'.slice(0, 2), '..']) {
    assert.throws(() => parseArgs(['install', '--allow-scripts', bad]), UsageError, bad);
  }
  for (const argv of [['status', '--allow-scripts', 'p@1'], ['uninstall', '--allow-scripts', 'p@1']]) {
    assert.throws(() => parseArgs(argv), /only for install, update and plugin/, argv.join(' '));
  }
  assert.throws(() => parseArgs(['install', '--allow-scripts']), /needs a value/);
});

test('--plugin is repeatable, install-only, and `plugin` takes the engine verb set', () => {
  const p = parseArgs(['--plugin', 'git+https://x.invalid/p.git#v1', '--plugin=./local', '--source', '/a']);
  assert.deepEqual(p.flags.plugins, ['git+https://x.invalid/p.git#v1', './local']);
  assert.throws(() => parseArgs(['update', '--plugin', 'x']), UsageError);
  assert.deepEqual(parseArgs(['plugin']).plugin, { sub: 'list', args: [] });
  assert.deepEqual(parseArgs(['plugin', 'add', 'a', '@b/c', '--dir', '/d']).plugin, { sub: 'add', args: ['a', '@b/c'] });
  assert.equal(parseArgs(['plugin', 'add', 'a', '--dir', '/d']).flags.dir, '/d');
  assert.deepEqual(parseArgs(['plugin', 'remove', 'a']).plugin, { sub: 'remove', args: ['a'] });
  // The WHOLE verb set of the engine CLI (packages/shared/plugin-install/cli.js), with the
  // subcommand's own arguments handed on unchanged -- `key=value` pairs included, which this parser
  // does not interpret (the engine validates them against the plugin's declared schema).
  assert.deepEqual(PLUGIN_SUBCOMMANDS, ['add', 'remove', 'update', 'enable', 'disable', 'list', 'settings', 'catalog']);
  for (const sub of PLUGIN_SUBCOMMANDS) {
    const args = { add: ['a', 'b'], remove: ['a'], update: [], enable: ['a'], disable: ['a'], list: [], settings: ['voice', 'omiKey=x'], catalog: [] }[sub];
    assert.deepEqual(parseArgs(['plugin', sub, ...args]).plugin, { sub, args }, sub);
  }
  assert.deepEqual(parseArgs(['plugin', 'settings', 'voice']).plugin, { sub: 'settings', args: ['voice'] });
  assert.deepEqual(parseArgs(['plugin', 'settings', 'voice', 'omiKey=', 'owner=box']).plugin, { sub: 'settings', args: ['voice', 'omiKey=', 'owner=box'] });
  // `catalog` is a top-level flag here (never a positional), and the caller forwards it, so
  // `--json` reaches the engine CLI with the verb and the subcommand's argument list stays empty.
  const catalogJson = parseArgs(['plugin', 'catalog', '--json']);
  assert.deepEqual(catalogJson.plugin, { sub: 'catalog', args: [] });
  assert.equal(catalogJson.flags.json, true);
  for (const bad of [
    ['plugin', 'add'], ['plugin', 'remove'], ['plugin', 'remove', 'a', 'b'], ['plugin', 'frob'],
    ['plugin', 'list', 'x'], ['plugin', 'update', 'x'], ['plugin', 'catalog', 'x'],
    ['plugin', 'enable'], ['plugin', 'disable'], ['plugin', 'enable', 'a', 'b'],
    ['plugin', 'settings'],
  ]) {
    assert.throws(() => parseArgs(bad), UsageError, bad.join(' '));
  }
});

test('`migrate readopt --data <dir>` is a data-dir-only subcommand', () => {
  // It takes neither --from nor --home: it re-adopts exactly one directory the caller names.
  const p = parseArgs(['migrate', 'readopt', '--data', '/home/example/.memda/data', '--dry-run', '--json']);
  assert.equal(p.command, 'migrate');
  assert.equal(p.flags.readopt, true);
  assert.equal(p.flags.data, '/home/example/.memda/data');
  assert.equal(p.flags.dryRun, true);
  assert.equal(p.flags.json, true);
  assert.equal(parseArgs(['migrate', 'readopt', '--data=/d']).flags.data, '/d');
  // --data is readopt's own flag, and readopt is migrate's own subcommand.
  assert.throws(() => parseArgs(['migrate', 'readopt']), /readopt needs --data/);
  assert.throws(() => parseArgs(['migrate', 'readopt', '--data', '/d', '--from', '/a/.memda']), /takes --data only \(no --from\)/);
  assert.throws(() => parseArgs(['migrate', 'readopt', '--data', '/d', '--home', '/b']), /takes --data only \(no --home\)/);
  assert.throws(() => parseArgs(['migrate', 'readopt', '--data', '/d', '--rehearse']), /takes no --rehearse/);
  assert.throws(() => parseArgs(['migrate', 'readopt', '--data', '/d', '--apply']), /takes no --apply/);
  assert.throws(() => parseArgs(['migrate', 'readopt']), /needs --data/);
  for (const argv of [['migrate', '--data', '/d'], ['install', '--data', '/d'], ['--data', '/d']]) {
    assert.throws(() => parseArgs(argv), /--data is only for/, argv.join(' '));
  }
  assert.throws(() => parseArgs(['migrate', 'readopt', 'extra', '--data', '/d']), /takes no directory/);
  // `migrate` itself still takes no directory (the lift above must not have loosened that).
  assert.throws(() => parseArgs(['migrate', '/some/dir']), UsageError);
});

test('`migrate` takes --full-checks, only where delta mode is possible', () => {
  // `--full-checks` forces the FULL census + per-DB plan on a pass that could
  // otherwise run delta mode. It is legal only with `--sync` or `--apply --from-staged`.
  assert.equal(parseArgs(['migrate', '--sync', '--from', '/a/.memda', '--stage', '/s', '--full-checks']).flags.fullChecks, true);
  assert.equal(parseArgs(['migrate', '--sync', '--stage', '/s']).flags.fullChecks, undefined, 'no flag => no value');
  assert.equal(parseArgs(['migrate', '--apply', '--from-staged', '/s', '--full-checks']).flags.fullChecks, true);
  assert.equal(parseArgs(['migrate', '--apply', '--from-staged', '/s']).flags.fullChecks, undefined);
  // `--apply` WITHOUT `--from-staged` is refused, and so is a non-migrate command.
  assert.throws(() => parseArgs(['migrate', '--apply', '--full-checks']), /--full-checks is only for/);
  assert.throws(() => parseArgs(['migrate', '--full-checks']), /--full-checks is only for/);
  assert.throws(() => parseArgs(['start', '--full-checks']), /--full-checks is only for/);
  // It is a bare boolean: a value is a usage problem.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--full-checks=1']), /does not take a value/);
});

test('--render-whole is a `migrate --sync` database list (repeatable and comma-separated)', () => {
  // `--render-whole <db>[,<db>...]` names databases a --sync pass renders WHOLE when its page pass
  // proves a change. It takes a value, so a comma list parses to the array; the flag repeats too.
  assert.deepEqual(
    parseArgs(['migrate', '--sync', '--from', '/a/.memda', '--stage', '/s', '--render-whole', 'task-manager.db,telemetry.db']).flags.renderWhole,
    ['task-manager.db', 'telemetry.db'],
  );
  assert.deepEqual(
    parseArgs(['migrate', '--sync', '--stage', '/s', '--render-whole', 'a.db', '--render-whole', 'b.db,c.db']).flags.renderWhole,
    ['a.db', 'b.db', 'c.db'],
    'a repeated flag and a comma list flatten into one array',
  );
  assert.deepEqual(parseArgs(['migrate', '--sync', '--stage', '/s', '--render-whole=a.db']).flags.renderWhole, ['a.db'], 'the = spelling works');
  assert.equal(parseArgs(['migrate', '--sync', '--stage', '/s']).flags.renderWhole, undefined, 'no flag => no value');
  // It is `migrate --sync` only, refusing like --full-checks: no verb, another verb, or another command.
  for (const argv of [
    ['migrate', '--render-whole', 'a.db'],
    ['migrate', '--apply', '--render-whole', 'a.db'],
    ['start', '--render-whole', 'a.db'],
  ]) {
    assert.throws(() => parseArgs(argv), /--render-whole is only for `create-memda migrate --sync`/, argv.join(' '));
  }
  // A value of nothing but separators is a usage problem, not a silently-empty list.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--render-whole', ',']), /at least one database file name/);
  // It needs a value.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--render-whole']), /needs a value/);
});

test('--stage names a sync stage for `migrate --sync` and for `switch`', () => {
  // `migrate --sync` WRITES the stage; `switch --stage <dir>` READS its seal and runs the
  // staged-target apply. Both spellings, with and without `=`, take a value.
  assert.equal(parseArgs(['migrate', '--sync', '--from', '/a/.memda', '--stage', '/s']).flags.stage, '/s');
  assert.equal(parseArgs(['migrate', '--sync', '--stage=/s']).flags.stage, '/s');
  assert.equal(parseArgs(['switch', '--checkout', '/co', '--stage', '/s']).flags.stage, '/s');
  assert.equal(parseArgs(['switch', '--checkout', '/co', '--stage=/s']).flags.stage, '/s');
  // It is the stage's own flag: no other command takes it.
  for (const argv of [['install', '--stage', '/s'], ['start', '--stage', '/s'], ['repoint-agents', '--stage', '/s'], ['--stage', '/s']]) {
    assert.throws(() => parseArgs(argv), /--stage is only for/, argv.join(' '));
  }
});

test('--memda-app [<bundle path>] is `service` only, with an optional value', () => {
  // The bare flag means the default bundle; a value names another. The `=` and the `-`-prefixed-next
  // spellings both work, and `--memda-app=` (empty) is the bare flag again.
  assert.equal(parseArgs(['service', '--checkout', '/co', '--memda-app']).flags.memdaApp, true);
  assert.equal(parseArgs(['service', '--checkout', '/co', '--memda-app=', '--json']).flags.memdaApp, true);
  assert.equal(parseArgs(['service', '--checkout', '/co', '--memda-app', '/Applications/Memda.app']).flags.memdaApp, '/Applications/Memda.app');
  assert.equal(parseArgs(['service', '--checkout', '/co', '--memda-app=/x/Memda.app']).flags.memdaApp, '/x/Memda.app');
  // A following flag is NOT eaten as the value.
  const p = parseArgs(['service', '--checkout', '/co', '--memda-app', '--dry-run']);
  assert.equal(p.flags.memdaApp, true);
  assert.equal(p.flags.dryRun, true);
  assert.equal(parseArgs(['service', '--checkout', '/co']).flags.memdaApp, undefined);
  // It is the `service` command's own flag.
  for (const argv of [['install', '--memda-app'], ['switch', '--checkout', '/co', '--memda-app'], ['--memda-app']]) {
    assert.throws(() => parseArgs(argv), /--memda-app is only for `create-memda service`/, argv.join(' '));
  }
  // `service` still needs its checkout.
  assert.throws(() => parseArgs(['service', '--memda-app']), /service needs --checkout/);
});

test('--build-memda-app implies --memda-app and is `service` only', () => {
  const p = parseArgs(['service', '--checkout', '/co', '--build-memda-app']);
  assert.equal(p.flags.buildMemdaApp, true);
  assert.equal(p.flags.memdaApp, true, 'it implies the app launcher');
  // An explicit bundle path survives alongside the build flag.
  assert.equal(parseArgs(['service', '--checkout', '/co', '--build-memda-app', '--memda-app', '/x/Memda.app']).flags.memdaApp, '/x/Memda.app');
  assert.equal(parseArgs(['service', '--checkout', '/co']).flags.buildMemdaApp, undefined);
  for (const argv of [['install', '--build-memda-app'], ['status', '--build-memda-app']]) {
    assert.throws(() => parseArgs(argv), /--build-memda-app is only for `create-memda service`/, argv.join(' '));
  }
  // Both are bare booleans (the value-carrying one is --memda-app alone).
  assert.throws(() => parseArgs(['service', '--checkout', '/co', '--build-memda-app=1']), /does not take a value/);
});

test('--until-idle, --interval-s and --max-passes are `migrate --sync` only', () => {
  // The repeat loop and its two knobs. `--until-idle` runs passes until two in a row report
  // nothing to sync; `--interval-s` is the wait between them (0 allowed) and `--max-passes` the ceiling.
  const ok = parseArgs(['migrate', '--sync', '--from', '/a/.memda', '--stage', '/s', '--until-idle', '--interval-s', '0', '--max-passes', '72']);
  assert.equal(ok.flags.verb, 'sync');
  assert.equal(ok.flags.untilIdle, true);
  assert.equal(ok.flags.intervalS, 0, '0 is allowed: the passes run back to back');
  assert.equal(ok.flags.maxPasses, 72);
  const bare = parseArgs(['migrate', '--sync', '--stage', '/s', '--until-idle']);
  assert.equal(bare.flags.untilIdle, true);
  assert.equal(bare.flags.intervalS, undefined, 'no flag => no value (converge.js applies 300 s)');
  assert.equal(bare.flags.maxPasses, undefined, 'no flag => no value (converge.js applies 48)');
  // Each is refused outside `migrate --sync`: no verb, another verb, or another command.
  for (const argv of [
    ['migrate', '--until-idle'],
    ['start', '--until-idle'],
    ['migrate', '--apply', '--until-idle'],
    ['migrate', '--apply', '--interval-s', '5'],
    ['switch', '--checkout', '/co', '--max-passes', '5'],
  ]) {
    assert.throws(() => parseArgs(argv), /is only for `create-memda migrate --sync`/, argv.join(' '));
  }
  // `--until-idle` cannot ride `--final`: a `--final` pass reads the stopped source in place and never
  // converges, so the loop would only ever run to its ceiling.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--final', '--until-idle']), /cannot be combined with --final/);
  // Values: a non-negative number of seconds and a positive whole pass count.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--interval-s', 'lots']), /non-negative number/);
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--interval-s', '-1']), /non-negative number/);
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--max-passes', '0']), /positive whole number/);
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--max-passes', 'lots']), /positive whole number/);
  // A bare boolean takes no value.
  assert.throws(() => parseArgs(['migrate', '--sync', '--stage', '/s', '--until-idle=1']), /does not take a value/);
});

test('--node-bin and --verify-timeout-ms are `switch` only, and the timeout is a whole count', () => {
  // The absolute node the switch's service unit/plist must name; the health budget, a
  // non-negative whole number of milliseconds (the value is passed through untouched).
  const ok = parseArgs(['switch', '--checkout', '/co', '--node-bin', '/opt/pinned-node/bin/node', '--verify-timeout-ms', '600000']);
  assert.equal(ok.command, 'switch');
  assert.equal(ok.flags.nodeBin, '/opt/pinned-node/bin/node');
  assert.equal(ok.flags.verifyTimeoutMs, 600000, 'the = / space forms both arrive as a number');
  assert.equal(parseArgs(['switch', '--checkout', '/co', '--verify-timeout-ms=0']).flags.verifyTimeoutMs, 0, '0 is allowed (poll once)');
  assert.equal(parseArgs(['switch', '--checkout', '/co']).flags.nodeBin, undefined, 'unnamed => no value');

  // Both are refused outside `switch`: another command, or no command at all.
  for (const argv of [
    ['migrate', '--node-bin', '/opt/pinned-node/bin/node'],
    ['migrate', '--verify-timeout-ms', '1000'],
    ['start', '--node-bin', '/opt/pinned-node/bin/node'],
    ['service', '--verify-timeout-ms', '1000'],
    ['--node-bin', '/opt/pinned-node/bin/node'],
  ]) {
    assert.throws(() => parseArgs(argv), /is only for `create-memda switch`/, argv.join(' '));
  }
  // The timeout is a non-negative whole number of milliseconds; a bare boolean takes no value.
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--verify-timeout-ms', 'soon']), /non-negative whole number of milliseconds/);
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--verify-timeout-ms', '1.5']), /non-negative whole number of milliseconds/);
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--verify-timeout-ms', '-1']), /non-negative whole number of milliseconds/);
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--node-bin']), /needs a value/);
});
