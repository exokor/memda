#!/usr/bin/env node
'use strict';

// A repeatable census of the delivered FSEvents stream, so a churn question is a number
// instead of an anecdote.
//
// What it does: `fs.watch(root, { recursive: true })` on every root for N seconds, classify
// each delivered path with the regex table below, then print a human table or JSON
// { total, perSecond, categories: [{ name, count, share }] } sorted by count desc.
//
// Delivered events are what fseventsd emits after its own coalescing, so this under-counts
// what the kernel hands fseventsd. It is the same stream the gate and the app observe.
//
// It writes nothing to disk and starts no child process. Read-only: it never opens a watched
// path, never signals a process, and is safe to run against the live host (including against
// the primary's data dir — the census only reads the event stream).
//
// Usage:
//   node tools/fs-event-census.js --seconds N [--root DIR]... [--json] [--families]
//   defaults: --root $TMPDIR (os.tmpdir()) and ~/.memda/data
//
// Two additive things are reported, because counting events is not enough to attribute
// fseventsd growth: a path delivered 10,000 times is one unique path, and fseventsd's memory is
// driven by distinct names, not by event volume.
//   newUnique  per category: the number of DISTINCT paths delivered, capped at
//              NEW_UNIQUE_CAP (a Set of seen paths; once the cap is reached a further distinct
//              path flips `capped: true` and stops being counted).
//   families   with --families: the first path component under the TMPDIR root (`/T/` or
//              /private/tmp/, the "attributable root" idea), trailing random suffix
//              stripped, top FAMILY_TOP_N by newUnique.
//
// Exports (for the unit test, which drives them without watching anything):
//   classifyPath(p)        -> category name (pure)
//   categoryOf(p), familyOf(p) -> category / per-root family name (pure)
//   CATEGORY_NAMES         -> every category name, table order, 'other' last
//   createAggregator()     -> { record(p), report(seconds, {families}), counts, total }
//   parseArgs(argv)        -> { seconds, roots, json[, families] } | throws UsageError
//   formatTable(report)    -> string
//   runCensus(opts)        -> Promise<report>

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------------
// Category table. First match wins, so the order is part of the contract:
// a broker path lives *under* a temp dir, and a lock claim file can live inside
// either, so the specific rules come first and the tmp catch-all after them.
// The regexes are kept verbatim; only the labels are shortened for the
// human table. The one exception is the tool-session-trace row, whose original
// pattern named a particular vendor's dot-dir: it is generalized here to the
// same shape under any tool (see the row's comment).
// ---------------------------------------------------------------------------
const CATEGORY_TABLE = [
  // ".write-lock" covers both shapes: the claim file itself (core.db.write-lock) and the
  // uniquely named temp file hard-linked onto it (.core.db.write-lock.<pid>.<n>.<ts>.<rand>.tmp).
  { name: 'sqlite write-lock claim files', re: /\.write-lock/ },
  { name: 'test-slot broker', re: /ctm-memda-test-slots/ },
  { name: 'transcript archive cache', re: /transcript-archive-cache/ },
  { name: 'other test temp dirs', re: /\/T\/|\/private\/tmp\/|\/tmp\// },
  { name: 'git objects/refs', re: /\/\.git\// },
  // A CLI tool's local session-trace directory under a dot-dir in the home
  // (`~/.<tool>/trace/…`). The census is host-agnostic tooling, so
  // neither the label nor the pattern names a vendor.
  { name: 'tool session traces', re: /\/\.[a-z0-9-]+\/trace\// },
  { name: 'macOS apps (Library)', re: /\/Library\// },
];

const OTHER = 'other';

// Every name the report can carry, in table order, 'other' last.
const CATEGORY_NAMES = CATEGORY_TABLE.map((entry) => entry.name).concat([OTHER]);

// classifyPath: pure path -> category name. A missing/empty name is an event
// fseventsd delivered without a path (the watch root itself); it counts, unclassified.
function classifyPath(p) {
  const s = p === null || p === undefined ? '' : String(p);
  if (s === '') return OTHER;
  for (const entry of CATEGORY_TABLE) {
    if (entry.re.test(s)) return entry.name;
  }
  return OTHER;
}

// ---------------------------------------------------------------------------
// Families: the first path component under the TMPDIR root, with the
// caller's per-run random suffix stripped, is the unit that names "who created this".
// This mirrors the correlation window: ctm-queue-engine-v5ZBGj,
// ctm-queue-engine-A1b2C3 and ctm-queue-engine are one producer.
// ---------------------------------------------------------------------------
// The TMPDIR root takes two shapes on this host: os.tmpdir()'s `/…/var/folders/…/T/…`
// and the literal `/private/tmp/…` (`/tmp` is the same directory through a symlink).
const TMP_ROOT_RES = [/\/(?:private\/)?tmp\/([^/]+)/, /\/T\/([^/]+)/];
// A distinct-path Set is capped so a churning producer cannot grow the census unboundedly.
const NEW_UNIQUE_CAP = 200000;
// The report carries the leading producers only; the tail is noise.
const FAMILY_TOP_N = 15;
// The broker's own dir is one family whatever its staging children are named:
// the fixed staging names and the old mkdtemp names both land under it.
const CTM_SLOT_FAMILY = 'ctm-memda-test-slots';

// familyOf: pure path -> family name, or null when the path is not under a TMPDIR root.
function familyOf(p) {
  const s = p === null || p === undefined ? '' : String(p);
  if (s === '') return null;
  for (const re of TMP_ROOT_RES) {
    const m = s.match(re);
    if (m) return normalizeFamily(m[1]);
  }
  return null;
}

// normalizeFamily: strip the trailing random suffix in two passes (the regexes, in order):
// `-v5ZBGj` (separator + 6+ alnum) and then a trailing digit run (`-run-42`, `ab12`).
function normalizeFamily(component) {
  const name = String(component || '');
  if (name === '') return null;
  if (name.startsWith(CTM_SLOT_FAMILY)) return CTM_SLOT_FAMILY;
  const stripped = name.replace(/[-_.][A-Za-z0-9]{6,}$/, '').replace(/[-_.]?\d[\w.-]*$/, '');
  return stripped === '' ? name : stripped;
}

// ---------------------------------------------------------------------------
// Aggregator — no fs, no timers. A unit test drives this directly.
// ---------------------------------------------------------------------------
function createAggregator({ newUniqueCap = NEW_UNIQUE_CAP } = {}) {
  const cap = Number.isFinite(newUniqueCap) && newUniqueCap > 0 ? Math.floor(newUniqueCap) : NEW_UNIQUE_CAP;
  const counts = new Map();
  const unique = new Map(); // category name -> Set(paths)
  const cappedCategories = new Set();
  const familyCounts = new Map();
  const familyUnique = new Map(); // family name -> Set(paths)
  const cappedFamilies = new Set();
  let total = 0;

  // addUnique: a distinct path is one new unique path; past the cap the set is frozen and
  // the category/family is marked capped. A repeat of an already-seen path is never a
  // "cap" event, so a hot producer that keeps writing one name cannot raise the flag.
  function addUnique(map, capped, key, value) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    if (set.has(value)) return;
    if (set.size >= cap) {
      capped.add(key);
      return;
    }
    set.add(value);
  }

  return {
    // record returns the category it charged the path to (handy in tests).
    record(p) {
      const s = p === null || p === undefined ? '' : String(p);
      const name = classifyPath(s);
      total += 1;
      counts.set(name, (counts.get(name) || 0) + 1);
      addUnique(unique, cappedCategories, name, s);
      const family = familyOf(s);
      if (family) {
        familyCounts.set(family, (familyCounts.get(family) || 0) + 1);
        addUnique(familyUnique, cappedFamilies, family, s);
      }
      return name;
    },
    get total() {
      return total;
    },
    get counts() {
      return counts;
    },
    // report(seconds, { families }): the base JSON shape, { total, perSecond,
    // categories }, plus the additive family fields. Zero-count categories are kept so two runs
    // are comparable without diffing key sets; shares are count/total (0 when nothing was
    // delivered, never NaN). `families` is present only when asked for, so the base shape
    // that existing callers/tests pin is unchanged.
    report(seconds, options = {}) {
      const window = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      const categories = CATEGORY_NAMES.map((name) => {
        const count = counts.get(name) || 0;
        const seen = unique.get(name);
        return {
          name,
          count,
          share: total > 0 ? count / total : 0,
          newUnique: seen ? seen.size : 0,
          capped: cappedCategories.has(name),
        };
      });
      categories.sort((a, b) => (b.count - a.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const report = {
        total,
        perSecond: window > 0 ? Math.round((total / window) * 100) / 100 : 0,
        categories,
      };
      if (options && options.families) {
        const families = [...familyCounts.entries()].map(([name, count]) => {
          const seen = familyUnique.get(name);
          return { name, count, newUnique: seen ? seen.size : 0, capped: cappedFamilies.has(name) };
        });
        families.sort((a, b) => (b.newUnique - a.newUnique)
          || (b.count - a.count)
          || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        report.families = families.slice(0, FAMILY_TOP_N);
      }
      return report;
    },
  };
}

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------
class UsageError extends Error {}

const USAGE = 'usage: node tools/fs-event-census.js --seconds N [--root DIR]... [--json] [--families]';

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let seconds = null;
  let json = false;
  let families = false;
  const roots = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') throw new UsageError(USAGE);
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--families') {
      families = true;
      continue;
    }
    if (arg === '--seconds' || arg === '--root') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value\n${USAGE}`);
      i += 1;
      if (arg === '--seconds') {
        seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError(`--seconds must be a positive number, got ${JSON.stringify(value)}\n${USAGE}`);
      } else {
        roots.push(value);
      }
      continue;
    }
    throw new UsageError(`unknown argument ${JSON.stringify(arg)}\n${USAGE}`);
  }

  if (seconds === null) throw new UsageError(`--seconds is required\n${USAGE}`);
  const opts = { seconds, roots, json };
  // The key is present only when the flag was given: parseArgs' object shape is pinned by
  // The parseArgs test (deepEqual on { seconds, roots, json }) and by runCensus callers.
  if (families) opts.families = true;
  return opts;
}

function defaultRoots() {
  return [os.tmpdir(), path.join(os.homedir(), '.memda', 'data')];
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------
function formatTable(report, seconds) {
  const lines = [];
  const window = Number.isFinite(seconds) && seconds > 0 ? ` over ${seconds}s` : '';
  lines.push(`total ${report.total} events${window} (${report.perSecond}/s)`);
  lines.push(`${'count'.padStart(8)} ${'share'.padStart(6)}  category`);
  for (const category of report.categories) {
    lines.push(`${String(category.count).padStart(8)} ${(category.share * 100).toFixed(1).padStart(5)}%  ${category.name}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Watch loop
// ---------------------------------------------------------------------------
// Roots are watched as given; a nested pair (e.g. $TMPDIR and $TMPDIR/foo) would
// double-count, so a root that is inside another given root is dropped.
function dedupeRoots(roots) {
  const resolved = [];
  for (const root of roots) {
    let abs;
    try {
      abs = fs.realpathSync(root);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        // HANDLE: a root that does not exist on this host is reported and skipped,
        // never fatal — the census is instrumentation, a missing root is not a failure.
        process.stderr.write(`fs-event-census: skipping missing root ${root}\n`);
        continue;
      }
      throw err; // RETHROW: EACCES/EMFILE/ELOOP are real problems, not a missing root.
    }
    if (resolved.some((seen) => abs === seen || abs.startsWith(`${seen}${path.sep}`))) continue;
    resolved.push(abs);
  }
  return resolved;
}

// recordOne: fs.watch hands one name (string|Buffer), or an array of names on some
// platforms/Node versions; a null name means the root itself changed.
function recordOne(aggregator, root, name) {
  if (Array.isArray(name)) {
    for (const one of name) recordOne(aggregator, root, one);
    return;
  }
  if (name === null || name === undefined) {
    aggregator.record('');
    return;
  }
  aggregator.record(path.join(root, String(name)));
}

function runCensus({ seconds, roots, families = false } = {}) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError(`--seconds must be a positive number, got ${JSON.stringify(seconds)}\n${USAGE}`);
  const aggregator = createAggregator();
  const watched = dedupeRoots(roots && roots.length ? roots : defaultRoots());
  const watchers = [];

  for (const root of watched) {
    const watcher = fs.watch(root, { recursive: true }, (eventType, filename) => {
      recordOne(aggregator, root, filename);
    });
    watcher.on('error', (err) => {
      // REPORT: a watcher that dies mid-run shrinks the sample; say so and keep the
      // partial numbers rather than throwing away the whole window.
      process.stderr.write(`fs-event-census: watcher error on ${root}: ${err && err.message}\n`);
    });
    watchers.push(watcher);
  }

  return new Promise((resolve) => {
    // The window is the instrument's own fixed sampling duration (the --seconds
    // argument), never a recovery/resume deadline. It is deliberately NOT unref'd:
    // the timer is what ends the run, and with no surviving watcher it is the only
    // thing keeping the process alive.
    /* deadline-exempt: the census's own fixed sampling window (--seconds), never a recovery or resume deadline */
    setTimeout(() => {
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          /* expected: close() on an already-closed/never-started FSEvents watcher is
             idempotent in Node; a throw here must not lose the sampled counts. */
        }
      }
      resolve(aggregator.report(seconds, families ? { families: true } : {}));
    }, seconds * 1000);
  });
}

async function main(argv) {
  const opts = parseArgs(argv);
  const report = await runCensus(opts);
  process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : formatTable(report, opts.seconds)}\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      // HANDLE: a usage error is the user's typo (exit 2); anything else is a real fault.
      process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}

module.exports = {
  CATEGORY_NAMES,
  CATEGORY_TABLE,
  NEW_UNIQUE_CAP,
  FAMILY_TOP_N,
  CTM_SLOT_FAMILY,
  OTHER,
  UsageError,
  classifyPath,
  createAggregator,
  dedupeRoots,
  defaultRoots,
  familyOf,
  formatTable,
  normalizeFamily,
  parseArgs,
  runCensus,
};
