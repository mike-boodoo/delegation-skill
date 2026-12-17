// Outbound requests to addresses given by users (pages for the built-in browser, other
// sites' agent cards and A2A endpoints): http(s) only, standard ports, and never private,
// loopback or link-local addresses, checked again on every redirect.
// BROWSE_ALLOW_PRIVATE=1 allows private addresses for local development.

import { lookup } from 'node:dns/promises';
import net from 'node:net';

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

export async function checkUrl(raw) {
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


// fetch() that follows at most 5 redirects, re-checking each address, and reads at most maxBytes.
export async function guardedFetch(url, { method = 'GET', headers = {}, body, maxBytes = 1024 * 1024, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let current = await checkUrl(url);
    let r;
    for (let hop = 0; ; hop++) {
      r = await fetch(current, { method, headers, body, redirect: 'manual', signal: ctrl.signal });
      const loc = r.status >= 300 && r.status < 400 && r.headers.get('location');
      if (!loc) break;
      if (hop >= 5) throw Object.assign(new Error('Too many redirects'), { status: 508 });
      current = await checkUrl(new URL(loc, current).href);
      if (r.status !== 307 && r.status !== 308) { method = 'GET'; body = undefined; }
    }
    const reader = r.body?.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = reader ? await reader.read() : { done: true };
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        ctrl.abort();
        throw Object.assign(new Error('The answer is too large'), { status: 413 });
      }
      chunks.push(value);
    }
    return { url: current.href, status: r.status, ok: r.ok, headers: r.headers, text: Buffer.concat(chunks).toString('utf8') };
  } catch (err) {
    if (err.name === 'AbortError') throw Object.assign(new Error('The site took too long to answer'), { status: 504 });
    if (!err.status) err.status = 502;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
