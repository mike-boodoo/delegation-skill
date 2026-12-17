// Shared by the API functions (files under api/_lib are not deployed as endpoints).
// When SUPABASE_URL and SUPABASE_ANON_KEY are set, only signed-in app users may call
// the model and browser endpoints, so strangers can't spend your tokens.

// The signed-in user's id; 'anyone' when the app runs without Supabase (demo mode); null when not signed in.
export async function currentUserId(req) {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return 'anyone';
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
  });
  if (!r.ok) return null;
  const user = await r.json().catch(() => ({}));
  return user.id || null;
}

export async function isSignedIn(req) {
  return Boolean(await currentUserId(req));
}
