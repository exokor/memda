'use strict';

// Preserve the original source owner's browser/Node regime after physical splitting.
const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST_DIR, slugFor, readBrowserFile, safePath } = require('./browser-common');

function rootForProject(projectRoot) {
  let current = path.resolve(projectRoot), fallback = null;
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))
      || fs.existsSync(path.join(current, MANIFEST_DIR))) return current;
    if (!fallback && fs.existsSync(path.join(current, '.gitattributes'))) fallback = current;
    const parent = path.dirname(current);
    if (parent === current) return fallback || path.resolve(projectRoot);
    current = parent;
  }
}

function ownerForEntry(file, { projectRoot, code } = {}) {
  if (code === undefined) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unsafe browser owner entry: ${file}`);
      code = fs.readFileSync(file, 'utf8');
    }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  if (code.startsWith('// @split-classic-entry')) {
    const root = rootForProject(projectRoot);
    const entry = safePath(path.relative(root, file).split(path.sep).join('/'));
    return require('./classic-metadata').readClassicOwner(entry, { root });
  }
  if (!code.startsWith('// @split-browser-entry v2 ')) return null;
  const root = rootForProject(projectRoot);
  const entry = safePath(path.relative(root, file).split(path.sep).join('/'));
  const manifest = JSON.parse(readBrowserFile(root, `${MANIFEST_DIR}/${slugFor(entry)}.json`));
  require('../logical-browser-source').readBrowserLogicalSource(entry, { root, manifest });
  const planPath = require('../logical-source').planPathFor(entry);
  const plan = JSON.parse(readBrowserFile(root, planPath));
  if (manifest.entryRole !== plan.entryRole
    || readBrowserFile(root, entry) !== require('./browser-delivery').entryText(plan, manifest.browserFiles)) {
    throw new Error(`browser owner descriptor mismatch: ${entry}`);
  }
  return { root, entry, manifest };
}

// One analysis program per real classic URL, rather than independently executed backing files.
// This is static inspection only; no logical text is compiled under a physical filename.
function classicClientPrograms({ projectRoot, scriptOrder }) {
  const programs = new Map(), members = new Set();
  for (const script of scriptOrder) {
    const file = path.resolve(projectRoot, 'public', script.src.replace(/^\//, ''));
    let code;
    try { code = fs.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!code.startsWith('// @split-classic-entry')) continue;
    const owner = ownerForEntry(file, { projectRoot, code });
    const source = owner.source;
    const descriptor = owner.descriptor;
    const bytes = Buffer.from(source);
    const ranges = descriptor.members.map(row => ({ file: path.resolve(owner.root, row.file),
      line: 1 + bytes.subarray(0, row.originalRange[0]).toString('utf8').split(/\r\n|[\n\r\u2028\u2029]/).length - 1,
      headerLines: row.headerLines }));
    for (const member of owner.manifest.sourceMembers) {
      const absolute = path.resolve(owner.root, member);
      if (members.has(absolute)) throw new Error(`BC-CONSUMER: multiply owned member ${member}`);
      members.add(absolute);
    }
    programs.set(file, { code: source, role: 'served-classic-program', ranges });
  }
  return { programs, members };
}

function classicPhysicalLocation(program, file, line) {
  if (!program) return { file, line };
  const row = program.ranges.filter(range => range.line <= line).at(-1);
  if (!row) throw new Error(`BC-CONSUMER: missing physical origin ${file}:${line}`);
  return { file: row.file, line: line - row.line + row.headerLines + 1 };
}

function clientAnalysisSources({ projectRoot, scriptOrder, files }) {
  const classic = classicClientPrograms({ projectRoot, scriptOrder });
  // Only a fully validated cohort can replace its physical backing members in
  // the single served-program inspection. Every unrelated file stays visible.
  return files.filter(file => !classic.members.has(file)).map(file => {
    const program = classic.programs.get(file);
    return { file, program, code: program ? program.code : fs.readFileSync(file, 'utf8') };
  });
}

function collectClientFile({ file, code, ast, declared, collect, nodeGlobals, projectRoot, served }) {
  const owner = ownerForEntry(file, { projectRoot, code });
  if (owner?.manifest.entryRole !== 'commonjs-loader') return collect(ast, declared);
  if (served()) throw new Error(`CommonJS browser owner entry is served as a classic script: ${owner.entry}`);
  // The physical Node loader resolves its own declarations and Node wrapper globals, and
  // contributes no names or load-order providers to the browser's shared global environment.
  const local = new Set(nodeGlobals);
  const result = collect(ast, local);
  return { references: result.references.filter(reference => !local.has(reference.name)), exports: [] };
}

function memdaViewFiles(projectRoot, files) {
  const entry = path.join(projectRoot, 'public', 'js', 'memda.js');
  const owner = ownerForEntry(entry, { projectRoot });
  if (!owner) return files;
  if (owner.manifest.entryRole !== 'browser-identity') throw new Error('Memda panel must retain its browser-only role');
  // The panel was outside the view subtree before splitting. Only its proved members
  // retain that policy; unrelated files and a forged/missing owner still receive the lint.
  const members = new Set(owner.manifest.files.map(file => path.resolve(owner.root, file)));
  return files.filter(file => !members.has(path.resolve(file)));
}

module.exports = { ownerForEntry, collectClientFile, memdaViewFiles, classicClientPrograms, classicPhysicalLocation, clientAnalysisSources };
