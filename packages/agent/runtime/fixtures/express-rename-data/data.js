'use strict';

const users = [
  { id: 1, name: 'Alice', email: 'alice@example.com' },
  { id: 2, name: 'Bob', email: 'bob@example.com' },
];

const items = [
  { id: 1, name: 'Widget', price: 9.99 },
  { id: 2, name: 'Gadget', price: 19.99 },
  { id: 3, name: 'Doohickey', price: 4.99 },
];

const searchData = [
  { id: 1, title: 'Getting Started', relevance: 0.9 },
  { id: 2, title: 'Advanced Guide', relevance: 0.7 },
  { id: 3, title: 'FAQ', relevance: 0.5 },
  { id: 4, title: 'API Reference', relevance: 0.8 },
];

function getData(type) {
  switch (type) {
    case 'users':
      return users;
    case 'items':
      return items;
    case 'search':
      return searchData;
    default:
      return [];
  }
}

module.exports = { getData };
