'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Record-time cap on EVERY tool output (including MCP results, which
// previously were not in RE_DERIVABLE_TOOLS and could slip under the old
// 50KB cap without being marked re-derivable). Lowered from 50KB toward
// Codex's ~10KB but kept at 16KB to preserve coding competence on
// legitimately large file reads/diffs. This is the ONLY
// place a single tool result can dominate the context window — capping it
// here means summarization never has to fight an irreducible mass later.
const DEFAULT_MAX_INLINE_BYTES = 16 * 1024;
const DEFAULT_PREVIEW_BYTES = 8 * 1024;
// Matches the marker this module stamps on offloaded content. Exported so
// compaction-service.js's PRUNED_MARKER_RE can recognize it too (idempotency
// — an already-offloaded block must not be re-truncated by a later prune()).
const OFFLOAD_MARKER_RE = /\[…\s*\d+ chars offloaded[^\]]*…\]/;

class ArtifactStore {
  constructor({
    artifactsDir = defaultArtifactsDir(),
    now = () => new Date().toISOString(),
    maxInlineBytes = DEFAULT_MAX_INLINE_BYTES,
    previewBytes = DEFAULT_PREVIEW_BYTES,
  } = {}) {
    this.artifactsDir = artifactsDir;
    this.now = now;
    this.maxInlineBytes = maxInlineBytes;
    this.previewBytes = previewBytes;
  }

  routeToolOutput(result, { sessionId = '', toolCallId = '', toolName = '', metadata = {}, direction = 'head', hasTaskTool = false } = {}) {
    const serialized = serializeResult(result);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= this.maxInlineBytes) return { result, artifact: null };

    const artifact = this.storeToolOutput({
      sessionId,
      toolCallId,
      toolName,
      content: serialized,
      mimeType: 'application/json',
      metadata: { ...metadata, originalBytes: bytes },
    });
    return {
      result: attachArtifactSummary(result, artifact, serialized, this.previewBytes, { direction, hasTaskTool }),
      artifact,
    };
  }

  storeToolOutput({ sessionId = '', toolCallId = '', toolName = '', content = '', mimeType = 'text/plain', metadata = {} } = {}) {
    const text = String(content ?? '');
    const bytes = Buffer.byteLength(text, 'utf8');
    const sha256 = crypto.createHash('sha256').update(text).digest('hex');
    const artifactId = `art_${sha256.slice(0, 16)}`;
    const dir = path.join(this.artifactsDir, safeName(sessionId || 'session'));
    fs.mkdirSync(dir, { recursive: true });
    const ext = mimeType.includes('json') ? 'json' : 'txt';
    const filePath = path.join(dir, `${safeName(toolCallId || toolName || artifactId)}-${sha256.slice(0, 12)}.${ext}`);
    fs.writeFileSync(filePath, text, 'utf8');
    return {
      artifactId,
      kind: 'tool_output',
      sessionId: String(sessionId || ''),
      toolCallId: String(toolCallId || ''),
      toolName: String(toolName || ''),
      path: filePath,
      bytes,
      sha256,
      mimeType,
      createdAt: this.now(),
      metadata: safeJsonValue(metadata),
    };
  }

  storeArtifact({
    sessionId = '',
    toolCallId = '',
    toolName = '',
    kind = 'artifact',
    sourcePath = '',
    path: artifactPath = '',
    content = null,
    mimeType = 'application/octet-stream',
    bytes = null,
    sha256 = '',
    metadata = {},
  } = {}) {
    const inputPath = sourcePath || artifactPath || '';
    let buffer = null;
    let ext = extensionForArtifact(inputPath, mimeType);
    if (content !== null && content !== undefined) {
      buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    } else if (inputPath && fs.existsSync(inputPath) && fs.statSync(inputPath).isFile()) {
      buffer = fs.readFileSync(inputPath);
      if (!mimeType || mimeType === 'application/octet-stream') mimeType = mimeTypeForPath(inputPath, mimeType);
    } else if (Number.isFinite(Number(bytes)) && sha256) {
      return {
        artifactId: `art_${String(sha256).slice(0, 16)}`,
        kind: String(kind || 'artifact'),
        sessionId: String(sessionId || ''),
        toolCallId: String(toolCallId || ''),
        toolName: String(toolName || ''),
        path: String(inputPath || ''),
        bytes: Number(bytes),
        sha256: String(sha256),
        mimeType,
        createdAt: this.now(),
        metadata: safeJsonValue(metadata),
      };
    } else {
      throw new Error('storeArtifact requires content, an existing sourcePath/path, or bytes+sha256 metadata');
    }

    const realBytes = buffer.length;
    const realSha = sha256 || crypto.createHash('sha256').update(buffer).digest('hex');
    const artifactId = `art_${realSha.slice(0, 16)}`;
    const dir = path.join(this.artifactsDir, safeName(sessionId || 'session'));
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${safeName(toolCallId || toolName || kind || artifactId)}-${realSha.slice(0, 12)}.${ext}`);
    if (inputPath && path.resolve(inputPath) === path.resolve(filePath)) {
      // Already in the artifact store.
    } else {
      fs.writeFileSync(filePath, buffer);
    }
    return {
      artifactId,
      kind: String(kind || 'artifact'),
      sessionId: String(sessionId || ''),
      toolCallId: String(toolCallId || ''),
      toolName: String(toolName || ''),
      path: filePath,
      originalPath: inputPath ? String(inputPath) : '',
      bytes: realBytes,
      sha256: realSha,
      mimeType,
      createdAt: this.now(),
      metadata: safeJsonValue(metadata),
    };
  }
}

function defaultArtifactsDir(env = process.env) {
  const dataDir = env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'data');
  return path.join(dataDir, 'artifacts');
}

function serializeResult(result) {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result ?? null, null, 2);
  } catch {
    return String(result ?? '');
  }
}

// Attach a deterministic, byte-bounded preview to a tool result that
// was too large to inline, pointing at the artifact holding the full body.
// Always middle-truncates (head+tail) regardless of tool type — including
// MCP tools, which previously escaped this via the RE_DERIVABLE_TOOLS
// eviction path in compaction-service.js (that path is prune-time, not
// record-time; this cap is what stops a single oversized result, e.g. a
// 200-message MCP session dump, from ever entering the window at full size).
function attachArtifactSummary(result, artifact, serialized, previewBytes, opts = {}) {
  const preview = buildOffloadPreview(serialized, previewBytes, artifact);
  const publicRef = publicArtifactRef(artifact);
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const copy = safeJsonValue(result);
    for (const [key, value] of Object.entries(copy)) {
      if (value == null) continue;
      // A per-key value can be oversized as a plain string OR as a large
      // array/object (e.g. an MCP tool's `messages: [...200 items]` field) —
      // both must be capped, not just strings. Serialize non-string values to
      // measure and truncate them the same way.
      const serializedValue = typeof value === 'string' ? value : safeSerialize(value);
      if (Buffer.byteLength(serializedValue, 'utf8') > previewBytes) {
        copy[key] = buildOffloadPreview(serializedValue, previewBytes, artifact);
        copy[`${key}_truncated`] = true;
      }
    }
    return {
      ...copy,
      truncated: true,
      preview,
      artifact: publicRef,
    };
  }
  return {
    output: preview,
    truncated: true,
    artifact: publicRef,
  };
}

// Head+tail middle-truncation: keep the start (task framing) and the end
// (final result/conclusion) of the output, with a clear marker in between
// naming exactly how much was cut and that the full body lives in the
// artifact store. Byte-safe (never splits a multi-byte UTF-8 character).
function buildOffloadPreview(text, maxBytes, artifact) {
  const value = String(text || '');
  const totalBytes = Buffer.byteLength(value, 'utf8');
  if (totalBytes <= maxBytes) return value;
  const headBudget = Math.max(1, Math.floor(maxBytes / 2));
  const tailBudget = Math.max(1, maxBytes - headBudget);
  const head = takeUtf8Prefix(value, headBudget);
  // reserveFromStart is a CODE-POINT count (Array.from splits by code point,
  // same as the iteration used to build `head`), not a UTF-16 length, so
  // astral characters (e.g. emoji) in `head` don't cause suffix overlap.
  const headLength = Array.from(head).length;
  const tail = takeUtf8Suffix(value, tailBudget, headLength);
  const removedChars = value.length - head.length - tail.length;
  const marker = offloadMarker(removedChars, artifact);
  return tail ? `${head}\n${marker}\n${tail}` : `${head}\n${marker}`;
}

function offloadMarker(removedChars, artifact) {
  const ref = artifact?.artifactId ? ` (artifact ${artifact.artifactId})` : '';
  return `[… ${Math.max(0, removedChars)} chars offloaded${ref} — re-read via artifact if you need it …]`;
}

function takeUtf8Prefix(text, maxBytes) {
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const next = Buffer.byteLength(ch, 'utf8');
    if (bytes + next > maxBytes) break;
    out += ch;
    bytes += next;
  }
  return out;
}

// Byte-safe suffix, never overlapping the already-taken prefix length
// (measured in JS string units, which is safe here since we only compare
// against a monotonically increasing cursor over the same string).
function takeUtf8Suffix(text, maxBytes, reserveFromStart = 0) {
  const chars = Array.from(text);
  let bytes = 0;
  const out = [];
  for (let i = chars.length - 1; i >= reserveFromStart; i -= 1) {
    const next = Buffer.byteLength(chars[i], 'utf8');
    if (bytes + next > maxBytes) break;
    out.push(chars[i]);
    bytes += next;
  }
  out.reverse();
  return out.join('');
}

function publicArtifactRef(artifact) {
  return {
    artifactId: artifact.artifactId,
    kind: artifact.kind,
    sessionId: artifact.sessionId,
    path: artifact.path,
    originalPath: artifact.originalPath,
    bytes: artifact.bytes,
    sha256: artifact.sha256,
    mimeType: artifact.mimeType,
    toolCallId: artifact.toolCallId,
    toolName: artifact.toolName,
    createdAt: artifact.createdAt,
    metadata: safeJsonValue(artifact.metadata || {}),
  };
}

function safeName(value) {
  return String(value || 'artifact')
    .replace(/[^A-Za-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'artifact';
}

function extensionForArtifact(filePath, mimeType) {
  const ext = path.extname(String(filePath || '')).replace(/^\./, '').toLowerCase();
  if (ext) return safeName(ext).slice(0, 12) || 'bin';
  if (/pdf/i.test(mimeType)) return 'pdf';
  if (/png/i.test(mimeType)) return 'png';
  if (/jpe?g/i.test(mimeType)) return 'jpg';
  if (/html/i.test(mimeType)) return 'html';
  if (/json/i.test(mimeType)) return 'json';
  if (/text/i.test(mimeType)) return 'txt';
  return 'bin';
}

function mimeTypeForPath(filePath, fallback) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (ext === '.json') return 'application/json';
  if (ext === '.txt' || ext === '.md') return 'text/plain';
  return fallback || 'application/octet-stream';
}

function safeJsonValue(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function safeSerialize(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

module.exports = {
  ArtifactStore,
  defaultArtifactsDir,
  publicArtifactRef,
  serializeResult,
  buildOffloadPreview,
  offloadMarker,
  OFFLOAD_MARKER_RE,
  DEFAULT_MAX_INLINE_BYTES,
  DEFAULT_PREVIEW_BYTES,
};
