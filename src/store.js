// Local state. The preview keeps everything in localStorage; the desktop build swaps this
// for SQLite with the same record shapes.
import { parseTarget } from './targets.js';
import { DEFAULT_PACING } from './pacing.js';

const P = 'minelink.';
const read = (k, fb) => { try { const v = localStorage.getItem(P + k); return v ? JSON.parse(v) : fb; } catch { return fb; } };
const write = (k, v) => { try { localStorage.setItem(P + k, JSON.stringify(v)); } catch { /* storage blocked */ } };

export const DEFAULT_TEMPLATE = "Hi — I'm {name} from {project}. We run {one_line}. I saw {server_name} and think a small cross-promo could fit {channel_or_theme}. Would you be open to a short chat? Happy to share details here or wherever you prefer.";

export const DEFAULT_KB = {
  name: 'Alex',
  project: 'Lanternlight SMP',
  one_line: 'a cozy survival server with weekly build events',
  offer: 'A simple cross-promotion: we feature your server in our #partners channel and you feature ours. No payment either way, and we are happy to follow your partnership rules.',
  voice: 'Short, friendly and specific to their server. No hype, no pressure.',
  maxLen: 500,
  invite: '', // your server's invite link: used to spot your ad in partner lists
  mustMention: ['Lanternlight SMP'],
  neverSay: ['guaranteed', 'free money', 'best server', 'we already partnered', 'dm me'],
  channelPolicy: 'ticket', // ticket | skip  (what to do when partnerships go through tickets)
  languages: ['en'],
};

export const DEFAULT_SETTINGS = {
  driver: 'sim', // sim | remote (Playwright worker on this PC)
  workerUrl: 'http://127.0.0.1:5174',
  workerToken: '',
  provider: 'gemini', // gemini | local | scripted. Gemini without a key falls back to scripted.
  geminiKey: '',
  geminiModel: 'gemini-3.8-flash',
  geminiFallbacks: ['gemini-3.7-flash', 'gemini-3.5-flash'], // tried in order when the main model is busy
  cloudPreset: 'openrouter', // openrouter | groq | custom
  cloudBaseUrl: '',
  cloudKey: '',
  cloudModel: '',
  cloudFallbacks: [],
  localApi: 'ollama', // ollama | openai
  localBaseUrl: 'http://127.0.0.1:11434',
  localModel: 'qwen2.5vl:7b',
  mode: 'review', // review | auto
  coordMode: 'norm1000', // norm1000 (Gemini, Gemma and most vision models) | pixels
  skipHolds: false, // auto mode: keep going after a held draft instead of pausing
  autopilot: true, // routine steps (open invite, accept, read rules, scroll channel list) without a model call
  draftStep: true, // separate text-only call writes the message from what was read on the page
  replyChecks: true, // look for a reply after each send
  replyDelaysMin: [120, 1440], // check 2 h and 24 h after the send
  alerts: { notify: true, sound: true },
  dmFallback: true, // no contact channel: propose ONE DM to the owner / staff (always needs approval)
  dmPerDay: 3, // DMs per rolling 24 hours (1 during warmup)
  replyAssist: true, // draft an answer when someone replies (always needs approval)
  adChecks: true, // after a deal is agreed, check their partner list for our ad
  adCheckDays: 3,
  hours: { on: false, start: '10:00', end: '22:00' }, // working hours: no new work outside them
  summary: { on: true, at: '21:30' }, // daily summary notification
  fitScore: true, // score invites from their preview before joining; best first
  minFit: 0, // skip invites scoring below this (0 = never skip)
  hourlyCap: 5,
  warmup: true,
  pacing: DEFAULT_PACING,
  maxSteps: 25,
  navDelay: [2, 8],
  sendDelay: [10, 20],
  fastDemo: false,
  kb: DEFAULT_KB,
  template: DEFAULT_TEMPLATE,
};

const DEMO = [
  'https://discord.gg/emberfall | Survival SMP, partner channel near the bottom',
  'https://discord.gg/skyforge | Network, partners go through tickets',
  'https://discord.gg/pixelhollow | Creative server, check their rules',
  'https://discord.gg/aurorahispana | Spanish-speaking server',
  'https://discord.gg/craftlands | Factions, has a join check',
  'https://discord.gg/stonebrook | Small SMP, no partner channel',
  'Oakvale Builders | Already joined',
  'https://discord.gg/expired123 | Old link from a server list',
];

// Board states (spec §4): to_join → (joining) → scanning → held | ready_to_send → done
export const QUEUED = ['to_join', 'joined_idle'];
export const ACTIVE = ['joining', 'scanning'];
export const WAITING = ['held', 'ready_to_send'];
export const DONE = ['sent', 'skipped', 'failed', 'needs_human'];
const uid = () => Math.random().toString(36).slice(2, 10);

export function newTarget(parsed) {
  return { id: uid(), ...parsed, status: parsed.kind === 'name' ? 'joined_idle' : 'to_join', createdAt: Date.now(), steps: 0 };
}

// Everything that describes what happened on one account lives in a "lane". The simulator
// and the real Discord worker never share a board, dedup history, pacing counters,
// warmup days, feed or log, so demo runs can never count against (or send on) the real account.
const LANE_KEYS = ['targets', 'log', 'history', 'events', 'nextAt', 'sessionDays', 'feed', 'lastSentText', 'sentTexts', 'dmLog'];
export const laneOf = (settings) => (settings.driver === 'remote' ? 'remote' : 'sim');
const freshLane = (demo) => ({
  targets: demo ? DEMO.map((l) => newTarget(parseTarget(l))) : [],
  log: [], history: [], events: {}, nextAt: {}, sessionDays: [], feed: [], lastSentText: '', sentTexts: [], dmLog: [],
});

function settle(lane) {
  // In-flight work does not survive a reload: put it back on the board where it belongs.
  for (const t of lane.targets) {
    if (t.status === 'queued') t.status = t.kind === 'name' ? 'joined_idle' : 'to_join';
    if (t.status === 'awaiting_approval' || t.status === 'drafting') t.status = 'scanning';
    if (ACTIVE.includes(t.status)) Object.assign(t, { status: t.joined || t.kind === 'name' ? 'joined_idle' : 'to_join', steps: 0, lastError: 'Reset after reload' });
  }
  return lane;
}

export function createStore() {
  const listeners = new Set();
  const saved = read('settings', {});
  const settings = {
    ...DEFAULT_SETTINGS, ...saved,
    kb: { ...DEFAULT_KB, ...(saved.operator ? { name: saved.operator.name, project: saved.operator.project, one_line: saved.operator.one_line } : {}), ...(saved.kb || {}) },
    pacing: Object.fromEntries(Object.entries(DEFAULT_PACING).map(([k, v]) => [k, { ...v, ...((saved.pacing || {})[k] || {}) }])),
  };
  delete settings.operator;

  let lanes = read('lanes', null);
  if (!lanes) {
    // Data from builds before lanes existed was all made on the simulator.
    const pace = read('pace', {});
    const sim = freshLane(false);
    Object.assign(sim, {
      targets: read('targets', null) || freshLane(true).targets,
      log: read('log', []), history: read('history', []), feed: read('feed', []),
      events: pace.events || {}, nextAt: pace.nextAt || {}, sessionDays: pace.sessionDays || [],
    });
    const oldSends = read('sends', null);
    if (oldSends && !sim.events.send) sim.events.send = oldSends;
    lanes = { sim, remote: freshLane(false) };
    if (settings.driver === 'remote') {
      settings.mode = 'review';
      lanes.remote.log.push({ at: Date.now(), target: '', kind: 'info', text: 'Simulator history moved to its own board. This board is your real account: fresh pacing, warmup day 1, Review mode on.' });
    }
    for (const k of ['targets', 'log', 'history', 'feed', 'pace', 'sends']) { try { localStorage.removeItem(P + k); } catch { /* ignore */ } }
  }
  for (const name of ['sim', 'remote']) lanes[name] = settle({ ...freshLane(name === 'sim' && !lanes[name]), ...(lanes[name] || {}) });

  const s = { settings, lane: laneOf(settings) };
  const load = (name) => { s.lane = name; for (const k of LANE_KEYS) s[k] = lanes[name][k]; };
  const keep = () => { for (const k of LANE_KEYS) lanes[s.lane][k] = s[k]; };
  load(s.lane);

  let timer = null;
  let wiped = false;
  let stripKeys = false; // true when the worker keeps the API keys in its key file
  const flush = () => {
    clearTimeout(timer); timer = null;
    if (wiped) return;
    keep();
    for (const l of Object.values(lanes)) { l.log = l.log.slice(-500); l.feed = l.feed.slice(-30); }
    write('settings', stripKeys ? { ...s.settings, geminiKey: '', cloudKey: '' } : s.settings);
    write('lanes', lanes);
  };
  window.addEventListener('beforeunload', flush);

  return {
    get state() { return s; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    save() {
      if (!timer) timer = setTimeout(flush, 250);
      for (const fn of listeners) fn(s);
    },
    flush,
    setStripKeys(v) { stripKeys = !!v; flush(); },
    /** Switch the visible data to another lane (sim | remote). Returns true if that lane was empty. */
    useLane(name) {
      if (name === s.lane) return false;
      keep();
      const fresh = !lanes[name].targets.length && !lanes[name].sessionDays.length;
      load(name);
      flush();
      return fresh;
    },
    /** Start the simulator lane over (demo targets back). Never touches the real account's lane. */
    resetSim() {
      keep();
      lanes.sim = freshLane(true);
      if (s.lane === 'sim') load('sim');
      flush();
    },
    /** Empty the real account's lane: board, dedup history, log, feed, reply tracking, warmup
     *  (back to day 1). Sends from the last hour and the gap after the last send are kept, so a
     *  reset can never raise the real account above its hourly send cap. */
    resetRemote() {
      keep();
      const old = lanes.remote;
      const hour = Date.now() - 3600e3;
      const fresh = freshLane(false);
      fresh.events = { send: (old.events.send || []).filter((t) => t > hour) };
      if (old.nextAt.send > Date.now()) fresh.nextAt = { send: old.nextAt.send };
      fresh.dmLog = (old.dmLog || []).filter((t) => t > Date.now() - 24 * 3600e3); // the daily DM limit survives a reset
      fresh.log.push({ at: Date.now(), target: '', kind: 'info', text: 'Real-account data reset by the operator: empty board and dedup history, warmup back to day 1. Sends from the last hour still count.' });
      lanes.remote = fresh;
      if (s.lane === 'remote') load('remote');
      flush();
    },
    /** Remove all saved data and stop saving. */
    wipe() {
      wiped = true; clearTimeout(timer);
      try { Object.keys(localStorage).filter((k) => k.startsWith(P)).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
    },
    log(entry) {
      s.log.push({ at: Date.now(), ...entry });
      if (s.log.length > 500) s.log.splice(0, s.log.length - 500);
    },
    historyHas(keys) { return s.history.find((h) => keys.includes(h.key)); },
  };
}
