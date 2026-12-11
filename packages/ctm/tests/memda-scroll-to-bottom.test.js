'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');


function loadScrollToBottom(requestAnimationFrame) {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const functionSource = extractFunctionSource(source, 'scrollToBottom', { kind: 'function' }).text;
  // scrollToBottom schedules its follow frame through requestOwnerFrame (core/frame-slot.js).
  const frameSlot = fs.readFileSync(path.join(__dirname, '../public/js/core/frame-slot.js'), 'utf8');
  return vm.runInNewContext(`${frameSlot}\n(${functionSource})`, { requestAnimationFrame });
}

test('a stale follow-bottom animation frame does not override an intervening scroll', () => {
  const frames = [];
  const scrollToBottom = loadScrollToBottom((callback) => frames.push(callback));
  const area = { scrollHeight: 2000, clientHeight: 200, scrollTop: 0 };

  scrollToBottom(area);
  assert.equal(area.scrollTop, 2000);
  assert.equal(frames.length, 1);

  area.scrollTop = 0;
  area.scrollHeight = 2100;
  frames[0]();

  assert.equal(area.scrollTop, 0);
});
