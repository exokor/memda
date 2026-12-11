'use strict';

// Freeze / verify a run's inputs.
//
// The freeze step: `freeze` hashes every
// input in a sorted, deterministic order and writes manifest.json; `verifyManifest` recomputes and
// throws code 'manifest_mismatch' naming the input that changed.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function errorWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

/** Every file under `dir`, as paths relative to `dir`, sorted. */
function walk(dir, prefix = '') {
  const out = [];
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch (e) {
    return out;
  }
  for (const name of names) {
    const abs = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (isDir(abs)) out.push(...walk(abs, rel));
    else out.push(rel);
  }
  return out;
}

/** The inputs of a run, as [{path, absPath}] sorted by path (path is relative to runRoot OR hiddenRoot). */
function collectInputs({ runRoot, hiddenRoot }) {
  const inputs = [];
  const add = (rel, abs) => {
    if (fs.existsSync(abs) && !isDir(abs)) inputs.push({ path: rel, absPath: abs });
  };

  add('run.json', path.join(runRoot, 'run.json'));

  const tasksDir = path.join(hiddenRoot, 'tasks');
  let taskIds = [];
  try {
    taskIds = fs.readdirSync(tasksDir).sort();
  } catch (e) {
    taskIds = [];
  }
  for (const id of taskIds) {
    const taskDir = path.join(tasksDir, id);
    if (!isDir(taskDir)) continue;
    add(`tasks/${id}/task.json`, path.join(taskDir, 'task.json'));
    add(`tasks/${id}/brief.md`, path.join(taskDir, 'brief.md'));
    add(`tasks/${id}/grader/bundle.json`, path.join(taskDir, 'grader', 'bundle.json'));
    const filesDir = path.join(taskDir, 'grader', 'files');
    for (const rel of walk(filesDir)) add(`tasks/${id}/grader/files/${rel}`, path.join(filesDir, rel));
  }

  inputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return inputs;
}

function hashInputs(inputs) {
  return inputs.map((i) => ({ path: i.path, sha256: sha256(fs.readFileSync(i.absPath)) }));
}

/**
 * Hash every input and write manifest.json into runRoot. Returns {digest}. `digest` is the sha256 of
 * the canonical JSON of the sorted {path, sha256} list.
 */
function freeze({ runRoot, hiddenRoot }) {
  const files = hashInputs(collectInputs({ runRoot, hiddenRoot }));
  const digest = sha256(JSON.stringify(files));
  const manifest = { files, digest };
  fs.writeFileSync(path.join(runRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { digest };
}

/** Recompute the inputs and compare with manifest.json; throw 'manifest_mismatch' naming the input. */
function verifyManifest({ runRoot, hiddenRoot }) {
  const manifestPath = path.join(runRoot, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    throw errorWithCode('manifest_mismatch', `manifest_mismatch: cannot read ${manifestPath}`);
  }

  const current = hashInputs(collectInputs({ runRoot, hiddenRoot }));
  const expected = Array.isArray(manifest.files) ? manifest.files : [];

  const expectedByPath = new Map(expected.map((f) => [f.path, f.sha256]));
  const currentByPath = new Map(current.map((f) => [f.path, f.sha256]));

  for (const f of current) {
    if (!expectedByPath.has(f.path)) throw errorWithCode('manifest_mismatch', `manifest_mismatch: unexpected input ${f.path}`);
    if (expectedByPath.get(f.path) !== f.sha256) throw errorWithCode('manifest_mismatch', `manifest_mismatch: input changed: ${f.path}`);
  }
  for (const f of expected) {
    if (!currentByPath.has(f.path)) throw errorWithCode('manifest_mismatch', `manifest_mismatch: missing input ${f.path}`);
  }

  const digest = sha256(JSON.stringify(expected.map((f) => ({ path: f.path, sha256: f.sha256 }))));
  if (manifest.digest && manifest.digest !== digest) {
    throw errorWithCode('manifest_mismatch', 'manifest_mismatch: digest changed');
  }
  return { digest };
}

module.exports = { freeze, verifyManifest, collectInputs };
