// Per-action rate limits: each kind of action has an hourly cap and a minimum gap after it.
// Gaps are rolled once, when the event happens, inside the configured range.
// Warmup lowers the join / send limits for the first days the app is used on an account.

export const KINDS = ['join', 'channel', 'scroll', 'type', 'send', 'leave', 'target'];
export const KIND_LABEL = {
  join: 'Join a server', channel: 'Open a channel', scroll: 'Scroll burst', type: 'Start typing a draft',
  send: 'Send a message', leave: 'Leave a server', target: 'New target started',
};

// cap = per rolling hour, gap = [min, max] seconds after the step
export const DEFAULT_PACING = {
  join: { cap: 3, gap: [480, 1200] },
  channel: { cap: 20, gap: [5, 15] },
  scroll: { cap: 30, gap: [1, 4] },
  type: { cap: 8, gap: [120, 360] },
  send: { cap: 5, gap: [600, 1500] },
  leave: { cap: 3, gap: [300, 900] },
  target: { cap: 4, gap: [0, 0] },
};

const WARMUP = [
  { maxDay: 1, join: 1, send: 1, sendGap: [2700, 5400] },
  { maxDay: 3, join: 2, send: 2, sendGap: [1800, 3000] },
  { maxDay: 6, join: 3, send: 3, sendGap: [1200, 2400] },
];

const HOUR = 3600e3;
const today = () => new Date().toISOString().slice(0, 10);

export class Pacer {
  constructor(store) { this.store = store; }
  get s() { return this.store.state; }

  // Demo pacing compresses the clock: an "hour" and every gap shrink by the same factor.
  get scale() { return this.s.settings.fastDemo ? 0.02 : 1; }
  get window() { return HOUR * this.scale; }

  /** Days this app has run a session on this account (not calendar days). */
  get day() { return Math.max(1, (this.s.sessionDays || []).length); }
  markSession() {
    const d = today();
    this.s.sessionDays = this.s.sessionDays || [];
    if (!this.s.sessionDays.includes(d)) this.s.sessionDays.push(d);
  }
  get warmup() {
    if (!this.s.settings.warmup) return null;
    return WARMUP.find((w) => this.day <= w.maxDay) || null;
  }

  /** Effective limits for a kind: operator settings, never loosened by warmup. */
  limits(kind) {
    const base = this.s.settings.pacing[kind] || DEFAULT_PACING[kind];
    const lim = { cap: base.cap, gap: [...base.gap] };
    if (kind === 'send') lim.cap = this.s.settings.hourlyCap;
    const w = this.warmup;
    if (w && kind === 'join') lim.cap = Math.min(lim.cap, w.join);
    if (w && kind === 'send') {
      lim.cap = Math.min(lim.cap, w.send);
      lim.gap = [Math.max(lim.gap[0], w.sendGap[0]), Math.max(lim.gap[1], w.sendGap[1])];
    }
    return lim;
  }

  events(kind, now = Date.now()) {
    const all = this.s.events[kind] || [];
    return all.filter((t) => t > now - this.window);
  }

  /** Earliest time this kind of action is allowed (cap and gap). */
  slotAt(kind, now = Date.now()) {
    const { cap } = this.limits(kind);
    const ev = this.events(kind, now).sort((a, b) => a - b);
    const capFree = ev.length < cap ? 0 : ev[ev.length - cap] + this.window;
    const gapFree = this.s.nextAt[kind] || 0;
    return Math.max(capFree, gapFree, now);
  }
  allowed(kind, now = Date.now()) { return this.slotAt(kind, now) <= now; }

  record(kind, now = Date.now()) {
    const all = (this.s.events[kind] || []).filter((t) => t > now - HOUR * 2);
    all.push(now);
    this.s.events[kind] = all;
    const [a, b] = this.limits(kind).gap;
    this.s.nextAt[kind] = now + (a + Math.random() * (b - a)) * 1000 * this.scale;
  }
}
