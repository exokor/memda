#!/usr/bin/env node
'use strict';

// Per-file platform neutrality for remote test shards.
//
// A remote shard runs on a pool member whose OS may differ from the coordinator's, so
// tools/remote-shard/receipt.js#verifyReceipt refuses the WHOLE receipt ('platform-mismatch') and the
// coordinator then re-runs every file locally. This module carries the DATA that proves a given
// file's outcome is platform-independent at an EXACT input digest: an append-only JSONL ledger of
// every remote receipt row (accepted OR refused) and every local verdict, per file, tagged with the
// OS + arch that produced it, the per-file input digest and the verdict.
//
//   <defaultCacheDir()>/platform-verdicts.jsonl
//
// `deriveNeutralSet` reads the ledger into the neutral set; nothing here is a hand-kept list. A
// file is neutral at digest D only when the ledger holds a linux PASS and a darwin PASS at D with
// ZERO FAIL rows on any platform -- i.e. two operating systems produced the same verdict from the
// same inputs. Rows from REFUSED receipts count as evidence: that is exactly where the darwin
// passes come from.
//
// The digest is tools/test-input-digest.js#digestForTest, computed the same way
// tools/lib-test-cache-descriptor.js#cacheDescriptorFor computes a fileSpec's cache digest. It folds
// in node version + arch but NOT the OS, so equal digests on linux and darwin mean the same inputs
// under two different operating systems -- which is the whole claim a neutral acceptance rests on.
//
// The digest row for NODE_OPTIONS is NORMALIZED here (neutralNodeOptions): the coordinator's ambient
// NODE_OPTIONS carries the live-data-shield preload while a remote member's does not, so the raw
// value would make 0 of every file's digests match across platforms and the neutral set could never
// be built. tools/lib-test-env.js appends that shield, and the other guard preloads, to every test
// CHILD whatever the ambient value held, so an ambient entry for one adds no invalidation power -- a
// test cannot observe whether the coordinator happened to name it, and how the child is wired is
// fixed by tools/lib-test-env.js, whose bytes the envLibSha manifest row already hashes. Every other
// NODE_OPTIONS token -- real node flags like --max-old-space-size -- is kept, in order, so a genuine
// flag change still moves the digest. This module therefore computes its digests with the normalized
// value only; the RESULT CACHE (cacheDescriptorFor with no nodeOptions) keeps the raw ambient value,
// so its digests and hit/miss behaviour are unchanged.

const fs = require('node:fs');
const path = require('node:path');

const { defaultCacheDir } = require('../test-result-cache.js');
// The platform seam: the atomic replace (temp file + rename, with the win32 retry) and the
// owner-only file mode both live in packages/shared/platform/, never as a raw primitive here.
const { writeFileAtomicSync } = require('../../packages/shared/platform/fs-replace.js');
const { OWNER_FILE_MODE } = require('../../packages/shared/platform/secure-fs.js');

const LEDGER_VERSION = 1;
const LEDGER_FILENAME = 'platform-verdicts.jsonl';
// A cache digest is a sha256 hex; anything else proves nothing and is never written or trusted.
const DIGEST_RE = /^[a-f0-9]{64}$/;
// Keep the ledger bounded without losing the recent proof: past MAX_BYTES, the newest lines that
// fit in KEEP_BYTES survive a temp-file + rename rewrite. KEEP_BYTES is half the bound, so a
// compaction is followed by many appends before the next one (never a rewrite per append).
const MAX_BYTES = 32 * 1024 * 1024;
const KEEP_BYTES = MAX_BYTES / 2;
// A file whose OWN source text reaches for the running platform is never neutral, however many
// passes the ledger holds: its outcome can legitimately differ between linux and darwin.
const PLATFORM_RE = /\bprocess\.platform\b|\bos\.platform\s*\(|\bos\.type\s*\(|\bos\.release\s*\(/;
// Preload basenames whose ambient presence in NODE_OPTIONS is normalized away before the
// platform-ledger digest, because tools/lib-test-env.js appends each of them to EVERY hermetic test
// child regardless of the ambient value: packages/shared/live-data-shield.cjs (the one a coordinator's ambient
// value actually carries), packages/shared/network/external-network-guard.js, tools/test-exit-tripwire.js,
// packages/ctm/lib/hermetic-agent-child-process-preload.js and
// packages/ctm/tests/env-guard.js. Matched by BASENAME only, so no absolute path (or machine
// directory) is spelled here and a differently-rooted copy still matches; a basename not in this set
// is never stripped.
const STRIPPED_PRELOAD_BASENAMES = Object.freeze(new Set([
  'live-data-shield.cjs',
  'external-network-guard.js',
  'env-guard.js',
  'hermetic-agent-child-process-preload.js',
  'test-exit-tripwire.js',
]));

/** The ledger path (`<defaultCacheDir>/platform-verdicts.jsonl`); honours `XDG_CACHE_HOME`. */
function ledgerPath(env = process.env) {
  return path.join(defaultCacheDir({ env }), LEDGER_FILENAME);
}

/**
 * Neutral acceptance is ON unless `CTM_REMOTE_SHARD_NEUTRAL=0` (the same opt-out shape as
 * tools/remote-shard/index.js#remoteShardEnabled). With no env, the default is ON.
 */
function neutralEnabled(env = process.env) {
  const value = env ? env.CTM_REMOTE_SHARD_NEUTRAL : undefined;
  return String(value == null ? '' : value) !== '0';
}

/** Normalize one caller row into the on-disk shape, or null when it can prove nothing. */
function ledgerRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const file = typeof row.file === 'string' ? row.file : '';
  if (!file) return null;
  // A digest that is missing or not 64-hex cannot be matched against another platform's proof.
  const inputDigest = typeof row.inputDigest === 'string' && DIGEST_RE.test(row.inputDigest) ? row.inputDigest : null;
  if (!inputDigest) return null;
  // Only a real verdict is evidence: junk never becomes a 'pass' that could prove neutrality.
  if (row.verdict !== 'pass' && row.verdict !== 'fail') return null;
  return {
    v: LEDGER_VERSION,
    at: typeof row.at === 'string' && row.at ? row.at : new Date().toISOString(),
    file,
    os: typeof row.os === 'string' && row.os ? row.os : process.platform,
    arch: typeof row.arch === 'string' && row.arch ? row.arch : process.arch,
    inputDigest,
    verdict: row.verdict,
    source: row.source === 'remote' ? 'remote' : 'local',
    member: row.member == null ? null : String(row.member),
    accepted: row.accepted === true,
    reason: row.reason == null ? null : String(row.reason),
  };
}

/** Keep the newest KEEP_BYTES of lines once the ledger passes MAX_BYTES (temp file + atomic rename). */
function enforceSizeBound(file, { log = () => {} } = {}) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return; // expected: the file just vanished (or never landed) -- nothing to bound
  }
  if (size <= MAX_BYTES) return;
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
    const kept = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      bytes += Buffer.byteLength(lines[i]) + 1;
      if (bytes > KEEP_BYTES) break;
      kept.push(lines[i]);
    }
    kept.reverse();
    // The shared atomic writer owns the temp-file + rename (and the win32 replace retry), so no raw
    // rename lives here.
    writeFileAtomicSync(file, kept.length ? `${kept.join('\n')}\n` : '', { mode: OWNER_FILE_MODE });
  } catch (error) {
    // REPORT: a failed compaction loses at most old evidence, never the run.
    log(`platform-ledger: compaction failed at ${file}: ${(error && error.message) || error}`);
  }
}

/**
 * Append a batch of verdict rows as ONE `fs.appendFileSync` (all lines joined). Rows with no valid
 * 64-hex `inputDigest` are not written -- they can prove nothing -- and are counted in `skipped`.
 * A write failure is REPORTED through `log` and never thrown: the run must not fail on a ledger.
 */
function appendVerdicts(rows, { ledgerPath: file = ledgerPath(), log = () => {} } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const lines = [];
  let skipped = 0;
  for (const row of list) {
    const normalized = ledgerRow(row);
    if (!normalized) {
      skipped += 1;
      continue;
    }
    lines.push(JSON.stringify(normalized));
  }
  if (!lines.length) return { written: 0, skipped };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${lines.join('\n')}\n`, { mode: OWNER_FILE_MODE });
    enforceSizeBound(file, { log });
  } catch (error) {
    // REPORT: an unwritable ledger loses evidence, never a shard.
    log(`platform-ledger: append failed at ${file}: ${(error && error.message) || error}`);
    return { written: 0, skipped };
  }
  return { written: lines.length, skipped };
}

/** Every well-formed row in the ledger; malformed lines are skipped, a missing file is empty. */
function readVerdicts({ ledgerPath: file = ledgerPath() } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return []; // expected: a missing/unreadable ledger is empty evidence, never an error
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // expected: a torn/malformed line is skipped, the rest of the ledger still counts
    }
    if (row && typeof row === 'object' && !Array.isArray(row)) out.push(row);
  }
  return out;
}

/**
 * The neutral set: `Map<file, Set<inputDigest>>`. A (file, D) pair is neutral iff the rows name at
 * least one linux PASS and at least one darwin PASS at D, and ZERO FAIL rows at D on any platform.
 * `exclude` is a Set of files that are never neutral (pinned shard-0 files, platform-sensitive
 * sources). `accepted`/`source`/`member` are evidence about provenance, never about neutrality.
 */
function deriveNeutralSet(rows, { exclude } = {}) {
  const excluded = exclude instanceof Set ? exclude : new Set(exclude || []);
  const byFile = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const file = row.file;
    const digest = row.inputDigest;
    if (typeof file !== 'string' || typeof digest !== 'string' || !DIGEST_RE.test(digest)) continue;
    if (excluded.has(file)) continue;
    let perDigest = byFile.get(file);
    if (!perDigest) {
      perDigest = new Map();
      byFile.set(file, perDigest);
    }
    let stat = perDigest.get(digest);
    if (!stat) {
      stat = { linuxPass: false, darwinPass: false, fail: false };
      perDigest.set(digest, stat);
    }
    if (row.verdict === 'fail') stat.fail = true;
    else if (row.verdict === 'pass') {
      if (row.os === 'linux') stat.linuxPass = true;
      if (row.os === 'darwin') stat.darwinPass = true;
    }
  }
  const neutral = new Map();
  for (const [file, perDigest] of byFile) {
    const digests = new Set();
    for (const [digest, stat] of perDigest) {
      if (stat.linuxPass && stat.darwinPass && !stat.fail) digests.add(digest);
    }
    if (digests.size) neutral.set(file, digests);
  }
  return neutral;
}

/** True iff `file` was proven neutral at exactly `inputDigest` (a non-string digest is never so). */
function isNeutral(neutralMap, file, inputDigest) {
  if (!(neutralMap instanceof Map)) return false;
  if (typeof inputDigest !== 'string' || !DIGEST_RE.test(inputDigest)) return false;
  const digests = neutralMap.get(file);
  return Boolean(digests && digests.has(inputDigest));
}

/**
 * The subset of `files` whose OWN source text reaches for the running platform
 * (`process.platform`, `os.platform(`, `os.type(`, `os.release(`). These are never neutral: their
 * outcome is allowed to differ between linux and darwin. A file that cannot be read is not
 * reported sensitive (its digest will not match across platforms anyway, so it still cannot be
 * accepted); the caller merges this with the pinned shard-0 set.
 */
function platformSensitiveFiles(files, { projectRoot = '', readFile = fs.readFileSync } = {}) {
  const list = Array.isArray(files) ? files : (files instanceof Set ? [...files] : []);
  const sensitive = new Set();
  for (const file of list) {
    if (typeof file !== 'string' || !file) continue;
    const absolute = path.isAbsolute(file) ? file : path.join(projectRoot, file);
    let text;
    try {
      text = readFile(absolute, 'utf8');
    } catch {
      continue; // expected: an unreadable file shows no platform-sensitive text here
    }
    if (typeof text === 'string' && PLATFORM_RE.test(text)) sensitive.add(file);
  }
  return sensitive;
}

// Split a NODE_OPTIONS string into tokens the way node's own option parser sees them: whitespace
// separates tokens, and a single- or double-quoted run is ONE token (the surrounding quotes are
// dropped, the contents kept verbatim; a backslash inside double quotes escapes the next character).
// An unterminated quote simply ends its token at end of string. Deterministic and side-effect free.
function tokenizeNodeOptions(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let token = '';
    while (i < text.length && !/\s/.test(text[i])) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        i += 1;
        while (i < text.length && text[i] !== ch) {
          if (ch === '"' && text[i] === '\\' && i + 1 < text.length) { token += text[i + 1]; i += 2; continue; }
          token += text[i];
          i += 1;
        }
        i += 1; // consume the closing quote (or run off the end on an unterminated one)
        continue;
      }
      token += ch;
      i += 1;
    }
    tokens.push(token);
  }
  return tokens;
}

function isStrippedPreloadPath(value) {
  return STRIPPED_PRELOAD_BASENAMES.has(path.basename(String(value)));
}

/**
 * NODE_OPTIONS with the preloads tools/lib-test-env.js adds to every test child normalized away, so a
 * linux coordinator (whose ambient value carries the live-data-shield preload) and a darwin member
 * (whose does not) derive the SAME platform-ledger digest. Handles `--require X`, `--require=X`,
 * `-r X` and `-r=X`, with quoted values; every other token survives in its original order, joined by
 * single spaces ('' when none remain). Defaults to the ambient process value.
 */
function neutralNodeOptions(raw = process.env.NODE_OPTIONS) {
  const tokens = tokenizeNodeOptions(typeof raw === 'string' ? raw : '');
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const inline = /^(?:--require|-r)=(.*)$/.exec(token);
    if (inline) {
      if (!isStrippedPreloadPath(inline[1])) kept.push(token);
      continue;
    }
    if (token === '--require' || token === '-r') {
      const next = tokens[i + 1];
      if (next !== undefined && isStrippedPreloadPath(next)) { i += 1; continue; }
      kept.push(token);
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

/**
 * Whether the impact-graph parser this digest path needs is installed in this checkout. The graph
 * build reaches tools/split-file/analyze.js, which `process.exit(2)`s at LOAD time when acorn-walk is
 * absent (a checkout without `packages/ctm/node_modules`). That exit is un-catchable, so it is
 * detected here first -- as a missing digest, never a dead process.
 */
function digestRuntime() {
  const root = path.join(__dirname, '..', '..');
  for (const base of [path.join(root, 'packages/ctm'), root]) {
    try {
      require.resolve('acorn-walk', { paths: [base] });
      return true;
    } catch {
      // expected: try the next resolution base before giving up
    }
  }
  return false;
}

let _digestDeps = null;
/** The lazy digest machinery, loaded only when digests are actually computed. */
function digestDeps() {
  if (!_digestDeps) {
    _digestDeps = {
      loadCache: require('../test-runner-adapter/parts/01-load-cache.js'),
      descriptor: require('../lib-test-cache-descriptor.js'),
      digestLib: require('../test-input-digest.js'),
      adapter: require('../test-runner-adapter.js'),
      envLib: require('../lib-test-env.js'),
    };
  }
  return _digestDeps;
}

/**
 * Per-file input digests for `files` (project-relative keys) in the worktree at `repoRoot`/`projectRoot`.
 * Mirrors tools/lib-test-cache-descriptor.js#cacheDescriptorFor -- the SAME call the runner adapter makes
 * for `fileSpec.cache.digest` -- so a digest computed here is comparable with one computed on another
 * platform. Returns `Map<file, digest|null>`; a file whose digest cannot be established (ineligible,
 * unknown blob, unreadable git) maps to `null` and therefore can never be accepted by neutrality.
 * Never throws: any failure degrades every file to `null` and is REPORTED through `log`.
 *
 * The NODE_OPTIONS row is the NORMALIZED value (neutralNodeOptions), never the raw ambient one, so a
 * digest here is comparable across platforms. `nodeOptions` is an injectable override for tests; a
 * caller that omits it gets neutralNodeOptions(). The graph and blob map are built ONCE per call
 * (loadCacheGraph and blobShaMap are invoked once, not per file).
 */
function fileDigests(files, { repoRoot, projectRoot, project = 'ctm', env = process.env, log = () => {}, nodeOptions } = {}) {
  const list = Array.isArray(files) ? files : (files instanceof Set ? [...files] : []);
  const out = new Map();
  for (const file of list) out.set(file, null);
  if (!list.length || !repoRoot || !projectRoot) return out;
  const normalizedNodeOptions = typeof nodeOptions === 'string' ? nodeOptions : neutralNodeOptions();
  if (!digestRuntime()) {
    // REPORT: the parser is not installed here, so no digest can be computed. Every file stays null
    // (never acceptable by neutrality) and the run continues -- never tools/split-file/analyze.js's
    // own exit(2), which would take the whole process down.
    log('platform-ledger: digest runtime unavailable (acorn/acorn-walk not installed in this checkout); digests disabled for this run');
    return out;
  }
  try {
    const { loadCache, descriptor, digestLib, adapter, envLib } = digestDeps();
    const envPrefix = project === 'ctm' ? 'CTM' : (project === 'memda' ? 'MEMDA' : 'ROOT');
    const fileTimeoutFn = (relFile) => envLib.fileTimeoutMsFor(relFile, { env, envKey: `${envPrefix}_TEST_FILE_TIMEOUT_MS`, projectRoot });
    const fileSpecs = list.map((file) => adapter.deriveFileSpec({ project, projectRoot, file }));
    const graph = loadCache.loadCacheGraph(repoRoot, projectRoot, fileSpecs);
    const blobShaOf = digestLib.blobShaMap(repoRoot);
    for (const spec of fileSpecs) {
      const cache = descriptor.cacheDescriptorFor(spec.file, spec.resources || [], {
        projectRoot, repoRoot, project, graph, blobShaOf, quarantinedFiles: new Set(), fileTimeoutFn,
        nodeOptions: normalizedNodeOptions,
      });
      if (cache && cache.eligible === true && typeof cache.digest === 'string' && DIGEST_RE.test(cache.digest)) {
        out.set(spec.file, cache.digest);
      }
    }
  } catch (error) {
    // REPORT: a digest failure disables neutral acceptance for this run (every file stays null),
    // never the run itself.
    log(`platform-ledger: digest computation failed: ${(error && error.message) || error}`);
  }
  return out;
}

/**
 * One ledger row per merged result row that carries a REAL verdict: PASS -> 'pass', FAIL -> 'fail'.
 * CACHED, INCONCLUSIVE, QUARANTINED, SKIPPED, FLAKY and every other spelling are skipped (they are
 * not a fresh local verdict), as is any row already `ranOn:'remote'` (the receipt row owns it).
 * `inputDigest` is ALWAYS null here: the runner row's own `digest` is the RESULT-CACHE digest
 * (computed with the RAW ambient NODE_OPTIONS), which is not comparable with a member's normalized
 * one, so appendLocalVerdicts fills every row from fileDigests. A row whose digest cannot be
 * established stays null and is dropped by appendVerdicts (it can prove nothing).
 * `os`/`arch` are THIS process's -- the coordinator's own platform.
 */
function localVerdictRows(rows, { os = process.platform, arch = process.arch } = {}) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.file !== 'string' || !row.file) continue;
    if (row.ranOn === 'remote') continue;
    const verdict = row.verdict === 'PASS' ? 'pass' : (row.verdict === 'FAIL' ? 'fail' : null);
    if (!verdict) continue;
    out.push({ file: row.file, os, arch, inputDigest: null, verdict, source: 'local', member: null, accepted: false, reason: null });
  }
  return out;
}

/**
 * Record this coordinator's own per-file verdicts -- the linux half of the neutral proof (or darwin,
 * on a darwin coordinator). Every row's digest comes from fileDigests (the NORMALIZED platform
 * digest the member side also computes), never from the runner row's own `digest` (the raw-ambient
 * result-cache digest, a different quantity). The batch is digested with ONE fileDigests call, so the
 * graph and blob map are built once for the whole run. Best effort: a missing digest simply drops
 * that row, and any failure is REPORTED -- the ledger is evidence, never a lane failure.
 * `fileDigests` is an injectable seam for tests.
 */
function appendLocalVerdicts(rows, { ledgerPath: file = ledgerPath(), repoRoot, projectRoot, project = 'ctm', env = process.env, log = () => {}, fileDigests: fileDigestsFn = fileDigests } = {}) {
  try {
    const pending = localVerdictRows(rows);
    if (pending.length && repoRoot && projectRoot) {
      const digests = fileDigestsFn(pending.map((row) => row.file), { repoRoot, projectRoot, project, env, log });
      for (const row of pending) row.inputDigest = digests.get(row.file) || null;
    }
    return appendVerdicts(pending, { ledgerPath: file, log });
  } catch (error) {
    // REPORT: recording local verdicts is best-effort and never fails the lane.
    log(`platform-ledger: local verdict append failed: ${(error && error.message) || error}`);
    return { written: 0, skipped: Array.isArray(rows) ? rows.length : 0 };
  }
}

module.exports = {
  LEDGER_VERSION,
  LEDGER_FILENAME,
  DIGEST_RE,
  PLATFORM_RE,
  ledgerPath,
  neutralEnabled,
  neutralNodeOptions,
  appendVerdicts,
  readVerdicts,
  deriveNeutralSet,
  isNeutral,
  platformSensitiveFiles,
  fileDigests,
  localVerdictRows,
  appendLocalVerdicts,
};
