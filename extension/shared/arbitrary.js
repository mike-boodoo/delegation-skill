// Copied from app/js/arbitrary.js by extension/sync-shared.sh; edit the original.
// Arbitrary velocity: velocity from work nobody delegated.
//
// While recording is on (the Chrome extension), what the person does in the browser is written down as a
// timeline: pages opened, clicks, typing (never private fields), page text, and now and then a picture of
// the tab. Each stretch of activity (a "session", up to 30 minutes, ended early by 5 idle minutes) is
// sent to the site, where a model splits it into the tasks it shows: what was worked on, whether it was
// finished, and how long a typical skilled person would take to produce that result. Without a model,
// heuristicTasks() files each action under its site's tasks (sites.js) from the timeline alone.
//
// Velocity counts finished tasks, by the week, like delegated velocity (metrics.js), except that nobody
// reviews them, so the model's word stands in for the review:
//   credit   the model's effort estimate for the result, capped at twice the active time it took
//            (an estimate can't run away from the work actually seen); without an estimate, the active time
//   counted  kind "task", completed, confidence >= 0.6 (or derived without a model), not removed by the person
// Browsing with nothing produced (reading, watching, scrolling) is kept as active time but earns no credit.

import { figurative, productive, clampWords } from './actions.js';
import { categoryOf, hostsOf, siteStats, siteTaskOf, localProfile } from './sites.js';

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

// segment: { samples: [minute, …], visits: [{ min, host, title }], inputs: { host: n }, lines, times, start,
//            agentSamples, agentVisits, agentInputs: the same for an agent working for the person }
// profiles: { host: site profile } (sites.js; the model's, else made from the page's controls).
// Without a model: every action falls under the site it happened on and the site task its verb matches; each
// productive action is one instance of that task (finished when the page showed a result), and sites that were only
// visited are one browsing entry each, with their visits.
export function heuristicTasks(seg, profiles = {}) {
  const lines = seg.lines || [];
  const hostAt = hostsOf(lines);
  const stats = siteStats(seg);
  const minuteAt = (i) => {
    const m = /^\[\+(\d+)\]/.exec(lines[i] || '');
    return m ? +m[1] : 0;
  };
  const actions = figurative(lines);
  const tasks = [];
  const busy = new Set();
  for (const a of actions) {
    const host = hostAt[a.lines.at(-1)] || hostAt[a.lines[0]];
    if (!host || !productive(a)) continue;
    const profile = profiles[host] || localProfile(host, { title: stats.find((x) => x.host === host)?.title });
    const id = siteTaskOf(a.text, profile);
    const task = profile.tasks.find((t) => t.id === id);
    const shown = a.lines.some((i) => /^\[\+\d+\] (\[(Agent|AI)\] )?(Result:|Submitted )/.test(lines[i] || '') || /\(now “/.test(a.text));
    const signal = task?.signals?.find((sg) => lines.slice(a.lines[0]).some((l) => l.toLowerCase().includes(sg.toLowerCase())));
    const hosts = [...new Set(a.lines.map((i) => hostAt[i]).filter(Boolean))];
    busy.add(host);
    tasks.push({
      title: a.text.replace(/^Agent /, '').replace(/^./, (c) => c.toUpperCase()),
      category: task?.category || profile.category || categoryOf(host),
      kind: 'task',
      completed: Boolean(shown || signal),
      outcome: clampWords(a.text),
      evidence: signal ? `“${signal}” showed on the page` : shown ? 'The page changed as a result' : null,
      estimate_min: task?.estimate_min || null,
      confidence: null,
      from_min: minuteAt(a.lines[0]),
      to_min: minuteAt(a.lines.at(-1)),
      sites: hosts.slice(0, 5),
      method: a.agent ? 'ai' : 'manual',
      lines: a.lines,
      site: host,
      site_task: id || 'other',
      fulfillment: signal ? `Showed “${signal}”` : shown ? 'A result showed on the page' : `No sign it was ${task ? 'fulfilled' : 'finished'}`,
      visits: stats.find((x) => x.host === host)?.visits ?? null,
    });
  }
  // Sites with visits and no task: what was read there.
  for (const st of stats) {
    if (busy.has(st.host) || st.seconds + st.agent_seconds < 60) continue;
    const p = profiles[st.host];
    const mine = actions.filter((a) => a.lines.some((i) => hostAt[i] === st.host));
    const idx = lines.map((l, i) => i).filter((i) => hostAt[i] === st.host);
    const inputs = (seg.inputs?.[st.host] || 0) + (seg.agentInputs?.[st.host] || 0);
    const made = inputs >= 3 && (categoryOf(st.host) !== 'personal' || (seg.agentInputs?.[st.host] || 0) > 0); // typed a lot: wrote something
    tasks.push({
      title: `${made ? 'Worked on' : 'Visited'} ${p?.name || st.title || st.host}${!made && st.visits + st.agent_visits > 1 ? ` (${st.visits + st.agent_visits} visits)` : ''}`,
      category: p?.category || categoryOf(st.host),
      kind: made ? 'task' : 'browsing',
      completed: made,
      outcome: made ? `${inputs} edits or actions on ${st.host}` : p?.browse ? clampWords(p.browse) : null,
      estimate_min: null,
      confidence: null,
      from_min: idx.length ? minuteAt(idx[0]) : 0,
      to_min: idx.length ? minuteAt(idx.at(-1)) : 0,
      sites: [st.host],
      method: st.agent_seconds && st.seconds ? 'assisted' : st.agent_seconds ? 'ai' : 'manual',
      lines: mine.flatMap((a) => a.lines),
      site: st.host,
      site_task: made ? 'other' : 'visit',
      fulfillment: made ? `${inputs} edits` : null,
      visits: st.visits + st.agent_visits,
    });
  }
  return tasks.sort((x, y) => x.from_min - y.from_min);
}

// Per site, over all recorded tasks: visits (counted once per stretch), tasks attempted and fulfilled there, and the
// credited minutes they earned. Rows from the same stretch share an id prefix (<stretch>-<n>).
export function siteSummary(tasks) {
  const by = {};
  const seen = new Set();
  for (const t of tasks || []) {
    if (t.removed) continue;
    const host = t.site || t.sites?.[0];
    if (!host) continue;
    const s = (by[host] ||= { site: host, visits: 0, tasks: 0, fulfilled: 0, minutes: 0, byTask: {} });
    const stretch = `${String(t.id || '').replace(/-\d+$/, '')}|${host}`;
    if (t.visits && !seen.has(stretch)) {
      seen.add(stretch);
      s.visits += t.visits;
    }
    if (t.kind !== 'task') continue;
    s.tasks++;
    if (t.completed) s.fulfilled++;
    s.minutes += creditMinutes(t);
    if (t.site_task && t.site_task !== 'visit') (s.byTask[t.site_task] ||= { attempted: 0, fulfilled: 0 }).attempted++;
    if (t.site_task && t.completed && s.byTask[t.site_task]) s.byTask[t.site_task].fulfilled++;
  }
  return Object.values(by).sort((a, b) => b.minutes - a.minutes || b.visits - a.visits);
}
