const API_BASE = (window.WTA && window.WTA.getApiBase()) || 'http://127.0.0.1:5000/api';
const AUTH_KEY = 'wta_auth';

let currentToken = null;
let currentUser = null;

function getAuth() {
  const raw = localStorage.getItem(AUTH_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function setAuth(auth) {
  localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
}

function clearAuth() {
  localStorage.removeItem(AUTH_KEY);
}

async function apiGet(path, token) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, data };
}

async function apiPost(path, token, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, data };
}

function setMessage(id, message, isError = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
}

function getRoleHome(role) {
  if (role === 'system_manager') return 'system-manager.html';
  if (role === 'admin') return 'admin-map.html';
  if (role === 'worker') return 'worker-map.html';
  if (role === 'user') return 'user.html';
  return 'index.html';
}

function bindActions() {
  const profileBtn = document.getElementById('settings-profile-save');
  const passBtn = document.getElementById('settings-pass-save');
  const logoutBtn = document.getElementById('settings-logout-btn');

  profileBtn?.addEventListener('click', async () => {
    const name = document.getElementById('settings-name')?.value?.trim() || '';
    const phone = document.getElementById('settings-phone')?.value?.trim() || '';
    if (!name) {
      setMessage('settings-profile-msg', 'Please enter name.', true);
      return;
    }

    const res = await apiPost('/settings/profile', currentToken, { name, phone });
    if (!res.ok) {
      setMessage('settings-profile-msg', res.data?.error || 'Could not save profile.', true);
      return;
    }

    if (currentUser) {
      currentUser.name = name;
      setAuth({ token: currentToken, user: currentUser });
    }

    const avatar = document.getElementById('settings-avatar');
    if (avatar) avatar.textContent = name.slice(0, 2).toUpperCase();
    setMessage('settings-profile-msg', res.data?.message || 'Profile saved.');
  });

  passBtn?.addEventListener('click', async () => {
    const current_password = document.getElementById('settings-current-pass')?.value || '';
    const new_password = document.getElementById('settings-new-pass')?.value || '';
    const confirm_password = document.getElementById('settings-confirm-pass')?.value || '';

    const res = await apiPost('/settings/password', currentToken, {
      current_password,
      new_password,
      confirm_password,
    });
    if (!res.ok) {
      setMessage('settings-pass-msg', res.data?.error || 'Could not change password.', true);
      return;
    }

    document.getElementById('settings-current-pass').value = '';
    document.getElementById('settings-new-pass').value = '';
    document.getElementById('settings-confirm-pass').value = '';
    setMessage('settings-pass-msg', res.data?.message || 'Password changed.');
  });

  logoutBtn?.addEventListener('click', async () => {
    try {
      if (currentToken) {
        await fetch(`${API_BASE}/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${currentToken}` },
        });
      }
    } finally {
      clearAuth();
      window.location.href = 'auth.html';
    }
  });
}

async function bootstrap() {
  const auth = getAuth();
  if (!auth?.token) {
    window.location.href = 'auth.html';
    return;
  }

  const me = await apiGet('/auth/me', auth.token);
  if (!me.ok || !me.data?.user) {
    clearAuth();
    window.location.href = 'auth.html';
    return;
  }

  currentToken = auth.token;
  currentUser = me.data.user;
  setAuth({ token: currentToken, user: currentUser });

  const back = document.getElementById('settings-back-link');
  if (back) back.href = getRoleHome(currentUser.role);

  const settingsRes = await apiGet('/settings', currentToken);
  if (!settingsRes.ok) {
    setMessage('settings-profile-msg', settingsRes.data?.error || 'Could not load settings.', true);
    return;
  }

  const profile = settingsRes.data?.profile || {};
  document.getElementById('settings-name').value = profile.name || '';
  document.getElementById('settings-email').value = profile.email || '';
  document.getElementById('settings-phone').value = profile.phone || '';

  const avatar = document.getElementById('settings-avatar');
  if (avatar) avatar.textContent = String(profile.name || '--').slice(0, 2).toUpperCase();

  document.body.classList.remove('light-theme');
  bindActions();
}

bootstrap();
