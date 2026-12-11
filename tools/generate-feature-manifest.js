#!/usr/bin/env node
'use strict';

// Scans each project's production source for `process.env.CTM_*` / `MEMDA_*`
// / `MEMDA_*` reads (the same surface tools/flag-lint.js already ratchets)
// and emits a rerunnable `lib/feature-manifest.js` declaring every distinct
// name via registerFeature(). This is DECLARATIVE ONLY: no call site is
// rewritten to read through the registry (that is later burn-down
// work) — the manifest is the ledger of record, and production behavior is
// byte-identical after running this script (raw process.env reads at their
// original call sites are still what actually executes).
//
// Classification heuristics (best-effort, hand-corrected — see the "hand
// checked" comment block emitted at the top of each generated manifest):
//   1. Any occurrence compares the read `!== '0'`            -> stable, defaultOn:true
//   2. Any occurrence compares the read `=== '1'`             -> experimental, defaultOn:false,
//                                                                 expires 2026-09-30
//   3. Name matches the genuine-config allowlist (ports/paths/
//      TLS/tokens/origins/mode)                                -> ops, note 'genuine config'
//   4. Name has a _MS/_BYTES/_MAX/_LIMIT/_COUNT/_TIMEOUT suffix
//      and is read via Number()/parseInt()/intFlag             -> tunable:true
//   5. Bare truthy check (`if (process.env.X)`, no comparison) -> experimental (opt-in switch),
//                                                                 expires 2026-09-30
//   6. Anything else (string/token/path read with no boolean
//      polarity and no numeric-tunable shape)                  -> ops, note 'unclassified raw
//                                                                 read; needs manual triage'
//
// Usage: node tools/generate-feature-manifest.js [--write] [--project ctm|memda|both]
//   (no --write: prints the report only, does not touch lib/feature-manifest.js)

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
// The two project directories are DERIVED from the tree (tools/lib-repo-layout.js), never written
// down: this checkout keeps them at `packages/ctm/` and `packages/agent/`, the OSS export moves
// them to `packages/ctm/` and `packages/agent/`. The labels stay literal -- they are emitted text
// (`<label> feature declarations`) and the export's brand rename owns them, not the layout.
const { REPO_ROOT, projectDirs } = require('./lib-repo-layout.js');
const { manifestFor, readLogicalSource, planSlug } = require('./logical-source.js');
// The reviewed force-lists/pins this generator applies (data only; the mechanics live below):
// a declaration the raw scan cannot see -- because its read moved onto a sanctioned helper
// (`boolFlag`/`intFlag`/`strFlag`) or onto a destructured `env.X` -- or one whose reviewed
// classification differs from the heuristic's. Probed by the specifier that is the same in both
// layouts (`tools/` here, `tools/` in the OSS export).
const {
  DOC_REF, TRIAGE_NOTE,
  F5_STABLE_OVERRIDES, ENV_FLAGS_TUNABLE_OVERRIDES, CONFIG_OVERRIDES, OPTOUT_OVERRIDES,
  REMOVED_OVERRIDES, TRIAGED_OPTOUT, PINNED_OVERRIDES,
} = require('./lib-feature-manifest-overrides.js');
// Reuse tools/flag-lint.js's file collection verbatim (incl. its glob-root
// support, e.g. CTM's "api-*.js") so this generator scans EXACTLY the same
// surface the raw-env-read ratchet baselines — any drift here would silently
// leave flag-lint-baselined names without a manifest entry.
const { collectFiles: lintCollectFiles, loadConfig: lintLoadConfig } = require('./flag-lint');

const EXPERIMENTAL_EXPIRES = '2026-09-30';
const SINCE = '2026-08-24'; // fallback stamp for a genuinely NEW entry only — see loadExisting()
// Default owner per project when an entry has none yet (a one-time
// backfill set the existing owners; this keeps regeneration from producing
// owner-less entries for brand-new flags).
const OWNER_BY_PROJECT = { ctm: 'ctm-core-team', memda: 'memda-core-team' };

// ── split manifests ──────────────────────────────────────────────────────────────────────────
// A generated manifest can be SPLIT, and then the file on disk is only a fragment of it:
//   * this checkout splits through the split machinery (tools/split-file.js + tools/logical-source.js):
//     the entry keeps a manifest at lint/split-manifests/<slug>.json and the moved statements live
//     in the emitted parts/init files;
//   * the OSS export splits through its A4 machinery (tools/split-section.js +
//     tools/lib/a4-virtual.js), the entry wrapped in an `// @a4-link-begin` block.
// Reading the entry alone loses every entry that moved into a part -- and rewriting the entry
// alone COLLAPSES the split, dropping every moved member entry (and its lines) from the
// destination's entry.
//
// Both hooks are PROBED by the module specifier that is the same in both layouts, never by a
// layout constant: `./split-section.js` and `./lib/a4-virtual.js` resolve to tools/ and tools/lib/
// here and to tools/ and tools/lib/ in the export. A tree carrying neither (this one) keeps the
// plain read/write it always had; a module that IS there but cannot load its own dependencies is
// a broken install and rethrows rather than silently falling back to the collapsing path.
function sectionSplitter() {
  try {
    // eslint-disable-next-line global-require
    return require('./split-section.js');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND' && /split-section/.test(String(error.message))) {
      return null; // expected: this tree has no A4 section splitter -- the manifest is one file
    }
    throw error;
  }
}

function virtualSourceReader() {
  try {
    // eslint-disable-next-line global-require
    return require('./lib/a4-virtual.js');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND' && /a4-virtual/.test(String(error.message))) {
      return null; // expected: this tree has no A4 virtual-source reader -- the file is the text
    }
    throw error;
  }
}

// The manifest path as the repository spells it (posix), which is how tools/logical-source.js keys
// its manifest index. Null when the path is outside the repository.
function repoRelative(manifestPath) {
  const rel = path.relative(REPO_ROOT, manifestPath).split(path.sep).join('/');
  return rel === '' || rel.startsWith('..') ? null : rel;
}

// The manifest's own text: its LOGICAL view when the tree split it (read order restored to
// the pre-split program), else its A4 virtual view when the export split it, else its bytes.
function readManifestText(manifestPath) {
  const rel = repoRelative(manifestPath);
  if (rel && manifestFor(rel, { root: REPO_ROOT })) return readLogicalSource(rel, { root: REPO_ROOT });
  const reader = virtualSourceReader();
  return reader ? reader.readVirtualSource(manifestPath) : fs.readFileSync(manifestPath, 'utf8');
}

// Write the manifest back the way this tree keeps it: through the section splitter when there is
// one (which re-splits the virtual text into the entry and its member sections), else as one file.
// A split manifest with no section splitter cannot be written back at all -- refuse, instead
// of collapsing the split into the entry and silently dropping its parts.
function writeManifestText(manifestPath, content) {
  const splitter = sectionSplitter();
  if (splitter) {
    splitter.writeVirtual(manifestPath, content);
    return 'sections';
  }
  const rel = repoRelative(manifestPath);
  if (rel && manifestFor(rel, { root: REPO_ROOT })) {
    // The manifest is named the way tools/logical-source.js names it (`planSlug` is that rule), so
    // the refusal points at the file that is actually there.
    const manifestRel = path.posix.join('lint', 'split-manifests', `${planSlug(rel)}.json`);
    throw new Error(`${rel} is a split entry (${manifestRel}) with no section splitter next to this script; regenerate it through the splitter, or unsplit it first`);
  }
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, content);
  return 'file';
}

// Parse the CURRENTLY INSTALLED manifest (if any) for its `since`/`owner`
// per env name, WITHOUT requiring it (require() would run registerFeature
// validation against a manifest mid-regeneration and could throw). Lets a
// regeneration preserve a flag's real, git-derived `since` date and any
// hand-retargeted `owner` instead of re-stamping every entry with today.
// Reads the SPLIT-AWARE text: a split manifest whose declarations moved into a section file would
// otherwise re-stamp every one of them with the fallback `since` and the default owner.
function loadExisting(manifestPath) {
  const result = new Map(); // env -> { since, owner }
  if (!fs.existsSync(manifestPath)) return result;
  const source = readManifestText(manifestPath);
  const entryRe = /env:\s*"([A-Z0-9_]+)"(?:[^}\n]*?owner:\s*"([^"]+)")?[^}\n]*?since:\s*"([\d-]+)"/g;
  let match;
  while ((match = entryRe.exec(source))) {
    const [, env, owner, since] = match;
    result.set(env, { since, owner: owner || null });
  }
  return result;
}
const NAME_PATTERN = /process\.env\.((?:CTM|MEMDA)[A-Z0-9_]*)/g;
const DEFAULT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

// Suffix-based heuristic for "this is a genuine deliberate config value, not
// a feature switch" (ports/paths/TLS/tokens/origins/mode) per the worked examples
// named here (CTM_PORT, CTM_HOST, CTM_DATA_DIR, CTM_TLS_*, CTM_ALLOWED_ORIGINS,
// CTM_DEPLOYMENT_MODE and similar).
const GENUINE_CONFIG_SUFFIX = /(_PORT|_HOST|_HOSTNAME|_DIR|_PATH|_ROOT|_URL|_URI|_TOKEN|_SECRET|_KEY|_CERT|_ORIGIN|_ORIGINS|_MODE|_ADDR|_ADDRESS|_SOCKET|_FILE|_ENDPOINT|_DOMAIN|_BIN|_TARGET)$/;
const GENUINE_CONFIG_INFIX = /_TLS_/;

const TUNABLE_SUFFIX = /(_MS|_BYTES|_MAX|_MIN|_LIMIT|_COUNT|_TIMEOUT|_SIZE|_INTERVAL|_RETRIES|_ATTEMPTS|_THRESHOLD|_BATCH|_ROWS|_BUFFER|_CAP|_MB|_KB|_SAMPLES|_RATIO|_PCT|_PERCENT|_WINDOW|_DELAY|_BACKOFF|_CONCURRENCY|_WORKERS|_DEPTH|_SLOTS|_SECONDS|_MINUTES|_DAYS|_TTL|_CHUNK|_PAGE|_PAGES|_SHARDS)$/;

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  return rel === clean || rel.startsWith(`${clean}/`);
}

// Delegates the actual walk (incl. glob-root support, e.g. "api-*.js") to
// tools/flag-lint.js's collectFiles, then applies the SAME exclude list the
// lint config declares (flag-lint's collectFiles doesn't itself filter
// excludes — that happens in its caller — so we replicate that ordering).
function collectFiles(projectRoot, roots, excludes) {
  const files = new Map();
  for (const full of lintCollectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
    if (excludes.some((exclude) => matchesPath(rel, exclude))) continue;
    if (path.basename(rel) === 'env-flags.js' || path.basename(rel) === 'feature-registry.js' || path.basename(rel) === 'feature-manifest.js') continue;
    if (!files.has(rel)) files.set(rel, full);
  }
  return files;
}

// The repository-relative spelling of a collected file (`<project dir>/<rel>`), which is what
// tools/logical-source.js keys its manifest index on. projectPrefix is '' for a project at the root.
function repoPathOf(projectPrefix, rel) {
  return projectPrefix ? `${projectPrefix}/${rel}` : rel;
}

// Returns { name -> [{file, line, snippet}] } across the given files.
//
// A split entry is scanned through its LOGICAL source, and the files the split emitted out of it
// are skipped: the manifest records the PRE-split coordinates (`server.js:814`) that the logical
// view reproduces, and a name that moved into a part must be counted once, at its original
// position, not twice (or, with the emitted file outside every configured root, not at all).
// `projectPrefix` is the project's directory relative to the repository root.
//
// Both split mechanisms are read through their own module, probed by the specifier that is the same
// in both layouts and absent here (`virtualSourceReader`): the split manifest (`tools/logical-source.js`)
// in this checkout, and the export's A4 link sections (`tools/lib/a4-virtual.js`, whose
// `readLintSource` is the documented drop-in for a lint's `readFileSync`, and whose
// `isLinkSectionFile` names the files a lint must NOT scan physically). Reading the entry as bytes
// loses every name that moved into a section, so the scan must run over the logical source instead.
function scanOccurrences(files, projectPrefix = '') {
  const logicalText = new Map(); // rel -> the entry's logical source
  const emitted = new Set(); // files the split generated out of a scanned entry
  const reader = virtualSourceReader();
  for (const rel of files.keys()) {
    const repoRel = repoPathOf(projectPrefix, rel);
    const manifest = manifestFor(repoRel, { root: REPO_ROOT });
    if (!manifest) continue;
    logicalText.set(rel, readLogicalSource(repoRel, { root: REPO_ROOT }));
    for (const file of manifest.files) {
      if (file !== repoRel) emitted.add(path.posix.relative(projectPrefix || '.', file));
    }
  }
  const occurrences = new Map();
  for (const [rel, full] of files.entries()) {
    if (emitted.has(rel)) continue;
    // A4: a section file holds code that is already part of its entry's virtual text, so scanning
    // it as well would count every read inside it twice (a4-virtual.js isLinkSectionFile -- the same
    // rule the destination's own lints use).
    if (reader && reader.isLinkSectionFile(full)) continue;
    const source = logicalText.get(rel) ?? (reader ? reader.readLintSource(full) : fs.readFileSync(full, 'utf8'));
    const masked = maskNonCode(source);
    let match;
    NAME_PATTERN.lastIndex = 0;
    while ((match = NAME_PATTERN.exec(masked))) {
      const name = match[1];
      const upTo = source.slice(0, match.index);
      const line = upTo.split('\n').length;
      const lineStart = upTo.lastIndexOf('\n') + 1;
      const lineEnd = source.indexOf('\n', match.index);
      const snippet = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd).trim();
      // before: a short lookbehind for `Number(process.env.X)`-shaped wrappers.
      // after: a lookahead for multi-line comparisons like `process.env.X\n !== '0'`.
      // context: both combined, for patterns that don't care about direction.
      const before = source.slice(Math.max(0, match.index - 40), match.index);
      const after = source.slice(match.index, Math.min(source.length, match.index + 160));
      const context = before + after;
      if (!occurrences.has(name)) occurrences.set(name, []);
      occurrences.get(name).push({ file: rel, line, snippet, context, before, after });
    }
  }
  return occurrences;
}

function classify(name, occs) {
  const anyNotEqualsZero = occs.some((o) => /!==\s*'0'|!==\s*"0"/.test(o.context));
  // `X === '0'` guarding an early bail-out (`if (process.env.X === '0') return;`)
  // is the same default-ON/opt-out polarity as `!== '0'`, just spelled the
  // other way round — hand-checked against CTM_AGENT_SESSION_COST,
  // CTM_ARTIFACT_CAPABILITY_V2_ACCEPT, CTM_CLAUDE_RESUME_LOADING,
  // CTM_CODEX_RESUME_LOADING (all early-return-on-'0' opt-outs, not opt-in gates).
  const anyEqualsZeroBailout = occs.some((o) => /===\s*'0'|===\s*"0"/.test(o.context) && /return|break|continue/.test(o.context));
  const anyEqualsOne = occs.some((o) => /===\s*'1'|===\s*"1"/.test(o.context));
  const isTunableSuffix = TUNABLE_SUFFIX.test(name);
  const anyNumericRead = occs.some((o) => /Number\(\s*$|parseInt\(\s*$/.test(o.before) || /intFlag\(['"]/.test(o.context));
  const isGenuineConfig = GENUINE_CONFIG_SUFFIX.test(name) || GENUINE_CONFIG_INFIX.test(name);

  if (anyNotEqualsZero || anyEqualsZeroBailout) {
    return { stage: 'stable', defaultOn: true, expires: null, note: '', tunable: false, reason: anyNotEqualsZero ? '!== \'0\' comparison found' : "=== '0' early-bailout (same polarity as !== '0')" };
  }
  if (anyEqualsOne) {
    return { stage: 'experimental', defaultOn: false, expires: EXPERIMENTAL_EXPIRES, note: '', tunable: false, reason: '=== \'1\' comparison found' };
  }
  if (isGenuineConfig) {
    return { stage: 'ops', defaultOn: true, expires: null, note: 'genuine config', tunable: false, reason: 'genuine-config name pattern' };
  }
  if (isTunableSuffix || anyNumericRead) {
    const numMatch = occs.map((o) => o.context.match(/\|\|\s*(-?\d+(?:\.\d+)?)|,\s*(-?\d+(?:\.\d+)?)\s*\)/)).find(Boolean);
    const def = numMatch ? Number(numMatch[1] ?? numMatch[2]) : 0;
    return { stage: 'ops', defaultOn: true, expires: null, note: 'numeric tunable', tunable: true, default: Number.isFinite(def) ? def : 0, reason: 'numeric-tunable suffix/read shape' };
  }
  const anyBareTruthy = occs.some((o) => !/[!=]==?/.test(o.after.slice(0, 40)) && /^(if\s*\(|const\s+\w+\s*=\s*(!?!?)process\.env)/.test(o.snippet));
  if (anyBareTruthy) {
    return { stage: 'experimental', defaultOn: false, expires: EXPERIMENTAL_EXPIRES, note: '', tunable: false, reason: 'bare truthy opt-in read' };
  }
  return { stage: 'ops', defaultOn: true, expires: null, note: 'unclassified raw read; needs manual triage', tunable: false, reason: 'no polarity/tunable/config pattern matched' };
}

function toFeatureId(project, name) {
  // Deliberately does NOT strip the CTM_/MEMDA_/MEMDA_ prefix: a project can
  // read BOTH families (e.g. packages/ctm reads some MEMDA_* names
  // too), so stripping caused id collisions (CTM_FEEDBACK_URL and
  // MEMDA_FEEDBACK_URL both stripping to 'feedback_url'). Keeping the full
  // env name (lowercased) guarantees uniqueness for free, since `name` is
  // already the Map key deduping occurrences within one project's scan.
  return `${project}_${name.toLowerCase()}`;
}

// The export's rename maps every brand spelling to
// `memda`, so the two spellings of one setting (`memda_memda_x` /
// `memda_memda_x`) collapse onto a single id in the export and the second
// declaration would throw `conflicting re-register` at load. Folding one
// spelling into the other is that rename's effect on an already-lowercased id
// (the id has no other brand substring), spelled locally because the export
// tooling itself is not shipped here.
function exportCollisionKey(id) {
  return id.replace(/memda/g, 'memda');
}

// classify()'s "I found nothing" verdict — see its final return. A declaration
// carrying this reason has no evidence of its own for what the setting means.
const NO_EVIDENCE_REASON = 'no polarity/tunable/config pattern matched';

// The canonical spelling is the `MEMDA_`/`memda_memda_`/`ctm_memda_` one; the
// other member of a collision group is declared as its alias so the exported
// manifest registers exactly one entry per distinct renamed id. Throws on a
// group with no unambiguous canonical, so a future dual spelling is caught
// here rather than at load.
//
// One setting collapses onto one id in the export, so a group can only carry ONE
// declared default. When the canonical's own read produced no evidence but the
// alias spelling did, the alias owns the default (the process-role pair once had a
// bare `||` link under the run-together spelling while every real reader used the
// underscored one). tools now spells every name once (tests/env-name-collisions.test.js),
// so no group forms today; this stays as the guard for a future dual spelling.
function markAliases(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = exportCollisionKey(entry.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const [key, group] of groups) {
    if (group.length === 1) continue;
    const canonicals = group.filter((entry) => /^MEMDA_/.test(entry.env));
    if (canonicals.length !== 1) {
      throw new Error(`alias groups: ${key} has ${group.length} declarations but ${canonicals.length} MEMDA_-spelled canonicals (${group.map((e) => e.env).join(', ')})`);
    }
    const canonical = canonicals[0];
    for (const entry of group) {
      if (entry === canonical) continue;
      entry.aliasOf = canonical.id;
      const sameShape = Boolean(entry.tunable) === Boolean(canonical.tunable);
      if (sameShape && canonical.reason === NO_EVIDENCE_REASON && entry.reason !== NO_EVIDENCE_REASON) {
        if (entry.tunable) canonical.default = entry.default;
        else canonical.defaultOn = entry.defaultOn;
        canonical.reason = `default taken from the alias spelling ${entry.env} (${entry.reason})`;
      }
    }
  }
  return entries;
}

// Polarity flips, helper-read flags, reviewed triage notes and retired
// declarations all live in tools/lib-feature-manifest-overrides.js (data only). See its
// header: the raw scan cannot see a flag whose read moved onto `boolFlag`/`intFlag`/
// `strFlag` or onto a destructured `env.X`, and a retired flag has no read at all, so a
// plain regeneration would silently drop a live flag or un-retire a dead one. The tables
// are applied below, in the order buildManifest() documents.

function buildManifest(projectKey, occurrencesByName, existingByEnv = new Map()) {
  const entries = [];
  const skipped = [];
  const byEnv = new Map();
  const defaultOwner = OWNER_BY_PROJECT[projectKey] || 'unassigned';
  const sinceFor = (env) => existingByEnv.get(env)?.since || SINCE;
  const ownerFor = (env) => existingByEnv.get(env)?.owner || defaultOwner;
  const names = [...occurrencesByName.keys()].sort();
  for (const name of names) {
    const occs = occurrencesByName.get(name);
    const cls = classify(name, occs);
    const id = toFeatureId(projectKey, name);
    const entry = {
      id,
      env: name,
      stage: cls.stage,
      defaultOn: cls.defaultOn,
      tunable: !!cls.tunable,
      default: cls.default,
      since: sinceFor(name),
      expires: cls.expires,
      owner: ownerFor(name),
      doc: cls.stage === 'experimental' ? DOC_REF : '',
      note: cls.note,
      sites: occs.length,
      firstSite: `${occs[0].file}:${occs[0].line}`,
      reason: cls.reason,
    };
    entries.push(entry);
    byEnv.set(name, entry);
  }

  // One place for a declaration the raw scan could not produce or whose reviewed
  // classification differs from the heuristic's: it forces `fields` onto the entry (creating
  // it when the name is absent), keeps the existing `since`/`owner`/site coordinates, and
  // records `reason` for the `// <reason>; N site(s); first: ...` comment the renderer emits.
  //
  // The tables are applied in this order (tools/lib-feature-manifest-overrides.js):
  //   F5_STABLE_OVERRIDES         -> stage stable,  defaultOn true   (polarity flips + boolFlag reads)
  //   ENV_FLAGS_TUNABLE_OVERRIDES -> stage ops,     tunable true      (intFlag/strFlag reads)
  //   CONFIG_OVERRIDES            -> stage ops,     defaultOn true    (strFlag/env.X config names)
  //   OPTOUT_OVERRIDES            -> stage ops,     defaultOn false   (reviewed opt-in switches)
  //   TRIAGED_OPTOUT              -> stage ops,     defaultOn false   (+ the reviewed triage note)
  //   PINNED_OVERRIDES            -> the exact reviewed fields, whatever the shape
  //   REMOVED_OVERRIDES           -> stage removed (retired; throws if a raw read reappears)
  // A later table wins, so PINNED_OVERRIDES is the escape hatch for a name that already sits
  // in an earlier one.
  const forceEntry = (env, fields, reason, firstSite) => {
    const existing = byEnv.get(env);
    const forced = {
      id: toFeatureId(projectKey, env),
      env,
      stage: 'ops',
      defaultOn: undefined,
      tunable: false,
      default: undefined,
      since: sinceFor(env),
      expires: null,
      owner: ownerFor(env),
      doc: '',
      note: '',
      sites: existing ? existing.sites : 0,
      firstSite: existing ? existing.firstSite : firstSite,
      ...fields,
    };
    forced.reason = reason || forced.note || firstSite;
    if (existing) Object.assign(existing, forced);
    else entries.push(forced);
  };

  for (const override of F5_STABLE_OVERRIDES[projectKey] || []) {
    forceEntry(override.env, { stage: 'stable', defaultOn: true, note: override.note || '' },
      override.note || 'forced stable: read through boolFlag(name, true); no raw process.env read',
      '(no raw process.env read; reads via boolFlag)');
  }

  for (const override of ENV_FLAGS_TUNABLE_OVERRIDES[projectKey] || []) {
    forceEntry(override.env, { stage: 'ops', tunable: true, default: override.default, note: override.note || 'numeric tunable' },
      override.note || 'numeric tunable',
      '(no raw process.env read; reads via intFlag)');
  }

  for (const override of CONFIG_OVERRIDES[projectKey] || []) {
    forceEntry(override.env, { stage: 'ops', defaultOn: true, note: override.note || 'genuine config' },
      override.note || 'genuine config',
      '(no raw process.env read; genuine config)');
  }

  for (const override of OPTOUT_OVERRIDES[projectKey] || []) {
    forceEntry(override.env, { stage: 'ops', defaultOn: false, note: override.note || '', doc: override.doc || '' },
      override.note || 'reviewed opt-in switch',
      '(no raw process.env read; opt-in switch)');
  }

  for (const env of TRIAGED_OPTOUT[projectKey] || []) {
    forceEntry(env, { stage: 'ops', defaultOn: false, note: TRIAGE_NOTE, doc: DOC_REF },
      'reviewed opt-in triage',
      '(no raw process.env read; opt-in switch)');
  }

  for (const override of PINNED_OVERRIDES[projectKey] || []) {
    const { env, ...fields } = override;
    forceEntry(env, fields, fields.note || 'reviewed field pin',
      '(no raw process.env read; pinned declaration)');
  }

  // A brand rename can collapse an alias PAIR onto ONE name: the OSS export renames both brand
  // prefixes to one, so an alias pair that differs only in its prefix degenerates into one
  // declaration and markAliases would read it as two canonicals for the same name. The first
  // declaration wins, which is a no-op in a tree where every name is distinct.
  const removedEnvs = new Set();
  for (const override of REMOVED_OVERRIDES[projectKey] || []) {
    const existing = byEnv.get(override.env);
    if (existing) {
      // A live read reappeared for a retired flag — that is a regression of
      // the retirement, not something to paper over in the ledger.
      throw new Error(`REMOVED_OVERRIDES.${projectKey}: ${override.env} is declared removed but still has a raw read at ${existing.firstSite}; delete the read or drop the override`);
    }
    if (removedEnvs.has(override.env)) continue;
    removedEnvs.add(override.env);
    entries.push({
      id: toFeatureId(projectKey, override.env),
      env: override.env,
      stage: 'removed',
      defaultOn: override.defaultOn,
      tunable: false,
      default: undefined,
      since: sinceFor(override.env),
      expires: null,
      owner: ownerFor(override.env),
      doc: override.doc || '',
      note: override.note,
      sites: 0,
      firstSite: '(no read remains; burned-in)',
      reason: 'removed via registry lifecycle',
    });
  }
  entries.sort((a, b) => a.env.localeCompare(b.env));
  markAliases(entries);

  return { entries, skipped };
}

function histogram(entries) {
  const h = { experimental: 0, stable: 0, ops: 0, removed: 0, tunable: 0 };
  for (const e of entries) {
    h[e.stage] = (h[e.stage] || 0) + 1;
    if (e.tunable) h.tunable += 1;
  }
  return h;
}

// The registry core this file's generated manifest must require ALWAYS ships next
// to this generator (`tools/lib-feature-registry-core.js` here, `tools/...` in the
// OSS export, where `tools/` -> `tools/` and `packages/ctm/` -> `packages/ctm/`).
// A literal `'../../bin/lib-feature-registry-core'` is true in one of those two
// trees and broken in the other, so the specifier is DERIVED from the manifest's
// own location at generation time: in the export the manifest sits at
// `packages/ctm/lib/feature-manifest.js` and the core at `tools/lib/...`, so the
// same code emits `../../../tools/lib-feature-registry-core`.
function manifestRequireSpecifier(manifestPath) {
  // Extension-less on purpose: the committed manifests require
  // `'../../bin/lib-feature-registry-core'`, and Node resolves that file the same
  // way. Stripping `.js` keeps a regeneration byte-identical.
  const corePath = path.join(__dirname, 'lib-feature-registry-core');
  let rel = path.relative(path.dirname(manifestPath), corePath).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

// A build's flag-default overlay is DATA read through the ONE
// reader, `packages/shared/overlays.js`, from `<config dir>/overlays/<layer>/<name>.json` — never from a file
// beside the manifest. A project that reads one declares it here, so a regeneration
// re-emits the loader, the presence flag and the default-flip loop the committed manifest carries,
// instead of dropping them as hand-edit drift on the next `--write`.
const OVERLAY_BY_PROJECT = {
  ctm: null,
  memda: { name: 'feature-defaults' },
};

// The shared-storage directory the overlay reader lives in. The layout resolver knows it from the
// tree's root manifest `workspaces` -- but the destination's regenerators run on a worktree the merge
// has NOT resolved yet (the export runs them before the operator resolves conflicts), and a root
// `package.json` still carrying conflict markers parses to nothing: resolveLayout (tools/lib-repo-layout.js)
// then takes its directory-name fallback, which names the projects it has a flat spelling for
// (`packages/ctm`, `packages/agent`) and no `shared-storage` at all. The overlay specifier is only
// built for the memda project, so a run without the resolver dies there with
// `path.join(REPO_ROOT, undefined)`'s bare TypeError.
//
// Both layouts keep the shared package BESIDE the CTM project (`packages/shared/` here, `packages/shared/` in
// an export) -- the one layout fact that needs no root manifest to read. It is a FALLBACK only: the
// layout resolver wins whenever it answers, the derived directory has to carry the overlay reader to
// be accepted, and a tree that resolves neither is refused with its own message rather than joined
// as undefined.
function sharedStorageDir() {
  const dirs = projectDirs(REPO_ROOT);
  if (dirs['shared-storage']) return dirs['shared-storage'];
  const ctmDir = dirs.ctm;
  const parent = ctmDir ? path.posix.dirname(ctmDir) : '';
  const beside = parent && parent !== '.' ? `${parent}/shared` : 'shared';
  if (fs.existsSync(path.join(REPO_ROOT, beside, 'overlays.js'))) return beside;
  return null;
}

// The overlay reader resolved from the manifest's own location (the export moves both), matching
// manifestRequireSpecifier's rule for the registry core: extension-less, relative, posix.
function overlayRequireSpecifier(manifestPath) {
  const sharedDir = sharedStorageDir();
  if (!sharedDir) {
    throw new Error(`cannot resolve the shared-storage directory (the project layout did not resolve it and no ${path.posix.join('packages', 'shared', 'overlays.js')} sits beside the CTM project); the tree's root package.json is likely unreadable — resolve the merge conflicts and regenerate`);
  }
  const overlayPath = path.join(REPO_ROOT, sharedDir, 'overlays');
  let rel = path.relative(path.dirname(manifestPath), overlayPath).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function renderManifestFile(projectLabel, entries, handChecked, manifestPath, projectKey) {
  const overlay = OVERLAY_BY_PROJECT[projectKey] || null;
  const lines = [];
  lines.push("'use strict';");
  lines.push('');
  lines.push(`// GENERATED by tools/generate-feature-manifest.js — rerunnable. Do not hand-edit`);
  lines.push(`// entries below without also updating the classification heuristics or adding`);
  lines.push(`// a hand-check override, or the next regeneration will silently discard your fix.`);
  lines.push(`// ${projectLabel} feature declarations.`);
  lines.push('//');
  lines.push('// DECLARATIVE ONLY: registering a name here does not change which code path');
  lines.push('// actually reads process.env at runtime in this WP — call-site migration is');
  lines.push('// later burn-down work. The 7 polarity flips are the sole exception and');
  lines.push('// live in hand-authored files, not here.');
  lines.push('//');
  lines.push('// Hand-checked classification corrections (of the trickiest ~20 auto-classified');
  lines.push('// entries) applied on top of the generator\'s heuristic output:');
  for (const line of handChecked) lines.push(`//   - ${line}`);
  lines.push('');
  lines.push(`const { registerFeature } = require('${manifestRequireSpecifier(manifestPath)}');`);
  if (overlay) {
    lines.push(`const { readOverlay } = require('${overlayRequireSpecifier(manifestPath)}');`);
  }
  lines.push('');
  if (overlay) {
    lines.push("// This build's flag-default overlay is DATA, read through the one");
    lines.push(`// overlay reader from \`<config dir>/overlays/<layer>/${overlay.name}.json\` (personal, then`);
    lines.push('// company) — never from a file beside this manifest. Each key replaces the named');
    lines.push("// flag's declared `defaultOn` (applied just below); an explicit env value still wins, because");
    lines.push('// the resolver reads the env var. With no overlay layer present — the exported build — the core');
    lines.push('// declarations stand, so telemetry is off there unless the env var turns it on.');
    lines.push('// OWNER_OVERLAY_PRESENT: true when a flag-default overlay with at least one key was read (the');
    lines.push('// owner build), false when the core declarations stand (the oss export).');
    lines.push(`const OWNER_DEFAULTS = readOverlay('${overlay.name}');`);
    lines.push('const OWNER_OVERLAY_PRESENT = Object.keys(OWNER_DEFAULTS).length > 0;');
    lines.push('');
  }
  lines.push('const FEATURES = [');
  for (const e of entries) {
    const parts = [];
    parts.push(`id: ${JSON.stringify(e.id)}`);
    parts.push(`env: ${JSON.stringify(e.env)}`);
    if (e.aliasOf) parts.push(`aliasOf: ${JSON.stringify(e.aliasOf)}`);
    parts.push(`owner: ${JSON.stringify(e.owner)}`);
    parts.push(`stage: ${JSON.stringify(e.stage)}`);
    if (e.tunable) {
      parts.push('tunable: true');
      parts.push(`default: ${JSON.stringify(e.default)}`);
    } else {
      parts.push(`defaultOn: ${JSON.stringify(e.defaultOn)}`);
    }
    parts.push(`since: ${JSON.stringify(e.since)}`);
    parts.push(`expires: ${JSON.stringify(e.expires)}`);
    if (e.doc) parts.push(`doc: ${JSON.stringify(e.doc)}`);
    if (e.note) parts.push(`note: ${JSON.stringify(e.note)}`);
    lines.push(`  // ${e.reason}; ${e.sites} site(s); first: ${e.firstSite}`);
    lines.push(`  { ${parts.join(', ')} },`);
  }
  lines.push('];');
  lines.push('');
  if (overlay) {
    lines.push('// Overlay this build\'s flag defaults on the core declarations.');
    lines.push('// Only a key naming a declared boolean flag may be overridden (`_comment` is');
    lines.push('// documentation); anything else is a typo and throws rather than silently doing');
    lines.push('// nothing. An explicit env value still wins — the resolver reads the env var.');
    lines.push('for (const [id, value] of Object.entries(OWNER_DEFAULTS)) {');
    lines.push("  if (id === '_comment') continue;");
    lines.push('  const spec = FEATURES.find((entry) => entry.id === id);');
    lines.push("  if (!spec || typeof spec.defaultOn !== 'boolean') {");
    lines.push('    throw new Error(`feature-defaults overlay: \'${id}\' does not name a declared boolean feature flag`);');
    lines.push('  }');
    lines.push('  spec.defaultOn = value;');
    lines.push('}');
    lines.push('');
  }
  lines.push('for (const spec of FEATURES) registerFeature(spec);');
  lines.push('');
  lines.push(overlay ? 'module.exports = { FEATURES, OWNER_OVERLAY_PRESENT };' : 'module.exports = { FEATURES };');
  lines.push('');
  return lines.join('\n');
}

function loadLintConfig(configPath) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, raw.projectRoot || '..');
  return { ...raw, projectRoot };
}

// Each project's own directory comes from the layout resolver (tools/lib-repo-layout.js) -- the
// export moves packages/ctm/ to packages/ctm/ and packages/agent/ to packages/agent/, so a literal
// directory name in a path join is true in one tree and broken in the other.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const MEMDA_DIR = projectDirs(REPO_ROOT)['memda'];

const PROJECTS = {
  ctm: {
    key: 'ctm',
    label: 'packages/ctm',
    dir: CTM_DIR,
    lintConfig: path.join(REPO_ROOT, CTM_DIR, 'lint', 'flag-read.config.json'),
    manifestOut: path.join(REPO_ROOT, CTM_DIR, 'lib', 'feature-manifest.js'),
    // flag-read.config.json deliberately scopes the normal server/lib/bin roots.
    // approval-agent.js is a top-level production module checked by
    // approval-delivery-truth-lint, so include it here as an explicit, deduped
    // generator root rather than hand-editing its manifest entries.
    additionalRoots: ['approval-agent.js'],
  },
  memda: {
    key: 'memda',
    label: 'memda',
    dir: MEMDA_DIR,
    lintConfig: path.join(REPO_ROOT, MEMDA_DIR, 'lint', 'flag-read.config.json'),
    manifestOut: path.join(REPO_ROOT, MEMDA_DIR, 'lib', 'feature-manifest.js'),
  },
};

// The trickiest 20 hand-checked corrections per project are recorded here so
// the report and the emitted manifest header both cite them. Populate after
// a --write run's report is reviewed; kept centrally instead of scattered
// inline overrides so re-running the generator doesn't need to re-derive
// them from scratch.
const HAND_CHECKS = {
  ctm: [
    "CTM_AGENT_SESSION_COST, CTM_ARTIFACT_CAPABILITY_V2_ACCEPT, CTM_CLAUDE_RESUME_LOADING, CTM_CODEX_RESUME_LOADING: source uses `=== '0'` as an early-return bail-out (server.js:63921,63947,44661-62; lib/memda-action-plan-policy.js:67), which is the SAME default-ON polarity as `!== '0'`, just spelled the other way — added the `anyEqualsZeroBailout` heuristic so these land 'stable' instead of 'ops:unclassified'.",
    "CTM_BACKUP_TARGET (db.js:401), CTM_CODEX_CLI_BIN (lib/codex-session-prune.js:25), CTM_CLIENT_WRITE_PATH_LINT_ROOT (bin/client-write-path-lint.js:7): genuinely deliberate config values (a backup destination, a CLI binary path override, a lint-root override) with no boolean polarity — added _TARGET/_BIN/_ROOT to the genuine-config suffix allowlist so these classify 'ops: genuine config' instead of 'unclassified'.",
    "CTM_CHIP_HEADLINE (server.js:63996; lib/session-token-usage.js:629): compared against the STRING 'total' (a headline-mode selector), not a boolean flag at all — left as 'ops: unclassified raw read; needs manual triage' rather than force-fit into stable/experimental; a future pass should model it as a string enum, not a boolean feature.",
    "CTM_AUTH_TEST_TOKENS (lib/auth-context.js): looked test-only from the unique-name sample (also appears in tests/auth-context.test.js and tests-e2e/ws-auth-ticket.test.js), but has a genuine production read in lib/auth-context.js — correctly NOT skipped; verified by grepping all three sites individually rather than trusting the first hit.",
    "CTM_CANARY_REQUIRED_PROVIDERS (bin/typing-latency-canary.js:47): a comma-separated provider list read via String(... || 'codex,claude') — no boolean polarity, no numeric suffix; left 'ops: unclassified' rather than misclassifying it as a numeric tunable just because it has a default via `||`.",
    "CTM_DB_DOMAIN_SPLIT: appears in BOTH the CTM and Memda scans (packages/shared/storage code, which memda requires directly from packages/shared/ with no packages/agent/shared/ duplicate, reads it too) — registered independently per project as ctm_db_domain_split / memda_db_domain_split since each project's registry is a separate namespace; not deduped across projects (would require a third shared registry, out of scope here).",
  ],
  memda: [
    "MEMDA_AUTH_METHOD, MEMDA_CLAUDE_CLI, MEMDA_BUNDLED_SKILL_NAME, MEMDA_GWS_PROFILES: string/identifier config reads (auth method name, CLI binary override, skill name, profile list) — no boolean polarity; left 'ops: unclassified raw read; needs manual triage' rather than force-classifying.",
    "MEMDA_CODING_ABSOLUTE_MAX_TURNS, MEMDA_COMPACT_TAIL_TOKENS, MEMDA_EVAL_BUDGET_DAILY, MEMDA_HARVEST_MAX_FILES_PER_SOURCE, MEMDA_HARVEST_MAX_JSONL_LINE_CHARS, MEMDA_HARVEST_MAX_TEXT_CHARS: genuinely numeric tunables (turn caps, token/char/file ceilings) whose suffix (_TURNS, _TOKENS, _PER_SOURCE, _CHARS) isn't in the generator's tunable-suffix list — confirmed by reading the call sites (all `Number(...)`/`parseInt(...)` with a numeric default) but NOT auto-reclassified in code (would require an open-ended suffix list); flagged here as a known generator gap for a follow-up regeneration pass rather than hand-patched, so the manifest stays fully rerunnable from the script.",
    "MEMDA_DISABLE_PDF_PREVIEW: inverted-polarity name (prefix DISABLE_) but the source reads it as a plain `=== '1'` opt-in rather than `!== '0'` kill-switch — classified 'experimental' (=== '1' pattern wins), NOT reclassified as an ops inverted kill-switch, because doing so would require reading the negated semantics into the registry's `sense` field, which is deliberately out of scope for a mechanical, declarative-only pass; a human should retitle this flag when it graduates past experimental.",
    "MEMDA_INSTANCE_ID / CTM_INSTANCE_ID (packages/shared/storage code): the operational rule 'never pin CTM_INSTANCE_ID' — registered stage 'ops' (genuine config, identity pinning) rather than a feature toggle, consistent with that guidance; the manifest does not change runtime behavior so this is documentation-only for now.",
  ],
};

function run(project, { write }) {
  const lintConfig = loadLintConfig(project.lintConfig);
  // The project's directory as the repository spells it: what a split entry under it is named in
  // the manifest index (tools/logical-source.js).
  const projectPrefix = path.relative(REPO_ROOT, lintConfig.projectRoot).split(path.sep).join('/');
  const files = collectFiles(
    lintConfig.projectRoot,
    [...lintConfig.roots, ...(project.additionalRoots || [])],
    lintConfig.exclude,
  );
  const occurrences = scanOccurrences(files, projectPrefix);
  const existingByEnv = loadExisting(project.manifestOut);
  const { entries } = buildManifest(project.key, occurrences, existingByEnv);
  const hist = histogram(entries);

  process.stdout.write(`\n=== ${project.label} ===\n`);
  process.stdout.write(`files scanned: ${files.size}\n`);
  process.stdout.write(`unique flag names: ${entries.length}\n`);
  process.stdout.write(`stage histogram: ${JSON.stringify(hist)}\n`);
  if (process.env.FEATURE_MANIFEST_DEBUG === '1') {
    const reasonCounts = {};
    for (const e of entries) reasonCounts[e.reason] = (reasonCounts[e.reason] || 0) + 1;
    process.stdout.write(`reason breakdown: ${JSON.stringify(reasonCounts, null, 2)}\n`);
    const unclassifiedSample = entries.filter((e) => e.reason.startsWith('no polarity')).slice(0, 15).map((e) => e.env);
    process.stdout.write(`unclassified sample: ${JSON.stringify(unclassifiedSample)}\n`);
  }

  const content = renderManifestFile(project.label, entries, HAND_CHECKS[project.key], project.manifestOut, project.key);
  if (write) {
    const written = writeManifestText(project.manifestOut, content);
    process.stdout.write(`wrote ${path.relative(REPO_ROOT, project.manifestOut)} (${written})\n`);
  }
  return { entries, hist, content };
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const projectArg = (() => {
    const idx = args.indexOf('--project');
    return idx >= 0 ? args[idx + 1] : 'both';
  })();
  const targets = projectArg === 'both' ? [PROJECTS.ctm, PROJECTS.memda] : [PROJECTS[projectArg]];
  if (targets.some((t) => !t)) throw new Error(`unknown --project value: ${projectArg}`);
  for (const project of targets) run(project, { write });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[generate-feature-manifest] ${error.message}\n${error.stack}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  classify, toFeatureId, GENUINE_CONFIG_SUFFIX, TUNABLE_SUFFIX, run, buildManifest, renderManifestFile, manifestRequireSpecifier, markAliases, exportCollisionKey, PROJECTS,
  collectFiles, scanOccurrences, loadExisting, readManifestText, writeManifestText, sectionSplitter, virtualSourceReader, repoRelative,
  OVERLAY_BY_PROJECT, overlayRequireSpecifier,
  F5_STABLE_OVERRIDES, ENV_FLAGS_TUNABLE_OVERRIDES, CONFIG_OVERRIDES, OPTOUT_OVERRIDES, TRIAGED_OPTOUT, REMOVED_OVERRIDES, PINNED_OVERRIDES,
};
