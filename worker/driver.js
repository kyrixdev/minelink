// Playwright driver for Discord web. It is the agent's hands and eyes on the operator's PC.
// It answers the same calls as the console's simulator (screenshot / view / resolve / click /
// type / scroll / goto / send) and repeats the hard rules itself, so a buggy or hostile
// caller still cannot open other sites, touch the member list, solve captchas or send
// faster than the cap.
//
// Discord's DOM changes often. Every selector below has a fallback, and anything the
// worker cannot classify is reported as "other" so the vision model decides.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

export const VIEWPORT = { width: 1280, height: 800 };
const HOME = 'https://discord.com/channels/@me';
const ALLOWED_GOTO = /^https:\/\/(?:discord\.gg\/[A-Za-z0-9-]{2,32}|(?:www\.)?discord(?:app)?\.com\/invite\/[A-Za-z0-9-]{2,32}|discord\.com\/channels\/@me|discord\.com\/app|discord\.com\/login)\/?$/;
const DISCORD_PAGE = /^https:\/\/(?:[a-z]+\.)?discord\.com\//;
const OFF_LIMITS = new Set(['member', 'dm', 'captcha']);

const norm = (s) => String(s || '').normalize('NFC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();

/** Where two texts first differ, for a readable error. */
function firstDiff(want, got) {
  const a = norm(want), b = norm(got);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const cut = (x) => JSON.stringify(x.slice(Math.max(0, i - 15), i + 25));
  return `at character ${i + 1}: approved ${cut(a)} but the box has ${cut(b)} (approved ${a.length} chars, box ${b.length})`;
}

// ---------- functions that run inside the page (must be self-contained) ----------

function pageView() {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const bodyText = document.body ? document.body.innerText : '';
  const p = location.pathname;
  const out = { url: location.href, screen: 'other', gate: null, serverName: null, guildId: null, channel: null, composerFocused: false };

  const captcha = [...document.querySelectorAll('iframe')].some((f) => /captcha/i.test(f.src || f.title || '') && vis(f));
  if (captcha) out.gate = 'captcha';
  else if (/^\/(login|register)\b/.test(p)) out.gate = 'login';
  else if (/verify (?:your|by) phone|phone verification|are you human|confirm you'?re human/i.test(bodyText)) out.gate = 'verification';
  if (out.gate) { out.screen = out.gate === 'login' ? 'login' : 'captcha'; return out; }

  if (/^\/invite\//.test(p)) {
    out.screen = /invite invalid|invite may be expired|invalid invite/i.test(bodyText) ? 'invalid' : 'invite';
    return out;
  }
  const m = p.match(/^\/channels\/(@me|\d+)(?:\/(\d+))?/);
  if (m && m[1] === '@me' && m[2]) {
    // A direct message. Only the scheduler opens these (openDm); the model never does.
    out.screen = 'dm';
    const header = document.querySelector('section[aria-label="Channel header"]') || document.querySelector('[class*="chatHeader"], [class*="title_"]');
    const h = header && header.querySelector('h1,h2,h3');
    const box = document.querySelector('main [role="textbox"][data-slate-editor="true"]') || document.querySelector('[role="textbox"][data-slate-editor="true"]');
    const main = document.querySelector('main');
    const blocked = /(?:can'?t|cannot|unable to) send messages to this user|only accepts? direct messages from friends|you do not have permission/i.test(main ? main.innerText : bodyText);
    const name = (h ? h.innerText : document.title.split('|')[0]).replace(/^@/, '').replace(/\s+/g, ' ').trim();
    out.channel = { id: m[2], name, topic: 'Direct message', writable: !!box && box.getAttribute('contenteditable') !== 'false' && !blocked };
    out.dmWith = name;
    const a = document.activeElement;
    out.composerFocused = !!(a && a.closest && a.closest('[role="textbox"][data-slate-editor="true"]'));
    return out;
  }
  if (!m || m[1] === '@me') { out.screen = m || /^\/app\/?$/.test(p) ? 'home' : 'other'; return out; }

  out.screen = 'server';
  out.guildId = m[1];
  const nav = document.querySelector('nav[aria-label$="(server)"]');
  out.serverName = nav ? nav.getAttribute('aria-label').replace(/\s*\(server\)\s*$/, '') : null;
  if (!out.serverName) {
    const parts = document.title.split('|').map((x) => x.trim()).filter(Boolean);
    out.serverName = parts.length ? parts[parts.length - 1] : null;
  }
  if (m[2]) {
    const link = document.querySelector(`a[href$="/channels/${m[1]}/${m[2]}"]`);
    let name = link ? (link.getAttribute('aria-label') || link.innerText || '') : '';
    name = name.replace(/^(?:unread|mentions?)[^,]*,\s*/i, '').replace(/\s*\((?:text|announcement|forum|thread)?\s*channel\)\s*$/i, '').replace(/\s*\(.*$/, '');
    const header = document.querySelector('section[aria-label="Channel header"]') || document.querySelector('[class*="chatHeader"], [class*="title_"]');
    if (!name.trim() && header) { const h = header.querySelector('h1,h2,h3'); name = h ? h.innerText : ''; }
    if (!name.trim()) { const t = document.title.match(/#([^\s|]+)/); name = t ? t[1] : ''; }
    const topicEl = header && header.querySelector('[class*="topic"]');
    const box = document.querySelector('main [role="textbox"][data-slate-editor="true"]') || document.querySelector('[role="textbox"][data-slate-editor="true"]');
    const main = document.querySelector('main');
    const noPerm = /do not have permission to send messages/i.test(main ? main.innerText : bodyText);
    out.channel = {
      id: m[2],
      name: name.replace(/^#/, '').replace(/\s+/g, ' ').trim(),
      topic: topicEl ? topicEl.innerText.trim().slice(0, 300) : '',
      writable: !!box && box.getAttribute('contenteditable') !== 'false' && !noPerm,
    };
  }
  const a = document.activeElement;
  out.composerFocused = !!(a && a.closest && a.closest('[role="textbox"][data-slate-editor="true"]'));
  return out;
}

function pageResolve({ x, y, target }) {
  const lbl = (el) => ((el.getAttribute && el.getAttribute('aria-label')) || el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const classify = (el) => {
    if (!el) return { kind: 'empty', label: '' };
    if (el.tagName === 'IFRAME' && /captcha/i.test(el.src || el.title || '')) return { kind: 'captcha', label: 'captcha' };
    if (el.closest('[aria-label="Members"], [class*="membersWrap"], [class*="members_"], [data-list-id^="members"]')) return { kind: 'member', label: lbl(el) };
    if (el.closest('[class*="userPopout"], [class*="userProfile"], [class*="biteSize"], [role="dialog"][aria-label*="profile" i]')) return { kind: 'member', label: lbl(el) };
    if (el.closest('[data-list-id="chat-messages"], [class*="messageListItem"]') && el.closest('[class*="avatar"], [class*="username"], [class*="mention"]')) return { kind: 'member', label: lbl(el) };
    const dm = el.closest('a[href^="/channels/@me/"]');
    if (dm) return { kind: 'dm', label: lbl(dm) };
    if (el.closest('[role="textbox"][data-slate-editor="true"]') || el.closest('[class*="channelTextArea"]')) return { kind: 'composer', label: 'Message box' };
    const ch = el.closest('a[href^="/channels/"]');
    if (ch) return { kind: 'channel', label: lbl(ch) };
    const g = el.closest('[data-list-item-id^="guildsnav___"]');
    if (g) return { kind: 'server', label: lbl(g) };
    const b = el.closest('button, [role="button"], a');
    if (b) return { kind: 'button', label: lbl(b) };
    return { kind: 'other', label: lbl(el) };
  };
  if (target) {
    const q = String(target).toLowerCase().replace(/^#/, '').trim();
    if (q.length < 2) return null;
    const clean = (s) => s.toLowerCase().replace(/^(?:unread|mentions?)[^,]*,\s*/, '').replace(/\s*\(.*?\)\s*$/, '').replace(/^#/, '').trim();
    const cands = [...document.querySelectorAll('a, button, [role="button"], [role="link"], [role="treeitem"], [role="textbox"], [role="tab"], [role="menuitem"], [role="listitem"]')]
      .map((el) => ({ el, r: el.getBoundingClientRect(), l: clean(lbl(el)) }))
      .filter((c) => c.l && c.r.width > 0 && c.r.height > 0 && c.r.top >= 0 && c.r.left >= 0 && c.r.bottom <= innerHeight && c.r.right <= innerWidth);
    let hit = cands.find((c) => c.l === q) || cands.find((c) => c.l.startsWith(q)) || cands.find((c) => c.l.includes(q));
    if (!hit && /message|composer|text box|textbox|input/.test(q)) {
      const e = document.querySelector('main [role="textbox"][data-slate-editor="true"]');
      if (e) hit = { el: e, r: e.getBoundingClientRect() };
    }
    if (!hit) return null;
    const cx = Math.round(hit.r.left + hit.r.width / 2), cy = Math.round(hit.r.top + hit.r.height / 2);
    return { ...classify(document.elementFromPoint(cx, cy) || hit.el), x: cx, y: cy };
  }
  return { ...classify(document.elementFromPoint(x, y)), x, y };
}

function pageRegion(area) {
  const sel = area === 'messages'
    ? ['[data-list-id="chat-messages"]', 'main [class*="scroller"]', 'main']
    : ['nav[aria-label$="(server)"] [aria-label="Channels"]', 'nav[aria-label$="(server)"]', '#channels', '[aria-label="Channels"]'];
  for (const s of sel) {
    const el = document.querySelector(s);
    if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
  }
  return null;
}

function pageComposer() {
  const e = document.querySelector('main [role="textbox"][data-slate-editor="true"]') || document.querySelector('[role="textbox"][data-slate-editor="true"]');
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: r.left + Math.min(r.width / 2, 200), y: r.top + r.height / 2, text: e.innerText };
}

// Discord's suggestion popups (channels, emoji, mentions, commands) take over Enter while open.
function pagePopupOpen() {
  const sel = '[class*="autocomplete"], [role="listbox"], [id*="autocomplete"]';
  return [...document.querySelectorAll(sel)].some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
}

function pageFocusedText() {
  const a = document.activeElement;
  const box = a && a.closest && a.closest('[role="textbox"][data-slate-editor="true"]');
  return box ? box.innerText : null;
}

// Visible things the model can click, by label: channels, server icons, buttons, the message
// box. The member list, user profiles and DMs are left out on purpose.
function pageElements() {
  const vis = (r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const lbl = (el) => ((el.getAttribute && el.getAttribute('aria-label')) || el.innerText || '').replace(/\s+/g, ' ').trim();
  const banned = '[aria-label="Members"], [class*="membersWrap"], [class*="userPopout"], [class*="userProfile"], a[href^="/channels/@me/"]';
  const out = []; const seen = new Set();
  const push = (kind, label, el) => {
    if (!label || el.closest(banned)) return;
    const r = el.getBoundingClientRect();
    if (!vis(r)) return;
    const key = kind + '|' + label;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, label: label.slice(0, 60), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  };
  document.querySelectorAll('nav[aria-label$="(server)"] a[href^="/channels/"], [aria-label="Channels"] a[href^="/channels/"]').forEach((a) => {
    const l = lbl(a).replace(/^(?:unread|mentions?)[^,]*,\s*/i, '').replace(/\s*\(.*$/, '').replace(/^#/, '');
    push('channel', '#' + l, a);
  });
  document.querySelectorAll('[data-list-item-id^="guildsnav___"]').forEach((g) => push('server', lbl(g), g));
  document.querySelectorAll('[role="dialog"] button, main button, main [role="button"], button').forEach((b) => {
    if (b.closest('nav[aria-label$="(server)"], [data-list-item-id^="guildsnav___"]')) return;
    const l = lbl(b);
    if (l.length > 1 && l.length < 50) push('button', l, b);
  });
  const box = document.querySelector('main [role="textbox"][data-slate-editor="true"]') || document.querySelector('[role="textbox"][data-slate-editor="true"]');
  if (box) push('composer', 'Message box', box);
  return out.slice(0, 80);
}

// The last messages in the open channel, with authors (Discord only shows the author on the
// first message of a group, so the last seen author carries over).
function pageMessages(limit) {
  const list = document.querySelector('[data-list-id="chat-messages"]');
  if (!list) return [];
  const items = [...list.querySelectorAll('li[id^="chat-messages-"], [class*="messageListItem"]')];
  const out = []; let author = ''; let bot = false;
  for (const li of items) {
    const u = li.querySelector('[id^="message-username-"], [class*="username"]');
    if (u) { author = u.innerText.replace(/\s+/g, ' ').trim(); bot = !!li.querySelector('[class*="botTag"], [class*="bot_"]') || / BOT$|APP$/.test(author); }
    const c = li.querySelector('[id^="message-content-"]');
    let text = (c ? c.innerText : li.innerText).replace(/\s+/g, ' ').trim();
    if (!c && u && text.startsWith(u.innerText.trim())) text = text.slice(u.innerText.trim().length).trim();
    if (text) out.push({ author, bot, text: text.slice(0, 500), pinned: /pinned/i.test(li.className) || !!li.querySelector('[class*="pinned"]') });
  }
  return out.slice(-(limit || 25));
}

// The member list as role groups: [{name, role, owner, bot}] in screen order. Discord only
// renders the rows near the top (it is virtualized), which is where the owner and staff are.
function pageStaff() {
  const root = document.querySelector('[aria-label="Members"][role="list"], aside[class*="membersWrap"], [class*="members_"][role="list"], aside[aria-label="Members"]');
  if (!root) return null;
  const out = []; let role = '';
  for (const el of root.querySelectorAll('h3, [class*="membersGroup"], [role="listitem"], [class*="member_"]')) {
    if (el.matches('h3, [class*="membersGroup"]')) { role = (el.getAttribute('aria-label') || el.innerText || '').replace(/\s*[^\p{L}\p{N}\s]{1,3}\s*\d+\s*$/u, '').replace(/\s+/g, ' ').trim(); continue; }
    if (!el.matches('[role="listitem"], [class*="member_"]') || el.parentElement?.closest('[role="listitem"], [class*="member_"]')) continue;
    const u = el.querySelector('[class*="username"], [class*="name_"]');
    const name = (u ? u.innerText : el.innerText.split('\n')[0]).replace(/\s+/g, ' ').trim();
    if (!name || out.some((x) => x.name === name)) continue;
    // The crown: Discord labels it "Server Owner" (aria-label, or a tooltip title), or names its class ownerIcon.
    const owner = !!el.querySelector('[aria-label*="server owner" i], [title*="server owner" i], [class*="ownerIcon"], [class*="crown" i]')
      || [...el.querySelectorAll('svg title')].some((x) => /owner/i.test(x.textContent || ''));
    const bot = !!el.querySelector('[class*="botTag"]') || /\bBOT$|\bAPP$/.test(el.innerText.trim());
    out.push({ name: name.slice(0, 64), role: role.slice(0, 40), owner, bot });
    if (out.length >= 60) break;
  }
  return out;
}

function pageMemberBox(name) {
  const root = document.querySelector('[aria-label="Members"][role="list"], aside[class*="membersWrap"], [class*="members_"][role="list"], aside[aria-label="Members"]');
  if (!root) return null;
  for (const el of root.querySelectorAll('[role="listitem"], [class*="member_"]')) {
    const u = el.querySelector('[class*="username"], [class*="name_"]');
    const n = (u ? u.innerText : el.innerText.split('\n')[0]).replace(/\s+/g, ' ').trim();
    if (n !== name) continue;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { x: Math.round(r.left + Math.min(r.width / 2, 80)), y: Math.round(r.top + r.height / 2) };
  }
  return null;
}

function pageMessageItem() {
  const el = document.querySelector('#user-context-message-user')
    || [...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="dialog"] button, [class*="userPopout"] button, [class*="userProfile"] button')]
      .find((b) => /^(send )?message$/i.test(((b.getAttribute('aria-label') || b.innerText) || '').trim()));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
}

// ---------- driver ----------

export class PlaywrightDriver {
  constructor({ dataDir, browser = 'chromium', hourlyCap = 5, headless = false, fixture = null }) {
    this.headless = headless;
    this.fixture = fixture; // self-test only: serves fake Discord pages instead of the network
    this.dataDir = dataDir;
    this.profileDir = path.join(dataDir, 'profile');
    this.sendsFile = path.join(dataDir, 'sends.json');
    this.browser = browser;
    this.hourlyCap = hourlyCap;
    this.offsite = null;
    this.dmOpen = null; // the only DM the worker will send in: the one openDm just opened
  }

  async open() {
    fs.mkdirSync(this.profileDir, { recursive: true });
    // Playwright's Chromium first; if it is not installed, use Edge (always on Windows), then Chrome.
    const tries = this.browser === 'chromium' ? ['chromium', 'msedge', 'chrome'] : [this.browser];
    let lastErr;
    for (const b of tries) {
      try {
        this.ctx = await chromium.launchPersistentContext(this.profileDir, {
          headless: this.headless,
          channel: b === 'chromium' ? undefined : b,
          viewport: VIEWPORT,
          args: [`--window-size=${VIEWPORT.width + 20},${VIEWPORT.height + 140}`],
        });
        this.browserUsed = b;
        break;
      } catch (e) {
        lastErr = e;
        if (!/Executable doesn't exist|not found|is not installed|Chromium distribution/i.test(e.message)) throw e;
      }
    }
    if (!this.ctx) throw lastErr;
    if (this.fixture) await this.ctx.route(/^https:\/\/discord\.(com|gg)\//, this.fixture);
    this.page = this.ctx.pages()[0] || (await this.ctx.newPage());
    // One tab only. Links that open new tabs are closed straight away.
    this.ctx.on('page', (p) => { if (p !== this.page) p.close().catch(() => {}); });
    this.page.on('framenavigated', (f) => {
      if (f !== this.page.mainFrame()) return;
      const u = f.url();
      this.offsite = DISCORD_PAGE.test(u) || u === 'about:blank' ? null : u;
    });
    await this.page.goto('https://discord.com/app', { waitUntil: 'domcontentloaded' });
    return this;
  }

  onClose(fn) { this.ctx.on('close', fn); }

  get page_() {
    if (!this.page || this.page.isClosed()) throw new Error('The worker browser window was closed. Restart the worker.');
    return this.page;
  }

  async settle(ms = 700) { await this.page_.waitForTimeout(ms); }

  // ----- calls -----
  async status() {
    const url = this.page_.url();
    const v = await this.view();
    return { ready: true, size: VIEWPORT, url, loggedIn: v.gate !== 'login' && /\/channels\//.test(url), sendsThisHour: this.sendsInWindow().length, hourlyCap: this.hourlyCap };
  }

  async reset() {
    this.dmOpen = null;
    await this.page_.goto(HOME, { waitUntil: 'domcontentloaded' });
    await this.settle(1500);
    return 'Opened Discord home';
  }

  async screenshot() {
    const buf = await this.page_.screenshot({ type: 'jpeg', quality: 80 });
    return { base64: buf.toString('base64'), mime: 'image/jpeg', width: VIEWPORT.width, height: VIEWPORT.height };
  }

  async view() {
    if (this.offsite) return { url: this.offsite, screen: 'other', gate: 'offsite', serverName: null, guildId: null, channel: null };
    return this.page_.evaluate(pageView);
  }

  async elements() { if (this.offsite) return []; return this.page_.evaluate(pageElements); }
  async messages({ limit } = {}) { if (this.offsite) return []; return this.page_.evaluate(pageMessages, limit || 25); }

  async resolve({ x, y, target }) {
    return this.page_.evaluate(pageResolve, { x: x ?? null, y: y ?? null, target: target ?? null });
  }

  async click({ x, y }) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > VIEWPORT.width || y > VIEWPORT.height) return 'Refused: click is outside the Discord viewport';
    const hit = await this.resolve({ x, y });
    if (OFF_LIMITS.has(hit?.kind)) return `Refused by worker: ${hit.kind} is off limits`;
    const p = this.page_;
    await p.mouse.click(x, y);
    await this.settle(900);
    const v = await this.view();
    if (hit?.kind === 'composer') return v.composerFocused ? 'Message box focused' : 'Clicked the message box (it may be read-only)';
    return `Clicked ${hit?.kind || 'point'}${hit?.label ? ` "${hit.label}"` : ''}; now on ${v.screen}${v.channel ? ` #${v.channel.name}` : ''}`;
  }

  // Types into the focused composer WITHOUT sending. Newlines become Shift+Enter, because a
  // bare Enter would send the message in Discord.
  async typeLines(text) {
    const lines = String(text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      // insertText adds the whole line at once (no key-by-key typing), so Discord's
      // channel / emoji / mention suggestions don't fire in the middle of a word.
      if (lines[i]) await this.page_.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await this.page_.keyboard.press('Shift+Enter');
    }
    await this.closePopup();
  }

  async closePopup() {
    for (let i = 0; i < 2 && (await this.page_.evaluate(pagePopupOpen)); i++) {
      await this.page_.keyboard.press('Escape');
      await this.settle(200);
    }
  }

  async clearComposer() {
    for (let i = 0; i < 3; i++) {
      await this.page_.keyboard.press('Control+A');
      await this.page_.keyboard.press('Backspace');
      const left = await this.page_.evaluate(pageFocusedText);
      if (!norm(left)) return true;
    }
    return false;
  }

  async type({ text }) {
    const focused = await this.page_.evaluate(pageFocusedText);
    if (focused == null) return 'No message box is focused; click it first';
    const v = await this.view();
    if (!v.channel?.writable) return 'Message box is read-only here';
    await this.clearComposer();
    await this.typeLines(text);
    return `Typed ${text.length} characters (not sent)`;
  }

  async scroll({ direction, amount = 300, area = 'channels' }) {
    const p = this.page_;
    const at = (await p.evaluate(pageRegion, area)) || (area === 'messages' ? { x: 700, y: 400 } : { x: 190, y: 420 });
    await p.mouse.move(at.x, at.y);
    const dy = (direction === 'up' ? -1 : 1) * Math.max(50, Math.min(1200, amount));
    await p.mouse.wheel(0, dy);
    await this.settle(600);
    return `Scrolled ${area} ${direction}`;
  }

  async goto({ url }) {
    if (!ALLOWED_GOTO.test(String(url))) return `Refused by worker: ${url} is not a Discord invite`;
    this.dmOpen = null;
    await this.page_.goto(url, { waitUntil: 'domcontentloaded' });
    await this.settle(2500);
    const v = await this.view();
    return `Opened ${this.page_.url()} (${v.screen})`;
  }

  // Scheduler-only navigation back to a server / channel the account already joined
  // (a parked draft, or a joined_idle server). Not reachable through the model's goto.
  async openById({ guildId, channelId }) {
    this.dmOpen = null;
    if (!/^\d{1,25}$/.test(String(guildId)) || (channelId != null && !/^\d{1,25}$/.test(String(channelId)))) {
      return { ok: false, error: 'Server and channel ids must be numeric Discord ids' };
    }
    const path = `/channels/${guildId}${channelId ? `/${channelId}` : ''}`;
    if (new URL(this.page_.url()).pathname !== path) {
      await this.page_.goto(`https://discord.com${path}`, { waitUntil: 'domcontentloaded' });
      await this.settle(2500);
    }
    const v = await this.view();
    if (v.gate) return { ok: true, note: `gate: ${v.gate}` };
    if (v.guildId !== String(guildId)) return { ok: false, error: 'Discord did not open that server (not a member any more?)' };
    if (channelId && v.channel?.id !== String(channelId)) return { ok: false, error: 'Discord did not open that channel' };
    return { ok: true };
  }
  openServer({ guildId }) { return this.openById({ guildId }); }

  /** Member list of the open server (role groups, owner crown, bots). Opens the list if it is hidden. */
  async staff() {
    let list = await this.page_.evaluate(pageStaff);
    if (!list) {
      const btn = await this.page_.$('[aria-label="Show Member List"], [aria-label="Member List"]');
      if (btn) { await btn.click(); await this.settle(900); list = await this.page_.evaluate(pageStaff); }
    }
    return list || [];
  }

  // Scheduler-only: open ONE direct message with a named member of a server we are in, the way
  // a person would (right-click their name > Message). Called only for a DM the operator approved.
  async openDm({ guildId, member, dmChannelId }) {
    const p = this.page_;
    if (dmChannelId != null) {
      if (!/^\d{1,25}$/.test(String(dmChannelId))) return { ok: false, error: 'DM id must be a numeric Discord id' };
      await p.goto(`https://discord.com/channels/@me/${dmChannelId}`, { waitUntil: 'domcontentloaded' });
      await this.settle(2000);
      const v = await this.view();
      if (v.screen !== 'dm' || v.channel?.id !== String(dmChannelId)) return { ok: false, error: 'Discord did not open that DM' };
      this.dmOpen = String(dmChannelId);
      return { ok: true, dmChannelId: this.dmOpen, name: v.dmWith };
    }
    const name = String(member || '').trim();
    if (!name || name.length > 64) return { ok: false, error: 'No member name' };
    const srv = await this.openById({ guildId });
    if (!srv.ok) return srv;
    await this.staff(); // makes sure the member list is shown
    const at = await p.evaluate(pageMemberBox, name);
    if (!at) return { ok: false, error: `${name} is not visible in the member list` };
    let item = null;
    await p.mouse.click(at.x, at.y, { button: 'right' });
    await this.settle(700);
    item = await p.evaluate(pageMessageItem);
    if (!item) {
      await p.keyboard.press('Escape');
      await p.mouse.click(at.x, at.y);
      await this.settle(900);
      item = await p.evaluate(pageMessageItem);
    }
    if (!item) { await p.keyboard.press('Escape'); return { ok: false, error: `No "Message" option for ${name} (they may not accept DMs)` }; }
    await p.mouse.click(item.x, item.y);
    try { await p.waitForURL(/\/channels\/@me\/\d+/, { timeout: 8000 }); } catch { return { ok: false, error: 'The DM did not open' }; }
    await this.settle(1500);
    const v = await this.view();
    if (v.screen !== 'dm') return { ok: false, error: 'The DM did not open' };
    if (!v.channel?.writable) return { ok: false, error: `${name} does not accept direct messages from you` };
    this.dmOpen = v.channel.id;
    return { ok: true, dmChannelId: v.channel.id, name: v.dmWith };
  }

  /** Public invite preview (name, member / online counts). Read from the Discord page itself. */
  async inviteInfo({ code }) {
    if (!/^[A-Za-z0-9-]{2,32}$/.test(String(code || ''))) return { ok: false, error: 'Bad invite code' };
    if (this.offsite || !DISCORD_PAGE.test(this.page_.url())) return { ok: false, error: 'The browser is not on discord.com' };
    const r = await this.page_.evaluate(async (c) => {
      try {
        const res = await fetch(`/api/v9/invites/${c}?with_counts=true`, { credentials: 'omit' });
        const body = await res.json().catch(() => ({}));
        return { status: res.status, body };
      } catch (e) { return { status: 0, error: String(e) }; }
    }, String(code));
    if (r.status === 404 || r.body?.code === 10006) return { ok: false, expired: true, error: 'Unknown invite (expired or invalid)' };
    if (r.status === 429) return { ok: false, error: 'Discord rate-limited the invite preview; try later' };
    if (r.status !== 200 || !r.body?.guild) return { ok: false, error: `Invite preview failed (HTTP ${r.status})` };
    const g = r.body.guild;
    return { ok: true, name: String(g.name || '').slice(0, 100), guildId: g.id, description: String(g.description || '').slice(0, 300),
      members: r.body.approximate_member_count || 0, online: r.body.approximate_presence_count || 0, nsfw: g.nsfw_level === 1 || g.nsfw_level === 3 || !!g.nsfw };
  }
  openChannel({ guildId, channelId }) { return this.openById({ guildId, channelId }); }

  // ----- sending (only after the operator approved, or Auto mode's checker passed, this exact text) -----
  sendsInWindow(now = Date.now()) {
    try { return JSON.parse(fs.readFileSync(this.sendsFile, 'utf8')).filter((t) => t > now - 3600e3); } catch { return []; }
  }

  async send({ text }) {
    text = String(text || '').trim();
    if (!text) return { ok: false, error: 'Empty message' };
    if (/@(everyone|here)\b/i.test(text)) return { ok: false, error: 'Mass mentions are never sent' };
    const recent = this.sendsInWindow();
    if (recent.length >= this.hourlyCap) return { ok: false, error: `Worker hourly cap (${this.hourlyCap}) reached` };

    const v = await this.view();
    if (v.gate) return { ok: false, error: `Blocked by ${v.gate}` };
    const dmOk = v.screen === 'dm' && v.channel?.writable && this.dmOpen && v.channel.id === this.dmOpen;
    if (v.screen === 'dm' && !dmOk) return { ok: false, error: 'Refused: this DM was not opened by an approved DM step' };
    if (!dmOk && (v.screen !== 'server' || !v.channel?.writable)) return { ok: false, error: 'No writable server channel is open' };

    const p = this.page_;
    const box = await p.evaluate(pageComposer);
    if (!box) return { ok: false, error: 'Message box not found' };
    await p.mouse.click(box.x, box.y);
    await this.settle(300);
    if ((await p.evaluate(pageFocusedText)) == null) return { ok: false, error: 'Could not focus the message box' };
    if (!(await this.clearComposer())) return { ok: false, error: 'Could not empty the message box before typing. Nothing was sent.' };
    await this.typeLines(text);
    await this.settle(400);

    const typed = await p.evaluate(pageFocusedText);
    if (norm(typed) !== norm(text)) {
      const why = firstDiff(text, typed);
      await this.clearComposer();
      return { ok: false, error: `The message box did not match the approved text ${why}. Nothing was sent.` };
    }
    await this.closePopup();
    if (await p.evaluate(pagePopupOpen)) {
      await this.clearComposer();
      return { ok: false, error: 'A Discord suggestion popup would not close, so Enter was not pressed. Nothing was sent.' };
    }
    await p.keyboard.press('Enter');
    fs.writeFileSync(this.sendsFile, JSON.stringify([...recent, Date.now()]));
    await this.settle(1500);
    const left = norm(await p.evaluate(pageFocusedText));
    return left
      ? { ok: true, warning: 'Enter was pressed but the message box is not empty; check the browser (slowmode or a popup?).' }
      : { ok: true };
  }
}
