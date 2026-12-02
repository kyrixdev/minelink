// Server fit score, from the invite preview (no join needed): how active the server is, its
// size, whether it looks like it is in one of our languages, and hints that it partners.
// 0-100. Higher = worked first. It is a rough guide for ordering, not a verdict.

const LANG_HINTS = {
  es: /\b(el|los|las|del|servidor|bienvenid[oa]s?|comunidad|jugadores|y|para|con)\b|ñ/gi,
  pt: /\b(os|do|da|dos|servidor|comunidade|bem-vindo|jogadores|para|com|não)\b|ç|ã/gi,
  fr: /\b(le|les|des|serveur|communauté|joueurs|et|pour|avec)\b/gi,
  de: /\b(der|die|das|und|spieler|gemeinschaft|für|mit)\b/gi,
};

export function guessLang(text) {
  let best = '', hits = 1;
  for (const [code, re] of Object.entries(LANG_HINTS)) {
    const n = (String(text || '').match(re) || []).length;
    if (n > hits) { best = code; hits = n; }
  }
  return best;
}

export function fitScore(info, kb, notes = '') {
  const why = [];
  if (info.nsfw) return { score: 0, why: ['marked NSFW'] };
  const m = info.members || 0, o = info.online || 0;
  const ratio = m ? o / m : 0;
  const activity = Math.round(Math.min(1, ratio / 0.25) * 40);
  why.push(`${o.toLocaleString('en-US')} of ${m.toLocaleString('en-US')} online (${Math.round(ratio * 100)}%)`);
  const size = m < 50 ? 5 : m < 200 ? 15 : m < 5000 ? 30 : m < 25000 ? 22 : 12;
  if (m < 50) why.push('very small');
  else if (m >= 25000) why.push('very large (big servers rarely partner small ones)');
  const langs = (kb.languages || ['en']).map((l) => l.toLowerCase());
  const g = guessLang(`${info.name} ${info.description || ''}`);
  let lang = 15;
  if (g && !langs.includes(g)) { lang = 0; why.push(`looks ${g.toUpperCase()}, not in your languages`); }
  // "no partner channel" in the notes is not a partnership hint.
  const said = `${info.description || ''} ${notes}`.replace(/\b(?:no|not|without|sin|sem)\s+(?:a\s+)?(?:partner|alianz|collab|affiliat)\w*/gi, '');
  const hint = /partner|alianz|alian[çc]a|collab|affiliat/i.test(said) ? 15 : 5;
  if (hint === 15) why.push('mentions partnerships');
  return { score: Math.max(0, Math.min(100, activity + size + lang + hint)), why };
}
