// Vercel serverless function: /api/portable — what lets delegation carry over between devices,
// recorders (including OS-level screen recorders) and sites. Public paths (vercel.json rewrites):
//
// GET  /api/config                     -> { supabaseUrl, supabaseAnonKey, providers, email, device }
//      The app's sign-in settings, from the server's environment, so turning on accounts
//      (Google, GitHub, …) needs no code change. Values are public by design (the anon key).
//
// Device sign-in, for a recorder or other app on the person's computer (OAuth device-flow style):
// POST /api/device/start   { name }                -> { device_code, user_code, verification_uri, interval, expires_in }
// GET  /api/device/info?user_code=…  (signed in)   -> { name, status }
// POST /api/device/approve { user_code, allow }   (signed in)
// POST /api/device/poll    { device_code }         -> { status: 'pending' } | { status: 'approved', session }
//      The session is the device's own Supabase session (access + refresh token) for the person
//      who approved it; it refreshes itself at supabase_url/auth/v1/token?grant_type=refresh_token.
//
// For any signed-in client (Authorization: Bearer <access token>):
// GET  /api/tasks                      -> { me, assigned: [...], sent: [...] }
// POST /api/observe { task_id, image?, text?, source?, active_seconds?, work_method? }
//      One observation of the person's work (a screenshot as a data URL and/or a transcript of the
//      screen). The judge reads it, the shared completion rule (app/js/completion.js) reads the
//      task's saved trace, and the task is updated as the person: progress, then completed.
// POST /api/derive { timeline, images?, minutes } -> { tasks, model }  (arbitrary velocity; see app/js/arbitrary.js)
// POST /api/site { host, title, url, text, outline, image? } -> { name, kind, purpose, category, browse, tasks: [{ id, name, done_when, signals, estimate_min, category }] }
// POST /api/narrate { lines: [{n,text}], context?, image? } -> { page, actions, model }  (live, while recording)
// POST /api/skill { title, transcript, sites? } -> { name, description, instructions, model }  (a SKILL.md from a recorded task)
// GET  /api/bundle                     -> the person's delegation bundle (portable.md)
//
// Env: SUPABASE_URL, SUPABASE_ANON_KEY (accounts), SUPABASE_SERVICE_ROLE_KEY (device sign-in),
//      ANTHROPIC_API_KEY (judge).

import crypto from 'node:crypto';
import { hasDb, hasAuth, rest, one, q, userRest, userFromRequest } from './_lib/db.js';
import { judgeObservation } from './_lib/judge-core.js';
import { deriveTasks, deriveConfigured, narrate, analyzeSite } from './_lib/derive-core.js';
import { makeSkill, skillConfigured } from './_lib/skill-core.js';
import { applyVerdict } from '../app/js/completion.js';
import { buildBundle } from '../app/js/portable.js';

const PROVIDERS = ['google', 'github']; // plus a link sent by email
const WORK_METHODS = ['manual', 'ai', 'ai_assisted'];
const fail = (status, message) => Object.assign(new Error(message), { status });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function origin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.)/.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

// ------------------------------------------------------------------ config
function authConfig() {
  return {
    supabaseUrl: hasAuth() ? process.env.SUPABASE_URL : '',
    supabaseAnonKey: hasAuth() ? process.env.SUPABASE_ANON_KEY : '',
    providers: hasAuth() ? PROVIDERS : [],
    email: hasAuth(),
    device: hasAuth() && hasDb(),
  };
}

// ------------------------------------------------------------- device sign-in
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const userCode = () => {
  const b = crypto.randomBytes(8);
  const c = [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};
const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');

async function deviceStart(req, o) {
  if (!hasDb() || !hasAuth()) throw fail(503, 'Device sign-in needs accounts on this site (SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY)');
  const name = String(req.body?.name || 'A device').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) || 'A device';
  const secret = crypto.randomBytes(32).toString('hex');
  const code = userCode();
  await rest('device_logins', { method: 'POST', body: { secret_hash: sha(secret), user_code: code, name } });
  return {
    device_code: secret,
    user_code: code,
    verification_uri: `${o}/app/#device`,
    verification_uri_complete: `${o}/app/#device/${code}`,
    interval: 5,
    expires_in: 600,
  };
}

async function pendingLogin(code) {
  const row = await one(`device_logins?user_code=eq.${q(normCode(code))}&select=*`);
  if (!row || Date.parse(row.expires_at) < Date.now()) throw fail(404, 'That code isn’t valid or has expired. Start again on the device.');
  return row;
}

async function deviceInfo(req, me) {
  const row = await pendingLogin(req.query.user_code);
  return { name: row.name, status: row.status, expires_at: row.expires_at, mine: row.user_id === me.id };
}

async function deviceApprove(req, me) {
  const row = await pendingLogin(req.body?.user_code);
  if (row.status !== 'pending') throw fail(409, `That code was already ${row.status}`);
  const allow = req.body?.allow !== false;
  await rest(`device_logins?id=eq.${row.id}&status=eq.pending`, { method: 'PATCH', body: { status: allow ? 'approved' : 'denied', user_id: allow ? me.id : null } });
  return { status: allow ? 'approved' : 'denied', name: row.name };
}

// A session of the device's own for the approving person: a one-time sign-in link made with the
// service key and redeemed here, never sent anywhere.
async function sessionFor(userId) {
  const base = process.env.SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const admin = { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' };
  let email = (await one(`profiles?id=eq.${q(userId)}&select=email`))?.email;
  if (!email) {
    const r = await fetch(`${base}/auth/v1/admin/users/${userId}`, { headers: admin });
    email = r.ok ? (await r.json()).email : null;
  }
  if (!email) throw fail(409, 'This account has no email address, which device sign-in needs');
  const link = await fetch(`${base}/auth/v1/admin/generate_link`, { method: 'POST', headers: admin, body: JSON.stringify({ type: 'magiclink', email }) });
  const lj = await link.json().catch(() => ({}));
  const tokenHash = lj.hashed_token || lj.properties?.hashed_token;
  if (!link.ok || !tokenHash) throw fail(502, 'Couldn’t make a session for the device');
  for (const type of ['email', 'magiclink']) {
    const v = await fetch(`${base}/auth/v1/verify`, {
      method: 'POST',
      headers: { apikey: process.env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, token_hash: tokenHash }),
    });
    const s = await v.json().catch(() => ({}));
    if (v.ok && s.access_token) return s;
  }
  throw fail(502, 'Couldn’t make a session for the device');
}

async function devicePoll(req) {
  const secret = String(req.body?.device_code || '');
  if (!/^[0-9a-f]{64}$/.test(secret)) throw fail(400, 'Need device_code');
  const row = await one(`device_logins?secret_hash=eq.${sha(secret)}&select=*`);
  if (!row) throw fail(404, 'Unknown device code');
  if (row.status === 'pending') return Date.parse(row.expires_at) < Date.now() ? { status: 'expired' } : { status: 'pending' };
  if (row.status !== 'approved') return { status: row.status };
  // One use: claim it before making the session.
  const claimed = await rest(`device_logins?id=eq.${row.id}&status=eq.approved`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'used' } });
  if (!claimed?.length) return { status: 'used' };
  const s = await sessionFor(row.user_id);
  return {
    status: 'approved',
    session: {
      access_token: s.access_token,
      refresh_token: s.refresh_token,
      expires_in: s.expires_in,
      expires_at: s.expires_at,
      user: { id: s.user?.id, email: s.user?.email },
    },
    supabase_url: process.env.SUPABASE_URL,
    supabase_anon_key: process.env.SUPABASE_ANON_KEY,
  };
}

// ------------------------------------------------------------- tasks & observe
async function myTasks(me) {
  const tasks = await userRest(me.token, `tasks?or=(delegator_id.eq.${me.id},assignee_id.eq.${me.id})&select=*&order=created_at.desc&limit=500`);
  const profile = await userRest(me.token, `profiles?id=eq.${me.id}&select=id,display_name,handle,avatar_url,email`).then((r) => r[0]);
  return { me: profile, tasks };
}

const brief = (t) => ({
  id: t.id, title: t.title, done_when: t.done_when, checklist: t.checklist, status: t.status, review: t.review,
  progress: t.progress, activity: t.activity, delegator_id: t.delegator_id, assignee_id: t.assignee_id,
  active_seconds: t.active_seconds, created_at: t.created_at, updated_at: t.updated_at,
});

async function observe(req, me) {
  const b = req.body || {};
  if (!/^[0-9a-f-]{36}$/i.test(String(b.task_id || ''))) throw fail(400, 'Need task_id');
  const [t] = await userRest(me.token, `tasks?id=eq.${q(b.task_id)}&select=*`);
  if (!t) throw fail(404, 'Task not found');
  if (t.assignee_id !== me.id) throw fail(403, 'Only the person doing the task can report on it');
  if (t.status !== 'accepted') {
    throw fail(409, t.status === 'pending' ? 'Accept the task first' : t.status === 'completed' ? 'The task is already done and waiting for review' : `The task is ${t.status}`);
  }
  const source = /^[a-z][a-z0-9_-]{0,19}$/.test(b.source || '') ? b.source : 'os';
  const trace = Array.isArray(t.trace) ? [...t.trace] : [];
  const checklist = t.checklist || [];
  const verdict = await judgeObservation({
    task: t.title, doneWhen: t.done_when, checklist, image: b.image, text: typeof b.text === 'string' ? b.text : undefined,
    history: trace.slice(-5).map((e) => e.activity), source,
  });
  const r = applyVerdict(trace, verdict, { checklistLength: checklist.length, source });
  const delta = Math.max(0, Math.min(120, Number(b.active_seconds) || 0));
  const patch = {
    activity: verdict.activity,
    progress: verdict.progress,
    checklist_result: verdict.checklist?.length ? verdict.checklist : null,
    trace,
    active_seconds: Math.round((t.active_seconds || 0) + delta),
  };
  if (r.finished) {
    Object.assign(patch, {
      status: 'completed',
      progress: 100,
      evidence: verdict.evidence,
      evidence_image: typeof b.image === 'string' && b.image.length <= 600000 ? b.image : null,
      confidence: verdict.confidence,
      low_confidence: r.lowConfidence,
      work_method: WORK_METHODS.includes(b.work_method) ? b.work_method : t.work_method || 'manual',
    });
  }
  const [row] = await userRest(me.token, `tasks?id=eq.${t.id}`, { method: 'PATCH', prefer: 'return=representation', body: patch });
  return { verdict, streak: r.streak, low_streak: r.lowStreak, finished: r.finished, task: brief(row) };
}

const ARBITRARY_COLUMNS = 'id,title,category,kind,completed,outcome,evidence,estimate_min,confidence,active_seconds,agent_seconds,method,sites,site,site_task,fulfillment,visits,started_at,ended_at,derived_by';

async function bundle(req, me) {
  const { me: person, tasks } = await myTasks(me);
  const ids = [...new Set(tasks.flatMap((t) => [t.delegator_id, t.assignee_id]))];
  const users = ids.length ? await userRest(me.token, `profiles?id=in.(${ids.join(',')})&select=id,display_name,handle`) : [];
  const memory = (await userRest(me.token, `memories?user_id=eq.${me.id}&select=profile`))[0]?.profile || null;
  const agent = (await userRest(me.token, `agents?owner_id=eq.${me.id}&select=*`).catch(() => []))[0] || null;
  const imported = (await userRest(me.token, `imported_tasks?owner_id=eq.${me.id}&select=data`).catch(() => [])).map((r) => r.data);
  const arbitrary = await userRest(me.token, `arbitrary_tasks?owner_id=eq.${me.id}&removed=eq.false&select=${ARBITRARY_COLUMNS}&order=started_at.desc&limit=5000`).catch(() => []);
  return { ...buildBundle({ person, users, tasks: [...tasks, ...imported], memory, agent, site: origin(req), mode: 'account' }), arbitrary_tasks: arbitrary };
}

// ------------------------------------------------------------------ handler
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const op = String(req.query?.op || '');
  const o = origin(req);
  try {
    if (op === 'config' && req.method === 'GET') return res.status(200).json(authConfig());
    if (op === 'device-start' && req.method === 'POST') return res.status(200).json(await deviceStart(req, o));
    if (op === 'device-poll' && req.method === 'POST') return res.status(200).json(await devicePoll(req));

    // Arbitrary velocity: for signed-in people.
    if (op === 'derive') {
      if (req.method === 'GET') return res.status(200).json({ configured: deriveConfigured() });
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      if (!hasAuth()) throw fail(503, 'This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)');
      if (!(await userFromRequest(req))) return res.status(401).json({ error: 'Sign in first' });
      const b = req.body || {};
      return res.status(200).json(await deriveTasks({ timeline: b.timeline, images: b.images, minutes: b.minutes, source: b.source === 'coding' ? 'coding' : 'browser', sites: b.sites }));
    }
    if (op === 'site') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      if (!hasAuth()) throw fail(503, 'This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)');
      if (!(await userFromRequest(req))) return res.status(401).json({ error: 'Sign in first' });
      const b = req.body || {};
      return res.status(200).json(await analyzeSite({ host: b.host, title: b.title, url: b.url, text: b.text, outline: b.outline, image: b.image }));
    }
    if (op === 'narrate') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      if (!hasAuth()) throw fail(503, 'This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)');
      if (!(await userFromRequest(req))) return res.status(401).json({ error: 'Sign in first' });
      const b = req.body || {};
      return res.status(200).json(await narrate({ lines: b.lines, context: b.context, image: b.image, sites: b.sites }));
    }
    if (op === 'skill') {
      if (req.method === 'GET') return res.status(200).json({ configured: skillConfigured() });
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      if (!hasAuth()) throw fail(503, 'This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)');
      if (!(await userFromRequest(req))) return res.status(401).json({ error: 'Sign in first' });
      const b = req.body || {};
      return res.status(200).json(await makeSkill({ title: b.title, transcript: b.transcript, sites: b.sites }));
    }

    const signedIn = ['device-info', 'device-approve', 'tasks', 'observe', 'bundle'];
    if (!signedIn.includes(op)) return res.status(404).json({ error: 'Unknown operation' });
    if (!hasAuth()) throw fail(503, 'This site has no accounts yet (SUPABASE_URL, SUPABASE_ANON_KEY)');
    const me = await userFromRequest(req);
    if (!me) return res.status(401).json({ error: 'Sign in first (Authorization: Bearer <access token>)' });
    if (op === 'device-info' && req.method === 'GET') return res.status(200).json(await deviceInfo(req, me));
    if (op === 'device-approve' && req.method === 'POST') return res.status(200).json(await deviceApprove(req, me));
    if (op === 'tasks' && req.method === 'GET') {
      const { me: person, tasks } = await myTasks(me);
      return res.status(200).json({
        me: person,
        assigned: tasks.filter((t) => t.assignee_id === me.id).map(brief),
        sent: tasks.filter((t) => t.delegator_id === me.id).map(brief),
      });
    }
    if (op === 'observe' && req.method === 'POST') return res.status(200).json(await observe(req, me));
    if (op === 'bundle' && req.method === 'GET') {
      res.setHeader('Content-Disposition', 'attachment; filename="delegation-bundle.json"');
      return res.status(200).json(await bundle(req, me));
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    if (!err.status) console.error(err);
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed' });
  }
}

// The judge can take a while on a large screenshot.
export const config = { maxDuration: 60 };
