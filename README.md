# MineLink — outreach console

A supervised partnership-outreach agent for Minecraft Discord servers. A browser console drives either a **simulated** Discord screen or, through `worker/`, a real Discord web session on your own PC, with a vision model (Gemini, OpenRouter, Groq or a local model) choosing the clicks and a person approving every message.

**Testing it? Read [TESTERS.md](TESTERS.md) first:** what to try, in what order, and the feedback we want.

## Run it locally

You need **Node.js 20 or newer** ([nodejs.org](https://nodejs.org)). Nothing else for the simulator.

```powershell
git clone <this repo's URL>
```

Then pick one of three ways to run it, safest first:

| Launcher (Windows, double-click) | What it does | Touches Discord? | Needs an API key? |
|---|---|---|---|
| **`Try Simulator.cmd`** | The console on its built-in simulator: scripted servers, the scripted demo brain. | No | No |
| **`Rehearsal (fake Discord).cmd`** | The real worker and browser, but every Discord page is a local fake. Tries a real model on the real browser path. | No | Yes (yours) |
| **`Start MineLink.cmd`** | The real thing: a browser on discord.com, logged in by you. | **Yes** | Yes (yours) |

On macOS or Linux, run the same things from a terminal:

```bash
cd worker && node console.js                                  # simulator
```
```bash
cd worker && npm install && npx playwright install chromium   # once, for the two below
```
```bash
cd worker && MINELINK_CONSOLE=1 MINELINK_FIXTURE=1 node server.js   # rehearsal
```
```bash
cd worker && MINELINK_CONSOLE=1 node server.js                # live
```

The console opens at http://localhost:5173. Keys, the worker token and the Discord login stay on your PC (`%LOCALAPPDATA%\MineLink` on Windows, `~/.local/share/MineLink` elsewhere) and are never in this repo.

## The live launcher in detail

Double-click **`Start MineLink.cmd`** in this folder. It:

1. installs the worker's dependencies on the first run;
2. starts the worker with a real browser on discord.com (Playwright's Chromium, or Edge or Chrome if Chromium isn't installed);
3. serves the console on http://localhost:5173 and opens it, **already paired** with the worker (no token to copy);
4. keeps your API keys in `%LOCALAPPDATA%\MineLink\secrets.json` on this PC instead of the browser's storage. Keys you had saved in the browser are moved there automatically.

Close that window, or the worker's browser window, to stop everything. If something else already serves port 5173, the launcher uses it.

Console only (simulator, no worker): **`Try Simulator.cmd`**, or `node worker/console.js`.

No build step: plain ES modules, so the same files can sit inside Electron later.

## Smarter runs (Settings → Smarter runs)

- **Page labels for the model.** Every step, the model gets the page as text along with the screenshot: the open channel and topic, every channel name seen so far, the clickable labels, the latest messages and the rules text. It clicks by name (`"target": "#partnerships"`), which the worker resolves to the real element.
- **Autopilot** (on by default). Opening the invite, pressing Accept, reading the rules channel and scrolling the whole channel list happen without a model call. The model is only asked where judgment is needed (which channel, what to write). On the simulator that is 2 model calls per server instead of about 8.
- **Drafting step** (on by default). After the model picks a channel, a separate text-only call rewrites the message from the knowledge base, the rules text, the channel topic, pinned and recent messages, and the server facts. It is told not to repeat recent messages. If it fails, the first draft is kept.
- **Near-duplicate warning.** A draft whose wording is 70% or more the same as a recent send is flagged in the checks. It is a warning only: a shared template is fine.
- **Reply tracking** (on by default). 2 hours and 24 hours after a send (editable), the agent reopens that channel once and looks for a non-bot reply after your message. The server is then marked **replied** (with who and what), **no reply** after the last check, or **tracking stopped** if your message is gone. A reply check counts as a channel open in the pacing. The board has a **Replied** filter.

## No contact channel: one DM to the owner (Settings → Outreach extras)

When a server has no partnership, contact, staff-contact or ticket channel, the model ends with `done: "no_channel"`. MineLink then (code, not the model):

1. Skips the server if DMs to staff are off, or if the rules text it read says not to DM staff ("do not DM staff", "no DM advertising", "including DMs"…).
2. Reads the member list and picks **one** person: the owner (crown), else a partnership manager, owner/founder, manager, or admin role. Bots and plain members are never picked.
3. Writes a short DM addressed to them (drafting step, DM mode) and puts it on the approval card as **Approve direct message**, with who and why.
4. **Every DM waits for your approval, in Review and in Auto.** In Auto the run keeps going and you get an alert.
5. On approval it opens the DM the way a person would (right-click the name in the member list → Message), checks the DM opened and is writable, and sends once. It never sends a friend request. If the person does not accept DMs, nothing is sent and the draft stays held.

Limits: one DM per server (dedup, like channel posts), **3 DMs per 24 hours** by default (1 during warmup), and every DM also counts as a send in the hourly cap. The model still cannot click the member list or DM links; the worker only sends in a DM that its own `openDm` step just opened.

## Conversations, deals and ads

- **Reply assistant** (Settings → Outreach extras). When reply tracking finds an answer, MineLink drafts our reply from the conversation and the knowledge base. The board shows "✉ Reply drafted" with **Review reply**; the approval card shows their message and the draft. Approve, Edit or Dismiss. Replies are never sent on their own. After a reply goes out, reply tracking starts again for their next answer.
- **Partnership tracker.** Sent servers have a **Deal** menu: Contacted → Talking → Agreed → Ads live → Declined. A reply moves Contacted to Talking by itself. The board's **Deals** filter shows agreed and live deals.
- **Ad checks.** Once a deal is Agreed, MineLink opens that server about an hour later, finds its partners / promo channel and looks for your project name or your invite link (Knowledge base → "Your server's invite link"). Found: the deal moves to **Ads live**. Then it checks again every 3 days (editable). If the ad disappears you get an alert and the card turns amber.

## Fit score, working hours, daily summary, stats

- **Fit score** (Settings → Outreach extras). Before joining, MineLink reads each invite's public preview (name, members, online) and scores it 0–100: activity (share online), size, whether it looks like one of your languages, and partnership hints. The best servers are joined first. **Expired invites are dropped without using a join.** Optional: skip servers below a minimum score. On the real worker the previews are spaced 6–10 seconds apart.
- **Working hours** (Settings → Schedule). Outside them the run starts no new work and shows when it resumes. Something you approve yourself still sends.
- **Daily summary** (Settings → Schedule, default 21:30): one notification with today's sends, DMs, replies, joins, deals and what is waiting for you. It is also written to the log.
- **Stats** (header button). Sent, replied, reply rate, deals, ads live, and reply rate by where it was sent (partner channel, staff channel, ticket, DM), by length, language, time of day and send mode. The drafting step is also shown your last two messages that got replies, as a tone and length reference.

## Alerts (Settings → Alerts)

Desktop notification, a short sound and a count in the tab title when a draft is waiting (Review), a draft is held (Auto), a DM needs approval (Auto), the run stops on a problem (captcha, error, step limit; not when you press Stop), a server replies, or an agreed ad disappears. Press **Allow notifications** once; **Test alert** shows what it looks like.

## Data (Settings → Data and keys)

**Export data** saves the board, dedup history, pacing counters, logs and settings (without API keys or the worker token) to a JSON file. **Import data** restores it. Use it as a backup, or to move to another PC or browser.

## Send modes

- **Review** (default): every draft stops on the approval card. Approve, Edit or Skip.
- **Auto**: a draft is sent without a click only if it passes **every** check below. Otherwise it is held (and by default the run pauses so you can see why). Switching to Auto asks you to confirm first. Stop or Esc halts the run at any time.

Checks (`src/checker.js`, deterministic except for the channel decision and language the model reads off the screen):

1. The draft is no longer than the maximum length.
2. Every must-mention is present.
3. No never-say phrase (yours plus built-in pressure words like "last chance" and "@everyone").
4. It is one message: no list of variants, no placeholders, no notes to itself.
5. The channel allows it: the decision is `ok_to_post` or `ticket_only`, and it matches the channel. If the visible rule or topic text says "no advertising" or "no partnerships", the decision becomes `forbidden` whatever the model said, and a forbidden server is skipped.
6. It adds no numbers, partnership claims or promises that are not in the knowledge base or on the target.
7. The server was not already contacted.
8. It is not an exact repeat of the last send.
9. The server's language is on the allow-list.

An operator approval (Review mode, or "Send anyway" on a held draft) only has to pass the hard blocks: no `@everyone`/`@here` and no unfilled placeholders.

## Knowledge base (Settings)

Identity, offer, voice and maximum length, 1–3 must-mention lines, never-say lines, what to do when partnerships go through tickets (open the ticket, or skip the server), allowed languages, and a style example. The model sees it on every step. The checker reads it again and does not trust the model's opinion of its own draft.

## Pacing, warmup and the server board

- **Per-action limits** (Settings → Pacing): joins 3/h with 8–20 min after each, channel opens 20/h (5–15 s), scroll bursts 30/h (1–4 s), drafts typed 8/h (2–6 min), sends 5/h (10–25 min), new targets 4/h. Each gap is rolled once inside its range. The run waits out the gap even when the model already knows the next click.
- **Warmup** (on by default): for the first 6 days this app runs on an account, joins and sends are lowered (day 1: 1 join and 1 send per hour, at least 45 minutes between sends; days 2–3: 2 and 2; days 4–6: 3 and 3). Days count only when a session ran. Warmup only ever lowers limits.
- **Board states**: `to_join` → `scanning` → `held` / `ready_to_send` → done (sent, skipped, failed, needs you). Servers you already joined start as `joined idle`; "Mark joined" moves a `to_join` server there.
- **Work order**: (1) send the oldest ready draft if the send slot is open; (2) scan the oldest joined-idle server; (3) join the next server if the join slot is open; (4) otherwise wait for the soonest slot. A draft that passes while the send slot is closed is parked as `ready_to_send`. The run then works on other servers and comes back later: it reopens that channel by id, checks it is still there and writable, and sends.
- The header shows the next join slot, the next send slot, sends this hour and the warmup day.
- **Fast demo clock** compresses an hour to about 72 seconds so the pacing can be watched in the simulator. The console refuses to turn it on with the real worker.

## Other features

- **Brains** (Settings):
  - **Gemini**: key + model id (default `gemini-3.8-flash`). "List models for this key" shows the usable ones.
  - **OpenRouter / Groq** (or any OpenAI-compatible API with a key): "List models" shows OpenRouter's free models that take images. Groq shows everything on your key, so pick a vision model.
  - **Local** through Ollama or an OpenAI-compatible server.
  - **Scripted demo brain**: simulator only.
  - Bad JSON gets one retry (local models get two).
- **Backup models**: list them under the main model. When the main model is busy or rate-limited, the agent switches to the next one at once and goes back to the main one after 10 minutes. Only when every model is busy does it wait (15s, 30s, 1m, 2m) before pausing.
- **Joins**: the join slot must be open to start an invite, but a join is only counted when the agent accepts the invite. Opening a server the account is already in uses no join. For servers you already joined, "Mark joined" (or adding them by name) skips the join queue entirely.
- **Kill switch**: Stop or Esc cancels any wait, model call or worker call still running.
- **Log**: Export CSV. Dedup history entries can be cleared one at a time. Auto mode shows a live feed of what was sent, parked or held, with each check's result.

## Demo targets (loaded on first run)

| Target | What it tests | Expected |
|---|---|---|
| `Oakvale Builders` | already joined: scanned before any new join | draft → sent |
| `emberfall` | `#partnerships` is below the fold, so the agent must scroll | draft → sent |
| `skyforge` | rules say to use tickets; the agent presses the ticket button | draft in `#ticket-0427` → sent |
| `pixelhollow` | rules say no advertising, even though `#contact-staff` is open | skipped |
| `aurorahispana` | Spanish-speaking server, `#alianzas` | Auto: held (language not allowed) |
| `craftlands` | a captcha appears after accepting the invite | needs you, run stops |
| `stonebrook` | no contact channel; the owner (crown) is in the member list | DM draft to the owner → approval → sent; the owner replies in the DM |
| `quietpeak` (add it yourself) | no contact channel and the rules say "do not DM staff" | skipped, no DM |
| `expired123` | invalid invite | failed from the preview, no join used |

Any other invite code gets a generated server with one of these layouts. Simulator limit: a reload forgets ticket channels created in the simulator, so a ticket draft parked before a reload fails safely ("channel no longer exists"). Real Discord keeps them.

## Hard rules enforced in code

- `goto` only opens the current target's own discord.gg / discord.com invite. The scheduler reopens joined servers by numeric id; the model cannot.
- `type` with `submit: true` becomes `ask_human`, so every draft goes through the checker or the operator. A brain can never return `done: "sent"`.
- `ask_human` is refused unless the open channel looks like a contact or partnership channel and you can write in it.
- Clicks on the member list, user names, DM links or captchas are blocked for the model. After 3 blocked actions in a row the run pauses. The only way to a DM is the scheduler's approved-DM step above.
- A captcha, phone check or login wall stops the run. Each target has a step limit (default 25). `noop` pauses the run.
- Dedup works by invite code, by server name, and by server id once the server is opened. It is checked again just before every send.
- One target at a time, one tab.

## Sheet import (not connected yet)

`src/importer.js` can read the server sheet: the published CSV link, or a dropped CSV / XLSX file. It applies the rules in PROJECT.md §5: only real invites are joined, page order is kept, the first page wins for a duplicate code, and nothing moves backward on re-import. It is deliberately not wired into the console yet, while you test on your own servers.

## Layout

```
src/
  schema.js        action schema + parser (the only thing a brain may return)
  policy.js        hard rules + draft lint
  checker.js       auto-send checks against the knowledge base
  pacing.js        per-action caps / gaps, warmup
  fit.js           server fit score from the invite preview
  agent.js         board scheduler + observe → decide → policy → act loop, Review / Auto
  store.js         localStorage state (SQLite on the desktop build, same shapes)
  targets.js       invite / server-name parsing, dedup keys
  importer.js      sheet import (not wired yet)
  brains/          prompt.js (shared, knowledge base), gemini.js, local.js, scripted.js
  drivers/         sim.js, remote.js (the Playwright worker)
  sim/             discordSim.js (canvas screen + hitboxes), scenarios.js
worker/            Playwright worker for real Discord (see below)
```

## The Playwright worker (real Discord)

`worker/` is a small Node program that runs on your PC. It opens a real browser on discord.com and lets the console use it as the agent's "hands". The agent loop, policy, checker and approval card are the same ones the simulator uses. The console talks to either one through the same driver interface (`src/drivers/sim.js`, `src/drivers/remote.js`).

### First run

```powershell
cd minelink\worker
```
```powershell
npm install
```
```powershell
npm run setup
```
```powershell
npm start
```

1. A browser window opens on discord.com. **Log in yourself** (first run only). The login is kept in `%LOCALAPPDATA%\MineLink\profile`, outside the project folder. The app never sees your password.
2. The worker prints a **token**. In the console go to Settings, then Hands, and pick Playwright worker. Paste the token and press Test connection.
3. Set a **Gemini key or a local model** (Settings, then Brain). The scripted demo brain only knows the simulator, and the console refuses to start without a real model.
4. Fill in the knowledge base. Start in **Review** mode on your own servers, add invites and press Start. Keep the browser window visible so you can watch it.

### Rehearsal without Discord

```powershell
npm run selftest
```
This runs 41 checks against fake Discord pages. Nothing goes to Discord.

```powershell
$env:MINELINK_FIXTURE="1"; npm start
```
This is the same worker, but it serves fake pages for every discord.com / discord.gg address. The fake invite page leads to a server called "Fixture SMP" with a `#partnerships` channel. Use it to try the loop with your Gemini key before going live.

### Rules the worker enforces itself (even if the console is wrong)

- It listens only on 127.0.0.1. Every call needs the token. Browser calls are accepted only from the console's address (`MINELINK_ORIGINS`).
- It handles one call at a time and uses one tab; any extra tab is closed.
- `goto` only opens discord.gg / discord.com invite links (plus Discord home and login). `openServer` / `openChannel` accept only numeric Discord ids.
- It refuses clicks on the member list, user profiles, message author names, DM links and captchas. Its `openDm` step (scheduler only, after your approval) is the one way into a DM, and `send` refuses any DM that step did not just open.
- Invite previews (`inviteInfo`) only accept a plain invite code and are read from the Discord page itself.
- If the page leaves discord.com, everything stops.
- Typing never sends: newlines are typed as Shift+Enter. Only `send` presses Enter, and the console calls it only after your approval or a full Auto-mode pass. It inserts the text in one go (so Discord's #channel, :emoji: and @mention suggestions do not fire mid-word), closes any suggestion popup, and checks that the box matches the approved text exactly before pressing Enter. If not, nothing is sent, the log says where the texts differ, and the draft goes back to held.
- It has its own hourly send cap (`MINELINK_HOURLY_CAP`, default 5) on top of the console's cap. It refuses `@everyone` and `@here`.
- When it sees a captcha, phone check, "are you human" screen or login wall, it reports it and the run stops. It never tries to solve them.

Settings (environment variables): `MINELINK_PORT` (5174), `MINELINK_BROWSER` (`chromium`, `msedge` or `chrome`), `MINELINK_DATA`, `MINELINK_HOURLY_CAP`, `MINELINK_FIXTURE`, `MINELINK_HEADLESS`.

### Not verified yet

- The **Discord selectors** in `worker/driver.js` have only been tested on the fake pages, not on live discord.com. They read the server name, channel name, topic and write permission, and they recognise the member list and the message box. Discord's markup changes often, so expect to adjust them on the first live run. Anything the worker can't classify is left to the vision model.
- Gemini and local models have not been run against real screenshots yet, so the channel decision and language they report to the checker are untested on live servers.
- "Leave a server" has a pacing row but no action yet.
- The **member list, the right-click "Message" item and the DM page** are read with selectors tested only on the fake pages. On live Discord the member list may be hidden (the worker presses "Show Member List") or only show the first rows; if the owner isn't visible, no DM is proposed.
- The **invite preview** uses Discord's public invite endpoint from the logged-in page; its rate limit on a long board is untested.
- The Electron / Windows packaging is still to do. For now the worker and the console run as two local processes.
