// Sealed tokens: values encrypted and authenticated (AES-256-GCM) with a key derived from
// CLOUD_BROWSER_SECRET, so the app can hold them without being able to read or forge them.

import crypto from 'node:crypto';

function key() {
  const secret = process.env.CLOUD_BROWSER_SECRET;
  if (!secret || secret.length < 32) throw Object.assign(new Error('CLOUD_BROWSER_SECRET (32+ characters) is not set on the server'), { status: 503 });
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
