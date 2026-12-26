import 'dotenv/config';

const required = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'OWNER_REFRESH_TOKEN',
  'ADMIN_EMAIL',
  'SPREADSHEET_ID',
];

export function validateConfig() {
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0 && process.env.ALLOW_LOCAL_DEV_BYPASS !== 'true') {
    console.warn(
      `[WARN] Missing required environment variables: ${missing.join(', ')}.\n` +
      `Copy backend/.env.example to backend/.env and fill in these values (see SETUP_GUIDE.md).`
    );
  }
}

export const config = {
  port: Number(process.env.PORT || 8080),
  googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  googleClientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
  ownerRefreshToken: (process.env.OWNER_REFRESH_TOKEN || '').trim(),
  adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
  spreadsheetId: (process.env.SPREADSHEET_ID || '').trim(),
  googleVisionApiKey: (process.env.GOOGLE_VISION_API_KEY || '').trim(),
  oauthRedirectUri: (process.env.OAUTH_REDIRECT_URI || 'http://localhost:3456/oauth2callback').trim(),
  allowLocalDevBypass: process.env.ALLOW_LOCAL_DEV_BYPASS === 'true',
  // Exact sheet tab names
  albumsSheetName: 'Albums Log',
  teamSheetName: 'Team Members',
  // Google Photos & Sheets scopes
  scopes: [
    'https://www.googleapis.com/auth/photoslibrary.appendonly',
    'https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata',
    'https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata',
    'https://www.googleapis.com/auth/spreadsheets',
  ],
};
