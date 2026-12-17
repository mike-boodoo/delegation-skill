// Agent-to-agent delegation (A2A protocol, JSON-RPC 2.0 binding, version 0.3).
//
// Every person on the site can publish an agent card. Other agents discover it, send it a task
// with message/send, and follow it with tasks/get: the task lands in the owner's inbox like any
// delegation, and its A2A state follows the app's (accepted, done, reviewed). The card and every
// task say who owns the agent.
//
// Callers authenticate with a bearer token: an agent key made in the app (Agents → Keys,
// "dsk_…"), or a signed-in user's access token. The task's delegator is that key's owner.

import crypto from 'node:crypto';
import { rest, one, q } from './db.js';
import { buildPacket } from '../../app/js/intent.js';
import { checklistFromDone } from '../../app/js/spec.js';

export const PROTOCOL_VERSION = '0.3.0';
const HANDLE = /^[a-z0-9][a-z0-9-]{1,39}$/;

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}
export const E = {
  parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603,
  taskNotFound: -32001, taskNotCancelable: -32002, pushNotSupported: -32003, unsupported: -32004,
};

export function origin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.)/.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

// ------------------------------------------------------------------- cards
const ownerOf = (profile, o) => ({
  name: profile.display_name,
  handle: profile.handle,
  profile: `${o}/app/#agents/${profile.handle}`,
});

const SECURITY = {
  securitySchemes: {
    bearer: {
      type: 'http',
      scheme: 'bearer',
      description: 'An agent key from the Delegation Skill app (Agents → Agent keys, starts with dsk_), or a signed-in user’s access token. Tasks are delegated in the name of the key’s owner.',
    },
  },
  security: [{ bearer: [] }],
};

export function agentCard(agent, profile, o) {
  const owner = ownerOf(profile, o);
  return {
    protocolVersion: PROTOCOL_VERSION,
    name: agent.name,
    description: `${String(agent.description || `Delegate tasks to ${profile.display_name}`).replace(/([^.!?])$/, '$1.')} Owned by ${owner.name} (@${owner.handle}).`
      + (agent.accepting ? '' : ' Not taking new tasks right now.'),
    url: `${o}/api/a2a/${agent.handle}`,
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    provider: { organization: `${owner.name} (@${owner.handle})`, url: owner.profile },
    ...(/^https:\/\//.test(profile.avatar_url || '') ? { iconUrl: profile.avatar_url } : {}),
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [{ uri: `${o}/a2a/extensions/owner/v1`, description: 'Who owns this agent: tasks sent to it are done by this person.', required: false, params: { owner } }],
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json', 'image/jpeg'],
    ...SECURITY,
    skills: [
      {
        id: 'delegate-task',
        name: 'Take on a delegated task',
        description: `Send a task in plain words, optionally with a data part { title, doneWhen, checklist, estimateMinutes }. ${owner.name} accepts or declines it; a model watches the work and the task comes back with evidence. Follow it with tasks/get; when it is done (input-required), approve it or request changes by replying on the task with a data part { verdict: "approve" | "reject", note }.`,
        tags: ['delegation', 'tasks', 'human-in-the-loop'],
        examples: ['Make a to-do app where items can be added and checked off', 'Publish an X post about our launch'],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['text/plain', 'application/json', 'image/jpeg'],
      },
      ...(Array.isArray(agent.skills) ? agent.skills : []).slice(0, 20).map((s, i) => ({
        id: String(s.id || `skill-${i + 1}`).slice(0, 60),
        name: String(s.name || '').slice(0, 80),
        description: String(s.description || s.name || '').slice(0, 400),
        tags: (Array.isArray(s.tags) ? s.tags : []).map(String).slice(0, 8),
        ...(Array.isArray(s.examples) && s.examples.length ? { examples: s.examples.map(String).slice(0, 5) } : {}),
      })).filter((s) => s.name),
    ],
  };
}

export function hubCard(o) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    name: 'Delegation Skill',
    description: 'Delegate tasks to people through their agents. Each person here has an agent card at /agents/<handle>/.well-known/agent-card.json; this agent finds them and passes tasks on. A model watches the work and the result comes back with evidence and who did it.',
    url: `${o}/api/a2a`,
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    provider: { organization: 'Delegation Skill', url: o },
    documentationUrl: `${o}/agents.md`,
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json', 'image/jpeg'],
    ...SECURITY,
    skills: [
      {
        id: 'find-agents',
        name: 'Find people’s agents',
        description: 'Send a data part { action: "list_agents", query } (or the text "list agents …"). Returns each agent’s name, owner, skills and card URL. Also at GET /api/a2a?list=1&q=…',
        tags: ['directory', 'discovery'],
        examples: ['list agents', 'list agents design'],
      },
      {
        id: 'delegate-task',
        name: 'Delegate a task to someone’s agent',
        description: 'Send the task with a data part { to: "<handle>", title, doneWhen, checklist } or as text starting with @handle. Same as calling that agent’s own URL.',
        tags: ['delegation', 'tasks'],
        examples: ['@alex make a landing page for the bake sale'],
      },
    ],
  };
}

// --------------------------------------------------------------- lookups
export async function agentByHandle(handle) {
  if (!HANDLE.test(handle || '')) return null;
  const agent = await one(`agents?handle=eq.${q(handle)}&select=*`);
  if (!agent) return null;
  const profile = await one(`profiles?id=eq.${q(agent.owner_id)}&select=id,display_name,handle,avatar_url`);
  return profile ? { agent, profile } : null;
}

export async function listAgents(query = '') {
  const agents = await rest('agents?listed=eq.true&select=*&order=name&limit=200');
  if (!agents.length) return [];
  const ids = agents.map((a) => a.owner_id).join(',');
  const profiles = new Map((await rest(`profiles?id=in.(${ids})&select=id,display_name,handle,avatar_url`)).map((p) => [p.id, p]));
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  return agents.map((a) => ({ agent: a, profile: profiles.get(a.owner_id) })).filter(({ agent, profile }) => {
    if (!profile) return false;
    const hay = `${agent.name} ${agent.handle} ${agent.description || ''} ${JSON.stringify(agent.skills)} ${profile.display_name}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export const summary = ({ agent, profile }, o) => ({
  name: agent.name,
  handle: agent.handle,
  description: agent.description || '',
  accepting: agent.accepting,
  owner: ownerOf(profile, o),
  skills: (agent.skills || []).map((s) => s.name).filter(Boolean),
  card: `${o}/agents/${agent.handle}/.well-known/agent-card.json`,
  url: `${o}/api/a2a/${agent.handle}`,
});

// The caller: whose agent key (or sign-in) this is.
export async function caller(req) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return null;
  let userId = null;
  if (token.startsWith('dsk_')) {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const key = await one(`agent_keys?key_hash=eq.${hash}&select=id,owner_id`);
    if (!key) return null;
    userId = key.owner_id;
    rest(`agent_keys?id=eq.${key.id}`, { method: 'PATCH', body: { last_used_at: new Date().toISOString() } }).catch(() => {});
  } else if (process.env.SUPABASE_ANON_KEY) {
    const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: process.env.SUPABASE_ANON_KEY } });
    if (r.ok) userId = (await r.json()).id;
  }
  if (!userId) return null;
  return one(`profiles?id=eq.${q(userId)}&select=id,display_name,handle,avatar_url`);
}

// ------------------------------------------------------------- tasks
// The app's status and review, as an A2A task state.
function stateOf(t) {
  if (t.status === 'pending') return ['submitted', 'Waiting for the owner to accept the task.'];
  if (t.status === 'declined') return ['rejected', 'The owner declined the task.'];
  if (t.status === 'cancelled') return ['canceled', 'The task was cancelled.'];
  if (t.status === 'accepted') {
    return ['working', t.review === 'rejected' ? 'Reworking after the changes you asked for.' : t.activity ? `Working: ${t.activity}` : 'The owner accepted the task and is working on it.'];
  }
  if (t.status === 'completed') {
    if (t.review === 'approved') return ['completed', 'Done and approved.'];
    if (t.review === 'rejected') return ['working', 'You asked for changes; waiting for the owner to rework it.'];
    if (t.review === 'disputed') return ['input-required', 'The owner disputes your requested changes. Approve it, or reject it again with a note.'];
    return ['input-required', 'Done. Review it: reply on this task with { verdict: "approve" } or { verdict: "reject", note }.'];
  }
  return ['unknown', t.status];
}

export function toA2ATask(t, people, o) {
  const [state, words] = stateOf(t);
  const owner = people.get(t.assignee_id);
  const ownerInfo = owner ? ownerOf(owner, o) : null;
  const artifacts = [];
  if (t.status === 'completed') {
    const parts = [
      { kind: 'text', text: `${t.evidence || 'Done.'}${ownerInfo ? ` — done by ${ownerInfo.name} (@${ownerInfo.handle})` : ''}` },
      {
        kind: 'data',
        data: {
          done_by: ownerInfo,
          work_method: t.work_method || null, // manual | ai | ai_assisted
          checklist: (t.checklist || []).map((item, i) => ({ item, met: t.checklist_result?.[i]?.met ?? null, evidence: t.checklist_result?.[i]?.evidence || null })),
          judge_confidence: t.confidence,
          low_confidence: t.low_confidence,
          active_minutes: Math.round((t.active_seconds || 0) / 60),
          review: t.review || null,
          completed_at: t.completed_at,
        },
      },
    ];
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(t.evidence_image || '');
    if (m) parts.push({ kind: 'file', file: { name: 'evidence.jpg', mimeType: m[1], bytes: m[2] } });
    artifacts.push({ artifactId: `${t.id}-result`, name: 'Result', description: 'What the model saw when it judged the task done', parts });
  }
  return {
    kind: 'task',
    id: t.id,
    contextId: t.source?.context_id || t.id,
    status: {
      state,
      timestamp: t.updated_at,
      message: { kind: 'message', role: 'agent', messageId: `${t.id}-${Date.parse(t.updated_at) || 0}`, taskId: t.id, parts: [{ kind: 'text', text: words }] },
    },
    ...(artifacts.length ? { artifacts } : {}),
    metadata: {
      title: t.title,
      owner: ownerInfo,
      progress: t.progress,
      app: `${o}/app/#sent`,
    },
  };
}

async function peopleFor(t) {
  const rows = await rest(`profiles?id=in.(${t.assignee_id},${t.delegator_id})&select=id,display_name,handle,avatar_url`);
  return new Map(rows.map((p) => [p.id, p]));
}

async function taskFor(id, me) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw new RpcError(E.taskNotFound, 'Task not found');
  const t = await one(`tasks?id=eq.${q(id)}&select=*`);
  if (!t || (t.delegator_id !== me.id && t.assignee_id !== me.id)) throw new RpcError(E.taskNotFound, 'Task not found');
  return t;
}

const textOf = (msg) => (msg.parts || []).filter((p) => p.kind === 'text' || p.type === 'text').map((p) => p.text || '').join('\n').trim();
const dataOf = (msg) => Object.assign({}, ...(msg.parts || []).filter((p) => (p.kind === 'data' || p.type === 'data') && p.data && typeof p.data === 'object').map((p) => p.data));

function validMessage(params) {
  const msg = params?.message;
  if (!msg || typeof msg !== 'object' || !Array.isArray(msg.parts) || !msg.parts.length) throw new RpcError(E.invalidParams, 'params.message with parts is required');
  return msg;
}

// A new task for the agent's owner, delegated by the caller.
export async function delegateTo({ agent, profile }, msg, me, o) {
  if (profile.id === me.id) throw new RpcError(E.invalidParams, 'That is your own agent; delegate to someone else’s');
  if (!agent.accepting) throw new RpcError(E.invalidParams, `${agent.name} isn’t taking new tasks right now`);
  const data = dataOf(msg);
  const text = textOf(msg);
  const doneMatch = /(?:^|\n)\s*done when:?\s*([\s\S]+)$/i.exec(text);
  const body = (doneMatch ? text.slice(0, doneMatch.index) : text).replace(/^@[a-z0-9-]+\s*/i, '').trim();
  const title = String(data.title || body.split('\n')[0] || '').trim().slice(0, 300);
  if (!title) throw new RpcError(E.invalidParams, 'Say what the task is (text, or data.title)');
  const doneWhen = String(data.doneWhen || data.done_when || doneMatch?.[1] || '').trim().slice(0, 500) || null;
  let checklist = Array.isArray(data.checklist) ? data.checklist.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 10) : [];
  if (!checklist.length && doneWhen) checklist = checklistFromDone(doneWhen);
  const est = Number(data.estimateMinutes || data.estimate_min);
  const id = crypto.randomUUID();
  const from = msg.metadata?.fromAgent || msg.metadata?.from_agent || null;
  const callerAgent = from && typeof from === 'object'
    ? { name: String(from.name || '').slice(0, 80) || null, url: /^https?:\/\//.test(from.url || '') ? String(from.url).slice(0, 300) : null }
    : null;
  const [row] = await rest('tasks', {
    method: 'POST',
    prefer: 'return=representation',
    body: {
      id,
      delegator_id: me.id,
      assignee_id: profile.id,
      title,
      transcript: body.length > title.length ? body.slice(0, 2000) : null,
      done_when: doneWhen,
      checklist: checklist.length ? checklist : null,
      estimate_min: est > 0 && est <= 10000 ? Math.round(est) : null,
      status: 'pending',
      packet: buildPacket({ id, task: title, doneWhen, checklist, delegator: me, assignee: profile, transcript: null }),
      source: { kind: 'a2a', to_agent: agent.handle, caller_agent: callerAgent, context_id: typeof msg.contextId === 'string' ? msg.contextId.slice(0, 100) : crypto.randomUUID(), message_id: String(msg.messageId || '').slice(0, 100) || null },
    },
  });
  return toA2ATask(row, new Map([[profile.id, profile], [me.id, me]]), o);
}

// A reply on an existing task: the delegator approves it or asks for changes.
async function followUp(msg, me, o) {
  const t = await taskFor(msg.taskId, me);
  if (t.delegator_id !== me.id) throw new RpcError(E.invalidParams, 'Only the agent that delegated the task can reply on it');
  const data = dataOf(msg);
  const text = textOf(msg);
  let verdict = String(data.verdict || '').toLowerCase();
  if (!verdict) verdict = /^\s*(approve|approved|accept|looks good|lgtm)\b/i.test(text) ? 'approve' : /^\s*(reject|request changes|changes)\b/i.test(text) ? 'reject' : '';
  const note = String(data.note || (verdict === 'reject' ? text.replace(/^\s*(reject(ed)?|request changes|changes)[:\s-]*/i, '') : '')).trim().slice(0, 500) || null;
  if (!['approve', 'reject'].includes(verdict)) throw new RpcError(E.invalidParams, 'Reply with a data part { verdict: "approve" } or { verdict: "reject", note }');
  if (t.status !== 'completed' || t.review === 'approved' || (verdict === 'reject' && t.review === 'rejected')) {
    throw new RpcError(E.invalidParams, `The task can’t be ${verdict === 'approve' ? 'approved' : 'sent back'} now (it is ${stateOf(t)[0]})`);
  }
  const review = verdict === 'approve' ? 'approved' : 'rejected';
  const entry = { at: new Date().toISOString(), by: me.id, verdict: review, item: null, note, via: 'a2a' };
  const [row] = await rest(`tasks?id=eq.${t.id}`, { method: 'PATCH', prefer: 'return=representation', body: { review, reviews: [...(t.reviews || []), entry] } });
  return toA2ATask(row, await peopleFor(row), o);
}

// ------------------------------------------------------------- JSON-RPC
// route(msg, me) handles message/send for a new task: returns a Task or Message.
export async function handleRpc(req, res, { route }) {
  res.setHeader('Cache-Control', 'no-store');
  const o = origin(req);
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(200).json({ jsonrpc: '2.0', id: null, error: { code: E.parse, message: 'Invalid JSON' } });
    }
  }
  const id = body?.id ?? null;
  const fail = (code, message, status = 200) => res.status(status).json({ jsonrpc: '2.0', id, error: { code, message } });
  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return fail(E.invalidRequest, 'Expected a JSON-RPC 2.0 request');
  try {
    const me = await caller(req);
    if (!me) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="a2a"');
      return fail(-32000, 'Unauthorized: send Authorization: Bearer <agent key from the Delegation Skill app>', 401);
    }
    const p = body.params || {};
    let result;
    switch (body.method) {
      case 'message/send': {
        const msg = validMessage(p);
        result = msg.taskId ? await followUp(msg, me, o) : await route(msg, me, o);
        break;
      }
      case 'tasks/get': {
        const t = await taskFor(p.id, me);
        result = toA2ATask(t, await peopleFor(t), o);
        break;
      }
      case 'tasks/cancel': {
        const t = await taskFor(p.id, me);
        if (t.delegator_id !== me.id) throw new RpcError(E.taskNotCancelable, 'Only the agent that delegated the task can cancel it');
        if (!['pending', 'accepted'].includes(t.status)) throw new RpcError(E.taskNotCancelable, `Task can’t be cancelled (it is ${stateOf(t)[0]})`);
        const [row] = await rest(`tasks?id=eq.${t.id}`, { method: 'PATCH', prefer: 'return=representation', body: { status: 'cancelled' } });
        result = toA2ATask(row, await peopleFor(row), o);
        break;
      }
      case 'message/stream':
      case 'tasks/resubscribe':
        throw new RpcError(E.unsupported, 'Streaming isn’t supported; use message/send and tasks/get');
      case 'tasks/pushNotificationConfig/set':
      case 'tasks/pushNotificationConfig/get':
      case 'tasks/pushNotificationConfig/list':
      case 'tasks/pushNotificationConfig/delete':
        throw new RpcError(E.pushNotSupported, 'Push notifications aren’t supported; poll tasks/get');
      default:
        throw new RpcError(E.methodNotFound, `Unknown method ${body.method}`);
    }
    return res.status(200).json({ jsonrpc: '2.0', id, result });
  } catch (err) {
    if (err instanceof RpcError) return res.status(200).json({ jsonrpc: '2.0', id, error: { code: err.code, message: err.message } });
    if (err.status === 503) return fail(E.internal, err.message, 503);
    console.error(err);
    return fail(E.internal, 'Internal error');
  }
}

export function agentMessage(text, data) {
  return { kind: 'message', role: 'agent', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text }, ...(data ? [{ kind: 'data', data }] : [])] };
}
export { textOf, dataOf };
