/**
 * User list UI logic.
 * Note: This is a test fixture. In production, use DOMPurify or safe DOM methods.
 */

const Users = {
  async loadAll() {
    const res = await fetch('/api/users', {
      headers: Auth.getHeaders(),
    });
    if (!res.ok) return [];
    return res.json();
  },

  renderCard(user, container) {
    const card = document.createElement('div');
    card.className = 'user-card';
    card.dataset.id = user.id;

    const info = document.createElement('div');
    const h4 = document.createElement('h4');
    h4.textContent = user.username;
    const email = document.createElement('p');
    email.textContent = user.email || 'No email';
    const role = document.createElement('small');
    role.textContent = 'Role: ' + user.role;
    info.appendChild(h4);
    info.appendChild(email);
    info.appendChild(role);
    card.appendChild(info);

    container.appendChild(card);
  },

  render(users, container) {
    if (!container) return;
    container.textContent = '';
    if (users.length === 0) {
      const p = document.createElement('p');
      p.textContent = 'No users found.';
      container.appendChild(p);
      return;
    }
    users.forEach(user => Users.renderCard(user, container));
  },
};
