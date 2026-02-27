const modeButtons = document.querySelectorAll('[data-auth-mode]');
const loginForm = document.getElementById('login-form');
const signupForm = document.getElementById('signup-form');
const authMessage = document.getElementById('auth-message');

const API_BASE = (window.WTA && window.WTA.getApiBase()) || 'http://127.0.0.1:5000/api';
const AUTH_KEY = 'wta_auth';

function setAuth(auth) {
  localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
}

function getAuth() {
  const raw = localStorage.getItem(AUTH_KEY);
  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function clearAuth() {
  localStorage.removeItem(AUTH_KEY);
}

function routeByRole(role) {
  const normalized = String(role || '').toLowerCase().replace('-', '_');
  if (normalized === 'system_manager' || normalized === 'systemmanager') {
    window.location.href = 'system-manager.html';
    return;
  }
  if (normalized === 'admin') {
    window.location.href = 'admin-map.html';
    return;
  }
  if (normalized === 'user') {
    window.location.href = 'user.html';
    return;
  }

  window.location.href = 'worker-map.html';
}

function showMessage(message, isError = false) {
  authMessage.textContent = message;
  authMessage.classList.toggle('error', isError);
}

async function apiRequest(path, method, body) {
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Backend not reachable. Start server and try again.' } };
  }
}

modeButtons.forEach((button) => {
  button.addEventListener('click', () => {
    modeButtons.forEach((btn) => btn.classList.remove('active'));
    button.classList.add('active');

    const mode = button.dataset.authMode;
    const isLogin = mode === 'login';

    loginForm.classList.toggle('active', isLogin);
    signupForm.classList.toggle('active', !isLogin);
    showMessage('');
  });
});

signupForm.addEventListener('submit', async (event) => {
  event.preventDefault();

  const formData = new FormData(signupForm);
  const name = String(formData.get('name') || '').trim();
  const email = String(formData.get('email') || '').trim().toLowerCase();
  const password = String(formData.get('password') || '').trim();
  const role = String(formData.get('role') || '').trim();

  if (!name || !email || !password) {
    showMessage('Please fill all signup fields.', true);
    return;
  }

  const result = await apiRequest('/auth/signup', 'POST', {
    name,
    email,
    password,
    role,
  });

  if (!result.ok) {
    showMessage(result.data.error || 'Signup failed.', true);
    return;
  }

  setAuth({ token: result.data.token, user: result.data.user });
  routeByRole(result.data.user.role);
});

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();

  const formData = new FormData(loginForm);
  const email = String(formData.get('email') || '').trim().toLowerCase();
  const password = String(formData.get('password') || '').trim();

  if (!email || !password) {
    showMessage('Please enter email and password.', true);
    return;
  }

  const result = await apiRequest('/auth/login', 'POST', { email, password });
  if (!result.ok) {
    showMessage(result.data.error || 'Invalid credentials. Try again.', true);
    return;
  }

  setAuth({ token: result.data.token, user: result.data.user });
  routeByRole(result.data.user.role);
});

const existingAuth = getAuth();
if (existingAuth?.token) {
  fetch(`${API_BASE}/auth/me`, {
    headers: {
      Authorization: `Bearer ${existingAuth.token}`,
    },
  })
    .then((response) => {
      if (!response.ok) {
        clearAuth();
        return null;
      }
      return response.json();
    })
    .then((data) => {
      if (data?.user?.role) {
        setAuth({ token: existingAuth.token, user: data.user });
        routeByRole(data.user.role);
      }
    })
    .catch(() => {
      clearAuth();
    });
}
