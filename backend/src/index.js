import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, validateConfig } from './config.js';
import { requireAdmin, requireTeamMember } from './middleware/auth.js';
import {
  addOrReactivateTeamMember,
  ensureSheetInitialized,
  findAlbumByPatientId,
  listAlbums,
  listTeamMembers,
  recordNewAlbum,
  removeTeamMember,
  updateAlbumAfterAppend,
} from './sheets.js';
import { createAlbum, formatAlbumTitle, uploadPhotosToAlbum } from './photos.js';
import {
  createPickerSession,
  deletePickerSession,
  downloadPickedMedia,
  getPickerSession,
  listPickedMediaItems,
} from './picker.js';
import { extractTextWithVision } from './vision.js';

validateConfig();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '../../frontend');

const app = express();
app.use(express.json({ limit: '2mb' }));

// In-memory upload buffer (max 100 MB per file for photos & clinical videos, up to 40 files per visit)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 40 },
});

function formatVisitDivider(visitType, dateStr) {
  const date = dateStr ? new Date(dateStr) : new Date();
  const formatted = Number.isNaN(date.getTime())
    ? new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const label = visitType === 'OPD Review' ? 'OPD Review' : 'Initial';
  return `${label} – ${formatted}`;
}

// ---------------------------------------------------------------------------
// Public config & health check
// ---------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get('/api/config', (_req, res) => {
  res.json({
    googleClientId: config.googleClientId,
    devBypass: config.allowLocalDevBypass,
    pickerScope: 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly',
    visionEnabled: Boolean(config.googleVisionApiKey),
  });
});

// ---------------------------------------------------------------------------
// High-accuracy Discharge Summary OCR via Google Cloud Vision API
// ---------------------------------------------------------------------------
app.post('/api/ocr', requireTeamMember, upload.single('image'), async (req, res) => {
  if (!config.googleVisionApiKey) {
    return res.status(503).json({
      error: 'Google Cloud Vision API key is not configured on the server.',
      fallback: true,
    });
  }
  if (!req.file?.buffer) {
    return res.status(400).json({ error: 'Image file is required.' });
  }
  try {
    const result = await extractTextWithVision(req.file.buffer);
    res.json(result);
  } catch (err) {
    console.error('[POST /api/ocr]', err);
    res.status(502).json({ error: err.message, fallback: true });
  }
});

// ---------------------------------------------------------------------------
// Authenticated user session check
// ---------------------------------------------------------------------------
app.get('/api/me', requireTeamMember, (req, res) => {
  res.json({ user: req.user });
});

// ---------------------------------------------------------------------------
// Patient / Album endpoints
// ---------------------------------------------------------------------------
app.get('/api/patients', requireTeamMember, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const albums = await listAlbums();
    const filtered = q
      ? albums.filter(
          (a) =>
            a.patientId.toLowerCase().includes(q) ||
            a.patientName.toLowerCase().includes(q) ||
            a.diagnosis.toLowerCase().includes(q)
        )
      : albums;
    res.json({ patients: filtered.reverse() });
  } catch (err) {
    console.error('[GET /api/patients]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/patients/lookup', requireTeamMember, async (req, res) => {
  try {
    const patientId = String(req.query.patientId || '').trim();
    if (!patientId) {
      return res.status(400).json({ error: 'patientId is required' });
    }
    const album = await findAlbumByPatientId(patientId);
    res.json({ found: Boolean(album), album });
  } catch (err) {
    console.error('[GET /api/patients/lookup]', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Single smart endpoint for both NEW cases and OPD REVIEW visits:
 * - Always checks Patient ID in Google Sheet first.
 * - If found -> appends new photos to existing tool-created album with an OPD divider.
 * - If not found -> creates a new album titled "Patient Name, Patient ID, Diagnosis",
 *   uploads photos with an Initial divider, and logs a new row in Albums Log.
 */
app.post('/api/visits/upload', requireTeamMember, upload.array('photos', 40), async (req, res) => {
  try {
    const patientId = String(req.body.patientId || '').trim();
    const patientName = String(req.body.patientName || '').trim();
    const diagnosis = String(req.body.diagnosis || '').trim();
    const procedure = String(req.body.procedure || '').trim();
    const visitDate = String(req.body.visitDate || new Date().toISOString().slice(0, 10)).trim();
    const visitTypeInput = String(req.body.visitType || '').trim();
    const customAlbumTitle = String(req.body.albumTitle || '').trim();

    let tags = [];
    try {
      tags = JSON.parse(req.body.photoTags || '[]');
    } catch {
      tags = [];
    }

    if (!patientId) {
      return res.status(400).json({ error: 'Patient ID is required.' });
    }
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Please attach at least one photo.' });
    }

    const existing = await findAlbumByPatientId(patientId);
    const visitType = visitTypeInput || (existing ? 'OPD Review' : 'Initial');
    const dividerPrefix = visitType === 'OPD Review' ? 'OPD' : 'Initial';
    const dividerText = formatVisitDivider(visitType, visitDate);

    // Build descriptive filenames & descriptions (supports photos and videos)
    const preparedFiles = files.map((file, idx) => {
      const rawTag = String(tags[idx] || 'Pre-op Clinical Photos & Videos').trim();
      const safeTag = rawTag.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '');
      const isVideo = (file.mimetype || '').startsWith('video/');
      const ext = path.extname(file.originalname || '') || (isVideo ? '.mp4' : '.jpg');
      const fileName = `${dividerPrefix}_${visitDate}_${patientId}_${safeTag}_${idx + 1}${ext}`;
      return {
        buffer: file.buffer,
        mimetype: file.mimetype || (isVideo ? 'video/mp4' : 'image/jpeg'),
        fileName,
        description: `${visitType} (${visitDate}) — ${rawTag} — Uploaded by ${req.user.name}`,
      };
    });

    if (existing) {
      const uploadResult = await uploadPhotosToAlbum(
        existing.albumId,
        preparedFiles,
        dividerText
      );
      const updated = await updateAlbumAfterAppend({
        existingAlbum: existing,
        addedPhotos: uploadResult.uploadedCount,
        uploadedBy: req.user.name,
        visitDate,
        diagnosis,
        procedure,
      });
      return res.json({
        mode: 'appended',
        album: updated,
        uploadedCount: uploadResult.uploadedCount,
      });
    }

    // Create new album: "Patient Name, Patient ID, Diagnosis"
    if (!patientName) {
      return res.status(400).json({ error: 'Patient Name is required for a new album.' });
    }
    const albumTitle =
      customAlbumTitle || formatAlbumTitle({ patientName, patientId, diagnosis });
    const createdAlbum = await createAlbum(albumTitle);
    const albumLink = createdAlbum.productUrl || '';
    const uploadResult = await uploadPhotosToAlbum(
      createdAlbum.id,
      preparedFiles,
      dividerText
    );
    const saved = await recordNewAlbum({
      patientId,
      patientName,
      diagnosis,
      procedure,
      initialDate: visitDate,
      photoCount: uploadResult.uploadedCount,
      uploadedBy: req.user.name,
      albumLink,
      albumId: createdAlbum.id,
    });

    return res.json({
      mode: 'created',
      album: saved,
      uploadedCount: uploadResult.uploadedCount,
    });
  } catch (err) {
    console.error('[POST /api/visits/upload]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Admin Team Member Management (dynamic add / remove)
// ---------------------------------------------------------------------------
app.get('/api/team', requireTeamMember, requireAdmin, async (_req, res) => {
  try {
    const members = await listTeamMembers();
    res.json({ members });
  } catch (err) {
    console.error('[GET /api/team]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/team', requireTeamMember, requireAdmin, async (req, res) => {
  try {
    const { name, email, role } = req.body || {};
    const member = await addOrReactivateTeamMember({ name, email, role });
    res.json({ member });
  } catch (err) {
    console.error('[POST /api/team]', err);
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/team/:email', requireTeamMember, requireAdmin, async (req, res) => {
  try {
    const member = await removeTeamMember(decodeURIComponent(req.params.email));
    res.json({ member });
  } catch (err) {
    console.error('[DELETE /api/team]', err);
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Google Photos Picker API proxy (uses the signed-in user's own Picker token)
// ---------------------------------------------------------------------------
function getPickerToken(req, res) {
  const token = String(req.headers['x-picker-token'] || '').trim();
  if (!token) {
    res.status(400).json({ error: 'Missing Google Photos Picker access token.' });
    return null;
  }
  return token;
}

app.post('/api/picker/sessions', requireTeamMember, async (req, res) => {
  const token = getPickerToken(req, res);
  if (!token) return;
  try {
    const maxItemCount = Math.min(50, Math.max(1, Number(req.body?.maxItemCount || 30)));
    const session = await createPickerSession(token, maxItemCount);
    res.json(session);
  } catch (err) {
    console.error('[POST /api/picker/sessions]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/picker/sessions/:id', requireTeamMember, async (req, res) => {
  const token = getPickerToken(req, res);
  if (!token) return;
  try {
    const session = await getPickerSession(token, req.params.id);
    res.json(session);
  } catch (err) {
    console.error('[GET /api/picker/sessions/:id]', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/picker/sessions/:id', requireTeamMember, async (req, res) => {
  const token = getPickerToken(req, res);
  if (!token) return;
  await deletePickerSession(token, req.params.id);
  res.json({ ok: true });
});

app.get('/api/picker/sessions/:id/items', requireTeamMember, async (req, res) => {
  const token = getPickerToken(req, res);
  if (!token) return;
  try {
    const items = await listPickedMediaItems(token, req.params.id);
    res.json({ items });
  } catch (err) {
    console.error('[GET /api/picker/sessions/:id/items]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/picker/download', requireTeamMember, async (req, res) => {
  const token = getPickerToken(req, res);
  if (!token) return;
  try {
    const { baseUrl, mediaType } = req.body || {};
    if (!baseUrl) return res.status(400).json({ error: 'baseUrl is required' });
    const { buffer, contentType } = await downloadPickedMedia(token, baseUrl, mediaType || 'PHOTO');
    res.setHeader('Content-Type', contentType);
    res.send(buffer);
  } catch (err) {
    console.error('[POST /api/picker/download]', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Serve zero-build PWA frontend on the same origin
// ---------------------------------------------------------------------------
app.use(express.static(frontendDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------
app.listen(config.port, async () => {
  console.log(`Clinical Photo Album Tool listening on http://localhost:${config.port}`);
  if (!config.allowLocalDevBypass && config.spreadsheetId && config.ownerRefreshToken) {
    try {
      await ensureSheetInitialized();
      console.log('Google Sheet tabs verified ("Albums Log" & "Team Members").');
    } catch (err) {
      console.warn('[WARN] Could not auto-initialize Google Sheet on startup:', err.message);
    }
  }
});
