// The extension's connection to the Delegation Skill site and its accounts (Supabase).
// Used by the side panel and the background worker alike.
//
// Sign-in: with a code approved in the app (device sign-in, /api/device/*), or directly with
// Google, GitHub… through chrome.identity (needs this extension's redirect URL in Supabase).
// The session lives in chrome.storage.local and refreshes itself.

export const DEFAULT_SITE = 'https://delegation-skill.vercel.app';
const K = { site: 'site', session: 'session', config: 'config', me: 'me' };

const get = async (k) => (await chrome.storage.local.get(k))[k];
const set = (k, v) => chrome.storage.local.set({ [k]: v });

export async function site() {
  return (await get(K.site)) || DEFAULT_SITE;
}

export async function setSite(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Use an http(s) address');
  await chrome.storage.local.remove([K.config, K.session, K.me]);
  await set(K.site, u.origin);
}

// The site's sign-in settings (/api/config): Supabase address and public key, providers.
export async function config({ fresh = false } = {}) {
  const cached = await get(K.config);
  if (cached && !fresh && Date.now() - cached.at < 3600e3) return cached;
  const r = await fetch(`${await site()}/api/config`);
  if (!r.ok) throw new Error(`The site didn’t answer (${r.status})`);
  const c = { ...(await r.json()), at: Date.now() };
  await set(K.config, c);
  return c;
}

export const session = () => get(K.session);
export const me = () => get(K.me);

export async function signOut() {
  await chrome.storage.local.remove([K.session, K.me, 'watch', 'seen']);
}

async function saveSession(s, supabaseUrl, anonKey) {
  const expiresAt = s.expires_at ? s.expires_at * 1000 : Date.now() + (Number(s.expires_in) || 3600) * 1000;
  await set(K.session, { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: expiresAt, supabase_url: supabaseUrl, anon_key: anonKey });
  const profile = await rest('profiles?select=id,display_name,handle,avatar_url,email&id=eq.' + (s.user?.id || (await userId())));
  if (!profile?.[0]) throw new Error('Signed in, but no profile was found for this account');
  await set(K.me, profile[0]);
  return profile[0];
}

async function userId() {
  const s = await session();
  const r = await fetch(`${s.supabase_url}/auth/v1/user`, { headers: { apikey: s.anon_key, Authorization: `Bearer ${s.access_token}` } });
  return (await r.json()).id;
}

let refreshing = null;
// A valid access token, refreshed when it is about to expire.
export async function token() {
  const s = await session();
  if (!s) return null;
  if (Date.now() < s.expires_at - 60e3) return s.access_token;
  refreshing ||= (async () => {
    const r = await fetch(`${s.supabase_url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: s.anon_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: s.refresh_token }),
    });
    const n = await r.json().catch(() => ({}));
    if (!r.ok || !n.access_token) {
      await signOut();
      throw new Error('Your session ended. Sign in again.');
    }
    const expiresAt = n.expires_at ? n.expires_at * 1000 : Date.now() + (Number(n.expires_in) || 3600) * 1000;
    await set(K.session, { ...s, access_token: n.access_token, refresh_token: n.refresh_token || s.refresh_token, expires_at: expiresAt });
    return n.access_token;
  })().finally(() => (refreshing = null));
  return refreshing;
}

// ------------------------------------------------------------------ sign-in
// Device sign-in: the app (where the person is signed in) approves this extension by its code.
export async function deviceStart() {
  const r = await fetch(`${await site()}/api/device/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Chrome extension (${navigator.userAgentData?.platform || navigator.platform || 'desktop'})` }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Couldn’t start sign-in (${r.status})`);
  return d;
}

export async function devicePoll(deviceCode) {
  const r = await fetch(`${await site()}/api/device/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Sign-in failed (${r.status})`);
  if (d.status !== 'approved') return { status: d.status };
  return { status: 'approved', me: await saveSession(d.session, d.supabase_url, d.supabase_anon_key) };
}

// Google, GitHub… directly. Supabase must list chrome.identity.getRedirectURL() as a redirect URL.
export async function oauth(provider) {
  const c = await config();
  const redirect = chrome.identity.getRedirectURL();
  const url = `${c.supabaseUrl}/auth/v1/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(redirect)}`;
  const back = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const p = new URLSearchParams(new URL(back).hash.slice(1));
  if (p.get('error_description')) throw new Error(p.get('error_description'));
  if (!p.get('access_token')) throw new Error('Sign-in didn’t finish. Is this extension’s address in the site’s allowed redirect URLs?');
  return saveSession({ access_token: p.get('access_token'), refresh_token: p.get('refresh_token'), expires_in: p.get('expires_in') }, c.supabaseUrl, c.supabaseAnonKey);
}

// ------------------------------------------------------------------ calls
// The site's API (/api/…), as the signed-in person.
export async function api(path, { method = 'GET', body } = {}) {
  const t = await token();
  const r = await fetch(`${await site()}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: `Bearer ${t}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(out.error || `Request failed (${r.status})`), { status: r.status });
  return out;
}

// The database's REST API as the signed-in person: the same row rules as the app.
export async function rest(path, { method = 'GET', body, prefer } = {}) {
  const s = await session();
  const t = s && (await token());
  if (!t) throw new Error('Sign in first');
  const r = await fetch(`${s.supabase_url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: s.anon_key,
      Authorization: `Bearer ${t}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(data?.message || `Database error ${r.status}`);
  return data;
}

// Task columns without the evidence image (large; fetched when someone looks at it).
export const TASK_COLUMNS = 'id,delegator_id,assignee_id,title,transcript,done_when,checklist,project,estimate_min,calibration,status,review,reviews,activity,progress,evidence,checklist_result,trace,active_seconds,confidence,low_confidence,work_method,source,integration,created_at,accepted_at,completed_at,reviewed_at,updated_at';

export async function myTasks(meId) {
  return rest(`tasks?or=(delegator_id.eq.${meId},assignee_id.eq.${meId})&select=${TASK_COLUMNS}&order=created_at.desc&limit=300`);
}
