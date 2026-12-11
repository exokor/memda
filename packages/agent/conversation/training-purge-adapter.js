'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function trainingError(code, message) {
  return Object.assign(new Error(message), { code, status: 503, retryable: true });
}

function _ids(values) {
  return new Set((Array.isArray(values) ? values : [values])
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim())
    .filter(Boolean));
}

function _sampleIds(sample, singular, plural) {
  const provenance = sample?.provenance && typeof sample.provenance === 'object' ? sample.provenance : {};
  return _ids([
    sample?.[singular],
    ...(Array.isArray(sample?.[plural]) ? sample[plural] : []),
    provenance[singular],
    ...(Array.isArray(provenance[plural]) ? provenance[plural] : []),
  ]);
}

function _intersects(left, right) {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

function _isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function _jsonlFiles(root) {
  const files = [];
  let entries;
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return files;
    throw error;
  }
  for (const entry of entries) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await _jsonlFiles(child));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(child);
  }
  return files.sort();
}

async function _syncDirectory(directoryPath) {
  let directory;
  try {
    directory = await fsp.open(directoryPath, fs.constants.O_RDONLY);
    await directory.sync();
  } finally {
    await directory?.close().catch(() => {});
  }
}

async function _atomicRewrite(filePath, lines) {
  if (!lines.length) {
    await fsp.unlink(filePath);
    await _syncDirectory(path.dirname(filePath));
    return;
  }
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.purge-${process.pid}-${crypto.randomUUID()}`,
  );
  let handle;
  try {
    handle = await fsp.open(tempPath, 'wx', 0o600);
    await handle.writeFile(`${lines.join('\n')}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(tempPath, filePath);
    await _syncDirectory(path.dirname(filePath));
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function createTrainingPurgeAdapter(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.MEMDA_DATA_DIR
    || path.join(os.homedir(), '.memda', 'data'));
  const harvestedRoot = path.resolve(options.harvestedRoot || path.join(dataDir, 'training', 'harvested'));
  const listTrainingRuns = typeof options.listTrainingRuns === 'function'
    ? options.listTrainingRuns : (() => []);
  let serial = Promise.resolve();

  async function scan(closure = {}) {
    const sourceIds = _ids(closure.sourceMessageIds || []);
    const turnIds = _ids(closure.turns || []);
    const attemptIds = _ids(closure.attempts || []);
    const sessionIds = _ids(closure.sessions || []);
    const files = [];
    let exactSamples = 0;
    let unqualified = 0;
    let malformed = 0;
    for (const filePath of await _jsonlFiles(harvestedRoot)) {
      if (!_isInside(harvestedRoot, filePath)) {
        throw trainingError('training_artifact_unqualified', 'Training artifact escaped its managed root');
      }
      const raw = await fsp.readFile(filePath, 'utf8');
      const rows = [];
      for (const line of raw.split('\n').filter(Boolean)) {
        let sample;
        try { sample = JSON.parse(line); } catch {
          malformed += 1;
          rows.push({ line, sample: null, exact: false });
          continue;
        }
        const sampleSources = _sampleIds(sample, 'source_message_id', 'source_message_ids');
        const sampleTurns = _sampleIds(sample, 'origin_turn_id', 'origin_turn_ids');
        const sampleAttempts = _sampleIds(sample, 'origin_attempt_id', 'origin_attempt_ids');
        const exact = _intersects(sampleSources, sourceIds)
          || _intersects(sampleTurns, turnIds)
          || _intersects(sampleAttempts, attemptIds);
        const sampleSessions = _ids([
          sample.session_id,
          sample.sessionId,
          ...(Array.isArray(sample.source_session_ids) ? sample.source_session_ids : []),
        ]);
        const sameSession = _intersects(sampleSessions, sessionIds);
        const qualified = sampleSources.size > 0 || sampleTurns.size > 0 || sampleAttempts.size > 0;
        if (exact) exactSamples += 1;
        else if (sameSession && !qualified) unqualified += 1;
        rows.push({ line, sample, exact });
      }
      if (rows.some((row) => row.exact)) files.push({ filePath, rows });
    }

    const exactPaths = new Set(files.map((entry) => path.resolve(entry.filePath)));
    let linkedTrainingRuns = 0;
    for (const run of await Promise.resolve(listTrainingRuns({ limit: 10000 }))) {
      const dataPath = String(run?.data_path || run?.dataPath || '').trim();
      if (!dataPath) continue;
      const resolved = path.resolve(dataPath);
      if (exactPaths.has(resolved) || Array.from(exactPaths).some((filePath) => _isInside(resolved, filePath))) {
        linkedTrainingRuns += 1;
      }
    }
    const reason = malformed ? 'training_artifact_unparseable'
      : (unqualified ? 'training_provenance_unqualified'
        : (linkedTrainingRuns ? 'trained_derivative_unqualified' : ''));
    return {
      ready: !reason,
      reason,
      exactSamples,
      unqualified,
      malformed,
      linkedTrainingRuns,
      files,
    };
  }

  async function readiness(closure) {
    const result = await scan(closure);
    return {
      ready: result.ready,
      reason: result.reason,
      exactSamples: result.exactSamples,
      unqualified: result.unqualified,
      malformed: result.malformed,
      linkedTrainingRuns: result.linkedTrainingRuns,
    };
  }

  async function purge(closure) {
    const operation = serial.then(async () => {
      const result = await scan(closure);
      if (!result.ready) throw trainingError(result.reason, 'Training artifacts cannot be purged exactly');
      for (const file of result.files) {
        await _atomicRewrite(file.filePath, file.rows.filter((row) => !row.exact).map((row) => row.line));
      }
      return { samples: result.exactSamples, files: result.files.length };
    });
    serial = operation.catch(() => {});
    return operation;
  }

  async function verify(closure) {
    const result = await scan(closure);
    return {
      absent: result.ready && result.exactSamples === 0,
      hits: {
        samples: result.exactSamples,
        unqualified: result.unqualified,
        malformed: result.malformed,
        trainingRuns: result.linkedTrainingRuns,
      },
    };
  }

  return { readiness, purge, verify };
}

module.exports = { createTrainingPurgeAdapter };
