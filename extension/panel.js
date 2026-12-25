// The side panel: everything the app does, for people who work in their own Chrome tabs.
//
//   Tasks     what was delegated to you and by you: accept, decline, review, rework, dispute
//   Delegate  type or say who should do what; to a person, an agent here, or an agent elsewhere
//   Work      watch the tab you work in until the model sees the task done; or let the AI agent do it
//   You       velocity, memory, your data
//
// The background worker (background.js) does the watching and the notifications, so they go
// on with the panel closed. This file talks to it with chrome.runtime messages.

import * as A from './lib/api.js';
import * as T from './lib/tab.js';
import { BrowserAgent } from './shared/agent.js';
import { parseDelegation, buildPacket } from './shared/intent.js';
import { localSpec, cleanChecklist, checklistFromDone, clampMin } from './shared/spec.js';
import { popularTasks } from './shared/catalog.js';
import { computeMetrics, column } from './shared/metrics.js';
import { mountDev } from './devview.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const first = (u) => String(u?.display_name || 'Someone').split(' ')[0];
const REMOTE_TERMINAL = ['completed', 'canceled', 'rejected', 'failed'];

const state = { me: null, site: '', users: [], tasks: [], agents: [], watch: null, remote: null, agent: null };

const STATUS = { requested: 'New', progress: 'In progress', rework: 'Changes requested', review: 'Waiting for review', done: 'Done', closed: 'Closed' };
function statusLabel(t) {
  if (t.status === 'completed' && t.review === 'disputed') return 'Disputed';
  if (t.status === 'declined') return 'Declined';
  if (t.status === 'cancelled') return 'Cancelled';
  return STATUS[column(t)] || t.status;
}
const METHOD = { ai: 'Done by AI', ai_assisted: 'AI-assisted', manual: 'Done by hand' };

function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), ms);
}

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

const userById = (id) => state.users.find((u) => u.id === id) || { id, display_name: 'Someone' };

// ------------------------------------------------------------------ recording (arbitrary velocity)
// Works signed in or not: the tasks stay in this browser until there's an account to keep them with.
async function renderRecCards() {
  const s = await chrome.runtime.sendMessage({ type: 'rec-get' }).catch(() => null);
  if (!s) return;
  const on = s.on && !s.paused;
  for (const card of $$('[data-rec-card]')) {
    let box = $('.rec-body', card);
    if (!box) card.append((box = Object.assign(document.createElement('div'), { className: 'rec-body' })));
    box.innerHTML = `<div class="small" style="margin:6px 0"><span class="dot ${on ? 'on' : ''}"></span>${on ? 'Recording' : s.on ? 'Paused' : 'Off'}${s.session ? ` · ${s.session.activeMinutes} active min${s.session.agentMinutes ? `, ${s.session.agentMinutes} by an agent` : ''} this session` : ''} · ${s.tasks} task${s.tasks === 1 ? '' : 's'} so far</div>
      <div class="row">${s.on
        ? `<button class="btn btn-sm" data-r="${s.paused ? 'resume' : 'pause'}">${s.paused ? 'Resume' : 'Pause'}</button><button class="btn btn-sm btn-ghost" data-r="off">Turn off</button>`
        : '<button class="btn btn-sm btn-primary" data-r="on">Turn on recording</button>'}
        <button class="btn btn-sm btn-ghost" data-r="profile">My velocity ↗</button>
        <button class="btn btn-sm btn-ghost" data-r="dev" title="See each action and which ones made tasks">Dev view${s.dev ? ' ●' : ''}</button></div>
      ${s.on ? `<div class="row" style="margin-top:6px">
        <button class="btn btn-sm btn-ghost" data-r="refresh" title="Put the recorder in every open tab and look again">Refresh recorder</button>
        ${s.agents ? '<span class="muted small">Sees Claude working in any tab ✓</span>' : '<button class="btn btn-sm btn-ghost" data-r="agents" title="Lets the recorder see which tabs Claude in Chrome (or another agent) is driving, even in the background">Record Claude in the background</button>'}
      </div>` : ''}<p class="muted small rec-note" hidden></p>`;
    $$('[data-r]', box).forEach((b) => (b.onclick = () => recAction(b.dataset.r)));
  }
}

async function recAction(act) {
  if (act === 'profile') return chrome.tabs.create({ url: chrome.runtime.getURL('profile.html') });
  if (act === 'dev') return showDev();
  if (act === 'refresh' || act === 'agents') {
    // Asking for the permission has to happen right on the click.
    if (act === 'agents' && !(await chrome.permissions.request({ permissions: ['debugger'] }).catch(() => false))) return;
    const r = await chrome.runtime.sendMessage({ type: 'rec-refresh' }).catch(() => null);
    await renderRecCards();
    for (const n of $$('.rec-note')) {
      n.hidden = !r;
      n.textContent = r ? `Recorder refreshed in ${r.pages} open tab${r.pages === 1 ? '' : 's'}.${r.agents ? ' Agents working in any tab, even in the background or while you’re away, are recorded and marked as theirs.' : ''}` : '';
    }
    return;
  }
  if (act === 'on' && !confirm('Record what you do in Chrome to measure your velocity?\n\nPages, clicks and typing are noted (never passwords or card numbers), including what an agent like Claude does for you in any tab, with an occasional picture of the tab, and sent to the site’s model to name your tasks. Pictures are dropped after that; the transcripts of your last 8 sessions stay in this browser so you can turn a task into a skill. You can pause, exclude sites or turn it off any time on the velocity page.')) return;
  await chrome.runtime.sendMessage({ type: 'rec-set', ...(act === 'on' ? { on: true, paused: false } : act === 'off' ? { on: false } : { paused: act === 'pause' }) });
  renderRecCards();
}
chrome.storage.onChanged.addListener((ch) => (ch.rec || ch.arbitrary) && renderRecCards());

// Dev mode opens over whichever screen is showing (signed in or not) and goes back to it.
let devView = null;
function showDev() {
  const back = ['#signin', '#main'].find((id) => !$(id).hidden);
  $(back).hidden = true;
  $('#dev').hidden = false;
  if (!devView) {
    devView = mountDev($('#dev'), {
      onBack: () => {
        $('#dev').hidden = true;
        $(devView.back).hidden = false;
        renderRecCards();
      },
    });
  } else devView.refresh();
  devView.back = back;
}

// ------------------------------------------------------------------ start
async function start() {
  renderRecCards();
  state.site = await A.site();
  state.me = await A.me();
  if (!state.me || !(await A.session())) return showSignIn();
  try {
    await A.token(); // refreshes, or signs out if the session ended
  } catch (e) {
    return showSignIn(e.message);
  }
  showMain();
}

// ------------------------------------------------------------------ sign-in
async function showSignIn(error) {
  $('#main').hidden = true;
  $('#signin').hidden = false;
  $('#site-form').site.value = state.site;
  const body = $('#signin-body');
  const err = (m) => {
    $('#signin-error').textContent = m || '';
    $('#signin-error').hidden = !m;
  };
  err(error);
  body.innerHTML = '<p class="muted small">Checking the site…</p>';
  let c;
  try {
    c = await A.config({ fresh: true });
  } catch (e) {
    body.innerHTML = '';
    return err(`${e.message}. Check the site address below.`);
  }
  if (!c.supabaseUrl) {
    body.innerHTML = `<p class="small">Sign-in isn’t set up on this site yet, so there’s no account to sign in to.
      Arbitrary velocity below still works on this computer without one.</p>`;
    return;
  }
  const NAMES = { google: 'Google', github: 'GitHub' };
  body.innerHTML = `
    ${(c.providers || []).map((p) => `<button class="btn btn-provider" data-provider="${esc(p)}">Continue with ${esc(NAMES[p] || p)}</button>`).join('')}
    <button id="code-signin" class="btn">Continue with email</button>
    <p class="muted small">Email opens the app, where you sign in with a link sent to your inbox (or are already signed in), then approve this extension with a code.</p>
    <div id="code-box" hidden></div>`;
  $$('[data-provider]', body).forEach((b) => {
    b.onclick = async () => {
      err();
      try {
        state.me = await A.oauth(b.dataset.provider);
        showMain();
      } catch (e) {
        err(e.message);
      }
    };
  });
  $('#code-signin').onclick = async () => {
    err();
    try {
      const d = await A.deviceStart();
      const box = $('#code-box');
      box.hidden = false;
      box.innerHTML = `<p class="small">Approve this code in the app:</p><div class="code">${esc(d.user_code)}</div>
        <p class="muted small">Waiting for approval… <a href="${esc(d.verification_uri_complete)}" target="_blank" rel="noopener">Open the app again</a></p>`;
      chrome.tabs.create({ url: d.verification_uri_complete });
      const until = Date.now() + (d.expires_in || 600) * 1000;
      const poll = async () => {
        if (Date.now() > until) return err('The code expired. Start again.');
        try {
          const r = await A.devicePoll(d.device_code);
          if (r.status === 'approved') {
            state.me = r.me;
            return showMain();
          }
          if (r.status === 'denied') return err('The sign-in was turned down in the app.');
        } catch (e) {
          return err(e.message);
        }
        setTimeout(poll, (d.interval || 5) * 1000);
      };
      setTimeout(poll, (d.interval || 5) * 1000);
    } catch (e) {
      err(e.message);
    }
  };
}

$('#site-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await A.setSite(e.target.site.value.trim());
    state.site = await A.site();
    showSignIn();
  } catch (x) {
    toast(x.message);
  }
};

// ------------------------------------------------------------------ main
async function showMain() {
  chrome.runtime.sendMessage({ type: 'arb-sync' }).catch(() => {});
  $('#signin').hidden = true;
  $('#main').hidden = false;
  $('#me').textContent = state.me.display_name;
  $('#open-app').href = `${state.site}/app/`;
  $('#site-now').textContent = state.site;
  $('#redirect').textContent = chrome.identity.getRedirectURL();
  renderPopular();
  await refresh();
  state.watch = (await chrome.runtime.sendMessage({ type: 'watch-get' }).catch(() => null)) || null;
  renderWork();
  setInterval(refresh, 15000);
}

async function refresh() {
  if (state.signingOut) return;
  try {
    const [users, tasks, agents] = await Promise.all([
      A.rest('profiles?select=id,display_name,handle,avatar_url&order=display_name'),
      A.myTasks(state.me.id),
      A.rest('agents?listed=eq.true&select=owner_id,handle,name,description,accepting&order=name').catch(() => []),
    ]);
    Object.assign(state, { users, tasks, agents });
    renderTasks();
    renderPeoplePicker();
    renderWorkList();
    renderRemote();
    if (!$('[data-pane=you]').hidden) renderYou();
  } catch (e) {
    if (/sign in/i.test(e.message)) return showSignIn(e.message);
    toast(e.message);
  }
}

$$('.tabs button').forEach((b) => {
  b.onclick = () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
    if (b.dataset.tab === 'you') renderYou();
  };
});
const showTab = (name) => $(`.tabs button[data-tab=${name}]`).click();

$('#sign-out').onclick = async () => {
  state.signingOut = true;
  await chrome.runtime.sendMessage({ type: 'watch-stop' }).catch(() => {});
  await A.signOut();
  location.reload();
};

// ------------------------------------------------------------------ tasks
function taskCard(t, side) {
  const other = userById(side === 'inbox' ? t.delegator_id : t.assignee_id);
  const col = column(t);
  const btn = (act, label, primary) => `<button class="btn btn-sm ${primary ? 'btn-primary' : 'btn-ghost'}" data-act="${act}" data-id="${t.id}">${label}</button>`;
  const acts = [];
  if (side === 'inbox') {
    if (t.status === 'pending') acts.push(btn('accept', 'Accept', true), btn('decline', 'Decline'));
    if (t.status === 'accepted') acts.push(btn('work', state.watch?.taskId === t.id ? 'Working…' : 'Work on it', true));
    if (t.status === 'completed' && t.review === 'rejected' && !t.calibration) acts.push(btn('rework', 'Rework', true), btn('dispute', 'Dispute…'));
  } else {
    if (t.status === 'completed' && t.review !== 'approved' && t.review !== 'rejected' && !(t.calibration && t.review)) {
      if (!t.calibration) acts.push(btn('approve', 'Approve', true));
      acts.push(btn('reject', t.calibration ? 'Record as fake' : 'Request changes…'));
    }
    if (['pending', 'accepted'].includes(t.status)) acts.push(btn('cancel', 'Cancel'));
  }
  if (t.status === 'completed') acts.push(btn('evidence', 'Evidence'));
  const flags = [
    t.source?.kind === 'agent_card' ? `<span class="flag flag-agent">via @${esc(t.source.to_agent || 'agent')}</span>` : '',
    t.source?.kind === 'a2a' ? `<span class="flag flag-agent">from an agent</span>` : '',
    t.work_method ? `<span class="flag flag-ai">${esc(METHOD[t.work_method] || t.work_method)}</span>` : '',
    t.low_confidence ? '<span class="flag flag-low">Low confidence</span>' : '',
  ].join('');
  const items = t.checklist || [];
  const met = t.checklist_result || [];
  const lastReview = (t.reviews || []).at(-1);
  return `<div class="card task" data-task="${t.id}">
    <span class="status">${esc(statusLabel(t))}</span>
    <div class="meta">${side === 'inbox' ? 'From' : 'To'} ${esc(other.display_name)} · ${ago(t.created_at)}${t.project ? ` · ${esc(t.project)}` : ''}${t.estimate_min ? ` · ~${t.estimate_min} min` : ''}</div>
    <h4>${esc(t.title)}</h4>
    ${t.done_when ? `<div class="meta">Done when: ${esc(t.done_when)}</div>` : ''}
    ${items.length ? `<ul class="checklist">${items.map((x, i) => `<li class="${met[i]?.met ? 'met' : ''}">${met[i]?.met ? '✓ ' : ''}${esc(x)}</li>`).join('')}</ul>` : ''}
    ${col === 'progress' && t.progress != null ? `<div class="bar"><span style="width:${Math.max(3, t.progress)}%"></span></div>` : ''}
    ${col === 'progress' && t.activity ? `<div class="meta">${esc(t.activity)}</div>` : ''}
    ${lastReview?.note && ['rework', 'review'].includes(col) ? `<div class="meta">${esc(lastReview.verdict)}: “${esc(lastReview.note)}”</div>` : ''}
    <div>${flags}</div>
    ${acts.length ? `<div class="row" style="margin-top:6px">${acts.join('')}</div>` : ''}
    <div class="extra"></div>
  </div>`;
}

function renderTasks() {
  const inbox = state.tasks.filter((t) => t.assignee_id === state.me.id);
  const sent = state.tasks.filter((t) => t.delegator_id === state.me.id);
  const open = (t) => column(t) !== 'closed' && column(t) !== 'done';
  const order = (list) => [...list.filter(open), ...list.filter((t) => !open(t)).slice(0, 10)];
  $('#inbox').innerHTML = inbox.length ? order(inbox).map((t) => taskCard(t, 'inbox')).join('') : '<p class="muted small">Nothing yet. Tasks delegated to you show up here.</p>';
  $('#sent').innerHTML = sent.length ? order(sent).map((t) => taskCard(t, 'sent')).join('') : '<p class="muted small">You haven’t delegated anything yet. Use Delegate.</p>';
  const pending = inbox.filter((t) => t.status === 'pending').length + sent.filter((t) => column(t) === 'review').length;
  $('#badge').hidden = !pending;
  $('#badge').textContent = pending;
  $$('[data-act]', $('[data-pane=tasks]')).forEach((b) => (b.onclick = () => taskAction(b.dataset.act, b.dataset.id, b)));
}

const updateTask = (id, patch) => A.rest(`tasks?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: patch, prefer: 'return=representation' });

async function addReview(t, { verdict, item = null, note = null }) {
  const entry = { at: new Date().toISOString(), by: state.me.id, verdict, item, note: note ? String(note).slice(0, 500) : null };
  await updateTask(t.id, { review: verdict, reviews: [...(t.reviews || []), entry] });
}

async function taskAction(act, id, button) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  const extra = $(`[data-task="${id}"] .extra`);
  try {
    if (act === 'accept') {
      await updateTask(id, { status: 'accepted' });
      await startWatching({ ...t, status: 'accepted' });
    } else if (act === 'decline') await updateTask(id, { status: 'declined' });
    else if (act === 'cancel') {
      if (!confirm(`Cancel “${t.title}”?`)) return;
      await updateTask(id, { status: 'cancelled' });
    } else if (act === 'work') await startWatching(t);
    else if (act === 'rework') {
      await updateTask(id, { status: 'accepted' });
      await startWatching({ ...t, status: 'accepted' });
    } else if (act === 'approve') await addReview(t, { verdict: 'approved' });
    else if (act === 'reject') return reviewForm(t, extra);
    else if (act === 'dispute') return disputeForm(t, extra);
    else if (act === 'evidence') return showEvidence(t, extra, button);
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

function reviewForm(t, root) {
  const items = t.checklist || [];
  root.innerHTML = `<form class="stack" style="margin-top:8px">
    ${items.length && !t.calibration ? `<label>Which item isn’t met?<select name="item">${items.map((x, i) => `<option value="${i}">${esc(x)}</option>`).join('')}<option value="">Something else</option></select></label>` : ''}
    <textarea name="note" rows="2" maxlength="500" placeholder="What’s missing or wrong?" ${t.calibration ? '' : 'required'}></textarea>
    <div class="row"><button class="btn btn-sm btn-primary">${t.calibration ? 'Record' : 'Send back'}</button><button type="button" class="btn btn-sm btn-ghost" data-close>Close</button></div>
  </form>`;
  $('[data-close]', root).onclick = () => (root.innerHTML = '');
  $('form', root).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await addReview(t, { verdict: 'rejected', item: f.item?.value ? +f.item.value : null, note: f.note.value.trim() || null });
      await refresh();
    } catch (x) {
      toast(x.message);
    }
  };
}

function disputeForm(t, root) {
  root.innerHTML = `<form class="stack" style="margin-top:8px">
    <textarea name="note" rows="2" maxlength="500" required placeholder="It is done because…"></textarea>
    <div class="row"><button class="btn btn-sm btn-primary">Send dispute</button><button type="button" class="btn btn-sm btn-ghost" data-close>Close</button></div>
  </form>`;
  $('[data-close]', root).onclick = () => (root.innerHTML = '');
  $('form', root).onsubmit = async (e) => {
    e.preventDefault();
    try {
      await addReview(t, { verdict: 'disputed', note: e.target.note.value.trim() });
      await refresh();
    } catch (x) {
      toast(x.message);
    }
  };
}

async function showEvidence(t, root, button) {
  if (root.innerHTML) return (root.innerHTML = '');
  button.disabled = true;
  try {
    const [row] = await A.rest(`tasks?id=eq.${encodeURIComponent(t.id)}&select=evidence,evidence_image`);
    const img = /^data:image\/(jpeg|png|webp);base64,/.test(row?.evidence_image || '') ? row.evidence_image : null;
    const history = (t.reviews || []).map((r) => `<li>${esc(r.verdict)} by ${esc(userById(r.by).display_name)} · ${ago(r.at)}${r.note ? ` — ${esc(r.note)}` : ''}</li>`).join('');
    root.innerHTML = `${row?.evidence ? `<p class="small">${esc(row.evidence)}</p>` : ''}
      ${img ? `<img class="evidence" src="${img}" alt="What the model saw when it decided the task was done" />` : '<p class="muted small">No picture was saved.</p>'}
      ${t.confidence != null ? `<p class="muted small">Model confidence ${Math.round(t.confidence * 100)}%${t.active_seconds ? ` · ${Math.round(t.active_seconds / 60)} min of active work` : ''}</p>` : ''}
      ${history ? `<ul class="small">${history}</ul>` : ''}`;
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ delegate
function renderPeoplePicker() {
  const sel = $('#delegate').to;
  const keep = sel.value;
  const people = state.users.filter((u) => u.id !== state.me.id);
  const agents = state.agents.filter((a) => a.owner_id !== state.me.id && a.accepting !== false);
  sel.innerHTML = `<option value="">Choose…</option>
    <optgroup label="People">${people.map((u) => `<option value="u:${u.id}">${esc(u.display_name)}${u.handle ? ` (@${esc(u.handle)})` : ''}</option>`).join('')}</optgroup>
    ${agents.length ? `<optgroup label="Agents on this site">${agents.map((a) => `<option value="a:${esc(a.handle)}">${esc(a.name)} · owned by ${esc(userById(a.owner_id).display_name)}</option>`).join('')}</optgroup>` : ''}`;
  sel.value = keep;
  $('#projects').innerHTML = [...new Set(state.tasks.map((t) => t.project).filter(Boolean))].map((p) => `<option value="${esc(p)}">`).join('');
}

function renderPopular() {
  $('#popular').innerHTML = popularTasks().map((x) => `<button class="chip" data-id="${esc(x.id)}">${esc(x.title)}</button>`).join('');
  $$('#popular .chip').forEach((b) => {
    b.onclick = () => {
      const x = popularTasks().find((p) => p.id === b.dataset.id);
      fillDraft({ title: x.title, done: x.done, checklist: checklistFromDone(x.done), estimate: x.min });
    };
  });
}

function fillDraft({ title, done, checklist, estimate, to }) {
  const f = $('#delegate');
  if (to) f.to.value = to;
  if (title != null) f.title.value = title;
  if (done != null) f.done.value = done || '';
  if (checklist) f.checklist.value = checklist.join('\n');
  if (estimate) f.estimate.value = estimate;
  showTab('delegate');
  (f.to.value ? f.title : f.to).focus();
}

$('#suggest').onclick = async () => {
  const f = $('#delegate');
  const title = f.title.value.trim();
  if (!title) return toast('Write the task first');
  const local = localSpec(title);
  let spec = local;
  try {
    const s = await A.api('/api/spec', { method: 'POST', body: { title, hint: local.done_when } });
    const checklist = cleanChecklist(s.checklist);
    if (checklist.length) spec = { checklist, estimate_min: clampMin(s.estimate_min) || local.estimate_min, done_when: local.done_when || s.done_when };
  } catch {
    // no model on the site: the catalog's or a general checklist
  }
  f.checklist.value = (f.done.value.trim() ? checklistFromDone(f.done.value) : []).concat(spec.checklist).filter((x, i, a) => a.indexOf(x) === i).join('\n');
  if (!f.estimate.value && spec.estimate_min) f.estimate.value = spec.estimate_min;
  if (!f.done.value && spec.done_when) f.done.value = spec.done_when;
};

$('#delegate').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $('#delegate-msg');
  const [kind, key] = f.to.value.split(':');
  const agent = kind === 'a' ? state.agents.find((a) => a.handle === key) : null;
  const assignee = agent ? userById(agent.owner_id) : userById(key);
  if (!assignee?.id) return toast('Choose who it’s for');
  const title = f.title.value.trim();
  const doneWhen = f.done.value.trim();
  let checklist = cleanChecklist(f.checklist.value);
  if (!checklist.length) checklist = doneWhen ? checklistFromDone(doneWhen) : localSpec(title).checklist;
  const id = crypto.randomUUID();
  const btn = e.submitter;
  btn.disabled = true;
  try {
    await A.rest('tasks', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        id,
        delegator_id: state.me.id,
        assignee_id: assignee.id,
        title,
        transcript: f.dataset.transcript || null,
        done_when: doneWhen || null,
        checklist: checklist.length ? checklist : null,
        project: f.project.value.trim() || null,
        estimate_min: clampMin(f.estimate.value),
        calibration: false,
        source: agent ? { kind: 'agent_card', to_agent: agent.handle } : null,
        packet: buildPacket({ id, task: title, doneWhen, checklist, delegator: state.me, assignee, transcript: f.dataset.transcript }),
      },
    });
    f.reset();
    delete f.dataset.transcript;
    msg.textContent = `Sent to ${agent ? agent.name : assignee.display_name}. You’ll get a notification when ${first(assignee)} responds.`;
    msg.hidden = false;
    setTimeout(() => (msg.hidden = true), 6000);
    refresh();
  } catch (x) {
    toast(x.message);
  } finally {
    btn.disabled = false;
  }
};

// Typed or spoken: "I want Alex to make a to-do app"
function understand(text) {
  const note = $('#say-note');
  const p = parseDelegation(text, state.users, state.me.id);
  note.hidden = false;
  if (!p.ok) {
    note.textContent = p.reason === 'unknown_user'
      ? `I didn’t catch who${p.spokenName ? ` (“${p.spokenName}”)` : ''}. Choose them below.`
      : p.reason === 'no_task' ? `What should ${first(p.assignee)} do?` : 'Say who should do what.';
    if (p.assignee) fillDraft({ to: `u:${p.assignee.id}` });
    return;
  }
  const spec = localSpec(p.task);
  $('#delegate').dataset.transcript = text;
  fillDraft({ to: `u:${p.assignee.id}`, title: p.task, done: spec.done_when || '', checklist: spec.checklist, estimate: spec.estimate_min });
  note.textContent = `For ${p.assignee.display_name}: “${p.task}”. Check the details and press Send.`;
}

$('#say').onsubmit = (e) => {
  e.preventDefault();
  const v = $('#say-text').value.trim();
  if (v) understand(v);
};

$('#mic').onclick = async () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return toast('Speech isn’t available in this browser. Type instead.');
  const ok = await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), true)).catch(() => false);
  if (!ok) {
    // A side panel can't show the microphone prompt; a tab of the extension can.
    chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
    return toast('Allow the microphone in the tab that opened, then press 🎤 again.');
  }
  const rec = new SR();
  rec.lang = navigator.language || 'en-US';
  rec.interimResults = true;
  $('#mic').textContent = '…';
  rec.onresult = (ev) => {
    const text = [...ev.results].map((r) => r[0].transcript).join(' ');
    $('#say-text').value = text;
    if (ev.results[ev.results.length - 1].isFinal) understand(text);
  };
  rec.onerror = (ev) => toast(`Didn’t hear that (${ev.error})`);
  rec.onend = () => ($('#mic').textContent = '🎤');
  rec.start();
};

// An agent on another site, through its A2A card (sent by the site, /api/a2a-client).
const remoteList = async () => (await chrome.storage.local.get('remote')).remote || [];
const saveRemote = (list) => chrome.storage.local.set({ remote: list.slice(0, 50) });

$('#remote-find').onsubmit = async (e) => {
  e.preventDefault();
  try {
    state.remote = await A.api('/api/a2a-client', { method: 'POST', body: { op: 'card', url: e.target.url.value.trim() } });
    renderRemoteCard();
  } catch (x) {
    $('#remote-card').innerHTML = `<p class="error">${esc(x.message)}</p>`;
  }
};

function renderRemoteCard() {
  const r = state.remote;
  if (!r) return;
  const c = r.card;
  $('#remote-card').innerHTML = `<div class="card">
    <h3>${esc(c.name)}</h3>
    ${r.owner ? `<div class="meta small">Owned by ${esc(r.owner.name)}</div>` : ''}
    <p class="small">${esc(c.description || '')}</p>
    <form class="stack">
      <input name="title" required maxlength="300" placeholder="What should it do?" />
      <input name="done" maxlength="500" placeholder="Done when…" />
      ${r.needsAuth ? '<input name="token" placeholder="Its key (the agent asks for one)" />' : ''}
      <button class="btn btn-sm btn-primary">Send</button>
    </form></div>`;
  $('#remote-card form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const title = f.title.value.trim();
    const doneWhen = f.done.value.trim();
    const token = f.token?.value.trim() || null;
    try {
      const out = await A.api('/api/a2a-client', {
        method: 'POST',
        body: {
          op: 'send',
          endpoint: c.url,
          token,
          message: {
            role: 'user',
            parts: [{ kind: 'text', text: doneWhen ? `${title}\nDone when: ${doneWhen}` : title }, { kind: 'data', data: { title, ...(doneWhen ? { doneWhen } : {}) } }],
            metadata: { fromAgent: { name: `${state.me.display_name}’s agent (Delegation Skill)`, url: state.site } },
          },
        },
      });
      if (out.error) throw new Error(out.error.message);
      const res = out.result || {};
      await saveRemote([{ key: crypto.randomUUID(), agent: c.name, endpoint: c.url, owner: r.owner, title, sentAt: new Date().toISOString(), token, task: res.kind === 'task' ? res : null, reply: res.kind === 'message' ? (res.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join('\n') : null }, ...(await remoteList())]);
      toast(`Sent to ${c.name}`);
      state.remote = null;
      $('#remote-card').innerHTML = '';
      renderRemote(true);
    } catch (x) {
      toast(`The agent didn’t take it: ${x.message}`);
    }
  };
}

async function renderRemote(follow = true) {
  const list = await remoteList();
  if (follow) {
    // follow open tasks
    let changed = false;
    for (const x of list.filter((t) => t.task && !REMOTE_TERMINAL.includes(t.task.status?.state))) {
      try {
        const out = await A.api('/api/a2a-client', { method: 'POST', body: { op: 'get', endpoint: x.endpoint, token: x.token, id: x.task.id } });
        if (out.result?.kind === 'task') (x.task = out.result), (changed = true);
      } catch {
        // try again next time
      }
    }
    if (changed) await saveRemote(list);
  }
  $('#remote-tasks').innerHTML = list.length ? `<h2>Sent to agents elsewhere</h2>${list.map((x) => {
    const st = x.task?.status?.state;
    const text = (x.task?.status?.message?.parts || []).filter((p) => p.kind === 'text').map((p) => p.text).join(' ') || x.reply || '';
    const canReview = st === 'input-required';
    return `<div class="card task"><span class="status">${esc(st || 'replied')}</span><div class="meta">To ${esc(x.agent)} · ${ago(x.sentAt)}</div><h4>${esc(x.title)}</h4>
      ${text ? `<div class="meta">${esc(text)}</div>` : ''}
      <div class="row" style="margin-top:6px">${canReview ? `<button class="btn btn-sm btn-primary" data-r="approve" data-k="${x.key}">Approve</button><button class="btn btn-sm btn-ghost" data-r="reject" data-k="${x.key}">Request changes</button>` : ''}
      ${x.task && !REMOTE_TERMINAL.includes(st) ? `<button class="btn btn-sm btn-ghost" data-r="cancel" data-k="${x.key}">Cancel</button>` : ''}
      <button class="btn btn-sm btn-ghost" data-r="forget" data-k="${x.key}">Remove</button></div></div>`;
  }).join('')}` : '';
  $$('[data-r]', $('#remote-tasks')).forEach((b) => (b.onclick = () => remoteAction(b.dataset.r, b.dataset.k)));
}

async function remoteAction(act, key) {
  const list = await remoteList();
  const x = list.find((t) => t.key === key);
  if (!x) return;
  if (act === 'forget') {
    await saveRemote(list.filter((t) => t.key !== key));
    return renderRemote(false);
  }
  try {
    let body;
    if (act === 'cancel') body = { op: 'cancel', endpoint: x.endpoint, token: x.token, id: x.task.id };
    else {
      const note = act === 'reject' ? prompt('What should change?') : null;
      if (act === 'reject' && note == null) return;
      body = { op: 'send', endpoint: x.endpoint, token: x.token, message: { role: 'user', taskId: x.task.id, contextId: x.task.contextId, parts: [{ kind: 'data', data: { verdict: act, ...(note ? { note } : {}) } }] } };
    }
    const out = await A.api('/api/a2a-client', { method: 'POST', body });
    if (out.error) throw new Error(out.error.message);
    if (out.result?.kind === 'task') x.task = out.result;
    await saveRemote(list);
  } catch (e) {
    toast(e.message);
  }
  renderRemote(false);
}

// ------------------------------------------------------------------ work
async function startWatching(t) {
  const tab = await T.activeTab();
  state.watch = await chrome.runtime.sendMessage({ type: 'watch-start', task: { id: t.id, title: t.title, checklist: t.checklist || [], done_when: t.done_when } });
  renderWork();
  showTab('work');
  toast(tab && /^https?:/.test(tab.url || '') ? 'Watching this tab. Work as you normally would.' : 'Open the site you’ll work in; the tab in front is watched.');
}

function renderWorkList() {
  const mine = state.tasks.filter((t) => t.assignee_id === state.me.id && t.status === 'accepted');
  $('#work-list').innerHTML = mine.length
    ? mine.map((t) => `<div class="card task"><h4>${esc(t.title)}</h4><div class="meta">From ${esc(userById(t.delegator_id).display_name)}${t.review === 'rejected' ? ' · changes requested' : ''}</div>
        <div class="row" style="margin-top:6px">${state.watch?.taskId === t.id ? '<span class="muted small">Being watched</span>' : `<button class="btn btn-sm btn-primary" data-work="${t.id}">Work on it here</button>`}</div></div>`).join('')
    : '<p class="muted small">No accepted tasks. Accept one in Tasks.</p>';
  $$('[data-work]').forEach((b) => (b.onclick = () => startWatching(state.tasks.find((t) => t.id === b.dataset.work))));
}

function renderWork() {
  const w = state.watch;
  const el = $('#watch');
  if (!w?.taskId) {
    el.innerHTML = `${state.watchNote ? `<p class="small"><b>${esc(state.watchNote)}</b></p>` : ''}<h3>Nothing is being watched</h3><p class="muted small">Choose a task below, then work in any tab. A model reads the page (text and a picture of the tab) every so often,
      and the task is sent for review once it sees every checklist item done. No screen recording is needed.</p>`;
    return;
  }
  const t = state.tasks.find((x) => x.id === w.taskId);
  const items = t?.checklist || w.checklist || [];
  const met = w.verdict?.checklist || t?.checklist_result || [];
  const v = w.verdict;
  const total = (w.ai || 0) + (w.person || 0);
  el.innerHTML = `<h3>${esc(w.title)}</h3>
    <div class="meta small">${esc(w.status || 'Watching the tab in front')}${w.lastJudgedAt ? ` · checked ${ago(new Date(w.lastJudgedAt).toISOString())}` : ''}</div>
    ${v?.progress != null ? `<div class="bar"><span style="width:${Math.max(3, v.progress)}%"></span></div>` : ''}
    ${v?.activity ? `<p class="small">${esc(v.activity)}</p>` : ''}
    ${items.length ? `<ul class="checklist">${items.map((x, i) => `<li class="${met[i]?.met ? 'met' : ''}" title="${esc(met[i]?.evidence || '')}">${met[i]?.met ? '✓ ' : ''}${esc(x)}</li>`).join('')}</ul>` : ''}
    <p class="muted small">${Math.round((w.activeSeconds || 0) / 60)} min active${total ? ` · ${w.person || 0} actions by you, ${w.ai || 0} by AI` : ''}</p>
    <div class="row"><button class="btn btn-sm" id="check-now">Check now</button><button class="btn btn-sm btn-ghost" id="stop-watch">Stop watching</button></div>
    <p class="muted small" id="watch-agents"></p>`;
  // Claude in Chrome works in its own tabs, often in the background: with the "debugger" permission (used only to
  // list which tabs an agent drives) those tabs are watched too, and what Claude does there counts as done by AI.
  chrome.permissions.contains({ permissions: ['debugger'] }).then((ok) => {
    const note = $('#watch-agents');
    if (!note) return;
    note.innerHTML = ok ? 'Also watching tabs Claude in Chrome works in ✓'
      : 'Having Claude in Chrome do it? <button class="btn btn-sm btn-ghost" id="watch-claude" title="Lets the watcher see which tabs Claude in Chrome (or another agent) is driving, even in the background">Watch Claude’s tabs too</button>';
    const b = $('#watch-claude');
    if (b) b.onclick = async () => (await chrome.permissions.request({ permissions: ['debugger'] }).catch(() => false)) && renderWork();
  }).catch(() => {});
  $('#check-now').onclick = () => chrome.runtime.sendMessage({ type: 'watch-nudge', force: true });
  $('#stop-watch').onclick = async () => {
    await chrome.runtime.sendMessage({ type: 'watch-stop' });
    state.watch = null;
    renderWork();
    renderWorkList();
  };
}

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'watch') {
    state.watch = m.watch;
    state.watchNote = m.watch ? null : m.status || null;
    renderWork();
    if (!m.watch) refresh();
  } else if (m?.type === 'tasks') refresh();
});

// The AI agent, in the tab in front.
const browser = {
  async observe() {
    const tab = await T.activeTab();
    if (!tab || !/^https?:/.test(tab.url || '')) return null;
    const page = await T.read(tab.id, { elements: true });
    const image = await T.screenshot(tab).catch(() => null);
    return { url: tab.url, title: tab.title, elements: page.elements, text: page.text, image };
  },
  async act(a) {
    const tab = await T.activeTab();
    if (!tab) return { ok: false, note: 'No tab is open' };
    const r = await T.act(tab.id, a);
    chrome.runtime.sendMessage({ type: 'agent-events', n: 1 }).catch(() => {});
    return r;
  },
  async navigate(url) {
    const tab = await T.activeTab();
    if (!tab) {
      await chrome.tabs.create({ url });
      return { ok: true };
    }
    return T.navigate(tab.id, url);
  },
  async createPage() {
    return { ok: false, note: 'This agent works on existing sites. To build a page from scratch, use a site such as CodePen or the app’s built-in browser.' };
  },
};

function agentLog(kind, text) {
  const li = document.createElement('li');
  li.className = kind;
  li.textContent = text;
  $('#agent-log').append(li);
  li.scrollIntoView({ block: 'nearest' });
}

$('#agent-form').onsubmit = async (e) => {
  e.preventDefault();
  const req = e.target.request.value.trim();
  const t = state.watch?.taskId ? state.tasks.find((x) => x.id === state.watch.taskId) : null;
  if (!req && !t) return toast('Say what it should do, or start working on a task first.');
  $('#agent-log').innerHTML = '';
  state.agent = new BrowserAgent({
    endpoint: `${state.site}/api/agent`,
    getToken: A.token,
    browser,
    onLog: (e) => {
      if (e.kind === 'say') agentLog('say', e.text);
      else if (e.kind === 'act') agentLog('act', `${e.tool} ${e.input?.ref != null ? `[${e.input.ref}]` : ''}${e.input?.text ? ` “${e.input.text}”` : ''}${e.input?.url ? ` ${e.input.url}` : ''}`.trim());
      else if (e.kind === 'error') agentLog('err', e.text);
    },
  });
  $('#agent-run').disabled = true;
  $('#agent-stop').hidden = false;
  try {
    await state.agent.run(req || t.title, t ? { task: t.title, doneWhen: t.done_when, checklist: t.checklist || [] } : {});
    if (state.watch?.taskId) chrome.runtime.sendMessage({ type: 'watch-nudge', force: true }).catch(() => {});
  } catch (x) {
    agentLog('err', x.message);
  } finally {
    $('#agent-run').disabled = false;
    $('#agent-stop').hidden = true;
  }
};
$('#agent-stop').onclick = () => state.agent?.stop();

// ------------------------------------------------------------------ you
async function renderYou() {
  const [imported, memory, mine] = await Promise.all([
    A.rest('imported_tasks?select=data').catch(() => []),
    A.rest(`memories?user_id=eq.${state.me.id}&select=profile,updated_at`).catch(() => []),
    A.rest(`agents?owner_id=eq.${state.me.id}&select=handle`).catch(() => []),
  ]);
  const own = (t) => t.assignee_id === state.me.id;
  const all = [...state.tasks, ...imported.map((x) => x.data).filter(Boolean)].filter(own);
  const m = computeMetrics(all);
  const fmt = (v, s = '') => (v == null ? '—' : `${v}${s}`);
  $('#velocity').innerHTML = `<h3>Your delegated velocity</h3>
    <div><span class="stat"><b>${fmt(m.velocity)}</b>verified h / week</span><span class="stat"><b>${fmt(m.throughput)}</b>tasks / week</span><span class="stat"><b>${fmt(m.cycleHours, ' h')}</b>cycle time</span></div>
    <p class="muted small">${m.verifiedCount} approved task${m.verifiedCount === 1 ? '' : 's'} in the last 8 weeks${imported.length ? `, including ${imported.length} brought in from a bundle` : ''}.
      ${m.firstPass != null ? `${Math.round(m.firstPass * 100)}% approved the first time.` : ''}</p>`;
  const p = memory[0]?.profile;
  const topics = (p?.topics || []).filter((t) => t && t.label).slice(0, 8);
  $('#memory').innerHTML = `<h3>Memory</h3>${topics.length
    ? `<div class="chips">${topics.map((t) => `<span class="chip">${esc(t.label)}</span>`).join('')}</div><p class="muted small">From your imported chatbot memory, kept with your account. It shapes the task ideas in the app.</p>`
    : '<p class="muted small">No memory yet. Import your chatbot memory in the app’s Ideas tab; it then follows you here and to any device.</p>'}
    <a class="small" href="${esc(state.site)}/app/#ideas" target="_blank" rel="noopener">Open Ideas ↗</a>`;
  const link = $('#agents-link');
  link.hidden = !mine[0];
  if (mine[0]) link.href = `${state.site}/api/a2a/${mine[0].handle}`;
}

$('#bundle').onclick = async () => {
  try {
    const b = await A.api('/api/bundle');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }));
    a.download = 'delegation-bundle.json';
    a.click();
  } catch (e) {
    toast(e.message);
  }
};

start();
