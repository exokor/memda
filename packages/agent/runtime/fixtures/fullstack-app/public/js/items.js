/**
 * Item list/create UI logic.
 * Note: This is a test fixture. In production, use DOMPurify or safe DOM methods.
 */

const Items = {
  async loadAll() {
    const res = await fetch('/api/items');
    return res.json();
  },

  async create(name, description, price) {
    const res = await fetch('/api/items', {
      method: 'POST',
      headers: Auth.getHeaders(),
      body: JSON.stringify({ name, description, price: parseFloat(price) || 0 }),
    });
    return { ok: res.ok, data: await res.json() };
  },

  async remove(id) {
    const res = await fetch(`/api/items/${id}`, {
      method: 'DELETE',
      headers: Auth.getHeaders(),
    });
    return { ok: res.ok, data: await res.json() };
  },

  renderCard(item, container) {
    const card = document.createElement('div');
    card.className = 'item-card';
    card.dataset.id = item.id;

    const info = document.createElement('div');
    const h4 = document.createElement('h4');
    h4.textContent = item.name;
    const desc = document.createElement('p');
    desc.textContent = item.description;
    const price = document.createElement('span');
    price.className = 'price';
    price.textContent = '$' + (item.price || 0).toFixed(2);
    info.appendChild(h4);
    info.appendChild(desc);
    info.appendChild(price);
    card.appendChild(info);

    if (Auth.isLoggedIn()) {
      const actions = document.createElement('div');
      actions.className = 'actions';
      const btn = document.createElement('button');
      btn.className = 'danger';
      btn.textContent = 'Delete';
      btn.addEventListener('click', () => Items.handleDelete(item.id));
      actions.appendChild(btn);
      card.appendChild(actions);
    }

    container.appendChild(card);
  },

  render(items, container) {
    if (!container) return;
    container.textContent = '';
    if (items.length === 0) {
      const p = document.createElement('p');
      p.textContent = 'No items yet.';
      container.appendChild(p);
      return;
    }
    items.forEach(item => Items.renderCard(item, container));
  },

  async handleDelete(id) {
    const result = await this.remove(id);
    if (result.ok) {
      const items = await this.loadAll();
      this.render(items, document.getElementById('items-list'));
    }
  },
};
