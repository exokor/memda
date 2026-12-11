'use strict';
const fs = require('fs');
const store = require('./store.js');
const CONFIG = { retries: 3, label: 'basic' };
const LIMIT = 10;
let activeCount = 0;
let running = false;
const { host, port } = parseArgs();
startServer();

function parseArgs() {
  return { host: 'localhost', port: 8080 };
}

function startServer() {
  activeCount = activeCount + 1;
  running = true;
  store.open(host, port);
  return handleRequest(LIMIT);
}

function handleRequest(count) {
  if (count > CONFIG.retries) return escalate(count);
  return count;
}

function escalate(value) {
  return typeof running === 'boolean' ? value : 0;
}

module.exports = { startServer, store };
