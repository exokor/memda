'use strict';

/** In-memory data store */
const store = {
  users: [
    { id: 1, name: 'Alice', email: 'alice@example.com' },
    { id: 2, name: 'Bob', email: 'bob@test.org' },
  ],
  items: [
    { id: 1, title: 'Widget', slug: 'widget', ownerId: 1 },
    { id: 2, title: 'Gadget', slug: 'gadget', ownerId: 2 },
  ],
  _nextUserId: 3,
  _nextItemId: 3,
};

function getUsers() {
  return store.users;
}

function getUserById(id) {
  return store.users.find((u) => u.id === id) || null;
}

function addUser(name, email) {
  const user = { id: store._nextUserId++, name, email };
  store.users.push(user);
  return user;
}

function getItems() {
  return store.items;
}

function getItemById(id) {
  return store.items.find((i) => i.id === id) || null;
}

function addItem(title, slug, ownerId) {
  const item = { id: store._nextItemId++, title, slug, ownerId };
  store.items.push(item);
  return item;
}

function resetStore() {
  store.users = [
    { id: 1, name: 'Alice', email: 'alice@example.com' },
    { id: 2, name: 'Bob', email: 'bob@test.org' },
  ];
  store.items = [
    { id: 1, title: 'Widget', slug: 'widget', ownerId: 1 },
    { id: 2, title: 'Gadget', slug: 'gadget', ownerId: 2 },
  ];
  store._nextUserId = 3;
  store._nextItemId = 3;
}

module.exports = { getUsers, getUserById, addUser, getItems, getItemById, addItem, resetStore };
