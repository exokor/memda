/**
 * Main app logic - initializes UI based on auth state.
 */

(function () {
  function updateNav() {
    const loginLink = document.getElementById('nav-login');
    const logoutLink = document.getElementById('nav-logout');

    if (Auth.isLoggedIn()) {
      if (loginLink) loginLink.style.display = 'none';
      if (logoutLink) logoutLink.style.display = 'inline';
    } else {
      if (loginLink) loginLink.style.display = 'inline';
      if (logoutLink) logoutLink.style.display = 'none';
    }
  }

  async function initHome() {
    updateNav();

    // Load items
    const itemsList = document.getElementById('items-list');
    if (itemsList) {
      const items = await Items.loadAll();
      Items.render(items, itemsList);
    }

    // Show item form if logged in
    const itemForm = document.getElementById('item-form');
    if (itemForm && Auth.isLoggedIn()) {
      itemForm.style.display = 'block';
    }

    // Add item handler
    const btnAdd = document.getElementById('btn-add-item');
    if (btnAdd) {
      btnAdd.addEventListener('click', async () => {
        const name = document.getElementById('item-name').value;
        const description = document.getElementById('item-description').value;
        const price = document.getElementById('item-price').value;

        if (!name) return;

        const result = await Items.create(name, description, price);
        if (result.ok) {
          document.getElementById('item-name').value = '';
          document.getElementById('item-description').value = '';
          document.getElementById('item-price').value = '';
          const items = await Items.loadAll();
          Items.render(items, itemsList);
        }
      });
    }

    // Show users section if logged in
    const usersSection = document.getElementById('users-section');
    if (usersSection && Auth.isLoggedIn()) {
      usersSection.style.display = 'block';
      const users = await Users.loadAll();
      Users.render(users, document.getElementById('users-list'));
    }

    // Logout handler
    const logoutLink = document.getElementById('nav-logout');
    if (logoutLink) {
      logoutLink.addEventListener('click', async (e) => {
        e.preventDefault();
        await Auth.logout();
        window.location.reload();
      });
    }
  }

  function initLogin() {
    updateNav();

    const loginForm = document.getElementById('login-form');
    if (loginForm) {
      loginForm.addEventListener('submit', async () => {
        const username = document.getElementById('login-username').value;
        const password = document.getElementById('login-password').value;
        const errorEl = document.getElementById('login-error');

        const result = await Auth.login(username, password);
        if (result.ok) {
          window.location.href = '/';
        } else {
          errorEl.textContent = result.data.error || 'Login failed';
        }
      });
    }

    const registerForm = document.getElementById('register-form');
    if (registerForm) {
      registerForm.addEventListener('submit', async () => {
        const username = document.getElementById('reg-username').value;
        const password = document.getElementById('reg-password').value;
        const email = document.getElementById('reg-email').value;
        const errorEl = document.getElementById('register-error');
        const successEl = document.getElementById('register-success');

        const result = await Auth.register(username, password, email);
        if (result.ok) {
          successEl.textContent = 'Registered! You can now log in.';
          errorEl.textContent = '';
        } else {
          errorEl.textContent = result.data.error || 'Registration failed';
          successEl.textContent = '';
        }
      });
    }
  }

  // Initialize based on page
  if (document.getElementById('login-form')) {
    initLogin();
  } else {
    initHome();
  }
})();
