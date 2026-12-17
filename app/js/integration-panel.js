// The assignee's side of a task done on a third-party service (see integrations.js).
//
// They sign in to the service in a popup (/api/oauth/<provider>); the app then asks the
// service's API whether the task is done (/api/integrations) right away, every minute and
// on "Check now". When the API shows it done, the task is sent for review with the API's
// answer as evidence. X "read" tasks use an in-app reader instead: posts come from X's
// search, and one counts as read once it has been on screen long enough to read.

import { PROVIDERS } from './integrations.js';

const $ = (sel, root = document) => root.querySelector(sel);
const CHECK_EVERY_MS = 60_000;
const READER_KINDS = new Set(['reader_read', 'reader_label']);

export function setupIntegrationPanel(ctx) {
  const { store, esc, toast } = ctx;
  const el = $('#int-panel');
  let current = null; // { task, st, timer, checking, connected, user, saveTimer, observer, feed }
  let providers = null;

  const providerInfo = async () => {
    providers ||= fetch('/api/integrations').then((r) => (r.ok ? r.json() : { providers: {} })).then((d) => d.providers || {}).catch(() => ({}));
    return providers;
  };

  async function api(body) {
    const token = await store.accessToken();
    const r = await fetch('/api/integrations', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { data, status: r.status });
    return data;
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || e.data?.type !== 'dc-connected' || !current) return;
    if (e.data.provider !== current.task.integration.provider) return;
    if (!e.data.ok) return status(`Sign-in failed: ${e.data.error || 'unknown error'}`);
    connected();
  });

  // ------------------------------------------------------------------ state
  function save(patch = {}, now = false) {
    if (!current) return;
    Object.assign(current.st, patch);
    clearTimeout(current.saveTimer);
    const c = current;
    const write = () => store.updateTask(c.task.id, { integration_state: c.st }).catch(() => {});
    if (now) return write();
    c.saveTimer = setTimeout(write, 3000);
  }

  const status = (text) => {
    const s = $('#int-status', el);
    if (s) s.textContent = text;
  };

  // ------------------------------------------------------------------ show
  async function show(task, { onDone, viewport }) {
    if (current?.task.id === task.id) {
      current.task = task;
      current.onDone = onDone;
      return;
    }
    hide();
    const integ = task.integration;
    const st = { since: task.accepted_at || new Date().toISOString(), baseline: null, read: [], labels: {}, result: null, ...(task.integration_state || {}) };
    current = { task, st, onDone, viewport, connected: false, user: null };
    if (!task.integration_state?.since) save({}, true);
    const prov = PROVIDERS[integ.provider]?.name || integ.provider;
    const reader = integ.provider === 'x' && READER_KINDS.has(integ.kind);
    el.hidden = false;
    el.innerHTML = `
      <h2>${esc(prov)} task</h2>
      <p class="muted small">${reader
        ? `Sign in to X, then read the posts in the X reader in the browser area. A post counts once it has been on screen long enough to read${integ.kind === 'reader_label' ? ' and you’ve labelled it' : ''}.`
        : `Do the task on ${esc(prov)} as you normally would (its site or app). After you sign in, the app checks your ${esc(prov)} account through its API every minute and sends the task for review once it’s done.`}
        Read-only access: nothing is posted or changed for you.</p>
      <div id="int-account" class="small"></div>
      <div class="row">
        <button id="int-connect" class="btn btn-primary">Sign in with ${esc(prov)}</button>
        <button id="int-check" class="btn" hidden>${reader ? 'Open reader' : 'Check now'}</button>
        <button id="int-disconnect" class="btn btn-ghost btn-sm" hidden>Disconnect</button>
      </div>
      <div id="int-status" class="small watch-status">Checking sign-in…</div>
      <div class="bar"><span id="int-bar"></span></div>
      <div id="int-result" class="small"></div>`;
    $('#int-connect', el).onclick = () => connect(integ.provider);
    $('#int-check', el).onclick = () => (reader ? openReader() : check(true));
    $('#int-disconnect', el).onclick = disconnect;
    renderResult();

    const info = (await providerInfo())[integ.provider];
    if (!current || current.task.id !== task.id) return;
    if (info && !info.configured) {
      $('#int-connect', el).disabled = true;
      return status(`${prov} sign-in isn’t set up on this server yet. Ask whoever runs this app to add the ${prov} keys (see app/README.md).`);
    }
    if (!info) status('Couldn’t reach the server’s integration service.');
    try {
      const s = await api({ provider: integ.provider, op: 'status' });
      if (s.connected) return connected(s.user);
      status(`Not signed in to ${prov} yet.`);
    } catch (e) {
      status(e.message);
    }
  }

  function hide() {
    if (!current) return;
    clearInterval(current.timer);
    clearTimeout(current.saveTimer);
    current.observer?.disconnect();
    if (current.dirty) store.updateTask(current.task.id, { integration_state: current.st }).catch(() => {});
    current = null;
    el.hidden = true;
    el.innerHTML = '';
  }

  // --------------------------------------------------------------- sign-in
  function connect(provider) {
    const w = window.open(`/api/oauth/${provider}?start=1`, 'dc-oauth', 'width=520,height=720');
    if (!w) return status('Allow pop-ups for this site to sign in.');
    status('Finish signing in in the pop-up window…');
  }

  async function connected(user) {
    const c = current;
    if (!c) return;
    const integ = c.task.integration;
    if (!user) {
      try {
        user = (await api({ provider: integ.provider, op: 'status' })).user;
      } catch (e) {
        return status(e.message);
      }
    }
    c.connected = true;
    c.user = user;
    $('#int-account', el).innerHTML = `Signed in as <strong>${esc(user?.name || 'your account')}</strong>`;
    $('#int-connect', el).hidden = true;
    $('#int-check', el).hidden = false;
    $('#int-disconnect', el).hidden = false;
    if (READER_KINDS.has(integ.kind)) {
      status('Signed in. Open the reader to start.');
      return openReader();
    }
    // Lists without dates (likes, follows, bookmarks): remember what was already there.
    if (!c.st.baseline && needsBaseline(integ)) {
      status('Noting what’s already in your account, so only new items count…');
      try {
        const b = await api({ provider: integ.provider, op: 'baseline', kind: integ.kind });
        save({ baseline: b.baseline || [] }, true);
      } catch (e) {
        return status(`Couldn’t read your account: ${e.message}`);
      }
    }
    check(false);
    clearInterval(c.timer);
    c.timer = setInterval(() => check(false), CHECK_EVERY_MS);
  }

  async function disconnect() {
    const c = current;
    if (!c) return;
    await fetch(`/api/oauth/${c.task.integration.provider}?disconnect=1`, { credentials: 'same-origin' }).catch(() => {});
    clearInterval(c.timer);
    c.connected = false;
    $('#int-account', el).textContent = '';
    $('#int-connect', el).hidden = false;
    $('#int-check', el).hidden = true;
    $('#int-disconnect', el).hidden = true;
    status('Disconnected.');
  }

  const needsBaseline = (integ) => ({ x: ['bookmarks', 'likes', 'follows'], youtube: ['liked_videos'], spotify: ['followed_artists'] }[integ.provider] || []).includes(integ.kind);

  // ----------------------------------------------------------------- check
  async function check(byUser) {
    const c = current;
    if (!c?.connected || c.checking) return;
    const integ = c.task.integration;
    c.checking = true;
    status(byUser ? 'Checking…' : 'Checking your account…');
    try {
      const r = await api({ provider: integ.provider, op: 'verify', kind: integ.kind, params: integ.params, since: c.st.since, baseline: c.st.baseline || [] });
      if (current !== c) return;
      if (!r.connected) {
        c.connected = false;
        $('#int-connect', el).hidden = false;
        $('#int-check', el).hidden = true;
        return status('The sign-in expired. Sign in again.');
      }
      await apply(r.result);
    } catch (e) {
      status(`${e.message}${e.status === 429 ? '' : ' — will try again in a minute'}`);
    } finally {
      c.checking = false;
    }
  }

  async function apply(result) {
    const c = current;
    const changed = JSON.stringify(result) !== JSON.stringify(c.st.result);
    c.st.result = { ...result, at: new Date().toISOString() };
    renderResult();
    const progress = Math.min(result.met ? 100 : 99, Math.round((result.count / Math.max(1, result.target)) * 100));
    status(result.met ? 'Done — sending for review…' : `${result.summary}. Checked ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`);
    if (result.met) return complete(result, progress);
    if (changed) {
      store.updateTask(c.task.id, {
        integration_state: c.st,
        progress,
        activity: result.summary,
        checklist_result: [{ met: false, evidence: result.summary }],
      }).catch(() => {});
    }
  }

  async function complete(result, progress) {
    const c = current;
    const integ = c.task.integration;
    const prov = PROVIDERS[integ.provider]?.name || integ.provider;
    clearInterval(c.timer);
    c.observer?.disconnect();
    try {
      await c.onDone({
        status: 'completed',
        progress,
        activity: result.summary,
        evidence: `${prov} ${READER_KINDS.has(integ.kind) ? 'reader' : 'API'}: ${result.summary}`,
        checklist_result: [{ met: true, evidence: result.summary }],
        confidence: 1,
        integration_state: c.st,
      });
      status('Done — sent for review.');
    } catch (e) {
      status(`Couldn’t save completion: ${e.message}`);
    }
  }

  function renderResult() {
    const c = current;
    const r = c?.st.result;
    const box = $('#int-result', el);
    if (!box) return;
    $('#int-bar', el).style.width = r ? `${Math.max(3, Math.min(100, (r.count / Math.max(1, r.target)) * 100))}%` : '3%';
    box.innerHTML = r ? `
      <div><strong>${r.met ? '✓' : `${r.count} / ${r.target}`}</strong> ${esc(r.summary)}</div>
      ${itemsHtml(r.items, esc)}` : `<div class="muted">Done when: ${esc(c?.task.done_when || '')}</div>`;
  }

  // ---------------------------------------------------------------- reader
  async function openReader() {
    const c = current;
    if (!c?.connected) return;
    const integ = c.task.integration;
    const vp = c.viewport();
    vp.innerHTML = '<div class="home"><p class="muted">Loading posts from X…</p></div>';
    let posts;
    try {
      posts = (await api({ provider: 'x', op: 'feed', topic: integ.params.topic })).posts || [];
    } catch (e) {
      vp.innerHTML = `<div class="home"><h2>Couldn’t load posts</h2><p class="muted">${esc(e.message)}</p>
        <p class="muted small">X’s search API needs an X developer plan with read access.</p></div>`;
      return;
    }
    if (current !== c) return;
    const labels = String(integ.params.labels || '').split(',').map((x) => x.trim()).filter(Boolean);
    const labelling = integ.kind === 'reader_label';
    const read = new Set(c.st.read);
    vp.innerHTML = `
      <div class="x-reader">
        <div class="x-reader-head"><strong>X reader</strong> <span class="muted small">Posts about ${esc(integ.params.topic)} · from X search</span></div>
        ${posts.length ? posts.map((p) => `
          <article class="x-post ${read.has(p.id) ? 'read' : ''}" data-post="${esc(p.id)}">
            <div class="small muted">${esc(p.author)} <span>@${esc(p.username)}</span> · ${esc(new Date(p.created_at).toLocaleString())}
              <a href="${esc(p.url)}" target="_blank" rel="noopener">open on X ↗</a> <span class="x-read-mark">${read.has(p.id) ? '✓ read' : ''}</span></div>
            <p>${esc(p.text)}</p>
            ${labelling ? `<div class="x-label row small">
              <select data-label="${esc(p.id)}"><option value="">Label…</option>${labels.map((l) => `<option ${c.st.labels[p.id]?.label === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
              <input data-note="${esc(p.id)}" placeholder="Note (why)" maxlength="200" value="${esc(c.st.labels[p.id]?.note || '')}" />
            </div>` : ''}
          </article>`).join('') : '<p class="muted">X returned no recent posts for this topic. Ask the delegator to broaden it.</p>'}
      </div>`;
    const byId = new Map(posts.map((p) => [p.id, p]));
    c.feed = byId;

    // A post counts as read after it has been at least half on screen for its reading time.
    const seen = new Map(); // id -> { ms, since }
    const need = (p) => Math.min(20_000, Math.max(3_000, (p.text.split(/\s+/).length / 4) * 1000));
    const tick = () => {
      const now = performance.now();
      for (const [id, s] of seen) {
        if (s.since == null || read.has(id)) continue;
        if (s.ms + (now - s.since) >= need(byId.get(id)) && document.visibilityState === 'visible') {
          read.add(id);
          const node = vp.querySelector(`[data-post="${CSS.escape(id)}"]`);
          node?.classList.add('read');
          const mark = node?.querySelector('.x-read-mark');
          if (mark) mark.textContent = '✓ read';
          readerProgress(read);
        }
      }
    };
    c.observer?.disconnect();
    c.observer = new IntersectionObserver((entries) => {
      const now = performance.now();
      for (const e of entries) {
        const id = e.target.dataset.post;
        const s = seen.get(id) || { ms: 0, since: null };
        if (e.isIntersecting && s.since == null) s.since = now;
        if (!e.isIntersecting && s.since != null) {
          s.ms += now - s.since;
          s.since = null;
        }
        seen.set(id, s);
      }
    }, { threshold: 0.5 });
    vp.querySelectorAll('[data-post]').forEach((n) => c.observer.observe(n));
    const iv = setInterval(() => (current === c && document.body.contains(vp.firstElementChild) ? tick() : clearInterval(iv)), 1000);

    vp.querySelectorAll('[data-label], [data-note]').forEach((i) => (i.onchange = i.oninput = () => {
      const id = i.dataset.label || i.dataset.note;
      const cur = c.st.labels[id] || {};
      c.st.labels[id] = { ...cur, [i.dataset.label ? 'label' : 'note']: i.value.slice(0, 200), text: byId.get(id)?.text.slice(0, 140), url: byId.get(id)?.url };
      readerProgress(read);
    }));
    readerProgress(read);
  }

  function readerProgress(read) {
    const c = current;
    if (!c) return;
    const integ = c.task.integration;
    const target = Math.max(1, +integ.params.count || 20);
    c.st.read = [...read].slice(-500);
    const done = integ.kind === 'reader_label' ? c.st.read.filter((id) => c.st.labels[id]?.label) : c.st.read;
    const items = done.map((id) => {
      const p = c.feed?.get(id);
      const l = c.st.labels[id];
      return { text: `${l?.label ? `[${l.label}${l.note ? `: ${l.note}` : ''}] ` : ''}${(p?.text || l?.text || id).slice(0, 140)}`, url: p?.url || l?.url };
    });
    const summary = integ.kind === 'reader_label' ? `${done.length} posts read and labelled` : `${done.length} posts read`;
    c.dirty = true;
    const result = { met: done.length >= target, count: done.length, target, summary, items: items.slice(-20) };
    if (result.met) return apply(result);
    c.st.result = { ...result, at: new Date().toISOString() };
    renderResult();
    status(`${summary} of ${target}.`);
    save({ result: c.st.result });
  }

  return {
    show,
    hide,
    get taskId() {
      return current?.task.id || null;
    },
  };
}

// Links from a service's API, for the panel and the delegator's evidence view.
export function itemsHtml(items, esc) {
  if (!items?.length) return '';
  return `<ul class="int-items">${items.slice(0, 20).map((x) => {
    const url = /^https:\/\//.test(x.url || '') ? x.url : null;
    return `<li>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(x.text || url)}</a>` : esc(x.text || '')}</li>`;
  }).join('')}</ul>`;
}

