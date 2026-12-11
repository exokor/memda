'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The rehearsal's COPY carries links as links (the copy RECORDED a symlink and
// never created it, so the migrate step ran on a home with no links in it -- the real run's own
// link-carrying rule (files.js copyEntry: a link is recreated as a link, with the link text
// path-mapped) was never exercised against a real-shaped home).
//
//   * the copy holds each link with the expected target TEXT: an absolute target inside the home being
//     copied is re-rooted onto the copy root (the copy can never point back into the live install),
//     every other target -- absolute outside the home, or relative -- is kept byte for byte;
//   * the manifest keeps the SOURCE's own target text (`--restore` recreates what the source had);
//   * nothing is followed: the targets are hostile by construction (a `chmod 0o000` directory and a
//     dangling path would make any follow throw), and an fs spy over the whole run says no path
//     argument ever reached an outside target except as a symlink's TEXT, and no link path was touched
//     by anything but lstat/readlink/symlink.
//
// The overlay rework changed ONE link's fate, and this file pins the difference. `overlays/personal` is the
// overlay-layer link; the migrate step now TRANSLATES it (its own class, `translate-overlay`) instead
// of recreating it, so its target is read through -- deliberately -- and the migrated home gets a REAL
// directory whose JSON keys moved through the run's name map. Its target therefore lives in its own
// READABLE directory (not behind the hostile `chmod 0o000` one), and the "nothing is followed" rule
// stays exactly as strict for every other link. The COPY is untouched by this: it still carries all
// five links as links, and only the target side differs.
//
// Safety: everything is synthetic and under `os.tmpdir()` (asserted before the first write), including
// every target the links point at; the run's own scratch dir is under that same temp root, and
// `homedir` is the fixture HOME, so no real home, data dir or service is read or written.
//
// Privacy: this file is exported to a public repo, so no machine name, host name, owner name or
// session id appears in it; the shapes are generic (`example`-spelled fixtures, as fixtures/
// synthetic-home.js spells them).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { backupHome, MANIFEST_NAME } = require('../lib/migrate/backup');
// The archive class writes under `<target>/legacy-archive/<its path in the legacy home>`.
const { ARCHIVE_DIR_NAME } = require('../lib/migrate/files');
const { CURRENT, LEGACY } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');

const SENTINEL = 'bytes that live outside the home\n';
// The overlay layer's JSON keys are `<brand>_<brand>_<name>` feature ids, so a migrated one is spelled
// by the run's own name map (brand.js spells both sides; nothing here hardcodes a brand token).
const overlayKey = (brand) => `${brand.spellings[11]}_${brand.spellings[11]}_telemetry`;
const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

// `node:fs` with every path-taking method wrapped, so the run's own arguments are recorded. The
// migrator takes its `fs` from the same module object when a caller injects none, so wrapping the
// properties here is what the run calls (restored in a `finally` by the caller).
const SPY_METHODS = [
  'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'opendirSync', 'openSync', 'open',
  'createReadStream', 'readFileSync', 'writeFileSync', 'appendFileSync', 'copyFileSync', 'accessSync',
  'realpathSync', 'readlinkSync', 'symlinkSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'mkdirSync',
  'chmodSync', 'utimesSync', 'renameSync',
];
// The only methods that may touch a LINK's own path: listing/reading the link itself, and creating it.
// Every other method on a link path resolves it, which is the follow this test exists to forbid.
const LINK_SAFE = new Set(['lstatSync', 'readlinkSync', 'symlinkSync', 'lstat', 'readlink', 'symlink']);

function spyOnFs() {
  const calls = [];
  const original = new Map();
  for (const method of SPY_METHODS) {
    const fn = fs[method];
    if (typeof fn !== 'function') continue;
    original.set(method, fn);
    fs[method] = (...args) => {
      calls.push({ method, args });
      return fn.apply(fs, args);
    };
  }
  return {
    calls,
    restore() {
      for (const [method, fn] of original) fs[method] = fn;
    },
  };
}

const atOrUnder = (file, root) => file === root || file.startsWith(`${root}${path.sep}`);

/**
 * One synthetic legacy home shaped like a real one, plus the five link shapes a legacy home can hold. The link
 * NAMES are the manifest's own classes (file-classes.json: `sandbox-home`/`experiments` are archive,
 * `overlays` is translate-overlay, `imports`/`data/scratch` are copy): the apply on the copy classifies
 * by name, so a name nothing classifies refuses the run before the carrying is ever exercised.
 */
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-rehearse-links-')));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const outside = path.join(base, 'outside');
  const keychains = path.join(outside, 'keychains'); // an absolute directory OUTSIDE the home, with a sentinel
  const dangling = path.join(outside, 'gone', 'tool'); // an absolute target OUTSIDE the home that does not exist
  // The overlay layer's own directory, at the home's sibling. It is deliberately NOT under
  // `outside/`: the migrate step READS THROUGH the overlay link (class `translate-overlay`), so its
  // target is readable, while `outside/` stays the hostile proof that every OTHER link is never followed.
  const overlayLayer = path.join(base, 'overlay-layer');
  const locked = [keychains];
  t.after(() => {
    for (const dir of locked) {
      try {
        fs.chmodSync(dir, 0o700); // the run's mode, back before the tree is removed
      } catch {
        // expected: the fixture is already gone, or the mode was never changed
      }
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const dir of locked) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sentinel'), SENTINEL);
  }
  fs.mkdirSync(overlayLayer, { recursive: true });
  fs.writeFileSync(path.join(overlayLayer, 'feature-defaults.json'),
    `${JSON.stringify({ [overlayKey(LEGACY)]: true, note: 'kept' }, null, 2)}\n`);
  fs.writeFileSync(path.join(overlayLayer, 'notes.txt'), SENTINEL);

  const f = buildRealShapedHome({ base });
  const links = [
    { rel: 'sandbox-home/Library/Keychains', target: keychains },
    { rel: 'experiments/x/bin/tool', target: dangling },
    // The overlay layer: a link whose class translates it, so it lands in the migrated home as a REAL
    // directory (files.js translateOverlayContainer). `translated` keeps it out of the carried-as-a-link
    // assertions below without weakening them for the other four.
    { rel: 'overlays/personal', target: overlayLayer, translated: true },
    // The absolute target that is INSIDE the home being copied: re-rooted onto the copy, then carried
    // into the migrated home by the run's own path map.
    { rel: 'data/scratch', target: path.join(f.srcRoot, 'data', 'snapshots'), inside: 'data/snapshots' },
    // A relative target that climbs out of the home with `..`: kept as text, never resolved.
    { rel: 'imports', target: `..${path.sep}imports-real` },
  ];
  for (const link of links) {
    const full = path.join(f.srcRoot, link.rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(link.target, full);
  }
  return { base, f, links, outside: { keychains, dangling, root: outside }, overlayLayer, locked };
}

test('the rehearsal copy carries each link as a link (re-rooted inside the home), and never follows one', async (t) => {
  const { base, f, links, outside, locked } = fixture(t);
  const scratch = path.join(base, 'scratch');
  const copyRoot = path.join(scratch, 'source', LEGACY.homeDirName);
  const targetRoot = path.join(scratch, 'home', CURRENT.homeDirName);
  // Where each link lands in the migrated home (the archive class lands under legacy-archive/).
  const dstRel = {
    'sandbox-home/Library/Keychains': `${ARCHIVE_DIR_NAME}/sandbox-home/Library/Keychains`,
    'experiments/x/bin/tool': `${ARCHIVE_DIR_NAME}/experiments/x/bin/tool`,
    'overlays/personal': 'overlays/personal',
    'data/scratch': 'data/scratch',
    imports: 'imports',
  };

  for (const dir of locked) fs.chmodSync(dir, 0o000); // hostile: any follow through a link throws
  try {
    // The proof is only a proof if a follow really fails here.
    if (!runsAsRoot) assert.throws(() => fs.readdirSync(outside.keychains), { code: 'EACCES' }, 'the chmod-0o000 target refuses a list');
    assert.throws(() => fs.readFileSync(outside.dangling), { code: 'ENOENT' }, 'the dangling target refuses a read');

    const spy = spyOnFs();
    let result;
    try {
      result = await runMigrate({ verb: 'rehearse', from: f.srcRoot, scratch, keep: true, homedir: f.fromHome, platform: 'linux', log: () => {} });
    } finally {
      spy.restore();
    }

    // 1. the run goes: copied, migrated and verified, with nothing unaccounted and nothing refused.
    assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(result.rehearse.apply.ok, true, JSON.stringify(result.refusals));
    assert.equal(result.rehearse.verify.ok, true, JSON.stringify(result.refusals));
    assert.equal(result.rehearse.verify.mismatches, 0);
    assert.equal(result.rehearse.receipt.counts.filesUnaccounted, 0);
    assert.equal(result.rehearse.receipt.files.unaccounted, 0);
    assert.equal(result.rehearse.receipt.go, true, JSON.stringify(result.rehearse.receipt.failed));
    assert.equal(result.rehearse.sourceUnchanged, true, 'the source it read was not written to');

    // 2. the COPY holds each link, with the expected target text: only the inside-home target is
    // re-rooted onto the copy root, so the copy never points back into the live install. The overlay
    // layer is a link in the copy too -- the rehearsal COPY carries every link as a link; only the
    // migrate step's own target translates it.
    for (const link of links) {
      const copyLink = path.join(copyRoot, link.rel);
      assert.equal(fs.lstatSync(copyLink).isSymbolicLink(), true, `${link.rel} is a link in the copy`);
      const expected = link.inside ? path.join(copyRoot, link.inside) : link.target;
      assert.equal(fs.readlinkSync(copyLink), expected, `${link.rel} target text in the copy`);
    }

    // ... and the MANIFEST keeps the source's own target text: `--restore` recreates what the source
    // had, never the copy's re-rooted spelling.
    const manifest = JSON.parse(fs.readFileSync(path.join(scratch, 'source', MANIFEST_NAME), 'utf8'));
    const recorded = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    for (const link of links) assert.equal(recorded.get(link.rel).target, link.target, `${link.rel} in the manifest`);
    assert.equal(result.rehearse.copy.symlinks, links.length, JSON.stringify(result.rehearse.copy));

    // 3. the TARGET holds each CARRIED link too (files.js copyEntry): the run carries links as links, and
    // the inside-home one points into the migrated home rather than back at the copy. The overlay layer is
    // the one exception -- its class translates it -- and is asserted on its own just below.
    const carried = links.filter((link) => !link.translated);
    for (const link of carried) {
      const dst = path.join(targetRoot, dstRel[link.rel]);
      assert.equal(fs.lstatSync(dst).isSymbolicLink(), true, `${link.rel} is a link in the target`);
      const expected = link.inside ? path.join(targetRoot, link.inside) : link.target;
      assert.equal(fs.readlinkSync(dst), expected, `${link.rel} target text in the target`);
    }

    // ... except the overlay layer, which is NOT a link in the migrated home. Its class reads
    // the layer THROUGH the copy's link and writes REAL files, moving every JSON key through the run's
    // name map, so a later write into the migrated home can never reach the tree the link pointed at.
    const overlayDst = path.join(targetRoot, dstRel['overlays/personal']);
    assert.equal(fs.lstatSync(overlayDst).isSymbolicLink(), false, 'the overlay layer is not a link in the target');
    assert.equal(fs.statSync(overlayDst).isDirectory(), true, 'the overlay layer is a real directory in the target');
    const translated = JSON.parse(fs.readFileSync(path.join(overlayDst, 'feature-defaults.json'), 'utf8'));
    assert.equal(translated[overlayKey(CURRENT)], true, 'the overlay key moved through the run map');
    assert.equal(translated[overlayKey(LEGACY)], undefined, 'the legacy spelling did not survive');
    assert.equal(translated.note, 'kept', 'a key with no brand token is kept as written');
    assert.equal(fs.readFileSync(path.join(overlayDst, 'notes.txt'), 'utf8'), SENTINEL, 'a non-JSON overlay file rides byte-identically');

    // 4. nothing followed a CARRIED link: the spy saw the links CREATED (so it covers this code path),
    // and every path argument it recorded is either an ordinary path or a link's own path reached by
    // lstat/readlink/symlink -- never a path under the outside targets, and never a link path resolved
    // by anything else. `<base>/outside` holds nothing but the carried links' targets, so any mention of
    // it is a follow.
    //
    // The overlay link is deliberately outside this rule: its class resolves it (that is the fix), so it
    // is not in `resolved` and its target lives outside `outside/`. Its translate semantics -- key map,
    // mode, byte-identical non-JSON, idempotence -- are the overlay test's own subject
    // (tests/migrate-overlay-symlink.test.js); here it is pinned only as "a real directory, not a link".
    const dstOf = (link) => path.join(targetRoot, dstRel[link.rel]);
    const resolved = new Set();
    for (const link of carried) {
      resolved.add(path.join(f.srcRoot, link.rel));
      resolved.add(path.join(copyRoot, link.rel));
      resolved.add(dstOf(link));
    }
    const created = spy.calls.filter((call) => call.method === 'symlinkSync'
      && links.some((link) => path.join(copyRoot, link.rel) === call.args[1]));
    assert.equal(created.length, links.length, 'each link was created once in the copy (the copy never translates)');
    const createdInTarget = spy.calls.filter((call) => call.method === 'symlinkSync'
      && carried.some((link) => dstOf(link) === call.args[1]));
    assert.equal(createdInTarget.length, carried.length, 'each carried link was created once in the target, and no other link was');
    const violations = [];
    for (const call of spy.calls) {
      call.args.forEach((arg, index) => {
        if (typeof arg !== 'string') return;
        if (atOrUnder(arg, outside.root)) {
          // The one legitimate mention of an outside target: a symlink's TEXT. Writing a link
          // (symlinkSync(target, dest)) never resolves the target, so the text may name anything.
          const isLinkText = call.method === 'symlinkSync' && index === 0 && resolved.has(call.args[1]);
          if (!isLinkText) violations.push(`${call.method}(${arg})`);
          return;
        }
        if (resolved.has(arg) && !LINK_SAFE.has(call.method)) {
          // The run now resolves its own DESTINATION path before writing it -- assertWritable's
          // escape guard refuses a destination whose realpath leaves the target root, and a
          // `realpathSync` resolves a path's links without reading a byte of the target. That one call is
          // legitimate for every destination under the target root; nothing else may resolve a link path.
          if (call.method === 'realpathSync' && atOrUnder(arg, targetRoot)) return;
          violations.push(`${call.method}(${arg})`);
        }
      });
    }
    assert.deepEqual(violations, [], 'no outside target was read, listed, stat\'ed through or opened');
  } finally {
    for (const dir of locked) fs.chmodSync(dir, 0o700);
  }
});

test('backupHome: only an absolute target inside the home is re-rooted, the manifest keeps the source text', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-rehearse-links-unit-')));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'owner');
  const sourceRoot = path.join(home, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'file.txt'), 'synthetic\n');
  const outsideDir = path.join(base, 'outside');
  const outsideFile = path.join(outsideDir, 'file.txt');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, SENTINEL);

  const shapes = {
    'data/inside': path.join(dataDir, 'file.txt'), // absolute, inside the home -> re-rooted
    'data/home': sourceRoot, // the home root itself -> re-rooted onto the copy root
    'data/outside': outsideFile, // absolute, outside the home -> byte for byte
    'data/up-and-out': '../outside/file.txt', // relative, climbing out -> kept byte for byte
    'data/relative': 'file.txt', // relative, inside -> byte for byte
    'data/sibling': path.join(base, 'elsewhere'), // absolute outside, and absent -> byte for byte
  };
  for (const [rel, target] of Object.entries(shapes)) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(sourceRoot, rel));
  }
  const destRoot = path.join(base, 'copy');
  const out = backupHome({ home: sourceRoot, to: destRoot, log: () => {} });
  assert.equal(out.ok, true, JSON.stringify(out.refusals));
  assert.equal(out.totals.symlinks, Object.keys(shapes).length);

  const copyRoot = path.join(destRoot, LEGACY.homeDirName);
  for (const [rel, target] of Object.entries(shapes)) {
    const expected = path.isAbsolute(target) && (target === sourceRoot || atOrUnder(target, sourceRoot))
      ? path.join(copyRoot, path.relative(sourceRoot, target) || '.')
      : target;
    assert.equal(fs.readlinkSync(path.join(copyRoot, rel)), expected, `${rel} in the copy`);
    // The manifest records the SOURCE's own text, whatever the copy holds.
    const entry = out.manifest.entries.find((e) => e.path === rel);
    assert.deepEqual([entry.kind, entry.target], ['symlink', target], `${rel} in the manifest`);
  }
  // The copy root itself is what an inside-home target is re-rooted onto, spelled as the copy's root.
  assert.equal(fs.readlinkSync(path.join(copyRoot, 'data/home')), copyRoot);
  assert.equal(fs.readlinkSync(path.join(copyRoot, 'data/inside')), path.join(copyRoot, 'data/file.txt'));
});
