/**
 * Seed sample data into the database.
 */

const crypto = require('crypto');
const JsonDB = require('../server/db');
const config = require('../config/default');

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

const db = new JsonDB(config.dbPath);

// Create sample users
const alice = db.create('users', {
  username: 'alice',
  passwordHash: hashPassword('password123'),
  email: 'alice@example.com',
  role: 'admin',
});

const bob = db.create('users', {
  username: 'bob',
  passwordHash: hashPassword('password456'),
  email: 'bob@example.com',
  role: 'user',
});

console.log(`Created users: ${alice.username}, ${bob.username}`);

// Create sample items
const items = [
  { name: 'Widget A', description: 'A useful widget', price: 9.99, ownerId: alice.id },
  { name: 'Widget B', description: 'Another widget', price: 19.99, ownerId: alice.id },
  { name: 'Gadget X', description: 'A fancy gadget', price: 29.99, ownerId: bob.id },
  { name: 'Gadget Y', description: 'A premium gadget', price: 49.99, ownerId: bob.id },
  { name: 'Tool Z', description: 'An essential tool', price: 14.99, ownerId: bob.id },
];

for (const item of items) {
  db.create('items', item);
}

console.log(`Created ${items.length} items`);
console.log('Seed complete.');
