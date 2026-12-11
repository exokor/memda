'use strict';

const { validateEmail, slugify } = require('../shared');
const { getUsers, getUserById, addUser, getItems, getItemById, addItem } = require('./data');
const { parseBody } = require('./middleware');

function json(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function handleUsers(req, res) {
  if (req.method === 'GET') {
    return json(res, 200, { users: getUsers() });
  }
  if (req.method === 'POST') {
    const body = await parseBody(req);
    if (!body.name || !body.email) {
      return json(res, 400, { error: 'name and email are required' });
    }
    if (!validateEmail(body.email)) {
      return json(res, 400, { error: 'Invalid email address' });
    }
    const user = addUser(body.name, body.email);
    return json(res, 201, { user });
  }
  json(res, 405, { error: 'Method not allowed' });
}

async function handleUserById(req, res, id) {
  if (req.method !== 'GET') {
    return json(res, 405, { error: 'Method not allowed' });
  }
  const user = getUserById(id);
  if (!user) return json(res, 404, { error: 'User not found' });
  json(res, 200, { user });
}

async function handleItems(req, res) {
  if (req.method === 'GET') {
    return json(res, 200, { items: getItems() });
  }
  if (req.method === 'POST') {
    const body = await parseBody(req);
    if (!body.title || !body.ownerId) {
      return json(res, 400, { error: 'title and ownerId are required' });
    }
    const slug = slugify(body.title);
    const item = addItem(body.title, slug, body.ownerId);
    return json(res, 201, { item });
  }
  json(res, 405, { error: 'Method not allowed' });
}

async function handleItemById(req, res, id) {
  if (req.method !== 'GET') {
    return json(res, 405, { error: 'Method not allowed' });
  }
  const item = getItemById(id);
  if (!item) return json(res, 404, { error: 'Item not found' });
  json(res, 200, { item });
}

module.exports = { handleUsers, handleUserById, handleItems, handleItemById, json };
