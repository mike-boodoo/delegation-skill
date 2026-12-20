# Portable delegation

Delegation follows the person, not the browser. Everything that matters is kept with their account
and can move to other devices, to recorders on their computer (including OS-level screen
recorders), and to other sites:

| What | Where it lives | How it carries over |
|---|---|---|
| Tasks (both sides), checklists, reviews | `tasks` | the account; any signed-in client |
| What the model saw: the verdict trace | `tasks.trace` | the account; the "done" rule reads it, so any recorder continues it |
| Active time and how it was done (by hand, by AI) | `tasks.active_seconds`, `work_method` | the account |
| Velocity | computed from the tasks (`app/js/metrics.js`) | the account; bundles carry a summary and the history |
| Memory (interests from a chatbot export) | `memories` | the account (was: one browser) |
| Agent card | `agents` | the account |
| History from elsewhere | `imported_tasks` | imported from a bundle |

## Signing in

People sign in with Google, GitHub or an emailed link. Other apps on their computer sign in with a code:

```
POST /api/device/start   { "name": "Screen recorder on Alex's Mac" }
  -> { device_code, user_code: "ABCD-EFGH", verification_uri_complete: ".../app/#device/ABCD-EFGH", interval: 5, expires_in: 600 }
```

The Chrome extension (`extension/`) signs in this way too. The person opens the link where they're signed in, checks the code, and allows it. Meanwhile the device polls:

```
POST /api/device/poll    { "device_code": "…" }
  -> { "status": "pending" }
  -> { "status": "approved", "session": { access_token, refresh_token, expires_in, user }, supabase_url, supabase_anon_key }
```

The session is the device's own (signing it out doesn't sign out the browser). It refreshes at
`<supabase_url>/auth/v1/token?grant_type=refresh_token` with the anon key. A code works once and
expires after 10 minutes. Signing out of the account everywhere ends device sessions too.

## Reporting work from a recorder

With `Authorization: Bearer <access token>`:

```
GET  /api/tasks      -> { me, assigned: [...], sent: [...] }
POST /api/observe    { task_id, image?, text?, source?: "os", active_seconds?, work_method? }
  -> { verdict, streak, low_streak, finished, task }
```

- `image`: a screenshot as a data URL (JPEG, PNG or WebP, under ~3.5 MB). `text`: what's known about
  the screen (window title, app, recent input). Send at least one.
- `active_seconds`: seconds worked since the last report (at most 120 counted per report).
- `work_method`: `manual`, `ai` or `ai_assisted`, recorded when the task completes.
- The task must be accepted and assigned to the caller. The same model as the in-app watcher judges
  the observation, and the same rule (`app/js/completion.js`) decides when it's done: two
  confident verdicts in a row (≥ 0.7, every checklist item met), one very confident one (≥ 0.92),
  or three unsure ones (0.5–0.7, flagged for careful review). Verdicts come from the saved trace,
  so one seen in the built-in browser counts toward a confirmation from the recorder.
- When it's done, the task goes to the person who delegated it for review, with the screenshot as evidence.

A reference recorder is in [`clients/os-recorder/recorder.py`](clients/os-recorder/recorder.py)
(Python standard library; macOS, Windows, Linux).

## Arbitrary velocity

Velocity from work nobody delegated. With recording turned on in the Chrome extension, each stretch of
browser activity (up to 30 minutes; 5 idle minutes end it early) is written down as a timeline and sent here:

```
POST /api/derive   { "timeline": "[+0] Opened \"Q3 plan\" docs.google.com/…\n[+2] Typed in …", "images": [{ "min": 7, "data": "data:image/jpeg;base64,…" }], "minutes": 30 }
  -> { "tasks": [{ "title", "category", "kind": "task"|"browsing", "completed", "outcome", "evidence",
                   "estimate_min", "confidence", "from_min", "to_min", "sites", "lines", "method" }], "model" }
POST /api/skill    { "title": "Filed the March expense report", "transcript": "1. [+0] Opened …", "sites": ["…"] }
  -> { "name", "description", "instructions", "model" }   (the parts of a SKILL.md)
```

The response also has `actions`: the timeline as what it meant (`{ text, lines, agent }`, at most 25 words each,
spanning tabs), and task titles name the goal at most 25 words long. Lines an agent did for the person (Claude in Chrome, for example) start with `[Agent]`; `method` says who did each task
(`ai`, `assisted` or `manual`), and tasks carry `agent_seconds` next to `active_seconds`.

**Sites.** Every site visited is analyzed once by a model, from its address, title, an outline of the page (headings,
regions, controls), some text and a picture:

```
POST /api/site   { "host": "www.linkedin.com", "title": "Jobs | LinkedIn", "url": "…", "text": "…", "outline": "button \"Easy Apply\"\n…", "image": "data:…" }
  -> { "name": "LinkedIn", "kind": "job board and professional network", "purpose": "…", "category": "admin", "browse": "…",
       "tasks": [{ "id": "apply-to-job", "name": "Apply to a job", "done_when": "The job shows Applied…", "signals": ["Applied"], "estimate_min": 12, "category": "admin" }, …] }
```

`/api/derive` (and `/api/narrate`) then take `sites: [{ host, visits, agent_visits, seconds, agent_seconds, profile }]`.
A visit is arriving at a site from another one; pages within it are page views. Every action is put under its site and
the site task it served (`site`, `site_task`, or `"visit"` for only looking), and every task is one instance of a site
task, `completed` only when that task's done-when signs show in the timeline, with `site`, `site_task`, `fulfillment`
(which sign, or what's missing) and `visits`. Sites that were only visited are one browsing entry each.
Without a model, `app/js/sites.js` reads a rough profile from the page's buttons and matches actions to it by verb.

When timeline lines start with a line number (`L7 [+3] Clicked …`), each task also returns `lines`: the line numbers
of the actions that made it (the extension's dev mode highlights them). It needs a signed-in person. Any recorder can use it, not only
the extension. Velocity from these tasks is computed by `app/js/arbitrary.js` (rules at the top of that file).
Signed in, the tasks are kept in the `arbitrary_tasks` table, and bundles carry them as `arbitrary_tasks`.

### From coding agents

Coding agents (Claude Code, Codex, Cursor and other MCP clients) connect with one file,
[`clients/agent-connector/delegation-agent.mjs`](clients/agent-connector/README.md), served at `/agent.mjs` (install
page: `/app/coding-agents/`). It gives agents MCP tools for delegated tasks (reported through `/api/observe` with
`source: "agent"`) and reads their session logs into timelines for `POST /api/derive` with `"source": "coding"`, which
judges them as software work (done = passing tests, a commit or a pull request; `estimate_min` = a developer by hand).

## Delegation bundles

A bundle is one JSON file: **Your data → Download my data** in the app, or `GET /api/bundle`.

```json
{
  "format": "delegation-bundle",
  "version": 1,
  "exported_at": "2026-12-18T10:00:00.000Z",
  "site": "https://delegation-skill.vercel.app",
  "mode": "account",
  "person": { "id": "…", "display_name": "Alex Rivera", "handle": "alex", "email": "alex@example.com" },
  "people": [{ "id": "…", "display_name": "Bo Chen", "handle": "bo" }],
  "memory": { "source": "chatgpt", "topics": [{ "id": "design", "label": "Design", "weight": 1, "matched": ["figma"] }], "titles": [], "aiTasks": [] },
  "agent": { "handle": "alex", "name": "Alex's agent", "description": "…", "skills": [], "accepting": true, "listed": true },
  "tasks": [{
    "id": "…", "role": "assignee", "delegator_id": "…", "assignee_id": "…",
    "title": "Make a to-do app", "done_when": "…", "checklist": ["…"], "project": null, "estimate_min": 60,
    "status": "completed", "review": "approved", "reviews": [{ "at": "…", "verdict": "approved" }],
    "trace": [{ "t": "…", "activity": "…", "progress": 100, "completed": true, "confidence": 0.9, "met": [1], "src": "os" }],
    "active_seconds": 3000, "confidence": 0.9, "low_confidence": false, "work_method": "manual",
    "created_at": "…", "accepted_at": "…", "completed_at": "…", "reviewed_at": "…"
  }],
  "velocity": { "as_assignee": { "velocity": 3.5, "weekly": [], "…": "…" }, "as_delegator": { "…": "…" } }
}
```

Not included: evidence images (large) and training frames.

**Importing** (Your data → Import a bundle) adds the bundle's finished tasks to the person's history
(`imported_tasks`), where they count toward velocity and show as "Imported", read-only. Open tasks are
skipped: they can't continue without the other person on this site. The other person is matched to an
account here by handle when there is one. Memory and the agent card are imported when the account has
none yet. Importing the same bundle again adds nothing.
