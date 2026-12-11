#!/usr/bin/env node
'use strict';

// tools/privacy/cli.js — the pre-publication leak-scan CLI.
//
//   node tools/privacy/cli.js scan (--source tools|dest --repo R --rev X [--since Y]
//                                 | --source tools|dest --history R --ref X
//                                 | --tracked DIR | --tree DIR | --staged [--repo R]
//                                 | --working-tree [--repo R])
//        [--source tools|dest] [--dest oss] [--checks a,b] [--json OUT] [--generic-only] [--consumer ID]
//        exit 0 clean or generic-only · 1 leak · 2 unmeasured/PolicyError
//   node tools/privacy/cli.js allow --report R --finding ID --owner O --reason "…" --expires YYYY-MM-DD
//        appends ONE AllowEntry to routing.json privacy.allow (an isolated commit follows)
//   node tools/privacy/cli.js migrate-legacy --out F [--dest-config F]
//        Computes waiver CANDIDATES from the three legacy exemption sources and writes them to F
//        for review; it never edits routing.json itself, and prints counts only.
//   node tools/privacy/cli.js message --file F            terms + pii + secrets on a commit message
//   node tools/privacy/cli.js index --rev X --out F       the private-content index (hashes only);
//        an index that transformed NOTHING is refused (exit 2, nothing written); see below
//   node tools/privacy/cli.js commit-base --repo R        the target-side base for this commit (or
//                                                      empty), for the pre-commit hook's staged scan
//   node tools/privacy/cli.js run --gitleaks-only …       a raw tool pass for debugging, ALWAYS --redact
//
// There is no opt-out flag anywhere: no --no-gitleaks, no --lenient, no --strict-residue. A check
// that cannot run is unmeasured, which exits 2 exactly like a leak. Nothing this program
// prints or writes ever contains a matched value: a finding line names path, line, check,
// rule and the term's id or class.
//
// `--source tools|dest` is the ORIGIN of the source and is never inferred from the scan mode: only a
// TOOLS source has a routing.json to apply, so a `--repo/--rev` or `--history` scan of an EXPORTED
// destination clone must say `dest` -- otherwise its own (already destination) paths are routed
// through tools' routing.json and a term finding on a path that does not route to oss is silently
// dropped. It is REQUIRED with --repo/--rev and with --history; `--tracked` (the repository's
// git-tracked set, read from its index) and `--tree` (a filesystem walk of a directory) default to
// dest -- neither carries a routing to apply -- and `--staged` to tools (the index of the repo being
// committed), and an explicit value wins in each. `run --gitleaks-only` takes the same source flags
// and the same rule.
//
// `--staged` reads the index the CALLER is committing: when this process inherits GIT_INDEX_FILE
// (`git commit -a`/`--only`, a partial commit, and some hook runners write and export an alternate
// index), that file is the staged scan's index. The variable is read here, at the edge, and travels
// on the source as `source.indexFile`; nothing else in the engine reads process.env for it, and no
// other GIT_* variable is ever passed through.
//
// The one flag that changes WHICH policy is used is `--generic-only` (guards b/c). On a tree with
// no export routing registry -- the exported
// destination -- loadPolicy builds the GENERIC policy (structural + gitleaks default rules + the
// local gitignored denylists) and the report verdict is the FOURTH value `generic-only`, never
// `clean`; exit code 0 still means "no finding". A missing local denylist is a PolicyError (exit 2)
// unless the caller says --generic-only out loud, and --generic-only is REFUSED (PolicyError) when
// routing.json IS present: the tools side and every export/push gate must use the tools policy.
//
// `--consumer ID` names WHICH caller is asking, and selects the
// policy's own `privacy.severity.consumers[ID]` overlay (create-memda's template gate asks as
// `pii-scan`, which makes a `home-path`/`email` hit a leak while the global policy still reviews it).
// It is not a severity FLAG: the severities live in routing.json, and an id the policy does not
// declare is 'severity-consumer-unknown' (exit 2) rather than a silent fall-back.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadPolicy, PolicyError } = require('./policy');
const { scan, scanMessage, buildPrivateIndex, runGitleaksOnly, ScanError } = require('./scan');
// The ONE target-side commit base, shared by the pre-commit privacy scan and the later
// gate selection. It is required STATICALLY so the engine's copied closure (tests/helpers/
// bin-closure.js, the OSS export) carries the helper wherever tools/privacy/cli.js goes.
const { resolveCommitBase, CommitBaseError } = require('./commit-base');

const ROUTING_REPO_PATH = 'tools/export/routing.json';
// Guard b: `generic-only` is the report verdict of a run on the
// GENERIC policy (a tree with no routing.json). It is NOT a pass: exit 0 is "no finding", and the
// verdict string is the record that no tools policy stood behind the run.
const EXIT = { clean: 0, 'generic-only': 0, leak: 1, unmeasured: 2 };
/** The two origins `--source` accepts; the engine (scan.js) owns what each one means. */
const SOURCE_ORIGINS = ['tools', 'dest'];
const USAGE = [
  'usage:',
  '  cli.js scan (--source tools|dest --repo R --rev X [--since Y] [--changed-from BASE]',
  '              | --source tools|dest --history R --ref X',
  '              | --tracked DIR | --tree DIR | --staged [--repo R] [--changed-from BASE]',
  '              | --working-tree [--repo R])',
  '              [--source tools|dest] [--dest oss] [--checks a,b] [--json OUT] [--toolsRoot DIR]',
  '              [--index FILE] [--data-dir DIR]   DIR holds the workspace manifest; with one, the',
  '                                 machine\'s installed private term policy is read too',
  '              --source is the ORIGIN of the source, never inferred from the scan mode: REQUIRED',
  '              with --repo/--rev and with --history (a --repo scan of an exported clone is a',
  '              DESTINATION source, so its paths are not routed through tools\' routing.json);',
  '              --tracked is the repository\'s git-tracked set read from its index, and --tree a',
  '              filesystem walk of DIR; both default to dest; --staged and --working-tree default',
  '              to tools',
  '              [--changed-from BASE]   a --rev or --staged modifier: only the paths BASE changes',
  '                                 (deleted paths have no content), read from REV\'s tree / the',
  '                                 caller\'s own index',
  '              [--consumer ID]   the policy\'s privacy.severity.consumers[ID] overlay applies',
  '              [--generic-only]   a tree with no routing.json: structural + gitleaks default rules',
  '                                 + the local denylist only; the verdict reads generic-only, never',
  '                                 clean. REFUSED (exit 2) when routing.json is present (guard c)',
  '  cli.js allow --report R --finding ID --owner O --reason TEXT --expires YYYY-MM-DD [--toolsRoot DIR]',
  '  cli.js migrate-legacy --out F [--toolsRoot DIR] [--dest oss] [--rev X] [--dest-config FILE]',
  '              [--isolation-baseline FILE] [--owner O] [--expires-days N]',
  '  cli.js message --file F [--toolsRoot DIR]',
  '  cli.js index --rev X --out F [--toolsRoot DIR]',
  '              refuses (exit 2, and writes no file) an index that transformed nothing: a',
  '              transform that could not load would fingerprint no private content at all',
  '  cli.js commit-base --repo R',
  '              prints the target-side commit base for a commit in R, or nothing when no base can',
  '              be proved; exit 2 (fixed, value-free) when the repository metadata is unreadable',
  '  cli.js run --gitleaks-only (--source tools|dest --repo R --rev X | --staged [--repo R]',
  '              | --source tools|dest --history R --ref X | --tracked DIR | --tree DIR)',
  '              [--source tools|dest] [--toolsRoot DIR] [--dest oss]',
  '  cli.js company-gate (--tree DIR | --site DIR | --github-meta DIR | --tarball FILE.tgz',
  '              | --npm-all PACKAGE [--registry URL]',
  '              | --history REPO (--ref REF | --all-refs) | --export REV) ...',
  '              [--toolsRoot DIR] [--classes CP-1,CP-2,...] [--decode-depth N] [--json OUT]',
  '              [--people FILE] [--session-index FILE] [--review FILE]',
  '              [--fixture-provenance FILE] [--export-timeout-ms N]',
  '              every surface flag may repeat, and each one adds a surface; the terms-only',
  '              company-property gate ignores waivers and review severity, treats anything it',
  '              cannot measure as exit 2, and never prints or writes a matched value',
].join('\n');

/**
 * `--generic-only` (guard b) as loadPolicy wants it: present means true, absent means false. The
 * flag is passed through verbatim -- loadPolicy REFUSES it when routing.json exists (guard c), so
 * this function never decides that question.
 */
const genericOnlyFlag = (args) => args['generic-only'] === true || args['generic-only'] === 'true';

/**
 * The machine data directory the workspace manifest is read from, with the SAME precedence as
 * packages/ctm/lib/data-dir.js -- an explicit `--data-dir` first, then CTM_DATA_DIR, then
 * MEMDA_DATA_DIR, else `~/.memda/data`. This is what turns on the installed private term policy in
 * destination mode (the library callers that pass none never read it).
 */
function resolveDataDir(args) {
  const explicit = args['data-dir'];
  if (explicit !== undefined && String(explicit).trim() !== '') return path.resolve(String(explicit));
  const fromEnv = process.env.CTM_DATA_DIR || process.env.MEMDA_DATA_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv);
  return path.join(os.homedir(), '.memda', 'data');
}

/**
 * The migration tool is tools-only (its own routing rule `privacy-engine-migrate-legacy`): it reads
 * the legacy baselines and calls the legacy scanner, neither of which an exported tree has. It is
 * therefore loaded LAZILY, and a tree without it REFUSES the verb (exit 2) instead of silently
 * migrating nothing.
 */
function migrateLegacyModule() {
  try {
    // export: optional (the migration stays in tools; a destination tree refuses the verb)
    return require('./migrate-legacy');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !String(error.message).includes('migrate-legacy')) throw error;
    throw new ScanError('migrate-legacy-unavailable',
      'the migrate-legacy verb is tools-only and this tree has no tools/privacy/migrate-legacy.js');
  }
}

/** The repo this file lives in: `--toolsRoot` defaults to it. */
const defaultToolsRoot = () => path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (eq !== -1) {
      out[key] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

/**
 * The `--source tools|dest` flag, as the source's `origin`. It is the ORIGIN of the source and is
 * never inferred from the scan mode (scan.js owns what each origin means and refuses anything else).
 * `requiredFor` names the flag combination that makes it mandatory, so a caller that omitted it reads
 * why in the message; `--tree`/`--staged` may omit it (the engine's defaults are dest and tools).
 */
function sourceFlag(args, requiredFor) {
  const given = args.source === undefined ? undefined : (args.source === true ? '' : String(args.source));
  if (given === undefined) {
    if (requiredFor) {
      throw new ScanError('source-origin',
        `${requiredFor} needs --source tools|dest: the origin of a source is never inferred from the scan mode`);
    }
    return undefined;
  }
  if (!SOURCE_ORIGINS.includes(given)) {
    throw new ScanError('source-origin', `--source must be tools or dest (got "${given}")`);
  }
  return given;
}

/** `source` with its explicit origin, or unchanged when the caller named none. */
const withOrigin = (source, origin) => (origin === undefined ? source : { ...source, origin });

/** The source a scan reads, from the mutually exclusive source flags. */
function sourceFrom(args) {
  const chosen = [
    ['tracked', args.tracked !== undefined],
    ['tree', args.tree !== undefined],
    ['rev', args.rev !== undefined],
    ['staged', args.staged !== undefined],
    ['working-tree', args['working-tree'] !== undefined],
    ['history', args.history !== undefined],
  ].filter(([, present]) => present).map(([name]) => name);
  if (chosen.length > 1) {
    throw new ScanError('source-conflict',
      `scan takes ONE source, but got --${chosen.join(' and --')}; nothing was read`);
  }
  // --changed-from narrows a --repo/--rev source to a committed range, and a --staged
  // source to the paths THAT BASE changes in the index the caller is committing. It means nothing to
  // any other source -- a tree has no base to compare against, a working tree reports the delta the
  // commit would create, and a history ref is already the whole range -- so it is refused before one
  // is chosen rather than silently ignored.
  if (args['changed-from'] !== undefined && args.rev === undefined && args.staged === undefined) {
    throw new ScanError('source-missing', '--changed-from is a --rev/--staged modifier: pass --rev or --staged too');
  }
  if (args['changed-from'] !== undefined && String(args['changed-from']) === '') {
    throw new ScanError('source-missing', '--changed-from needs a base revision');
  }
  if (args.tracked !== undefined) {
    // The DEFAULT source of `tools/check-private-data.js`: the repository's git-tracked set, read
    // from its INDEX (`git ls-files`) -- what the repository CONTAINS, not what the operator's dirty
    // worktree happens to hold. Like `--tree` it carries no routing to apply, so `--source tools` is
    // refused rather than silently ignored.
    const origin = sourceFlag(args);
    if (origin === 'tools') {
      throw new ScanError('source-origin',
        '--source tools is refused with --tracked: a tracked source has no routing to apply');
    }
    return withOrigin({ kind: 'tracked', repo: path.resolve(String(args.tracked)) }, origin);
  }
  if (args.tree !== undefined) {
    const origin = sourceFlag(args);
    if (origin === 'tools') {
      throw new ScanError('source-origin', '--source tools is refused with --tree: a tree source has no routing to apply');
    }
    return withOrigin({ kind: 'tree', root: path.resolve(String(args.tree)) }, origin);
  }
  if (args['working-tree'] !== undefined) {
    return withOrigin({ kind: 'working-tree', repo: path.resolve(String(args.repo || '.')) }, sourceFlag(args));
  }
  if (args.staged !== undefined) {
    // The caller's alternate index, read HERE at the edge and carried on the source
    // -- scan.js never reads process.env. `GIT_INDEX_FILE=<file> git commit` (what `git commit -a`/
    // `--only`, a partial commit and some hook runners do) commits THAT index, so a staged scan that
    // ignored it would judge the repo's own `.git/index` instead of the content being committed. Only
    // a `staged` source may name one (the empty string means "unset", as it does to git), and the git
    // helper resolves a relative value against the repo (the export's git module#resolveIndexFile).
    const index = process.env.GIT_INDEX_FILE;
    const staged = { kind: 'staged', repo: path.resolve(String(args.repo || '.')) };
    if (typeof index === 'string' && index !== '') staged.indexFile = index;
    // The base the staged delta is measured from. It travels as the caller wrote it;
    // the engine resolves it ONCE to a commit (scan.js readSource) and fails closed when it cannot.
    // The base changes ONLY which paths are selected: the existing policy loading is untouched (it
    // ran above, from --toolsRoot, never from the base) and every selected `:<path>` blob is still
    // read from the caller's exact index (source.indexFile), never from the base.
    const stagedFrom = args['changed-from'] === undefined ? undefined : String(args['changed-from']);
    return withOrigin(stagedFrom === undefined ? staged : { ...staged, changedFrom: stagedFrom }, sourceFlag(args));
  }
  if (args.history !== undefined) {
    return withOrigin({
      kind: 'history', repo: path.resolve(String(args.history)), ref: String(args.ref || 'HEAD'),
    }, sourceFlag(args, '--history'));
  }
  if (args.rev !== undefined) {
    // --changed-from BASE: only the files BASE..REV changes, read from REV's committed tree -- the
    // landing train's own change set (a train is a detached worktree of an already-built commit, so
    // nothing is staged there and a --staged scan reads zero files). The file set is the range; the
    // bytes are REV's.
    const changedFrom = args['changed-from'] === undefined ? undefined : String(args['changed-from']);
    return withOrigin({
      kind: 'git',
      repo: path.resolve(String(args.repo || '.')),
      rev: String(args.rev),
      since: args.since === undefined ? undefined : String(args.since),
      ...(changedFrom === undefined ? {} : { changedFrom }),
    }, sourceFlag(args, '--repo/--rev'));
  }
  throw new ScanError('source-missing', 'scan needs one of --tracked, --tree, --repo/--rev, --staged, --working-tree, --history');
}

/** The human report: one line per check, then one line per leak finding -- never a value. */
function printReport(report, write) {
  for (const [id, entry] of Object.entries(report.checks)) {
    write(`[privacy] ${id} ${entry.verdict} scanned=${entry.scanned} findings=${entry.findings.length} review=${entry.review}\n`);
    if (entry.error) write(`[privacy] ${id} unmeasured: ${entry.error}\n`);
  }
  for (const entry of Object.values(report.checks)) {
    for (const finding of entry.findings) {
      if (finding.allowed || finding.severity === 'review') continue;
      const label = finding.termId || finding.class || '';
      write(`${finding.path}:${finding.line} ${finding.check} ${finding.rule}${label ? ` ${label}` : ''}\n`);
    }
  }
  write(`[privacy] verdict ${report.verdict}\n`);
}

/** The finding a report holds under one id, or null. */
function findFinding(report, id) {
  for (const entry of Object.values(report.checks || {})) {
    for (const finding of entry.findings || []) if (finding.id === id) return finding;
  }
  return null;
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/**
 * The path key a waiver is written with. A report redacts a location that carried a term
 * span (`docs/«term:company#0»-notes.md`) and carries `pathSha256`, the digest of the REAL path, so
 * the report never holds the term — and the redacted string is not a key either. The current code writes
 * `pathSha256` for such a finding instead of refusing (the earlier behaviour): the entry still keys
 * on the real path, it just never spells it, and `applyWaivers` matches it against the digest.
 */
function pathKeyOf(finding) {
  const shown = String(finding.path === undefined || finding.path === null ? '' : finding.path);
  if (finding.pathSha256 === undefined || finding.pathSha256 === sha256(shown)) return { path: shown };
  return { pathSha256: finding.pathSha256 };
}

/** The byte offset of the `]` that closes the `[` at `open`, honouring strings and escapes. */
function matchingBracket(text, open) {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '[') depth += 1;
    else if (c === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new ScanError('routing-invalid', `${ROUTING_REPO_PATH} has an unterminated array`);
}

/**
 * Append ONE entry to routing.json privacy.allow, keeping the file's own 2-space JSON formatting.
 * The splice is textual on purpose: `JSON.stringify(file, null, 2)` reflows the arrays this file
 * writes inline (`["~/repos/example"]`), so a round-trip would rewrite hunks no reviewer asked for.
 */
function appendAllowEntry(text, entry) {
  const privacyAt = text.indexOf('\n  "privacy": {');
  if (privacyAt === -1) throw new ScanError('privacy-missing', `${ROUTING_REPO_PATH} has no privacy section`);
  const allowAt = text.indexOf('\n    "allow": [', privacyAt);
  if (allowAt === -1) throw new ScanError('privacy-missing', `${ROUTING_REPO_PATH} has no privacy.allow array`);
  const open = text.indexOf('[', allowAt);
  const close = matchingBracket(text, open);
  const rendered = JSON.stringify(entry, null, 2).split('\n').join(`\n${' '.repeat(6)}`);
  const inner = text.slice(open + 1, close).replace(/\s+$/, '');
  const body = inner === '' ? `\n      ${rendered}\n    ` : `${inner},\n      ${rendered}\n    `;
  return `${text.slice(0, open + 1)}${body}${text.slice(close)}`;
}

/**
 * The release-gate guard: the one reason an index is not worth LOADING, or null. An index that
 * transformed nothing is the failure mode of a checkout whose export transform could not load --
 * the export's transform module (and its dependencies) stay in tools, and the per-entry mapContent
 * errors that follow are swallowed by buildPrivateIndex, so the file it writes looks well-formed:
 * its `raw` hashes are real content hashes and only the transformed set is empty. `scan --index F`
 * then loads it, matches nothing in that empty set, and reports private-content CLEAN -- a check
 * that never ran, read as a pass. The counts and the two hash arrays are both read, because an
 * older or hand-written file may carry one and not the other, and an untransformed > 0 index is a
 * partial statement about private content for the same reason: it silently leaves entries out.
 */
function indexDefect({ counts, raw, transformed }) {
  const count = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);
  const seen = counts !== null && typeof counts === 'object' ? counts : {};
  const named = {
    raw: count(seen.raw, raw),
    transformed: count(seen.transformed, transformed),
    unreadable: count(seen.unreadable, 0),
    untransformed: count(seen.untransformed, 0),
  };
  const shown = `raw=${named.raw} transformed=${named.transformed} unreadable=${named.unreadable} `
    + `untransformed=${named.untransformed}`;
  if (named.transformed === 0 || transformed === 0) {
    return `${shown}: the index transformed nothing, so a private-content comparison against it can `
      + 'never match; the export transform could not load -- run from a checkout with installed dependencies';
  }
  if (named.untransformed > 0) {
    return `${shown}: ${named.untransformed} private entry(ies) could not be transformed, so the `
      + 'index is a partial statement about private content';
  }
  if (raw === 0) {
    return `${shown}: the index holds no private content, so every comparison against it would `
      + 'answer from an empty set';
  }
  return null;
}

/**
 * `--index F`: the private-content index, parsed and checked, or a fixed ScanError (nothing here
 * carries a matched value). This is the LOAD-side half of the guard: an index written before
 * the writer refused a zero-transform build -- or by a build whose transform silently failed -- is
 * refused here too, so it can never be read as a private-content pass. Only a private-content index
 * (`cli.js index`) is one at all: any other JSON -- the session-id index above all, which lives in
 * the same private config dir -- used to load as an EMPTY index and report "clean".
 */
function loadPrivateIndex(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw === null || typeof raw !== 'object' || raw.schema !== 'privacy-index/1'
    || !Array.isArray(raw.raw) || !Array.isArray(raw.transformed)) {
    throw new ScanError('index-invalid',
      `--index ${file} is not a privacy-index/1 file; write one with \`cli.js index --rev X --out F\``);
  }
  const defect = indexDefect({ counts: raw.counts, raw: raw.raw.length, transformed: raw.transformed.length });
  if (defect) {
    throw new ScanError('index-incomplete',
      `--index ${file} is refused: ${defect}; rewrite it with \`cli.js index --rev X --out F\``);
  }
  return { raw: new Set(raw.raw), transformed: new Set(raw.transformed) };
}

async function cmdScan(args, io) {
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  const dest = args.dest === undefined ? 'oss' : String(args.dest);
  const policy = loadPolicy({
    toolsRoot,
    dest,
    homeDir: args.homeDir ? String(args.homeDir) : os.homedir(),
    genericOnly: genericOnlyFlag(args),
    // Passed through as given -- loadPolicy owns the validation (a non-string or an id the
    // policy does not declare is a PolicyError, exit 2).
    consumer: args.consumer,
    // Destination mode also reads the machine's installed private term policy.
    dataDir: resolveDataDir(args),
  });
  const source = sourceFrom(args);
  const checks = args.checks === undefined ? undefined : String(args.checks).split(',');
  let privateIndex;
  if (args.index) privateIndex = loadPrivateIndex(String(args.index));
  const report = await scan({ policy, source, checks, privateIndex, dest });
  printReport(report, io.write);
  if (args.json) {
    const out = path.resolve(String(args.json));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  return EXIT[report.verdict];
}

function cmdMessage(args, io) {
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  if (typeof args.file !== 'string') throw new ScanError('file-missing', 'message needs --file');
  const file = path.resolve(args.file);
  const policy = loadPolicy({
    toolsRoot,
    dest: args.dest === undefined ? 'oss' : String(args.dest),
    homeDir: args.homeDir ? String(args.homeDir) : os.homedir(),
    genericOnly: genericOnlyFlag(args),
    // The commit-msg hook's scan reads the same installed policy the pre-commit scan does.
    dataDir: resolveDataDir(args),
  });
  const report = scanMessage({ policy, text: fs.readFileSync(file, 'utf8'), file });
  printReport(report, io.write);
  return EXIT[report.verdict];
}

function cmdAllow(args, io) {
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  for (const field of ['report', 'finding', 'owner', 'reason', 'expires']) {
    if (typeof args[field] !== 'string' || args[field].trim() === '') {
      throw new ScanError('args-missing', `allow needs --${field}`);
    }
  }
  const report = JSON.parse(fs.readFileSync(path.resolve(args.report), 'utf8'));
  const finding = findFinding(report, args.finding);
  if (!finding) throw new ScanError('finding-unknown', `no finding ${args.finding} in ${args.report}`);
  if (finding.allowed) throw new ScanError('finding-allowed', `finding ${args.finding} is already allowed`);
  const file = path.join(toolsRoot, ROUTING_REPO_PATH);
  const text = fs.readFileSync(file, 'utf8');
  const pathKey = pathKeyOf(finding);
  const entry = {
    rule: finding.rule,
    ...pathKey,
    valueSha256: finding.valueSha256,
    owner: String(args.owner),
    reason: String(args.reason),
    created: new Date().toISOString().slice(0, 10),
    expires: String(args.expires),
  };
  const next = appendAllowEntry(text, entry);
  const before = JSON.parse(text).privacy.allow.length;
  const after = JSON.parse(next).privacy.allow.length;
  if (after !== before + 1) throw new ScanError('allow-append', 'the appended entry did not land in privacy.allow');
  fs.writeFileSync(file, next);
  io.write(`[privacy] allowed ${entry.rule} ${finding.path} (${ROUTING_REPO_PATH}, expires ${entry.expires})\n`);
  return 0;
}

/**
 * `run --gitleaks-only`: the raw tool pass, for debugging. It is NOT a verdict -- the scan verb is
 * -- and it is the ONE human-facing invocation, so it passes `--redact` (every invocation except
 * the adapter's internal in-memory one redacts).
 */
async function cmdRun(args, io) {
  if (args['gitleaks-only'] === undefined) throw new ScanError('args-missing', 'run needs --gitleaks-only');
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  const dest = args.dest === undefined ? 'oss' : String(args.dest);
  const policy = loadPolicy({
    toolsRoot,
    dest,
    homeDir: args.homeDir ? String(args.homeDir) : os.homedir(),
    genericOnly: genericOnlyFlag(args),
    dataDir: resolveDataDir(args),
  });
  const result = await runGitleaksOnly({ policy, source: sourceFrom(args) });
  io.write(result.stdout);
  io.error(result.stderr);
  return result.status;
}

/**
 * `migrate-legacy`: migration. It writes the CANDIDATE waivers to --out for review (the lead
 * applies them in one isolated commit -- this verb never touches routing.json) and
 * prints counts only: the reasons it carries are the legacy scanner's own, and a reason can spell the
 * value it was about, so nothing here reaches stdout.
 */
async function cmdMigrateLegacy(args, io) {
  if (typeof args.out !== 'string' || args.out.trim() === '') {
    throw new ScanError('args-missing', 'migrate-legacy needs --out');
  }
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  const expiresDays = args['expires-days'] === undefined ? undefined : Number(args['expires-days']);
  if (expiresDays !== undefined && (!Number.isInteger(expiresDays) || expiresDays < 1)) {
    throw new ScanError('args-invalid', '--expires-days must be a positive integer');
  }
  const { migrateLegacy, migrationSummaryLines } = migrateLegacyModule();
  const { doc } = await migrateLegacy({
    toolsRoot,
    dest: args.dest === undefined ? 'oss' : String(args.dest),
    rev: args.rev === undefined ? 'HEAD' : String(args.rev),
    destConfig: args['dest-config'] === undefined ? undefined : path.resolve(String(args['dest-config'])),
    isolationBaseline: args['isolation-baseline'] === undefined
      ? undefined : path.resolve(String(args['isolation-baseline'])),
    owner: args.owner === undefined ? undefined : String(args.owner),
    expiresDays,
    homeDir: args.homeDir ? String(args.homeDir) : os.homedir(),
  });
  const out = path.resolve(String(args.out));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  for (const line of migrationSummaryLines(doc)) io.write(line);
  io.write(`[privacy] candidates written to ${path.basename(out)}\n`);
  return 0;
}

function cmdIndex(args, io, buildIndex = buildPrivateIndex) {
  const toolsRoot = path.resolve(args.toolsRoot ? String(args.toolsRoot) : defaultToolsRoot());
  if (typeof args.rev !== 'string' || typeof args.out !== 'string') {
    throw new ScanError('args-missing', 'index needs --rev and --out');
  }
  const index = buildIndex({ toolsRoot, rev: args.rev });
  // An index that transformed nothing is not a weaker index, it is a FALSE one -- every
  // private-content comparison against it misses, so a later `scan --index F` reports clean for a
  // check that never ran. Refuse BEFORE anything is written, so the caller cannot mistrust the
  // exit code and read the file anyway; the message names the counts and the likely cause.
  const defect = indexDefect({
    counts: index.counts, raw: index.raw.size, transformed: index.transformed.size,
  });
  if (defect) {
    // The file name only: the ref is a caller-supplied location string, which keeps locations out
    // of anything this program prints (the loader names its own --index argument, as it always has).
    throw new ScanError('index-incomplete',
      `refusing to write ${path.basename(String(args.out))}, and nothing was written: ${defect}`);
  }
  const out = {
    schema: index.schema,
    rev: index.rev,
    counts: index.counts,
    raw: [...index.raw].sort(),
    transformed: [...index.transformed].sort(),
  };
  const file = path.resolve(args.out);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  io.write(`[privacy] index rev=${out.rev} raw=${out.counts.raw} transformed=${out.counts.transformed} `
    + `unreadable=${out.counts.unreadable} untransformed=${out.counts.untransformed}\n`);
  return 0;
}

/**
 * `commit-base`: internal verb -- the target-side base a commit's staged delta should be
 * measured from, printed as one SHA or as nothing when no base can be proved. It is READ-ONLY: it
 * reads the repository's own landing config and refs and writes no object, ref or file. A present but
 * unreadable/malformed merge state is a fixed, value-free failure with exit 2, never an empty answer
 * that a caller could mistake for "no base", because an unmeasured selection must never look clean.
 * Nothing here loads the policy or reads the tree: selecting a base is not a scan.
 */
function cmdCommitBase(args, io) {
  if (typeof args.repo !== 'string' || args.repo === '') throw new ScanError('args-missing', 'commit-base needs --repo');
  let base;
  try {
    base = resolveCommitBase(path.resolve(args.repo));
  } catch (error) {
    // The helper's own messages are fixed strings: never a path, an oid or a git message.
    throw new ScanError('commit-base',
      error instanceof CommitBaseError ? error.message : 'the commit base could not be resolved');
  }
  io.write(`${base}\n`);
  return 0;
}

/**
 * `company-gate` takes its argv RAW (cli.js#parseArgs keeps one value per flag, and every surface
 * flag must be repeatable), so the verb's own parser sees the tokens after the verb. The index is
 * the first token parseArgs would read as a positional, skipping each flag's own value.
 */
function verbTokenIndex(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index]);
    if (!token.startsWith('--')) return index;
    if (token.indexOf('=') === -1) index += 1;
  }
  return -1;
}

/**
 * `company-gate`: the company-property gate. Exit 0 only when every requested surface
 * was measured and found nothing, 1 on any finding, 2 on anything unmeasured. The report JSON is
 * written to `--json` when asked; stdout always carries the value-free finding lines and summary.
 */
async function cmdCompanyGate(tokens, io) {
  const gate = require('./company-gate');
  const opts = gate.parseCompanyGateArgs(tokens);
  const report = await gate.companyGate({
    ...opts, toolsRoot: opts.toolsRoot === undefined ? defaultToolsRoot() : opts.toolsRoot,
  });
  for (const line of gate.renderFindingLines(report)) io.write(`${line}\n`);
  if (opts.json !== undefined) {
    fs.mkdirSync(path.dirname(opts.json), { recursive: true });
    fs.writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
  }
  return gate.exitCodeFor(report);
}

async function main(argv, io = {
  write: (text) => process.stdout.write(text),
  error: (text) => process.stderr.write(text),
}) {
  const args = parseArgs(argv);
  const verb = args._[0];
  try {
    if (verb === 'company-gate') return await cmdCompanyGate(argv.slice(verbTokenIndex(argv) + 1), io);
    if (verb === 'scan') return await cmdScan(args, io);
    if (verb === 'message') return cmdMessage(args, io);
    if (verb === 'allow') return cmdAllow(args, io);
    if (verb === 'index') return cmdIndex(args, io);
    if (verb === 'commit-base') return cmdCommitBase(args, io);
    if (verb === 'migrate-legacy') return await cmdMigrateLegacy(args, io);
    if (verb === 'run') return await cmdRun(args, io);
    io.error(`${USAGE}\n`);
    return 2;
  } catch (error) {
    if (error instanceof PolicyError || error instanceof ScanError) {
      io.error(`[privacy] ${error.name}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[privacy] ${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = 2;
  });
}

// `cmdIndex`/`loadPrivateIndex` are exported so a test can drive the guard with an injected
// (or on-disk stale) index result; nothing else calls them but main().
module.exports = { main, appendAllowEntry, parseArgs, cmdIndex, loadPrivateIndex };
