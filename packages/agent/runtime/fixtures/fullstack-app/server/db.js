const fs = require('fs');
const crypto = require('crypto');

class JsonDB {
  constructor(filePath) {
    this.filePath = filePath;
    this._ensureFile();
  }

  _ensureFile() {
    if (!fs.existsSync(this.filePath)) {
      fs.writeFileSync(this.filePath, JSON.stringify({ users: [], items: [], tokens: {} }, null, 2));
    }
  }

  _read() {
    const raw = fs.readFileSync(this.filePath, 'utf8');
    return JSON.parse(raw);
  }

  _write(data) {
    fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2));
  }

  // Generic CRUD

  getAll(collection) {
    const data = this._read();
    return data[collection] || [];
  }

  getById(collection, id) {
    const items = this.getAll(collection);
    return items.find(item => item.id === id) || null;
  }

  create(collection, record) {
    const data = this._read();
    if (!data[collection]) data[collection] = [];
    const item = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...record };
    data[collection].push(item);
    this._write(data);
    return item;
  }

  update(collection, id, updates) {
    const data = this._read();
    const items = data[collection] || [];
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    items[index] = { ...items[index], ...updates, updatedAt: new Date().toISOString() };
    data[collection] = items;
    this._write(data);
    return items[index];
  }

  delete(collection, id) {
    const data = this._read();
    const items = data[collection] || [];
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return false;
    items.splice(index, 1);
    data[collection] = items;
    this._write(data);
    return true;
  }

  // Auth helpers

  setToken(token, userId) {
    const data = this._read();
    if (!data.tokens) data.tokens = {};
    data.tokens[token] = userId;
    this._write(data);
  }

  getUserIdByToken(token) {
    const data = this._read();
    return (data.tokens || {})[token] || null;
  }

  removeToken(token) {
    const data = this._read();
    if (data.tokens) {
      delete data.tokens[token];
      this._write(data);
    }
  }

  findUser(username) {
    return this.getAll('users').find(u => u.username === username) || null;
  }

  reset() {
    this._write({ users: [], items: [], tokens: {} });
  }
}

module.exports = JsonDB;
