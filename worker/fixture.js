// Fake Discord pages for offline testing and rehearsal. Playwright intercepts every
// discord.com / discord.gg request and answers with these, so nothing reaches Discord.
const page = (title, body) => `<!doctype html><html><head><title>${title}</title>
<style>body{margin:0;font:14px sans-serif;display:flex;height:100vh} nav{width:260px;background:#2b2d31;color:#ddd} main{flex:1;display:flex;flex-direction:column}
aside{width:200px;background:#2b2d31;color:#ddd} a{display:block;color:#ddd;padding:6px} [data-list-id="chat-messages"]{flex:1;overflow:auto}
[role=textbox]{min-height:40px;border:1px solid #888;margin:12px;padding:8px}</style></head><body>${body}</body></html>`;

function serverPage(channelId) {
  const writable = channelId === '222';
  const name = writable ? 'partnerships' : 'rules';
  return page(`#${name} | Fixture SMP`, `
  <nav aria-label="Fixture SMP (server)"><div aria-label="Channels">
    <a href="/channels/111/333" aria-label="rules (text channel)">rules</a>
    <a href="/channels/111/222" aria-label="partnerships (text channel)">partnerships</a>
    <a href="/channels/@me/999" aria-label="Juno (direct message)">Juno</a>
  </div></nav>
  <main>
    <section aria-label="Channel header"><h1>${name}</h1><div class="topic_abc">Partnership requests only</div></section>
    <div data-list-id="chat-messages"><div class="messageListItem_x"><span class="username_y" style="display:inline-block;padding:4px">Mossy</span> hello</div><div id="log"></div></div>
    ${writable
      ? `<div class="channelTextArea_z"><div role="textbox" data-slate-editor="true" contenteditable="true" id="box"></div></div>`
      : `<div>You do not have permission to send messages in this channel.</div>`}
  </main>
  <aside aria-label="Members" class="membersWrap_q"><div aria-label="Members" role="list">
    <h3 class="membersGroup_a">Owner — 1</h3>
    <div role="listitem" class="member_a" style="padding:8px"><span class="username_b">Thorne</span> <svg aria-label="Server Owner" width="10" height="10"></svg></div>
    <h3 class="membersGroup_a">Online — 2</h3>
    <div role="listitem" aria-label="Kiri, Online" class="member_a" style="padding:8px"><span class="username_b">Kiri</span></div>
    <div role="listitem" class="member_a" style="padding:8px"><span class="username_b">HelperBot</span> <span class="botTag_c">BOT</span></div>
  </div></aside>
  <script>
    window.__sent = [];
    // Show a message in the channel the way Discord groups them (author on the first one).
    window.__post = (author, text) => {
      const log = document.getElementById('log');
      const d = document.createElement('div');
      d.className = 'messageListItem_x';
      d.innerHTML = '<span class="username_y" style="display:inline-block;padding:4px"></span> <span id="message-content-' + Date.now() + '"></span>';
      d.firstChild.textContent = author;
      d.lastChild.textContent = text;
      log.appendChild(d);
    };
    // Right-click a member: Discord's user menu with "Message" (opens the DM).
    document.querySelectorAll('.member_a').forEach((el) => el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.style.cssText = 'position:fixed;left:' + e.clientX + 'px;top:' + e.clientY + 'px;background:#111;color:#fff;padding:6px';
      menu.innerHTML = '<div role="menuitem" id="user-context-message-user" style="padding:6px">Message</div>';
      menu.firstChild.addEventListener('click', () => { location.href = '/channels/@me/555'; });
      document.body.appendChild(menu);
    }));
    const box = document.getElementById('box');
    // Fake channel-suggestion popup, like Discord's: it opens while the text ends in "#word",
    // and while it is open Enter picks the suggestion instead of sending.
    const pop = document.createElement('div');
    pop.className = 'autocomplete_fake'; pop.setAttribute('role', 'listbox');
    pop.style.cssText = 'display:none;position:fixed;bottom:80px;left:300px;background:#222;color:#fff;padding:8px';
    pop.textContent = '#partners-chat';
    document.body.appendChild(pop);
    if (box) {
      box.addEventListener('input', () => { pop.style.display = /#\w+$/.test(box.innerText.trim()) ? 'block' : 'none'; });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { pop.style.display = 'none'; return; }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (pop.style.display === 'block') { box.innerText = box.innerText.replace(/#\w+$/, '#partners-chat '); pop.style.display = 'none'; return; }
          window.__sent.push(box.innerText);
          window.__post('You', box.innerText);
          box.innerHTML = '';
        }
      });
    }
  </script>`);
}

function dmPage() {
  return page('Thorne', `
  <nav aria-label="Direct Messages"><a href="/channels/@me/555" aria-label="Thorne (direct message)">Thorne</a></nav>
  <main>
    <section aria-label="Channel header"><h1>Thorne</h1></section>
    <div data-list-id="chat-messages"><div id="log"></div></div>
    <div class="channelTextArea_z"><div role="textbox" data-slate-editor="true" contenteditable="true" id="box"></div></div>
  </main>
  <script>
    window.__sent = [];
    window.__post = (author, text) => {
      const d = document.createElement('div');
      d.className = 'messageListItem_x';
      d.innerHTML = '<span class="username_y"></span> <span id="message-content-' + Date.now() + '"></span>';
      d.firstChild.textContent = author; d.lastChild.textContent = text;
      document.getElementById('log').appendChild(d);
    };
    const box = document.getElementById('box');
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); window.__sent.push(box.innerText); window.__post('You', box.innerText); box.innerHTML = ''; }
    });
  </script>`);
}

export async function fixture(route) {
  const u = new URL(route.request().url());
  // Not an HTTP redirect: Playwright does not intercept the redirected request, so it would
  // reach the real discord.com. A page-level navigation is intercepted like any other.
  if (u.hostname === 'discord.gg') {
    return route.fulfill({ status: 200, contentType: 'text/html', body: `<script>location.replace('https://discord.com/invite${u.pathname}')</script>` });
  }
  if (u.pathname.startsWith('/api/')) {
    // Invite preview API: any code is the Fixture SMP invite, except codes with "expired" / "invalid".
    const m = u.pathname.match(/\/invites\/([^/?]+)/);
    const live = m && !/expired|invalid/i.test(m[1]);
    const body = live
      ? { code: m && m[1], guild: { id: '111', name: 'Fixture SMP', description: 'A survival server. Partnerships welcome.', nsfw_level: 0 }, approximate_member_count: 1200, approximate_presence_count: 240 }
      : { message: 'Unknown Invite', code: 10006 };
    return route.fulfill({ status: live ? 200 : 404, contentType: 'application/json', body: JSON.stringify(body) });
  }
  let html;
  if (u.pathname.startsWith('/login')) html = page('Login', '<h1>Welcome back!</h1>');
  else if (u.pathname === '/channels/@me/555') html = dmPage();
  else if (u.pathname.startsWith('/invite/')) html = page('Invite', '<h1>You have been invited</h1><button onclick="location.href=\'/channels/111/333\'">Accept Invite</button>');
  else if (/^\/channels\/111\/(\d+)/.test(u.pathname)) html = serverPage(u.pathname.split('/')[3]);
  else if (/^\/channels\/111\/?$/.test(u.pathname)) html = serverPage('333'); // a bare server URL opens its last channel
  else html = page('Discord', '<nav aria-label="Direct Messages"></nav><main><h1>Friends</h1></main>');
  await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
}

