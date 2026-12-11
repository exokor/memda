'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPresentationRuntime } = require('../public/js/terminal-presentation-runtime');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const integration = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-presentation-integration.js'), 'utf8');

test('one burst obligation coalesces later input high-water marks', () => {
  const runtime = createPresentationRuntime({ deadlineMs: 200, burstIdleMs: 250 });
  runtime.observeInputHighWater({ seq: 4, at: 100, generation: 1 });
  runtime.observeInputHighWater({ seq: 7, at: 180, generation: 1 });
  assert.deepEqual(runtime.snapshot().obligation, {
    firstInputSeq: 4,
    latestInputSeq: 7,
    openedAt: 100,
    deadlineAt: 300,
    generation: 1,
  });
});

test('stage progress is monotonic and fulfills only after qualified presentation', () => {
  const runtime = createPresentationRuntime({ deadlineMs: 200 });
  runtime.observeInputHighWater({ seq: 3, at: 10, generation: 2 });
  runtime.noteReceived({ throughInputSeq: 3, generation: 2 });
  runtime.noteParsed({ throughInputSeq: 3, generation: 2 });
  runtime.noteRendered({ throughInputSeq: 3, generation: 2 });
  assert.deepEqual(runtime.decision(100), { action: 'wait', reason: 'presentation-pending' });
  runtime.notePresented({ throughInputSeq: 3, generation: 2 });
  assert.deepEqual(runtime.decision(110), { action: 'fulfilled', reason: 'presented' });
  assert.equal(runtime.snapshot().obligation, null);
});

test('expired obligation classifies the exact stalled boundary', () => {
  const cases = [
    [{}, 'output_transport_stall'],
    [{ received: 5 }, 'terminal_apply_gap'],
    [{ received: 5, parsed: 5 }, 'xterm_render_stall'],
    [{ received: 5, parsed: 5, rendered: 5 }, 'renderer_loss'],
  ];
  for (const [stages, reason] of cases) {
    const runtime = createPresentationRuntime({ deadlineMs: 100 });
    runtime.observeInputHighWater({ seq: 5, at: 0, generation: 1 });
    if (stages.received) runtime.noteReceived({ throughInputSeq: stages.received, generation: 1 });
    if (stages.parsed) runtime.noteParsed({ throughInputSeq: stages.parsed, generation: 1 });
    if (stages.rendered) runtime.noteRendered({ throughInputSeq: stages.rendered, generation: 1 });
    assert.deepEqual(runtime.decision(101), { action: 'recover', reason });
  }
});

test('a received frame carrying the echoed input high-water classifies a missing apply boundary', () => {
  const runtime = createPresentationRuntime({ deadlineMs: 100 });
  runtime.observeInputHighWater({ seq: 9, at: 0, generation: 1 });
  runtime.noteReceived({ throughInputSeq: 9, generation: 1 });
  assert.deepEqual(runtime.decision(101), {
    action: 'recover',
    reason: 'terminal_apply_gap',
  });
});

test('stale runtime generation cannot satisfy a current obligation', () => {
  const runtime = createPresentationRuntime({ deadlineMs: 100 });
  runtime.observeInputHighWater({ seq: 2, at: 0, generation: 3 });
  runtime.notePresented({ throughInputSeq: 2, generation: 2 });
  assert.equal(runtime.snapshot().stages.presented, 0);
  assert.deepEqual(runtime.decision(101), { action: 'recover', reason: 'output_transport_stall' });
});

test('starting a new generation clears old obligations and stage truth', () => {
  const runtime = createPresentationRuntime({ deadlineMs: 100 });
  runtime.observeInputHighWater({ seq: 2, at: 0, generation: 1 });
  runtime.noteReceived({ throughInputSeq: 2, generation: 1 });
  runtime.startGeneration(2);
  assert.deepEqual(runtime.snapshot(), {
    generation: 2,
    stages: { received: 0, parsed: 0, rendered: 0, presented: 0 },
    obligation: null,
  });
});

test('presentation runtime is absent from the synchronous terminal input function', () => {
  const start = html.indexOf('function _forwardTerminalInput(');
  const end = html.indexOf('function _terminalObserveForwardedInput(', start);
  const source = html.slice(start, end);
  assert.doesNotMatch(source, /TerminalPresentationRuntime|_terminalPresentation/);
});

test('presentation stages are wired from output, parser, render, and qualified paint hooks', () => {
  const onOutput = functionBlock('onOutput', 'onTerminalFrameHeartbeat');
  const rawWrite = functionBlock('_terminalRawWriteTracked', '_terminalWriteTrackedAsync');
  const createStart = html.indexOf('function createTerminal(');
  const createEnd = html.indexOf('// --- Prompt Navigation', createStart);
  const createTerminal = html.slice(createStart, createEnd);
  assert.match(onOutput, /_terminalPresentationIntegration\.noteReceived\(s, msg\)/);
  assert.ok(html.includes('_terminalPresentationIntegration.noteReceived(s, msg);'));
  assert.match(rawWrite, /_terminalPresentationIntegration\.noteParsed\(s\)/);
  assert.match(createTerminal, /_terminalPresentationIntegration\.noteRendered\(sessionEntry\)/);
  assert.match(createTerminal, /_terminalPresentationIntegration\.scheduleQualification\(sessionEntry, id\)/);
});

test('render and qualification hot paths avoid snapshot allocation and layout reads', () => {
  const rendered = sourceFunctionBlock(integration, 'noteRendered', 'scheduleQualification');
  const schedule = sourceFunctionBlock(integration, 'scheduleQualification', 'qualify');
  const qualify = sourceFunctionBlock(integration, 'qualify', 'rebuild');
  assert.doesNotMatch(rendered, /snapshot\(/);
  assert.match(rendered, /noteRenderedThroughParsed/);
  assert.match(schedule, /hasObligation\(\)/);
  assert.doesNotMatch(schedule, /snapshot\(/);
  assert.doesNotMatch(qualify, /getBoundingClientRect|offsetWidth|offsetHeight/);
  assert.match(qualify, /notePresentedThroughRendered/);
});

test('presentation recovery runs from the existing readiness registry, not a new interval', () => {
  assert.match(
    html,
    /_readinessSweepRegistry\.register\('terminal-presentation-runtime', \{ run: now => _terminalPresentationIntegration\.sweep\(now\) \}\)/,
  );
  const sweep = sourceFunctionBlock(integration, 'sweep', 'return');  assert.match(sweep, /observePendingInput[(]session, now[)]/);  assert.match(integration, /deps[.]isDocumentHidden[(][)]/);  assert.match(sweep, /runtime[.]decision[(]now[)]/);  assert.match(sweep, /applyRecovery[(]session, decision[.]reason[)]/);
  assert.doesNotMatch(sweep, /setInterval|setTimeout/);
});

function functionBlock(name, nextName) {
  const start = html.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  const end = html.indexOf(`function ${nextName}(`, start);
  return html.slice(start, end > start ? end : start + 20000);
}

function sourceFunctionBlock(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  const end = source.indexOf(`function ${nextName}(`, start);
  return source.slice(start, end > start ? end : start + 20000);
}
