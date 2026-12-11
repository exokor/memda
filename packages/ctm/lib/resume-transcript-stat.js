'use strict';

const transcriptSource = require('./transcript-source');

function missingResumeTranscriptStat(filePath) {
  return { filePath, size: 0, mtimeMs: 0, modifiedAt: '', missing: true };
}

function normalizeResumeTranscriptStat(filePath, stat) {
  if (!stat?.isFile?.()) return missingResumeTranscriptStat(filePath);
  return {
    filePath,
    size: Math.max(0, Number(stat.size || 0)),
    mtimeMs: Math.max(0, Number(stat.mtimeMs || 0)),
    modifiedAt: stat.mtime ? stat.mtime.toISOString() : '',
    missing: false,
  };
}

function resumeTranscriptPaths(values) {
  const source = Array.isArray(values) ? values.flat(Infinity) : [values];
  return source
    .map((value) => String(value || '').trim())
    .filter((value, index, all) => value && all.indexOf(value) === index);
}

function statResumeTranscriptSync(values, stat = transcriptSource.statTranscriptOrThrowSync) {
  const candidates = resumeTranscriptPaths(values);
  for (const filePath of candidates) {
    try {
      const result = normalizeResumeTranscriptStat(filePath, stat(filePath));
      if (!result.missing) return { ...result, candidates };
    } catch {
      continue;
    }
  }
  return { ...missingResumeTranscriptStat(candidates[0] || ''), candidates };
}

async function statResumeTranscript(values, stat = transcriptSource.statTranscriptOrThrow) {
  const candidates = resumeTranscriptPaths(values);
  for (const filePath of candidates) {
    try {
      const result = normalizeResumeTranscriptStat(filePath, await stat(filePath));
      if (!result.missing) return { ...result, candidates };
    } catch {
      continue;
    }
  }
  return { ...missingResumeTranscriptStat(candidates[0] || ''), candidates };
}

module.exports = {
  missingResumeTranscriptStat,
  normalizeResumeTranscriptStat,
  resumeTranscriptPaths,
  statResumeTranscript,
  statResumeTranscriptSync,
};
