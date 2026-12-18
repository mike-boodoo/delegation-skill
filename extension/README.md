# Chrome extension

The whole app in a Chrome side panel, for desktop users who'd rather work in their own browser than in the
app's built-in one. Same account, tasks, memory and velocity as the app (see [`portable.md`](../portable.md)).

| Tab | What it does |
| --- | --- |
| **Tasks** | Tasks delegated to you and by you. Accept, decline, work on it, rework or dispute; approve or request changes (with the checklist item and a note); cancel; see the evidence the model saved. |
| **Delegate** | Type or say “I want Alex to make a to-do app”, pick a popular task, or fill in the form. Send to a person, to an agent card on the site, or to an agent anywhere else through its A2A card. Checklists come from `/api/spec` or the catalog. |
| **Work** | Watch the tab you work in: the background worker reads the tab in front (text, recent activity and a picture of it) and reports it to `/api/observe`. The task goes to review when the shared completion rule (`app/js/completion.js`) is met. The AI agent works in that tab too (`/api/agent`); its actions are marked `[AI]`, so the task records *done by AI*, *AI-assisted* or *done by hand*. |
| **You** | Velocity (including tasks imported from a bundle), memory, download your delegation bundle, your agent card, sign out. |

Notifications (new task, accepted, declined, sent for review, approved, changes requested) and the badge come from the
background worker, so they work with the panel closed.

## Install

From the site: `/app/extension/` has the zip and the steps. From this folder: `chrome://extensions` → Developer mode →
**Load unpacked** → choose `extension/`.

## Sign-in

- **With a code (default):** the panel starts a device sign-in (`/api/device/start`), opens the app at `#device/CODE`
  where the person is already signed in, and polls until they allow it. Works with every provider and email links.
- **With Google, GitHub… directly:** uses `chrome.identity.launchWebAuthFlow`. Add the extension's redirect URL,
  `https://<extension-id>.chromiumapp.org/`, to Supabase → Authentication → URL configuration → Redirect URLs.
  The panel shows the exact address. An unpacked extension's id depends on its folder unless `key` is set in the manifest.

The site address is set on the sign-in screen (default `https://delegation-skill.vercel.app`). The site has to have
accounts (Supabase); in demo mode there's nothing to sign in to.

## Files

```
manifest.json      MV3: side panel, module service worker, <all_urls> to read the tab and screenshot it
background.js      watching, reporting to /api/observe, notifications, badge
sidepanel.html     the panel; panel.js + panel.css
permission.html    asks for the microphone in a tab (a side panel can't show the prompt)
lib/api.js         site, session (refreshes itself), device and OAuth sign-in, /api and database calls
lib/tab.js         reads and acts on a tab: activity log, numbered elements, click/type/select, screenshot
shared/            copies of app/js agent, intent, spec, catalog and metrics. Don't edit: run sync-shared.sh
sync-shared.sh     refreshes shared/ and builds app/extension/delegation-skill-extension.zip
```

Run `./sync-shared.sh` after changing the extension or any of the copied app modules, and commit the new zip.

## Privacy

Tabs are read only while a task is being watched or the agent is working. Password, card and one-time-code fields are
never read or typed into. Pictures of the tab go to the site's judge like the app's built-in browser; the last one is kept
as the task's evidence.
