// The agent loop.
//
// A board of servers (to_join, joined_idle, scanning, ready_to_send, held, done) and a
// scheduler that always picks the next legal piece of work:
//   1. send the oldest ready_to_send if the send slot is open
//   2. scan the oldest joined_idle
//   3. join the next to_join if the join slot is open
//   4. otherwise sleep until the soonest slot that unlocks something
// Inside a target: observe -> decide -> policy check -> act, with per-action pacing.
// Drafts go to the checker. Review mode always stops for the operator; Auto mode sends only
// drafts that pass every check, and holds the rest.
import { parseAction, describeAction } from './schema.js';
import { checkAction, lintDraft, NO_DM_RE, STAFF_ROLE_RE } from './policy.js';
import { checkDraft } from './checker.js';
import { dedupKeys } from './targets.js';
import { ACTIVE } from './store.js';
import { Pacer } from './pacing.js';
import { draftPrompt, followupPrompt, fillTemplate } from './brains/prompt.js';
import { fitScore } from './fit.js';

const RULES_RE = /rules|reglas|r[eè]gles|regeln|regole|regras|guidelines|info-?rules/i;
const ACCEPT_RE = /^(accept invite|join server|go to server|continue to discord|join)$/i;

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, Math.max(0, ms));
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
  });
}
const rand = ([a, b]) => a + Math.random() * (b - a);
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const GATE_TEXT = {
  captcha: 'A captcha is on screen. Solve it yourself in the browser, then requeue this target.',
  verification: 'Discord is asking for a human or phone check. Handle it yourself, then requeue.',
  login: 'Discord is not logged in. Log in yourself in the worker browser, then press Start.',
  offsite: 'The browser left discord.com. Check the worker window.',
};
// Model errors worth waiting out. Anything else (bad key, retired model) stops the run.
const TRANSIENT_RE = /high demand|overloaded|try again|temporarily|rate.?limit|resource.?exhausted|too many requests|unavailable|deadline|timed? ?out|\b(429|500|502|503|504)\b|failed to fetch|network/i;
const BACKOFF_S = [15, 30, 60, 120];
const byAge =(a, b) => (a.page ?? 9999) - (b.page ?? 9999) || (a.createdAt - b.createdAt);
const byFit = (a, b) => (b.fit?.score ?? 50) - (a.fit?.score ?? 50) || byAge(a, b);
// Where a partner lists the servers it promotes (checked for our ad), best first.
const AD_CHANNEL_RE = [/partner.?list|our.?partners|^#?partners?$|alianzas?$|parcerias?$|affiliates?$/i, /partner|alianz|alian[çc]a|affiliat/i, /promo|advert|showcase/i];
const parseHM = (v) => { const m = String(v || '').match(/^(\d{1,2}):(\d{2})$/); return m ? +m[1] * 60 + +m[2] : null; };

/** The member to DM when a server has no contact channel: the owner, else the best staff role. */
export function pickContact(list) {
  const humans = (list || []).filter((x) => x && x.name && !x.bot);
  // The crown wins wherever the owner is listed: on a server with no hoisted roles the owner
  // sits under plain "Online" / "Offline" like everyone else.
  const owner = humans.find((x) => x.owner);
  const people = humans.filter((x) => !/^(online|offline)$/i.test(x.role || ''));
  if (owner) return { ...owner, role: 'Owner' };
  for (const re of STAFF_ROLE_RE) { const hit = people.find((x) => re.test(x.role || '')); if (hit) return hit; }
  return null;
}

/**
 * A model that skips "because there is no partnership channel" means no_channel. A skip
 * because the rules forbid ads or partnerships does not count, and the DM step re-checks
 * the rules it read itself anyway.
 */
export function saysNoChannel(reason) {
  const r = String(reason || '');
  if (/rule|forbid|not allowed|prohibit|do(?:es)? not accept|don'?t accept|not accepting|no (?:advertising|ads|self.?promo|partnerships?\b)/i.test(r)) return false;
  return /\b(no|not? find|couldn'?t find|could not find|without|lacks?|missing|none)\b[^.]{0,50}\b(partner\w*|contact|staff|business|collab\w*|advert\w*|ticket)\b[^.]{0,30}\bchannels?\b/i.test(r)
    || /\bno (suitable |relevant |appropriate )?(contact |partnership |partner )?channel/i.test(r);
}

/** Kind of place a message went, for the stats. */
export function channelKind(t) {
  if (t.dm) return 'Direct message';
  const c = String(t.channel || '');
  if (/ticket/i.test(c)) return 'Ticket';
  if (/partner|alianz|alian[çc]a|partenai|collab/i.test(c)) return 'Partner channel';
  if (/staff|admin|contact|support|inquir|business/i.test(c)) return 'Staff / contact channel';
  return 'Other channel';
}

export class Agent {
  constructor({ store, getDriver, getBrain, onChange, onMarker }) {
    Object.assign(this, { store, getDriver, getBrain, onChange, onMarker });
    this.pacer = new Pacer(store);
    this.state = 'idle'; // idle | running | holding | awaiting | sending | paused
    this.message = 'Press Start to work the board.';
    this.running = false;
    this.rt = new Map(); // per-target runtime: memory, brainState, blocks
    this.last = null;
    this.countdown = null;
    this.driver = getDriver();
  }

  get s() { return this.store.state; }
  get settings() { return this.s.settings; }
  emit() { this.store.save(); this.onChange?.(); }
  setState(state, message) { this.state = state; if (message != null) this.message = message; this.emit(); }
  log(t, kind, text) { this.store.log({ target: t?.label || '', kind, text }); }
  feed(t, kind, extra = {}) {
    this.s.feed.push({ at: Date.now(), id: t.id, label: t.serverName || t.label, channel: t.channel, kind, text: t.final || t.draft, checks: t.check?.checks || [], ...extra });
    if (this.s.feed.length > 30) this.s.feed.splice(0, this.s.feed.length - 30);
  }

  newSignal() {
    this.ctrl = new AbortController();
    this.driver.signal = this.ctrl.signal;
    return this.ctrl.signal;
  }

  // ---------- board ----------
  active() { return this.s.targets.find((t) => ACTIVE.includes(t.status)); }
  blockingHold() { return this.s.targets.find((t) => t.status === 'held' && t.hold?.blocking); }
  oldest(status) { return this.s.targets.filter((t) => t.status === status).sort(status === 'ready_to_send' ? (a, b) => a.readyAt - b.readyAt : status === 'to_join' ? byFit : byAge)[0]; }
  followupReady() { return this.s.targets.filter((t) => t.followup?.status === 'ready').sort((a, b) => a.followup.readyAt - b.followup.readyAt)[0] || null; }

  /** 0 inside working hours (or when they are off); otherwise the time they start again. */
  offHours(now = Date.now()) {
    const h = this.settings.hours;
    if (!h?.on) return 0;
    const a = parseHM(h.start), b = parseHM(h.end);
    if (a == null || b == null || a === b) return 0;
    const d = new Date(now), mins = d.getHours() * 60 + d.getMinutes();
    const inside = a < b ? mins >= a && mins < b : mins >= a || mins < b;
    if (inside) return 0;
    const next = new Date(now); next.setHours(Math.floor(a / 60), a % 60, 0, 0);
    if (next.getTime() <= now) next.setDate(next.getDate() + 1);
    return next.getTime();
  }

  // ---------- direct messages: daily cap ----------
  dmCap() { return Math.max(0, Math.min(this.settings.dmPerDay ?? 3, this.pacer.warmup ? 1 : 99)); }
  dmsToday(now = Date.now()) { return (this.s.dmLog || []).filter((x) => x > now - 24 * 3600e3 * this.pacer.scale).length; }
  sendSlot(now = Date.now()) { return Math.max(this.pacer.slotAt('send', now), this.pacer.slotAt('type', now)); }
  joinSlot(now = Date.now()) { return Math.max(this.pacer.slotAt('join', now), this.pacer.slotAt('target', now)); }

  // ---------- controls ----------
  async start() {
    if (this.running) return;
    const driver = this.getDriver();
    if (driver !== this.driver) {
      // Scans in flight belong to the old screen. Held / parked drafts keep their channel ids.
      for (const t of this.s.targets) if (ACTIVE.includes(t.status)) Object.assign(t, { status: t.joined ? 'joined_idle' : 'to_join', steps: 0 });
    }
    this.driver = driver;
    const brain = this.getBrain();
    if (driver.kind !== 'sim' && brain.id === 'scripted') {
      return this.halt('The scripted demo brain only works with the simulator. Set a Gemini key or a local model in Settings.');
    }
    this.running = true;
    const signal = this.newSignal();
    this.setState('running', `Connecting to ${driver.label}…`);
    try { await driver.connect(); } catch (e) { if (e.name !== 'AbortError') this.halt(e.message); return; }
    if (signal.aborted) return;
    this.pacer.markSession();
    const w = this.pacer.warmup;
    if (this.sessionLogged) this.log(null, 'info', `Resumed · ${this.settings.mode === 'auto' ? 'AUTO send' : 'Review'} mode`);
    else this.log(null, 'info', `Session started · ${this.settings.mode === 'auto' ? 'AUTO send' : 'Review'} mode · day ${this.pacer.day}${w ? ` (warmup: ${this.pacer.limits('join').cap} joins, ${this.pacer.limits('send').cap} sends per hour)` : ''}`);
    this.sessionLogged = true;
    this.setState('running', 'Working the board.');
    this.loop(signal).catch((e) => { if (e.name !== 'AbortError') this.halt(`Error: ${e.message}`); });
  }

  /** Kill switch: stops before the next step, cancels any wait, model call or worker call in flight. */
  stop(reason = 'Stopped by operator.') {
    this.running = false;
    this.ctrl?.abort();
    this.countdown = null;
    this.log(null, 'pause', reason);
    this.setState('paused', reason);
  }

  halt(reason, state = 'paused') {
    this.running = false;
    this.ctrl?.abort();
    this.countdown = null;
    this.log(this.active(), state === 'idle' ? 'info' : 'pause', reason);
    this.setState(state, reason);
  }

  runtime(t) {
    if (!this.rt.has(t.id)) this.rt.set(t.id, { memory: [], brainState: {}, blocks: 0 });
    return this.rt.get(t.id);
  }

  // ---------- scheduler ----------
  async loop(signal) {
    while (this.running && !signal.aborted) {
      let t = this.active();
      if (!t) {
        const hold = this.blockingHold();
        if (hold) {
          this.running = false;
          return this.setState('awaiting', hold.hold.kind === 'review' ? `Draft for ${hold.label} is waiting for your approval.` : `Draft for ${hold.label} failed a check. Review it.`);
        }
        const now = Date.now();
        const off = this.offHours(now);
        if (off) { await this.waitOffHours(off, signal); continue; }
        const wake = () => { if (this.state === 'holding') this.setState('running', 'Working the board.'); };
        const ready = this.oldest('ready_to_send');
        if (ready && this.sendSlot(now) <= now) { wake(); await this.sendTarget(ready, signal); if (!this.running) return; await this.humanPause('nav', signal); continue; }
        const fu = this.followupReady();
        if (fu && this.sendSlot(now) <= now) { wake(); await this.sendFollowup(fu, signal); if (!this.running) return; await this.humanPause('nav', signal); continue; }
        const replyDue = this.replyDue(now);
        if (replyDue) { wake(); await this.checkReply(replyDue, signal); if (!this.running) return; await this.humanPause('nav', signal); continue; }
        const adDue = this.adDue(now);
        if (adDue) { wake(); await this.checkAd(adDue, signal); if (!this.running) return; await this.humanPause('nav', signal); continue; }
        const unscored = this.settings.fitScore !== false && this.driver.inviteInfo ? this.s.targets.find((x) => x.status === 'to_join' && x.kind === 'invite' && !x.fit) : null;
        if (unscored) { wake(); await this.scoreTarget(unscored, signal); if (!this.running) return; await sleep(this.driver.kind === 'sim' ? 500 : 6000 + Math.random() * 4000, signal); continue; }
        const idle = this.oldest('joined_idle');
        const join = this.oldest('to_join');
        if (idle && this.pacer.allowed('target', now)) t = idle;
        else if (!idle && join && this.joinSlot(now) <= now) t = join;
        if (!t) {
          const replyNext = this.nextReplyAt();
          const adNext = this.nextAdAt();
          const sendable = ready || fu;
          if (!sendable && !idle && !join && !replyNext && !adNext) {
            const held = this.s.targets.filter((x) => x.status === 'held').length;
            const drafts = this.s.targets.filter((x) => x.followup?.status === 'draft').length;
            const waiting = [held && `${held} draft${held > 1 ? 's' : ''} held for your review`, drafts && `${drafts} reply draft${drafts > 1 ? 's' : ''} to review`].filter(Boolean).join(', ');
            return this.halt(waiting ? `Nothing left to do. ${waiting}.` : 'Board is empty.', 'idle');
          }
          await this.waitForSlot({ ready: sendable, idle, join, replyNext, adNext }, signal);
          continue;
        }
        if (this.state === 'holding') this.setState('running', 'Working the board.');
        if (!(await this.begin(t))) continue;
      }
      await this.step(t, signal);
      if (!this.running) return;
      if (ACTIVE.includes(t.status)) await this.humanPause('nav', signal);
    }
  }

  async waitOffHours(until, signal) {
    const h = this.settings.hours;
    const msg = `Outside working hours (${h.start}–${h.end}). Back at ${hhmm(until)}.`;
    if (this.state !== 'holding' || !/working hours/.test(this.message)) this.log(null, 'cap', msg);
    this.countdown = { kind: 'slot', end: until, slots: [{ what: 'working hours start', at: until }] };
    this.setState('holding', msg);
    try { await sleep(Math.min(until - Date.now(), 1000), signal); } finally { this.countdown = null; }
  }

  async waitForSlot({ ready, idle, join, replyNext, adNext }, signal) {
    const now = Date.now();
    const wakes = [];
    if (replyNext) wakes.push(Math.max(replyNext, this.pacer.slotAt('channel', now)));
    if (adNext) wakes.push(Math.max(adNext, this.pacer.slotAt('channel', now)));
    if (ready) wakes.push(this.sendSlot(now));
    if (idle) wakes.push(this.pacer.slotAt('target', now));
    if (join && !idle) wakes.push(this.joinSlot(now));
    const wake = Math.min(...wakes);
    const parts = [];
    if (ready) parts.push(`next send ${hhmm(this.sendSlot(now))}`);
    if (join) parts.push(`next join ${hhmm(this.joinSlot(now))}`);
    if (idle) parts.push(`next scan ${hhmm(this.pacer.slotAt('target', now))}`);
    if (replyNext) parts.push(`next reply check ${hhmm(replyNext)}`);
    if (adNext) parts.push(`next ad check ${hhmm(adNext)}`);
    const msg = `Waiting: ${parts.join(' · ')}. Nothing else is allowed yet.`;
    if (this.state !== 'holding') this.log(null, 'cap', msg);
    const slots = [];
    if (ready) slots.push({ what: 'send', at: this.sendSlot(now) });
    if (join) slots.push({ what: 'join', at: this.joinSlot(now) });
    if (idle) slots.push({ what: 'scan', at: this.pacer.slotAt('target', now) });
    if (replyNext) slots.push({ what: 'reply check', at: replyNext });
    if (adNext) slots.push({ what: 'ad check', at: adNext });
    this.countdown = { kind: 'slot', end: wake, slots };
    this.setState('holding', 'Nothing else is allowed yet.');
    try { await sleep(Math.min(wake - now, 1000), signal); } finally { this.countdown = null; }
  }

  /** Start work on a board item. Returns false when it was settled without a scan. */
  async begin(t) {
    const prior = this.store.historyHas(dedupKeys(t));
    if (prior) { this.finish(t, 'skipped', `Already ${prior.status} (dedup history).`); this.emit(); return false; }
    this.rt.delete(t.id);
    Object.assign(t, { steps: 0, startedAt: Date.now(), lastError: null, outcome: null, reason: null });
    this.pacer.record('target');
    if (t.status === 'to_join') {
      // The join slot must be open to start, but a join is only counted when the agent
      // actually accepts an invite (see execute). Opening a server you are already in is free.
      await this.driver.reset();
      t.status = 'joining';
      this.log(t, 'start', `Joining ${t.label}${t.notes ? ` (${t.notes})` : ''}`);
    } else {
      t.joined = true;
      t.status = 'scanning';
      if (t.guildId) {
        const r = await this.driver.openServer({ guildId: t.guildId, code: t.code });
        if (r && r.ok === false) { this.finish(t, 'failed', `Could not reopen the server: ${r.error}`); this.emit(); return false; }
      } else await this.driver.reset();
      this.log(t, 'start', `Scanning ${t.serverName || t.label} (already joined)`);
    }
    this.emit();
    return true;
  }

  // ---------- one step inside a target ----------
  async step(t, signal) {
    const view = await this.driver.view();
    this.view = view;
    if (view.gate) {
      if (view.gate === 'login') return this.halt(GATE_TEXT.login);
      this.finish(t, 'needs_human', GATE_TEXT[view.gate] || `Blocked by: ${view.gate}`);
      return this.halt(`Stopped: ${GATE_TEXT[view.gate] || view.gate} The agent never solves these.`);
    }
    if (t.steps >= this.settings.maxSteps) {
      this.finish(t, 'needs_human', `Hit the ${this.settings.maxSteps}-step limit without a result.`);
      return this.halt(`Step limit reached on ${t.label}. Paused for a human.`);
    }
    const brain = this.getBrain();
    const rt = this.runtime(t);
    const ctx = await this.gatherContext(t, rt, view);
    let action = this.settings.autopilot ? this.autopilot(t, rt, view, ctx) : null;
    if (action) {
      // A routine step done without calling the model.
      const shot = await this.driver.screenshot();
      this.last = { target: t.label, step: t.steps + 1, brain: 'Autopilot (no model call)', thinking: false, shot: shot.dataUrl, raw: JSON.stringify(action, null, 2), parsed: { ok: true, action } };
    } else {
      action = await this.decide(t, signal, ctx);
    }
    if (!action || !this.running) return;
    t.steps++;
    await this.execute(t, action, signal);
  }

  /** What the page says, as text: clickable labels, channel, recent messages, rules read so far. */
  async gatherContext(t, rt, view) {
    const ctx = { view, elements: [], messages: [] };
    try {
      ctx.elements = await this.driver.elements();
      if (view.screen === 'server' && view.channel) ctx.messages = await this.driver.messages({ limit: 15 });
    } catch (e) { if (e.name === 'AbortError') throw e; }
    rt.channels ||= new Set();
    for (const el of ctx.elements) if (el.kind === 'channel') rt.channels.add(el.label);
    if (view.channel && RULES_RE.test(view.channel.name) && ctx.messages.length) {
      rt.rulesText = ctx.messages.map((m) => m.text).join(' / ').slice(0, 1500);
    }
    ctx.channelsSeen = [...rt.channels];
    ctx.rulesText = rt.rulesText || '';
    ctx.auto = rt.auto || {};
    return ctx;
  }

  /**
   * Routine steps that need no judgment: open the queued invite, accept it, read the rules
   * channel, scroll the whole channel list once. Returns null when the model should decide.
   */
  autopilot(t, rt, view, ctx) {
    const st = rt.auto ||= { scrolls: 0, still: 0 };
    const say = (a, thought) => ({ ...a, thought: `Autopilot: ${thought}` });
    if ((view.screen === 'home' || view.screen === 'other') && t.kind === 'invite' && !st.wentToInvite && t.status === 'joining') {
      st.wentToInvite = true;
      return say({ action: 'goto', url: t.url }, 'open the queued invite.');
    }
    if (view.screen === 'invite') {
      const btn = ctx.elements.find((e) => e.kind === 'button' && ACCEPT_RE.test(e.label));
      if (btn && (st.acceptTries = (st.acceptTries || 0) + 1) <= 2) return say({ action: 'click', target: btn.label }, `press "${btn.label}".`);
      return null;
    }
    if (view.screen !== 'server') return null;
    if (!st.rulesDone) {
      if (view.channel && RULES_RE.test(view.channel.name)) st.rulesDone = true; // read by gatherContext
      else {
        const rules = ctx.elements.find((e) => e.kind === 'channel' && RULES_RE.test(e.label));
        if (rules && !st.rulesTried) { st.rulesTried = true; return say({ action: 'click', target: rules.label }, `read ${rules.label} first.`); }
        if (!rules && st.scanned) st.rulesDone = true;
      }
    }
    if (!st.scanned) {
      const count = rt.channels.size;
      if (st.scrolls > 0) st.still = count === st.lastCount ? st.still + 1 : 0;
      st.lastCount = count;
      if (st.still >= 1 || st.scrolls >= 10) { st.scanned = true; }
      else { st.scrolls++; return say({ action: 'scroll', direction: 'down', amount: 400, area: 'channels' }, 'scroll the channel list to see every channel.'); }
      // Rules channel found only further down the list: read it now.
      if (!st.rulesDone) {
        const rules = ctx.elements.find((e) => e.kind === 'channel' && RULES_RE.test(e.label));
        if (rules && !st.rulesTried) { st.rulesTried = true; return say({ action: 'click', target: rules.label }, `read ${rules.label} first.`); }
        st.rulesDone = true;
      }
    }
    return null;
  }

  async decide(t, signal, ctx = null) {
    const brain = this.getBrain();
    const rt = this.runtime(t);
    const shot = await this.driver.screenshot();
    const obs = brain.id === 'scripted' ? await this.driver.observe() : null;
    let hint = null;
    for (let attempt = 0; attempt <= brain.retries; attempt++) {
      this.last = { target: t.label, step: t.steps + 1, brain: brain.label(this.settings), thinking: true, shot: shot.dataUrl, size: { width: shot.width, height: shot.height } };
      this.emit();
      let raw;
      const models = brain.models ? brain.models(this.settings) : [];
      // After a switch to a backup model, give the main model another chance every 10 minutes.
      if (this.modelIdx && Date.now() - this.modelSince > 10 * 60e3) { this.modelIdx = 0; this.log(t, 'info', `Trying the main model ${models[0]} again.`); }
      let switches = 0;
      for (let tries = 0; ; ) {
        const model = models.length ? models[(this.modelIdx || 0) % models.length] : undefined;
        try {
          this.countdown = { kind: 'thinking', start: Date.now(), label: model };
          this.last = { ...this.last, brain: brain.label(this.settings, model) };
          this.onChange?.();
          raw = await brain.decide({ obs, shot, target: t, settings: this.settings, memory: rt.memory, state: rt.brainState, step: t.steps + 1, hint, signal, model, context: ctx });
          this.countdown = null;
          break;
        } catch (e) {
          this.countdown = null;
          if (e.name === 'AbortError') return null;
          // Busy main model: move to the next backup straight away (each model once per round).
          if (TRANSIENT_RE.test(e.message) && switches < models.length - 1) {
            switches++;
            this.modelIdx = ((this.modelIdx || 0) + 1) % models.length;
            this.modelSince = Date.now();
            this.log(t, 'warn', `${model} is busy (${e.message.slice(0, 80)}). Switching to backup ${models[this.modelIdx]}.`);
            continue;
          }
          // Every model busy / rate-limited / network blips: wait and try again instead of stopping the run.
          if (TRANSIENT_RE.test(e.message) && tries < BACKOFF_S.length) {
            switches = 0;
            tries++;
            const secs = BACKOFF_S[tries - 1];
            const wait = secs * 1000;
            const who = models.length > 1 ? 'All models are busy' : 'Model busy';
            this.log(t, 'warn', `${who}: ${e.message.slice(0, 120)} Retrying in ${secs}s (round ${tries + 1} of ${BACKOFF_S.length + 1}).`);
            this.countdown = { kind: 'retry', end: Date.now() + wait, label: `round ${tries + 1} of ${BACKOFF_S.length + 1}` };
            this.onChange?.();
            try { await sleep(wait, signal); } catch { return null; } finally { this.countdown = null; }
            continue;
          }
          t.lastError = e.message;
          this.log(t, 'error', `Brain call failed: ${e.message}`);
          this.halt(`Model call failed: ${e.message}`);
          return null;
        }
      }
      const coords = brain.coords || this.settings.coordMode || 'norm1000';
      const parsed = parseAction(raw, coords === 'pixels' ? this.driver.size : { width: 1000, height: 1000 });
      if (parsed.ok && coords !== 'pixels' && parsed.action.x != null) {
        // The model answered on a 0-1000 grid; turn it into screenshot pixels.
        const a = parsed.action;
        a.grid = { x: a.x, y: a.y };
        a.x = Math.round((a.x / 1000) * this.driver.size.width);
        a.y = Math.round((a.y / 1000) * this.driver.size.height);
      }
      this.last = { ...this.last, thinking: false, raw: typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2), parsed };
      if (parsed.ok) return parsed.action;
      hint = `Your previous reply was rejected (${parsed.error}). Reply with one valid JSON action only.`;
      this.log(t, 'warn', `Invalid model reply (${parsed.error})${attempt < brain.retries ? ', retrying' : ''}`);
    }
    t.lastError = 'Model kept returning invalid actions';
    this.halt('Model returned invalid actions. Paused instead of guessing.');
    return null;
  }

  paceKind(action, box) {
    if (action.action === 'scroll') return 'scroll';
    if (action.action === 'click' && box?.kind === 'channel') return 'channel';
    return null;
  }

  async execute(t, action, signal) {
    const rt = this.runtime(t);
    const d = this.driver;
    const box = action.action === 'click' ? await d.resolve(action) : null;
    const fromInvite = this.view?.screen === 'invite';
    const view = action.action === 'ask_human' || action.action === 'type' ? await d.view() : this.view;
    const verdict = checkAction(action, { target: t, view, box });
    this.last = { ...this.last, action, verdict };
    if (verdict.verdict === 'block') {
      rt.blocks++;
      rt.memory.push(`#${t.steps} ${describeAction(action)} -> BLOCKED: ${verdict.reason}`);
      this.log(t, 'block', `${describeAction(action)} blocked: ${verdict.reason}`);
      if (rt.blocks >= 3) return this.halt('Three blocked actions in a row. Paused for a human.');
      return this.emit();
    }
    rt.blocks = 0;
    if (verdict.note) this.log(t, 'policy', verdict.note);
    if (verdict.action) { action = verdict.action; this.last.action = action; }

    // Per-action pacing: wait out this kind's cap / gap even if the model already knows the next click.
    const kind = this.paceKind(action, box);
    if (kind && !this.pacer.allowed(kind)) {
      const at = this.pacer.slotAt(kind);
      this.countdown = { kind: 'pace', end: at, label: kind };
      this.onChange?.();
      try { await sleep(at - Date.now(), signal); } finally { this.countdown = null; }
    }

    let result = '';
    switch (action.action) {
      case 'goto': result = await d.goto(action.url); break;
      case 'click': {
        const at = box ? { x: box.x, y: box.y } : { x: action.x, y: action.y };
        this.onMarker?.({ type: 'click', ...at });
        result = await d.click(box ?? at);
        break;
      }
      case 'type': result = await d.type(action.text); break;
      case 'scroll': result = await d.scroll(action.direction, action.amount, action.area); this.onMarker?.({ type: 'scroll', ...action }); break;
      case 'wait': await sleep(action.ms, signal); result = `waited ${action.ms}ms`; break;
      case 'ask_human':
        rt.memory.push(`#${t.steps} draft in #${view.channel.name}`);
        return this.onDraft(t, action, view, signal);
      case 'done':
        if (action.outcome === 'no_channel' || (action.outcome === 'skipped' && saysNoChannel(action.reason || action.thought))) return this.proposeDm(t, action.reason || action.thought, signal);
        this.finish(t, action.outcome, action.reason || action.thought);
        return this.emit();
      case 'noop':
        rt.memory.push(`#${t.steps} noop: ${action.reason}`);
        return this.halt(`Model paused: ${action.reason}`);
    }
    if (kind && !/refused|did not move|already at/i.test(result)) this.pacer.record(kind);
    // An accept click on the invite page is remembered until the server opens: on real
    // Discord the page often loads for a few seconds first, and the next step lands there.
    if (action.action === 'click' && fromInvite && box?.kind === 'button' && !/refused/i.test(result)
      && !/go to|open server|already|view server|continue to discord/i.test(box.label || '')) rt.acceptClicked = true;

    const after = await d.view();
    this.view = after;
    if (after.screen === 'server') {
      if (t.status === 'joining') {
        t.status = 'scanning'; t.joined = true; t.joinedAt = Date.now();
        const accepted = !!rt.acceptClicked;
        if (accepted) { this.pacer.record('join'); this.log(t, 'join', `Joined ${after.serverName || t.label} (counts as a join)`); }
        else this.log(t, 'join', `Already a member of ${after.serverName || t.label}: no join used`);
      }
      if (after.serverName) t.serverName = after.serverName;
      if (after.guildId && t.guildId !== after.guildId) {
        t.guildId = after.guildId;
        const prior = this.store.historyHas([`guild:${t.guildId}`]);
        if (prior) { this.finish(t, 'skipped', `Already in history as ${prior.status} (${prior.label}). Dedup by server id.`); return this.emit(); }
      }
    }
    // Stuck guard: the same action leaving the same screen three times in a row is not progress.
    const sig = `${describeAction(action)}|${after.screen}|${after.channel?.id || ''}|${result}`;
    rt.repeats = sig === rt.lastSig ? (rt.repeats || 1) + 1 : 1;
    rt.lastSig = sig;
    if (rt.repeats >= 3 && ['click', 'scroll', 'type'].includes(action.action)) {
      rt.memory.push(`#${t.steps} ${describeAction(action)} -> ${result} -> NO CHANGE ${rt.repeats} times in a row. Do NOT repeat it; click by "target" text or try something else.`);
      this.log(t, 'block', `Same ${action.action} ${rt.repeats} times with no change on screen.`);
      rt.blocks = (rt.blocks || 0) + 1;
      if (rt.repeats >= 5) return this.halt('The model kept repeating an action that changed nothing. Paused for a human.');
      return this.emit();
    }
    rt.memory.push(`#${t.steps} ${describeAction(action)} -> ${result}`);
    this.last.result = result;
    this.log(t, 'step', `${describeAction(action)} → ${result}`);
    this.emit();
  }

  // ---------- drafts: checker, Review / Auto ----------
  async onDraft(t, action, view, signal) {
    const kb = this.settings.kb;
    const rt = this.runtime(t);
    const written = await this.writeDraft(t, action, view, rt, signal);
    if (written === 'aborted') return;
    if (written?.draft) {
      this.log(t, 'policy', 'Draft rewritten from the channel rules, topic and recent messages (drafting step).');
      action = { ...action, draft: written.draft, language: written.language || action.language };
    }
    Object.assign(t, {
      draft: action.draft, channel: view.channel.name, channelId: view.channel.id, channelWhy: action.reason,
      serverName: view.serverName || t.serverName, guildId: view.guildId || t.guildId,
    });
    const others = this.s.history.filter((h) => dedupKeys(t).includes(h.key));
    t.check = checkDraft({
      draft: action.draft, decision: action.channel_decision, language: action.language, rulesSeen: action.rules_seen,
      rulesText: rt.rulesText, recentSent: (this.s.sentTexts || []).slice(-10),
      view, target: t, kb, lastSent: this.s.lastSentText, alreadyContacted: others[0]?.status,
    });
    const failed = t.check.checks.filter((c) => !c.ok && !c.warn);
    if (others.length) { this.finish(t, 'skipped', `Already ${others[0].status} (dedup).`); return this.emit(); }
    if (t.check.decision === 'forbidden') {
      this.finish(t, 'skipped', `Channel rules forbid this pitch${action.rules_seen ? `: "${action.rules_seen.slice(0, 120)}"` : ''}.`);
      this.feed(t, 'skipped');
      return this.emit();
    }
    await this.driver.showDraft(action.draft);

    if (this.settings.mode !== 'auto') {
      this.hold(t, 'review', true, failed.length ? `Checker notes: ${failed.map((c) => c.label).join('; ')}` : 'All checks passed');
      this.log(t, 'draft', `Draft ready in #${t.channel}. Waiting for approval (Review mode).`);
      this.running = false;
      return this.setState('awaiting', `Draft for ${t.label} is waiting for your approval.`);
    }
    if (!t.check.pass) {
      const blocking = !this.settings.skipHolds;
      this.hold(t, 'check', blocking, failed.map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ''}`).join('; '));
      this.feed(t, 'held');
      this.log(t, 'held', `Held, not sent: ${t.hold.reason}`);
      if (blocking) { this.running = false; return this.setState('awaiting', `Draft for ${t.label} failed a check and was not sent.`); }
      return this.emit();
    }
    t.final = action.draft;
    t.approvedBy = 'auto';
    this.log(t, 'policy', 'All checks passed (Auto mode).');
    if (this.sendSlot() <= Date.now()) return this.sendTarget(t, signal);
    return this.park(t);
  }

  /** Text-only call that rewrites the draft from what was read on the page. Returns null to keep the navigator's draft. */
  async writeDraft(t, action, view, rt, signal, opts = {}) {
    const brain = this.getBrain();
    if ((!this.settings.draftStep && !opts.dm) || !brain.write) return null;
    let messages = [];
    if (!opts.dm) try { messages = await this.driver.messages({ limit: 15 }); } catch (e) { if (e.name === 'AbortError') return 'aborted'; }
    const models = brain.models ? brain.models(this.settings) : [];
    const model = models.length ? models[(this.modelIdx || 0) % models.length] : undefined;
    const { system, user } = draftPrompt({
      settings: this.settings, target: t, view, rulesText: rt.rulesText, messages,
      recentSent: (this.s.sentTexts || []).slice(-3), firstDraft: action.draft, dm: opts.dm,
      wins: this.s.targets.filter((x) => x.status === 'sent' && x.reply?.status === 'replied' && x.message).sort((a, b) => (b.sentAt || 0) - (a.sentAt || 0)).slice(0, 2).map((x) => x.message),
    });
    try {
      this.countdown = { kind: 'thinking', start: Date.now(), label: 'drafting' };
      this.onChange?.();
      const raw = await brain.write({ system, user, settings: this.settings, signal, model });
      const m = String(raw).match(/\{[\s\S]*\}/);
      const obj = m ? JSON.parse(m[0]) : null;
      const draft = typeof obj?.draft === 'string' ? obj.draft.trim().slice(0, 2000) : '';
      return draft ? { draft, language: typeof obj.language === 'string' ? obj.language.toLowerCase().slice(0, 5) : '' } : null;
    } catch (e) {
      if (e.name === 'AbortError') return 'aborted';
      this.log(t, 'warn', `Drafting step failed (${e.message.slice(0, 100)}); keeping the first draft.`);
      return null;
    } finally { this.countdown = null; }
  }

  // ---------- no contact channel: propose ONE direct message to the owner / staff ----------
  async proposeDm(t, why, signal) {
    const rt = this.runtime(t);
    const s = this.settings;
    const base = (why || 'No partnership, contact or ticket channel.').replace(/\.?$/, '.');
    const fin = (reason) => { this.finish(t, 'skipped', reason); this.feed(t, 'skipped'); return this.emit(); };
    if (!s.dmFallback) return fin(`${base} Direct messages to staff are off in Settings.`);
    if (NO_DM_RE.test(rt.rulesText || '')) return fin(`${base} The rules ask people not to DM staff, so no DM.`);
    let list = [];
    try { list = await this.driver.staff(); } catch (e) { if (e.name === 'AbortError') return; this.log(t, 'warn', `Could not read the member list: ${e.message}`); }
    const pick = pickContact(list);
    if (!pick) return fin(`${base} No owner or staff member is visible in the member list.`);
    const view = await this.driver.view();
    const role = pick.owner ? 'Owner' : pick.role;
    t.dm = { to: pick.name, role, owner: !!pick.owner, guildId: view.guildId || t.guildId };
    Object.assign(t, {
      serverName: view.serverName || t.serverName, guildId: view.guildId || t.guildId, channel: `DM @${pick.name}`, channelId: null,
      channelWhy: `${base} ${pick.name} is ${pick.owner ? 'the server owner (crown in the member list)' : `listed under "${pick.role}"`}.`,
    });
    this.log(t, 'policy', `No contact channel. Proposing one direct message to ${pick.name} (${role}). DMs always wait for your approval.`);
    const written = await this.writeDraft(t, { draft: '' }, view, rt, signal, { dm: pick });
    if (written === 'aborted') return;
    let draft = written?.draft || '', language = written?.language || '';
    if (!draft) {
      const kb = s.kb;
      draft = `Hi ${pick.name}! ` + fillTemplate(s.template, { name: kb.name, project: kb.project, one_line: kb.one_line, server_name: t.serverName || t.label, channel_or_theme: 'your server' })
        .replace(/^(?:hi|hello|hey)\b[ ,!—–-]*/i, '');
      if (this.driver.kind === 'sim') try { language = (await this.driver.observe()).language || ''; } catch { /* not critical */ }
    }
    const others = this.s.history.filter((h) => dedupKeys(t).includes(h.key));
    if (others.length) return fin(`Already ${others[0].status} (dedup).`);
    t.draft = draft;
    t.language = language;
    t.check = checkDraft({
      draft, decision: 'dm', language, rulesText: rt.rulesText, recentSent: (this.s.sentTexts || []).slice(-10),
      view, target: t, kb: s.kb, lastSent: this.s.lastSentText,
    });
    if (t.check.decision === 'forbidden') return fin(`${base} The rules forbid this pitch.`);
    const auto = s.mode === 'auto';
    const left = this.dmCap() - this.dmsToday();
    this.hold(t, 'dm', !auto, `Direct message to ${pick.name}: always needs your approval.${left <= 0 ? ' Daily DM limit reached; it can be sent tomorrow.' : ''}`);
    this.feed(t, 'held');
    this.log(t, 'draft', `DM draft for ${pick.name} (${role}) ready. Waiting for your approval${auto ? '; Auto mode never sends DMs on its own, so the run continues' : ''}.`);
    if (!auto) { this.running = false; return this.setState('awaiting', `DM to ${pick.name} (${t.serverName || t.label}) is waiting for your approval.`); }
    return this.emit();
  }

  // ---------- server fit score (invite preview, before joining) ----------
  async scoreTarget(t, signal) {
    this.setState('running', `Scoring ${t.label} from its invite preview…`);
    let info;
    try { info = await this.driver.inviteInfo({ code: t.code }); } catch (e) {
      if (e.name === 'AbortError') return;
      t.fit = { score: null, error: e.message.slice(0, 120), at: Date.now() };
      this.log(t, 'warn', `Could not read the invite preview (${e.message.slice(0, 100)}). Not scored.`);
      return this.emit();
    }
    if (!info?.ok) {
      if (info?.expired) { this.finish(t, 'failed', 'Invite is expired or invalid (checked from the preview; no join used).'); return this.emit(); }
      t.fit = { score: null, error: info?.error || 'no preview', at: Date.now() };
      return this.emit();
    }
    const f = fitScore(info, this.settings.kb, t.notes);
    t.fit = { ...f, members: info.members, online: info.online, at: Date.now() };
    if (info.name && !t.serverName) t.serverName = info.name;
    this.log(t, 'info', `Fit ${f.score}/100 for ${info.name}: ${f.why.join(', ')}.`);
    const min = this.settings.minFit || 0;
    if (min && f.score < min) { this.finish(t, 'skipped', `Fit score ${f.score} is below your minimum of ${min}. Not joined.`); }
    this.emit();
  }

  // ---------- partnership tracker: is our ad still up on their side? ----------
  adDays() { return Math.max(0.01, this.settings.adCheckDays || 3) * 24 * 3600e3 * this.pacer.scale; }
  adDue(now = Date.now()) {
    if (!this.settings.adChecks || !this.pacer.allowed('channel', now)) return null;
    return this.s.targets.find((t) => ['agreed', 'live'].includes(t.deal?.stage) && t.deal.ad?.nextAt && t.deal.ad.nextAt <= now && t.guildId) || null;
  }
  nextAdAt() {
    if (!this.settings.adChecks) return 0;
    const due = this.s.targets.filter((t) => ['agreed', 'live'].includes(t.deal?.stage) && t.deal.ad?.nextAt && t.guildId).map((t) => t.deal.ad.nextAt);
    return due.length ? Math.min(...due) : 0;
  }

  setDeal(id, stage) {
    const t = this.s.targets.find((x) => x.id === id);
    if (!t) return;
    const prev = t.deal?.stage || 'contacted';
    t.deal = { ...(t.deal || {}), stage, updatedAt: Date.now() };
    if (['agreed', 'live'].includes(stage)) {
      // First look an hour after the deal, so they have time to post our ad.
      t.deal.ad = { status: 'pending', ...(t.deal.ad || {}), nextAt: t.deal.ad?.status === 'found' ? Date.now() + this.adDays() : Date.now() + 3600e3 * this.pacer.scale };
    } else if (t.deal.ad) t.deal.ad.nextAt = 0;
    this.log(t, 'info', `Deal stage: ${prev} → ${stage}.`);
    this.emit();
  }

  async checkAd(t, signal) {
    const ad = t.deal.ad;
    const label = t.serverName || t.label;
    this.setState('running', `Checking ${label}'s partner list for our ad…`);
    const next = () => { ad.nextAt = Date.now() + this.adDays(); };
    try {
      const nav = await this.driver.openServer({ guildId: t.guildId, code: t.code });
      if (nav && nav.ok === false) { ad.status = 'unknown'; next(); this.log(t, 'warn', `Ad check: could not open ${label} (${nav.error}).`); return this.emit(); }
      let pick = null;
      for (let i = 0; i < 6 && !pick; i++) {
        const chans = (await this.driver.elements()).filter((e) => e.kind === 'channel');
        if (ad.channel) pick = chans.find((c) => c.label === ad.channel) || null;
        for (const re of AD_CHANNEL_RE) { if (pick) break; pick = chans.find((c) => re.test(c.label.replace(/^#/, '')) && c.label.replace(/^#/, '') !== t.channel) || null; }
        if (!pick) {
          const r = await this.driver.scroll('down', 400, 'channels');
          this.pacer.record('scroll');
          if (/already at|did not move/i.test(r)) break;
        }
      }
      if (!pick) { ad.status = 'no_channel'; next(); this.log(t, 'info', `Ad check: no partners / promo channel found on ${label}.`); return this.emit(); }
      const box = await this.driver.resolve({ target: pick.label });
      if (!box || box.kind !== 'channel') { ad.status = 'unknown'; next(); return this.emit(); }
      await this.driver.click(box);
      this.pacer.record('channel');
      const msgs = await this.driver.messages({ limit: 60 });
      const kb = this.settings.kb;
      const code = String(kb.invite || '').match(/(?:discord\.gg\/|invite\/)([A-Za-z0-9-]{2,32})/)?.[1];
      const needles = [kb.project, code].filter(Boolean).map((x) => x.toLowerCase());
      const found = needles.length > 0 && msgs.some((m) => needles.some((n) => m.text.toLowerCase().includes(n)));
      const prev = ad.status;
      Object.assign(ad, { status: found ? 'found' : 'missing', lastAt: Date.now(), channel: pick.label });
      if (found) ad.lastSeenAt = Date.now();
      next();
      if (found && t.deal.stage === 'agreed') { t.deal.stage = 'live'; t.deal.updatedAt = Date.now(); }
      if (found) this.log(t, 'reply', `Our ad is up in ${pick.label} on ${label}.`);
      else if (prev === 'found') { this.log(t, 'adgone', `Our ad is no longer in ${pick.label} on ${label}.`); this.feed(t, 'adgone', { text: `Our ad disappeared from ${pick.label}.` }); }
      else this.log(t, 'info', `Ad check: our ad is not in ${pick.label} on ${label} yet. Next check ${hhmm(ad.nextAt)}.`);
    } catch (e) {
      if (e.name === 'AbortError') return;
      ad.status = 'unknown'; next();
      this.log(t, 'error', `Ad check failed: ${e.message}`);
    }
    if (this.running) this.setState('running', 'Working the board.');
    this.emit();
  }

  // ---------- reply assistant: draft an answer, the operator approves it ----------
  async draftFollowup(t, replies, signal) {
    const brain = this.getBrain();
    const last = replies[replies.length - 1];
    let text = '';
    if (brain.write) {
      const models = brain.models ? brain.models(this.settings) : [];
      const model = models.length ? models[(this.modelIdx || 0) % models.length] : undefined;
      const { system, user } = followupPrompt({ settings: this.settings, target: t, thread: t.thread || [] });
      try {
        this.countdown = { kind: 'thinking', start: Date.now(), label: 'reply draft' };
        this.onChange?.();
        const raw = await brain.write({ system, user, settings: this.settings, signal, model });
        const m = String(raw).match(/\{[\s\S]*\}/);
        const obj = m ? JSON.parse(m[0]) : null;
        text = typeof obj?.reply === 'string' ? obj.reply.trim().slice(0, 1500) : '';
      } catch (e) {
        if (e.name === 'AbortError') return;
        this.log(t, 'warn', `Reply draft failed (${e.message.slice(0, 100)}). Answer them yourself, or try again later.`);
      } finally { this.countdown = null; }
    } else {
      const kb = this.settings.kb;
      text = `Thanks ${last.author}! Great to hear. ${kb.offer} Let me know what works for you and I'll get ours ready.`;
    }
    if (!text) return;
    t.followup = { status: 'draft', text, to: last.author, at: Date.now() };
    this.log(t, 'reply', `Reply to ${last.author} drafted. Review it on the board (never sent without you).`);
    this.feed(t, 'followup', { text, label: `${t.serverName || t.label} → ${last.author}` });
  }

  /** Operator approved a reply draft: send now if the send slot is open, else park it. */
  async approveFollowup(id, text) {
    const t = this.s.targets.find((x) => x.id === id);
    const f = t?.followup;
    if (!f || !['draft', 'ready'].includes(f.status)) return { ok: false, error: 'Nothing to approve.' };
    text = String(text || '').trim();
    if (!text) return { ok: false, error: 'Message is empty.' };
    const blocking = lintDraft(text).filter((w) => w.level === 'block');
    if (blocking.length) return { ok: false, error: blocking.map((b) => b.msg).join(' ') };
    Object.assign(f, { text, error: null });
    this.log(t, 'policy', `Reply to ${f.to} approved by the operator.`);
    if (this.sendSlot() <= Date.now() && !this.active() && this.state !== 'sending') {
      const was = this.running;
      if (was) { this.running = false; this.ctrl?.abort(); }
      this.running = true;
      const signal = this.newSignal();
      await this.sendFollowup(t, signal);
      this.running = false;
      if (f.status !== 'sent') { this.emit(); return { ok: false, error: f.error || this.message }; }
    } else {
      Object.assign(f, { status: 'ready', readyAt: Date.now() });
      this.log(t, 'ready', `Reply parked. Send slot opens ${hhmm(this.sendSlot())}.`);
    }
    this.emit();
    if (!this.running) this.start();
    return { ok: true };
  }

  dismissFollowup(id) {
    const t = this.s.targets.find((x) => x.id === id);
    if (!t?.followup) return;
    t.followup.status = 'dismissed';
    this.log(t, 'info', 'Reply draft dismissed by the operator.');
    this.emit();
  }

  async sendFollowup(t, signal) {
    const f = t.followup;
    const label = t.serverName || t.label;
    this.setState('sending', `Replying to ${f.to} on ${label}…`);
    try { await this.humanPause('send', signal); } catch { return; }
    const keep = (why) => { Object.assign(f, { status: 'draft', error: why }); this.log(t, 'held', `Reply not sent: ${why}`); };
    try {
      const nav = t.dm
        ? await this.driver.openDm({ guildId: t.dm.guildId || t.guildId, member: t.dm.to, dmChannelId: t.dm.channelId, code: t.code })
        : await this.driver.openChannel({ guildId: t.guildId, channelId: t.channelId, code: t.code });
      if (nav && nav.ok === false) { keep(`could not reopen the conversation (${nav.error}). Nothing was sent.`); return this.emit(); }
      const view = await this.driver.view();
      if (view.gate) { keep(`${GATE_TEXT[view.gate] || view.gate} Nothing was sent.`); return this.halt(GATE_TEXT[view.gate] || view.gate); }
      if (!view.channel?.writable || (t.channelId && view.channel.id !== t.channelId)) { keep('the conversation is gone or read-only now. Nothing was sent.'); return this.emit(); }
      this.pacer.record('type');
      const r = await this.driver.send(f.text);
      if (!r.ok) { keep(`${r.error}`); this.running = false; return this.setState('awaiting', `Reply to ${f.to} did not go through. Nothing was sent; it is back on the board.`); }
      this.pacer.record('send');
      (t.thread ||= []).push({ from: 'you', text: f.text, at: Date.now() });
      t.lastOurText = f.text;
      Object.assign(f, { status: 'sent', sentAt: Date.now() });
      if (this.settings.replyChecks) t.reply = { status: 'pending', checks: 0, nextAt: Date.now() + this.replyDelays()[0], selfAuthor: t.reply?.selfAuthor || '' };
      if (!t.deal || t.deal.stage === 'contacted') t.deal = { ...(t.deal || {}), stage: 'talking', updatedAt: Date.now() };
      this.log(t, 'sent', `Reply sent to ${f.to}${t.dm ? ' (direct message)' : ` in #${t.channel}`}.`);
      this.feed(t, 'sent', { text: f.text, label: `${label} → ${f.to}` });
    } catch (e) {
      if (e.name === 'AbortError') return;
      keep(`send error: ${e.message}`);
    }
    if (this.running) this.setState('running', 'Working the board.');
    this.emit();
  }

  // ---------- reply tracking ----------
  replyDelays() { return (this.settings.replyDelaysMin || [120, 1440]).map((m) => m * 60e3 * this.pacer.scale); }
  replyDue(now = Date.now()) {
    if (!this.settings.replyChecks || !this.pacer.allowed('channel', now)) return null;
    return this.s.targets.filter((x) => x.status === 'sent' && x.reply?.status === 'pending' && x.reply.nextAt <= now).sort((a, b) => a.reply.nextAt - b.reply.nextAt)[0] || null;
  }
  nextReplyAt() {
    if (!this.settings.replyChecks) return 0;
    const due = this.s.targets.filter((x) => x.status === 'sent' && x.reply?.status === 'pending').map((x) => x.reply.nextAt);
    return due.length ? Math.min(...due) : 0;
  }

  async checkReply(t, signal) {
    this.setState('running', `Checking for a reply on ${t.serverName || t.label}…`);
    const r = t.reply;
    try {
      const nav = t.dm
        ? await this.driver.openDm({ guildId: t.dm.guildId || t.guildId, member: t.dm.to, dmChannelId: t.dm.channelId, code: t.code })
        : await this.driver.openChannel({ guildId: t.guildId, channelId: t.channelId, code: t.code });
      this.pacer.record('channel');
      if (nav && nav.ok === false) { r.status = 'unknown'; this.log(t, 'reply', `Could not reopen ${t.dm ? `the DM with ${t.dm.to}` : `#${t.channel}`} to check for replies (${nav.error}).`); return this.emit(); }
      const view = await this.driver.view();
      if (view.gate) return this.halt(`${GATE_TEXT[view.gate] || view.gate}`);
      const msgs = await this.driver.messages({ limit: 50 });
      const mineAt = (() => {
        const start = String(t.lastOurText || t.message || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        for (let i = msgs.length - 1; i >= 0; i--) {
          if ((r.selfAuthor && msgs[i].author === r.selfAuthor) || (start && msgs[i].text.replace(/\s+/g, ' ').startsWith(start))) return i;
        }
        return -1;
      })();
      const self = r.selfAuthor || (mineAt >= 0 ? msgs[mineAt].author : '');
      const replies = (mineAt >= 0 ? msgs.slice(mineAt + 1) : []).filter((m) => m.author && m.author !== self && !m.bot);
      r.checks++;
      r.lastCheckAt = Date.now();
      if (replies.length) {
        Object.assign(r, { status: 'replied', at: Date.now(), author: replies[0].author, text: replies[0].text.slice(0, 300) });
        if (!t.thread?.length) t.thread = [{ from: 'you', text: t.message, at: t.sentAt }];
        t.thread.push(...replies.map((m) => ({ from: m.author, text: m.text.slice(0, 600), at: Date.now() })));
        if (!t.deal || t.deal.stage === 'contacted') t.deal = { ...(t.deal || {}), stage: 'talking', updatedAt: Date.now() };
        this.log(t, 'reply', `Reply from ${replies[0].author} ${t.dm ? 'in your DM' : `in #${t.channel}`}: "${replies[0].text.slice(0, 120)}"`);
        this.feed(t, 'replied', { text: replies[0].text, label: `${t.serverName || t.label} (${replies[0].author})` });
        if (this.settings.replyAssist !== false) await this.draftFollowup(t, replies, signal);
      } else if (mineAt < 0) {
        r.status = 'unknown';
        this.log(t, 'reply', `Our message is no longer visible in #${t.channel} (deleted, or too far up). Reply tracking stopped.`);
      } else {
        const delays = this.replyDelays();
        if (r.checks < delays.length) { r.nextAt = (t.sentAt || Date.now()) + delays[r.checks]; this.log(t, 'reply', `No reply yet in #${t.channel}. Next check ${hhmm(r.nextAt)}.`); }
        else { r.status = 'none'; this.log(t, 'reply', `No reply in #${t.channel} after ${r.checks} checks.`); }
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
      r.status = 'unknown';
      this.log(t, 'error', `Reply check failed: ${e.message}`);
    }
    if (this.running) this.setState('running', 'Working the board.');
    this.emit();
  }

  hold(t, kind, blocking, reason) {
    t.status = 'held';
    t.hold = { kind, blocking, reason, at: Date.now() };
  }

  park(t) {
    t.status = 'ready_to_send';
    t.readyAt = Date.now();
    t.hold = null;
    this.log(t, 'ready', `Parked as ready_to_send in #${t.channel}. Send slot opens ${hhmm(this.sendSlot())}.`);
    this.feed(t, 'ready', { slot: this.sendSlot() });
    this.emit();
  }

  /** Re-open the target's channel, re-verify it, and send its final text. */
  async sendTarget(t, signal) {
    if (t.dm) return this.sendDm(t, signal);
    const text = t.final;
    this.setState('sending', `Sending to #${t.channel} on ${t.serverName || t.label}…`);
    try { await this.humanPause('send', signal); } catch { return; }
    try {
      const nav = await this.driver.openChannel({ guildId: t.guildId, channelId: t.channelId, code: t.code });
      if (nav && nav.ok === false) { this.finish(t, 'failed', `Could not reopen #${t.channel}: ${nav.error}. Nothing was sent.`); return this.emit(); }
      const view = await this.driver.view();
      if (view.gate) {
        if (view.gate !== 'login') this.hold(t, 'check', true, `${GATE_TEXT[view.gate] || view.gate} Nothing was sent.`);
        return this.halt(`${GATE_TEXT[view.gate] || view.gate} Nothing was sent.`);
      }
      if (!view.channel || view.channel.id !== t.channelId || !view.channel.writable) {
        this.finish(t, 'failed', `#${t.channel} is gone or read-only now. Nothing was sent.`);
        return this.emit();
      }
      const prior = this.s.history.find((h) => dedupKeys(t).includes(h.key));
      if (prior) { this.finish(t, 'skipped', `Already ${prior.status} (dedup). Nothing was sent.`); return this.emit(); }
      this.pacer.record('type');
      const r = await this.driver.send(text);
      if (!r.ok) {
        // The worker refused before pressing Enter, so nothing went out: keep the draft for a retry.
        this.hold(t, 'check', true, `Not sent: ${r.error}`);
        this.log(t, 'held', `Send refused by the worker, nothing was sent: ${r.error} The draft is held; press Send anyway to retry, or Skip.`);
        this.feed(t, 'held');
        this.running = false;
        return this.setState('awaiting', `Send to #${t.channel} did not go through. Nothing was sent; the draft is waiting for you.`);
      }
      this.pacer.record('send');
      const how = t.approvedBy === 'auto' ? 'auto-sent' : 'sent after approval';
      await this.afterSend(t, text, `Posted in #${t.channel} on ${t.serverName} (${how}).${r.warning ? ' ' + r.warning : ''}`);
    } catch (e) {
      if (e.name === 'AbortError') return;
      this.finish(t, 'failed', `Send error: ${e.message}. Check the browser before retrying.`);
    }
    if (this.running) this.setState('running', 'Working the board.');
    this.emit();
  }

  /** Bookkeeping shared by channel posts and DMs once a message really went out. */
  async afterSend(t, text, reason) {
    this.s.lastSentText = text;
    (this.s.sentTexts ||= []).push(text);
    if (this.s.sentTexts.length > 20) this.s.sentTexts.splice(0, this.s.sentTexts.length - 20);
    // Who are we in this conversation? (needed to tell replies apart from our own messages)
    let selfAuthor = '';
    try {
      const msgs = await this.driver.messages({ limit: 10 });
      const start = text.replace(/\s+/g, ' ').trim().slice(0, 40);
      const mine = [...msgs].reverse().find((m) => m.text.replace(/\s+/g, ' ').startsWith(start));
      selfAuthor = mine?.author || '';
    } catch { /* not critical */ }
    t.reply = this.settings.replyChecks ? { status: 'pending', checks: 0, nextAt: Date.now() + this.replyDelays()[0], selfAuthor } : null;
    t.deal = { stage: 'contacted', updatedAt: Date.now() };
    this.finish(t, 'sent', reason, { message: text, sentAt: Date.now(), sentMode: t.approvedBy, kindSent: channelKind(t), language: t.language || t.check?.checks?.find((c) => c.id === 'language')?.detail?.replace('server language: ', '') || '' });
    this.feed(t, 'sent');
  }

  /** Approved DM to the owner / staff: open it from the server's member list, verify, send once. */
  async sendDm(t, signal) {
    const text = t.final;
    const who = t.dm.to;
    this.setState('sending', `Sending a direct message to ${who} (${t.serverName || t.label})…`);
    try { await this.humanPause('send', signal); } catch { return; }
    const keep = (why) => {
      this.hold(t, 'dm', true, `${why} Nothing was sent.`);
      this.log(t, 'held', `DM not sent: ${why}`);
      this.feed(t, 'held');
      this.running = false;
      return this.setState('awaiting', `DM to ${who} did not go through. Nothing was sent; it is waiting for you.`);
    };
    try {
      const used = this.dmsToday(), cap = this.dmCap();
      if (used >= cap) return keep(`Daily DM limit reached (${used}/${cap} in the last 24 hours).`);
      const prior = this.s.history.find((h) => dedupKeys(t).includes(h.key));
      if (prior) { this.finish(t, 'skipped', `Already ${prior.status} (dedup). Nothing was sent.`); return this.emit(); }
      const nav = await this.driver.openDm({ guildId: t.dm.guildId || t.guildId, member: who, dmChannelId: t.dm.channelId, code: t.code });
      if (!nav || nav.ok === false) return keep(`Could not open a DM with ${who}: ${nav?.error || 'no answer'}.`);
      const view = await this.driver.view();
      if (view.gate) { this.hold(t, 'dm', true, `${GATE_TEXT[view.gate] || view.gate} Nothing was sent.`); return this.halt(`${GATE_TEXT[view.gate] || view.gate} Nothing was sent.`); }
      if (view.screen !== 'dm' || !view.channel?.writable) return keep(`The DM with ${who} did not open or is read-only.`);
      t.dm.channelId = nav.dmChannelId || view.channel.id;
      t.channelId = t.dm.channelId;
      this.pacer.record('type');
      const r = await this.driver.send(text);
      if (!r.ok) return keep(r.error);
      this.pacer.record('send');
      (this.s.dmLog ||= []).push(Date.now());
      await this.afterSend(t, text, `Direct message sent to ${who} (${t.dm.role}) on ${t.serverName || t.label} (sent after approval).${r.warning ? ' ' + r.warning : ''}`);
    } catch (e) {
      if (e.name === 'AbortError') return;
      this.finish(t, 'failed', `DM error: ${e.message}. Check the browser before retrying.`);
    }
    if (this.running) this.setState('running', 'Working the board.');
    this.emit();
  }

  finish(t, outcome, reason, extra = {}) {
    Object.assign(t, { status: outcome, outcome, reason, finishedAt: Date.now(), hold: null, ...extra });
    if (outcome === 'sent' || outcome === 'skipped') {
      const status = extra.rejected ? 'rejected' : outcome;
      for (const key of dedupKeys(t)) {
        if (!this.store.historyHas([key])) this.s.history.push({ key, status, label: t.serverName || t.label, at: Date.now() });
      }
    }
    this.log(t, outcome, reason || outcome);
    this.rt.delete(t.id);
  }

  async humanPause(kind, signal) {
    const s = this.settings;
    const ms = rand(kind === 'send' ? s.sendDelay : s.navDelay) * 1000 * (s.fastDemo ? 0.12 : 1);
    this.countdown = { kind, end: Date.now() + ms };
    this.onChange?.();
    try { await sleep(ms, signal); } finally { this.countdown = null; }
  }

  // ---------- operator actions ----------
  /** Operator approves (Review) or overrides a held draft (Auto). Sends now if the slot is open, otherwise parks it. */
  async approve(id, text) {
    const t = this.s.targets.find((x) => x.id === id);
    if (!t || t.status !== 'held') return { ok: false, error: 'Nothing to approve.' };
    text = String(text || '').trim();
    if (!text) return { ok: false, error: 'Message is empty.' };
    const blocking = lintDraft(text).filter((w) => w.level === 'block');
    if (blocking.length) return { ok: false, error: blocking.map((b) => b.msg).join(' ') };
    if (t.dm && this.dmsToday() >= this.dmCap()) return { ok: false, error: `Daily DM limit reached (${this.dmsToday()}/${this.dmCap()} in the last 24 hours). Approve it again tomorrow.` };
    Object.assign(t, { final: text, approvedBy: 'operator', hold: null });
    this.log(t, 'policy', t.dm ? `DM to ${t.dm.to} approved by the operator.` : 'Approved by the operator.');
    if (this.sendSlot() <= Date.now()) {
      this.running = true;
      const signal = this.newSignal();
      t.status = 'ready_to_send'; t.readyAt = Date.now();
      await this.sendTarget(t, signal);
      if (signal.aborted && this.state !== 'paused') return { ok: false, error: 'Stopped before sending. The draft is parked as ready_to_send.' };
      if (this.state === 'paused') { this.emit(); return { ok: false, error: this.message } };
      if (t.status === 'held') { this.running = false; this.emit(); return { ok: false, error: t.hold.reason }; }
      this.running = false;
    } else this.park(t);
    this.emit();
    this.start();
    return { ok: true };
  }

  skip(id) {
    const t = this.s.targets.find((x) => x.id === id);
    if (!t || !['held', 'ready_to_send'].includes(t.status)) return;
    this.driver.clearDraft();
    this.finish(t, 'skipped', 'Operator rejected the draft.', { rejected: true });
    this.emit();
    if (this.state === 'awaiting') this.start();
  }

  closeApproval() {
    this.halt('Approval closed. Paused; press Start to see the draft again.');
  }
}
