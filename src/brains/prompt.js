// Prompt shared by every vision brain (Gemini, local). Same text, same action schema.
// Drafts are written from the operator's knowledge base, not a free-form prompt.

export function fillTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (all, k) => (vars[k] != null && vars[k] !== '' ? vars[k] : all));
}

export function systemPrompt({ width, height } = { width: 1100, height: 640 }, coords = 'norm1000') {
  const grid = coords === 'pixels'
    ? `x and y are pixels in the ${width}x${height} screenshot.`
    : 'x and y are on a 0-1000 grid over the screenshot: (0,0) is the top-left corner, (1000,1000) the bottom-right, whatever the image size.';
  return `You are the hands of MineLink, a slow, supervised partnership-outreach agent for Minecraft servers on Discord web.
Each turn you get ONE screenshot (${width}x${height} px) of the Discord window. Reply with exactly ONE JSON object and nothing else.

Allowed actions (pick one):
{"action":"click","target":"<exact visible text of the button / channel / box, e.g. Accept Invite, #partnerships, Message box>","thought":"..."}
{"action":"click","x":<int>,"y":<int>,"thought":"..."}
{"action":"type","text":"...","submit":false,"thought":"..."}
{"action":"scroll","direction":"up"|"down","amount":<50-1200>,"area":"channels"|"messages","thought":"..."}
{"action":"goto","url":"<this target's invite URL only>","thought":"..."}
{"action":"wait","ms":<0-10000>,"thought":"..."}
{"action":"ask_human","draft":"<the one message>","reason":"<why this channel>","channel_decision":"ok_to_post"|"ticket_only"|"forbidden","language":"<2-letter code of the server's visible language>","rules_seen":"<short quote of the rule / topic text about ads or partnerships, or empty>","thought":"..."}
{"action":"done","outcome":"skipped"|"failed"|"needs_human"|"no_channel","reason":"...","thought":"..."}
{"action":"noop","reason":"...","thought":"..."}
Clicking: ALWAYS use "target" with the element's visible text when it has any (buttons, channel names, the message box). Use x,y only for things with no text, like a server icon. ${grid}
If a click did not change anything (see recent steps), do not repeat it: use "target" or try another element.
"thought" is one short sentence.

You also get the page as text (PAGE section): the screen, the open channel, every channel name seen so far, the clickable labels and the latest messages. Trust it for names and text; use the screenshot for layout. MineLink often does routine steps itself (open the invite, accept it, read the rules, scroll the channel list) and tells you in the PAGE section.

How to work one target:
1. Invite target and no invite page open: goto the invite URL. Then click Accept Invite / Go to Server.
   Already-joined target: if the server is not open, click its icon in the left rail.
2. Open and read the rules channel if there is one.
3. Scroll the channel list (area "channels") to the bottom to see every channel. Look for partnership, contact, business, staff/admin contact, or advertising channels.
4. Open the best one and read its topic and pinned messages.
5. Click the message box, then return ask_human with your draft. You never send yourself. ask_human hands the draft to MineLink's checker and the operator.

Hard rules:
- Rules say no advertising or no partnerships: done "skipped" with the reason.
- Whole channel list scrolled and there is NO partnership, contact, business, staff-contact, advertising or ticket channel, and the rules do not forbid partnerships: done "no_channel" (MineLink then decides whether to propose a direct message to the owner; you never DM).
- Partnerships go through tickets: follow the knowledge base channel policy below.
- Never click the member list or user names. Never DM people. Never post in general chat channels.
- Captcha, "are you human", phone check or login wall: noop.
- Invite invalid or expired: done "failed".
- Read-only contact channel with no other way to apply: done "needs_human".
- Unsure what is safe: noop.

channel_decision: "ok_to_post" = this channel is meant for partnership / contact messages; "ticket_only" = partnerships must go through a ticket and you are in it (or drafting a ticket request); "forbidden" = rules forbid this pitch here.`;
}

export function kbBlock(kb, template) {
  const list = (a) => (a && a.length ? a.map((x) => `"${x}"`).join(', ') : '(none)');
  return [
    'KNOWLEDGE BASE (the only facts you may use about us):',
    `Identity: ${kb.name} from ${kb.project}, ${kb.one_line}.`,
    `Offer: ${kb.offer}`,
    `Voice: ${kb.voice} Maximum ${kb.maxLen} characters.`,
    `Must mention: ${list(kb.mustMention)}`,
    `Never say: ${list(kb.neverSay)}. Also never: invented numbers or player counts, existing-partnership claims, promises or guarantees, urgency, @everyone/@here, copying their branding.`,
    `Tickets: ${kb.channelPolicy === 'skip' ? 'if partnerships only go through tickets, return done "skipped".' : 'if partnerships go through tickets, open the ticket (button or ticket channel) and draft inside it.'}`,
    `Languages allowed: ${(kb.languages || ['en']).join(', ')}. Write in the server's language if it is allowed; otherwise still draft, and report the real language.`,
    `Style example (adapt it to the server on screen, do not copy blindly):\n${fillTemplate(template, { name: kb.name, project: kb.project, one_line: kb.one_line })}`,
  ].join('\n');
}

function pageBlock(ctx) {
  if (!ctx) return null;
  const v = ctx.view || {};
  const out = ['PAGE (read from the browser):'];
  out.push(`Screen: ${v.screen || 'unknown'}${v.serverName ? ` · server "${v.serverName}"` : ''}`);
  if (v.channel) out.push(`Open channel: #${v.channel.name}${v.channel.topic ? ` · topic: "${v.channel.topic}"` : ''} · ${v.channel.writable ? 'you can write here' : 'read-only for you'}`);
  if (ctx.channelsSeen?.length) out.push(`All channels seen in this server: ${ctx.channelsSeen.join(', ')}`);
  const a = ctx.auto || {};
  if (v.screen === 'server') out.push(`Already done: rules ${a.rulesDone ? 'read' : 'not read yet'}; channel list ${a.scanned ? 'fully scrolled' : 'not fully scrolled yet'}.`);
  if (ctx.rulesText) out.push(`Rules text: "${ctx.rulesText.slice(0, 900)}"`);
  const clickable = (ctx.elements || []).filter((e) => e.kind !== 'channel').map((e) => e.label);
  if (clickable.length) out.push(`Other clickable labels: ${clickable.slice(0, 40).join(' | ')}`);
  if (ctx.messages?.length) out.push(`Latest messages here:\n${ctx.messages.slice(-8).map((m) => `- ${m.pinned ? '[pinned] ' : ''}${m.author || '?'}${m.bot ? ' [bot]' : ''}: ${m.text.slice(0, 220)}`).join('\n')}`);
  return out.join('\n');
}

export function userPrompt({ target, settings, memory, step, hint, context }) {
  const facts = [target.server && `Server (from the operator's list): ${target.server}`, target.address && `Minecraft address: ${target.address}`].filter(Boolean).join('\n');
  const lines = [
    pageBlock(context),
    `Target: ${target.kind === 'invite' ? `invite ${target.url}` : `server named "${target.name}" (already joined)`}${target.guildId ? ` (server id ${target.guildId}, already joined)` : ''}`,
    target.notes ? `Operator notes: ${target.notes}` : null,
    facts || null,
    kbBlock(settings.kb, settings.template),
    `Step ${step} of ${settings.maxSteps}.`,
    `Recent steps, oldest first:\n${memory.length ? memory.slice(-10).join('\n') : '(none yet; this is the first step)'}`,
    hint ? `IMPORTANT: ${hint}` : null,
    'Return one JSON action.',
  ];
  return lines.filter(Boolean).join('\n\n');
}

/** Text-only prompt for the drafting step: writes the message from what was read on the page. */
export function draftPrompt({ settings, target, view, rulesText, messages, recentSent, firstDraft, dm, wins }) {
  const kb = settings.kb;
  const system = `You write ONE short partnership message for a Minecraft Discord server, on behalf of the operator below.${dm ? `\nThis one is a DIRECT MESSAGE to ${dm.name}, ${dm.owner ? 'the server owner' : `a staff member (${dm.role})`}, because the server has no partnership or contact channel. Address them by name, say in one line why you are writing to them directly (no contact channel), keep it shorter than a channel post, ask one easy yes/no question, and do not push.` : ''}
Reply with JSON only: {"draft":"<the message>","language":"<2-letter code of the language you wrote in>"}.
Use only facts from the knowledge base and the server details given. Be specific to this server (its name, theme, what its channel asks for). Follow any format the channel or pinned messages ask for.
Never invent numbers, player counts, existing partnerships, promises or deadlines. No @everyone/@here. No placeholders. Plain text, no markdown headings.
Do not copy earlier messages word for word; vary the opening and the wording.`;
  const ch = view?.channel || {};
  const theirs = (messages || []).filter((m) => !(firstDraft && m.text.startsWith(firstDraft.slice(0, 30))));
  const user = [
    kbBlock(kb, settings.template),
    `SERVER: "${view?.serverName || target.serverName || target.label}"${target.server ? ` (listed as "${target.server}")` : ''}${target.address ? `, Minecraft address ${target.address}` : ''}.`,
    dm ? `RECIPIENT: ${dm.name} (${dm.owner ? 'server owner' : dm.role}), direct message.` : `CHANNEL: #${ch.name || '?'}${ch.topic ? `, topic: "${ch.topic}"` : ''}.`,
    rulesText ? `RULES TEXT: "${rulesText.slice(0, 1200)}"` : null,
    theirs.length ? `RECENT / PINNED MESSAGES IN THIS CHANNEL:\n${theirs.slice(-8).map((m) => `- ${m.pinned ? '[pinned] ' : ''}${m.author}: ${m.text.slice(0, 300)}`).join('\n')}` : null,
    recentSent?.length ? `MESSAGES WE SENT RECENTLY TO OTHER SERVERS (do not repeat them):\n${recentSent.map((x) => `- ${x.slice(0, 300)}`).join('\n')}` : null,
    firstDraft ? `FIRST DRAFT (improve it, keep what is good):\n${firstDraft}` : null,
    wins?.length ? `MESSAGES OF OURS THAT GOT REPLIES BEFORE (learn from their tone and length; do not copy them):\n${wins.map((x) => `- ${x.slice(0, 300)}`).join('\n')}` : null,
    `Maximum ${kb.maxLen} characters. Must mention: ${(kb.mustMention || []).join(', ') || '(nothing)'}.`,
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

/** Text-only prompt for the reply assistant: answers the latest message in a conversation we started. */
export function followupPrompt({ settings, target, thread }) {
  const kb = settings.kb;
  const system = `You write the operator's NEXT reply in a partnership conversation on Discord, on behalf of the operator below.
Reply with JSON only: {"reply":"<the message>"}.
Answer what they actually asked or said. Use only facts from the knowledge base; if they ask for something the knowledge base does not cover (numbers, links, dates), say you will check and get back to them instead of inventing it.
Short and friendly, 1-4 sentences, same language they wrote in. No @everyone/@here, no placeholders, no pressure. If they declined, thank them politely and close.`;
  const user = [
    kbBlock(kb, settings.template),
    kb.invite ? `Our invite link (share it only if they ask for it or agreed to post our ad): ${kb.invite}` : null,
    `SERVER: "${target.serverName || target.label}". Conversation ${target.dm ? `in a direct message with ${target.dm.to}` : `in #${target.channel}`}.`,
    `CONVERSATION SO FAR, oldest first:\n${thread.slice(-10).map((m) => `- ${m.from === 'you' ? 'US' : m.from}: ${String(m.text).slice(0, 500)}`).join('\n')}`,
    'Write our next reply.',
  ].filter(Boolean).join('\n\n');
  return { system, user };
}
