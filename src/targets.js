// Parsing queue input. A target is either a Discord invite or the name of a server the
// operator already joined.

const INVITE_RE = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([A-Za-z0-9-]{2,32})\/?$/i;
const BARE_CODE_RE = /^[A-Za-z0-9-]{2,32}$/;

export function parseInvite(input) {
  const s = String(input || '').trim();
  const m = s.match(INVITE_RE);
  if (m) return { kind: 'invite', code: m[1], url: `https://discord.gg/${m[1]}` };
  return null;
}

export function parseTarget(line) {
  const [rawInput, ...rest] = String(line).split('|');
  const input = rawInput.trim();
  const notes = rest.join('|').trim();
  if (!input) return null;
  const inv = parseInvite(input);
  if (inv) return { ...inv, input, notes, label: `discord.gg/${inv.code}` };
  if (/^https?:\/\//i.test(input)) return { error: `Only discord.gg / discord.com invite links are allowed: ${input}` };
  if (BARE_CODE_RE.test(input) && !/\s/.test(input)) {
    return { kind: 'invite', code: input, url: `https://discord.gg/${input}`, input, notes, label: `discord.gg/${input}` };
  }
  return { kind: 'name', name: input, input, notes, label: input };
}

// Keys used for dedup. A target can collect a guild key once the agent sees the server id.
export function dedupKeys(t) {
  const keys = [];
  if (t.kind === 'invite') keys.push(`invite:${t.code}`);
  if (t.kind === 'name') keys.push(`name:${t.name.toLowerCase()}`);
  if (t.guildId) keys.push(`guild:${t.guildId}`);
  return keys;
}
