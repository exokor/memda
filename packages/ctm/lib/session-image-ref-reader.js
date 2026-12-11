'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildSessionImageRefs } = require('./session-image-refs');

function sanitizeSessionImageSegment(value) {
  return String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 120);
}

// `opts.ownerInstanceId`: the host that
// answers a conversation read is the session's OWNER (it just read the manifests under its own
// session-images/), so it stamps its own minted instance id on every url it emits. Omitted/empty keeps
// today's machine-blind url — the reader is also used for AUTHORIZATION (`sessionImageServedNames`),
// which keys by `link.filename` and must not change shape.
async function readSessionImageRefsFromDir(sessionImagesDir, sessionId, { ownerInstanceId = '' } = {}) {
  const sid = sanitizeSessionImageSegment(sessionId);
  if (!sessionImagesDir || !sid) return [];
  const refDir = path.join(sessionImagesDir, sid);
  let names;
  try {
    names = (await fs.promises.readdir(refDir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const manifests = [];
  for (const name of names) {
    try {
      manifests.push(JSON.parse(await fs.promises.readFile(path.join(refDir, name), 'utf8')));
    } catch {
      // One corrupt manifest must not hide the remaining image references.
    }
  }
  // Stamp the SAME sanitized directory name the GET resolves manifests by, so the emitted
  // url and the route agree by construction; the owner rides along so a hub can route the url
  // for a session its catalog no longer lists.
  return buildSessionImageRefs(manifests, { sessionId: sid, ownerInstanceId });
}

// The authorization set for the session-scoped image GET — every served `filename` the
// session's own manifests reference. An empty Set for a missing/unreadable dir, so the route fails
// closed (the peer scope exposes exactly what this session's conversation references, never the
// whole images/ store).
async function sessionImageServedNames(sessionImagesDir, sessionId) {
  const refs = await readSessionImageRefsFromDir(sessionImagesDir, sessionId);
  const names = new Set();
  for (const manifest of refs) {
    for (const link of Array.isArray(manifest.links) ? manifest.links : []) {
      if (link && typeof link.filename === 'string' && link.filename) names.add(link.filename);
    }
  }
  return names;
}

async function submittedAttachmentReference(sessionImagesDir, sessionId, attachmentId) {
  const sid = sanitizeSessionImageSegment(sessionId);
  const aid = String(attachmentId || '').trim();
  if (!sessionImagesDir || !sid || !aid) return { referenced: true, reason: 'invalid_identity' };
  const refDir = path.join(sessionImagesDir, sid);
  let names;
  try {
    names = (await fs.promises.readdir(refDir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (error && error.code === 'ENOENT') return { referenced: false, reason: 'unreferenced' };
    return { referenced: true, reason: 'manifest_unreadable' };
  }
  for (const name of names) {
    let manifest;
    try {
      manifest = JSON.parse(await fs.promises.readFile(path.join(refDir, name), 'utf8'));
    } catch {
      return { referenced: true, reason: 'manifest_unreadable' };
    }
    const references = []
      .concat(Array.isArray(manifest && manifest.links) ? manifest.links : [])
      .concat(Array.isArray(manifest && manifest.skipped) ? manifest.skipped : []);
    if (references.some((item) => String(item && (item.attachment_id || item.attachmentId) || '') === aid)) {
      return { referenced: true, reason: 'submitted_reference' };
    }
  }
  return { referenced: false, reason: 'unreferenced' };
}

module.exports = {
  sanitizeSessionImageSegment,
  readSessionImageRefsFromDir,
  sessionImageServedNames,
  submittedAttachmentReference,
};
