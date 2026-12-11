'use strict';

// @test-inputs: ../bin/relay-policy-lint.js ../lib/relay-budget-registry.js ../lint/relay-policy-baseline.json
//
// The relay-policy declaration lint. Every
// fixture tree is SYNTHETIC, written under the OS temp dir, and passed in as `root`; nothing here opens
// a DB, binds a port or spawns a child. The CLI path is exercised in-process through `main()`.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/relay-policy-lint');

const _trees = [];

/** Write a synthetic tree under the OS temp dir and return its root. */
function withTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-policy-lint-'));
  _trees.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

after(() => {
  for (const root of _trees) fs.rmSync(root, { recursive: true, force: true });
});

/** A file whose only dial is `peerFetch(url, <init>)` inside `function send(url)`. */
const dial = (init) => `'use strict';\nfunction send(url) {\n  return peerFetch(url, ${init});\n}\nmodule.exports = { send };\n`;

describe('rule (b) — a relay dial must declare a purpose', () => {
  test('peerFetch(url, { method, body }) with no purpose fails, with file:line', () => {
    const root = withTree({ 'lib/fixture.js': dial("{ method: 'POST', body: 'x' }") });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rel, 'lib/fixture.js');
    assert.equal(findings[0].line, 3);
    assert.equal(findings[0].scope, 'send');
    assert.equal(findings[0].rule, 'b');
    assert.match(findings[0].message, /no purpose property/);
  });

  test('adding purpose:\'box-replica\' passes', () => {
    const root = withTree({ 'lib/fixture.js': dial("{ method: 'POST', body: 'x', purpose: 'box-replica' }") });
    assert.deepEqual(lint.scan({ root }), []);
  });

  test('a member call (peerTransport.peerFetch) is a dial site too', () => {
    const root = withTree({ 'lib/fixture.js': `'use strict';\nfunction send(url) {\n  return peerTransport.peerFetch(url, { method: 'POST' });\n}\n` });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'b');
  });

  test('peerRowFetch and a createRowPinnedFetch result are dial sites; a re-export wrapper is not', () => {
    const root = withTree({
      'lib/a.js': `'use strict';\nfunction send(url) { return peerRowFetch(url, { method: 'GET' }); }\nmodule.exports = { send };\n`,
      'lib/b.js': `'use strict';\nconst pinned = require('./peer-transport').createRowPinnedFetch({ rows: () => [] });\nfunction send(url) { return pinned(url, { method: 'GET' }); }\nmodule.exports = { send };\n`,
      'lib/c.js': `'use strict';\nfunction send(url, init) { return require('./peer-transport').peerFetch(url, init); }\nmodule.exports = { send };\n`,
    });
    const findings = lint.scan({ root });
    assert.deepEqual(findings.map((f) => f.rel).sort(), ['lib/a.js', 'lib/b.js']);
  });

  test('peerCall declares op (its purpose is hub-bridge:<op>); a missing op is a finding', () => {
    const root = withTree({
      'lib/a.js': `'use strict';\nfunction send() { return hubBridgePeer.peerCall({ targetRow: 'r' }); }\n`,
      'lib/b.js': `'use strict';\nfunction send() { return hubBridgePeer.peerCall({ op: 'exec', targetRow: 'r' }); }\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rel, 'lib/a.js');
    assert.match(findings[0].message, /no op property/);
  });

  test('an init that is not an object literal — or spreads one — cannot be verified', () => {
    const root = withTree({
      'lib/a.js': `'use strict';\nfunction send(url, init) { return peerFetch(url, init); }\n`,
      'lib/b.js': `'use strict';\nfunction send(url) { return peerFetch(url, { ...baseInit(), method: 'GET' }); }\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 2);
    assert.ok(findings.every((f) => f.rule === 'b'));
  });

  test('the transport chokepoint files are never scanned (the purpose is declared AT the site)', () => {
    const root = withTree({
      'lib/peer-transport/parts/01-note-socket.js': `'use strict';\nfunction peerFetch(url, init) { return dial(url, init); }\n`,
      'lib/peer-row-fetch.js': `'use strict';\nfunction peerRowFetch(url, init) { return transport(url, init); }\n`,
      'lib/peer-transport.js': `'use strict';\nmodule.exports = require('./peer-transport/init/01');\n`,
    });
    assert.deepEqual(lint.scan({ root }), []);
  });
});

describe('rule (a) — a purpose must name a registered feature', () => {
  test('purpose:\'new-bulk-thing\' fails rule (a) and names the value', () => {
    const root = withTree({ 'lib/fixture.js': dial("{ method: 'POST', purpose: 'new-bulk-thing' }") });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'a');
    assert.equal(findings[0].purpose, 'new-bulk-thing');
    assert.match(findings[0].message, /`unspecified` feature/);
  });

  test('a registered purpose passes, and a template literal resolves by its static prefix', () => {
    const root = withTree({
      'lib/ok.js': dial("{ method: 'GET', purpose: 'memory-sync' }"),
      'lib/prefixed.js': `'use strict';\nfunction send(url, op) { return peerFetch(url, { method: 'POST', purpose: \`hub-bridge:\${op}\` }); }\n`,
      'lib/bad.js': `'use strict';\nfunction send(url, op) { return peerFetch(url, { method: 'POST', purpose: \`new-bulk-\${op}\` }); }\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rel, 'lib/bad.js');
    assert.equal(findings[0].rule, 'a');
  });

  test('a non-static purpose value is reported rather than guessed', () => {
    const root = withTree({ 'lib/fixture.js': `'use strict';\nfunction send(url, purpose) { return peerFetch(url, { method: 'GET', purpose }); }\n` });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'a');
    assert.match(findings[0].message, /not a static string/);
  });

  test('scanSource is exported for a single buffer, with the transport rules not applied', () => {
    const findings = lint.scanSource(dial("{ method: 'GET' }"), 'lib/anything.js');
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rel, 'lib/anything.js');
  });
});

describe('resolves a purpose named by a same-file string const', () => {
  test('a const holding a registered feature passes', () => {
    const root = withTree({
      'lib/fixture.js': `'use strict';\nconst REPLICA_PURPOSE = 'box-replica';\nfunction send(url) {\n  return peerFetch(url, { method: 'POST', purpose: REPLICA_PURPOSE });\n}\n`,
    });
    assert.deepEqual(lint.scan({ root }), []);
  });

  test('a const holding a no-expression template literal resolves too', () => {
    const root = withTree({
      'lib/fixture.js': `'use strict';\nconst P = \`memory-sync\`;\nfunction send(url) {\n  return peerFetch(url, { method: 'GET', purpose: P });\n}\n`,
    });
    assert.deepEqual(lint.scan({ root }), []);
  });

  test('a const naming an unregistered feature fails rule (a) and names the const', () => {
    const root = withTree({
      'lib/fixture.js': `'use strict';\nconst P = 'new-bulk-thing';\nfunction send(url) {\n  return peerFetch(url, { method: 'POST', purpose: P });\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'a');
    assert.equal(findings[0].line, 4);
    assert.equal(findings[0].purpose, 'new-bulk-thing');
    assert.match(findings[0].message, /via const P/);
  });

  test('an identifier that is not a same-file string const is still reported', () => {
    const root = withTree({
      // `json.purpose` is not a string literal, so the const is not a resolvable value.
      'lib/fixture.js': `'use strict';\nconst json = require('./fixture.json');\nconst P = json.purpose;\nfunction send(url) {\n  return peerFetch(url, { method: 'GET', purpose: P });\n}\n`,
      // A parameter of the enclosing function is not a const either.
      'lib/param.js': `'use strict';\nfunction send(url, purpose) {\n  return peerFetch(url, { method: 'GET', purpose });\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.deepEqual(findings.map((f) => f.rel).sort(), ['lib/fixture.js', 'lib/param.js']);
    for (const finding of findings) {
      assert.equal(finding.rule, 'a');
      assert.match(finding.message, /not a static string/);
    }
  });
});

describe('reads a pass-through dial alias at its call sites', () => {
  // The shape lib/box-replica-transport.js uses: a local `dial` that falls back to a peerFetch arrow,
  // called with an init object that names its purpose through a const.
  const aliasTree = (callInit) => `'use strict';\nconst REPLICA_PURPOSE = 'box-replica';\nfunction createTransport({ fetchImpl }) {\n  const dial = typeof fetchImpl === 'function' ? fetchImpl : (target, init) => peerFetch(target, init, { row: null });\n  function walk() {\n    return dial('https://box.example.test', ${callInit});\n  }\n  return { walk };\n}\nmodule.exports = { createTransport };\n`;

  test('an alias call site whose init declares a registered purpose passes', () => {
    const root = withTree({ 'lib/fixture.js': aliasTree("{ method: 'POST', purpose: REPLICA_PURPOSE, body: 'x' }") });
    assert.deepEqual(lint.scan({ root }), []);
  });

  test('an alias call site with no purpose is reported THERE, not at the alias definition', () => {
    const root = withTree({ 'lib/fixture.js': aliasTree("{ method: 'POST', body: 'x' }") });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'b');
    assert.equal(findings[0].line, 6);
    assert.equal(findings[0].scope, 'walk');
    assert.match(findings[0].message, /^dial\(\.\.\.\) init has no purpose property/);
  });

  test('an alias call site with a non-object init is reported', () => {
    const root = withTree({
      'lib/fixture.js': `'use strict';\nconst dial = (target, init) => peerFetch(target, init, { row: null });\nfunction send(url, init) {\n  return dial(url, init);\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'b');
    assert.equal(findings[0].line, 4);
    assert.equal(findings[0].scope, 'send');
  });

  test('an alias bound but never called in this file is still reported at its definition', () => {
    const root = withTree({
      'lib/fixture.js': `'use strict';\nfunction createTransport({ fetchImpl }) {\n  const dial = typeof fetchImpl === 'function' ? fetchImpl : (target, init) => peerFetch(target, init, { row: null });\n  return { dial };\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'b');
    assert.equal(findings[0].line, 3);
    assert.equal(findings[0].scope, 'createTransport');
    assert.match(findings[0].message, /^peerFetch\(\.\.\.\) init is not an object literal/);
  });

  test('an inline arrow that is not bound to a local identifier is still a dial site', () => {
    const root = withTree({
      // The shapes at lib/api/sessions/init/01.js and server/init/13.js: the arrow is a property value,
      // so nothing names it and the definition must stay reported.
      'lib/fixture.js': `'use strict';\nconst config = { fetch: (url, init) => peerFetch(url, init) };\nmodule.exports = config;\n`,
      'lib/nested.js': `'use strict';\nfunction configure(forward) {\n  forward.configure({ fetchImpl: (url, init) => peerRowFetch(url, init) });\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.deepEqual(findings.map((f) => `${f.rel}:${f.line}:${f.scope}`).sort(), [
      'lib/fixture.js:2:fetch',
      'lib/nested.js:3:fetchImpl',
    ]);
    assert.ok(findings.every((f) => f.rule === 'b'));
  });

  test('an alias bound through `||` resolves the same way', () => {
    const root = withTree({
      'lib/ok.js': `'use strict';\nconst dial = injectedFetch || ((target, init) => peerFetch(target, init, { row: null }));\nfunction send(url) {\n  return dial(url, { method: 'GET', purpose: 'memory-sync' });\n}\n`,
      'lib/bad.js': `'use strict';\nconst dial = injectedFetch || ((target, init) => peerFetch(target, init, { row: null }));\nfunction send(url) {\n  return dial(url, { method: 'GET' });\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rel, 'lib/bad.js');
    assert.equal(findings[0].line, 4);
    assert.equal(findings[0].scope, 'send');
  });

  test('an alias assigned to a property instead of a const stays reported at its definition', () => {
    // Resolution is deliberately conservative: a wrapper this lint cannot name is reported where it
    // stands rather than silently accepted. (Nothing in lib/** uses this shape today.)
    const root = withTree({
      'lib/fixture.js': `'use strict';\nfunction build(api) {\n  api.dial = (target, init) => peerFetch(target, init, { row: null });\n  return api;\n}\n`,
    });
    const findings = lint.scan({ root });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'b');
    assert.equal(findings[0].line, 3);
  });
});

describe('baseline — keyed by file + function, shrink-only, stale rows fail', () => {
  test('a site covered by a (file, function) row is not a violation', () => {
    const findings = lint.scanSource(dial("{ method: 'GET' }"), 'lib/fixture.js');
    const baseline = { version: 1, ceiling: 1, rows: [{ file: 'lib/fixture.js', function: 'send', status: 'keep', reason: 'synthetic' }] };
    assert.deepEqual(lint.violations(findings, baseline), []);
  });

  test('an unbaselined site is reported with its file:line and message', () => {
    const findings = lint.scanSource(dial("{ method: 'GET' }"), 'lib/fixture.js');
    const failures = lint.violations(findings, { version: 1, ceiling: 0, rows: [] });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^lib\/fixture\.js:3: /);
  });

  test('a row whose site is gone fails as stale; the reader is asked to remove it', () => {
    const findings = lint.scanSource("'use strict';\n", 'lib/fixture.js');
    const baseline = { version: 1, ceiling: 1, rows: [{ file: 'lib/fixture.js', function: 'send', status: 'pending', reason: 'synthetic' }] };
    const failures = lint.violations(findings, baseline);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /stale .*remove this row/);
  });

  test('the row count ratchet may shrink but never grow past the stored ceiling', () => {
    const findings = lint.scanSource(dial("{ method: 'GET' }"), 'lib/fixture.js');
    const grown = {
      version: 1,
      ceiling: 0,
      rows: [{ file: 'lib/fixture.js', function: 'send', status: 'keep', reason: 'synthetic' }],
    };
    const failures = lint.violations(findings, grown);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /baseline grew to 1 rows \(ceiling 0\)/);
  });

  test('baselineRowsFrom rebuilds the rows and carries status/reason/owner over', () => {
    const findings = lint.scanSource(dial("{ method: 'GET' }"), 'lib/fixture.js');
    const previous = {
      version: 1,
      ceiling: 1,
      rows: [{ file: 'lib/fixture.js', function: 'send', status: 'pending', reason: 'kept', owner: 'some-lane' }],
    };
    assert.deepEqual(lint.baselineRowsFrom(findings, previous), [
      { file: 'lib/fixture.js', function: 'send', status: 'pending', reason: 'kept', owner: 'some-lane' },
    ]);
  });

  test('readBaseline returns an empty document for a missing file', () => {
    const root = withTree({});
    assert.deepEqual(lint.readBaseline(path.join(root, 'lint', 'nope.json')), { version: 1, ceiling: 0, rows: [] });
  });
});

describe('CLI — exit 0 clean, 1 on findings, --report prints the inventory', () => {
  function runMain(args) {
    const argv = process.argv;
    const exitCode = process.exitCode;
    process.argv = [process.execPath, 'relay-policy-lint.js', ...args];
    process.exitCode = 0;
    try {
      lint.main();
      return process.exitCode;
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
  }

  test('a clean root exits 0; a finding exits 1; --report prints and does not throw', () => {
    const cleanRoot = withTree({
      'lib/ok.js': dial("{ method: 'GET', purpose: 'memory-sync' }"),
      'lint/relay-policy-baseline.json': JSON.stringify({ version: 1, ceiling: 0, rows: [] }),
    });
    const badRoot = withTree({
      'lib/bad.js': dial("{ method: 'GET' }"),
      'lint/relay-policy-baseline.json': JSON.stringify({ version: 1, ceiling: 0, rows: [] }),
    });
    assert.equal(runMain(['--root', cleanRoot]), 0);
    assert.equal(runMain(['--root', badRoot]), 1);
    assert.equal(runMain(['--root', badRoot, '--report']), 0);
  });
});
