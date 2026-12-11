'use strict';

// The nightly Linux host portability rules: the
// BSD/macOS-only shell idioms that broke the first Linux nightly must
// not come back. Three syntactic rules over tracked scripts and JS:
//   `mktemp ... -t <template>` without XXX: GNU `-t` takes a template and refuses an
//       X-less one ("too few X's"); BSD `-t` takes a prefix. A path template with XXXXXX
//       means the same to both.
//   An environment-printing `ps -E` invocation in a file with no /proc/<pid>/environ
//       branch: procps has no -E ("unsupported SysV option") and a swallowed error read
//       as "no such process" (tools/dev.sh stop sweep, render dev-server session-host reap).
//   A `#!/bin/sh` script using `builtin` or `[[`: /bin/sh is dash on Debian/Ubuntu.
// Comments are ignored: rule text explains the idiom, it does not run it.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const REPO = path.resolve(__dirname, '..');
const SELF = path.relative(REPO, __filename);

function trackedSources(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--', '*.sh', '*.bash', '*.js', '*.cjs', '*.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter((rel) => rel && rel !== SELF && !/(^|\/)(node_modules|vendor-proxy)\//.test(rel) && !/\.min\.js$/.test(rel));
}

function codeLines(text, rel) {
  const shell = /\.(sh|bash)$/.test(rel) || text.startsWith('#!/bin/sh') || text.startsWith('#!/bin/bash') || text.startsWith('#!/usr/bin/env bash');
  return text.split('\n').map((line, index) => ({ line: index + 1, text: line }))
    .filter(({ text: l }) => !(shell ? /^\s*#/ : /^\s*(\/\/|\*|\/\*)/).test(l));
}

function findViolations(files, read) {
  const violations = [];
  for (const rel of files) {
    let text;
    try { text = read(rel); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const lines = codeLines(text, rel);
    for (const { line, text: l } of lines) {
      if (/\bmktemp\b/.test(l) && /(^|\s)-[a-zA-Z]*t\b/.test(l.slice(l.indexOf('mktemp'))) && !/XXX/.test(l)) {
        violations.push(`R-1 ${rel}:${line}: mktemp -t template without XXX`);
      }
    }
    // This rule is about an INVOCATION, so the matched `-E` must be followed by more command (whitespace or
    // end of line). Prose that merely names the command inside backticks -- a test title such as
    // packages/shared/tests/socket-peer.test.js's "a marker token in `ps -E` reads as ..." -- closes
    // the span immediately and is not an invocation.
    const psE = lines.filter(({ text: l }) => /(^|[\s|;(`$])ps\s+(-[A-Za-z]*E|-ww\s+-E)(?=\s|$)/.test(l)
      || (/['"]ps['"]/.test(l) && /['"]-[A-Za-z]*E[A-Za-z]*['"]/.test(l)));
    if (psE.length && !/\/proc\/[^'"\s]*environ/.test(text)) {
      for (const { line } of psE) violations.push(`R-2 ${rel}:${line}: ps -E with no /proc/<pid>/environ branch in this file`);
    }
    if (text.startsWith('#!/bin/sh')) {
      for (const { line, text: l } of lines) {
        // `[[` is a shell word here; a POSIX bracket class such as
        // `[[:space:]]` inside a sed expression is portable data.
        if (/(^|[\s;&|(])(?:builtin\s|\[\[(?=\s|$))/.test(l)) violations.push(`R-3 ${rel}:${line}: bash-only syntax under #!/bin/sh`);
      }
    }
  }
  return violations;
}

test('no tracked script uses a BSD-only mktemp/ps idiom or bash syntax under /bin/sh', () => {
  const violations = findViolations(trackedSources(REPO), (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8'));
  assert.deepEqual(violations, []);
});

test('meta: each rule fires on its planted idiom and stays quiet on the portable form', () => {
  const planted = {
    'a.sh': '#!/bin/bash\nX="$(mktemp -t example-demo-stop)"\n',
    'b.sh': '#!/bin/bash\nX="$(mktemp "${TMPDIR:-/tmp}/example-demo-stop.XXXXXX")"\n',
    'c.sh': '#!/bin/bash\nps -E -ww -A -o pid=,command=\n',
    'd.js': "execFileSync('ps', ['-Eo', fields, '-p', String(pid)]);\n",
    'e.js': "execFileSync('ps', [linux ? '-o' : '-Eo', f]); fs.readFileSync(`/proc/${pid}/environ`);\n",
    'f.sh': '#!/bin/sh\nbuiltin eval "$1"\n',
    'g.sh': '#!/bin/sh\n# builtin eval is bash-only\n[ -n "$1" ] && echo ok\n',
    'h.js': "// `ps -E` appends the environment\nrun('grep', ['-E', pattern]);\n",
    'i.sh': '#!/bin/sh\nsed -n \'s/[[:space:]]//p\' input\n',
    'j.sh': '#!/bin/sh\nif [[ -n "$1" ]]; then :; fi\n',
    'k.sh': '#!/bin/sh\n[[ "$1" == x ]]\n',
  };
  const violations = findViolations(Object.keys(planted), (rel) => planted[rel]);
  assert.deepEqual(violations.map((v) => v.split(':')[0]), ['R-1 a.sh', 'R-2 c.sh', 'R-2 d.js', 'R-3 f.sh', 'R-3 j.sh', 'R-3 k.sh']);
});
