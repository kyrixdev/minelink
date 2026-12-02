// Offline self-test for the worker. Playwright intercepts every discord.com request and
// serves small fake pages shaped like Discord's DOM, so nothing reaches Discord and no
// login is needed. It checks the driver's reading of the page, its refusals and the
// type / send path (Shift+Enter for newlines, Enter only on send).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PlaywrightDriver } from './driver.js';
import { fixture } from './fixture.js';

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minelink-selftest-'));
const d = new PlaywrightDriver({ dataDir, headless: true, hourlyCap: 2, fixture, browser: process.env.MINELINK_BROWSER || 'chromium' });
try {
  await d.open();
  let v = await d.view();
  check('home screen detected', v.screen === 'home', JSON.stringify(v.screen));

  check('goto refuses non-invite URL', /Refused/.test(await d.goto({ url: 'https://example.com/' })));
  check('goto refuses a Discord channel URL', /Refused/.test(await d.goto({ url: 'https://discord.com/channels/111/222' })));
  await d.goto({ url: 'https://discord.gg/abc' });
  check('invite screen detected', (await d.view()).screen === 'invite');
  const accept = await d.resolve({ target: 'Accept Invite' });
  check('invite page is the offline fixture (Accept Invite button found)', accept?.kind === 'button', JSON.stringify(accept));
  await d.click(accept);
  check('Accept Invite opens the server', (await d.view()).screen === 'server');

  await d.page.goto('https://discord.com/login');
  check('login wall becomes a gate', (await d.view()).gate === 'login');

  await d.page.goto('https://discord.com/channels/111/333');
  v = await d.view();
  check('server + read-only channel read', v.screen === 'server' && v.serverName === 'Fixture SMP' && v.channel.name === 'rules' && v.channel.writable === false, JSON.stringify(v.channel));

  const target = await d.resolve({ target: '#partnerships' });
  check('click target "#partnerships" resolves to a channel', target?.kind === 'channel', JSON.stringify(target));
  const res = await d.click(target);
  v = await d.view();
  check('clicking channel opens it', v.channel?.name === 'partnerships' && v.channel.writable, res);
  check('channel topic read', v.channel.topic === 'Partnership requests only');

  const member = await d.resolve({ target: 'Kiri' });
  check('member list classified as off limits', member?.kind === 'member', JSON.stringify(member));
  check('worker refuses member click', /Refused/.test(await d.click(member)));
  const dm = await d.resolve({ target: 'Juno' });
  check('DM link classified and refused', dm?.kind === 'dm' && /Refused/.test(await d.click(dm)));
  const author = await d.resolve({ target: 'Mossy' });
  check('message author name is off limits', author === null || author.kind === 'member', JSON.stringify(author));

  check('type refuses without focus', /No message box is focused/.test(await d.type({ text: 'hi' })));
  const comp = await d.resolve({ target: 'message box' });
  await d.click(comp);
  check('composer focus detected', (await d.view()).composerFocused);
  await d.type({ text: 'line one\nline two' });
  let sent = await d.page.evaluate(() => window.__sent.length);
  check('type with a newline does not send', sent === 0);

  const r1 = await d.send({ text: 'Hello @everyone' });
  check('send refuses mass mention', !r1.ok);
  const r2 = await d.send({ text: 'Hi from MineLink\nSecond line' });
  sent = await d.page.evaluate(() => window.__sent);
  check('send posts exactly the approved text once', r2.ok && sent.length === 1 && sent[0].replace(/\s+/g, ' ').trim() === 'Hi from MineLink Second line', JSON.stringify({ r2, sent }));
  // The model typed a draft earlier; then the approved text ends in "#partners", which opens
  // the fake suggestion popup. The worker must clear the leftover, close the popup and post
  // exactly the approved text.
  await d.click(await d.resolve({ target: 'message box' }));
  await d.type({ text: 'leftover draft the model typed earlier' });
  const popText = 'Hi from Lanternlight SMP, happy to feature you in #partners';
  const r3 = await d.send({ text: popText });
  sent = await d.page.evaluate(() => window.__sent);
  check('send clears leftover text, closes the #-suggestion popup and posts the exact text', r3.ok && sent.length === 2 && sent[1].replace(/\s+/g, ' ').trim() === popText, JSON.stringify({ r3, last: sent[sent.length - 1] }));
  const els = await d.elements();
  const labels = els.map((e) => e.label);
  check('elements list channels and the message box', labels.includes('#partnerships') && labels.includes('#rules') && labels.includes('Message box'), JSON.stringify(labels));
  check('elements leave out the member list and DMs', !labels.some((l) => /Kiri|Juno/.test(l)), JSON.stringify(labels));
  let msgs = await d.messages();
  const mine = msgs.filter((m) => m.author === 'You');
  check('messages read authors and text', msgs.some((m) => m.author === 'Mossy' && m.text === 'hello') && mine.length === 2 && mine[1].text === popText, JSON.stringify(msgs));
  await d.page.evaluate(() => window.__post('Owner', 'Sounds good, let us talk!'));
  msgs = await d.messages();
  check('a reply after our message is visible', msgs[msgs.length - 1].author === 'Owner', JSON.stringify(msgs.slice(-2)));

  const r4 = await d.send({ text: 'again' });
  check('worker hourly cap blocks the next send', !r4.ok && /cap/.test(r4.error), r4.error);

  await d.reset();
  const back = await d.openChannel({ guildId: '111', channelId: '222' });
  check('openChannel returns to a parked channel by id', back.ok && (await d.view()).channel?.name === 'partnerships', JSON.stringify(back));
  const badId = await d.openChannel({ guildId: '111/../../evil', channelId: '222' });
  check('openChannel refuses non-numeric ids', !badId.ok, badId.error);

  // ----- direct messages to staff (only through openDm, only after approval) -----
  fs.rmSync(d.sendsFile, { force: true }); // fresh hourly cap for this part
  await d.openChannel({ guildId: '111', channelId: '222' });
  const staff = await d.staff();
  check('member list read: owner crown found under plain Online, bot tagged', staff.some((m) => m.name === 'Thorne' && m.owner && m.role === 'Online') && staff.some((m) => m.name === 'HelperBot' && m.bot) && staff.some((m) => m.name === 'Kiri' && m.role === 'Online'), JSON.stringify(staff));
  const els2 = (await d.elements()).map((e) => e.label);
  check('member list still hidden from the model', !els2.some((l) => /Thorne|HelperBot/.test(l)), JSON.stringify(els2));
  await d.page.goto('https://discord.com/channels/@me/555');
  v = await d.view();
  check('DM screen detected', v.screen === 'dm' && v.channel?.id === '555' && v.dmWith === 'Thorne', JSON.stringify(v));
  const rogue = await d.send({ text: 'hello' });
  check('send refuses a DM the worker did not open itself', !rogue.ok && /Refused/.test(rogue.error), rogue.error);
  const opened = await d.openDm({ guildId: '111', member: 'Thorne' });
  check('openDm opens the DM from the member list (right-click > Message)', opened.ok && opened.dmChannelId === '555', JSON.stringify(opened));
  const nobody = await d.openDm({ guildId: '111', member: 'Nobody Here' });
  check('openDm refuses a name not in the member list', !nobody.ok, nobody.error);
  const reopened = await d.openDm({ dmChannelId: '555' });
  check('openDm reopens a known DM by id', reopened.ok, JSON.stringify(reopened));
  const dmSend = await d.send({ text: 'Hi Thorne! Quick partnership question.' });
  const dmSent = await d.page.evaluate(() => window.__sent);
  check('approved DM is sent once, exact text', dmSend.ok && dmSent.length === 1 && dmSent[0].trim() === 'Hi Thorne! Quick partnership question.', JSON.stringify({ dmSend, dmSent }));
  check('openDm refuses a non-numeric DM id', !(await d.openDm({ dmChannelId: '../x' })).ok);
  const inv = await d.inviteInfo({ code: 'abc' });
  check('invite preview read (name, members, online)', inv.ok && inv.name === 'Fixture SMP' && inv.members === 1200 && inv.online === 240, JSON.stringify(inv));
  const gone = await d.inviteInfo({ code: 'expired1' });
  check('expired invite reported before any join', !gone.ok && gone.expired, JSON.stringify(gone));
  check('invite preview refuses a bad code', !(await d.inviteInfo({ code: '../../x' })).ok);

  const shot = await d.screenshot();
  check('screenshot is a JPEG of the viewport', shot.base64.length > 1000 && shot.width === 1280);
} catch (e) {
  check('self-test ran without crashing', false, e.stack);
} finally {
  await d.ctx?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
