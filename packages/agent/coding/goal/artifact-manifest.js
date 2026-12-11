'use strict';

const path = require('node:path');
const fs = require('node:fs');
const parse5 = require('parse5');

const ArtifactClass = Object.freeze({
  SOURCE_CODE: 'source_code',
  TEST: 'test',
  EXECUTABLE_CONFIG: 'executable_config',
  MIGRATION: 'migration',
  PLAN: 'plan',
  DESIGN: 'design',
  MARKDOWN_DOCUMENTATION: 'markdown_documentation',
  REMOTE_DOCUMENT: 'remote_document',
  EXTERNAL_READ: 'external_read',
  SCRATCH: 'scratch',
  CACHE: 'cache',
  UNKNOWN: 'unknown',
});

const ARTIFACT_CLASSES = new Set(Object.values(ArtifactClass));
const NON_CODE_CLASSES = new Set([
  ArtifactClass.PLAN,
  ArtifactClass.DESIGN,
  ArtifactClass.MARKDOWN_DOCUMENTATION,
  ArtifactClass.REMOTE_DOCUMENT,
  ArtifactClass.EXTERNAL_READ,
]);
const CODE_CLASSES = new Set([
  ArtifactClass.SOURCE_CODE,
  ArtifactClass.TEST,
  ArtifactClass.EXECUTABLE_CONFIG,
  ArtifactClass.MIGRATION,
  ArtifactClass.UNKNOWN,
]);
const EXCLUDED_CLASSES = new Set([ArtifactClass.SCRATCH, ArtifactClass.CACHE]);
const CHECK_STATUSES = new Set(['passed', 'failed', 'not_run']);
// Trust is attached by host code after it has actually inspected the artifact.
// It deliberately cannot be reconstructed from provider/model JSON fields.
const HOST_ATTESTED_CHECKS = new WeakSet();
const CLASS_ALIASES = Object.freeze({
  documentation: ArtifactClass.MARKDOWN_DOCUMENTATION,
  docs: ArtifactClass.MARKDOWN_DOCUMENTATION,
  markdown: ArtifactClass.MARKDOWN_DOCUMENTATION,
  markdown_document: ArtifactClass.MARKDOWN_DOCUMENTATION,
  config: ArtifactClass.EXECUTABLE_CONFIG,
});
const CLASS_ORDER = new Map([
  ArtifactClass.CACHE,
  ArtifactClass.SCRATCH,
  ArtifactClass.PLAN,
  ArtifactClass.DESIGN,
  ArtifactClass.MARKDOWN_DOCUMENTATION,
  ArtifactClass.REMOTE_DOCUMENT,
  ArtifactClass.EXTERNAL_READ,
  ArtifactClass.SOURCE_CODE,
  ArtifactClass.TEST,
  ArtifactClass.EXECUTABLE_CONFIG,
  ArtifactClass.MIGRATION,
  ArtifactClass.UNKNOWN,
].map((value, index) => [value, index]));

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function normalizePath(cwd, value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new TypeError('artifact.path must be a non-empty safe path');
  }
  const root = path.resolve(cwd || process.cwd());
  const absolute = path.resolve(root, value);
  const nativeRelative = path.relative(root, absolute);
  const relative = process.platform === 'win32' ? nativeRelative.replace(/\\/g, '/') : nativeRelative;
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new TypeError(`artifact path escapes workspace: ${value}`);
  }
  return relative;
}

function normalizeRef(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new TypeError('artifact.ref must be a non-empty safe reference');
  }
  return value.trim();
}

function normalizeClass(value) {
  const normalized = String(value || '').trim().toLowerCase();
  const artifactClass = CLASS_ALIASES[normalized] || normalized;
  if (!ARTIFACT_CLASSES.has(artifactClass)) throw new TypeError(`unknown artifact class: ${String(value)}`);
  return artifactClass;
}

function looksLikeCache(filePath) {
  return /(^|\/)(?:\.ruff_cache|\.pytest_cache|__pycache__|\.mypy_cache|\.cache|node_modules\/\.cache)(?:\/|$)/i.test(filePath)
    || /(?:^|\/)\.eslintcache$/i.test(filePath);
}

function looksLikeScratch(filePath) {
  return /(^|\/)(?:\.tmp(?:-[^/]+)?|tmp(?:-[^/]+)?|temp(?:-[^/]+)?|\.memda-tmp|browser[-_]?profiles?|chrome[-_]?profiles?|user-data-dir)(?:\/|$)/i.test(filePath)
    || /(?:^|\/)playwright\/(?:tmp|\.cache)(?:\/|$)/i.test(filePath);
}

function inferClass({ artifactPath = null, ref = null, intentional = false } = {}) {
  if (ref != null) {
    return /^(?:gdoc|google-doc|notion|coda|confluence):/i.test(ref)
      ? ArtifactClass.REMOTE_DOCUMENT
      : ArtifactClass.EXTERNAL_READ;
  }
  const rawPath = String(artifactPath || '');
  const filePath = process.platform === 'win32' ? rawPath.replace(/\\/g, '/') : rawPath;
  const lower = filePath.toLowerCase();
  const leaf = lower.slice(lower.lastIndexOf('/') + 1);
  if (!intentional && looksLikeCache(lower)) return ArtifactClass.CACHE;
  if (!intentional && looksLikeScratch(lower)) return ArtifactClass.SCRATCH;
  if (/\.(?:md(?:own)?|html?)$/i.test(leaf) && /(?:^|[-_.])plan(?:[-_.]|$)/i.test(leaf)) return ArtifactClass.PLAN;
  if (/\.(?:md(?:own)?|html?)$/i.test(leaf) && /(?:^|[-_.])design(?:[-_.]|$)/i.test(leaf)) return ArtifactClass.DESIGN;
  if (/(^|\/)(?:test|tests|spec|specs)(\/|$)/i.test(lower)
    || /(?:^|[._-])(?:test|spec)\.[^.]+$/i.test(leaf)) return ArtifactClass.TEST;
  if (/(^|\/)migrations?(\/|$)/i.test(lower)) return ArtifactClass.MIGRATION;
  if (/^(?:package(?:-lock)?\.json|pyproject\.toml|cargo\.toml|go\.mod|dockerfile|compose\.ya?ml|tsconfig(?:\.[^.]+)?\.json)$/i.test(leaf)
    || /(^|\/)(?:\.github\/workflows|config)(\/|$)/i.test(lower)) return ArtifactClass.EXECUTABLE_CONFIG;
  if (/\.(?:js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp|cs|php|sh|bash|zsh|fish|sql)$/i.test(leaf)) {
    return ArtifactClass.SOURCE_CODE;
  }
  if (/\.md(?:own)?$/i.test(leaf)) return ArtifactClass.MARKDOWN_DOCUMENTATION;
  return ArtifactClass.UNKNOWN;
}

function normalizeChecks(rawChecks) {
  if (rawChecks == null) return [];
  if (!Array.isArray(rawChecks)) throw new TypeError('artifact.checks must be an array');
  return rawChecks.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`artifact.checks[${index}] must be an object`);
    const name = String(raw.name || '').trim();
    if (!name) throw new TypeError(`artifact.checks[${index}].name must be a non-empty string`);
    const status = String(raw.status || '').trim();
    if (!CHECK_STATUSES.has(status)) throw new TypeError(`artifact.checks[${index}] has unknown status`);
    const normalized = { ...raw, name, status };
    if (HOST_ATTESTED_CHECKS.has(raw)) HOST_ATTESTED_CHECKS.add(normalized);
    return normalized;
  });
}

function attestHostArtifactCheck(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) {
    throw new TypeError('host artifact check must be an object');
  }
  HOST_ATTESTED_CHECKS.add(check);
  return check;
}

function isHostArtifactCheckAttested(check) {
  return Boolean(check && typeof check === 'object' && HOST_ATTESTED_CHECKS.has(check));
}

function normalizeArtifact(raw, { cwd, authority = 'authoritative' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('artifact must be an object');
  const hasPath = raw.path != null;
  const hasRef = raw.ref != null;
  if (hasPath === hasRef) throw new TypeError('artifact must contain exactly one of path or ref');
  const artifactPath = hasPath ? normalizePath(cwd, raw.path) : null;
  const ref = hasRef ? normalizeRef(raw.ref) : null;
  const explicitIntentional = raw.intentional === true || raw.intent === 'deliverable';
  const artifactClass = raw.class == null && raw.artifactClass == null
    ? inferClass({ artifactPath, ref, intentional: explicitIntentional })
    : normalizeClass(raw.class ?? raw.artifactClass);
  const normalizedAuthority = authority === 'safety_backstop' ? authority : 'authoritative';
  let intentional;
  if (typeof raw.intentional === 'boolean') intentional = raw.intentional;
  else if (raw.intent === 'deliverable') intentional = true;
  else if (raw.intent === 'scratch') intentional = false;
  else if (EXCLUDED_CLASSES.has(artifactClass)) intentional = false;
  else if (normalizedAuthority === 'authoritative') intentional = true;
  else if (artifactClass === ArtifactClass.PLAN || artifactClass === ArtifactClass.DESIGN) intentional = true;
  else intentional = null;
  if (intentional === true && EXCLUDED_CLASSES.has(artifactClass)) {
    throw new TypeError(`${artifactClass} artifact contradicts intentional deliverable intent`);
  }
  return {
    ...(artifactPath == null ? { ref } : { path: artifactPath }),
    class: artifactClass,
    intentional,
    authority: normalizedAuthority,
    source: String(raw.source || (normalizedAuthority === 'safety_backstop' ? 'git' : 'tool_produced')),
    ...(['create', 'modify', 'delete'].includes(raw.operation) ? { operation: raw.operation } : {}),
    checks: normalizeChecks(raw.checks),
  };
}

function artifactKey(artifact) {
  return artifact.path == null ? `ref:${artifact.ref}` : `path:${artifact.path}`;
}

function artifactComparator(left, right) {
  const classDelta = CLASS_ORDER.get(left.class) - CLASS_ORDER.get(right.class);
  if (classDelta !== 0) return classDelta;
  return artifactKey(left).localeCompare(artifactKey(right));
}

function createArtifactManifest({ cwd = process.cwd(), artifacts = [], changedFiles = [], workspaceRevision = null } = {}) {
  if (!Array.isArray(artifacts) || !Array.isArray(changedFiles)) throw new TypeError('artifacts and changedFiles must be arrays');
  const byKey = new Map();
  for (const raw of artifacts) {
    const artifact = normalizeArtifact(raw, { cwd, authority: raw?.authority });
    byKey.set(artifactKey(artifact), artifact);
  }
  for (const changedFile of changedFiles) {
    const operation = fs.existsSync(path.resolve(cwd, changedFile)) ? 'modify' : 'delete';
    const artifact = normalizeArtifact({ path: changedFile, source: 'git', operation }, { cwd, authority: 'safety_backstop' });
    if (!byKey.has(artifactKey(artifact))) byKey.set(artifactKey(artifact), artifact);
  }
  const normalized = [...byKey.values()].sort(artifactComparator);
  return deepFreeze({
    artifacts: normalized,
    intentionalArtifacts: normalized.filter((artifact) => artifact.intentional === true && !EXCLUDED_CLASSES.has(artifact.class)),
    excludedArtifacts: normalized.filter((artifact) => EXCLUDED_CLASSES.has(artifact.class)),
    undeclaredChanges: normalized.filter((artifact) => artifact.authority === 'safety_backstop'),
    workspaceRevision,
    version: 1,
  });
}

function isParseableHtml(content) {
  if (typeof content !== 'string' || !content.trim()) return false;
  const errors = [];
  let document;
  try { document = parse5.parse(content, { onParseError: (error) => errors.push(error) }); } catch { return false; }
  if (errors.length > 0) return false;
  const stack = [...(document.childNodes || [])];
  while (stack.length) {
    const node = stack.pop();
    if (node?.tagName) return true;
    if (Array.isArray(node?.childNodes)) stack.push(...node.childNodes);
  }
  return false;
}

function checkTextArtifact({ content, assertions = [], format = 'markdown', readFailure = null, exists = content != null } = {}) {
  const readable = typeof content === 'string' && content.trim().length > 0;
  const fenceCount = readable ? (content.match(/```/g) || []).length : 0;
  const placeholders = readable && /\b(?:TODO|TBD|FIXME)\b|<placeholder(?:\s[^>]*)?>/i.test(content);
  const html = format === 'html';
  const assertionFacts = Array.isArray(assertions) ? assertions.map((assertion) => ({
    name: typeof assertion?.name === 'string' ? assertion.name.trim() : '',
    requirementIds: Array.isArray(assertion?.requirementIds)
      ? assertion.requirementIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [],
    passed: assertion?.passed === true,
  })) : [];
  const taskAssertionsPassed = assertionFacts.length > 0
    && assertionFacts.every((assertion) => assertion.name.length > 0
      && assertion.requirementIds.length > 0 && assertion.passed);
  return deepFreeze([
    { name: 'file_exists', status: exists ? 'passed' : 'failed', ...(!exists && readFailure ? { reason: readFailure } : {}) },
    {
      name: html ? 'html_parse' : 'markdown_render',
      status: !readFailure && readable && (html ? isParseableHtml(content) : fenceCount % 2 === 0) ? 'passed' : 'failed',
      ...(readFailure ? { reason: readFailure } : {}),
    },
    { name: 'no_placeholders', status: !readFailure && readable && !placeholders ? 'passed' : 'failed', ...(readFailure ? { reason: readFailure } : {}) },
    { name: 'task_specific_assertions', status: taskAssertionsPassed ? 'passed' : 'failed', assertions: assertionFacts },
  ]);
}

function buildArtifactManifestFromClassification({
  cwd = process.cwd(),
  classification = {},
  changedFiles = [],
  artifactChecks = {},
  artifactObservations = [],
  remoteArtifacts = [],
} = {}) {
  const deliverableFiles = Array.isArray(classification?.deliverableFiles) ? classification.deliverableFiles : [];
  const scratchFiles = Array.isArray(classification?.scratchFiles) ? classification.scratchFiles : [];
  const observations = Array.isArray(artifactObservations) ? artifactObservations : [];
  const observationByPath = new Map(observations
    .filter((artifact) => artifact && typeof artifact.path === 'string')
    .map((artifact) => [normalizePath(cwd, artifact.path), artifact]));
  const observedRefs = observations.filter((artifact) => artifact && typeof artifact.ref === 'string');
  return createArtifactManifest({
    cwd,
    artifacts: [
      ...deliverableFiles.map((artifactPath) => ({
        ...(observationByPath.get(normalizePath(cwd, artifactPath)) || {}),
        path: artifactPath,
        intentional: true,
        source: observationByPath.get(normalizePath(cwd, artifactPath))?.source || 'artifact_provenance',
        checks: Array.isArray(artifactChecks[artifactPath])
          ? artifactChecks[artifactPath]
          : (observationByPath.get(normalizePath(cwd, artifactPath))?.checks || []),
      })),
      ...scratchFiles.map((artifactPath) => ({
        ...(observationByPath.get(normalizePath(cwd, artifactPath)) || {}),
        path: artifactPath,
        // classifyRunArtifacts() already decided this is scratch — including
        // via registeredScratchRoots, a caller-supplied root list (e.g.
        // memda's own data dir when it lands inside cwd) that the static
        // looksLikeScratch()/inferClass() regex in this file has no way to
        // know about. Stamp the class explicitly rather than letting
        // normalizeArtifact() re-derive it from the path alone: without
        // this, a scratch path outside the static regex falls through to a
        // non-excluded class and validateArtifactManifestFiles() blows up
        // on it (e.g. a nested bare-git snapshot dir resolving to a
        // directory, not a regular file).
        class: ArtifactClass.SCRATCH,
        intentional: false,
        source: observationByPath.get(normalizePath(cwd, artifactPath))?.source || 'artifact_provenance',
      })),
      ...observedRefs,
      ...(Array.isArray(remoteArtifacts) ? remoteArtifacts : []),
    ],
    changedFiles,
  });
}

function validateArtifactManifestFiles(manifest, { cwd = process.cwd(), logger = console } = {}) {
  const root = fs.realpathSync(path.resolve(cwd));
  // Directories that reached the manifest are dropped here, not thrown on.
  // `git status` reports an untracked directory as ONE entry (e.g. `.baseline`,
  // a snapshot dir), so it arrives looking like a changed path. That is a
  // classification miss in the harness's own bookkeeping, and throwing turned
  // it into `internal_error` — failing a turn whose code work was already
  // finished, for a reason the model could neither cause nor fix. Directories
  // are never code artifacts, so drop and report. The workspace-escape check
  // above still runs first and still throws, so nothing is weakened.
  const dropped = [];
  for (const artifact of manifest.artifacts || []) {
    if (!artifact.path || artifact.class === ArtifactClass.SCRATCH || artifact.class === ArtifactClass.CACHE) continue;
    const lexical = path.resolve(root, artifact.path);
    let physical;
    try {
      physical = fs.realpathSync(lexical);
    } catch {
      if (!CODE_CLASSES.has(artifact.class) || artifact.operation !== 'delete') {
        throw new TypeError(`artifact could not resolve to a regular file: ${artifact.path}`);
      }
      // Deleted executable artifacts have no leaf to resolve. Bind their
      // nearest existing physical parent so an external/dangling symlink can
      // never disguise an escaped deletion target.
      let parent = path.dirname(lexical);
      while (parent !== root && !fs.existsSync(parent)) parent = path.dirname(parent);
      let physicalParent;
      try { physicalParent = fs.realpathSync(parent); } catch {
        throw new TypeError(`artifact deletion parent could not resolve safely: ${artifact.path}`);
      }
      const parentRelative = path.relative(root, physicalParent);
      if (parentRelative.startsWith('..') || path.isAbsolute(parentRelative)) {
        throw new TypeError(`artifact escapes workspace: ${artifact.path}`);
      }
      continue;
    }
    const relative = path.relative(root, physical);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new TypeError(`artifact escapes workspace: ${artifact.path}`);
    const stat = fs.statSync(physical);
    if (stat.isDirectory()) {
      dropped.push(artifact);
      continue;
    }
    if (!stat.isFile()) throw new TypeError(`artifact must resolve to a regular file: ${artifact.path}`);
    if (NON_CODE_CLASSES.has(artifact.class) && artifact.path) {
      try { fs.accessSync(physical, fs.constants.R_OK); } catch {
        throw new TypeError(`artifact must resolve to a readable regular file: ${artifact.path}`);
      }
    }
  }
  if (!dropped.length) return manifest;
  // REPORT: a dropped directory means the classifier admitted something that
  // is not a file. Harmless to the run, but it must be visible — a silent
  // drop here is how a genuine classification gap stays invisible forever.
  logger?.warn?.(`[artifact-manifest] dropped ${dropped.length} directory artifact(s) from the manifest: ${dropped.map((a) => a.path).join(', ')}`);
  const droppedPaths = new Set(dropped.map((a) => a.path));
  return { ...manifest, artifacts: (manifest.artifacts || []).filter((a) => !droppedPaths.has(a.path)) };
}

function createApplicabilityTelemetry(applicability, { shadow = false } = {}) {
  return deepFreeze({
    shadow: shadow === true,
    policy: 'artifact_manifest_v1',
    required: applicability.required,
    requiredChecks: applicability.requiredChecks,
    artifactClasses: applicability.artifactClasses,
    excludedScratchCount: applicability.excludedScratchCount,
  });
}

function normalizeArtifactManifest(raw, { cwd = process.cwd() } = {}) {
  if (raw == null) return null;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.artifacts)) throw new TypeError('artifactManifest.artifacts must be an array');
  return createArtifactManifest({ cwd, artifacts: raw.artifacts, workspaceRevision: raw.workspaceRevision ?? null });
}

function titleFor(classes) {
  if (classes.includes(ArtifactClass.PLAN)) return 'Plan';
  if (classes.includes(ArtifactClass.DESIGN)) return 'Design';
  if (classes.includes(ArtifactClass.MARKDOWN_DOCUMENTATION)) return 'Documentation';
  if (classes.includes(ArtifactClass.REMOTE_DOCUMENT)) return 'Remote document';
  return 'Artifact';
}

function decideVerificationApplicability({ artifactManifest } = {}) {
  const manifest = artifactManifest?.intentionalArtifacts && artifactManifest?.undeclaredChanges
    ? artifactManifest
    : normalizeArtifactManifest(artifactManifest);
  if (!manifest) return null;
  const relevant = manifest.artifacts.filter((artifact) => !EXCLUDED_CLASSES.has(artifact.class));
  const classes = [...new Set(relevant.map((artifact) => artifact.class))].sort();
  const requiredClasses = [...new Set(relevant.filter((artifact) => CODE_CLASSES.has(artifact.class)).map((artifact) => artifact.class))].sort();
  const nonCode = relevant.filter((artifact) => NON_CODE_CLASSES.has(artifact.class));
  function trustedPassedCheck(artifact, check) {
    if (!HOST_ATTESTED_CHECKS.has(check)
      || check.status !== 'passed'
      || check.producer !== 'goal_controller_artifact_check_v1'
      || !Number.isSafeInteger(check.workspaceRevision)
      || check.workspaceRevision !== manifest.workspaceRevision
      || (artifact.path ? check.path !== artifact.path : check.ref !== artifact.ref)
      || typeof check.digest !== 'string' || !/^[0-9a-f]{64}$/.test(check.digest)
      || !Number.isSafeInteger(check.byteLength) || check.byteLength <= 0
      || typeof check.resultRef !== 'string' || check.resultRef.length === 0
      || typeof check.timestamp !== 'string' || !Number.isFinite(new Date(check.timestamp).getTime())) return false;
    if (check.name === 'file_exists') return check.exists === true;
    if (check.name === 'markdown_render' || check.name === 'html_parse') return check.parsed === true && check.rendered === true;
    if (check.name === 'no_placeholders') return check.placeholderCount === 0;
    if (check.name === 'task_specific_assertions') {
      return Array.isArray(check.requirementIds) && check.requirementIds.length > 0
        && Array.isArray(check.assertions) && check.assertions.length > 0
        && check.assertions.every((assertion) => assertion.passed === true
          && typeof assertion.name === 'string' && assertion.name.length > 0
          && Array.isArray(assertion.requirementIds) && assertion.requirementIds.length > 0);
    }
    if (check.name === 'revision_readback') {
      return artifact.class === ArtifactClass.REMOTE_DOCUMENT
        && typeof check.revision === 'string' && check.revision.length > 0
        && typeof check.source === 'string' && check.source.length > 0
        && typeof check.authorizationProvenance === 'string' && check.authorizationProvenance.length > 0;
    }
    if (check.name === 'external_readback') {
      return artifact.class === ArtifactClass.EXTERNAL_READ
        && check.sourceRef === artifact.ref
        && typeof check.authorizationProvenance === 'string'
        && check.authorizationProvenance.length > 0;
    }
    return false;
  }
  const missingArtifactChecks = new Set();
  for (const artifact of nonCode) {
    const passed = new Map(artifact.checks.filter((check) => trustedPassedCheck(artifact, check)).map((check) => [check.name, check]));
    if ([ArtifactClass.PLAN, ArtifactClass.DESIGN, ArtifactClass.MARKDOWN_DOCUMENTATION].includes(artifact.class)) {
      const parseCheck = artifact.path && /\.html?$/i.test(artifact.path) ? 'html_parse' : 'markdown_render';
      for (const name of ['file_exists', parseCheck, 'no_placeholders', 'task_specific_assertions']) {
        if (!passed.has(name)) missingArtifactChecks.add(name);
      }
    } else if (artifact.class === ArtifactClass.REMOTE_DOCUMENT) {
      const readback = passed.get('revision_readback');
      if (!readback || !(readback.revision || readback.digest)) missingArtifactChecks.add('revision_readback');
    } else if (!passed.has('external_readback')) {
      missingArtifactChecks.add('external_readback');
    }
    if (artifact.checks.some((check) => check.name === 'task_specific_assertions')
      && !passed.has('task_specific_assertions')) {
      missingArtifactChecks.add('task_specific_assertions');
    }
  }
  const artifactChecksPassed = missingArtifactChecks.size === 0;
  const required = requiredClasses.length > 0 || !artifactChecksPassed;
  const reason = required
    ? (requiredClasses.length > 0 ? 'code_verification_required' : 'artifact_checks_required')
    : 'not_required';
  const detail = required
    ? (requiredClasses.length > 0 ? 'Executable artifacts require a safe verifier.' : 'Artifact-specific checks have not passed.')
    : (nonCode.length > 0
      ? `${titleFor(classes)} checked. No code test was required.`
      : 'No intentional deliverable requires verification.');
  const requiredChecks = [
    ...(requiredClasses.length > 0 ? ['project_verifier'] : []),
    ...missingArtifactChecks,
  ];
  return deepFreeze({
    required,
    reason,
    artifactClasses: classes,
    requiredClasses,
    excludedScratchCount: manifest.excludedArtifacts.length,
    artifactChecksPassed,
    requiredChecks,
    detail,
  });
}

module.exports = {
  ArtifactClass,
  buildArtifactManifestFromClassification,
  checkTextArtifact,
  createApplicabilityTelemetry,
  createArtifactManifest,
  normalizeArtifactManifest,
  decideVerificationApplicability,
  validateArtifactManifestFiles,
  // This is a host-runtime boundary, not a serializable manifest field. Raw
  // provider/model data cannot acquire the WeakSet attestation by imitation.
  attestHostArtifactCheck,
  isHostArtifactCheckAttested,
};
