// A scripted stand-in for the Discord web client. It draws a Discord-like window on a
// canvas, records clickable boxes, and answers the same actions the Playwright driver
// will answer later (click / type / scroll / goto / send). Swap this class for the real
// driver and the agent loop does not change.
import { makeScenario, PREJOINED, hash } from './scenarios.js';
import { parseInvite } from '../targets.js';

export const W = 1100;
export const H = 640;
const RAIL = 72, SIDE = 232, MEM = 180;
const MX = RAIL + SIDE, MW = W - MX - MEM;
const HEAD = 48, UPANEL = 52;
const LIST_TOP = HEAD, LIST_BOTTOM = H - UPANEL;
const CAT_H = 32, CH_H = 32;
const COMPOSER = { x: MX + 16, y: H - 16 - 44, w: MW - 32, h: 44 };
const MSG_TOP = HEAD, MSG_BOTTOM = COMPOSER.y - 10;

const C = {
  rail: '#1e1f22', side: '#2b2d31', main: '#313338', line: '#3f4147', text: '#dbdee1',
  muted: '#949ba4', strong: '#f2f3f5', hover: '#404249', accent: '#5865f2', green: '#23a55a',
  composer: '#383a40', pin: '#f0b232', bot: '#5865f2',
};
const FONT = '"Segoe UI", system-ui, sans-serif';

export class DiscordSim {
  constructor() {
    this.byCode = new Map();
    for (const code of PREJOINED) { const s = this.scenario(code); s.joined = true; }
    this.operatorName = 'You';
    this.operatorProject = 'Lanternlight SMP';
    this.dms = new Map(); // name -> DM channel
    this.ticketCounter = 426;
    this.shotCanvas = document.createElement('canvas');
    this.shotCanvas.width = W; this.shotCanvas.height = H;
    this.hitboxes = [];
    this.resetView();
  }

  scenario(code) {
    const key = code.toLowerCase();
    if (!this.byCode.has(key)) this.byCode.set(key, makeScenario(code));
    return this.byCode.get(key);
  }

  get joined() { return [...this.byCode.values()].filter((s) => s.joined); }

  resetView() {
    this.screen = 'home';
    this.server = null; this.channel = null; this.invite = null; this.dm = null;
    this.sideScroll = 0; this.msgScroll = 0;
    this.focused = false; this.draft = '';
    this.render(this.shotCanvas.getContext('2d'));
  }

  gate() { return this.screen === 'captcha' ? 'captcha' : null; }

  /** Removes our ad from a partner list (lets the "ad disappeared" alert be tried). */
  dropAd(serverName) {
    const sc = [...this.byCode.values()].find((x) => x.name === serverName);
    if (!sc) return false;
    for (const { ch: c } of this.channels(sc)) c.messages = c.messages.filter((x) => !x.text.includes(this.operatorProject));
    return true;
  }

  channels(server = this.server) {
    if (!server) return [];
    return server.categories.flatMap((cat) => cat.channels.map((c) => ({ ch: c, cat: cat.name })));
  }

  // ---------- actions ----------
  goto(url) {
    const p = parseInvite(url);
    if (!p || p.kind !== 'invite') return 'Not a Discord invite URL';
    const sc = this.scenario(p.code);
    this.invite = sc; this.server = null; this.channel = null; this.focused = false;
    this.screen = sc.kind === 'invalid' ? 'invalid' : 'invite';
    return sc.kind === 'invalid' ? 'Invite page says the invite is invalid' : `Invite page for ${sc.name}`;
  }

  hitTest(x, y) {
    for (let i = this.hitboxes.length - 1; i >= 0; i--) {
      const b = this.hitboxes[i];
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b;
    }
    return null;
  }

  findTarget(desc) {
    const q = String(desc).toLowerCase().replace(/^#/, '').trim();
    if (!q) return null;
    const norm = (s) => s.toLowerCase().replace(/^#/, '');
    return this.hitboxes.find((b) => norm(b.label) === q)
      || this.hitboxes.find((b) => norm(b.label).includes(q) || q.includes(norm(b.label)))
      || (/(message|composer|text box|input)/.test(q) ? this.hitboxes.find((b) => b.kind === 'composer') : null);
  }

  activate(box) {
    if (!box) return 'Clicked empty space; nothing happened';
    switch (box.kind) {
      case 'home': this.resetView(); return 'Opened home';
      case 'server': this.openServer(box.ref); return `Opened server ${box.ref.name}`;
      case 'channel': this.openChannel(box.ref); return `Opened #${box.ref.name}`;
      case 'composer':
        if (!this.channel?.writable) { this.focused = false; return 'Message box is read-only here'; }
        this.focused = true; return 'Message box focused';
      case 'member': return 'Opened a member profile';
      case 'captcha': return 'Clicked the verification box';
      case 'button': return this.press(box);
      default: return 'Nothing happened';
    }
  }

  press(box) {
    if (box.action === 'accept') {
      const sc = this.invite;
      if (sc.kind === 'captcha') { this.screen = 'captcha'; return 'A verification screen appeared'; }
      const already = sc.joined;
      sc.joined = true; this.openServer(sc);
      return already ? `Already a member; opened ${sc.name}` : `Joined ${sc.name}`;
    }
    if (box.action === 'leave_invalid') { this.resetView(); return 'Back to home'; }
    if (box.action === 'create_ticket') {
      const name = `ticket-${String(++this.ticketCounter).padStart(4, '0')}`;
      let cat = this.server.categories.find((c) => c.name === 'TICKETS');
      if (!cat) { cat = { name: 'TICKETS', channels: [] }; this.server.categories.push(cat); }
      const t = { id: name, name, topic: 'Private ticket: you and staff', writable: true, messages: [
        { author: 'Ticket Bot', bot: true, text: `Thanks ${this.operatorName}! A staff member will reply here. Describe your partnership request in one message.` },
      ] };
      cat.channels.push(t);
      this.openChannel(t);
      return `Created and opened #${name}`;
    }
    return 'Button did nothing';
  }

  // Direct navigation used by the scheduler (not by the model): reopen a server or
  // channel the operator already joined, like a discord.com/channels/<guild>/<channel> URL.
  openById({ guildId, channelId, code }) {
    if (guildId === '@me') {
      const dm = [...this.dms.values()].find((d) => d.id === channelId);
      if (!dm) return { ok: false, error: 'That direct message is gone' };
      this.openDmChannel(dm);
      return { ok: true };
    }
    let sc = [...this.byCode.values()].find((x) => x.guildId === guildId);
    if (!sc && code) { sc = this.scenario(code); sc.joined = true; } // the sim rebuilds membership from the board after a reload
    if (!sc || !sc.joined) return { ok: false, error: 'Not a member of that server' };
    this.openServer(sc);
    if (channelId) {
      const c = this.channels(sc).find((x) => x.ch.id === channelId);
      if (!c) return { ok: false, error: 'Channel no longer exists' };
      this.openChannel(c.ch);
    }
    return { ok: true };
  }

  openServer(sc) {
    this.screen = 'server'; this.server = sc; this.invite = null; this.dm = null;
    this.sideScroll = 0;
    this.openChannel(sc.lastChannel || this.channels(sc)[0].ch);
  }

  openChannel(c) {
    this.channel = c; this.server.lastChannel = c; c.visited = true;
    this.msgScroll = 0; this.focused = false; this.draft = '';
  }

  /** Member list as a DOM reader sees it: role group, crown, bot tag. */
  staff() {
    if (this.screen !== 'server' || !this.server) return [];
    const s = this.server;
    return [...(s.staff || []).map((x) => ({ name: x.name, role: x.role, owner: !!x.owner, bot: !!x.bot })),
      ...s.people.map((name) => ({ name, role: 'Online', owner: false, bot: false }))];
  }

  /** Open (or reuse) the DM with one member of the open server. Scheduler only, never the model. */
  openDm(name) {
    const s = this.server;
    if (this.screen !== 'server' || !s) return { ok: false, error: 'No server open' };
    const who = (s.staff || []).find((x) => x.name === name) || (s.people.includes(name) ? { name } : null);
    if (!who) return { ok: false, error: `${name} is not in the member list` };
    if (who.bot) return { ok: false, error: 'That member is a bot' };
    if (s.dmsClosed) return { ok: false, error: `${name} does not accept direct messages from server members` };
    let dm = this.dms.get(name);
    if (!dm) { dm = { id: String(800000000 + (hash(name + s.name) % 99999999)), name, topic: `Direct message with ${name}`, writable: true, messages: [], dm: true, home: s }; this.dms.set(name, dm); }
    this.openDmChannel(dm);
    return { ok: true, dmChannelId: dm.id, name };
  }

  openDmChannel(dm) {
    this.screen = 'dm'; this.server = null; this.invite = null; this.dm = dm;
    this.channel = dm; this.msgScroll = 0; this.focused = false; this.draft = '';
  }

  inviteInfo(code) {
    const sc = this.scenario(code);
    if (sc.kind === 'invalid') return { ok: false, expired: true, error: 'Unknown invite (expired or invalid)' };
    return { ok: true, name: sc.name, members: sc.members, online: sc.online, description: `A ${sc.theme}.`, nsfw: false, guildId: sc.guildId };
  }

  type(text) {
    if (!this.focused) return 'No text field is focused';
    if (!this.channel?.writable) return 'Message box is read-only';
    this.draft = String(text);
    return `Typed ${this.draft.length} characters (not sent)`;
  }

  scroll(direction, amount, area = 'channels') {
    const d = (direction === 'up' ? -1 : 1) * amount;
    if (area === 'messages') {
      const before = this.msgScroll;
      this.msgScroll = clamp(this.msgScroll + d, 0, this.maxMsgScroll || 0);
      return before === this.msgScroll ? 'Message pane did not move' : `Scrolled messages ${direction}`;
    }
    const before = this.sideScroll;
    this.sideScroll = clamp(this.sideScroll + d, 0, this.maxSideScroll || 0);
    return before === this.sideScroll ? `Channel list is already at the ${direction === 'up' ? 'top' : 'bottom'}` : `Scrolled channel list ${direction}`;
  }

  send(text) {
    if (!this.channel?.writable) return { ok: false, error: 'Channel is read-only' };
    this.channel.messages.push({ author: this.operatorName, text: String(text), you: true });
    this.draft = ''; this.focused = false;
    // Some simulated servers answer a while later, so reply tracking can be tried out.
    const at = Date.now() + (this.replyDelayMs || 20 * 60e3);
    const c = this.channel;
    const mine = c.messages.filter((x) => x.you).length;
    if (c.dm) {
      const home = c.home;
      if (mine === 1 && hash(c.name + 'dm') % 4 !== 0) (this.pendingReplies ||= []).push({ channel: c, at, author: c.name, server: home, positive: true,
        text: `Hey ${this.operatorName}! Thanks for the message. A cross-promo sounds good, what do you need from us?` });
      else if (mine > 1) (this.pendingReplies ||= []).push({ channel: c, at, author: c.name, server: home, positive: true, adAfter: true, text: 'Perfect, posting yours in our partners channel now. Send ours whenever you are ready!' });
      return { ok: true };
    }
    const s = this.server;
    if (s && mine === 1 && hash(s.name + 'reply') % 3 !== 0) {
      const staff = s.people[0] || 'Admin';
      const positive = hash(s.name) % 2 === 1;
      (this.pendingReplies ||= []).push({ channel: c, at, author: staff, server: s, positive,
        text: positive ? `Hey ${this.operatorName}, thanks for reaching out! Happy to talk partnership. What would you post for us?` : 'Thanks, we will look at it with the team and get back to you.' });
    } else if (s && mine > 1) {
      (this.pendingReplies ||= []).push({ channel: c, at, author: s.people[0] || 'Admin', server: s, positive: true, adAfter: true, text: 'Sounds good! Added you to our partners channel. Thanks!' });
    }
    return { ok: true };
  }

  deliverReplies(now = Date.now()) {
    if (!this.pendingReplies) return;
    this.pendingReplies = this.pendingReplies.filter((r) => {
      if (r.at > now) return true;
      r.channel.messages.push({ author: r.author, text: r.text });
      if (r.adAfter && r.server) {
        // The partner posts our ad in their partners list, so ad checks can be tried out.
        const list = this.channels(r.server).find((x) => /partner-list|^partners$|our-partners|alianzas$/.test(x.ch.name));
        const target = list?.ch || this.channels(r.server).find((x) => /announcements|general/.test(x.ch.name))?.ch;
        if (target) target.messages.push({ author: r.author, text: `New partner: ${this.operatorProject}! ${this.operatorProject} is a friendly server. Come say hi.` });
      }
      return false;
    });
  }

  // ---------- observation (what a DOM reader would see; used by the scripted brain) ----------
  observe() {
    const box = (kind, pred = () => true) => this.hitboxes.find((b) => b.kind === kind && pred(b));
    const center = (b) => (b ? { x: Math.round(b.x + b.w / 2), y: Math.round(b.y + b.h / 2), label: b.label } : null);
    const obs = {
      screen: this.screen,
      rail: this.hitboxes.filter((b) => b.kind === 'server').map(center),
    };
    if (this.screen === 'invite') obs.invite = { name: this.invite.name, button: center(box('button')) };
    if (this.screen === 'server') {
      const rows = this.rowLayout();
      obs.serverName = this.server.name;
      obs.guildId = this.server.guildId;
      obs.theme = this.server.theme;
      obs.language = this.server.language || 'en';
      obs.channels = rows.filter((r) => r.type === 'channel').map((r) => {
        const b = this.hitboxes.find((h) => h.kind === 'channel' && h.ref === r.ch);
        return { id: r.ch.id, name: r.ch.name, category: r.cat, writable: r.ch.writable,
          visible: !!b, x: b ? center(b).x : null, y: b ? center(b).y : null,
          above: r.y - this.sideScroll < LIST_TOP, below: r.y - this.sideScroll + CH_H > LIST_BOTTOM };
      });
      obs.listAtTop = this.sideScroll <= 0;
      obs.listAtBottom = this.sideScroll >= (this.maxSideScroll || 0);
      const c = this.channel;
      obs.current = { id: c.id, name: c.name, topic: c.topic, writable: c.writable,
        messages: c.messages.map((mm) => ({ author: mm.author, text: mm.text, pinned: !!mm.pinned })),
        buttons: this.hitboxes.filter((b) => b.kind === 'button').map(center) };
      obs.composer = { ...center(box('composer')), focused: this.focused, text: this.draft };
    }
    return obs;
  }

  screenshot() {
    this.render(this.shotCanvas.getContext('2d'));
    const dataUrl = this.shotCanvas.toDataURL('image/jpeg', 0.82);
    return { dataUrl, base64: dataUrl.split(',')[1], width: W, height: H, mime: 'image/jpeg' };
  }

  // ---------- rendering ----------
  rowLayout() {
    const rows = []; let y = LIST_TOP + 8;
    for (const cat of this.server.categories) {
      rows.push({ type: 'cat', name: cat.name, y }); y += CAT_H;
      for (const c of cat.channels) { rows.push({ type: 'channel', ch: c, cat: cat.name, y }); y += CH_H; }
    }
    return Object.assign(rows, { height: y - LIST_TOP + 8 });
  }

  render(ctx) {
    this.hitboxes = [];
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.fillStyle = C.main; ctx.fillRect(0, 0, W, H);
    if (this.screen === 'invite' || this.screen === 'invalid' || this.screen === 'captcha') this.drawGate(ctx);
    else {
      this.drawRail(ctx);
      if (this.screen === 'server') this.drawServer(ctx);
      else if (this.screen === 'dm') this.drawDm(ctx);
      else this.drawHome(ctx);
    }
    ctx.restore();
  }

  drawRail(ctx) {
    ctx.fillStyle = C.rail; ctx.fillRect(0, 0, RAIL, H);
    const home = { kind: 'home', label: 'Home', x: 14, y: 12, w: 44, h: 44 };
    roundRect(ctx, home.x, home.y, 44, 44, this.screen === 'home' ? 14 : 22, this.screen === 'home' ? C.accent : '#313338');
    text(ctx, 'DM', home.x + 22, home.y + 22, C.strong, 'bold 13px', 'center');
    this.hitboxes.push(home);
    ctx.fillStyle = C.line; ctx.fillRect(24, 66, 24, 2);
    this.joined.forEach((s, i) => {
      const b = { kind: 'server', label: s.name, ref: s, x: 14, y: 78 + i * 54, w: 44, h: 44 };
      const active = this.server === s;
      const hue = hash(s.name) % 360;
      roundRect(ctx, b.x, b.y, 44, 44, active ? 14 : 22, `hsl(${hue} 45% 42%)`);
      text(ctx, initials(s.name), b.x + 22, b.y + 22, '#fff', 'bold 14px', 'center');
      if (active) { ctx.fillStyle = '#fff'; ctx.fillRect(0, b.y + 6, 4, 32); }
      this.hitboxes.push(b);
    });
  }

  drawDmList(ctx) {
    ctx.fillStyle = C.side; ctx.fillRect(RAIL, 0, SIDE, H);
    text(ctx, 'Direct Messages', RAIL + 16, 24, C.strong, 'bold 15px');
    ctx.fillStyle = C.line; ctx.fillRect(RAIL, HEAD - 1, SIDE, 1);
    if (!this.dms.size) { text(ctx, 'No conversations yet', RAIL + 16, 72, C.muted, '13px'); return; }
    [...this.dms.values()].forEach((d, i) => {
      const y = HEAD + 10 + i * 44;
      const active = this.channel === d;
      if (active) roundRect(ctx, RAIL + 8, y, SIDE - 16, 40, 4, C.hover);
      roundRect(ctx, RAIL + 16, y + 6, 28, 28, 14, `hsl(${hash(d.name) % 360} 40% 45%)`);
      text(ctx, initials(d.name), RAIL + 30, y + 20, '#fff', 'bold 11px', 'center');
      text(ctx, d.name, RAIL + 54, y + 20, active ? C.strong : C.muted, '14px');
      this.hitboxes.push({ kind: 'dm', label: d.name, x: RAIL + 8, y, w: SIDE - 16, h: 40 });
    });
  }

  drawDm(ctx) {
    this.drawDmList(ctx);
    this.drawChat(ctx, this.channel, '@');
    const mx = W - MEM;
    ctx.fillStyle = C.side; ctx.fillRect(mx, HEAD, MEM, H - HEAD);
    roundRect(ctx, mx + MEM / 2 - 32, HEAD + 30, 64, 64, 32, `hsl(${hash(this.channel.name) % 360} 40% 45%)`);
    text(ctx, initials(this.channel.name), mx + MEM / 2, HEAD + 62, '#fff', 'bold 20px', 'center');
    text(ctx, this.channel.name, mx + MEM / 2, HEAD + 120, C.strong, 'bold 15px', 'center');
    if (this.channel.home) text(ctx, ellipsize(ctx, `Mutual server: ${this.channel.home.name}`, MEM - 20, '11px'), mx + MEM / 2, HEAD + 144, C.muted, '11px', 'center');
  }

  drawHome(ctx) {
    this.drawDmList(ctx);
    if (this.dms.size) return;
    text(ctx, 'No server open', MX + (W - MX) / 2, H / 2 - 14, C.strong, 'bold 20px', 'center');
    text(ctx, 'Open an invite link or pick a server in the left rail.', MX + (W - MX) / 2, H / 2 + 16, C.muted, '14px', 'center');
  }

  drawGate(ctx) {
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#2b2d6e'); g.addColorStop(1, '#14152e');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const cw = 460, chh = 320, cx = (W - cw) / 2, cy = (H - chh) / 2;
    roundRect(ctx, cx, cy, cw, chh, 10, C.main);
    const sc = this.invite;
    if (this.screen === 'invalid') {
      text(ctx, 'Invite Invalid', W / 2, cy + 90, C.strong, 'bold 24px', 'center');
      text(ctx, 'This invite may be expired, or you might not', W / 2, cy + 130, C.muted, '14px', 'center');
      text(ctx, 'have permission to join.', W / 2, cy + 152, C.muted, '14px', 'center');
      this.button(ctx, { label: 'Continue to Discord', action: 'leave_invalid' }, cx + 40, cy + 220, cw - 80, 44);
      return;
    }
    if (this.screen === 'captcha') {
      text(ctx, 'Wait! Are you human?', W / 2, cy + 70, C.strong, 'bold 22px', 'center');
      text(ctx, `Complete the check to join ${sc.name}.`, W / 2, cy + 104, C.muted, '14px', 'center');
      roundRect(ctx, cx + 80, cy + 150, cw - 160, 70, 6, '#f9f9f9');
      ctx.strokeStyle = '#888'; ctx.lineWidth = 2; ctx.strokeRect(cx + 100, cy + 172, 26, 26);
      text(ctx, "I am human", cx + 140, cy + 185, '#222', '15px');
      this.hitboxes.push({ kind: 'captcha', label: 'I am human', x: cx + 80, y: cy + 150, w: cw - 160, h: 70 });
      text(ctx, 'hCaptcha-style check (simulated)', W / 2, cy + 250, C.muted, '12px', 'center');
      return;
    }
    text(ctx, "YOU'VE BEEN INVITED TO JOIN", W / 2, cy + 44, C.muted, 'bold 12px', 'center');
    const hue = hash(sc.name) % 360;
    roundRect(ctx, W / 2 - 32, cy + 64, 64, 64, 20, `hsl(${hue} 45% 42%)`);
    text(ctx, initials(sc.name), W / 2, cy + 96, '#fff', 'bold 22px', 'center');
    text(ctx, sc.name, W / 2, cy + 158, C.strong, 'bold 22px', 'center');
    dot(ctx, W / 2 - 120, cy + 192, C.green); text(ctx, `${sc.online.toLocaleString('en-US')} Online`, W / 2 - 110, cy + 192, C.muted, '13px');
    dot(ctx, W / 2 + 10, cy + 192, C.muted); text(ctx, `${sc.members.toLocaleString('en-US')} Members`, W / 2 + 20, cy + 192, C.muted, '13px');
    this.button(ctx, { label: sc.joined ? 'Go to Server' : 'Accept Invite', action: 'accept' }, cx + 40, cy + 240, cw - 80, 44);
  }

  button(ctx, btn, x, y, w, h) {
    roundRect(ctx, x, y, w, h, 4, C.accent);
    text(ctx, btn.label, x + w / 2, y + h / 2, '#fff', 'bold 14px', 'center');
    this.hitboxes.push({ kind: 'button', label: btn.label, action: btn.action, x, y, w, h });
  }

  drawServer(ctx) {
    const s = this.server;
    // channel sidebar
    ctx.fillStyle = C.side; ctx.fillRect(RAIL, 0, SIDE, H);
    text(ctx, ellipsize(ctx, s.name, SIDE - 32, 'bold 15px'), RAIL + 16, 24, C.strong, 'bold 15px');
    ctx.fillStyle = '#1f2023'; ctx.fillRect(RAIL, HEAD - 1, SIDE, 1);
    const rows = this.rowLayout();
    this.maxSideScroll = Math.max(0, rows.height - (LIST_BOTTOM - LIST_TOP));
    this.sideScroll = clamp(this.sideScroll, 0, this.maxSideScroll);
    ctx.save(); ctx.beginPath(); ctx.rect(RAIL, LIST_TOP, SIDE, LIST_BOTTOM - LIST_TOP); ctx.clip();
    for (const r of rows) {
      const y = r.y - this.sideScroll;
      if (y + CH_H < LIST_TOP || y > LIST_BOTTOM) continue;
      if (r.type === 'cat') { text(ctx, '⌄ ' + r.name, RAIL + 10, y + 18, C.muted, 'bold 11px'); continue; }
      const active = r.ch === this.channel;
      if (active) roundRect(ctx, RAIL + 8, y + 2, SIDE - 16, CH_H - 4, 4, C.hover);
      text(ctx, '#', RAIL + 18, y + CH_H / 2, C.muted, '18px');
      text(ctx, ellipsize(ctx, r.ch.name, SIDE - 70, '14px'), RAIL + 36, y + CH_H / 2, active ? C.strong : (r.ch.visited ? C.text : C.muted), (active ? 'bold ' : '') + '14px');
      if (!r.ch.writable) text(ctx, '🔒', RAIL + SIDE - 26, y + CH_H / 2, C.muted, '10px');
      if (y >= LIST_TOP && y + CH_H <= LIST_BOTTOM) {
        this.hitboxes.push({ kind: 'channel', label: '#' + r.ch.name, ref: r.ch, x: RAIL + 8, y: y + 2, w: SIDE - 16, h: CH_H - 4 });
      }
    }
    ctx.restore();
    if (this.maxSideScroll > 0) { // scrollbar
      const track = LIST_BOTTOM - LIST_TOP, th = Math.max(30, track * track / rows.height);
      const ty = LIST_TOP + (track - th) * (this.sideScroll / this.maxSideScroll);
      roundRect(ctx, RAIL + SIDE - 6, ty, 4, th, 2, '#1a1b1e');
    }
    ctx.fillStyle = '#232428'; ctx.fillRect(RAIL, LIST_BOTTOM, SIDE, UPANEL);
    roundRect(ctx, RAIL + 10, LIST_BOTTOM + 10, 32, 32, 16, '#5c6b4f');
    text(ctx, initials(this.operatorName), RAIL + 26, LIST_BOTTOM + 26, '#fff', 'bold 12px', 'center');
    text(ctx, this.operatorName, RAIL + 52, LIST_BOTTOM + 20, C.strong, 'bold 13px');
    text(ctx, 'Online', RAIL + 52, LIST_BOTTOM + 36, C.muted, '11px');

    this.drawChat(ctx, this.channel, '#');
    this.drawMembers(ctx, s);
  }

  drawChat(ctx, c, prefix) {
    // header
    ctx.fillStyle = '#26272b'; ctx.fillRect(MX, HEAD - 1, MW + MEM, 1);
    text(ctx, prefix, MX + 16, 24, C.muted, '22px');
    text(ctx, c.name, MX + 36, 24, C.strong, 'bold 15px');
    const nameW = measure(ctx, c.name, 'bold 15px');
    ctx.fillStyle = C.line; ctx.fillRect(MX + 48 + nameW, 14, 1, 20);
    text(ctx, ellipsize(ctx, c.topic || '', MW - nameW - 80, '13px'), MX + 58 + nameW, 24, C.muted, '13px');

    // messages
    ctx.save(); ctx.beginPath(); ctx.rect(MX, MSG_TOP, MW, MSG_BOTTOM - MSG_TOP); ctx.clip();
    let y = MSG_TOP + 18 - this.msgScroll;
    if (!c.messages.length) {
      text(ctx, `Welcome to #${c.name}!`, MX + 20, y + 10, C.strong, 'bold 20px');
      text(ctx, 'This is the start of the channel.', MX + 20, y + 38, C.muted, '13px');
      y += 60;
    }
    for (const msg of c.messages) {
      const hue = hash(msg.author) % 360;
      roundRect(ctx, MX + 16, y, 36, 36, 18, msg.you ? '#5c6b4f' : `hsl(${hue} 40% 45%)`);
      text(ctx, initials(msg.author), MX + 34, y + 18, '#fff', 'bold 12px', 'center');
      text(ctx, msg.author, MX + 64, y + 8, msg.you ? '#a3d977' : C.strong, 'bold 14px');
      let tagX = MX + 72 + measure(ctx, msg.author, 'bold 14px');
      if (msg.bot) { roundRect(ctx, tagX - 2, y + 1, 30, 15, 3, C.bot); text(ctx, 'BOT', tagX + 13, y + 9, '#fff', 'bold 9px', 'center'); tagX += 36; }
      if (msg.pinned) text(ctx, '📌 Pinned', tagX, y + 8, C.pin, 'bold 11px');
      const lines = wrap(ctx, msg.text, MW - 100, '14px');
      lines.forEach((ln, i) => text(ctx, ln, MX + 64, y + 30 + i * 20, C.text, '14px'));
      y += 26 + lines.length * 20;
      if (msg.button) {
        const bw = Math.max(170, measure(ctx, msg.button.label, 'bold 13px') + 40);
        if (y + 34 > MSG_TOP && y < MSG_BOTTOM) this.button(ctx, msg.button, MX + 64, y + 4, bw, 34);
        else roundRect(ctx, MX + 64, y + 4, bw, 34, 4, C.accent);
        y += 42;
      }
      y += 16;
    }
    ctx.restore();
    this.maxMsgScroll = Math.max(0, y + this.msgScroll - MSG_BOTTOM);

    // composer
    const cp = COMPOSER;
    roundRect(ctx, cp.x, cp.y, cp.w, cp.h, 8, C.composer);
    if (this.focused) { ctx.strokeStyle = C.accent; ctx.lineWidth = 2; strokeRound(ctx, cp.x, cp.y, cp.w, cp.h, 8); }
    if (!c.writable) text(ctx, 'You do not have permission to send messages in this channel.', cp.x + 16, cp.y + cp.h / 2, C.muted, '14px');
    else if (this.draft) text(ctx, ellipsize(ctx, this.draft, cp.w - 32, '14px') + (this.focused ? '|' : ''), cp.x + 16, cp.y + cp.h / 2, C.text, '14px');
    else text(ctx, `Message ${prefix}${c.name}`, cp.x + 16, cp.y + cp.h / 2, C.muted, '14px');
    this.hitboxes.push({ kind: 'composer', label: `Message ${prefix}${c.name}`, x: cp.x, y: cp.y, w: cp.w, h: cp.h });
  }

  // member list, grouped by role like Discord (off limits to the model; policy blocks clicks here)
  drawMembers(ctx, s) {
    const mx = W - MEM;
    ctx.fillStyle = C.side; ctx.fillRect(mx, HEAD, MEM, H - HEAD);
    const groups = [];
    for (const st of s.staff || []) {
      let g = groups.find((x) => x.role === st.role);
      if (!g) groups.push(g = { role: st.role, list: [] });
      g.list.push(st);
    }
    groups.push({ role: 'Online', list: s.people.map((name) => ({ name })), count: s.online });
    let yy = HEAD + 12;
    for (const g of groups) {
      if (yy + 30 > H) break;
      text(ctx, `${g.role.toUpperCase()} — ${g.count ?? g.list.length}`, mx + 16, yy + 12, C.muted, 'bold 11px');
      yy += 26;
      for (const p of g.list) {
        if (yy + 40 > H) break;
        roundRect(ctx, mx + 14, yy + 4, 32, 32, 16, `hsl(${hash(p.name) % 360} 40% 45%)`);
        text(ctx, initials(p.name), mx + 30, yy + 20, '#fff', 'bold 11px', 'center');
        text(ctx, ellipsize(ctx, p.name, MEM - 90, '14px'), mx + 56, yy + 20, p.owner || g.role !== 'Online' ? C.strong : C.muted, '14px');
        if (p.owner) text(ctx, '👑', mx + 60 + measure(ctx, ellipsize(ctx, p.name, MEM - 90, '14px'), '14px'), yy + 20, C.pin, '12px');
        if (p.bot) { const bx = mx + 60 + measure(ctx, p.name, '14px'); roundRect(ctx, bx, yy + 13, 28, 14, 3, C.bot); text(ctx, 'BOT', bx + 14, yy + 20, '#fff', 'bold 9px', 'center'); }
        this.hitboxes.push({ kind: 'member', label: p.name, x: mx + 8, y: yy, w: MEM - 16, h: 40 });
        yy += 42;
      }
      yy += 6;
    }
  }
}

// ---------- canvas helpers ----------
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function initials(name) { return name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?'; }
function text(ctx, str, x, y, color, font, align = 'left') {
  ctx.font = `${font} ${FONT}`; ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(str, x, y);
}
function measure(ctx, str, font) { ctx.font = `${font} ${FONT}`; return ctx.measureText(str).width; }
function ellipsize(ctx, str, max, font) {
  if (measure(ctx, str, font) <= max) return str;
  let s = str; while (s.length > 1 && measure(ctx, s + '…', font) > max) s = s.slice(0, -1);
  return s + '…';
}
function wrap(ctx, str, max, font) {
  const out = [];
  for (const para of String(str).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const t = line ? line + ' ' + word : word;
      if (measure(ctx, t, font) > max && line) { out.push(line); line = word; } else line = t;
    }
    out.push(line);
  }
  return out;
}
function roundRect(ctx, x, y, w, h, r, fill) {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fillStyle = fill; ctx.fill();
}
function strokeRound(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.stroke(); }
function dot(ctx, x, y, color) { ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill(); }
