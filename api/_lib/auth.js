// Shared by the API functions (files under api/_lib are not deployed as endpoints).
// When SUPABASE_URL and SUPABASE_ANON_KEY are set, only signed-in app users may call
// the model endpoints, so strangers can't spend your Anthropic tokens.
export async function isSignedIn(req) {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return true;
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
  });
  return r.ok;
}
