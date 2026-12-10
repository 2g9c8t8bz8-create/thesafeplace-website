// Shared helpers: HTTP responses, validation, crypto, ids.

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders },
  });
}

export function html(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders },
  });
}

export function text(body, contentType, filename) {
  const headers = { 'content-type': contentType, ...SECURITY_HEADERS };
  if (filename) headers['content-disposition'] = `attachment; filename="${filename}"`;
  return new Response(body, { headers });
}

export function nowIso() {
  return new Date().toISOString();
}

export function addMinutes(iso, minutes) {
  return new Date(new Date(iso).getTime() + minutes * 60000).toISOString();
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function chf(cents) {
  return 'CHF ' + (cents / 100).toFixed(2).replace(/\.00$/, '');
}

export function chfPlain(cents) {
  return (cents / 100).toFixed(2);
}

// --- Validation -------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function str(value, { field, min = 0, max = 200, required = false, pattern } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' && typeof value !== 'number') throw new HttpError(400, `Invalid ${field}`, 'validation');
  let v = String(value).replace(CONTROL_CHARS, '').trim();
  if (required && !v) throw new HttpError(400, `Please fill in ${field}.`, 'validation');
  if (v.length < min) throw new HttpError(400, `${field} is too short.`, 'validation');
  if (v.length > max) throw new HttpError(400, `${field} is too long.`, 'validation');
  if (v && pattern && !pattern.test(v)) throw new HttpError(400, `Please check ${field}.`, 'validation');
  return v;
}

export function int(value, { field, min = -Infinity, max = Infinity } = {}) {
  const n = typeof value === 'number' ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Invalid ${field}.`, 'validation');
  return n;
}

export function bool(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

export const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;
export const PHONE_RE = /^[+0-9 ()\-./]{6,25}$/;
export const LANGS = ['en', 'de', 'hu'];

export function email(value, field = 'email address') {
  return str(value, { field, required: true, max: 254, pattern: EMAIL_RE }).toLowerCase();
}

export function isoDateTime(value, field = 'date') {
  const v = str(value, { field, required: true, max: 40 });
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `Invalid ${field}.`, 'validation');
  return d.toISOString();
}

export async function readJson(request, maxBytes = 64 * 1024) {
  const ct = request.headers.get('content-type') || '';
  if (!ct.includes('application/json')) throw new HttpError(415, 'Expected JSON', 'content_type');
  const body = await request.text();
  if (body.length > maxBytes) throw new HttpError(413, 'Request too large', 'too_large');
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON', 'bad_json');
  }
}

// --- Crypto -----------------------------------------------------------------

export function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return base64url(a);
}

export function base64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return bytesToHex(digest);
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Crockford base32 without ambiguous characters (no I, L, O, U, 0, 1)
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export function randomCode(length = 6) {
  const a = new Uint8Array(length);
  crypto.getRandomValues(a);
  return [...a].map((b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('');
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToHex(sig);
}

export function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

export function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  // Neutralise spreadsheet formula injection
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\n\r;]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}

export function toCsv(rows, columns) {
  const lines = [columns.map((c) => csvEscape(c.label)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvEscape(typeof c.value === 'function' ? c.value(r) : r[c.value])).join(','));
  return '﻿' + lines.join('\r\n');
}
