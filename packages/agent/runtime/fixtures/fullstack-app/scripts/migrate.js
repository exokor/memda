/**
 * Create the initial data file with empty collections.
 */

const fs = require('fs');
const config = require('../config/default');

const initialData = {
  users: [],
  items: [],
  tokens: {},
};

if (fs.existsSync(config.dbPath)) {
  console.log(`Database already exists at ${config.dbPath}`);
  console.log('Use --force to overwrite');
  if (!process.argv.includes('--force')) {
    process.exit(0);
  }
}

fs.writeFileSync(config.dbPath, JSON.stringify(initialData, null, 2));
console.log(`Database created at ${config.dbPath}`);
