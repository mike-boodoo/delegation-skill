// "Ideas" tab: recommended tasks to delegate.
//
//   For you  niche tasks from the person's imported chatbot memory, plus catalog
//            tasks that match their interests (optionally Claude-generated ones)
//   Known    classic, well-defined builds (to-do app, calculator…)
//   General  broad work across coding, data, design, writing, research…

import { specFieldsHtml, readSpecFields, checklistFromDone } from './spec.js';
import { CATEGORIES, LEVELS, TOPICS, POPULAR, CATALOG } from './catalog.js';
import { PROVIDERS, INTEGRATION_TASKS, fillTemplate, defaultParams, integrationTaskById } from './integrations.js';
import { parseMemory, buildProfile, loadProfile, saveProfile, clearProfile, recommend, normalizeProfile } from './memory.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const KIND_LABEL = { niche: 'For you', known: 'Known', general: 'General' };
const popularRank = (x) => (x.id ? POPULAR.indexOf(x.id) : -1);

const MEMORY_PROMPT = 'Tell me everything you know about me: my job, projects, skills, tools I use, hobbies and goals. Use a bulleted list.';

export function setupIdeas(ctx) {
  const { esc } = ctx;
  const ui = { kind: 'popular', cat: 'all', level: 'all', q: '', provider: 'all' };
  let profile = loadProfile(ctx.user().id); // this browser's copy, shown at once
  let aiConfigured = false;

  // Memory is kept with the account (store.getMemory), so it follows the person to other devices
  // and recorders. A copy made in this browser before there was an account is uploaded once.
  const remember = (p) => {
    saveProfile(ctx.user().id, p);
    ctx.memory?.save(p).catch((e) => ctx.toast('Couldn’t save your memory to your account', e.message));
  };
  const pull = () => ctx.memory?.get().then((remote) => {
    remote = normalizeProfile(remote);
    if (remote) {
      profile = remote;
      saveProfile(ctx.user().id, remote);
      render();
    } else if (profile) {
      ctx.memory.save(profile).catch(() => {});
    }
  }).catch(() => {});
  pull();

  fetch('/api/recommend')
    .then((r) => (r.ok ? r.json() : {}))
    .then((info) => {
      aiConfigured = Boolean(info.configured);
      renderMemory();
    })
    .catch(() => {});

  // ---------------------------------------------------------------- filters
  $('#ideas-level').innerHTML = `<option value="all">All levels</option>${Object.entries(LEVELS)
    .map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}`;
  $('#ideas-q').oninput = (e) => { ui.q = e.target.value.trim().toLowerCase(); renderGrid(); };
  $('#ideas-level').onchange = (e) => { ui.level = e.target.value; renderGrid(); };
  $$('[data-kind]').forEach((b) => (b.onclick = () => {
    ui.kind = b.dataset.kind;
    $$('[data-kind]').forEach((x) => x.classList.toggle('active', x === b));
    renderGrid();
  }));

  // ---------------------------------------------------------------- memory
  function renderMemory() {
    const el = $('#memory-card');
    if (!profile) {
      el.innerHTML = `
        <div class="memory-intro">
          <div>
            <h3>Get recommendations tailored to you</h3>
            <p class="muted small">Import what a chatbot knows about you. It’s analyzed <strong>in this browser</strong>:
              only the interests it finds (and a few conversation titles) are kept here, and the file itself isn’t stored or uploaded.</p>
          </div>
        </div>
        <div class="memory-options">
          <label class="drop">
            <input type="file" id="mem-file" accept=".json,.txt,.md" hidden />
            <strong>Upload an export</strong>
            <span class="muted small">conversations.json from ChatGPT or Claude, or a .txt/.md memory file</span>
          </label>
          <form id="mem-paste" class="stack">
            <textarea id="mem-text" rows="4" placeholder="…or paste your saved memories, or a chatbot’s answer about you"></textarea>
            <button class="btn btn-primary btn-sm" type="submit">Analyze</button>
          </form>
        </div>
        <details class="small">
          <summary>How to get your memory</summary>
          <ul>
            <li><strong>ChatGPT, saved memories:</strong> Settings → Personalization → Manage memories, copy them and paste above.</li>
            <li><strong>ChatGPT, full history:</strong> Settings → Data controls → Export data. Unzip the email download and upload <code>conversations.json</code>.</li>
            <li><strong>Claude, full history:</strong> Settings → Privacy → Export data. Unzip and upload <code>conversations.json</code>.</li>
            <li><strong>Any chatbot:</strong> ask it <em>“${esc(MEMORY_PROMPT)}”</em> <button type="button" class="btn btn-ghost btn-sm" id="mem-copy">Copy prompt</button> and paste the answer.</li>
          </ul>
        </details>
        <p id="mem-error" class="error" hidden></p>`;
      $('#mem-file').onchange = async (e) => {
        const file = e.target.files[0];
        if (file) importMemory(await file.text(), file.name);
      };
      $('#mem-paste').onsubmit = (e) => {
        e.preventDefault();
        importMemory($('#mem-text').value, '');
      };
      $('#mem-copy').onclick = () => navigator.clipboard?.writeText(MEMORY_PROMPT).then(() => ctx.toast('Copied', 'Paste it into your chatbot.'));
      return;
    }

    const sent = {
      topics: profile.topics.map(({ id, label, weight }) => ({ id, label, weight })),
      titles: profile.titles,
      summary: profile.summary,
    };
    el.innerHTML = `
      <div class="memory-intro">
        <div>
          <h3>Tailored to you</h3>
          <p class="muted small">From ${esc(profile.source)}${profile.conversations ? ` · ${profile.conversations} conversations` : ''}
            · imported ${new Date(profile.importedAt).toLocaleDateString()}</p>
        </div>
        <div class="row">
          <button class="btn btn-ghost btn-sm" id="mem-reimport">Re-import</button>
          <button class="btn btn-ghost btn-sm" id="mem-forget">Forget my memory</button>
        </div>
      </div>
      <div class="chips">
        ${profile.topics.length
          ? profile.topics.map((t) => `<span class="chip" title="Mentions: ${esc((t.matched || []).join(', '))}">${esc(t.label)}
              <button aria-label="Remove ${esc(t.label)}" data-rm="${esc(t.id)}">×</button></span>`).join('')
          : '<span class="muted small">No clear interests found. Try pasting a memory summary instead.</span>'}
      </div>
      ${aiConfigured && profile.topics.length ? `
        <div class="ai-row">
          <button class="btn btn-sm" id="mem-ai">${profile.aiTasks?.length ? 'Refresh' : 'Get more specific ideas from'} Claude</button>
          <details class="small"><summary>What gets sent</summary><pre>${esc(JSON.stringify(sent, null, 2))}</pre></details>
        </div>` : ''}
      <p id="mem-error" class="error" hidden></p>`;
    $$('[data-rm]', el).forEach((b) => (b.onclick = () => {
      profile.topics = profile.topics.filter((t) => t.id !== b.dataset.rm);
      remember(profile);
      render();
    }));
    $('#mem-reimport').onclick = () => {
      profile = null;
      renderMemory();
    };
    $('#mem-forget').onclick = () => {
      clearProfile(ctx.user().id);
      ctx.memory?.clear().catch(() => {});
      profile = null;
      render();
      ctx.toast('Memory forgotten', 'Your interests were removed from this browser.');
    };
    const ai = $('#mem-ai');
    if (ai) ai.onclick = () => personalize(ai, sent);
  }

  function importMemory(raw, filename) {
    try {
      const parsed = parseMemory(raw, filename);
      profile = buildProfile(parsed);
      remember(profile);
      ui.kind = 'niche';
      $$('[data-kind]').forEach((x) => x.classList.toggle('active', x.dataset.kind === 'niche'));
      render();
      ctx.toast('Memory imported', profile.topics.length
        ? `Found ${profile.topics.length} interests: ${profile.topics.slice(0, 3).map((t) => t.label).join(', ')}…`
        : 'No clear interests found.');
    } catch (e) {
      const err = $('#mem-error');
      err.textContent = e.message;
      err.hidden = false;
    }
  }

  async function personalize(button, sent) {
    button.disabled = true;
    button.textContent = 'Asking Claude…';
    try {
      const token = await ctx.accessToken();
      const res = await fetch('/api/recommend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(sent),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
      const topicIds = new Set(TOPICS.map((t) => t.id));
      profile.aiTasks = (body.tasks || []).map((x) => ({
        title: String(x.title || '').slice(0, 120),
        done: String(x.done || '').slice(0, 400),
        why: String(x.why || '').slice(0, 160),
        level: [1, 2, 3].includes(x.level) ? x.level : 2,
        min: Math.min(600, Math.max(10, +x.min || 60)),
        learn: (x.learn || []).slice(0, 3).map((s) => String(s).slice(0, 40)),
        tags: (x.tags || []).filter((tag) => topicIds.has(tag)),
      })).filter((x) => x.title && x.done);
      remember(profile);
      render();
      ctx.toast('New ideas', `Claude suggested ${profile.aiTasks.length} tasks for you.`);
    } catch (e) {
      const err = $('#mem-error');
      err.textContent = e.message;
      err.hidden = false;
      button.disabled = false;
      button.textContent = 'Try again';
    }
  }

  // ------------------------------------------------------------------ grid
  function renderGrid() {
    $('.cat-pick').hidden = ui.kind === 'integrations';
    if (ui.kind === 'integrations') return renderIntegrations();
    const all = recommend(profile);
    const passes = (x, ignoreCat) => {
      if (ui.kind === 'popular' && popularRank(x) < 0) return false;
      if (ui.kind === 'niche' && !(x.kind === 'niche' || x.score > 0)) return false;
      if (ui.kind === 'known' && x.kind !== 'known') return false;
      if (ui.kind === 'general' && x.kind !== 'general') return false;
      if (!ignoreCat && ui.cat !== 'all' && x.cat !== ui.cat) return false;
      if (ui.level !== 'all' && String(x.level) !== ui.level) return false;
      if (ui.q && !`${x.title} ${x.done} ${(x.learn || []).join(' ')} ${CATEGORIES[x.cat] || ''} ${x.sub || ''}`.toLowerCase().includes(ui.q)) return false;
      return true;
    };

    // Category counts (under the other filters) feed the category picker modal.
    const counts = {};
    const examples = {};
    let total = 0;
    for (const x of all) {
      if (!passes(x, true)) continue;
      counts[x.cat] = (counts[x.cat] || 0) + 1;
      (examples[x.cat] ||= []).push(x.title);
      total++;
    }
    if (ui.cat !== 'all' && !counts[ui.cat]) ui.cat = 'all';
    lastCounts = { counts, examples, total };
    renderCategoryButton();

    // Best matches first; among equals, alternate categories so no single field dominates.
    const catOrder = Object.keys(CATEGORIES);
    const seen = {};
    const list = all.filter((x) => passes(x))
      .map((x) => {
        seen[x.cat] = (seen[x.cat] || 0) + 1;
        return { x, rank: seen[x.cat] };
      })
      .sort((a, b) => (ui.kind === 'popular' ? popularRank(a.x) - popularRank(b.x) : 0) ||
        b.x.score - a.x.score || a.rank - b.rank || catOrder.indexOf(a.x.cat) - catOrder.indexOf(b.x.cat))
      .map((r) => r.x);

    $('#ideas-count').textContent = `${list.length} task${list.length === 1 ? '' : 's'}`;
    if (!list.length) {
      $('#ideas-grid').innerHTML = `<p class="muted">${ui.kind === 'niche' && !profile
        ? 'Import your chatbot memory above to see tasks tailored to you.'
        : 'No tasks match these filters.'}</p>`;
      return;
    }
    $('#ideas-grid').innerHTML = list.map((x, i) => `
      <article class="card idea kind-${x.kind}">
        <div class="idea-meta small">
          <span class="badge-kind">${x.ai ? 'For you · Claude' : popularRank(x) >= 0 ? 'Popular' : KIND_LABEL[x.kind]}</span>
          <span class="muted">${esc(CATEGORIES[x.cat] || '')}${x.sub ? ` · ${esc(x.sub)}` : ''}</span>
        </div>
        <h3>${esc(x.title)}</h3>
        ${x.why ? `<div class="why small">${esc(x.why)}</div>` : ''}
        <p class="small"><span class="muted">Done when:</span> ${esc(x.done)}</p>
        <div class="idea-foot small muted">
          <span>${LEVELS[x.level] || ''}</span><span>~${formatMinutes(x.min)}</span>
          ${(x.learn || []).length ? `<span>Practices ${esc(x.learn.join(', '))}</span>` : ''}
        </div>
        <button class="btn btn-sm btn-primary" data-idea="${i}">Delegate…</button>
      </article>`).join('');
    $$('[data-idea]').forEach((b) => (b.onclick = () => openDelegate(list[+b.dataset.idea])));
  }

  // ------------------------------------------- tasks on third-party services
  // Done in the cloud browser, where the assignee signs in to the site; the monitor reads it like any task.
  const shown = (text, t) => fillTemplate(text, {}).replace(/\{(\w+)\}/g, (_, k) =>
    `‹${(t.params.find((x) => x.key === k)?.label || k).toLowerCase()}›`);

  function renderIntegrations() {
    const list = INTEGRATION_TASKS.filter((t) =>
      (ui.provider === 'all' || t.provider === ui.provider) &&
      (ui.level === 'all' || String(t.level) === ui.level) &&
      (!ui.q || `${t.title} ${t.done} ${PROVIDERS[t.provider].name}`.toLowerCase().includes(ui.q)));
    const counts = {};
    INTEGRATION_TASKS.forEach((t) => (counts[t.provider] = (counts[t.provider] || 0) + 1));
    $('#ideas-count').textContent = `${list.length} task${list.length === 1 ? '' : 's'}`;
    $('#ideas-grid').innerHTML = `
      <div class="provider-chips">
        <button class="popular-chip ${ui.provider === 'all' ? 'active' : ''}" data-prov="all">All services <span class="muted">${INTEGRATION_TASKS.length}</span></button>
        ${Object.entries(PROVIDERS).map(([id, p]) => `<button class="popular-chip ${ui.provider === id ? 'active' : ''}" data-prov="${id}" title="${esc(p.what)}">${esc(p.name)} <span class="muted">${counts[id] || 0}</span></button>`).join('')}
      </div>
      ${list.length ? list.map((t) => `
        <article class="card idea kind-integration">
          <div class="idea-meta small">
            <span class="badge-kind provider-${t.provider}">${esc(PROVIDERS[t.provider].name)}</span>
            <span class="muted">${t.human ? 'Needs the person' : 'The AI agent can do it'}</span>
          </div>
          <h3>${esc(shown(t.title, t))}</h3>
          <p class="small"><span class="muted">Done when:</span> ${esc(shown(t.done, t))}</p>
          <div class="idea-foot small muted"><span>${LEVELS[t.level] || ''}</span><span>~${formatMinutes(t.min)}</span>
            <span>On ${esc(PROVIDERS[t.provider].name)}, in the cloud browser</span></div>
          <button class="btn btn-sm btn-primary" data-int="${esc(t.id)}">Delegate…</button>
        </article>`).join('') : '<p class="muted">No tasks match these filters.</p>'}`;
    $$('[data-prov]').forEach((b) => (b.onclick = () => { ui.provider = b.dataset.prov; renderGrid(); }));
    $$('[data-int]').forEach((b) => (b.onclick = () => openIntegrationDelegate(integrationTaskById(b.dataset.int))));
  }

  function openIntegrationDelegate(t) {
    const others = ctx.users().filter((u) => u.id !== ctx.user().id);
    const prov = PROVIDERS[t.provider].name;
    ctx.openModal(`
      <h2>Delegate a task on ${esc(prov)}</h2>
      <p class="muted small">${esc(`The assignee works in a real browser in the cloud and signs in to ${prov} there themselves.
        ${t.human ? 'This one needs them to do it in person; their AI agent can only help.' : 'They can do it themselves or let their AI agent do it.'}
        A model reads that browser and sends the task back for review when it’s done.`)}</p>
      <form id="int-form" class="stack">
        ${t.params.map((x) => `
          <label for="int-${x.key}">${esc(x.label)}</label>
          <input id="int-${x.key}" data-param="${x.key}" ${x.type === 'number' ? 'type="number" min="1" step="any"' : ''}
            value="${esc(x.default)}" placeholder="${esc(x.placeholder || '')}" maxlength="300" ${/optional/i.test(x.label) ? '' : 'required'} />`).join('')}
        <div class="card int-preview">
          <strong id="int-title"></strong>
          <p class="small"><span class="muted">Done when:</span> <span id="int-done"></span></p>
        </div>
        ${specFieldsHtml({ checklist: [], estimate_min: t.min, project: ctx.lastProject?.() }, { projects: ctx.projects?.() || [], esc })}
        <label>To</label>
        <div class="people-pick">
          ${others.length ? others.map((u, i) => `
            <label class="pick"><input type="radio" name="int-to" value="${esc(u.id)}" ${i === 0 ? 'checked' : ''} />
              ${ctx.avatar(u)} <span>${esc(u.display_name)}</span></label>`).join('')
            : '<p class="muted small">No one else has an account yet. Ask someone to sign in first.</p>'}
        </div>
        <p id="int-error" class="error" hidden></p>
        <button class="btn btn-primary" type="submit" ${others.length ? '' : 'disabled'}>Send request</button>
      </form>`);
    const form = $('#int-form');
    // The "done when" text is the checklist; calibration (faking) isn't offered for work on other people's sites.
    ['checklist', 'calibration'].forEach((n) => (form.querySelector(`[name="${n}"]`).closest('label').hidden = true));
    const read = () => {
      const params = { ...defaultParams(t) };
      $$('[data-param]', form).forEach((i) => (params[i.dataset.param] = i.value.trim()));
      return params;
    };
    const update = () => {
      const params = read();
      $('#int-title').textContent = shown(fillTemplate(t.title, params), t);
      $('#int-done').textContent = shown(fillTemplate(t.done, params), t);
    };
    form.oninput = update;
    update();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const assignee = others.find((u) => u.id === $('input[name="int-to"]:checked', form)?.value);
      if (!assignee) return;
      const params = read();
      const title = fillTemplate(t.title, params);
      const done = fillTemplate(t.done, params);
      try {
        const spec = readSpecFields(form);
        await ctx.delegate({
          assignee, title, doneWhen: done, transcript: null, ...spec,
          checklist: [done], calibration: false,
          integration: { provider: t.provider, kind: t.kind.split('.')[1], params, taskId: t.id },
        });
        ctx.closeModal();
        ctx.toast('Sent', `${assignee.display_name} will be asked to confirm, then sign in to ${prov}.`);
      } catch (err) {
        $('#int-error').textContent = err.message;
        $('#int-error').hidden = false;
      }
    };
  }

  // ------------------------------------------------------- category picker
  let lastCounts = { counts: {}, examples: {}, total: 0 };

  function renderCategoryButton() {
    const picked = ui.cat !== 'all';
    $('#ideas-cat-btn').innerHTML = picked
      ? `<span class="muted">Category:</span> ${esc(CATEGORIES[ui.cat])}`
      : `Categories <span class="muted">${Object.keys(lastCounts.counts).length}</span>`;
    $('#ideas-cat-btn').classList.toggle('picked', picked);
    $('#ideas-cat-clear').hidden = !picked;
  }

  function openCategories() {
    const { counts, examples, total } = lastCounts;
    const tiles = Object.entries(CATEGORIES).filter(([k]) => counts[k]).map(([k, v]) => `
      <button class="cat-tile ${ui.cat === k ? 'active' : ''}" data-pick="${k}">
        <span class="cat-tile-head"><strong>${esc(v)}</strong><span class="muted small">${counts[k]}</span></span>
        <span class="muted small">${esc(examples[k].slice(0, 2).join(' · '))}</span>
      </button>`).join('');
    ctx.openModal(`
      <h2>Browse by category</h2>
      <p class="muted small">Coding is one field among many. Pick one to filter the list.</p>
      <div class="cat-grid">
        <button class="cat-tile ${ui.cat === 'all' ? 'active' : ''}" data-pick="all">
          <span class="cat-tile-head"><strong>All categories</strong><span class="muted small">${total}</span></span>
          <span class="muted small">Everything, mixed across fields</span>
        </button>
        ${tiles}
      </div>`);
    $$('[data-pick]').forEach((b) => (b.onclick = () => {
      ui.cat = b.dataset.pick;
      ctx.closeModal();
      renderGrid();
    }));
  }

  $('#ideas-cat-btn').onclick = openCategories;
  $('#ideas-cat-clear').onclick = () => {
    ui.cat = 'all';
    renderGrid();
  };

  // -------------------------------------------------------------- delegate
  function openDelegate(task) {
    const others = ctx.users().filter((u) => u.id !== ctx.user().id);
    ctx.openModal(`
      <h2>Delegate a task</h2>
      <form id="idea-form" class="stack">
        <label for="idea-title">Task</label>
        <input id="idea-title" value="${esc(task.title)}" maxlength="300" required />
        <label for="idea-done">Done when (the screen-reading model checks for this)</label>
        <textarea id="idea-done" rows="3" maxlength="500">${esc(task.done)}</textarea>
        ${specFieldsHtml({ checklist: checklistFromDone(task.done), estimate_min: task.min, project: ctx.lastProject?.() }, { projects: ctx.projects?.() || [], esc })}
        <label>To</label>
        <div class="people-pick">
          ${others.length ? others.map((u, i) => `
            <label class="pick"><input type="radio" name="idea-to" value="${esc(u.id)}" ${i === 0 ? 'checked' : ''} />
              ${ctx.avatar(u)} <span>${esc(u.display_name)}</span></label>`).join('')
            : '<p class="muted small">No one else has an account yet. Ask someone to sign in first.</p>'}
        </div>
        <p id="idea-error" class="error" hidden></p>
        <button class="btn btn-primary" type="submit" ${others.length ? '' : 'disabled'}>Send request</button>
      </form>`);
    $('#idea-form').onsubmit = async (e) => {
      e.preventDefault();
      const to = $('input[name="idea-to"]:checked')?.value;
      const assignee = others.find((u) => u.id === to);
      const title = $('#idea-title').value.trim();
      if (!assignee || !title) return;
      try {
        const spec = readSpecFields($('#idea-form'));
        if (!spec.checklist.length) spec.checklist = checklistFromDone($('#idea-done').value);
        await ctx.delegate({ assignee, title, doneWhen: $('#idea-done').value.trim(), transcript: null, ...spec });
        ctx.closeModal();
        ctx.toast('Sent', `${assignee.display_name} will be asked to confirm or decline.`);
      } catch (err) {
        $('#idea-error').textContent = err.message;
        $('#idea-error').hidden = false;
      }
    };
  }

  function render() {
    renderMemory();
    renderGrid();
  }

  render();
  // Open the delegate form for a catalog task, e.g. from a link on the landing page.
  return {
    // After memory changes elsewhere (an imported bundle), show it.
    reloadMemory: () => pull(),
    delegateById(id) {
      const it = integrationTaskById(id);
      if (it) return openIntegrationDelegate(it), true;
      const task = CATALOG.find((x) => x.id === id);
      if (task) openDelegate(task);
      return Boolean(task);
    },
  };
}

function formatMinutes(min) {
  if (min < 60) return `${min} min`;
  const h = min / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}

