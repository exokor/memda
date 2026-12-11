'use strict';
const S = require('../state');


function getMcpGatewayClient() {
  if (!S.shared) S.shared = new S.McpGatewayClient();
  return S.shared;
}
exports.getMcpGatewayClient = getMcpGatewayClient;
