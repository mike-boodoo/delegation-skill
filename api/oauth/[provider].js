// Vercel serverless function: sign in to a third-party service.
//
// GET /api/oauth/<provider>?start=1       -> redirect to the service's consent screen
// GET /api/oauth/<provider>?code=…&state=… -> the service redirects back here; tokens are
//                                            sealed into an HttpOnly cookie and the popup closes
// GET /api/oauth/<provider>?disconnect=1  -> forget the sign-in
//
// The app opens ?start=1 in a popup; the final page tells the app it is connected.
// Env: per provider, see api/_lib/oauth-providers.js; INTEGRATIONS_SECRET (32+ characters).

import { providerConfig, redirectUri, tokenRequest, tokenRecord, appOrigin } from '../_lib/oauth-providers.js';
import { seal, unseal, readCookies, cookie, appendCookie, randomString, sha256url } from '../_lib/crypto.js';
import { whoAmI } from '../_lib/checks.js';

function finish(res, req, provider, error) {
  const origin = appOrigin(req);
  const msg = JSON.stringify({ type: 'dc-connected', provider, ok: !error, error: error || null });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(error ? 400 : 200).end(`<!DOCTYPE html><meta charset="utf-8"><title>${error ? 'Sign-in failed' : 'Connected'}</title>
<body style="font:16px system-ui;padding:2rem;background:#0b0b0f;color:#eee">
<p>${error ? `Sign-in failed: ${String(error).replace(/[<&]/g, '')}` : 'Connected. You can close this window.'}</p>
<script>try{opener&&opener.postMessage(${msg.replace(/</g, '\\u003c')},${JSON.stringify(origin)})}catch(e){}${error ? '' : 'setTimeout(()=>close(),400)'}</script></body>`);
}

export default async function handler(req, res) {
  const id = String(req.query.provider || '');
  const p = providerConfig(id);
  if (!p) return res.status(404).json({ error: 'Unknown service' });
  const flowCookie = `dc_oauth_${id}`;
  const tokenCookie = `dc_int_${id}`;

  try {
    if (req.query.disconnect) {
      appendCookie(res, cookie(tokenCookie, ''));
      return res.status(200).json({ ok: true });
    }

    if (req.query.start) {
      if (!p.configured) return finish(res, req, id, `${p.name} isn’t set up on this server yet (${p.env.join(', ')})`);
      const state = randomString(16);
      const verifier = randomString(48);
      appendCookie(res, cookie(flowCookie, seal({ state, verifier, at: Date.now() }), { maxAge: 600 }));
      const q = new URLSearchParams({
        client_id: p.clientId,
        redirect_uri: redirectUri(req, id),
        response_type: 'code',
        state,
        ...(p.scopes.length ? { scope: p.scopes.join(p.scopeSeparator || ' ') } : {}),
        ...(p.pkce ? { code_challenge: sha256url(verifier), code_challenge_method: 'S256' } : {}),
        ...(p.extra || {}),
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, `${p.authorize}?${q}`);
    }

    // Callback from the service.
    if (req.query.error) return finish(res, req, id, req.query.error_description || req.query.error);
    const flow = unseal(readCookies(req)[flowCookie] || '');
    appendCookie(res, cookie(flowCookie, ''));
    if (!flow || flow.state !== req.query.state || Date.now() - flow.at > 600000) {
      return finish(res, req, id, 'The sign-in expired or didn’t match. Try again.');
    }
    const data = await tokenRequest(p, {
      grant_type: 'authorization_code',
      code: String(req.query.code || ''),
      redirect_uri: redirectUri(req, id),
      ...(p.pkce ? { code_verifier: flow.verifier } : {}),
    });
    const record = tokenRecord(data);
    record.user = await whoAmI(id, record.access_token, data).catch(() => null);
    appendCookie(res, cookie(tokenCookie, seal(record)));
    return finish(res, req, id, null);
  } catch (err) {
    return finish(res, req, id, err.message || 'Sign-in failed');
  }
}
