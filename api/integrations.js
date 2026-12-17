// Vercel serverless function: completion checks on third-party services.
//
// GET  /api/integrations -> { providers: { x: { name, configured }, … } }
// POST /api/integrations { provider, op, … }
//   op 'status'                        -> { connected, user }
//   op 'verify', kind, params, since,  -> { connected, user, result: { met, count, target, summary, items } }
//      baseline
//   op 'baseline', kind                -> { baseline: [ids…] }  ids present when the assignee connected
//   op 'feed', topic   (X only)        -> { posts: [...] }      posts for the in-app reader
//
// The assignee's sign-in lives in a sealed HttpOnly cookie set by /api/oauth/<provider>;
// expired access tokens are refreshed here. Scopes are read-only.
// Env: see api/_lib/oauth-providers.js, INTEGRATIONS_SECRET; SUPABASE_URL / SUPABASE_ANON_KEY
// optional (when set, only signed-in users of the app can call this).

import { OAUTH, providerConfig, tokenRequest, tokenRecord } from './_lib/oauth-providers.js';
import { seal, unseal, readCookies, cookie, appendCookie } from './_lib/crypto.js';
import { runCheck, takeBaseline, xFeed, whoAmI } from './_lib/checks.js';
import { isSignedIn } from './_lib/auth.js';

const KIND = /^[a-z_]{2,40}$/;

async function session(req, res, p) {
  const name = `dc_int_${p.id}`;
  let rec = unseal(readCookies(req)[name] || '');
  if (!rec?.access_token) return null;
  if (rec.expires_at && rec.expires_at < Date.now() + 60_000) {
    if (!rec.refresh_token || !p.configured) return null;
    try {
      rec = tokenRecord(await tokenRequest(p, { grant_type: 'refresh_token', refresh_token: rec.refresh_token }), rec);
    } catch {
      appendCookie(res, cookie(name, ''));
      return null;
    }
    appendCookie(res, cookie(name, seal(rec)));
  }
  if (!rec.user) {
    rec.user = await whoAmI(p.id, rec.access_token).catch(() => null);
    if (rec.user) appendCookie(res, cookie(name, seal(rec)));
  }
  return rec;
}

function cleanParams(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {}).slice(0, 12)) {
    if (/^[a-z_]{1,20}$/.test(k) && ['string', 'number'].includes(typeof v)) out[k] = String(v).slice(0, 300);
  }
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    const providers = {};
    for (const id of Object.keys(OAUTH)) {
      const p = providerConfig(id);
      providers[id] = { name: p.name, configured: p.configured && Boolean(process.env.INTEGRATIONS_SECRET) };
    }
    return res.status(200).json({ providers });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST' });
  if (!(await isSignedIn(req))) return res.status(401).json({ error: 'Sign in first' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const p = providerConfig(String(body.provider || ''));
  if (!p) return res.status(400).json({ error: 'Unknown service' });

  try {
    const rec = await session(req, res, p);
    if (!rec) return res.status(200).json({ connected: false, configured: p.configured });
    const user = rec.user || {};
    const shown = { name: user.name || null };

    switch (body.op) {
      case 'status':
        return res.status(200).json({ connected: true, user: shown });
      case 'verify': {
        if (!KIND.test(body.kind || '')) return res.status(400).json({ error: 'Bad check' });
        const baseline = Array.isArray(body.baseline) ? body.baseline.slice(0, 2000) : [];
        const result = await runCheck(p.id, body.kind, rec.access_token, user, cleanParams(body.params), { since: body.since, baseline });
        return res.status(200).json({ connected: true, user: shown, result });
      }
      case 'baseline': {
        if (!KIND.test(body.kind || '')) return res.status(400).json({ error: 'Bad check' });
        return res.status(200).json({ baseline: await takeBaseline(p.id, body.kind, rec.access_token, user) });
      }
      case 'feed':
        if (p.id !== 'x') return res.status(400).json({ error: 'Only X has a reader' });
        return res.status(200).json({ posts: await xFeed(rec.access_token, String(body.topic || '').slice(0, 400)) });
      default:
        return res.status(400).json({ error: 'Unknown op' });
    }
  } catch (err) {
    if (err.status === 401) appendCookie(res, cookie(`dc_int_${p.id}`, ''));
    const status = [400, 401, 403, 404, 429, 503].includes(err.status) ? err.status : 502;
    return res.status(status).json({ error: err.message || 'The check failed', connected: err.status !== 401 });
  }
}
