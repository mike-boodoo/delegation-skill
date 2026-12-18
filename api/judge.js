// Vercel serverless function: POST /api/judge
//
// Receives an observation of the assignee's work plus the delegated task and asks
// Claude (multimodal) what the person is doing and whether the task is done. An
// observation is a rendered image of the built-in browser page and/or a transcript of
// it (page text, field values, recent keystrokes and clicks), or a shared-screen frame.
// The API key stays on the server (ANTHROPIC_API_KEY env var).
//
// GET /api/judge -> { configured } so the app knows whether to use this or the
// in-browser open-source model.
//
// Env:
//   ANTHROPIC_API_KEY   required for this backend
//   JUDGE_MODEL         optional, default claude-opus-5-5 (claude-haiku-5-5 is far cheaper per frame)
//   SUPABASE_URL, SUPABASE_ANON_KEY
//                       optional; when set, only signed-in users of the app can call the judge

import { isSignedIn } from './_lib/auth.js';
import { judgeObservation, judgeConfigured, JUDGE_MODEL } from './_lib/judge-core.js';

export default async function handler(req, res) {
  if (req.method === 'GET') return res.status(200).json({ configured: judgeConfigured(), model: JUDGE_MODEL });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!judgeConfigured()) return res.status(503).json({ error: 'ANTHROPIC_API_KEY is not set on the server' });
  if (!(await isSignedIn(req))) return res.status(401).json({ error: 'Sign in first' });
  try {
    return res.status(200).json(await judgeObservation(req.body || {}));
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Judge failed' });
  }
}
