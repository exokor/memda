/**
 * Auth token management.
 * Stores token in localStorage, provides helpers for API calls.
 */

const Auth = {
  TOKEN_KEY: 'auth_token',
  USER_ID_KEY: 'auth_user_id',

  getToken() {
    return localStorage.getItem(this.TOKEN_KEY);
  },

  setToken(token, userId) {
    localStorage.setItem(this.TOKEN_KEY, token);
    localStorage.setItem(this.USER_ID_KEY, userId);
  },

  clearToken() {
    localStorage.removeItem(this.TOKEN_KEY);
    localStorage.removeItem(this.USER_ID_KEY);
  },

  isLoggedIn() {
    return !!this.getToken();
  },

  getUserId() {
    return localStorage.getItem(this.USER_ID_KEY);
  },

  getHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const token = this.getToken();
    if (token) {
      headers['x-auth-token'] = token;
    }
    return headers;
  },

  async login(username, password) {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (res.ok) {
      this.setToken(data.token, data.userId);
    }
    return { ok: res.ok, data };
  },

  async register(username, password, email) {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, email }),
    });
    const data = await res.json();
    return { ok: res.ok, data };
  },

  async logout() {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: this.getHeaders(),
    });
    this.clearToken();
  },
};
