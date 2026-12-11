'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('in-app prompt send menu has searchable, bounded session picker', () => {
  const html = read('public/index.html');
  const css = read('public/css/prompts.css');
  const js = read('public/js/prompts.js');

  assert.match(html, /id="pe-send-session-search"/);
  assert.match(html, /oninput="PE\.refreshActiveSessionsList\(\)"/);
  assert.match(html, /onkeydown="PE\.onSendSessionSearchKeydown\(event\)"/);
  assert.match(html, /id="pe-send-session-count"/);
  assert.match(html, /class="send-dropdown-session-list"\s+id="pe-send-active-sessions"/);

  assert.match(css, /\.send-dropdown\.open\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /\.send-dropdown-section\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(css, /\.send-dropdown-session-section\s*\{[^}]*min-height:\s*0/s);
  assert.match(css, /\.send-dropdown-session-list\s*\{[^}]*flex:\s*1 1 auto/s);
  assert.match(css, /\.send-dropdown-session-list\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.send-dropdown-session-list\s*\{[^}]*max-height:\s*none/s);
  assert.match(css, /\.send-dropdown-search:focus\s*\{/);
  assert.match(css, /\.send-dropdown-item:focus-visible\s*\{/);

  assert.match(js, /function _buildSendSessionItem\(s, onSend\)/);
  assert.match(js, /function onSendSessionSearchKeydown\(event\)/);
  assert.match(js, /document\.getElementById\('pe-send-session-search'\)\?\.focus\(\)/);
  assert.doesNotMatch(js, /peState\.activeSessions\.map\(s => `\s*<button/s);
});

test('standalone prompt page mirrors searchable send-to-session UX', () => {
  const html = read('public/prompts.html');

  assert.match(html, /id="send-session-search"/);
  assert.match(html, /oninput="refreshActiveSessionsList\(\)"/);
  assert.match(html, /onkeydown="onSendSessionSearchKeydown\(event\)"/);
  assert.match(html, /id="send-session-count"/);
  assert.match(html, /class="send-dropdown-session-list"\s+id="send-active-sessions"/);
  assert.match(html, /\.send-dropdown\.open\s*\{[^}]*display:\s*flex/s);
  assert.match(html, /\.send-dropdown-section\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(html, /\.send-dropdown-session-section\s*\{[^}]*min-height:\s*0/s);
  assert.match(html, /\.send-dropdown-session-list\s*\{[^}]*flex:\s*1 1 auto/s);
  assert.match(html, /\.send-dropdown-session-list\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(html, /\.send-dropdown-session-list\s*\{[^}]*max-height:\s*none/s);
  assert.match(html, /function buildSendSessionItem\(s, onSend\)/);
  assert.match(html, /function onSendSessionSearchKeydown\(event\)/);
  assert.match(html, /document\.getElementById\('send-session-search'\)\?\.focus\(\)/);
  assert.doesNotMatch(html, /state\.activeSessions\.map\(s => `\s*<button/s);
});
