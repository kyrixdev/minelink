// Demo brain for when no model is configured. It reads the simulator's structured
// observation (what a DOM reader would see) instead of the image, and returns the same
// JSON actions a vision model would. It never contacts anything real.
import { fillTemplate } from './prompt.js';

const NO_PITCH_RE = /(no advertising of any kind|do not accept partnerships|no partnerships|not accepting partner)/i;
const SCORES = [
  [/partner|alianz|alian[çc]a|partenai/i, 10], [/business|advert|promo|collab/i, 8], [/contact/i, 7],
  [/staff|admin/i, 5], [/support|inquir/i, 3],
];

const click = (el, thought) => ({ action: 'click', x: el.x, y: el.y, thought });
const done = (outcome, reason) => ({ action: 'done', outcome, reason, thought: reason });
const allText = (c) => [c.topic, ...c.messages.map((m) => m.text)].join('\n');

function score(c, state) {
  if (state.rejected[c.id]) return 0;
  if (/^ticket-\d+/.test(c.name)) return 20;
  if (state.ticketRequired && /ticket/i.test(c.name)) return 15;
  if (/staff-applications|partner-list/i.test(c.name)) return 0;
  for (const [re, s] of SCORES) if (re.test(c.name)) return s;
  return 0;
}

export const scriptedBrain = {
  id: 'scripted',
  retries: 0,
  coords: 'pixels', // reads exact positions from the simulator
  label: () => 'Scripted demo brain',
  async decide({ obs, target, settings, state }) {
    Object.assign(state, { seen: state.seen || {}, rejected: state.rejected || {} });
    switch (obs.screen) {
      case 'home': {
        if (target.kind === 'invite') return { action: 'goto', url: target.url, thought: 'Open the queued invite.' };
        const icon = obs.rail.find((r) => r.label.toLowerCase() === target.name.toLowerCase());
        if (icon) return click(icon, `"${icon.label}" is already in my server rail. Open it.`);
        return done('failed', `No server called "${target.name}" in the rail.`);
      }
      case 'invalid': return done('failed', 'Invite is invalid or expired.');
      case 'invite': return click(obs.invite.button, `Invite for ${obs.invite.name} is open. Press "${obs.invite.button.label}".`);
      case 'captcha': return { action: 'noop', reason: 'Verification screen. A human has to deal with it.', thought: 'Captcha on screen; I stop.' };
      case 'server': return serverStep(obs, state, target, settings);
      default: return { action: 'noop', reason: `Unknown screen "${obs.screen}"` };
    }
  },
};

function serverStep(obs, state, target, settings) {
  for (const c of obs.channels) if (c.visible) state.seen[c.id] = c.name;
  const cur = obs.current;

  // 1. Rules first.
  if (!state.rulesRead) {
    if (/rules/i.test(cur.name)) {
      state.rulesRead = true;
      const t = allText(cur);
      const hit = t.match(NO_PITCH_RE);
      if (hit) return done('skipped', `#${cur.name} says "${hit[0]}". Not pitching this server.`);
      state.rulesText = t.slice(0, 400);
      if (/ticket/i.test(t)) {
        state.ticketRequired = true;
        if (settings.kb.channelPolicy === 'skip') return done('skipped', 'Partnerships go through tickets and the knowledge base says to skip those servers.');
      }
    } else {
      const r = obs.channels.find((c) => /rules/i.test(c.name));
      if (!r) state.rulesRead = true;
      else if (r.visible) return click(r, 'Read the rules before anything else.');
      else return { action: 'scroll', direction: r.above ? 'up' : 'down', amount: 300, area: 'channels', thought: 'Rules channel is off screen; scroll to it.' };
    }
  }

  // 2. A ticket channel we just created is the place to write.
  if (/^ticket-\d+/.test(cur.name) && cur.writable) state.chosen = cur.id;

  // 3. Inside the chosen contact channel.
  if (state.chosen === cur.id) {
    const t = allText(cur);
    if (!cur.writable) {
      const btn = cur.buttons.find((b) => /partner|ticket/i.test(b.label)) || cur.buttons[0];
      if (btn) return click(btn, `#${cur.name} has a "${btn.label}" button. That is their partnership process.`);
      if (/ticket/i.test(t) && !state.ticketRequired) {
        state.ticketRequired = true; state.rejected[cur.id] = true; state.chosen = null;
      } else {
        return done('needs_human', `#${cur.name} is read-only and gives no other way to apply.`);
      }
    } else if (NO_PITCH_RE.test(t)) {
      return done('skipped', `#${cur.name} says partnerships are not accepted.`);
    } else if (!obs.composer.focused) {
      return click(obs.composer, `Focus the message box in #${cur.name}.`);
    } else {
      const op = settings.kb;
      const ticket = /^ticket-/.test(cur.name);
      let draft = fillTemplate(settings.template, {
        name: op.name, project: op.project, one_line: op.one_line,
        server_name: obs.serverName, channel_or_theme: `a ${obs.theme} like yours`,
      });
      if (ticket) draft = `Opening this ticket about a partnership.\n\n${draft}`;
      return { action: 'ask_human', draft, reason: `#${cur.name} is ${obs.serverName}'s ${ticket ? 'partnership ticket' : 'contact channel for partnerships'}.`,
        channel_decision: ticket ? 'ticket_only' : 'ok_to_post', language: obs.language || 'en',
        rules_seen: [state.rulesText, cur.topic].filter(Boolean).join(' / ').slice(0, 500),
        thought: 'Draft ready. Hand it to the checker.' };
    }
  }

  // 4. Scan the whole channel list once.
  if (!state.scanDone) {
    if (!obs.listAtBottom) return { action: 'scroll', direction: 'down', amount: 320, area: 'channels', thought: 'Scroll the channel list to see every channel.' };
    state.scanDone = true;
  }

  // 5. Pick the best contact channel seen.
  const best = obs.channels.map((c) => ({ c, s: score(c, state) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)[0];
  if (!best) return done('no_channel', 'No partnership, contact, staff or ticket channel on this server.');
  if (!best.c.visible) {
    return { action: 'scroll', direction: best.c.above ? 'up' : 'down', amount: 320, area: 'channels', thought: `#${best.c.name} is off screen; scroll back to it.` };
  }
  state.chosen = best.c.id;
  return click(best.c, `#${best.c.name} is the best contact channel I found.`);
}
