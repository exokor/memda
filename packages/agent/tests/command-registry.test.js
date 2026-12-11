const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const { CommandRegistry } = require('../tools/command-registry');

describe('CommandRegistry', () => {
  let registry;

  beforeEach(() => {
    registry = new CommandRegistry();
  });

  describe('parse', () => {
    it('should parse /command with no args', () => {
      const result = CommandRegistry.parse('/review');
      assert.deepStrictEqual(result, { command: 'review', args: '', prefix: '/' });
    });

    it('should parse /command with args', () => {
      const result = CommandRegistry.parse('/fix broken login form');
      assert.deepStrictEqual(result, { command: 'fix', args: 'broken login form', prefix: '/' });
    });

    it('should parse $command with args', () => {
      const result = CommandRegistry.parse('$focus-mode inspect the repo');
      assert.deepStrictEqual(result, { command: 'focus-mode', args: 'inspect the repo', prefix: '$' });
    });

    it('should return null for non-command text', () => {
      assert.strictEqual(CommandRegistry.parse('hello world'), null);
      assert.strictEqual(CommandRegistry.parse(''), null);
      assert.strictEqual(CommandRegistry.parse(null), null);
      assert.strictEqual(CommandRegistry.parse('/'), null);
    });

    it('should normalize command to lowercase', () => {
      const result = CommandRegistry.parse('/REVIEW');
      assert.deepStrictEqual(result, { command: 'review', args: '', prefix: '/' });
    });

    it('should handle leading/trailing whitespace', () => {
      const result = CommandRegistry.parse('  /test src/  ');
      assert.deepStrictEqual(result, { command: 'test', args: 'src/', prefix: '/' });
    });
  });

  describe('register / get / list', () => {
    it('should register and retrieve a command', () => {
      registry.register('greet', {
        description: 'Say hello',
        handler: async () => ({ reply: 'Hello!' }),
      });

      const cmd = registry.get('greet');
      assert.ok(cmd);
      assert.strictEqual(cmd.name, 'greet');
      assert.strictEqual(cmd.description, 'Say hello');
      assert.strictEqual(cmd.source, 'custom');
    });

    it('should list all commands', () => {
      registry.register('a', { handler: async () => {} });
      registry.register('b', { handler: async () => {}, description: 'B cmd' });

      const list = registry.list();
      assert.strictEqual(list.length, 2);
      assert.ok(list.find(c => c.name === 'a'));
      assert.ok(list.find(c => c.name === 'b'));
    });

    it('should throw on invalid registration', () => {
      assert.throws(() => registry.register('', { handler: () => {} }), /name is required/);
      assert.throws(() => registry.register('x', {}), /handler is required/);
      assert.throws(() => registry.register('x', { handler: 'notfn' }), /handler is required/);
    });

    it('should unregister a command', () => {
      registry.register('temp', { handler: async () => {} });
      assert.strictEqual(registry.unregister('temp'), true);
      assert.strictEqual(registry.get('temp'), undefined);
      assert.strictEqual(registry.unregister('temp'), false);
    });

    it('should be case-insensitive', () => {
      registry.register('Hello', { handler: async () => ({}) });
      assert.ok(registry.get('hello'));
      assert.ok(registry.get('HELLO'));
    });
  });

  describe('execute', () => {
    it('should execute a registered command', async () => {
      registry.register('ping', {
        handler: async () => ({ reply: 'pong' }),
      });

      const result = await registry.execute('/ping');
      assert.strictEqual(result.handled, true);
      assert.strictEqual(result.command, 'ping');
      assert.strictEqual(result.reply, 'pong');
    });

    it('should pass args and context to handler', async () => {
      let received = {};
      registry.register('echo', {
        handler: async (args, ctx) => {
          received = { args, ctx };
          return { reply: args };
        },
      });

      await registry.execute('/echo hello world', { cwd: '/tmp' });
      assert.strictEqual(received.args, 'hello world');
      assert.strictEqual(received.ctx.cwd, '/tmp');
    });

    it('should return handled:false for non-command input', async () => {
      const result = await registry.execute('not a command');
      assert.strictEqual(result.handled, false);
    });

    it('should return handled:false for unknown command', async () => {
      const result = await registry.execute('/unknown');
      assert.strictEqual(result.handled, false);
      assert.strictEqual(result.command, 'unknown');
    });

    it('should catch handler errors gracefully', async () => {
      registry.register('boom', {
        handler: async () => { throw new Error('kaboom'); },
      });

      const result = await registry.execute('/boom');
      assert.strictEqual(result.handled, true);
      assert.ok(result.reply.includes('kaboom'));
    });
  });

  describe('registerBuiltins', () => {
    it('should register review, fix, test, and compact commands', () => {
      registry.registerBuiltins();
      assert.ok(registry.get('review'));
      assert.ok(registry.get('fix'));
      assert.ok(registry.get('test'));
      assert.ok(registry.get('compact'));
      assert.strictEqual(registry.list().length, 4);
    });

    it('/review should return no-changes message when diff is empty', async () => {
      const fakeOrchestrator = { getGitDiff: async () => '' };
      registry.registerBuiltins({ codingOrchestrator: fakeOrchestrator });
      const result = await registry.execute('/review');
      assert.ok(result.reply.includes('No uncommitted changes'));
    });

    it('/fix should require description', async () => {
      registry.registerBuiltins();
      const result = await registry.execute('/fix');
      assert.ok(result.reply.includes('Usage'));
    });

    it('/fix should return coming soon message', async () => {
      registry.registerBuiltins();
      const result = await registry.execute('/fix broken button');
      assert.ok(result.reply.includes('Coming soon'));
    });
  });

  describe('registerSkills', () => {
    it('should register /skill command', () => {
      registry.registerSkills(() => null, () => '');
      assert.ok(registry.get('skill'));
    });

    it('/skill should require name', async () => {
      registry.registerSkills(() => null, () => '');
      const result = await registry.execute('/skill');
      assert.ok(result.reply.includes('Usage'));
    });

    it('/skill should report not found', async () => {
      registry.registerSkills(() => null, () => '');
      const result = await registry.execute('/skill nonexistent');
      assert.ok(result.reply.includes('not found'));
    });

    it('/skill should execute script skills', async () => {
      const findSkill = (name) => name === 'test-skill' ? { name: 'Test', execution: 'script' } : null;
      const executeSkill = async () => 'skill output';
      registry.registerSkills(findSkill, executeSkill);

      const result = await registry.execute('/skill test-skill');
      assert.ok(result.reply.includes('skill output'));
    });

    it('direct /skill-name should execute a matching script skill without overriding builtins', async () => {
      const findSkill = (name) => name === 'test-skill' ? { name: 'Test', execution: 'script' } : null;
      const calls = [];
      registry.registerBuiltins({ codingOrchestrator: { getGitDiff: async () => '' } });
      registry.registerSkills(findSkill, async (taskId, task) => {
        calls.push({ taskId, task });
        return 'direct skill output';
      });

      const direct = await registry.execute('/test-skill with args');
      assert.equal(direct.handled, true);
      assert.equal(direct.command, 'test-skill');
      assert.match(direct.reply, /direct skill output/);
      assert.equal(calls[0].task.skill, 'test-skill');
      assert.deepEqual(calls[0].task.args, 'with args');

      const builtin = await registry.execute('/review');
      assert.equal(builtin.handled, true);
      assert.equal(builtin.command, 'review');
      assert.match(builtin.reply, /No uncommitted changes/);
      assert.equal(calls.length, 1);
    });

    it('direct $skill-name should execute a matching script skill', async () => {
      const findSkill = (name) => name === 'test-skill' ? { name: 'Test', execution: 'script' } : null;
      registry.registerSkills(findSkill, async () => 'dollar skill output');

      const result = await registry.execute('$test-skill with args');
      assert.equal(result.handled, true);
      assert.equal(result.command, 'test-skill');
      assert.match(result.reply, /dollar skill output/);
    });

    it('direct skill execution passes prefix-specific agent intent to the resolver', async () => {
      const seen = [];
      registry.registerSkills((name, context) => {
        seen.push({ name, agentType: context.agentType, prefix: context.prefix });
        return { name, execution: 'script' };
      }, async () => 'ok');

      await registry.execute('/shared-skill');
      await registry.execute('$shared-skill');

      assert.deepEqual(seen, [
        { name: 'shared-skill', agentType: 'claude', prefix: '/' },
        { name: 'shared-skill', agentType: 'codex', prefix: '$' },
      ]);
    });

    it('direct instruction skills should fall through to chat capability loading', async () => {
      const findSkill = (name) => name === 'focus-mode' ? { name: 'focus-mode', execution: 'agent' } : null;
      registry.registerSkills(findSkill, async () => 'should not run');

      const result = await registry.execute('/focus-mode inspect the repo');

      assert.equal(result.handled, false);
      assert.equal(result.command, 'focus-mode');
    });
  });

  describe('clear', () => {
    it('should remove all commands', () => {
      registry.register('a', { handler: async () => {} });
      registry.register('b', { handler: async () => {} });
      registry.clear();
      assert.strictEqual(registry.list().length, 0);
    });
  });
});
