// Tasks done on sites that need a sign-in: X, GitHub, Google Calendar, YouTube, Spotify,
// Notion and Strava.
//
// They run in the cloud browser (api/cloud-browser.js, app/js/cloud-browser.js): a real Chrome
// in the cloud, shown in the app as a live view. The person signs in to the site there once;
// then they do the task themselves, or press "Do the task for me" and the AI agent does it.
// The browser monitor reads that browser (page image, text, what was clicked and typed) and
// sends the task for review when the "done" text is met, like any other task.
//
// Titles and "done" texts use {param} placeholders the delegator fills in. Tasks marked
// `human` need the person themselves (reading, listening, running): the agent can't do them.

export const PROVIDERS = {
  x: { name: 'X', what: 'Posts, replies, likes, bookmarks, follows and lists' },
  github: { name: 'GitHub', what: 'Pull requests, issues, reviews, commits, releases and repositories' },
  gcal: { name: 'Google Calendar', what: 'Events, meetings, focus time and invitations' },
  youtube: { name: 'YouTube', what: 'Uploads, playlists, subscriptions and video details' },
  spotify: { name: 'Spotify', what: 'Listening, playlists, saved music and podcasts' },
  notion: { name: 'Notion', what: 'Pages, databases, to-dos and notes' },
  strava: { name: 'Strava', what: 'Runs, rides, workouts and routes' },
};

const p = (key, label, type = 'text', def = '', placeholder = '') => ({ key, label, type, default: def, placeholder });
const TOPIC = p('topic', 'Topic or search terms', 'text', '', 'e.g. AI regulation -is:retweet lang:en');
const COUNT = (def, label = 'How many') => p('count', label, 'number', def);
const REPO = p('repo', 'Repository (owner/name)', 'text', '', 'e.g. acme/website');
const task = (provider, id, kind, title, done, params, { min = 30, level = 1, human = false } = {}) =>
  ({ id: `${provider}-${id}`, provider, kind: `${provider}.${kind}`, title, done, params, min, level, human });

export const INTEGRATION_TASKS = [
  // ---------------------------------------------------------------- X
  task('x', 'read', 'reader_read', 'Read {count} X posts about {topic}',
    'Searched X for {topic} and read at least {count} posts about it, each on screen long enough to read (the monitor sees the posts go by).',
    [TOPIC, COUNT(20)], { min: 20, human: true }),
  task('x', 'label', 'reader_label', 'Read and label {count} X posts about {topic}',
    'Read at least {count} posts about {topic} on X and, for each, wrote its link, a label ({labels}) and a one-line reason in a note open in the cloud browser (a Google Doc or Notion page).',
    [TOPIC, COUNT(20), p('labels', 'Labels to choose from', 'text', 'literal, sarcastic, joke, angry, misleading, unclear')], { min: 40, level: 2, human: true }),
  task('x', 'bookmark', 'bookmarks', 'Bookmark {count} X posts about {topic}',
    'At least {count} new bookmarks on X whose text matches {topic}.', [TOPIC, COUNT(5)], { min: 20 }),
  task('x', 'like', 'likes', 'Like {count} X posts about {topic}',
    'At least {count} newly liked posts on X whose text matches {topic}.', [TOPIC, COUNT(10)], { min: 15 }),
  task('x', 'reply', 'replies', 'Reply to {count} X posts about {topic}',
    'At least {count} replies posted on X since the task started, to posts matching {topic}.', [TOPIC, COUNT(3)], { min: 30, level: 2 }),
  task('x', 'post', 'posts', 'Publish an X post about {topic}',
    'A post published on X since the task started whose text matches {topic}.', [TOPIC], { min: 15 }),
  task('x', 'thread', 'thread', 'Publish an X thread of {count} posts about {topic}',
    'A thread of at least {count} connected posts published since the task started, matching {topic}.', [TOPIC, COUNT(5, 'Posts in the thread')], { min: 60, level: 2 }),
  task('x', 'quote', 'quotes', 'Quote-post {count} X posts about {topic}',
    'At least {count} quote posts published since the task started, matching {topic}.', [TOPIC, COUNT(3)], { min: 30 }),
  task('x', 'media', 'media_post', 'Publish an X post with an image or video about {topic}',
    'A post with attached media, published since the task started, matching {topic}.', [TOPIC], { min: 30 }),
  task('x', 'follow', 'follows', 'Follow {count} X accounts about {topic}',
    'At least {count} newly followed accounts whose name or bio matches {topic}.', [TOPIC, COUNT(10)], { min: 30 }),
  task('x', 'list', 'list', 'Build an X list “{name}” with {count} accounts',
    'An X list named {name} owned by the assignee with at least {count} members.',
    [p('name', 'List name', 'text', '', 'e.g. Climate researchers'), COUNT(15, 'Members')], { min: 45, level: 2 }),
  task('x', 'pin', 'pinned', 'Pin a new X post about {topic}',
    'The profile’s pinned post is a post published since the task started, matching {topic}.', [TOPIC], { min: 15 }),
  task('x', 'bio', 'bio', 'Update the X bio to mention {text}',
    'The X profile bio contains {text}.', [p('text', 'Text the bio must contain', 'text', '', 'e.g. Head of Growth at Acme')], { min: 10 }),

  // ---------------------------------------------------------------- GitHub
  task('github', 'pr', 'prs_opened', 'Open {count} pull request(s) on {repo}',
    'At least {count} pull requests opened by the assignee on {repo} since the task started.', [REPO, COUNT(1)], { min: 120, level: 2 }),
  task('github', 'pr-merged', 'prs_merged', 'Get {count} pull request(s) merged on {repo}',
    'At least {count} of the assignee’s pull requests on {repo} merged since the task started.', [REPO, COUNT(1)], { min: 180, level: 3 }),
  task('github', 'review', 'reviews', 'Review {count} pull requests on {repo}',
    'At least {count} pull requests on {repo} reviewed by the assignee since the task started.', [REPO, COUNT(3)], { min: 90, level: 2 }),
  task('github', 'issue', 'issues_opened', 'File {count} issue(s) on {repo}',
    'At least {count} issues opened by the assignee on {repo} since the task started.', [REPO, COUNT(1)], { min: 30 }),
  task('github', 'triage', 'issues_commented', 'Triage {count} issues on {repo}',
    'Comments by the assignee on at least {count} issues of {repo} since the task started.', [REPO, COUNT(5)], { min: 60, level: 2 }),
  task('github', 'close', 'issues_closed', 'Close {count} issues assigned on {repo}',
    'At least {count} issues on {repo} assigned to the assignee and closed since the task started.', [REPO, COUNT(3)], { min: 120, level: 2 }),
  task('github', 'commits', 'commits', 'Push {count} commits to {repo}',
    'At least {count} commits by the assignee on {repo}’s default branch (or the branch given) since the task started.',
    [REPO, COUNT(1), p('branch', 'Branch (optional)', 'text', '')], { min: 60, level: 2 }),
  task('github', 'repo', 'repo_created', 'Create a GitHub repository with a README',
    'A repository created by the assignee since the task started, containing a README.', [], { min: 15 }),
  task('github', 'release', 'release', 'Publish a release on {repo}',
    'A release published on {repo} since the task started.', [REPO], { min: 30, level: 2 }),
  task('github', 'ci', 'actions_green', 'Get a passing GitHub Actions run on {repo}',
    'A GitHub Actions workflow run on {repo} that succeeded since the task started.', [REPO], { min: 60, level: 2 }),
  task('github', 'pages', 'pages', 'Publish {repo} with GitHub Pages',
    'GitHub Pages is set up for {repo} and its latest build succeeded.', [REPO], { min: 45, level: 2 }),
  task('github', 'readme', 'readme', 'Update the README of {repo}',
    'A commit since the task started that changes README.md on {repo}.', [REPO], { min: 45 }),
  task('github', 'star', 'stars', 'Star {count} GitHub repositories about {topic}',
    'At least {count} repositories starred since the task started whose name or description matches {topic}.',
    [p('topic', 'Topic', 'text', '', 'e.g. vector database'), COUNT(5)], { min: 30 }),
  task('github', 'gist', 'gist', 'Share a GitHub gist about {topic}',
    'A gist created since the task started whose description or file names match {topic}.', [p('topic', 'Topic', 'text', '')], { min: 20 }),

  // ---------------------------------------------------------------- Google Calendar
  task('gcal', 'meeting', 'meeting', 'Schedule a meeting with {attendees}',
    'An event created since the task started with all of {attendees} invited, starting before {by}.',
    [p('attendees', 'Attendee emails (comma-separated)', 'text', ''), p('by', 'Meeting must start before', 'date', '')], { min: 15 }),
  task('gcal', 'video', 'video_meeting', 'Schedule a video call about {topic}',
    'An event created since the task started, titled with {topic}, with a video call link and at least one other attendee.',
    [p('topic', 'Topic or title words', 'text', '')], { min: 15 }),
  task('gcal', 'focus', 'focus_time', 'Block {hours} hours of focus time before {by}',
    'Events titled “Focus” (or the words given) totalling at least {hours} hours between now and {by}.',
    [p('hours', 'Hours', 'number', 6), p('by', 'By date', 'date', ''), p('words', 'Event title words', 'text', 'Focus')], { min: 10 }),
  task('gcal', 'itinerary', 'events_in_range', 'Put {count} events for {topic} on the calendar',
    'At least {count} events created since the task started, between {from} and {to}, titled with {topic}.',
    [p('topic', 'Title words', 'text', '', 'e.g. Lisbon trip'), COUNT(5), p('from', 'From', 'date', ''), p('to', 'To', 'date', '')], { min: 45 }),
  task('gcal', 'recurring', 'recurring', 'Set up a recurring “{topic}” event',
    'A recurring event created since the task started, titled with {topic}.', [p('topic', 'Title words', 'text', '', 'e.g. Weekly 1:1')], { min: 10 }),
  task('gcal', 'rsvp', 'rsvp', 'Answer every pending calendar invitation before {by}',
    'No invitations between now and {by} still waiting for the assignee’s reply.', [p('by', 'Up to date', 'date', '')], { min: 15 }),
  task('gcal', 'agenda', 'agenda', 'Add an agenda to the “{topic}” meeting',
    'The next event titled with {topic} has a description of at least {words} words.',
    [p('topic', 'Meeting title words', 'text', ''), p('words', 'Minimum words', 'number', 40)], { min: 20 }),

  // ---------------------------------------------------------------- YouTube
  task('youtube', 'upload', 'upload', 'Upload a YouTube video about {topic}',
    'A video uploaded to the assignee’s channel since the task started, titled with {topic}.', [p('topic', 'Title words', 'text', '')], { min: 120, level: 2 }),
  task('youtube', 'chapters', 'chapters', 'Add chapters to the “{topic}” video',
    'The channel’s video titled with {topic} has at least {count} chapter timestamps (starting at 0:00) in its description.',
    [p('topic', 'Video title words', 'text', ''), COUNT(3, 'Chapters')], { min: 30 }),
  task('youtube', 'seo', 'video_details', 'Write the title, description and tags for “{topic}”',
    'The channel’s video titled with {topic} has a description of at least {words} words and at least {tags} tags.',
    [p('topic', 'Video title words', 'text', ''), p('words', 'Minimum description words', 'number', 120), p('tags', 'Minimum tags', 'number', 8)], { min: 30 }),
  task('youtube', 'playlist', 'playlist', 'Make a YouTube playlist “{name}” with {count} videos',
    'A playlist named {name} on the assignee’s channel with at least {count} videos.',
    [p('name', 'Playlist name', 'text', ''), COUNT(10, 'Videos')], { min: 30 }),
  task('youtube', 'subscribe', 'subscriptions', 'Subscribe to {count} YouTube channels about {topic}',
    'At least {count} subscriptions added since the task started to channels whose name or description matches {topic}.',
    [p('topic', 'Topic', 'text', ''), COUNT(5)], { min: 20 }),
  task('youtube', 'like', 'liked_videos', 'Like {count} YouTube videos about {topic}',
    'At least {count} newly liked videos whose title matches {topic}.', [p('topic', 'Topic', 'text', ''), COUNT(5)], { min: 30 }),

  // ---------------------------------------------------------------- Spotify
  task('spotify', 'playlist', 'playlist', 'Make a Spotify playlist “{name}” with {count} tracks',
    'A playlist named {name} owned by the assignee with at least {count} tracks.',
    [p('name', 'Playlist name', 'text', '', 'e.g. Launch party'), COUNT(25, 'Tracks')], { min: 30 }),
  task('spotify', 'collab', 'collab_playlist', 'Start a collaborative Spotify playlist “{name}”',
    'A collaborative playlist named {name} owned by the assignee.', [p('name', 'Playlist name', 'text', '')], { min: 10 }),
  task('spotify', 'album', 'album_listened', 'Listen to the album “{album}”',
    'Every track of the album {album} played since the task started.', [p('album', 'Album name (and artist)', 'text', '')], { min: 60, human: true }),
  task('spotify', 'artist', 'artist_minutes', 'Listen to {minutes} minutes of {artist}',
    'At least {minutes} minutes of {artist} played since the task started (Spotify keeps the last 50 plays).',
    [p('artist', 'Artist', 'text', ''), p('minutes', 'Minutes', 'number', 30)], { min: 30, human: true }),
  task('spotify', 'save', 'saved_tracks', 'Save {count} tracks to Liked Songs',
    'At least {count} tracks saved to the library since the task started.', [COUNT(10)], { min: 20 }),
  task('spotify', 'podcast', 'saved_shows', 'Follow {count} podcasts about {topic}',
    'At least {count} podcasts saved since the task started whose name or description matches {topic}.',
    [p('topic', 'Topic', 'text', ''), COUNT(3)], { min: 20 }),
  task('spotify', 'follow', 'followed_artists', 'Follow {count} new artists',
    'At least {count} newly followed artists.', [COUNT(5)], { min: 15 }),

  // ---------------------------------------------------------------- Notion
  task('notion', 'page', 'page_written', 'Write a Notion page “{title}” of {words}+ words',
    'A page titled with {title}, created since the task started, with at least {words} words.',
    [p('title', 'Page title words', 'text', ''), p('words', 'Minimum words', 'number', 300)], { min: 60 }),
  task('notion', 'notes', 'meeting_notes', 'Write meeting notes for “{title}”',
    'A page titled with {title}, edited since the task started, with headings for {sections}.',
    [p('title', 'Page title words', 'text', ''), p('sections', 'Sections (comma-separated)', 'text', 'Agenda, Decisions, Action items')], { min: 30 }),
  task('notion', 'database', 'database_built', 'Build a Notion database “{title}” with {count} rows',
    'A database titled with {title} with the properties {fields} and at least {count} rows.',
    [p('title', 'Database title words', 'text', ''), p('fields', 'Properties (comma-separated)', 'text', 'Name, Status, Owner'), COUNT(10, 'Rows')], { min: 60, level: 2 }),
  task('notion', 'status', 'database_status', 'Move {count} rows of “{title}” to {status}',
    'At least {count} rows of the database titled with {title} have {status} in their Status property, edited since the task started.',
    [p('title', 'Database title words', 'text', ''), p('status', 'Status value', 'text', 'Done'), COUNT(5)], { min: 30 }),
  task('notion', 'todos', 'todos_checked', 'Check off the to-dos on “{title}”',
    'At least {percent}% of the to-do items on the page titled with {title} are checked.',
    [p('title', 'Page title words', 'text', ''), p('percent', 'Percent done', 'number', 100)], { min: 30 }),

  // ---------------------------------------------------------------- Strava
  task('strava', 'run', 'activity_distance', 'Run {km} km',
    'A run of at least {km} km recorded since the task started.', [p('km', 'Kilometres', 'number', 5), p('type', 'Activity type', 'text', 'Run')], { min: 40, human: true }),
  task('strava', 'ride', 'activity_distance', 'Ride {km} km',
    'A ride of at least {km} km recorded since the task started.', [p('km', 'Kilometres', 'number', 30), p('type', 'Activity type', 'text', 'Ride')], { min: 90, human: true }),
  task('strava', 'workouts', 'activity_count', 'Log {count} workouts',
    'At least {count} activities recorded since the task started.', [COUNT(3, 'Workouts')], { min: 120, human: true }),
  task('strava', 'total', 'total_distance', 'Cover {km} km in total',
    'Activities since the task started totalling at least {km} km.', [p('km', 'Kilometres', 'number', 25)], { min: 180, human: true }),
  task('strava', 'climb', 'elevation', 'Climb {meters} m in one activity',
    'An activity since the task started with at least {meters} m of elevation gain.', [p('meters', 'Metres', 'number', 500)], { min: 120, level: 2, human: true }),
  task('strava', 'pace', 'pace', 'Run {km} km faster than {pace} min/km',
    'A run since the task started of at least {km} km at an average pace under {pace} min/km.',
    [p('km', 'Kilometres', 'number', 5), p('pace', 'Pace (min/km)', 'number', 6)], { min: 40, level: 2, human: true }),
  task('strava', 'route', 'route', 'Create a Strava route of {km} km',
    'A route created since the task started of at least {km} km.', [p('km', 'Kilometres', 'number', 10)], { min: 30 }),
];

export function fillTemplate(text, params) {
  return String(text).replace(/\{(\w+)\}/g, (_, k) => (params?.[k] !== undefined && params[k] !== '' ? String(params[k]) : `{${k}}`));
}

export function defaultParams(t) {
  return Object.fromEntries(t.params.map((x) => [x.key, x.default]));
}

export function integrationTaskById(id) {
  return INTEGRATION_TASKS.find((t) => t.id === id) || null;
}

export function integrationTaskByKind(kind, provider) {
  return INTEGRATION_TASKS.find((t) => t.kind === kind && (!provider || t.provider === provider)) || null;
}
