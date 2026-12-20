/**
 * Google Photos Picker integration for the PWA.
 * Each team member authorizes access ONLY to photos they explicitly pick from
 * their own Google Photos library — never the owner's personal library.
 */

let cachedAccessToken = '';
let tokenExpiresAt = 0;

function requestPickerAccessToken(googleClientId, pickerScope, loginHint = '') {
  if (cachedAccessToken && Date.now() < tokenExpiresAt - 60_000) {
    return Promise.resolve(cachedAccessToken);
  }
  return new Promise((resolve, reject) => {
    const oauth2 = window.google && window.google.accounts && window.google.accounts.oauth2;
    if (!oauth2) {
      reject(new Error('Google Identity Services not loaded yet. Please refresh and try again.'));
      return;
    }
    const tokenClient = oauth2.initTokenClient({
      client_id: googleClientId,
      scope: pickerScope,
      hint: loginHint || undefined,
      callback: (resp) => {
        if (resp.error) {
          reject(new Error(resp.error_description || resp.error));
          return;
        }
        cachedAccessToken = resp.access_token;
        tokenExpiresAt = Date.now() + Number(resp.expires_in || 3500) * 1000;
        resolve(cachedAccessToken);
      },
      error_callback: (err) => {
        reject(new Error((err && err.message) || 'Google Photos Picker sign-in was cancelled.'));
      },
    });
    tokenClient.requestAccessToken({ prompt: '' });
  });
}

function parsePollSeconds(str) {
  const match = String(str || '3s').match(/([\d.]+)/);
  const secs = match ? Number(match[1]) : 3;
  return Math.max(2, Math.min(10, secs));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function pickFromGooglePhotos({
  googleClientId,
  pickerScope,
  loginHint,
  idToken,
  maxItems = 30,
  onStatus = () => {},
  onPickerUrl = () => {},
}) {
  onStatus('Connecting to your Google Photos...');
  const pickerToken = await requestPickerAccessToken(googleClientId, pickerScope, loginHint);

  const authHeaders = {
    'X-Picker-Token': pickerToken,
    ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
  };

  const sessionRes = await fetch('/api/picker/sessions', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxItemCount: maxItems }),
  });
  const session = await sessionRes.json();
  if (!sessionRes.ok) {
    throw new Error(session.error || 'Could not start Google Photos Picker.');
  }

  const sessionId = session['id'];
  const pickerUri = session['pickerUri'];
  const pollingConfig = session['pollingConfig'] || {};

  // Try opening with /autoclose; if blocked, use plain pickerUri on a direct link
  const popup = window.open(`${pickerUri}/autoclose`, '_blank');
  if (!popup) {
    onPickerUrl(pickerUri);
  } else {
    onStatus('Select your photos/videos in the Google Photos window and tap Done...');
  }

  const pollMs = parsePollSeconds(pollingConfig.pollInterval) * 1000;
  const timeoutSecMatch = String(pollingConfig.timeoutIn || '900s').match(/([\d.]+)/);
  const timeoutMs = Math.max(5 * 60 * 1000, Math.min(30 * 60 * 1000, Number(timeoutSecMatch?.[1] || 900) * 1000));
  const deadline = Date.now() + timeoutMs;
  let ready = false;

  while (Date.now() < deadline) {
    await sleep(pollMs);
    const statusRes = await fetch(
      `/api/picker/sessions/${encodeURIComponent(sessionId)}`,
      { headers: authHeaders }
    );
    const statusData = await statusRes.json();
    if (!statusRes.ok) {
      throw new Error(statusData.error || 'Picker session check failed.');
    }
    if (statusData.mediaItemsSet) {
      ready = true;
      break;
    }
  }

  if (!ready) {
    return [];
  }

  onStatus('Fetching selected photos from Google Photos...');
  const listRes = await fetch(
    `/api/picker/sessions/${encodeURIComponent(sessionId)}/items`,
    { headers: authHeaders }
  );
  const listData = await listRes.json();
  if (!listRes.ok) {
    throw new Error(listData.error || 'Could not list selected photos.');
  }

  const items = (listData.items || []).filter(
    (item) =>
      item &&
      item.mediaFile &&
      item.mediaFile.baseUrl &&
      (!item.type || item.type === 'PHOTO' || item.type === 'VIDEO')
  );

  const files = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const mediaType = item.type === 'VIDEO' ? 'VIDEO' : 'PHOTO';
    onStatus(`Importing item ${i + 1} of ${items.length} from Google Photos...`);
    const dlRes = await fetch('/api/picker/download', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: item.mediaFile.baseUrl, mediaType }),
    });
    if (!dlRes.ok) continue;
    const blob = await dlRes.blob();
    const fallbackMime = mediaType === 'VIDEO' ? 'video/mp4' : 'image/jpeg';
    const fallbackExt = mediaType === 'VIDEO' ? 'mp4' : 'jpg';
    const mime = item.mediaFile.mimeType || blob.type || fallbackMime;
    const fname = item.mediaFile.filename || `google_media_${i + 1}.${fallbackExt}`;
    files.push(new File([blob], fname, { type: mime }));
  }

  fetch(`/api/picker/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    headers: authHeaders,
  }).catch(() => {});

  return files;
}
