'use strict';

const ALLOWED_TEST_COMMAND_PATTERNS = [
  /^npm test(?:\s+--\s*[\w./:= -]+)?$/,
  /^npm run (?:test|test:[\w:-]+|typecheck|lint)(?:\s+--\s*[\w./:= -]+)?$/,
  /^pnpm test(?:\s+--\s*[\w./:= -]+)?$/,
  /^pnpm run (?:test|test:[\w:-]+|typecheck|lint)(?:\s+--\s*[\w./:= -]+)?$/,
  /^yarn test(?:\s+[\w./:= -]+)?$/,
  /^bun test(?:\s+[\w./:= -]+)?$/,
  /^node test\.js$/,
  /^node --test(?:\s+[\w./-]+)*$/,
  /^pytest(?:\s+[\w./:-]+)*$/,
  /^python -m pytest(?:\s+[\w./:-]+)*$/,
  /^make test$/,
  /^tsc --noEmit(?:\s+--[\w:-]+(?:[= ]\S+)?)?$/,
  /^npx tsc --noEmit(?:\s+--[\w:-]+(?:[= ]\S+)?)?$/,
  /^go test(?:\s+(?:\.|\.\/\.\.\.|[\w./-]+))*$/,
  /^cargo test(?:\s+[\w./:-]+)*$/,
];

function normalizeTestCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

function testCommandAllowed(command) {
  const normalized = normalizeTestCommand(command);
  return Boolean(normalized) && ALLOWED_TEST_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized));
}

module.exports = {
  ALLOWED_TEST_COMMAND_PATTERNS,
  normalizeTestCommand,
  testCommandAllowed,
};
