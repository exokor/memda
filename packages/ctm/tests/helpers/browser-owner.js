'use strict';

// Execute the deployed classic-script family, never a reconstructed program.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { repoRoot } = require('../../../../tools/logical-source.js');

function refuse(message) {
  throw new Error(`browser-owner: ${message}`);
}

function checkedFile(root, relative) {
  if (typeof relative !== 'string' || !relative.endsWith('.js')
    || relative.includes('\\') || path.posix.isAbsolute(relative)
    || path.posix.normalize(relative) !== relative || relative.split('/').includes('..')) {
    refuse(`invalid JavaScript member ${String(relative)}`);
  }
  const absolute = path.resolve(root, relative);
  const inside = path.relative(root, absolute);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) refuse(`outside root: ${relative}`);
  let current = root;
  for (const segment of inside.split(path.sep)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current).isSymbolicLink()) refuse(`symlink member: ${relative}`);
  }
  if (!fs.statSync(absolute).isFile()) refuse(`not a regular file: ${relative}`);
  return absolute;
}

function manifests(root) {
  const directory = path.join(root, 'lint/split-manifests');
  if (!fs.existsSync(directory)) return [];
  const entries = fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort();
  return entries.map(name => {
    const file = path.join(directory, name);
    if (fs.lstatSync(file).isSymbolicLink()) refuse(`symlink manifest: ${name}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  });
}

function browserFiles(entry, source, records, root) {
  const owners = records.filter(manifest => manifest.entry === entry && Array.isArray(manifest.files));
  if (owners.length > 1) refuse(`ambiguous owner: ${entry}`);
  if (!owners.length) {
    if (/^\/\/ @split-browser-entry\b/.test(source)) refuse(`missing manifest: ${entry}`);
    if (records.some(manifest => Array.isArray(manifest.files) && manifest.files.includes(entry))) {
      refuse(`entry is an owned member, not a browser owner: ${entry}`);
    }
    return [entry];
  }
  const manifest = owners[0];
  if (manifest.version !== 2 || manifest.kind !== 'browser-iife'
    || !['browser-identity', 'commonjs-loader'].includes(manifest.entryRole)
    || !Array.isArray(manifest.files) || !Array.isArray(manifest.browserFiles)
    || !manifest.browserFiles.length || !manifest.files.includes(entry)) {
    refuse(`missing or malformed v2 browser metadata: ${entry}`);
  }
  if (source.split('\n')[0] !== `// @split-browser-entry v2 ${manifest.entryRole}`) {
    refuse(`entry role marker does not match manifest: ${entry}`);
  }
  const owned = new Set();
  for (const file of manifest.files) {
    checkedFile(root, file);
    if (owned.has(file)) refuse(`duplicate owned member: ${file}`);
    owned.add(file);
  }
  const selected = new Set();
  for (const file of manifest.browserFiles) {
    if (file === entry || !owned.has(file) || selected.has(file)) refuse(`invalid browser member: ${file}`);
    if (records.some(other => other !== manifest && Array.isArray(other.files) && other.files.includes(file))) {
      refuse(`ambiguous member ownership: ${file}`);
    }
    selected.add(file);
  }
  if (selected.size !== owned.size - 1) refuse(`owned JavaScript omitted from browserFiles: ${entry}`);
  return manifest.browserFiles;
}

function runBrowserOwner(entry, { root = repoRoot(), context = {} } = {}) {
  let scripts;
  let files;
  try {
    root = fs.realpathSync(root);
    const entryFile = checkedFile(root, entry);
    const source = fs.readFileSync(entryFile, 'utf8');
    files = browserFiles(entry, source, manifests(root), root).map(file => checkedFile(root, file));
    // Read AND compile the complete family before the first side effect.
    scripts = files.map(filename => new vm.Script(fs.readFileSync(filename, 'utf8'), { filename }));
  } catch (error) {
    throw new Error(`browser-owner: preflight ${entry}: ${error.message}`, { cause: error });
  }
  if (!vm.isContext(context)) vm.createContext(context);
  for (const script of scripts) script.runInContext(context);
  return { context, files };
}

module.exports = { runBrowserOwner };
