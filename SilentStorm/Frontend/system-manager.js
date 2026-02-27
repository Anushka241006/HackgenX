const API_BASE = (window.WTA && window.WTA.getApiBase()) || 'http://127.0.0.1:5000/api';
const AUTH_KEY = 'wta_auth';

function getAuth() {
  const raw = localStorage.getItem(AUTH_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function clearAuth() {
  localStorage.removeItem(AUTH_KEY);
}

async function apiGet(path, token) {
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, data };
  } catch {
    return { ok: false, data: { error: 'Backend not reachable.' } };
  }
}

async function apiPost(path, token, body) {
  try {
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
  } catch {
    return { ok: false, data: { error: 'Backend not reachable.' } };
  }
}

function setMsg(id, text, isError = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('error', !!isError);
}

function matchesQuery(text, query) {
  if (!query) return true;
  return String(text || '').toLowerCase().includes(String(query || '').toLowerCase());
}

let currentToken = null;
let latestUsers = [];

function renderAccounts() {
  const list = document.getElementById('sm-account-list');
  const roleFilter = document.getElementById('sm-role-filter');
  const search = document.getElementById('sm-search');
  if (!list) return;

  const roleValue = String(roleFilter?.value || '').trim().toLowerCase();
  const query = String(search?.value || '').trim().toLowerCase();
  list.innerHTML = '';

  latestUsers
    .filter((row) => !roleValue || row.role === roleValue)
    .forEach((row) => {
      const text = `${row.name || ''} ${row.email || ''} ${row.role || ''} ${row.zone || ''}`;
      if (!matchesQuery(text, query)) return;
      const li = document.createElement('li');
      const created = row.created_at ? new Date(row.created_at).toLocaleDateString() : '--';
      li.textContent = `${row.role?.toUpperCase() || '--'} | ${row.name || '--'} | ${row.email || '--'} | ${row.zone || '--'} | ${created}`;
      list.appendChild(li);
    });

  if (!list.children.length) {
    list.innerHTML = '<li>No matching accounts.</li>';
  }
}

async function loadAccounts() {
  const roleFilter = document.getElementById('sm-role-filter');
  const role = String(roleFilter?.value || '').trim().toLowerCase();
  const suffix = role ? `?role=${encodeURIComponent(role)}` : '';
  const result = await apiGet(`/system/users${suffix}`, currentToken);
  if (!result.ok) {
    setMsg('sm-status', result.data?.error || 'Could not load accounts.', true);
    return;
  }
  latestUsers = Array.isArray(result.data?.users) ? result.data.users : [];
  renderAccounts();
}

function bindActions() {
  const createBtn = document.getElementById('sm-create-btn');
  if (createBtn && createBtn.dataset.bound !== '1') {
    createBtn.addEventListener('click', async () => {
      const role = document.getElementById('sm-create-role')?.value;
      const name = document.getElementById('sm-create-name')?.value?.trim();
      const email = document.getElementById('sm-create-email')?.value?.trim().toLowerCase();
      const password = document.getElementById('sm-create-password')?.value?.trim();
      const zone = document.getElementById('sm-create-zone')?.value?.trim();
      if (!name || !email || !password || !role) {
        setMsg('sm-create-msg', 'Fill all required fields.', true);
        return;
      }
      const result = await apiPost('/system/users/create', currentToken, { role, name, email, password, zone });
      if (!result.ok) {
        setMsg('sm-create-msg', result.data?.error || 'Create failed.', true);
        return;
      }
      setMsg('sm-create-msg', result.data?.message || 'Account created.');
      await loadAccounts();
    });
    createBtn.dataset.bound = '1';
  }

  const updateBtn = document.getElementById('sm-update-btn');
  if (updateBtn && updateBtn.dataset.bound !== '1') {
    updateBtn.addEventListener('click', async () => {
      const email = document.getElementById('sm-update-email')?.value?.trim().toLowerCase();
      const name = document.getElementById('sm-update-name')?.value?.trim();
      const password = document.getElementById('sm-update-password')?.value?.trim();
      const zone = document.getElementById('sm-update-zone')?.value?.trim();
      const phone = document.getElementById('sm-update-phone')?.value?.trim();
      if (!email) {
        setMsg('sm-update-msg', 'Email is required.', true);
        return;
      }
      const result = await apiPost('/system/users/update', currentToken, { email, name, password, zone, phone });
      if (!result.ok) {
        setMsg('sm-update-msg', result.data?.error || 'Update failed.', true);
        return;
      }
      setMsg('sm-update-msg', result.data?.message || 'Updated successfully.');
      await loadAccounts();
    });
    updateBtn.dataset.bound = '1';
  }

  const deleteBtn = document.getElementById('sm-delete-btn');
  if (deleteBtn && deleteBtn.dataset.bound !== '1') {
    deleteBtn.addEventListener('click', async () => {
      const email = document.getElementById('sm-delete-email')?.value?.trim().toLowerCase();
      if (!email) {
        setMsg('sm-delete-msg', 'Email is required.', true);
        return;
      }
      const result = await apiPost('/system/users/delete', currentToken, { email });
      if (!result.ok) {
        setMsg('sm-delete-msg', result.data?.error || 'Delete failed.', true);
        return;
      }
      setMsg('sm-delete-msg', result.data?.message || 'Removed successfully.');
      await loadAccounts();
    });
    deleteBtn.dataset.bound = '1';
  }

  const roleFilter = document.getElementById('sm-role-filter');
  const search = document.getElementById('sm-search');
  if (roleFilter && roleFilter.dataset.bound !== '1') {
    roleFilter.addEventListener('change', () => {
      loadAccounts();
    });
    roleFilter.dataset.bound = '1';
  }
  if (search && search.dataset.bound !== '1') {
    search.addEventListener('input', () => renderAccounts());
    search.dataset.bound = '1';
  }

  const logoutBtn = document.getElementById('sm-logout-btn');
  if (logoutBtn && logoutBtn.dataset.bound !== '1') {
    logoutBtn.addEventListener('click', async () => {
      const auth = getAuth();
      try {
        if (auth?.token) {
          await fetch(`${API_BASE}/auth/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth.token}` },
          });
        }
      } finally {
        clearAuth();
        window.location.href = 'auth.html';
      }
    });
    logoutBtn.dataset.bound = '1';
  }
}

async function init() {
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
  if (me.data.user.role !== 'system_manager') {
    clearAuth();
    window.location.href = 'auth.html';
    return;
  }

  currentToken = auth.token;
  const chip = document.getElementById('sm-user-chip');
  if (chip) chip.textContent = `${me.data.user.name} (${me.data.user.role})`;

  bindActions();
  await loadAccounts();
}

init();
