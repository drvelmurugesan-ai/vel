import { buildAlbumTitle, shortenDiagnosisForAlbum } from './parser.js';
import { scanDischargeSummary } from './scanner.js';
import { enqueueVisit, getQueuedVisits, removeQueuedVisit } from './queue.js';
import { pickFromGooglePhotos } from './picker.js';
import { initCameraModal, isLiveCameraSupported, openCameraModal } from './camera.js';

const TOKEN_STORAGE_KEY = 'clinical_albums_id_token';

const MEDIA_TAGS = [
  'Pre-op Clinical Photos & Videos',
  'Intra-op Clinical Photos & Videos',
  'Post-op Clinical Photos & Videos',
  'Pre-op Radiology',
  'Intraoperative C-arm Pictures',
  'Post-op Radiology',
  'Follow-up Radiology',
  'Discharge Summary',
];

const state = {
  idToken: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  devBypass: false,
  user: null,
  googleClientId: '',
  pickerScope: '',
  visionEnabled: false,
  photos: [], // { file: File, url: string, tag: 'Clinical' | 'Xray' | 'Discharge' }
  matchedAlbum: null,
  cases: [],
  shortDiagnosisEdited: false,
};

// DOM helper
const $ = (id) => document.getElementById(id);

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.idToken) {
    headers.set('Authorization', `Bearer ${state.idToken}`);
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !state.devBypass) {
      handleSignOut();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Initialization & Auth
// ---------------------------------------------------------------------------
async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  $('visit-date').value = todayIso();
  initCameraModal({
    tags: MEDIA_TAGS,
    onCapture: (file, tag) => {
      addSinglePhoto(file, tag || $('default-photo-tag').value || MEDIA_TAGS[0]);
    },
  });
  bindEvents();
  updateOnlineStatus();
  await refreshQueueBadge();

  try {
    const cfg = await fetch('/api/config').then((r) => r.json());
    state.googleClientId = cfg.googleClientId || '';
    state.pickerScope = cfg.pickerScope || '';
    state.visionEnabled = Boolean(cfg.visionEnabled);
    state.devBypass = Boolean(cfg.devBypass);

    if (state.devBypass) {
      await verifySessionAndEnterApp();
      return;
    }

    if (state.idToken) {
      const ok = await verifySessionAndEnterApp();
      if (ok) return;
    }

    initGoogleSignInButton();
  } catch (err) {
    showAuthError(`Could not reach server: ${err.message}`);
  }
}

function initGoogleSignInButton() {
  if (!state.googleClientId) {
    showAuthError('Server is missing GOOGLE_CLIENT_ID. Check SETUP_GUIDE.md.');
    return;
  }

  const render = () => {
    if (!window.google?.accounts?.id) {
      setTimeout(render, 200);
      return;
    }
    window.google.accounts.id.initialize({
      client_id: state.googleClientId,
      callback: async (response) => {
        state.idToken = response.credential;
        localStorage.setItem(TOKEN_STORAGE_KEY, state.idToken);
        await verifySessionAndEnterApp();
      },
    });
    window.google.accounts.id.renderButton($('google-signin-btn'), {
      theme: 'filled_blue',
      size: 'large',
      width: 260,
      text: 'signin_with',
    });
  };
  render();
}

function showAuthError(msg) {
  const el = $('auth-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function verifySessionAndEnterApp() {
  try {
    const data = await apiFetch('/api/me');
    state.user = data.user;
    $('auth-screen').classList.add('hidden');
    $('auth-error').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
    $('user-name').textContent = state.user.name || state.user.email;

    if (state.user.role === 'Admin') {
      $('nav-admin-btn').classList.remove('hidden');
    } else {
      $('nav-admin-btn').classList.add('hidden');
    }

    // Attempt silent retry of offline queue on sign-in
    if (navigator.onLine) {
      retryQueuedVisits(true);
    }
    return true;
  } catch (err) {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    state.idToken = '';
    showAuthError(err.message);
    initGoogleSignInButton();
    return false;
  }
}

function handleSignOut() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  state.idToken = '';
  state.user = null;
  $('app-shell').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
  initGoogleSignInButton();
}

// ---------------------------------------------------------------------------
// UI Events & Tabs
// ---------------------------------------------------------------------------
function bindEvents() {
  $('signout-btn').addEventListener('click', handleSignOut);

  window.addEventListener('online', () => {
    updateOnlineStatus();
    retryQueuedVisits(true);
  });
  window.addEventListener('offline', updateOnlineStatus);

  // Bottom tab navigation
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Discharge summary scan (camera, gallery, Google Photos, or manual entry)
  $('summary-camera-input').addEventListener('change', (e) => handleSummaryFile(e.target.files?.[0]));
  $('summary-gallery-input').addEventListener('change', (e) => handleSummaryFile(e.target.files?.[0]));
  $('summary-gphotos-btn').addEventListener('click', handlePickSummaryFromGooglePhotos);
  $('manual-entry-btn').addEventListener('click', () => {
    $('patient-details-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('patient-id').focus();
  });

  // Live album title preview updates
  ['patient-name', 'patient-id', 'strip-prefix'].forEach((id) => {
    $(id).addEventListener('input', updateAlbumTitlePreview);
    $(id).addEventListener('change', updateAlbumTitlePreview);
  });
  $('diagnosis').addEventListener('input', () => {
    if (!state.shortDiagnosisEdited) {
      $('album-diagnosis').value = shortenDiagnosisForAlbum($('diagnosis').value);
    }
    updateAlbumTitlePreview();
  });
  $('album-diagnosis').addEventListener('input', () => {
    state.shortDiagnosisEdited = $('album-diagnosis').value.trim().length > 0;
    updateAlbumTitlePreview();
  });

  // Lookup existing album by Patient ID
  $('lookup-btn').addEventListener('click', () => lookupPatientId($('patient-id').value));
  $('patient-id').addEventListener('blur', () => {
    const val = $('patient-id').value.trim();
    if (val) lookupPatientId(val);
  });

  // Clinical photos, videos & radiology (live multi-shot camera + fallback inputs)
  $('open-camera-photo-btn').addEventListener('click', () => launchCameraOrFallback('photo'));
  $('open-camera-video-btn').addEventListener('click', () => launchCameraOrFallback('video'));
  $('photo-camera-input').addEventListener('change', (e) => {
    addPhotoFiles(e.target.files);
    e.target.value = '';
  });
  $('video-camera-input').addEventListener('change', (e) => {
    addPhotoFiles(e.target.files);
    e.target.value = '';
  });
  $('photo-gallery-input').addEventListener('change', (e) => {
    addPhotoFiles(e.target.files);
    e.target.value = '';
  });
  $('photo-gphotos-btn').addEventListener('click', handlePickPhotosFromGooglePhotos);

  $('upload-btn').addEventListener('click', handleUploadVisit);
  $('reset-btn').addEventListener('click', resetCaptureForm);

  // Cases tab
  $('case-search').addEventListener('input', renderCasesList);
  $('refresh-cases-btn').addEventListener('click', loadCases);

  // Queue tab
  $('retry-queue-btn').addEventListener('click', () => retryQueuedVisits(false));

  // Admin tab
  $('add-member-form').addEventListener('submit', handleAddTeamMember);
  $('refresh-team-btn').addEventListener('click', loadTeamMembers);
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });

  if (tabName === 'cases') loadCases();
  if (tabName === 'queue') renderQueueList();
  if (tabName === 'admin' && state.user?.role === 'Admin') loadTeamMembers();
}

function updateOnlineStatus() {
  const pill = $('online-pill');
  if (navigator.onLine) {
    pill.textContent = 'Online';
    pill.className = 'pill pill-online';
  } else {
    pill.textContent = 'Offline';
    pill.className = 'pill pill-offline';
  }
}

// ---------------------------------------------------------------------------
// Step 1 & 2: Scan Summary, Parse, Match Patient ID
// ---------------------------------------------------------------------------
async function handleSummaryFile(file) {
  if (!file) return;
  const statusEl = $('scan-status');
  statusEl.classList.remove('hidden');
  statusEl.textContent = 'Preparing scan...';

  // Attach the discharge summary photo itself as the first photo in the album
  addSinglePhoto(file, 'Discharge Summary');

  try {
    const parsed = await scanDischargeSummary(
      file,
      (msg) => {
        statusEl.textContent = msg;
      },
      { idToken: state.idToken, visionEnabled: state.visionEnabled }
    );

    if (parsed.patientId) $('patient-id').value = parsed.patientId;
    if (parsed.patientName) $('patient-name').value = parsed.patientName;
    if (parsed.diagnosis) {
      $('diagnosis').value = parsed.diagnosis;
      state.shortDiagnosisEdited = false;
      $('album-diagnosis').value = parsed.shortDiagnosis || shortenDiagnosisForAlbum(parsed.diagnosis);
    }
    if (parsed.procedure) $('procedure').value = parsed.procedure;
    if (parsed.visitDate) $('visit-date').value = parsed.visitDate;

    updateAlbumTitlePreview();

    if (parsed.patientId && navigator.onLine) {
      await lookupPatientId(parsed.patientId);
    }
  } catch (err) {
    statusEl.textContent = `Could not auto-read summary: ${err.message}. You can type the fields manually.`;
  }
}

function renderPickerFallbackLink(statusEl, url) {
  statusEl.innerHTML = `Tap below to open Google Photos (make sure it opens in <b>${escapeHtml(state.user?.email || 'your signed-in account')}</b>), select your items, tap <b>Done</b>, and return to this tab:<br>
    <a href="${escapeHtml(url)}" target="_blank" rel="noopener" class="btn btn-primary" style="margin-top:8px;width:100%;text-decoration:none;padding:10px;font-size:13px;">Open Google Photos Picker ↗</a>`;
}

async function handlePickSummaryFromGooglePhotos() {
  const statusEl = $('scan-status');
  statusEl.classList.remove('hidden');
  try {
    const files = await pickFromGooglePhotos({
      googleClientId: state.googleClientId,
      pickerScope: state.pickerScope,
      loginHint: state.user?.email || '',
      idToken: state.idToken,
      maxItems: 1,
      onStatus: (msg) => { statusEl.textContent = msg; },
      onPickerUrl: (url) => renderPickerFallbackLink(statusEl, url),
    });
    if (files.length === 0) {
      statusEl.textContent = 'No photo selected from Google Photos.';
      return;
    }
    await handleSummaryFile(files[0]);
  } catch (err) {
    statusEl.textContent = `Google Photos Picker error: ${err.message}`;
  }
}

async function handlePickPhotosFromGooglePhotos() {
  const statusEl = $('gphotos-status');
  statusEl.classList.remove('hidden');
  try {
    const files = await pickFromGooglePhotos({
      googleClientId: state.googleClientId,
      pickerScope: state.pickerScope,
      loginHint: state.user?.email || '',
      idToken: state.idToken,
      maxItems: 30,
      onStatus: (msg) => { statusEl.textContent = msg; },
      onPickerUrl: (url) => renderPickerFallbackLink(statusEl, url),
    });
    if (files.length === 0) {
      statusEl.textContent = 'No photos selected from Google Photos.';
      return;
    }
    addPhotoFiles(files);
    statusEl.textContent = `Imported ${files.length} item(s) from Google Photos.`;
  } catch (err) {
    statusEl.textContent = `Google Photos Picker error: ${err.message}`;
  }
}

function updateAlbumTitlePreview() {
  const shortDiag = $('album-diagnosis').value.trim() || shortenDiagnosisForAlbum($('diagnosis').value);
  const title = buildAlbumTitle({
    patientName: $('patient-name').value,
    patientId: $('patient-id').value,
    diagnosis: shortDiag,
    stripPrefix: $('strip-prefix').checked,
  });
  if (!state.matchedAlbum) {
    $('album-title-preview').value = title;
  }
}

async function lookupPatientId(rawId) {
  const patientId = String(rawId || '').trim();
  const banner = $('match-banner');
  if (!patientId) {
    state.matchedAlbum = null;
    banner.classList.add('hidden');
    return;
  }

  try {
    const res = await apiFetch(`/api/patients/lookup?patientId=${encodeURIComponent(patientId)}`);
    if (res.found && res.album) {
      state.matchedAlbum = res.album;
      $('visit-type').value = 'OPD Review';
      $('visit-date').value = todayIso();
      if (!$('patient-name').value) $('patient-name').value = res.album.patientName;
      if (!$('diagnosis').value) $('diagnosis').value = res.album.diagnosis;
      if (!$('procedure').value) $('procedure').value = res.album.procedure;
      $('album-title-preview').value = `${res.album.patientName}, ${res.album.patientId}, ${res.album.diagnosis}`;

      banner.className = 'match-banner match-existing';
      banner.innerHTML = `<strong>Existing Patient Found — OPD Review</strong><br>
        New photos will be added to <b>${escapeHtml(res.album.patientName)} (${escapeHtml(res.album.patientId)})</b>
        &middot; Visits: ${res.album.visitCount} &middot; Tool photos: ${res.album.photoCount}`;
      banner.classList.remove('hidden');
    } else {
      state.matchedAlbum = null;
      $('visit-type').value = 'Initial';
      updateAlbumTitlePreview();
      banner.className = 'match-banner match-new';
      banner.innerHTML = `<strong>New Patient</strong><br>
        A new Google Photos album will be created with the title shown below.`;
      banner.classList.remove('hidden');
    }
  } catch (err) {
    console.warn('Lookup failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Step 3: Photo Management
// ---------------------------------------------------------------------------
async function launchCameraOrFallback(mode) {
  const defaultTag = $('default-photo-tag').value || MEDIA_TAGS[0];
  if (isLiveCameraSupported()) {
    try {
      await openCameraModal({ mode, defaultTag });
      return;
    } catch (err) {
      const statusEl = $('gphotos-status');
      statusEl.classList.remove('hidden');
      statusEl.textContent = `Camera permission needed (${err.message}). Opening standard picker instead...`;
    }
  }
  if (mode === 'video') {
    $('video-camera-input').click();
  } else {
    $('photo-camera-input').click();
  }
}

function addSinglePhoto(file, tag) {
  const url = URL.createObjectURL(file);
  state.photos.push({ file, url, tag });
  renderPhotos();
}

function addPhotoFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  const defaultTag = $('default-photo-tag').value || MEDIA_TAGS[0];
  Array.from(fileList).forEach((file) => {
    addSinglePhoto(file, defaultTag);
  });
}

function renderPhotos() {
  const grid = $('photo-list');
  grid.innerHTML = '';
  state.photos.forEach((item, index) => {
    const isVideo = (item.file?.type || '').startsWith('video/');
    const optionsHtml = MEDIA_TAGS.map(
      (t) => `<option value="${escapeHtml(t)}" ${item.tag === t ? 'selected' : ''}>${escapeHtml(t)}</option>`
    ).join('');
    const mediaHtml = isVideo
      ? `<video src="${item.url}" muted playsinline preload="metadata"></video><span class="video-badge">🎥 Video</span>`
      : `<img src="${item.url}" alt="${escapeHtml(item.tag)}" />`;
    const div = document.createElement('div');
    div.className = 'photo-item';
    div.innerHTML = `
      ${mediaHtml}
      <button type="button" class="photo-remove" data-idx="${index}" title="Remove">&times;</button>
      <select data-idx="${index}">${optionsHtml}</select>
    `;
    div.querySelector('.photo-remove').addEventListener('click', () => {
      URL.revokeObjectURL(item.url);
      state.photos.splice(index, 1);
      renderPhotos();
    });
    div.querySelector('select').addEventListener('change', (e) => {
      state.photos[index].tag = e.target.value;
    });
    grid.appendChild(div);
  });
}

// ---------------------------------------------------------------------------
// Upload / Offline Queue
// ---------------------------------------------------------------------------
async function handleUploadVisit() {
  const patientId = $('patient-id').value.trim();
  const patientName = $('patient-name').value.trim();
  const diagnosis = $('diagnosis').value.trim();
  const procedure = $('procedure').value.trim();
  const visitType = $('visit-type').value;
  const visitDate = $('visit-date').value || todayIso();
  const albumTitle = $('album-title-preview').value.trim();

  if (!patientId) {
    showFeedback('Please enter or scan the Patient ID.', true);
    return;
  }
  if (!state.matchedAlbum && !patientName) {
    showFeedback('Please enter the Patient Name to create a new album.', true);
    return;
  }
  if (state.photos.length === 0) {
    showFeedback('Please add at least one photo (discharge summary, clinical photo, or X-ray).', true);
    return;
  }

  const payload = {
    patientId,
    patientName,
    diagnosis,
    procedure,
    visitType,
    visitDate,
    albumTitle,
    photoTags: state.photos.map((p) => p.tag),
    files: state.photos.map((p) => p.file),
  };

  if (!navigator.onLine) {
    await enqueueVisit(payload);
    await refreshQueueBadge();
    showFeedback('You are offline. Saved safely to the Offline Queue — it will upload automatically once connected.', false);
    resetCaptureForm(false);
    return;
  }

  const btn = $('upload-btn');
  btn.disabled = true;
  btn.textContent = 'Uploading to Google Photos...';

  try {
    const result = await sendVisitToServer(payload);
    const linkHtml = result.album?.albumLink
      ? ` <a href="${escapeHtml(result.album.albumLink)}" target="_blank" rel="noopener">Open Album ↗</a>`
      : '';
    const actionLabel = result.mode === 'appended' ? 'Added to existing album' : 'Created new album';
    showFeedback(
      `<strong>${actionLabel}:</strong> ${escapeHtml(result.album.patientName)} (${escapeHtml(result.album.patientId)}) — ${result.uploadedCount} photo(s) uploaded.${linkHtml}`,
      false
    );
    resetCaptureForm(false);
  } catch (err) {
    // Save to offline queue on network failure
    await enqueueVisit(payload);
    await refreshQueueBadge();
    showFeedback(
      `Upload paused (${escapeHtml(err.message)}). Saved to Offline Queue so you can retry with one tap.`,
      true
    );
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save & Upload to Google Photos';
  }
}

async function sendVisitToServer(payload) {
  const form = new FormData();
  form.append('patientId', payload.patientId);
  form.append('patientName', payload.patientName);
  form.append('diagnosis', payload.diagnosis);
  form.append('procedure', payload.procedure);
  form.append('visitType', payload.visitType);
  form.append('visitDate', payload.visitDate);
  form.append('albumTitle', payload.albumTitle || '');
  form.append('photoTags', JSON.stringify(payload.photoTags || []));
  for (const file of payload.files) {
    form.append('photos', file, file.name || 'photo.jpg');
  }
  return apiFetch('/api/visits/upload', { method: 'POST', body: form });
}

function showFeedback(html, isError = false) {
  const box = $('upload-feedback');
  box.innerHTML = html;
  box.className = isError ? 'feedback-box error' : 'feedback-box';
  box.classList.remove('hidden');
}

function resetCaptureForm(clearFeedback = true) {
  state.photos.forEach((p) => URL.revokeObjectURL(p.url));
  state.photos = [];
  state.matchedAlbum = null;
  renderPhotos();
  state.shortDiagnosisEdited = false;
  $('patient-id').value = '';
  $('patient-name').value = '';
  $('diagnosis').value = '';
  $('album-diagnosis').value = '';
  $('procedure').value = '';
  $('album-title-preview').value = '';
  $('visit-type').value = 'Initial';
  $('visit-date').value = todayIso();
  $('match-banner').classList.add('hidden');
  $('scan-status').classList.add('hidden');
  if (clearFeedback) $('upload-feedback').classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Cases Log Tab
// ---------------------------------------------------------------------------
async function loadCases() {
  const container = $('cases-list');
  container.innerHTML = '<div class="hint">Loading albums...</div>';
  try {
    const data = await apiFetch('/api/patients');
    state.cases = data.patients || [];
    renderCasesList();
  } catch (err) {
    container.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  }
}

function renderCasesList() {
  const q = $('case-search').value.trim().toLowerCase();
  const container = $('cases-list');
  const list = q
    ? state.cases.filter(
        (c) =>
          c.patientId.toLowerCase().includes(q) ||
          c.patientName.toLowerCase().includes(q) ||
          c.diagnosis.toLowerCase().includes(q)
      )
    : state.cases;

  if (list.length === 0) {
    container.innerHTML = '<div class="hint">No matching cases found yet.</div>';
    return;
  }

  container.innerHTML = '';
  list.forEach((c) => {
    const card = document.createElement('div');
    card.className = 'list-card';
    card.innerHTML = `
      <div class="list-card-title">${escapeHtml(c.patientName)}, ${escapeHtml(c.patientId)}</div>
      <div class="list-card-meta">
        ${escapeHtml(c.diagnosis || '—')}<br>
        ${c.procedure ? `<b>Procedure:</b> ${escapeHtml(c.procedure)}<br>` : ''}
        Initial: ${escapeHtml(c.initialDate || '—')} &middot;
        Last OPD: ${escapeHtml(c.lastOpdDate || '—')} &middot;
        Visits: ${c.visitCount} &middot;
        Tool photos: ${c.photoCount}
        ${c.uploadedBy ? `<br>By: ${escapeHtml(c.uploadedBy)}` : ''}
      </div>
      <div class="list-card-actions">
        <button class="btn-inline" type="button" data-action="opd">+ Add OPD / WhatsApp Photos</button>
        ${c.albumLink ? `<a class="btn btn-secondary" style="padding:6px 10px;font-size:12px;text-decoration:none;" href="${escapeHtml(c.albumLink)}" target="_blank" rel="noopener">Open Album ↗</a>` : ''}
      </div>
    `;
    card.querySelector('[data-action="opd"]').addEventListener('click', () => {
      switchTab('capture');
      $('patient-id').value = c.patientId;
      $('patient-name').value = c.patientName;
      $('diagnosis').value = c.diagnosis;
      $('procedure').value = c.procedure;
      lookupPatientId(c.patientId);
    });
    container.appendChild(card);
  });
}

// ---------------------------------------------------------------------------
// Offline Queue Tab
// ---------------------------------------------------------------------------
async function refreshQueueBadge() {
  const items = await getQueuedVisits();
  const badge = $('queue-badge');
  if (items.length > 0) {
    badge.textContent = String(items.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

async function renderQueueList() {
  const container = $('queue-list');
  const items = await getQueuedVisits();
  if (items.length === 0) {
    container.innerHTML = '<div class="hint">Queue is empty — all visits are uploaded.</div>';
    return;
  }
  container.innerHTML = items
    .map(
      (item) => `
      <div class="list-card">
        <div class="list-card-title">${escapeHtml(item.patientName || 'Unknown')} (${escapeHtml(item.patientId)})</div>
        <div class="list-card-meta">
          ${escapeHtml(item.visitType)} &middot; ${escapeHtml(item.visitDate)} &middot; ${(item.files || []).length} photo(s)<br>
          Queued: ${escapeHtml((item.createdAt || '').slice(0, 16).replace('T', ' '))}
        </div>
      </div>`
    )
    .join('');
}

async function retryQueuedVisits(silent = false) {
  if (!navigator.onLine) return;
  const items = await getQueuedVisits();
  if (items.length === 0) return;

  for (const item of items) {
    try {
      await sendVisitToServer(item);
      await removeQueuedVisit(item.id);
    } catch (err) {
      if (!silent) {
        alert(`Could not upload ${item.patientId}: ${err.message}`);
      }
      break;
    }
  }
  await refreshQueueBadge();
  renderQueueList();
}

// ---------------------------------------------------------------------------
// Admin Team Member Management Tab
// ---------------------------------------------------------------------------
async function loadTeamMembers() {
  const container = $('team-list');
  container.innerHTML = '<div class="hint">Loading team list...</div>';
  try {
    const data = await apiFetch('/api/team');
    const members = data.members || [];
    if (members.length === 0) {
      container.innerHTML = '<div class="hint">No team members added yet.</div>';
      return;
    }
    container.innerHTML = '';
    members.forEach((m) => {
      const isActive = m.status.toLowerCase() === 'active';
      const isOwner = m.email === state.user?.email;
      const card = document.createElement('div');
      card.className = 'list-card';
      card.innerHTML = `
        <div class="row-between" style="margin-bottom:0;">
          <div>
            <div class="list-card-title">
              ${escapeHtml(m.name)}
              <span class="status-tag ${isActive ? 'status-active' : 'status-removed'}">${escapeHtml(m.status)}</span>
            </div>
            <div class="list-card-meta">
              ${escapeHtml(m.email)} &middot; ${escapeHtml(m.role)}
              ${m.addedDate ? `<br>Added: ${escapeHtml(m.addedDate)}` : ''}
              ${m.removedDate ? ` &middot; Removed: ${escapeHtml(m.removedDate)}` : ''}
            </div>
          </div>
          ${isActive && !isOwner ? `<button class="btn-danger-sm" type="button">Remove</button>` : ''}
        </div>
      `;
      const removeBtn = card.querySelector('.btn-danger-sm');
      if (removeBtn) {
        removeBtn.addEventListener('click', async () => {
          if (!confirm(`Remove ${m.name} (${m.email})? They will immediately lose access to the app.`)) return;
          try {
            await apiFetch(`/api/team/${encodeURIComponent(m.email)}`, { method: 'DELETE' });
            await loadTeamMembers();
          } catch (err) {
            alert(err.message);
          }
        });
      }
      container.appendChild(card);
    });
  } catch (err) {
    container.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  }
}

async function handleAddTeamMember(e) {
  e.preventDefault();
  const name = $('member-name').value.trim();
  const email = $('member-email').value.trim();
  const role = $('member-role').value;
  if (!name || !email) return;

  try {
    await apiFetch('/api/team', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, role }),
    });
    $('member-name').value = '';
    $('member-email').value = '';
    $('member-role').value = 'Member';
    await loadTeamMembers();
  } catch (err) {
    alert(err.message);
  }
}

init();
