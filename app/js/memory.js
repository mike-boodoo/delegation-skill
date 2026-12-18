// Imports a person's chatbot memory and turns it into an interest profile.
//
// Accepted input:
//   * ChatGPT export  conversations.json  (Settings → Data controls → Export data, unzip)
//   * Claude export   conversations.json  (Settings → Privacy → Export data, unzip)
//   * Pasted text     e.g. ChatGPT's saved memories, or a chatbot's answer to
//                     "Tell me everything you know about me, my work and my interests."
//
// Everything runs in the browser. Only the derived profile (topic scores and a
// few conversation titles) is kept, in this browser's localStorage. The raw export
// is never stored or uploaded.

import { CATALOG, TOPICS, nicheTasksFor } from './catalog.js';

const MAX_TEXT = 4_000_000; // characters of user-written text analyzed
const PROFILE_KEY = (userId) => `ds_profile_${userId}`;

// ------------------------------------------------------------------ parsing
function partsToText(parts) {
  return (parts || []).map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
}

function parseChatGPT(convos) {
  const titles = [];
  const texts = [];
  for (const c of convos) {
    if (c.title) titles.push(c.title);
    for (const node of Object.values(c.mapping || {})) {
      const m = node?.message;
      if (m?.author?.role === 'user') texts.push(partsToText(m.content?.parts));
    }
  }
  return { source: 'ChatGPT export', titles, text: texts.join('\n') };
}

function parseClaude(convos) {
  const titles = [];
  const texts = [];
  for (const c of convos) {
    if (c.name) titles.push(c.name);
    for (const m of c.chat_messages || []) {
      if (m.sender !== 'human') continue;
      texts.push(m.text || partsToText(m.content));
    }
  }
  return { source: 'Claude export', titles, text: texts.join('\n') };
}

export function parseMemory(raw, filename = '') {
  const text = String(raw || '').trim();
  if (!text) throw new Error('That file or text is empty.');
  if (text.startsWith('[') || text.startsWith('{')) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('That looks like JSON but could not be read. Use conversations.json from the unzipped export.');
    }
    const convos = Array.isArray(data) ? data : data.conversations || [];
    if (convos.some((c) => c && c.mapping)) return parseChatGPT(convos);
    if (convos.some((c) => c && Array.isArray(c.chat_messages))) return parseClaude(convos);
    // Memory lists such as [{ "content": "..." }] or { "memories": [...] }
    const items = Array.isArray(data) ? data : data.memories || data.memory || [];
    const lines = (Array.isArray(items) ? items : [items]).map((x) => (typeof x === 'string' ? x : x?.content || x?.text || x?.memory || ''));
    if (lines.some(Boolean)) return { source: `Memory file${filename ? ` (${filename})` : ''}`, titles: [], text: lines.join('\n') };
    throw new Error('Unrecognized JSON. Use conversations.json from a ChatGPT or Claude export, or paste text instead.');
  }
  return { source: filename ? `Text file (${filename})` : 'Pasted memory', titles: [], text, pasted: true };
}

// ----------------------------------------------------------------- profiling
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const topicMatchers = TOPICS.map((t) => ({
  topic: t,
  res: t.keywords.map((k) => new RegExp(`(^|[^a-z0-9])${escapeRe(k)}(?=$|[^a-z0-9])`, 'g')),
}));

export function buildProfile(parsed) {
  const body = `${parsed.titles.join('\n')}\n${parsed.text}`.toLowerCase().slice(0, MAX_TEXT);
  const words = Math.max(1, body.split(/\s+/).length);
  const scores = [];
  for (const { topic, res } of topicMatchers) {
    let hits = 0;
    const matched = [];
    for (let i = 0; i < res.length; i++) {
      const count = (body.match(res[i]) || []).length;
      if (count) {
        hits += count;
        matched.push(topic.keywords[i]);
      }
    }
    if (hits) scores.push({ id: topic.id, label: topic.label, hits, matched: matched.slice(0, 5) });
  }
  scores.sort((a, b) => b.hits - a.hits);
  // Keep topics that show up meaningfully: at least 2 mentions, or anything in a short pasted summary.
  const minHits = parsed.pasted || words < 400 ? 1 : 2;
  const top = scores.filter((s) => s.hits >= minHits).slice(0, 10);
  const max = top[0]?.hits || 1;
  return {
    source: parsed.source,
    importedAt: new Date().toISOString(),
    topics: top.map((s) => ({ ...s, weight: +(s.hits / max).toFixed(2) })),
    // A few titles (or a short excerpt of pasted text) for optional Claude personalization.
    titles: parsed.titles.slice(-40).map((x) => String(x).slice(0, 120)),
    summary: parsed.pasted ? parsed.text.slice(0, 4000) : '',
    conversations: parsed.titles.length,
    aiTasks: [],
  };
}

// A memory profile from anywhere (this browser, the account, an imported bundle), made safe to use.
export function normalizeProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const arr = (x) => (Array.isArray(x) ? x : []);
  return {
    ...p,
    topics: arr(p.topics).filter((t) => t && t.id && t.label).map((t) => ({ ...t, matched: arr(t.matched), weight: Number(t.weight) || 0.5 })),
    titles: arr(p.titles).map(String),
    aiTasks: arr(p.aiTasks).filter((x) => x && x.title),
  };
}

export function loadProfile(userId) {
  try {
    return normalizeProfile(JSON.parse(localStorage.getItem(PROFILE_KEY(userId))));
  } catch {
    return null;
  }
}

export function saveProfile(userId, profile) {
  localStorage.setItem(PROFILE_KEY(userId), JSON.stringify(profile));
}

export function clearProfile(userId) {
  localStorage.removeItem(PROFILE_KEY(userId));
}

// ------------------------------------------------------------------ ranking
// Returns every recommendation with a relevance score and the reason it matched.
export function recommend(profile) {
  const weights = new Map((profile?.topics || []).map((t) => [t.id, t]));
  const score = (task) => {
    let s = 0;
    const why = [];
    for (const tag of task.tags) {
      const t = weights.get(tag);
      if (t) {
        s += t.weight;
        why.push(t.label);
      }
    }
    return { s, why };
  };

  const niche = [
    ...(profile?.aiTasks || []).map((x, i) => ({
      ...x, id: `ai-${i}`, kind: 'niche', ai: true,
      cat: TOPICS.find((t) => t.id === x.tags?.[0])?.cat || 'personal',
    })),
    ...nicheTasksFor([...weights.keys()]),
  ].map((task) => ({ ...task, score: 2 + (weights.get(task.tags?.[0])?.weight || 0.5) }));

  const rest = CATALOG.map((task) => {
    const { s, why } = score(task);
    return { ...task, score: s, why: why.length ? `Matches ${why.join(', ')}` : '' };
  });

  return [...niche, ...rest];
}
