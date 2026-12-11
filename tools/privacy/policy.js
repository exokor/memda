'use strict';

// The ONE policy loader (OSS leak prevention): every term, host, identity,
// allow entry and publish root comes from the export routing registry, through
// loadPolicy(). No caller falls back to an empty list -- a missing or unparsable routing.json, an
// invalid or expired allow entry, a retired privacy.canaries section or a routing.json that is not
// routed personal is a PolicyError (exit 2), which is the whole point: "the scanner's
// terms come only from gitignored files, and a read error gives []" is over.
//
// Two things this module is careful about:
//   * the byte-level shape of an error, never a value: no report, log or test output
//     carries a matched term. Every message here names an index, a field or a term id, never the
//     value it was checking;
//   * what the hash covers: policy.sha256 is the canonical-JSON hash of the routing slice
//     { denyTerms, hostMap of dest, privacy } (see canonicalSlice), plus the CONSUMER a run named
//     when it named one -- two consumers never share a sha. The terms a local gitignored
//     denylist adds are deliberately OUTSIDE it, so a local checkout and CI agree on the
//     hash of the policy that is checked in.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// The ONE term matcher is gitleaks now, so the JS-side helper this loader needs is
// the POSIX-ERE translation only -- and it lives in the engine's own matcher module (it moved
// there: tools/privacy/** routes oss, so it may not require a file that stays in tools).
const { posixToJs } = require('./match');

// The engine routes to OSS and ships to the destination, where the export tooling does not exist at
// all: the routing compiler is therefore required OPTIONALLY. Its absence is only ever reached on a
// tree with no routing.json -- destination mode --
// where loadPolicy never compiles routing (see loadGenericPolicy). A tree that HAS routing.json and
// no compiler is a broken install, and every path that needs the compiler fails closed.
let routingModule = null;
try {
  // export: optional (tools/export/** stays in tools; an exported tree is policy-less by design)
  routingModule = require('../export/lib/routing');
} catch { routingModule = null; }

/** The routing compiler, or a PolicyError when this tree has none (destination mode never gets here). */
function routingCompiler() {
  if (routingModule === null) {
    throw new PolicyError('routing-module-missing',
      'the routing compiler (tools/export/lib/routing.js) is not present in this tree');
  }
  return routingModule;
}

// The glob matcher the routing module compiles `rules[].match` with, required the same OPTIONAL way
// and for the same reason. `privacy.destinationAllow` reuses THIS matcher, never a second one: the
// allowance is a statement about routing paths, so it has to read them the way the routing does.
let globModule = null;
try {
  // export: optional (tools/export/** stays in tools; an exported tree is policy-less by design)
  globModule = require('../export/lib/glob');
} catch { globModule = null; }

/**
 * The routing module's own glob matcher, or a PolicyError when this tree carries no routing modules.
 * Only a `privacy.destinationAllow` entry can reach the error: without one nothing needs a glob.
 */
function globMatcher(globs) {
  if (globModule === null) {
    throw new PolicyError('destination-allow-invalid',
      'the routing glob compiler (tools/export/lib/glob.js) is not present in this tree, '
      + 'so privacy.destinationAllow cannot be matched');
  }
  return globModule.compileGlobs(globs);
}

/**
 * The public-part module. Required at CALL time, never at load time: ./public-policy.js
 * validates a part with this file's own validators, so a load-time require in either direction would
 * hand the other a half-built module. Both directions are lazy instead, and the cycle never exists.
 */
function publicPolicyModule() {
  return require('./public-policy');
}

// routing.json's own repo path, the one file that must route personal (if it were ever
// routed oss, every term would ship in it).
const ROUTING_REPO_PATH = 'tools/export/routing.json';
const TERM_CLASSES = ['company', 'owner', 'fleet', 'hosted'];
// The ONE check name `privacy.destinationAllow` opts into by NAME rather than by term class: a
// private-content finding carries no class (its rule is the fingerprint match, not a term).
const PRIVATE_CONTENT_CHECK = 'private-content';
// A waiver is { rule, valueSha256, path | pathSha256, owner, reason, created, expires }.
// `path` and `pathSha256` are mutually exclusive and exactly one is required; there is no path-only
// waiver, and the value digest is never optional.
const WAIVER_FIELDS = ['rule', 'valueSha256', 'owner', 'reason', 'created', 'expires'];
const BINARY_ALLOW_FIELDS = ['sha256', 'path', 'owner', 'reason', 'created', 'expires'];
// A term may carry its CP class as `cp`; it is the ONE extra field a term
// object may hold, it is optional, and it is nothing but a label the gate buckets findings by.
const CP_TAG_RE = /^CP-[1-8]$/;
const SEVERITIES = ['error', 'review'];
const SHA256_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A policy that cannot be loaded or trusted. exit 2 is the CLI contract. */
class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
    this.exitCode = 2;
  }
}

const verify = (condition, code, message) => {
  if (!condition) throw new PolicyError(code, message);
};

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** `2000-01-01` and no other shape; a real calendar day, not just three groups of digits. */
function isCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The `YYYY-MM-DD` day of a timestamp, UTC -- the comparison an allow entry's expiry makes. */
const utcDay = (millis) => new Date(millis).toISOString().slice(0, 10);

/**
 * The optional `cp` tag of a term entry: `CP-1`..`CP-8` or absent, carried onto the term
 * object unchanged. Nothing else in this module reads it -- it is the company gate's bucket -- but a
 * malformed tag is refused here (code `terms-invalid` / `review-terms-invalid`) rather than at the
 * gate, so one policy has one owner of its own shape. The message names the entry position and the
 * field, never a value.
 */
function termCpTag(entry, label, code) {
  if (entry.cp === undefined) return undefined;
  verify(typeof entry.cp === 'string' && CP_TAG_RE.test(entry.cp), code,
    `${label}.cp is not a CP-1..CP-8 tag`);
  return entry.cp;
}

/** A literal denylist entry -> a regex source that matches exactly that text. */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** JSON with sorted object keys at every level: two runs over the same value serialize the same. */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

/**
 * The routing slice policy.sha256 is taken over: the deny terms, this destination's host map and
 * the whole `privacy` section. Exported so a test can recompute the hash from the routing file
 * instead of trusting this module's own answer.
 */
function canonicalSlice(cfg, dest = 'oss', consumer = undefined) {
  const slice = {
    denyTerms: cfg.denyTerms || {},
    hostMap: (cfg.destinations && cfg.destinations[dest] && cfg.destinations[dest].hostMap) || [],
    privacy: cfg.privacy || {},
  };
  // The severity a run USES depends on the consumer it names, so a consumer
  // is part of the hashed slice exactly when one is set -- two consumers never share a sha. With no
  // consumer the slice is byte-for-byte the three fields it has always been.
  return consumer === undefined ? slice : { ...slice, consumer };
}

/**
 * The local denylist chain tools/check-private-data.js reads, in the same order: two files under
 * toolsRoot and two under the home directory. Additive only (local gitignored files only ADD
 * terms).
 *
 * The second root spelling is built from its stem rather than spelled out, and that is deliberate:
 * `tools/privacy/**` ROUTES OSS, so this module ships to the destination, and the destination
 * scans its own source with the config generated from this very policy -- whose `local-hostname`
 * structural rule (`[a-z0-9-]+\.local`) would match the mDNS-looking tail of a file name spelled
 * contiguously here. A file name is not a host, so the engine must not report itself red in the
 * tree it ships to; the chain's NAMES are unchanged, and so is what is read.
 */
const DENYLIST_FILE = '.private-data-denylist';
const DENYLIST_OVERRIDE_SUFFIX = '.local';
function localDenylistFiles(toolsRoot, homeDir) {
  return [
    path.join(toolsRoot, DENYLIST_FILE),
    path.join(toolsRoot, `${DENYLIST_FILE}${DENYLIST_OVERRIDE_SUFFIX}`),
    path.join(homeDir, '.codex', 'private-data-denylist'),
    path.join(homeDir, '.codex', 'memories', 'private-data-denylist'),
  ];
}

/**
 * The files a policy READ as its own input, as absolute paths, and the ONE place that
 * decides which they are. A local denylist line IS a term, so the file that carries the chain is a
 * finding on itself (`term:local#N`) whenever the scanned tree contains it -- a `--tree` scan of the
 * tools root, or the copied-builder fixture. scan.js excludes exactly this list from every check;
 * deriving it here rather than from a hard-coded name or extension pattern means a change to the
 * chain cannot silently stop being excluded.
 *
 * The export routing config is deliberately NOT in this list: it routes personal, and the routing
 * filter is what keeps its own terms out of a tools-source report. A TREE source has no routing at
 * all, and reporting its content there is measured and pinned by tests/privacy-scan.test.js
 * -- an exclusion list is not the mechanism that is supposed to silence the policy file.
 */
function policyInputFiles(toolsRoot, homeDir) {
  return localDenylistFiles(toolsRoot, homeDir).filter((file) => fs.existsSync(file));
}

/** One denylist file's non-comment lines, exactly as check-private-data.js splits them. */
function parseDenylist(text) {
  return text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/**
 * The local terms, one `local#<n>` per denylist line, in file order. An ABSENT file adds nothing; a
 * file that exists and cannot be read is a PolicyError, never a silent [] (that bug). The
 * message names the file's own basename, never its absolute path: a home directory carries the
 * owner's name.
 */
function localTerms(files) {
  const terms = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new PolicyError('denylist-unreadable',
        `local denylist ${path.basename(file)} is present but unreadable (${error.code})`);
    }
    for (const value of parseDenylist(text)) {
      terms.push({
        id: `local#${terms.length}`,
        class: 'local',
        value: escapeRegExp(value),
        mode: 'substring',
        joinCamel: false,
      });
    }
  }
  return terms;
}

// ── Engine side: the private term policy INSTALLED on this machine ────────────────────────
//
// The destination-mode engine has no routing.json to carry terms (guard b), so a machine that
// declares it carries a private policy -- a workspace-manifest entry with a `policy` command -- also
// installs that policy as JSON under `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/privacy/`. Every
// `*.json` there is an EXTRA deny-term source: additive only, exactly like the local denylist chain
// above, and never a substitute for a real tools policy (which always wins when routing.json exists).
//
// File shape:
//   { "schema": 1, "source": "<repo id>",
//     "terms": [ { "id": "t1", "literal": "..." }, { "id": "t2", "regex": "..." } ] }
//
// A term's id is namespaced `installed:<file basename>#<id>`, so a report line
// (`term:installed:<file>#<id>`) names WHICH installed file and term matched and never the value:
// Holds here too. A present-but-invalid file is a PolicyError (exit 2) -- a broken installed
// policy may not silently weaken a scan to "no terms" (bug, one level out).
const INSTALLED_POLICY_SCHEMA = 1;
const PRIVACY_CONFIG_PARTS = ['ctm-memda', 'privacy'];

// The workspace-manifest reader, required the same OPTIONAL way as the routing modules: it lives in
// packages/shared and ships with the engine, but a fixture tree copies the engine alone (the guard
// fixture under tests-integration copies tools/ into a temp root and carries no packages/), so an
// unresolvable reader is a normal state, not a crash. null when this tree links no reader; a reader
// loaded by a computed path would be a second, undeclared dynamic require
// (tools/dynamic-require-lint.js). Only ever reached through `requireInstalledPolicy`, whose callers
// all pass a dataDir.
function resolveWorkspaceManifest() {
  try {
    return require('@memda/shared/workspace-manifest');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

// The two manifest file names, mirrored from packages/shared/workspace-manifest.js (SHARED_FILE /
// LOCAL_FILE) so the check below works in a tree that does not carry that module: a data directory
// with neither file declares no workspace at all, which is why the missing reader does not matter
// there. A directory that DOES hold one is a workspace this tree cannot read -> unmeasured (exit 2).
const MANIFEST_FILE_NAMES = ['fleet-sync.json', 'fleet-sync.local.json'];

function manifestFilePresent(dataDir) {
  return MANIFEST_FILE_NAMES.some((name) => fs.existsSync(path.join(dataDir, name)));
}

/**
 * The machine's workspace and the reader that produced it, `{manifest, workspace}`, or `null` when
 * this machine declares no workspace at all. No manifest file in `dataDir` (a scratch HOME, a bare
 * CI box) is null whether or not the reader resolves; a manifest file this tree has no reader for is
 * a PolicyError, never a silent "nothing declares a policy". `reader` is injectable so that
 * three-way decision is testable in a tree where the reader always resolves.
 */
function readWorkspaceForPolicy({ dataDir, homeDir = os.homedir(), reader } = {}) {
  const manifest = reader ? reader() : resolveWorkspaceManifest();
  if (manifest === null) {
    if (!manifestFilePresent(dataDir)) return null;
    throw new PolicyError('workspace-manifest-missing',
      'the workspace manifest is present in the data directory, but packages/shared/workspace-manifest.js '
      + 'is not resolvable in this tree, so the policy it declares cannot be read; this scan is unmeasured');
  }
  return { manifest, workspace: manifest.readWorkspace({ dataDir, home: homeDir }) };
}

/**
 * `${XDG_CONFIG_HOME:-<home>/.config}`. An empty or whitespace XDG_CONFIG_HOME means "unset" (the
 * XDG spec), never the filesystem root. `env`/`homeDir` are injectable so a test never reads the
 * real config directory.
 */
function configHomeDir({ env = process.env, homeDir = os.homedir() } = {}) {
  const xdg = env && typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  return xdg === '' ? path.join(homeDir, '.config') : path.resolve(xdg);
}

/** The directory the machine installs private term policies into. */
function installedPolicyDir({ env = process.env, homeDir = os.homedir() } = {}) {
  return path.join(configHomeDir({ env, homeDir }), ...PRIVACY_CONFIG_PARTS);
}

/**
 * Every installed `*.json` policy in `dir`, sorted for a stable report; an absent directory is an
 * empty list (a machine that installs none is not an error by itself -- the REQUIREMENT is what
 * decides that, in requireInstalledPolicy). A leading-dot name is skipped: `*.json` does not match
 * it. A directory that exists and cannot be read is a PolicyError, never a silent [].
 */
function installedPolicyFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw new PolicyError('installed-policy-unreadable',
      `the installed privacy policy directory is present but unreadable (${error.code || error.name})`);
  }
  return names
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .sort()
    .map((name) => path.join(dir, name));
}

/**
 * The terms an installed policy file declares, each namespaced by the file's own basename. `literal`
 * becomes an escaped substring; `regex` is taken as a JS regex source (validated by compiling it).
 * Exactly one of the two is required. Every message names a file basename, an index and an id, never
 * a term value.
 */
function readInstalledPolicies(files) {
  const terms = [];
  for (const file of files) {
    const label = path.basename(file);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new PolicyError('installed-policy-unreadable',
        `installed privacy policy ${label} is present but unreadable (${error.code || error.name})`);
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      // `error.name` only: a JSON.parse message can quote the offending input, i.e. a term value.
      throw new PolicyError('installed-policy-invalid', `installed privacy policy ${label} is not JSON (${error.name})`);
    }
    verify(doc !== null && typeof doc === 'object' && !Array.isArray(doc),
      'installed-policy-invalid', `installed privacy policy ${label} must contain a JSON object`);
    verify(doc.schema === INSTALLED_POLICY_SCHEMA,
      'installed-policy-invalid', `${label}.schema must be ${INSTALLED_POLICY_SCHEMA}`);
    verify(Array.isArray(doc.terms), 'installed-policy-invalid', `${label}.terms must be an array`);
    doc.terms.forEach((entry, index) => {
      const at = `${label}:terms[${index}]`;
      verify(entry !== null && typeof entry === 'object' && !Array.isArray(entry),
        'installed-policy-invalid', `${at} is not an object`);
      verify(isNonEmptyString(entry.id), 'installed-policy-invalid', `${at} has no non-empty id`);
      const hasLiteral = isNonEmptyString(entry.literal);
      const hasRegex = isNonEmptyString(entry.regex);
      verify(hasLiteral !== hasRegex, 'installed-policy-invalid',
        `${at} needs exactly one of literal or regex`);
      const value = hasLiteral ? escapeRegExp(entry.literal) : entry.regex;
      let compiled;
      try {
        compiled = new RegExp(value, 'gi');
      } catch (error) {
        throw new PolicyError('installed-policy-invalid', `${at} is not a valid regex (${error.name})`);
      }
      verify(compiled.source !== '(?:)', 'installed-policy-invalid', `${at} matches every position`);
      terms.push({
        id: `installed:${label}#${entry.id}`,
        class: 'installed',
        value,
        mode: 'substring',
        joinCamel: false,
        severity: 'error',
      });
    });
  }
  return terms;
}

/**
 * Required-ness: the ONE function the hooks and the landing gate share. When the machine's
 * workspace manifest DECLARES a private policy (`declaresPrivatePolicy`) but installs no policy file,
 * a destination-mode scan is UNMEASURED (exit 2) -- never a silent pass with fewer terms. Called
 * ONLY with an explicit `dataDir`, so the library callers that pass none keep today's behaviour
 * exactly and never read the real `~/.memda`.
 */
function requireInstalledPolicy({ dataDir, homeDir = os.homedir(), env = process.env, reader } = {}) {
  const files = installedPolicyFiles(installedPolicyDir({ env, homeDir }));
  const read = readWorkspaceForPolicy({ dataDir, homeDir, reader });
  const required = read !== null && read.manifest.declaresPrivatePolicy(read.workspace);
  if (required && files.length === 0) {
    throw new PolicyError('installed-policy-missing',
      'a workspace repo declares a private policy, but no policy file is installed under the privacy '
      + 'config directory; install one, or this scan is unmeasured');
  }
  return { required, files };
}

/**
 * The routing classes, in order, each entry translated from POSIX ERE to a JS regex source. An
 * entry that opts into the token judge has to carry a reason -- the reason is what a reviewer reads
 * when it decides the term is worth its false positives.
 *
 * A term's `id` is its neutral `name`, never its array
 * position. Removing a term from the MIDDLE of a class must not renumber the terms after it: every
 * report line, redaction token and waiver rule id (`term:<id>`) is that id, so positional identity
 * would silently re-point a reviewed waiver at another term. The name is therefore required and
 * unique across the whole routing file ('term-name-duplicate'), and the validation messages name the
 * entry positionally (`company[3]`) -- printing the name would print the value it is refusing.
 */
function routingTerms(denyTerms) {
  const terms = [];
  const byName = new Map();
  for (const cls of TERM_CLASSES) {
    const entries = denyTerms[cls];
    if (entries === undefined) continue;
    verify(Array.isArray(entries), 'terms-invalid', `denyTerms.${cls} must be an array`);
    entries.forEach((entry, index) => {
      const label = `${cls}[${index}]`;
      verify(entry && typeof entry === 'object' && !Array.isArray(entry), 'terms-invalid', `${label} is not an object`);
      verify(isNonEmptyString(entry.name), 'terms-invalid', `${label} has no non-empty name`);
      const id = entry.name;
      verify(!byName.has(id), 'term-name-duplicate', `${label} reuses the name of ${byName.get(id)}`);
      byName.set(id, label);
      verify(isNonEmptyString(entry.re), 'terms-invalid', `${label} has no non-empty re`);
      const mode = entry.mode === undefined ? 'substring' : entry.mode;
      verify(mode === 'substring' || mode === 'token', 'terms-invalid', `${label} has an unknown mode`);
      verify(mode !== 'token' || isNonEmptyString(entry.modeReason), 'terms-invalid',
        `${label} is mode token without a non-empty modeReason`);
      const value = posixToJs(String(entry.re));
      let compiled = null;
      try {
        compiled = new RegExp(value, 'gi');
      } catch (error) {
        throw new PolicyError('terms-invalid', `${label} is not a valid regex (${error.name})`);
      }
      verify(compiled.source !== '(?:)', 'terms-invalid', `${label} matches every position`);
      const cp = termCpTag(entry, label, 'terms-invalid');
      terms.push({ id, class: cls, value, mode, joinCamel: entry.joinCamel === true, ...(cp === undefined ? {} : { cp }) });
    });
  }
  return { terms, ids: new Set(byName.keys()) };
}

/**
 * Severity comes from the POLICY, never from a code flag. `severity.rules`
 * maps a RULES id (tools/privacy/rules.js) to 'error' or 'review'; an unlisted rule is 'error', so a
 * rule this file has never heard of stays fail-closed. A 'review' finding is counted and listed and
 * never makes a verdict 'leak'.
 *
 * `severity.consumers` is the same map, keyed by the CONSUMER
 * asking for a policy (`pii-scan` for create-memda's template gate). It exists because one rule can
 * need different severities for different callers -- create-memda must BLOCK a `home-path` while the
 * global policy only reviews it -- and that difference lives in the POLICY,
 * never behind a code flag. A malformed map is 'severity-invalid', like `rules` itself.
 */
function validateSeverity(severity) {
  if (severity === undefined) return { rules: {} };
  verify(severity && typeof severity === 'object' && !Array.isArray(severity), 'severity-invalid',
    'privacy.severity must be an object');
  const rules = severity.rules === undefined ? {} : severity.rules;
  verify(rules && typeof rules === 'object' && !Array.isArray(rules), 'severity-invalid',
    'privacy.severity.rules must be an object');
  for (const [id, value] of Object.entries(rules)) {
    verify(isNonEmptyString(id), 'severity-invalid', 'privacy.severity.rules has an empty rule id');
    verify(SEVERITIES.includes(value), 'severity-invalid',
      `privacy.severity.rules.${id} is ${JSON.stringify(value)}; only error or review`);
  }
  // `consumers` is carried only when the file states it: a severity section without one keeps the
  // exact shape `{ rules }` every reader already has (and a policy loaded without a consumer keeps
  // the global map unreplaced).
  const out = { rules: { ...rules } };
  if (severity.consumers !== undefined) out.consumers = validateConsumers(severity.consumers);
  // `destinations`: the consumer each DESTINATION is judged by downstream -- `oss` is
  // read by create-memda's pii-scan template gate and the destination's own scans, so a tools scan of
  // an oss-routed path must meet that bar at the source, not first at the export. Each value must name
  // a declared consumer.
  if (severity.destinations !== undefined) {
    const destinations = severity.destinations;
    verify(destinations && typeof destinations === 'object' && !Array.isArray(destinations), 'severity-invalid',
      'privacy.severity.destinations must be an object');
    out.destinations = {};
    for (const [destName, consumer] of Object.entries(destinations)) {
      verify(isNonEmptyString(destName) && isNonEmptyString(consumer), 'severity-invalid',
        'privacy.severity.destinations maps a destination name to a consumer id');
      verify(out.consumers && Object.prototype.hasOwnProperty.call(out.consumers, consumer), 'severity-invalid',
        `privacy.severity.destinations.${destName} names ${consumer}, which privacy.severity.consumers does not declare`);
      out.destinations[destName] = consumer;
    }
  }
  return out;
}

/** The per-consumer severity maps: the same shape and the same rules as `severity.rules`, one level down. */
function validateConsumers(consumers) {
  verify(consumers && typeof consumers === 'object' && !Array.isArray(consumers), 'severity-invalid',
    'privacy.severity.consumers must be an object');
  const out = {};
  for (const [consumer, rules] of Object.entries(consumers)) {
    verify(isNonEmptyString(consumer), 'severity-invalid', 'privacy.severity.consumers has an empty consumer id');
    verify(rules && typeof rules === 'object' && !Array.isArray(rules), 'severity-invalid',
      `privacy.severity.consumers.${consumer} must be an object`);
    for (const [id, value] of Object.entries(rules)) {
      verify(isNonEmptyString(id), 'severity-invalid',
        `privacy.severity.consumers.${consumer} has an empty rule id`);
      verify(SEVERITIES.includes(value), 'severity-invalid',
        `privacy.severity.consumers.${consumer}.${id} is ${JSON.stringify(value)}; only error or review`);
    }
    out[consumer] = { ...rules };
  }
  return out;
}

/**
 * `privacy.destinationAllow`: ONE narrow mechanism, keyed by destination,
 * that lets a destination whose names ARE the terms -- the private company repo, which legitimately
 * carries company terms and names under its own `plugin/` tree -- keep them there. It is a statement
 * about PATHS and CLASSES, never a flag: an entry lists the deny-term classes that destination may
 * carry and the globs it may carry them under, and nothing else about the run changes.
 *
 * Fail closed, every refusal with code 'destination-allow-invalid' (exit 2):
 *   * the key must be a destination routing.json declares;
 *   * `classes` a non-empty array of strings, each a `denyTerms` class or the literal
 *     'private-content' (a private-content finding carries no class, so it opts in by name);
 *   * a listed class may NOT appear in that destination's OWN `terms.error`/`terms.warn`: an
 *     allowance that contradicts the destination's own rule is refused (listing `company` under
 *     `oss`, whose error list is exactly `company`, is refused);
 *   * `match` a non-empty array of non-empty globs, and `reason` a non-empty string;
 *   * an absent section is `{}` -- exactly today's behaviour for every existing scan.
 *
 * A normalized entry carries the destination's raw `pathMap` (a tools-origin finding is judged on
 * the DESTINATION spelling of its path) and a matcher compiled by the routing module's own
 * `compileGlobs`, so these globs read exactly like `rules[].match`.
 */
function validateDestinationAllow(allow, { destinations, classes, destTerms }) {
  if (allow === undefined) return {};
  verify(allow && typeof allow === 'object' && !Array.isArray(allow), 'destination-allow-invalid',
    'privacy.destinationAllow must be an object keyed by destination');
  const out = {};
  for (const [dest, entry] of Object.entries(allow)) {
    const label = `privacy.destinationAllow.${dest}`;
    verify(isNonEmptyString(dest) && Object.prototype.hasOwnProperty.call(destinations, dest),
      'destination-allow-invalid', `${label} names a destination routing.json does not declare`);
    verify(entry && typeof entry === 'object' && !Array.isArray(entry), 'destination-allow-invalid',
      `${label} must be an object`);
    const list = entry.classes;
    verify(Array.isArray(list) && list.length > 0, 'destination-allow-invalid',
      `${label}.classes must be a non-empty array`);
    list.forEach((cls, index) => {
      verify(isNonEmptyString(cls), 'destination-allow-invalid',
        `${label}.classes[${index}] is not a non-empty string`);
      verify(cls === PRIVATE_CONTENT_CHECK || classes.includes(cls), 'destination-allow-invalid',
        `${label}.classes[${index}] is not a denyTerms class`);
    });
    // The destination's own rule wins: a class this destination explicitly forbids may not be
    // allowed by a section of the same policy. Its own `terms` map, read as routing.js reads it.
    const own = destTerms(dest);
    const forbidden = [...(own.error || []), ...(own.warn || [])];
    for (const cls of list) {
      verify(!forbidden.includes(cls), 'destination-allow-invalid',
        `${label}.classes lists ${cls}, which ${dest} itself forbids (terms.error/terms.warn)`);
    }
    const match = entry.match;
    verify(Array.isArray(match) && match.length > 0, 'destination-allow-invalid',
      `${label}.match must be a non-empty array`);
    match.forEach((glob, index) => {
      verify(isNonEmptyString(glob), 'destination-allow-invalid',
        `${label}.match[${index}] is not a non-empty string`);
    });
    verify(isNonEmptyString(entry.reason), 'destination-allow-invalid',
      `${label}.reason must be a non-empty string`);
    out[dest] = {
      dest,
      classes: [...list],
      match: [...match],
      reason: entry.reason,
      test: globMatcher(match),
      // The destination's raw prefix map, copied as pairs of strings. Only the TOOLS side needs it
      // (a destination-origin path is already a destination path), and it is the map itself rather
      // than a second interpretation of it.
      pathMap: (((destinations[dest] || {}).pathMap) || [])
        .filter((pair) => Array.isArray(pair) && pair.length === 2)
        .map((pair) => [String(pair[0]), String(pair[1])]),
    };
  }
  return out;
}

/**
 * The severity a policy presents to ONE consumer: the global rule map overridden by that
 * consumer's own map, and the consumers map itself carried through unchanged so a reader can still
 * see what the policy declares. `undefined` means "no consumer": the policy is returned as loaded.
 *
 * An id the policy does not declare is REFUSED rather than silently served the global map. The whole
 * point of the consumer is that a gate which believes it is blocking is blocking; a caller that
 * mistypes the id (or a data commit that never landed) must not quietly degrade to `review`.
 */
function applyConsumerSeverity(severity, consumer) {
  if (consumer === undefined) return severity;
  verify(isNonEmptyString(consumer), 'args-invalid', 'consumer must be a non-empty string');
  const consumers = severity.consumers || {};
  verify(Object.prototype.hasOwnProperty.call(consumers, consumer), 'severity-consumer-unknown',
    `privacy.severity.consumers declares no consumer ${consumer}`);
  return {
    rules: { ...severity.rules, ...consumers[consumer] },
    ...(severity.consumers === undefined ? {} : { consumers: severity.consumers }),
    ...(severity.destinations === undefined ? {} : { destinations: severity.destinations }),
  };
}

/**
 * The review-only terms: extra findings the engine reports at severity 'review' and never as a
 * leak. Each entry is a denyTerm plus its own `class`, and a `token` mode
 * carries its reason exactly like a routing term. The ids are `review#<n>`, so a report never names
 * the term's own spelling.
 *
 * The id is the entry's neutral `name`, exactly as for a routing term, so a review finding's
 * rule (`term:<id>`) is stable under insertion and removal. The name is required, and it may not
 * collide with a routing term's -- two rules with one id would make `policy.terms.find(id)`
 * ambiguous and one waiver cover both.
 */
function reviewTerms(entries, taken = new Set()) {
  if (entries === undefined) return [];
  verify(Array.isArray(entries), 'review-terms-invalid', 'privacy.reviewTerms must be an array');
  const byName = new Map();
  return entries.map((entry, index) => {
    const label = `review[${index}]`;
    verify(entry && typeof entry === 'object' && !Array.isArray(entry), 'review-terms-invalid',
      `${label} is not an object`);
    verify(isNonEmptyString(entry.class), 'review-terms-invalid', `${label} has no class`);
    verify(isNonEmptyString(entry.name), 'review-terms-invalid', `${label} has no non-empty name`);
    const id = entry.name;
    verify(!taken.has(id) && !byName.has(id), 'term-name-duplicate', `${label} reuses the name of ${byName.get(id) || 'a routing term'}`);
    byName.set(id, label);
    verify(isNonEmptyString(entry.re), 'review-terms-invalid', `${label} has no non-empty re`);
    const mode = entry.mode === undefined ? 'substring' : entry.mode;
    verify(mode === 'substring' || mode === 'token', 'review-terms-invalid', `${label} has an unknown mode`);
    verify(mode !== 'token' || isNonEmptyString(entry.modeReason), 'review-terms-invalid',
      `${label} is mode token without a non-empty modeReason`);
    const value = posixToJs(String(entry.re));
    let compiled = null;
    try {
      compiled = new RegExp(value, 'gi');
    } catch (error) {
      throw new PolicyError('review-terms-invalid', `${label} is not a valid regex (${error.name})`);
    }
    verify(compiled.source !== '(?:)', 'review-terms-invalid', `${label} matches every position`);
    const cp = termCpTag(entry, label, 'review-terms-invalid');
    return {
      id, class: entry.class, value, mode, joinCamel: entry.joinCamel === true, severity: 'review',
      ...(cp === undefined ? {} : { cp }),
    };
  });
}

/**
 * An allow entry is an identity that expires. Every field is required, the digest is 64
 * lowercase hex and `expires` is not in the past. A path-only entry fails like any other missing
 * field, and a bad entry names its index and field -- never the value it held.
 */
function validateAllowEntries(entries, fields, code, hashField, today) {
  verify(Array.isArray(entries), code, 'allow entries must be an array');
  entries.forEach((entry, index) => {
    verify(entry && typeof entry === 'object' && !Array.isArray(entry), code, `entry ${index} is not an object`);
    for (const field of fields) {
      verify(isNonEmptyString(entry[field]), code, `entry ${index} needs a non-empty ${field}`);
    }
    verify(SHA256_RE.test(entry[hashField]), code, `entry ${index} ${hashField} is not 64 lowercase hex`);
    for (const field of ['created', 'expires']) {
      verify(isCalendarDate(entry[field]), code, `entry ${index} ${field} is not a YYYY-MM-DD date`);
    }
    verify(entry.expires >= today, code, `entry ${index} expired before ${today}`);
  });
  return entries.map((entry) => ({ ...entry }));
}

/**
 * Exactly one of `path` / `pathSha256`, and a `pathSha256` that is a real
 * digest. A path-only entry is refused (there is no path-only waiver), and so is an entry that
 * spells both. Messages name the index and the field, never a value.
 */
function validateWaiverPaths(entries, code) {
  entries.forEach((entry, index) => {
    const hasPath = isNonEmptyString(entry.path);
    const hasPathSha = isNonEmptyString(entry.pathSha256);
    verify(!(hasPath && hasPathSha), code, `entry ${index} has both path and pathSha256; exactly one is allowed`);
    verify(hasPath || hasPathSha, code, `entry ${index} needs a non-empty path or pathSha256`);
    if (hasPathSha) {
      verify(SHA256_RE.test(entry.pathSha256), code, `entry ${index} pathSha256 is not 64 lowercase hex`);
    }
  });
  return entries;
}

/**
 * A deny term's `name` is printed by every report, so it must be a neutral label.
 * Extends the same rule to `privacy.reviewTerms`: their id is their name too, and it reaches
 * every report line and redaction token exactly like a routing term's.
 */
function assertNeutralTermNames(cfg, reviewEntries = []) {
  const extra = Array.isArray(reviewEntries) && reviewEntries.length ? { review: reviewEntries } : null;
  const classes = extra === null ? TERM_CLASSES : [...TERM_CLASSES, 'review'];
  const denyTerms = extra === null ? cfg.denyTerms : { ...(cfg.denyTerms || {}), ...extra };
  let problems;
  try {
    problems = routingCompiler().termNameProblems({ ...cfg, denyTerms }, classes);
  } catch (error) {
    throw new PolicyError('term-name-not-neutral', `deny term names could not be checked (${error.name})`);
  }
  if (problems.length) {
    // The problem strings name positions only (`company[0]`), never the name or the value it carries.
    throw new PolicyError('term-name-not-neutral', problems.join('; '));
  }
}

/** `privacy.publish.allow`: plain globs, `*` and `**` only, never a negation. */
function validatePublish(publish) {
  verify(publish && typeof publish === 'object' && !Array.isArray(publish), 'publish-invalid',
    'privacy.publish must be an object');
  const allow = publish.allow;
  verify(Array.isArray(allow), 'publish-invalid', 'privacy.publish.allow must be an array');
  allow.forEach((glob, index) => {
    verify(isNonEmptyString(glob), 'publish-invalid', `publish.allow[${index}] is not a non-empty string`);
    // `!` would turn the list into a filter language, and `?`/`[...]`/`{...}` are patterns the
    // publish walker does not implement -- a silent no-match is how a public tree loses files.
    verify(glob[0] !== '!' && !/[?[\]{}]/.test(glob), 'publish-invalid',
      `publish.allow[${index}] uses a character other than * and **`);
  });
  return { allow: [...allow] };
}

/**
 * The hash a GENERIC policy carries: it names the mode, the local terms and the public part
 * it read, and nothing else. The public part is IN the digest deliberately: `allow`, `binaryAllow`
 * and `severity` change a scan's verdict, so a report bound to a policy sha may not describe a run
 * that honoured different waivers than the ones this hash covers.
 */
function genericPolicySha(dest, terms, publicPart, consumer = undefined) {
  const part = publicPart === null || publicPart === undefined ? null
    : { severity: publicPart.severity, allow: publicPart.allow, binaryAllow: publicPart.binaryAllow };
  return crypto.createHash('sha256')
    .update(JSON.stringify({
      generic: true, dest, terms: terms.map((term) => term.value), public: part,
      ...(consumer === undefined ? {} : { consumer }),
    }))
    .digest('hex');
}

/**
 * Guard b: the DESTINATION tree has no routing.json, so there is no
 * tools policy to bind to and none may be invented. The generic policy is exactly what a public
 * contributor may run with: the STRUCTURAL rules plus gitleaks' own default ruleset
 * (both generated from tools/privacy/rules.js and the pinned binary), plus the LOCAL gitignored
 * denylist chain, which is additive.
 *
 * What it deliberately does NOT carry: no denyTerms (there is no routing to name them), no hosts, no
 * commit identity, no waivers, no binary allow and no publish roots -- every one of
 * those is a statement about a repository that only the tools policy can make. `commitIdentity` is
 * therefore null, and the commits check reports itself unmeasured rather than inventing an identity
 * (see scan.js).
 *
 * A tree with NO local denylist file at all has no terms whatsoever, which is not a policy but an
 * absence of one: it is a PolicyError (exit 2) unless the caller says `--generic-only` out loud.
 * The verdict a generic policy produces is `generic-only`, never `clean`: a scan that
 * ran without a policy may not read as a clean one.
 *
 * The EXPORT writes the PUBLIC part of the tools policy next to this
 * engine (`tools/privacy/public-policy.json`, see ./public-policy.js), and this loader reads it. It
 * may only carry what is true of a public tree -- `severity` and the waivers/binary allows whose path
 * is already a DESTINATION path -- so generic mode is the same engine with the same rule severities
 * and the same reviewed exceptions, and still no terms, hosts or identity. A malformed
 * part (or one whose schema is not `privacy-public-policy/1`) is a PolicyError, never a silent
 * no-waiver scan; an absent part is exactly today's behaviour. The verdict stays `generic-only`.
 */
function loadGenericPolicy({ toolsRoot, dest, homeDir, genericOnly, now = Date.now(), consumer, dataDir, env }) {
  const files = localDenylistFiles(toolsRoot, homeDir);
  const present = files.filter((file) => fs.existsSync(file));
  // The machine's installed private policy is a SECOND, additive term source. Its
  // REQUIRED-NESS is settled first (exit 2 when the workspace declares a policy and none is
  // installed) so a missing install is unmeasured, never a scan that quietly ran with fewer terms.
  // `dataDir` is the opt-in: a caller that passes none (the seam lint, the sanitizer, a resolved
  // public part) never reads the machine's config directory and keeps today's behaviour exactly.
  const installed = dataDir === undefined ? { files: [] } : requireInstalledPolicy({ dataDir, homeDir, env });
  const installedTerms = readInstalledPolicies(installed.files);
  verify(present.length > 0 || installedTerms.length > 0 || genericOnly, 'routing-missing',
    `${ROUTING_REPO_PATH} is not readable (ENOENT) and no local denylist or installed policy file exists, `
    + 'so this tree has no policy at all; pass --generic-only to scan with the structural rules alone');
  const terms = [...localTerms(files), ...installedTerms].map((term) => ({ ...term, severity: 'error' }));
  // The public part is validated with the tools policy's own validators, so an expired waiver is the
  // same PolicyError here as there and a wrong schema is 'public-policy-invalid'.
  const publicPart = publicPolicyModule().readPublicPolicy(toolsRoot, { now });
  // The part carries `severity` whole, so a consumer overlay written in tools travels to the
  // destination with it and a `--consumer` run there honours exactly the same severity.
  const globalSeverity = publicPart === null ? { rules: {} } : publicPart.severity;
  return {
    sha256: genericPolicySha(dest, terms, publicPart, consumer),
    // The mode a caller (and the report) reads: there is no tools policy behind this one.
    generic: true,
    // The denylist files and installed policy files this policy was built from; scan.js never
    // reports them as findings (a `--tree` scan of the config directory would otherwise report a
    // term source on itself).
    inputFiles: [...present, ...installed.files],
    terms,
    hosts: [],
    commitIdentity: null,
    allow: publicPart === null ? [] : publicPart.allow,
    binaryAllow: publicPart === null ? [] : publicPart.binaryAllow,
    publish: { allow: [] },
    severity: applyConsumerSeverity(globalSeverity, consumer),
    // Nothing routes here: a policy-less tree has no routing, so every path in a TREE source belongs
    // to the destination being scanned. A git/staged/history source cannot run without routing (and
    // without the git plumbing, which also stays in tools) and reports itself unmeasured.
    route: () => dest,
  };
}

/**
 * Load the policy for one destination.
 *
 * TOOLS MODE (routing.json present): throws PolicyError (exit 2) on a missing or unparsable
 * routing.json, a routing.json that is not routed personal, an invalid or expired allow entry, a
 * retired privacy.canaries section, or a missing commit identity.
 *
 * DESTINATION MODE (no routing.json -- the exported tree): builds the GENERIC policy (guard b) and
 * refuses `genericOnly: false` when there is no local denylist either.
 *
 * Guard c: when routing.json IS present, `genericOnly: true` is REFUSED. The tools side and
 * every export/push gate must use the tools policy; a caller that can ask for a policy-free scan on
 * a tree that has a policy is asking to skip the policy, and that request is never honoured.
 *
 * `homeDir` is injectable so a test never reads the real ~/.codex denylist files; it
 * defaults to os.homedir(), the chain check-private-data.js reads.
 *
 * `dataDir` (engine side) is the machine data directory holding the workspace manifest. When it
 * is given AND this is destination mode, loadGenericPolicy also reads the installed private term
 * policies under `${XDG_CONFIG_HOME:-<homeDir>/.config}/ctm-memda/privacy/` and enforces their
 * required-ness (exit 2 when the workspace declares a policy and none is installed). A caller that
 * passes no `dataDir` -- the seam lint, the log sanitizer, a resolved public part, an existing test
 * -- never reads that directory and keeps today's behaviour exactly. `env` is injectable for the same
 * reason as `homeDir`.
 *
 * `consumer` is the ONE caller-identity input: a non-empty id naming which
 * consumer is asking. It is NOT a flag that changes behaviour by itself -- it selects a severity
 * overlay the POLICY declares (`privacy.severity.consumers`), and an id the policy does not declare
 * is 'severity-consumer-unknown' (exit 2), never a silent fall-back to the global map.
 *
 * `routingCfg` is the SAME routing.json, already parsed: a caller that reads the
 * policy at a REVISION (`snapshot.js` builds the exported public part from the routing.json blob at
 * `rev`) must not have this loader re-read the working tree's copy, which is a different policy
 * whenever `rev` is not the checkout. Everything else -- guard c, the personal-route check, every
 * validator, the hash -- is unchanged, and the hash is still taken over the slice of the config this
 * call was given, so an existing caller's result does not move.
 */
function loadPolicy({
  toolsRoot, dest = 'oss', now = Date.now(), homeDir = os.homedir(), genericOnly = false,
  consumer = undefined, routingCfg = undefined, dataDir = undefined, env = process.env,
} = {}) {
  verify(isNonEmptyString(toolsRoot), 'tools-root-missing', 'loadPolicy needs toolsRoot');
  verify(genericOnly === true || genericOnly === false, 'args-invalid', 'genericOnly must be a boolean');
  verify(consumer === undefined || isNonEmptyString(consumer), 'args-invalid', 'consumer must be a non-empty string');
  verify(dataDir === undefined || isNonEmptyString(dataDir), 'args-invalid', 'dataDir must be a non-empty string');
  verify(routingCfg === undefined || (routingCfg !== null && typeof routingCfg === 'object' && !Array.isArray(routingCfg)),
    'args-invalid', 'routingCfg must be a routing.json object');
  const file = path.join(toolsRoot, ROUTING_REPO_PATH);
  let text = null;
  if (routingCfg === undefined) {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new PolicyError('routing-missing', `${ROUTING_REPO_PATH} is not readable (${error.code})`);
      }
    }
  }
  // No file AND no caller-supplied config: this tree has no tools policy (destination mode).
  if (text === null && routingCfg === undefined) {
    return loadGenericPolicy({ toolsRoot, dest, homeDir, genericOnly, now, consumer, dataDir, env });
  }
  // Guard c: a policy exists here, so a policy-free scan is refused outright.
  verify(!genericOnly, 'generic-only-refused',
    `--generic-only is refused: ${ROUTING_REPO_PATH} exists, so the tools policy applies (guard c)`);
  let cfg;
  if (routingCfg !== undefined) {
    cfg = routingCfg;
  } else {
    try {
      cfg = JSON.parse(text);
    } catch (error) {
      throw new PolicyError('routing-invalid', `${ROUTING_REPO_PATH} is not JSON (${error.name})`);
    }
  }
  let routing;
  try {
    routing = routingCompiler().compile(cfg);
  } catch (error) {
    throw new PolicyError('routing-invalid', `${ROUTING_REPO_PATH} is invalid (${error.name})`);
  }
  // Through the routing module's own compile+route: the policy file must route a
  // destination the export does not write, so the private terms never leave tools. The fact is
  // "not exported" (routing.js's `isExported`), not the destination NAME -- a `retired` bucket
  // satisfies it exactly as `personal` did, and a destination that is written to any repo does not.
  const policyDest = routing.route(ROUTING_REPO_PATH).dest;
  verify(policyDest !== null && !routing.isExported(policyDest), 'routing-exported',
    `${ROUTING_REPO_PATH} routes ${policyDest === null ? 'nowhere' : policyDest}; it must route a destination that is not exported`);
  verify(routing.cfg.destinations && routing.cfg.destinations[dest], 'dest-unknown',
    `routing.json has no destination ${dest}`);

  const privacy = cfg.privacy;
  verify(privacy && typeof privacy === 'object' && !Array.isArray(privacy), 'privacy-missing',
    'routing.json has no privacy section');
  const identity = privacy.commitIdentity;
  verify(identity && isNonEmptyString(identity.name) && isNonEmptyString(identity.email),
    'commit-identity-missing', 'privacy.commitIdentity needs a non-empty name and email');

  const today = utcDay(now);
  const allow = validateWaiverPaths(
    validateAllowEntries(privacy.allow, WAIVER_FIELDS, 'allow-invalid', 'valueSha256', today),
    'allow-invalid',
  );
  const binaryAllow = validateAllowEntries(privacy.binaryAllow, BINARY_ALLOW_FIELDS, 'binary-allow-invalid', 'sha256', today);
  // The privacy canaries are retired: a routing.json that still
  // declares them is refused rather than silently ignored.
  verify(privacy.canaries === undefined || (Array.isArray(privacy.canaries) && privacy.canaries.length === 0), 'canaries-retired', 'privacy.canaries is retired; remove it from routing.json');
  const publish = validatePublish(privacy.publish);
  const severity = applyConsumerSeverity(validateSeverity(privacy.severity), consumer);
  // The ONE destination-scoped allowance, validated here and carried on
  // the policy the scan reads. `privacy` is part of the hashed slice below, so an export's recorded
  // policy sha moves when the allowance changes -- the allowance changes a verdict, so it is policy.
  const destinations = cfg.destinations || {};
  const destinationAllow = validateDestinationAllow(privacy.destinationAllow, {
    destinations,
    classes: Object.keys(cfg.denyTerms || {}).filter((key) => key !== '_comment'),
    destTerms: (destName) => (destinations[destName] || {}).terms || {},
  });

  const slice = canonicalSlice(cfg, dest, consumer);
  const sha256 = crypto.createHash('sha256').update(JSON.stringify(sortKeys(slice))).digest('hex');
  // The policy WITHOUT the consumer overlay: what an export's public part records (sourcePolicySha) and
  // what its staleness check compares, so a `--consumer` scan of a fresh export is not read as stale.
  const baseSha256 = consumer === undefined ? sha256
    : crypto.createHash('sha256').update(JSON.stringify(sortKeys(canonicalSlice(cfg, dest)))).digest('hex');
  const hosts = slice.hostMap.map((pair, index) => ({ id: `host#${index}`, value: pair[0] }));
  // Every term carries its severity: 'error' unless the policy lists it as a review term, which the
  // policy allows only through privacy.reviewTerms.
  const denylistFiles = localDenylistFiles(toolsRoot, homeDir);
  const deny = routingTerms(cfg.denyTerms || {});
  const review = reviewTerms(privacy.reviewTerms, deny.ids);
  // A deny term's `name` is a label every report prints, so it may not carry a term
  // value. Checked as soon as the terms are structurally valid (so a malformed entry still reports
  // its own code, not this one), and review terms included: their id is their name too.
  assertNeutralTermNames(cfg, privacy.reviewTerms);
  const terms = [...deny.terms, ...localTerms(denylistFiles)]
    .map((term) => ({ ...term, severity: 'error' }));

  return {
    sha256,
    baseSha256,
    // The tools policy carries every class; the report verdict is `clean`/`leak`/`unmeasured`.
    generic: false,
    // The denylist files this policy read; scan.js never reports them as findings.
    inputFiles: policyInputFiles(toolsRoot, homeDir),
    terms: [...terms, ...review],
    hosts,
    commitIdentity: { name: identity.name, email: identity.email },
    allow,
    binaryAllow,
    publish,
    severity,
    // The allowance entries, keyed by destination (empty when the policy declares none).
    destinationAllow,
    // The scan classifies a tools-repo path with the routing the policy was compiled from, so a
    // path the routing does not map at all (`null`) is visible to the caller instead of guessed at.
    route: (repoPath) => routing.route(repoPath).dest,
    // The rule severities that apply to one TOOLS path: the consumer its destination is judged by
    // (privacy.severity.destinations), else the global map. An explicit --consumer governs every path
    // instead, so this is only present when the caller named none; scan.js drops it for a
    // destination-origin source, whose paths are not tools paths.
    ...(consumer !== undefined || !severity.destinations ? {} : {
      pathRules: (() => {
        const byDest = {};
        for (const [destName, id] of Object.entries(severity.destinations)) {
          byDest[destName] = { ...severity.rules, ...severity.consumers[id] };
        }
        return (repoPath) => byDest[routing.route(repoPath).dest] || null;
      })(),
    }),
  };
}

// The entry validators are exported so ./public-policy.js validates the EXPORTED public part
// with exactly the rules this loader applies to routing.json -- one policy, two places it is read.
module.exports = {
  loadPolicy,
  PolicyError,
  // Engine side: the installed private term policy, and the ONE required-ness function.
  configHomeDir,
  installedPolicyDir,
  installedPolicyFiles,
  readInstalledPolicies,
  requireInstalledPolicy,
  readWorkspaceForPolicy,
  canonicalSlice,
  validateSeverity,
  validateAllowEntries,
  validateWaiverPaths,
  WAIVER_FIELDS,
  BINARY_ALLOW_FIELDS,
  utcDay,
  isNonEmptyString,
};
