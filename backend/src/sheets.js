import { google } from 'googleapis';
import { config } from './config.js';
import { getOwnerOAuthClient } from './googleAuth.js';

const ALBUMS_HEADERS = [
  'Patient ID',
  'Patient Name',
  'Diagnosis',
  'Procedure Done',
  'Initial Date',
  'Last OPD Date',
  'Visit Count',
  'Tool-Uploaded Photos',
  'Uploaded By',
  'Album Link',
  'Album ID',
];

const TEAM_HEADERS = [
  'Name',
  'Email',
  'Role',
  'Status',
  'Added Date',
  'Removed Date',
];

function getSheetsApi() {
  return google.sheets({ version: 'v4', auth: getOwnerOAuthClient() });
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Ensures both required tabs ("Albums Log" and "Team Members") exist with headers.
 * Safe to call on startup and idempotent.
 */
export async function ensureSheetInitialized() {
  const sheets = getSheetsApi();
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: config.spreadsheetId,
    fields: 'sheets.properties(sheetId,title)',
  });
  const existingTitles = new Set(
    (meta.data.sheets || []).map((s) => s.properties?.title)
  );

  const requests = [];
  if (!existingTitles.has(config.albumsSheetName)) {
    requests.push({ addSheet: { properties: { title: config.albumsSheetName } } });
  }
  if (!existingTitles.has(config.teamSheetName)) {
    requests.push({ addSheet: { properties: { title: config.teamSheetName } } });
  }
  if (requests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: config.spreadsheetId,
      requestBody: { requests },
    });
  }

  // Ensure header rows exist
  const albumHeaderRes = await sheets.spreadsheets.values.get({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.albumsSheetName}'!A1:K1`,
  });
  if (!albumHeaderRes.data.values || albumHeaderRes.data.values.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: config.spreadsheetId,
      range: `'${config.albumsSheetName}'!A1:K1`,
      valueInputOption: 'RAW',
      requestBody: { values: [ALBUMS_HEADERS] },
    });
  }

  const teamHeaderRes = await sheets.spreadsheets.values.get({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.teamSheetName}'!A1:F1`,
  });
  if (!teamHeaderRes.data.values || teamHeaderRes.data.values.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: config.spreadsheetId,
      range: `'${config.teamSheetName}'!A1:F1`,
      valueInputOption: 'RAW',
      requestBody: { values: [TEAM_HEADERS] },
    });
    // Seed owner email as initial Admin
    if (config.adminEmail) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: config.spreadsheetId,
        range: `'${config.teamSheetName}'!A:F`,
        valueInputOption: 'RAW',
        requestBody: {
          values: [['Admin (Owner)', config.adminEmail, 'Admin', 'Active', todayIso(), '']],
        },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Albums Log
// ---------------------------------------------------------------------------

function rowToAlbum(row, rowIndex) {
  return {
    rowNumber: rowIndex + 2, // 1-indexed, skipping header row
    patientId: (row[0] || '').trim(),
    patientName: (row[1] || '').trim(),
    diagnosis: (row[2] || '').trim(),
    procedure: (row[3] || '').trim(),
    initialDate: (row[4] || '').trim(),
    lastOpdDate: (row[5] || '').trim(),
    visitCount: Number(row[6] || 1),
    photoCount: Number(row[7] || 0),
    uploadedBy: (row[8] || '').trim(),
    albumLink: (row[9] || '').trim(),
    albumId: (row[10] || '').trim(),
  };
}

export async function listAlbums() {
  const sheets = getSheetsApi();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.albumsSheetName}'!A2:K`,
  });
  const rows = res.data.values || [];
  return rows.map((row, idx) => rowToAlbum(row, idx)).filter((r) => r.patientId || r.albumId);
}

/**
 * Exact match on permanent Patient ID (never IP Number or name alone).
 */
export async function findAlbumByPatientId(patientId) {
  const normalized = String(patientId || '').trim().toUpperCase();
  if (!normalized) return null;
  const albums = await listAlbums();
  return albums.find((a) => a.patientId.toUpperCase() === normalized) || null;
}

export async function recordNewAlbum({
  patientId,
  patientName,
  diagnosis,
  procedure,
  initialDate,
  photoCount,
  uploadedBy,
  albumLink,
  albumId,
}) {
  const sheets = getSheetsApi();
  const visitDate = initialDate || todayIso();
  const values = [
    [
      patientId,
      patientName,
      diagnosis,
      procedure,
      visitDate,
      '',
      1,
      photoCount,
      uploadedBy,
      albumLink,
      albumId,
    ],
  ];
  await sheets.spreadsheets.values.append({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.albumsSheetName}'!A:K`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values },
  });
  return {
    patientId,
    patientName,
    diagnosis,
    procedure,
    initialDate: visitDate,
    lastOpdDate: '',
    visitCount: 1,
    photoCount,
    uploadedBy,
    albumLink,
    albumId,
  };
}

export async function updateAlbumAfterAppend({
  existingAlbum,
  addedPhotos,
  uploadedBy,
  visitDate,
  diagnosis,
  procedure,
}) {
  const sheets = getSheetsApi();
  const newVisitCount = (existingAlbum.visitCount || 1) + 1;
  const newPhotoCount = (existingAlbum.photoCount || 0) + addedPhotos;
  const existingUploaders = existingAlbum.uploadedBy
    ? existingAlbum.uploadedBy.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  if (uploadedBy && !existingUploaders.includes(uploadedBy)) {
    existingUploaders.push(uploadedBy);
  }
  const updatedDiagnosis = diagnosis || existingAlbum.diagnosis;
  const updatedProcedure = procedure || existingAlbum.procedure;
  const opdDate = visitDate || todayIso();

  const rowValues = [
    [
      existingAlbum.patientId,
      existingAlbum.patientName,
      updatedDiagnosis,
      updatedProcedure,
      existingAlbum.initialDate,
      opdDate,
      newVisitCount,
      newPhotoCount,
      existingUploaders.join(', '),
      existingAlbum.albumLink,
      existingAlbum.albumId,
    ],
  ];

  await sheets.spreadsheets.values.update({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.albumsSheetName}'!A${existingAlbum.rowNumber}:K${existingAlbum.rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: rowValues },
  });

  return {
    ...existingAlbum,
    diagnosis: updatedDiagnosis,
    procedure: updatedProcedure,
    lastOpdDate: opdDate,
    visitCount: newVisitCount,
    photoCount: newPhotoCount,
    uploadedBy: existingUploaders.join(', '),
  };
}

// ---------------------------------------------------------------------------
// Team Members (live allow-list for dynamic add/remove)
// ---------------------------------------------------------------------------

function rowToMember(row, rowIndex) {
  return {
    rowNumber: rowIndex + 2,
    name: (row[0] || '').trim(),
    email: (row[1] || '').trim().toLowerCase(),
    role: (row[2] || 'Member').trim(),
    status: (row[3] || 'Active').trim(),
    addedDate: (row[4] || '').trim(),
    removedDate: (row[5] || '').trim(),
  };
}

export async function listTeamMembers() {
  const sheets = getSheetsApi();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.teamSheetName}'!A2:F`,
  });
  const rows = res.data.values || [];
  return rows.map((row, idx) => rowToMember(row, idx)).filter((m) => m.email);
}

export async function getActiveTeamMember(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return null;

  // Owner email is always treated as an active Admin
  if (config.adminEmail && normalized === config.adminEmail) {
    const members = await listTeamMembers().catch(() => []);
    const existing = members.find((m) => m.email === normalized);
    return {
      name: existing?.name || 'Admin (Owner)',
      email: normalized,
      role: 'Admin',
      status: 'Active',
    };
  }

  const members = await listTeamMembers();
  return (
    members.find(
      (m) => m.email === normalized && m.status.toLowerCase() === 'active'
    ) || null
  );
}

export async function addOrReactivateTeamMember({ name, email, role = 'Member' }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(name || '').trim();
  const cleanRole = role === 'Admin' ? 'Admin' : 'Member';
  if (!normalizedEmail || !cleanName) {
    throw new Error('Name and email are required.');
  }

  const sheets = getSheetsApi();
  const members = await listTeamMembers();
  const existing = members.find((m) => m.email === normalizedEmail);

  if (existing) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: config.spreadsheetId,
      range: `'${config.teamSheetName}'!A${existing.rowNumber}:F${existing.rowNumber}`,
      valueInputOption: 'RAW',
      requestBody: {
        values: [[cleanName, normalizedEmail, cleanRole, 'Active', todayIso(), '']],
      },
    });
    return { ...existing, name: cleanName, role: cleanRole, status: 'Active', removedDate: '' };
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.teamSheetName}'!A:F`,
    valueInputOption: 'RAW',
    requestBody: {
      values: [[cleanName, normalizedEmail, cleanRole, 'Active', todayIso(), '']],
    },
  });
  return { name: cleanName, email: normalizedEmail, role: cleanRole, status: 'Active', addedDate: todayIso(), removedDate: '' };
}

export async function removeTeamMember(email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) throw new Error('Email is required.');
  if (normalizedEmail === config.adminEmail) {
    throw new Error('Cannot remove the owner admin account.');
  }

  const sheets = getSheetsApi();
  const members = await listTeamMembers();
  const existing = members.find((m) => m.email === normalizedEmail);
  if (!existing) {
    throw new Error('Team member not found.');
  }

  await sheets.spreadsheets.values.update({
    spreadsheetId: config.spreadsheetId,
    range: `'${config.teamSheetName}'!D${existing.rowNumber}:F${existing.rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: {
      values: [['Removed', existing.addedDate || '', todayIso()]],
    },
  });

  return { ...existing, status: 'Removed', removedDate: todayIso() };
}
