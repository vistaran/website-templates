import crypto from 'crypto';
import { oauth2ClientInstance } from '../_lib/google.js';

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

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

function deriveKey(password) {
  return crypto.createHash('sha256').update(`gcal-claim:${password}`).digest();
}

function encryptToken(token, password) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(password), iv);
  const enc = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

function decryptToken(payload, password) {
  const buf = Buffer.from(String(payload), 'base64url');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(password), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export default async function handler(req, res) {
  const adminPassword = getAdminPassword();

  if (req.method === 'POST') {
    if (!adminPassword) {
      return res.status(503).json({ error: 'Admin password is not configured.' });
    }

    const password = req.body?.password;
    const claim = req.body?.claim;
    if (!claim || !passwordsMatch(password, adminPassword)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const refreshToken = decryptToken(claim, adminPassword);
      return res.status(200).json({ GOOGLE_REFRESH_TOKEN: refreshToken });
    } catch {
      return res.status(400).json({ error: 'Invalid or expired claim. Restart the OAuth flow.' });
    }
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, state } = req.query;
  if (!code) return res.status(400).send('No code provided');

  const cookies = parseCookies(req.headers.cookie);
  if (!state || !cookies.oauth_state || String(state) !== String(cookies.oauth_state)) {
    return res.status(403).send('Invalid OAuth state. Restart the connect flow from /api/admin/google-calendar.');
  }

  if (!adminPassword) {
    return res.status(503).send('Admin password is not configured.');
  }

  try {
    const { tokens } = await oauth2ClientInstance.getToken(code);
    if (!tokens.refresh_token) {
      return res
        .status(500)
        .send(
          'No refresh token returned. Revoke this app in Google Account permissions and reconnect with consent.'
        );
    }

    const claim = encryptToken(tokens.refresh_token, adminPassword);
    const secure = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
    res.setHeader(
      'Set-Cookie',
      `oauth_state=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
    );

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Google Calendar Connected</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 16px;">
  <h2 style="color: #15803d;">Google Calendar Connected</h2>
  <p>The refresh token is <strong>not</strong> shown in the page by default (browser history / logs / screenshots).</p>
  <p>Enter the admin password once to reveal it, then store it as <code>GOOGLE_REFRESH_TOKEN</code> in your host env and local <code>.env</code>.</p>
  <form id="claim-form" style="margin: 24px 0; padding: 16px; background: #f3f4f6; border-radius: 8px;">
    <input type="hidden" name="claim" value="${claim}" />
    <label style="display:block;margin-bottom:8px;">Admin password
      <input type="password" name="password" required autocomplete="current-password"
        style="display:block;width:100%;padding:8px;margin-top:4px;" />
    </label>
    <button type="submit" style="margin-top:12px;padding:8px 16px;">Reveal refresh token</button>
  </form>
  <pre id="token-box" style="display:none;white-space:pre-wrap;word-break:break-all;background:#111827;color:#f9fafb;padding:16px;border-radius:8px;"></pre>
  <ol>
    <li>Copy the token after revealing it.</li>
    <li>Add <code>GOOGLE_REFRESH_TOKEN</code> in your hosting environment variables.</li>
    <li>Redeploy, then close this tab.</li>
  </ol>
  <script>
    document.getElementById('claim-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const form = e.target;
      const res = await fetch('/api/admin/oauth2callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: form.password.value,
          claim: form.claim.value
        })
      });
      const data = await res.json().catch(function () { return {}; });
      const box = document.getElementById('token-box');
      if (!res.ok) {
        box.style.display = 'block';
        box.textContent = data.error || 'Unable to reveal token.';
        return;
      }
      box.style.display = 'block';
      box.textContent = data.GOOGLE_REFRESH_TOKEN || '';
      form.remove();
    });
  </script>
</body></html>`);
  } catch (error) {
    console.error('Error retrieving access token', error);
    res.status(500).send('Authentication failed. Check logs.');
  }
}
