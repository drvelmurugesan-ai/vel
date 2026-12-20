import { config } from '../config.js';
import { verifyTeamIdToken } from '../googleAuth.js';
import { getActiveTeamMember } from '../sheets.js';

/**
 * Verifies the Bearer Google ID Token and checks the live Team Members tab.
 * Removing a member from the Sheet revokes access immediately on the next request.
 */
export async function requireTeamMember(req, res, next) {
  if (config.allowLocalDevBypass) {
    req.user = {
      name: 'Local Dev Admin',
      email: config.adminEmail || 'dev@local',
      role: 'Admin',
      status: 'Active',
    };
    return next();
  }

  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Missing Authorization header. Please sign in.' });
  }

  try {
    const identity = await verifyTeamIdToken(match[1]);
    const member = await getActiveTeamMember(identity.email);
    if (!member) {
      return res.status(403).json({
        error: `Access denied for ${identity.email}. Ask the admin to add you to the Team Members list.`,
      });
    }
    req.user = {
      name: member.name || identity.name,
      email: identity.email,
      role: member.role || 'Member',
      picture: identity.picture || '',
    };
    return next();
  } catch (err) {
    console.warn('[AUTH] Rejected token:', err.message);
    return res.status(401).json({ error: 'Invalid or expired sign-in token. Please sign in again.' });
  }
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'Admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  return next();
}
