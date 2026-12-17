// Completion checks for tasks done on third-party services (catalog: app/js/integrations.js).
//
// Each check asks the service's API, with the assignee's read-only sign-in, whether the
// work exists, and returns { met, count, target, summary, items }. `since` is when the task
// was accepted, so only new work counts. Checks on lists without timestamps (likes, follows,
// bookmarks) compare with `baseline`, a snapshot of ids taken when the assignee connected.

const ISO = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
const lc = (x) => String(x || '').toLowerCase();
const num = (x, d = 0) => (Number.isFinite(+x) && +x > 0 ? +x : d);
const words = (t) => String(t || '').replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;

// "Matches the topic": at least half of its plain words appear (search operators ignored).
export function matches(text, topic) {
  const terms = lc(topic).split(/\s+/).filter((w) => w && !w.includes(':') && !w.startsWith('-') && !/^(or|and)$/.test(w))
    .map((w) => w.replace(/^[#@"(]+|[")]+$/g, '')).filter(Boolean);
  if (!terms.length) return true;
  const t = lc(text);
  return terms.filter((w) => t.includes(w)).length >= Math.ceil(terms.length / 2);
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(url, token, { method = 'GET', headers = {}, body, allow404 = false } = {}) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (allow404 && r.status === 404) return null;
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) throw new ApiError('The sign-in expired; connect again', 401);
  if (r.status === 403) throw new ApiError(data.detail || data.message || data.error?.message || 'The service refused (missing permission or plan)', 403);
  if (r.status === 429) throw new ApiError('The service is rate limiting; it will be checked again shortly', 429);
  if (!r.ok) throw new ApiError(data.detail || data.message || data.error?.message || `The service answered ${r.status}`, 502);
  return data;
}

const result = (count, target, summary, items = []) => ({ met: count >= target, count, target, summary, items: items.slice(0, 20) });

// ------------------------------------------------------------------------- X
const X = 'https://api.x.com/2';
const xTweetFields = 'tweet.fields=created_at,text,referenced_tweets,attachments,conversation_id,author_id';
const xUrl = (t) => `https://x.com/i/web/status/${t.id}`;

async function xMyTweets(token, uid, since) {
  const out = [];
  const included = new Map();
  let next = '';
  for (let page = 0; page < 3; page++) {
    const d = await call(`${X}/users/${uid}/tweets?max_results=100&start_time=${ISO(since)}&${xTweetFields}&expansions=referenced_tweets.id${next}`, token);
    out.push(...(d.data || []));
    (d.includes?.tweets || []).forEach((t) => included.set(t.id, t));
    if (!d.meta?.next_token) break;
    next = `&pagination_token=${d.meta.next_token}`;
  }
  return { tweets: out, included };
}
const refOf = (t, type) => t.referenced_tweets?.find((r) => r.type === type)?.id;

async function xIdsList(token, path, field = 'data') {
  const d = await call(`${X}${path}`, token);
  return d[field] || [];
}

const xChecks = {
  async bookmarks(token, u, prm, ctx) {
    const list = await xIdsList(token, `/users/${u.id}/bookmarks?max_results=100&tweet.fields=text`);
    const fresh = list.filter((t) => !ctx.baseline.has(t.id) && matches(t.text, prm.topic));
    return result(fresh.length, num(prm.count, 5), `${fresh.length} new matching bookmarks`, fresh.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async likes(token, u, prm, ctx) {
    const list = await xIdsList(token, `/users/${u.id}/liked_tweets?max_results=100&tweet.fields=text`);
    const fresh = list.filter((t) => !ctx.baseline.has(t.id) && matches(t.text, prm.topic));
    return result(fresh.length, num(prm.count, 10), `${fresh.length} new matching likes`, fresh.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async replies(token, u, prm, ctx) {
    const { tweets, included } = await xMyTweets(token, u.id, ctx.since);
    const hits = tweets.filter((t) => {
      const to = refOf(t, 'replied_to');
      return to && matches(`${t.text} ${included.get(to)?.text || ''}`, prm.topic);
    });
    return result(hits.length, num(prm.count, 3), `${hits.length} matching replies`, hits.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async posts(token, u, prm, ctx) {
    const { tweets } = await xMyTweets(token, u.id, ctx.since);
    const hits = tweets.filter((t) => !t.referenced_tweets?.length && matches(t.text, prm.topic));
    return result(hits.length, 1, hits.length ? 'Post published' : 'No matching post yet', hits.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async thread(token, u, prm, ctx) {
    const { tweets } = await xMyTweets(token, u.id, ctx.since);
    const mine = new Set(tweets.map((t) => t.id));
    const convos = new Map();
    for (const t of tweets) {
      const to = refOf(t, 'replied_to');
      if (!to || mine.has(to) || t.conversation_id === t.id) (convos.get(t.conversation_id) || convos.set(t.conversation_id, []).get(t.conversation_id)).push(t);
    }
    let best = [];
    for (const list of convos.values()) if (matches(list.map((t) => t.text).join(' '), prm.topic) && list.length > best.length) best = list;
    return result(best.length, num(prm.count, 5), `Longest matching thread: ${best.length} posts`, best.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async quotes(token, u, prm, ctx) {
    const { tweets, included } = await xMyTweets(token, u.id, ctx.since);
    const hits = tweets.filter((t) => refOf(t, 'quoted') && matches(`${t.text} ${included.get(refOf(t, 'quoted'))?.text || ''}`, prm.topic));
    return result(hits.length, num(prm.count, 3), `${hits.length} matching quote posts`, hits.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async media_post(token, u, prm, ctx) {
    const { tweets } = await xMyTweets(token, u.id, ctx.since);
    const hits = tweets.filter((t) => t.attachments?.media_keys?.length && matches(t.text, prm.topic));
    return result(hits.length, 1, hits.length ? 'Post with media published' : 'No matching post with media yet', hits.map((t) => ({ text: t.text, url: xUrl(t) })));
  },
  async follows(token, u, prm, ctx) {
    const list = await xIdsList(token, `/users/${u.id}/following?max_results=1000&user.fields=description,username,name`);
    const fresh = list.filter((a) => !ctx.baseline.has(a.id) && matches(`${a.name} ${a.username} ${a.description}`, prm.topic));
    return result(fresh.length, num(prm.count, 10), `${fresh.length} new matching accounts followed`,
      fresh.map((a) => ({ text: `@${a.username} — ${a.name}`, url: `https://x.com/${a.username}` })));
  },
  async list(token, u, prm) {
    const lists = await xIdsList(token, `/users/${u.id}/owned_lists?max_results=100&list.fields=member_count,name`);
    const l = lists.find((x) => lc(x.name).includes(lc(prm.name)));
    const n = l?.member_count || 0;
    return result(n, num(prm.count, 15), l ? `List “${l.name}” has ${n} members` : `No list named “${prm.name}” yet`,
      l ? [{ text: l.name, url: `https://x.com/i/lists/${l.id}` }] : []);
  },
  async pinned(token, u, prm, ctx) {
    const d = await call(`${X}/users/me?user.fields=pinned_tweet_id&expansions=pinned_tweet_id&tweet.fields=created_at,text`, token);
    const t = d.includes?.tweets?.[0];
    const ok = t && new Date(t.created_at) >= ctx.since && matches(t.text, prm.topic);
    return result(ok ? 1 : 0, 1, ok ? 'A new matching post is pinned' : 'The pinned post isn’t a new matching post', t ? [{ text: t.text, url: xUrl(t) }] : []);
  },
  async bio(token, u, prm) {
    const d = await call(`${X}/users/me?user.fields=description`, token);
    const ok = lc(d.data?.description).includes(lc(prm.text));
    return result(ok ? 1 : 0, 1, ok ? 'The bio mentions it' : 'The bio doesn’t mention it yet', [{ text: d.data?.description || '(empty bio)' }]);
  },
};

const xBaselines = {
  bookmarks: (token, u) => xIdsList(token, `/users/${u.id}/bookmarks?max_results=100`),
  likes: (token, u) => xIdsList(token, `/users/${u.id}/liked_tweets?max_results=100`),
  follows: (token, u) => xIdsList(token, `/users/${u.id}/following?max_results=1000`),
};

// Posts for the in-app reader (reading itself is tracked in the app, not by X).
export async function xFeed(token, topic) {
  const q = encodeURIComponent(String(topic || '').slice(0, 400));
  const d = await call(`${X}/tweets/search/recent?query=${q}&max_results=100&tweet.fields=created_at,author_id,public_metrics,lang&expansions=author_id&user.fields=username,name`, token);
  const users = new Map((d.includes?.users || []).map((x) => [x.id, x]));
  return (d.data || []).map((t) => {
    const a = users.get(t.author_id) || {};
    return { id: t.id, text: t.text, created_at: t.created_at, author: a.name || '', username: a.username || '', url: `https://x.com/${a.username || 'i/web'}/status/${t.id}`, metrics: t.public_metrics || null };
  });
}

// -------------------------------------------------------------------- GitHub
const GH = 'https://api.github.com';
const ghHeaders = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'delegation-skill' };
const gh = (token, path, opts = {}) => call(`${GH}${path}`, token, { ...opts, headers: { ...ghHeaders, ...(opts.headers || {}) } });
const repoOf = (prm) => {
  const r = String(prm.repo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$|\/$/g, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(r)) throw new ApiError('Give the repository as owner/name', 400);
  return r;
};
async function ghSearch(token, q) {
  const d = await gh(token, `/search/issues?per_page=50&q=${encodeURIComponent(q)}`);
  return { total: d.total_count || 0, items: (d.items || []).map((i) => ({ text: `#${i.number} ${i.title}`, url: i.html_url, number: i.number })) };
}

const githubChecks = {
  async prs_opened(token, u, prm, ctx) {
    const s = await ghSearch(token, `repo:${repoOf(prm)} is:pr author:${u.login} created:>=${ISO(ctx.since)}`);
    return result(s.total, num(prm.count, 1), `${s.total} pull requests opened`, s.items);
  },
  async prs_merged(token, u, prm, ctx) {
    const s = await ghSearch(token, `repo:${repoOf(prm)} is:pr author:${u.login} is:merged merged:>=${ISO(ctx.since)}`);
    return result(s.total, num(prm.count, 1), `${s.total} pull requests merged`, s.items);
  },
  async reviews(token, u, prm, ctx) {
    const repo = repoOf(prm);
    const s = await ghSearch(token, `repo:${repo} is:pr reviewed-by:${u.login} updated:>=${ISO(ctx.since)}`);
    const hits = [];
    for (const it of s.items.slice(0, 20)) {
      const reviews = await gh(token, `/repos/${repo}/pulls/${it.number}/reviews?per_page=100`);
      if (reviews.some((r) => r.user?.login === u.login && new Date(r.submitted_at) >= ctx.since)) hits.push(it);
    }
    return result(hits.length, num(prm.count, 3), `${hits.length} pull requests reviewed`, hits);
  },
  async issues_opened(token, u, prm, ctx) {
    const s = await ghSearch(token, `repo:${repoOf(prm)} is:issue author:${u.login} created:>=${ISO(ctx.since)}`);
    return result(s.total, num(prm.count, 1), `${s.total} issues opened`, s.items);
  },
  async issues_commented(token, u, prm, ctx) {
    const repo = repoOf(prm);
    const issues = new Map();
    for (let page = 1; page <= 5; page++) {
      const list = await gh(token, `/repos/${repo}/issues/comments?since=${ISO(ctx.since)}&per_page=100&page=${page}`);
      for (const c of list) if (c.user?.login === u.login && c.html_url.includes('/issues/')) issues.set(c.issue_url, { text: c.html_url.replace(/#.*/, ''), url: c.html_url });
      if (list.length < 100) break;
    }
    return result(issues.size, num(prm.count, 5), `Commented on ${issues.size} issues`, [...issues.values()]);
  },
  async issues_closed(token, u, prm, ctx) {
    const s = await ghSearch(token, `repo:${repoOf(prm)} is:issue assignee:${u.login} is:closed closed:>=${ISO(ctx.since)}`);
    return result(s.total, num(prm.count, 3), `${s.total} assigned issues closed`, s.items);
  },
  async commits(token, u, prm, ctx) {
    const branch = String(prm.branch || '').trim();
    const list = await gh(token, `/repos/${repoOf(prm)}/commits?author=${encodeURIComponent(u.login)}&since=${ISO(ctx.since)}&per_page=100${branch ? `&sha=${encodeURIComponent(branch)}` : ''}`);
    return result(list.length, num(prm.count, 1), `${list.length} commits`, list.map((c) => ({ text: c.commit?.message?.split('\n')[0], url: c.html_url })));
  },
  async repo_created(token, u, prm, ctx) {
    const repos = (await gh(token, '/user/repos?sort=created&direction=desc&affiliation=owner&per_page=20')).filter((r) => new Date(r.created_at) >= ctx.since);
    for (const r of repos) {
      if (await gh(token, `/repos/${r.full_name}/readme`, { allow404: true })) {
        return result(1, 1, `Created ${r.full_name} with a README`, [{ text: r.full_name, url: r.html_url }]);
      }
    }
    return result(0, 1, repos.length ? 'New repository has no README yet' : 'No new repository yet', repos.map((r) => ({ text: r.full_name, url: r.html_url })));
  },
  async release(token, u, prm, ctx) {
    const list = (await gh(token, `/repos/${repoOf(prm)}/releases?per_page=20`)).filter((r) => !r.draft && r.published_at && new Date(r.published_at) >= ctx.since);
    return result(list.length ? 1 : 0, 1, list.length ? `Released ${list[0].tag_name}` : 'No new release yet', list.map((r) => ({ text: r.name || r.tag_name, url: r.html_url })));
  },
  async actions_green(token, u, prm, ctx) {
    const d = await gh(token, `/repos/${repoOf(prm)}/actions/runs?status=success&per_page=5&created=${encodeURIComponent(`>=${ISO(ctx.since)}`)}`);
    const runs = d.workflow_runs || [];
    return result(runs.length ? 1 : 0, 1, runs.length ? `${runs[0].name} passed` : 'No successful run yet', runs.map((r) => ({ text: `${r.name} #${r.run_number}`, url: r.html_url })));
  },
  async pages(token, u, prm) {
    const repo = repoOf(prm);
    const site = await gh(token, `/repos/${repo}/pages`, { allow404: true });
    if (!site) return result(0, 1, 'GitHub Pages isn’t set up yet');
    const build = await gh(token, `/repos/${repo}/pages/builds/latest`, { allow404: true });
    const ok = build?.status === 'built' || site.status === 'built';
    return result(ok ? 1 : 0, 1, ok ? 'Published' : `Pages status: ${build?.status || site.status || 'unknown'}`, [{ text: site.html_url, url: site.html_url }]);
  },
  async readme(token, u, prm, ctx) {
    const list = await gh(token, `/repos/${repoOf(prm)}/commits?path=README.md&author=${encodeURIComponent(u.login)}&since=${ISO(ctx.since)}&per_page=20`);
    return result(list.length ? 1 : 0, 1, list.length ? 'README updated' : 'No README change yet', list.map((c) => ({ text: c.commit?.message?.split('\n')[0], url: c.html_url })));
  },
  async stars(token, u, prm, ctx) {
    const list = await gh(token, '/user/starred?per_page=100', { headers: { Accept: 'application/vnd.github.star+json' } });
    const hits = list.filter((s) => new Date(s.starred_at) >= ctx.since && matches(`${s.repo.full_name} ${s.repo.description || ''} ${(s.repo.topics || []).join(' ')}`, prm.topic));
    return result(hits.length, num(prm.count, 5), `${hits.length} matching repositories starred`, hits.map((s) => ({ text: s.repo.full_name, url: s.repo.html_url })));
  },
  async gist(token, u, prm, ctx) {
    const list = (await gh(token, `/gists?since=${ISO(ctx.since)}&per_page=30`))
      .filter((g) => new Date(g.created_at) >= ctx.since && matches(`${g.description || ''} ${Object.keys(g.files || {}).join(' ')}`, prm.topic));
    return result(list.length ? 1 : 0, 1, list.length ? 'Gist shared' : 'No matching gist yet', list.map((g) => ({ text: g.description || Object.keys(g.files)[0], url: g.html_url })));
  },
};

// ----------------------------------------------------------- Google Calendar
const GCAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const endOfDay = (d) => (d ? new Date(`${d}T23:59:59`) : null);
async function gcalEvents(token, { from, to, q, single = true }) {
  const params = new URLSearchParams({ maxResults: '250', singleEvents: String(single) });
  if (single) params.set('orderBy', 'startTime');
  if (from) params.set('timeMin', ISO(from));
  if (to) params.set('timeMax', ISO(to));
  if (q) params.set('q', q);
  return (await call(`${GCAL}?${params}`, token)).items || [];
}
const evItem = (e) => ({ text: `${e.summary || '(no title)'} · ${e.start?.dateTime || e.start?.date || ''}`, url: e.htmlLink });
const hours = (e) => (e.start?.dateTime && e.end?.dateTime ? (new Date(e.end.dateTime) - new Date(e.start.dateTime)) / 3600000 : 0);

const gcalChecks = {
  async meeting(token, u, prm, ctx) {
    const want = String(prm.attendees || '').split(',').map((x) => lc(x.trim())).filter(Boolean);
    const list = await gcalEvents(token, { from: new Date(), to: endOfDay(prm.by) });
    const hits = list.filter((e) => new Date(e.created) >= ctx.since && want.every((w) => (e.attendees || []).some((a) => lc(a.email) === w)));
    return result(hits.length ? 1 : 0, 1, hits.length ? 'Meeting scheduled' : 'No new meeting with everyone invited yet', hits.map(evItem));
  },
  async video_meeting(token, u, prm, ctx) {
    const list = await gcalEvents(token, { from: new Date(), q: prm.topic });
    const hits = list.filter((e) => new Date(e.created) >= ctx.since && matches(e.summary, prm.topic) && (e.hangoutLink || e.conferenceData) && (e.attendees || []).length >= 2);
    return result(hits.length ? 1 : 0, 1, hits.length ? 'Video call scheduled' : 'No new video call with attendees yet', hits.map(evItem));
  },
  async focus_time(token, u, prm) {
    const list = await gcalEvents(token, { from: new Date(), to: endOfDay(prm.by) });
    const hits = list.filter((e) => e.eventType === 'focusTime' || matches(e.summary, prm.words || 'Focus'));
    const total = Math.round(hits.reduce((s, e) => s + hours(e), 0) * 10) / 10;
    return result(total, num(prm.hours, 6), `${total} hours of focus time blocked`, hits.map(evItem));
  },
  async events_in_range(token, u, prm, ctx) {
    const list = await gcalEvents(token, { from: prm.from ? new Date(`${prm.from}T00:00:00`) : new Date(), to: endOfDay(prm.to) });
    const hits = list.filter((e) => new Date(e.created) >= ctx.since && matches(e.summary, prm.topic));
    return result(hits.length, num(prm.count, 5), `${hits.length} matching events added`, hits.map(evItem));
  },
  async recurring(token, u, prm, ctx) {
    const list = await gcalEvents(token, { q: prm.topic, single: false });
    const hits = list.filter((e) => e.recurrence?.length && new Date(e.created) >= ctx.since && matches(e.summary, prm.topic));
    return result(hits.length ? 1 : 0, 1, hits.length ? 'Recurring event set up' : 'No new recurring event yet', hits.map(evItem));
  },
  async rsvp(token, u, prm) {
    const list = await gcalEvents(token, { from: new Date(), to: endOfDay(prm.by) });
    const invites = list.filter((e) => (e.attendees || []).some((a) => a.self && !a.organizer));
    const pending = invites.filter((e) => e.attendees.find((a) => a.self).responseStatus === 'needsAction');
    return { met: pending.length === 0, count: invites.length - pending.length, target: invites.length,
      summary: pending.length ? `${pending.length} invitations still need a reply` : `All ${invites.length} invitations answered`, items: pending.map(evItem) };
  },
  async agenda(token, u, prm) {
    const e = (await gcalEvents(token, { from: new Date(), q: prm.topic })).find((x) => matches(x.summary, prm.topic));
    const n = words(e?.description);
    return result(n, num(prm.words, 40), e ? `Agenda has ${n} words` : 'No upcoming matching meeting', e ? [evItem(e)] : []);
  },
};

// ------------------------------------------------------------------- YouTube
const YT = 'https://www.googleapis.com/youtube/v3';
async function ytUploads(token) {
  const ch = await call(`${YT}/channels?part=contentDetails&mine=true`, token);
  const pl = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!pl) throw new ApiError('No YouTube channel on this account', 404);
  return (await call(`${YT}/playlistItems?part=snippet&maxResults=50&playlistId=${pl}`, token)).items || [];
}
async function ytVideo(token, topic) {
  const item = (await ytUploads(token)).find((i) => matches(i.snippet.title, topic));
  if (!item) return null;
  return (await call(`${YT}/videos?part=snippet&id=${item.snippet.resourceId.videoId}`, token)).items?.[0] || null;
}
const ytItem = (id, title) => ({ text: title, url: `https://www.youtube.com/watch?v=${id}` });

const youtubeChecks = {
  async upload(token, u, prm, ctx) {
    const hits = (await ytUploads(token)).filter((i) => new Date(i.snippet.publishedAt) >= ctx.since && matches(i.snippet.title, prm.topic));
    return result(hits.length ? 1 : 0, 1, hits.length ? 'Video uploaded' : 'No new matching upload yet', hits.map((i) => ytItem(i.snippet.resourceId.videoId, i.snippet.title)));
  },
  async chapters(token, u, prm) {
    const v = await ytVideo(token, prm.topic);
    const stamps = (v?.snippet.description || '').match(/^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}\b/gm) || [];
    const ok = stamps.length && /^\s*0?0:00\b/.test(stamps[0]);
    return result(ok ? stamps.length : 0, num(prm.count, 3), v ? `${stamps.length} chapter timestamps${stamps.length && !ok ? ' (must start at 0:00)' : ''}` : 'No matching video', v ? [ytItem(v.id, v.snippet.title)] : []);
  },
  async video_details(token, u, prm) {
    const v = await ytVideo(token, prm.topic);
    if (!v) return result(0, 1, 'No matching video');
    const w = words(v.snippet.description);
    const t = (v.snippet.tags || []).length;
    const ok = w >= num(prm.words, 120) && t >= num(prm.tags, 8);
    return { met: ok, count: ok ? 1 : 0, target: 1, summary: `Description ${w} words, ${t} tags`, items: [ytItem(v.id, v.snippet.title)] };
  },
  async playlist(token, u, prm) {
    const list = (await call(`${YT}/playlists?part=snippet,contentDetails&mine=true&maxResults=50`, token)).items || [];
    const pl = list.find((x) => lc(x.snippet.title).includes(lc(prm.name)));
    const n = pl?.contentDetails?.itemCount || 0;
    return result(n, num(prm.count, 10), pl ? `“${pl.snippet.title}” has ${n} videos` : `No playlist named “${prm.name}” yet`,
      pl ? [{ text: pl.snippet.title, url: `https://www.youtube.com/playlist?list=${pl.id}` }] : []);
  },
  async subscriptions(token, u, prm, ctx) {
    const hits = [];
    let next = '';
    for (let page = 0; page < 4; page++) {
      const d = await call(`${YT}/subscriptions?part=snippet&mine=true&maxResults=50${next}`, token);
      for (const s of d.items || []) {
        if (new Date(s.snippet.publishedAt) >= ctx.since && matches(`${s.snippet.title} ${s.snippet.description}`, prm.topic)) {
          hits.push({ text: s.snippet.title, url: `https://www.youtube.com/channel/${s.snippet.resourceId.channelId}` });
        }
      }
      if (!d.nextPageToken) break;
      next = `&pageToken=${d.nextPageToken}`;
    }
    return result(hits.length, num(prm.count, 5), `${hits.length} matching subscriptions`, hits);
  },
  async liked_videos(token, u, prm, ctx) {
    const list = (await call(`${YT}/videos?part=snippet&myRating=like&maxResults=50`, token)).items || [];
    const hits = list.filter((v) => !ctx.baseline.has(v.id) && matches(v.snippet.title, prm.topic));
    return result(hits.length, num(prm.count, 5), `${hits.length} new matching likes`, hits.map((v) => ytItem(v.id, v.snippet.title)));
  },
};
const youtubeBaselines = {
  liked_videos: async (token) => ((await call(`${YT}/videos?part=id&myRating=like&maxResults=50`, token)).items || []),
};

// ------------------------------------------------------------------- Spotify
const SP = 'https://api.spotify.com/v1';
const spTotal = (pl) => pl?.tracks?.total ?? pl?.items?.total ?? 0;
async function spPlaylists(token) {
  const out = [];
  for (let offset = 0; offset < 200; offset += 50) {
    const d = await call(`${SP}/me/playlists?limit=50&offset=${offset}`, token);
    out.push(...(d.items || []).filter(Boolean));
    if (!d.next) break;
  }
  return out;
}
async function spRecent(token, since) {
  const d = await call(`${SP}/me/player/recently-played?limit=50&after=${new Date(since).getTime()}`, token);
  return d.items || [];
}

const spotifyChecks = {
  async playlist(token, u, prm) {
    const pl = (await spPlaylists(token)).find((x) => x.owner?.id === u.id && lc(x.name).includes(lc(prm.name)));
    const n = spTotal(pl);
    return result(n, num(prm.count, 25), pl ? `“${pl.name}” has ${n} tracks` : `No playlist named “${prm.name}” yet`, pl ? [{ text: pl.name, url: pl.external_urls?.spotify }] : []);
  },
  async collab_playlist(token, u, prm) {
    const pl = (await spPlaylists(token)).find((x) => x.owner?.id === u.id && x.collaborative && lc(x.name).includes(lc(prm.name)));
    return result(pl ? 1 : 0, 1, pl ? 'Collaborative playlist started' : 'No matching collaborative playlist yet', pl ? [{ text: pl.name, url: pl.external_urls?.spotify }] : []);
  },
  async album_listened(token, u, prm, ctx) {
    const found = (await call(`${SP}/search?type=album&limit=1&q=${encodeURIComponent(prm.album)}`, token)).albums?.items?.[0];
    if (!found) return result(0, 1, `No album found for “${prm.album}”`);
    const tracks = (await call(`${SP}/albums/${found.id}/tracks?limit=50`, token)).items || [];
    const played = new Set((await spRecent(token, ctx.since)).map((i) => i.track?.id));
    const heard = tracks.filter((t) => played.has(t.id));
    return result(heard.length, tracks.length, `${heard.length} of ${tracks.length} tracks of “${found.name}” played`, [{ text: `${found.name} — ${found.artists?.map((a) => a.name).join(', ')}`, url: found.external_urls?.spotify }]);
  },
  async artist_minutes(token, u, prm, ctx) {
    const plays = (await spRecent(token, ctx.since)).filter((i) => i.track?.artists?.some((a) => lc(a.name).includes(lc(prm.artist))));
    const minutes = Math.round(plays.reduce((s, i) => s + (i.track.duration_ms || 0), 0) / 60000);
    return result(minutes, num(prm.minutes, 30), `${minutes} minutes of ${prm.artist} played`, plays.map((i) => ({ text: i.track.name, url: i.track.external_urls?.spotify })));
  },
  async saved_tracks(token, u, prm, ctx) {
    const list = ((await call(`${SP}/me/tracks?limit=50`, token)).items || []).filter((i) => new Date(i.added_at) >= ctx.since);
    return result(list.length, num(prm.count, 10), `${list.length} tracks saved`, list.map((i) => ({ text: i.track?.name, url: i.track?.external_urls?.spotify })));
  },
  async saved_shows(token, u, prm, ctx) {
    const list = ((await call(`${SP}/me/shows?limit=50`, token)).items || [])
      .filter((i) => new Date(i.added_at) >= ctx.since && matches(`${i.show?.name} ${i.show?.description}`, prm.topic));
    return result(list.length, num(prm.count, 3), `${list.length} matching podcasts followed`, list.map((i) => ({ text: i.show?.name, url: i.show?.external_urls?.spotify })));
  },
  async followed_artists(token, u, prm, ctx) {
    const list = await spotifyBaselines.followed_artists(token);
    const fresh = list.filter((a) => !ctx.baseline.has(a.id));
    return result(fresh.length, num(prm.count, 5), `${fresh.length} new artists followed`, fresh.map((a) => ({ text: a.name, url: a.external_urls?.spotify })));
  },
};
const spotifyBaselines = {
  async followed_artists(token) {
    const out = [];
    let after = '';
    for (let page = 0; page < 6; page++) {
      const d = (await call(`${SP}/me/following?type=artist&limit=50${after}`, token)).artists || {};
      out.push(...(d.items || []));
      if (!d.cursors?.after) break;
      after = `&after=${d.cursors.after}`;
    }
    return out;
  },
};

// -------------------------------------------------------------------- Notion
const NO = 'https://api.notion.com/v1';
const noHeaders = { 'Notion-Version': '2022-06-28' };
const no = (token, path, opts = {}) => call(`${NO}${path}`, token, { ...opts, headers: noHeaders });
const plain = (rich) => (rich || []).map((r) => r.plain_text || '').join('');
const pageTitle = (pg) => plain(Object.values(pg.properties || {}).find((x) => x.type === 'title')?.title);
async function noFind(token, type, title) {
  const d = await no(token, '/search', { method: 'POST', body: { query: title, filter: { property: 'object', value: type }, sort: { direction: 'descending', timestamp: 'last_edited_time' }, page_size: 20 } });
  return (d.results || []).find((x) => matches(type === 'page' ? pageTitle(x) : plain(x.title), title)) || null;
}
async function noBlocks(token, id, depth = 0) {
  const out = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const d = await no(token, `/blocks/${id}/children?page_size=100${cursor}`);
    for (const b of d.results || []) {
      out.push(b);
      if (b.has_children && depth < 1 && out.length < 400) out.push(...(await noBlocks(token, b.id, depth + 1)));
    }
    if (!d.has_more) break;
    cursor = `&start_cursor=${d.next_cursor}`;
  }
  return out;
}
const blockText = (b) => plain(b[b.type]?.rich_text);
const noItem = (x, title) => ({ text: title, url: x.url });

const notionChecks = {
  async page_written(token, u, prm, ctx) {
    const pg = await noFind(token, 'page', prm.title);
    if (!pg || new Date(pg.created_time) < ctx.since) return result(0, num(prm.words, 300), pg ? 'The matching page existed before the task' : 'No matching page shared with the app yet');
    const n = (await noBlocks(token, pg.id)).reduce((s, b) => s + words(blockText(b)), 0);
    return result(n, num(prm.words, 300), `${n} words written`, [noItem(pg, pageTitle(pg))]);
  },
  async meeting_notes(token, u, prm, ctx) {
    const pg = await noFind(token, 'page', prm.title);
    if (!pg || new Date(pg.last_edited_time) < ctx.since) return result(0, 1, 'No matching page edited since the task started');
    const heads = (await noBlocks(token, pg.id)).filter((b) => /^heading_/.test(b.type)).map((b) => lc(blockText(b)));
    const want = String(prm.sections || '').split(',').map((x) => lc(x.trim())).filter(Boolean);
    const have = want.filter((w) => heads.some((h) => h.includes(w)));
    return result(have.length, want.length, `${have.length} of ${want.length} sections present`, [noItem(pg, pageTitle(pg))]);
  },
  async database_built(token, u, prm) {
    const db = await noFind(token, 'database', prm.title);
    if (!db) return result(0, num(prm.count, 10), 'No matching database shared with the app yet');
    const props = Object.keys(db.properties || {}).map(lc);
    const missing = String(prm.fields || '').split(',').map((x) => x.trim()).filter((f) => f && !props.includes(lc(f)));
    let rows = 0;
    let cursor;
    for (let page = 0; page < 10; page++) {
      const d = await no(token, `/databases/${db.id}/query`, { method: 'POST', body: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) } });
      rows += (d.results || []).length;
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    const r = result(missing.length ? 0 : rows, num(prm.count, 10), `${rows} rows${missing.length ? `; missing properties: ${missing.join(', ')}` : ''}`, [noItem(db, plain(db.title))]);
    return r;
  },
  async database_status(token, u, prm, ctx) {
    const db = await noFind(token, 'database', prm.title);
    if (!db) return result(0, num(prm.count, 5), 'No matching database shared with the app yet');
    const [name, prop] = Object.entries(db.properties || {}).find(([k]) => lc(k) === 'status') || [];
    if (!prop || !['status', 'select'].includes(prop.type)) return result(0, num(prm.count, 5), 'The database has no Status property');
    const d = await no(token, `/databases/${db.id}/query`, { method: 'POST', body: { page_size: 100, filter: { and: [
      { property: name, [prop.type]: { equals: prm.status } },
      { timestamp: 'last_edited_time', last_edited_time: { on_or_after: ISO(ctx.since) } },
    ] } } });
    const rows = d.results || [];
    return result(rows.length, num(prm.count, 5), `${rows.length} rows moved to ${prm.status}`, rows.map((r) => noItem(r, pageTitle(r))));
  },
  async todos_checked(token, u, prm) {
    const pg = await noFind(token, 'page', prm.title);
    if (!pg) return result(0, 1, 'No matching page shared with the app yet');
    const todos = (await noBlocks(token, pg.id)).filter((b) => b.type === 'to_do');
    const done = todos.filter((b) => b.to_do.checked).length;
    const pct = todos.length ? Math.round((done / todos.length) * 100) : 0;
    return { met: todos.length > 0 && pct >= num(prm.percent, 100), count: done, target: todos.length, summary: `${done} of ${todos.length} to-dos checked (${pct}%)`, items: [noItem(pg, pageTitle(pg))] };
  },
};

// -------------------------------------------------------------------- Strava
const ST = 'https://www.strava.com/api/v3';
async function stActivities(token, since) {
  return call(`${ST}/athlete/activities?per_page=100&after=${Math.floor(new Date(since).getTime() / 1000)}`, token);
}
const km = (m) => Math.round(m / 100) / 10;
const stItem = (a) => ({ text: `${a.name} · ${km(a.distance)} km`, url: `https://www.strava.com/activities/${a.id}` });
const isType = (a, t) => lc(a.sport_type || a.type).includes(lc(t || 'run'));

const stravaChecks = {
  async activity_distance(token, u, prm, ctx) {
    const list = (await stActivities(token, ctx.since)).filter((a) => isType(a, prm.type));
    const best = list.reduce((m, a) => Math.max(m, a.distance), 0);
    return result(km(best), num(prm.km, 5), `Longest ${prm.type || 'run'}: ${km(best)} km`, list.map(stItem));
  },
  async activity_count(token, u, prm, ctx) {
    const list = await stActivities(token, ctx.since);
    return result(list.length, num(prm.count, 3), `${list.length} activities`, list.map(stItem));
  },
  async total_distance(token, u, prm, ctx) {
    const list = await stActivities(token, ctx.since);
    const total = km(list.reduce((s, a) => s + a.distance, 0));
    return result(total, num(prm.km, 25), `${total} km in total`, list.map(stItem));
  },
  async elevation(token, u, prm, ctx) {
    const list = await stActivities(token, ctx.since);
    const best = list.reduce((m, a) => Math.max(m, a.total_elevation_gain || 0), 0);
    return result(Math.round(best), num(prm.meters, 500), `Most climbing: ${Math.round(best)} m`, list.map(stItem));
  },
  async pace(token, u, prm, ctx) {
    const runs = (await stActivities(token, ctx.since)).filter((a) => isType(a, 'run') && a.distance >= num(prm.km, 5) * 1000);
    const paces = runs.map((a) => ({ a, pace: a.moving_time / 60 / (a.distance / 1000) }));
    const best = paces.sort((x, y) => x.pace - y.pace)[0];
    const fmt = (p) => `${Math.floor(p)}:${String(Math.round((p % 1) * 60)).padStart(2, '0')}`;
    const ok = best && best.pace < num(prm.pace, 6);
    return { met: Boolean(ok), count: ok ? 1 : 0, target: 1, summary: best ? `Best pace ${fmt(best.pace)} min/km over ${km(best.a.distance)} km` : 'No long enough run yet', items: runs.map(stItem) };
  },
  async route(token, u, prm, ctx) {
    const list = (await call(`${ST}/athletes/${u.id}/routes?per_page=50`, token)).filter((r) => new Date(r.created_at) >= ctx.since && r.distance >= num(prm.km, 10) * 1000);
    return result(list.length ? 1 : 0, 1, list.length ? 'Route created' : 'No new long enough route yet', list.map((r) => ({ text: `${r.name} · ${km(r.distance)} km`, url: `https://www.strava.com/routes/${r.id_str || r.id}` })));
  },
};

// --------------------------------------------------------------------- index
export const CHECKS = { x: xChecks, github: githubChecks, gcal: gcalChecks, youtube: youtubeChecks, spotify: spotifyChecks, notion: notionChecks, strava: stravaChecks };
const BASELINES = { x: xBaselines, youtube: youtubeBaselines, spotify: spotifyBaselines };

export async function runCheck(provider, kind, token, user, params = {}, { since, baseline = [] } = {}) {
  const check = CHECKS[provider]?.[kind];
  if (!check) throw new ApiError(`Unknown check ${provider}.${kind}`, 400);
  const sinceDate = new Date(since || Date.now());
  if (Number.isNaN(sinceDate.getTime())) throw new ApiError('Bad start time', 400);
  return check(token, user || {}, params, { since: sinceDate, baseline: new Set(baseline.map(String)) });
}

export async function takeBaseline(provider, kind, token, user) {
  const fn = BASELINES[provider]?.[kind];
  if (!fn) return [];
  return (await fn(token, user || {})).map((x) => String(x.id)).slice(0, 2000);
}

// Who signed in: kept with the token so checks know the account.
export async function whoAmI(provider, token, tokenData = {}) {
  switch (provider) {
    case 'x': {
      const d = await call(`${X}/users/me`, token);
      return { id: d.data.id, name: `@${d.data.username}` };
    }
    case 'github': {
      const d = await gh(token, '/user');
      return { id: d.id, login: d.login, name: d.login };
    }
    case 'gcal':
    case 'youtube': {
      const d = await call('https://www.googleapis.com/oauth2/v3/userinfo', token).catch(() => ({}));
      return { id: d.sub || null, name: d.email || 'Google account' };
    }
    case 'spotify': {
      const d = await call(`${SP}/me`, token);
      return { id: d.id, name: d.display_name || d.id };
    }
    case 'notion':
      return { id: tokenData.bot_id || null, name: tokenData.workspace_name || 'Notion workspace' };
    case 'strava': {
      const a = tokenData.athlete || (await call(`${ST}/athlete`, token));
      return { id: a.id, name: [a.firstname, a.lastname].filter(Boolean).join(' ') || `Athlete ${a.id}` };
    }
    default:
      return null;
  }
}
