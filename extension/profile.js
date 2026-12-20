// The profile page: the person's own arbitrary velocity (app/js/arbitrary.js), from tasks the recorder
// derived from their work. Works without an account (tasks kept in this browser); signed in, it also shows
// tasks recorded on their other browsers, and their delegated velocity next to it.

import * as A from './lib/api.js';
import { arbitraryMetrics, creditMinutes, counts, CATEGORY_LABEL, siteSummary } from './shared/arbitrary.js';
import { computeMetrics } from './shared/metrics.js';
import * as dev from './lib/devstore.js';
import { downloadSkill } from './lib/skill.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const send = (msg) => chrome.runtime.sendMessage(msg);
const hrs = (h) => (h == null ? '—' : h < 1 && h > 0 ? `${Math.round(h * 60)} min` : `${Math.round(h * 10) / 10} h`);
const mins = (m) => (m >= 60 ? `${Math.round(m / 6) / 10} h` : `${Math.round(m)} min`);
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
const weekFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

const state = { me: null, tasks: [], delegated: null, status: null, table: false, sessions: [] };
const WHO = { ai: 'Done by an agent', assisted: 'With an agent' };
// The recorded session a task came from (its id starts with the session's), if this browser still has it.
const sessionOf = (t) => state.sessions.find((s) => t.id.startsWith(s.id + '-'));

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 3500);
}

async function load() {
  const local = (await chrome.storage.local.get('arbitrary')).arbitrary || [];
  state.status = await send({ type: 'rec-get' });
  state.me = (await A.session()) ? await A.me() : null;
  let account = [];
  if (state.me) {
    [account, state.delegated] = await Promise.all([
      A.rest('arbitrary_tasks?select=id,title,category,kind,completed,outcome,evidence,estimate_min,confidence,active_seconds,sites,started_at,ended_at,derived_by,removed&order=started_at.desc&limit=5000').catch(() => []),
      Promise.all([A.myTasks(state.me.id), A.rest('imported_tasks?select=data').catch(() => [])])
        .then(([t, imp]) => computeMetrics([...t, ...imp.map((x) => x.data)].filter((x) => x && x.assignee_id === state.me.id)))
        .catch(() => null),
    ]);
  }
  const byId = new Map(account.map((t) => [t.id, { ...t, synced: true }]));
  for (const t of local) if (!t.synced || !byId.has(t.id)) byId.set(t.id, t);
  state.tasks = [...byId.values()].sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  state.sessions = await dev.sessions().catch(() => []);
  render();
}

async function render() {
  const m = arbitraryMetrics(state.tasks);
  $('#who').textContent = state.me ? `${state.me.display_name}’s velocity` : 'Your velocity';
  $('#who-sub').textContent = state.me
    ? `Signed in${state.me.handle ? ` as @${state.me.handle}` : ''}. Tasks from all your browsers.`
    : 'This browser, not signed in. Sign in from the side panel to keep these with your account.';
  renderRec();
  $('#velocity').innerHTML = m.velocity == null ? '—' : `${m.velocity} <small>h / week</small>`;
  $('#velocity-sub').textContent = m.velocity == null
    ? (state.tasks.length ? 'Shown after your first full week of recording.' : 'Turn recording on and work as usual; your tasks show up here.')
    : `Average of your last ${m.velocityWeeks} full week${m.velocityWeeks === 1 ? '' : 's'}`;
  const tile = (v, label) => `<div class="tile"><b>${v}</b><span>${label}</span></div>`;
  $('#tiles').innerHTML = [
    tile(hrs(m.thisWeek?.hours ?? 0), 'credited this week'),
    tile(m.throughput ?? (m.thisWeek?.count || 0), m.throughput == null ? 'tasks done this week' : 'tasks done / week'),
    tile(m.activePerWeek != null ? `${m.activePerWeek} h` : hrs(m.thisWeek?.activeHours ?? 0), m.activePerWeek != null ? 'active / week' : 'active this week'),
    tile(m.output == null ? '—' : `${m.output}×`, 'credited per active hour'),
    state.delegated ? tile(state.delegated.velocity == null ? '—' : `${state.delegated.velocity} h`, 'delegated velocity / week') : '',
  ].join('');
  renderChart(m.weekly);
  renderCats(m.categories);
  await renderSites();
  renderTasks();
  renderExclude();
}

function renderRec() {
  const s = state.status || {};
  const box = $('#rec-box');
  const on = s.on && !s.paused;
  box.innerHTML = `<div><span class="rec-dot ${on ? 'on' : ''}"></span><b>${on ? 'Recording' : s.on ? 'Paused' : 'Recording is off'}</b></div>
    <div class="muted small" style="margin:4px 0 8px">${s.session ? `This session: ${s.session.activeMinutes} active min on ${esc(s.session.sites.join(', ') || '—')}` : on ? 'Waiting for activity in Chrome' : 'Turn it on to measure velocity from your own work.'}${s.pending ? ` · ${s.pending} session${s.pending === 1 ? '' : 's'} being turned into tasks` : ''}</div>
    <div class="row">${!s.on ? '<button class="btn btn-sm btn-primary" data-rec="on">Turn on</button>' : `
      <button class="btn btn-sm" data-rec="${s.paused ? 'resume' : 'pause'}">${s.paused ? 'Resume' : 'Pause'}</button>
      ${s.session ? '<button class="btn btn-sm btn-ghost" data-rec="flush">Make tasks now</button>' : ''}
      <button class="btn btn-sm btn-ghost" data-rec="off">Turn off</button>`}</div>`;
  $$('[data-rec]', box).forEach((b) => (b.onclick = () => recAction(b.dataset.rec, b)));
}

export async function recAction(act, button) {
  if (act === 'on' && !confirm('Record what you do in Chrome to measure your velocity?\n\nPages, clicks and typing are noted (never passwords or card numbers), including what an agent like Claude does for you in any tab, with an occasional picture of the tab, and sent to the site’s model to name your tasks. Pictures are dropped after that; the transcripts of your last 8 sessions stay in this browser so you can turn a task into a skill. You can pause, exclude sites or turn it off any time.')) return;
  if (button) button.disabled = true;
  try {
    if (act === 'flush') {
      state.status = await send({ type: 'rec-flush' });
      toast('Turning this session into tasks…');
    } else {
      state.status = await send({ type: 'rec-set', ...(act === 'on' ? { on: true, paused: false } : act === 'off' ? { on: false } : { paused: act === 'pause' }) });
    }
  } finally {
    renderRec();
  }
}

// One series, one hue: credited hours per week; this week (still filling up) lighter. Hover for numbers.
function renderChart(weekly) {
  const el = $('#chart');
  const W = el.clientWidth || 800;
  const H = 220;
  const pad = { l: 34, r: 6, t: 10, b: 24 };
  const max = Math.max(1, ...weekly.map((w) => w.hours));
  const nice = max <= 2 ? Math.ceil(max * 2) / 2 : max <= 10 ? Math.ceil(max) : Math.ceil(max / 5) * 5;
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const step = iw / weekly.length;
  const bw = Math.min(56, step - 2 * 2 - 10);
  const y = (v) => pad.t + ih - (v / nice) * ih;
  const ticks = [0, nice / 2, nice];
  const bars = weekly.map((w, i) => {
    const x = pad.l + i * step + (step - bw) / 2;
    const h = Math.max(w.hours > 0 ? 2 : 0, ih - (y(w.hours) - pad.t));
    const r = Math.min(4, h / 2, bw / 2);
    const top = pad.t + ih - h;
    const path = h > 0 ? `M${x},${pad.t + ih} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${pad.t + ih} Z` : '';
    const now = i === weekly.length - 1;
    return `<rect class="hit" x="${pad.l + i * step}" y="${pad.t}" width="${step}" height="${ih}" data-i="${i}"></rect>
      ${path ? `<path class="bar ${now ? 'now' : ''}" d="${path}" data-i="${i}"></path>` : ''}
      <text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${now ? 'This week' : weekFmt.format(w.start)}</text>`;
  }).join('');
  el.setAttribute('aria-label', `Credited hours per week, last ${weekly.length} weeks: ${weekly.map((w) => `${weekFmt.format(w.start)} ${w.hours} h`).join(', ')}`);
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    ${ticks.map((t) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}"></line><text x="${pad.l - 6}" y="${y(t) + 4}" text-anchor="end">${t}h</text>`).join('')}
    ${bars}</svg>`;
  const tip = $('#tip');
  $$('.hit', el).forEach((r) => {
    const w = weekly[+r.dataset.i];
    r.onmousemove = (e) => {
      tip.hidden = false;
      tip.innerHTML = `<b>Week of ${weekFmt.format(w.start)}${+r.dataset.i === weekly.length - 1 ? ' (so far)' : ''}</b><br>${hrs(w.hours)} credited · ${w.count} task${w.count === 1 ? '' : 's'}<br>${hrs(w.activeHours)} active`;
      tip.style.left = `${Math.min(innerWidth - 200, e.clientX + 12)}px`;
      tip.style.top = `${e.clientY + 12}px`;
      $(`.bar[data-i="${r.dataset.i}"]`, el)?.classList.add('hover');
    };
    r.onmouseleave = () => {
      tip.hidden = true;
      $(`.bar[data-i="${r.dataset.i}"]`, el)?.classList.remove('hover');
    };
  });
  $('#chart-table').innerHTML = `<table class="data"><thead><tr><th>Week of</th><th class="n">Credited</th><th class="n">Tasks</th><th class="n">Active</th></tr></thead><tbody>
    ${weekly.map((w) => `<tr><td>${weekFmt.format(w.start)}</td><td class="n">${w.hours} h</td><td class="n">${w.count}</td><td class="n">${w.activeHours} h</td></tr>`).join('')}</tbody></table>`;
  el.hidden = state.table;
  $('#chart-table').hidden = !state.table;
}

$('#table-toggle').onclick = (e) => {
  state.table = !state.table;
  e.target.textContent = state.table ? 'Show as chart' : 'Show as table';
  e.target.setAttribute('aria-pressed', String(state.table));
  render();
};

// Each site: visits, the tasks fulfilled there out of those attempted, credited time, and which of the site's own tasks
// they were (from its analysis, kept in this browser).
async function renderSites() {
  const rows = siteSummary(state.tasks).slice(0, 15);
  const { siteProfiles = {} } = await chrome.storage.local.get('siteProfiles');
  $('#sites').innerHTML = rows.length
    ? `<table class="data"><thead><tr><th>Site</th><th>Visits</th><th>Tasks fulfilled</th><th>Credited</th><th>Its tasks done</th></tr></thead><tbody>${rows.map((r) => {
      const p = siteProfiles[r.site]?.profile;
      const name = (id) => p?.tasks?.find((t) => t.id === id)?.name || id.replace(/-/g, ' ');
      return `<tr><td><b>${esc(p?.name || r.site)}</b><div class="muted small">${esc(p?.kind || r.site)}</div></td><td>${r.visits}</td><td>${r.fulfilled} of ${r.tasks}</td><td>${hrs(r.minutes / 60)}</td>
        <td class="small">${Object.entries(r.byTask).map(([id, n]) => `${esc(name(id))} ${n.fulfilled}/${n.attempted}`).join(' · ') || '<span class="muted">only visits</span>'}</td></tr>`;
    }).join('')}</tbody></table>`
    : '<p class="muted small">No sites yet.</p>';
}

function renderCats(cats) {
  const shown = cats.filter((c) => c.hours > 0 || c.activeHours > 0).slice(0, 8);
  const max = Math.max(0.01, ...shown.map((c) => c.hours));
  $('#cats').innerHTML = shown.length
    ? shown.map((c) => `<div class="cat"><span>${esc(CATEGORY_LABEL[c.category] || c.category)}</span>
        <div class="track"><div class="fill" style="width:${(c.hours / max) * 100}%"></div></div>
        <span class="n">${hrs(c.hours)} · ${c.count}</span></div>`).join('') + '<p class="muted small">Credited hours · finished tasks</p>'
    : '<p class="muted small">Nothing yet.</p>';
}

function renderTasks() {
  const showBrowsing = $('#show-browsing').checked;
  const showRemoved = $('#show-removed').checked;
  const list = state.tasks.filter((t) => (showBrowsing || t.kind === 'task') && (showRemoved || !t.removed)).slice(0, 300);
  if (!list.length) {
    $('#tasks').innerHTML = `<p class="muted small">${state.tasks.length ? 'Nothing to show with these filters.' : 'No tasks yet. With recording on, each stretch of work becomes tasks within a few minutes of a pause (or press “Make tasks now”).'}</p>`;
    return;
  }
  let lastDay = '';
  $('#tasks').innerHTML = list.map((t) => {
    const d = dayFmt.format(new Date(t.started_at));
    const head = d !== lastDay ? `<div class="day">${esc(d)}</div>` : '';
    lastDay = d;
    const credit = creditMinutes(t);
    const status = t.kind === 'browsing' ? 'Browsing' : t.completed ? (counts(t) ? 'Done' : 'Done, low confidence') : 'Not finished';
    return `${head}<div class="atask ${t.removed ? 'removed' : ''}">
      <div><div class="t">${esc(t.title)}</div>
        <div class="meta">${timeFmt.format(new Date(t.started_at))} · ${esc(CATEGORY_LABEL[t.category] || t.category)} · ${status}${t.sites?.length ? ` · ${esc(t.sites.join(', '))}` : ''}${WHO[t.method] ? ` · ${WHO[t.method]}` : ''}${t.derived_by === 'local' ? ' · named without a model' : ''}</div>
        ${t.outcome ? `<div class="meta">${esc(t.outcome)}</div>` : ''}</div>
      <div class="credit">${credit ? `<b>${mins(credit)}</b>` : '<span class="muted">—</span>'}<div class="meta">${mins((t.active_seconds || 0) / 60)} active${t.estimate_min ? ` · est. ${mins(t.estimate_min)}` : ''}</div>
        ${t.kind === 'task' && sessionOf(t) ? `<button class="btn btn-sm btn-ghost" data-skill="${esc(t.id)}" title="Download a SKILL.md that teaches Claude to do this again">Make a skill</button>` : ''}
        <button class="btn btn-sm btn-ghost" data-remove="${esc(t.id)}" data-removed="${t.removed ? '1' : ''}">${t.removed ? 'Put back' : 'Remove'}</button></div>
    </div>`;
  }).join('');
  $$('[data-skill]').forEach((b) => (b.onclick = async () => {
    const t = state.tasks.find((x) => x.id === b.dataset.skill);
    const sess = t && sessionOf(t);
    const st = sess?.tasks.find((x) => x.id === t.id);
    if (!st) return;
    b.disabled = true;
    b.textContent = 'Writing…';
    try {
      const s = await downloadSkill({ ...t, ...st }, st.lines.map((i) => sess.lines[i]));
      b.textContent = s.by === 'local' ? 'Downloaded (written here)' : 'Downloaded';
    } catch (err) {
      b.textContent = 'Try again';
      b.title = err.message;
    }
    b.disabled = false;
  }));
  $$('[data-remove]').forEach((b) => (b.onclick = async () => {
    const removed = !b.dataset.removed;
    const t = state.tasks.find((x) => x.id === b.dataset.remove);
    // A task that only the account has (from another browser) is brought into this one to change it.
    const local = (await chrome.storage.local.get('arbitrary')).arbitrary || [];
    if (t && !local.some((x) => x.id === t.id)) await chrome.storage.local.set({ arbitrary: [{ ...t, synced: false }, ...local] });
    await send({ type: 'arb-remove', id: b.dataset.remove, removed });
    if (t) t.removed = removed;
    render();
  }));
}

$('#show-browsing').onchange = renderTasks;
$('#show-removed').onchange = renderTasks;

function renderExclude() {
  const list = state.status?.exclude || [];
  $('#exclude').innerHTML = list.length
    ? list.map((h) => `<button class="chip" data-host="${esc(h)}" title="Record this site again">${esc(h)} ✕</button>`).join('')
    : '<span class="muted">None. Chrome’s own pages and this extension are never recorded.</span>';
  $$('[data-host]').forEach((b) => (b.onclick = async () => {
    state.status = await send({ type: 'rec-set', exclude: list.filter((h) => h !== b.dataset.host) });
    renderExclude();
  }));
}

$('#exclude-form').onsubmit = async (e) => {
  e.preventDefault();
  const host = e.target.host.value.trim();
  if (!host) return;
  state.status = await send({ type: 'rec-set', exclude: [...(state.status?.exclude || []), host] });
  e.target.reset();
  renderExclude();
};

$('#export').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ format: 'arbitrary-tasks', version: 1, exported_at: new Date().toISOString(), tasks: state.tasks }, null, 2)], { type: 'application/json' }));
  a.download = 'arbitrary-tasks.json';
  a.click();
};

$('#clear').onclick = async () => {
  if (!confirm(`Delete all ${state.tasks.length} recorded tasks in this browser?${state.me ? ' Tasks already with your account stay there.' : ''}`)) return;
  await send({ type: 'arb-clear' });
  load();
};

chrome.storage.onChanged.addListener((ch) => {
  if (ch.arbitrary) load();
  else if (ch.rec) send({ type: 'rec-get' }).then((s) => ((state.status = s), renderRec()));
});
addEventListener('resize', () => renderChart(arbitraryMetrics(state.tasks).weekly));

load();
