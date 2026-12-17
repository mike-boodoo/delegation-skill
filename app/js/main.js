import { createStore } from './store.js';
import { parseDelegation, parseYesNo, buildPacket } from './intent.js';
import { Listener, speak, speechSupported } from './voice.js';
import { createJudge } from './judge.js';
import { BrowserWatcher, ScreenWatcher } from './watcher.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const store = createStore(window.DELEGATION_CONFIG);
const state = {
  user: null,
  users: [],
  tasks: [],
  seen: null,          // Map(taskId -> status) from the previous refresh, for notifications
  view: 'assistant',
  draft: null,         // { assignee, task, transcript } waiting for "send" / "cancel"
  assistantOn: false,
  activeTaskId: null,  // task being worked on in the browser
  watcher: null,       // ScreenWatcher while the assignee's screen is being read
  judge: null,
};
const config = window.DELEGATION_CONFIG || {};

// ------------------------------------------------------------------ boot
boot().catch((err) => {
  console.error(err);
  showAuth();
  authError(err.message || String(err));
});

async function boot() {
  const user = await store.init();
  if (!user) return showAuth();
  state.user = user;
  showApp();
  store.onChange(refresh);
  await refresh();
  const fromHash = location.hash.slice(1);
  switchView(['assistant', 'inbox', 'sent', 'browser'].includes(fromHash) ? fromHash : 'assistant');
}

function showAuth() {
  $('#auth').hidden = false;
  if (store.mode === 'supabase') {
    $('#auth-oauth').hidden = false;
    $$('[data-provider]').forEach((b) =>
      b.addEventListener('click', () => store.signIn(b.dataset.provider).catch((e) => authError(e.message))));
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
  $$('.tab').forEach((t) => (t.onclick = () => switchView(t.dataset.view)));
  setupAssistant();
  setupBrowser();
  setupModal();
}

function switchView(view) {
  state.view = view;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => (v.hidden = v.dataset.view !== view));
  history.replaceState(null, '', '#' + view);
  if (view === 'browser') renderBrowser();
}

// --------------------------------------------------------------- data
async function refresh() {
  const [users, tasks] = await Promise.all([store.listUsers(), store.listTasks()]);
  state.users = users;
  state.tasks = tasks;
  notifyChanges(tasks);
  renderPeople();
  renderInbox();
  renderSent();
  if (state.view === 'browser') renderTaskBar();
}

const userById = (id) => state.users.find((u) => u.id === id) || { display_name: 'Someone', handle: '?' };

function notifyChanges(tasks) {
  const prev = state.seen;
  state.seen = new Map(tasks.map((t) => [t.id, t.status]));
  if (!prev) return; // first load: nothing is "new"
  const me = state.user.id;
  for (const t of tasks) {
    const before = prev.get(t.id);
    if (before === t.status) continue;
    if (t.assignee_id === me && !before && t.status === 'pending') {
      const from = userById(t.delegator_id).display_name;
      notify(`New task from ${from}`, t.title, `${from} wants you to ${lowerFirst(t.title)}.`, 'inbox');
    } else if (t.delegator_id === me && before) {
      const who = userById(t.assignee_id).display_name;
      if (t.status === 'accepted') notify(`${who} accepted`, t.title, `${who} accepted: ${t.title}.`, 'sent');
      if (t.status === 'declined') notify(`${who} declined`, t.title, `${who} declined: ${t.title}.`, 'sent');
      if (t.status === 'completed') notify(`✅ ${who} finished`, t.title, `${who} finished: ${t.title}.`, 'sent', t.id);
    } else if (t.assignee_id === me && t.status === 'cancelled') {
      notify('Task cancelled', t.title, null, 'inbox');
    }
  }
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
  state.draft = draft;
  const first = draft.assignee.display_name;
  assistantSays(`Send “${draft.task}” to ${first}? Say “send” or “cancel”.`);
  const el = $('#draft');
  el.hidden = false;
  el.innerHTML = `
    <div class="draft-head">
      ${avatar(draft.assignee)}
      <div><div class="muted small">Delegate to ${esc(draft.assignee.display_name)}</div>
      <div class="draft-task">${esc(draft.task)}</div></div>
    </div>
    <div class="muted small">${esc(draft.assignee.display_name.split(' ')[0])} will confirm or decline. While they work, the assistant reads their screen and tells you when it’s done.</div>
    <div class="row">
      <button class="btn btn-primary" id="draft-send">Send</button>
      <button class="btn btn-ghost" id="draft-cancel">Cancel</button>
    </div>`;
  $('#draft-send').onclick = sendDraft;
  $('#draft-cancel').onclick = cancelDraft;
}

async function sendDraft() {
  const d = state.draft;
  if (!d) return;
  state.draft = null;
  $('#draft').hidden = true;
  const id = store.newId();
  try {
    await store.createTask({
      id,
      assignee_id: d.assignee.id,
      title: d.task,
      transcript: d.transcript,
      packet: buildPacket({ id, task: d.task, delegator: state.user, assignee: d.assignee, transcript: d.transcript }),
    });
    assistantSays(`Sent. I’ll let you know when ${d.assignee.display_name.split(' ')[0]} responds.`);
  } catch (e) {
    assistantSays('That didn’t go through: ' + e.message);
  }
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

function taskCard(t, side) {
  const other = userById(side === 'inbox' ? t.delegator_id : t.assignee_id);
  const actions = [];
  if (side === 'inbox') {
    if (t.status === 'pending') {
      actions.push(`<button class="btn btn-primary" data-act="accept" data-id="${t.id}">Accept</button>`);
      actions.push(`<button class="btn btn-ghost" data-act="decline" data-id="${t.id}">Decline</button>`);
    }
    if (t.status === 'accepted') {
      actions.push(`<button class="btn btn-primary" data-act="work" data-id="${t.id}">Open browser &amp; start</button>`);
    }
  } else if (t.status === 'pending' || t.status === 'accepted') {
    actions.push(`<button class="btn btn-ghost" data-act="cancel" data-id="${t.id}">Cancel</button>`);
  }
  if (t.status === 'completed') {
    actions.push(`<button class="btn btn-primary" data-act="evidence" data-id="${t.id}">See what the model saw</button>`);
  }
  const live = t.status === 'accepted' && t.activity;
  return `
    <article class="card task status-${t.status}">
      <div class="task-head">
        ${avatar(other)}
        <div class="grow">
          <div class="muted small">${side === 'inbox' ? 'From' : 'To'} ${esc(other.display_name)} · ${timeAgo(t.created_at)}</div>
          <h3>${esc(t.title)}</h3>
        </div>
        <span class="status">${STATUS[t.status] || esc(t.status)}</span>
      </div>
      ${t.transcript ? `<blockquote>“${esc(t.transcript)}”</blockquote>` : ''}
      ${live ? `
        <div class="live">
          <div class="small"><span class="dot"></span> ${esc(t.activity)}</div>
          <div class="bar"><span style="width:${Math.max(3, t.progress || 0)}%"></span></div>
        </div>` : ''}
      ${t.status === 'completed' && t.evidence ? `<div class="small muted">Model: ${esc(t.evidence)}</div>` : ''}
      <div class="row">${actions.join('')}</div>
    </article>`;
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
    }
  } catch (e) {
    toast('Something went wrong', e.message);
  }
}

function startWork(t) {
  state.activeTaskId = t.id;
  switchView('browser');
}

// -------------------------------------------------------------- browser
const browserState = { url: 'about:home' };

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
  $('#watch-share').onclick = () => (state.watcher?.running ? stopWatching(true) : startScreenSharing());
}

function navigate(input) {
  let u = String(input || '').trim();
  if (!u) return;
  if (!/^(https?:|about:)/i.test(u)) u = u.includes('.') && !u.includes(' ') ? 'https://' + u : 'about:home';
  browserState.url = u;
  renderBrowser();
}

function activeTask() {
  return state.tasks.find((t) => t.id === state.activeTaskId && t.status === 'accepted');
}

function renderTaskBar() {
  const t = activeTask();
  if (!t && state.watcher?.running) stopWatching(false); // cancelled by the delegator
  $('#task-bar').hidden = !t;
  $('#watch-panel').hidden = !t;
  if (!t) return;
  $('#task-bar').innerHTML = `
    <div><span class="muted small">Working on, for ${esc(userById(t.delegator_id).display_name)}</span>
    <div class="draft-task">${esc(t.title)}</div></div>
    <div class="muted small">No need to report back — the model watches your screen and completes the task when it sees it done.</div>`;
}

function renderBrowser() {
  renderTaskBar();
  const u = browserState.url;
  $('#url').value = u;
  const vp = $('#viewport');

  if (u === 'about:home') {
    vp.innerHTML = `
      <div class="home">
        <h2>Browser</h2>
        <p class="muted">Type an address above and work as you normally would. If a site refuses to load inside this page,
        open it in its own tab with ↗ and share that tab instead when you start sharing.</p>
      </div>`;
    return;
  }

  vp.innerHTML = `
    <iframe class="frame" src="${esc(u)}" referrerpolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"></iframe>
    <div class="frame-note small muted">Blank page? The site doesn’t allow embedding — open it with ↗ and share that tab.</div>`;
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
  const frame = $('#viewport iframe');
  if (!frame) return setWatchStatus('Open a page in the built-in browser first.');
  const judge = await getJudge();
  $('#watch-model').textContent = judge.name;
  const watcher = new BrowserWatcher({
    judge,
    task: t.title,
    browser: frame,
    intervalMs: (config.judge?.intervalSeconds || 8) * 1000,
    onFrame: (img, text) => {
      $('#watch-activity').textContent = text?.slice(0, 500) || '';
    },
    onVerdict: (v, streak) => {
      setWatchStatus(streak ? `Looks done — confirming (${streak}/2)…` : 'Watching');
      $('#watch-activity').textContent = v.activity;
      $('#watch-bar').style.width = Math.max(3, v.progress) + '%';
      store.updateTask(t.id, { activity: v.activity, progress: v.progress }).catch(() => {});
    },
    onComplete: async (v, evidenceImage) => {
      setWatchStatus('Task complete');
      try {
        await store.updateTask(t.id, {
          status: 'completed',
          activity: v.activity,
          progress: 100,
          evidence: v.evidence,
          evidence_image: evidenceImage,
        });
        state.activeTaskId = null;
        toast('Task complete', `The model saw “${t.title}” finished. ${userById(t.delegator_id).display_name} has been notified.`);
        if (state.assistantOn) say('Nice work. I let them know it’s done.');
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
  setWatchStatus('Watching built-in browser');
  judge.ready().catch((e) => setWatchStatus('Model failed to load: ' + e.message));
}

async function startScreenSharing() {
  const t = activeTask();
  if (!t) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return setWatchStatus('Screen sharing isn’t supported in this browser. Use desktop Chrome, Edge or Firefox.');
  }
  setWatchStatus('Choose the tab, window or screen you’ll work in…');
  const judge = await getJudge();
  $('#watch-model').textContent = judge.name;
  const watcher = new ScreenWatcher({
    judge,
    task: t.title,
    intervalMs: (config.judge?.intervalSeconds || 8) * 1000,
    onFrame: (img) => ($('#watch-frame').src = img),
    onVerdict: (v, streak) => {
      setWatchStatus(streak ? `Looks done — confirming (${streak}/2)…` : 'Watching');
      $('#watch-activity').textContent = v.activity;
      $('#watch-bar').style.width = Math.max(3, v.progress) + '%';
      store.updateTask(t.id, { activity: v.activity, progress: v.progress }).catch(() => {});
    },
    onComplete: async (v, evidenceImage) => {
      setWatchStatus('Task complete');
      try {
        await store.updateTask(t.id, {
          status: 'completed',
          activity: v.activity,
          progress: 100,
          evidence: v.evidence,
          evidence_image: evidenceImage,
        });
        state.activeTaskId = null;
        toast('Task complete', `The model saw “${t.title}” finished.`);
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
  state.watcher?.stop();
  state.watcher = null;
  if (byUser) {
    $('#watch-toggle').textContent = 'Start monitoring browser';
    $('#watch-toggle').classList.add('btn-primary');
    setWatchStatus('Paused. Start monitoring or sharing again to continue.');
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
  $('#modal').hidden = true;
  $('#modal-body').innerHTML = '';
}

function showEvidence(t) {
  if (!t) return;
  const safeImg = /^data:image\/(jpeg|png|webp);base64,/.test(t.evidence_image || '') ? t.evidence_image : null;
  openModal(`
    <h2>${esc(t.title)}</h2>
    <p class="muted small">Done by ${esc(userById(t.assignee_id).display_name)} · ${timeAgo(t.updated_at)} · verified from their screen</p>
    ${safeImg ? `<img class="evidence" src="${safeImg}" alt="The assignee’s screen when the model judged the task done" />` : ''}
    ${t.activity ? `<p><strong>On screen:</strong> ${esc(t.activity)}</p>` : ''}
    ${t.evidence ? `<p><strong>Why the model says it’s done:</strong> ${esc(t.evidence)}</p>` : ''}
    <details><summary class="small muted">Hand-off packet</summary><pre>${esc(JSON.stringify(t.packet, null, 2))}</pre></details>`);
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
