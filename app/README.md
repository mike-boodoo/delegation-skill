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
(as proof for the delegator). In demo mode, opted-in frames stay in the assignee's tab memory only.

In demo mode, **Load sample history** adds synthetic tasks over the last 8 weeks (marked "Sample", and the board
shows *Showing sample data*) so the charts have something to show. **Remove sample history** deletes them.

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

**Demo mode (no setup):** serve the repo (`python3 -m http.server`) and open `/app/` in two tabs.
Sign in as two names. Accounts live in that browser's localStorage, and the tabs sync with each other.

**Real accounts (Google / GitHub):**

1. Create a [Supabase](https://supabase.com) project and run `supabase/schema.sql` in its SQL editor.
2. Authentication → Providers: enable **Google** and **GitHub** (each needs an OAuth app from Google Cloud / GitHub,
   with the callback URL Supabase shows).
3. Authentication → URL configuration: add your site URL (e.g. `https://your-site.vercel.app/app/`).
4. Put the project URL and **anon** key in `app/config.js`.
5. If you created the database before the Ideas or Board tabs existed, re-run `supabase/schema.sql`. It is safe to re-run:
   it adds the new columns (`done_when`, checklist, review, timing…), the `task_frames` table, and the triggers that
   set timing from the database clock and only let each side make its own moves (the assignee can't approve their
   own work; the review log is append-only).
6. In Vercel, set `ANTHROPIC_API_KEY` (for the Claude judge, the AI agent in `api/agent.js`, checklists from `api/spec.js` and Claude recommendations) and, to keep strangers from spending your tokens,
   `SUPABASE_URL` + `SUPABASE_ANON_KEY` so `/api/judge` only accepts signed-in users.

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
