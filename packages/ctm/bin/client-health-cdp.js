#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { URL } = require('node:url');

function argument(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

if (!process.argv.includes('--diagnostic')) {
  console.error('Refusing to launch: pass --diagnostic explicitly.');
  process.exit(2);
}

const targetArgument = argument('--url');
if (!targetArgument) {
  console.error('Refusing to launch: pass --url explicitly.');
  process.exit(2);
}
const targetUrl = new URL(targetArgument);
if (!['localhost', '127.0.0.1', '::1'].includes(targetUrl.hostname)) {
  console.error('Refusing to inspect a non-loopback URL.');
  process.exit(2);
}

const durationMs = Math.max(5_000, Math.min(60 * 60_000, Number(argument('--duration-ms', '300000')) || 300_000));
const outputPath = argument('--output');
const output = outputPath ? fs.createWriteStream(outputPath, { flags: 'a', mode: 0o600 }) : process.stdout;
const puppeteer = require('puppeteer');

function emit(type, data = {}) {
  output.write(`${JSON.stringify({ at: Date.now(), type, ...data })}\n`);
}

async function run() {
  const browser = await puppeteer.launch({
    headless: process.argv.includes('--headless'),
    args: ['--enable-precise-memory-info'],
  });
  const page = await browser.newPage();
  const pageSession = await page.createCDPSession();
  const browserSession = await browser.target().createCDPSession();
  await Promise.all([
    pageSession.send('Page.enable'),
    pageSession.send('Performance.enable'),
    browserSession.send('Target.setDiscoverTargets', { discover: true }),
  ]);
  pageSession.on('Inspector.targetCrashed', event => emit('renderer-crashed', {
    status: String(event?.status || ''),
    errorCode: Number(event?.errorCode || 0),
  }));
  pageSession.on('Inspector.detached', event => emit('renderer-detached', { reason: String(event?.reason || '') }));
  browserSession.on('Target.targetCrashed', event => emit('target-crashed', {
    targetId: String(event?.targetId || ''),
    status: String(event?.status || ''),
    errorCode: Number(event?.errorCode || 0),
  }));
  page.on('close', () => emit('page-closed'));
  page.on('error', error => emit('page-error', { name: String(error?.name || 'Error') }));

  await page.goto(targetUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  emit('attached', { browserPid: Number(browser.process()?.pid || 0) });

  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const deadline = Date.now() + durationMs;
  while (!stopped && Date.now() < deadline && !page.isClosed()) {
    try {
      const [metrics, counters, processes] = await Promise.all([
        pageSession.send('Performance.getMetrics'),
        pageSession.send('Memory.getDOMCounters'),
        browserSession.send('SystemInfo.getProcessInfo'),
      ]);
      const wanted = new Set(['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'Documents', 'LayoutCount', 'RecalcStyleCount', 'TaskDuration']);
      const values = Object.fromEntries((metrics.metrics || []).filter(row => wanted.has(row.name)).map(row => [row.name, row.value]));
      emit('sample', {
        metrics: values,
        dom: { documents: counters.documents, nodes: counters.nodes, listeners: counters.jsEventListeners },
        processes: (processes.processInfo || []).map(row => ({ type: row.type, cpuTime: row.cpuTime })),
      });
    } catch (error) {
      emit('sample-error', { name: String(error?.name || 'Error') });
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  await browser.close();
  if (output !== process.stdout) output.end();
}

run().catch(error => {
  emit('fatal', { name: String(error?.name || 'Error') });
  process.exitCode = 1;
});
