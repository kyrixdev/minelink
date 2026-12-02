// Driver that talks to the local Playwright worker (minelink/worker). The worker owns the
// real browser; this class only forwards calls over 127.0.0.1 with the worker token.

export class RemoteDriver {
  constructor({ url, token }) {
    this.kind = 'remote';
    this.label = 'Playwright worker';
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.size = { width: 1280, height: 800 };
    this.signal = null; // set by the agent so Stop cancels an in-flight call
  }

  async rpc(method, args = {}) {
    let res;
    try {
      res = await fetch(`${this.url}/rpc`, {
        method: 'POST',
        signal: this.signal,
        headers: { 'content-type': 'application/json', 'x-minelink-token': this.token },
        body: JSON.stringify({ method, args }),
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(`Worker not reachable at ${this.url}. Is "npm start" running in minelink/worker?`);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || `Worker HTTP ${res.status}`);
    return body.result;
  }

  async connect() {
    const s = await this.rpc('status');
    this.size = s.size;
    return s;
  }
  reset() { return this.rpc('reset'); }
  async screenshot() {
    const r = await this.rpc('screenshot');
    return { ...r, dataUrl: `data:${r.mime};base64,${r.base64}` };
  }
  view() { return this.rpc('view'); }
  elements() { return this.rpc('elements'); }
  messages(args = {}) { return this.rpc('messages', args); }
  setReplyDelay() {}

  /** Ask a worker for its token. Only works from the console's own page (the worker checks the origin). */
  static async pair(url) {
    const res = await fetch(`${url.replace(/\/+$/, '')}/pair`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || `Worker HTTP ${res.status}`);
    return body;
  }

  async getSecrets() {
    const res = await fetch(`${this.url}/secrets`, { headers: { 'x-minelink-token': this.token } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || `Worker HTTP ${res.status}`);
    return body.result || {};
  }

  async putSecrets(secrets) {
    const res = await fetch(`${this.url}/secrets`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-minelink-token': this.token }, body: JSON.stringify(secrets) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || `Worker HTTP ${res.status}`);
  }
  observe() { return this.rpc('view'); }
  resolve(a) { return this.rpc('resolve', { x: a.x, y: a.y, target: a.target }); }
  click(r) { return this.rpc('click', { x: r.x, y: r.y }); }
  type(text) { return this.rpc('type', { text }); }
  scroll(direction, amount, area) { return this.rpc('scroll', { direction, amount, area }); }
  goto(url) { return this.rpc('goto', { url }); }
  openServer({ guildId }) { return this.rpc('openServer', { guildId }); }
  openChannel({ guildId, channelId }) { return this.rpc('openChannel', { guildId, channelId }); }
  staff() { return this.rpc('staff'); }
  openDm({ guildId, member, dmChannelId }) { return this.rpc('openDm', { guildId, member, dmChannelId }); }
  inviteInfo({ code }) { return this.rpc('inviteInfo', { code }); }
  async showDraft() { /* the real composer stays untouched until approval */ }
  async clearDraft() {}
  send(text) { return this.rpc('send', { text }); }
}
