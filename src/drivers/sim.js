// Driver wrapper around the simulator. Same async interface as RemoteDriver (the
// Playwright worker), so the agent loop cannot tell them apart.
import { W, H } from '../sim/discordSim.js';

export class SimDriver {
  constructor(sim) {
    this.sim = sim;
    this.kind = 'sim';
    this.label = 'Simulator';
    this.size = { width: W, height: H };
  }
  async connect() { return { ready: true, size: this.size }; }
  /** Simulated replies arrive this long after a send (scaled by the demo clock). */
  setReplyDelay(ms) { this.sim.replyDelayMs = ms; }
  async elements() {
    this.sim.render(this.sim.shotCanvas.getContext('2d'));
    const label = (b) => (b.kind === 'composer' ? 'Message box' : b.label);
    return this.sim.hitboxes
      .filter((b) => ['channel', 'server', 'button', 'composer'].includes(b.kind))
      .map((b) => ({ kind: b.kind, label: label(b), x: Math.round(b.x + b.w / 2), y: Math.round(b.y + b.h / 2) }));
  }
  async messages({ limit = 25 } = {}) {
    this.sim.deliverReplies();
    const c = this.sim.screen === 'server' || this.sim.screen === 'dm' ? this.sim.channel : null;
    return c ? c.messages.slice(-limit).map((m) => ({ author: m.author, bot: !!m.bot, text: m.text, pinned: !!m.pinned })) : [];
  }
  async reset() { this.sim.resetView(); }
  async screenshot() { return this.sim.screenshot(); }
  async view() {
    const s = this.sim;
    return {
      screen: s.screen,
      gate: s.gate(),
      serverName: s.server?.name ?? null,
      guildId: s.server?.guildId ?? null,
      channel: (s.screen === 'server' || s.screen === 'dm') && s.channel ? { id: s.channel.id, name: s.channel.name, topic: s.channel.topic, writable: s.channel.writable } : null,
      dmWith: s.screen === 'dm' ? s.channel?.name : null,
      composerFocused: s.focused,
    };
  }
  // Structured state for the scripted demo brain. The real worker has no equivalent.
  async observe() { this.sim.screenshot(); return this.sim.observe(); }
  async resolve(a) {
    const b = a.target ? this.sim.findTarget(a.target) : this.sim.hitTest(a.x, a.y);
    if (!b) return a.target ? null : { kind: 'empty', label: '', x: a.x, y: a.y };
    return { kind: b.kind, label: b.label, x: Math.round(b.x + b.w / 2), y: Math.round(b.y + b.h / 2), _box: b };
  }
  async click(r) { return this.sim.activate(r?._box ?? null); }
  async type(text) { return this.sim.type(text); }
  async scroll(direction, amount, area) { return this.sim.scroll(direction, amount, area); }
  async goto(url) { return this.sim.goto(url); }
  async openServer({ guildId, code }) { return this.sim.openById({ guildId, code }); }
  async openChannel({ guildId, channelId, code }) { return this.sim.openById({ guildId, channelId, code }); }
  /** Member list of the open server: name, role group, owner crown, bot tag. */
  async staff() { return this.sim.staff(); }
  /** Open a DM: by its id when we already have one, else from the server's member list. Scheduler only. */
  async openDm({ guildId, member, dmChannelId, code }) {
    if (dmChannelId) { const r = this.sim.openById({ guildId: '@me', channelId: dmChannelId }); if (r.ok) return { ...r, dmChannelId }; }
    const r = this.sim.openById({ guildId, code });
    if (!r.ok) return r;
    return this.sim.openDm(member);
  }
  async inviteInfo({ code }) { return this.sim.inviteInfo(code); }
  async showDraft(text) { this.sim.focused = true; this.sim.draft = text; }
  async clearDraft() { this.sim.draft = ''; }
  async send(text) {
    this.sim.focused = true;
    this.sim.type(text);
    return this.sim.send(text);
  }
}
