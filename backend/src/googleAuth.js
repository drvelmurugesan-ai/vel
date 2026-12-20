import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { config } from './config.js';

let ownerClientInstance = null;
let verifierClientInstance = null;

/**
 * Returns the single authenticated OAuth2 client for the owner's personal
 * Google account. Team members never receive this token or access personal data.
 */
export function getOwnerOAuthClient() {
  if (!ownerClientInstance) {
    ownerClientInstance = new google.auth.OAuth2(
      config.googleClientId,
      config.googleClientSecret,
      config.oauthRedirectUri
    );
    ownerClientInstance.setCredentials({
      refresh_token: config.ownerRefreshToken,
    });
  }
  return ownerClientInstance;
}

/**
 * Returns a fresh access token string for direct REST calls to Google Photos API.
 */
export async function getOwnerAccessToken() {
  const client = getOwnerOAuthClient();
  const { token } = await client.getAccessToken();
  if (!token) {
    throw new Error('Could not obtain Google access token for the owner account.');
  }
  return token;
}

/**
 * Verifies a team member's Google Sign-In ID token and returns their identity.
 */
export async function verifyTeamIdToken(idToken) {
  if (!verifierClientInstance) {
    verifierClientInstance = new OAuth2Client(config.googleClientId);
  }
  const ticket = await verifierClientInstance.verifyIdToken({
    idToken,
    audience: config.googleClientId,
  });
  const payload = ticket.getPayload();
  if (!payload || !payload.email || !payload.email_verified) {
    throw new Error('Google account email could not be verified.');
  }
  return {
    email: payload.email.trim().toLowerCase(),
    name: (payload.name || payload.email.split('@')[0]).trim(),
    picture: payload.picture || '',
  };
}
