const API_BASE = (window.WTA && window.WTA.getApiBase()) || 'http://127.0.0.1:5000/api';
const AUTH_KEY = 'wta_auth';
const REFRESH_MS = 15000;

let currentToken = null;
let currentUser = null;
let refreshTimer = null;
let userMap = null;
let markerLayer = null;
let latestComplaints = [];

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
    return { ok: false, data: { error: 'Backend not reachable. Start server and try again.' } };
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
    return { ok: false, data: { error: 'Backend not reachable. Start server and try again.' } };
  }
}

function fillColor(fillPercent) {
  if (fillPercent >= 95) return '#e64a57';
  if (fillPercent >= 80) return '#eb8a32';
  if (fillPercent >= 50) return '#e2ba47';
  return '#26cb85';
}

function renderMap(center, bins) {
  const el = document.getElementById('user-map');
  if (!el || typeof L === 'undefined') return;

  if (!userMap) {
    userMap = L.map('user-map').setView([center.lat, center.lng], center.zoom || 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(userMap);
    markerLayer = L.layerGroup().addTo(userMap);
  } else {
    markerLayer.clearLayers();
  }

  const bounds = [];
  bins.forEach((bin) => {
    if (typeof bin.latitude !== 'number' || typeof bin.longitude !== 'number') return;
    const marker = L.circleMarker([bin.latitude, bin.longitude], {
      radius: 8,
      fillColor: fillColor(bin.fill_percent || 0),
      color: '#0a1120',
      weight: 1,
      fillOpacity: 0.92,
    });
    marker.bindPopup(
      `<strong>${bin.code}</strong><br>${bin.zone}<br>Fill: ${bin.fill_percent}%<br>Status: ${bin.status}`
    );
    marker.addTo(markerLayer);
    bounds.push([bin.latitude, bin.longitude]);
  });

  if (bounds.length > 1) {
    userMap.fitBounds(bounds, { padding: [20, 20], maxZoom: 14 });
  }
}

function setActionMessage(message, isError = false) {
  const el = document.getElementById('user-action-status');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
}

function renderProfile(profile) {
  const name = document.getElementById('user-name');
  const id = document.getElementById('user-id');
  const area = document.getElementById('user-area');
  const contact = document.getElementById('user-contact');
  if (name) name.textContent = profile.name || '--';
  if (id) id.textContent = profile.user_id || '--';
  if (area) area.textContent = profile.area || '--';
  if (contact) contact.textContent = profile.contact || '--';
}

function renderBins(bins) {
  const tbody = document.getElementById('user-bin-table-body');
  const statusList = document.getElementById('user-bin-status-list');
  const select = document.getElementById('issue-bin-code');
  if (!select) return;
  if (tbody) tbody.innerHTML = '';
  if (statusList) statusList.innerHTML = '';
  select.innerHTML = '<option value="">Related Bin (Optional)</option>';

  bins.slice(0, 12).forEach((bin) => {
    if (tbody) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${bin.code}</td>
        <td>${bin.zone}</td>
        <td>${bin.fill_percent}%</td>
        <td>${bin.status}</td>
      `;
      tbody.appendChild(tr);
    }

    if (statusList && statusList.childElementCount < 3) {
      const cls = bin.status === 'Full' ? 'full' : bin.status === 'Nearly Full' ? 'near' : bin.status === 'Medium' ? 'med' : 'ok';
      const li = document.createElement('li');
      li.className = `status-item ${cls}`;
      li.innerHTML = `
        <span class="status-badge"><i class="bi ${cls === 'full' ? 'bi-exclamation-triangle-fill' : cls === 'near' ? 'bi-stop-fill' : cls === 'med' ? 'bi-dot' : 'bi-check-lg'}"></i></span>
        <span>Bin ${bin.code} - ${bin.status}</span>
        <i class="bi bi-check2"></i>
      `;
      statusList.appendChild(li);
    }

    const option = document.createElement('option');
    option.value = bin.code;
    option.textContent = `${bin.code} (${bin.fill_percent}%)`;
    select.appendChild(option);
  });
}

function renderCleanliness(cleanliness) {
  const score = document.getElementById('clean-score');
  const waste = document.getElementById('waste-level');
  if (score) score.textContent = `${cleanliness.score ?? '--'}%`;
  if (waste) waste.textContent = cleanliness.area_waste_level || '--';
}

function renderNotifications(list) {
  const el = document.getElementById('user-notifications');
  if (!el) return;
  el.innerHTML = '';
  list.forEach((n) => {
    const li = document.createElement('li');
    const msg = n.message || '--';
    const warn = /overflow|alert|detected/i.test(msg);
    li.className = `status-item ${warn ? 'med' : 'ok'}`;
    li.innerHTML = `
      <span class="status-badge"><i class="bi ${warn ? 'bi-exclamation-triangle-fill' : 'bi-check2'}"></i></span>
      <span>${msg}</span>
    `;
    el.appendChild(li);
  });
}

function renderComplaints(list) {
  const body = document.getElementById('user-complaints-body');
  if (!body) return;
  const query = (document.getElementById('user-complaint-search')?.value || '').trim().toLowerCase();
  body.innerHTML = '';
  list.forEach((row) => {
    const rowText = `${row.issue_id || ''} ${row.issue_type || ''} ${row.status || ''}`.toLowerCase();
    if (query && !rowText.includes(query)) return;
    const tr = document.createElement('tr');
    const date = row.created_at ? new Date(row.created_at).toLocaleString() : '--';
    tr.innerHTML = `
      <td>${row.issue_id || '--'}</td>
      <td>${row.issue_type || '--'}</td>
      <td>${date}</td>
      <td>${row.status || '--'}</td>
    `;
    body.appendChild(tr);
  });
  if (!body.children.length) {
    body.innerHTML = '<tr><td colspan="4">No matching complaints.</td></tr>';
  }
}

async function loadDashboard() {
  if (!currentToken) return;

  const [dashboardRes, complaintRes] = await Promise.all([
    apiGet('/dashboard/user', currentToken),
    apiGet('/user/issues', currentToken),
  ]);

  if (!dashboardRes.ok) {
    setActionMessage(dashboardRes.data?.error || 'Failed to load user dashboard.', true);
    return;
  }

  renderProfile(dashboardRes.data.profile || {});
  renderCleanliness(dashboardRes.data.cleanliness || {});
  renderBins(dashboardRes.data.bins || []);
  renderNotifications(dashboardRes.data.notifications || []);
  latestComplaints = complaintRes.ok ? complaintRes.data.complaints || [] : [];
  renderComplaints(latestComplaints);
  renderMap(dashboardRes.data.map_center || { lat: 20.9374, lng: 77.7796, zoom: 13 }, dashboardRes.data.bins || []);

  const liveStatus = document.getElementById('live-status');
  if (liveStatus) {
    liveStatus.textContent = `Live | ${new Date().toLocaleTimeString()}`;
  }
}

function bindIssueSubmit() {
  const button = document.getElementById('report-issue-btn');
  if (!button || button.dataset.bound === '1') return;

  document.querySelectorAll('[data-quick-issue]').forEach((quickBtn) => {
    quickBtn.addEventListener('click', () => {
      const type = quickBtn.getAttribute('data-quick-issue') || 'Overflowing Bin';
      const issueType = document.getElementById('issue-type');
      const desc = document.getElementById('issue-description');
      if (issueType) issueType.value = type;
      if (desc && !desc.value.trim()) {
        desc.value = type === 'Overflowing Bin' ? 'Bin is overflowing and needs urgent cleaning.' : 'Garbage is spread on road, cleaning required.';
      }
    });
  });

  button.addEventListener('click', async () => {
    const issueType = document.getElementById('issue-type')?.value || '';
    const binCode = document.getElementById('issue-bin-code')?.value || '';
    const imageUrl = (document.getElementById('issue-image')?.value || '').trim();
    const description = (document.getElementById('issue-description')?.value || '').trim();

    if (!description) {
      setActionMessage('Please enter issue description.', true);
      return;
    }

    const result = await apiPost('/user/issues', currentToken, {
      issue_type: issueType,
      bin_code: binCode,
      image_url: imageUrl,
      description,
    });
    if (!result.ok) {
      setActionMessage(result.data.error || 'Failed to submit issue.', true);
      return;
    }

    setActionMessage(`${result.data.message} (${result.data.issue_id})`);
    const descInput = document.getElementById('issue-description');
    const imageInput = document.getElementById('issue-image');
    if (descInput) descInput.value = '';
    if (imageInput) imageInput.value = '';
    await loadDashboard();
  });

  button.dataset.bound = '1';
}

function bindComplaintSearch() {
  const input = document.getElementById('user-complaint-search');
  if (!input || input.dataset.bound === '1') return;
  input.addEventListener('input', () => renderComplaints(latestComplaints));
  input.dataset.bound = '1';
}

function bindLogout() {
  const btn = document.getElementById('logout-btn');
  if (!btn) return;

  btn.addEventListener('click', async () => {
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

function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (!document.hidden) loadDashboard();
  }, REFRESH_MS);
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
  if (currentUser.role !== 'user') {
    if (currentUser.role === 'admin') {
      window.location.href = 'admin-map.html';
    } else if (currentUser.role === 'worker') {
      window.location.href = 'worker-map.html';
    } else if (currentUser.role === 'system_manager') {
      window.location.href = 'system-manager.html';
    } else {
      window.location.href = 'auth.html';
    }
    return;
  }

  bindIssueSubmit();
  bindComplaintSearch();
  bindLogout();
  await loadDashboard();
  startAutoRefresh();
}

bootstrap();
