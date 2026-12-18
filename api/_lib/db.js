// Server-side access to the Supabase database through its REST API (PostgREST), with the
// service-role key, for endpoints that act without a signed-in browser (the A2A server).
// Every caller is checked before this is used; row rules for the service role are in
// supabase/schema.sql (it acts for the delegator who called it).
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (server only: never put it in app/config.js).

export const hasDb = () => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

export async function rest(path, { method = 'GET', body, prefer } = {}) {
  if (!hasDb()) throw Object.assign(new Error('This site has no database for agent-to-agent delegation (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)'), { status: 503 });
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw Object.assign(new Error(data?.message || `Database error ${r.status}`), { status: r.status === 409 ? 409 : 500 });
  return data;
}

export const one = async (path) => (await rest(path))?.[0] || null;
export const q = encodeURIComponent;

// The same REST API as a signed-in user (their access token): row-level security and the task
// guards in supabase/schema.sql apply exactly as in the app.
export const hasAuth = () => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);

export async function userRest(token, path, { method = 'GET', body, prefer } = {}) {
  if (!hasAuth()) throw Object.assign(new Error('This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)'), { status: 503 });
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw Object.assign(new Error(data?.message || `Database error ${r.status}`), { status: r.status === 401 ? 401 : r.status >= 500 ? 502 : 400 });
  return data;
}

// The signed-in user behind a request's bearer token: { id, email, token } or null.
export async function userFromRequest(req) {
  if (!hasAuth()) return null;
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.startsWith('dsk_')) return null;
  const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: process.env.SUPABASE_ANON_KEY } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => ({}));
  return u.id ? { id: u.id, email: u.email || null, token } : null;
}
