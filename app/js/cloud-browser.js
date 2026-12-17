// The app's side of the cloud browser (api/cloud-browser.js): a real Chrome hosted by
// Browserbase, shown in a live view, for work on sites that need a sign-in.
//
// The person's saved browser profile (their sign-ins) is a sealed token kept in this
// browser's localStorage, so they sign in to each site once. The agent and the browser
// monitor read and act on the page through the server.

const ENDPOINT = '/api/cloud-browser';
const FRESH_MS = 6000; // the monitor polls often; reading the cloud page is slower, so share recent reads

export class CloudBrowser {
  constructor({ getToken, userId, onEvents }) {
    Object.assign(this, { getToken, userId, onEvents });
    this.session = sessionStorage.getItem(this.key('session')) || null;
    this.events = [];
    this.last = null;
  }

  key(name) {
    return `dc_cloud_${name}_${this.userId}`;
  }

  static async configured() {
    try {
      const r = await fetch(ENDPOINT);
      return r.ok && Boolean((await r.json()).configured);
    } catch {
      return false;
    }
  }

  async call(body, { keepalive = false } = {}) {
    const token = await this.getToken?.();
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      keepalive,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 410) this.forget();
    if (!r.ok) throw Object.assign(new Error(data.error || data.note || `Cloud browser failed (${r.status})`), { status: r.status });
    return data;
  }

  forget() {
    this.session = null;
    this.liveUrl = null;
    sessionStorage.removeItem(this.key('session'));
  }

  // Starts a session (or picks up the running one) and returns the live-view address.
  async start() {
    const d = await this.call({ op: 'start', session: this.session, profile: localStorage.getItem(this.key('profile')) });
    this.session = d.session;
    sessionStorage.setItem(this.key('session'), d.session);
    if (d.profile) localStorage.setItem(this.key('profile'), d.profile);
    if (!/^https?:\/\//.test(d.liveUrl || '')) throw new Error('The cloud browser gave no live view');
    this.liveUrl = d.liveUrl;
    return d.liveUrl;
  }

  get running() {
    return Boolean(this.session && this.liveUrl);
  }

  // Page address, title, text, fields and (optionally) element list and image. What happened on
  // the page since the last read is kept for the monitor (takeEvents), whoever asked.
  async observe({ image = true, elements = false, fresh = false } = {}) {
    if (!this.session) return null;
    const now = Date.now();
    if (!fresh && !elements && this.last && now - this.lastAt < FRESH_MS && (this.last.image || !image)) return this.last;
    const s = await this.call({ op: 'observe', session: this.session, image: true, elements });
    if (s.events?.length) {
      this.events.push(...s.events);
      this.events.splice(0, Math.max(0, this.events.length - 80));
      this.onEvents?.(s.events);
    }
    delete s.events;
    this.last = s;
    this.lastAt = now;
    return s;
  }

  takeEvents() {
    return this.events.splice(0);
  }

  async act(action) {
    const r = await this.call({ op: 'act', session: this.session, ...action }).catch((e) => ({ ok: false, note: e.message }));
    this.last = null;
    return r;
  }

  async navigate(url) {
    const r = await this.call({ op: 'navigate', session: this.session, url }).catch((e) => ({ ok: false, note: e.message }));
    this.last = null;
    return r;
  }

  async end({ keepalive = false } = {}) {
    if (!this.session) return;
    const session = this.session;
    this.forget();
    await this.call({ op: 'end', session }, { keepalive }).catch(() => {});
  }
}
