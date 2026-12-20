// Copied from app/js/sites.js by extension/sync-shared.sh; edit the original.
// Sites: what each website someone visits is for, how often they went, and which of its tasks each action served.
//
// A model analyzes every site once (api/_lib/derive-core.js analyzeSite): its kind, its purpose, and the tasks it
// exists to fulfil, each with how to tell it was fulfilled ("Apply to a job: done when the job shows Applied").
// Every action on that site then falls under one of those tasks (or "visit", for only looking), and the tasks derived
// from a stretch of work are instances of them, finished only when the site's signs of fulfilment show.
//
// This file is what runs without a model: visits counted from the transcript, a rough profile from the page's own
// controls, and actions matched to a profile's tasks by their verb. Shared by the app, the server and the extension
// (copied by extension/sync-shared.sh).

import { verbOf } from './actions.js';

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
export const categoryOf = (host) => (HOST_CATEGORY.find(([re]) => re.test(host)) || [, 'other'])[1];

export const PROFILE_MAX_AGE = 30 * 864e5; // analyze a site again after 30 days

// Which site each transcript line happened on (the person and an agent each have their own tab in front).
export function hostsOf(lines) {
  const cur = { user: '', agent: '' };
  return (lines || []).map((l) => {
    const who = /^(\[\+\d+\] )?\[(Agent|AI)\]/.test(l) ? 'agent' : 'user';
    const o = /(?:Opened|Back to) ".*?" (\S+)/.exec(l);
    if (o) cur[who] = o[1].replace(/\/.*$/, '');
    return cur[who];
  });
}

// Visits per site: arriving at it from another site (or at the start) is a visit; pages within it are page views.
// Time comes from the recorder's looks (one per 30 seconds) on that site, the person's and an agent's apart.
// seg: { lines, visits: [{ min, host }], agentVisits } -> [{ host, title, visits, agent_visits, pages, seconds, agent_seconds }]
export function siteStats(seg, sampleSeconds = 30) {
  const by = {};
  const at = (host) => (by[host] ||= { host, title: '', visits: 0, agent_visits: 0, pages: 0, seconds: 0, agent_seconds: 0 });
  const prev = { user: '', agent: '' };
  for (const l of seg.lines || []) {
    const o = /^(?:\[\+\d+\] )?(\[(?:Agent|AI)\] )?(Opened|Back to) "(.*?)" (\S+)/.exec(l);
    if (!o) continue;
    const who = o[1] ? 'agent' : 'user';
    const host = o[4].replace(/\/.*$/, '');
    const s = at(host);
    if (!s.title && o[3]) s.title = o[3];
    if (o[2] === 'Opened') s.pages++;
    if (prev[who] !== host) s[who === 'agent' ? 'agent_visits' : 'visits']++;
    prev[who] = host;
  }
  for (const v of seg.visits || []) at(v.host).seconds += sampleSeconds;
  for (const v of seg.agentVisits || []) at(v.host).agent_seconds += sampleSeconds;
  return Object.values(by).sort((a, b) => b.visits + b.agent_visits - (a.visits + a.agent_visits) || b.seconds - a.seconds);
}

const NAV = /^(Opened|Dismissed|Moved on|Went back|Confirmed|Selected everything|Filtered|Signed in to|Signed up)$/;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Without a model: what a site is for, from its name and the verbs on its buttons and links ("Easy Apply" -> Apply).
// page: { title, outline } where outline is the page outline lib/tab.js reads (one control per line).
export function localProfile(host, page = {}) {
  const title = String(page.title || '');
  const parts = title.split(/\s+[-|·–—]\s+/).map((x) => x.trim()).filter(Boolean);
  const bare = host.replace(/^www\./, '').replace(/:\d+$/, '');
  const domain = /^[\d.]+$|^localhost$/.test(bare) ? '' : bare.split('.').slice(-2, -1)[0];
  const name = (parts.length > 1 ? parts.at(-1) : '') || domain || parts[0] || host;
  const tasks = [];
  for (const line of String(page.outline || '').split('\n')) {
    const m = /^(button|link|menuitem|tab)\s+"(.+)"$/.exec(line.trim());
    if (!m) continue;
    const v = verbOf(m[2]);
    if (!v || NAV.test(v.verb) || tasks.some((t) => t.id === v.word)) continue;
    tasks.push({
      id: v.word,
      name: cap(m[2].length <= 24 ? m[2] : v.word),
      done_when: `The page confirms it, or the item shows it was ${v.verb.toLowerCase()}`,
      signals: [v.verb.replace(/^Marked as /, '')],
      estimate_min: 3,
      category: categoryOf(host),
    });
    if (tasks.length >= 8) break;
  }
  return { host, name: cap(name), kind: '', purpose: '', category: categoryOf(host), browse: '', tasks, local: true };
}

// The task of a site's profile an action served, matched by its verb ("Applied to …" -> apply-to-job); null if none.
const stem = (w) => String(w || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 4);
export function siteTaskOf(text, profile) {
  if (!profile?.tasks?.length) return null;
  const words = String(text || '').replace(/^Agent /, '').split(/\s+/);
  const verb = stem(words[0] === 'Marked' ? words.find((w, i) => i > 1 && /^as$/i.test(words[i - 1])) || words[0] : words[0]);
  if (verb.length < 3) return null;
  const hit = profile.tasks.find((t) => `${t.id} ${t.name}`.split(/[\s-]+/).some((w) => stem(w) === verb))
    || profile.tasks.find((t) => (t.signals || []).some((sg) => stem(sg.split(/\s+/)[0]) === verb));
  return hit?.id || null;
}
