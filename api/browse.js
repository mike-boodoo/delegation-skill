// Vercel serverless function: POST /api/browse
//
// Fetches a web page for the app's built-in browser. Websites can't be read from
// inside another site's iframe, so the app loads each page through here instead and
// shows it in a sandboxed frame with a small recorder script added
// (app/js/browser-recorder.js). The recorder reports page text, keystrokes, clicks and
// a rendered snapshot to the judge, with no screen-recording prompt.
//
// POST { url } -> { url: finalUrl, html } | { url, kind: 'image' | 'other' }
// Env: SUPABASE_URL + SUPABASE_ANON_KEY (optional, restricts to signed-in users)
//      BROWSE_ALLOW_PRIVATE=1 (local development only: allows localhost and private addresses)
//
// Guards: http(s) only, standard ports, no private/loopback/link-local addresses
// (checked again on every redirect), 5 redirects, 4 MB, 15 s.

import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { isSignedIn } from './_lib/auth.js';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15000;
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function checkUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw Object.assign(new Error('Not a valid address'), { status: 400 });
  }
  if (!/^https?:$/.test(u.protocol)) throw Object.assign(new Error('Only http and https pages'), { status: 400 });
  if (u.port && !['80', '443', '8080', '8443'].includes(u.port)) {
    throw Object.assign(new Error('That port is not allowed'), { status: 400 });
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw Object.assign(new Error('Site not found'), { status: 404 });
  if (!process.env.BROWSE_ALLOW_PRIVATE && addrs.some((a) => isPrivate(a.address))) throw Object.assign(new Error('Private addresses are not allowed'), { status: 400 });
  return u;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!(await isSignedIn(req))) return res.status(401).json({ error: 'Sign in first' });
  const { url } = req.body || {};
  if (typeof url !== 'string' || url.length > 4000) return res.status(400).json({ error: 'Need url' });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let current = await checkUrl(url);
    let r;
    for (let hop = 0; ; hop++) {
      r = await fetch(current, {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en' },
      });
      const loc = r.status >= 300 && r.status < 400 && r.headers.get('location');
      if (!loc) break;
      if (hop >= MAX_REDIRECTS) return res.status(508).json({ error: 'Too many redirects' });
      current = await checkUrl(new URL(loc, current).href);
    }

    const type = (r.headers.get('content-type') || '').toLowerCase();
    if (type.startsWith('image/')) return res.status(200).json({ url: current.href, kind: 'image' });
    if (type && !type.includes('html') && !type.includes('xml') && !type.startsWith('text/')) {
      return res.status(200).json({ url: current.href, kind: 'other' });
    }

    // Read at most MAX_BYTES.
    const reader = r.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        ctrl.abort();
        return res.status(413).json({ error: 'Page too large' });
      }
      chunks.push(value);
    }
    const charset = /charset=([\w-]+)/.exec(type)?.[1] || 'utf-8';
    let html;
    try {
      html = new TextDecoder(charset).decode(Buffer.concat(chunks));
    } catch {
      html = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
    }
    if (!type.includes('html')) html = `<pre>${html.replace(/[&<]/g, (c) => (c === '&' ? '&amp;' : '&lt;'))}</pre>`;
    return res.status(200).json({ url: current.href, status: r.status, html });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.name === 'AbortError') return res.status(504).json({ error: 'The site took too long to answer' });
    return res.status(502).json({ error: 'Couldn’t load the page' });
  } finally {
    clearTimeout(timer);
  }
}
