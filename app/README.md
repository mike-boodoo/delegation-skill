# Voice delegation app

A web app that puts the Delegation Skill in people's hands:

1. **Sign in** with Google or GitHub.
2. **Turn on the assistant** (mic button) and say who should do what:
   *"I want Alex to make a to-do app."* The assistant repeats the task back; say **"send"** or **"cancel"**.
3. **Alex is notified** and accepts or declines.
4. **Alex works in the Browser section**. The built-in browser is monitored directly,
   and a model reads page state and browser activity every few seconds, posting live progress
   ("Writing HTML for a to-do list in CodePen", 40%) to the person who delegated.
5. **When the model sees the result working** (on two frames in a row, or once with very
   high confidence), the task completes by itself. The delegator gets a notification (in-app, desktop
   and spoken if their assistant is on) with the final frame and the model's reason.

Nobody pastes a link or presses "done": completion comes only from what is on screen.
The hello world is a to-do app built on CodePen, but the task can be anything you can see on a screen.

## How the built-in browser is read

The app starts browser-state monitoring without a screen-recording prompt. For pages the app can inspect,
it transcribes page text and same-origin browser activity and sends that state to the **judge**. Cross-origin
page contents are restricted by browser security; "Advanced: share another screen/tab" is available explicitly
for an external screen-share fallback. Shared frames are downscaled to JPEG and sent to the judge.
Both sources return `{ activity, progress, completed, confidence, evidence }`.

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
5. In Vercel, set `ANTHROPIC_API_KEY` (for the Claude judge) and, to keep strangers from spending your tokens,
   `SUPABASE_URL` + `SUPABASE_ANON_KEY` so `/api/judge` only accepts signed-in users.

## Limits to know

- Speech recognition needs Chrome, Edge or Safari; typed commands work everywhere.
- Screen sharing needs a desktop browser.
- The assignee's browser reports the model's verdict, so a determined assignee could fake completion.
  To make that impossible, move the completion write into `api/judge.js` with the Supabase service-role key.
- Many sites (including CodePen's editor) refuse to load inside another page's frame. Open them with ↗
  and share that tab. The model reads pixels, so it works with any site.
