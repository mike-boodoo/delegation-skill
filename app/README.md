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
the judge saw it done on screen **and** a person approved it, and its active time is measured from the screen
share, not self-reported. Calibration tasks never count toward velocity.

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

## How the built-in browser is read

The app starts browser-state monitoring without a screen-recording prompt. For pages the app can inspect,
it transcribes page text and same-origin browser activity and sends that state to the **judge**. Cross-origin
page contents are restricted by browser security; "Advanced: share another screen/tab" is available explicitly
for an external screen-share fallback (`getDisplayMedia`). Shared frames are downscaled to JPEG, skipped when
nothing changed, and sent to the judge. Both sources return
`{ activity, progress, completed, confidence, evidence, checklist }` (`checklist` is one `{ met, evidence }` per
item). The task completes only when every item is met.

| Judge | Where it runs | Cost | Set up |
|---|---|---|---|
| **Claude** (`api/judge.js`) | Vercel serverless function, Claude vision with structured JSON output | API tokens per frame | Set `ANTHROPIC_API_KEY` in Vercel project env vars |
| **SmolVLM** (`app/js/local-vlm-worker.js`) | In the browser, through Transformers.js (WebGPU, or WASM fallback) | Free, open source | Nothing. Downloads ~250 MB once and caches it |

`judge.provider` in `app/config.js` picks one. `auto` (the default) uses Claude when the server
has a key, otherwise the in-browser model. The small open-source model is much less accurate than Claude,
so treat it as a free fallback. `JUDGE_MODEL` (env) defaults to `claude-opus-5-5`; at one frame every 8 seconds,
`claude-haiku-5-5` costs far less per task.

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
6. In Vercel, set `ANTHROPIC_API_KEY` (for the Claude judge, checklists from `api/spec.js` and Claude recommendations) and, to keep strangers from spending your tokens,
   `SUPABASE_URL` + `SUPABASE_ANON_KEY` so `/api/judge` only accepts signed-in users.

## Limits to know

- Speech recognition needs Chrome, Edge or Safari; typed commands work everywhere.
- Screen sharing needs a desktop browser.
- The assignee's browser reports the model's verdict, so a determined assignee could fake completion.
  The delegator's review catches that, and calibration tasks measure how often it would get past the judge alone.
  To close it fully, move the completion write into `api/judge.js` with the Supabase service-role key.
- Velocity is only as good as estimates; estimate accuracy is shown next to it so a team that pads estimates is visible.
- The judge only sees pixels. It can't run the app or click through it, so "works" means "looks like it works on screen".
- Many sites (including CodePen's editor) refuse to load inside another page's frame. Open them with ↗
  and share that tab. The model reads pixels, so it works with any site.
