// Vercel serverless function: POST /api/a2a-client
//
// Lets the app's agent talk to agents on other sites (A2A protocol). Browsers can't call most
// agents directly (no CORS), so the app goes through here.
//
// POST { op: 'card', url }                          -> { card, cardUrl, owner }
//      url: the agent's site, its card URL, or its endpoint; tried as given if it ends in .json,
//      then <url>/.well-known/agent-card.json, then the older agent.json name.
// POST { op: 'send', endpoint, token?, message }    -> { result } | { error }   (message/send)
// POST { op: 'get' | 'cancel', endpoint, token?, id } -> { result } | { error } (tasks/get, tasks/cancel)
//
// token is the other site's key for its agent, sent as Authorization: Bearer; it is used for that
// one request and never stored here. Same address guards as the built-in browser.
// Env: SUPABASE_URL + SUPABASE_ANON_KEY (optional, restricts to signed-in users).

import crypto from 'node:crypto';
import { isSignedIn } from './_lib/auth.js';
import { guardedFetch } from './_lib/net-guard.js';

const UA = 'DelegationSkill-A2A/1.0';

// Who owns an agent, from its card: the owner extension this site publishes, else the provider.
export function ownerFromCard(card) {
  const ext = (card?.capabilities?.extensions || []).find((x) => /\/a2a\/extensions\/owner\//.test(x?.uri || ''));
  const o = ext?.params?.owner;
  if (o && typeof o === 'object' && o.name) return { name: String(o.name), handle: o.handle ? String(o.handle) : null, url: o.profile || null };
  if (card?.provider?.organization) return { name: String(card.provider.organization), handle: null, url: card.provider.url || null };
  return null;
}

async function getJson(url) {
  const r = await guardedFetch(url, { headers: { accept: 'application/json', 'user-agent': UA }, maxBytes: 512 * 1024 });
  if (!r.ok) return null;
  try {
    return { json: JSON.parse(r.text), url: r.url };
  } catch {
    return null;
  }
}

async function discover(raw) {
  const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  const tries = [];
  if (/\.json$/i.test(u.pathname)) tries.push(u.href);
  const base = u.href.replace(/[?#].*$/, '').replace(/\/$/, '');
  tries.push(`${base}/.well-known/agent-card.json`, `${base}/.well-known/agent.json`);
  if (u.pathname !== '/') tries.push(`${u.origin}/.well-known/agent-card.json`);
  for (const t of [...new Set(tries)]) {
    const got = await getJson(t).catch(() => null);
    const card = got?.json;
    if (card && typeof card === 'object' && typeof card.name === 'string' && typeof card.url === 'string') {
      return { card, cardUrl: got.url, owner: ownerFromCard(card) };
    }
  }
  throw Object.assign(new Error('No agent card found there (looked for /.well-known/agent-card.json)'), { status: 404 });
}

async function rpc(endpoint, token, method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params });
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await guardedFetch(endpoint, { method: 'POST', headers, body, maxBytes: 8 * 1024 * 1024, timeoutMs: 30000 });
  let out;
  try {
    out = JSON.parse(r.text);
  } catch {
    throw Object.assign(new Error(`The agent answered ${r.status} without JSON`), { status: 502 });
  }
  if (out.error) return { error: { code: out.error.code, message: String(out.error.message || 'Error') }, status: r.status };
  return { result: out.result };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!(await isSignedIn(req))) return res.status(401).json({ error: 'Sign in first' });
  const { op, url, endpoint, token, message, id } = req.body || {};
  try {
    if (op === 'card') {
      if (typeof url !== 'string' || !url.trim() || url.length > 2000) return res.status(400).json({ error: 'Need url' });
      return res.status(200).json(await discover(url.trim()));
    }
    if (typeof endpoint !== 'string' || endpoint.length > 2000) return res.status(400).json({ error: 'Need endpoint' });
    if (token != null && (typeof token !== 'string' || token.length > 4000)) return res.status(400).json({ error: 'Bad token' });
    if (op === 'send') {
      if (!message || !Array.isArray(message.parts) || JSON.stringify(message).length > 100000) return res.status(400).json({ error: 'Need message with parts' });
      const msg = { kind: 'message', role: 'user', messageId: crypto.randomUUID(), ...message };
      return res.status(200).json(await rpc(endpoint, token, 'message/send', { message: msg, configuration: { blocking: false } }));
    }
    if (op === 'get' || op === 'cancel') {
      if (typeof id !== 'string' || id.length > 200) return res.status(400).json({ error: 'Need id' });
      return res.status(200).json(await rpc(endpoint, token, op === 'get' ? 'tasks/get' : 'tasks/cancel', { id }));
    }
    return res.status(400).json({ error: 'Unknown op' });
  } catch (err) {
    return res.status(err.status && err.status < 600 ? err.status : 502).json({ error: err.message || 'Failed' });
  }
}
