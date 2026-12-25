// Background worker.
//
// Watching: while the person works on a task, every ~20 seconds it reads the tab they are in
// (its text, recent clicks and typing, never private fields) and captures what it shows, and
// sends both to the site (/api/observe). Work an AI agent does for them counts too: tabs a
// debugger is attached to (how Claude in Chrome drives a tab; needs the optional "debugger"
// permission) are read as well, even in the background, and actions there or in any tab the
// person couldn't have acted in are marked [Agent], so the task records who did it. The site's model judges it with the same rule as the
// app's built-in browser; when it sees the task done, the task goes to the delegator for review.
// Nothing is read or captured unless a task is being watched or the person turned recording on.
//
// Recording (arbitrary velocity, off unless the person turns it on): see lib/recorder.js.
//
// Also: checks tasks every minute for notifications ("new task from…", "done, review it",
// "approved") and keeps the toolbar badge (tasks waiting for you).

import { api, me, myTasks, session } from './lib/api.js';
import { activeTab, read, screenshot } from './lib/tab.js';
import * as rec from './lib/recorder.js';

const WATCH_EVERY_MS = 20000;
const RECHECK_IDLE_MS = 90000;

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// On install, update and start: the alarms, and the recorder back in every open tab if it's on.
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('poll', { periodInMinutes: 1 });
  chrome.alarms.create('watch', { periodInMinutes: 0.5 });
  rec.recording().then((on) => on && rec.refresh()).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('poll', { periodInMinutes: 1 });
  chrome.alarms.create('watch', { periodInMinutes: 0.5 });
  rec.recording().then((on) => on && rec.refresh()).catch(() => {});
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'poll') poll().catch(() => {});
  if (a.name === 'watch') {
    tick().catch(() => {});
    rec.tick().then(setBadge).catch(() => {});
  }
});

// A page finished loading while watching: install the activity log there and check soon.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.active) return;
  const w = await getWatch();
  if (!w && !(await rec.recording())) return;
  await read(tabId, { drain: false });
  setTimeout(() => rec.tick().catch(() => {}), 2000); // note the page soon after it loads
  if (!w) return;
  setTimeout(() => tick().catch(() => {}), 3000);
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if ((await getWatch()) || (await rec.recording())) read(tabId, { drain: false }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'watch-start') return startWatch(msg.task);
    if (msg.type === 'watch-stop') return stopWatch('Stopped');
    if (msg.type === 'watch-nudge') return tick({ force: msg.force });
    if (msg.type === 'watch-get') return getWatch();
    if (msg.type === 'poll') return poll();
    if (msg.type === 'agent-events') return countAgent(msg.n || 0);
    if (msg.type === 'rec-get') return rec.status();
    if (msg.type === 'rec-set') return rec.configure(msg).then(async (st) => (await setBadge(), st));
    if (msg.type === 'rec-note') return rec.note().then(() => true);
    if (msg.type === 'rec-tick') return rec.tick().then(rec.status);
    if (msg.type === 'rec-refresh') return rec.refresh();
    if (msg.type === 'rec-flush') return rec.tick({ flush: true }).then(rec.status);
    if (msg.type === 'arb-remove') return rec.setRemoved(msg.id, msg.removed !== false);
    if (msg.type === 'arb-sync') return rec.sync();
    if (msg.type === 'arb-clear') return rec.clearAll();
    return null;
  })().then(reply, (e) => reply({ error: e.message }));
  return true;
});

// ------------------------------------------------------------------ watching
const getWatch = async () => (await chrome.storage.local.get('watch')).watch || null;
const setWatch = (w) => (w ? chrome.storage.local.set({ watch: w }) : chrome.storage.local.remove('watch'));

async function startWatch(task) {
  const w = {
    taskId: task.id,
    title: task.title,
    startedAt: Date.now(),
    lastAt: Date.now(),
    lastJudgedAt: 0,
    lastText: '',
    person: 0, // activity by the person
    ai: 0, // actions by the AI agent
    pending: [],
    status: 'Watching',
    verdict: null,
    streak: 0,
  };
  await setWatch(w);
  const tab = await activeTab();
  if (tab) await read(tab.id, { drain: true });
  tick({ force: true }).catch(() => {});
  return w;
}

async function stopWatch(status) {
  const w = await getWatch();
  await setWatch(null);
  broadcast({ type: 'watch', watch: null, status });
  return { stopped: Boolean(w) };
}

async function countAgent(n) {
  const w = await getWatch();
  if (!w) return;
  w.ai += n;
  await setWatch(w);
}

const methodOf = (w) => (w.ai > 0 ? (w.person > 0 ? 'ai_assisted' : 'ai') : 'manual');
const broadcast = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

// An activity line ("10:02:03 AM Clicked …") by an agent: [AI] (this extension's) stays; [bg] (a page the person
// wasn't in front of) and every line from a tab an agent drives become [Agent], after the time.
function markAgent(e, agentTab) {
  if (e.includes('[AI]') || e.includes('[Agent]')) return e;
  if (e.includes('[bg] ')) return e.replace('[bg] ', '[Agent] ');
  if (!agentTab) return e;
  const m = /^([\d:.]+(?:\s?[APap]\.?[Mm]\.?)?) /.exec(e);
  return m ? `${m[1]} [Agent] ${e.slice(m[0].length)}` : `[Agent] ${e}`;
}

let busy = false;
async function tick({ force = false } = {}) {
  if (busy) return;
  const w = await getWatch();
  if (!w) return;
  busy = true;
  try {
    const now = Date.now();
    // The tab in front, and every tab an agent is driving (Claude in Chrome works in its own tabs, often in the
    // background). Lines from an agent's tab, or from a page that wasn't in front ([bg]), are the agent's.
    const front = await activeTab();
    const driven = await rec.drivenTabs();
    const tabs = [front, ...(driven.size ? (await chrome.tabs.query({})).filter((t) => driven.has(t.id) && t.id !== front?.id) : [])].filter(Boolean);
    const reads = [];
    for (const t of tabs) {
      const p = await read(t.id, { drain: true });
      if (!p) continue;
      const agentTab = driven.has(t.id);
      p.events = p.events.map((e) => markAgent(e, agentTab));
      reads.push({ tab: t, page: p, agentTab });
    }
    // Judge the page where the work happened: the front tab, unless only an agent's tab changed since last time.
    const active = reads.filter((x) => x.page.events.length);
    const pick = reads.find((x) => x.tab.id === front?.id && (x.page.events.length || !active.length)) || active.sort((a, b) => b.page.events.length - a.page.events.length)[0] || reads[0];
    const tab = pick?.tab || null;
    const page = pick ? { ...pick.page, events: reads.flatMap((x) => (x === pick ? x.page.events : x.page.events.map((e) => `${e} (in “${(x.page.title || '').slice(0, 40)}”)`))) } : null;
    // Active time: the computer was in use since the last check.
    const state = await chrome.idle.queryState(60).catch(() => 'active');
    const gap = Math.min(120, Math.round((now - w.lastAt) / 1000));
    w.activeSeconds = (w.activeSeconds || 0) + (state === 'active' ? gap : 0);
    w.lastAt = now;
    if (!page) {
      w.status = 'Open the page you’re working in (Chrome’s own pages can’t be read)';
      await setWatch(w);
      return broadcast({ type: 'watch', watch: w });
    }
    w.pending.push(...page.events);
    const byAgent = (e) => e.includes('[AI]') || e.includes('[Agent]');
    w.ai += page.events.filter(byAgent).length;
    w.person += page.events.filter((e) => !byAgent(e) && !/ Opened /.test(e)).length;
    w.pending = w.pending.slice(-60);
    const changed = w.pending.length > 0 || page.text !== w.lastText;
    const confirming = w.streak > 0;
    const due = now - w.lastJudgedAt >= (changed || confirming ? WATCH_EVERY_MS : RECHECK_IDLE_MS);
    if (!force && !due) return setWatch(w);
    const image = await screenshot(tab);
    const text = [
      `Title: ${page.title || '(none)'}`,
      `Address: ${page.url}`,
      w.pending.length ? `Recent activity (oldest first; lines marked [AI] were done by this extension's AI agent, [Agent] by another AI agent working for the person such as Claude in Chrome, the rest by the person):\n${w.pending.join('\n')}` : 'Recent activity: none',
      page.fields?.length ? `Form fields:\n${page.fields.join('\n')}` : '',
      `Visible page text:\n${page.text || '(empty)'}`,
    ].filter(Boolean).join('\n\n').slice(0, 12000);
    w.lastJudgedAt = now;
    w.lastText = page.text;
    w.status = 'Checking…';
    broadcast({ type: 'watch', watch: w });
    let r;
    try {
      r = await api('/api/observe', {
        method: 'POST',
        body: { task_id: w.taskId, text, ...(image ? { image } : {}), source: 'extension', active_seconds: w.activeSeconds, work_method: methodOf(w) },
      });
    } catch (e) {
      if (e.status === 409 || e.status === 403 || e.status === 404) {
        await setWatch(null);
        return broadcast({ type: 'watch', watch: null, status: e.message });
      }
      w.status = `Couldn’t check: ${e.message}. Retrying.`;
      await setWatch(w);
      return broadcast({ type: 'watch', watch: w });
    }
    w.activeSeconds = 0; // sent
    w.pending = [];
    w.verdict = r.verdict;
    w.streak = Math.max(r.streak, r.low_streak);
    if (r.finished) {
      await setWatch(null);
      notify(`done-${w.taskId}`, 'Sent for review', `The model saw “${w.title}” done. The person who delegated it will review it.`);
      return broadcast({ type: 'watch', watch: null, status: 'Done — sent for review', task: r.task });
    }
    w.status = r.streak ? `Looks done — confirming (${r.streak}/2)` : r.low_streak ? `Might be done — checking again (${r.low_streak}/3)` : 'Watching';
    await setWatch(w);
    broadcast({ type: 'watch', watch: w });
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------- notifications
function notify(id, title, message) {
  chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/128.png', title, message, priority: 1 }).catch(() => {});
}
chrome.notifications.onClicked.addListener(async () => {
  const w = await chrome.windows.getLastFocused().catch(() => null);
  if (w) chrome.sidePanel.open({ windowId: w.id }).catch(() => {});
});

// The badge: tasks waiting for the person, else REC while recording.
async function setBadge(waiting) {
  if (typeof waiting === 'number') await chrome.storage.local.set({ waiting });
  else waiting = (await chrome.storage.local.get('waiting')).waiting || 0;
  const recOn = await rec.recording();
  chrome.action.setBadgeText({ text: waiting ? String(waiting) : recOn ? 'REC' : '' });
  chrome.action.setBadgeBackgroundColor({ color: waiting ? '#7c3aed' : '#b91c1c' });
  chrome.action.setTitle({ title: `Delegation Skill${recOn ? ' · recording for arbitrary velocity' : ''}` });
}

async function poll() {
  if (!(await session())) {
    await setBadge(0);
    return;
  }
  rec.sync().catch(() => {});
  const self = await me();
  if (!self) return;
  const tasks = await myTasks(self.id);
  const { seen } = await chrome.storage.local.get('seen');
  const next = {};
  for (const t of tasks) {
    const key = `${t.status}|${t.review || ''}`;
    next[t.id] = key;
    const was = seen?.[t.id];
    if (!seen || was === key) continue;
    const mine = t.assignee_id === self.id;
    if (mine && !was && t.status === 'pending') notify(`new-${t.id}`, 'New task for you', t.title);
    else if (!mine && t.status === 'accepted' && was?.startsWith('pending')) notify(`acc-${t.id}`, 'Accepted', t.title);
    else if (!mine && t.status === 'declined') notify(`dec-${t.id}`, 'Declined', t.title);
    else if (!mine && t.status === 'completed' && !t.review) notify(`rev-${t.id}`, 'Done — review it', `${t.title}${t.low_confidence ? ' (the model wasn’t sure; check carefully)' : ''}`);
    else if (mine && t.review === 'approved') notify(`ok-${t.id}`, 'Approved', t.title);
    else if (mine && t.review === 'rejected') notify(`chg-${t.id}`, 'Changes requested', t.title);
  }
  await chrome.storage.local.set({ seen: next });
  const waiting = tasks.filter((t) => (t.assignee_id === self.id && t.status === 'pending') || (t.delegator_id === self.id && t.status === 'completed' && !t.review)).length;
  await setBadge(waiting);
  broadcast({ type: 'tasks', tasks });
  return { count: tasks.length };
}
