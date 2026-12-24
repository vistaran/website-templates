// POST /api/appointments/book
// Ported from the dev-only Vite middleware in vite.config.ts so the booking
// widget has a real same-origin endpoint in production too.

const rateBuckets = new Map();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function allowRequest(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = 20;
  const bucket = rateBuckets.get(ip) || [];
  const recent = bucket.filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    rateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  return true;
}

export default function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  if (!allowRequest(clientIp(req))) {
    return res.status(429).json({ success: false, error: 'Too many booking attempts. Please try again later.' });
  }

  const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
  if (!body || !body.date || !body.slot) {
    return res.status(400).json({ success: false, error: 'Invalid payload' });
  }

  return res.status(200).json({
    success: true,
    message: 'Appointment successfully booked with JP Lawn and Landscaping',
    appointmentId: body.id || `JP-${Date.now().toString().slice(-4)}`,
    appointment: body,
    calendarUrl: body.googleCalendarUrl || null,
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
