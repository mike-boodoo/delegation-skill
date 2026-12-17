// OAuth settings for the third-party services tasks can be done on.
// Each needs an app registered with the service; put its keys in the env vars named here,
// and register the redirect URL https://<your-domain>/api/oauth/<provider>.
// Scopes are read-only: the app only checks what the assignee did, it never acts for them.

export const OAUTH = {
  x: {
    name: 'X',
    env: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
    authorize: 'https://x.com/i/oauth2/authorize',
    token: 'https://api.x.com/2/oauth2/token',
    scopes: ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'follows.read', 'list.read', 'offline.access'],
    pkce: true,
    basicAuth: true,
  },
  github: {
    name: 'GitHub',
    env: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    scopes: ['read:user', 'repo'], // repo: to see work on private repositories
    pkce: true,
  },
  gcal: {
    name: 'Google Calendar',
    env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.readonly'],
    pkce: true,
    extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  youtube: {
    name: 'YouTube',
    env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/youtube.readonly'],
    pkce: true,
    extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  spotify: {
    name: 'Spotify',
    env: ['SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET'],
    authorize: 'https://accounts.spotify.com/authorize',
    token: 'https://accounts.spotify.com/api/token',
    scopes: ['user-read-private', 'playlist-read-private', 'playlist-read-collaborative', 'user-read-recently-played', 'user-library-read', 'user-follow-read'],
    pkce: true,
    basicAuth: true,
  },
  notion: {
    name: 'Notion',
    env: ['NOTION_CLIENT_ID', 'NOTION_CLIENT_SECRET'],
    authorize: 'https://api.notion.com/v1/oauth/authorize',
    token: 'https://api.notion.com/v1/oauth/token',
    scopes: [],
    basicAuth: true,
    jsonToken: true, // Notion's token endpoint takes JSON
    extra: { owner: 'user' },
  },
  strava: {
    name: 'Strava',
    env: ['STRAVA_CLIENT_ID', 'STRAVA_CLIENT_SECRET'],
    authorize: 'https://www.strava.com/oauth/authorize',
    token: 'https://www.strava.com/oauth/token',
    scopes: ['read', 'activity:read_all'],
    scopeSeparator: ',',
    extra: { approval_prompt: 'auto' },
  },
};

export function providerConfig(id) {
  const p = OAUTH[id];
  if (!p) return null;
  const [idVar, secretVar] = p.env;
  return { id, ...p, clientId: process.env[idVar], clientSecret: process.env[secretVar], configured: Boolean(process.env[idVar] && process.env[secretVar]) };
}

export function appOrigin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (/^localhost|^127\./.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

export const redirectUri = (req, id) => `${appOrigin(req)}/api/oauth/${id}`;

// Exchange an authorization code or refresh token. Returns the provider's JSON.
export async function tokenRequest(p, params) {
  const headers = { Accept: 'application/json' };
  const basic = Buffer.from(`${p.clientId}:${p.clientSecret}`).toString('base64');
  let body;
  if (p.jsonToken) {
    headers['Content-Type'] = 'application/json';
    headers.Authorization = `Basic ${basic}`;
    body = JSON.stringify(params);
  } else {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const form = new URLSearchParams(params);
    if (p.basicAuth) headers.Authorization = `Basic ${basic}`;
    else {
      form.set('client_id', p.clientId);
      form.set('client_secret', p.clientSecret);
    }
    body = form.toString();
  }
  const r = await fetch(p.token, { method: 'POST', headers, body });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw Object.assign(new Error(data.error_description || data.error || `Sign-in failed (${r.status})`), { status: 502 });
  return data;
}

// Normalise a token response into what we keep in the sealed cookie.
export function tokenRecord(data, prev = {}) {
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || prev.refresh_token || null,
    expires_at: data.expires_at ? data.expires_at * 1000 : data.expires_in ? Date.now() + data.expires_in * 1000 : null,
    user: prev.user || null,
  };
}
