// Vercel serverless function: the site's own A2A agent (agent-to-agent protocol).
//
// GET  /api/a2a                 -> the site's agent card (also at /.well-known/agent-card.json)
// GET  /api/a2a?list=1&q=design -> { agents: [...] } the people's agents listed on this site
// POST /api/a2a                 -> JSON-RPC 2.0: message/send, tasks/get, tasks/cancel
//   message/send with data { action: "list_agents", query } -> a Message listing agents
//   message/send with data { to: "<handle>", title, doneWhen, checklist } or text "@handle …"
//                                -> a Task for that agent's owner (same as POST /api/a2a/<handle>)
// See api/_lib/a2a.js. Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.

import { hubCard, origin, handleRpc, listAgents, summary, agentByHandle, delegateTo, agentMessage, textOf, dataOf, RpcError, E } from '../_lib/a2a.js';
import { hasDb } from '../_lib/db.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const o = origin(req);
  if (req.method === 'GET') {
    if (req.query?.list) {
      if (!hasDb()) return res.status(200).json({ agents: [], note: 'This site has no database, so no agents are published here.' });
      const found = await listAgents(String(req.query.q || '').slice(0, 100));
      return res.status(200).json({ agents: found.map((a) => summary(a, o)) });
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json(hubCard(o));
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST' });

  return handleRpc(req, res, {
    async route(msg, me) {
      const data = dataOf(msg);
      const text = textOf(msg);
      const listMatch = /^\s*(?:list|find|search)\s+agents?\b\s*(.*)$/i.exec(text);
      if (data.action === 'list_agents' || listMatch) {
        const query = String(data.query ?? listMatch?.[1] ?? '').slice(0, 100);
        const agents = (await listAgents(query)).map((a) => summary(a, o));
        return agentMessage(agents.length
          ? `${agents.length} agent${agents.length === 1 ? '' : 's'}: ${agents.map((a) => `${a.name} (owned by ${a.owner.name}, @${a.handle})`).join('; ')}`
          : 'No agents match.', { agents });
      }
      const handle = String(data.to || /^\s*@([a-z0-9-]+)/i.exec(text)?.[1] || '').toLowerCase().replace(/^@/, '');
      if (!handle) {
        return agentMessage('Say who should do it: a data part { to: "<handle>", title, doneWhen } or text starting with @handle. Send "list agents" to see who is here.');
      }
      const found = await agentByHandle(handle);
      if (!found) throw new RpcError(E.invalidParams, `No agent @${handle} on this site; send "list agents"`);
      return delegateTo(found, msg, me, o);
    },
  });
}
