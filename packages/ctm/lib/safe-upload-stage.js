'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// The NTFS-safe chmod for the staged file's 0400 (win32 stores only the read-only attribute).
const { chmodPortable } = require('@memda/shared/platform/secure-fs.js');

const CHUNK_BYTES = 64 * 1024;
const ignoreCleanupError = (error) => error;

async function digestHandle(handle, size, maxBytes) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
    throw uploadError('BROWSER_UPLOAD_LIMIT', 'browser upload exceeds the allowed size', 413);
  }
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (offset !== size) throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being staged', 409);
  return hash.digest('hex');
}

function inside(root, candidate) {
  return candidate !== root && candidate.startsWith(`${root}${path.sep}`);
}

function uploadError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

async function stageUploadFiles({ paths, roots, stageDir, maxFiles = 8, maxBytes = 10 * 1024 * 1024,
  checkpoint = async () => {}, platform = process.platform, fs: chmodFs } = {}) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > maxFiles || !Array.isArray(roots) || roots.length < 1) {
    throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400);
  }
  const realRoots = await Promise.all(roots.map(async (root) => {
    try { return await fs.promises.realpath(root); }
    catch { throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400); }
  }));
  await fs.promises.mkdir(stageDir, { recursive: true, mode: 0o700 });
  const stagedPaths = [];
  const stagedFiles = [];
  let total = 0;
  const cleanup = async () => Promise.all(stagedPaths.map((item) => fs.promises.unlink(item).catch(ignoreCleanupError)));
  try {
    for (const value of paths) {
      const candidate = path.resolve(String(value || ''));
      let parent;
      try { parent = await fs.promises.realpath(path.dirname(candidate)); }
      catch { throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400); }
      if (!realRoots.some((root) => inside(root, parent) || parent === root)) {
        throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400);
      }
      await checkpoint('after_upload_parent_validated', { candidate, parent });
      let source;
      try { source = await fs.promises.open(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
      catch { throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400); }
      let destination;
      let stagedPath;
      let quarantinePath;
      let linked;
      try {
        const before = await source.stat();
        if (!before.isFile()) throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400);
        if (before.size > maxBytes - total) throw uploadError('BROWSER_UPLOAD_LIMIT', 'browser upload exceeds the allowed size', 413);
        const sourceDigestBefore = await digestHandle(source, before.size, maxBytes - total);
        quarantinePath = path.join(stageDir, `${crypto.randomUUID()}.quarantine`);
        try { await fs.promises.link(candidate, quarantinePath); }
        catch (error) {
          if (error?.code === 'EXDEV') throw uploadError('BROWSER_UPLOAD_QUARANTINE_UNAVAILABLE',
            'browser upload cannot be atomically quarantined', 503);
          throw uploadError('BROWSER_UPLOAD_PATH_NOT_ALLOWED', 'browser upload path is not allowed', 400);
        }
        linked = await fs.promises.open(quarantinePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const linkedStat = await linked.stat();
        if (!linkedStat.isFile() || linkedStat.dev !== before.dev || linkedStat.ino !== before.ino
          || linkedStat.size !== before.size) {
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being quarantined', 409);
        }
        const quarantineDigestBefore = await digestHandle(linked, linkedStat.size, maxBytes - total);
        if (quarantineDigestBefore !== sourceDigestBefore) {
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being quarantined', 409);
        }
        let physicalCandidate;
        let verified;
        try {
          physicalCandidate = await fs.promises.realpath(candidate);
          verified = await fs.promises.open(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          const verifiedStat = await verified.stat();
          if (!realRoots.some((root) => inside(root, physicalCandidate))
            || verifiedStat.dev !== linkedStat.dev || verifiedStat.ino !== linkedStat.ino
            || verifiedStat.size !== linkedStat.size) {
            throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being quarantined', 409);
          }
        } catch (error) {
          if (error?.code?.startsWith?.('BROWSER_')) throw error;
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being quarantined', 409);
        } finally { if (verified) await verified.close().catch(ignoreCleanupError); }
        const suffix = path.extname(candidate).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 16);
        stagedPath = path.join(stageDir, `${crypto.randomUUID()}${suffix}`);
        destination = await fs.promises.open(stagedPath, 'wx+', 0o600);
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
        let copied = 0;
        while (true) {
          const { bytesRead } = await linked.read(buffer, 0, Math.min(buffer.length, maxBytes - total - copied + 1), null);
          if (bytesRead === 0) break;
          copied += bytesRead;
          if (total + copied > maxBytes) throw uploadError('BROWSER_UPLOAD_LIMIT', 'browser upload exceeds the allowed size', 413);
          await destination.write(buffer, 0, bytesRead);
        }
        await checkpoint('after_upload_copy', { candidate, stagedPath, copied });
        const after = await linked.stat();
        const sourceAfter = await source.stat();
        if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || copied !== before.size
          || sourceAfter.dev !== before.dev || sourceAfter.ino !== before.ino || sourceAfter.size !== before.size) {
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being staged', 409);
        }
        const quarantineDigestAfter = await digestHandle(linked, after.size, maxBytes - total);
        const sourceDigestAfter = await digestHandle(source, sourceAfter.size, maxBytes - total);
        const stagedDigest = await digestHandle(destination, copied, maxBytes - total);
        if (sourceDigestBefore !== quarantineDigestBefore || sourceDigestBefore !== quarantineDigestAfter
          || sourceDigestBefore !== sourceDigestAfter || sourceDigestBefore !== stagedDigest) {
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being staged', 409);
        }
        let finalCandidate;
        try {
          const finalPhysicalCandidate = await fs.promises.realpath(candidate);
          finalCandidate = await fs.promises.open(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          const finalCandidateStat = await finalCandidate.stat();
          if (!realRoots.some((root) => inside(root, finalPhysicalCandidate))
            || finalCandidateStat.dev !== after.dev || finalCandidateStat.ino !== after.ino
            || finalCandidateStat.size !== after.size) {
            throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being staged', 409);
          }
        } catch (error) {
          if (error?.code?.startsWith?.('BROWSER_')) throw error;
          throw uploadError('BROWSER_UPLOAD_CHANGED', 'browser upload changed while it was being staged', 409);
        } finally { if (finalCandidate) await finalCandidate.close().catch(ignoreCleanupError); }
        await destination.sync();
        // Chmod, not the bare handle call. On NTFS this mode is the read-only attribute, and
        // chmodPortable skips it there -- a read-only staged file cannot be replaced or deleted.
        chmodPortable(stagedPath, 0o400, { platform, fs: chmodFs });
        await destination.close(); destination = null;
        stagedPaths.push(stagedPath);
        stagedFiles.push({
          bytes: copied,
          sourceContentHash: sourceDigestAfter,
          stagedContentHash: stagedDigest,
        });
        stagedPath = null;
        total += copied;
      } finally {
        if (destination) await destination.close().catch(ignoreCleanupError);
        if (stagedPath) await fs.promises.unlink(stagedPath).catch(ignoreCleanupError);
        if (linked) await linked.close().catch(ignoreCleanupError);
        if (quarantinePath) await fs.promises.unlink(quarantinePath).catch(ignoreCleanupError);
        await source.close().catch(ignoreCleanupError);
      }
    }
    return { paths: stagedPaths, files: stagedFiles, bytes: total, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function readBoundedFile(filePath, maxBytes) {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw uploadError('EXTERNAL_AUTH_FALLBACK_INVALID', 'manual upload is invalid', 400);
    const chunks = [];
    let total = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes - total + 1));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw uploadError('EXTERNAL_AUTH_FALLBACK_INVALID', 'manual upload is invalid', 400);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally { await handle.close(); }
}

module.exports = { stageUploadFiles, readBoundedFile };
