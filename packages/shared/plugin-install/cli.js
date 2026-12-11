#!/usr/bin/env node
'use strict';

// The core plugin-install CLI.
// Both installers (the thin packages/installer/ and the published packages/installer/) delegate
// here, so a plugin is checked, installed and configured by the ONE engine version-matched to the
// host that will load it. Exit 0 ok; 1 refused/failed (message + machine code on stderr, `--json`
// prints `{ ok, results }` on stdout instead); 2 for a usage error. Contains NO install or check
// logic: it is argv plus exit codes over index.js, so nothing here can drift from the engine.
//
// Adds the `catalog` verb: the configured catalogs, grouped by audience, with the
// unreadable ones as `warning:` lines and exit 0 — a catalog is discovery, so a dead source is not a
// failure. `--json` prints `{ ok, entries, sources }` for it instead of `{ ok, results }`.
//
// Adds `pack <dir> [--out <dir>]`: the engine refuses a package that is not installable
// as an artifact (`not_a_plugin`, the host's manifest code, `settings_invalid`, `file_dependency`,
// `core_native_dependency`) and otherwise writes the tarball; exit 0 ok, 1 refused, 2 usage. It is
// the only verb that takes no `--root` — it reads one directory and writes one file.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const engine = require('./index');
// The audience order the catalog groups by (owner, company, public) — one truth, in the
// module that validates the value.
const { AUDIENCES: CATALOG_AUDIENCES } = require('./catalog');
// The trust tiers `--trust` accepts — one truth, in the module that defines them.
const { TRUST_TIERS } = require('./trust');

// The ONE spelling of an approved lifecycle-script identity — `<name>@<version>`, scoped
// names included (`@scope/pkg@1.0.0`). The engine matches `allowScripts` entries by string equality
// against what `npm pack` resolved, so a value that is not this shape can never approve anything and
// is a usage error here rather than a silent no-op.
const SCRIPT_IDENTITY_RE = /^(?:@[^/@\s]+\/)?[^@/\s]+@[^@\s]+$/;

const USAGE = `usage: node packages/shared/plugin-install/cli.js <add|remove|update|enable|disable|list|settings|catalog|pack|link|unlink> [args] --root <root> [--json] [--yes] [--trust <tier>] [--allow-scripts <name@version>]

  add <spec>...    install plugins (a git URL with #tag, a registry name, or a local path).
                   A git spec must be PINNED (a tag or a commit sha) or it is refused
  remove <target>  remove a recorded plugin by package name, spec or declared id
  update           re-pack and re-install every recorded plugin
  enable/disable <name>  edit \`pluginsDisabled\` (files only: works with the service down)
  list             show the recorded plugins (with the trust tier each was installed under)
  settings <id> [key=value ...]  show the declared settings (a secret only "set"/"not set"),
                   or write them — \`key=\` with no value deletes the key
  catalog          show the configured plugin catalogs (core + \`pluginCatalogs\`), grouped by
                   audience and marking what is already installed; a source that cannot be read is
                   a "warning:" line, and the exit code stays 0
  pack <dir>       build the installable tarball for a plugin directory: refuse it unless its
                   manifest is compatible, it declares no unbundled \`file:\`/\`link:\` dependency and
                   it depends on no core native module, then \`npm pack\`. Needs no --root
  link <dir>       dev-link a plugin CHECKOUT: run the host's own manifest check on <dir> and record
                   \`devOverrides[<id>] = realpath(<dir>)\` in the host config. The manifest pin is not
                   touched; restart the service for the host to pick it up
  unlink <id>      remove a dev link (an unknown id is refused and nothing is written); restart after

  --root <dir>     the install root (holds plugins/, source/, data/); not needed by \`pack\`
  --out <dir>      pack only: where to write the tarball (default: the working directory)
  --json           print { ok, results } on stdout instead of human text (\`catalog\` prints
                   { ok, entries, sources })
  --trust <tier>   add only: owner | pinned | verified (default: pinned). pinned requires a resolved
                   integrity hash; verified also runs \`npm audit signatures\` after the install
  --yes            acknowledge that a plugin runs arbitrary code with your privileges; the
                   installers print the warning themselves and pass it on the user's behalf.
                   It does NOT approve the plugin's install scripts: \`npm pack\` and \`npm install\`
                   always run with --ignore-scripts, and a plugin that declares preinstall/install/
                   postinstall (or ships a binding.gyp) is installed files-only until its exact
                   identity is approved with --allow-scripts <name@version>
  --allow-scripts <name@version>  run that identity's install scripts (repeatable; add/update only).
                   The identity is exactly the <name>@<version> the plugin resolves to, as shown by
                   the warning; a version change needs a new approval`;

// The real side effects: `run` captures output (npm pack --json, tar, the plugin host's status),
// `runLive` gives the child the terminal (npm install, so the user sees the progress bar).
function realDeps(json) {
  const text = (stream, message) => stream.write(`${message}\n`);
  return {
    fs,
    env: process.env,
    cwd: process.cwd(),
    execPath: process.execPath,
    now: () => Date.now(),
    // In --json mode stdout is the machine-readable document, so human text goes to stderr.
    log: (m) => text(json ? process.stderr : process.stdout, m),
    warn: (m) => text(process.stderr, m),
    run: (cmd, args, opts = {}) => {
      const r = childProcess.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
      return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
    },
    runLive: (cmd, args, opts = {}) => {
      const r = childProcess.spawnSync(cmd, args, { stdio: 'inherit', ...opts });
      return { status: r.error ? 127 : r.status, error: r.error };
    },
  };
}

function parseArgv(argv) {
  const out = { command: null, args: [], root: null, out: null, json: false, yes: false, allowScripts: [], trust: null };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    // The trust tier for `add`. Validated below against the one tier list.
    else if (arg === '--trust') {
      i += 1;
      if (i >= argv.length || String(argv[i]).startsWith('-')) return { error: `--trust needs a tier (${TRUST_TIERS.join('|')})` };
      out.trust = argv[i];
    }
    else if (arg.startsWith('--trust=')) {
      const value = arg.slice('--trust='.length);
      if (!value) return { error: `--trust needs a tier (${TRUST_TIERS.join('|')})` };
      out.trust = value;
    }
    // The trust acknowledgement. Both installers print the warning line themselves and pass
    // this on the user's behalf; a direct caller states it explicitly.
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    // The lifecycle-script approval. `--yes` is NOT one -- running a plugin's install
    // scripts is its own, per-identity decision, so it takes its own flag (repeatable).
    else if (arg === '--allow-scripts') {
      i += 1;
      if (i >= argv.length || String(argv[i]).startsWith('-')) return { error: '--allow-scripts needs <name@version>' };
      out.allowScripts.push(argv[i]);
    }
    else if (arg.startsWith('--allow-scripts=')) {
      const value = arg.slice('--allow-scripts='.length);
      if (!value) return { error: '--allow-scripts needs <name@version>' };
      out.allowScripts.push(value);
    }
    else if (arg === '--root') { i += 1; out.root = argv[i]; }
    else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length);
    // Where `pack` writes the tarball. Only meaningful with that verb (validated below).
    else if (arg === '--out') { i += 1; out.out = i < argv.length ? argv[i] : ''; }
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length);
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('-')) return { error: `unknown option ${arg}` };
    else rest.push(arg);
  }
  [out.command] = rest;
  out.args = rest.slice(1);
  if (out.help) return out;
  if (!out.command) return { error: 'no command given' };
  if (!['add', 'remove', 'update', 'enable', 'disable', 'list', 'settings', 'catalog', 'pack', 'link', 'unlink'].includes(out.command)) return { error: `unknown command ${out.command}` };
  // An approval is an INSTALL decision, so it is only meaningful for the two verbs that
  // install — and it must name exactly `<name>@<version>` (a typo'd identity would silently approve
  // nothing, which is worse than a refusal).
  if (out.allowScripts.length && out.command !== 'add' && out.command !== 'update') {
    return { error: `--allow-scripts is only for add and update (got ${out.command})` };
  }
  const badIdentity = out.allowScripts.find((value) => !SCRIPT_IDENTITY_RE.test(String(value)));
  if (badIdentity !== undefined) return { error: `--allow-scripts needs <name@version> (got ${JSON.stringify(badIdentity)})` };
  // The trust tier is an INSTALL decision too, so it travels only with `add` and must name a
  // tier the engine implements (a typo would otherwise silently install under the default).
  if (out.trust !== null && out.command !== 'add') return { error: `--trust is only for add (got ${out.command})` };
  if (out.trust !== null && !TRUST_TIERS.includes(out.trust)) {
    return { error: `--trust must be one of ${TRUST_TIERS.join(', ')} (got ${JSON.stringify(out.trust)})` };
  }
  // `pack` reads the plugin directory it is given and writes a tarball; it never
  // touches a plugin home, so it is the one verb that needs no `--root`.
  if (out.command === 'pack') {
    if (out.args.length !== 1) return { error: 'pack needs exactly one plugin directory' };
    if (out.out !== null && (!out.out || out.out.startsWith('-'))) return { error: '--out needs a directory' };
    return out;
  }
  if (out.out !== null) return { error: '--out is only for pack' };
  if (!out.root) return { error: '--root <install root> is required' };
  if (out.command === 'add' && out.args.length === 0) return { error: 'add needs at least one spec' };
  if (out.command === 'remove' && out.args.length !== 1) return { error: 'remove needs exactly one plugin name or spec' };
  if ((out.command === 'update' || out.command === 'list' || out.command === 'catalog') && out.args.length) return { error: `${out.command} takes no arguments` };
  if ((out.command === 'enable' || out.command === 'disable') && out.args.length !== 1) return { error: `${out.command} needs exactly one package name` };
  if (out.command === 'link' && out.args.length !== 1) return { error: 'link needs exactly one plugin directory' };
  if (out.command === 'unlink' && out.args.length !== 1) return { error: 'unlink needs exactly one plugin id' };
  if (out.command === 'settings') {
    if (out.args.length === 0) return { error: 'settings needs a plugin id' };
    const bad = out.args.slice(1).find((arg) => !arg.includes('='));
    if (bad) return { error: `settings takes key=value pairs (got ${JSON.stringify(bad)})` };
  }
  return out;
}

// Every failed/refused entry is reported with the machine code the caller can switch on.
function failureLine(entry) {
  return `${entry.spec || entry.name}: ${entry.error}${entry.code ? ` (${entry.code})` : ''}`;
}

// An entry whose manifest declares install scripts that were NOT run is shown with the
// SCRIPT TEXT, so the operator reads exactly what an approval would execute before giving one. This
// IS the CLI's confirmation step: nothing runs until the caller states `--allow-scripts
// <name@version>` (`--yes` only acknowledges the trust statement and never approves scripts).
function reportPendingScripts(deps, entries) {
  for (const entry of entries || []) {
    if (!entry || entry.status !== 'installed' || entry.scriptsApproved === true) continue;
    const scripts = entry.scripts && typeof entry.scripts === 'object' ? entry.scripts : {};
    const names = Object.keys(scripts);
    if (names.length === 0 && entry.bindingGyp !== true) continue;
    const identity = entry.version ? `${entry.name}@${entry.version}` : entry.name;
    deps.warn(`${identity} declares install scripts that were NOT run. An approval runs exactly this:`);
    for (const name of names) deps.warn(`  ${name}: ${scripts[name]}`);
    if (entry.bindingGyp === true) deps.warn('  install: npm runs `node-gyp rebuild` for this package\'s binding.gyp');
    deps.warn(`  approve with \`--allow-scripts ${identity}\` (--yes does NOT approve scripts)`);
  }
}

async function dispatch(deps, layout, { command, args, yes, out, allowScripts, trust }) {
  if (command === 'pack') return packCommand(deps, args[0], out);
  if (command === 'catalog') return catalogCommand(deps, layout);
  if (command === 'link') {
    const result = engine.linkPlugin(deps, { layout, dir: args[0] });
    deps.log(`Linked ${result.id} -> ${result.dir}`);
    deps.log(`dev link recorded in ${result.configPath}; restart the CTM service (and reload open app pages) for the host to pick it up`);
    return { results: [result], ok: true };
  }
  if (command === 'unlink') {
    const result = engine.unlinkPlugin(deps, { layout, id: args[0] });
    deps.log(`Unlinked ${result.id} from ${result.configPath}; restart the CTM service for the host to stop using the checkout`);
    return { results: [result], ok: true };
  }
  if (command === 'add') {
    // `--yes` is the CLI's explicit trust acknowledgement. It is the caller's statement, so it
    // is passed through as `acknowledgeRisk` -- the installers print packages/installer/README.md's warning
    // line first and pass it on the user's behalf, exactly as the UI sends `acknowledgeRisk: true`.
    // `--yes` says nothing about install SCRIPTS: those are the caller's separate
    // `--allow-scripts <name@version>` statement and nothing else. `--trust` is a third,
    // separate statement about the artifact, defaulting to `pinned`.
    const results = engine.addPlugins(deps, { layout, specs: args, acknowledgeRisk: yes === true, allowScripts, trust });
    reportPendingScripts(deps, results);
    return { results, ok: results.every((e) => e.status === 'installed') };
  }
  if (command === 'update') {
    const before = engine.listPlugins(layout, deps.fs);
    const results = engine.updatePlugins(deps, { layout, allowScripts });
    reportPendingScripts(deps, results);
    const summary = engine.updateSummary(results, before);
    deps.log(`updated ${summary.updated.length}, unchanged ${summary.unchanged.length}, failed ${summary.failed.length}`);
    return { results, summary, ok: summary.failed.length === 0 };
  }
  if (command === 'remove') {
    const entry = engine.removePlugin(deps, { layout, target: args[0] });
    deps.log(`Removed plugin ${entry.name || entry.spec}. Restart to unload it.`);
    return { results: [entry], ok: true };
  }
  if (command === 'enable' || command === 'disable') {
    const enabled = command === 'enable';
    const result = engine.setEnabled(deps, { layout, name: args[0], enabled });
    deps.log(`${enabled ? 'Enabled' : 'Disabled'} ${result.name}. Restart to apply.`);
    return { results: [result], ok: true };
  }
  if (command === 'settings') return settingsCommand(deps, layout, args);
  const results = engine.listPlugins(layout, deps.fs);
  deps.log(engine.formatPluginList(results));
  return { results, ok: true };
}

// Build the installable tarball for a plugin directory (the engine refuses anything
// that cannot be installed on another machine, with a machine code). No layout and no `--root`: the
// verb reads the directory it was given and writes one file, so it is safe to run against a checkout
// or a source tree.
function packCommand(deps, dir, outDir) {
  const result = engine.pack(deps, { dir, outDir: outDir || deps.cwd });
  deps.log(`packed ${result.name}@${result.version}`);
  deps.log(`tarball: ${result.tarball}`);
  if (result.integrity) deps.log(`integrity: ${result.integrity}`);
  if (result.bundled.length) deps.log(`bundled: ${result.bundled.join(', ')}`);
  return { results: [result], ok: true };
}

// The configured catalogs (core first, then `pluginCatalogs`), grouped by audience and
// marking what is already installed. A source that could not be read, parsed or fetched is reported
// as a `warning:` line — and the run still exits 0: a catalog is discovery, so one dead URL must not
// make `plugin catalog` a failure.
async function catalogCommand(deps, layout) {
  const { entries, sources } = await engine.catalog(deps, { layout });
  for (const audience of CATALOG_AUDIENCES) {
    deps.log(`${audience}:`);
    const group = entries.filter((entry) => entry.audience === audience);
    if (group.length === 0) deps.log('  (none)');
    for (const entry of group) deps.log(`  ${entry.installed ? 'installed' : 'available'}  ${entry.name}  ${entry.spec}`);
  }
  for (const source of sources) {
    // The engine's warn rows already carry `level: 'warn'`; the prefix is the CLI's, so the line is
    // recognisable in a terminal and greppable in a log.
    if (source && source.ok === false) deps.warn(`warning: [${source.origin}] ${source.message}`);
  }
  return { results: entries, sources, ok: true, json: { ok: true, entries, sources } };
}

// `settings <id>` lists the declared settings (`key: <value>`, a secret only ever `set`/`not set`);
// `settings <id> key=value ...` writes them. A value is coerced to the declared type so the schema
// stays the single source of truth, and `key=` (nothing after the `=`) deletes the key.
function settingsCommand(deps, layout, args) {
  const [id, ...pairs] = args;
  const { schema, values } = engine.getSettings(deps, { layout, id });
  if (pairs.length === 0) {
    for (const key of Object.keys(schema)) {
      const value = values[key];
      if (value && typeof value === 'object' && typeof value.set === 'boolean') deps.log(`${key}: ${value.set ? 'set' : 'not set'}`);
      else deps.log(`${key}: ${value === undefined ? '(unset)' : JSON.stringify(value)}`);
    }
    return { results: [{ id, settings: values }], ok: true };
  }
  const write = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const key = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    write[key] = raw === '' ? null : coerceSetting(schema[key], raw);
  }
  const { saved } = engine.setSettings(deps, { layout, id, values: write });
  for (const key of saved) {
    const secret = Boolean(schema[key] && schema[key].secret === true);
    deps.log(`${key}: ${write[key] === null ? 'deleted' : (secret ? 'set' : JSON.stringify(write[key]))}`);
  }
  return { results: [{ id, saved }], ok: true };
}

// A command-line value is a string; the schema says what it has to be. A value that cannot be the
// declared type is passed through unchanged so `setSettings` refuses it, naming the key.
function coerceSetting(declaration, raw) {
  const type = declaration && declaration.type;
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  }
  if (type === 'number') {
    const value = Number(raw);
    return Number.isFinite(value) ? value : raw;
  }
  return raw;
}

// Returns the process exit code (0 ok, 1 refused/failed, 2 usage). Never rejects.
async function main(argv = process.argv.slice(2), overrides = {}) {
  const parsed = parseArgv(argv);
  if (parsed.error || parsed.help) {
    process.stderr.write(`${parsed.error ? `${parsed.error}\n\n` : ''}${USAGE}\n`);
    return parsed.error ? 2 : 0;
  }
  const deps = { ...realDeps(parsed.json), ...overrides };
  // `pack` is the one verb that needs no install root (it never touches a plugin home), so the
  // layout is built only when one was given.
  const root = parsed.root ? path.resolve(deps.cwd, parsed.root) : null;
  const layout = root ? { root, pluginsDir: path.join(root, 'plugins'), source: path.join(root, 'source') } : null;
  let outcome;
  try {
    outcome = await dispatch(deps, layout, parsed);
  } catch (e) {
    const code = e && e.code ? ` (${e.code})` : '';
    process.stderr.write(`${(e && e.message) || e}${code}\n`);
    if (parsed.json) process.stdout.write(`${JSON.stringify({ ok: false, results: [], code: (e && e.code) || null, message: (e && e.message) || String(e) })}\n`);
    return 1;
  }
  // `catalog` prints its own document (`{ ok, entries, sources }`); every other verb prints the
  // engine's `{ ok, results }`.
  if (parsed.json) {
    const payload = outcome.json !== undefined ? outcome.json : { ok: outcome.ok, results: outcome.results };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }
  if (!outcome.ok) {
    for (const entry of outcome.results) {
      if (entry.status !== 'installed') process.stderr.write(`${failureLine(entry)}\n`);
    }
  }
  return outcome.ok ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${(error && error.message) || error}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, parseArgv };
