const API_BASE = (window.WTA && window.WTA.getApiBase()) || 'http://127.0.0.1:5000/api';
const AUTH_KEY = 'wta_auth';
const REFRESH_INTERVAL_MS = 15000;
const WORKER_GPS_PING_INTERVAL_MS = 30000;
let adminMap = null;
let adminMarkerLayer = null;
let adminWorkerLayer = null;
let adminHeatLayer = null;
let workerMap = null;
let workerMarkerLayer = null;
let workerRouteLayer = null;
let workerHeatLayer = null;
let refreshTimer = null;
let workerGpsTimer = null;
let currentUser = null;
let currentToken = null;
let workerPickupByCode = {};
let adminTsMode = 'week';
let adminTsDate = '';
let latestAdminData = null;
let latestWorkerData = null;
let mapTrendRequestSeq = 0;

function getInputQuery(id) {
  const el = document.getElementById(id);
  return (el?.value || '').trim().toLowerCase();
}

function matchesQuery(text, query) {
  if (!query) return true;
  return String(text || '').toLowerCase().includes(query);
}

function matchesWorkerTaskQuery(pickup, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;

  const code = String(pickup?.bin_code || '').toLowerCase();
  const zone = String(pickup?.zone || '').toLowerCase();
  const priority = String(pickup?.priority || '').toLowerCase();

  // If user types a single letter (like C/E), treat it as zone/bin letter filter.
  if (/^[a-z]$/.test(q)) {
    return code.startsWith(`${q}-`) || zone === `zone ${q}` || zone.endsWith(` ${q}`);
  }

  return `${code} ${zone} ${priority}`.includes(q);
}

function updateMapBinInfo(panelId, bin) {
  const panel = document.getElementById(panelId);
  if (!panel) return;
  if (!bin) {
    panel.innerHTML = '<li>Click a bin marker to view details.</li>';
    return;
  }

  const fill = Number.isFinite(Number(bin.fill_percent)) ? `${Math.round(Number(bin.fill_percent))}%` : '--';
  const eta = Number.isFinite(Number(bin.predicted_full_min)) ? formatOverflowEta(Number(bin.predicted_full_min)) : '--';
  const priority = bin.priority || (Number(bin.fill_percent) >= 90 ? 'Critical' : Number(bin.fill_percent) >= 80 ? 'High' : 'Medium');
  const zone = bin.zone || '--';
  const code = bin.code || bin.bin_code || '--';
  const sensor = bin.sensor_status || '--';

  panel.innerHTML = `
    <li><strong>Bin:</strong> ${code}</li>
    <li><strong>Zone:</strong> ${zone}</li>
    <li><strong>Fill Level:</strong> ${fill}</li>
    <li><strong>Priority:</strong> ${priority}</li>
    <li><strong>Overflow In:</strong> ${eta}</li>
    <li><strong>Sensor:</strong> ${sensor}</li>
  `;
}

function formatOverflowEta(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return 'Unknown time';
  }
  const totalMinutes = Math.round(minutes);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (remMinutes === 0) {
    return `${hours}h`;
  }
  return `${hours}h ${remMinutes}m`;
}

function renderMiniLineChart(containerId, rows) {
  const chart = document.getElementById(containerId);
  if (!chart) return;
  const safeRows = Array.isArray(rows) ? rows : [];
  if (!safeRows.length) {
    chart.innerHTML = '<p class="muted">No trend data available.</p>';
    return;
  }
  const values = safeRows.map((r) => Number(r.value || 0));
  const labels = safeRows.map((r) => String(r.label || ''));
  const maxVal = Math.max(1, ...values);
  const minVal = Math.min(...values);
  const w = 760;
  const h = 210;
  const padX = 28;
  const padY = 18;
  const usableW = w - (padX * 2);
  const usableH = h - (padY * 2);
  const count = values.length;
  const stepX = count > 1 ? usableW / (count - 1) : usableW;
  const range = Math.max(1, maxVal - minVal);
  const points = values.map((v, i) => {
    const x = padX + (i * stepX);
    const y = padY + (usableH - (((v - minVal) / range) * usableH));
    return { x, y, v, l: labels[i] };
  });
  const pointStr = points.map((p) => `${p.x},${p.y}`).join(' ');
  const every = Math.max(1, Math.floor(points.length / 6));
  chart.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="simple-line-svg" preserveAspectRatio="none">
      <polyline class="simple-line-path" points="${pointStr}" />
      ${points
        .map((p, idx) => `
          <circle class="simple-line-dot ${idx === points.length - 1 ? 'active' : ''}" cx="${p.x}" cy="${p.y}" r="${idx === points.length - 1 ? 4.5 : 3.5}"></circle>
          ${idx % every === 0 || idx === points.length - 1 ? `<text class="simple-line-label" x="${p.x}" y="${h - 4}" text-anchor="middle">${p.l}</text>` : ''}
        `)
        .join('')}
    </svg>
  `;
}

async function loadMapBinTrend(prefix, binCode) {
  if (!currentToken || !binCode) return;
  const titleEl = document.getElementById(`${prefix}-map-trend-title`);
  const metaEl = document.getElementById(`${prefix}-map-trend-meta`);
  const chartId = `${prefix}-map-trend-chart`;
  if (!document.getElementById(chartId)) return;
  const safeBinCode = String(binCode || '').trim().toUpperCase();
  if (!/^[A-Z]-\d+$/.test(safeBinCode)) {
    if (titleEl) titleEl.textContent = 'Bin Trend (select a bin)';
    if (metaEl) metaEl.textContent = 'This marker does not have bin trend data.';
    renderMiniLineChart(chartId, []);
    return;
  }
  const requestId = ++mapTrendRequestSeq;

  if (titleEl) titleEl.textContent = `Bin Trend: ${safeBinCode}`;
  if (metaEl) metaEl.textContent = 'Loading trend...';
  renderMiniLineChart(chartId, []);
  const result = await apiGet(`/bins/${encodeURIComponent(safeBinCode)}/history?limit=24`, currentToken);
  if (requestId !== mapTrendRequestSeq) return;
  if (!result.ok) {
    if (titleEl) titleEl.textContent = `Bin Trend (${safeBinCode})`;
    if (metaEl) metaEl.textContent = result.data?.error || 'Could not load trend. Showing basic estimate.';
    const fallbackRows = Array.from({ length: 8 }).map((_, idx) => {
      const value = Math.max(0, Math.min(100, 45 + (idx * 4)));
      return { label: `${idx + 1}`, value };
    });
    renderMiniLineChart(chartId, fallbackRows);
    return;
  }

  const payload = result.data || {};
  let rows = Array.isArray(payload.history) ? payload.history : [];
  if (!rows.length) {
    const now = new Date();
    const current = Number(payload.current_fill);
    const base = Number.isFinite(current) ? current : 55;
    rows = Array.from({ length: 8 }).map((_, idx) => {
      const d = new Date(now.getTime() - ((7 - idx) * 30 * 60 * 1000));
      const val = Math.max(0, Math.min(100, Math.round(base - ((7 - idx) * 2.2))));
      return {
        label: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
        value: val,
      };
    });
  }
  if (titleEl) {
    titleEl.textContent = `Bin Trend: ${payload.bin_code || safeBinCode} (${payload.zone || '--'})`;
  }
  if (metaEl) {
    const fill = Number(payload.current_fill);
    const eta = formatOverflowEta(Number(payload.predicted_full_min));
    metaEl.textContent = `Current fill: ${Number.isFinite(fill) ? `${fill}%` : '--'} | Overflow in: ${eta}`;
  }
  renderMiniLineChart(chartId, rows);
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

function setAuth(auth) {
  localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
}

function clearAuth() {
  localStorage.removeItem(AUTH_KEY);
}

function currentPageRole() {
  const page = window.location.pathname.split('/').pop();
  if (page === 'system-manager.html') {
    return 'system_manager';
  }
  if (page === 'admin.html' || page.startsWith('admin-')) {
    return 'admin';
  }
  if (page === 'worker.html' || page.startsWith('worker-')) {
    return 'worker';
  }
  if (page === 'user.html') {
    return 'user';
  }
  return null;
}

function redirectByRole(role) {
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

async function apiGet(path, token) {
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Backend not reachable. Start server and try again.' } };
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
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Backend not reachable. Start server and try again.' } };
  }
}

function mapMarkerColor(bin) {
  if (bin.sensor_status === 'calibration') {
    return '#f08a24';
  }
  if (bin.fill_percent >= 90 || bin.predicted_full_min <= 60) {
    return '#d64545';
  }
  if (bin.fill_percent >= 80 || bin.predicted_full_min <= 120) {
    return '#e2a93b';
  }
  return '#1f9d60';
}

function overflowRiskWeight(fillPercent, predictedFullMin) {
  const fill = Number(fillPercent || 0);
  const eta = Number(predictedFullMin);
  let score = 0.2;

  if (fill >= 95) score = 1.0;
  else if (fill >= 90) score = 0.9;
  else if (fill >= 80) score = 0.7;
  else if (fill >= 65) score = 0.55;
  else score = 0.35;

  if (Number.isFinite(eta)) {
    if (eta <= 60) score = Math.max(score, 1.0);
    else if (eta <= 120) score = Math.max(score, 0.85);
    else if (eta <= 240) score = Math.max(score, 0.65);
  }
  return Math.min(1, Math.max(0.2, score));
}

function renderAdminMap(data) {
  const mapElement = document.getElementById('admin-map');
  if (!mapElement || typeof L === 'undefined') {
    return;
  }

  const center = data.map_center || { lat: 20.9374, lng: 77.7796, zoom: 13 };
  const bins = data.bins || [];
  const workerLocations = data.worker_locations || [];
  const page = window.location.pathname.split('/').pop();
  const workersOnlyMode = page === 'admin-workers.html';
  const workerSearch = workersOnlyMode ? getInputQuery('admin-worker-search') : '';

  if (!adminMap) {
    adminMap = L.map('admin-map').setView([center.lat, center.lng], center.zoom || 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(adminMap);
    adminMarkerLayer = L.layerGroup().addTo(adminMap);
    adminWorkerLayer = L.layerGroup().addTo(adminMap);
    if (L.heatLayer) {
      adminHeatLayer = L.heatLayer([], {
        radius: 32,
        blur: 22,
        maxZoom: 17,
        gradient: { 0.2: '#1f9d60', 0.5: '#f1c40f', 0.75: '#f08a24', 1.0: '#d64545' },
      }).addTo(adminMap);
    }
  } else {
    adminMarkerLayer.clearLayers();
    if (adminWorkerLayer) adminWorkerLayer.clearLayers();
    if (adminHeatLayer) adminHeatLayer.setLatLngs([]);
  }

  const bounds = [];
  const heatPoints = [];
  if (!workersOnlyMode) {
    bins.forEach((bin) => {
      if (typeof bin.latitude !== 'number' || typeof bin.longitude !== 'number') {
        return;
      }
      heatPoints.push([
        bin.latitude,
        bin.longitude,
        overflowRiskWeight(bin.fill_percent, bin.predicted_full_min),
      ]);

      const marker = L.circleMarker([bin.latitude, bin.longitude], {
        radius: 8,
        fillColor: mapMarkerColor(bin),
        color: '#0b1f14',
        weight: 1,
        opacity: 1,
        fillOpacity: 0.9,
      });

      marker.bindPopup(
        `<strong>${bin.code}</strong><br>` +
        `${bin.zone}<br>` +
        `Fill: ${bin.fill_percent}%<br>` +
        `Overflow in: ${formatOverflowEta(bin.predicted_full_min)}<br>` +
        `Sensor: ${bin.sensor_status}`
      );
      marker.on('click', () => updateMapBinInfo('admin-map-bin-info', bin));
      marker.on('click', () => loadMapBinTrend('admin', bin.code || bin.bin_code));

      marker.addTo(adminMarkerLayer);
      bounds.push([bin.latitude, bin.longitude]);
    });
  }
  if (adminHeatLayer && heatPoints.length) {
    adminHeatLayer.setLatLngs(heatPoints);
  }

  workerLocations.forEach((worker) => {
    if (workerSearch) {
      const key = `${worker.worker_name || ''} ${worker.worker_email || ''}`;
      if (!matchesQuery(key, workerSearch)) {
        return;
      }
    }
    if (typeof worker.latitude !== 'number' || typeof worker.longitude !== 'number') {
      return;
    }
    const marker = L.circleMarker([worker.latitude, worker.longitude], {
      radius: 7,
      fillColor: '#35c7ff',
      color: '#06253b',
      weight: 2,
      opacity: 1,
      fillOpacity: 0.95,
    });

    marker.bindPopup(
      `<strong>${worker.worker_name || 'Worker'}</strong><br>` +
      `${worker.worker_email || ''}<br>` +
      `Active tasks: ${worker.active_tasks ?? 0}`
    );
    marker.on('click', () => {
      updateMapBinInfo('admin-map-bin-info', {
        code: worker.worker_name || 'Worker',
        zone: worker.worker_email || '--',
        fill_percent: '--',
        priority: `Active tasks: ${worker.active_tasks ?? 0}`,
        predicted_full_min: null,
        sensor_status: worker.updated_at ? `Updated ${new Date(worker.updated_at).toLocaleTimeString()}` : 'No timestamp',
      });
    });

    marker.addTo(adminWorkerLayer || adminMarkerLayer);
    bounds.push([worker.latitude, worker.longitude]);
  });

  // Keep user-controlled zoom/position stable: no auto fit/zoom on refresh.
}

function renderAdminDashboard(data) {
  const totalBins = document.getElementById('admin-total-bins');
  const fullBins = document.getElementById('admin-full-bins');
  const criticalNow = document.getElementById('admin-critical-now');
  const cleanedToday = document.getElementById('admin-cleaned-today');
  const activeAlerts = document.getElementById('admin-active-alerts');
  const activeZonesEl = document.getElementById('admin-active-zones');

  const cityHealth = document.getElementById('admin-city-health');
  const riskIndex = document.getElementById('admin-risk-index');
  const sustainability = document.getElementById('admin-sustainability');
  const workerPerformance = document.getElementById('admin-worker-performance');

  const cityHealthBar = document.getElementById('admin-city-health-bar');
  const riskBar = document.getElementById('admin-risk-bar');
  const sustainabilityBar = document.getElementById('admin-sustainability-bar');
  const workerPerformanceBar = document.getElementById('admin-worker-performance-bar');

  const criticalList = document.getElementById('admin-critical-list');
  const activityList = document.getElementById('admin-activity-list');
  const predictionList = document.getElementById('admin-prediction-list');
  const zoneList = document.getElementById('admin-zone-list');
  const zoneBarList = document.getElementById('admin-zone-bar-list');
  const anaMostZone = document.getElementById('admin-ana-most-zone');
  const anaMostZoneCritical = document.getElementById('admin-ana-most-zone-critical');
  const anaOverflowSoon = document.getElementById('admin-ana-overflow-soon');
  const anaSafeBins = document.getElementById('admin-ana-safe-bins');
  const anaCriticalTotal = document.getElementById('admin-ana-critical-total');
  const adminNotifications = data.admin_notifications || [];
  const workerLocationList = document.getElementById('admin-worker-location-list');
  const workerAccountList = document.getElementById('admin-worker-account-list');
  const zoneWorkforceList = document.getElementById('admin-zone-workforce-list');
  const globalSearch = getInputQuery('admin-global-search');
  const predictionSearch = getInputQuery('admin-prediction-search') || globalSearch;
  const activitySearch = getInputQuery('admin-activity-search') || globalSearch;
  const zoneSearch = getInputQuery('admin-zone-search') || globalSearch;
  const workerSearch = getInputQuery('admin-worker-search') || globalSearch;
  const workerAccountSearch = getInputQuery('admin-worker-account-search') || globalSearch;
  const criticalSearch = globalSearch;

  const bins = data.bins || [];
  const total = data.kpis?.total_bins ?? bins.length;
  const full = bins.filter((bin) => (bin.fill_percent ?? 0) >= 90).length;
  const critical = data.kpis?.critical_now ?? bins.filter((bin) => (bin.fill_percent ?? 0) >= 85).length;
  const alerts = data.alerts || [];
  const zoneSummary = data.zone_summary || {};
  const activeZones = Object.values(zoneSummary).filter((z) => Number(z?.critical || 0) > 0).length;
  const cleaned = bins.filter((bin) => (bin.fill_percent ?? 0) <= 25).length;

  const efficiencyRaw = parseInt(String(data.kpis?.collection_efficiency ?? '0').replace('%', ''), 10) || 0;
  const riskRaw = total > 0 ? Math.min(100, Math.round((critical / total) * 100)) : 0;
  const cityHealthRaw = Math.max(0, 100 - riskRaw);
  const sustainabilityRaw = Math.min(100, Math.max(0, efficiencyRaw + 12));
  const workerRaw = efficiencyRaw;

  if (totalBins) totalBins.textContent = String(total);
  if (fullBins) fullBins.textContent = String(full);
  if (criticalNow) criticalNow.textContent = String(critical);
  if (cleanedToday) cleanedToday.textContent = String(cleaned);
  if (activeAlerts) activeAlerts.textContent = String(alerts.length);
  if (activeZonesEl) activeZonesEl.textContent = String(activeZones);

  if (cityHealth) cityHealth.textContent = `${cityHealthRaw}%`;
  if (riskIndex) riskIndex.textContent = `${riskRaw}%`;
  if (sustainability) sustainability.textContent = `${sustainabilityRaw}%`;
  if (workerPerformance) workerPerformance.textContent = `${workerRaw}%`;

  if (cityHealthBar) cityHealthBar.style.width = `${cityHealthRaw}%`;
  if (riskBar) riskBar.style.width = `${riskRaw}%`;
  if (sustainabilityBar) sustainabilityBar.style.width = `${sustainabilityRaw}%`;
  if (workerPerformanceBar) workerPerformanceBar.style.width = `${workerRaw}%`;

  if (criticalList) {
    criticalList.innerHTML = '';
    bins
      .slice()
      .sort((a, b) => (b.fill_percent ?? 0) - (a.fill_percent ?? 0))
      .slice(0, 3)
      .forEach((bin) => {
        const rowText = `Bin ${bin.code || '--'} ${bin.zone || 'Zone'} ${bin.fill_percent ?? '--'}%`;
        if (!matchesQuery(rowText, criticalSearch)) return;
        const item = document.createElement('li');
        item.textContent = `Bin ${bin.code || '--'} - ${bin.zone || 'Zone'} - ${bin.fill_percent ?? '--'}%`;
        criticalList.appendChild(item);
      });
    if (!criticalList.children.length) {
      criticalList.innerHTML = '<li>No matching bins.</li>';
    }
  }

  if (activityList) {
    activityList.innerHTML = '';
    adminNotifications.slice(0, 4).forEach((note) => {
      const text = note.message || note.title || 'Update';
      if (!matchesQuery(text, activitySearch)) return;
      const item = document.createElement('li');
      item.textContent = text;
      activityList.appendChild(item);
    });
    alerts.slice(0, 3).forEach((alert) => {
      if (!matchesQuery(alert, activitySearch)) return;
      const item = document.createElement('li');
      item.textContent = alert;
      activityList.appendChild(item);
    });
    if (!activityList.children.length) {
      activityList.innerHTML = '<li>No matching activity.</li>';
    }
  }

  if (workerLocationList) {
    workerLocationList.innerHTML = '';
    const rows = (data.worker_locations || [])
      .filter((row) => typeof row.latitude === 'number' && typeof row.longitude === 'number')
      .sort((a, b) => String(a.worker_name || '').localeCompare(String(b.worker_name || '')));
    rows.forEach((row) => {
      const rowText = `${row.worker_name || ''} ${row.worker_email || ''} ${row.active_tasks ?? 0}`;
      if (!matchesQuery(rowText, workerSearch)) return;
      const item = document.createElement('li');
      const lat = row.latitude.toFixed(5);
      const lng = row.longitude.toFixed(5);
      const updated = row.updated_at ? new Date(row.updated_at).toLocaleTimeString() : '--';
      item.textContent = `${row.worker_name || row.worker_email}: ${lat}, ${lng} | Tasks: ${row.active_tasks ?? 0} | Updated: ${updated}`;
      workerLocationList.appendChild(item);
    });
    if (!rows.length || !workerLocationList.children.length) {
      const item = document.createElement('li');
      item.textContent = rows.length ? 'No matching workers.' : 'No worker locations yet.';
      workerLocationList.appendChild(item);
    }
  }

  if (workerAccountList) {
    workerAccountList.innerHTML = '';
    const rows = Array.isArray(data.worker_accounts) ? data.worker_accounts : [];
    rows.forEach((row) => {
      const text = `${row.name || ''} ${row.email || ''} ${row.zone || ''}`;
      if (!matchesQuery(text, workerAccountSearch)) return;
      const item = document.createElement('li');
      const created = row.created_at ? new Date(row.created_at).toLocaleDateString() : '--';
      item.textContent = `${row.name || '--'} | ${row.email || '--'} | ${row.zone || '--'} | Created: ${created}`;
      workerAccountList.appendChild(item);
    });
    if (!workerAccountList.children.length) {
      workerAccountList.innerHTML = '<li>No matching worker accounts.</li>';
    }
  }

  if (predictionList) {
    predictionList.innerHTML = '';
    const aiRows = data.ai_predictions || [];
    aiRows.slice(0, 5).forEach((row) => {
      const etaText = Number.isFinite(Number(row.predicted_full_min))
        ? formatOverflowEta(Number(row.predicted_full_min))
        : (row.overflow_eta || '--');
      const rowText = `${row.code || '--'} ${row.zone || 'Zone'} ${row.risk || 'Medium'} ${etaText}`;
      if (!matchesQuery(rowText, predictionSearch)) return;
      const item = document.createElement('li');
      item.textContent = `${row.code || '--'} (${row.zone || 'Zone'}) -> Overflows in ${etaText} | ${row.risk || 'Medium'}`;
      predictionList.appendChild(item);
    });
    if (!aiRows.length) {
      alerts.slice(0, 3).forEach((alert) => {
        if (!matchesQuery(alert, predictionSearch)) return;
        const item = document.createElement('li');
        item.textContent = alert;
        predictionList.appendChild(item);
      });
    }
    if (!predictionList.children.length) {
      predictionList.innerHTML = '<li>No matching predictions.</li>';
    }
  }

  if (zoneList) {
    zoneList.innerHTML = '';
    const zoneEntries = Object.entries(data.zone_summary || {}).sort((a, b) => a[0].localeCompare(b[0]));
    zoneEntries.forEach(([zoneName, zoneData]) => {
      const item = document.createElement('li');
      const total = zoneData?.total ?? 0;
      const criticalCount = zoneData?.critical ?? 0;
      const rowText = `${zoneName} total ${total} critical ${criticalCount}`;
      if (!matchesQuery(rowText, zoneSearch)) return;
      item.innerHTML = `<strong>${zoneName}</strong> - Total: ${total} | Critical: ${criticalCount}`;
      zoneList.appendChild(item);
    });
    if (!zoneEntries.length || !zoneList.children.length) {
      const item = document.createElement('li');
      item.textContent = zoneEntries.length ? 'No matching zones.' : 'No zone data.';
      zoneList.appendChild(item);
    }
  }

  if (zoneWorkforceList) {
    zoneWorkforceList.innerHTML = '';
    const rows = Array.isArray(data.zone_workforce_summary) ? data.zone_workforce_summary : [];
    rows.forEach((row) => {
      const zoneName = row.zone || '--';
      const workersCount = Number(row.workers || 0);
      const totalBins = Number(row.total_bins || 0);
      const assignedBins = Number(row.assigned_bins || 0);
      const binsPerWorker = Number(row.bins_per_worker || 0);
      const text = `${zoneName} workers ${workersCount} bins ${totalBins} assigned ${assignedBins}`;
      if (!matchesQuery(text, zoneSearch)) return;
      const item = document.createElement('li');
      item.innerHTML = `<strong>${zoneName}</strong> - Workers: ${workersCount} | Total Bins: ${totalBins} | Assigned: ${assignedBins} | Target per worker: ${binsPerWorker}`;
      zoneWorkforceList.appendChild(item);
    });
    if (!zoneWorkforceList.children.length) {
      zoneWorkforceList.innerHTML = '<li>No matching workforce summary.</li>';
    }
  }

  const zoneEntries = Object.entries(data.zone_summary || {}).sort((a, b) => a[0].localeCompare(b[0]));
  const topCriticalZone = zoneEntries
    .slice()
    .sort((a, b) => (b[1]?.critical ?? 0) - (a[1]?.critical ?? 0))[0];
  const overflowSoonCount = bins.filter((bin) => Number(bin.predicted_full_min || 99999) <= 120).length;
  const safeBinsCount = bins.filter((bin) => Number(bin.fill_percent || 0) < 60).length;
  const criticalTotal = bins.filter((bin) => Number(bin.fill_percent || 0) >= 90).length;

  if (anaMostZone) anaMostZone.textContent = topCriticalZone ? topCriticalZone[0] : '--';
  if (anaMostZoneCritical) {
    anaMostZoneCritical.textContent = topCriticalZone
      ? `${topCriticalZone[1]?.critical ?? 0} critical bins`
      : 'No data';
  }
  if (anaOverflowSoon) anaOverflowSoon.textContent = String(overflowSoonCount);
  if (anaSafeBins) anaSafeBins.textContent = String(safeBinsCount);
  if (anaCriticalTotal) anaCriticalTotal.textContent = String(criticalTotal);

  if (zoneBarList) {
    zoneBarList.innerHTML = '';
    zoneEntries.forEach(([zoneName, zoneData]) => {
      const totalBins = Number(zoneData?.total || 0);
      const criticalBins = Number(zoneData?.critical || 0);
      const riskPct = totalBins > 0 ? Math.round((criticalBins / totalBins) * 100) : 0;
      const row = document.createElement('div');
      row.className = 'zone-bar-item';
      row.innerHTML = `
        <div class="zone-bar-top">
          <span>${zoneName}</span>
          <strong>${criticalBins}/${totalBins}</strong>
        </div>
        <div class="zone-bar-track"><div style="width:${riskPct}%;"></div></div>
      `;
      zoneBarList.appendChild(row);
    });
    if (!zoneEntries.length) {
      zoneBarList.innerHTML = '<p class="muted">No zone analytics yet.</p>';
    }
  }

  renderAdminTimeSeries(data.time_series || {}, data.bin_analytics || null);

  renderAdminAssignmentOptions(data.assignment_options || {});
  renderAdminRemoveOptions(bins);
  bindAdminActions();
  renderAdminMap(data);
}

function renderAdminTimeSeries(series, binAnalytics) {
  const chart = document.getElementById('admin-time-series-chart');
  if (!chart) return;
  const modeSelect = document.getElementById('admin-ts-mode');
  const dateInput = document.getElementById('admin-ts-date');
  const summaryEl = document.getElementById('admin-time-series-summary');

  if (!modeSelect || !dateInput) return;

  const getLocalDateISO = () => {
    const now = new Date();
    const tzOffsetMs = now.getTimezoneOffset() * 60000;
    return new Date(now.getTime() - tzOffsetMs).toISOString().slice(0, 10);
  };

  const renderLineChart = (rows) => {
    if (!rows.length) {
      chart.innerHTML = '<p class="muted">No analytics data available.</p>';
      return;
    }
    const values = rows.map((r) => Number(r.value || 0));
    const labels = rows.map((r) => String(r.label || ''));
    const maxVal = Math.max(1, ...values);
    const minVal = Math.min(...values);
    const w = 760;
    const h = 220;
    const padX = 28;
    const padY = 18;
    const usableW = w - (padX * 2);
    const usableH = h - (padY * 2);
    const count = values.length;
    const stepX = count > 1 ? usableW / (count - 1) : usableW;
    const range = Math.max(1, maxVal - minVal);
    const points = values.map((v, i) => {
      const x = padX + (i * stepX);
      const y = padY + (usableH - (((v - minVal) / range) * usableH));
      return { x, y, v, l: labels[i] };
    });
    const pointStr = points.map((p) => `${p.x},${p.y}`).join(' ');
    chart.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" class="simple-line-svg" preserveAspectRatio="none">
        <polyline class="simple-line-path" points="${pointStr}" />
        ${points
          .map(
            (p) => `
              <circle class="simple-line-dot" cx="${p.x}" cy="${p.y}" r="4"></circle>
              <text class="simple-line-value" x="${p.x}" y="${Math.max(10, p.y - 8)}" text-anchor="middle">${p.v}</text>
              <text class="simple-line-label" x="${p.x}" y="${h - 4}" text-anchor="middle">${p.l}</text>
            `
          )
          .join('')}
      </svg>
    `;
  };

  const setMode = (mode) => {
    adminTsMode = mode;
    draw(mode);
  };

  const drawPeriodAnalytics = async () => {
    const selected = String(dateInput.value || '').trim();
    if (!selected) return false;
    adminTsDate = selected;

    const result = await apiGet(
      `/admin/analytics/period?date=${encodeURIComponent(selected)}&mode=${encodeURIComponent(adminTsMode)}`,
      currentToken
    );
    if (!result.ok) {
      if (summaryEl) summaryEl.textContent = result.data?.error || 'Could not load selected date analytics.';
      chart.innerHTML = '<p class="muted">No analytics data available.</p>';
      return true;
    }

    const payload = result.data || {};
    const rows = Array.isArray(payload.series) ? payload.series : [];
    renderLineChart(rows);
    if (summaryEl) {
      summaryEl.textContent =
        `Date: ${payload.date || selected} | Mode: ${(payload.mode || adminTsMode).toUpperCase()} | Avg. Fill: ${payload.average_fill_percent ?? 0}%`;
    }
    return true;
  };

  const draw = async (mode) => {
    await drawPeriodAnalytics();
  };

  if (modeSelect.dataset.bound !== '1') {
    modeSelect.addEventListener('change', () => {
      setMode(modeSelect.value || 'week');
    });
    modeSelect.dataset.bound = '1';
  }
  if (dateInput && dateInput.dataset.bound !== '1') {
    dateInput.addEventListener('change', () => {
      adminTsDate = String(dateInput.value || '').trim();
      draw(adminTsMode);
    });
    dateInput.dataset.bound = '1';
  }

  if (dateInput) {
    const defaultDate = adminTsDate || getLocalDateISO();
    if (!dateInput.value) {
      dateInput.value = defaultDate;
    }
    adminTsDate = String(dateInput.value || defaultDate);
  }
  modeSelect.value = adminTsMode;
  setMode(adminTsMode);
}

function setAdminAssignStatus(message, isError = false) {
  const statusEl = document.getElementById('admin-assign-status');
  if (!statusEl) {
    return;
  }
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function renderAdminAssignmentOptions(options) {
  const workerSelect = document.getElementById('admin-worker-select');
  const binSelect = document.getElementById('admin-bin-select');
  if (!workerSelect || !binSelect) {
    return;
  }

  const selectedWorker = workerSelect.value;
  const selectedBin = binSelect.value;

  workerSelect.innerHTML = '<option value="">Select Worker</option>';
  (options.workers || []).forEach((worker) => {
    const option = document.createElement('option');
    option.value = worker.email;
    option.textContent = `${worker.name} (${worker.email})`;
    workerSelect.appendChild(option);
  });

  binSelect.innerHTML = '<option value="">Select Bin</option>';
  (options.bins || []).forEach((bin) => {
    const option = document.createElement('option');
    option.value = bin.code;
    option.textContent = `${bin.code} - ${bin.zone} (${bin.fill_percent}% | ${bin.priority_hint})`;
    binSelect.appendChild(option);
  });

  if (selectedWorker) {
    workerSelect.value = selectedWorker;
  }
  if (selectedBin) {
    binSelect.value = selectedBin;
  }
}

function bindAdminActions() {
  const assignBtn = document.getElementById('admin-assign-btn');
  const workerSelect = document.getElementById('admin-worker-select');
  const binSelect = document.getElementById('admin-bin-select');
  if (assignBtn && workerSelect && binSelect && assignBtn.dataset.bound !== '1') {
    assignBtn.addEventListener('click', async () => {
      const workerEmail = workerSelect.value;
      const binCode = binSelect.value;
      if (!workerEmail || !binCode) {
        setAdminAssignStatus('Select worker and bin first.', true);
        return;
      }
      if (!currentToken || !currentUser || currentUser.role !== 'admin') {
        return;
      }

      const result = await apiPost('/admin/tasks/assign', currentToken, {
        worker_email: workerEmail,
        bin_code: binCode,
      });

      if (!result.ok) {
        setAdminAssignStatus(result.data.error || 'Could not assign bin.', true);
        return;
      }

      setAdminAssignStatus(result.data.message || 'Bin assigned successfully.');
      await loadDashboardData(currentUser, currentToken);
    });
    assignBtn.dataset.bound = '1';
  }

  const removeBtn = document.getElementById('admin-remove-bin-btn');
  const removeSelect = document.getElementById('admin-remove-bin-select');
  if (removeBtn && removeSelect && removeBtn.dataset.bound !== '1') {
    removeBtn.addEventListener('click', async () => {
      const binCode = removeSelect.value;
      if (!binCode) {
        setAdminRemoveStatus('Select a bin first.', true);
        return;
      }
      if (!currentToken || !currentUser || currentUser.role !== 'admin') {
        return;
      }

      const result = await apiPost('/admin/bins/remove', currentToken, { bin_code: binCode });
      if (!result.ok) {
        setAdminRemoveStatus(result.data.error || 'Could not remove bin.', true);
        return;
      }

      setAdminRemoveStatus(result.data.message || `${binCode} removed.`);
      await loadDashboardData(currentUser, currentToken);
    });
    removeBtn.dataset.bound = '1';
  }

  const createWorkerBtn = document.getElementById('admin-create-worker-btn');
  const workerNameInput = document.getElementById('admin-new-worker-name');
  const workerEmailInput = document.getElementById('admin-new-worker-email');
  const workerPasswordInput = document.getElementById('admin-new-worker-password');
  const workerZoneInput = document.getElementById('admin-new-worker-zone');
  if (
    createWorkerBtn &&
    workerNameInput &&
    workerEmailInput &&
    workerPasswordInput &&
    createWorkerBtn.dataset.bound !== '1'
  ) {
    createWorkerBtn.addEventListener('click', async () => {
      const name = String(workerNameInput.value || '').trim();
      const email = String(workerEmailInput.value || '').trim();
      const password = String(workerPasswordInput.value || '').trim();
      const zone = String(workerZoneInput?.value || '').trim();

      if (!name || !email || !password) {
        setAdminCreateWorkerStatus('Name, email, and password are required.', true);
        return;
      }
      if (!currentToken || !currentUser || currentUser.role !== 'admin') {
        return;
      }

      const result = await apiPost('/admin/workers/create', currentToken, {
        name,
        email,
        password,
        zone,
      });
      if (!result.ok) {
        setAdminCreateWorkerStatus(result.data?.error || 'Could not create worker account.', true);
        return;
      }

      if (workerNameInput) workerNameInput.value = '';
      if (workerEmailInput) workerEmailInput.value = '';
      if (workerPasswordInput) workerPasswordInput.value = '';
      if (workerZoneInput) workerZoneInput.value = '';
      const msg = result.data?.email_sent
        ? 'Worker account created and email sent.'
        : `Worker account created. Email not sent (${result.data?.email_error || 'SMTP not configured'}).`;
      setAdminCreateWorkerStatus(msg, false);
      await loadDashboardData(currentUser, currentToken);
    });
    createWorkerBtn.dataset.bound = '1';
  }

}

function setAdminCreateWorkerStatus(message, isError = false) {
  const statusEl = document.getElementById('admin-create-worker-status');
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function setAdminRemoveStatus(message, isError = false) {
  const statusEl = document.getElementById('admin-remove-bin-status');
  if (!statusEl) {
    return;
  }
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function renderAdminRemoveOptions(bins) {
  const removeSelect = document.getElementById('admin-remove-bin-select');
  if (!removeSelect) {
    return;
  }

  const selected = removeSelect.value;
  removeSelect.innerHTML = '<option value="">Select Bin</option>';
  (bins || [])
    .slice()
    .sort((a, b) => String(a.code || '').localeCompare(String(b.code || '')))
    .forEach((bin) => {
      const option = document.createElement('option');
      option.value = bin.code;
      option.textContent = `${bin.code} - ${bin.zone || 'Zone'} (${bin.fill_percent ?? '--'}%)`;
      removeSelect.appendChild(option);
    });
  if (selected) {
    removeSelect.value = selected;
  }
}

function renderWorkerDashboard(data) {
  const route = document.getElementById('worker-route');
  const topName = document.getElementById('worker-top-name');
  const topId = document.getElementById('worker-top-id');
  const assigned = document.getElementById('worker-assigned');
  const completed = document.getElementById('worker-completed');
  const pending = document.getElementById('worker-pending');
  const eta = document.getElementById('worker-eta');
  const pickupList = document.getElementById('worker-pickup-list');
  const urgentMetric = document.getElementById('worker-urgent');
  const assignedMetric = document.getElementById('worker-assigned-metric');
  const collectedMetric = document.getElementById('worker-collected-metric');
  const completionMetric = document.getElementById('worker-completion-metric');
  const checkMetric = document.getElementById('worker-check-metric');
  const summaryRate = document.getElementById('worker-summary-rate');
  const recommendList = document.getElementById('worker-recommend-list');
  const recentList = document.getElementById('worker-recent-list');
  const tableBody = document.getElementById('worker-pickup-table-body');
  const geofenceInfo = document.getElementById('worker-geofence-info');
  const anaUrgent = document.getElementById('worker-ana-urgent');
  const anaLeft = document.getElementById('worker-ana-left');
  const anaInside = document.getElementById('worker-ana-inside');
  const anaNearest = document.getElementById('worker-ana-nearest');
  const anaOverflow = document.getElementById('worker-ana-overflow');
  const anaProgress = document.getElementById('worker-ana-progress');
  const zoneLoadList = document.getElementById('worker-zone-load-list');
  const notifications = data.notifications || [];
  const taskSearch = getInputQuery('worker-task-search');
  const updateSearch = getInputQuery('worker-update-search');
  const assignedPickups = (data.pickups || []).filter((pickup) => pickup.status === 'Assigned');
  const displayedAssignedPickups = assignedPickups.filter((pickup) => matchesWorkerTaskQuery(pickup, taskSearch));
  workerPickupByCode = {};
  assignedPickups.forEach((pickup) => {
    if (pickup?.bin_code) {
      workerPickupByCode[pickup.bin_code] = pickup;
    }
  });

  const totalBins = Number(data.assignment.total_bins || 0);
  const completedBins = Number(data.assignment.completed || 0);
  const pendingBins = Number(data.assignment.pending || 0);
  const completionRate = totalBins > 0 ? Math.round((completedBins / totalBins) * 100) : 0;
  const urgentBins = (data.pickups || []).filter((pickup) => pickup.priority === 'Critical').length;

  if (route) {
    route.textContent = `Route ${data.assignment.route_code} | ${data.assignment.team_code}`;
  }
  if (topName && currentUser?.name) {
    topName.textContent = currentUser.name;
  }
  if (topId) {
    topId.textContent = `Worker ID: ${data.assignment.route_code || '--'}`;
  }
  if (assigned) assigned.textContent = String(totalBins || '--');
  if (completed) completed.textContent = String(completedBins || '--');
  if (pending) pending.textContent = String(pendingBins || '--');
  if (eta) eta.textContent = String(data.assignment.eta_end ?? '--');
  if (urgentMetric) urgentMetric.textContent = String(urgentBins);
  if (assignedMetric) assignedMetric.textContent = String(totalBins);
  if (collectedMetric) collectedMetric.textContent = String(completedBins);
  if (completionMetric) completionMetric.textContent = `${completionRate}%`;
  if (checkMetric) checkMetric.textContent = String(notifications.length || pendingBins);
  if (summaryRate) summaryRate.textContent = `${completionRate}%`;
  if (geofenceInfo) {
    const geofenceRows = data.geofence_status || [];
    const insideCount = geofenceRows.filter((row) => row.inside).length;
    if (!geofenceRows.length) {
      geofenceInfo.textContent = 'Zone check: no active zone now.';
      geofenceInfo.classList.remove('error');
    } else {
      geofenceInfo.textContent = `Zone check: inside ${insideCount}/${geofenceRows.length}`;
      geofenceInfo.classList.toggle('error', insideCount === 0);
    }
  }

  const geofenceRows = data.geofence_status || [];
  const insideCount = geofenceRows.filter((row) => row.inside).length;
  const urgentAssigned = displayedAssignedPickups.filter((pickup) => pickup.priority === 'Critical').length;
  const nearestAssigned = displayedAssignedPickups
    .slice()
    .sort((a, b) => (Number(a.distance_km || 9999) - Number(b.distance_km || 9999)))[0];
  const nextOverflow = displayedAssignedPickups
    .slice()
    .sort((a, b) => (Number(a.predicted_full_min || 99999) - Number(b.predicted_full_min || 99999)))[0];

  if (anaUrgent) anaUrgent.textContent = String(urgentAssigned);
  if (anaLeft) anaLeft.textContent = String(pendingBins);
  if (anaInside) anaInside.textContent = `${insideCount}/${geofenceRows.length || 0}`;
  if (anaNearest) anaNearest.textContent = nearestAssigned?.bin_code || '--';
  if (anaOverflow) anaOverflow.textContent = nextOverflow ? formatOverflowEta(nextOverflow.predicted_full_min) : '--';
  if (anaProgress) anaProgress.textContent = `${completionRate}%`;

  if (zoneLoadList) {
    zoneLoadList.innerHTML = '';
    const zoneCounts = {};
    displayedAssignedPickups.forEach((pickup) => {
      const key = pickup.zone || 'Unknown Zone';
      zoneCounts[key] = (zoneCounts[key] || 0) + 1;
    });
    Object.entries(zoneCounts)
      .sort((a, b) => b[1] - a[1])
      .forEach(([zoneName, count]) => {
        const item = document.createElement('li');
        item.textContent = `${zoneName}: ${count} bins to collect`;
        zoneLoadList.appendChild(item);
      });
    if (!Object.keys(zoneCounts).length) {
      const item = document.createElement('li');
      item.textContent = 'No pending bins right now.';
      zoneLoadList.appendChild(item);
    }
  }

  if (pickupList) {
    pickupList.innerHTML = '';
    displayedAssignedPickups.forEach((pickup) => {
      const item = document.createElement('li');
      const overflowIn = formatOverflowEta(pickup.predicted_full_min);
      item.innerHTML = `<strong>${pickup.bin_code}</strong> - ${pickup.zone || 'Zone'} - ${pickup.priority} - Will overflow in ${overflowIn}`;
      pickupList.appendChild(item);
    });
    if (!pickupList.children.length) {
      pickupList.innerHTML = '<li>No matching bins.</li>';
    }
  }

  if (tableBody) {
    tableBody.innerHTML = '';
    displayedAssignedPickups.forEach((pickup) => {
      const priorityClass =
        pickup.priority === 'Critical' ? 'pri-critical' : pickup.priority === 'High' ? 'pri-high' : 'pri-med';
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${pickup.bin_code || '--'}</td>
        <td>${pickup.zone || 'Zone'}</td>
        <td>${pickup.fill_percent ?? '--'}%</td>
        <td><span class="priority-pill ${priorityClass}">${pickup.priority || '--'}</span></td>
        <td>in ${formatOverflowEta(pickup.predicted_full_min)}</td>
        <td><span class="priority-pill pri-med">Will mark after empty</span></td>
      `;
      tableBody.appendChild(tr);
    });
    if (!tableBody.children.length) {
      tableBody.innerHTML = '<tr><td colspan="6">No matching tasks.</td></tr>';
    }
  }

  if (recommendList) {
    recommendList.innerHTML = '';
    displayedAssignedPickups
      .slice(0, 3)
      .forEach((pickup) => {
        const urgency = pickup.priority === 'Critical' ? 'Critical' : pickup.priority === 'High' ? 'High' : 'Medium';
        const item = document.createElement('li');
        const left = formatOverflowEta(pickup.predicted_full_min);
        item.className = 'recommend-item';
        item.innerHTML = `
          <div class="rec-left">
            <strong>${pickup.bin_code}</strong>
            <span>${pickup.zone || 'Zone'}</span>
          </div>
          <div class="rec-mid">
            <span class="priority-pill ${urgency === 'Critical' ? 'pri-critical' : urgency === 'High' ? 'pri-high' : 'pri-med'}">${urgency}</span>
            <span>in ${left}</span>
          </div>
          <div class="rec-right">${pickup.distance_km ?? '--'} km</div>
        `;
        recommendList.appendChild(item);
      });
    if (!recommendList.children.length) {
      recommendList.innerHTML = '<li>No matching recommendations.</li>';
    }
  }

  if (recentList) {
    recentList.innerHTML = '';
    notifications.slice(0, 4).forEach((note) => {
      const noteText = `${note.title || ''} ${note.message || ''} ${note.bin_code || ''}`;
      if (!matchesQuery(noteText, updateSearch)) return;
      const item = document.createElement('li');
      const notePriority = String(note.priority || '').toLowerCase();
      const dotClass = notePriority === 'critical' || notePriority === 'high' ? 'pending' : 'done';
      item.className = 'recent-item';
      item.innerHTML = `
        <span class="status-dot ${dotClass}"></span>
        <div class="recent-main">
          <strong>${note.title || 'Notification'}</strong>
          <span>${note.message || ''}</span>
        </div>
        <span class="recent-state">${note.bin_code || ''}</span>
      `;
      recentList.appendChild(item);
    });
    (data.pickups || [])
      .slice(0, 4)
      .forEach((pickup) => {
        const pickupText = `${pickup.bin_code || ''} ${pickup.zone || ''} ${pickup.status || ''}`;
        if (!matchesQuery(pickupText, updateSearch)) return;
        const item = document.createElement('li');
        const state = pickup.status === 'Completed' ? 'Collected' : 'Assigned';
        item.className = 'recent-item';
        item.innerHTML = `
          <span class="status-dot ${pickup.status === 'Completed' ? 'done' : 'pending'}"></span>
          <div class="recent-main">
            <strong>${pickup.bin_code}</strong>
            <span>${pickup.zone || 'Zone'}</span>
          </div>
          <span class="recent-state">${state}</span>
        `;
        recentList.appendChild(item);
      });
    if (!recentList.children.length) {
      recentList.innerHTML = '<li>No matching updates.</li>';
    }
  }

  renderWorkerActionBins(data.pickups || []);
  renderWorkerMap(data);
}

function setActionStatus(message, isError = false) {
  const status = document.getElementById('action-status');
  if (!status) {
    return;
  }
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function renderWorkerActionBins(pickups) {
  const select = document.getElementById('action-bin-select');
  if (!select) {
    return;
  }

  const selected = select.value;
  select.innerHTML = '<option value="">Select Bin</option>';
  pickups
    .filter((pickup) => pickup.status === 'Assigned')
    .forEach((pickup) => {
      const option = document.createElement('option');
      option.value = pickup.bin_code;
      option.textContent = `${pickup.bin_code} (${pickup.priority})`;
      select.appendChild(option);
    });

  if (selected) {
    select.value = selected;
  }
}

function bindWorkerActions() {
  const navBtn = document.getElementById('start-navigation-btn');
  const syncBtn = document.getElementById('sync-status-btn');
  const issueBtn = document.getElementById('report-issue-btn');
  const select = document.getElementById('action-bin-select');

  if (!navBtn || !syncBtn || !issueBtn || !select) {
    return;
  }
  if (syncBtn.dataset.bound === '1') {
    return;
  }

  navBtn.addEventListener('click', () => {
    const binCode = select.value;
    if (!binCode) {
      setActionStatus('Please select a bin.', true);
      return;
    }
    const pickup = workerPickupByCode[binCode];
    const lat = pickup?.latitude;
    const lng = pickup?.longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      setActionStatus(`Location not available for ${binCode}.`, true);
      return;
    }

    const target = `${lat},${lng}`;
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const origin = `${position.coords.latitude},${position.coords.longitude}`;
          const url = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(target)}&travelmode=driving`;
          window.open(url, '_blank', 'noopener');
          setActionStatus(`Navigation opened for ${binCode}.`);
        },
        () => {
          const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(target)}`;
          window.open(url, '_blank', 'noopener');
          setActionStatus(`Opened map location for ${binCode}.`);
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 }
      );
      return;
    }

    const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(target)}`;
    window.open(url, '_blank', 'noopener');
    setActionStatus(`Opened map location for ${binCode}.`);
  });

  syncBtn.addEventListener('click', async () => {
    if (!currentToken || !currentUser) {
      return;
    }
    const result = await apiGet('/dashboard/worker', currentToken);
    if (!result.ok) {
      setActionStatus(result.data.error || 'Could not sync status.', true);
      return;
    }
    renderWorkerDashboard(result.data);
    const sensorAuto = (result.data?.auto_sensor_completed || [])
      .filter((row) => row.worker_email === currentUser.email)
      .map((row) => row.bin_code)
      .join(', ');
    if (sensorAuto) {
      setActionStatus(`Sensor confirmed collection: ${sensorAuto}.`);
    } else {
      setActionStatus('Status synced. Waiting for sensor confirmation.');
    }
  });

  issueBtn.addEventListener('click', async () => {
    const binCode = select.value;
    if (!binCode) {
      setActionStatus('Please select a bin.', true);
      return;
    }
    if (!currentToken || !currentUser) {
      return;
    }

    const result = await apiPost('/worker/bins/report-sensor', currentToken, { bin_code: binCode });
    if (!result.ok) {
      setActionStatus(result.data.error || 'Could not send report.', true);
      return;
    }

    setActionStatus(result.data.message || `Sensor issue reported for ${binCode}.`);
    await loadDashboardData(currentUser, currentToken);
  });

  syncBtn.dataset.bound = '1';
}

function renderWorkerMap(data) {
  const mapElement = document.getElementById('worker-map');
  if (!mapElement || typeof L === 'undefined') {
    return;
  }

  const center = data.map_center || { lat: 20.9374, lng: 77.7796, zoom: 13 };
  const mapSearch = getInputQuery('worker-map-search');
  const pickups = data.pickups || [];
  const geofenceStatus = (data.geofence_status || []).filter((row) =>
    matchesWorkerTaskQuery(
      { bin_code: row.bin_code, zone: row.zone, priority: row.priority },
      mapSearch
    )
  );
  const currentLocation = data.current_location || {};
  const priorityRank = { Critical: 0, High: 1, Medium: 2 };
  const priorityColor = (priority) => {
    if (priority === 'Critical') return '#ff2d45';
    if (priority === 'High') return '#f08a24';
    return '#ffe34f';
  };
  const bearingDegrees = (fromLat, fromLng, toLat, toLng) => {
    const fromPoint = workerMap.latLngToLayerPoint([fromLat, fromLng]);
    const toPoint = workerMap.latLngToLayerPoint([toLat, toLng]);
    const dx = toPoint.x - fromPoint.x;
    const dy = toPoint.y - fromPoint.y;
    return (Math.atan2(dy, dx) * 180) / Math.PI;
  };

  if (!workerMap) {
    workerMap = L.map('worker-map').setView([center.lat, center.lng], center.zoom || 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(workerMap);
    workerMarkerLayer = L.layerGroup().addTo(workerMap);
    workerRouteLayer = L.layerGroup().addTo(workerMap);
    if (L.heatLayer) {
      workerHeatLayer = L.heatLayer([], {
        radius: 30,
        blur: 22,
        maxZoom: 17,
        gradient: { 0.2: '#1f9d60', 0.5: '#f1c40f', 0.75: '#f08a24', 1.0: '#d64545' },
      }).addTo(workerMap);
    }
  } else {
    workerMarkerLayer.clearLayers();
    workerRouteLayer.clearLayers();
    if (workerHeatLayer) workerHeatLayer.setLatLngs([]);
  }

  const routePickups = pickups
    .filter(
      (pickup) =>
        pickup.status === 'Assigned' &&
        matchesWorkerTaskQuery(pickup, mapSearch) &&
        typeof pickup.latitude === 'number' &&
        typeof pickup.longitude === 'number'
    )
    .sort((a, b) => {
      const aRank = priorityRank[a.priority] ?? 9;
      const bRank = priorityRank[b.priority] ?? 9;
      if (aRank !== bRank) return aRank - bRank;
      const aTime = Number.isFinite(a.predicted_full_min) ? a.predicted_full_min : 99999;
      const bTime = Number.isFinite(b.predicted_full_min) ? b.predicted_full_min : 99999;
      return aTime - bTime;
    });
  const routePrioritySet = new Set(['Critical', 'High']);
  const visiblePrioritySet = new Set(['Critical', 'High', 'Medium']);
  const routeEligiblePickups = routePickups.filter((pickup) => routePrioritySet.has(String(pickup.priority || '')));
  const distanceKm = (aLat, aLng, bLat, bLng) => {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(bLat - aLat);
    const dLng = toRad(bLng - aLng);
    const lat1 = toRad(aLat);
    const lat2 = toRad(bLat);
    const h =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  };
  const optimizeNearbyOrder = (points, startLat, startLng) => {
    const remaining = points.slice();
    if (!remaining.length) return [];
    const ordered = [];

    let currentIdx = 0;
    if (typeof startLat === 'number' && typeof startLng === 'number') {
      let best = 0;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < remaining.length; i += 1) {
        const d = distanceKm(startLat, startLng, remaining[i].latitude, remaining[i].longitude);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      currentIdx = best;
    }

    let current = remaining.splice(currentIdx, 1)[0];
    ordered.push(current);
    while (remaining.length) {
      let best = 0;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < remaining.length; i += 1) {
        const d = distanceKm(current.latitude, current.longitude, remaining[i].latitude, remaining[i].longitude);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      current = remaining.splice(best, 1)[0];
      ordered.push(current);
    }
    return ordered;
  };
  const routeEligibleOrdered = optimizeNearbyOrder(
    routeEligiblePickups,
    typeof currentLocation.latitude === 'number' ? currentLocation.latitude : null,
    typeof currentLocation.longitude === 'number' ? currentLocation.longitude : null
  );

  const routePoints = routeEligibleOrdered.map((pickup) => [pickup.latitude, pickup.longitude]);
  const fitPoints = [];
  const heatPoints = [];
  let firstInfoSet = false;
  routePickups.forEach((pickup, index) => {
    if (!visiblePrioritySet.has(String(pickup.priority || ''))) {
      return;
    }
    heatPoints.push([
      pickup.latitude,
      pickup.longitude,
      overflowRiskWeight(pickup.fill_percent, pickup.predicted_full_min),
    ]);
    const marker = L.circleMarker([pickup.latitude, pickup.longitude], {
      radius: 8,
      fillColor: priorityColor(pickup.priority),
      color: '#0b1f14',
      weight: 1,
      opacity: 1,
      fillOpacity: 0.9,
    });

    marker.bindPopup(
      `<strong>${index + 1}. ${pickup.bin_code}</strong><br>` +
      `${pickup.zone || ''}<br>` +
      `Priority: ${pickup.priority}<br>` +
      `Distance: ${pickup.distance_km} km<br>` +
      `Status: ${pickup.status}`
    );
    marker.on('click', () =>
      updateMapBinInfo('worker-map-bin-info', {
        code: pickup.bin_code,
        zone: pickup.zone,
        fill_percent: pickup.fill_percent,
        predicted_full_min: pickup.predicted_full_min,
        ai_confidence: pickup.ai_confidence,
        priority: pickup.priority,
        status: pickup.status,
        sensor_status: pickup.sensor_status,
      })
    );
    marker.on('click', () => loadMapBinTrend('worker', pickup.bin_code || pickup.code));
    if (!firstInfoSet) {
      updateMapBinInfo('worker-map-bin-info', {
        code: pickup.bin_code,
        zone: pickup.zone,
        fill_percent: pickup.fill_percent,
        predicted_full_min: pickup.predicted_full_min,
        priority: pickup.priority,
        status: pickup.status,
        sensor_status: pickup.sensor_status,
      });
      loadMapBinTrend('worker', pickup.bin_code || pickup.code);
      firstInfoSet = true;
    }
    marker.addTo(workerMarkerLayer);
    fitPoints.push([pickup.latitude, pickup.longitude]);
  });
  if (workerHeatLayer && heatPoints.length) {
    workerHeatLayer.setLatLngs(heatPoints);
  }

  geofenceStatus.forEach((row) => {
    if (!visiblePrioritySet.has(String(row.priority || ''))) {
      return;
    }
    if (typeof row.latitude !== 'number' || typeof row.longitude !== 'number') {
      return;
    }
    const color = priorityColor(row.priority);
    L.circle([row.latitude, row.longitude], {
      radius: Number(row.radius_m) || 150,
      color,
      weight: 1.6,
      opacity: 0.85,
      fillColor: color,
      fillOpacity: 0.12,
    })
      .bindPopup(
        `<strong>${row.bin_code}</strong><br>` +
        `Zone Radius: ${Math.round(Number(row.radius_m) || 0)}m<br>` +
        `Status: ${row.inside ? 'Inside' : 'Outside'}`
      )
      .on('click', () =>
        (() => {
          updateMapBinInfo('worker-map-bin-info', {
            code: row.bin_code,
            zone: row.zone,
            priority: row.priority,
            status: row.inside ? 'Inside Zone' : 'Outside Zone',
            sensor_status: 'ok',
          });
          loadMapBinTrend('worker', row.bin_code || row.code);
        })()
      )
      .addTo(workerRouteLayer);
  });

  if (typeof currentLocation.latitude === 'number' && typeof currentLocation.longitude === 'number') {
    L.circleMarker([currentLocation.latitude, currentLocation.longitude], {
      radius: 7,
      fillColor: '#4fb5ff',
      color: '#e7f5ff',
      weight: 2,
      opacity: 1,
      fillOpacity: 0.95,
    })
      .bindPopup('<strong>Your Live Location</strong>')
      .addTo(workerMarkerLayer);
    fitPoints.push([currentLocation.latitude, currentLocation.longitude]);
  }

  if (routePoints.length > 1) {
    for (let i = 0; i < routePoints.length - 1; i += 1) {
      const from = routePoints[i];
      const to = routePoints[i + 1];
      const nextPickup = routeEligibleOrdered[i + 1];
      const segmentColor = priorityColor(nextPickup?.priority);

      L.polyline([from, to], {
        color: '#0a1730',
        weight: 7,
        opacity: 0.55,
      }).addTo(workerRouteLayer);

      L.polyline([from, to], {
        color: segmentColor,
        weight: 4.5,
        opacity: 0.98,
      }).addTo(workerRouteLayer);

      const arrowLat = from[0] + (to[0] - from[0]) * 0.65;
      const arrowLng = from[1] + (to[1] - from[1]) * 0.65;
      const angle = bearingDegrees(from[0], from[1], to[0], to[1]);
      L.marker([arrowLat, arrowLng], {
        interactive: false,
        icon: L.divIcon({
          className: '',
          html: `<div style="color:${segmentColor};font-size:18px;font-weight:900;line-height:1;display:block;transform-origin:center;transform:rotate(${angle}deg);text-shadow:0 0 8px ${segmentColor}, 0 0 14px ${segmentColor}, 0 0 2px #ffffff;">&#10148;</div>`,
          iconSize: [18, 18],
          iconAnchor: [9, 9],
        }),
      }).addTo(workerRouteLayer);
    }

    // Route is intentionally shown only for Critical/High bins.
    // Keep user-controlled zoom/position stable: no auto fit/zoom on refresh.
  }
}

function updateLiveStatus() {
  const statusEl = document.getElementById('live-status');
  if (!statusEl) {
    return;
  }

  const now = new Date();
  statusEl.textContent = `Live refresh: 15s | Updated: ${now.toLocaleTimeString()}`;
}

async function loadDashboardData(user, token) {
  if (user.role === 'admin') {
    const result = await apiGet('/dashboard/admin', token);
    if (result.ok) {
      latestAdminData = result.data;
      renderAdminDashboard(result.data);
      updateLiveStatus();
      return;
    }
    const status = document.getElementById('live-status');
    if (status) {
      status.textContent = result.data?.error || `Admin data error (${result.status})`;
      status.classList.add('error');
    }
    return;
  }

  const result = await apiGet('/dashboard/worker', token);
  if (result.ok) {
    latestWorkerData = result.data;
    renderWorkerDashboard(result.data);
    updateLiveStatus();
    return;
  }
  const status = document.getElementById('live-status');
  if (status) {
    status.textContent = result.data?.error || `Worker data error (${result.status})`;
    status.classList.add('error');
  }
}

function startAutoRefresh(user, token) {
  stopAutoRefresh();
  refreshTimer = window.setInterval(async () => {
    if (document.hidden) {
      return;
    }
    await loadDashboardData(user, token);
  }, REFRESH_INTERVAL_MS);
}

function stopAutoRefresh() {
  if (refreshTimer) {
    window.clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

async function pingWorkerLocation(user, token) {
  if (!user || user.role !== 'worker' || !token || !navigator.geolocation) {
    return;
  }

  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const result = await apiPost('/worker/location/ping', token, {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
      });
      if (result.ok && result.data?.auto_assigned?.bin_code) {
        setActionStatus(
          `New assignment: ${result.data.auto_assigned.bin_code} (${result.data.auto_assigned.zone}).`,
          false
        );
      }
      if (result.ok && Array.isArray(result.data?.auto_completed) && result.data.auto_completed.length) {
        const bins = result.data.auto_completed.map((row) => row.bin_code).filter(Boolean).join(', ');
        if (bins) {
          setActionStatus(`Collection updated: ${bins}.`, false);
        }
      }
      if (result.ok && Array.isArray(result.data?.auto_sensor_completed) && result.data.auto_sensor_completed.length) {
        const bins = result.data.auto_sensor_completed
          .filter((row) => row.worker_email === user.email)
          .map((row) => row.bin_code)
          .filter(Boolean)
          .join(', ');
        if (bins) {
          setActionStatus(`Sensor confirmed collection: ${bins}.`, false);
        }
      }
      if (result.ok && Array.isArray(result.data?.auto_assigned_after_completion) && result.data.auto_assigned_after_completion.length) {
        const bins = result.data.auto_assigned_after_completion
          .map((row) => row?.bin_code)
          .filter(Boolean)
          .join(', ');
        if (bins) {
          setActionStatus(`New task assigned: ${bins}.`, false);
        }
      }
      if (
        result.ok &&
        (
          result.data?.geofence?.events?.length ||
          result.data?.auto_assigned ||
          result.data?.auto_completed?.length ||
          result.data?.auto_sensor_completed?.length ||
          result.data?.auto_assigned_after_completion?.length
        )
      ) {
        await loadDashboardData(user, token);
      }
    },
    () => { },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 15000 }
  );
}

function startWorkerGpsTracking(user, token) {
  stopWorkerGpsTracking();
  if (!user || user.role !== 'worker') {
    return;
  }

  pingWorkerLocation(user, token);
  workerGpsTimer = window.setInterval(() => {
    if (document.hidden) {
      return;
    }
    pingWorkerLocation(user, token);
  }, WORKER_GPS_PING_INTERVAL_MS);
}

function stopWorkerGpsTracking() {
  if (workerGpsTimer) {
    window.clearInterval(workerGpsTimer);
    workerGpsTimer = null;
  }
}

function bindSearchInputs() {
  const ids = [
    'admin-global-search',
    'admin-prediction-search',
    'admin-activity-search',
    'admin-zone-search',
    'admin-worker-search',
    'admin-worker-account-search',
    'worker-task-search',
    'worker-update-search',
    'worker-map-search',
  ];

  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (!el || el.dataset.bound === '1') return;
    el.addEventListener('input', () => {
      if (currentUser?.role === 'admin' && latestAdminData) {
        renderAdminDashboard(latestAdminData);
      }
      if (currentUser?.role === 'worker' && latestWorkerData) {
        renderWorkerDashboard(latestWorkerData);
      }
    });
    el.dataset.bound = '1';
  });
}

function bindSidebarNavigation() {
  const navLinks = document.querySelectorAll('.worker-nav a[data-target], .command-nav a[data-target]');
  if (!navLinks.length) {
    return;
  }

  navLinks.forEach((link) => {
    if (link.dataset.bound === '1') {
      return;
    }
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const targetId = link.dataset.target;
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (!targetEl) {
        return;
      }

      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      navLinks.forEach((node) => node.classList.remove('active'));
      link.classList.add('active');
    });
    link.dataset.bound = '1';
  });
}

async function verifySession() {
  const auth = getAuth();
  if (!auth?.token) {
    window.location.href = 'auth.html';
    return;
  }

  try {
    const result = await apiGet('/auth/me', auth.token);

    if (!result.ok) {
      clearAuth();
      window.location.href = 'auth.html';
      return;
    }

    const user = result.data.user;
    setAuth({ token: auth.token, user });
    currentUser = user;
    currentToken = auth.token;

    const requiredRole = currentPageRole();
    if (requiredRole && user.role !== requiredRole) {
      redirectByRole(user.role);
      return;
    }

    const userChip = document.getElementById('user-chip');
    if (userChip) {
      userChip.textContent = `${user.name} (${user.role})`;
    }

    await loadDashboardData(user, auth.token);
    bindWorkerActions();
    bindSearchInputs();
    bindSidebarNavigation();
    startAutoRefresh(user, auth.token);
    startWorkerGpsTracking(user, auth.token);
  } catch {
    stopAutoRefresh();
    stopWorkerGpsTracking();
    clearAuth();
    window.location.href = 'auth.html';
  }
}

const logoutBtn = document.getElementById('logout-btn');
if (logoutBtn) {
  logoutBtn.addEventListener('click', async () => {
    const auth = getAuth();

    try {
      stopAutoRefresh();
      stopWorkerGpsTracking();
      if (auth?.token) {
        await fetch(`${API_BASE}/auth/logout`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${auth.token}`,
          },
        });
      }
    } finally {
      clearAuth();
      window.location.href = 'auth.html';
    }
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    return;
  }

  const auth = getAuth();
  if (auth?.token && auth?.user) {
    loadDashboardData(auth.user, auth.token);
    if (auth.user.role === 'worker') {
      pingWorkerLocation(auth.user, auth.token);
    }
  }
});

window.addEventListener('beforeunload', () => {
  stopAutoRefresh();
  stopWorkerGpsTracking();
});

verifySession();
