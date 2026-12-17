import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { google } from 'googleapis';
import { addMinutes, isBefore } from 'date-fns';
import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Setup file paths
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

const allowedOrigin =
  process.env.ALLOWED_ORIGIN ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);
app.use(
  cors({
    origin: allowedOrigin || false,
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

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

// Initialize Google OAuth2
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/api/admin/oauth2callback`
);

const TOKEN_PATH = path.join(__dirname, 'tokens', 'google-token.json');

// Load saved token if it exists
if (fs.existsSync(TOKEN_PATH)) {
  try {
    const token = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    oauth2Client.setCredentials(token);
    console.log('Successfully loaded Google OAuth token from file.');
  } catch (error) {
    console.error('Error reading token file:', error);
  }
}

const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

const CONFIG = {
  durationMinutes: 30,
  startHour: 8, // 8 AM
  endHour: 17,  // 5 PM
  timeZone: process.env.BUSINESS_TIMEZONE || process.env.TIMEZONE || 'America/New_York',
};

// ==========================================
// ADMIN OAUTH ROUTES
// ==========================================
function startGoogleCalendarOAuth(req, res) {
  const adminPassword = getAdminPassword();
  if (!adminPassword) {
    return res
      .status(503)
      .send(
        '<h3 style="color: red; text-align: center; margin-top: 50px;">Admin password is not configured. Set a non-empty ADMIN_PASSWORD environment variable.</h3>'
      );
  }

  const provided =
    (req.headers['x-admin-password'] && String(req.headers['x-admin-password'])) ||
    (req.body && req.body.password != null ? String(req.body.password) : '') ||
    (req.query && req.query.password != null ? String(req.query.password) : '');

  if (req.method === 'GET' && !provided) {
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
  res.cookie('oauth_state', state, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 10 * 60 * 1000,
    secure: process.env.NODE_ENV === 'production',
  });

  const url = oauth2Client.generateAuthUrl({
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

app.get('/api/admin/google-calendar', startGoogleCalendarOAuth);
app.post('/api/admin/google-calendar', startGoogleCalendarOAuth);

app.get('/api/admin/oauth2callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.status(400).send('No code provided');

  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)oauth_state=([^;]+)/);
  const cookieState = match ? decodeURIComponent(match[1]) : '';
  if (!state || !cookieState || String(state) !== cookieState) {
    return res.status(403).send('Invalid OAuth state. Restart the connect flow from /api/admin/google-calendar.');
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const dir = path.join(__dirname, 'tokens');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
    res.clearCookie('oauth_state');

    res.send(`
      <div style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
        <h2 style="color: #15803d;">Google Calendar Connected Successfully!</h2>
        <p>Your OAuth refresh token has been securely saved to the server (not shown in this page).</p>
        <p>You can now close this window and start accepting bookings.</p>
      </div>
    `);
  } catch (error) {
    console.error('Error retrieving access token', error);
    res.status(500).send('Authentication failed');
  }
});

// ==========================================
// BOOKING API ROUTES
// ==========================================
app.get('/api/appointments/slots', async (req, res) => {
  try {
    if (!fs.existsSync(TOKEN_PATH)) {
      return res.status(401).json({ error: 'Google Calendar not connected. Please visit /api/admin/google-calendar first.' });
    }

    const { date } = req.query; // format: YYYY-MM-DD
    if (!date) {
      return res.status(400).json({ error: 'Date is required.' });
    }

    // 1. Fetch existing events for the day
    const timeMinDate = fromZonedTime(`${date}T00:00:00`, CONFIG.timeZone);
    const timeMaxDate = fromZonedTime(`${date}T23:59:59`, CONFIG.timeZone);

    const response = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
      timeMin: timeMinDate.toISOString(),
      timeMax: timeMaxDate.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
    });

    const busySlots = response.data.items?.map((event) => ({
      start: new Date(event.start?.dateTime || event.start?.date),
      end: new Date(event.end?.dateTime || event.end?.date),
    })) || [];

    // 2. Generate all possible slots and filter out busy ones
    let availableSlots = [];
    let currentSlot = fromZonedTime(`${date}T${CONFIG.startHour.toString().padStart(2, '0')}:00:00`, CONFIG.timeZone);
    const endOfDay = fromZonedTime(`${date}T${CONFIG.endHour.toString().padStart(2, '0')}:00:00`, CONFIG.timeZone);
    const now = new Date();

    while (isBefore(currentSlot, endOfDay)) {
      const slotEnd = addMinutes(currentSlot, CONFIG.durationMinutes);

      const isBusy = busySlots.some((busy) =>
        (currentSlot >= busy.start && currentSlot < busy.end) ||
        (slotEnd > busy.start && slotEnd <= busy.end)
      );

      // Also mark as unavailable if it's in the past
      const isPast = isBefore(currentSlot, now);

      availableSlots.push({
        timeLabel: formatInTimeZone(currentSlot, CONFIG.timeZone, 'h:mm a'),
        startTime: currentSlot.toISOString(),
        endTime: slotEnd.toISOString(),
        available: !isBusy && !isPast,
      });

      currentSlot = slotEnd;
    }

    res.json({ slots: availableSlots });
  } catch (error) {
    console.error('Error fetching slots:', error.message || error);
    res.status(500).json({ error: 'Failed to fetch slots.' });
  }
});

const bookRateBuckets = new Map();
function allowBookRequest(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = 10;
  const bucket = bookRateBuckets.get(ip) || [];
  const recent = bucket.filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    bookRateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  bookRateBuckets.set(ip, recent);
  return true;
}

app.post('/api/appointments/book', async (req, res) => {
  try {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
      .toString()
      .split(',')[0]
      .trim();
    if (!allowBookRequest(ip)) {
      return res.status(429).json({ error: 'Too many booking attempts. Please try again later.' });
    }

    if (!fs.existsSync(TOKEN_PATH)) {
      return res.status(401).json({ error: 'Google Calendar not connected. Please visit /api/admin/google-calendar first.' });
    }

    const { name, email, requirement, startTime, endTime } = req.body;

    if (!name || !email || !startTime || !endTime) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }

    const event = {
      summary: `Meeting with ${name}`,
      description: `Requirement: ${requirement || 'N/A'}`,
      start: { dateTime: startTime, timeZone: CONFIG.timeZone },
      end: { dateTime: endTime, timeZone: CONFIG.timeZone },
      attendees: [{ email }],
      conferenceData: {
        createRequest: {
          requestId: Math.random().toString(36).substring(7),
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      },
    };

    const response = await calendar.events.insert({
      calendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
      resource: event,
      conferenceDataVersion: 1,
      sendUpdates: 'all',
    });

    res.json({
      success: true,
      meetLink: response.data.hangoutLink,
      message: 'Booking confirmed and invite sent!',
    });
  } catch (error) {
    console.error('Error booking:', error.message || error);
    res.status(500).json({ error: 'Failed to book appointment.' });
  }
});

app.listen(PORT, () => {
  console.log(`Backend server running on http://localhost:${PORT}`);
});
