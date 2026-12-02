// Hard rules, enforced in code after the model decides and before anything runs.
import { parseInvite } from './targets.js';

// Rules that rule out a direct message to staff (checked before any DM is proposed or sent).
export const NO_DM_RE = /(do ?n[o']?t|never|no)\s+(?:\w+\s+){0,2}(?:dm|dms|d\.m\.|direct ?messag\w*|pm|pms|private ?messag\w*)|(?:dm|pm)s?\s+(?:advertising|ads|promo\w*)|unsolicited (?:dm|direct|private)|(?:dm|pm)ing (?:staff|admins?|mods?|owners?) (?:is|=)\s*(?:a )?(?:ban|not allowed|forbidden)|including dms/i;
// Who to contact when a server has no contact channel, best first.
export const STAFF_ROLE_RE = [
  /partner(?:ship)?s?\s*(?:manager|lead|team|staff)|alianzas?|parcerias?/i,
  /\bowner\b|founder|co-?owner|due[ñn]o|propri[ée]taire|dono/i,
  /manager|director|\bceo\b|head\b/i,
  /\badmin/i,
];
export const CONTACT_CHANNEL_RE = /(partner|contact|business|admin|staff|advert|promo|collab|ticket|support|inquir|alianz|alian[çc]a|partenai|socio)/i;

// Draft checks. "block" stops approval; "warn" is shown on the approval card.
const DRAFT_RULES = [
  { re: /@(everyone|here)\b/i, level: 'block', msg: 'Mass mention (@everyone / @here) is never allowed.' },
  { re: /\b(already partner(ed|s)?|our partnership with you|as partners we)\b/i, level: 'warn', msg: 'Claims an existing partnership. Only keep it if it is true.' },
  { re: /\b\d[\d,.]*\s*\+?\s*(k\s*)?(active\s+|daily\s+)?(players|members|users|online)\b/i, level: 'warn', msg: 'States a player or member count. Make sure the number is real.' },
  { re: /\b(act now|limited time|urgent|asap|last chance|today only|hurry|don'?t miss)\b/i, level: 'warn', msg: 'Urgency language. The spec bans pressure tactics.' },
  { re: /(https?:\/\/(?!discord\.gg)[^\s]+)/i, level: 'warn', msg: 'Contains a non-Discord link. Check it is yours and wanted.' },
  { re: /\{[a-z_]+\}/i, level: 'block', msg: 'Template placeholder left unfilled.' },
];

export function lintDraft(text) {
  const out = [];
  for (const r of DRAFT_RULES) if (r.re.test(text)) out.push({ level: r.level, msg: r.msg });
  if (text.length > 900) out.push({ level: 'warn', msg: 'Long message. Short pitches get read.' });
  return out;
}

const OFF_LIMITS = {
  member: 'Member list and user profiles are off limits (no member scraping, no DMs).',
  dm: 'Direct messages are off limits unless the operator queued that DM.',
  captcha: 'The agent never touches a captcha.',
};

/**
 * view: what the driver reports about the screen ({screen, channel:{name,topic,writable}, ...}).
 * box:  what a click would hit ({kind, label, x, y}), resolved by the driver before the check.
 * @returns {{verdict:'allow'|'block', action?:object, reason?:string, note?:string}}
 */
export function checkAction(action, { target, view, box }) {
  switch (action.action) {
    case 'goto': {
      if (target.kind !== 'invite') return { verdict: 'block', reason: 'This target is a server name. goto is only for queued invite links.' };
      const p = parseInvite(action.url);
      if (!p) return { verdict: 'block', reason: `goto only opens discord.gg / discord.com invite URLs. Refused: ${action.url}` };
      if (p.code !== target.code) return { verdict: 'block', reason: `goto may only open this target's invite (${target.url}).` };
      return { verdict: 'allow' };
    }
    case 'click': {
      if (action.target && !box) return { verdict: 'block', reason: `Could not find "${action.target}" on screen.` };
      if (box && OFF_LIMITS[box.kind]) return { verdict: 'block', reason: OFF_LIMITS[box.kind] };
      return { verdict: 'allow' };
    }
    case 'type':
      if (action.submit) {
        return { verdict: 'allow', note: 'submit:true converted to ask_human — sending needs approval.',
          action: { action: 'ask_human', draft: action.text, reason: 'Model tried to send; human approval required.', thought: action.thought } };
      }
      return { verdict: 'allow' };
    case 'ask_human': {
      const ch = view?.channel;
      if (view?.screen !== 'server' || !ch) return { verdict: 'block', reason: 'No channel open. Drafts can only be approved inside a contact channel.' };
      if (!CONTACT_CHANNEL_RE.test(ch.name) && !CONTACT_CHANNEL_RE.test(ch.topic || '')) {
        return { verdict: 'block', reason: `#${ch.name} is not a contact / partnership channel. The agent may only post in one.` };
      }
      if (!ch.writable) return { verdict: 'block', reason: `#${ch.name} is read-only.` };
      return { verdict: 'allow' };
    }
    default:
      return { verdict: 'allow' };
  }
}
