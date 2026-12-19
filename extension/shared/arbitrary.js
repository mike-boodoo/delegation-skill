// Copied from app/js/arbitrary.js by extension/sync-shared.sh; edit the original.
// Arbitrary velocity: velocity from work nobody delegated.
//
// While recording is on (the Chrome extension), what the person does in the browser is written down as a
// timeline: pages opened, clicks, typing (never private fields), page text, and now and then a picture of
// the tab. Each stretch of activity (a "session", up to 30 minutes, ended early by 5 idle minutes) is
// sent to the site, where a model splits it into the tasks it shows: what was worked on, whether it was
// finished, and how long a typical skilled person would take to produce that result. Without a model,
// heuristicTasks() makes one task per site from the timeline alone.
//
// Velocity counts finished tasks, by the week, like delegated velocity (metrics.js), except that nobody
// reviews them, so the model's word stands in for the review:
//   credit   the model's effort estimate for the result, capped at twice the active time it took
//            (an estimate can't run away from the work actually seen); without an estimate, the active time
//   counted  kind "task", completed, confidence >= 0.6 (or derived without a model), not removed by the person
// Browsing with nothing produced (reading, watching, scrolling) is kept as active time but earns no credit.

import { figurative, productive, clampWords } from './actions.js';

export const CATEGORIES = ['writing', 'coding', 'design', 'research', 'communication', 'planning', 'data', 'admin', 'learning', 'personal', 'other'];
export const CATEGORY_LABEL = {
  writing: 'Writing', coding: 'Coding', design: 'Design', research: 'Research', communication: 'Communication',
  planning: 'Planning', data: 'Data & spreadsheets', admin: 'Admin & forms', learning: 'Learning', personal: 'Personal', other: 'Other',
};
export const MIN_CONFIDENCE = 0.6;
export const SAMPLE_SECONDS = 30; // the recorder looks once every 30 seconds

const DAY = 864e5;
const WEEK = 7 * DAY;
const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function weekStart(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
  return d.getTime();
}

export const counts = (t) =>
  !t.removed && t.kind === 'task' && t.completed && (t.confidence == null || t.confidence >= MIN_CONFIDENCE);

export function creditMinutes(t) {
  if (!counts(t)) return 0;
  // Time an agent worked for the person counts like their own: delegating to it got the result.
  const active = ((t.active_seconds || 0) + (t.agent_seconds || 0)) / 60;
  if (t.estimate_min) return active ? Math.min(t.estimate_min, Math.max(2 * active, 1)) : t.estimate_min;
  return active;
}

// Weekly credited hours, velocity (mean of the last `window` full weeks), and where the time went.
export function arbitraryMetrics(tasks, { now = Date.now(), weeks = 8, window = 4 } = {}) {
  const live = tasks.filter((t) => !t.removed);
  const thisWeek = weekStart(now);
  const span = Math.max(weeks, window + 1);
  const starts = Array.from({ length: span }, (_, i) => thisWeek - (span - 1 - i) * WEEK);
  const at = (t) => new Date(t.ended_at || t.started_at).getTime();
  const weekly = starts.map((start) => {
    const inWeek = live.filter((t) => at(t) >= start && at(t) < start + WEEK);
    const done = inWeek.filter(counts);
    return {
      start,
      hours: round(done.reduce((a, t) => a + creditMinutes(t), 0) / 60, 2),
      count: done.length,
      activeHours: round(inWeek.reduce((a, t) => a + (t.active_seconds || 0), 0) / 3600, 2),
    };
  });
  // Weeks before the first recording don't count as zero.
  const first = live.length ? Math.min(...live.map(at)) : now;
  const full = weekly.slice(0, -1).filter((w) => w.start + WEEK > first);
  const last = full.slice(-window);
  const credited = live.filter(counts);
  const activeH = live.reduce((a, t) => a + (t.active_seconds || 0), 0) / 3600;
  const creditH = credited.reduce((a, t) => a + creditMinutes(t), 0) / 60;
  const byCat = {};
  for (const t of live) {
    const c = CATEGORIES.includes(t.category) ? t.category : 'other';
    byCat[c] ||= { category: c, hours: 0, count: 0, activeHours: 0 };
    byCat[c].hours += creditMinutes(t) / 60;
    byCat[c].count += counts(t) ? 1 : 0;
    byCat[c].activeHours += (t.active_seconds || 0) / 3600;
  }
  return {
    weekly: weekly.slice(-weeks),
    velocity: last.length ? round(mean(last.map((w) => w.hours)), 1) : null,
    velocityWeeks: last.length,
    thisWeek: weekly.at(-1),
    throughput: last.length ? round(mean(last.map((w) => w.count)), 1) : null,
    activePerWeek: last.length ? round(mean(last.map((w) => w.activeHours)), 1) : null,
    output: activeH > 0 ? round(creditH / activeH, 2) : null, // credited hours per active hour
    categories: Object.values(byCat).map((c) => ({ ...c, hours: round(c.hours, 2), activeHours: round(c.activeHours, 2) }))
      .sort((a, b) => b.hours - a.hours || b.activeHours - a.activeHours),
    totals: { tasks: credited.length, all: live.length, creditHours: round(creditH, 1), activeHours: round(activeH, 1) },
  };
}

// Active seconds of a derived task: the recorder's active samples between its first and last minute.
export function activeSecondsBetween(samples, fromMin, toMin) {
  return samples.filter((m) => m >= fromMin && m <= toMin + 0.5).length * SAMPLE_SECONDS;
}

// ------------------------------------------------------------- without a model
const HOST_CATEGORY = [
  [/docs\.google|notion\.so|word|medium\.com|substack|overleaf|dropbox\.com\/paper|quip/, 'writing'],
  [/github|gitlab|bitbucket|codepen|codesandbox|replit|stackblitz|vercel|netlify|localhost|jsfiddle/, 'coding'],
  [/figma|canva|miro|framer|webflow|dribbble|excalidraw|photopea/, 'design'],
  [/sheets\.google|airtable|excel|looker|tableau|metabase|kaggle/, 'data'],
  [/mail\.|outlook|slack|teams\.microsoft|discord|linkedin\.com\/messaging|whatsapp|messenger/, 'communication'],
  [/calendar|asana|trello|linear\.app|jira|atlassian|monday\.com|clickup|todoist/, 'planning'],
  [/scholar\.google|wikipedia|arxiv|perplexity|chatgpt|claude\.ai|gemini\.google|bing\.com|google\.[a-z.]+\/search|duckduckgo/, 'research'],
  [/coursera|udemy|khanacademy|edx|duolingo|leetcode/, 'learning'],
  [/youtube|netflix|twitch|reddit|x\.com|twitter|instagram|facebook|tiktok|amazon\.|ebay|spotify/, 'personal'],
];
const categoryOf = (host) => (HOST_CATEGORY.find(([re]) => re.test(host)) || [, 'other'])[1];

// segment: { samples: [minute, …], visits: [{ min, host, title }], inputs: { host: n }, lines, times, start,
//            agentSamples, agentVisits, agentInputs: the same for an agent working for the person }
// Without a model: one task per site, or per group of sites the work was carried between (a copy on one, a paste on
// another), named after what was done there (lib actions.js) rather than the page. `method`: who did it.
export function heuristicTasks(seg) {
  const byHost = {};
  const add = (v) => {
    const h = (byHost[v.host] ||= { host: v.host, from: v.min, to: v.min, titles: {} });
    h.from = Math.min(h.from, v.min);
    h.to = Math.max(h.to, v.min);
    if (v.title) h.titles[v.title] = (h.titles[v.title] || 0) + 1;
  };
  (seg.visits || []).forEach(add);
  (seg.agentVisits || []).forEach(add);
  // What was done, and on which site each action happened.
  const lines = seg.lines || [];
  const hostAt = [];
  const cur = { user: '', agent: '' };
  lines.forEach((l, i) => {
    const who = /^\[\+\d+\] \[(Agent|AI)\]/.test(l) ? 'agent' : 'user';
    const o = /(?:Opened|Back to) ".*?" (\S+)/.exec(l);
    if (o) cur[who] = o[1].replace(/\/.*$/, '');
    hostAt[i] = cur[who];
  });
  const actions = figurative(lines);
  // Sites joined by work carried between them are one task.
  const parent = {};
  const find = (h) => (parent[h] && parent[h] !== h ? (parent[h] = find(parent[h])) : h);
  for (const a of actions) {
    const hosts = [...new Set(a.lines.map((i) => hostAt[i]).filter((h) => h && byHost[h]))];
    for (const h of hosts.slice(1)) parent[find(h)] = find(hosts[0]);
  }
  const groups = {};
  for (const h of Object.values(byHost)) (groups[find(h.host)] ||= []).push(h);
  return Object.values(groups)
    .map((hs) => {
      const hosts = hs.map((h) => h.host);
      const from = Math.min(...hs.map((h) => h.from));
      const to = Math.max(...hs.map((h) => h.to));
      const mine = hosts.reduce((a, h) => a + (seg.inputs?.[h] || 0), 0);
      const agent = hosts.reduce((a, h) => a + (seg.agentInputs?.[h] || 0), 0);
      const inputs = mine + agent;
      const done = actions.filter((a) => productive(a) && a.lines.some((i) => hosts.includes(hostAt[i])));
      const top = Object.entries(Object.assign({}, ...hs.map((h) => h.titles))).sort((a, b) => b[1] - a[1])[0]?.[0] || hosts[0];
      const category = categoryOf(hosts[0]);
      const made = (inputs >= 3 || done.length > 0) && (category !== 'personal' || agent > 0 || done.length > 1);
      const method = agent && mine ? 'assisted' : agent ? 'ai' : 'manual';
      const first = done[0]?.text.replace(/^Agent /, '').replace(/^./, (c) => c.toUpperCase());
      const title = made && first
        ? clampWords(`${first}${done.length > 1 ? `, and ${done.length - 1} more` : ''}`)
        : `${made ? 'Worked on' : 'Read'} ${clampWords(top, 12)}${top.includes(hosts[0]) ? '' : ` (${hosts.join(', ')})`}`;
      return {
        title,
        category,
        kind: made ? 'task' : 'browsing',
        completed: made,
        outcome: made ? clampWords(done.length ? done.slice(0, 3).map((a) => a.text).join('; ') : `${inputs} edits or actions on ${hosts.join(', ')}`) : null,
        estimate_min: null,
        confidence: null,
        from_min: from,
        to_min: to,
        sites: hosts.slice(0, 5),
        method,
        lines: done.flatMap((a) => a.lines),
      };
    })
    .filter((t) => activeSecondsBetween(seg.samples || [], t.from_min, t.to_min) + activeSecondsBetween(seg.agentSamples || [], t.from_min, t.to_min) >= 60);
}
