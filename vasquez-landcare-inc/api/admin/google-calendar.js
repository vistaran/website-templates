import crypto from 'crypto';
import { oauth2ClientInstance } from '../_lib/google.js';

function getAdminPassword() {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || !String(password).trim()) return null;
  return String(password);
}

function passwordsMatch(provided, expected) {
  if (provided == null || expected == null) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readProvidedPassword(req) {
  const header = req.headers['x-admin-password'];
  if (header) return String(header);
  if (req.body && req.body.password != null) return String(req.body.password);
  if (req.query && req.query.password != null) return String(req.query.password);
  return '';
}

export default function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const adminPassword = getAdminPassword();
  if (!adminPassword) {
    return res
      .status(503)
      .send(
        '<h3 style="color: red; text-align: center; margin-top: 50px;">Admin password is not configured. Set a non-empty ADMIN_PASSWORD environment variable.</h3>'
      );
  }

  const provided = readProvidedPassword(req);

  // Prefer POST form over ?password= to avoid leaking credentials in logs / Referer.
  if (req.method === 'GET' && !provided) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Connect Google Calendar</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 420px; margin: 60px auto; padding: 0 16px;">
  <h2>Connect Google Calendar</h2>
  <p>Enter the admin password to start the OAuth flow. Do not put the password in the URL.</p>
  <form method="POST" action="/api/admin/google-calendar">
    <label style="display:block;margin-bottom:8px;">Admin password
      <input type="password" name="password" required autocomplete="current-password"
        style="display:block;width:100%;padding:8px;margin-top:4px;" />
    </label>
    <button type="submit" style="margin-top:12px;padding:8px 16px;">Continue</button>
  </form>
</body></html>`);
  }

  if (!passwordsMatch(provided, adminPassword)) {
    return res
      .status(401)
      .send(
        '<h3 style="color: red; text-align: center; margin-top: 50px;">Unauthorized: Incorrect Password</h3>'
      );
  }

  const state = crypto.randomBytes(24).toString('hex');
  const secure = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
  res.setHeader(
    'Set-Cookie',
    `oauth_state=${state}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax${secure ? '; Secure' : ''}`
  );

  const url = oauth2ClientInstance.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    state,
    scope: [
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events',
    ],
  });

  res.redirect(url);
}
