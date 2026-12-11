'use strict';

// This file is intentionally a deletion contract. It names the legacy global safe-mode/reload
// surface rather than letting a replacement merely hide the old controls behind a flag.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function assertAbsent(source, expression, description) {
  assert.equal(expression.test(source), false, description);
}

test('CTM exposes no reduced-graphics user control, chip, banner, or action', () => {
  const index = read('public/index.html');

  assertAbsent(index, /Use reduced graphics/i, 'the More-menu escape hatch must be deleted');
  assertAbsent(index, /Reduced graphics/i, 'there must be no reduced-graphics chip or status copy');
  assertAbsent(index, /safe-mode-(?:compact-status|banner|return|keep|dismiss|details)/i,
    'there must be no safe-mode banner or recovery action DOM');
  assertAbsent(index, /(?:requestUserReducedGraphics|keepReducedGraphics|returnToNormalRendering|toggleSafeModeDetails)/,
    'there must be no reduced-graphics action API left on the page');
});

test('the global safe-mode boot, auto-exit, and ctm_safe_mode persistence stack is gone', () => {
  const legacyArtifacts = [
    'public/js/safe-mode-recovery-core.js',
    'public/js/safe-mode-recovery-main.js',
  ];
  for (const relativePath of legacyArtifacts) {
    assert.equal(fs.existsSync(path.join(ROOT, relativePath)), false,
      `${relativePath} must be deleted, not retained as dormant recovery code`);
  }

  // Client health is observability, not a safe-mode feature. It continues to provide the
  // rAF paint-presence signal, render spans, error rollup, lifecycle telemetry, and worker
  // sampling after the recovery ladder is gone. Do not "pass" this deletion by removing the
  // instruments that let us detect a future regression.
  for (const relativePath of [
    'public/js/client-health-main.js',
    'public/js/client-health-worker.js',
    'public/js/client-health-core.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, relativePath)), true,
      `${relativePath} is reusable diagnostics infrastructure and must remain`);
  }
  const clientHealthMain = read('public/js/client-health-main.js');
  const clientHealthWorker = read('public/js/client-health-worker.js');
  const clientHealthCore = read('public/js/client-health-core.js');
  assert.match(clientHealthMain, /recordRenderSpan/);
  assert.match(clientHealthMain, /paintPresenceSnapshot/);
  assert.match(clientHealthMain, /recordError/);
  assert.match(clientHealthWorker, /classifyWatchdogTick/);
  assert.match(clientHealthWorker, /setInterval\(tick/);
  assert.match(clientHealthCore, /classifyInteractionTiming/);
  assert.match(clientHealthCore, /createKeyboardInteractionTracker/);

  for (const source of [clientHealthMain, clientHealthWorker, clientHealthCore]) {
    assertAbsent(source, /SafeModeRecovery(?:Core)?|safe[_-]?mode|ctm_safe_mode/i,
      'client-health must not retain safe-mode evidence, storage, or imports');
  }
  assertAbsent(clientHealthMain, /onHealDirective|heal-ack|paintHealEscalationEnabled/,
    'client-health main must not dispatch recovery escalation');
  assertAbsent(clientHealthWorker, /heal-directive|directive === 'reload'|reloadApplied/,
    'client-health worker must report health, never command a page reload');

  const sources = [
    read('public/index.html'),
    read('public/js/state-sync-client.js'),
    read('server.js'),
  ].join('\n');
  assertAbsent(sources, /ctm_safe_mode_/i,
    'no ctm_safe_mode persistence key may survive the global recovery design');
  assertAbsent(sources, /safeModeBoot|safeModeAutoExit|SafeModeRecovery|safe_mode/i,
    'no safe-mode boot, policy decision, or auto-exit input may survive');
});

// Brace-balanced extraction of one top-level `function <name>(...) { ... }` body, so a
// named exception (the stale-build reload, below) can be carved out of a recovery-sources
// scan the same way `reloadForInstalledUpdate` is carved out of index.html below.
function sliceOutFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return { stripped: source, body: '' };
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  let end = braceStart;
  for (let cursor = braceStart; cursor < source.length; cursor += 1) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') {
      depth -= 1;
      if (depth === 0) { end = cursor; break; }
    }
  }
  return { stripped: source.slice(0, start) + source.slice(end + 1), body: source.slice(start, end + 1) };
}

test('terminal recovery never reloads the application and retains renderer-local fallback', () => {
  const runtimeFiles = fs.readdirSync(path.join(PUBLIC, 'js', 'terminal'))
    .filter((name) => /^runtime-\d+(?:-[a-z0-9]+)*\.js$/.test(name))
    .map((name) => read(path.join('public', 'js', 'terminal', name)));
  const index = read('public/index.html');
  const manualReloadStart = index.indexOf('function reloadForInstalledUpdate(');
  const manualReloadEnd = index.indexOf('const _clientPageLoadedAtIso', manualReloadStart);
  assert.ok(manualReloadStart >= 0 && manualReloadEnd > manualReloadStart,
    'the explicit update reload boundary must remain identifiable');
  const manualReload = index.slice(manualReloadStart, manualReloadEnd);
  assert.match(manualReload, /\['button', 'banner'\]\.includes/,
    'the only retained app reload must be guarded by an explicit user action');
  assert.match(manualReload, /window\.location\.reload\(\)/,
    'the explicit update action still navigates when the user chooses it');
  const nonRecoveryIndex = index.slice(0, manualReloadStart) + index.slice(manualReloadEnd);
  assertAbsent(nonRecoveryIndex.replace(/onclick="location\.reload\(\)"/g, ''), /location\.reload\s*\(/,
    'the boot-error retry button is the only other explicit reload affordance');

  // The ONE other
  // explicit, budgeted reload path, isolated in its own named, body-only function
  // (`_reloadForStaleClientBuild`, public/js/terminal/runtime-02.js). Not a render/graphics
  // recovery reload -- gated entirely by the server's action:'reload' advisory
  // (asset-epoch-mismatch only) and ClientUpdateAdvisory's once-per-diskEpoch guard, never
  // by any render/paint/ack signal. Carved out here the same way the manual
  // reloadForInstalledUpdate boundary is carved out of index.html above.
  const strippedRuntimeFiles = runtimeFiles.map((source) => sliceOutFunction(source, '_reloadForStaleClientBuild').stripped);
  const staleBuildReloadBody = runtimeFiles
    .map((source) => sliceOutFunction(source, '_reloadForStaleClientBuild').body)
    .find((body) => body);
  assert.ok(staleBuildReloadBody, 'the stale-build reload function must exist in one runtime file');
  assert.match(staleBuildReloadBody, /window\.location\.reload\(\)/,
    'the stale-build reload still navigates when the server arms it');

  const recoverySources = [
    nonRecoveryIndex.replace(/onclick="location\.reload\(\)"/g, ''),
    read('public/js/state-sync-client.js'),
    ...strippedRuntimeFiles,
  ].join('\n');

  assertAbsent(recoverySources, /location\.reload\s*\(/,
    'terminal/runtime recovery must reconnect in place rather than navigate the page');
  assertAbsent(recoverySources, /_requestSafeModeBoot|_enterSafeModeInPlace|autoReload/i,
    'terminal/runtime recovery must not route through a safe-mode or auto-reload ladder');
  assertAbsent(recoverySources, /reloadForInstalledUpdate\(\s*['"]auto:/,
    'terminal/runtime recovery must not invoke the explicit update action automatically');
  assert.match(recoverySources, /webglcontextlost/,
    'the real local WebGL context-loss listener must remain');
  assert.match(recoverySources, /_releaseWarmTerminalRenderer/,
    'warm terminals may release only their renderer, never their xterm core/buffer');
  assert.match(recoverySources, /_ensureTerminalWebgl/,
    'a lost renderer must retain its local Canvas/WebGL fallback path');
});

test('no test imports a deleted safe-mode implementation module', () => {
  const roots = [path.join(ROOT, 'tests'), path.join(ROOT, 'tests-integration')];
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (/\.(?:test|spec)\.js$/.test(entry.name)) files.push(absolute);
    }
  };
  roots.forEach(visit);
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assertAbsent(source,
      /(?:require\(|import\s+[^;]*?from\s+)[^\n]*(?:safe-mode-recovery-core|safe-mode-recovery-main)/,
      `${path.relative(ROOT, file)} must not import retired recovery code`);
  }
});
