#!/usr/bin/env node
'use strict';

const args = process.argv.slice(2);
const pkg = require('./package.json');

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(argv[i]);
    }
  }
  return { flags, positional };
}

function showHelp() {
  console.log(`Usage: mycli [command] [options]

Commands:
  echo <text>       Echo the given text back

Options:
  --help            Show this help message
  --version         Show version number`);
}

function main() {
  const { flags, positional } = parseArgs(args);

  if (flags.help) {
    showHelp();
    process.exit(0);
  }

  if (flags.version) {
    console.log(pkg.version);
    process.exit(0);
  }

  const command = positional[0];

  if (!command) {
    showHelp();
    process.exit(0);
  }

  if (command === 'echo') {
    const text = positional.slice(1).join(' ') || flags.text || '';
    if (!text) {
      console.error('Error: echo requires text argument');
      process.exit(1);
    }
    console.log(text);
  } else {
    console.error(`Unknown command: ${command}`);
    console.error('Run "mycli --help" for usage.');
    process.exit(1);
  }
}

// Export for testing
module.exports = { parseArgs, main };

// Run if executed directly
if (require.main === module) {
  main();
}
