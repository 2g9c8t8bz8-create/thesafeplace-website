// Optional Google Calendar sync using a Google Cloud service account (free).
// - Reads busy times from the calendar so private events block booking slots.
// - Writes each booking as a neutral event ("Safe Place · Personal Experience · SP-XXXXXX"),
//   never with customer names or details.
// Needs: secret GOOGLE_SERVICE_ACCOUNT_JSON, settings gcal_enabled + gcal_calendar_id, and the
// calendar shared with the service account's e-mail ("Make changes to events").

let cachedToken = null; // { token, exp }

function configured(env, settings) {
  return Boolean(settings.gcal_enabled && settings.gcal_calendar_id && env.GOOGLE_SERVICE_ACCOUNT_JSON);
}

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function accessToken(env) {
  if (cachedToken && cachedToken.exp > Date.now() + 60000) return cachedToken.token;
  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/calendar',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp: iat + 3600,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`));
  const jwt = `${header}.${claims}.${b64url(sig)}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!res.ok) throw new Error(`Google token error ${res.status}`);
  const data = await res.json();
  cachedToken = { token: data.access_token, exp: Date.now() + data.expires_in * 1000 };
  return cachedToken.token;
}

async function gfetch(env, path, init = {}) {
  const token = await accessToken(env);
  const res = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new Error(`Google Calendar ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 || res.status === 404 || res.status === 410 ? null : res.json();
}

/** Busy intervals from Google Calendar, excluding events created by this booking system. */
export async function googleBusy(env, settings, timeMin, timeMax) {
  if (!configured(env, settings)) return [];
  try {
    const cal = encodeURIComponent(settings.gcal_calendar_id);
    const busy = [];
    let pageToken = '';
    for (let i = 0; i < 5; i++) {
      const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', maxResults: '250', fields: 'items(start,end,transparency,status,extendedProperties),nextPageToken' });
      if (pageToken) q.set('pageToken', pageToken);
      const data = await gfetch(env, `/calendars/${cal}/events?${q}`);
      for (const ev of data?.items || []) {
        if (ev.status === 'cancelled' || ev.transparency === 'transparent') continue;
        if (ev.extendedProperties?.private?.sp_booking) continue; // our own bookings are already locked
        const start = ev.start.dateTime || `${ev.start.date}T00:00:00+01:00`;
        const end = ev.end.dateTime || `${ev.end.date}T00:00:00+01:00`;
        busy.push({ start, end });
      }
      pageToken = data?.nextPageToken;
      if (!pageToken) break;
    }
    return busy;
  } catch (err) {
    console.error('Google Calendar busy lookup failed:', err.message);
    return []; // never block bookings because Google is unreachable
  }
}

function eventBody(settings, booking, typeName, formatName) {
  return {
    summary: `Safe Place · ${typeName} · ${booking.reference}`,
    description: `Format: ${formatName}\nStatus: ${booking.status === 'confirmed' ? 'confirmed' : 'awaiting payment'}\nDetails in the admin: ${settings.site_url}/admin/`,
    start: { dateTime: booking.start_at, timeZone: 'Europe/Zurich' },
    end: { dateTime: booking.end_at, timeZone: 'Europe/Zurich' },
    visibility: 'private',
    extendedProperties: { private: { sp_booking: String(booking.id) } },
  };
}

/** Create or update the calendar event for a booking. Returns the event id (or null). */
export async function syncBookingEvent(env, settings, booking, typeName, formatName) {
  if (!configured(env, settings)) return null;
  const cal = encodeURIComponent(settings.gcal_calendar_id);
  try {
    if (booking.gcal_event_id) {
      const ev = await gfetch(env, `/calendars/${cal}/events/${encodeURIComponent(booking.gcal_event_id)}`, {
        method: 'PATCH',
        body: JSON.stringify(eventBody(settings, booking, typeName, formatName)),
      });
      if (ev) return ev.id;
    }
    const ev = await gfetch(env, `/calendars/${cal}/events`, { method: 'POST', body: JSON.stringify(eventBody(settings, booking, typeName, formatName)) });
    return ev?.id || null;
  } catch (err) {
    console.error('Google Calendar sync failed:', err.message);
    return booking.gcal_event_id || null;
  }
}

export async function deleteBookingEvent(env, settings, booking) {
  if (!configured(env, settings) || !booking.gcal_event_id) return;
  try {
    await gfetch(env, `/calendars/${encodeURIComponent(settings.gcal_calendar_id)}/events/${encodeURIComponent(booking.gcal_event_id)}`, { method: 'DELETE' });
  } catch (err) {
    console.error('Google Calendar delete failed:', err.message);
  }
}

export async function googleStatus(env, settings) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) return { configured: false, message: 'Secret GOOGLE_SERVICE_ACCOUNT_JSON is not set.' };
  let email = '';
  try {
    email = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON).client_email;
  } catch {
    return { configured: false, message: 'GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.' };
  }
  if (!settings.gcal_enabled || !settings.gcal_calendar_id) return { configured: false, serviceAccount: email, message: 'Turn on sync and enter your calendar ID.' };
  try {
    await gfetch(env, `/calendars/${encodeURIComponent(settings.gcal_calendar_id)}`);
    return { configured: true, serviceAccount: email, message: 'Connected.' };
  } catch (err) {
    return { configured: false, serviceAccount: email, message: `Could not reach the calendar: ${err.message}` };
  }
}
