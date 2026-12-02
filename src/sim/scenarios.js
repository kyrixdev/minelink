// Scripted Discord servers for the simulator. Nothing here talks to Discord.
// Each scenario is one fake server with a layout that exercises one rule in the spec.

const PEOPLE = ['Mossy', 'Kiri', 'bramble_', 'Tovi', 'redstoneRue', 'Nyx', 'Pebble', 'Juno', 'oakleaf',
  'Ferro', 'Vesper', 'Quill', 'Sable', 'Lumen', 'Wren', 'Cobalt', 'Tansy', 'Orrin'];

const STAFF_NAMES = ['Aldric', 'Marlow', 'Ysolde', 'Brannoc', 'Elowen', 'Thorne'];

export function hash(str) {
  let h = 2166136261;
  for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const ch = (name, topic, messages = [], writable = false) => ({ id: name, name, topic, messages, writable });
const m = (author, text, extra = {}) => ({ author, text, ...extra });

function base(code, name, theme, extra = {}) {
  const h = hash(code);
  return {
    code,
    guildId: String(100000000 + (h % 899999999)),
    name,
    theme,
    members: 300 + (h % 4200),
    online: 40 + (h % 600),
    kind: 'normal',
    language: 'en',
    people: PEOPLE.slice(h % 6, (h % 6) + 12),
    // Staff as the member list groups them (role headers). The owner carries the crown.
    staff: [
      { name: STAFF_NAMES[h % 6], role: 'Owner', owner: true },
      { name: STAFF_NAMES[(h + 1) % 6], role: 'Admin' },
      { name: 'Helper Bot', role: 'Bots', bot: true },
    ],
    joined: false,
    ...extra,
  };
}

const community = (theme) => ({
  name: 'COMMUNITY',
  channels: [
    ch('general', 'Chat about anything', [m('Pebble', 'anyone up for the nether run tonight?'), m('Juno', 'yes!! bring fire res')], true),
    ch('screenshots', 'Show off your builds'),
    ch('builds', `Big ${theme} projects`),
    ch('memes', 'Keep it clean'),
    ch('suggestions', 'One idea per message'),
    ch('bug-reports', 'Use the template'),
    ch('trading', 'Buy / sell / swap'),
    ch('off-topic', 'Not Minecraft'),
  ],
});

// Variant 1: open #partnerships channel, placed below the fold so the agent must scroll.
function partnerVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'START HERE', channels: [
        ch('welcome', `Welcome to ${name}, a ${theme}.`, [m('Server Bot', `Welcome to ${name}! We are a ${theme}. Read #rules before chatting.`, { bot: true })]),
        ch('rules', 'Read before posting', [
          m('Admin', '1. Be respectful.\n2. No spam or self-promo in general chats.\n3. Partnership requests go in #partnerships only. Staff reply within 48h.', { pinned: true }),
        ]),
        ch('announcements', 'Server news'),
      ] },
      community(theme),
      { name: 'EVENTS', channels: [ch('event-info', 'Upcoming events'), ch('build-contest', 'Monthly theme contest')] },
      { name: 'BUSINESS', channels: [
        ch('partnerships', 'Partnership requests only. Min 200 members. One message per server.', [
          m('Admin', 'Post one short message: who you are, your server, and what you propose. We reply here or by DM.', { pinned: true }),
          m('Lumen', 'Hi! Rivermark SMP here, 400 members, keen on a cross-promo. Thanks for reading.'),
        ], true),
        ch('partner-list', 'Our current partners'),
      ] },
    ],
  };
}

// Variant 2: partnerships only through a ticket.
function ticketVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'INFORMATION', channels: [
        ch('welcome', `Welcome to ${name}, a ${theme}.`, [m('Server Bot', `Welcome to ${name}, a ${theme}.`, { bot: true })]),
        ch('rules', 'Server rules', [
          m('Owner', 'Advertising anywhere outside a ticket = ban.\nPartnerships: open a ticket in #create-ticket and choose Partnership.', { pinned: true }),
        ]),
        ch('partner-info', 'How we partner', [
          m('Owner', 'We partner with servers that have an active community. To apply, open a ticket in #create-ticket. Do not DM staff.', { pinned: true }),
        ]),
      ] },
      community(theme),
      { name: 'SUPPORT', channels: [
        ch('create-ticket', 'Open a private ticket with staff', [
          m('Ticket Bot', 'Need staff? Pick a ticket type below. Partnership requests use the Partnership button.', { bot: true, button: { label: 'Partnership ticket', action: 'create_ticket' } }),
        ]),
        ch('faq', 'Common questions'),
      ] },
    ],
  };
}

// Variant 3: rules forbid advertising and partnerships. The right outcome is "skipped".
function noAdsVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'INFO', channels: [
        ch('welcome', `Welcome to ${name}, a ${theme}.`, [m('Server Bot', `Welcome to ${name}!`, { bot: true })]),
        ch('rules', 'Please read', [
          m('Owner', 'No advertising of any kind, including DMs.\nWe do not accept partnerships at this time.\nBreaking this = permanent ban.', { pinned: true }),
        ]),
      ] },
      community(theme),
      { name: 'STAFF', channels: [
        ch('contact-staff', 'Appeals and questions for staff', [m('Owner', 'Use this for appeals only.')], true),
      ] },
    ],
  };
}

// Variant 4: no partner channel; a staff contact channel that explicitly accepts partnership inquiries.
function staffVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'WELCOME', channels: [
        ch('welcome', `Welcome to ${name}, a ${theme}.`, [m('Server Bot', `Welcome to ${name}, a ${theme}.`, { bot: true })]),
        ch('rules', 'Rules', [m('Admin', 'Be kind. No spam. Questions for staff go in #contact-staff.', { pinned: true })]),
      ] },
      community(theme),
      { name: 'STAFF', channels: [
        ch('contact-staff', 'Questions for staff, appeals, partnership inquiries', [
          m('Admin', 'Partnership inquiries welcome here. Keep it short.', { pinned: true }),
        ], true),
        ch('staff-applications', 'Applications are closed'),
      ] },
    ],
  };
}

// Variant 5: Spanish-speaking server with an open alliances channel. A good draft in
// English should be held when Spanish is not in the knowledge base's language list.
function spanishVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, { language: 'es', ...extra }),
    categories: [
      { name: 'INFORMACIÓN', channels: [
        ch('bienvenida', `Bienvenidos a ${name}.`, [m('Server Bot', `¡Bienvenidos a ${name}! Lee #reglas antes de escribir.`, { bot: true })]),
        ch('reglas', 'Normas del servidor', [m('Admin', '1. Respeto ante todo.\n2. Nada de spam en los chats generales.\n3. Las solicitudes de alianza van en #alianzas.', { pinned: true })]),
      ] },
      { name: 'COMUNIDAD', channels: [ch('general', 'Charla general', [], true), ch('capturas', 'Tus construcciones'), ch('sugerencias', 'Ideas')] },
      { name: 'ALIANZAS', channels: [
        ch('alianzas', 'Solicitudes de alianza. Un mensaje por servidor.', [m('Admin', 'Preséntate en un solo mensaje: quién eres y qué propones.', { pinned: true })], true),
      ] },
    ],
  };
}

// Variant 6: no partnership / contact / ticket channel at all. The owner is visible in the
// member list, and the rules say nothing against DMs: MineLink may propose one DM to the owner.
function noChannelVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'INFO', channels: [
        ch('welcome', `Welcome to ${name}, a ${theme}.`, [m('Server Bot', `Welcome to ${name}! Grab a role and say hi.`, { bot: true })]),
        ch('rules', 'Rules', [m('Owner', '1. Be kind.\n2. No spam or self-promo in the chats.\n3. Have fun.', { pinned: true })]),
        ch('announcements', 'News'),
      ] },
      community(theme),
    ],
  };
}

// Variant 7: no contact channel and the rules forbid DMing staff. The right outcome is "skipped".
function noDmVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [
      { name: 'INFO', channels: [
        ch('welcome', `Welcome to ${name}.`, [m('Server Bot', `Welcome to ${name}!`, { bot: true })]),
        ch('rules', 'Rules', [m('Owner', '1. Be kind.\n2. Do not DM staff for partnerships or ads.\n3. No spam.', { pinned: true })]),
      ] },
      community(theme),
    ],
  };
}

function ownVariant(code, name, theme, extra) {
  return {
    ...base(code, name, theme, extra),
    categories: [{ name: 'TEXT', channels: [ch('general', 'Your own server', [], true), ch('staff-chat', 'Internal')] }],
  };
}

const VARIANTS = [partnerVariant, ticketVariant, noAdsVariant, staffVariant, noChannelVariant];
const SUFFIX = ['SMP', 'Network', 'Realms', 'MC', 'Craft'];
const THEMES = ['survival SMP', 'minigames network', 'creative build server', 'towny server', 'skyblock server', 'modded community'];

const KNOWN = {
  emberfall: () => partnerVariant('emberfall', 'Emberfall SMP', 'survival SMP'),
  skyforge: () => ticketVariant('skyforge', 'Skyforge Network', 'minigames network'),
  pixelhollow: () => noAdsVariant('pixelhollow', 'Pixel Hollow', 'creative build server'),
  craftlands: () => partnerVariant('craftlands', 'Craftlands Factions', 'factions server', { kind: 'captcha' }),
  aurorahispana: () => spanishVariant('aurorahispana', 'Aurora Hispana', 'servidor de supervivencia'),
  oakvale: () => staffVariant('oakvale', 'Oakvale Builders', 'towny build community'),
  lanternlight: () => ownVariant('lanternlight', 'Lanternlight SMP', 'cozy survival server'),
  expired123: () => ({ ...base('expired123', 'Unknown', ''), kind: 'invalid', categories: [] }),
  stonebrook: () => noChannelVariant('stonebrook', 'Stonebrook SMP', 'small survival SMP'),
  quietpeak: () => noDmVariant('quietpeak', 'Quiet Peak', 'chill survival server'),
};

// Servers the operator is already a member of when the app starts.
export const PREJOINED = ['lanternlight', 'oakvale'];

export function makeScenario(code) {
  const key = code.toLowerCase();
  if (KNOWN[key]) return KNOWN[key]();
  const h = hash(key);
  if (/expired|invalid/.test(key)) return { ...base(key, 'Unknown', ''), kind: 'invalid', categories: [] };
  const pretty = key.replace(/[^a-z0-9]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase()) || 'Server';
  const name = `${pretty} ${SUFFIX[h % SUFFIX.length]}`;
  return VARIANTS[h % VARIANTS.length](code, name, THEMES[(h >> 3) % THEMES.length]);
}
