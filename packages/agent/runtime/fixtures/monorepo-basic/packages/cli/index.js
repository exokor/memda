#!/usr/bin/env node
'use strict';

const { listCommand, addCommand, validateCommand } = require('./commands');
const { formatJson } = require('./output');

function printUsage() {
  console.log(`Usage:
  monorepo-cli list [--format=json|table]
  monorepo-cli add <title>
  monorepo-cli validate <email|url> <value>`);
}

function main(args) {
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return 0;
  }

  switch (command) {
    case 'list': {
      const formatFlag = args.find((a) => a.startsWith('--format='));
      const format = formatFlag ? formatFlag.split('=')[1] : 'table';
      console.log(listCommand({ format }));
      return 0;
    }
    case 'add': {
      const title = args.slice(1).join(' ');
      const result = addCommand(title);
      if (result.error) {
        console.error(`Error: ${result.error}`);
        return 1;
      }
      console.log(`Created: ${formatJson(result.item)}`);
      return 0;
    }
    case 'validate': {
      const type = args[1];
      const value = args[2];
      if (!type || !value) {
        console.error('Usage: monorepo-cli validate <email|url> <value>');
        return 1;
      }
      const result = validateCommand(type, value);
      console.log(`${result.type} "${result.value}": ${result.valid ? 'VALID' : 'INVALID'}`);
      return result.valid ? 0 : 1;
    }
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      return 1;
  }
}

if (require.main === module) {
  const exitCode = main(process.argv.slice(2));
  process.exit(exitCode);
}

module.exports = { main };
