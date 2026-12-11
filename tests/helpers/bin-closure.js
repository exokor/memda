'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('../../node_modules/acorn');

// The repository's own declaration that a relative require may legitimately be absent, spelled on
// the call's line or on a comment line directly above it, inside a `try {` (the export
// isolation ratchet and checks module each read the same convention out of the same text).
// The marker is spelled `// export: optional`.
const OPTIONAL_MARKER_RE = /\/\/\s*export:\s*optional\b/;

// An A4 split entry (the destination's tools/split-section.js writes it; tools carries none today) binds
// its sections through a linker module named on the line after its `// @a4-link-begin` header:
//   const srv = require('../packages/shared/module-link').create(__filename);
// That module usually sits OUTSIDE the bin directory, which the closure walk never leaves, so a fixture
// built from such a tree copied the entry and its sections but not the linker, and every copied runner
// died with "Cannot find module '../packages/shared/module-link'" (memda-oss r32). The linker is copied
// to the same relative place beside the fixture's bin dir. A package-name linker (`@memda/shared/...`)
// resolves through node_modules and is not copied.
const A4_LINK_RE = /^\/\/ @a4-link-begin\b[^\n]*\n\s*const\s+[\w$]+\s*=\s*require\((['"])(\.\.?\/[^'"]+)\1\)\.create\(__filename\)/m;
function a4Linker(source) {
  const match = A4_LINK_RE.exec(source);
  return match ? match[2] : null;
}

// Copy the real bin-local static closure. Fixture authors own dependencies outside
// bin and any runner stubs there; a split's nested modules keep their relative paths.
//
// `contained()` (below) is relative to the `srcBin` ARGUMENT, not to a fixed `tools/`, so a caller
// decides how far the walk may reach by what it passes: bin-closure-SRC (the usual `REPO/bin`)
// silently SKIPS an escaping `../` require, while the REPOSITORY ROOT makes it resolve and copies
// the file at its same relative path beside the fixture's script dir. The second form is the right
// one for a fixture that models THIS tree's bytes -- tests-integration/deflake-load-burners.test.js
// roots at the repo root (`copyBinClosure(FIXTURE_ENTRIES, destRoot, REPO_ROOT)`) because
// tools/host-load.js -> ../packages/ctm/lib/landing/verifier-claim and ../shared/platform/
// proc-info escape tools/; rooting at tools/ dropped that whole non-bin closure and the copied runner
// died with MODULE_NOT_FOUND. The bin-closure-SRC form is kept deliberately for fixtures whose
// world really is partial (tests/helpers/deflake-fixture.js loads tools/lib-test-env.js with the
// shipped packages/ctm/lib/tier-constants.js ABSENT, which that module's lazy load tolerates).
//
// ONE exception, because a fixture tree is built from THIS tree's bytes while the export command
// ships a different layout: a relative require the repo itself declares OPTIONAL is not a missing
// dependency. The deflake-log sanitizer degrades to a local token-boundary fallback when its export
// term matcher is absent, and the export tool tree stays in tools -- it is never exported -- so a
// fixture seeded from an exported checkout has no such file to copy and must not be failed for it.
// Every require that is NOT declared optional is still a hard error, so a fixture that really forgot
// a dependency keeps failing loudly.
function closureFiles(srcBin, entries, linkers = null) {
  const root = fs.realpathSync(srcBin), seen = new Set();
  const queue = [...entries].map((rel) => ({ rel, optional: false }));
  const contained = rel => !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
  function resolveFile(rel, optional) {
    if (!contained(rel)) return null;
    for (const candidate of [rel, `${rel}.js`, `${rel}.json`, `${rel}/index.js`]) {
      const file = path.join(root, candidate);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      if (!contained(path.relative(root, fs.realpathSync(file)).split(path.sep).join('/'))) {
        throw new Error(`bin fixture dependency escapes its source root: ${candidate}`);
      }
      return candidate;
    }
    if (optional) return null;
    throw new Error(`missing bin fixture dependency: ${rel}`);
  }
  while (queue.length) {
    const next = queue.pop();
    const rel = resolveFile(path.posix.normalize(next.rel), next.optional);
    if (rel === null || seen.has(rel)) continue;
    seen.add(rel);
    if (!rel.endsWith('.js')) continue;
    // PHYSICAL text, always. A test child runs under tools/lib/a4-test-fs.js, whose patched
    // fs.readFileSync hands a `tests*/` caller a split entry's PRE-SPLIT virtual text. This walk
    // COPIES physical files (fs.copyFileSync is untouched), so walking the virtual text drops the
    // `// @a4-link-begin` linker require and the `srv.$define('./…/section')` requires a split entry
    // really carries -- the copy then holds an entry whose own requires were never copied
    // ("Cannot find module '../packages/shared/module-link'"). A no-encoding Buffer read is the A4
    // layer's own documented escape hatch for exactly this.
    const source = fs.readFileSync(path.join(root, rel)).toString('utf8');
    const linker = a4Linker(source);
    if (linker !== null && linkers) {
      const spec = path.posix.normalize(path.posix.join(path.posix.dirname(rel), linker));
      if (contained(spec)) queue.push({ rel: spec, optional: false });
      else linkers.add(spec);
    }
    const lines = source.split('\n');
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true,
    });
    // 1-based line of a byte offset, and the marker test: the call's own lines, or a comment line
    // directly above it -- never a trailing marker on the PREVIOUS statement's line, which marks
    // that statement and not this one.
    const lineAt = (offset) => {
      let line = 1;
      for (let i = 0; i < offset; i += 1) if (source[i] === '\n') line += 1;
      return line;
    };
    const declaresOptional = (node, inTry) => {
      if (!inTry) return false;
      const from = lineAt(node.start);
      const to = lineAt(node.end);
      for (let line = from; line <= to; line += 1) if (OPTIONAL_MARKER_RE.test(lines[line - 1] || '')) return true;
      const previous = lines[from - 2];
      return previous !== undefined && /^\s*\/\//.test(previous) && OPTIONAL_MARKER_RE.test(previous);
    };
    // `inTry` is the enclosing TryStatement-BLOCK flag, exactly as the export require-edges module
    // computes it: a `catch (e) { require(...) }` or `finally { require(...) }` runs when the guard
    // did not hold, so the flag is not propagated into the handler or the finalizer.
    function visit(node, inTry) {
      if (!node || typeof node.type !== 'string') return;
      if (node.type === 'TryStatement') {
        if (node.block) visit(node.block, true);
        if (node.handler) visit(node.handler, inTry);
        if (node.finalizer) visit(node.finalizer, inTry);
        return;
      }
      const direct = node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require';
      const resolve = node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
        && !node.callee.computed && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'require' && node.callee.property.name === 'resolve';
      if ((direct || resolve) && node.arguments[0]?.type === 'Literal'
          && typeof node.arguments[0].value === 'string' && /^\.\.?\//.test(node.arguments[0].value)) {
        queue.push({
          rel: path.posix.normalize(path.posix.join(path.posix.dirname(rel), node.arguments[0].value)),
          optional: declaresOptional(node, inTry),
        });
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach((child) => visit(child, inTry));
        else if (value && typeof value === 'object') visit(value, inTry);
      }
    }
    visit(ast, false);
  }
  return [...seen].sort();
}

function copyBinClosure(entries, destBin, srcBin) {
  const linkers = new Set();
  const files = closureFiles(srcBin, entries, linkers);
  for (const rel of files) {
    const target = path.join(destBin, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(srcBin, rel), target);
  }
  // An A4 entry's linker outside the bin dir, at the same relative place (see A4_LINK_RE). A missing
  // one is a hard error: the copied entry cannot load without it.
  for (const spec of [...linkers].sort()) {
    const source = [spec, `${spec}.js`].map((candidate) => path.join(srcBin, candidate)).find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    if (!source) throw new Error(`missing A4 linker for a bin fixture entry: ${spec}`);
    const target = path.join(destBin, path.relative(srcBin, source));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    files.push(path.relative(srcBin, source).split(path.sep).join('/'));
  }
  return files;
}

module.exports = { closureFiles, copyBinClosure };
