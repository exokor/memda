'use strict';

// A test that
// cannot run on a platform -- it compiles a Swift Mach-O helper, installs a launchd plist, reads a
// macOS-only path -- is DECLARED, never silently skipped. Release mode (tools/task-verdict.js)
// refuses every skip that is not in the file's expectedSkips; this manifest is the one checked-in
// source of that list, per project, at <project>/tests/platform-skips.json.
//
// Unlike quarantine.json there is no expiry: a platform fact does not decay. Every entry still
// names one exact test (no wildcard), the platforms it cannot run on, the reason the test itself
// skips with, an owner and a creation date. A missing manifest is an empty one; a malformed one
// throws, so a typo can never quietly widen what release mode accepts.

const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_FIELDS = Object.freeze(['file', 'test', 'platforms', 'reason', 'owner', 'created']);
const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32']);

// --- OSS residue guard (design rule) ------------------------------------------
// This manifest is exported into the open-source tree, so no field may carry a personal
// home path or a deny term (the export routing registry `denyTerms`). The one field that
// historically did is `owner`, which was the maintainer's login: it is a "who to ask"
// label, not data, so a personal-looking owner normalizes to NEUTRAL_OWNER.
//
// The home-path rule needs a USER SEGMENT (the POSIX home prefix followed by a name), not
// the bare prefix token: one legitimate test title quotes that bare token while asserting
// the installer template never hard-codes a home path, and release mode matches the title
// verbatim (see tests-integration/nightly-install.test.js), so it must stay.
const NEUTRAL_OWNER = 'maintainer';
const HOME_PATH_RE = /(?:\/Users\/|\/home\/)[A-Za-z0-9_.-]+|[A-Za-z]:\\Users\\/;

let denyTermCache = null;
function denyTermRegexes() {
  if (denyTermCache) return denyTermCache;
  let terms = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'export', 'routing.json'), 'utf8'));
    for (const [kind, list] of Object.entries(cfg.denyTerms || {})) {
      if (kind.startsWith('_') || !Array.isArray(list)) continue;
      for (const term of list) terms.push({ label: `${kind}:${term.name}`, re: new RegExp(term.re, 'i') });
    }
  } catch {
    /* expected: no routing.json beside this lib (a bare fixture checkout) -- the home-path
       rule below still applies; an unresolvable term list is not a schema failure. */
    terms = [];
  }
  denyTermCache = terms;
  return terms;
}

// null when the text is safe to export; otherwise a short reason naming what matched.
function residueReason(value) {
  if (typeof value !== 'string') return null;
  if (HOME_PATH_RE.test(value)) return 'a personal home path';
  for (const term of denyTermRegexes()) if (term.re.test(value)) return `the deny term ${term.label}`;
  return null;
}

function neutralizeOwner(owner) {
  return residueReason(owner) ? NEUTRAL_OWNER : owner;
}

class PlatformSkipsValidationError extends Error {}

function validatePlatformSkips(data, source = 'platform-skips.json') {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.entries)) {
    throw new PlatformSkipsValidationError(`${source}: must be an object with an "entries" array`);
  }
  if (Object.keys(data).some((key) => key !== 'entries')) throw new PlatformSkipsValidationError(`${source}: only "entries" is allowed at the top level`);
  const seen = new Set();
  data.entries.forEach((entry, i) => {
    const where = `${source}: entries[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new PlatformSkipsValidationError(`${where} must be an object`);
    for (const field of REQUIRED_FIELDS) {
      if (!Object.hasOwn(entry, field)) throw new PlatformSkipsValidationError(`${where} missing required field "${field}" (schema: ${REQUIRED_FIELDS.join(', ')})`);
    }
    const extra = Object.keys(entry).filter((key) => !REQUIRED_FIELDS.includes(key));
    if (extra.length) throw new PlatformSkipsValidationError(`${where} has unknown field(s): ${extra.join(', ')}`);
    for (const field of ['file', 'test', 'reason', 'owner', 'created']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new PlatformSkipsValidationError(`${where}.${field} must be a non-empty string`);
    }
    if (entry.test === '*' || entry.file.includes('*')) throw new PlatformSkipsValidationError(`${where} must name one exact file and test (no wildcard)`);
    for (const field of ['file', 'test', 'reason', 'owner', 'created']) {
      const reason = residueReason(entry[field]);
      if (reason) throw new PlatformSkipsValidationError(`${where}.${field} carries ${reason}; this manifest is exported (run the lib's --write mode to normalize it)`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.created)) throw new PlatformSkipsValidationError(`${where}.created must be YYYY-MM-DD`);
    if (!Array.isArray(entry.platforms) || !entry.platforms.length || entry.platforms.some((p) => !PLATFORMS.includes(p))) {
      throw new PlatformSkipsValidationError(`${where}.platforms must be a non-empty subset of ${PLATFORMS.join(', ')}`);
    }
    const key = `${entry.file}::${entry.test}`;
    if (seen.has(key)) throw new PlatformSkipsValidationError(`${where} duplicates ${key}`);
    seen.add(key);
  });
  return data;
}

function loadPlatformSkips(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { entries: [] };
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new PlatformSkipsValidationError(`${file}: invalid JSON (${error.message})`);
  }
  return validatePlatformSkips(data, file);
}

// { [relFile]: [testName, ...] } for the platform this process runs on.
function expectedSkipsFor(data, platform = process.platform) {
  const out = {};
  for (const entry of data.entries) {
    if (!entry.platforms.includes(platform)) continue;
    (out[entry.file] ||= []).push(entry.test);
  }
  return out;
}

// The manifest's one write mode: normalize every personal-looking owner to NEUTRAL_OWNER,
// re-validate (so a residue-carrying field can never be emitted), then write canonical
// JSON. `--write <manifest>` regenerates a checked-in manifest in place; a caller with
// ledger data in hand calls writePlatformSkips directly.
function writePlatformSkips(file, data) {
  const entries = (data.entries || []).map((entry) => ({ ...entry, owner: neutralizeOwner(entry.owner) }));
  const normalized = validatePlatformSkips({ ...data, entries }, file);
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

module.exports = {
  validatePlatformSkips,
  loadPlatformSkips,
  expectedSkipsFor,
  writePlatformSkips,
  neutralizeOwner,
  residueReason,
  PlatformSkipsValidationError,
  REQUIRED_FIELDS,
  PLATFORMS,
  NEUTRAL_OWNER,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--write');
  if (index < 0 || !args[index + 1]) {
    process.stderr.write('usage: node tools/platform-skips-lib.js --write <manifest.json>\n');
    process.exitCode = 2;
  } else {
    try {
      const target = path.resolve(args[index + 1]);
      // Parsed raw, never through loadPlatformSkips: normalizing is exactly what a
      // residue-carrying ledger needs, and the loader's own guard would refuse it first.
      writePlatformSkips(target, JSON.parse(fs.readFileSync(target, 'utf8')));
      process.stdout.write(`[platform-skips] wrote ${path.relative(process.cwd(), target)}\n`);
    } catch (err) {
      process.stderr.write(`[platform-skips] ${err.message}\n`);
      process.exitCode = 1;
    }
  }
}
