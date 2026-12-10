// Admin authentication: PBKDF2 password hashes, opaque session tokens (stored hashed), HttpOnly cookies.
import { HttpError, randomToken, sha256Hex, timingSafeEqual, bytesToHex, nowIso } from './util.js';

const ITERATIONS = 100000; // Cloudflare Workers' maximum for PBKDF2
const SESSION_HOURS = 12;
export const COOKIE = 'sp_admin';

async function pbkdf2(password, saltHex, iterations) {
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return bytesToHex(bits);
}

export async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const saltHex = bytesToHex(salt);
  return `pbkdf2$${ITERATIONS}$${saltHex}$${await pbkdf2(password, saltHex, ITERATIONS)}`;
}

export async function verifyPassword(password, stored) {
  const [alg, iter, salt, hash] = String(stored).split('$');
  if (alg !== 'pbkdf2') return false;
  return timingSafeEqual(await pbkdf2(password, salt, Number(iter)), hash);
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 12) throw new HttpError(400, 'Please use a password with at least 12 characters.', 'weak_password');
  if (pw.length > 200) throw new HttpError(400, 'Password too long.', 'weak_password');
}

function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export function sessionCookie(token, secure) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`;
}

export function clearCookie(secure) {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

export async function createSession(db, userId) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3600000).toISOString();
  await db.prepare('INSERT INTO admin_sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), userId, nowIso(), expires).run();
  return token;
}

export async function destroySession(db, request) {
  const token = getCookie(request, COOKIE);
  if (token) await db.prepare('DELETE FROM admin_sessions WHERE id = ?').bind(await sha256Hex(token)).run();
}

/** Returns the logged-in admin user or throws 401. */
export async function requireAdmin(db, request, { ownerOnly = false } = {}) {
  const token = getCookie(request, COOKIE);
  if (!token) throw new HttpError(401, 'Please log in.', 'unauthenticated');
  const user = await db
    .prepare(`SELECT u.id, u.email, u.name, u.role, u.host_id FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id
              WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`)
    .bind(await sha256Hex(token), nowIso())
    .first();
  if (!user) throw new HttpError(401, 'Your session has ended. Please log in again.', 'unauthenticated');
  if (ownerOnly && user.role !== 'owner') throw new HttpError(403, 'Only the owner account can do this.', 'forbidden');
  return user;
}

/** Simple fixed-window rate limiter stored in the database. */
export async function rateLimit(db, key, limit, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare('SELECT count, window_start FROM rate_limits WHERE key = ?').bind(key).first();
  if (!row || now - row.window_start >= windowSeconds) {
    await db.prepare('INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start').bind(key, now).run();
    return;
  }
  if (row.count >= limit) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.', 'rate_limited');
  await db.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
}

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
}
