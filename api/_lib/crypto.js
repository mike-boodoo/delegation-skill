// Sealed cookies for third-party sign-ins. Tokens are encrypted (AES-256-GCM) with a key
// derived from INTEGRATIONS_SECRET and kept in HttpOnly cookies scoped to /api, so page
// scripts, and pages loaded in the built-in browser, never see them. No database needed.

import crypto from 'node:crypto';

function key() {
  const secret = process.env.INTEGRATIONS_SECRET;
  if (!secret || secret.length < 32) throw Object.assign(new Error('INTEGRATIONS_SECRET (32+ characters) is not set on the server'), { status: 503 });
  return crypto.createHash('sha256').update(secret).digest();
}

export function seal(value) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
}

export function unseal(text) {
  try {
    const buf = Buffer.from(String(text), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch (e) {
    if (e.status) throw e;
    return null;
  }
}

export function readCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name, value, { maxAge = 60 * 60 * 24 * 60, path = '/api' } = {}) {
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${name}=${value ? encodeURIComponent(value) : ''}; Path=${path}; HttpOnly; SameSite=Lax${secure}; Max-Age=${value ? maxAge : 0}`;
}

export function appendCookie(res, value) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), value]);
}

export const randomString = (n = 32) => crypto.randomBytes(n).toString('base64url');
export const sha256url = (s) => crypto.createHash('sha256').update(s).digest('base64url');
