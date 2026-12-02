# Testing MineLink

Thanks for trying MineLink. We want honest, detailed feedback on what to change: what is confusing, what is missing, what you would never use, and what feels risky.

## Before you start

- You need **Node.js 20 or newer** ([nodejs.org](https://nodejs.org)) and, for the rehearsal and live modes, Microsoft Edge or Google Chrome (Windows has Edge already).
- Get the code: `git clone` this repo, or **Code → Download ZIP** on GitHub and unzip it.
- Everything runs on your own PC. Nothing is uploaded anywhere except calls to the AI service whose key you enter.

## Round 1: the simulator (about 20 minutes, zero risk)

Double-click **`Try Simulator.cmd`** (macOS/Linux: `cd worker && node console.js`). The console opens at http://localhost:5173 on scripted, fake Discord servers. No login, no API key.

1. Tick **Fast demo clock** in the header, so an hour of pacing passes in about a minute.
2. Press **Start** and watch: the fit scores, the expired invite dropped without a join, servers joined best first.
3. **Stonebrook SMP** has no contact channel: the agent proposes a direct message to the owner. Approve it, edit it, or press "Don't DM".
4. **Emberfall SMP** has a partner channel: look at the draft and its nine checks, then approve.
5. Wait for the simulated replies. Open **Review reply** on a card, approve or edit the drafted answer.
6. On a sent server, set **Deal** to "Agreed" and watch the ad check run.
7. Switch **Review** to **Auto** in the header and run again. Open **Stats**.
8. Open **Settings** and read every section. Change things and see what happens.

To start over: Settings → **Reset simulator data**.

## Round 2: rehearsal with a real AI model (optional, zero Discord risk)

Double-click **`Rehearsal (fake Discord).cmd`**. A real browser opens, but every Discord page in it is a local fake ("Fixture SMP"). In the console: Settings → Brain, add your own key (a free Gemini key from [aistudio.google.com](https://aistudio.google.com), or OpenRouter / Groq), then add an invite such as `https://discord.gg/test` and press Start. This shows how a real model reads the screen.

## Round 3: live Discord (only if you choose to)

**Read this first.** Automating a Discord user account is against Discord's terms of service. The account you use could be limited or banned. Use a test account you can afford to lose, only on servers you own or have permission to message, and stay in **Review** mode.

Double-click **`Start MineLink.cmd`**, log into Discord yourself in the browser that opens, fill in **Settings → Knowledge base** with your own server's details (the defaults are an example), add your own API key, add invites and press Start.

**Worker token: nothing to copy.** The launchers (`Start MineLink.cmd` and `Rehearsal (fake Discord).cmd`) open a console that is already paired with the worker. You only need the token if you start the worker another way (for example `npm start` in the `worker` folder) and open http://localhost:5173 yourself: then copy the token the worker window prints into **Settings → Hands → Worker token** and press **Test connection**.

**Best way to test live: pair up.** Two testers each make a small test server and add each other's invite links. One server with a `#partnerships` channel tests the normal path; one with no contact channel at all tests the direct message to the owner (the agent can't DM its own account, so the owner must be the other person). Replying from the other account tests reply tracking, reply drafts and deal stages.

## The feedback we want

Write it however you like, a message or a document. Screenshots help. These questions are a guide:

**First impressions**
1. In one sentence, what do you think MineLink does? Did that match what it did?
2. What confused you in the first five minutes?

**The console**
3. Was it clear what the agent was doing and what it was waiting for? Where wasn't it?
4. Anything on screen you never looked at, or would remove?
5. What did you look for and not find?

**Messages**
6. Would you send the drafts as they are? What would you change in them?
7. Was the approval card enough to decide quickly? What else would you want to see on it?
8. Do the nine checks make sense? Any you'd add or drop?

**Direct messages to owners**
9. Does the rule (one DM, only when there's no contact channel, always approved) feel right, too strict, or too loose?

**Follow-up and deals**
10. Would you use the reply drafts, the deal stages and the ad checks? What's missing for tracking a real partnership?

**Settings and pacing**
11. Which settings would you actually change? Which did you not understand?
12. Is the pace (5 messages an hour, a 6-day warmup) about right for how you'd use it?

**Overall**
13. The one thing to change first.
14. Would you use this for real? What would stop you?

If something breaks, send the log: **Run log → Export CSV**, plus what you did just before.
