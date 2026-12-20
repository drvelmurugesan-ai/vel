import { getOwnerAccessToken } from './googleAuth.js';

const PHOTOS_BASE = 'https://photoslibrary.googleapis.com/v1';

async function photosFetch(url, options = {}) {
  const token = await getOwnerAccessToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google Photos API error (${res.status}): ${body}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

/**
 * Formats album title strictly as: "Patient Name, Patient ID, Diagnosis"
 * Google Photos album titles support up to 500 characters.
 */
export function formatAlbumTitle({ patientName, patientId, diagnosis }) {
  const parts = [patientName, patientId, diagnosis]
    .map((s) => String(s || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const title = parts.join(', ');
  return title.length > 480 ? `${title.slice(0, 477)}...` : title;
}

/**
 * Creates a new app-created Google Photos album.
 * Manual additions from the Google Photos app continue to work on this album.
 */
export async function createAlbum(title) {
  return photosFetch(`${PHOTOS_BASE}/albums`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ album: { title } }),
  });
}

/**
 * Inserts a text header card inside an app-created album (e.g., "OPD Review – 20 Dec 2026").
 */
export async function addTextDivider(albumId, text) {
  try {
    await photosFetch(`${PHOTOS_BASE}/albums/${encodeURIComponent(albumId)}:addEnrichment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        newEnrichmentItem: {
          textEnrichment: { text },
        },
        albumPosition: {
          position: 'LAST_IN_ALBUM',
        },
      }),
    });
  } catch (err) {
    // Non-fatal: still allow photo upload even if divider fails
    console.warn(`[WARN] Could not add text divider to album ${albumId}:`, err.message);
  }
}

/**
 * Uploads raw image bytes to Google Photos and returns an uploadToken.
 */
async function uploadPhotoBytes(buffer, mimeType, fileName) {
  const token = await getOwnerAccessToken();
  const res = await fetch(`${PHOTOS_BASE}/uploads`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'X-Goog-Upload-Content-Type': mimeType || 'image/jpeg',
      'X-Goog-Upload-Protocol': 'raw',
      'X-Goog-Upload-File-Name': fileName,
    },
    body: buffer,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Google Photos upload failed (${res.status}): ${body}`);
  }
  return res.text();
}

/**
 * Uploads a batch of photo files directly into an app-created Google Photos album.
 * Files must be objects: { buffer, mimetype, fileName, description }.
 * Google Photos allows up to 50 items per batchCreate call.
 */
export async function uploadPhotosToAlbum(albumId, files, visitDividerText = '') {
  if (!files || files.length === 0) {
    return { uploadedCount: 0, mediaItemIds: [] };
  }

  if (visitDividerText) {
    await addTextDivider(albumId, visitDividerText);
  }

  const uploadTokens = [];
  for (const file of files) {
    const uploadToken = await uploadPhotoBytes(
      file.buffer,
      file.mimetype,
      file.fileName
    );
    uploadTokens.push({
      uploadToken,
      fileName: file.fileName,
      description: file.description || '',
    });
  }

  const mediaItemIds = [];
  // Chunk into batches of 50 (Google Photos API limit)
  for (let i = 0; i < uploadTokens.length; i += 50) {
    const chunk = uploadTokens.slice(i, i + 50);
    const result = await photosFetch(`${PHOTOS_BASE}/mediaItems:batchCreate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        albumId,
        newMediaItems: chunk.map((item) => ({
          description: item.description,
          simpleMediaItem: {
            fileName: item.fileName,
            uploadToken: item.uploadToken,
          },
        })),
      }),
    });

    for (const r of result.newMediaItemResults || []) {
      if (r.mediaItem?.id) {
        mediaItemIds.push(r.mediaItem.id);
      }
    }
  }

  return {
    uploadedCount: mediaItemIds.length,
    mediaItemIds,
  };
}
