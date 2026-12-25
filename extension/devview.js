// Dev mode's view: what the recorder sees, as it sees it, and afterwards which of it became tasks.
//
//   Live      the latest picture of the tab and the running transcript of actions (written down every few
//             seconds while this view is open; every 30 s otherwise)
//   Sessions  each finished session: its film strip and transcript, with the lines that made each task
//             highlighted in that task's color and number; everything else is marked as arbitrary
//
// Used by the side panel (narrow) and dev.html (wide). Everything shown here stays in this browser.

import * as dev from './lib/devstore.js';
import { CATEGORY_LABEL } from './shared/arbitrary.js';
import { downloadSkill } from './lib/skill.js';
import { figurative, liveActions } from './shared/actions.js';
import { siteStats, hostsOf } from './shared/sites.js';

const WHO = { ai: 'done by an agent', assisted: 'with an agent' };

// Validated categorical slots for a dark surface, in fixed order (task 1, 2, …). Each highlight also
// carries its task number, so color is never the only cue.
const COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const OTHER = '#71717a';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const short = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const send = (m) => chrome.runtime.sendMessage(m);
const strip = (line) => line.replace(/^\[\+\d+\]\s*/, '');

export function mountDev(root, { wide = false, onBack } = {}) {
  const ui = { status: null, sessions: [], open: null, onlyTasks: false, raw: false, bySite: true, timer: null, frames: {} };
  root.classList.add('dev', wide ? 'dev-wide' : 'dev-narrow');
  root.innerHTML = `
    <div class="dev-head">
      ${onBack ? '<button class="btn btn-sm btn-ghost" data-d="back">← Back</button>' : ''}
      <h2 class="grow">Dev mode</h2>
      ${wide ? '' : '<button class="btn btn-sm btn-ghost" data-d="full" title="Open in a tab">Full view ↗</button>'}
    </div>
    <div class="dev-controls"></div>
    <section class="dev-live"></section>
    <h3 class="dev-h">Sessions sorted into tasks</h3>
    <div class="row">
      <label class="small check"><input type="checkbox" data-d="only" /> Only what made tasks</label>
      <label class="small check" title="Each site, its visits, what it is for, and which of its tasks each action served"><input type="checkbox" data-d="site" checked /> By site</label>
      <label class="small check" title="What was literally clicked and typed, instead of what it meant"><input type="checkbox" data-d="raw" /> Raw lines</label>
      <span class="grow"></span>
      <button class="btn btn-sm btn-ghost" data-d="export" title="Download these sessions (lines and the tasks they made, no pictures) as training data for ml/derive">Export for training</button>
    </div>
    <div class="dev-sessions"></div>`;
  root.querySelector('[data-d=back]')?.addEventListener('click', () => onBack());
  root.querySelector('[data-d=full]')?.addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('dev.html') }));
  root.querySelector('[data-d=only]').onchange = (e) => {
    ui.onlyTasks = e.target.checked;
    renderSessions();
  };
  root.querySelector('[data-d=site]').onchange = (e) => {
    ui.bySite = e.target.checked;
    renderSessions();
  };
  root.querySelector('[data-d=export]').onclick = () => exportTraining();
  root.querySelector('[data-d=raw]').onchange = (e) => {
    ui.raw = e.target.checked;
    renderSessions();
    renderLive();
  };

  async function refresh() {
    ui.status = await send({ type: 'rec-get' }).catch(() => null);
    renderControls();
    await renderLive();
  }

  function renderControls() {
    const s = ui.status || {};
    const box = root.querySelector('.dev-controls');
    const on = s.on && !s.paused;
    box.innerHTML = `
      <p class="muted small">Writes down each action beside a picture of the tab while you work, then highlights the actions
        that made up tasks, so you can see what counts and what was arbitrary. Pictures and transcripts stay in this browser.</p>
      <div class="row">
        <label class="small check"><input type="checkbox" data-c="dev" ${s.dev ? 'checked' : ''} /> Dev mode</label>
        <span class="small"><span class="dot ${on ? 'on' : ''}"></span>${on ? 'Recording' : s.on ? 'Paused' : 'Recording is off'}</span>
        <span class="grow"></span>
        ${!s.on ? '<button class="btn btn-sm btn-primary" data-c="on">Turn on recording</button>' : ''}
        ${s.session ? '<button class="btn btn-sm" data-c="flush">Make tasks now</button>' : ''}
        <button class="btn btn-sm btn-ghost" data-c="clear" title="Delete dev mode’s pictures and transcripts">Clear</button>
      </div>`;
    box.querySelector('[data-c=dev]').onchange = async (e) => {
      ui.status = await send({ type: 'rec-set', dev: e.target.checked });
      refresh();
    };
    box.querySelector('[data-c=on]')?.addEventListener('click', async () => {
      if (!confirm('Record what you do in Chrome to measure your velocity?\n\nPages, clicks and typing are noted (never passwords or card numbers) with pictures of the tab. The site’s model gets the notes and a few pictures to name your tasks. In dev mode the transcript and pictures are also kept in this browser for you to review.')) return;
      ui.status = await send({ type: 'rec-set', on: true, paused: false, dev: true });
      refresh();
    });
    box.querySelector('[data-c=flush]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Sorting…';
      await send({ type: 'rec-flush' });
      await loadSessions();
      refresh();
    });
    box.querySelector('[data-c=clear]').onclick = async () => {
      if (!confirm('Delete dev mode’s pictures and transcripts? Tasks and velocity stay.')) return;
      await dev.clearAll();
      ui.frames = {};
      await loadSessions();
    };
  }

  async function renderLive() {
    const box = root.querySelector('.dev-live');
    const s = ui.status || {};
    if (!s.dev) {
      box.innerHTML = '<p class="muted small">Turn dev mode on to see the live transcript and pictures.</p>';
      return;
    }
    const { rec } = await chrome.storage.local.get('rec');
    const seg = rec?.seg;
    const frame = seg ? await dev.lastFrame(seg.id).catch(() => null) : null;
    const lines = seg?.lines || [];
    const times = seg?.times || [];
    const from = Math.max(0, lines.length - (wide ? 400 : 120));
    box.innerHTML = `
      <h3 class="dev-h">Live${seg ? ` · since ${clock.format(seg.start)}` : ''}</h3>
      <div class="dev-pair">
        <div class="dev-stage">${frame ? `<img src="${frame.data}" alt="The tab at ${esc(clock.format(frame.t))}" /><div class="stage-cap">${esc(clock.format(frame.t))}</div>` : `<div class="stage-empty">${s.on && !s.paused ? 'Waiting for activity in a tab…' : 'Not recording'}</div>`}</div>
        <div>
          <ol class="tx live">${(ui.raw
            ? lines.slice(from).map((l, i) => `<li><time>${times[from + i] ? esc(clock.format(times[from + i])) : ''}</time><span>${esc(strip(l))}</span></li>`)
            : liveActions(lines, seg?.narr).filter((a) => a.lines.at(-1) >= from).map((a) => `<li class="${a.agent ? 'agent' : ''}" title="${esc(a.lines.map((i) => strip(lines[i])).join('\n'))}"><time>${times[a.lines.at(-1)] ? esc(clock.format(times[a.lines.at(-1)])) : ''}</time><span>${esc(a.text)}</span></li>`)
          ).join('') || '<li class="muted">Nothing yet.</li>'}</ol>
          ${lines.length ? '<p class="muted small">Not sorted into tasks yet: that happens when the session ends (5 minutes away, or 30 minutes in) or you press “Make tasks now”.</p>' : ''}
        </div>
      </div>`;
    const tx = box.querySelector('.tx.live');
    tx.scrollTop = tx.scrollHeight;
  }

  async function loadSessions() {
    ui.sessions = await dev.sessions().catch(() => []);
    if (ui.open == null || !ui.sessions.some((x) => x.id === ui.open)) ui.open = ui.sessions[0]?.id || null;
    renderSessions();
  }

  // Sessions as training data for ml/derive (convert.py devmode): lines and the tasks they made, no pictures.
  // Sessions marked "These tasks are right" become gold labels; the rest are the model's answers (silver).
  async function exportTraining() {
    const all = await dev.sessions().catch(() => []);
    const rows = all.map((x) => JSON.stringify({
      id: x.id, start: x.start, last: x.last, lines: x.lines, times: x.times, derived_by: x.derived_by, corrected: Boolean(x.corrected),
      tasks: (x.tasks || []).map((t) => ({ title: t.title, kind: t.kind, completed: t.completed, category: t.category, estimate_min: t.estimate_min, method: t.method, site: t.site, site_task: t.site_task, lines: t.lines })),
    }));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([rows.join('\n') + '\n'], { type: 'application/x-ndjson' }));
    a.download = `dev-sessions-${new Date().toISOString().slice(0, 10)}.jsonl`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // line index -> task number (1-based, tasks only); browsing and unclaimed lines are arbitrary.
  function lineMap(sess) {
    const map = new Map();
    const tasks = sess.tasks.filter((t) => t.kind === 'task');
    tasks.forEach((t, n) => t.lines.forEach((i) => !map.has(i) && map.set(i, n)));
    return { map, tasks };
  }

  function renderSessions() {
    const box = root.querySelector('.dev-sessions');
    if (!ui.sessions.length) {
      box.innerHTML = '<p class="muted small">None yet. Recorded sessions show up here once they’re sorted into tasks (pictures only in dev mode).</p>';
      return;
    }
    box.innerHTML = ui.sessions.map((sess) => {
      const { map, tasks } = lineMap(sess);
      const open = sess.id === ui.open;
      const acts = sess.actions?.length ? sess.actions : figurative(sess.lines);
      const inTasks = acts.filter((a) => a.lines.some((i) => map.has(i))).length;
      const pct = acts.length ? Math.round((inTasks / acts.length) * 100) : 0;
      return `<div class="card dev-session ${open ? 'open' : ''}" data-s="${esc(sess.id)}">
        <button class="dev-sum" data-open="${esc(sess.id)}">
          <b>${esc(short.format(sess.start))}–${esc(clock.format(sess.last))}</b>
          <span class="muted small">${tasks.length} task${tasks.length === 1 ? '' : 's'} · ${inTasks} of ${acts.length} actions (${pct}%) in tasks · ${(sess.sites || []).length || siteStats({ lines: sess.lines }).length} sites, ${(sess.sites?.length ? sess.sites : siteStats({ lines: sess.lines })).reduce((n, x) => n + (x.visits || 0) + (x.agent_visits || 0), 0)} visits${sess.derived_by === 'local' ? ' · sorted without a model' : ''}</span>
        </button>
        ${open ? `<label class="small check dev-ok" title="Confirmed sessions are training labels a person checked (ml/derive)"><input type="checkbox" data-ok="${esc(sess.id)}" ${sess.corrected ? 'checked' : ''} /> These tasks are right</label>${sessionBody(sess, map, tasks)}` : ''}
      </div>`;
    }).join('');
    box.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => {
      ui.open = ui.open === b.dataset.open ? null : b.dataset.open;
      renderSessions();
    }));
    box.querySelectorAll('[data-ok]').forEach((c) => (c.onchange = async () => {
      const sess = ui.sessions.find((x) => x.id === c.dataset.ok);
      if (!sess) return;
      sess.corrected = c.checked;
      await dev.saveSession(sess).catch(() => {});
    }));
    const openEl = box.querySelector('.dev-session.open');
    if (openEl) bindSession(openEl, ui.sessions.find((x) => x.id === ui.open));
  }

  function sessionBody(sess, map, tasks) {
    const browsing = sess.tasks.filter((t) => t.kind !== 'task');
    const legend = tasks.map((t, n) => `<li class="leg" data-task="${n}"><span class="sw" style="--c:${COLORS[n % COLORS.length]}">${n + 1}</span>
        <span><b>${esc(t.title)}</b><span class="muted small"> · ${esc(CATEGORY_LABEL[t.category] || t.category)} · ${t.completed ? 'finished' : 'not finished'}${WHO[t.method] ? ` · ${WHO[t.method]}` : ''} · ${t.lines.length} action${t.lines.length === 1 ? '' : 's'}</span>
        ${t.lines.length ? `<button class="btn btn-sm btn-ghost skill-btn" data-skill="${n}" title="Download a SKILL.md that teaches Claude to do this again">Make a skill</button>` : ''}</span></li>`).join('')
      + `<li class="leg"><span class="sw arb">–</span><span class="muted small">Arbitrary: actions that weren’t part of a task${browsing.length ? ` (incl. browsing: ${esc(browsing.map((b) => b.title).join('; '))})` : ''}</span></li>`;
    if (!ui.raw && ui.bySite) return bySite(sess, map, tasks);
    // What it meant: each action takes the task most of its lines belong to.
    if (!ui.raw) {
      const acts = sess.actions?.length ? sess.actions : figurative(sess.lines);
      const items = acts.map((a) => {
        const votes = {};
        a.lines.forEach((i) => map.has(i) && (votes[map.get(i)] = (votes[map.get(i)] || 0) + 1));
        const top = Object.entries(votes).sort((x, y) => y[1] - x[1])[0];
        const n = top ? +top[0] : null;
        if (ui.onlyTasks && n == null) return '';
        const c = n == null ? OTHER : COLORS[n % COLORS.length];
        const first = a.lines[0] ?? 0;
        return `<li class="${n == null ? 'arb' : 'in-task'}${a.agent ? ' agent' : ''}" data-line="${first}" data-task="${n ?? ''}" style="--c:${c}" title="${esc(a.lines.map((i) => strip(sess.lines[i] || '')).join('\n'))}">
          <time>${sess.times[a.lines.at(-1) ?? first] ? esc(clock.format(sess.times[a.lines.at(-1) ?? first])) : ''}</time>
          <span class="tag">${n == null ? '' : n + 1}</span><span>${esc(a.text)}</span></li>`;
      }).join('');
      return pairOf(legend, items);
    }
    const lines = sess.lines.map((l, i) => {
      const n = map.get(i);
      if (ui.onlyTasks && n == null) return '';
      const c = n == null ? OTHER : COLORS[n % COLORS.length];
      return `<li class="${n == null ? 'arb' : 'in-task'}${/^\[\+\d+\] \[(Agent|AI)\]/.test(l) ? ' agent' : ''}" data-line="${i}" data-task="${n ?? ''}" style="--c:${c}">
        <time>${sess.times[i] ? esc(clock.format(sess.times[i])) : ''}</time>
        <span class="tag">${n == null ? '' : n + 1}</span><span>${esc(strip(l))}</span></li>`;
    }).join('');
    return pairOf(legend, lines);
  }

  // By site: each site with its visits and what it is for; under each of its tasks, the tasks derived from it and the
  // actions that served it.
  function bySite(sess, map, tasks) {
    const acts = sess.actions?.length ? sess.actions : figurative(sess.lines);
    const hostAt = hostsOf(sess.lines);
    const sites = sess.sites?.length ? sess.sites : siteStats({ lines: sess.lines }).map((x) => ({ ...x, profile: null }));
    const taskN = (t) => tasks.indexOf(t);
    const actItem = (a) => {
      const votes = {};
      a.lines.forEach((i) => map.has(i) && (votes[map.get(i)] = (votes[map.get(i)] || 0) + 1));
      const top = Object.entries(votes).sort((x, y) => y[1] - x[1])[0];
      const n = top ? +top[0] : null;
      const first = a.lines[0] ?? 0;
      const c = n == null ? OTHER : COLORS[n % COLORS.length];
      return `<li class="${n == null ? 'arb' : 'in-task'}${a.agent ? ' agent' : ''}" data-line="${first}" data-task="${n ?? ''}" style="--c:${c}" title="${esc(a.lines.map((i) => strip(sess.lines[i] || '')).join('\n'))}">
        <time>${sess.times[a.lines.at(-1) ?? first] ? esc(clock.format(sess.times[a.lines.at(-1) ?? first])) : ''}</time>
        <span class="tag">${n == null ? '' : n + 1}</span><span>${esc(a.text)}</span></li>`;
    };
    const siteOf = (a) => a.site || hostAt[a.lines.at(-1)] || hostAt[a.lines[0]] || '';
    const mins = (sec) => (sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`);
    const cards = sites.map((st) => {
      const p = st.profile;
      const mine = acts.filter((a) => siteOf(a) === st.host);
      const derived = sess.tasks.filter((t) => (t.site || t.sites?.[0]) === st.host);
      const ids = [...(p?.tasks || []).map((t) => t.id)];
      for (const a of mine) if (a.site_task && !ids.includes(a.site_task) && a.site_task !== 'visit') ids.push(a.site_task);
      for (const t of derived) if (t.site_task && !ids.includes(t.site_task) && t.site_task !== 'visit') ids.push(t.site_task);
      ids.push('visit');
      const rows = ids.map((id) => {
        const def = p?.tasks?.find((t) => t.id === id);
        const these = mine.filter((a) => (a.site_task || 'other') === id);
        const made = derived.filter((t) => (t.site_task || (t.kind === 'task' ? 'other' : 'visit')) === id);
        if (!these.length && !made.length) return '';
        const done = made.some((t) => t.completed);
        const name = def?.name || (id === 'visit' ? `Visiting${p?.browse ? `: ${p.browse}` : ''}` : id === 'other' ? 'Other work' : id.replace(/-/g, ' '));
        if (ui.onlyTasks && id === 'visit') return '';
        return `<li class="st ${done ? 'done' : made.some((t) => t.kind === 'task') ? 'tried' : ''}">
          <div class="st-head"><span class="mark">${done ? '✓' : made.some((t) => t.kind === 'task') ? '◐' : '·'}</span><b>${esc(name)}</b>${def?.done_when ? `<span class="muted small"> · done when ${esc(def.done_when)}</span>` : ''}</div>
          ${made.filter((t) => t.kind === 'task').map((t) => `<div class="st-task"><span class="sw" style="--c:${COLORS[taskN(t) % COLORS.length]}">${taskN(t) + 1}</span>
            <span><b>${esc(t.title)}</b><span class="muted small"> · ${t.completed ? 'fulfilled' : 'not fulfilled'}${t.fulfillment ? ` (${esc(t.fulfillment)})` : ''}${t.estimate_min ? ` · ~${t.estimate_min} min of work` : ''}${WHO[t.method] ? ` · ${WHO[t.method]}` : ''}</span>
            ${t.lines.length ? `<button class="btn btn-sm btn-ghost skill-btn" data-skill="${taskN(t)}" title="Download a SKILL.md that teaches Claude to do this again">Make a skill</button>` : ''}</span></div>`).join('')}
          ${these.length ? `<ol class="tx">${these.map(actItem).join('')}</ol>` : ''}
        </li>`;
      }).join('');
      const unused = (p?.tasks || []).filter((t) => !mine.some((a) => a.site_task === t.id) && !derived.some((d) => d.site_task === t.id));
      return `<div class="site-card">
        <div class="site-head"><b>${esc(p?.name || st.title || st.host)}</b><span class="muted small">${p?.kind ? `${esc(p.kind)} · ` : ''}${esc(st.host)}${p?.local ? ' · read without the model' : p ? '' : ' · not analyzed yet'}</span></div>
        <div class="site-stats small"><span><b>${st.visits || 0}</b> visit${st.visits === 1 ? '' : 's'}${st.agent_visits ? ` + <b>${st.agent_visits}</b> by an agent` : ''}</span>${st.pages ? `<span>${st.pages} page${st.pages === 1 ? '' : 's'}</span>` : ''}${st.seconds ? `<span>${mins(st.seconds)} you</span>` : ''}${st.agent_seconds ? `<span>${mins(st.agent_seconds)} agent</span>` : ''}<span>${derived.filter((t) => t.kind === 'task' && t.completed).length} of ${derived.filter((t) => t.kind === 'task').length} tasks fulfilled</span></div>
        ${p?.purpose ? `<p class="muted small">${esc(p.purpose)}</p>` : ''}
        <ul class="site-tasks">${rows}</ul>
        ${unused.length ? `<p class="muted small">Its other tasks: ${esc(unused.map((t) => t.name).join(', '))}</p>` : ''}
      </div>`;
    }).join('');
    return `<div class="dev-pair">
        <div>
          <div class="dev-stage" data-stage><div class="stage-empty">Loading pictures…</div></div>
          <div class="film" data-film></div>
        </div>
        <div class="sites">${cards || '<p class="muted small">No sites in this session.</p>'}</div>
      </div>`;
  }

  function pairOf(legend, lines) {
    return `<ul class="legend">${legend}</ul>
      <div class="dev-pair">
        <div>
          <div class="dev-stage" data-stage><div class="stage-empty">Loading pictures…</div></div>
          <div class="film" data-film></div>
        </div>
        <ol class="tx">${lines}</ol>
      </div>`;
  }

  async function bindSession(el, sess) {
    const { map } = lineMap(sess);
    const frames = (ui.frames[sess.id] ||= await dev.frames(sess.id).catch(() => []));
    const stage = el.querySelector('[data-stage]');
    const film = el.querySelector('[data-film]');
    // The task a moment belongs to: that of the last action written down at or before it.
    const lineAt = (t) => {
      let k = -1;
      sess.times.forEach((x, i) => x <= t && (k = i));
      return k;
    };
    // A picture's task: the one most of the actions since the previous picture belong to.
    const taskAt = (t) => {
      const i = frames.findIndex((f) => f.t === t);
      const prev = i > 0 ? frames[i - 1].t : -Infinity;
      const votes = new Map();
      let any = false;
      sess.times.forEach((x, k) => {
        if (x <= prev || x > t) return;
        any = true;
        const n = map.get(k);
        if (n != null) votes.set(n, (votes.get(n) || 0) + 1);
      });
      if (!any) return map.get(lineAt(t));
      return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
    };
    const show = (f, idx) => {
      if (!f) {
        stage.innerHTML = '<div class="stage-empty">No pictures kept for this session.</div>';
        return;
      }
      const n = taskAt(f.t);
      stage.innerHTML = `<img src="${f.data}" alt="The tab at ${esc(clock.format(f.t))}" />
        <div class="stage-cap" style="--c:${n == null ? OTHER : COLORS[n % COLORS.length]}">${esc(clock.format(f.t))} · ${n == null ? 'arbitrary' : `task ${n + 1}`}</div>`;
      film.querySelectorAll('.fr').forEach((x) => x.classList.toggle('sel', +x.dataset.f === idx));
      el.querySelectorAll('.tx li').forEach((x) => x.classList.toggle('at', +x.dataset.line === lineAt(f.t)));
    };
    film.innerHTML = frames.map((f, i) => {
      const n = taskAt(f.t);
      return `<button class="fr ${n == null ? 'arb' : ''}" data-f="${i}" style="--c:${n == null ? OTHER : COLORS[n % COLORS.length]}" title="${esc(clock.format(f.t))} · ${n == null ? 'arbitrary' : `task ${n + 1}`}"><img src="${f.data}" alt="" loading="lazy" /></button>`;
    }).join('');
    film.querySelectorAll('.fr').forEach((b) => (b.onclick = () => show(frames[+b.dataset.f], +b.dataset.f)));
    // Clicking an action shows the picture nearest to it.
    el.querySelectorAll('.tx li[data-line]').forEach((li) => (li.onclick = () => {
      const t = sess.times[+li.dataset.line];
      if (!frames.length || !t) return;
      let best = 0;
      frames.forEach((f, i) => Math.abs(f.t - t) < Math.abs(frames[best].t - t) && (best = i));
      show(frames[best], best);
    }));
    // A task's lines -> a skill Claude can use to do it again.
    const { tasks } = lineMap(sess);
    el.querySelectorAll('[data-skill]').forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      const t = tasks[+b.dataset.skill];
      b.disabled = true;
      b.textContent = 'Writing…';
      try {
        const s = await downloadSkill(t, t.lines.map((i) => sess.lines[i]));
        b.textContent = s.by === 'local' ? 'Downloaded (written here)' : 'Downloaded';
      } catch (err) {
        b.textContent = 'Try again';
        b.title = err.message;
      }
      b.disabled = false;
    }));
    // Hovering a task in the legend picks out its lines.
    el.querySelectorAll('.leg[data-task]').forEach((lg) => {
      lg.onmouseenter = () => el.querySelector('.tx')?.classList.add('focus') || el.querySelectorAll('.tx li').forEach((x) => x.classList.toggle('hi', x.dataset.task !== '' && +x.dataset.task === +lg.dataset.task));
      lg.onmouseleave = () => el.querySelector('.tx')?.classList.remove('focus');
    });
    show(frames[0], 0);
  }

  // Live: while this view is visible and dev mode is recording, write down actions every 3 seconds.
  function tickLive() {
    clearInterval(ui.timer);
    ui.timer = setInterval(async () => {
      if (document.visibilityState !== 'visible' || root.hidden || root.closest('[hidden]')) return;
      const s = ui.status;
      if (!s?.dev || !s.on || s.paused) return;
      await send({ type: 'rec-note' }).catch(() => {});
    }, 3000);
  }

  chrome.storage.onChanged.addListener((ch) => {
    if (ch.rec) refresh();
    if (ch.arbitrary) loadSessions();
  });
  refresh();
  loadSessions();
  tickLive();
  return { refresh, loadSessions };
}
