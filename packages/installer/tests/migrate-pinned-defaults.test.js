'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');
// @test-inputs: ../lib/migrate/pinned-defaults.js

// The pinned legacy defaults.
// This build changed two DEFAULTS (usage telemetry, remote feedback), so a migrated owner
// would silently lose behaviour they had: the migrator writes the legacy install's EFFECTIVE value of
// each into the target `.env` as an EXPLICIT setting, tagged with where the value came from
// (`explicit` / `legacy-overlay` / `legacy-default` / `assumed-default`).
//
// The migrator carries NO endpoint of its own: a built-in default URL is read as TEXT out of the
// legacy checkout (`packages/agent/telemetry.js`, the remote-feedback client), and the host such a URL names
// is only written when the run maps it with `--host-map <oldHost>=<newHost>`. These tests therefore
// build FAKE legacy checkouts whose fake default URLs point at a reserved host (`.invalid`, RFC 2606),
// and no real hosted host literal appears anywhere in this file.
//
// Fake HOMEs live in a temp dir (never a real ~/.memda) and the export brand pair is injected through
// the run's `brand` option, exactly as tests/migrate-cli.test.js does, so the MEMDA_* -> MEMDA_* name
// map is exercised in tools as well as after the export renames this file's text. Every scenario runs
// under BOTH pairs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const {
  parseHostMap, normalizeHostMaps, urlHost, splitUrl, defaultUrlFromSource, findFileByName,
  readLegacyTreeTelemetryUrl, readLegacyTreeFeedbackUrl,
} = require('../lib/migrate/pinned-defaults');
const { parseArgs, UsageError } = require('../lib/args');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');

// brand.js CURRENT as the oss export leaves it (the export's renameText:
// Memda x5, MEMDA x3, memda x4, position-aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The two brand pairs every scenario runs under: the identity (tools, where brand.js CURRENT equals
// LEGACY) and the export's memda -> memda map, injected.
const PAIRS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

// The legacy install's own product directory (`packages/agent/`) and the manifest/overlay id of the telemetry
// flag (`memda_memda_telemetry`), taken from brand.js so they stay the legacy spellings in both trees:
// the tree the migrator reads is a LEGACY checkout, whose files spell these the legacy way in every
// build, so a literal here would stop matching once the export renamed this file's text.
const LEGACY_PRODUCT_DIR = LEGACY.spellings[8];
const FLAG_ID = `${LEGACY.spellings[11]}_${LEGACY.spellings[11]}_telemetry`;
// The env names the legacy checkout's own source spells around its built-in endpoints: the migrator
// reads them out of the tree at run time, so they must stay legacy-spelled here too.
const LEGACY_TELEMETRY_URL = `${LEGACY.spellings[11].toUpperCase()}_TELEMETRY_URL`;
const LEGACY_FEEDBACK_URL = `${LEGACY.spellings[11].toUpperCase()}_FEEDBACK_URL`;
// CTM's packaging directory, spelled in parts for the same reason: the migrator finds the feedback
// client by BASENAME, so the fixture may place it anywhere layout-plausible, and a repo-root path
// literal here would be rewritten by the export's path-literal stage.
const CTM_DIR = ['coding-task', 'manager'].join('-');

// The fake default URLs the fixture checkouts declare. `.invalid` is reserved and never resolves, and
// the migrator only ever rewrites the HOST of a source-(b) URL, index by index.
const FAKE_HOST = 'ingest.example.invalid';
const MAPPED_HOST = 'telemetry.example.invalid';
const FAKE_TELEMETRY_URL = `https://${FAKE_HOST}/api/telemetry/ingest`;
const FAKE_FEEDBACK_URL = `https://${FAKE_HOST}/api/feedback/submit`;
const HOST_MAP = `${FAKE_HOST}=${MAPPED_HOST}`;
const MAPPED_TELEMETRY_URL = `https://${MAPPED_HOST}/api/telemetry/ingest`;
const MAPPED_FEEDBACK_URL = `https://${MAPPED_HOST}/api/feedback/submit`;
// A pair that matches nothing the fixture declares: the migrator must not rewrite an explicit legacy
// value, nor a host nobody named.
const UNRELATED_HOST_MAP = 'other.example.invalid=elsewhere.example.invalid';

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// Every assignment of a `.env`, in file order: `{ key: value }` with the value unquoted. Kept local
// so the test reads the file the way an operator would.
function readDotenv(file) {
  const out = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r\n|\n|\r/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const quote = m[2][0];
    const value = m[2].length >= 2 && (quote === '"' || quote === "'") && m[2].endsWith(quote) ? m[2].slice(1, -1) : m[2];
    if (!out.has(m[1])) out.set(m[1], value);
  }
  return out;
}

// A legacy checkout's `packages/agent/telemetry.js`, shaped like the real one: an earlier statement whose own
// URL literal must not be mistaken for the built-in default.
const telemetrySource = (url) => `'use strict';\n\n`
  + `const OTHER_ENDPOINT = process.env.MEMDA_OTHER_URL || 'https://ignored.example.invalid/nope';\n`
  + `const TELEMETRY_ENDPOINT = process.env.${LEGACY_TELEMETRY_URL} || '${url}';\n\n`
  + 'module.exports = { TELEMETRY_ENDPOINT };\n';

// A legacy checkout's remote-feedback client, shaped like the real one: the feedback default is the
// third alternative of one statement, and a telemetry default follows it.
const feedbackSource = (url) => `'use strict';\n\n`
  + 'const DEFAULT_FEEDBACK_URL = process.env.CTM_FEEDBACK_URL\n'
  + `  || process.env.${LEGACY_FEEDBACK_URL}\n`
  + `  || '${url}';\n\n`
  + 'const DEFAULT_TELEMETRY_URL = process.env.CTM_TELEMETRY_URL\n'
  + `  || process.env.${LEGACY_TELEMETRY_URL}\n`
  + "  || 'https://ignored.example.invalid/nope';\n\n"
  + 'module.exports = { DEFAULT_FEEDBACK_URL, DEFAULT_TELEMETRY_URL };\n';

// The legacy install's own checkout, as `--legacy-source` takes it: the product directory, a
// package.json (what makes it recognizable) and, by default, both source files that declare a
// built-in endpoint. `telemetryUrl: null` / `feedbackUrl: null` leave that file out -- a checkout too
// old to carry it.
function legacyTree(base, { overlay = null, manifestDefault = null, telemetryUrl = FAKE_TELEMETRY_URL, feedbackUrl = FAKE_FEEDBACK_URL } = {}) {
  const dir = path.join(base, 'legacy-repo');
  write(path.join(dir, LEGACY_PRODUCT_DIR, 'package.json'), '{ "name": "legacy" }\n');
  if (overlay) write(path.join(dir, LEGACY_PRODUCT_DIR, 'lib', 'feature-defaults.owner.json'), `${JSON.stringify(overlay, null, 2)}\n`);
  if (manifestDefault !== null) {
    write(path.join(dir, LEGACY_PRODUCT_DIR, 'lib', 'feature-manifest.js'),
      `'use strict';\nmodule.exports = [\n  // a neighbour entry, so the reader cannot just take the first defaultOn it finds\n  { id: "${FLAG_ID}_other", env: "MEMDA_TELEMETRY_OTHER", defaultOn: true },\n  { id: "${FLAG_ID}", env: "MEMDA_TELEMETRY", defaultOn: ${manifestDefault} },\n];\n`);
  }
  if (telemetryUrl !== null) write(path.join(dir, LEGACY_PRODUCT_DIR, 'telemetry.js'), telemetrySource(telemetryUrl));
  if (feedbackUrl !== null) write(path.join(dir, CTM_DIR, 'lib', 'remote-feedback-client.js'), feedbackSource(feedbackUrl));
  return dir;
}

// A fake legacy install: <base>/alice/.memda (home entries + data/) and <base>/bob as the new HOME.
// `env` is the legacy data dir's `.env` (null: the legacy install had none).
function fixture(t, { env = null } = {}) {
  const base = tmpDir(t, 'migrate-pins-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), '{\n  "port": 3456\n}\n');
  write(path.join(dataDir, 'usage-journals', '2026.jsonl'), '{"t":1}\n');
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  if (env !== null) write(path.join(dataDir, '.env'), env);
  return { base, from: sourceRoot, home: toHome, dataDir, sourceRoot };
}

const setting = (result, name) => result.pinnedDefaults.find((item) => item.setting === name);

// The apply-only system seams, faked: the pins' verify rule is what these tests are about, and a test
// never reaches the real integrations module or service layer. `service`/`exec` default to the
// sandbox's recording stubs, so only the integrations plan/apply contract has to exist here.
const FAKE_INTEGRATIONS = Object.freeze({
  planIntegrations: () => ({ items: [], refusals: [] }),
  applyIntegrations: () => ({ applied: [], backedUp: [] }),
});

// A non-sandbox `--apply` must never reach the machine's real service layer or a real command runner
// from a test, so both are injected. The fixture's target has no checkout, so the service step records
// the skip and `startService` is not even called.
const FAKE_SERVICE = Object.freeze({ startService: async () => ({ running: true, pid: 4242, port: 1 }) });
// The quiesce step's down-check reads the supervisor through this same seam:
// `launchctl print` exits 0 for a LOADED job and `systemctl --user is-active` prints 'active' only
// while the unit runs, so the fixture models a STOPPED job -- not loaded on darwin, `inactive` on
// linux. A blanket `{ status: 0 }` reads as "still running" on darwin and refuses the apply.
const FAKE_EXEC = (file, args = []) => {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};
const targetEnv = (home, current) => path.join(home, current.homeDirName, 'data', '.env');
const targetRoot = (home, current) => path.join(home, current.homeDirName);

async function migrate(t, home, brand, extra = {}) {
  const result = await runMigrate({ from: home.from, home: home.home, brand, log: () => {}, ...extra });
  assert.equal(result.exitCode, 0, `the run must succeed: ${JSON.stringify(result.refusals)}`);
  return result;
}

// A real `--apply`: the host map, the integrations module and the service/exec seams are all injected,
// so the run never touches this machine.
const applyOptions = (home, brand, extra = {}) => ({
  from: home.from,
  home: home.home,
  brand,
  verb: 'apply',
  homedir: home.home,
  integrations: FAKE_INTEGRATIONS,
  service: FAKE_SERVICE,
  serviceDeps: {},
  exec: FAKE_EXEC,
  log: () => {},
  ...stoppedCheckout(path.dirname(home.home)),
  ...extra,
});

for (const { label, brand } of PAIRS) {
  const maps = createMaps({ legacy: brand.legacy, current: brand.current });
  // The env names this build reads and writes, resolved through the same map the run uses: the
  // identity in tools, MEMDA_* -> MEMDA_* in the export.
  const NAME = (current) => maps.mapName(current);

  test(`[${label}] a legacy env without the telemetry flag + an owner overlay that sets it on pins the flag and the tree's endpoint through the host map (legacy-overlay)`, async (t) => {
    const home = fixture(t, { env: 'PORT=3456\nMEMDA_API_TOKEN="s"\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true } });
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    // The endpoint is the legacy checkout's own default with the host the operator named, and nothing
    // else moved.
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), MAPPED_TELEMETRY_URL);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'legacy-overlay');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, '1');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').wroteTo, targetEnv(home.home, brand.current));
    assert.equal(result.telemetryEndpoint, MAPPED_TELEMETRY_URL);
    assert.equal(result.legacySource.via, 'flag');
    assert.deepEqual(result.hostMaps, [{ from: FAKE_HOST, to: MAPPED_HOST }]);
  });

  test(`[${label}] an explicit telemetry flag off pins nothing for telemetry (explicit)`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_TELEMETRY=0\n' });
    const result = await migrate(t, home, brand);

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '0'); // the legacy line itself is carried over
    assert.equal(env.has(NAME('MEMDA_TELEMETRY_URL')), false);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, null);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit');
  });

  test(`[${label}] an explicit telemetry endpoint is copied verbatim, even with a host map that matches nothing`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_TELEMETRY=true\nMEMDA_TELEMETRY_URL=https://explicit.example.invalid/ingest\n' });
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [UNRELATED_HOST_MAP] });

    const env = readDotenv(targetEnv(home.home, brand.current));
    // The pin writes the canonical `1` (the rule is `=1`, whatever truthy spelling the legacy env
    // used), and the endpoint it names is the legacy one, untouched: it is the operator's own choice.
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), 'https://explicit.example.invalid/ingest');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit');
    // Nothing was refused and nothing was noted about the checkout's own default: it was never needed.
    assert.deepEqual(result.refusals, []);
  });

  test(`[${label}] no env and no legacy checkout: both defaults are assumed, nothing is pinned, and the run says so`, async (t) => {
    const home = fixture(t);
    const result = await migrate(t, home, brand);

    const env = fs.existsSync(targetEnv(home.home, brand.current)) ? readDotenv(targetEnv(home.home, brand.current)) : new Map();
    assert.equal(env.has(NAME('MEMDA_TELEMETRY')), false);
    assert.equal(env.has(NAME('MEMDA_TELEMETRY_URL')), false);
    assert.equal(env.has(NAME('MEMDA_FEEDBACK_URL')), false);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, null);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'assumed-default');
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'assumed-default');
    // Reported loudly: the human summary names the assumption and how to remove it.
    assert.ok(result.pinnedDefaultNotes.some((note) => /assuming/.test(note)), result.pinnedDefaultNotes.join(' | '));
    // A data-only run notes the assumption; only a real --apply refuses it (see the verify-rule tests).
    assert.deepEqual(result.refusals, []);
    const summary = formatMigrate(result);
    assert.match(summary, /MEMDA_TELEMETRY=\(not pinned\) \[assumed-default\]/);
    assert.match(summary, /--legacy-source/);
  });

  test(`[${label}] a legacy checkout whose manifest declares the flag on is read as text (legacy-default)`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base, { manifestDefault: true });
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), MAPPED_TELEMETRY_URL);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'legacy-default');
  });

  test(`[${label}] a legacy checkout whose manifest declares the flag off pins nothing (legacy-default)`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base, { manifestDefault: false });
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });

    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, null);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'legacy-default');
    // Nothing was assumed about the flag: the tree answered.
    assert.equal(result.pinnedDefaultNotes.some((note) => /assumed/.test(note) && /TELEMETRY/.test(note)), false);
  });

  test(`[${label}] remote feedback with no explicit URL pins the checkout's default under the name this build reads (legacy-default)`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), MAPPED_FEEDBACK_URL);
    const feedback = setting(result, 'MEMDA_FEEDBACK_URL');
    assert.equal(feedback.value, MAPPED_FEEDBACK_URL);
    assert.equal(feedback.source, 'legacy-default');
    assert.equal(feedback.wroteTo, targetEnv(home.home, brand.current));
  });

  test(`[${label}] a checkout default whose host no --host-map entry names is a loud note and is NOT written (sandbox)`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true } });
    const result = await runMigrate({
      from: home.from, home: home.home, brand, verb: 'apply', sandbox: true, homedir: home.home,
      legacySource: source, integrations: FAKE_INTEGRATIONS, hostMaps: [UNRELATED_HOST_MAP], log: () => {},
    });

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.deepEqual(result.refusals, []);
    const env = readDotenv(targetEnv(home.home, brand.current));
    // The flag is read out of the tree, so it is pinned; neither endpoint may be, because no pair
    // names the host they came from.
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.has(NAME('MEMDA_TELEMETRY_URL')), false);
    assert.equal(env.has(NAME('MEMDA_FEEDBACK_URL')), false);
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').value, null);
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'legacy-default');
    const notes = result.pinnedDefaultNotes.join('\n');
    // The message names the setting the way this module spells it (its own literal, which the export
    // renames in production), never the .env key it maps to.
    assert.match(notes, new RegExp(`the legacy MEMDA_FEEDBACK_URL default names the host ${FAKE_HOST}`));
    assert.match(notes, new RegExp(`--host-map ${FAKE_HOST}=<new host>`));
    // The refusal the real --apply would print is in the summary's notes, not in the exit code.
    assert.match(formatMigrate(result), /! pinned defaults: the legacy/);
  });

  test(`[${label}] the same run without --sandbox refuses at the plan stage, naming the host, before any write`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true } });
    const result = await runMigrate(applyOptions(home, brand, { legacySource: source, hostMaps: [UNRELATED_HOST_MAP] }));

    assert.equal(result.exitCode, 1);
    assert.ok(result.refusals.includes(`pinned MEMDA_FEEDBACK_URL URL host ${FAKE_HOST} has no --host-map entry; pass --host-map ${FAKE_HOST}=<new host>`), result.refusals.join(' | '));
    // The telemetry endpoint is unmapped too, and is named the same way -- one line per setting.
    assert.ok(result.refusals.includes(`pinned MEMDA_TELEMETRY_URL URL host ${FAKE_HOST} has no --host-map entry; pass --host-map ${FAKE_HOST}=<new host>`), result.refusals.join(' | '));
    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false, 'nothing under --home, not even the target root');
  });

  test(`[${label}] a checkout too old to carry the endpoint files is an assumed pin: the apply refuses, the rehearsal notes it`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true }, telemetryUrl: null, feedbackUrl: null });
    const planned = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });
    assert.equal(setting(planned, 'MEMDA_TELEMETRY').source, 'legacy-overlay');
    assert.equal(planned.telemetryEndpoint, null);
    assert.ok(planned.pinnedDefaultNotes.some((note) => /was not readable/.test(note)), planned.pinnedDefaultNotes.join(' | '));

    const home2 = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source2 = legacyTree(home2.base, { overlay: { [FLAG_ID]: true }, telemetryUrl: null, feedbackUrl: null });
    const applied = await runMigrate(applyOptions(home2, brand, { legacySource: source2, hostMaps: [HOST_MAP] }));
    assert.equal(applied.exitCode, 1);
    assert.ok(applied.refusals.includes('telemetry/feedback default could not be determined; pass --legacy-source <legacy checkout>'), applied.refusals.join(' | '));
    assert.equal(fs.existsSync(targetRoot(home2.home, brand.current)), false, 'nothing was written');
  });

  test(`[${label}] an explicit CTM_FEEDBACK_URL is copied verbatim`, async (t) => {
    const home = fixture(t, { env: 'CTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n' });
    const result = await migrate(t, home, brand);

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get('CTM_FEEDBACK_URL'), 'https://feedback.example.invalid/submit');
    assert.equal(setting(result, 'CTM_FEEDBACK_URL').value, 'https://feedback.example.invalid/submit');
    assert.equal(setting(result, 'CTM_FEEDBACK_URL').source, 'explicit');
  });

  test(`[${label}] an explicit MEMDA_FEEDBACK_URL is pinned under the current name`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_FEEDBACK_URL=https://feedback.example.invalid/memda\n' });
    const result = await migrate(t, home, brand);

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), 'https://feedback.example.invalid/memda');
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'explicit');
  });

  test(`[${label}] CTM_TELEMETRY=0 always wins and is kept; the feedback default is still read from the checkout`, async (t) => {
    const home = fixture(t, { env: 'CTM_TELEMETRY=0\n' });
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });

    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get('CTM_TELEMETRY'), '0');
    assert.equal(env.has(NAME('MEMDA_TELEMETRY')), false);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, null);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit');
    // The other setting is still pinned: the two are independent.
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), MAPPED_FEEDBACK_URL);
  });

  test(`[${label}] a dry run plans the pins and writes nothing`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_TELEMETRY=1\n' });
    const result = await migrate(t, home, brand, { dryRun: true });

    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, '1');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').wroteTo, null);
    assert.ok(result.pinnedDefaultNotes.some((note) => /dry run/.test(note)));
  });

  test(`[${label}] an unreadable --legacy-source is a usage problem (exit 2, nothing written)`, async (t) => {
    const home = fixture(t);
    const result = await runMigrate({ from: home.from, home: home.home, brand, legacySource: path.join(home.base, 'nope'), log: () => {} });

    assert.equal(result.exitCode, 2);
    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false);
    assert.match(result.refusals[0], /--legacy-source is not a legacy checkout/);
  });

  test(`[${label}] a malformed --host-map is a usage problem (exit 2, nothing written)`, async (t) => {
    const home = fixture(t);
    for (const bad of ['no-separator', '=only-new.invalid', 'only-old.invalid=', 'https://old.invalid=new.invalid', 'old.invalid:8443=new.invalid']) {
      const result = await runMigrate({ from: home.from, home: home.home, brand, hostMaps: [bad], log: () => {} });
      assert.equal(result.exitCode, 2, `${bad} must be refused`);
      assert.match(result.refusals[0], /--host-map/);
    }
    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false);
  });

  test(`[${label}] the pinned entries are idempotent: a re-run of the same legacy home keeps one line per key`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true } });
    await migrate(t, home, brand, { legacySource: source, hostMaps: [HOST_MAP] });
    const first = fs.readFileSync(targetEnv(home.home, brand.current), 'utf8');
    // A second home with the FIRST result as its legacy home proves the appended keys replace, never
    // duplicate, when they are already there.
    const second = fixture(t, { env: first });
    await migrate(t, second, brand, { legacySource: source, hostMaps: [HOST_MAP] });
    const text = fs.readFileSync(targetEnv(second.home, brand.current), 'utf8');
    const count = (key) => text.split(/\r\n|\n|\r/).filter((line) => line.startsWith(`${key}=`)).length;
    assert.equal(count(NAME('MEMDA_TELEMETRY')), 1);
    assert.equal(count(NAME('MEMDA_TELEMETRY_URL')), 1);
    assert.equal(count(NAME('MEMDA_FEEDBACK_URL')), 1);
  });

  // The verify rule: a pin whose value this migrator had to GUESS -- an
  // `assumed-default` flag, or an endpoint no readable tree declared -- is a reading of this code, not
  // of the install being migrated, so a real `--apply` -- the verb that writes data on this machine --
  // refuses it at the plan stage, before the first write.
  test(`[${label}] a real --apply refuses an assumed default at the plan stage, before writing anything`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 1);
    assert.match(result.refusals.join('\n'), /telemetry\/feedback default could not be determined; pass --legacy-source <legacy checkout>/);
    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false, 'nothing under --home, not even the target root');
    // What it refused to write is still reported, with the source it would have come from, so the
    // operator can see that `--legacy-source` is the way out.
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'assumed-default');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'assumed-default');
  });

  test(`[${label}] the same plan under --sandbox only notes the assumption and writes nothing for it`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const result = await runMigrate({
      from: home.from, home: home.home, brand, verb: 'apply', sandbox: true, homedir: home.home, integrations: FAKE_INTEGRATIONS, log: () => {},
    });

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.deepEqual(result.refusals, []);
    assert.ok(result.pinnedDefaultNotes.some((note) => /not readable/.test(note) && /MEMDA_FEEDBACK_URL/.test(note)), result.pinnedDefaultNotes.join(' | '));
    const env = readDotenv(targetEnv(home.home, brand.current));
    // Nothing was assumed INTO the file: an unreadable default is a note, never a value.
    assert.equal(env.has(NAME('MEMDA_FEEDBACK_URL')), false);
    assert.equal(env.has(NAME('MEMDA_TELEMETRY')), false);
  });

  test(`[${label}] a real --apply runs once both settings are answered: the checkout's defaults, mapped`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_PORT=3456\n' });
    const source = legacyTree(home.base, { overlay: { [FLAG_ID]: true } });
    const result = await runMigrate(applyOptions(home, brand, { legacySource: source, hostMaps: [HOST_MAP] }));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), MAPPED_TELEMETRY_URL);
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), MAPPED_FEEDBACK_URL);
  });

  test(`[${label}] a legacy env that states both settings is read, not assumed: the apply runs`, async (t) => {
    const home = fixture(t, { env: 'MEMDA_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n' });
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.equal(readDotenv(targetEnv(home.home, brand.current)).get('CTM_FEEDBACK_URL'), 'https://feedback.example.invalid/submit');
  });
}

// ---- the pieces the run is built from ------------------------------------------------------------
// Unit-level checks for the two parsers a bug would otherwise hide in: the host-map pair and the
// legacy-tree URL reader. Brand-free, so they run once.

test('parseHostMap accepts an exact host pair and refuses anything that is not one', () => {
  assert.deepEqual(parseHostMap('ingest.example.invalid=telemetry.example.invalid'), { ok: true, hostMap: { from: FAKE_HOST, to: MAPPED_HOST } });
  assert.deepEqual(parseHostMap(' a.example.invalid = b.example.invalid '), { ok: true, hostMap: { from: 'a.example.invalid', to: 'b.example.invalid' } });
  assert.deepEqual(parseHostMap('localhost=box'), { ok: true, hostMap: { from: 'localhost', to: 'box' } });
  for (const bad of ['noseparator', 'a.invalid=', '=b.invalid', 'https://a.invalid=b.invalid', 'a.invalid:8443=b.invalid', 'a.invalid=/b.invalid', 'a..b=c']) {
    const parsed = parseHostMap(bad);
    assert.equal(parsed.ok, false, `${bad} must be refused`);
    assert.match(parsed.reason, /--host-map/);
  }
});

test('normalizeHostMaps takes the CLI strings or {from,to} objects, and refuses a duplicate or a non-list', () => {
  assert.deepEqual(normalizeHostMaps(undefined), { ok: true, hostMaps: [] });
  assert.deepEqual(normalizeHostMaps(['a.invalid=b.invalid', { from: 'c.invalid', to: 'd.invalid' }]).hostMaps, [
    { from: 'a.invalid', to: 'b.invalid' }, { from: 'c.invalid', to: 'd.invalid' },
  ]);
  assert.equal(normalizeHostMaps(['a.invalid=b.invalid', 'A.invalid=c.invalid']).ok, false);
  assert.equal(normalizeHostMaps([{ from: 'a.invalid' }]).ok, false);
  assert.equal(normalizeHostMaps('a.invalid=b.invalid').ok, false);
});

test('urlHost / splitUrl keep the parts a host rewrite may not move', () => {
  assert.equal(urlHost('https://a.invalid/api/x'), 'a.invalid');
  assert.equal(urlHost('http://user:pass@a.invalid:8443/api/x?q=1#f'), 'a.invalid');
  assert.equal(urlHost('a.invalid/api'), null);
  assert.equal(splitUrl('https://a.invalid:8443/api/x?q=1').port, ':8443');
  assert.equal(splitUrl('https://a.invalid:8443/api/x?q=1').tail, '/api/x?q=1');
});

test('the --host-map flag parses through the CLI and is migrate-only', () => {
  const parsed = parseArgs(['migrate', '--host-map', 'a.invalid=b.invalid', '--host-map=c.invalid=d.invalid']);
  assert.deepEqual(parsed.flags.hostMaps, [{ from: 'a.invalid', to: 'b.invalid' }, { from: 'c.invalid', to: 'd.invalid' }]);
  assert.throws(() => parseArgs(['migrate', '--host-map', 'nope']), UsageError);
  assert.throws(() => parseArgs(['install', '--host-map', 'a.invalid=b.invalid']), UsageError);
});

test('defaultUrlFromSource reads the URL of the statement that names the env var, as text', () => {
  const text = telemetrySource(FAKE_TELEMETRY_URL);
  assert.equal(defaultUrlFromSource(text, LEGACY_TELEMETRY_URL), FAKE_TELEMETRY_URL);
  assert.equal(defaultUrlFromSource(text, 'MEMDA_OTHER_UNKNOWN'), null);
  assert.equal(defaultUrlFromSource(feedbackSource(FAKE_FEEDBACK_URL), LEGACY_FEEDBACK_URL), FAKE_FEEDBACK_URL);
  assert.equal(defaultUrlFromSource('', LEGACY_FEEDBACK_URL), null);
});

test('defaultUrlFromSource reads a DEFAULT_<KIND> constant when the env name is built from a feature id', () => {
  // The newer checkout shape: the env name comes from featureEnvName(...), so the literal env token
  // is gone from the file, and the default endpoint is a named constant the resolver falls back to.
  const text = [
    "'use strict';",
    `const DEFAULT_TELEMETRY_ENDPOINT = '${FAKE_TELEMETRY_URL}';`,
    "function telemetryUrl() { return strFlag(featureEnvName('flag_id'), '').trim() || DEFAULT_TELEMETRY_ENDPOINT; }",
    '',
  ].join('\n');
  assert.equal(defaultUrlFromSource(text, LEGACY_TELEMETRY_URL, 'TELEMETRY'), FAKE_TELEMETRY_URL);
  assert.equal(defaultUrlFromSource(text, LEGACY_TELEMETRY_URL), null, 'without a kind only the env-name statement counts');
  assert.equal(defaultUrlFromSource(text, LEGACY_FEEDBACK_URL, 'FEEDBACK'), null, 'a TELEMETRY constant is never a FEEDBACK default');
  // The env-name statement still wins when it carries a literal.
  const both = `${telemetrySource(FAKE_TELEMETRY_URL)}\nconst DEFAULT_TELEMETRY_ENDPOINT = 'https://other.example.invalid/x';\n`;
  assert.equal(defaultUrlFromSource(both, LEGACY_TELEMETRY_URL, 'TELEMETRY'), FAKE_TELEMETRY_URL);
});

test('the owner endpoints file is read first; a checkout without it falls back to the source text', (t) => {
  const root = tmpDir(t, 'migrate-pins-owner-endpoints-');
  const product = LEGACY.spellings[8];
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  // A checkout whose source carries no built-in endpoint at all (the env name is built from a feature id).
  write(path.join(product, 'telemetry.js'), "function getEndpoint() { return strFlag(featureEnvName('flag_id'), '').trim() || ''; }\n");
  write(path.join('packages', 'ctm', 'lib', 'remote-feedback-client.js'), "function endpoint() { return '' }\n");
  assert.equal(readLegacyTreeTelemetryUrl(root, fs), null, 'no endpoint anywhere -> unknown');
  assert.equal(readLegacyTreeFeedbackUrl(root, fs), null);
  const ownerFile = path.join(product, 'lib', 'telemetry-endpoints.owner.json');
  write(ownerFile, JSON.stringify({ _comment: 'owner only', telemetryUrl: FAKE_TELEMETRY_URL, feedbackUrl: FAKE_FEEDBACK_URL }));
  assert.equal(readLegacyTreeTelemetryUrl(root, fs), FAKE_TELEMETRY_URL);
  assert.equal(readLegacyTreeFeedbackUrl(root, fs), FAKE_FEEDBACK_URL);
  // The owner file wins over a source default; a malformed one falls back to the source text.
  write(path.join(product, 'telemetry.js'), `const DEFAULT_TELEMETRY_ENDPOINT = 'https://other.example.invalid/x';\n`);
  assert.equal(readLegacyTreeTelemetryUrl(root, fs), FAKE_TELEMETRY_URL);
  write(ownerFile, '{ not json');
  assert.equal(readLegacyTreeTelemetryUrl(root, fs), 'https://other.example.invalid/x');
  write(ownerFile, JSON.stringify({ telemetryUrl: 'not a url' }));
  assert.equal(readLegacyTreeTelemetryUrl(root, fs), 'https://other.example.invalid/x', 'a non-URL value is ignored');
});

test('findFileByName finds the feedback client by basename and stays out of tests/ and node_modules/', (t) => {
  const root = tmpDir(t, 'migrate-pins-walk-');
  const real = path.join(root, CTM_DIR, 'lib', 'remote-feedback-client.js');
  write(real, feedbackSource(FAKE_FEEDBACK_URL));
  write(path.join(root, 'node_modules', 'dep', 'lib', 'remote-feedback-client.js'), 'module.exports = {};\n');
  write(path.join(root, 'aaaa', 'tests', 'lib', 'remote-feedback-client.js'), 'module.exports = {};\n');
  assert.equal(findFileByName(root, 'remote-feedback-client.js', fs), real);
  assert.equal(findFileByName(root, 'never-there.js', fs), null);
});
