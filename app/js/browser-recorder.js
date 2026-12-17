// Recorder added to every page the built-in browser loads (see api/browse.js and
// loadPage() in main.js). The page runs in a sandboxed frame with its own opaque
// origin, so it can't reach the app; this script talks to the app only by postMessage.
//
// It reports:
//   - activity: keystrokes, typing into fields, clicks, form submits, scrolls, page changes
//   - on request ('dc-snapshot'): the page title, address, visible text, field values and,
//     when asked, a rendered image of the page (html-to-image, app/vendor), for the multimodal judge
// and it routes link clicks and GET forms back to the app, so following a link stays
// inside the recorded browser.
//
// Nothing typed into password, card or similar fields is reported: not the keys, not the value.
(function () {
  'use strict';
  if (window.__dcRecorder) return;
  window.__dcRecorder = true;

  const BASE = document.currentScript?.dataset.base || '';
  const LIB = document.currentScript?.dataset.lib || ''; // html-to-image, served by the app
  const send = (msg) => parent.postMessage({ source: 'dc-recorder', ...msg }, '*');
  const events = [];
  let changed = true;
  const SECRET = /pass|pwd|card|cc-|cvc|cvv|ssn|secret|token|otp|pin\b/i;

  function secret(el) {
    if (!el || !el.tagName) return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    return type === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute('autocomplete') || ''}`);
  }
  function label(el) {
    if (!el || !el.tagName) return 'page';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id;
    let lab = '';
    try {
      lab = el.labels?.[0]?.innerText || '';
    } catch {}
    const text = (lab || aria || el.innerText || el.value || el.tagName).toString().trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()} "${text.slice(0, 60)}"`;
  }
  function log(line) {
    changed = true;
    const last = events[events.length - 1];
    if (last && last.line === line) last.n++;
    else events.push({ t: Date.now(), line, n: 1 });
    if (events.length > 200) events.splice(0, events.length - 200);
    send({ type: 'dc-activity' });
  }
  function abs(href) {
    try {
      return new URL(href, document.baseURI || BASE).href;
    } catch {
      return null;
    }
  }

  // ---- activity
  let typed = '';
  let typedIn = null;
  function flushTyping() {
    if (typedIn && typed) log(`Typed in ${label(typedIn)}: ${typed.slice(-120)}`);
    typed = '';
    typedIn = null;
  }
  addEventListener('keydown', (e) => {
    const el = e.target;
    if (secret(el)) return log(`Typing in ${label(el)} (hidden)`);
    if (typedIn !== el) flushTyping();
    typedIn = el;
    if (e.key.length === 1) typed += e.key;
    else if (e.key === 'Backspace') typed = typed.slice(0, -1);
    else if (e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape') {
      flushTyping();
      log(`Key: ${e.key}`);
    }
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    flushTyping();
    if (secret(el)) return log(`Changed ${label(el)} (hidden)`);
    const v = el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'checked' : 'unchecked') : String(el.value ?? '').slice(0, 120);
    log(`Set ${label(el)} to ${v}`);
  }, true);
  addEventListener('click', (e) => {
    flushTyping();
    const el = e.target.closest?.('a,button,input,select,textarea,label,[role],[onclick]') || e.target;
    log(`Clicked ${label(el)}`);
  }, true);
  let scrollTimer;
  addEventListener('scroll', () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => log(`Scrolled to ${Math.round(scrollY)}px of ${document.documentElement.scrollHeight}px`), 600);
  }, true);
  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(() => {
      changed = true;
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    log(`Loaded ${document.title || BASE}`);
  });

  // ---- keep navigation inside the built-in browser
  // Bubble phase on window, so a page that handles its own links (single-page apps) wins.
  addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    const raw = a.getAttribute('href');
    if (!raw || raw.startsWith('#') || /^javascript:/i.test(raw)) return;
    const url = abs(raw);
    if (!url || !/^https?:/.test(url)) return;
    const here = abs('');
    if (here && url.split('#')[0] === here.split('#')[0] && url.includes('#')) return;
    e.preventDefault();
    send({ type: 'dc-nav', url });
  });
  addEventListener('submit', (e) => {
    if (e.defaultPrevented) return;
    const f = e.target;
    flushTyping();
    log(`Submitted form ${label(f)}`);
    const method = (f.getAttribute('method') || 'get').toLowerCase();
    const action = abs(f.getAttribute('action') || '');
    e.preventDefault();
    if (method !== 'get' || !action) {
      return send({ type: 'dc-note', text: 'This form sends data to the site, which the built-in browser can’t follow.' });
    }
    const u = new URL(action);
    u.search = new URLSearchParams(new FormData(f)).toString();
    send({ type: 'dc-nav', url: u.href });
  });
  window.open = (href) => {
    const url = href && abs(href);
    if (url && /^https?:/.test(url)) send({ type: 'dc-nav', url });
    return null;
  };

  // ---- snapshots for the judge
  function fields() {
    const out = [];
    document.querySelectorAll('input,textarea,select').forEach((el) => {
      if (out.length >= 40 || el.type === 'hidden' || el.type === 'submit' || el.type === 'button') return;
      if (secret(el)) return out.push(`${label(el)}: (hidden)`);
      const v = el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'checked' : 'unchecked') : String(el.value || '');
      if (v) out.push(`${label(el)}: ${v.slice(0, 200)}`);
    });
    return out;
  }
  let lib;
  function loadLib() {
    lib ||= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LIB;
      s.onload = () => (window.htmlToImage ? resolve(window.htmlToImage) : reject(new Error('html-to-image unavailable')));
      s.onerror = reject;
      document.head.appendChild(s);
    });
    return lib;
  }
  // The page's own background; browsers paint white where none is set.
  function background() {
    for (const el of [document.body, document.documentElement]) {
      const c = el && getComputedStyle(el).backgroundColor;
      if (c && !/^(transparent|rgba\(\s*0,\s*0,\s*0,\s*0\s*\))$/.test(c)) return c;
    }
    return '#ffffff';
  }
  // Renders what's in view, in place (no nested frame, which the sandbox would block).
  async function image() {
    try {
      const { toJpeg } = await loadLib();
      const w = innerWidth;
      const h = innerHeight;
      const scale = Math.min(1, 1280 / Math.max(1, w));
      const root = document.documentElement;
      return await toJpeg(root, {
        quality: 0.7,
        width: w,
        height: h,
        canvasWidth: Math.round(w * scale),
        canvasHeight: Math.round(h * scale),
        pixelRatio: 1,
        skipFonts: true,
        cacheBust: false,
        imagePlaceholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
        backgroundColor: background(),
        style: { transform: `translate(${-scrollX}px, ${-scrollY}px)`, transformOrigin: '0 0' },
        filter: (n) => !(n.tagName === 'SCRIPT' || n.tagName === 'IFRAME'),
      });
    } catch {
      return null; // text still goes to the judge
    }
  }
  addEventListener('message', async (e) => {
    if (e.source !== parent || e.data?.type !== 'dc-snapshot') return;
    flushTyping();
    const wasChanged = changed;
    changed = false;
    const recent = events.splice(0).map((x) => (x.n > 1 ? `${x.line} (×${x.n})` : x.line));
    send({
      type: 'dc-snapshot',
      id: e.data.id,
      changed: wasChanged || recent.length > 0,
      title: document.title,
      url: BASE,
      text: (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 8000),
      fields: fields(),
      events: recent,
      image: e.data.image && (wasChanged || recent.length || e.data.force) ? await image() : null,
    });
  });
})();
