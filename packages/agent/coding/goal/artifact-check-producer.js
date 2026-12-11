'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  ArtifactClass,
  attestHostArtifactCheck,
  checkTextArtifact,
  createArtifactManifest,
  isHostArtifactCheckAttested,
} = require('./artifact-manifest');
const { parseObjectiveContract } = require('./objective-contract');

const PRODUCER = 'goal_controller_artifact_check_v1';
// Host readback contract: artifact content validation is capped at 1 MiB.
// Larger files remain deliverables but receive typed failed checks.
const ARTIFACT_CHECK_MAX_BYTES = 1024 * 1024;
const TEXT_CLASSES = new Set([
  ArtifactClass.PLAN,
  ArtifactClass.DESIGN,
  ArtifactClass.MARKDOWN_DOCUMENTATION,
]);
const REMOTE_CLASSES = new Set([ArtifactClass.REMOTE_DOCUMENT, ArtifactClass.EXTERNAL_READ]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function boundRequirements(contract, artifactPath) {
  const normalizedPath = artifactPath.toLowerCase();
  const leaf = path.basename(artifactPath).toLowerCase();
  return contract.requirements.filter((requirement) => {
    if (requirement.status && requirement.status !== 'current') return false;
    if (requirement.proofPolicy !== 'artifact') return false;
    const text = String(requirement.text || '').toLowerCase();
    return text.includes(normalizedPath) || text.includes(leaf);
  });
}

function hostCheck(fact) {
  return attestHostArtifactCheck({
    ...fact,
    resultRef: `artifact_check_${sha256(JSON.stringify(fact)).slice(0, 24)}`,
  });
}

async function produceRemoteArtifactChecks({ artifact, contract, workspaceRevision, readRemoteArtifact, now }) {
  const timestamp = now();
  const base = {
    producer: PRODUCER,
    workspaceRevision,
    ref: artifact.ref,
    digest: sha256(''),
    byteLength: 0,
    requirementIds: [],
    timestamp,
  };
  const checkName = artifact.class === ArtifactClass.REMOTE_DOCUMENT
    ? 'revision_readback' : 'external_readback';
  if (typeof readRemoteArtifact !== 'function') {
    return [hostCheck({ ...base, name: checkName, status: 'failed', reason: 'remote_readback_unavailable' })];
  }
  let readback;
  try {
    readback = await readRemoteArtifact({
      ref: artifact.ref,
      class: artifact.class,
      maxBytes: ARTIFACT_CHECK_MAX_BYTES,
    });
  } catch {
    return [hostCheck({ ...base, name: checkName, status: 'failed', reason: 'remote_readback_unavailable' })];
  }
  const content = typeof readback?.content === 'string' ? readback.content : null;
  const byteLength = content == null ? 0 : Buffer.byteLength(content, 'utf8');
  const invalidRef = readback?.ref !== artifact.ref;
  const tooLarge = byteLength > ARTIFACT_CHECK_MAX_BYTES;
  const empty = content == null || content.trim().length === 0;
  const digest = sha256(content || '');
  const requirements = boundRequirements(contract, artifact.ref);
  const requirementIds = [...new Set(requirements.map((item) => item.requirementId))].sort();
  const remoteBase = { ...base, digest, byteLength, requirementIds };
  let failure = invalidRef ? 'remote_readback_ref_mismatch'
    : tooLarge ? 'artifact_too_large'
      : empty ? 'remote_readback_empty' : null;
  if (!failure && (typeof readback.authorizationProvenance !== 'string'
    || !readback.authorizationProvenance.trim())) failure = 'authorization_provenance_missing';
  if (!failure && (typeof readback.source !== 'string' || !readback.source.trim())) {
    failure = 'remote_source_missing';
  }
  if (!failure && artifact.class === ArtifactClass.REMOTE_DOCUMENT
    && (typeof readback.revision !== 'string' || !readback.revision.trim())) {
    failure = 'remote_revision_missing';
  }
  if (!failure && artifact.class === ArtifactClass.EXTERNAL_READ
    && (typeof readback.authorizationProvenance !== 'string' || !readback.authorizationProvenance.trim())) {
    failure = 'authorization_provenance_missing';
  }
  const readbackCheck = hostCheck({
    ...remoteBase,
    name: checkName,
    status: failure ? 'failed' : 'passed',
    ...(failure ? { reason: failure } : {}),
    ...(artifact.class === ArtifactClass.REMOTE_DOCUMENT && !failure ? { revision: readback.revision.trim() } : {}),
    ...(typeof readback?.source === 'string' && readback.source.trim() ? { source: readback.source.trim() } : {}),
    ...(typeof readback?.authorizationProvenance === 'string' && readback.authorizationProvenance.trim()
      ? { authorizationProvenance: readback.authorizationProvenance.trim() } : {}),
    ...(artifact.class === ArtifactClass.EXTERNAL_READ ? {
      sourceRef: artifact.ref,
    } : {}),
  });
  if (failure || requirements.length === 0) return [readbackCheck];
  const assertions = requirements.flatMap((requirement) => {
    const concrete = concreteRequirementAssertions(requirement, content);
    return concrete.length > 0 ? concrete : [{
      name: `external_validator_required:${requirement.requirementId}`,
      requirementIds: [requirement.requirementId],
      passed: false,
    }];
  });
  return [readbackCheck, hostCheck({
    ...remoteBase,
    name: 'task_specific_assertions',
    status: assertions.length > 0 && assertions.every((assertion) => assertion.passed) ? 'passed' : 'failed',
    assertions,
  })];
}

function normalizedLabel(value) {
  return String(value || '').trim().replace(/^['"“”]|['"“”]$/g, '')
    .replace(/\s+/g, ' ').toLowerCase();
}

function explicitList(value) {
  const parts = String(value || '').replace(/,?\s+(?:and|&)\s+/gi, ',')
    .split(',').map((part) => normalizedLabel(part)).filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part.length > 80 || !/^[a-z0-9][a-z0-9 _./()-]*$/i.test(part))) return [];
  return [...new Set(parts)];
}

function quotedValues(value) {
  return [...String(value || '').matchAll(/["“]([^"”]+)["”]/g)]
    .map((match) => match[1].trim()).filter(Boolean);
}

function concreteRequirementAssertions(requirement, content) {
  const text = String(requirement.text || '');
  const assertions = [];
  const headingMatch = text.match(/\b(?:with|include(?:s|ing)?)\s+([a-z0-9][a-z0-9 _,'"“”/&().-]{0,240}?)\s+(?:sections?|headings?)\b/i);
  if (headingMatch) {
    const required = explicitList(headingMatch[1]);
    const markdownHeadings = [...String(content || '').matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)]
      .map((match) => normalizedLabel(match[1]));
    const htmlHeadings = [...String(content || '').matchAll(/<h[1-6](?:\s[^<>]*?)?>\s*([^<>]+?)\s*<\/h[1-6]\s*>/gi)]
      .map((match) => normalizedLabel(match[1]));
    const headings = new Set([...markdownHeadings, ...htmlHeadings]);
    for (const label of required) {
      assertions.push({
        name: `required_heading:${label}`,
        requirementIds: [requirement.requirementId],
        passed: headings.has(label),
      });
    }
  }

  const exactSpecs = [...text.matchAll(/\bexact\s+(phrases?|items?)\b([\s\S]*?)(?=\bexact\s+(?:phrases?|items?)\b|$)/gi)];
  for (const exactMatch of exactSpecs) {
    const values = quotedValues(exactMatch[2]);
    const itemMode = /^items?$/i.test(exactMatch[1]);
    const items = itemMode
      ? new Set([...String(content || '').matchAll(/^\s*[-*+]\s+(.+?)\s*$/gm)].map((match) => match[1].trim()))
      : null;
    for (const value of values) {
      assertions.push({
        name: `${itemMode ? 'required_item' : 'required_phrase'}:${normalizedLabel(value)}`,
        requirementIds: [requirement.requirementId],
        passed: itemMode ? items.has(value) : String(content || '').includes(value),
      });
    }
  }
  return assertions;
}

function durableExternalAssertions(artifact, requirement, { workspaceRevision, digest, byteLength }) {
  const check = artifact.checks.find((candidate) => isHostArtifactCheckAttested(candidate)
    && candidate.producer !== PRODUCER
    && typeof candidate.producer === 'string' && candidate.producer.length > 0
    && candidate.name === 'task_specific_assertions'
    && candidate.status === 'passed'
    && candidate.workspaceRevision === workspaceRevision
    && candidate.path === artifact.path
    && candidate.digest === digest
    && candidate.byteLength === byteLength
    && typeof candidate.resultRef === 'string' && candidate.resultRef.length > 0
    && typeof candidate.timestamp === 'string' && Number.isFinite(new Date(candidate.timestamp).getTime())
    && Array.isArray(candidate.requirementIds)
    && candidate.requirementIds.includes(requirement.requirementId)
    && Array.isArray(candidate.assertions));
  if (!check) return [];
  return check.assertions.filter((assertion) => assertion.passed === true
    && typeof assertion.name === 'string' && assertion.name.length > 0
    && Array.isArray(assertion.requirementIds)
    && assertion.requirementIds.includes(requirement.requirementId));
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function readBoundedArtifact(root, artifactPath, {
  maxBytes = ARTIFACT_CHECK_MAX_BYTES, afterResolve = null, afterStat = null,
} = {}) {
  const physicalRoot = await fs.promises.realpath(path.resolve(root));
  const lexical = path.resolve(physicalRoot, artifactPath);
  try {
    await fs.promises.lstat(lexical);
  } catch (error) {
    if (error?.code === 'ENOENT') return { content: null, exists: false, byteLength: 0, failure: 'artifact_missing' };
    throw error;
  }
  let physical;
  try { physical = await fs.promises.realpath(lexical); } catch {
    throw new TypeError(`artifact could not resolve to a regular file: ${artifactPath}`);
  }
  const relative = path.relative(physicalRoot, physical);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new TypeError(`artifact escapes workspace: ${artifactPath}`);
  }
  const validated = await fs.promises.stat(physical, { bigint: true });
  if (!validated.isFile()) throw new TypeError(`artifact must resolve to a regular file: ${artifactPath}`);
  if (typeof afterResolve === 'function') await afterResolve({ lexical, physical });
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  let handle;
  try { handle = await fs.promises.open(physical, fs.constants.O_RDONLY | noFollow); } catch (error) {
    throw new TypeError(`artifact could not open safely: ${artifactPath}: ${error.code || error.message}`);
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || !sameFileIdentity(validated, before)) {
      return { content: null, exists: true, byteLength: Number(validated.size), failure: 'artifact_changed_during_read' };
    }
    const size = Number(before.size);
    if (!Number.isSafeInteger(size) || size > maxBytes) {
      return { content: null, exists: true, byteLength: size, failure: 'artifact_too_large' };
    }
    if (typeof afterStat === 'function') await afterStat({ lexical, handle });
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    let live;
    try { live = await fs.promises.stat(physical, { bigint: true }); } catch {
      return { content: null, exists: true, byteLength: size, failure: 'artifact_changed_during_read' };
    }
    const unchanged = offset === size && sameFileIdentity(before, after) && sameFileIdentity(before, live);
    if (!unchanged) return { content: null, exists: true, byteLength: size, failure: 'artifact_changed_during_read' };
    try {
      return { content: new TextDecoder('utf-8', { fatal: true }).decode(buffer), exists: true, byteLength: size, failure: null };
    } catch {
      return { content: null, exists: true, byteLength: size, failure: 'artifact_invalid_utf8' };
    }
  } finally {
    await handle.close();
  }
}

async function produceArtifactChecks({
  cwd = process.cwd(),
  artifactManifest,
  contract: rawContract,
  workspaceRevision,
  readRemoteArtifact = null,
  now = () => new Date().toISOString(),
} = {}) {
  const contract = parseObjectiveContract(rawContract);
  const root = fs.realpathSync(path.resolve(cwd));
  const artifacts = [];
  for (const artifact of artifactManifest.artifacts) {
    if (artifact.ref && REMOTE_CLASSES.has(artifact.class)) {
      artifacts.push({ ...artifact, checks: await produceRemoteArtifactChecks({
        artifact, contract, workspaceRevision, readRemoteArtifact, now,
      }) });
      continue;
    }
    if (!artifact.path || !TEXT_CLASSES.has(artifact.class) || artifact.operation === 'delete') {
      artifacts.push(artifact);
      continue;
    }
    const read = await readBoundedArtifact(root, artifact.path);
    const content = read.content;
    const digest = sha256(content == null ? '' : content);
    const byteLength = read.byteLength;
    const requirements = boundRequirements(contract, artifact.path);
    const assertions = requirements.flatMap((requirement) => {
      const concrete = concreteRequirementAssertions(requirement, content);
      if (concrete.length > 0) return concrete;
      const external = durableExternalAssertions(artifact, requirement, { workspaceRevision, digest, byteLength });
      return external.length > 0 ? external : [{
        name: `external_validator_required:${requirement.requirementId}`,
        requirementIds: [requirement.requirementId],
        passed: false,
      }];
    });
    const timestamp = now();
    const requirementIds = [...new Set(requirements.map((requirement) => requirement.requirementId))].sort();
    const format = /\.html?$/i.test(artifact.path) ? 'html' : 'markdown';
    const checks = checkTextArtifact({ content, assertions, format, readFailure: read.failure, exists: read.exists }).map((check) => {
      const fact = {
        ...check,
        producer: PRODUCER,
        workspaceRevision,
        path: artifact.path,
        digest,
        byteLength,
        requirementIds,
        timestamp,
        ...(check.name === 'file_exists' ? { exists: read.exists } : {}),
        ...(['markdown_render', 'html_parse'].includes(check.name) ? { parsed: check.status === 'passed', rendered: check.status === 'passed' } : {}),
        ...(check.name === 'no_placeholders' ? { placeholderCount: check.status === 'passed' ? 0 : 1 } : {}),
      };
      return hostCheck(fact);
    });
    artifacts.push({ ...artifact, checks });
  }
  return createArtifactManifest({ cwd: root, artifacts, workspaceRevision });
}

module.exports = { ARTIFACT_CHECK_MAX_BYTES, ARTIFACT_CHECK_PRODUCER: PRODUCER, produceArtifactChecks, readBoundedArtifact };
