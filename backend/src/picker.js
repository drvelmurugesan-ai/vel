const PICKER_BASE = 'https://photospicker.googleapis.com/v1';

async function pickerFetch(url, accessToken, options = {}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google Photos Picker API error (${res.status}): ${body}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

export async function createPickerSession(accessToken, maxItemCount = 30) {
  return pickerFetch(`${PICKER_BASE}/sessions`, accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pickingConfig: {
        maxItemCount: String(maxItemCount),
      },
    }),
  });
}

export async function getPickerSession(accessToken, sessionId) {
  return pickerFetch(
    `${PICKER_BASE}/sessions/${encodeURIComponent(sessionId)}`,
    accessToken
  );
}

export async function deletePickerSession(accessToken, sessionId) {
  try {
    await pickerFetch(
      `${PICKER_BASE}/sessions/${encodeURIComponent(sessionId)}`,
      accessToken,
      { method: 'DELETE' }
    );
  } catch (err) {
    console.warn(`[WARN] Could not delete picker session ${sessionId}:`, err.message);
  }
}

export async function listPickedMediaItems(accessToken, sessionId) {
  const items = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({
      sessionId,
      pageSize: '50',
      ...(pageToken ? { pageToken } : {}),
    });
    const data = await pickerFetch(
      `${PICKER_BASE}/mediaItems?${qs.toString()}`,
      accessToken
    );
    if (Array.isArray(data.mediaItems)) {
      items.push(...data.mediaItems);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return items;
}

/**
 * Downloads a single picked photo or video's raw bytes using the user's Picker bearer token.
 * Restricts URLs strictly to Google's googleusercontent.com host for safety.
 * Uses `=dv` for videos and `=d` for photos per Google Photos Picker API docs.
 */
export async function downloadPickedMedia(accessToken, baseUrl, mediaType = 'PHOTO') {
  const parsed = new URL(baseUrl);
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname.endsWith('.googleusercontent.com')
  ) {
    throw new Error('Invalid Google Photos media URL.');
  }

  const suffix = mediaType === 'VIDEO' ? '=dv' : '=d';
  const downloadUrl = `${baseUrl}${suffix}`;
  const res = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to download picked media (${res.status}): ${body}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const contentType =
    res.headers.get('content-type') ||
    (mediaType === 'VIDEO' ? 'video/mp4' : 'image/jpeg');
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType,
  };
}
