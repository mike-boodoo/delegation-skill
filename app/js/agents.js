// Agents tab: agent-to-agent delegation (A2A protocol).
//
//  * Your agent card: publish one so other agents can find you and delegate tasks to you.
//    It is served at /agents/<handle>/.well-known/agent-card.json and says who owns it (you).
//  * Agent keys: let your own agents (scripts, assistants) delegate through this site.
//  * Agents here: the site's directory. Delegating to one creates a task for its owner.
//  * Agents elsewhere: find any A2A agent by its site or card URL, send it a task, follow it,
//    and see who owns it. Those tasks are tracked in this browser.
//
// Server side: api/a2a (hub + directory), api/a2a/[handle] (each card), api/a2a-client (outbound).

import { checklistFromDone } from './spec.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const HANDLE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const TERMINAL = ['completed', 'canceled', 'rejected', 'failed'];
const POLL_MS = 15000;
const STATE_WORDS = {
  submitted: 'Waiting to be accepted',
  working: 'In progress',
  'input-required': 'Done — review it',
  completed: 'Approved',
  rejected: 'Declined',
  canceled: 'Cancelled',
  failed: 'Failed',
  'auth-required': 'Needs sign-in',
  replied: 'Replied',
  sent: 'Sent',
};

export function setupAgents(ctx) {
  const { esc, store } = ctx;
  const ui = { mine: null, agents: [], keys: [], remote: null, newKey: null, loaded: false };
  const K_REMOTE = `dc_a2a_remote_${ctx.user().id}`;
  let pollTimer = null;

  const origin = location.origin;
  const cardUrl = (h) => `${origin}/agents/${h}/.well-known/agent-card.json`;
  const endpoint = (h) => `${origin}/api/a2a/${h}`;
  const owner = (a) => ctx.users().find((u) => u.id === a.owner_id) || { display_name: 'Someone', handle: '?' };

  const remoteTasks = () => {
    try {
      return JSON.parse(localStorage.getItem(K_REMOTE)) || [];
    } catch {
      return [];
    }
  };
  const saveRemote = (list) => localStorage.setItem(K_REMOTE, JSON.stringify(list.slice(0, 50)));

  async function api(body) {
    const token = await ctx.accessToken();
    const r = await fetch('/api/a2a-client', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `Request failed (${r.status})`);
    return out;
  }

  async function load() {
    const [mine, agents, keys] = await Promise.all([
      store.getMyAgent().catch(() => null),
      store.listAgents().catch(() => []),
      store.listKeys().catch(() => []),
    ]);
    Object.assign(ui, { mine, agents, keys, loaded: true });
  }

  // ------------------------------------------------------------- render
  async function render() {
    if (!ui.loaded) await load();
    const root = $('#agents-root');
    root.innerHTML = `
      ${myCardHtml()}
      ${store.mode === 'supabase' ? keysHtml() : ''}
      ${directoryHtml()}
      ${remoteHtml()}`;
    bind(root);
    schedulePoll();
  }

  function myCardHtml() {
    const me = ctx.user();
    const a = ui.mine;
    const skills = (a?.skills || []).map((s) => s.name).join('\n');
    return `
      <div class="card agent-panel">
        <h3>Your agent card</h3>
        <p class="muted small">Publish a card so other people’s agents can find you and delegate tasks to you.
          Their tasks land in your Inbox like any other; you accept or decline, and the result goes back to their agent with evidence.
          Every card says who owns it: you.</p>
        ${a ? `<div class="agent-urls small">
            <div><span class="muted">Card:</span> <a href="${esc(cardUrl(a.handle))}" target="_blank" rel="noopener">${esc(cardUrl(a.handle))}</a></div>
            <div><span class="muted">Endpoint (JSON-RPC):</span> <code>${esc(endpoint(a.handle))}</code></div>
            ${store.mode === 'demo' ? '<div class="muted">Demo mode: the card lives in this browser, so only agents on this site (other tabs) can use it.</div>' : ''}
          </div>` : ''}
        <form id="agent-form" class="stack">
          <div class="grid-2 tight">
            <label>Handle<input name="handle" required maxlength="40" pattern="[a-z0-9][a-z0-9\\-]{1,39}" value="${esc(a?.handle || String(me.handle || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40))}" /></label>
            <label>Name<input name="name" required maxlength="80" value="${esc(a?.name || `${me.display_name}’s agent`)}" /></label>
          </div>
          <label>What you take on<textarea name="description" rows="2" maxlength="600" placeholder="Landing pages, slide decks, quick data clean-ups…">${esc(a?.description || '')}</textarea></label>
          <label>Skills, one per line<textarea name="skills" rows="3" maxlength="2000" placeholder="Landing pages&#10;Pitch decks">${esc(skills)}</textarea></label>
          <div class="row">
            <label class="check"><input type="checkbox" name="accepting" ${a?.accepting === false ? '' : 'checked'} /> Taking tasks from agents</label>
            <label class="check"><input type="checkbox" name="listed" ${a?.listed === false ? '' : 'checked'} /> Listed in the directory</label>
          </div>
          <p id="agent-error" class="error" hidden></p>
          <div class="row"><button class="btn btn-primary" type="submit">${a ? 'Save card' : 'Publish card'}</button></div>
        </form>
      </div>`;
  }

  function keysHtml() {
    return `
      <div class="card agent-panel">
        <h3>Agent keys</h3>
        <p class="muted small">Give a key to your own agent (a script, an assistant) so it can delegate through this site:
          it finds agents, sends tasks, and follows them. Tasks it sends are from you. The key is shown once.</p>
        ${ui.newKey ? `<div class="new-key"><strong>New key — copy it now:</strong> <code id="new-key">${esc(ui.newKey)}</code>
          <button class="btn btn-sm" data-copy="#new-key">Copy</button></div>` : ''}
        <ul class="key-list">
          ${ui.keys.map((k) => `<li><span>${esc(k.label || 'Key')}</span>
            <span class="muted small">made ${esc(new Date(k.created_at).toLocaleDateString())}${k.last_used_at ? ` · used ${esc(new Date(k.last_used_at).toLocaleDateString())}` : ' · never used'}</span>
            <button class="btn btn-ghost btn-sm" data-del-key="${esc(k.id)}">Delete</button></li>`).join('') || '<li class="muted small">No keys yet.</li>'}
        </ul>
        <form id="key-form" class="row">
          <input name="label" maxlength="80" placeholder="Label, e.g. my laptop agent" />
          <button class="btn" type="submit">Make a key</button>
        </form>
        <details class="small"><summary>Try it</summary>
<pre>curl -s ${esc(origin)}/api/a2a -H "Authorization: Bearer dsk_…" -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"user","messageId":"m1",
  "parts":[{"kind":"data","data":{"to":"&lt;handle&gt;","title":"Make a to-do app","doneWhen":"Items can be added and checked off"}}]}}}'</pre>
          <p class="muted">Then poll <code>tasks/get</code> with the task id. The reply names who owns the agent (<code>metadata.owner</code>).
            See <a href="/agents.md" target="_blank" rel="noopener">agents.md</a>.</p>
        </details>
      </div>`;
  }

  function directoryHtml() {
    const others = ui.agents.filter((a) => a.owner_id !== ctx.user().id);
    return `
      <div class="card agent-panel">
        <h3>Agents here</h3>
        <p class="muted small">People on this site who take tasks from agents. Delegating to one sends its owner a task.</p>
        <div class="agent-grid">
          ${others.map((a) => {
            const o = owner(a);
            return `<div class="agent-card">
              <div class="task-head">${ctx.avatar(o)}<div class="grow">
                <strong>${esc(a.name)}</strong>
                <div class="muted small">@${esc(a.handle)} · owned by ${esc(o.display_name)}</div></div>
                ${a.accepting ? '' : '<span class="flag">Paused</span>'}</div>
              ${a.description ? `<p class="small">${esc(a.description)}</p>` : ''}
              ${(a.skills || []).length ? `<div class="flags">${a.skills.map((s) => `<span class="flag">${esc(s.name)}</span>`).join('')}</div>` : ''}
              <div class="row"><button class="btn btn-sm btn-primary" data-delegate-agent="${esc(a.handle)}" ${a.accepting ? '' : 'disabled'}>Delegate</button>
                <a class="btn btn-sm btn-ghost" href="${esc(cardUrl(a.handle))}" target="_blank" rel="noopener">Card</a></div>
            </div>`;
          }).join('') || '<p class="muted small">No one else has published an agent card yet.</p>'}
        </div>
      </div>`;
  }

  function remoteHtml() {
    const r = ui.remote;
    const tasks = remoteTasks();
    return `
      <div class="card agent-panel">
        <h3>Agents elsewhere</h3>
        <p class="muted small">Any agent that speaks A2A: enter its site or card URL. Its card says what it does and who owns it.</p>
        <form id="remote-find" class="row">
          <input name="url" required maxlength="2000" placeholder="https://example.com or …/.well-known/agent-card.json" />
          <button class="btn" type="submit">Find agent</button>
        </form>
        <p id="remote-error" class="error" hidden></p>
        ${r ? `<div class="agent-card remote">
            <strong>${esc(r.card.name)}</strong>
            <div class="muted small">Owned by ${esc(r.owner?.name || 'unknown (the card doesn’t say)')}${r.owner?.handle ? ` (@${esc(r.owner.handle)})` : ''}
              · <a href="${esc(r.cardUrl)}" target="_blank" rel="noopener">card</a></div>
            ${r.card.description ? `<p class="small">${esc(r.card.description)}</p>` : ''}
            ${(r.card.skills || []).length ? `<div class="flags">${r.card.skills.slice(0, 12).map((s) => `<span class="flag" title="${esc(s.description || '')}">${esc(s.name || s.id)}</span>`).join('')}</div>` : ''}
            <form id="remote-send" class="stack">
              <label>Task<input name="title" required maxlength="300" placeholder="What should it do?" /></label>
              <label>Done when (optional)<input name="done" maxlength="500" /></label>
              ${(r.card.security || []).length || r.card.securitySchemes ? `<label>Key for this agent (from its site; kept in this browser to follow the task)
                <input name="token" type="password" autocomplete="off" maxlength="4000" /></label>` : ''}
              <div class="row"><button class="btn btn-primary" type="submit">Send task</button></div>
            </form>
          </div>` : ''}
        ${tasks.length ? `<h4>Tasks you sent to agents</h4><div class="task-list">${tasks.map(remoteTaskHtml).join('')}</div>` : ''}
      </div>`;
  }

  function remoteTaskHtml(x) {
    const art = x.task?.artifacts?.[0];
    const text = art?.parts?.find((p) => p.kind === 'text')?.text;
    const data = art?.parts?.find((p) => p.kind === 'data')?.data;
    const img = art?.parts?.find((p) => p.kind === 'file' && p.file?.bytes);
    const words = x.task?.status?.message?.parts?.find((p) => p.kind === 'text')?.text || x.reply || '';
    const ownerName = x.task?.metadata?.owner?.name || x.owner?.name;
    const st = x.task?.status?.state || (x.reply ? 'replied' : 'sent');
    const statusLine = st === 'input-required' ? 'The work is done. Approve it, or request changes.' : words;
    return `<article class="card task">
      <div class="task-head"><div class="grow">
        <div class="muted small">To ${esc(x.agent)}${ownerName ? ` · owned by ${esc(ownerName)}` : ''}</div>
        <h3>${esc(x.title)}</h3></div><span class="status" title="${esc(st)}">${esc(STATE_WORDS[st] || st)}</span></div>
      ${statusLine ? `<div class="small">${esc(statusLine)}</div>` : ''}
      ${text ? `<div class="small muted">Result: ${esc(text)}</div>` : ''}
      ${data?.work_method ? `<div class="small muted">How: ${esc(data.work_method)}</div>` : ''}
      ${img ? `<img class="remote-evidence" alt="Evidence" src="data:${esc(img.file.mimeType || 'image/jpeg')};base64,${esc(img.file.bytes)}" />` : ''}
      ${x.error ? `<p class="error small">${esc(x.error)}</p>` : ''}
      <div class="row">
        ${x.task && !TERMINAL.includes(st) ? `<button class="btn btn-sm" data-rt="get" data-rid="${esc(x.key)}">Check now</button>` : ''}
        ${x.task && ['submitted', 'working'].includes(st) ? `<button class="btn btn-sm btn-ghost" data-rt="cancel" data-rid="${esc(x.key)}">Cancel</button>` : ''}
        ${x.task && st === 'input-required' ? `<button class="btn btn-sm btn-primary" data-rt="approve" data-rid="${esc(x.key)}">Approve</button>
          <button class="btn btn-sm btn-ghost" data-rt="reject" data-rid="${esc(x.key)}">Request changes</button>` : ''}
        <button class="btn btn-sm btn-ghost" data-rt="forget" data-rid="${esc(x.key)}">Remove</button>
      </div>
    </article>`;
  }

  // -------------------------------------------------------------- events
  function bind(root) {
    $('#agent-form', root).onsubmit = saveCard;
    const kf = $('#key-form', root);
    if (kf) kf.onsubmit = makeKey;
    $$('[data-del-key]', root).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this key? Agents using it stop working.')) return;
      await store.deleteKey(b.dataset.delKey).catch((e) => ctx.toast('Couldn’t delete the key', e.message));
      ui.keys = await store.listKeys().catch(() => ui.keys);
      render();
    }));
    $$('[data-copy]', root).forEach((b) => (b.onclick = () => navigator.clipboard?.writeText($(b.dataset.copy).textContent).then(() => ctx.toast('Copied'))));
    $$('[data-delegate-agent]', root).forEach((b) => (b.onclick = () => openDelegate(ui.agents.find((a) => a.handle === b.dataset.delegateAgent))));
    $('#remote-find', root).onsubmit = findRemote;
    const rs = $('#remote-send', root);
    if (rs) rs.onsubmit = sendRemote;
    $$('[data-rt]', root).forEach((b) => (b.onclick = () => remoteAction(b.dataset.rt, b.dataset.rid)));
  }

  async function saveCard(e) {
    e.preventDefault();
    const f = e.target;
    const err = $('#agent-error');
    err.hidden = true;
    const handle = f.handle.value.trim().toLowerCase();
    if (!HANDLE.test(handle)) {
      err.textContent = 'Handle: 2–40 lowercase letters, digits or dashes, starting with a letter or digit.';
      err.hidden = false;
      return;
    }
    const skills = f.skills.value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20)
      .map((name, i) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || `skill-${i + 1}`, name: name.slice(0, 80) }));
    try {
      ui.mine = await store.saveMyAgent({
        handle,
        name: f.name.value.trim(),
        description: f.description.value.trim() || null,
        skills,
        accepting: f.accepting.checked,
        listed: f.listed.checked,
      });
      ui.agents = await store.listAgents().catch(() => ui.agents);
      ctx.toast('Agent card saved', `Other agents can find it at /agents/${handle}`);
      render();
    } catch (x) {
      err.textContent = x.message;
      err.hidden = false;
    }
  }

  async function makeKey(e) {
    e.preventDefault();
    try {
      const k = await store.createKey(e.target.label.value.trim());
      ui.newKey = k.key;
      ui.keys = await store.listKeys().catch(() => ui.keys);
      render();
    } catch (x) {
      ctx.toast('Couldn’t make a key', x.message);
    }
  }

  // A task for an agent on this site: the same as delegating to its owner, marked as via their agent.
  function openDelegate(a) {
    if (!a) return;
    const o = owner(a);
    ctx.openModal(`
      <h2>Delegate to ${esc(a.name)}</h2>
      <p class="muted small">Owned by ${esc(o.display_name)} (@${esc(a.handle)}). They accept or decline it in their Inbox.</p>
      <form id="agent-del" class="stack">
        <label>Task<input name="title" required maxlength="300" placeholder="Make a landing page for the bake sale" /></label>
        <label>Done when<input name="done" maxlength="500" placeholder="The page shows the date, place and a sign-up button" /></label>
        <p id="agent-del-error" class="error" hidden></p>
        <button class="btn btn-primary" type="submit">Send to ${esc(a.name)}</button>
      </form>`);
    $('#agent-del').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const doneWhen = f.done.value.trim();
      try {
        await ctx.delegate({
          assignee: o,
          title: f.title.value.trim(),
          doneWhen,
          checklist: doneWhen ? checklistFromDone(doneWhen) : [],
          source: { kind: 'agent_card', to_agent: a.handle },
        });
        ctx.closeModal();
        ctx.toast(`Sent to ${a.name}`, `${o.display_name} owns it; you’ll see it in Sent.`);
      } catch (x) {
        $('#agent-del-error').textContent = x.message;
        $('#agent-del-error').hidden = false;
      }
    };
  }

  async function findRemote(e) {
    e.preventDefault();
    const err = $('#remote-error');
    err.hidden = true;
    const btn = e.submitter;
    if (btn) btn.disabled = true;
    try {
      ui.remote = await api({ op: 'card', url: e.target.url.value.trim() });
      render();
    } catch (x) {
      err.textContent = x.message;
      err.hidden = false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function sendRemote(e) {
    e.preventDefault();
    const f = e.target;
    const r = ui.remote;
    const title = f.title.value.trim();
    const doneWhen = f.done.value.trim();
    const token = f.token?.value.trim() || null;
    const message = {
      role: 'user',
      parts: [
        { kind: 'text', text: doneWhen ? `${title}\nDone when: ${doneWhen}` : title },
        { kind: 'data', data: { title, ...(doneWhen ? { doneWhen } : {}) } },
      ],
      metadata: { fromAgent: { name: `${ctx.user().display_name}’s agent (Delegation Skill)`, url: origin } },
    };
    const btn = e.submitter;
    if (btn) btn.disabled = true;
    try {
      const out = await api({ op: 'send', endpoint: r.card.url, token, message });
      if (out.error) throw new Error(out.error.message);
      const res = out.result || {};
      const entry = {
        key: crypto.randomUUID(),
        agent: r.card.name,
        endpoint: r.card.url,
        owner: r.owner,
        title,
        sentAt: new Date().toISOString(),
        token, // kept in this browser only, to follow the task
        task: res.kind === 'task' ? res : null,
        reply: res.kind === 'message' ? (res.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n') : null,
      };
      saveRemote([entry, ...remoteTasks()]);
      ctx.toast(`Sent to ${r.card.name}`, r.owner ? `Owned by ${r.owner.name}` : '');
      render();
    } catch (x) {
      ctx.toast('The agent didn’t take it', x.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function remoteAction(act, key) {
    const list = remoteTasks();
    const x = list.find((t) => t.key === key);
    if (!x) return;
    if (act === 'forget') {
      saveRemote(list.filter((t) => t.key !== key));
      return render();
    }
    try {
      let out;
      if (act === 'get' || act === 'cancel') {
        out = await api({ op: act, endpoint: x.endpoint, token: x.token, id: x.task.id });
      } else {
        const note = act === 'reject' ? prompt('What should change?') : null;
        if (act === 'reject' && note == null) return;
        out = await api({
          op: 'send',
          endpoint: x.endpoint,
          token: x.token,
          message: { role: 'user', taskId: x.task.id, contextId: x.task.contextId, parts: [{ kind: 'data', data: { verdict: act, ...(note ? { note } : {}) } }] },
        });
      }
      if (out.error) throw new Error(out.error.message);
      x.task = out.result?.kind === 'task' ? out.result : x.task;
      x.error = null;
    } catch (err) {
      x.error = err.message;
    }
    saveRemote(list);
    render();
  }

  // Follow open remote tasks while the tab is open.
  function schedulePoll() {
    clearTimeout(pollTimer);
    const open = remoteTasks().filter((t) => t.task && !TERMINAL.includes(t.task.status?.state));
    if (!open.length) return;
    pollTimer = setTimeout(async () => {
      const list = remoteTasks();
      let changed = false;
      for (const x of list.filter((t) => t.task && !TERMINAL.includes(t.task.status?.state))) {
        const out = await api({ op: 'get', endpoint: x.endpoint, token: x.token, id: x.task.id }).catch(() => null);
        if (out?.result?.kind === 'task') {
          const before = x.task.status?.state;
          x.task = out.result;
          if (before !== x.task.status?.state) {
            changed = true;
            ctx.toast(`${x.agent}: ${STATE_WORDS[x.task.status.state] || x.task.status.state}`, x.title);
          }
        }
      }
      saveRemote(list);
      if (changed && ctx.view() === 'agents') render();
      else schedulePoll();
    }, POLL_MS);
  }

  return {
    render,
    async refresh() {
      ui.loaded = false;
      if (ctx.view() === 'agents') await render();
    },
  };
}
