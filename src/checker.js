// Auto-send checker. It decides pass / hold from the knowledge base, deterministically
// where possible. It never trusts the drafter's own opinion of its draft; the only model
// input it uses is the channel decision and language read off the screen, and even those
// are overridden by rule text it can see itself.
import { CONTACT_CHANNEL_RE, NO_DM_RE } from './policy.js';

const NO_ADS_RE = /(no advertising|no ads\b|no self[- ]?promo(?:tion)? anywhere|do not accept partner|no partnerships|not accepting partner|advertising (?:of any kind )?(?:is )?(?:not allowed|forbidden|prohibited))/i;
const BUILT_IN_NEVER = ['last chance', 'act now', 'limited time', 'today only', 'hurry', 'urgent', '@everyone', '@here'];
const META_RE = /(^|\n)\s*(option|variant|version|draft|alternative)\s*\d*\s*[:.)-]|\[insert|\{[a-z_]+\}|^here(?:'s| is) (?:a|the|my) (?:draft|message)|\bas an ai\b|^note:/im;
const PARTNER_CLAIM_RE = /\b(already partner\w*|we(?:'re| are) (?:already )?partners|partnered with|our (?:existing |current )?partnership with you)\b/i;
const PROMISE_RE = /\b(guarantee\w*|promise\w*|100\s?%|will (?:double|triple|boost|grow|bring you))\b/i;

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export function kbCorpus(kb, target, view) {
  return norm([kb.name, kb.project, kb.one_line, kb.offer, kb.voice, ...(kb.mustMention || []),
    target?.server, target?.address, target?.name, view?.serverName, view?.channel?.name].join(' \n '));
}

/**
 * @returns {{pass:boolean, decision:string, checks:{id:string,label:string,ok:boolean,detail:string}[]}}
 */
// Rules text MineLink read itself. Only explicit "no partnerships / no ads of any kind"
// counts here: many servers say "no advertising" in general chats but still have a
// partnership channel, and the model's own reading covers those.
const RULES_FORBID_RE = /(do not accept partner|don'?t accept partner|no partnerships|not accepting partner|no advertising of any kind|advertising of any kind (?:is )?(?:not allowed|forbidden|prohibited))/i;

const words = (s) => norm(s).replace(/[^\p{L}\p{N} ]/gu, ' ').split(' ').filter(Boolean);
function similarity(a, b) {
  const grams = (w) => new Set(w.slice(0, -2).map((x, i) => `${x} ${w[i + 1]} ${w[i + 2]}`));
  const A = grams(words(a)), B = grams(words(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

export function checkDraft({ draft, decision, language, rulesSeen, rulesText, recentSent, view, target, kb, lastSent, alreadyContacted }) {
  const text = String(draft || '').trim();
  const lower = norm(text);
  const corpus = kbCorpus(kb, target, view);
  const checks = [];
  const add = (id, label, ok, detail = '') => checks.push({ id, label, ok, detail });

  // 1. length
  add('length', `Length ≤ ${kb.maxLen}`, text.length > 0 && text.length <= kb.maxLen, `${text.length} characters`);

  // 2. must mention
  const missing = (kb.mustMention || []).filter((m) => m.trim() && !lower.includes(norm(m)));
  add('must', 'Every must-mention is present', missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : '');

  // 3. never say (operator list + built-in pressure words)
  const banned = [...(kb.neverSay || []), ...BUILT_IN_NEVER].filter((p) => p.trim() && lower.includes(norm(p)));
  add('never', 'No never-say phrase', banned.length === 0, banned.length ? `found: ${banned.join(', ')}` : '');

  // 4. one message, no notes to itself
  add('single', 'One message, no variants or notes', !META_RE.test(text), META_RE.test(text) ? 'looks like a list of variants, a placeholder or a note' : '');

  // 5. channel decision, with the visible rule text overriding the model
  const ruleText = [rulesSeen, view?.channel?.topic].filter(Boolean).join(' \n ');
  let dec = ['ok_to_post', 'ticket_only', 'forbidden', 'dm'].includes(decision) ? decision : 'unknown';
  if (NO_ADS_RE.test(ruleText) || RULES_FORBID_RE.test(rulesText || '')) dec = 'forbidden';
  if (dec === 'dm' && NO_DM_RE.test([rulesText, ruleText].join(' \n '))) dec = 'forbidden';
  const ch = dec === 'dm' ? '' : (view?.channel?.name || '');
  let chOk = false, chWhy = `decision: ${dec}`;
  if (dec === 'ok_to_post') chOk = CONTACT_CHANNEL_RE.test(ch) || CONTACT_CHANNEL_RE.test(view?.channel?.topic || '');
  if (dec === 'ticket_only') { chOk = /ticket/i.test(ch) || /\bticket\b/i.test(text); chWhy += chOk ? '' : ' but this is not a ticket and the draft does not ask for one'; }
  if (dec === 'dm') { chOk = true; chWhy = `direct message to ${target?.dm?.to || 'a staff member'}: the server has no contact channel`; }
  if (dec === 'forbidden') chWhy += ' (rules forbid this pitch)';
  if (dec === 'unknown') chWhy = 'model gave no channel decision';
  add('channel', 'Channel allows this message', chOk, chWhy + (ch ? ` · #${ch}` : ''));

  // 6. nothing invented: numbers, partnership claims, promises
  const nums = (text.match(/\d[\d,.:]*/g) || []).map((n) => n.replace(/[.,:]+$/, '')).filter((n) => !corpus.includes(n.toLowerCase()));
  const claim = PARTNER_CLAIM_RE.test(text) && !PARTNER_CLAIM_RE.test(corpus);
  const promise = PROMISE_RE.test(text) && !PROMISE_RE.test(corpus);
  const inventions = [...(nums.length ? [`numbers ${nums.join(', ')}`] : []), ...(claim ? ['claims an existing partnership'] : []), ...(promise ? ['makes a promise'] : [])];
  add('facts', 'No numbers, partnerships or promises outside the knowledge base', inventions.length === 0, inventions.join('; '));

  // 7. not already contacted (the cap is a scheduling matter, not a reason to hold)
  add('dedup', 'Server not already contacted', !alreadyContacted, alreadyContacted ? `already ${alreadyContacted}` : '');

  // 8. not a repeat of the last send
  const repeat = lastSent && norm(lastSent) === lower;
  add('repeat', 'Not an exact repeat of the last send', !repeat, repeat ? 'identical to the previous message' : '');

  // language
  const langs = (kb.languages || ['en']).map((l) => l.toLowerCase());
  const lang = String(language || '').toLowerCase().slice(0, 2);
  const letters = text.replace(/[^\p{L}]/gu, '');
  const nonAscii = letters.length ? letters.replace(/[a-z]/gi, '').length / letters.length : 0;
  const langOk = !!lang && langs.includes(lang) && !(langs.every((l) => l === 'en') && nonAscii > 0.15);
  add('language', `Language in allow-list (${langs.join(', ')})`, langOk, lang ? `server language: ${lang}` : 'model gave no language');

  // Variety (warning only): a shared template is fine, but near-identical messages to many
  // servers read as spam to people who see several of them.
  const close = (recentSent || []).map((x) => similarity(text, x)).reduce((m, x) => Math.max(m, x), 0);
  checks.push({ id: 'variety', label: 'Not near-identical to recent sends', ok: close < 0.7, warn: true,
    detail: close >= 0.7 ? `${Math.round(close * 100)}% the same wording as a recent message` : '' });

  return { pass: checks.every((c) => c.ok || c.warn), decision: dec, checks };
}
