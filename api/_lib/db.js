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
