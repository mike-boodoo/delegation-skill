// Shared by the API functions (files under api/_lib are not deployed as endpoints).
// Only signed-in people (Google, GitHub or email, through Supabase) may call the model and browser
// endpoints, so strangers can't spend your tokens. Without SUPABASE_URL and SUPABASE_ANON_KEY,
// nobody is signed in.

// The signed-in user's id; null when not signed in or when the site has no accounts.
export async function currentUserId(req) {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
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
