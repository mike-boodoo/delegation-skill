import { createStore } from './store.js';
import { parseDelegation, parseYesNo, buildPacket } from './intent.js';
import { Listener, speak, speechSupported } from './voice.js';
import { createJudge } from './judge.js';
import { BrowserWatcher, ScreenWatcher } from './watcher.js';
import { BrowserAgent } from './agent.js';
import { findKnownTask, popularTasks } from './catalog.js';
import { setupIdeas } from './ideas.js';
import { setupAgents } from './agents.js';
import { buildBundle, readBundle, historyFromBundle } from './portable.js';
import { normalizeProfile } from './memory.js';
import { CloudBrowser } from './cloud-browser.js';
import { PROVIDERS, integrationTaskById } from './integrations.js';
import { draftSpec, specFieldsHtml, readSpecFields, localSpec } from './spec.js';
import { setupBoard, fmtMin } from './board.js';
import { column } from './metrics.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let store; // created in boot(), once the sign-in settings are known
const state = {
  user: null,
  users: [],
  tasks: [],
  seen: null,          // Map(taskId -> status) from the previous refresh, for notifications
  view: 'assistant',
  draft: null,         // { assignee, task, transcript } waiting for "send" / "cancel"
  assistantOn: false,
  activeTaskId: null,  // task being worked on in the browser
  watcher: null,       // BrowserWatcher (or the optional ScreenWatcher) while work is being read
  pausedTaskId: null,  // task whose monitoring the assignee paused
  starting: false,
  judge: null,
  board: null,
};
const VIEWS = ['assistant', 'ideas', 'inbox', 'sent', 'board', 'agents', 'browser'];
const config = window.DELEGATION_CONFIG || {};

// ------------------------------------------------------------------ boot
boot().catch((err) => {
  console.error(err);
  showAuth();
  authError(err.message || String(err));
});

// Sign-in settings: app/config.js, else the server's environment (/api/config), so turning on
// accounts on the deployed site needs only Vercel settings.
async function loadConfig() {
  const local = window.DELEGATION_CONFIG || {};
  if (local.supabaseUrl || local.forceDemo) return { providers: ['google', 'github'], email: true, ...local };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch('/api/config', { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const remote = await r.json();
      if (remote.supabaseUrl && remote.supabaseAnonKey) return { ...local, ...remote };
    }
  } catch {}
  return local;
}

async function boot() {
  state.authConfig = await loadConfig();
  store = createStore(state.authConfig);
  const user = await store.init();
  // A link opened before signing in (e.g. #device/ABCD-EFGH) survives the sign-in round trip.
  const wanted = sessionStorage.getItem('dc_after_sign_in');
  if (user && wanted) {
    sessionStorage.removeItem('dc_after_sign_in');
    if (!location.hash) history.replaceState(null, '', wanted);
  }
  if (!user) {
    if (location.hash.length > 1) sessionStorage.setItem('dc_after_sign_in', location.hash);
    return showAuth();
  }
  state.user = user;
  showApp();
  store.onChange(refresh);
  await refresh();
  renderPopular();
  // #ideas/<task-id> (from the landing page) opens the delegate form for that task.
  const [fromHash, taskId] = location.hash.slice(1).split('/');
  switchView(VIEWS.includes(fromHash) ? fromHash : 'assistant');
  if (fromHash === 'ideas' && taskId) state.ideas.delegateById(decodeURIComponent(taskId));
  if (fromHash === 'device') openDevice(decodeURIComponent(taskId || ''));
  offerDemoImport();
}

function renderPopular() {
  $('#popular-chips').innerHTML = popularTasks()
    .map((x) => `<button class="popular-chip" data-popular="${esc(x.id)}" title="${esc(x.done)}">${esc(x.title)}</button>`).join('');
  $$('[data-popular]').forEach((b) => (b.onclick = () => state.ideas.delegateById(b.dataset.popular)));
}

function showAuth() {
  $('#auth').hidden = false;
  if (store.mode === 'supabase') {
    $('#auth-oauth').hidden = false;
    const providers = state.authConfig.providers?.length ? state.authConfig.providers : ['google', 'github'];
    $('#auth-providers').innerHTML = providers.map((p) => {
      const info = PROVIDER_INFO[p] || { name: p };
      return `<button class="btn btn-provider" data-provider="${esc(p)}">${info.icon || ''} Continue with ${esc(info.name)}</button>`;
    }).join('');
    $$('[data-provider]').forEach((b) =>
      b.addEventListener('click', () => store.signIn(b.dataset.provider).catch((e) => authError(e.message))));
    if (state.authConfig.email !== false) {
      $('#auth-email').hidden = false;
      $('#auth-email').onsubmit = async (e) => {
        e.preventDefault();
        const email = $('#auth-email-input').value.trim();
        try {
          await store.signInWithEmail(email);
          $('#auth-email-sent').textContent = `Check ${email} for a sign-in link. Open it on this device.`;
          $('#auth-email-sent').hidden = false;
        } catch (err) {
          authError(err.message);
        }
      };
    }
  } else {
    $('#auth-demo').hidden = false;
    $('#demo-name').focus();
    $('#auth-demo').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await store.signIn({ name: $('#demo-name').value });
        location.reload();
      } catch (err) {
        authError(err.message);
      }
    });
  }
}

const svg = (path, fill = 'currentColor') => `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="${fill}" d="${path}"/></svg>`;
const PROVIDER_INFO = {
  google: { name: 'Google', icon: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M12 10.2v3.9h5.5c-.2 1.3-1.6 3.9-5.5 3.9-3.3 0-6-2.7-6-6.1s2.7-6.1 6-6.1c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.3 14.6 2.3 12 2.3 6.6 2.3 2.3 6.6 2.3 12s4.3 9.7 9.7 9.7c5.6 0 9.3-3.9 9.3-9.5 0-.6-.1-1.1-.2-1.6H12z"/></svg>' },
  github: { name: 'GitHub', icon: svg('M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6A11.5 11.5 0 0 0 12 .5z') },
  azure: { name: 'Microsoft', icon: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#F25022" d="M2 2h9.5v9.5H2z"/><path fill="#7FBA00" d="M12.5 2H22v9.5h-9.5z"/><path fill="#00A4EF" d="M2 12.5h9.5V22H2z"/><path fill="#FFB900" d="M12.5 12.5H22V22h-9.5z"/></svg>' },
  apple: { name: 'Apple', icon: svg('M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.3-.9-1.7 0-3.3 1-4.2 2.5-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8s2 .8 3.3.8c1.4 0 2.3-1.3 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9 0 0-2.7-1-2.7-4zM13.9 5c.7-.9 1.2-2 1-3.2-1 .1-2.2.7-2.9 1.6-.6.7-1.2 1.9-1 3 1.1.1 2.2-.5 2.9-1.4z') },
  gitlab: { name: 'GitLab' },
  bitbucket: { name: 'Bitbucket' },
  discord: { name: 'Discord' },
  slack_oidc: { name: 'Slack' },
  linkedin_oidc: { name: 'LinkedIn' },
  twitter: { name: 'X' },
  facebook: { name: 'Facebook' },
  notion: { name: 'Notion' },
  spotify: { name: 'Spotify' },
  twitch: { name: 'Twitch' },
  zoom: { name: 'Zoom' },
  figma: { name: 'Figma' },
  kakao: { name: 'Kakao' },
  keycloak: { name: 'your organization' },
  workos: { name: 'your company (SSO)' },
};

function authError(msg) {
  const el = $('#auth-error');
  el.textContent = msg;
  el.hidden = false;
}

function showApp() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  $('#me-name').textContent = state.user.display_name;
  $('#me-avatar').innerHTML = avatar(state.user);
  $('#mode-pill').textContent = store.mode === 'demo' ? 'Demo mode' : 'Live';
  $('#mode-pill').classList.toggle('pill-demo', store.mode === 'demo');
  $('#sign-out').onclick = () => store.signOut();
  $('#my-data').onclick = () => openMyData();
  $$('.tab').forEach((t) => (t.onclick = () => switchView(t.dataset.view)));
  setupAssistant();
  setupBrowser();
  setupModal();
  state.cloud = new CloudBrowser({
    getToken: () => store.accessToken(),
    userId: state.user.id,
    onEvents: (lines) => lines.forEach((l) => !/ Opened /.test(l) && countWork(l.includes('[AI]') ? 'ai' : 'person')),
  });
  state.cloudConfigured = CloudBrowser.configured();
  state.ideas = setupIdeas({
    user: () => state.user,
    users: () => state.users,
    delegate,
    toast,
    openModal,
    closeModal,
    esc,
    avatar,
    accessToken: () => store.accessToken(),
    projects,
    lastProject: () => state.lastProject,
    memory: { get: () => store.getMemory(), save: (p) => store.saveMemory(p), clear: () => store.clearMemory() },
  });
  state.agents = setupAgents({
    store,
    user: () => state.user,
    users: () => state.users,
    view: () => state.view,
    delegate,
    toast,
    openModal,
    closeModal,
    esc,
    avatar,
    accessToken: () => store.accessToken(),
  });
  state.board = setupBoard({
    store,
    tasks: () => state.tasks,
    users: () => state.users,
    user: () => state.user,
    userById,
    newId: () => store.newId(),
    openTask: (id) => showEvidence(state.tasks.find((t) => t.id === id)),
    toast,
    esc,
    avatar,
  });
}

const projects = () => [...new Set(state.tasks.map((t) => t.project).filter(Boolean))].sort();

function switchView(view) {
  state.view = view;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => (v.hidden = v.dataset.view !== view));
  history.replaceState(null, '', '#' + view);
  if (view === 'browser') renderBrowser();
  if (view === 'board') state.board.render();
  if (view === 'agents') state.agents.render().catch((e) => toast('Couldn’t load agents', e.message));
}

// --------------------------------------------------------------- data
async function refresh() {
  const [users, live, imported] = await Promise.all([store.listUsers(), store.listTasks(), store.listImported().catch(() => [])]);
  // Finished tasks brought in from a bundle count toward velocity like any other.
  state.extPeople = Object.assign({}, ...imported.map((t) => t.people || {}));
  const liveIds = new Set(live.map((t) => t.id));
  const tasks = [...live, ...imported.filter((t) => !liveIds.has(t.id)).map((t) => ({ ...t, imported: true }))];
  state.users = users;
  state.tasks = tasks;
  notifyChanges(live);
  renderPeople();
  renderInbox();
  renderSent();
  const toReview = tasks.filter((t) => t.delegator_id === state.user.id && column(t) === 'review').length;
  $('#review-badge').hidden = !toReview;
  $('#review-badge').textContent = toReview;
  if (state.view === 'browser') renderTaskBar();
  if (state.view === 'board') state.board.render();
  if (state.view === 'agents') state.agents.refresh().catch(() => {});
  if (!$('#modal').hidden && state.openTaskId) showEvidence(state.tasks.find((t) => t.id === state.openTaskId), true);
}

const userById = (id) => state.users.find((u) => u.id === id)
  || (state.extPeople?.[id] && { id, ...state.extPeople[id] })
  || { display_name: 'Someone', handle: '?' };

function notifyChanges(tasks) {
  const prev = state.seen;
  state.seen = new Map(tasks.map((t) => [t.id, { status: t.status, review: t.review || null }]));
  if (!prev) return; // first load: nothing is "new"
  const me = state.user.id;
  for (const t of tasks) {
    const was = prev.get(t.id);
    const before = was?.status;
    if (was && was.review !== (t.review || null) && t.review) notifyReview(t);
    if (before === t.status) continue;
    if (t.assignee_id === me && !before && t.status === 'pending') {
      const from = userById(t.delegator_id).display_name;
      notify(`New task from ${from}`, t.title, `${from} wants you to ${lowerFirst(t.title)}.`, 'inbox');
    } else if (t.delegator_id === me && before) {
      const who = userById(t.assignee_id).display_name;
      if (t.status === 'accepted') notify(`${who} accepted`, t.title, `${who} accepted: ${t.title}.`, 'sent');
      if (t.status === 'declined') notify(`${who} declined`, t.title, `${who} declined: ${t.title}.`, 'sent');
      if (t.status === 'completed') {
        const how = t.calibration ? ' (calibration)' : t.low_confidence ? ' — low confidence, check carefully' : '';
        const by = METHOD_WORDS[t.work_method] || '';
        notify(`✅ ${who} finished${how}`, `${t.title}${by ? ` · ${by}` : ''}`,
          `${who} finished: ${t.title}${by ? `, ${by.toLowerCase()}` : ''}. It’s ready for your review.`, 'sent', t.id);
      }
    } else if (t.assignee_id === me && t.status === 'cancelled') {
      notify('Task cancelled', t.title, null, 'inbox');
    }
  }
}

function notifyReview(t) {
  const me = state.user.id;
  if (t.assignee_id === me && t.review === 'approved') notify('Approved', t.title, `${userById(t.delegator_id).display_name} approved: ${t.title}.`, 'inbox');
  if (t.assignee_id === me && t.review === 'rejected') {
    const last = (t.reviews || []).at(-1);
    const item = last?.item != null ? (t.checklist || [])[last.item] : null;
    notify('Changes requested', item ? `Not met: ${item}` : t.title, `${userById(t.delegator_id).display_name} asked for changes on: ${t.title}.`, 'inbox', t.id);
  }
  if (t.delegator_id === me && t.review === 'disputed') notify('Review disputed', t.title, `${userById(t.assignee_id).display_name} disputed your review of: ${t.title}.`, 'sent', t.id);
}

function notify(title, body, spoken, view, resultTaskId) {
  const open = () => {
    switchView(view);
    if (resultTaskId) showEvidence(state.tasks.find((t) => t.id === resultTaskId));
  };
  toast(title, body, open);
  chime();
  if (spoken && state.assistantOn) say(spoken);
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      open();
      n.close();
    };
  }
}

function askNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}

// ------------------------------------------------------------ assistant
let listener;

function setupAssistant() {
  listener = new Listener({
    onInterim: (t) => ($('#interim').textContent = t),
    onFinal: (t) => {
      $('#interim').textContent = '';
      handleUtterance(t);
    },
    onState: (s) => {
      const label = { listening: 'Listening…', off: 'Assistant is off', denied: 'Microphone blocked — allow it in the address bar, or type below' }[s] || s;
      $('#mic-state').textContent = label;
      if (s === 'denied') setAssistant(false, true);
    },
  });
  if (!speechSupported) $('#no-speech').hidden = false;

  $('#mic').onclick = () => setAssistant(!state.assistantOn);
  $('#typed').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#typed-input').value.trim();
    if (!v) return;
    $('#typed-input').value = '';
    handleUtterance(v);
  };
  assistantSays('Hi! Turn me on and tell me who should do what — for example, “I want Alex to make a to-do app.”', false);
}

function setAssistant(on, silent) {
  state.assistantOn = on;
  $('#mic').classList.toggle('on', on);
  $('#mic').setAttribute('aria-pressed', String(on));
  askNotificationPermission();
  if (on) {
    if (speechSupported) listener.start();
    else $('#mic-state').textContent = 'Assistant is on (typed commands)';
    if (!silent) assistantSays('I’m listening. Who should do what?');
  } else {
    listener.stop();
    window.speechSynthesis?.cancel();
    $('#interim').textContent = '';
    if (!speechSupported) $('#mic-state').textContent = 'Assistant is off';
  }
}

async function say(text) {
  listener?.pause();
  await speak(text);
  listener?.resume();
}

function assistantSays(text, voice = true) {
  logLine('assistant', text);
  if (voice && state.assistantOn) say(text);
}

function logLine(who, text) {
  const div = document.createElement('div');
  div.className = 'msg msg-' + who;
  div.textContent = text;
  $('#log').append(div);
  $('#log').scrollTop = $('#log').scrollHeight;
}

async function handleUtterance(text) {
  logLine('user', text);

  if (state.draft) {
    const yn = parseYesNo(text);
    if (yn === 'yes') return sendDraft();
    if (yn === 'no') return cancelDraft();
  }

  const r = parseDelegation(text, state.users, state.user.id);
  if (r.ok) return setDraft({ assignee: r.assignee, task: r.task, transcript: text });

  const others = state.users.filter((u) => u.id !== state.user.id);
  if (r.reason === 'unknown_user') {
    if (!others.length) {
      return assistantSays('Nobody else has an account yet. Ask someone to sign in, then try again.');
    }
    const names = others.slice(0, 4).map((u) => u.display_name).join(', ');
    return assistantSays(
      r.spokenName
        ? `I couldn’t find anyone called ${r.spokenName}. You can delegate to ${names}.`
        : `Who should do it? You can delegate to ${names}.`,
    );
  }
  if (r.reason === 'no_task') {
    return assistantSays(`What should ${r.assignee.display_name} do? Try “I want ${r.assignee.display_name.split(' ')[0]} to make a to-do app.”`);
  }
}

function setDraft(draft) {
  draft.doneWhen = findKnownTask(draft.task)?.done || null;
  draft.spec = { ...localSpec(draft.task), project: state.lastProject || null };
  state.draft = draft;
  const first = draft.assignee.display_name;
  assistantSays(`Send “${draft.task}” to ${first}? Say “send” or “cancel”.`);
  renderDraft(draft);
  // A sharper checklist from Claude when the server has a key; keeps any edits made meanwhile.
  draftSpec(draft.task, { accessToken: () => store.accessToken() }).then((spec) => {
    if (state.draft !== draft || spec.source !== 'claude' || draft.touched) return;
    draft.spec = { ...draft.spec, checklist: spec.checklist, estimate_min: spec.estimate_min };
    renderDraft(draft);
  });
}

function renderDraft(draft) {
  const el = $('#draft');
  el.hidden = false;
  el.innerHTML = `
    <div class="draft-head">
      ${avatar(draft.assignee)}
      <div><div class="muted small">Delegate to ${esc(draft.assignee.display_name)}</div>
      <div class="draft-task">${esc(draft.task)}</div></div>
    </div>
    ${specFieldsHtml(draft.spec, { projects: projects(), esc })}
    <div class="muted small">${esc(draft.assignee.display_name.split(' ')[0])} will confirm or decline. While they work, the assistant reads their screen,
      checks each item, and sends it to you for review when it sees them all done.</div>
    <div class="row">
      <button class="btn btn-primary" id="draft-send">Send</button>
      <button class="btn btn-ghost" id="draft-cancel">Cancel</button>
    </div>`;
  el.oninput = () => (draft.touched = true);
  $('#draft-send').onclick = sendDraft;
  $('#draft-cancel').onclick = cancelDraft;
}

async function sendDraft() {
  const d = state.draft;
  if (!d) return;
  const spec = readSpecFields($('#draft'));
  if (!spec.checklist.length) spec.checklist = d.spec.checklist;
  state.draft = null;
  $('#draft').hidden = true;
  try {
    await delegate({ assignee: d.assignee, title: d.task, doneWhen: d.doneWhen, transcript: d.transcript, ...spec });
    assistantSays(`Sent. I’ll let you know when ${d.assignee.display_name.split(' ')[0]} responds.`);
  } catch (e) {
    assistantSays('That didn’t go through: ' + e.message);
  }
}

// Creates a task for another user (from the voice assistant or the Ideas tab).
async function delegate({ assignee, title, doneWhen, transcript, checklist = [], project = null, estimate_min = null, calibration = false, integration = null, source = null }) {
  const id = store.newId();
  if (project) state.lastProject = project;
  return store.createTask({
    id,
    assignee_id: assignee.id,
    title,
    transcript: transcript || null,
    done_when: doneWhen || null,
    checklist: checklist.length ? checklist : null,
    project,
    estimate_min,
    calibration,
    integration,
    source,
    packet: buildPacket({ id, task: title, doneWhen, checklist, calibration, delegator: state.user, assignee, transcript }),
  });
}

function cancelDraft() {
  state.draft = null;
  $('#draft').hidden = true;
  assistantSays('Okay, cancelled.');
}

function renderPeople() {
  const others = state.users.filter((u) => u.id !== state.user.id);
  $('#people').innerHTML = others.length
    ? others.map((u) => `<li>${avatar(u)}<div><div>${esc(u.display_name)}</div><div class="muted small">@${esc(u.handle)}</div></div></li>`).join('')
    : `<li class="muted small">No one else yet. ${store.mode === 'demo'
      ? 'Open this page in another tab and sign in with a different name.'
      : 'Share this site so a teammate can sign in.'}</li>`;
}

// ---------------------------------------------------------- task lists
const STATUS = {
  pending: 'Waiting for response',
  accepted: 'In progress',
  declined: 'Declined',
  completed: 'Done',
  cancelled: 'Cancelled',
};
const COLUMN_STATUS = { rework: 'Rework', review: 'Needs review', done: 'Approved' };

function statusLabel(t) {
  if (t.status === 'completed' && t.review === 'disputed') return 'Disputed';
  if (t.status === 'completed' && t.review === 'rejected') return 'Changes requested';
  return COLUMN_STATUS[column(t)] || STATUS[t.status] || t.status;
}

function reviewActions(t, side) {
  const a = [];
  const btn = (act, label, primary) => `<button class="btn ${primary ? 'btn-primary' : 'btn-ghost'}" data-act="${act}" data-id="${t.id}">${label}</button>`;
  if (t.status !== 'completed') return a;
  if (side === 'sent' && t.review !== 'approved' && !(t.calibration && t.review) && t.review !== 'rejected') {
    if (!t.calibration) a.push(btn('approve', 'Approve', true));
    a.push(btn('reject', t.calibration ? 'Record as fake' : 'Request changes…'));
  }
  if (side === 'inbox' && t.review === 'rejected' && !t.calibration) {
    a.push(btn('rework', 'Rework', true));
    a.push(btn('dispute', 'Dispute…'));
  }
  if (side === 'inbox' && t.review === 'disputed') a.push(btn('rework', 'Rework instead'));
  return a;
}

function checklistHtml(t) {
  const items = t.checklist || [];
  if (!items.length) return '';
  const res = t.checklist_result || [];
  return `<ul class="checklist small">${items.map((x, i) => {
    const r = res[i];
    const mark = !r ? '<span class="ck ck-none">○</span>' : r.met ? '<span class="ck ck-yes">✓</span>' : '<span class="ck ck-no">✗</span>';
    return `<li>${mark} <span>${esc(x)}</span>${r?.evidence ? `<span class="muted"> — ${esc(r.evidence)}</span>` : ''}</li>`;
  }).join('')}</ul>`;
}

function taskCard(t, side) {
  const other = userById(side === 'inbox' ? t.delegator_id : t.assignee_id);
  const actions = [];
  if (t.imported) {
    // History from a bundle: read-only.
  } else if (side === 'inbox') {
    if (t.status === 'pending') {
      actions.push(`<button class="btn btn-primary" data-act="accept" data-id="${t.id}">Accept</button>`);
      actions.push(`<button class="btn btn-ghost" data-act="decline" data-id="${t.id}">Decline</button>`);
    }
    if (t.status === 'accepted') {
      actions.push(`<button class="btn btn-primary" data-act="work" data-id="${t.id}">Open browser &amp; ${t.review ? 'rework' : 'start'}</button>`);
    }
  } else if (t.status === 'pending' || t.status === 'accepted') {
    actions.push(`<button class="btn btn-ghost" data-act="cancel" data-id="${t.id}">Cancel</button>`);
  }
  if (!t.imported) actions.push(...reviewActions(t, side));
  if (t.status === 'completed' && !t.imported) {
    actions.push(`<button class="btn btn-ghost" data-act="evidence" data-id="${t.id}">See what the model saw</button>`);
  }
  const lastReject = [...(t.reviews || [])].reverse().find((r) => r.verdict === 'rejected');
  const showReject = lastReject && (t.review === 'rejected' || t.review === 'disputed' || (t.status === 'accepted' && t.review));
  const live = t.status === 'accepted' && t.activity;
  return `
    <article class="card task status-${t.status}">
      <div class="task-head">
        ${avatar(other)}
        <div class="grow">
          <div class="muted small">${side === 'inbox' ? 'From' : 'To'} ${esc(other.display_name)} · ${timeAgo(t.created_at)}</div>
          <h3>${esc(t.title)}</h3>
        </div>
        <span class="status">${esc(statusLabel(t))}</span>
      </div>
      <div class="flags">
        ${t.project ? `<span class="flag">${esc(t.project)}</span>` : ''}
        ${t.estimate_min ? `<span class="flag">est ${fmtMin(t.estimate_min)}</span>` : ''}
        ${t.active_seconds ? `<span class="flag">${fmtMin(t.active_seconds / 60)} active</span>` : ''}
        ${viaAgent(t)}
        ${t.imported ? `<span class="flag" title="Brought in from ${esc(t.imported_from || 'a bundle')}">Imported</span>` : ''}
        ${t.calibration ? '<span class="flag flag-cal">Calibration: fake it</span>' : ''}
        ${t.low_confidence && t.status === 'completed' ? '<span class="flag flag-low">Low confidence — check carefully</span>' : ''}
        ${t.status === 'completed' ? methodBadge(t) : ''}
      </div>
      ${t.transcript ? `<blockquote>“${esc(t.transcript)}”</blockquote>` : ''}
      ${t.done_when && !(t.checklist || []).length ? `<div class="small"><span class="muted">Done when:</span> ${esc(t.done_when)}</div>` : ''}
      ${checklistHtml(t)}
      ${showReject ? `<div class="small reject-note"><strong>Changes requested:</strong>
        ${lastReject.item != null && t.checklist?.[lastReject.item] ? `“${esc(t.checklist[lastReject.item])}” not met. ` : ''}${esc(lastReject.note || '')}</div>` : ''}
      ${live ? `
        <div class="live">
          <div class="small"><span class="dot"></span> ${esc(t.activity)}</div>
          <div class="bar"><span style="width:${Math.max(3, t.progress || 0)}%"></span></div>
        </div>` : ''}
      ${t.status === 'completed' && t.evidence ? `<div class="small muted">Model: ${esc(t.evidence)}</div>` : ''}
      <div class="row">${actions.join('')}</div>
    </article>`;
}

// Tasks that came agent to agent: from another site's agent (A2A) or through someone's agent card here.
function viaAgent(t) {
  const s = t.source;
  if (!s || typeof s !== 'object') return '';
  const from = s.caller_agent?.name ? ` from ${s.caller_agent.name}` : '';
  const to = s.to_agent ? ` to @${s.to_agent}` : '';
  const words = s.kind === 'a2a' ? `Via agent${from}${to}` : `Via agent card${to}`;
  return `<span class="flag flag-agent" title="Delegated agent to agent">${esc(words)}</span>`;
}

function renderInbox() {
  const mine = state.tasks.filter((t) => t.assignee_id === state.user.id);
  $('#inbox-list').innerHTML = mine.length
    ? mine.map((t) => taskCard(t, 'inbox')).join('')
    : '<p class="muted">Nothing here yet. When someone delegates to you, it shows up here.</p>';
  const pending = mine.filter((t) => t.status === 'pending').length;
  $('#inbox-badge').hidden = !pending;
  $('#inbox-badge').textContent = pending;
  bindTaskActions($('#inbox-list'));
}

function renderSent() {
  const mine = state.tasks.filter((t) => t.delegator_id === state.user.id);
  $('#sent-list').innerHTML = mine.length
    ? mine.map((t) => taskCard(t, 'sent')).join('')
    : '<p class="muted">You haven’t delegated anything yet. Go to Assistant and say who should do what.</p>';
  bindTaskActions($('#sent-list'));
}

function bindTaskActions(root) {
  $$('[data-act]', root).forEach((b) => {
    b.onclick = () => taskAction(b.dataset.act, state.tasks.find((t) => t.id === b.dataset.id));
  });
}

async function taskAction(act, t) {
  if (!t) return;
  try {
    if (act === 'accept') {
      await store.updateTask(t.id, { status: 'accepted' });
      startWork(t);
    } else if (act === 'decline') {
      await store.updateTask(t.id, { status: 'declined' });
    } else if (act === 'cancel') {
      await store.updateTask(t.id, { status: 'cancelled' });
    } else if (act === 'work') {
      startWork(t);
    } else if (act === 'evidence') {
      showEvidence(t);
    } else if (act === 'approve') {
      await addReview(t, { verdict: 'approved' });
    } else if (act === 'reject') {
      openReject(t);
    } else if (act === 'dispute') {
      openDispute(t);
    } else if (act === 'rework') {
      await store.updateTask(t.id, { status: 'accepted' });
      startWork(t);
    }
  } catch (e) {
    toast('Something went wrong', e.message);
  }
}

// Append to the review log and set the current label in one update.
async function addReview(t, { verdict, item = null, note = null }) {
  const entry = { at: new Date().toISOString(), by: state.user.id, verdict, item, note: note ? String(note).slice(0, 500) : null };
  await store.updateTask(t.id, { review: verdict, reviews: [...(t.reviews || []), entry] });
}

function openReject(t) {
  const items = t.checklist || [];
  openModal(`
    <h2>${t.calibration ? 'Record calibration result' : 'Request changes'}</h2>
    <p class="muted small">${esc(t.title)}</p>
    <form id="reject-form" class="stack">
      ${t.calibration ? '<p class="small">This was a deliberate fake, so it is recorded as not done. If the judge accepted it, that counts as the judge being fooled.</p>' : ''}
      ${items.length && !t.calibration ? `<label>Which item isn’t met?</label>
        <div class="people-pick">${items.map((x, i) => `
          <label class="pick"><input type="radio" name="item" value="${i}" ${i === 0 ? 'checked' : ''} /> <span>${esc(x)}</span></label>`).join('')}
          <label class="pick"><input type="radio" name="item" value="" /> <span>Something else</span></label>
        </div>` : ''}
      <label for="reject-note">Note${t.calibration ? ' (optional)' : ''}</label>
      <textarea id="reject-note" rows="3" maxlength="500" placeholder="What’s missing or wrong?"></textarea>
      <button class="btn btn-primary" type="submit">${t.calibration ? 'Record' : 'Send back'}</button>
    </form>`);
  $('#reject-form').onsubmit = async (e) => {
    e.preventDefault();
    const raw = $('input[name="item"]:checked')?.value;
    try {
      await addReview(t, { verdict: 'rejected', item: raw ? +raw : null, note: $('#reject-note').value.trim() || null });
      closeModal();
    } catch (err) {
      toast('Couldn’t save review', err.message);
    }
  };
}

function openDispute(t) {
  openModal(`
    <h2>Dispute review</h2>
    <p class="muted small">${esc(t.title)} — tell ${esc(userById(t.delegator_id).display_name)} why it is done. Disputes are kept
      as training labels, so the judge learns from cases where people disagree.</p>
    <form id="dispute-form" class="stack">
      <textarea id="dispute-note" rows="3" maxlength="500" required placeholder="It is done because…"></textarea>
      <button class="btn btn-primary" type="submit">Send dispute</button>
    </form>`);
  $('#dispute-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await addReview(t, { verdict: 'disputed', note: $('#dispute-note').value.trim() });
      closeModal();
    } catch (err) {
      toast('Couldn’t send dispute', err.message);
    }
  };
}

function startWork(t) {
  state.activeTaskId = t.id;
  switchView('browser');
}

// -------------------------------------------------------------- browser
// The built-in browser. Pages are fetched through /api/browse and shown in a sandboxed
// frame (no allow-same-origin, so a page can't reach the app) with a recorder added
// (browser-recorder.js). The recorder reports what happens on the page by postMessage, and
// the BrowserWatcher turns that into observations for the judge: no screen-recording prompt.
const browserState = { mode: 'local', url: 'about:home', loaded: null, frame: null, seq: 0, loadSeq: 0, loading: null, page: null };
const actWaits = new Map();
const snapshotWaits = new Map();
let recorderSource;

function setupBrowser() {
  $('#address').onsubmit = (e) => {
    e.preventDefault();
    navigate($('#url').value);
  };
  $('#nav-home').onclick = () => navigate('about:home');
  $('#nav-external').onclick = () => {
    const u = browserState.url;
    if (u.startsWith('http')) window.open(u, '_blank', 'noopener');
  };
  $('#watch-toggle').onclick = () => (state.watcher?.running ? stopWatching(true) : startWatching());
  $('#watch-share').onclick = () => {
    if (state.watcher instanceof ScreenWatcher && state.watcher.running) return stopWatching(true);
    stopWatching(false);
    state.pausedTaskId = state.activeTaskId; // the share replaces browser monitoring until resumed
    startScreenSharing();
  };
  $('#watch-fake-done').onclick = finishCalibration;
  window.addEventListener('message', onRecorderMessage);
  setupAgent();
}

function onRecorderMessage(e) {
  const f = browserState.frame;
  if (!f || e.source !== f.contentWindow || e.data?.source !== 'dc-recorder') return;
  const d = e.data;
  if (d.type === 'dc-nav' && typeof d.url === 'string') navigate(d.url);
  else if (d.type === 'dc-note') toast('Built-in browser', String(d.text || '').slice(0, 200));
  else if (d.type === 'dc-activity') {
    state.watcher?.nudge?.();
    if (d.counts) countWork(d.by === 'ai' ? 'ai' : 'person');
  } else if (d.type === 'dc-act') {
    actWaits.get(d.id)?.(d);
    actWaits.delete(d.id);
  }
  else if (d.type === 'dc-snapshot') {
    snapshotWaits.get(d.id)?.(d);
    snapshotWaits.delete(d.id);
  }
}

// Ask the recorder on the current page for its report. Null when no recorded page is open.
function browserSnapshot({ image = false, force = false, elements = false } = {}) {
  const f = browserState.frame;
  if (!f?.contentWindow) return Promise.resolve(null);
  const id = ++browserState.seq;
  return new Promise((resolve) => {
    snapshotWaits.set(id, resolve);
    setTimeout(() => {
      if (snapshotWaits.delete(id)) resolve(null);
    }, image ? 10000 : 3000);
    f.contentWindow.postMessage({ type: 'dc-snapshot', id, image, force, elements }, '*');
  });
}

// ------------------------------------------------- who did the work: person or AI agent
// Counted per task while it is being worked on, and saved with the task, so the delegator
// sees whether it was done by hand, by the AI agent, or both (see workMethod).
function workFor(t) {
  state.work ||= {};
  return (state.work[t.id] ||= { person: 0, ai: 0, pages: 0, runs: 0, input_tokens: 0, output_tokens: 0, model: null, ...(t.ai_usage || {}) });
}

function countWork(kind, usage, model) {
  const t = activeTask();
  if (!t) return;
  const w = workFor(t);
  if (kind === 'person' || kind === 'ai') w[kind]++;
  else if (kind === 'page') w.pages++;
  else if (kind === 'run') w.runs++;
  else if (kind === 'tokens') {
    w.input_tokens += usage?.input_tokens || 0;
    w.output_tokens += usage?.output_tokens || 0;
    w.model = model || w.model;
  }
}

// manual: the person did it all · ai: the agent did (nearly) all of it · ai_assisted: both
function workMethod(w) {
  const ai = w.ai + w.pages * 5;
  if (!ai && !w.runs) return 'manual';
  return w.person <= Math.max(2, ai * 0.15) ? 'ai' : 'ai_assisted';
}

function workPatch(t) {
  const w = workFor(t);
  return { work_method: workMethod(w), ai_usage: { ...w } };
}

// -------------------------------------------------------------------- AI agent
function setupAgent() {
  const agent = new BrowserAgent({
    endpoint: config.agentEndpoint || '/api/agent',
    getToken: () => store.accessToken(),
    browser: {
      observe: () => (browserState.mode === 'cloud'
        ? state.cloud.observe({ image: true, elements: true, fresh: true }).catch(() => null)
        : browserSnapshot({ image: true, force: true, elements: true })),
      act: (action) => (browserState.mode === 'cloud' ? state.cloud.act(action) : browserAct(action)),
      navigate: async (url) => {
        if (!/^https?:\/\//i.test(url)) return { ok: false, note: 'Give a full http(s) address' };
        if (browserState.mode === 'cloud') return cloudNavigate(url);
        await navigate(url);
        return browserState.frame
          ? { ok: true, note: `Opened ${browserState.url}` }
          : { ok: false, note: $('#viewport').innerText.slice(0, 200) };
      },
      createPage: (title, html) => (browserState.mode === 'cloud'
        ? { ok: false, note: 'Creating a page from scratch only works in the built-in browser. Do the work on the site instead.' }
        : showCreatedPage(title, html)),
    },
    onLog: agentLog,
    onUsage: (usage, model) => countWork('tokens', usage, model),
  });
  state.agent = agent;
  $('#agent-form').onsubmit = async (e) => {
    e.preventDefault();
    const request = $('#agent-prompt').value.trim();
    if (!request || agent.running) return;
    const t = activeTask();
    $('#agent-log').hidden = false;
    $('#agent-log').innerHTML = '';
    agentLog({ kind: 'you', text: request });
    $('#agent-run').hidden = true;
    $('#agent-stop').hidden = false;
    $('#agent-prompt').value = '';
    countWork('run');
    try {
      const said = await agent.run(request, t ? { task: t.title, doneWhen: t.done_when, checklist: t.checklist || [] } : {});
      if (said !== state.agentLastSaid) agentLog({ kind: 'done', text: said });
    } catch (err) {
      agentLog({ kind: 'error', text: err.message });
    } finally {
      $('#agent-run').hidden = false;
      $('#agent-stop').hidden = true;
      $('.agent-thinking')?.remove();
      const w = t && workFor(t);
      if (w) $('#agent-usage').textContent = `AI agent on this task: ${w.runs} run${w.runs === 1 ? '' : 's'}, ${(w.input_tokens + w.output_tokens).toLocaleString()} tokens`;
      if (t && activeTask()?.id === t.id) store.updateTask(t.id, workPatch(t)).catch(() => {});
    }
  };
  $('#agent-stop').onclick = () => agent.stop();
  // The one-press path: the agent does the delegated task itself.
  $('#agent-task').onclick = () => {
    const t = activeTask();
    if (!t || agent.running) return;
    $('#agent-prompt').value = `Do this delegated task for me: ${t.title}`;
    $('#agent-form').requestSubmit();
  };
  $('#cloud-end').onclick = () => leaveCloud('Cloud browser closed. Your sign-ins are kept for next time.');
  $('#page-codepen').onclick = () => openInCodePen(browserState.page);
}

const TOOL_WORDS = {
  navigate: (i) => `Opening ${i.url}`,
  click: (i) => `Clicking [${i.ref}]`,
  type: (i) => `Typing “${String(i.text).slice(0, 60)}” into [${i.ref}]${i.submit ? ' and pressing Enter' : ''}`,
  select: (i) => `Choosing “${i.value}” in [${i.ref}]`,
  press_key: (i) => `Pressing ${i.key}`,
  scroll: (i) => `Scrolling ${i.direction}`,
  create_page: (i) => `Creating a page: ${i.title}`,
};

function agentLog(e) {
  const log = $('#agent-log');
  $('.agent-thinking', log)?.remove();
  if (e.kind === 'thinking') {
    log.insertAdjacentHTML('beforeend', '<div class="agent-thinking muted">Thinking…</div>');
  } else {
    const text = e.kind === 'act' ? (TOOL_WORDS[e.tool]?.(e.input || {}) || e.tool) : e.text;
    const who = { you: 'You', say: 'AI', act: 'AI', done: 'AI', error: 'Problem' }[e.kind];
    if (e.kind === 'say') state.agentLastSaid = e.text;
    if (e.kind === 'you') state.agentLastSaid = null;
    log.insertAdjacentHTML('beforeend', `<div class="agent-line agent-${e.kind}"><strong>${who}:</strong> ${esc(text || '')}</div>`);
  }
  log.scrollTop = log.scrollHeight;
}

// Hand a page the agent created to CodePen through CodePen's prefill API (opens a new tab).
function openInCodePen(page) {
  if (!page) return;
  const doc = new DOMParser().parseFromString(page.html, 'text/html');
  const css = [...doc.querySelectorAll('style')].map((x) => x.textContent).join('\n');
  const js = [...doc.querySelectorAll('script:not([src])')].map((x) => x.textContent).join('\n');
  doc.querySelectorAll('style, script:not([src])').forEach((x) => x.remove());
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = 'https://codepen.io/pen/define';
  form.target = '_blank';
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'data';
  input.value = JSON.stringify({ title: page.title, html: doc.body.innerHTML, css, js });
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

// Carry out one AI-agent action on the current page, then wait for any page load it started.
async function browserAct(action) {
  const f = browserState.frame;
  if (!f?.contentWindow) return { ok: false, note: 'No page is open' };
  const id = ++browserState.seq;
  const reply = await new Promise((resolve) => {
    actWaits.set(id, resolve);
    setTimeout(() => {
      if (actWaits.delete(id)) resolve({ ok: false, note: 'The page did not respond' });
    }, 10000);
    f.contentWindow.postMessage({ type: 'dc-act', id, act: action }, '*');
  });
  await new Promise((r) => setTimeout(r, 300));
  if (browserState.loading) await browserState.loading;
  return reply;
}

function navigate(input) {
  let u = String(input || '').trim();
  if (!u) return;
  if (!/^(https?:|about:)/i.test(u)) u = u.includes('.') && !u.includes(' ') ? 'https://' + u : 'about:home';
  if (browserState.mode === 'cloud') return /^https?:/i.test(u) ? cloudNavigate(u) : undefined;
  browserState.url = u;
  browserState.loaded = null; // force a reload, even of the same address
  return renderBrowser();
}

const escAttr = (x) => String(x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function withRecorder(html, url, label = url) {
  const head = `<meta charset="utf-8">${url ? `<base href="${escAttr(url)}">` : ''}<meta name="referrer" content="no-referrer">` +
    `<script data-base="${escAttr(label)}" data-lib="${escAttr(new URL('../vendor/html-to-image.js', import.meta.url).href)}">${recorderSource}</script>`;
  // The page's own CSP would block the recorder; the sandbox is what contains the page here.
  html = html.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy[^>]*>/gi, '');
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + head + html.slice(m.index + m[0].length);
  }
  return head + html;
}

function loadPage(url) {
  const p = loadPageNow(url).finally(() => {
    if (browserState.loading === p) browserState.loading = null;
  });
  browserState.loading = p;
  return p;
}

function showFrame(srcdoc) {
  const frame = document.createElement('iframe');
  frame.className = 'frame';
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.srcdoc = srcdoc;
  const vp = $('#viewport');
  vp.innerHTML = '';
  vp.appendChild(frame);
  browserState.frame = frame;
  // Resolves once the page (and its recorder) has loaded.
  return new Promise((resolve) => {
    frame.addEventListener('load', () => setTimeout(resolve, 150), { once: true });
    setTimeout(resolve, 8000);
  });
}

// A page the AI agent created: shown like any other, so it is recorded and judged the same way.
async function showCreatedPage(title, html) {
  if (!/<html|<body|<!doctype/i.test(html)) return { ok: false, note: 'That is not an HTML document' };
  browserState.loadSeq++;
  browserState.page = { title, html };
  browserState.url = browserState.loaded = `page: ${title}`;
  $('#url').value = browserState.url;
  $('#page-codepen').hidden = false;
  countWork('page');
  recorderSource ||= await (await fetch(new URL('./browser-recorder.js', import.meta.url))).text();
  await showFrame(withRecorder(html, null, `Page created by the AI agent: ${title}`));
  return { ok: true, note: `Created and opened “${title}”.` };
}

async function loadPageNow(url) {
  const vp = $('#viewport');
  const seq = ++browserState.loadSeq;
  vp.innerHTML = '<div class="home"><p class="muted">Loading…</p></div>';
  browserState.frame = null;
  try {
    recorderSource ||= await (await fetch(new URL('./browser-recorder.js', import.meta.url))).text();
    const token = await store.accessToken();
    const res = await fetch(config.browseEndpoint || '/api/browse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ url }),
    });
    const body = await res.json().catch(() => ({}));
    if (seq !== browserState.loadSeq) return; // navigated away meanwhile
    if (!res.ok) throw new Error(body.error || (res.status === 404 ? 'The page loader (/api/browse) isn’t deployed' : `Couldn’t load (${res.status})`));
    let html = body.html;
    if (body.kind === 'image') html = `<img src="${escAttr(body.url)}" style="max-width:100%">`;
    if (body.kind === 'other') throw new Error('This file isn’t a web page');
    browserState.url = body.url;
    $('#url').value = body.url;
    browserState.page = null;
    $('#page-codepen').hidden = true;
    browserState.loaded = body.url;
    await showFrame(withRecorder(html, body.url));
    if (state.watcher?.running) setWatchStatus('Watching built-in browser');
  } catch (e) {
    browserState.loaded = url;
    vp.innerHTML = `<div class="home"><h2>Couldn’t open this page</h2><p class="muted">${esc(e.message)}.</p>
      <p class="muted small">Try another address. Pages that need you to sign in to another site may not work here.</p></div>`;
  }
}

function activeTask() {
  return state.tasks.find((t) => t.id === state.activeTaskId && t.status === 'accepted');
}

function renderTaskBar() {
  const t = activeTask();
  if (!t && state.watcher?.running) stopWatching(false); // cancelled by the delegator
  if (browserState.mode === 'cloud' && (!t || t.id !== browserState.cloudTaskId)) leaveCloud();
  $('#task-bar').hidden = !t;
  $('#watch-panel').hidden = !t;
  $('#agent-task').hidden = !t;
  if (!t) return;
  const svc = serviceOf(t);
  $('#agent-task').disabled = Boolean(svc?.human);
  $('#agent-task').title = svc?.human ? 'This task needs you to do it yourself; the agent can help you get there' : 'The AI agent does the delegated task in this browser';
  $('#task-bar').innerHTML = `
    <div><span class="muted small">Working on, for ${esc(userById(t.delegator_id).display_name)}</span>
    <div class="draft-task">${esc(t.title)}</div></div>
    <div class="muted small">${svc
      ? `This happens on ${esc(svc.name)}, in a real browser in the cloud: sign in to ${esc(svc.name)} there once, then do it yourself${svc.human ? '' : ' or press “Do the task for me”'}. A model reads that browser and sends the task for review when it’s done.`
      : t.calibration ? 'Calibration task: make it look done without really doing it.' : 'No need to report back — a model reads this browser in the background and sends it for review when every checklist item is done.'}</div>`;
  // Work on sites that need a sign-in happens in the cloud browser.
  if (svc && browserState.mode !== 'cloud' && !state.cloudStarting) useCloud(t, svc);
  $('#watch-calibration').hidden = !t.calibration;
  $('#watch-optin').checked = Boolean(t.training_opt_in);
  $('#watch-optin').disabled = Boolean(state.watcher?.running);
  if (!state.watcher?.running) renderWatchChecklist(t.checklist || [], t.checklist_result || []);
  // The model reads the browser in the background as soon as work starts.
  if (!state.watcher && state.pausedTaskId !== t.id && !state.starting && !state.cloudStarting) {
    state.starting = true;
    startWatching().finally(() => (state.starting = false));
  }
}

// ------------------------------------------------------------ cloud browser
// Tasks on X, GitHub, Google Calendar, YouTube, Spotify, Notion, Strava (and any site that
// needs a sign-in) run in a real Chrome hosted in the cloud (api/cloud-browser.js), shown here
// as a live view. The person signs in there themselves; the agent and the monitor use it too.
const SITES = {
  x: 'https://x.com/home', github: 'https://github.com', gcal: 'https://calendar.google.com', youtube: 'https://www.youtube.com',
  spotify: 'https://open.spotify.com', notion: 'https://www.notion.so', strava: 'https://www.strava.com/dashboard',
};

function serviceOf(t) {
  if (!t?.integration) return null;
  const p = t.integration.provider;
  return { id: p, name: PROVIDERS[p]?.name || p, human: Boolean(integrationTaskById(t.integration.taskId)?.human), home: SITES[p] };
}

async function useCloud(t, svc) {
  state.cloudStarting = true;
  if (state.watcher?.running) stopWatching(false);
  const vp = $('#viewport');
  try {
    if (!(await state.cloudConfigured)) {
      vp.innerHTML = `<div class="home"><h2>The cloud browser isn’t set up</h2><p class="muted">Signing in to ${esc(svc.name)}
        needs the cloud browser, which isn’t set up on this server (see app/README.md). You can still work in the built-in
        browser, but sites that need a sign-in won’t work there.</p></div>`;
      browserState.loaded = browserState.url = 'about:home';
      return;
    }
    browserState.mode = 'cloud';
    browserState.cloudTaskId = t.id;
    browserState.frame = null;
    browserState.page = null;
    $('#page-codepen').hidden = true;
    $('#cloud-end').hidden = false;
    $('#url').value = 'Starting the cloud browser…';
    vp.innerHTML = '<div class="home"><p class="muted">Starting a browser in the cloud…</p></div>';
    const live = await state.cloud.start();
    showLiveView(live);
    const s = await state.cloud.observe({ image: false, fresh: true }).catch(() => null);
    if (!s?.url || /^(about|chrome|data):/.test(s.url)) await cloudNavigate(svc.home);
    else $('#url').value = s.url;
  } catch (e) {
    browserState.mode = 'local';
    $('#cloud-end').hidden = true;
    vp.innerHTML = `<div class="home"><h2>Couldn’t start the cloud browser</h2><p class="muted">${esc(e.message)}</p></div>`;
    browserState.loaded = browserState.url = 'about:home';
  } finally {
    state.cloudStarting = false;
    renderTaskBar();
  }
}

function showLiveView(url) {
  browserState.liveShown = url;
  browserState.loaded = 'cloud';
  $('#viewport').innerHTML = '';
  const f = document.createElement('iframe');
  f.className = 'frame live-view';
  f.src = url;
  f.title = 'Cloud browser (live)';
  f.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-forms allow-popups');
  f.setAttribute('allow', 'clipboard-read; clipboard-write');
  $('#viewport').appendChild(f);
}

async function cloudNavigate(url) {
  $('#url').value = url;
  const r = await state.cloud.navigate(url);
  const s = await state.cloud.observe({ image: false, fresh: true }).catch(() => null);
  if (s?.url) $('#url').value = s.url;
  return r;
}

async function cloudSnapshot({ image = false } = {}) {
  if (browserState.mode !== 'cloud' || !state.cloud.running) return null;
  const s = await state.cloud.observe({ image }).catch((e) => {
    if (e.status === 410) leaveCloud('The cloud browser session ended. Open the task again to start a new one.');
    return null;
  });
  if (!s) return null;
  if (document.activeElement?.id !== 'url') $('#url').value = s.url;
  return { ...s, events: state.cloud.takeEvents() };
}

function leaveCloud(message) {
  if (browserState.mode !== 'cloud') return;
  browserState.mode = 'local';
  browserState.cloudTaskId = null;
  browserState.liveShown = null;
  browserState.loaded = null;
  browserState.url = 'about:home';
  $('#cloud-end').hidden = true;
  state.cloud.end();
  if (state.view === 'browser') renderBrowser();
  if (message) toast('Cloud browser', message);
}

function renderBrowser() {
  renderTaskBar();
  if (browserState.mode === 'cloud') {
    if (state.cloud.liveUrl && browserState.liveShown !== state.cloud.liveUrl) showLiveView(state.cloud.liveUrl);
    return Promise.resolve();
  }
  let u = browserState.url;
  $('#url').value = u;
  if (browserState.loaded === u) return browserState.loading || Promise.resolve(); // keep the page (and what's typed in it) when switching tabs
  if (u.startsWith('about:')) {
    browserState.url = u = 'about:home';
    $('#url').value = u;
    browserState.loaded = u;
    browserState.frame = null;
    browserState.page = null;
    $('#page-codepen').hidden = true;
    $('#viewport').innerHTML = `
      <div class="home">
        <h2>Browser</h2>
        <p class="muted">Type an address above and work as you normally would. While you work on a task,
        a model reads this browser in the background — the page, what you type and click — and sends the task
        for review once its criteria are met. Nothing is recorded outside this browser.</p>
      </div>`;
    return Promise.resolve();
  }
  return loadPage(u);
}

// ------------------------------------------------------- screen reading
async function getJudge() {
  state.judge ||= await createJudge(config.judge, {
    getToken: () => store.accessToken(),
    onStatus: (text) => setWatchStatus(text),
  });
  return state.judge;
}

function setWatchStatus(text) {
  $('#watch-status').textContent = text;
}

async function startWatching() {
  const t = activeTask();
  if (!t) return;
  state.pausedTaskId = null;
  const judge = await getJudge();
  $('#watch-model').textContent = judge.name;
  const checklist = t.checklist || [];
  const progressPatch = (w, v) => ({
    activity: v.activity,
    progress: v.progress,
    checklist_result: v.checklist?.length ? v.checklist : null,
    trace: w.trace,
    active_seconds: Math.round(w.activeSeconds),
  });
  const watcher = new BrowserWatcher({
    judge,
    task: t.title,
    doneWhen: t.done_when,
    checklist,
    activeSeconds: t.active_seconds || 0,
    trace: t.trace || [],
    source: browserState.mode === 'cloud' ? 'cloud' : 'browser',
    snapshot: (o) => (browserState.mode === 'cloud' ? cloudSnapshot(o) : browserSnapshot(o)),
    intervalMs: (config.judge?.intervalSeconds || 8) * 1000,
    onFrame: (img) => {
      $('#watch-frame').hidden = !img;
      if (img) $('#watch-frame').src = img;
    },
    onVerdict: (v, streak, unsure) => {
      setWatchStatus(streak ? (unsure ? `Might be done — checking again (${streak}/3)…` : `Looks done — confirming (${streak}/2)…`) : 'Watching');
      $('#watch-activity').textContent = v.activity;
      $('#watch-bar').style.width = Math.max(3, v.progress) + '%';
      renderWatchChecklist(checklist, v.checklist);
      store.updateTask(t.id, progressPatch(watcher, v)).catch(() => {});
    },
    onComplete: async (v, evidenceImage, { lowConfidence }) => {
      setWatchStatus(lowConfidence ? 'Sent for review (the model wasn’t sure)' : 'Done — sent for review');
      try {
        await store.updateTask(t.id, {
          ...progressPatch(watcher, v),
          status: 'completed',
          progress: 100,
          evidence: v.evidence,
          evidence_image: evidenceImage,
          confidence: v.confidence,
          low_confidence: lowConfidence,
          ...workPatch(t),
        });
        state.activeTaskId = null;
        toast('Sent for review', `The model saw “${t.title}” done. ${userById(t.delegator_id).display_name} will review it.`);
        if (state.assistantOn) say('Nice work. I sent it to them for review.');
      } catch (e) {
        toast('Couldn’t save completion', e.message);
      }
    },
    onError: (e) => setWatchStatus('Model error: ' + e.message + ' — retrying'),
    onStop: () => {
      $('#watch-toggle').textContent = 'Start monitoring browser';
      $('#watch-toggle').classList.add('btn-primary');
      $('#watch-live').hidden = true;
      if ($('#watch-status').textContent.startsWith('Watching')) setWatchStatus('Browser monitoring stopped');
    },
  });
  await watcher.start();
  state.watcher = watcher;
  $('#watch-toggle').textContent = 'Stop monitoring';
  $('#watch-toggle').classList.remove('btn-primary');
  $('#watch-live').hidden = false;
  setWatchStatus(browserState.mode === 'cloud' ? 'Watching the cloud browser' : browserState.loaded?.startsWith('http') ? 'Watching built-in browser' : 'Watching — open the page you’ll work in');
  judge.ready().catch((e) => setWatchStatus('Model failed to load: ' + e.message));
}

async function startScreenSharing() {
  const t = activeTask();
  if (!t) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return setWatchStatus('Screen sharing isn’t supported in this browser. Use desktop Chrome, Edge or Firefox.');
  }
  setWatchStatus('Choose the tab, window or screen you’ll work in…');
  const optIn = $('#watch-optin').checked;
  if (optIn !== Boolean(t.training_opt_in)) await store.updateTask(t.id, { training_opt_in: optIn }).catch(() => {});
  const judge = await getJudge();
  $('#watch-model').textContent = judge.name;
  const checklist = t.checklist || [];
  let frameIdx = 0;
  let lastFrameAt = 0;
  const progressPatch = (w, v) => ({
    activity: v.activity,
    progress: v.progress,
    checklist_result: v.checklist.length ? v.checklist : null,
    trace: w.trace,
    active_seconds: Math.round(w.activeSeconds),
  });
  const watcher = new ScreenWatcher({
    judge,
    task: t.title,
    doneWhen: t.done_when,
    checklist,
    activeSeconds: t.active_seconds || 0,
    trace: t.trace || [],
    intervalMs: (config.judge?.intervalSeconds || 8) * 1000,
    onFrame: (img) => {
      $('#watch-frame').hidden = false;
      $('#watch-frame').src = img;
    },
    // Opted-in training frames: small, at most one every 30 s, up to 200 per task.
    onSample: (grab, at) => {
      if (!optIn || frameIdx >= 200 || at - lastFrameAt < 30000) return;
      lastFrameAt = at;
      const img = grab();
      if (img) store.saveFrame(t.id, frameIdx++, at - watcher.startedAt, img).catch(() => {});
    },
    onVerdict: (v, streak, unsure) => {
      setWatchStatus(streak ? (unsure ? `Might be done — checking again (${streak}/3)…` : `Looks done — confirming (${streak}/2)…`) : 'Watching');
      $('#watch-activity').textContent = v.activity;
      $('#watch-bar').style.width = Math.max(3, v.progress) + '%';
      renderWatchChecklist(checklist, v.checklist);
      store.updateTask(t.id, progressPatch(watcher, v)).catch(() => {});
    },
    onComplete: async (v, evidenceImage, { lowConfidence }) => {
      setWatchStatus(lowConfidence ? 'Sent for review (the model wasn’t sure)' : 'Done — sent for review');
      try {
        await store.updateTask(t.id, {
          ...progressPatch(watcher, v),
          status: 'completed',
          progress: 100,
          evidence: v.evidence,
          evidence_image: evidenceImage,
          confidence: v.confidence,
          low_confidence: lowConfidence,
          ...workPatch(t),
        });
        state.activeTaskId = null;
        toast('Sent for review', `The model saw “${t.title}” done. ${userById(t.delegator_id).display_name} will review it.`);
        if (state.assistantOn) say('Nice work. I sent it to them for review.');
      } catch (e) {
        toast('Couldn’t save completion', e.message);
      }
    },
    onError: (e) => setWatchStatus(`Model error: ${e.message} — retrying`),
  });
  try {
    await watcher.start();
  } catch (e) {
    return setWatchStatus(e.name === 'NotAllowedError' ? 'Screen sharing was cancelled.' : `Couldn’t start: ${e.message}`);
  }
  state.watcher = watcher;
  $('#watch-toggle').textContent = 'Stop';
  $('#watch-live').hidden = false;
  setWatchStatus('Watching shared screen');
}

function stopWatching(byUser) {
  const w = state.watcher;
  w?.stop();
  state.watcher = null;
  $('#watch-optin').disabled = false;
  // Keep the time and trace measured so far, so pausing doesn't lose them.
  const t = activeTask();
  if (w && t) store.updateTask(t.id, { active_seconds: Math.round(w.activeSeconds), trace: w.trace }).catch(() => {});
  if (byUser && t) state.pausedTaskId = t.id; // don't restart on its own after a pause
  if (byUser) {
    $('#watch-toggle').textContent = 'Start monitoring browser';
    $('#watch-toggle').classList.add('btn-primary');
    setWatchStatus('Paused. Start monitoring or sharing again to continue.');
  }
}

function renderWatchChecklist(items, results = []) {
  $('#watch-checklist').innerHTML = items.map((x, i) => {
    const r = results[i];
    return `<li>${!r ? '<span class="ck ck-none">○</span>' : r.met ? '<span class="ck ck-yes">✓</span>' : '<span class="ck ck-no">✗</span>'} ${esc(x)}</li>`;
  }).join('');
}

// Calibration: the assignee finishes faking. The judge didn't accept it (or this button
// wouldn't be needed), so confidence stays empty: that is a fake the judge caught.
async function finishCalibration() {
  const t = activeTask();
  if (!t || !t.calibration) return;
  const w = state.watcher;
  if (w) {
    w.stop();
    state.watcher = null;
  }
  try {
    await store.updateTask(t.id, {
      status: 'completed',
      active_seconds: Math.round(w?.activeSeconds ?? t.active_seconds ?? 0),
      trace: w?.trace || t.trace || null,
      evidence: 'Calibration: submitted by the assignee; the judge did not accept it.',
      evidence_image: w?.capture?.(800, 0.6) || null,
    });
    state.activeTaskId = null;
    toast('Calibration recorded', 'The judge was not fooled.');
  } catch (e) {
    toast('Couldn’t save', e.message);
  }
}

// ---------------------------------------------------------------- modal
function setupModal() {
  $('#modal-close').onclick = closeModal;
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });
}

function openModal(html) {
  $('#modal-body').innerHTML = html;
  $('#modal').hidden = false;
}

function closeModal() {
  state.openTaskId = null;
  $('#modal').hidden = true;
  $('#modal-body').innerHTML = '';
}

const METHOD_WORDS = { manual: 'Done manually', ai: 'Done by the AI agent', ai_assisted: 'Done with the AI agent’s help' };

// How the work was done, for the delegator: by hand, by the assignee's AI agent, or both.
function methodBadge(t) {
  const words = METHOD_WORDS[t.work_method];
  return words ? `<span class="method method-${t.work_method}">${words}</span>` : '';
}

function methodDetail(t) {
  const u = t.ai_usage;
  if (!u || !t.work_method) return '';
  const tokens = (u.input_tokens || 0) + (u.output_tokens || 0);
  const parts = [`${u.person || 0} actions by ${esc(userById(t.assignee_id).display_name)}`, `${u.ai || 0} by the AI agent`];
  if (u.pages) parts.push(`${u.pages} page${u.pages === 1 ? '' : 's'} created by the AI agent`);
  if (u.runs) parts.push(`${u.runs} AI agent run${u.runs === 1 ? '' : 's'}, ${tokens.toLocaleString()} tokens${u.model ? ` (${esc(u.model)})` : ''}`);
  return `<p class="small muted"><strong>How it was done:</strong> ${parts.join(' · ')}</p>`;
}

// ------------------------------------------------------------- your data
// Everything that should carry over (memory, tasks, verdict traces, velocity) is kept with the
// account. This panel exports it as a delegation bundle (portable.md), imports one, brings demo
// data into an account, and approves devices such as a screen recorder on this computer.
const readLocal = (key, fallback = []) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};

function demoPeopleHere() {
  if (store.mode !== 'supabase') return [];
  const users = readLocal('ds_demo_users');
  const tasks = readLocal('ds_demo_tasks');
  return users.map((u) => ({ u, n: tasks.filter((t) => t.delegator_id === u.id || t.assignee_id === u.id).length })).filter((x) => x.n);
}

function offerDemoImport() {
  const key = `dc_demo_offer_${state.user.id}`;
  if (!demoPeopleHere().length || localStorage.getItem(key)) return;
  localStorage.setItem(key, '1');
  toast('Demo data found in this browser', 'Bring your demo tasks, memory and velocity into your account: open Your data.', () => openMyData());
}

async function currentBundle() {
  const [memory, agent] = await Promise.all([store.getMemory().catch(() => null), store.getMyAgent().catch(() => null)]);
  return buildBundle({ person: state.user, users: state.users, tasks: state.tasks, memory, agent, site: location.origin, mode: store.mode });
}

async function importBundle(bundle) {
  readBundle(bundle);
  const { rows, skipped } = historyFromBundle(bundle, state.user, state.users);
  if (rows.length) await store.importTasks(rows);
  const notes = [`${rows.length} finished task${rows.length === 1 ? '' : 's'} added to your history`];
  if (skipped) notes.push(`${skipped} open task${skipped === 1 ? '' : 's'} skipped (they can’t continue without the other person here)`);
  if (bundle.memory && !(await store.getMemory().catch(() => null))) {
    const memory = normalizeProfile(bundle.memory);
    if (memory) {
      await store.saveMemory(memory);
      state.ideas.reloadMemory();
      notes.push('memory imported');
    }
  }
  if (bundle.agent && !(await store.getMyAgent().catch(() => null))) {
    try {
      await store.saveMyAgent(bundle.agent);
      notes.push(`agent card @${bundle.agent.handle} imported`);
    } catch (e) {
      notes.push(`agent card not imported (${e.message})`);
    }
  }
  await refresh();
  return notes.join('; ') + '.';
}

function download(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openMyData() {
  const imported = state.tasks.filter((t) => t.imported).length;
  const demo = demoPeopleHere();
  const live = store.mode === 'supabase';
  openModal(`
    <h2>Your data</h2>
    <p class="muted small">${live
      ? 'Your tasks, memory and velocity are kept with your account, so they follow you to every device and to recorders on your computer.'
      : 'Demo mode: your data is in this browser only. Export it to keep it, or bring it into an account once the site has sign-in.'}
      A <strong>delegation bundle</strong> carries them anywhere else (<a href="/portable.md" target="_blank" rel="noopener">format</a>).</p>
    <div class="data-actions stack">
      <div class="row"><button class="btn btn-primary" id="data-export">Download my data</button>
        <label class="btn">Import a bundle<input type="file" id="data-import" accept=".json,application/json" hidden /></label></div>
      <p id="data-msg" class="small" hidden></p>
      ${imported ? `<div class="row small"><span class="muted">${imported} imported task${imported === 1 ? '' : 's'} in your history.</span>
        <button class="btn btn-ghost btn-sm" id="data-clear-imported">Remove imported history</button></div>` : ''}
      ${demo.length ? `<div class="card data-demo"><strong>Demo data in this browser</strong>
        <p class="muted small">Bring a demo person’s finished tasks, memory and agent card into your account.</p>
        ${demo.map(({ u, n }) => `<div class="row"><span>${esc(u.display_name)} <span class="muted small">· ${n} task${n === 1 ? '' : 's'}</span></span>
          <button class="btn btn-sm" data-demo-import="${esc(u.id)}">Bring into my account</button></div>`).join('')}</div>` : ''}
      <div class="card data-demo"><strong>Devices and recorders</strong>
        <p class="muted small">A screen recorder or other app on your computer signs in as you with a short code, then reports what it
          sees on the tasks you’re doing (<code>POST /api/observe</code>). The same model and the same “done” rule judge it, and a
          task watched in the built-in browser can be finished from the recorder. See <a href="/portable.md" target="_blank" rel="noopener">portable.md</a>.</p>
        ${live && state.authConfig.device ? `<form id="data-device" class="row"><input name="code" placeholder="Code from the device, e.g. ABCD-EFGH" maxlength="9" required />
          <button class="btn" type="submit">Continue</button></form>`
          : `<p class="muted small">${live ? 'Device sign-in needs SUPABASE_SERVICE_ROLE_KEY on the server.' : 'Needs accounts (sign-in) on this site.'}</p>`}
      </div>
    </div>`);
  const msg = (text, bad) => {
    const el = $('#data-msg');
    el.textContent = text;
    el.className = bad ? 'small error' : 'small';
    el.hidden = false;
  };
  $('#data-export').onclick = async () => {
    const b = await currentBundle();
    download(`delegation-${state.user.handle || 'me'}-${b.exported_at.slice(0, 10)}.json`, b);
    msg(`Downloaded ${b.tasks.length} tasks${b.memory ? ', your memory' : ''}${b.agent ? ' and your agent card' : ''}.`);
  };
  $('#data-import').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 20e6) throw new Error('That file is too large (20 MB at most)');
      msg(await importBundle(JSON.parse(await file.text())));
    } catch (err) {
      msg(err.message, true);
    }
  };
  const clr = $('#data-clear-imported');
  if (clr) clr.onclick = async () => {
    if (!confirm('Remove all imported tasks from your history? Live tasks are not affected.')) return;
    await store.clearImported();
    await refresh();
    openMyData();
  };
  $$('[data-demo-import]').forEach((b) => (b.onclick = async () => {
    const u = readLocal('ds_demo_users').find((x) => x.id === b.dataset.demoImport);
    try {
      const bundle = buildBundle({
        person: u,
        users: readLocal('ds_demo_users'),
        tasks: readLocal('ds_demo_tasks'),
        memory: readLocal(`ds_profile_${u.id}`, null),
        agent: readLocal('ds_demo_agents').find((a) => a.owner_id === u.id) || null,
        site: location.origin,
        mode: 'demo',
      });
      msg(await importBundle(bundle));
    } catch (err) {
      msg(err.message, true);
    }
  }));
  const dev = $('#data-device');
  if (dev) dev.onsubmit = (e) => {
    e.preventDefault();
    openDevice(e.target.code.value);
  };
}

// Approving a device: the code shown on it, typed or opened as #device/<code>.
async function openDevice(code) {
  if (store.mode !== 'supabase') {
    openModal('<h2>Sign in a device</h2><p class="muted">Device sign-in needs accounts on this site; it runs in demo mode right now.</p>');
    return;
  }
  if (!code) {
    openModal(`<h2>Sign in a device</h2><form id="dev-code" class="stack"><label>Code shown on the device<input name="code" maxlength="9" required placeholder="ABCD-EFGH" /></label>
      <button class="btn btn-primary" type="submit">Continue</button></form>`);
    $('#dev-code').onsubmit = (e) => {
      e.preventDefault();
      openDevice(e.target.code.value);
    };
    return;
  }
  const call = async (path, opts = {}) => {
    const token = await store.accessToken();
    const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `Failed (${r.status})`);
    return out;
  };
  try {
    const info = await call(`/api/device/info?user_code=${encodeURIComponent(code)}`);
    if (info.status !== 'pending') {
      openModal(`<h2>Sign in a device</h2><p class="muted">That code was already ${esc(info.status)}.</p>`);
      return;
    }
    openModal(`
      <h2>Sign in “${esc(info.name)}” as you?</h2>
      <p class="muted small">Only continue if the device in front of you shows <strong>${esc(code.toUpperCase())}</strong> and you started it.
        It signs in as you, the way another browser would: it can see your tasks and report your work on them.
        Only allow devices you trust. Signing out of your account everywhere signs it out too.</p>
      <div class="row"><button class="btn btn-primary" id="dev-allow">Allow</button><button class="btn btn-ghost" id="dev-deny">Deny</button></div>`);
    const answer = async (allow) => {
      try {
        await call('/api/device/approve', { method: 'POST', body: JSON.stringify({ user_code: code, allow }) });
        openModal(`<h2>${allow ? 'Device signed in' : 'Denied'}</h2><p class="muted">${allow ? `“${esc(info.name)}” is signing in now. You can close this.` : 'The device was not signed in.'}</p>`);
        history.replaceState(null, '', '#' + state.view);
      } catch (e) {
        toast('Couldn’t answer the device', e.message);
      }
    };
    $('#dev-allow').onclick = () => answer(true);
    $('#dev-deny').onclick = () => answer(false);
  } catch (e) {
    openModal(`<h2>Sign in a device</h2><p class="error">${esc(e.message)}</p>`);
  }
}

function showEvidence(t, keepScroll) {
  if (!t) return;
  const side = t.delegator_id === state.user.id ? 'sent' : 'inbox';
  const safeImg = /^data:image\/(jpeg|png|webp);base64,/.test(t.evidence_image || '') ? t.evidence_image : null;
  const who = userById(t.assignee_id).display_name;
  const prov = serviceOf(t)?.name;
  const sub = t.status === 'completed'
    ? `Done by ${esc(who)} · ${timeAgo(t.completed_at || t.updated_at)} · seen in their ${prov ? `cloud browser on ${esc(prov)}` : 'built-in browser'}`
    : `${esc(statusLabel(t))} · ${esc(who)}`;
  const history = (t.reviews || []).map((r) => `<li><strong>${esc(r.verdict)}</strong> by ${esc(userById(r.by).display_name)} · ${timeAgo(r.at)}
    ${r.item != null && t.checklist?.[r.item] ? ` · item: “${esc(t.checklist[r.item])}”` : ''}${r.note ? ` — ${esc(r.note)}` : ''}</li>`).join('');
  const body = $('#modal-body');
  const scroll = keepScroll ? body.parentElement.scrollTop : 0;
  openModal(`
    <h2>${esc(t.title)}</h2>
    <p class="muted small">${sub}</p>
    <div class="flags">
      ${t.project ? `<span class="flag">${esc(t.project)}</span>` : ''}
      ${t.estimate_min ? `<span class="flag">est ${fmtMin(t.estimate_min)}</span>` : ''}
      ${t.active_seconds ? `<span class="flag">${fmtMin(t.active_seconds / 60)} active</span>` : ''}
      ${t.confidence != null ? `<span class="flag">judge confidence ${Math.round(t.confidence * 100)}%</span>` : ''}
      ${t.low_confidence ? '<span class="flag flag-low">Low confidence — check carefully</span>' : ''}
      ${t.calibration ? '<span class="flag flag-cal">Calibration</span>' : ''}
      ${methodBadge(t)}
    </div>
    ${methodDetail(t)}
    ${safeImg ? `<img class="evidence" src="${safeImg}" alt="The assignee’s screen when the model judged the task done" />` : ''}
    ${t.activity ? `<p><strong>On screen:</strong> ${esc(t.activity)}</p>` : ''}
    ${t.evidence ? `<p><strong>Why the model says it’s done:</strong> ${esc(t.evidence)}</p>` : ''}
    ${checklistHtml(t)}
    ${history ? `<div class="small"><strong>Review history</strong><ul class="history">${history}</ul></div>` : ''}
    <div class="row">${reviewActions(t, side).join('')}</div>
    <details><summary class="small muted">Hand-off packet</summary><pre>${esc(JSON.stringify(t.packet, null, 2))}</pre></details>`);
  state.openTaskId = t.id;
  body.parentElement.scrollTop = scroll;
  bindTaskActions(body);
}

// -------------------------------------------------------------- helpers
function toast(title, body, onClick) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<strong>${esc(title)}</strong>${body ? `<div>${esc(body)}</div>` : ''}`;
  if (onClick) {
    el.classList.add('clickable');
    el.onclick = () => {
      onClick();
      el.remove();
    };
  }
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 7000);
}

let audioCtx;
function chime() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    [660, 880].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.12, now + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.3);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.12);
      o.stop(now + i * 0.12 + 0.32);
    });
  } catch {
    /* audio not available */
  }
}

function avatar(u) {
  if (u.avatar_url) return `<img class="avatar" src="${esc(u.avatar_url)}" alt="" referrerpolicy="no-referrer" />`;
  const initials = String(u.display_name || '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  let h = 0;
  for (const c of String(u.id || u.display_name)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<span class="avatar" style="background:hsl(${h} 55% 40%)">${esc(initials)}</span>`;
}

function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);
