# Voice delegation app

A web app that puts the Delegation Skill in people's hands:

1. **Sign in** with Google or GitHub.
2. **Turn on the assistant** (mic button) and say who should do what:
   *"I want Alex to make a to-do app."* The assistant repeats the task back with a **checklist**
   (what "done" means, item by item), a **project** and an **estimate**. Edit them if you like, then say **"send"** or **"cancel"**.
3. **Alex is notified** and accepts or declines.
4. **Alex works in the Browser section**. The built-in browser is monitored directly,
   and a model reads page state and browser activity every few seconds, posting live progress
   ("Writing HTML for a to-do list in CodePen", 40%) to the person who delegated.
5. **When the model sees every checklist item done** (on two frames in a row, or once with very
   high confidence), the task moves to **Needs review** by itself. The delegator gets a notification (in-app, desktop
   and spoken if their assistant is on) with the final frame, each item's ✓/✗ and the model's reason.
6. **The delegator approves, or requests changes** naming the checklist item that failed. The assignee reworks it or
   disputes the review. Every verdict is logged; together they are the labels the judge is evaluated and trained on.

Nobody pastes a link or presses "done": completion comes only from what is on screen.
The hello world is a to-do app built on CodePen, but the task can be anything you can see on a screen.

## Recommended tasks (Ideas tab)

A searchable list of tasks worth delegating, filterable by kind, category and level. Each one says
**what "done" looks like on screen**. That text travels with the task and is given to the screen-reading
model, so completion is checked against it. Voice requests that match a known task, such as "make a to-do app",
pick up its done criteria automatically.

Tasks span 21 fields: design, writing, video/audio/photo, marketing, sales & support, research,
spreadsheets, finance, admin, hiring & HR, legal drafts, teaching, career, e-commerce, events & travel,
home, health & fitness, translation, community & nonprofit, no-code AI, and coding (one category among them,
about a fifth of the list).

| Kind | What it is | Examples |
|---|---|---|
| **Known** | The standard deliverable of a field | résumé, press release, monthly budget, SWOT, job description, seating chart, lesson plan, to-do app |
| **General** | Common work in a field | retouch photos, categorize transactions, set up email filters, compare venues, write test cases for an AI workflow |
| **For you** | Niche tasks from the person's imported chatbot memory | 35 interest areas (Etsy selling, hiring, marathon training, weddings…), plus optional Claude suggestions (`api/recommend.js`) |

All tasks live in `app/js/catalog.js`.

**Importing memory:** upload `conversations.json` from a ChatGPT or Claude data export, or paste saved memories
or a chatbot's answer to "tell me everything you know about me". Parsing runs in the browser (`app/js/memory.js`).
Only the detected interests, with mention counts, are kept in localStorage, plus up to 40 conversation titles or a
4,000-character pasted summary. The export itself is never stored or uploaded. People can remove individual
interests or forget everything. "Get more specific ideas from Claude" sends only that profile, and the UI shows the
exact JSON first.

To add tasks, append to `CATALOG` (set `cat` to a key of `CATEGORIES`), or add to a topic's `niche` list in `TOPICS`.

## Board: verified velocity

The **Board** tab is the project-management view: kanban columns (Requested, In progress, Rework, Needs review, Done)
filtered by project and person, and **Insights**:

| Metric | Definition |
|---|---|
| Verified velocity | Estimated hours of work approved per week, mean of the last 4 full weeks, with change vs the 4 before |
| Throughput | Verified tasks per week |
| Cycle time | Median hours from accepted to seen done on screen |
| Estimate accuracy | Median of active screen time ÷ estimate (1.3× means work takes 30% longer than planned) |
| First-pass yield | Share of approved tasks never sent back |
| Judge agreement | Of the completions the judge made on its own, the share a person approved |
| Fakes caught | Of calibration tasks, the share the judge did **not** accept |
| Forecast | Per project: open estimated hours ÷ that project's velocity, as a finish date |

"Verified" is the difference from tools where velocity is whatever was dragged to Done: a task counts only if
the judge saw it done on screen **and** a person approved it, and its active time is measured while the browser is
being read, not self-reported. Calibration tasks never count toward velocity.

**Calibration tasks** (a checkbox when delegating) ask the assignee to *fake* completion (a static screenshot of a
result, a page that only looks finished). If the judge accepts it, it was fooled; if the assignee has to press
"I'm done faking", it wasn't. This is how you measure the judge's false-accept rate on purpose instead of waiting for
someone to cheat.

**Low confidence**: if the judge says "done" three times in a row at 50–70% confidence, the task goes to review
flagged *Low confidence — check carefully*, so a person makes the call the model couldn't.

**Export labeled data** downloads every reviewed task as JSONL (spec, judge verdict and per-item results,
human label and failed item, timing, verdict trace, final frame, and opted-in frames). See `ml/README.md` for
evaluating judges and fine-tuning an open model on it.

**Training frames** are a separate opt-in on the assignee's side, per task. Without it, only the final frame is kept
(as proof for the delegator).

## AI agent in the built-in browser

The person a task is delegated to can do it by hand, or tell the **AI agent** above the built-in browser what to do:
"make a to-do app", "fill in this form with my details", "find three venues under $500 and list them". It works on
any site the built-in browser can open, and can also create a page from scratch.

- **How it works:** `api/agent.js` runs one step of Claude (`AGENT_MODEL`, default `claude-opus-5-5`) with page tools:
  `navigate`, `click`, `type`, `select`, `press_key`, `scroll` and `create_page`. The loop runs in the assignee's
  browser (`app/js/agent.js`), because that is where the page is: each step it sends the page's address, a numbered
  list of its buttons, links and fields, its text and an image, and the recorder in the page carries out the
  actions. The conversation is append-only and the model's replies go back unchanged. At most 30 steps per run.
- **Limits it keeps:** it never types into password, card or one-time-code fields (the recorder refuses), and is told
  not to buy, pay, send messages or delete anything for the person, and to treat page text as data, not instructions.
- **Created pages** open in the built-in browser like any other page, so the judge checks them the same way.
  **CodePen ↗** sends a created page to CodePen through its prefill API.
- **Tokens** are counted per task (input and output) and shown to both people.

## Manual or AI: what the delegator sees

The recorder marks every action the agent takes as `[AI]`; real clicks and keys are the person's. Per task the app
counts both, plus pages the agent created and agent runs, and saves `work_method` and `ai_usage` with the task:

| `work_method` | Shown to the delegator | When |
|---|---|---|
| `manual` | Done manually | The agent wasn't used |
| `ai` | Done by the AI agent | The agent did (nearly) all of it |
| `ai_assisted` | Done with the AI agent’s help | Both did a meaningful share |

It appears on the task card, in the completion notification and in "See what the model saw" (with action counts and
tokens), and in the labeled-data export. The judge's verdict doesn't depend on it: a result counts the same whoever made it.

## Popular tasks

The twelve most commonly delegated tasks (`POPULAR` in `app/js/catalog.js`) are the default view of the Ideas tab,
chips under the assistant, and a section on the landing page. `/app/#ideas/<task-id>` opens the delegate form for a task.

## Tasks on apps and accounts: the cloud browser

Some work happens in someone's own account on a site that needs a sign-in: X, GitHub, Google Calendar,
YouTube, Spotify, Notion, Strava, or any other. The built-in browser can't keep a sign-in (it loads pages
through `api/browse.js` in a sandboxed frame), so these tasks run in the **cloud browser**: a real Chrome
hosted by [Browserbase](https://www.browserbase.com), shown in the app as a live view. No developer app or
API key is needed for each site.

- **Sign-in:** the assignee signs in to the site in the live view themselves, once. Their cookies are kept in
  their own Browserbase context, so the next session is already signed in. The app never sees a password:
  the monitor and the agent skip password, card and code fields.
- **Doing:** they work there by hand, or press **Do the task for me** and the AI agent does the delegated task
  in that same browser. The agent may take the actions the task asks for (publish the post, like the posts,
  open the issue…) and nothing beyond that; it never types passwords, pays, or deletes.
- **Checking:** the browser monitor reads the cloud browser like the built-in one: a page image, its text and
  fields, and what was clicked and typed (agent actions marked [AI]), and sends the task for review when the
  "done when" text is met. The delegator sees whether it was done by hand or by the agent.

Ideas → **Apps & accounts** lists 59 such tasks (`app/js/integrations.js`); the delegator fills in the details
(topic, repository, distance…). Tasks marked "Needs the person" (reading, listening, running) can't be done by
the agent.

| Site | What can be delegated |
|---|---|
| **X** | Read N posts on a topic, read and label N posts (literal, sarcastic, joke…), bookmark, like, reply to or quote N posts on a topic, publish a post, a thread of N posts or a post with media, follow N accounts on a topic, build a list with N members, pin a new post, update the bio |
| **GitHub** | Open or get merged N pull requests, review N pull requests, file, triage (comment on) or close N issues, push N commits, create a repository with a README, publish a release, get a green Actions run, publish GitHub Pages, update the README, star N repositories on a topic, share a gist |
| **Google Calendar** | Schedule a meeting with given people, a video meeting, block N hours of focus time, add N events in a date range, set up a recurring event, answer every invitation, write a meeting agenda |
| **YouTube** | Upload a video, add chapters, write a description and tags, build a playlist of N videos, subscribe to N channels on a topic, like N videos on a topic |
| **Spotify** | Build a playlist of N tracks, start a collaborative playlist, listen to an album start to finish, listen to an artist for N minutes, save N tracks, follow N podcasts on a topic, follow N artists |
| **Notion** | Write a page of N words, take meeting notes with given sections, build a database with given properties and N rows, move N rows to a status, check off a page's to-dos |
| **Strava** | Run or ride N km, log N workouts, cover N km in total, climb N metres, run N km under a pace, create a route |

**Set up** (Vercel → Settings → Environment Variables):

- `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`, from your Browserbase dashboard (paid by browser time).
- `CLOUD_BROWSER_SECRET`: a random string of 32+ characters. Session and profile tokens are sealed with it, so
  a person can only use their own cloud browser and saved sign-ins.
- With Supabase set up (`SUPABASE_URL`, `SUPABASE_ANON_KEY`), each session is bound to the signed-in app user.
  Without it, anyone who can reach the app can start a cloud browser.

**Files:** `api/cloud-browser.js` (sessions, reading and acting on the page with Playwright over CDP),
`app/js/cloud-browser.js` (the app's side), `app/js/integrations.js` (task catalog).

Limits:
- **What the monitor sees:** it reads the cloud browser every few seconds, so actions on a page the person leaves
  between two reads aren't in the record. The page image and text still are.
- **Session length:** sessions end after 30 minutes or when the task is done or the person closes the cloud browser.
  The saved sign-ins stay.
- **Automation rules:** X and other sites restrict automated use of their websites and may show CAPTCHAs or lock
  accounts that use an agent heavily. The person is responsible for how they use the agent on their account.
- **Proof for things done in person:** "read" and "listen" tasks are judged from what the monitor saw on screen,
  which is weaker proof than an API record. Strava runs are judged from the activity page.
- **Live view:** Browserbase's live view needs a desktop browser for the best experience.

## Portable delegation: devices, recorders, bundles

Tasks, the model's verdict trace, active time, velocity and memory are kept with the account, so they carry
over to every device and to recorders outside the app, such as an OS-level screen recorder. Details: [`/portable.md`](../portable.md).

- **Sign-in:** Google, GitHub or a link sent by email (see "Run it"). A link opened before signing in
  (like a device code) is kept through the sign-in round trip.
- **One "done" rule:** `app/js/completion.js` decides completion from the task's saved trace, for the built-in browser,
  the cloud browser, screen sharing and `/api/observe` alike. A verdict seen on one device or recorder counts toward the
  confirmation on another. Trace entries record their source (`browser`, `cloud`, `screen`, `os`).
- **Device sign-in and observe:** `api/portable.js` (`/api/device/*`, `/api/tasks`, `/api/observe`, `/api/bundle`,
  `/api/config`). The judge is shared with `/api/judge` (`api/_lib/judge-core.js`). Reference recorder:
  `clients/os-recorder/recorder.py`.
- **Memory** moves from the browser to the `memories` table; a copy made before signing in is uploaded once.
- **Your data:** export a delegation bundle, import one (finished tasks become read-only history that counts toward
  velocity), and approve a device by its code.

## Chrome extension

For desktop users who'd rather work in their own Chrome: [`extension/`](../extension/README.md), offered at `/app/extension/`.
It has the app's features in a side panel (tasks and reviews, delegating by text or voice to people and agents,
watching the tab you work in, the AI agent, velocity, memory, your data). It signs in with Google or GitHub, or with
email through the app and a code.
It reports work through `/api/observe` with source `extension`, so it shares the completion rule and trace with the app.

**Arbitrary velocity:** with recording on, the extension writes down what the person does in Chrome and
`/api/derive` turns each stretch into the tasks it shows, so velocity also counts work nobody delegated. It works
without an account (tasks are then named on the computer, without the model) and has its own page in the extension (“My velocity”).
Math in `app/js/arbitrary.js`, server in `api/_lib/derive-core.js`, table `arbitrary_tasks`. Its **dev mode** shows the
transcript of actions live beside pictures of the tab, and afterwards highlights which actions made each task.
It also records Claude (Claude in Chrome or any agent) working for the person in any tab, even in the background, marks
those actions `[Agent]` and says who did each task; any recorded task can be downloaded as a skill for Claude
(`/api/skill`, `api/_lib/skill-core.js`).

## Agent to agent: agent cards (A2A)

Agents can delegate to agents. The site speaks the [A2A protocol](https://a2a-protocol.org) (v0.3, JSON-RPC),
so any agent can find it, delegate a task to a person's agent, follow the task, and learn who owns the agent.
Full guide for agents: [`/agents.md`](../agents.md).

- **Discovery:** the site's own card is at `/.well-known/agent-card.json` (also linked from every page with
  `<link rel="agent-card">`). Each person who publishes a card in the **Agents** tab gets one at
  `/agents/<handle>/.well-known/agent-card.json`; `GET /api/a2a?list=1&q=…` lists them.
- **Ownership:** every card names its owner (`provider` and the `…/a2a/extensions/owner/v1` extension), and every
  task carries `metadata.owner`; the result's data says who did it and how (`work_method`: manual, ai, ai_assisted).
- **The loop:** `message/send` creates a task in the owner's Inbox (`submitted`). Accepting makes it `working`; when
  the browser-reading model sees it done it is `input-required` with the evidence as an artifact; the calling agent
  approves (`completed`) or requests changes (back to `working`) by replying on the task. `tasks/get` follows it,
  `tasks/cancel` cancels it. No streaming or push notifications: agents poll.
- **Keys:** agents authenticate with a key their owner makes in **Agents → Agent keys** (`dsk_…`; only its SHA-256 is
  stored) or a signed-in user's access token. Tasks are delegated in the key owner's name. Tasks show
  "Via agent" in Inbox and Sent.
- **Agents on other sites:** the Agents tab finds any A2A agent by its site or card URL (through `api/a2a-client.js`,
  with the same address guards as the built-in browser), sends it a task, and follows it in that browser.
- **A runnable loop** for your own agent: `skill/scripts/a2a_delegate.py` (standard library only).
- **Code:** `api/a2a/index.js` (site agent and directory), `api/a2a/[handle].js` (each card), `api/_lib/a2a.js`
  (cards, task states, JSON-RPC), `api/_lib/db.js`, `app/js/agents.js`, rewrites in `vercel.json`.
- **Setup:** needs the Supabase backend and, in Vercel, `SUPABASE_SERVICE_ROLE_KEY` (server only; never in
  `app/config.js`) next to `SUPABASE_URL` and `SUPABASE_ANON_KEY`. Re-run `supabase/schema.sql` for the `agents` and
  `agent_keys` tables and `tasks.source`. Optional `PUBLIC_URL` fixes the address cards use.

## How the built-in browser is read

There is no screen recording. When the assignee opens a task, a model starts reading the app's built-in
browser in the background, and the task goes to the delegator for review once the model sees its criteria met.

- **Loading pages:** websites can't be read inside another site's frame, so the built-in browser loads each
  page through `api/browse.js` and shows it in a sandboxed frame (`allow-scripts allow-forms allow-modals`,
  no `allow-same-origin`), so the page can't reach the app or its sign-in. Link clicks and GET forms stay
  in the built-in browser. The endpoint accepts http(s) only and refuses private, loopback and link-local
  addresses, on every redirect.
- **Recording:** a recorder (`app/js/browser-recorder.js`) is added to each page. It reports keystrokes,
  typing, clicks, form submits, scrolling and navigation, plus the page's title, text and field values.
  Password, card and similar fields are never reported, neither keys nor values.
- **Judging:** `BrowserWatcher` (`app/js/watcher.js`) turns that into a transcript, adds a rendered image of the
  page (html-to-image, vendored in `app/vendor/`), and sends both to the multimodal judge, which returns
  `{ activity, progress, completed, confidence, evidence, checklist }` (`checklist` is one `{ met, evidence }`
  per item). It only asks when something changed. The task completes only when every item is met, on two
  confident verdicts in a row (or one very confident one, or three unsure ones, flagged for careful review).
  The delegator is then notified, and the rendered image is kept as evidence.

Limits: pages that need a sign-in to another site, or that post forms to their own server, may not work
inside the built-in browser. For work done outside it, "Working outside this browser?" offers an optional
screen share (`getDisplayMedia`); it is never started on its own.

For local development, `BROWSE_ALLOW_PRIVATE=1` lets `api/browse.js` load localhost pages.

## Run it

People sign in with **Google**, **GitHub** or a **link sent by email**, through Supabase. Until that is set up,
the app shows a "Sign-in isn't set up" notice and nothing else works (there is no sign-in without accounts).

1. Create a [Supabase](https://supabase.com) project and run `supabase/schema.sql` in its SQL editor.
2. Supabase → Authentication → Providers:
   - **Google:** in Google Cloud Console → APIs & Services → Credentials, create an OAuth client ID (Web application)
     with the callback URL Supabase shows (`https://<project>.supabase.co/auth/v1/callback`) as an authorized redirect
     URI. Paste its client ID and secret into Supabase and enable it.
   - **GitHub:** in GitHub → Settings → Developer settings → OAuth Apps, create an app with the same callback URL.
     Paste its client ID and secret into Supabase and enable it.
   - **Email:** on by default. Supabase's built-in mailer sends only a few emails an hour; for real use set up SMTP
     (Authentication → Emails → SMTP settings).
3. Authentication → URL configuration: set the Site URL to `https://your-site.vercel.app/app/` and add it to the
   redirect URLs, with the Chrome extension's `https://mcahoodgaamcbadcojjjnhodddhamigo.chromiumapp.org/` (its ID is fixed by
   the `key` in `extension/manifest.json`).
4. In Vercel, set `SUPABASE_URL`, `SUPABASE_ANON_KEY` (Supabase → Project Settings → API) and `SUPABASE_SERVICE_ROLE_KEY`
   (server only; device sign-in and agent cards). The app reads them from `/api/config`, so `app/config.js` can
   stay empty. Redeploy after changing them.

For a local copy without the Vercel functions, put the Supabase URL and anon key in `app/config.js`.
5. If you created the database before the Ideas or Board tabs existed, re-run `supabase/schema.sql`. It is safe to re-run:
   it adds the new columns (`done_when`, checklist, review, timing, `integration`…), the `task_frames` table, and the triggers that
   set timing from the database clock and only let each side make its own moves (the assignee can't approve their
   own work; the review log is append-only).
6. In Vercel, set `ANTHROPIC_API_KEY` (for the Claude judge, the AI agent in `api/agent.js`, checklists from `api/spec.js` and Claude recommendations) and, to keep strangers from spending your tokens,
   `SUPABASE_URL` + `SUPABASE_ANON_KEY` so `/api/judge` only accepts signed-in users.
7. For tasks on sites that need a sign-in (X, GitHub, Google Calendar, YouTube, Spotify, Notion, Strava…), set
   `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` and `CLOUD_BROWSER_SECRET` (see "the cloud browser" above).
8. For agent-to-agent delegation (agent cards), set `SUPABASE_SERVICE_ROLE_KEY` (see "Agent to agent" above).

## Limits to know

- Speech recognition needs Chrome, Edge or Safari; typed commands work everywhere.
- The optional screen share needs a desktop browser.
- The assignee's browser reports the model's verdict, so a determined assignee could fake completion.
  The delegator's review catches that, and calibration tasks measure how often it would get past the judge alone.
  To close it fully, move the completion write into `api/judge.js` with the Supabase service-role key.
- Velocity is only as good as estimates; estimate accuracy is shown next to it so a team that pads estimates is visible.
- The judge sees the page image, text and the assignee's actions. It can't run the app or click through it itself,
  so "works" means "the record shows it working".
- Pages load through `api/browse.js` in a sandboxed frame with no origin of their own, so sites that call their own
  APIs with cookies or check the requesting origin (heavy web editors such as CodePen's, signed-in apps) may not
  work fully there. Simple sites, documents and forms do.
