'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveVerificationLadder } = require('../coding/verification-ladder');
const { InstructionService } = require('../coding/instruction-service');

// This gate exists because the first implementation was shaped around the one
// repository it was written in: the environment-vs-verification test literally
// matched `tools/dev.sh`, and the runner allowlist was JS-only, so a Ruby, Python
// or JVM project looked like it declared no verification at all. A rule that
// only works in its home repo is not a rule.
function classify(command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-portability-'));
  const root = fs.realpathSync(dir);
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), '//x');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), `# G\n\n## Testing\n\n- run \`${command}\`\n`);
    const ladder = resolveVerificationLadder({
      root,
      changedFiles: ['src/a.js'],
      instructionService: new InstructionService({ projectRoot: root }),
      config: { logger: { warn() {} } },
    });
    const rung = ladder.rungs.find((r) => r.command === command);
    return rung ? rung.rung : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('verification commands resolve across ecosystems, not just JS', () => {
  for (const command of [
    'npm test', 'pnpm test', 'bun test',
    'pytest -q', 'poetry run pytest', 'uv run pytest', 'tox -e py311',
    'bundle exec rspec', 'rake test',
    'cargo test', 'go test ./...', 'zig build test',
    'mvn verify', 'sbt test', './gradlew test', './mvnw verify',
    'dotnet test', 'swift test', 'mix test', 'composer test',
    'make test', 'just test', 'bazel test //...',
    './scripts/ci.sh --fast',
  ]) {
    assert.equal(classify(command), 'R0', `${command} must resolve as a declared verification command`);
  }
});

test('environment startup is classified R2 across ecosystems, not by one repo filename', () => {
  for (const command of [
    'bash tools/dev.sh --fresh', 'npm run dev', 'yarn serve', 'make server',
    'docker compose up -d', 'docker-compose up', 'npx vite preview', 'npm run watch',
  ]) {
    assert.equal(classify(command), 'R2', `${command} starts a system; it cannot adjudicate a change`);
  }
});

test('prose fragments and bare paths never become commands', () => {
  for (const junk of ['catch', 'journal_mode', 'process.env', '--test-force-exit', './src/foo.js', '/* expected: x */']) {
    assert.equal(classify(junk), null, `${junk} must never be treated as a verification command`);
  }
});
