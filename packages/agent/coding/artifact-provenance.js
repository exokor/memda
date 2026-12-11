'use strict';

const path = require('node:path');

const ARTIFACT_CLASSIFICATION_VERSION = 1;
const EXPLICIT_INTENTS = new Set(['deliverable', 'scratch', 'unknown']);
const OBSERVATION_SOURCES = new Set([
  'edit_tool',
  'write_tool',
  'shell',
  'tool_managed',
  'filesystem_scan',
]);
const OBSERVATION_OPERATIONS = new Set(['create', 'modify', 'delete']);

function isUrl(value) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('//');
}

function hasPathExtension(value) {
  const leaf = value.slice(value.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  return dot > 0 && dot < leaf.length - 1;
}

function extractConcreteRequestedArtifactPaths(prompt) {
  const text = String(prompt || '');
  const paths = new Set();
  const quoted = /(["'`])([^"'`\r\n]+)\1/g;
  for (const match of text.matchAll(quoted)) {
    const candidate = match[2].trim();
    if (candidate.includes('/') && !isUrl(candidate)) paths.add(candidate);
  }
  for (const token of text.split(/\s+/)) {
    const candidate = token.replace(/^[('"`]+|[)'"`,;:!?]+$/g, '');
    if (candidate.includes('/') && hasPathExtension(candidate) && !isUrl(candidate)) {
      paths.add(candidate);
    }
  }
  return stableSorted(paths);
}

function stableSorted(values) {
  return [...values].sort();
}

function normalizeWorkspacePath(cwd, value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    return null;
  }

  const platformValue = process.platform === 'win32' ? value.replace(/\//g, '\\') : value;
  if (process.platform === 'win32' && /^[a-z]:\\/i.test(platformValue)) {
    return null;
  }

  const absolutePath = path.resolve(cwd, platformValue);
  const nativeRelativePath = path.relative(cwd, absolutePath);
  const relativePath = process.platform === 'win32'
    ? nativeRelativePath.replace(/\\/g, '/')
    : nativeRelativePath;
  if (
    relativePath === ''
    || relativePath === '..'
    || relativePath.startsWith('../')
    || path.isAbsolute(relativePath)
  ) {
    return null;
  }

  return relativePath;
}

function isTrustworthyObservation(observation) {
  return Boolean(
    observation
    && typeof observation === 'object'
    && EXPLICIT_INTENTS.has(observation.intent)
    && OBSERVATION_SOURCES.has(observation.source)
    && OBSERVATION_OPERATIONS.has(observation.operation)
    && (observation.source !== 'filesystem_scan' || observation.intent === 'unknown')
  );
}

function isFilesystemScanUnknown(observation) {
  return observation.intent === 'unknown'
    && observation.source === 'filesystem_scan'
    && OBSERVATION_OPERATIONS.has(observation.operation);
}

function isUnderScratchRoot(filePath, scratchRoots) {
  // Registered-root fallback is only reached for trustworthy filesystem_scan evidence.
  // Its upstream Dirent walk skips symlinks, and Git cannot track descendants beneath
  // a symlink, so component-aware lexical containment is the synchronous contract here.
  return scratchRoots.some(root => filePath === root || filePath.startsWith(`${root}/`));
}

function classifyRunArtifacts({
  cwd,
  observedFiles = [],
  observations = [],
  requestedPaths = [],
  registeredScratchRoots = [],
} = {}) {
  const workspaceRoot = path.resolve(cwd || process.cwd());
  const artifacts = new Map();
  const unresolvedFiles = new Set();

  function normalizedArtifactPath(rawPath) {
    const normalizedPath = normalizeWorkspacePath(workspaceRoot, rawPath);
    if (normalizedPath === null) {
      if (typeof rawPath === 'string' && rawPath.length > 0) {
        unresolvedFiles.add(rawPath);
      }
      return null;
    }

    return normalizedPath;
  }

  function artifactFor(rawPath) {
    const normalizedPath = normalizedArtifactPath(rawPath);
    if (normalizedPath === null) return null;

    if (!artifacts.has(normalizedPath)) {
      artifacts.set(normalizedPath, {
        scanObserved: false,
        invalidProvenance: false,
        requestEligible: false,
        requested: false,
        deliverableObservations: 0,
        scratchObservations: 0,
        unknownObservations: 0,
      });
    }
    return artifacts.get(normalizedPath);
  }

  for (const filePath of Array.isArray(observedFiles) ? observedFiles : []) {
    const artifact = artifactFor(filePath);
    if (artifact) {
      artifact.requestEligible = true;
    }
  }

  for (const observation of Array.isArray(observations) ? observations : []) {
    const observationPath = observation && observation.path;
    const normalizedPath = normalizedArtifactPath(observationPath);
    if (normalizedPath === null) continue;

    if (!isTrustworthyObservation(observation)) {
      artifactFor(normalizedPath).invalidProvenance = true;
      continue;
    }

    const artifact = artifactFor(normalizedPath);
    artifact.requestEligible = true;

    if (observation.intent === 'deliverable') artifact.deliverableObservations += 1;
    if (observation.intent === 'scratch') artifact.scratchObservations += 1;
    if (isFilesystemScanUnknown(observation)) {
      artifact.scanObserved = true;
    } else if (observation.intent === 'unknown') {
      artifact.unknownObservations += 1;
    }
  }

  for (const requestedPath of Array.isArray(requestedPaths) ? requestedPaths : []) {
    const normalizedPath = normalizeWorkspacePath(workspaceRoot, requestedPath);
    if (normalizedPath === null) continue;

    const artifact = artifacts.get(normalizedPath);
    if (artifact && artifact.requestEligible) artifact.requested = true;
  }

  const scratchRoots = new Set();
  for (const root of Array.isArray(registeredScratchRoots) ? registeredScratchRoots : []) {
    const normalizedRoot = normalizeWorkspacePath(workspaceRoot, root);
    if (normalizedRoot !== null) scratchRoots.add(normalizedRoot.replace(/\/$/, ''));
  }
  const sortedScratchRoots = stableSorted(scratchRoots);

  const deliverableFiles = [];
  const scratchFiles = [];
  const unknownFiles = [];
  const conflicts = [];

  for (const [filePath, artifact] of artifacts) {
    if (artifact.deliverableObservations > 0 && artifact.scratchObservations > 0) {
      conflicts.push({
        path: filePath,
        deliverableObservations: artifact.deliverableObservations,
        scratchObservations: artifact.scratchObservations,
      });
    }

    if (artifact.requested || artifact.deliverableObservations > 0) {
      deliverableFiles.push(filePath);
    } else if (
      (
        artifact.scratchObservations > 0
        && artifact.unknownObservations === 0
        && !artifact.invalidProvenance
      )
      || (
        artifact.scanObserved
        && !artifact.invalidProvenance
        && artifact.unknownObservations === 0
        && isUnderScratchRoot(filePath, sortedScratchRoots)
      )
    ) {
      scratchFiles.push(filePath);
    } else {
      unknownFiles.push(filePath);
    }
  }

  return {
    observedFiles: stableSorted(artifacts.keys()),
    deliverableFiles: stableSorted(deliverableFiles),
    scratchFiles: stableSorted(scratchFiles),
    unknownFiles: stableSorted(unknownFiles),
    unresolvedFiles: stableSorted(unresolvedFiles),
    conflicts: conflicts.sort((left, right) => (
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0
    )),
    version: ARTIFACT_CLASSIFICATION_VERSION,
  };
}

module.exports = {
  ARTIFACT_CLASSIFICATION_VERSION,
  classifyRunArtifacts,
  extractConcreteRequestedArtifactPaths,
};
