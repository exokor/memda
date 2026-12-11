'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeShellCommand } = require('../tools/shell-analyzer');
const { verifyArtifactCapability: verifyV2Capability, signLegacyArtifactCapability, verifyLegacyArtifactCapability } = require('@memda/shared/artifact-capability');
const { defaultArtifactAuthority } = require('../lib/artifact-authority');

const MAX_ARTIFACTS_PER_TURN = 32;
const MAX_ARTIFACT_RECORDS = 1024;
const ARTIFACT_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000;

async function snapshotCreatedFileCandidates(call, cwd) {
  let targets = [];
  if (call?.name === 'write_file' && (call.input?.file_path || call.input?.path)) {
    targets = [path.resolve(cwd, call.input.file_path || call.input.path)];
  } else if (call?.name === 'run_shell' && call.input?.command) {
    const analysis = await analyzeShellCommand(String(call.input.command), call.input.cwd || cwd, {
      projectRoot: cwd,
    });
    targets = (analysis.actionPlan?.actions || []).flatMap((action) => (
      (action.fileTargets || [])
        .filter((target) => target.access === 'write')
        .map((target) => target.path)
    ));
  }
  return [...new Set(targets)].slice(0, 32).map((target) => ({
    path: path.resolve(target),
    existedBefore: fs.existsSync(target),
  }));
}

function identity(stat) {
  return {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    size: Number(stat.size),
    mtimeMs: Math.trunc(Number(stat.mtimeMs)),
    mode: Number(stat.mode),
  };
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalPath(filePath) {
  try { return fs.realpathSync.native(filePath); } catch { return ''; }
}

function verifyArtifactCapability(capability, authority = defaultArtifactAuthority) {
  if (capability?.version === 1) {
    return verifyLegacyArtifactCapability(capability, process.env.MEMDA_ARTIFACT_CAPABILITY_V1_SECRET || '');
  }
  if (!authority?.publicKey) return { valid: false, reason: 'authority_not_ready' };
  return verifyV2Capability(capability, authority.publicKey, {
    expectedKid: authority.kid,
    expectedAuthorityEpoch: authority.authorityEpoch,
  });
}

class RunArtifactRegistry {
  constructor({
    maxArtifactsPerTurn = MAX_ARTIFACTS_PER_TURN,
    maxRecords = MAX_ARTIFACT_RECORDS,
    capabilityTtlMs = ARTIFACT_CAPABILITY_TTL_MS,
    now = Date.now,
    authority = defaultArtifactAuthority,
  } = {}) {
    this.maxArtifactsPerTurn = Math.max(1, Number(maxArtifactsPerTurn) || MAX_ARTIFACTS_PER_TURN);
    this.maxRecords = Math.max(1, Number(maxRecords) || MAX_ARTIFACT_RECORDS);
    this.capabilityTtlMs = Math.max(1, Number(capabilityTtlMs) || ARTIFACT_CAPABILITY_TTL_MS);
    this.now = now;
    this.authority = authority;
    this.recordsByPath = new Map();
    this.recordsById = new Map();
  }

  _deleteRecord(record) {
    this.recordsById.delete(record.capabilityId);
    if (this.recordsByPath.get(record.path)?.capabilityId === record.capabilityId) {
      this.recordsByPath.delete(record.path);
    }
  }

  _prune() {
    const now = this.now();
    for (const record of this.recordsById.values()) {
      if (record.expiresAtMs <= now) this._deleteRecord(record);
    }
    while (this.recordsById.size >= this.maxRecords) {
      this._deleteRecord(this.recordsById.values().next().value);
    }
  }

  registerCreatedFile({ path: filePath, existedBefore, sessionId, turnId, projectRoot }) {
    if (existedBefore !== false || !filePath || !sessionId || !turnId || !projectRoot) return null;
    this._prune();
    const root = path.resolve(projectRoot);
    const target = path.resolve(filePath);
    const withinProject = isWithin(root, target);
    if (!withinProject && !isWithin(path.resolve(os.tmpdir()), target)) return null;
    const canonicalTarget = canonicalPath(target);
    const canonicalRoot = canonicalPath(root);
    const canonicalTmp = canonicalPath(os.tmpdir());
    // A project path must stay inside that project after resolving parent symlinks.
    // Direct temporary paths keep their separate temporary-directory boundary.
    const boundary = withinProject ? canonicalRoot : canonicalTmp;
    if (!canonicalTarget || !boundary || !isWithin(boundary, canonicalTarget)) return null;
    const turnCount = [...this.recordsById.values()].filter((record) => (
      record.sessionId === sessionId && record.turnId === turnId
    )).length;
    if (turnCount >= this.maxArtifactsPerTurn) return null;
    let stat;
    try { stat = fs.lstatSync(target); } catch { return null; }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const emitV2 = process.env.MEMDA_ARTIFACT_CAPABILITY_V2_EMIT !== '0';
    if (emitV2 && !this.authority?.sign) return null;
    const legacySecret = process.env.MEMDA_ARTIFACT_CAPABILITY_V1_SECRET || '';
    if (!emitV2 && !legacySecret) return null;
    const issuedAtMs = this.now();
    const common = {
      capabilityId: `cap_${crypto.randomUUID()}`,
      path: target,
      projectRoot: root,
      sessionId: String(sessionId),
      turnId: String(turnId),
      canonicalPath: canonicalTarget,
      identity: identity(stat),
      issuedAtMs,
      expiresAtMs: issuedAtMs + this.capabilityTtlMs,
    };
    const unsigned = emitV2 ? {
      version: 2,
      algorithm: 'Ed25519',
      operation: 'delete-created-file',
      kid: this.authority.kid,
      authorityEpoch: this.authority.authorityEpoch,
      ...common,
    } : { version: 1, ...common };
    const capability = emitV2 ? this.authority.sign(unsigned) : signLegacyArtifactCapability(unsigned, legacySecret);
    const record = { ...capability, consumed: false };
    const prior = this.recordsByPath.get(target);
    if (prior) this._deleteRecord(prior);
    this.recordsByPath.set(target, record);
    this.recordsById.set(record.capabilityId, record);
    return capability;
  }

  _matchTarget(filePath, context = {}) {
    const target = path.resolve(filePath);
    const record = this.recordsByPath.get(target);
    if (!record) return { ok: false, reason: 'capability_missing' };
    if (record.expiresAtMs <= this.now()) {
      this._deleteRecord(record);
      this._prune();
      return { ok: false, reason: 'capability_expired' };
    }
    if (record.consumed) return { ok: false, reason: 'capability_consumed' };
    if (record.sessionId !== String(context.sessionId || '')
        || record.turnId !== String(context.turnId || '')
        || record.projectRoot !== path.resolve(context.projectRoot || process.cwd())) {
      return { ok: false, reason: 'scope_mismatch' };
    }
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) {
      if (error.code === 'ENOENT') return { ok: true, record };
      return { ok: false, reason: 'identity_unavailable' };
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, reason: 'identity_mismatch' };
    if (!record.canonicalPath || canonicalPath(target) !== record.canonicalPath) {
      return { ok: false, reason: 'identity_mismatch' };
    }
    if (JSON.stringify(identity(stat)) !== JSON.stringify(record.identity)) {
      return { ok: false, reason: 'identity_mismatch' };
    }
    return { ok: true, record };
  }

  matchCleanupTargets(targets, context = {}) {
    const unique = [...new Set((targets || []).map((target) => path.resolve(target)))];
    if (!unique.length || unique.length > this.maxArtifactsPerTurn) return { ok: false, reason: 'invalid_target_count', capabilities: [] };
    const capabilities = [];
    for (const target of unique) {
      const match = this._matchTarget(target, context);
      if (!match.ok) return { ...match, capabilities: [] };
      capabilities.push(Object.freeze(match.record.version === 1 ? {
        version: 1,
        capabilityId: match.record.capabilityId,
        path: match.record.path,
        projectRoot: match.record.projectRoot,
        sessionId: match.record.sessionId,
        turnId: match.record.turnId,
        canonicalPath: match.record.canonicalPath,
        identity: match.record.identity,
        issuedAtMs: match.record.issuedAtMs,
        expiresAtMs: match.record.expiresAtMs,
        sig: match.record.sig,
      } : {
        version: match.record.version,
        algorithm: match.record.algorithm,
        operation: match.record.operation,
        kid: match.record.kid,
        authorityEpoch: match.record.authorityEpoch,
        capabilityId: match.record.capabilityId,
        path: match.record.path,
        projectRoot: match.record.projectRoot,
        sessionId: match.record.sessionId,
        turnId: match.record.turnId,
        canonicalPath: match.record.canonicalPath,
        identity: match.record.identity,
        issuedAtMs: match.record.issuedAtMs,
        expiresAtMs: match.record.expiresAtMs,
        signature: match.record.signature,
      }));
    }
    return { ok: true, reason: '', capabilities };
  }

  consumeCleanupTargets(targets, context = {}, capabilityIds = null) {
    const matched = this.matchCleanupTargets(targets, context);
    if (!matched.ok) return matched;
    if (Array.isArray(capabilityIds)) {
      const expected = matched.capabilities.map((cap) => cap.capabilityId).sort();
      const actual = [...capabilityIds].map(String).sort();
      if (JSON.stringify(expected) !== JSON.stringify(actual)) return { ok: false, reason: 'capability_mismatch' };
    }
    for (const capability of matched.capabilities) this.recordsById.get(capability.capabilityId).consumed = true;
    return matched;
  }

  consumeGrantedCleanupTargets(targets, capabilityIds) {
    if (!Array.isArray(capabilityIds) || !capabilityIds.length) return { ok: true, reason: '' };
    const first = this.recordsById.get(String(capabilityIds[0]));
    if (!first) return { ok: false, reason: 'capability_missing' };
    return this.consumeCleanupTargets(targets, {
      sessionId: first.sessionId,
      turnId: first.turnId,
      projectRoot: first.projectRoot,
    }, capabilityIds);
  }
}

const defaultRunArtifactRegistry = new RunArtifactRegistry();

module.exports = {
  RunArtifactRegistry,
  defaultRunArtifactRegistry,
  verifyArtifactCapability,
  MAX_ARTIFACTS_PER_TURN,
  MAX_ARTIFACT_RECORDS,
  ARTIFACT_CAPABILITY_TTL_MS,
  snapshotCreatedFileCandidates,
};
