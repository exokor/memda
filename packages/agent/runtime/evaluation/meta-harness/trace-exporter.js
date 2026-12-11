'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { WorkspaceReplay } = require('../../../coding/workspace-replay');
const { CodingTranscript } = require('../../../coding/transcript-writer');

const MAX_HASH_BYTES = 4 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.memda', '.cache']);

function createArtifactTranscript({
  artifactDir,
  sessionId,
  cwd = '',
  chatSessionId = '',
  label = '',
  modelId = '',
  modelProvider = '',
  runtimeMode = 'benchmark',
  agent = 'meta-harness',
  mode = 'build',
  now = () => new Date().toISOString(),
} = {}) {
  if (!artifactDir) throw new Error('artifactDir is required');
  const sessionsDir = path.join(path.resolve(artifactDir), 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const transcript = new CodingTranscript({
    sessionId: sessionId || `meta-harness-${crypto.randomUUID()}`,
    replay: new WorkspaceReplay({ sessionsDir, now }),
    cwd,
    chatSessionId,
    label,
    modelId,
    modelProvider,
    runtimeMode,
    agent,
    mode,
    now,
  });
  return { transcript, sessionsDir };
}

function exportBenchmarkArtifacts({
  artifactDir,
  sandboxDir,
  benchmark = {},
  result = {},
  artifactContext = null,
  startedAt = null,
  finishedAt = new Date().toISOString(),
} = {}) {
  if (!artifactDir) throw new Error('artifactDir is required');
  const absoluteArtifactDir = path.resolve(artifactDir);
  fs.mkdirSync(absoluteArtifactDir, { recursive: true });

  const transcriptPath = findTranscriptPath(artifactContext?.sessionsDir, result.sessionId);
  const statusText = safeGit(sandboxDir, ['status', '--porcelain=v1']);
  const diffText = buildWorkspaceDiff(sandboxDir);
  const changedFiles = collectChangedFiles(sandboxDir);
  const workspaceManifest = buildWorkspaceManifest(sandboxDir);

  writeJson(path.join(absoluteArtifactDir, 'result.json'), {
    benchmarkId: benchmark.id || null,
    prompt: benchmark.prompt || '',
    taskType: benchmark.taskType || null,
    difficulty: benchmark.difficulty || null,
    agentExpectations: benchmark.agentExpectations || {},
    startedAt,
    finishedAt,
    result: sanitizeResultForArtifact(result),
    transcriptPath,
  });
  fs.writeFileSync(path.join(absoluteArtifactDir, 'git-status.txt'), statusText || '', 'utf8');
  fs.writeFileSync(path.join(absoluteArtifactDir, 'diff.patch'), diffText || '', 'utf8');
  writeJson(path.join(absoluteArtifactDir, 'changed-files.json'), changedFiles);
  writeJson(path.join(absoluteArtifactDir, 'workspace-manifest.json'), workspaceManifest);

  return {
    artifactDir: absoluteArtifactDir,
    transcriptPath,
    changedFiles,
  };
}

function findTranscriptPath(sessionsDir, sessionId) {
  if (!sessionsDir || !fs.existsSync(sessionsDir)) return null;
  if (sessionId && isSafeFileId(sessionId)) {
    const direct = path.join(sessionsDir, `${sessionId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  const files = fs.readdirSync(sessionsDir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(sessionsDir, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] || null;
}

function collectChangedFiles(cwd) {
  const names = new Set();
  for (const output of [
    safeGit(cwd, ['diff', '--name-only', 'HEAD']),
    safeGit(cwd, ['ls-files', '--others', '--exclude-standard']),
  ]) {
    for (const line of String(output || '').split('\n')) {
      const name = line.trim();
      if (name) names.add(name);
    }
  }
  return Array.from(names).sort();
}

function buildWorkspaceDiff(cwd) {
  const trackedDiff = safeGit(cwd, ['diff', '--binary', 'HEAD']);
  const untracked = safeGit(cwd, ['ls-files', '--others', '--exclude-standard'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
  const patches = [trackedDiff || ''];
  for (const rel of untracked) {
    const absolute = path.resolve(cwd, rel);
    if (!absolute.startsWith(path.resolve(cwd) + path.sep)) continue;
    patches.push(newFilePatch(rel, absolute));
  }
  return patches.filter(Boolean).join('\n');
}

function newFilePatch(rel, absolute) {
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    return '';
  }
  const normalizedRel = rel.split(path.sep).join('/');
  if (!stat.isFile()) return '';
  if (stat.size > MAX_HASH_BYTES) {
    return [
      `diff --git a/${normalizedRel} b/${normalizedRel}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${normalizedRel}`,
      '@@ -0,0 +1 @@',
      `+[untracked file omitted from artifact diff: ${stat.size} bytes]`,
      '',
    ].join('\n');
  }
  const content = fs.readFileSync(absolute, 'utf8');
  const lines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
  const body = lines.map((line) => `+${line}`);
  if (!content.endsWith('\n')) body.push('\\ No newline at end of file');
  return [
    `diff --git a/${normalizedRel} b/${normalizedRel}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${normalizedRel}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...body,
    '',
  ].join('\n');
}

function buildWorkspaceManifest(cwd) {
  const root = path.resolve(cwd || '.');
  const files = [];
  walk(root, '', files);
  return {
    root,
    generatedAt: new Date().toISOString(),
    fileCount: files.length,
    files,
  };
}

function walk(root, rel, out) {
  const dir = path.join(root, rel);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') && SKIP_DIRS.has(entry.name)) continue;
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    const childAbs = path.join(root, childRel);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, childRel, out);
      continue;
    }
    if (!entry.isFile()) continue;
    let stat;
    try {
      stat = fs.statSync(childAbs);
    } catch {
      continue;
    }
    out.push({
      path: childRel.split(path.sep).join('/'),
      size: stat.size,
      sha256: stat.size <= MAX_HASH_BYTES ? sha256File(childAbs) : null,
      truncated: stat.size > MAX_HASH_BYTES,
    });
  }
}

function safeGit(cwd, args) {
  if (!cwd) return '';
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

function sanitizeResultForArtifact(result = {}) {
  const out = { ...result };
  if (typeof out.output === 'string' && out.output.length > 20000) out.output = out.output.slice(0, 20000) + '\n[artifact output truncated]';
  if (typeof out.stderr === 'string' && out.stderr.length > 20000) out.stderr = out.stderr.slice(0, 20000) + '\n[artifact stderr truncated]';
  return out;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isSafeFileId(value) {
  const text = String(value || '');
  return /^[A-Za-z0-9_.:-]+$/.test(text) && !text.includes('..') && !/[\\/]/.test(text);
}

module.exports = {
  createArtifactTranscript,
  exportBenchmarkArtifacts,
  collectChangedFiles,
  buildWorkspaceDiff,
  buildWorkspaceManifest,
  findTranscriptPath,
};
