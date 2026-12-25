// The recorder behind arbitrary velocity (see app/js/arbitrary.js).
//
// Off until the person turns it on. While on, every 30 seconds that they're using Chrome it notes the tab in
// front: the page and its title, what they clicked and typed since last time (never private fields), what
// changed in the page text, and every few minutes a small picture of the tab (always when the page can't be
// read as text). Sites the person excludes, Chrome's own pages and the extension's pages are never recorded.
//
// Agents working for the person (Claude in Chrome, or this extension's own agent) are recorded too, even when the
// person is idle or in another app: every page carries the activity log while recording is on (lib/logger.js), and
// each look also follows tabs where something happened that the person couldn't have done (a tab not in front, a page
// without focus), or that a debugger is attached to (how Claude in Chrome drives a tab; needs the optional "debugger"
// permission, used only to list which tabs are attached). Those lines are marked [Agent].
//
// The notes for one stretch of work (a "session": up to 30 minutes, ended early by 5 minutes with nobody, person or
// agent, doing anything) go to the site's /api/derive, which returns the tasks they show and who did them. Without a
// model there, or signed out, tasks are made per site from the notes alone. Pictures are then dropped; the tasks are
// kept (in this browser, and with the account when signed in), and so is the transcript of the last 8 sessions, in
// this browser only, so a session or a task can be turned into a skill (lib/skill.js).

import { api, rest, session, me } from './api.js';
import { activeTab, read, screenshot, installLogger, unread } from './tab.js';
import { heuristicTasks, activeSecondsBetween } from '../shared/arbitrary.js';
import { liveActions } from '../shared/actions.js';
import { siteStats, localProfile, siteTaskOf, hostsOf, PROFILE_MAX_AGE } from '../shared/sites.js';
import * as dev from './devstore.js';

const SESSION_MAX_MS = 30 * 60e3;
const AWAY_MS = 5 * 60e3;
const IMAGE_EVERY_MIN = 7;
const MAX_IMAGES = 8;
const IMAGE_NEAR_ACTION_MIN = 2; // a picture when something was done, at most this often
const NARRATE_EVERY_MS = 60e3; // live narration: when 3 new lines, or a minute since the last with any new
const NARRATE_MIN_LINES = 3;
const MAX_NOTES = 22000; // characters of timeline per session
const KEEP_TASKS = 5000;
const ANALYZE_PER_LOOK = 2; // sites analyzed per look
const LOCAL_PROFILE_MAX_AGE = 864e5; // a profile made without the model: try the model again a day later
const FRAME_EVERY_MS = 4000; // dev mode: at most one picture per 4 s, when something changed…
const FRAME_IDLE_MS = 15000; // …or every 15 s regardless
const MAX_FRAMES = 160; // per session; past that, every other frame is dropped
const MAX_AGENT_TABS = 6; // tabs followed per look besides the one in front
const PROBE_TABS = 40;
const LOGGER_ID = 'dc-logger';

const load = async () => (await chrome.storage.local.get('rec')).rec || { on: false, paused: false, dev: false, exclude: [], seg: null, pending: [] };
const newSeg = (r, now) => (r.seg ||= { id: crypto.randomUUID(), start: now, last: now, lines: [], times: [], samples: [], agentSamples: [], visits: [], agentVisits: [], inputs: {}, agentInputs: {}, images: [], key: '', text: '', tabs: {}, lastImage: -99, dev: Boolean(r.dev), lastFrame: 0, frames: 0 });
const save = (rec) => chrome.storage.local.set({ rec });
export const tasks = async () => (await chrome.storage.local.get('arbitrary')).arbitrary || [];
const saveTasks = (list) => chrome.storage.local.set({ arbitrary: list.slice(0, KEEP_TASKS) });

export async function recording() {
  const r = await load();
  return r.on && !r.paused;
}

const hostOf = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.host : null;
  } catch {
    return null;
  }
};
const excluded = (host, list) => list.some((x) => host === x || host.endsWith('.' + x));
const minuteOf = (seg, t) => Math.round(((t - seg.start) / 60e3) * 2) / 2;
const notesLength = (seg) => seg.lines.reduce((a, l) => a + l.length + 1, 0);
// Every line keeps the time it was written, so dev mode can line it up with the pictures.
const addLine = (seg, t, line) => {
  seg.lines.push(line);
  (seg.times ||= []).push(t);
};

// What the panel and the profile page show.
export async function status() {
  const r = await load();
  const seg = r.seg;
  return {
    on: r.on,
    paused: r.paused,
    dev: Boolean(r.dev),
    exclude: r.exclude,
    pending: r.pending.length,
    session: seg ? { start: seg.start, minutes: Math.round((seg.last - seg.start) / 60e3), activeMinutes: seg.samples.length / 2, agentMinutes: (seg.agentSamples || []).length / 2, sites: [...new Set([...seg.visits, ...(seg.agentVisits || [])].map((v) => v.host))].slice(0, 6) } : null,
    tasks: (await tasks()).length,
    agents: await canSeeDebugger(),
    lastLook: r.lastLook || null,
  };
}

export async function configure({ on, paused, exclude, dev: devMode }) {
  const r = await load();
  if (on === false && r.seg) await close(r); // keep what was recorded so far
  if (typeof on === 'boolean') r.on = on;
  if (typeof devMode === 'boolean') r.dev = devMode;
  if (typeof paused === 'boolean') r.paused = on === false ? false : paused;
  if (Array.isArray(exclude)) r.exclude = [...new Set(exclude.map((h) => String(h).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean))].slice(0, 200);
  if (r.seg && r.paused) await close(r);
  await save(r);
  await registerLogger(r.on && !r.paused);
  return status();
}

// The activity log in every page from the start while recording is on (so pages an agent opens in the background
// are covered), and nowhere when it's off.
export async function registerLogger(want) {
  try {
    const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [LOGGER_ID] })).length > 0;
    if (want && !have) await chrome.scripting.registerContentScripts([{ id: LOGGER_ID, matches: ['http://*/*', 'https://*/*'], js: ['lib/logger.js'], runAt: 'document_start', persistAcrossSessions: true }]);
    if (!want && have) await chrome.scripting.unregisterContentScripts({ ids: [LOGGER_ID] });
  } catch {}
}

// "Refresh recorder": put the log in every open page (pages open before recording started or before the extension
// was updated have none), make sure new pages get it, unstick a look that never finished, and look now.
export async function refresh() {
  busy = false;
  const r = await load();
  const on = r.on && !r.paused;
  await registerLogger(on);
  let pages = 0;
  if (on) {
    const tabs = (await chrome.tabs.query({})).filter((t) => hostOf(t.url) && !excluded(hostOf(t.url), r.exclude));
    for (const t of tabs) if (await installLogger(t.id)) pages++;
  }
  await tick();
  return { ...(await status()), pages };
}

// Tabs a debugger is attached to: Claude in Chrome (and other agents) drive tabs this way. Only with the optional
// "debugger" permission, and only to list targets: this extension never attaches.
export const canSeeDebugger = () => chrome.permissions.contains({ permissions: ['debugger'] }).catch(() => false);
export async function drivenTabs() {
  if (!chrome.debugger?.getTargets || !(await canSeeDebugger())) return new Set();
  try {
    return new Set((await chrome.debugger.getTargets()).filter((t) => t.attached && t.tabId != null && t.type === 'page').map((t) => t.tabId));
  } catch {
    return new Set();
  }
}

let busy = false;
// Every 30 seconds (the 'watch' alarm) and when a page loads.
export async function tick({ flush = false } = {}) {
  if (busy) return;
  busy = true;
  try {
    const r = await load();
    const now = Date.now();
    if (r.seg && (flush || now - r.seg.last > AWAY_MS || now - r.seg.start > SESSION_MAX_MS)) await close(r);
    if (r.on && !r.paused && !flush) await sample(r, now);
    await save(r);
    if (r.on && !r.paused && !flush && r.seg?.toAnalyze && Object.keys(r.seg.toAnalyze).length) {
      await analyzeSites(r.seg).catch(() => {});
      await save(r);
    }
    if (r.on && !r.paused && !flush && r.seg) await narrateLive(r, now).catch(() => {});
    if (r.pending.length) await derivePending(r);
  } finally {
    busy = false;
  }
}

// Signed in, the site's model says what the new lines meant as they come, with a picture of the tab in front, so
// the transcript reads as what was done on any site (lib/logger.js records the page's structure, not the site).
async function narrateLive(r, now) {
  const seg = r.seg;
  const n = (seg.narr ||= { upto: 0, at: 0, actions: [], off: false });
  const fresh = seg.lines.length - n.upto;
  if (n.off || !fresh || (fresh < NARRATE_MIN_LINES && now - n.at < NARRATE_EVERY_MS)) return;
  if (!(await session())) return;
  const upto = seg.lines.length;
  const rows = (a, b) => seg.lines.slice(a, b).map((text, i) => ({ n: a + i, text }));
  const front = await activeTab();
  const host = front && hostOf(front.url);
  const image = host && !excluded(host, r.exclude) ? await screenshot(front, 800) : null;
  let out;
  try {
    const sites = (await sitesOf(seg)).filter((x) => x.profile).map(({ host, visits, agent_visits, seconds, agent_seconds, profile }) => ({ host, visits, agent_visits, seconds, agent_seconds, profile }));
    out = await api('/api/narrate', { method: 'POST', body: { lines: rows(n.upto, upto), context: rows(Math.max(0, n.upto - 20), n.upto), image, sites } });
  } catch (e) {
    // No model or no accounts on the site: read lines here for the rest of the session. Otherwise try again later.
    const latest = await load();
    if (latest.seg?.id === seg.id) {
      latest.seg.narr = { ...n, at: now, off: [401, 403, 404, 405, 503].includes(e.status) };
      await save(latest);
      r.seg = latest.seg;
    }
    return;
  }
  const latest = await load(); // the session may have moved on while the model worked
  if (latest.seg?.id !== seg.id) return;
  const told = (out.actions || []).map((a) => ({ ...a, lines: (a.lines || []).filter((i) => i >= n.upto && i < upto) })).filter((a) => a.lines.length);
  latest.seg.narr = { upto, at: now, off: false, page: out.page || n.page || '', actions: [...n.actions, ...told].slice(-400) };
  await save(latest);
  r.seg = latest.seg;
}

// Between samples (dev mode, while the side panel shows the live transcript): write down what happened
// since the last look, without counting time.
export async function note() {
  if (busy) return;
  busy = true;
  try {
    const r = await load();
      if (!r.on || r.paused || !r.dev) return;
    await sample(r, Date.now(), { count: false });
    await save(r);
  } finally {
    busy = false;
  }
}

async function sample(r, now, { count = true } = {}) {
  r.lastLook = now;
  const [idle60, idle15, win, driven] = await Promise.all([
    chrome.idle.queryState(60).catch(() => 'active'),
    chrome.idle.queryState(15).catch(() => 'active'),
    chrome.windows.getLastFocused().catch(() => null),
    drivenTabs(),
  ]);
  const present = idle60 === 'active' && Boolean(win?.focused);
  const front = await activeTab();
  let userTab = null;
  if (present && front && !driven.has(front.id)) {
    const host = hostOf(front.url);
    // Activity in front while the person hasn't touched the keyboard or mouse for 15 s is an agent's.
    if (host && !excluded(host, r.exclude)) userTab = await userPass(r, now, front, host, { count, agentNow: idle15 !== 'active' });
  }
  // Away (no keyboard or mouse for a minute, or in another app), nothing that happens in a page is the person's.
  await agentPass(r, now, { count, skip: present && front ? front.id : null, driven, away: !present });
}

const stamp = (m) => `[+${Math.floor(m)}]`;
const pathOf = (url) => {
  try {
    return new URL(url).pathname.slice(0, 80);
  } catch {
    return '';
  }
};
// A log line from the page: drop its clock, and say who acted.
const eventLine = (e, agent) => {
  let line = e.replace(/^\S+(?:\s?[AP]M)?\s/, '');
  const bg = /^\[bg\] /.test(line);
  line = line.replace(/^\[bg\] /, '');
  if (/^\[AI\] /.test(line)) return line;
  return (agent || bg ? '[Agent] ' : '') + line;
};

// The tab in front, as the person uses it (true when this look counted as their time).
async function userPass(r, now, tab, host, { count, agentNow }) {
  const seg = newSeg(r, now);
  if (r.dev) seg.dev = true;
  const m = minuteOf(seg, now);
  const page = await read(tab.id, { drain: 'rec' });
  const title = (page?.title || tab.title || '').slice(0, 120);
  // The page's own address: during a navigation the tab already shows the next one while the old page answers.
  const url = page?.url || tab.url;
  const path = pathOf(url);
  const room = notesLength(seg) < MAX_NOTES;
  const linesBefore = seg.lines.length;
  const key = `${url}|${title}`;
  if (key !== seg.key) {
    // A page already seen this session is a tab they went back to: work moving between tabs reads as such.
    const back = (seg.seen ||= []).includes(key);
    addLine(seg, now, `${stamp(m)} ${back ? 'Back to' : 'Opened'} "${title}" ${host}${path === '/' ? '' : path}${page ? '' : ' (the page can’t be read as text)'}`);
    seg.key = key;
    if (!back) seg.seen = [...seg.seen, key].slice(-60);
    if (!back && page?.text && room) addLine(seg, now, `${stamp(m)} Page text: ${page.text.replace(/\s+/g, ' ').slice(0, 500)}`);
    if (!back) await noteSite(seg, host, tab, page, true);
    seg.text = page?.text || '';
  } else if (page?.text && page.text !== seg.text) {
    const added = addedText(seg.text, page.text);
    if (added && room) addLine(seg, now, `${stamp(m)} New on the page: ${added.slice(0, 400)}`);
    seg.text = page.text;
  }
  let agentActs = 0;
  for (const e of page?.events || []) {
    const line = eventLine(e, agentNow);
    if (/^(\[Agent\] |\[AI\] )?Opened /.test(line)) continue;
    if (/^\[(Agent|AI)\] /.test(line)) agentActs++;
    else seg.inputs[host] = (seg.inputs[host] || 0) + 1;
    if (notesLength(seg) < MAX_NOTES + 4000) addLine(seg, now, `${stamp(m)} ${line.slice(0, 200)}`);
  }
  if (agentActs) markAgent(seg, now, m, host, title, agentActs, count);
  if (page?.fields?.length && key !== seg.fieldsKey && room) {
    addLine(seg, now, `${stamp(m)} Filled in: ${page.fields.slice(0, 8).join('; ').slice(0, 400)}`);
    seg.fieldsKey = key;
  }
  if (seg.dev) await devFrame(seg, tab, now, seg.lines.length !== linesBefore);
  if (!count) return tab;
  seg.samples.push(m);
  seg.visits.push({ min: m, host, title });
  const unreadable = !page || !page.text?.trim();
  const acted = seg.lines.length - linesBefore >= 2;
  if (seg.images.length < MAX_IMAGES && (m - seg.lastImage >= IMAGE_EVERY_MIN || ((unreadable || acted) && m - seg.lastImage >= IMAGE_NEAR_ACTION_MIN))) {
    const data = await screenshot(tab, 640);
    if (data) {
      seg.images.push({ min: Math.floor(m), data });
      seg.lastImage = m;
    }
  }
  seg.last = now;
  return tab;
}

function addedText(before, after) {
  const had = new Set((before || '').split('\n').map((l) => l.trim()));
  return after.split('\n').map((l) => l.trim()).filter((l) => l && !had.has(l)).join(' / ');
}

function markAgent(seg, now, m, host, title, acts, count) {
  seg.agentInputs ||= {};
  seg.agentInputs[host] = (seg.agentInputs[host] || 0) + acts;
  seg.last = now;
  if (!count) return;
  seg.agentSamples ||= [];
  seg.agentVisits ||= [];
  if (!seg.agentSamples.includes(m)) seg.agentSamples.push(m);
  seg.agentVisits.push({ min: m, host, title });
}

// Every other tab: follow the ones an agent is working in (a debugger attached, or activity the person couldn't have
// made), whether or not the person is at the computer.
async function agentPass(r, now, { count, skip, driven, away }) {
  const tabs = (await chrome.tabs.query({})).filter((t) => t.id !== skip && hostOf(t.url) && !excluded(hostOf(t.url), r.exclude));
  const busyTabs = [];
  for (const t of tabs.slice(0, PROBE_TABS)) {
    if (busyTabs.length >= MAX_AGENT_TABS) break;
    if (driven.has(t.id)) busyTabs.push(t);
    else if ((await unread(t.id)) > 0) busyTabs.push(t);
  }
  for (const tab of busyTabs) {
    const host = hostOf(tab.url);
    const page = await read(tab.id, { drain: 'rec' });
    if (!page) continue;
    const isDriven = driven.has(tab.id) || Boolean(away);
    const acts = (page.events || []).map((e) => eventLine(e, isDriven)).filter((l) => !/^(\[Agent\] |\[AI\] )?Opened /.test(l));
    // Lines in a tab not in front that don't say [bg] came from a tab the person was in moments ago: theirs.
    const theirs = acts.filter((l) => !/^\[(Agent|AI)\] /.test(l));
    const agents = acts.length - theirs.length;
    const seg = r.seg;
    if (!agents && !isDriven && !seg) continue;
    const s = newSeg(r, now);
    if (r.dev) s.dev = true;
    const m = minuteOf(s, now);
    const title = (page.title || tab.title || '').slice(0, 120);
    const key = `${page.url}|${title}`;
    s.tabs ||= {};
    const known = s.tabs[tab.id] || {};
    const room = notesLength(s) < MAX_NOTES;
    const linesBefore = s.lines.length;
    const who = agents || isDriven ? '[Agent] ' : '';
    if (key !== known.key && (agents || isDriven)) {
      const path = pathOf(page.url);
      addLine(s, now, `${stamp(m)} ${who}Opened "${title}" ${host}${path === '/' ? '' : path} (in a tab in the background)`);
      await noteSite(s, host, tab, page, false);
      if (page.text && room) addLine(s, now, `${stamp(m)} ${who}Page text: ${page.text.replace(/\s+/g, ' ').slice(0, 400)}`);
    } else if (page.text && known.text && page.text !== known.text && (agents || isDriven)) {
      const added = addedText(known.text, page.text);
      if (added && room) addLine(s, now, `${stamp(m)} ${who}New on the page: ${added.slice(0, 300)}`);
    }
    s.tabs[tab.id] = { key, text: (page.text || '').slice(0, 4000) };
    for (const line of acts) if (notesLength(s) < MAX_NOTES + 4000) addLine(s, now, `${stamp(m)} ${line.slice(0, 200)}`);
    if (theirs.length) s.inputs[host] = (s.inputs[host] || 0) + theirs.length;
    if (agents || (isDriven && s.lines.length !== linesBefore)) markAgent(s, now, m, host, title, Math.max(agents, 1), count);
    if (s.dev && tab.active) await devFrame(s, tab, now, s.lines.length !== linesBefore);
  }
}

// Dev mode: a picture of the tab for the session's film strip (kept in this browser only).
async function devFrame(seg, tab, now, changed) {
  const since = now - (seg.lastFrame || 0);
  if (since < FRAME_EVERY_MS || (!changed && since < FRAME_IDLE_MS)) return;
  const data = await screenshot(tab, 480);
  if (!data) return;
  seg.lastFrame = now;
  await dev.addFrame(seg.id, now, data).catch(() => {});
  if (++seg.frames > MAX_FRAMES) {
    await dev.thinFrames(seg.id).catch(() => {});
    seg.frames = Math.ceil(seg.frames / 2);
  }
}

// Which transcript lines made each task: the model's line numbers, else the lines in the task's minutes
// (on its sites, when it names them).
function linesOf(seg, t) {
  if (Array.isArray(t.lines) && t.lines.length) return t.lines.filter((i) => Number.isInteger(i) && i >= 0 && i < seg.lines.length);
  const from = seg.start + t.from_min * 60e3;
  const to = seg.start + (t.to_min + 1) * 60e3;
  const sites = t.sites || [];
  let host = '';
  const out = [];
  seg.lines.forEach((line, i) => {
    const o = /^\[\+\d+\] (?:\[Agent\] )?(?:Opened|Back to) ".*" (\S+?)(?:\/|$| )/.exec(line);
    if (o) host = o[1];
    const at = seg.times?.[i] ?? seg.start;
    if (at >= from && at < to && (!sites.length || sites.some((h) => host === h || host.endsWith(h)))) out.push(i);
  });
  return out;
}

// A session ends: queue it to become tasks.
async function close(r) {
  const seg = r.seg;
  r.seg = null;
  if (!seg || seg.samples.length + (seg.agentSamples || []).length < 2) return; // under a minute of activity
  r.pending.push(seg);
  r.pending = r.pending.slice(-6);
}

// ---- What each site is for (shared/sites.js): analyzed once per site by the model, kept in this browser.
const profilesAll = async () => (await chrome.storage.local.get('siteProfiles')).siteProfiles || {};
const fresh = (e) => e && Date.now() - e.at < (e.profile?.local ? LOCAL_PROFILE_MAX_AGE : PROFILE_MAX_AGE);
export async function profilesFor(hosts) {
  const all = await profilesAll();
  return Object.fromEntries(hosts.filter((h) => all[h]).map((h) => [h, all[h].profile]));
}

// A site seen for the first time (or not for a month): keep what its page shows, to analyze at the next look.
async function noteSite(seg, host, tab, page, front) {
  if (!host || !page || seg.toAnalyze?.[host]) return;
  if (fresh((await profilesAll())[host])) return;
  const full = await read(tab.id, { drain: false, outline: true });
  seg.toAnalyze ||= {};
  seg.toAnalyze[host] = {
    host,
    title: (page.title || '').slice(0, 200),
    url: (page.url || '').slice(0, 300),
    text: (page.text || '').slice(0, 3000),
    outline: (full?.outline || '').slice(0, 4000),
    image: front ? await screenshot(tab, 800) : null,
  };
}

// Analyze waiting sites: with the model when signed in, else from the page's own controls (tried again a day later).
async function analyzeSites(seg, max = ANALYZE_PER_LOOK) {
  const queue = Object.values(seg?.toAnalyze || {});
  if (!queue.length) return 0;
  const signedIn = Boolean(await session());
  const all = await profilesAll();
  let done = 0;
  for (const snap of queue.slice(0, max)) {
    if (fresh(all[snap.host])) {
      delete seg.toAnalyze[snap.host];
      continue;
    }
    let profile = null;
    let by = 'local';
    if (signedIn) {
      try {
        const out = await api('/api/site', { method: 'POST', body: snap });
        by = out.model || 'model';
        delete out.model;
        profile = out;
      } catch (e) {
        if (![400, 401, 403, 404, 405, 422, 503].includes(e.status)) break; // busy: next look
      }
    }
    profile ||= localProfile(snap.host, snap);
    all[snap.host] = { profile, at: Date.now(), by };
    delete seg.toAnalyze[snap.host];
    done++;
  }
  const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 500);
  await chrome.storage.local.set({ siteProfiles: Object.fromEntries(keep) });
  return done;
}

// The sites of a stretch, with visits, time and what each is for.
async function sitesOf(seg) {
  const stats = siteStats(seg);
  const profiles = await profilesFor(stats.map((x) => x.host));
  return stats.map((x) => ({ ...x, profile: profiles[x.host] || null }));
}

// Each action under its site and the site task it served (the model says so itself; this fills in the rest).
function placeActions(actions, lines, sites) {
  const hostAt = hostsOf(lines);
  const byHost = Object.fromEntries(sites.map((x) => [x.host, x.profile]));
  return actions.map((a) => {
    if (a.site && a.site_task) return a;
    const site = a.site || hostAt[a.lines.at(-1)] || hostAt[a.lines[0]] || '';
    const id = /^(Agent )?(went to|browsed|switched back|followed|opened)/i.test(a.text) ? 'visit' : siteTaskOf(a.text, byHost[site]) || 'other';
    return { ...a, site, site_task: a.site_task || id };
  });
}

async function derivePending(r) {
  const seg = r.pending[0];
  const minutes = Math.ceil((seg.last - seg.start) / 60e3) + 1;
  await analyzeSites(seg, 25).catch(() => {}); // every site of the stretch analyzed before its tasks are derived
  const sites = await sitesOf(seg);
  let derived;
  let actions = null; // what the lines meant, from the model; else worked out here
  let by = 'local';
  try {
    const out = await api('/api/derive', { method: 'POST', body: { timeline: seg.lines.map((l, i) => `L${i} ${l}`).join('\n'), images: seg.images, minutes, sites: sites.map(({ title, pages, ...x }) => x) } });
    derived = out.tasks || [];
    if (Array.isArray(out.actions) && out.actions.length) actions = out.actions;
    by = out.model || 'model';
  } catch (e) {
    // A busy or unreachable site: try again next time, unless it has been waiting for an hour.
    if (![400, 401, 404, 413, 422, 503].includes(e.status) && Date.now() - seg.last < 3600e3) return;
    derived = heuristicTasks(seg, Object.fromEntries(sites.filter((x) => x.profile).map((x) => [x.host, x.profile])));
  }
  const rows = derived.map((t, i) => {
    const started = seg.start + t.from_min * 60e3;
    return {
      id: `${seg.id}-${i}`,
      title: t.title,
      category: t.category,
      kind: t.kind,
      completed: Boolean(t.completed),
      outcome: t.outcome || null,
      evidence: t.evidence || null,
      estimate_min: t.estimate_min || null,
      confidence: t.confidence ?? null,
      active_seconds: activeSecondsBetween(seg.samples, t.from_min, t.to_min),
      agent_seconds: activeSecondsBetween(seg.agentSamples || [], t.from_min, t.to_min),
      method: ['ai', 'assisted', 'manual'].includes(t.method) ? t.method : 'manual',
      sites: t.sites || [],
      started_at: new Date(started).toISOString(),
      ended_at: new Date(Math.min(seg.last, Math.max(started, seg.start + (t.to_min + 0.5) * 60e3))).toISOString(),
      site: t.site || t.sites?.[0] || null,
      site_task: t.site_task || null,
      fulfillment: t.fulfillment || null,
      visits: t.visits ?? sites.find((x) => x.host === (t.site || t.sites?.[0]))?.visits ?? null,
      derived_by: by,
      removed: false,
      synced: false,
    };
  });
  {
    await dev.saveSession({
      id: seg.id,
      start: seg.start,
      last: seg.last,
      lines: seg.lines,
      times: seg.times || [],
      derived_by: by,
      dev: Boolean(seg.dev),
      actions: placeActions(actions || liveActions(seg.lines, seg.narr), seg.lines, sites),
      sites: sites.map((x) => ({ ...x, profile: x.profile && { name: x.profile.name, kind: x.profile.kind, purpose: x.profile.purpose, browse: x.profile.browse, local: Boolean(x.profile.local), tasks: x.profile.tasks.map((t) => ({ id: t.id, name: t.name, done_when: t.done_when })) } })),
      tasks: rows.map((row, i) => ({ id: row.id, title: row.title, kind: row.kind, completed: row.completed, category: row.category, confidence: row.confidence, estimate_min: row.estimate_min, active_seconds: row.active_seconds, agent_seconds: row.agent_seconds, method: row.method, sites: row.sites, outcome: row.outcome, site: row.site, site_task: row.site_task, fulfillment: row.fulfillment, visits: row.visits, lines: linesOf(seg, derived[i]) })),
    }).catch(() => {});
  }
  const fresh = await load(); // the session may have moved on while the model worked
  fresh.pending = fresh.pending.filter((s) => s.id !== seg.id);
  await save(fresh);
  Object.assign(r, { pending: fresh.pending });
  await saveTasks([...rows.reverse(), ...(await tasks())]);
  await sync().catch(() => {});
  return rows.length;
}

// With an account: send tasks it doesn't have yet (also ones recorded before signing in, and removals).
export async function sync() {
  if (!(await session())) return { synced: 0 };
  const self = await me();
  const list = await tasks();
  const todo = list.filter((t) => !t.synced);
  if (!self || !todo.length) return { synced: 0 };
  for (let i = 0; i < todo.length; i += 200) {
    const chunk = todo.slice(i, i + 200);
    await rest('arbitrary_tasks?on_conflict=owner_id,id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: chunk.map(({ synced, ...t }) => ({ ...t, owner_id: self.id })),
    });
    const ids = new Set(chunk.map((t) => t.id));
    const now = await tasks();
    await saveTasks(now.map((t) => (ids.has(t.id) ? { ...t, synced: true } : t)));
  }
  return { synced: todo.length };
}

// The person says a task is wrong (or takes that back).
export async function setRemoved(id, removed) {
  const list = await tasks();
  await saveTasks(list.map((t) => (t.id === id ? { ...t, removed, synced: false } : t)));
  await sync().catch(() => {});
}

export async function clearAll() {
  await dev.clearAll().catch(() => {});
  const r = await load();
  r.seg = null;
  r.pending = [];
  await save(r);
  await saveTasks([]);
}
