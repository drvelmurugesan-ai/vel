import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { google } from 'googleapis';
import { config } from '../src/config.js';

if (!config.googleClientId || !config.googleClientSecret) {
  console.error('Please fill in GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env first.');
  process.exit(1);
}

const redirectUri = config.oauthRedirectUri || 'http://localhost:3456/oauth2callback';
const redirectUrl = new URL(redirectUri);
const port = Number(redirectUrl.port || 3456);

const oauth2Client = new google.auth.OAuth2(
  config.googleClientId,
  config.googleClientSecret,
  redirectUri
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',
  scope: config.scopes,
});

console.log('AUTH_URL=' + authUrl);
console.log(`Waiting for Google callback on ${redirectUri} ...`);

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${port}`);
  if (reqUrl.pathname !== redirectUrl.pathname) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const code = reqUrl.searchParams.get('code');
  const error = reqUrl.searchParams.get('error');
  if (error || !code) {
    res.writeHead(400);
    res.end(`Authorization failed: ${error || 'Missing code'}`);
    server.close();
    process.exit(1);
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    if (!tokens.refresh_token) {
      throw new Error('Google did not return a refresh_token. Try revoking app access in Google Account settings and re-running.');
    }

    const envPath = path.resolve(process.cwd(), '.env');
    let env = fs.readFileSync(envPath, 'utf8');
    if (/^OWNER_REFRESH_TOKEN=/m.test(env)) {
      env = env.replace(/^OWNER_REFRESH_TOKEN=.*$/m, `OWNER_REFRESH_TOKEN=${tokens.refresh_token}`);
    } else {
      env += `\nOWNER_REFRESH_TOKEN=${tokens.refresh_token}\n`;
    }
    fs.writeFileSync(envPath, env, 'utf8');

    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h2>Success!</h2><p>Your authorization token has been saved automatically into backend/.env. You can close this tab and return to Gemini.</p>');
    console.log('TOKEN_SAVED_OK');
  } catch (err) {
    res.writeHead(500);
    res.end(`Token exchange failed: ${err.message}`);
    console.error('TOKEN_ERROR:', err.message);
  } finally {
    server.close();
  }
});

server.listen(port);
