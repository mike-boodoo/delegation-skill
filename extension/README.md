# Chrome extension

The whole app in a Chrome side panel, for desktop users who'd rather work in their own browser than in the
app's built-in one. Same account, tasks, memory and velocity as the app (see [`portable.md`](../portable.md)).

| Tab | What it does |
| --- | --- |
| **Tasks** | Tasks delegated to you and by you. Accept, decline, work on it, rework or dispute; approve or request changes (with the checklist item and a note); cancel; see the evidence the model saved. |
| **Delegate** | Type or say “I want Alex to make a to-do app”, pick a popular task, or fill in the form. Send to a person, to an agent card on the site, or to an agent anywhere else through its A2A card. Checklists come from `/api/spec` or the catalog. |
| **Work** | Watch the tab you work in: the background worker reads the tab in front (text, recent activity and a picture of it) and reports it to `/api/observe`. The task goes to review when the shared completion rule (`app/js/completion.js`) is met. The AI agent works in that tab too (`/api/agent`); its actions are marked `[AI]`. Claude in Chrome counts too: with the optional `debugger` permission (only to list which tabs an agent drives; this extension never attaches) the tabs it works in are watched even in the background, and what it does there, or in any tab you weren't in front of, is marked `[Agent]`. So the task records *done by AI*, *AI-assisted* or *done by hand*. |
| **You** | Velocity (including tasks imported from a bundle), memory, download your delegation bundle, your agent card, sign out. |

**Arbitrary velocity** (works without an account too): turn recording on and work as usual. Every 30 seconds that Chrome is in
use, the recorder notes the tab in front (pages, clicks and typing, never private fields; what changed in the page text;
every few minutes a small picture of the tab). The first time a site is visited, a model analyzes it (`/api/site`: what
it is for, the tasks it exists to fulfil and how to tell each was fulfilled; kept in this browser for 30 days). Each
stretch of work, up to 30 minutes, goes to `/api/derive` with every site's visits, time and analysis: each action falls
under its site and one of that site's tasks, and the tasks derived are instances of them, fulfilled only when the site's
signs show (when signed in). Signed out, or without a model on the site, a rough profile is read from each page's
buttons and actions are matched to it by verb (`app/js/sites.js`). Pictures are then dropped; the tasks are kept in this browser, and with the account when signed in
(`arbitrary_tasks`). The transcripts of the last 8 sessions stay in this browser only, for skills (below). The
**My velocity** page (`profile.html`) shows arbitrary velocity, weekly credited hours, each site's visits and tasks
fulfilled, where the time went, and every
task, with a way to remove wrong ones, exclude sites, pause or turn recording off. The badge shows REC while recording.

**Claude working for you** (Claude in Chrome, or any agent that drives your tabs) is recorded too, even in a tab in the
background, while you're away from the keyboard, or while you're in another app. While recording is on, every page gets
the activity log from the start (`lib/logger.js`, registered as a content script). Each look also follows the tabs where
something happened that you couldn't have done (a tab not in front, a page without focus, nobody at the keyboard), and
with **Record Claude in the background** (the optional `debugger` permission, used only to list which tabs a debugger is
attached to, never to attach) every tab Claude in Chrome drives. Those actions are marked `[Agent]`; the model says who
did each task (`method`: `ai`, `assisted` or `manual`), and the agent's time (`agent_seconds`) counts toward the
task's credit like your own: getting it done through Claude is still your output. **Refresh recorder** puts the log into
every tab that was open before recording started (or before the extension was updated) and looks again; it also runs on
its own when Chrome starts and after an update.

**Make a skill:** any task on the My velocity page or in the dev view can become an [Agent Skill](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview):
a zip with `<name>/SKILL.md` (inputs, steps by label, how to check it's done) that you can add to Claude (Settings →
Capabilities → Skills, or `~/.claude/skills/` for Claude Code) so Claude can do it again. Signed in, the site's model
writes it (`/api/skill`) and turns names, amounts and other typed text into inputs; otherwise it's written on your
computer from the recorded steps, with repeated steps written once.

**What actions mean, not what was pressed:** the page log keeps context (the section or dialog a click was in, links'
destinations, Enter in a field, copy and paste), and the transcript is shown as what it meant, at most 25 words an
action, across tabs: “Carried “$1,240” from Flights to Lisbon to the Trip budget”, “Agent added “Buy milk” to My to-do”.
With a model, `/api/derive` writes these (`actions`) and names tasks by the goal they served across tabs; without one,
`app/js/actions.js` does it on the computer. The literal lines are one toggle away (Raw lines) and on hover.

**Dev mode** (side panel → Dev view, or `dev.html` full width): while recording, it transcribes each action beside
a picture of the tab, live (every few seconds while the view is open). When a session is sorted into tasks, the
model also says which transcript lines made each task; those lines are highlighted in the task's color and number,
and everything else is marked arbitrary. Click an action to see the picture nearest to it; the film strip is
colored by task. **By site** (on by default) shows each site with its visits, pages and time (yours and an agent's),
what it is for, and under each of its tasks the tasks derived from it and the actions that served them. Transcripts and pictures (up to 160 per session, last 8 sessions) stay in this browser
(IndexedDB, `lib/devstore.js`); nothing extra is sent to the site.

Notifications (new task, accepted, declined, sent for review, approved, changes requested) and the badge come from the
background worker, so they work with the panel closed.

## Install

From the site: `/app/extension/` has the zip and the steps. From this folder: `chrome://extensions` → Developer mode →
**Load unpacked** → choose `extension/`.

## Sign-in

- **Google or GitHub:** `chrome.identity.launchWebAuthFlow` through the site's Supabase. The extension's ID is fixed by
  the `key` in `manifest.json`, so its redirect URL is always `https://mcahoodgaamcbadcojjjnhodddhamigo.chromiumapp.org/`.
  Add it to Supabase → Authentication → URL configuration → Redirect URLs.
- **Email:** opens the app, where the person signs in with a link sent to their inbox (or is already signed in), and
  approves the extension with a code (device sign-in: `/api/device/start`, the app at `#device/CODE`, polling until
  they allow it).

The site address is set on the sign-in screen (default `https://delegation-skill.vercel.app`). The site has to have
sign-in set up (Supabase); until then, the panel says so and only arbitrary velocity works.

## Files

```
manifest.json      MV3: side panel, module service worker, <all_urls> to read the tab and screenshot it
background.js      watching, reporting to /api/observe, notifications, badge
lib/recorder.js    recording for arbitrary velocity, /api/derive, syncing tasks to the account
profile.html       My velocity: profile.js + profile.css
devview.js         dev mode's view (side panel and dev.html); lib/devstore.js keeps its pictures and transcripts
sidepanel.html     the panel; panel.js + panel.css
permission.html    asks for the microphone in a tab (a side panel can't show the prompt)
lib/api.js         site, session (refreshes itself), device and OAuth sign-in, /api and database calls
lib/tab.js         reads and acts on a tab: activity log, numbered elements, click/type/select, screenshot
shared/            copies of app/js agent, intent, spec, catalog, metrics, arbitrary, actions and sites. Don't edit: run sync-shared.sh
sync-shared.sh     refreshes shared/ and builds app/extension/delegation-skill-extension.zip
```

Run `./sync-shared.sh` after changing the extension or any of the copied app modules, and commit the new zip.

## Privacy

Tabs are read only while a task is being watched, the agent is working, or recording is on (the person turns it on,
can pause it, and can exclude sites). Password, card and one-time-code fields are
never read or typed into. Pictures of the tab go to the site's judge like the app's built-in browser; the last one is kept
as the task's evidence.
