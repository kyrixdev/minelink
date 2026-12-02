import { createStore, newTarget, laneOf, DEFAULT_SETTINGS, DEFAULT_KB, ACTIVE, DONE } from './store.js';
import { DiscordSim, W, H } from './sim/discordSim.js';
import { Agent, channelKind } from './agent.js';
import { parseTarget, dedupKeys } from './targets.js';
import { lintDraft } from './policy.js';
import { describeAction } from './schema.js';
import { KINDS, KIND_LABEL, DEFAULT_PACING } from './pacing.js';
import { scriptedBrain } from './brains/scripted.js';
import { geminiBrain, listGeminiModels } from './brains/gemini.js';
import { cloudBrain, listCloudModels, CLOUD_PRESETS } from './brains/cloud.js';
import { localBrain } from './brains/local.js';
import { SimDriver } from './drivers/sim.js';
import { RemoteDriver } from './drivers/remote.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const hhmmss = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const when = (t) => (t <= Date.now() + 500 ? 'now' : (t - Date.now() < 120e3 ? `in ${Math.ceil((t - Date.now()) / 1000)}s` : hhmm(t)));
const lines = (s) => String(s || '').split(/\n|,(?=\s*\S)/).map((x) => x.trim()).filter(Boolean);

const store = createStore();
const S = store.state;
const sim = new DiscordSim();
sim.operatorName = S.settings.kb.name;
sim.operatorProject = S.settings.kb.project || 'Lanternlight SMP';

function getBrain() {
  const s = S.settings;
  if (s.provider === 'gemini' && s.geminiKey.trim()) return geminiBrain;
  if (s.provider === 'local' && s.localBaseUrl.trim() && s.localModel.trim()) return localBrain;
  if (s.provider === 'cloud' && s.cloudKey.trim() && s.cloudModel.trim()) return cloudBrain;
  return scriptedBrain;
}

const simDriver = new SimDriver(sim);
let remoteDriver = null;
function getDriver() {
  const s = S.settings;
  if (s.driver !== 'remote') return simDriver;
  if (!remoteDriver || remoteDriver.url !== s.workerUrl.replace(/\/+$/, '') || remoteDriver.token !== s.workerToken) {
    remoteDriver = new RemoteDriver({ url: s.workerUrl, token: s.workerToken });
  }
  return remoteDriver;
}

const screenCtx = $('#screen').getContext('2d');
const overlay = $('#overlay').getContext('2d');
let marker = null;

const agent = new Agent({
  store, getDriver, getBrain,
  onChange: () => scheduleRender(),
  onMarker: (m) => { marker = { ...m, at: performance.now() }; requestAnimationFrame(drawOverlay); },
});
const pacer = agent.pacer;
Object.defineProperty(sim, 'replyDelayMs', { get: () => 20 * 60e3 * pacer.scale });

// ---------- rendering ----------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function render() {
  renderScreen();
  renderTop();
  renderBoard();
  renderHistory();
  renderApproval();
  renderThought();
  renderLog();
}

let shownShot = null;
function renderScreen() {
  const remote = agent.driver.kind === 'remote';
  const size = remote ? agent.driver.size : { width: W, height: H };
  for (const c of [$('#screen'), $('#overlay')]) {
    if (c.width !== size.width || c.height !== size.height) { c.width = size.width; c.height = size.height; shownShot = null; }
  }
  $('.screen-wrap').style.aspectRatio = `${size.width} / ${size.height}`;
  $('#stageTitle').innerHTML = remote ? 'Screen <span class="tag live">live · worker</span>' : 'Screen <span class="tag">simulated</span>';
  $('#screenHint').textContent = remote ? 'Last screenshot from the Playwright browser' : 'Scripted Discord screens';
  $('#screenHint').title = remote ? 'Last screenshot from the Playwright browser on this PC. Watch the real window too.' : 'Scripted screens. Switch Hands to the Playwright worker in Settings for real Discord.';
  $('#viewerAddr').textContent = remote ? 'discord.com · Playwright worker' : 'discord (simulated)';
  $('#viewerAddr').classList.toggle('live', remote);
  $('#viewerRec').hidden = !agent.running;
  if (!remote) { shownShot = null; sim.render(screenCtx); return; }
  const shot = agent.last?.shot;
  if (!shot) {
    screenCtx.fillStyle = '#111'; screenCtx.fillRect(0, 0, size.width, size.height);
    screenCtx.fillStyle = '#8b939c'; screenCtx.font = '20px Segoe UI'; screenCtx.textAlign = 'center';
    screenCtx.fillText('No screenshot yet. Press Start.', size.width / 2, size.height / 2);
    return;
  }
  if (shot === shownShot) return;
  shownShot = shot;
  const img = new Image();
  img.onload = () => { if (shownShot === shot) screenCtx.drawImage(img, 0, 0, size.width, size.height); };
  img.src = shot;
}

const STATE_LABEL = { idle: 'Idle', running: 'Running', holding: 'Waiting for a slot', awaiting: 'Waiting for you', sending: 'Sending', paused: 'Paused' };

function renderTop() {
  const brain = getBrain();
  const fallback = brain.id === 'scripted' && S.settings.provider !== 'scripted' ? ' (no model set)' : '';
  const models = brain.models ? brain.models(S.settings) : [];
  const current = models.length ? models[(agent.modelIdx || 0) % models.length] : undefined;
  const hands = S.settings.driver === 'remote' ? 'Playwright worker' : 'Simulator';
  $('#stateBar').dataset.state = agent.state;
  $('#stateBar').innerHTML = `<span class="dot"></span><b>${STATE_LABEL[agent.state]}</b><span class="msg" title="${esc(agent.message)}">${esc(agent.message)}</span>`;
  const live = S.settings.driver === 'remote';
  const lb = $('#laneBadge');
  lb.textContent = live ? 'Live account' : 'Simulator';
  lb.classList.toggle('live', live);
  lb.title = live ? 'Working on your real Discord account' : 'Demo data only; nothing reaches Discord';
  $('#engineChips').innerHTML = `<span class="echip${fallback ? ' warn' : ''}" title="${models.length > 1 ? esc('Backups: ' + models.slice(1).join(', ')) : 'Model'}"><i>Brain</i>${esc(brain.label(S.settings, current))}${fallback}${current && current !== models[0] ? ' (backup)' : ''}</span><span class="echip"><i>Hands</i>${hands}</span>`;
  const btn = $('#runBtn');
  btn.textContent = agent.running ? 'Stop' : 'Start';
  btn.classList.toggle('stop', agent.running);
  btn.title = agent.running ? 'Kill switch (Esc). Halts before the next step.' : 'Work the board';
  document.querySelectorAll('.mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === S.settings.mode));
  document.body.dataset.mode = S.settings.mode;
  renderMeter();
}

function renderMeter() {
  const cap = pacer.limits('send').cap;
  const n = pacer.events('send').length;
  const pips = Array.from({ length: cap }, (_, i) => `<span class="pip ${i < n ? 'on' : ''}"></span>`).join('');
  $('#meter').className = `meter ${n >= cap ? 'full' : ''}`;
  $('#meter').innerHTML = `<span class="pips">${pips}</span><span><b>${n}/${cap}</b> sent${S.settings.fastDemo ? ' (demo hour)' : ''}</span>`;
  const w = pacer.warmup;
  $('#slots').innerHTML = `<span>Next join <b>${when(agent.joinSlot())}</b></span><span>Next send <b>${when(agent.sendSlot())}</b></span>${w ? `<span class="warm" title="Warmup: ${pacer.limits('join').cap} joins and ${pacer.limits('send').cap} sends per hour">Warmup day ${pacer.day}</span>` : ''}`;
}

const STATUS_LABEL = {
  to_join: 'to join', joined_idle: 'joined, idle', joining: 'joining', scanning: 'scanning', held: 'held', ready_to_send: 'ready to send',
  sent: 'sent', skipped: 'skipped', failed: 'failed', needs_human: 'needs you',
};
const ORDER = ['joining', 'scanning', 'held', 'ready_to_send', 'joined_idle', 'to_join', 'needs_human', 'failed', 'sent', 'skipped'];
let boardFilter = 'open';
let selectedHeld = null;
let selectedFollowup = null;
const DEAL_STAGES = [['contacted', 'Contacted'], ['talking', 'Talking'], ['agreed', 'Agreed'], ['live', 'Ads live'], ['declined', 'Declined']];
const chanLabel = (t) => (t.dm ? `DM to ${t.dm.to} (${t.dm.role})` : t.channel ? `#${t.channel}` : '');
const fitBand = (n) => (n == null ? 'na' : n >= 65 ? 'hi' : n >= 40 ? 'mid' : 'lo');
function adText(t) {
  const ad = t.deal?.ad;
  if (!ad || !['agreed', 'live'].includes(t.deal.stage)) return '';
  if (!S.settings.adChecks) return 'Ad checks are off in Settings.';
  if (ad.status === 'found') return `✓ Our ad is up in ${esc(ad.channel)} (checked ${hhmm(ad.lastAt)}) · next check ${when(ad.nextAt)}`;
  if (ad.status === 'missing') return ad.lastSeenAt ? `⚠ Our ad is gone from ${esc(ad.channel)} (last seen ${new Date(ad.lastSeenAt).toLocaleDateString()})` : `Not in ${esc(ad.channel)} yet · next check ${when(ad.nextAt)}`;
  if (ad.status === 'no_channel') return `No partners channel found · next check ${when(ad.nextAt)}`;
  return `Ad check ${when(ad.nextAt)}`;
}

let adderTouched = false;
function renderBoard() {
  const count = (st) => S.targets.filter((t) => t.status === st).length;
  const open = S.targets.filter((t) => !DONE.includes(t.status)).length;
  $('#queueCount').textContent = `${open} open · ${S.targets.length} total`;
  const chips = [['open', 'Open', open], ['to_join', 'To join', count('to_join')], ['joined_idle', 'Joined idle', count('joined_idle')],
    ['held', 'Held', count('held')], ['ready_to_send', 'Ready', count('ready_to_send')], ['done', 'Done', S.targets.filter((t) => DONE.includes(t.status)).length],
    ['replied', 'Replied', S.targets.filter((t) => t.reply?.status === 'replied' || t.thread?.length > 1).length],
    ['deals', 'Deals', S.targets.filter((t) => ['agreed', 'live'].includes(t.deal?.stage)).length]];
  $('#boardChips').innerHTML = chips.map(([k, l, n]) => `<button class="chip ${boardFilter === k ? 'on' : ''}" data-filter="${k}">${l} <b>${n}</b></button>`).join('');
  const list = S.targets
    .filter((t) => boardFilter === 'open' ? !DONE.includes(t.status) || t.followup?.status === 'draft' || t.followup?.status === 'ready'
      : boardFilter === 'done' ? DONE.includes(t.status)
      : boardFilter === 'replied' ? t.reply?.status === 'replied' || t.thread?.length > 1
      : boardFilter === 'deals' ? ['agreed', 'live'].includes(t.deal?.stage)
      : t.status === boardFilter)
    .sort((a, b) => (b.followup?.status === 'draft') - (a.followup?.status === 'draft') || ORDER.indexOf(a.status) - ORDER.indexOf(b.status)
      || (a.status === 'to_join' && b.status === 'to_join' ? (b.fit?.score ?? 50) - (a.fit?.score ?? 50) : 0)
      || (b.finishedAt || 0) - (a.finishedAt || 0) || (a.createdAt - b.createdAt))
    .slice(0, 150);
  $('#queueList').innerHTML = list.map((t) => {
    const acts = [];
    if (t.status === 'to_join') acts.push(`<button class="ghost small" data-joined="${t.id}" title="You already joined this server yourself">Mark joined</button>`);
    if (t.status === 'held') acts.push(`<button class="ghost small" data-review="${t.id}">${t.dm ? 'Review DM' : 'Review'}</button>`);
    if (t.followup?.status === 'draft') acts.push(`<button class="ghost small" data-followup="${t.id}">Review reply</button>`);
    if (t.status === 'ready_to_send') acts.push(`<button class="ghost small" data-cancel="${t.id}">Cancel send</button>`);
    if (t.status === 'failed' || t.status === 'needs_human') acts.push(`<button class="ghost small" data-requeue="${t.id}">Requeue</button>`);
    if (!ACTIVE.includes(t.status) && t.status !== 'held' && t.status !== 'ready_to_send') acts.push(`<button class="ghost small" data-remove="${t.id}">Remove</button>`);
    const sub = [t.kind === 'invite' && t.serverName ? t.label : '', (t.channel || t.dm) && (!DONE.includes(t.status) || t.dm) ? chanLabel(t) : ''].filter(Boolean).join(' · ');
    const f = t.followup;
    const deal = t.status === 'sent' ? `<label class="deal">Deal <select data-deal="${t.id}">${DEAL_STAGES.map(([k, l]) => `<option value="${k}" ${(t.deal?.stage || 'contacted') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : '';
    return `<li class="qi ${ACTIVE.includes(t.status) ? 'active' : ''}" data-status="${t.status}${t.reply?.status === 'replied' ? ' replied' : ''}">
      <span class="label" title="${esc(t.input)}">${esc(t.serverName || t.label)}</span>
      <span class="pill ${t.status}">${t.dm && t.status === 'held' ? 'DM: needs you' : STATUS_LABEL[t.status] || t.status}</span>
      ${sub ? `<span class="notes">${esc(sub)}</span>` : ''}
      ${t.notes ? `<span class="notes">${esc(t.notes)}</span>` : ''}
      ${t.status === 'to_join' && t.fit ? `<span class="notes"><span class="fit f-${fitBand(t.fit.score)}" title="${esc((t.fit.why || [t.fit.error]).join(' · '))}">${t.fit.score == null ? 'fit ?' : `fit ${t.fit.score}`}</span>${t.fit.members ? ` ${t.fit.members.toLocaleString()} members · ${t.fit.online.toLocaleString()} online` : ''}</span>` : ''}
      ${t.status === 'held' && t.hold ? `<span class="reason warnc">${esc(t.hold.reason)}</span>` : ''}
      ${t.status === 'ready_to_send' ? `<span class="notes">Sends ${when(agent.sendSlot())}${t.approvedBy === 'auto' ? ' (passed checks)' : ' (approved)'}</span>` : ''}
      ${t.reason && t.status !== 'held' ? `<span class="reason">${esc(t.reason)}</span>` : ''}
      ${t.status === 'sent' && t.message ? `<span class="notes">${t.sentMode === 'auto' ? 'Auto-sent' : 'Sent'} ${hhmm(t.sentAt)}: “${esc(t.message.slice(0, 90))}${t.message.length > 90 ? '…' : ''}”</span>` : ''}
      ${t.status === 'sent' && t.reply ? `<span class="reply r-${t.reply.status}">${replyText(t.reply)}</span>` : ''}
      ${f?.status === 'draft' ? `<span class="reply r-draft">✉ Reply to <b>${esc(f.to)}</b> drafted${f.error ? ` · last try: ${esc(f.error)}` : ''}. Review it before it goes out.</span>` : ''}
      ${f?.status === 'ready' ? `<span class="notes">Reply to ${esc(f.to)} approved · sends ${when(agent.sendSlot())}</span>` : ''}
      ${adText(t) ? `<span class="reply ad-${t.deal.ad?.status || 'pending'}">${adText(t)}</span>` : ''}
      ${deal}
      ${acts.length ? `<span class="acts">${acts.join('')}</span>` : ''}
    </li>`;
  }).join('') || `<li class="empty">${S.targets.length ? 'Nothing in this filter.' : 'The board is empty. Use <b>+ Add servers</b> above.'}</li>`;
  if (!S.targets.length && !adderTouched) $('#adder').open = true;
}
$('#adder').addEventListener('toggle', () => { adderTouched = true; });

function renderHistory() {
  $('#historyCount').textContent = S.history.length ? `(${S.history.length})` : '';
  $('#historyList').innerHTML = S.history.map((h, i) => `<li><span title="${esc(h.key)}">${esc(h.label)} · ${esc(h.status)} · <span class="hint">${esc(h.key)}</span></span><button class="ghost small" data-clear-history="${i}">Clear</button></li>`).join('')
    || '<li class="hint">Nothing yet.</li>';
}

function replyText(r) {
  if (r.status === 'replied') return `↩ Replied by <b>${esc(r.author)}</b>: “${esc(r.text.slice(0, 120))}${r.text.length > 120 ? '…' : ''}”`;
  if (r.status === 'pending') return `No reply yet · next check ${when(r.nextAt)}`;
  if (r.status === 'none') return `No reply after ${r.checks} checks`;
  return 'Reply tracking stopped (message not found)';
}

const checkList = (checks) => `<ul class="checks">${checks.map((c) => `<li class="${c.ok ? 'ok' : c.warn ? 'warn' : 'bad'}">${c.ok ? '✓' : c.warn ? '⚠' : '✗'} ${esc(c.label)}${c.detail ? ` <span class="hint">${esc(c.detail)}</span>` : ''}</li>`).join('')}</ul>`;

let approvalKey = '';
function heldTarget() {
  const held = S.targets.filter((t) => t.status === 'held');
  return held.find((t) => t.id === selectedHeld) || held.find((t) => t.hold?.blocking) || held[0];
}

function followupTarget() {
  const list = S.targets.filter((t) => t.followup?.status === 'draft');
  return list.find((t) => t.id === selectedFollowup) || null;
}

function renderFollowup(t) {
  const f = t.followup;
  const key = `fu|${t.id}|${f.at}|${agent.state}`;
  if (key === approvalKey) return;
  approvalKey = key;
  const theirs = (t.thread || []).filter((m) => m.from !== 'you').slice(-2);
  const sending = agent.state === 'sending';
  $('#approval').innerHTML = `<div class="card">
    <div class="head">
      <div><b>Reply to ${esc(f.to)}</b><div class="where">${esc(t.serverName || t.label)} · ${esc(t.dm ? `DM with ${t.dm.to}` : `#${t.channel}`)}</div></div>
      <button class="ghost small" id="fuClose" title="Close">✕</button>
    </div>
    <div class="thread">${theirs.map((m) => `<div class="msg"><b>${esc(m.from)}</b> ${esc(m.text)}</div>`).join('')}</div>
    <textarea id="apText" readonly>${esc(f.text)}</textarea>
    <ul class="warns" id="apWarns"></ul>
    <div class="hint">Replies are never sent without you, in any mode. ${agent.sendSlot() <= Date.now() ? 'Send slot is open: approving sends now.' : `Send slot opens ${hhmm(agent.sendSlot())}: approving parks it.`}</div>
    <div class="err" id="apErr">${f.error ? esc(f.error) : ''}</div>
    <div class="btns">
      <button class="run" id="fuApprove" data-id="${t.id}" ${sending ? 'disabled' : ''}>Approve reply</button>
      <button class="secondary" id="apEdit">Edit</button>
      <button class="ghost" id="fuDismiss" data-id="${t.id}">Dismiss</button>
    </div>
  </div>`;
  updateWarnings();
}

function renderApproval() {
  const fu = followupTarget();
  if (fu && !(S.targets.some((t) => t.status === 'held' && t.hold?.blocking) && selectedFollowup !== fu.id)) return renderFollowup(fu);
  const t = heldTarget();
  const feedKey = S.feed.length ? S.feed[S.feed.length - 1].at : 0;
  const key = t ? `${t.id}|${agent.state}|${t.hold?.reason}` : `none|${agent.state}|${S.settings.mode}|${feedKey}|${S.targets.filter((x) => x.followup?.status === 'draft').length}`;
  if (key === approvalKey) return updateSendCountdown();
  approvalKey = key;
  const box = $('#approval');
  if (!t) {
    if (S.settings.mode === 'auto') {
      const items = S.feed.slice(-6).reverse();
      box.innerHTML = `<div class="card idle"><b>Auto mode · live feed</b><span class="hint">Drafts that pass every check are sent on their own. Anything else is held here for you. Stop (or Esc) halts the run.</span>
        <ul class="feed">${items.map((f) => `<li class="f-${f.kind}"><div><b>${esc(f.kind === 'ready' ? 'parked' : f.kind === 'replied' ? '↩ reply' : f.kind)}</b> · ${esc(f.label)}${f.channel ? ` · #${esc(f.channel)}` : ''} <span class="hint">${hhmmss(f.at)}</span></div>
          ${f.text ? `<div class="ftext">${esc(f.text.slice(0, 160))}${f.text.length > 160 ? '…' : ''}</div>` : ''}
          ${f.checks?.length ? `<details><summary>${f.checks.filter((c) => c.ok).length}/${f.checks.length} checks passed</summary>${checkList(f.checks)}</details>` : ''}</li>`).join('') || '<li class="hint">Nothing sent or held yet.</li>'}</ul></div>`;
    } else {
      box.innerHTML = `<div class="card idle"><b>Review mode</b><span class="hint">Every draft stops here for your approval. Nothing is posted until you press Approve.</span></div>`;
    }
    const drafts = S.targets.filter((x) => x.followup?.status === 'draft');
    if (drafts.length) {
      box.insertAdjacentHTML('beforeend', `<div class="card fu-list"><b>${drafts.length} reply draft${drafts.length > 1 ? 's' : ''} to review</b>${drafts.map((x) => `<button class="ghost small" data-open-fu="${x.id}">${esc(x.serverName || x.label)} → ${esc(x.followup.to)}</button>`).join('')}</div>`);
    }
    return;
  }
  const sending = agent.state === 'sending';
  const review = t.hold?.kind === 'review' || (t.hold?.kind === 'dm' && !/Nothing was sent/.test(t.hold.reason || ''));
  const slot = agent.sendSlot();
  box.innerHTML = `<div class="card ${review ? '' : 'held'}">
    <div class="head">
      <div><b>${t.dm ? 'Approve direct message' : review ? 'Approve message' : 'Held by the checker: not sent'}</b><div class="where">${esc(t.serverName || t.label)} · ${esc(chanLabel(t))}</div></div>
      <button class="ghost small" id="apClose" title="Close (pauses the agent)" ${sending ? 'disabled' : ''}>✕</button>
    </div>
    <div class="where">${t.dm ? 'Why a DM' : 'Why this channel'}: ${esc(t.channelWhy || '—')}</div>
    ${t.dm ? `<div class="dmnote">Direct messages are never sent on their own, even in Auto mode. DMs used: <b>${agent.dmsToday()}/${agent.dmCap()}</b> in the last 24 hours.${t.hold?.reason && !review ? '' : ''}</div>` : ''}
    ${t.check ? `<details ${review ? '' : 'open'}><summary>${t.check.checks.filter((c) => c.ok).length}/${t.check.checks.length} checks passed</summary>${checkList(t.check.checks)}</details>` : ''}
    <textarea id="apText" readonly>${esc(t.final || t.draft)}</textarea>
    <ul class="warns" id="apWarns"></ul>
    <div class="hint">${slot <= Date.now() ? 'Send slot is open: approving sends now.' : `Send slot opens ${hhmm(slot)}: approving parks it as ready to send.`}</div>
    <div class="err" id="apErr"></div>
    ${sending
      ? `<div class="btns"><span class="countdown" id="apCountdown">Sending…</span><div class="spacer"></div><button class="danger" id="apCancel">Stop, don't send</button></div>`
      : `<div class="btns">
          <button class="run" id="apApprove" data-id="${t.id}">${review ? 'Approve' : 'Send anyway'}</button>
          <button class="secondary" id="apEdit">Edit</button>
          <button class="ghost" id="apSkip" data-id="${t.id}">${t.dm ? "Don't DM" : 'Skip server'}</button>
        </div>`}
  </div>`;
  updateWarnings();
}

function updateWarnings() {
  const ta = $('#apText');
  if (!ta) return;
  const ws = lintDraft(ta.value);
  $('#apWarns').innerHTML = ws.map((w) => `<li class="${w.level}">${w.level === 'block' ? '⛔' : '⚠'} ${esc(w.msg)}</li>`).join('');
  const ap = $('#apApprove');
  if (ap) ap.disabled = ws.some((w) => w.level === 'block') || !ta.value.trim();
}

function updateSendCountdown() {
  const el = $('#apCountdown');
  if (el && agent.countdown?.kind === 'send') el.textContent = `Sending in ${dur(agent.countdown.end - Date.now())}…`;
}

// ---------- what the agent is waiting for, and how long is left ----------
const dur = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
function countdownText(c, now = Date.now()) {
  if (!c) return '';
  switch (c.kind) {
    case 'nav': return `Next step in <b>${dur(c.end - now)}</b>`;
    case 'pace': return `Pacing: next ${esc((KIND_LABEL[c.label] || c.label).toLowerCase())} in <b>${dur(c.end - now)}</b>`;
    case 'send': return `Sending in <b>${dur(c.end - now)}</b>`;
    case 'retry': return `Model busy · retrying in <b>${dur(c.end - now)}</b> (${esc(c.label)})`;
    case 'thinking': return `Waiting for the model · <b>${dur(now - c.start)}</b>`;
    case 'slot': return 'Next ' + c.slots.sort((a, b) => a.at - b.at).map((s) => `${s.what} in <b>${dur(s.at - now)}</b>`).join(' · ');
    default: return '';
  }
}
let cdSeen = null, cdTotal = 1;
function renderNext() {
  const el = $('#nextUp');
  const c = agent.countdown;
  if (!c) { el.hidden = true; cdSeen = null; return; }
  const now = Date.now();
  if (c !== cdSeen && !(cdSeen && c.kind === 'slot' && cdSeen.kind === 'slot')) { cdSeen = c; cdTotal = Math.max(1, (c.end || now) - now); }
  if (c.kind === 'slot') cdSeen = c;
  el.hidden = false;
  el.dataset.kind = c.kind;
  el.querySelector('.txt').innerHTML = countdownText(c, now);
  const left = c.end ? Math.max(0, c.end - now) : 0;
  el.querySelector('.bar i').style.width = c.kind === 'thinking' ? '' : `${Math.min(100, 100 - (left / cdTotal) * 100)}%`;
}

function renderThought() {
  const L = agent.last;
  const c = agent.countdown;
  const cd = c && c.kind !== 'send' && c.kind !== 'thinking' ? `<div class="countdown">${countdownText(c)}</div>` : '';
  if (!L) {
    const flow = ['Screenshot', esc(getBrain().label(S.settings)), 'One action', 'Policy check', 'Act'];
    $('#thought').innerHTML = `<div class="col agentcol"><div class="colhead"><h3>Agent</h3><span class="stepn">idle</span></div><p class="say">Press Start. Each step goes:</p><ol class="flow">${flow.map((f) => `<li>${f}</li>`).join('')}</ol><p class="hint">Drafts go through the checker before anything is sent.</p>${cd}</div><div class="col outcol"><div class="colhead"><h3>Model output</h3></div><pre>—</pre></div>`;
    return;
  }
  const a = L.action || (L.parsed?.ok ? L.parsed.action : null);
  const verdict = L.verdict
    ? `<span class="verdict ${L.verdict.verdict}">${L.verdict.verdict === 'block' ? 'Blocked: ' + esc(L.verdict.reason) : 'Allowed' + (L.verdict.note ? ' · ' + esc(L.verdict.note) : '')}</span>` : '';
  const pct = Math.min(100, Math.round((L.step / S.settings.maxSteps) * 100));
  $('#thought').innerHTML = `
    <div class="col agentcol">
      <div class="colhead"><h3 title="${esc(L.target)}">${esc(L.target)}</h3><span class="stepn">step ${L.step}/${S.settings.maxSteps}</span></div>
      <div class="stepbar"><i style="width:${pct}%"></i></div>
      ${L.thinking ? '<p class="say thinking"><span class="spin" aria-hidden="true"></span>Looking at the screen…</p>' : `
        <p class="say">${esc(a?.thought || (L.parsed && !L.parsed.ok ? 'Invalid reply: ' + L.parsed.error : ''))}</p>
        <div class="actrow">${a ? `<code class="act">${esc(describeAction(a))}</code>` : ''}${verdict}</div>
        ${L.result ? `<div class="result">→ ${esc(L.result)}</div>` : ''}`}
      ${cd}
    </div>
    <div class="col outcol"><div class="colhead"><h3>Model output</h3><span class="stepn">${esc(L.brain)}</span></div><pre>${esc(L.raw || '…')}</pre></div>`;
}

let logLen = -1;
let logStick = true;
$('#log').addEventListener('scroll', (e) => { const el = e.target; logStick = el.scrollHeight - el.scrollTop - el.clientHeight < 40; });
function renderLog() {
  if (S.log.length === logLen) return;
  logLen = S.log.length;
  const el = $('#log');
  $('#logCount').textContent = S.log.length ? S.log.length : '';
  let prevTarget = null;
  el.innerHTML = S.log.slice(-250).map((e) => {
    const same = e.target && e.target === prevTarget;
    prevTarget = e.target;
    return `<li data-kind="${esc(e.kind)}"><time>${hhmmss(e.at)}</time><span class="body">${e.target && !same ? `<span class="who">${esc(e.target)}</span>` : ''}<span class="k-${esc(e.kind)}">${esc(e.text)}</span></span></li>`;
  }).join('') || '<li class="empty">Nothing logged yet.</li>';
  if (logStick) el.scrollTop = el.scrollHeight;
}

function drawOverlay() {
  overlay.clearRect(0, 0, overlay.canvas.width, overlay.canvas.height);
  if (!marker) return;
  const age = (performance.now() - marker.at) / 1400;
  if (age >= 1) { marker = null; return; }
  overlay.save();
  overlay.globalAlpha = 1 - age;
  overlay.strokeStyle = '#6cc04a'; overlay.fillStyle = '#6cc04a55'; overlay.lineWidth = 3;
  if (marker.type === 'click') {
    overlay.beginPath(); overlay.arc(marker.x, marker.y, 10 + age * 18, 0, Math.PI * 2); overlay.fill(); overlay.stroke();
  } else if (marker.type === 'scroll') {
    const x = marker.area === 'messages' ? overlay.canvas.width * 0.55 : 190, dir = marker.direction === 'up' ? -1 : 1;
    overlay.font = 'bold 34px Segoe UI'; overlay.fillStyle = '#6cc04a'; overlay.textAlign = 'center';
    overlay.fillText(dir > 0 ? '▼' : '▲', x, overlay.canvas.height / 2 + dir * age * 40);
  }
  overlay.restore();
  requestAnimationFrame(drawOverlay);
}

// ---------- events ----------
$('#runBtn').addEventListener('click', () => (agent.running ? agent.stop() : agent.start()));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && agent.running && !$('#settings').open) agent.stop('Stopped with Esc.'); });

document.querySelector('.mode').addEventListener('click', (e) => {
  const m = e.target.closest('[data-mode]')?.dataset.mode;
  if (!m || m === S.settings.mode) return;
  if (m === 'auto' && !confirm('Auto mode sends drafts that pass every knowledge-base check without asking you. Drafts that fail are held. Stop (or Esc) halts the run at any time.\n\nSwitch to Auto?')) return;
  S.settings.mode = m;
  store.log({ target: '', kind: 'info', text: `Send mode: ${m === 'auto' ? 'AUTO' : 'Review'}` });
  store.save(); scheduleRender();
});

$('#fastDemo').checked = S.settings.fastDemo;
$('#fastDemo').addEventListener('change', (e) => {
  if (e.target.checked && S.settings.driver === 'remote') { e.target.checked = false; alert('The fast demo clock is only for the simulator.'); return; }
  S.settings.fastDemo = e.target.checked; store.save(); scheduleRender();
});

$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#addInput').value.split('\n').map((l) => l.trim()).filter(Boolean);
  const ok = [], bad = [];
  for (const line of input) {
    const p = parseTarget(line);
    if (!p) continue;
    if (p.error) { bad.push(p.error); continue; }
    const keys = dedupKeys(p);
    const prior = store.historyHas(keys);
    if (prior) { bad.push(`${p.label}: already ${prior.status}. Clear it in dedup history to retry.`); continue; }
    const dupe = S.targets.find((t) => !DONE.includes(t.status) && dedupKeys(t).some((k) => keys.includes(k)));
    if (dupe) { bad.push(`${p.label}: already on the board.`); continue; }
    S.targets.push(newTarget(p)); ok.push(p.label);
  }
  $('#addMsg').innerHTML = [ok.length ? `<div class="ok">Added ${ok.length}.</div>` : '', ...bad.map((b) => `<div class="bad">${esc(b)}</div>`)].join('');
  if (ok.length) $('#addInput').value = '';
  store.save(); scheduleRender();
});

$('#boardChips').addEventListener('click', (e) => {
  const f = e.target.closest('[data-filter]')?.dataset.filter;
  if (f) { boardFilter = f; scheduleRender(); }
});

$('#queueList').addEventListener('click', (e) => {
  const d = e.target.closest('button')?.dataset || {};
  const t = S.targets.find((x) => x.id === (d.requeue || d.remove || d.joined || d.review || d.cancel || d.followup));
  if (!t) return;
  if (d.followup) { selectedFollowup = t.id; approvalKey = ''; scheduleRender(); return; }
  if (d.requeue) {
    Object.assign(t, { status: t.joined || t.kind === 'name' ? 'joined_idle' : 'to_join', steps: 0, reason: null, outcome: null, lastError: null, hold: null });
    store.log({ target: t.label, kind: 'info', text: `Requeued as ${t.status}` });
  }
  if (d.remove) S.targets = S.targets.filter((x) => x.id !== t.id);
  if (d.joined) { Object.assign(t, { status: 'joined_idle', joined: true }); store.log({ target: t.label, kind: 'info', text: 'Marked as joined by the operator (will be scanned before new joins)' }); }
  if (d.review) { selectedHeld = t.id; approvalKey = ''; }
  if (d.cancel) agent.skip(t.id);
  store.save(); scheduleRender();
});

$('#queueList').addEventListener('change', (e) => {
  const id = e.target.dataset?.deal;
  if (id) { agent.setDeal(id, e.target.value); scheduleRender(); }
});

$('#historyList').addEventListener('click', (e) => {
  const i = e.target.closest('[data-clear-history]')?.dataset.clearHistory;
  if (i == null) return;
  const [h] = S.history.splice(+i, 1);
  store.log({ target: h.label, kind: 'info', text: `Cleared ${h.key} from dedup history` });
  store.save(); scheduleRender();
});

$('#approval').addEventListener('click', async (e) => {
  const id = e.target.id;
  if (id === 'apEdit') { const ta = $('#apText'); ta.readOnly = false; ta.focus(); e.target.disabled = true; }
  if (id === 'apSkip') { agent.skip(e.target.dataset.id); selectedHeld = null; }
  if (id === 'apClose') agent.closeApproval();
  if (id === 'apCancel') agent.stop('Send cancelled. Nothing was sent.');
  const openFu = e.target.closest('[data-open-fu]')?.dataset.openFu;
  if (openFu) { selectedFollowup = openFu; approvalKey = ''; scheduleRender(); return; }
  if (id === 'fuClose') { selectedFollowup = null; approvalKey = ''; scheduleRender(); }
  if (id === 'fuDismiss') { agent.dismissFollowup(e.target.dataset.id); selectedFollowup = null; approvalKey = ''; }
  if (id === 'fuApprove') {
    e.target.disabled = true;
    const r = await agent.approveFollowup(e.target.dataset.id, $('#apText').value);
    if (!r.ok) { const err = $('#apErr'); if (err) err.textContent = r.error; e.target.disabled = false; }
    else { selectedFollowup = null; approvalKey = ''; }
  }
  if (id === 'apApprove') {
    e.target.disabled = true;
    const r = await agent.approve(e.target.dataset.id, $('#apText').value);
    selectedHeld = null;
    if (!r.ok) { const err = $('#apErr'); if (err) err.textContent = r.error; e.target.disabled = false; }
  }
});
$('#approval').addEventListener('input', (e) => { if (e.target.id === 'apText') updateWarnings(); });

$('#exportBtn').addEventListener('click', () => {
  const rows = [['time', 'target', 'kind', 'text'], ...S.log.map((e) => [new Date(e.at).toISOString(), e.target, e.kind, e.text])];
  const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `minelink-log-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click(); URL.revokeObjectURL(a.href);
});
$('#clearLogBtn').addEventListener('click', () => { S.log.length = 0; logLen = -1; store.save(); scheduleRender(); });

// ---------- settings ----------
const dlg = $('#settings'), form = $('#settingsForm');
function fillSettings() {
  const s = S.settings, f = form.elements, kb = s.kb;
  form.querySelector(`input[name=provider][value=${s.provider}]`).checked = true;
  form.querySelector(`input[name=driver][value=${s.driver}]`).checked = true;
  f.workerUrl.value = s.workerUrl; f.workerToken.value = s.workerToken;
  $('#workerStatus').textContent = '';
  f.geminiKey.value = s.geminiKey; f.geminiModel.value = s.geminiModel; f.geminiFallbacks.value = (s.geminiFallbacks || []).join('\n');
  f.cloudPreset.value = s.cloudPreset; f.cloudBaseUrl.value = s.cloudBaseUrl; f.cloudKey.value = s.cloudKey; f.cloudModel.value = s.cloudModel;
  f.cloudFallbacks.value = (s.cloudFallbacks || []).join('\n');
  f.coordMode.value = s.coordMode || 'norm1000';
  form.querySelectorAll('[data-list-out]').forEach((el) => { el.textContent = ''; });
  f.localApi.value = s.localApi; f.localBaseUrl.value = s.localBaseUrl; f.localModel.value = s.localModel;
  f.kbName.value = kb.name; f.kbProject.value = kb.project; f.kbOneLine.value = kb.one_line; f.kbOffer.value = kb.offer;
  f.kbVoice.value = kb.voice; f.kbMaxLen.value = kb.maxLen; f.kbMust.value = kb.mustMention.join('\n'); f.kbNever.value = kb.neverSay.join('\n');
  f.kbPolicy.value = kb.channelPolicy; f.kbLangs.value = kb.languages.join(', ');
  f.template.value = s.template;
  f.skipHolds.checked = s.skipHolds; f.warmup.checked = s.warmup;
  f.autopilot.checked = s.autopilot !== false; f.draftStep.checked = s.draftStep !== false; f.replyChecks.checked = s.replyChecks !== false;
  [f.reply1.value, f.reply2.value] = (s.replyDelaysMin || [120, 1440]).map((m) => +(m / 60).toFixed(2));
  f.alertNotify.checked = s.alerts?.notify !== false; f.alertSound.checked = s.alerts?.sound !== false;
  f.dmFallback.checked = s.dmFallback !== false; f.dmPerDay.value = s.dmPerDay ?? 3;
  f.replyAssist.checked = s.replyAssist !== false;
  f.adChecks.checked = s.adChecks !== false; f.adCheckDays.value = s.adCheckDays ?? 3; f.kbInvite.value = kb.invite || '';
  f.hoursOn.checked = !!s.hours?.on; f.hoursStart.value = s.hours?.start || '10:00'; f.hoursEnd.value = s.hours?.end || '22:00';
  f.summaryOn.checked = s.summary?.on !== false; f.summaryAt.value = s.summary?.at || '21:30';
  f.fitScore.checked = s.fitScore !== false; f.minFit.value = s.minFit || 0;
  $('#keysWhere').textContent = keysOnWorker ? 'API keys are kept in the worker\'s key file on this PC (%LOCALAPPDATA%\\MineLink\\secrets.json), not in the browser.' : 'API keys are kept in this browser. Start MineLink with "Start MineLink.cmd" to keep them in a file on this PC instead.';
  $('#notifyState').textContent = notifyStateText();
  f.maxSteps.value = s.maxSteps;
  [f.navMin.value, f.navMax.value] = s.navDelay; [f.sendMin.value, f.sendMax.value] = s.sendDelay;
  $('#paceRows').innerHTML = KINDS.filter((k) => k !== 'leave').map((k) => {
    const p = s.pacing[k];
    const cap = k === 'send' ? s.hourlyCap : p.cap;
    return `<tr><td>${KIND_LABEL[k]}</td><td><input type="number" name="cap_${k}" min="1" max="200" value="${cap}" /></td>
      <td><span class="pair"><input type="number" name="g0_${k}" min="0" value="${p.gap[0]}" /> – <input type="number" name="g1_${k}" min="0" value="${p.gap[1]}" /></span></td></tr>`;
  }).join('');
  const w = pacer.warmup;
  $('#warmupInfo').textContent = `This account has run ${pacer.day} session day${pacer.day > 1 ? 's' : ''} in this app. ${w ? `Warmup now limits joins to ${pacer.limits('join').cap}/hour and sends to ${pacer.limits('send').cap}/hour, with at least ${Math.round(pacer.limits('send').gap[0] / 60)} minutes between sends.` : 'Warmup is not limiting anything now.'}`;
  syncProvider();
}
function syncProvider() {
  const p = form.querySelector('input[name=provider]:checked').value;
  const d = form.querySelector('input[name=driver]:checked').value;
  form.querySelectorAll('[data-for]').forEach((el) => { el.hidden = el.dataset.for !== p; });
  form.querySelectorAll('[data-driver]').forEach((el) => { el.hidden = el.dataset.driver !== d; });
  const preset = form.elements.cloudPreset.value;
  form.querySelectorAll('[data-preset]').forEach((el) => { el.hidden = el.dataset.preset !== preset; });
  form.elements.cloudKey.placeholder = CLOUD_PRESETS[preset]?.keyHint || '';
}
form.addEventListener('change', (e) => { if (['provider', 'driver', 'cloudPreset'].includes(e.target.name)) syncProvider(); });
// "List models" buttons: fill the model id suggestions from what this key can actually use.
form.addEventListener('click', async (e) => {
  const which = e.target.closest('[data-list]')?.dataset.list;
  if (!which) return;
  const out = form.querySelector(`[data-list-out="${which}"]`);
  const f = form.elements;
  out.textContent = 'Loading…';
  try {
    const list = which === 'gemini'
      ? await listGeminiModels(f.geminiKey.value)
      : await listCloudModels({ cloudPreset: f.cloudPreset.value, cloudBaseUrl: f.cloudBaseUrl.value, cloudKey: f.cloudKey.value });
    $(`#${which}List`).innerHTML = list.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    out.textContent = list.length
      ? `${list.length} model${list.length > 1 ? 's' : ''}. Click the Model id box to pick one. First few: ${list.slice(0, 4).map((m) => m.id).join(', ')}`
      : (which === 'cloud' && f.cloudPreset.value === 'openrouter' ? 'No free image models right now.' : 'No usable models on this key.');
  } catch (err) { out.textContent = err.message; }
});
$('#testWorker').addEventListener('click', async () => {
  const out = $('#workerStatus');
  out.textContent = 'Connecting…';
  try {
    const st = await new RemoteDriver({ url: form.elements.workerUrl.value.trim(), token: form.elements.workerToken.value.trim() }).connect();
    out.textContent = `Connected. Browser at ${st.url}. ${st.loggedIn ? 'Discord looks logged in.' : 'Discord is NOT logged in yet: log in yourself in the worker window.'}`;
  } catch (e) { out.textContent = e.message; }
});
$('#settingsBtn').addEventListener('click', () => { fillSettings(); dlg.showModal(); });
// Saved on submit, not on the dialog's close event: some browsers close a method="dialog"
// form without firing "close", which silently dropped settings.
form.addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'save') return;
  const f = form.elements, num = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) && v !== '' ? +v : d));
  const pair = (a, b, d, lo, hi = 600) => { const x = num(a, d[0], lo, hi), y = num(b, d[1], lo, hi); return [Math.min(x, y), Math.max(x, y)]; };
  const pacing = {};
  for (const k of KINDS) {
    const dflt = DEFAULT_PACING[k];
    pacing[k] = f[`cap_${k}`]
      ? { cap: Math.round(num(f[`cap_${k}`].value, dflt.cap, 1, 200)), gap: pair(f[`g0_${k}`].value, f[`g1_${k}`].value, dflt.gap, 0, 86400) }
      : S.settings.pacing[k];
  }
  const driver = form.querySelector('input[name=driver]:checked').value;
  Object.assign(S.settings, {
    provider: form.querySelector('input[name=provider]:checked').value,
    driver,
    workerUrl: f.workerUrl.value.trim() || DEFAULT_SETTINGS.workerUrl, workerToken: f.workerToken.value.trim(),
    geminiKey: f.geminiKey.value.trim(), geminiModel: f.geminiModel.value.trim() || DEFAULT_SETTINGS.geminiModel,
    geminiFallbacks: lines(f.geminiFallbacks.value),
    cloudPreset: f.cloudPreset.value, cloudBaseUrl: f.cloudBaseUrl.value.trim(), cloudKey: f.cloudKey.value.trim(),
    cloudModel: f.cloudModel.value.trim(), cloudFallbacks: lines(f.cloudFallbacks.value),
    coordMode: f.coordMode.value,
    localApi: f.localApi.value, localBaseUrl: f.localBaseUrl.value.trim() || DEFAULT_SETTINGS.localBaseUrl, localModel: f.localModel.value.trim(),
    kb: {
      name: f.kbName.value.trim() || 'Operator', project: f.kbProject.value.trim(), one_line: f.kbOneLine.value.trim(),
      offer: f.kbOffer.value.trim(), voice: f.kbVoice.value.trim(), maxLen: Math.round(num(f.kbMaxLen.value, 500, 100, 2000)),
      mustMention: lines(f.kbMust.value).slice(0, 3), neverSay: lines(f.kbNever.value),
      channelPolicy: f.kbPolicy.value, invite: f.kbInvite.value.trim(), languages: lines(f.kbLangs.value.toLowerCase()).length ? lines(f.kbLangs.value.toLowerCase()) : DEFAULT_KB.languages,
    },
    template: f.template.value.trim() || DEFAULT_SETTINGS.template,
    skipHolds: f.skipHolds.checked, warmup: f.warmup.checked,
    autopilot: f.autopilot.checked, draftStep: f.draftStep.checked, replyChecks: f.replyChecks.checked,
    replyDelaysMin: [num(f.reply1.value, 2, 0.05, 168), num(f.reply2.value, 24, 0.05, 336)].map((h) => Math.round(h * 60)).sort((a, b) => a - b),
    alerts: { notify: f.alertNotify.checked, sound: f.alertSound.checked },
    dmFallback: f.dmFallback.checked, dmPerDay: Math.round(num(f.dmPerDay.value, 3, 0, 10)),
    replyAssist: f.replyAssist.checked,
    adChecks: f.adChecks.checked, adCheckDays: num(f.adCheckDays.value, 3, 0.5, 30),
    hours: { on: f.hoursOn.checked, start: f.hoursStart.value || '10:00', end: f.hoursEnd.value || '22:00' },
    summary: { on: f.summaryOn.checked, at: f.summaryAt.value || '21:30' },
    fitScore: f.fitScore.checked, minFit: Math.round(num(f.minFit.value, 0, 0, 100)),
    hourlyCap: pacing.send.cap, pacing,
    maxSteps: Math.round(num(f.maxSteps.value, 25, 5, 60)),
    navDelay: pair(f.navMin.value, f.navMax.value, DEFAULT_SETTINGS.navDelay, 1),
    sendDelay: pair(f.sendMin.value, f.sendMax.value, DEFAULT_SETTINGS.sendDelay, 3),
    fastDemo: driver === 'remote' ? false : S.settings.fastDemo,
  });
  $('#fastDemo').checked = S.settings.fastDemo;
  sim.operatorName = S.settings.kb.name;
  sim.operatorProject = S.settings.kb.project || sim.operatorProject;
  agent.modelIdx = 0;
  saveSecretsToWorker();
  switchLane();
  store.log({ target: '', kind: 'info', text: `Settings saved. Hands: ${getDriver().label}. Brain: ${getBrain().label(S.settings)}. Sends: ${S.settings.hourlyCap}/hour.` });
  store.save(); scheduleRender();
});
$('#saveSettings').addEventListener('click', () => { dlg.returnValue = 'save'; });

/** Simulator and real worker keep separate boards, history, pacing and logs. */
function switchLane() {
  const lane = laneOf(S.settings);
  if (lane === S.lane) { if (!agent.running) agent.driver = getDriver(); return; }
  if (agent.running) agent.stop('Stopped: switching between the simulator and the real worker.');
  const fresh = store.useLane(lane);
  agent.driver = getDriver();
  agent.last = null;
  agent.rt.clear();
  agent.state = 'idle';
  agent.message = lane === 'remote' ? 'Real Discord account. Add your servers and press Start.' : 'Simulator. Press Start to work the demo board.';
  selectedHeld = null; boardFilter = 'open'; logLen = -1; approvalKey = '';
  if (lane === 'remote' && fresh) {
    S.settings.mode = 'review';
    store.log({ target: '', kind: 'info', text: 'First run on the real account: Review mode is on. Every draft waits for your approval.' });
  }
  store.log({ target: '', kind: 'info', text: lane === 'remote' ? 'Now on the real Discord account (its own board, history, pacing and warmup).' : 'Now on the simulator (demo data only).' });
}

// Operator override for a join that was counted but did not really happen. Sends are never cleared here.
$('#clearJoin').addEventListener('click', () => {
  const n = pacer.events('join').length;
  if (!confirm(`Clear the join timer on ${S.lane === 'remote' ? 'your real account' : 'the simulator'}? This forgets ${n} join${n === 1 ? '' : 's'} counted in the last hour and the gap after the last join. Only do this if those joins didn't really happen.`)) return;
  S.events.join = [];
  delete S.nextAt.join;
  store.log({ target: '', kind: 'info', text: `Join timer cleared by the operator (${n} counted join${n === 1 ? '' : 's'} forgotten).` });
  $('#clearJoinOut').textContent = 'Cleared. Next join: now.';
  store.save(); scheduleRender();
});

$('#resetAll').addEventListener('click', () => {
  if (!confirm('Reset the simulator: demo board, its log, pacing and dedup history. Your real account\'s data and your settings are not touched.')) return;
  if (agent.running) agent.stop('Reset.');
  store.resetSim();
  if (S.lane === 'sim') { sim.resetView(); agent.last = null; agent.rt.clear(); logLen = -1; approvalKey = ''; agent.state = 'idle'; agent.message = 'Simulator reset.'; }
  dlg.close();
  scheduleRender();
});

$('#resetLive').addEventListener('click', () => {
  if (!confirm('Reset your REAL account\'s data in MineLink?\n\n• The board is emptied\n• Dedup history is cleared, so servers you already messaged can be messaged again if you add them back\n• Run log, reply tracking and the join timer are cleared\n• Warmup starts over at day 1 (lower limits)\n\nKept: settings, knowledge base, API keys, the simulator, and sends from the last hour (the hourly cap still applies).\n\nTip: Export data first if you want a backup. This cannot be undone.')) return;
  if (agent.running) agent.stop('Reset.');
  store.resetRemote();
  if (S.lane === 'remote') { agent.last = null; agent.rt.clear(); logLen = -1; approvalKey = ''; agent.state = 'idle'; agent.message = 'Real-account data reset.'; }
  dlg.close();
  scheduleRender();
});

setInterval(() => { renderNext(); updateSendCountdown(); }, 250);
setInterval(() => { renderMeter(); renderThought(); }, 500);
setInterval(() => scheduleRender(), 5000); // slot times on the board
// ---------- alerts: notification, sound and tab badge when you are needed ----------
const baseTitle = document.title;
let prevState = agent.state, prevLog = S.log.length, unseen = 0;
function notifyStateText() {
  if (!('Notification' in window)) return 'This browser has no desktop notifications.';
  return { granted: 'Desktop notifications are allowed.', denied: 'Desktop notifications are blocked for this page (change it in the browser\'s site settings).', default: 'Desktop notifications are not allowed yet.' }[Notification.permission];
}
function beep() {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    [[660, 0], [880, 0.18]].forEach(([f, t]) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ac.destination);
      g.gain.setValueAtTime(0.0001, ac.currentTime + t); g.gain.exponentialRampToValueAtTime(0.15, ac.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + t + 0.16);
      o.start(ac.currentTime + t); o.stop(ac.currentTime + t + 0.18);
    });
    setTimeout(() => ac.close(), 600);
  } catch { /* no audio */ }
}
function alertUser(title, body) {
  const a = S.settings.alerts || {};
  if (document.hidden || !document.hasFocus()) { unseen++; document.title = `(${unseen}) ${baseTitle}`; }
  if (a.sound !== false) beep();
  if (a.notify !== false && 'Notification' in window && Notification.permission === 'granted') {
    try { const n = new Notification(title, { body, tag: 'minelink', renotify: true }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* ignore */ }
  }
}
window.addEventListener('focus', () => { unseen = 0; document.title = baseTitle; });
const OPERATOR_STOP = /^(Stopped by operator|Stopped with Esc|Approval closed|Reset|Stopped: switching|Send cancelled)/;
setInterval(() => {
  if (agent.state !== prevState) {
    if (agent.state === 'awaiting') {
      const held = S.targets.find((t) => t.status === 'held' && t.hold?.blocking);
      alertUser(held?.hold?.kind === 'review' ? 'MineLink: draft waiting for approval' : 'MineLink: draft held, not sent', agent.message);
    } else if (agent.state === 'paused' && !OPERATOR_STOP.test(agent.message)) {
      alertUser('MineLink paused', agent.message);
    }
    prevState = agent.state;
  }
  if (S.log.length > prevLog) {
    for (const e of S.log.slice(prevLog)) {
      if (e.kind === 'reply' && /^Reply from/.test(e.text)) alertUser(`MineLink: reply on ${e.target}`, e.text);
      if (e.kind === 'adgone') alertUser(`MineLink: ad removed on ${e.target}`, e.text);
      if (e.kind === 'draft' && /^DM draft/.test(e.text) && S.settings.mode === 'auto') alertUser(`MineLink: DM to approve (${e.target})`, e.text);
    }
  }
  prevLog = S.log.length;
}, 500);
// ---------- daily summary ----------
function daySummary(day = new Date()) {
  const start = new Date(day); start.setHours(0, 0, 0, 0);
  const t0 = start.getTime(), t1 = t0 + 86400e3;
  const inDay = (x) => x >= t0 && x < t1;
  const sent = S.targets.filter((t) => t.sentAt && inDay(t.sentAt));
  const dms = sent.filter((t) => t.dm).length;
  const replies = S.log.filter((e) => e.kind === 'reply' && /^Reply from/.test(e.text) && inDay(e.at)).length;
  const joins = S.log.filter((e) => e.kind === 'join' && /counts as a join/.test(e.text) && inDay(e.at)).length;
  const deals = S.targets.filter((t) => ['agreed', 'live'].includes(t.deal?.stage) && inDay(t.deal.updatedAt || 0)).length;
  const held = S.targets.filter((t) => t.status === 'held').length;
  const drafts = S.targets.filter((t) => t.followup?.status === 'draft').length;
  return { sent: sent.length, dms, replies, joins, deals, held, drafts,
    text: `Today: ${sent.length} sent${dms ? ` (${dms} DM${dms > 1 ? 's' : ''})` : ''}, ${replies} repl${replies === 1 ? 'y' : 'ies'}, ${joins} join${joins === 1 ? '' : 's'}, ${deals} deal${deals === 1 ? '' : 's'} agreed.${held || drafts ? ` Waiting for you: ${[held && `${held} held draft${held > 1 ? 's' : ''}`, drafts && `${drafts} reply draft${drafts > 1 ? 's' : ''}`].filter(Boolean).join(', ')}.` : ' Nothing waiting for you.'}` };
}
setInterval(() => {
  const sm = S.settings.summary;
  if (!sm?.on) return;
  const m = String(sm.at || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return;
  const now = new Date(), at = new Date(); at.setHours(+m[1], +m[2], 0, 0);
  const day = now.toISOString().slice(0, 10), key = `minelink.summaryDay.${S.lane}`;
  let last = '';
  try { last = localStorage.getItem(key) || ''; } catch { /* ignore */ }
  if (now < at || last === day) return;
  try { localStorage.setItem(key, day); } catch { /* ignore */ }
  const sum = daySummary(now);
  store.log({ target: '', kind: 'info', text: `Daily summary · ${sum.text}` });
  alertUser('MineLink daily summary', sum.text);
  store.save(); scheduleRender();
}, 30e3);

// ---------- stats: what gets replies ----------
function statsTable(title, rows) {
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => r.rate));
  return `<h3>${esc(title)}</h3><table class="stats"><thead><tr><th></th><th>Sent</th><th>Replied</th><th>Reply rate</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.k)}</td><td>${r.n}</td><td>${r.r}</td><td><span class="rbar"><i style="width:${max ? Math.round((r.rate / max) * 100) : 0}%"></i></span> ${Math.round(r.rate * 100)}%</td></tr>`).join('')}</tbody></table>`;
}
function groupBy(list, fn) {
  const m = new Map();
  for (const t of list) { const k = fn(t); if (!m.has(k)) m.set(k, { k, n: 0, r: 0 }); const g = m.get(k); g.n++; if (t.reply?.status === 'replied' || t.thread?.length > 1) g.r++; }
  return [...m.values()].map((g) => ({ ...g, rate: g.n ? g.r / g.n : 0 })).sort((a, b) => b.n - a.n);
}
function renderStats() {
  const sent = S.targets.filter((t) => t.status === 'sent' && t.message);
  const replied = sent.filter((t) => t.reply?.status === 'replied' || t.thread?.length > 1);
  const deals = S.targets.filter((t) => ['agreed', 'live'].includes(t.deal?.stage)).length;
  const live = S.targets.filter((t) => t.deal?.ad?.status === 'found').length;
  const today = daySummary();
  const lenBucket = (t) => (t.message.length < 250 ? 'Short (under 250)' : t.message.length < 400 ? 'Medium (250–400)' : 'Long (400+)');
  const hourBucket = (t) => { const h = new Date(t.sentAt).getHours(); return h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening / night'; };
  const enough = sent.length >= 6;
  $('#statsBody').innerHTML = `
    <div class="kpis">
      <div><b>${sent.length}</b><span>sent</span></div>
      <div><b>${replied.length}</b><span>replied</span></div>
      <div><b>${sent.length ? Math.round((replied.length / sent.length) * 100) : 0}%</b><span>reply rate</span></div>
      <div><b>${deals}</b><span>deals agreed</span></div>
      <div><b>${live}</b><span>our ad seen live</span></div>
    </div>
    <p class="hint">${esc(today.text)}</p>
    ${sent.length ? '' : '<p class="hint">Nothing sent on this board yet. Stats fill in as messages go out and replies come back.</p>'}
    ${!enough && sent.length ? `<p class="hint">Only ${sent.length} message${sent.length > 1 ? 's' : ''} so far: treat these numbers as early hints. The drafting step starts learning from replied messages right away.</p>` : ''}
    ${statsTable('By where it was sent', groupBy(sent, (t) => t.kindSent || channelKind(t)))}
    ${statsTable('By length', groupBy(sent, lenBucket))}
    ${statsTable('By language', groupBy(sent, (t) => (t.language || '?').toUpperCase()))}
    ${statsTable('By time of day', groupBy(sent, hourBucket))}
    ${statsTable('By send mode', groupBy(sent, (t) => (t.sentMode === 'auto' ? 'Auto' : 'Approved by you')))}`;
}
$('#statsBtn').addEventListener('click', () => { renderStats(); $('#stats').showModal(); });

$('#allowNotify').addEventListener('click', async () => {
  if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  $('#notifyState').textContent = notifyStateText();
});
$('#testAlert').addEventListener('click', () => alertUser('MineLink test alert', 'This is how a waiting draft will get your attention.'));

// ---------- data: export / import (board, history, pacing and settings without API keys) ----------
$('#exportData').addEventListener('click', () => {
  store.flush();
  const dump = {};
  for (const k of Object.keys(localStorage)) if (k.startsWith('minelink.')) dump[k] = localStorage.getItem(k);
  if (dump['minelink.settings']) { const st = JSON.parse(dump['minelink.settings']); st.geminiKey = ''; st.cloudKey = ''; st.workerToken = ''; dump['minelink.settings'] = JSON.stringify(st); }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([JSON.stringify({ minelink: 1, at: new Date().toISOString(), data: dump }, null, 1)], { type: 'application/json' })), download: `minelink-data-${new Date().toISOString().slice(0, 10)}.json` });
  a.click(); URL.revokeObjectURL(a.href);
});
$('#importData').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const dump = JSON.parse(await file.text());
    if (dump.minelink !== 1 || !dump.data) throw new Error('Not a MineLink data file.');
    if (!confirm('Replace this console\'s board, history, pacing and settings with the file? API keys are not in the file and stay as they are.')) return;
    const keep = { geminiKey: S.settings.geminiKey, cloudKey: S.settings.cloudKey, workerToken: S.settings.workerToken };
    if (agent.running) agent.stop('Importing data.');
    store.wipe();
    for (const [k, v] of Object.entries(dump.data)) if (k.startsWith('minelink.')) localStorage.setItem(k, v);
    const st = JSON.parse(localStorage.getItem('minelink.settings') || '{}');
    localStorage.setItem('minelink.settings', JSON.stringify({ ...st, ...keep }));
    location.reload();
  } catch (err) { alert(`Import failed: ${err.message}`); }
  e.target.value = '';
});

// ---------- pairing with a local worker, and API keys kept in its key file ----------
let keysOnWorker = false;
async function pairWithWorker() {
  const params = new URLSearchParams(location.search);
  const fromLauncher = params.get('worker') === '1';
  if (!fromLauncher && S.settings.driver !== 'remote') return;
  const api = params.get('api');
  if (fromLauncher && /^\d{2,5}$/.test(api || '')) S.settings.workerUrl = `http://127.0.0.1:${api}`;
  else if (fromLauncher) S.settings.workerUrl = DEFAULT_SETTINGS.workerUrl;
  let info;
  try { info = await RemoteDriver.pair(S.settings.workerUrl || DEFAULT_SETTINGS.workerUrl); } catch { return; } // no worker running
  const changed = S.settings.workerToken !== info.token;
  S.settings.workerToken = info.token;
  if (fromLauncher && S.settings.driver !== 'remote') { S.settings.driver = 'remote'; S.settings.fastDemo = false; $('#fastDemo').checked = false; switchLane(); }
  const drv = new RemoteDriver({ url: S.settings.workerUrl, token: info.token });
  try {
    const sec = await drv.getSecrets();
    const local = { geminiKey: S.settings.geminiKey, cloudKey: S.settings.cloudKey };
    const move = {};
    for (const k of ['geminiKey', 'cloudKey']) {
      if (sec[k]) S.settings[k] = sec[k];
      else if (local[k]) move[k] = local[k];
    }
    if (Object.keys(move).length) await drv.putSecrets(move);
    keysOnWorker = true;
    store.setStripKeys(true);
    if (Object.keys(move).length) store.log({ target: '', kind: 'info', text: 'API keys moved from the browser to the worker\'s key file on this PC.' });
  } catch { /* old worker without a key file: keys stay in the browser */ }
  if (changed) store.log({ target: '', kind: 'info', text: `Paired with the worker${info.fixture ? ' (fixture mode: fake Discord pages)' : ''}.` });
  if (fromLauncher) history.replaceState(null, '', location.pathname);
  agent.driver = getDriver();
  store.save(); scheduleRender();
}
async function saveSecretsToWorker() {
  if (!keysOnWorker) return;
  try { await new RemoteDriver({ url: S.settings.workerUrl, token: S.settings.workerToken }).putSecrets({ geminiKey: S.settings.geminiKey, cloudKey: S.settings.cloudKey }); } catch (e) { store.log({ target: '', kind: 'error', text: `Could not save API keys to the worker: ${e.message}` }); }
}
pairWithWorker();

// Debug handle for testing in the browser console (this page only runs on this PC).
window.__minelink = { agent, store, sim };

render();
