'use strict';

// A dated exemption warns 72 h before it lapses and fails once it has.
//
// Every ledger below lives in a throwaway tree under os.tmpdir() and is driven through `--root`, so
// no case reads or writes a real ledger, and the clock is pinned with `--now` — the lint's two test
// seams. The one case that touches the real tree is read-only, and asserts the wiring, not
// the data.
//
// Ledger paths are built from tools/lib-repo-layout.js rather than spelled out: the OSS export moves
// both project directories, so a literal `packages/ctm...` here would go red there
// (tools/layout-literal-lint.js).

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe, after } = require('node:test');

const lint = require('../tools/exemption-expiry-lint');
const { projectDirs } = require('../tools/lib-repo-layout');
const { binDirName, binScript, resolveAgentDir, resolveRepoRootByBinDir } = require('../packages/shared/repo-root');

const ROOT = resolveRepoRootByBinDir(__dirname);
const LINT = binScript('exemption-expiry-lint.js', __dirname);
const NOW = '2026-11-10T00:00:00.000Z';
const HOUR = 60 * 60 * 1000;
// The repository ROOT's own quarantine ledger, relative to a tree root. This is not a project
// directory, so it is the same spelling in this checkout and in the OSS export — the lint itself
// resolves it as `ROOT_QUARANTINE_REL` under the `root` project.
const ROOT_QUARANTINE = lint.ROOT_QUARANTINE_REL;

// The layout id of a project directory: `ctm` and `memda` here, `ctm` and `memda` in the export.
function projectIdOf(dir) {
  const id = Object.keys(DIRS).find((name) => DIRS[name] === dir);
  assert.ok(id, `the layout table maps no project id to ${dir}`);
  return id;
}

// Every path and project id below is DERIVED, never spelled: the OSS export moves both project
// directories (`packages/ctm/` -> `packages/ctm/`, `packages/agent/` -> `packages/agent/`), renames
// the bin directory (`tools/` -> `tools/`), and re-spells the agent project's id (`memda` -> `memda`),
// so a literal here would go red in the export layout the commit gate runs this file in.
const DIRS = projectDirs();
const CTM_ID = 'ctm'; // the CTM project's id is `ctm` in both layouts
// The other directory the export moves, through the probe that exists for it (never its name).
const AGENT_DIR = path.relative(ROOT, resolveAgentDir(ROOT, { root: ROOT }));
const AGENT_ID = projectIdOf(AGENT_DIR);
const CTM_QUARANTINE = `${DIRS.ctm}/tests/quarantine.json`;
const AGENT_QUARANTINE = `${AGENT_DIR}/tests/quarantine.json`;
const MAIN_LOOP_LEDGER = `${AGENT_DIR}/config/main-loop-exemptions.json`;
const ROUTING_LEDGER = `${binDirName(__dirname)}/export/routing.json`;
// The script directory's own name (`tools/` here, `tools/` in the export), so a dest-ledger path
// below is derived from the layout like every other path in this file.
const BIN_DIR = binDirName(__dirname);

const temps = [];

// A throwaway repository root holding exactly the ledgers the case names.
function makeRoot(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exemption-expiry-'));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

function quarantineEntry(overrides = {}) {
  return {
    file: 'tests-integration/example.test.js',
    test: 'the example still passes',
    evidence: 'tests/.deflake/example.log 9/10 pass load=on',
    owner: 'maintainer',
    created: '2026-11-01',
    expires: '2026-11-12',
    ...overrides,
  };
}

function runRaw(args) {
  const res = spawnSync(process.execPath, [LINT, ...args], { encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function runLint(root, args = []) {
  return runRaw(['--root', root, '--now', NOW, ...args]);
}

function findingLines(stdout) {
  return stdout.split('\n').filter((line) => line.startsWith('EXPIRY'));
}

function isoHoursFromNow(hours) {
  return new Date(Date.parse(NOW) + hours * HOUR).toISOString();
}

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

describe('an exemption lapsing inside the warning horizon', () => {
  test('an entry expiring in 48 h warns (exit 0) and names its file, test and owner', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(48) })] } });
    const res = runLint(root, ['--project', 'ctm']);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY WARN  [ctm-quarantine] ${CTM_QUARANTINE} :: tests-integration/example.test.js :: the example still passes  owner=maintainer  expires=${isoHoursFromNow(48)} (in 48.0 h)`,
    ]);
 // The provider count is whatever the layout resolves for this fixture — one quarantine ledger
 // present, the shared waiver ledger absent — never a literal that the next provider would stale.
    const scanned = lint.providersFor(root, 'ctm').length;
    assert.match(res.stdout, new RegExp(`summary: scanned ${scanned} provider\\(s\\), 1 present, 1 entry, 0 expired, 1 expiring within 72 h`));
  });

  test('72 h is the horizon: 71 h warns, 73 h is silent, and neither fails', () => {
    const warn = runLint(makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(71) })] } }), ['--project', 'ctm']);
    assert.equal(warn.status, 0, warn.stderr);
    assert.match(warn.stdout, /EXPIRY WARN/);

    const silent = runLint(makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(73) })] } }), ['--project', 'ctm']);
    assert.equal(silent.status, 0, silent.stderr);
    assert.deepEqual(findingLines(silent.stdout), []);
    assert.match(silent.stdout, /0 expired, 0 expiring within 72 h/);
  });

  test('--warn-h moves the horizon (the default is 72 h)', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(100) })] } });
    assert.deepEqual(findingLines(runLint(root, ['--project', 'ctm']).stdout), []);
    const wide = runLint(root, ['--project', 'ctm', '--warn-h', '168']);
    assert.equal(wide.status, 0, wide.stderr);
    assert.match(wide.stdout, /EXPIRY WARN .*\(in 100\.0 h\)/);
  });
});

describe('an expired exemption', () => {
  test('a lapsed entry fails (exit 1) and names its file, test and owner', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } });
    const res = runLint(root, ['--project', 'ctm']);
    assert.equal(res.status, 1, res.stdout);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY FAIL  [ctm-quarantine] ${CTM_QUARANTINE} :: tests-integration/example.test.js :: the example still passes  owner=maintainer  expires=2026-11-08 (expired 48.0 h ago)`,
    ]);
  });

  test("the boundary is tools/quarantine-lib.js's rule: a tie is a WARN, and only a negative span is expired", () => {
    const at = (ms) => [{ label: 'x', file: 'f', test: 't', owner: 'o', expires: '2026-11-10', expiresMs: Date.parse(NOW) + ms }];
    const tie = lint.classify(at(0), { now: new Date(NOW) });
    assert.equal(tie.expired.length, 0, 'a tie stays a warning, so the lint agrees with the runner');
    assert.equal(tie.warn.length, 1);
    assert.equal(lint.classify(at(-1), { now: new Date(NOW) }).expired.length, 1);
    assert.equal(lint.classify(at(HOUR), { now: new Date(NOW) }).warn.length, 1);
  });

  test('--warn-only keeps the same line and exits 0: an expired row never reddens a chain', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } });
    const res = runLint(root, ['--project', 'ctm', '--warn-only']);
    assert.equal(res.status, 0, res.stdout);
 // The very same FAIL line the warn-only case asserts, so the chain log still names file, test and owner.
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY FAIL  [ctm-quarantine] ${CTM_QUARANTINE} :: tests-integration/example.test.js :: the example still passes  owner=maintainer  expires=2026-11-08 (expired 48.0 h ago)`,
    ]);
    assert.match(res.stdout, /^\[exemption-expiry\] 1 expired, 0 expiring within 72h \(warn-only: the nightly fails on expiry\)$/m);
  });

  test('--warn-only counts both verdicts in its one line, and the horizon it prints is --warn-h', () => {
    const root = makeRoot({
      [CTM_QUARANTINE]: {
        entries: [
          quarantineEntry({ expires: '2026-11-08' }),
          quarantineEntry({ test: 'also still passes', expires: isoHoursFromNow(48) }),
        ],
      },
    });
    const res = runLint(root, ['--project', 'ctm', '--warn-only']);
    assert.equal(res.status, 0, res.stdout);
    assert.equal(findingLines(res.stdout).length, 2);
    assert.match(res.stdout, /^\[exemption-expiry\] 1 expired, 1 expiring within 72h \(warn-only: the nightly fails on expiry\)$/m);
 // A widened horizon moves the count AND the number the line names — it is never hard-coded 72.
    const wide = runLint(root, ['--project', 'ctm', '--warn-only', '--warn-h', '168']);
    assert.match(wide.stdout, /^\[exemption-expiry\] 1 expired, 1 expiring within 168h \(warn-only: the nightly fails on expiry\)$/m);
  });

  test('--warn-only is not a licence for a broken ledger: a usage error still exits 1', () => {
    const res = runRaw(['--root', makeRoot(), '--project', 'nope', '--warn-only']);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /^exemption-expiry-lint: /);
  });

  test('an unparseable expires date is expired, never silently ignored', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: 'soon' })] } });
 // The schema guard rejects it first (tools/quarantine-lib.js), which is also a failure.
    const res = runLint(root, ['--project', 'ctm']);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /unparseable expires date: soon/);
 // ...and via the pure path (a provider handing over a raw string) it lands in `expired`.
    const { expired } = lint.classify([{ label: 'x', file: 'f', test: 't', owner: 'o', expires: 'soon', expiresMs: NaN }], { now: new Date(NOW) });
    assert.equal(expired.length, 1);
    assert.match(lint.renderLine(expired[0], 'expired'), /\(unparseable date\)/);
  });
});

describe('the ledgers it reads', () => {
  test('a malformed quarantine ledger fails loudly instead of reading as "no entries"', () => {
    const res = runLint(makeRoot({ [CTM_QUARANTINE]: '{ not json' }), ['--project', 'ctm']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /invalid JSON/);
  });

  test('a missing ledger is "no entries", not a failure, and is named in the note', () => {
 // The CTM project directory exists but carries no quarantine ledger, and the tree carries no
 // the export tooling at all: both are reported as "not present", and neither is a failure.
    const res = runLint(makeRoot({ [`${DIRS.ctm}/README.md`]: 'the project directory, no ledger yet' }), ['--project', 'ctm']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /summary: scanned 2 provider\(s\), 0 present, 0 entries, 0 expired, 0 expiring within 72 h/);
    const note = res.stdout.split('\n').find((line) => line.startsWith('note:'));
    assert.ok(note.startsWith('note: no such file (treated as empty): '), note);
    assert.ok(note.includes(CTM_QUARANTINE), note);
    assert.ok(note.includes(ROUTING_LEDGER), note);
  });

  test('the telemetry exemption ledger is checked, and an expired one fails', () => {
    const root = makeRoot({
      [MAIN_LOOP_LEDGER]: {
        foreground_sync: [],
        static_zones: [{
          id: 'STATIC-TELEMETRY-CHILD-A',
          file: 'api-memda.js',
          function: 'telemetry child-process route implementation',
          owner: 'memda-runtime',
          expires: '2026-11-09T00:00:00.000Z',
        }],
        scheduler_local_fallback: [],
      },
    });
 // The ledger is shared — whichever project's directory holds it is scanned under any `--project`
 // — so this fixture names the agent project's own id.
    const res = runLint(root, ['--project', AGENT_ID]);
    assert.equal(res.status, 1, res.stdout);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY FAIL  [main-loop-exemptions] ${MAIN_LOOP_LEDGER} :: api-memda.js :: telemetry child-process route implementation :: STATIC-TELEMETRY-CHILD-A  owner=memda-runtime  expires=2026-11-09T00:00:00.000Z (expired 24.0 h ago)`,
    ]);
  });

  test('the OSS per-value waivers are checked too (the expiring-waiver design)', () => {
    const root = makeRoot({
      [ROUTING_LEDGER]: {
        privacy: {
          allow: [{
            rule: 'generic-api-key',
            valueSha256: 'a'.repeat(64),
            path: `${DIRS.ctm}/bin/x.js`,
            owner: 'oss-core-fixes',
            reason: 'fixture',
            created: '2026-11-06',
            expires: '2026-11-09',
          }],
        },
      },
    });
    const res = runLint(root, ['--project', 'all']);
    assert.equal(res.status, 1, res.stdout);
    assert.equal(
      findingLines(res.stdout)[0],
      `EXPIRY FAIL  [oss-value-waivers] ${ROUTING_LEDGER} :: ${DIRS.ctm}/bin/x.js :: generic-api-key ${'a'.repeat(64)}  owner=oss-core-fixes  expires=2026-11-09 (expired 24.0 h ago)`,
    );
  });

  test('--project scopes the scan, so each chain gates its own ledger', () => {
    const root = makeRoot({
      [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] },
      [`${AGENT_DIR}/README.md`]: 'the other project directory, no ledger',
    });
    assert.equal(runLint(root, ['--project', CTM_ID]).status, 1);
    assert.equal(runLint(root, ['--project', AGENT_ID]).status, 0);
  });

  test('--project also accepts the workspace directory, the spelling the export rewrites a chain into', () => {
 // the export's path map rewrites `--project <dir>` in an exported chain argv, so the directory
 // spelling has to mean the same project as the id. Both are read from the layout table.
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } });
    const res = runLint(root, ['--project', DIRS.ctm]);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stdout, /EXPIRY FAIL  \[ctm-quarantine\]/);
 // ...and the two spellings are the same scan, not two.
    assert.equal(lint.resolveProject(root, DIRS.ctm).id, lint.resolveProject(root, CTM_ID).id);
  });

  test('--project must name a project this tree has, and says which', () => {
    const res = runLint(makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry()] } }), ['--project', 'nope']);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /--project must be all or a project this tree has \(got "nope"\); this tree has ctm=/, res.stderr);
  });

  test('--report is inventory mode: same lines, always exit 0', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } });
    const res = runLint(root, ['--project', 'ctm', '--report']);
    assert.equal(res.status, 0, res.stdout);
    assert.match(res.stdout, /EXPIRY FAIL/);
  });

  test('a usage error (bad --project, bad --now, bad --warn-h) exits 1 and explains itself', () => {
    const root = makeRoot();
    for (const args of [['--project', 'nope'], ['--now', 'yesterday'], ['--warn-h', '-4']]) {
      const res = runRaw(['--root', root, ...args]);
      assert.equal(res.status, 1, `${args.join(' ')}: ${res.stdout}`);
      assert.match(res.stderr, /^exemption-expiry-lint: /);
    }
  });
});

describe('the repository root ledger', () => {
 // The repository ROOT owns a quarantine ledger too (`tests/quarantine.json` at the tree root — the
 // ledger the landing queue's auto-quarantine writes a root-owned test file's entry into). No
 // workspace DIRECTORY owns it, so the lint names it the extra project id `root`: it is reported under
 // `--project root` and under the default `--project all`, and NOT under a named workspace project
 // (`--project ctm`, the CTM chain's own scope), so each chain keeps gating exactly its own ledger.
  test('a root entry warns inside the 72 h horizon and fails once lapsed', () => {
    const warn = runLint(makeRoot({ [ROOT_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(48) })] } }), ['--project', 'root']);
    assert.equal(warn.status, 0, warn.stderr);
    assert.deepEqual(findingLines(warn.stdout), [
      `EXPIRY WARN  [root-quarantine] ${ROOT_QUARANTINE} :: tests-integration/example.test.js :: the example still passes  owner=maintainer  expires=${isoHoursFromNow(48)} (in 48.0 h)`,
    ]);

    const lapsed = runLint(makeRoot({ [ROOT_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } }), ['--project', 'root']);
    assert.equal(lapsed.status, 1, lapsed.stdout);
    assert.deepEqual(findingLines(lapsed.stdout), [
      `EXPIRY FAIL  [root-quarantine] ${ROOT_QUARANTINE} :: tests-integration/example.test.js :: the example still passes  owner=maintainer  expires=2026-11-08 (expired 48.0 h ago)`,
    ]);
 // The root project resolves like any other, with the empty (root-relative) directory prefix.
    assert.deepEqual(lint.resolveProject(ROOT, 'root'), { id: 'root', dir: '' });
  });

  test('the default `--project all` scans the root ledger, and `--warn-only` keeps its exit 0', () => {
    const root = makeRoot({ [ROOT_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] } });
    const all = runLint(root);
    assert.equal(all.status, 1, all.stdout);
    assert.match(all.stdout, /EXPIRY FAIL  \[root-quarantine\] tests\/quarantine\.json/);

    const warnOnly = runLint(root, ['--warn-only']);
    assert.equal(warnOnly.status, 0, warnOnly.stdout);
    assert.match(warnOnly.stdout, /^\[exemption-expiry\] 1 expired, 0 expiring within 72h \(warn-only: the nightly fails on expiry\)$/m);
  });

  test('a named workspace project does not pull the root ledger in', () => {
    const root = makeRoot({
      [ROOT_QUARANTINE]: { entries: [quarantineEntry({ expires: '2026-11-08' })] },
      [`${DIRS.ctm}/README.md`]: 'the ctm project directory, no ledger of its own',
    });
    const scoped = runLint(root, ['--project', CTM_ID]);
    assert.equal(scoped.status, 0, scoped.stdout);
    assert.deepEqual(findingLines(scoped.stdout), []);
 // ...while `all` and the root id both see it.
    assert.equal(runLint(root).status, 1);
    assert.equal(runLint(root, ['--project', 'root']).status, 1);
 // `--project` still rejects a name this tree does not know.
    assert.equal(runRaw(['--root', root, '--project', 'nope']).status, 1);
  });
});

describe('the per-destination quarantine ledgers', () => {
 // the destination quarantine ledger: a tools-owned ledger whose rows name DESTINATION
 // repo-relative files. Same schema, same 72 h window, same verdicts as a project ledger.
  const destLedger = (dest) => path.join(BIN_DIR, 'export', 'quarantine', dest, 'quarantine.json');
  const destEntry = (over = {}) => quarantineEntry({
    file: 'dest-only/tests/dest-only.test.js',
    test: '(file)',
    owner: 'export',
    ...over,
  });

  test('a dest row inside the warn window is reported with its destination, and exit 0', () => {
    const rel = destLedger('oss');
    const root = makeRoot({
      [rel]: { entries: [destEntry({ expires: isoHoursFromNow(48) })] },
      [`${DIRS.ctm}/README.md`]: 'the ctm project directory, no ledger of its own',
    });
    const res = runLint(root, ['--project', 'all']);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY WARN  [dest-quarantine:oss] ${rel} :: dest-only/tests/dest-only.test.js :: (file)  owner=export  expires=${isoHoursFromNow(48)} (in 48.0 h)`,
    ]);
 // the ledger is discovered, so it is scanned whatever --project names (a chain's own project too)
    const scoped = runLint(root, ['--project', CTM_ID]);
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.deepEqual(findingLines(scoped.stdout), findingLines(res.stdout));
    assert.ok(lint.providersFor(root, CTM_ID).some((provider) => provider.rel === rel));
  });

  test('an expired dest row fails (exit 1), and --warn-only keeps its exit 0', () => {
    const rel = destLedger('oss');
    const root = makeRoot({ [rel]: { entries: [destEntry({ expires: '2026-11-08' })] } });
    const lapsed = runLint(root, ['--project', 'all']);
    assert.equal(lapsed.status, 1, lapsed.stdout);
    assert.deepEqual(findingLines(lapsed.stdout), [
      `EXPIRY FAIL  [dest-quarantine:oss] ${rel} :: dest-only/tests/dest-only.test.js :: (file)  owner=export  expires=2026-11-08 (expired 48.0 h ago)`,
    ]);
 // the SAME exit policy as a project ledger: a chain (--warn-only) never reddens on it
    const warnOnly = runLint(root, ['--warn-only']);
    assert.equal(warnOnly.status, 0, warnOnly.stdout);
    assert.match(warnOnly.stdout, /^\[exemption-expiry\] 1 expired, 0 expiring within 72h \(warn-only: the nightly fails on expiry\)$/m);
  });

  test('several destinations each carry their own label, and a malformed one fails loudly', () => {
    const oss = destLedger('oss');
    const personal = destLedger('personal');
    const root = makeRoot({
      [oss]: { entries: [destEntry({ expires: '2026-11-08' })] },
      [personal]: { entries: [destEntry({ file: 'plugin/tests/x.test.js', test: 'case A', expires: isoHoursFromNow(24) })] },
    });
    const res = runLint(root, ['--project', 'all']);
    assert.equal(res.status, 1, res.stdout);
    assert.deepEqual(findingLines(res.stdout).map((line) => line.split(']')[0]), [
      'EXPIRY WARN  [dest-quarantine:personal',
      'EXPIRY FAIL  [dest-quarantine:oss',
    ]);

    const broken = runLint(makeRoot({ [oss]: '{ not json' }), ['--project', 'all']);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /invalid JSON/);
  });

  test('a tree with no dest ledger prints exactly what it printed before', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(48) })] } });
    const before = runLint(root, ['--project', CTM_ID]);
    assert.equal(before.status, 0, before.stderr);
    assert.equal(before.stdout.includes('dest-quarantine'), false, before.stdout);
    assert.match(before.stdout, /summary: scanned 2 provider\(s\), 1 present, 1 entry, 0 expired, 1 expiring within 72 h/);

 // a destination DIRECTORY with no ledger is not a provider either: nothing to warn about yet, so
 // the report is byte-for-byte the one above.
    fs.mkdirSync(path.join(root, BIN_DIR, 'export', 'quarantine', 'oss'), { recursive: true });
    const after = runLint(root, ['--project', CTM_ID]);
    assert.equal(after.status, 0, after.stderr);
    assert.equal(after.stdout, before.stdout);
  });
});

describe('the destination gitleaks value waivers', () => {
 // The OSS destination (memda-oss) owns a root `.gitleaks.toml`, and gitleaks 8.30.1 has no expiry
 // field. A `[[allowlists]]` block that suppresses on the captured SECRET is a value waiver: the date
 // it must lapse on rides in its own `description` as `expires=YYYY-MM-DD`, and this lint enforces it
 // in the destination's normal verification path (the `npm run lint` chain step). Everything below is
 // synthetic; the reviewed value is never spelled, and one case proves no `regexes` text is echoed.
  const GITLEAKS = lint.GITLEAKS_CONFIG_REL; // `.gitleaks.toml`, tools ships none
  const SYNTHETIC_VALUE = 'SYNTHETICSECRETVALUE0123456789'; // obviously fake, never a real waiver value

 // One `[[allowlists]]` block. `regexTarget: null` omits the key (gitleaks' default target is the
 // secret); `ceptDate: null` omits the marker (the block carries no date at all).
  function gitleaksBlock({ description = 'a value waiver', regexTarget = 'secret', regexes = [SYNTHETIC_VALUE], date = undefined } = {}) {
    const lines = [
      '[[allowlists]]',
      `description = "${date === undefined ? description : `${description}; expires=${date}`}"`,
      'condition = "AND"',
      'targetRules = ["generic-api-key"]',
      "paths = ['''vendor/bundle\\.js$''']",
    ];
    if (regexTarget !== null) lines.push(`regexTarget = "${regexTarget}"`);
    lines.push(`regexes = [${regexes.map((value) => `'''${value}'''`).join(', ')}]`);
    return lines.join('\n');
  }

  function gitleaksRoot(...blocks) {
 // A minimal project dir, so `--project <ctm>` resolves (the layout table must know the tree).
    return makeRoot({ [GITLEAKS]: blocks.join('\n\n'), [`${DIRS.ctm}/README.md`]: 'the ctm project directory\n' });
  }

  test('a value waiver with a valid future date passes (exit 0) and prints no finding', () => {
    const root = gitleaksRoot(gitleaksBlock({ description: 'vendored bundle false positive', date: '2027-02-20' }));
    const res = runLint(root);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(findingLines(res.stdout), []);
    assert.match(res.stdout, /1 present, 1 entry, 0 expired, 0 expiring within 72 h/);
 // ...and it is scanned whatever --project names (the policy is the destination tree's own).
    assert.equal(runLint(root, ['--project', CTM_ID]).status, 0);
  });

  test('a value waiver lapsing inside the warn window warns (exit 0), naming the file, block and date', () => {
    const root = gitleaksRoot(gitleaksBlock({ description: 'vendored bundle false positive', date: '2026-11-12' }));
    const res = runLint(root);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY WARN  [gitleaks-allowlist] ${GITLEAKS} :: line 1 :: vendored bundle false positive; expires=2026-11-12  owner=(gitleaks allowlist)  expires=2026-11-12 (in 48.0 h)`,
    ]);
  });

  test('a lapsed value waiver FAILS (exit 1), even under --warn-only', () => {
    const root = gitleaksRoot(gitleaksBlock({ description: 'vendored bundle false positive', date: '2026-01-02' }));
    const plain = runLint(root);
    assert.equal(plain.status, 1, plain.stdout);
    assert.deepEqual(findingLines(plain.stdout), [
      `EXPIRY FAIL  [gitleaks-allowlist] ${GITLEAKS} :: line 1 :: vendored bundle false positive; expires=2026-01-02  owner=(gitleaks allowlist)  expires=2026-01-02 (expired 7488.0 h ago)`,
    ]);
 // The chain runs with --warn-only; a lapsed SECRET waiver is NOT excused by it, and says so.
    const warnOnly = runLint(root, ['--warn-only']);
    assert.equal(warnOnly.status, 1, warnOnly.stdout);
    assert.deepEqual(findingLines(warnOnly.stdout), findingLines(plain.stdout));
    assert.match(warnOnly.stdout, /\(warn-only: the nightly fails on expiry\) -- 1 gitleaks value waiver\(s\) still fail this run$/m);
 // --report is inventory mode and stays green.
    assert.equal(runLint(root, ['--report']).status, 0);
  });

  test('a REQUIRED date that is missing fails, even under --warn-only', () => {
    const root = gitleaksRoot(gitleaksBlock({ description: 'undated value waiver', date: undefined }));
    const res = runLint(root, ['--warn-only']);
    assert.equal(res.status, 1, res.stdout);
    assert.deepEqual(findingLines(res.stdout), [
      `EXPIRY FAIL  [gitleaks-allowlist] ${GITLEAKS} :: line 1 :: undated value waiver  owner=(gitleaks allowlist)  no expires= date (a value waiver must carry one)`,
    ]);
  });

  test('a REQUIRED date that is malformed fails (a non-date token, and an impossible calendar day)', () => {
    const alsodate = gitleaksBlock({ description: 'undated value waiver', date: 'yesterday' });
    const res = runLint(gitleaksRoot(alsodate));
    assert.equal(res.status, 1, res.stdout);
    assert.match(findingLines(res.stdout)[0], /expires=yesterday \(unparseable date\)$/);
    assert.equal(runLint(gitleaksRoot(alsodate), ['--warn-only']).status, 1);

    const impossible = gitleaksBlock({ description: 'impossible day', date: '2027-02-30' });
    assert.equal(runLint(gitleaksRoot(impossible)).status, 1);
    assert.match(findingLines(runLint(gitleaksRoot(impossible)).stdout)[0], /expires=2027-02-30 \(unparseable date\)$/);
  });

  test('blocks that do not require a date are unaffected (line/match waivers, and no-regex blocks)', () => {
    const root = gitleaksRoot(
 // regexTarget = "line" suppresses a code PATTERN, not a secret value: no date required.
      gitleaksBlock({ description: 'line waiver, undated', regexTarget: 'line', regexes: ['FREEZE_CENSUS_KEY'] }),
 // ...and a bare path waiver carries no regexes at all.
      ['[[allowlists]]', 'description = "path-only waiver"', 'condition = "AND"',
        'targetRules = ["generic-api-key"]', "paths = ['''vendor/bundle\\.js$''']"].join('\n'),
    );
    const res = runLint(root, ['--warn-only']);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(findingLines(res.stdout), []);
    assert.match(res.stdout, /1 present, 0 entries, 0 expired/);
 // The pure rule agrees, and the target default is the secret (an absent regexTarget is a value waiver).
    assert.equal(lint.requiresExpiry({ regexes: ['x'], regexTarget: 'line', targetRules: ['r'] }), false);
    assert.equal(lint.requiresExpiry({ regexes: ['x'], regexTarget: null, targetRules: ['r'] }), true);
    assert.equal(lint.requiresExpiry({ regexes: null, regexTarget: null, targetRules: ['r'] }), false);
  });

  test('no finding echoes the matched value: only file, block line, description and date', () => {
    const root = gitleaksRoot(gitleaksBlock({ description: 'vendored bundle false positive', date: '2026-01-02' }));
    const res = runLint(root, ['--warn-only']);
    assert.equal(res.status, 1);
    assert.equal(res.stdout.includes(SYNTHETIC_VALUE), false, 'the `regexes` text never reaches the output');
    assert.equal(res.stderr.includes(SYNTHETIC_VALUE), false);
 // The date is read back out of the description, and the description itself is what is printed.
    assert.equal(lint.readExpiry('x; expires=2027-02-20').state, 'ok');
    assert.deepEqual(lint.readExpiry('no marker here'), { state: 'missing', value: null });
    assert.deepEqual(lint.readExpiry('expires=2027-2-20'), { state: 'malformed', value: '2027-2-20' });
  });

  test('a tree with no .gitleaks.toml (tools itself) adds no provider and is not an error', () => {
    const root = makeRoot({ [CTM_QUARANTINE]: { entries: [quarantineEntry({ expires: isoHoursFromNow(48) })] } });
    assert.equal(lint.gitleaksProviders(root).length, 0);
    assert.equal(runLint(root, ['--project', CTM_ID]).status, 0);
 // ...and this tree reads the root policy only when it ships one: the OSS export ships the
 // destination's value waivers at the root, so it carries exactly the one provider it ships -- never
 // an invented extra, and an absent file stays a non-error.
    const shipsRootPolicy = fs.existsSync(path.join(ROOT, lint.GITLEAKS_CONFIG_REL));
    const rootProviders = lint.gitleaksProviders(ROOT);
    assert.equal(rootProviders.length, shipsRootPolicy ? 1 : 0);
    assert.ok(rootProviders.every((provider) => provider.rel === lint.GITLEAKS_CONFIG_REL));
  });

  test('the config parser reads the shapes gitleaks writes (literal strings, arrays, multi-line)', () => {
    const T = "'''";
    const text = [
      'title = "x"',
      '[[allowlists]]',
      'description = "first"',
      'condition = "AND"',
      'regexTarget = "secret"',
      `regexes = [${T}a${T}, ${T}b, c${T}, ${T}multi`,
      `line${T}]`,
      '',
      '[[allowlists]]',
      'description = "second"',
      'regexes = [',
      `  ${T}only${T},`,
      ']',
    ].join('\n');
    const blocks = lint.parseAllowlists(text);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].line, 2);
    assert.equal(blocks[0].regexTarget, 'secret');
    assert.deepEqual(blocks[0].regexes, ['a', 'b, c', 'multi\nline']);
    assert.equal(blocks[1].description, 'second');
    assert.deepEqual(blocks[1].regexes, ['only']);
  });
});

describe('the wiring and the real tree', () => {
  test('both lint chains run this lint against their own project, in --warn-only', () => {
    for (const dir of [DIRS.ctm, AGENT_DIR]) {
      const rel = `${dir}/lint/lint-chain.json`;
      const chain = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
 // The row is FOUND by resolving what it would run, not by spelling the path: the export moves
 // this lint to `tools/` and respells the agent project, so a literal argv here would only hold
 // in this checkout.
      const runs = chain.scripts.filter((argv) => argv[0] === 'node' && path.resolve(ROOT, dir, argv[1]) === LINT);
      assert.equal(runs.length, 1, `${rel} must run ${path.relative(ROOT, LINT)} exactly once`);
      const argv = runs[0];
 // Scoped to THIS chain's project, whichever spelling the export left in the argv: resolved
 // through the lint's own layout lookup, so an id and the directory it names both pass.
      const scoped = lint.resolveProject(ROOT, argv[argv.indexOf('--project') + 1]);
      assert.ok(scoped, `${rel} passes a --project this layout does not know`);
      assert.equal(scoped.dir, dir, `${rel} must scope the scan to its own project`);
      assert.equal(scoped.id, projectIdOf(dir));
 // `--warn-only` is not optional here: a chain runs in every commit gate and landing train, so
 // an unrelated expired row must never turn every batch on main red.
      assert.ok(argv.includes('--warn-only'), `${rel} must run the expiry lint in --warn-only`);
    }
  });

  test('the real tree reports the ledgers this layout carries, and every finding is attributable', () => {
    const res = runLint(ROOT, ['--report']);
    assert.equal(res.status, 0, res.stderr);
 // Derived, never a literal count: the export ships different ledgers (it carries no export tooling at
 // all) and names its projects differently, so what is asserted is that the report describes THIS
 // layout truthfully.
    const { findings, providers } = lint.collect({ root: ROOT, project: 'all' });
    const present = providers.filter((provider) => provider.present);
    assert.ok(present.length >= 2, `expected this layout's quarantine ledgers, found ${present.length}`);
    for (const rel of [CTM_QUARANTINE, AGENT_QUARANTINE]) {
      if (fs.existsSync(path.join(ROOT, rel))) {
        assert.ok(present.some((provider) => provider.rel === rel), `${rel} is in this tree and must be scanned`);
      }
    }
    const summary = res.stdout.match(/summary: scanned (\d+) provider\(s\), (\d+) present, (\d+) entr(?:y|ies), (\d+) expired, (\d+) expiring within 72 h/);
    assert.ok(summary, res.stdout);
    assert.equal(Number(summary[1]), providers.length, 'the scan and the report agree on the provider count');
    assert.equal(Number(summary[2]), present.length);
    assert.equal(Number(summary[3]), findings.length, 'every row of every present ledger is counted');
    assert.equal(Number(summary[4]) + Number(summary[5]), findingLines(res.stdout).length, 'one line per verdict');
    for (const line of findingLines(res.stdout)) {
      assert.match(line, /owner=\S+/);
      assert.match(line, /expires=\S+/);
    }
 // The scan is a pure read of the ledgers: each provider's own count is its rows, and every row
 // carries a parseable expiry and names the ledger it came from.
    for (const provider of present) {
      assert.equal(findings.filter((finding) => finding.path === provider.rel).length, provider.count, provider.rel);
    }
    assert.ok(findings.every((finding) => Number.isFinite(finding.expiresMs)), 'every row carries a parseable expiry');
  });
});
