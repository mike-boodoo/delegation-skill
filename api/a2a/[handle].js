// Vercel serverless function: one person's agent (A2A protocol).
//
// GET  /api/a2a/<handle> -> its agent card (also at /agents/<handle>/.well-known/agent-card.json):
//                           name, skills, endpoint, and who owns it
// POST /api/a2a/<handle> -> JSON-RPC 2.0: message/send creates a task for the owner;
//                           tasks/get follows it; tasks/cancel cancels it; replying on a done task
//                           with { verdict: "approve" | "reject", note } reviews it.
// See api/_lib/a2a.js.

import { agentCard, agentByHandle, origin, handleRpc, delegateTo, RpcError, E } from '../_lib/a2a.js';
import { hasDb } from '../_lib/db.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const handle = String(req.query?.handle || '').toLowerCase();
  const o = origin(req);
  if (req.method === 'GET') {
    if (!hasDb()) return res.status(404).json({ error: 'No agents are published on this site' });
    const found = await agentByHandle(handle).catch(() => null);
    if (!found) return res.status(404).json({ error: `No agent @${handle}` });
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.status(200).json(agentCard(found.agent, found.profile, o));
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST' });
  return handleRpc(req, res, {
    async route(msg, me) {
      const found = await agentByHandle(handle);
      if (!found) throw new RpcError(E.invalidParams, `No agent @${handle}`);
      return delegateTo(found, msg, me, o);
    },
  });
}
