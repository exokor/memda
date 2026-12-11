'use strict';

const { runIsolatedHttpHandler } = require('../lib/isolated-http-handler');
const { handleModelAdminApi } = require('./model-admin');

function runModelAdminRequest(payload) {
  return runIsolatedHttpHandler(handleModelAdminApi, payload);
}

module.exports = { runModelAdminRequest };
